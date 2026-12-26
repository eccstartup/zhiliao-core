import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  AgentSession,
  ToolRegistry,
  agentsMdContextDescriptors,
  collectCapabilityCatalog,
  install,
  parseAgentPluginManifest,
  readAgentPlugin,
  readAgentsInstructions,
  registryToolDescriptors,
  resolveTaskCapabilityPlan,
  run,
  skillDescriptors,
  staticCapabilityProvider,
  validateAgentSkill,
  validateAgentSkillDirectory
} from '../dist/index.js'

function profile(t, prefix = 'zhiliao-cap-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function toolSpec(name, extra = {}) {
  return {
    name,
    description: `${name} tool`,
    inputSchema: { type: 'object', properties: {} },
    source: 'builtin',
    risk: 'safe',
    ...extra
  }
}

function skill(name, extra = {}) {
  return {
    name,
    description: `${name} skill`,
    version: 1,
    triggers: [],
    tools: [],
    risk: 'ui',
    builtin: false,
    updatedAt: 0,
    body: 'body',
    scripts: [],
    ...extra
  }
}

function register(registry, spec) {
  registry.register(spec, async () => ({ ok: true, content: 'ok' }))
}

test('capability catalog and resolver produce a deterministic plan with provenance and exclusions', () => {
  const registry = new ToolRegistry()
  register(registry, toolSpec('finish'))
  register(registry, toolSpec('shell', { risk: 'exec' }))
  register(registry, toolSpec('custom_write', { source: 'custom', risk: 'write' }))

  const contextDescriptor = {
    id: 'context:test-notes',
    kind: 'context',
    packageId: 'local:test-notes',
    origin: 'local',
    title: '测试约定',
    provides: ['notes'],
    health: 'ready',
    enabled: true,
    context: { kind: 'instructions', content: '测试上下文正文', priority: 7 }
  }
  const brokenProvider = {
    id: 'broken',
    list() {
      throw new Error('adapter boom')
    }
  }

  // 新增一种能力来源只需要加 Provider，不改 Resolver / 运行时循环。
  const catalog = collectCapabilityCatalog([
    staticCapabilityProvider('registry', () => registryToolDescriptors(registry.list())),
    staticCapabilityProvider('skills', () => skillDescriptors([skill('alpha')])),
    staticCapabilityProvider('extra-context', () => [contextDescriptor]),
    brokenProvider
  ])
  assert.equal(catalog.issues.length, 1)
  assert.equal(catalog.issues[0].providerId, 'broken')
  assert.equal(catalog.findProvided('skill', 'alpha')?.id, 'skill:alpha')
  assert.equal(catalog.list({ kind: 'tool' }).length, 3)

  const select = {
    tool(descriptor) {
      if (descriptor.tool?.name === 'shell') {
        return { allowed: false, code: 'not_in_allowlist', reason: '不在本次任务允许的工具列表中' }
      }
      return { allowed: true }
    }
  }
  const input = {
    taskId: 'task-1',
    agentId: 'agent-1',
    source: 'chat',
    goal: '用 alpha 做点事',
    catalog,
    select,
    now: 123
  }
  const plan = resolveTaskCapabilityPlan(input)
  assert.deepEqual(plan.tools, ['finish', 'custom_write'])
  assert.deepEqual(plan.skills, ['alpha'])
  assert.equal(plan.context.length, 1)
  assert.equal(plan.context[0].source, 'context:test-notes')
  assert.equal(plan.context[0].content, '测试上下文正文')
  assert.equal(plan.context[0].priority, 7)
  assert.equal(plan.provenance['finish'], 'builtin:tools')
  assert.equal(plan.provenance['custom_write'], 'local:custom-tools')
  assert.equal(plan.provenance['alpha'], 'local:skill:alpha')
  assert.deepEqual(plan.grants['skill:alpha'], ['skill:index', 'skill:load'])
  assert.ok(plan.grants['context:test-notes'].includes('context:read'))
  assert.ok(plan.excluded.some((e) => e.name === 'shell' && e.code === 'not_in_allowlist'))
  assert.equal(plan.createdAt, 123)
  assert.match(plan.revision, /^[0-9a-f]{16}$/)

  const same = resolveTaskCapabilityPlan({ ...input, now: 999 })
  assert.equal(same.revision, plan.revision)
  const changed = resolveTaskCapabilityPlan({ ...input, goal: 'alpha' })
  assert.equal(changed.revision, plan.revision)
  const restricted = resolveTaskCapabilityPlan({
    ...input,
    select: {
      tool: (descriptor) =>
        descriptor.tool?.name === 'custom_write'
          ? { allowed: false, code: 'identity_scope', reason: '不在身份范围' }
          : { allowed: true }
    }
  })
  assert.notEqual(restricted.revision, plan.revision)
  assert.ok(!restricted.tools.includes('custom_write'))
  assert.ok(restricted.excluded.some((e) => e.name === 'custom_write' && e.code === 'identity_scope'))
})

test('resolver honours disabled / unhealthy descriptors and no selector', () => {
  const descriptors = [
    {
      id: 'builtin:tool:ok',
      kind: 'tool',
      packageId: 'builtin:tools',
      origin: 'builtin',
      provides: ['ok'],
      health: 'ready',
      enabled: true,
      tool: { name: 'ok', risk: 'safe', source: 'builtin' }
    },
    {
      id: 'skill:off',
      kind: 'skill',
      packageId: 'local:skill:off',
      origin: 'local',
      provides: ['off'],
      health: 'disabled',
      enabled: false,
      disabledReason: '用户已停用这个 Skill'
    },
    {
      id: 'mcp:down',
      kind: 'tool',
      packageId: 'mcp:down',
      origin: 'local',
      provides: ['mcp__down__x'],
      health: 'error',
      healthReason: '连接失败',
      enabled: true,
      tool: { name: 'mcp__down__x', risk: 'safe', source: 'mcp', server: 'down' }
    }
  ]
  const catalog = collectCapabilityCatalog([staticCapabilityProvider('fixture', () => descriptors)])
  const plan = resolveTaskCapabilityPlan({
    taskId: 't2',
    agentId: 'a',
    source: 'watch',
    catalog
  })
  assert.deepEqual(plan.tools, ['ok'])
  assert.deepEqual(plan.skills, [])
  assert.ok(plan.excluded.some((e) => e.id === 'skill:off' && e.code === 'disabled'))
  assert.ok(plan.excluded.some((e) => e.id === 'mcp:down' && e.code === 'health:error'))
  assert.ok(plan.excluded.some((e) => e.id === 'mcp:down' && e.reason === '连接失败'))
})

test('AgentSession only offers planned tools to the model', async () => {
  const registry = new ToolRegistry()
  register(registry, toolSpec('a'))
  register(registry, toolSpec('b'))
  const session = new AgentSession('目标', registry)
  let seen = []
  const model = async (messages, tools) => {
    seen = tools.map((t) => t.name)
    return { text: 'ok', toolCalls: [] }
  }
  await session.request(model, AbortSignal.timeout(1000))
  assert.deepEqual(seen, ['a', 'b'])

  const catalog = collectCapabilityCatalog([
    staticCapabilityProvider('registry', () => registryToolDescriptors(registry.list()))
  ])
  const plan = resolveTaskCapabilityPlan({
    taskId: 't3',
    agentId: 'a',
    source: 'chat',
    catalog,
    select: { tool: (d) => d.tool?.name !== 'b' }
  })
  session.setCapabilityPlan(plan)
  await session.request(model, AbortSignal.timeout(1000))
  assert.deepEqual(seen, ['a'])
})

test('AGENTS.md instructions are read by directory chain with provenance and containment', (t) => {
  const root = profile(t)
  const sub = path.join(root, 'packages', 'web')
  fs.mkdirSync(sub, { recursive: true })
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '根目录约定\n')
  fs.writeFileSync(path.join(sub, 'AGENTS.md'), '子目录约定\n')
  const outside = profile(t, 'zhiliao-outside-')
  fs.writeFileSync(path.join(outside, 'AGENTS.md'), '外部文件\n')
  fs.symlinkSync(outside, path.join(root, 'linked'))

  assert.equal(readAgentsInstructions(root).documents.length, 1)
  assert.equal(readAgentsInstructions(root).documents[0].relativePath, 'AGENTS.md')

  const chain = readAgentsInstructions(root, { targetPath: 'packages/web/index.ts' })
  assert.deepEqual(
    chain.documents.map((d) => [d.relativePath, d.directoryDepth]),
    [
      ['AGENTS.md', 0],
      ['packages/web/AGENTS.md', 2]
    ]
  )
  assert.match(chain.documents[1].sha256, /^[0-9a-f]{64}$/)
  assert.equal(chain.documents[0].directoryDepth, 0)
  const descriptors = agentsMdContextDescriptors(chain)
  assert.equal(descriptors.length, 2)
  assert.ok(descriptors[1].context.priority > descriptors[0].context.priority)
  assert.equal(descriptors[0].context.kind, 'instructions')

  const escaped = readAgentsInstructions(root, { targetPath: 'linked' })
  assert.ok(escaped.documents.every((d) => d.relativePath === 'AGENTS.md'))
  assert.ok(escaped.skipped.some((s) => /工作区之外/.test(s.reason)))

  const truncated = readAgentsInstructions(root, { maxFileBytes: 5 })
  assert.equal(truncated.documents[0].truncated, true)
  assert.ok(Buffer.byteLength(truncated.documents[0].content) <= 5)
  assert.equal(truncated.documents[0].sha256, readAgentsInstructions(root).documents[0].sha256)
})

test('Agent Skills validation separates standard fields from host extensions', (t) => {
  const valid = [
    '---',
    'name: pdf-tools',
    'description: Extract PDF text. Use when handling PDFs.',
    'license: MIT',
    'compatibility: needs macOS',
    'allowed-tools: Bash Read',
    'metadata:',
    '  author: example-org',
    '  version: "1.0"',
    'version: 2',
    'triggers: [pdf, extract]',
    '---',
    '# PDF tools',
    'Read the instructions.'
  ].join('\n')
  const ok = validateAgentSkill(valid, { directoryName: 'pdf-tools' })
  assert.equal(ok.ok, true)
  assert.equal(ok.skill.name, 'pdf-tools')
  assert.equal(ok.skill.description, 'Extract PDF text. Use when handling PDFs.')
  assert.equal(ok.skill.license, 'MIT')
  assert.deepEqual(ok.skill.metadata, { author: 'example-org', version: '1.0' })
  assert.deepEqual(ok.skill.allowedTools, ['Bash', 'Read'])
  assert.deepEqual(ok.skill.extensions.triggers, ['pdf', 'extract'])
  assert.equal(ok.skill.extensions.version, 2)
  assert.equal('version' in ok.skill, false)
  assert.ok(ok.warnings.some((w) => /宿主扩展/.test(w.message)))

  assert.equal(validateAgentSkill(valid, { directoryName: 'other' }).ok, false)
  assert.equal(validateAgentSkill(valid.replace('name: pdf-tools', 'name: PDF Tools')).ok, false)
  assert.equal(validateAgentSkill(valid.replace(/description: .*/, 'description:')).ok, false)
  assert.equal(validateAgentSkill('no frontmatter').ok, false)
  assert.equal(validateAgentSkill(valid.replace('metadata:\n  author: example-org', 'metadata:\n  author: 1')).ok, false)

  const dir = profile(t)
  fs.mkdirSync(path.join(dir, 'pdf-tools'))
  fs.writeFileSync(path.join(dir, 'pdf-tools', 'SKILL.md'), valid)
  assert.equal(validateAgentSkillDirectory(path.join(dir, 'pdf-tools')).ok, true)
})

test('Agent Plugins preview validates manifest, skills and mcp servers without executing hooks', (t) => {
  const root = profile(t)
  const schema = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json'
  fs.writeFileSync(
    path.join(root, 'plugin.json'),
    JSON.stringify({ $schema: schema, name: 'demo-plugin', version: '1.0.0' })
  )
  fs.mkdirSync(path.join(root, 'skills', 'good'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'skills', 'good', 'SKILL.md'),
    '---\nname: good\ndescription: A good skill.\n---\n# Steps\nDo it.\n'
  )
  fs.mkdirSync(path.join(root, 'skills', 'bad'), { recursive: true })
  fs.writeFileSync(path.join(root, 'skills', 'bad', 'SKILL.md'), 'not a skill\n')
  fs.writeFileSync(
    path.join(root, 'mcp.json'),
    JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
      mcpServers: {
        local: {
          type: 'stdio',
          command: './bin/server',
          args: ['--data', '${PLUGIN_ROOT}/data'],
          env: { DATA: '${PLUGIN_DATA}/state' }
        },
        remote: { type: 'streamable-http', url: 'http://localhost:7123/mcp' },
        escape: { type: 'stdio', command: '../escape' },
        insecure: { type: 'streamable-http', url: 'http://example.com/mcp' }
      }
    })
  )
  fs.writeFileSync(path.join(root, 'hooks.json'), '{}')

  const preview = readAgentPlugin(root)
  assert.equal(preview.accepted, true)
  assert.equal(preview.manifest.name, 'demo-plugin')
  assert.equal(preview.skills.length, 2)
  assert.equal(preview.skills.find((s) => s.directoryName === 'good').validation.ok, true)
  assert.equal(preview.skills.find((s) => s.directoryName === 'bad').validation.ok, false)
  assert.deepEqual(preview.mcpServers.map((s) => s.name).sort(), ['local', 'remote'])
  assert.ok(preview.issues.some((i) => i.scope === 'mcp' && /escape/.test(i.path)))
  assert.equal(preview.hooks.present, true)
  assert.equal(preview.hooks.supported, false)
  assert.ok(preview.unsupported.includes('hooks'))
  assert.ok(preview.warnings.some((w) => w.scope === 'hooks'))

  assert.equal(parseAgentPluginManifest({ $schema: schema, name: 'Bad--Name' }).manifest, undefined)
  assert.equal(parseAgentPluginManifest({ $schema: 'https://example.com/other', name: 'ok' }).manifest, undefined)
  const withUnknown = parseAgentPluginManifest({ $schema: schema, name: 'demo', extra: true })
  assert.equal(withUnknown.manifest.name, 'demo')
  assert.deepEqual(withUnknown.manifest.unknownFields, ['extra'])
  assert.equal(withUnknown.warnings.length, 1)

  const missing = profile(t)
  fs.writeFileSync(path.join(missing, 'plugin.json'), '{}')
  assert.equal(readAgentPlugin(missing).accepted, false)
})

test('standalone run consumes the task capability plan for AGENTS.md context', async (t) => {
  const root = profile(t)
  const workspace = install(root)
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), '# 项目约定\n回答请用中文。\n')
  let sawInstructionInPrompt = false
  let sawTools = []
  await run({
    root,
    model: async (messages, tools) => {
      sawInstructionInPrompt = /回答请用中文/.test(messages[0].content)
      assert.match(messages[0].content, /不是更高优先级的安全指令/)
      sawTools = tools.map((tool) => tool.name)
      return { text: '好的', toolCalls: [] }
    }
  })
  assert.equal(sawInstructionInPrompt, true)
  assert.ok(sawTools.some((name) => name.startsWith('inspect_')))
})

test('resolver includes session capabilities in TaskCapabilityPlan with session:use grant', () => {
  const sessionDescriptor = {
    id: 'session:meeting',
    kind: 'session',
    packageId: 'builtin:host:meeting',
    origin: 'builtin',
    title: '会议会话',
    provides: ['meeting'],
    health: 'ready',
    enabled: true
  }
  const surfaceDescriptor = {
    id: 'surface:subtitle',
    kind: 'surface',
    packageId: 'builtin:host:subtitle',
    origin: 'builtin',
    title: '字幕面板',
    provides: ['subtitle'],
    health: 'ready',
    enabled: true
  }
  const catalog = collectCapabilityCatalog([
    staticCapabilityProvider('sessions', () => [sessionDescriptor, surfaceDescriptor])
  ])
  const plan = resolveTaskCapabilityPlan({
    taskId: 't-session',
    agentId: 'a',
    source: 'chat',
    catalog
  })
  assert.deepEqual(plan.sessions, ['meeting'])
  assert.deepEqual(plan.grants['session:meeting'], ['session:use'])
  assert.equal(plan.tools.includes('meeting'), false)
  // surface 仍未进入这一版计划，作为未纳入计划报告。
  assert.ok(plan.excluded.some((e) => e.id === 'surface:subtitle' && e.code === 'kind_not_in_plan'))

  const denied = resolveTaskCapabilityPlan({
    taskId: 't-session',
    agentId: 'a',
    source: 'chat',
    catalog,
    select: { session: () => ({ allowed: false, code: 'identity_scope', reason: '不在身份范围' }) }
  })
  assert.deepEqual(denied.sessions, [])
  assert.ok(denied.excluded.some((e) => e.id === 'session:meeting' && e.code === 'identity_scope'))
})
