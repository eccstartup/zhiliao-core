import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  HAND_CONTRACT_VERSION,
  HandoffStore,
  KernelService,
  ExecutorLease,
  PerceptionManager,
  SelfStateStore,
  ToolRegistry,
  UpdateSupervisor,
  applySelfActivity,
  assessCodeReadiness,
  buildSelfModel,
  buildUpdateHandoff,
  classifyHandError,
  codeCapabilityContracts,
  collectCapabilityCatalog,
  createCapabilityGrowthDraft,
  createEvolutionFromReflection,
  createIntentFromReflection,
  createNodeCodeWorkspaceHost,
  diffCapabilityPacks,
  diffSelfModels,
  evaluateReflectionTriggers,
  evaluateReflectionFromState,
  handContractFromDescriptor,
  handContractToDescriptor,
  prepareHostGrowthApplication,
  registerCodeCapability,
  renderSelfContext,
  recoverAfterUpdate,
  registryToolDescriptors,
  runReflection,
  runStartupSelfCheck,
  defaultReflectionBudget,
  projectToolSpec,
  staticCapabilityProvider,
  toHandResult,
  validateCapabilityGrowth,
  validateHandContract,
  validateHandSet,
  verifyUpdateHandoff,
  CodeReadinessTracker
} from '../dist/index.js'

function tmp(t, prefix = 'core-self-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function contract(name, extra = {}) {
  return {
    contractVersion: HAND_CONTRACT_VERSION,
    adapterInterfaceVersion: 1,
    kind: 'tool',
    identity: {
      id: `test:tool:${name}`,
      namespace: 'test',
      name,
      description: `${name} tool`,
      provider: 'test-host',
      packageId: 'test:pack',
      origin: 'local',
      version: '1.0.0'
    },
    provides: [name],
    semantics: {
      mode: 'observe',
      readOnly: true,
      mutates: [],
      externalSideEffect: false,
      previewable: false,
      reversible: 'yes',
      safeToRetry: true,
      input: 'query',
      output: 'rows',
      effectTracking: 'none'
    },
    permissions: { scopes: [], credentials: [] },
    readiness: { declared: true, installed: true, available: true, authorized: true, verified: false },
    health: { state: 'ready', probe: { kind: 'host-observe', maxAgeMs: 60_000 } },
    invocation: { timeoutMs: 5000, cancelable: true, concurrency: 1, progress: false, partialResults: false },
    audit: { logArguments: false, redactFields: [], trace: true },
    tool: { name, risk: 'safe', source: 'builtin' },
    ...extra
  }
}

function healthyCheck(overrides = {}) {
  return runStartupSelfCheck({
    process: { ok: true },
    self: { ok: true },
    runtime: { ok: true },
    capabilities: { critical: { ok: true }, optional: { ok: true } },
    observation: { ok: true },
    ...overrides
  })
}

const ok = { attempt: 0, helper: true }

test('hand contract validates semantics, permissions and probes', () => {
  const good = contract('search')
  const result = validateHandContract(good)
  assert.equal(result.ok, true)
  assert.equal(validateHandContract({ ...good, identity: { ...good.identity, id: 'search' } }).ok, false)
  const readonlyWithSideEffect = {
    ...good,
    semantics: { ...good.semantics, externalSideEffect: true }
  }
  assert.equal(validateHandContract(readonlyWithSideEffect).ok, false)
  const unsafeProbe = {
    ...good,
    health: { state: 'ready', probe: { kind: 'host-observe', maxAgeMs: 1000, requiresNetwork: true } }
  }
  assert.equal(validateHandContract(unsafeProbe).ok, false)
  const changingReadonly = {
    ...good,
    semantics: { ...good.semantics, mode: 'act', readOnly: false },
    health: { state: 'ready', probe: { kind: 'read-only-call', maxAgeMs: 1000 } }
  }
  assert.equal(validateHandContract(changingReadonly).ok, false)
  assert.equal(validateHandContract(contract('bad', { adapterInterfaceVersion: 99 })).ok, false)
  // 不同来源不能静默重名。
  const duplicate = contract('search')
  duplicate.identity.id = 'other:tool:search'
  const set = validateHandSet([good, duplicate])
  assert.equal(set.ok, false)
  assert.match(set.errors.map((e) => e.message).join(' '), /同名能力冲突/)
})

test('hand contract projects to descriptor and tool spec and keeps result semantics', () => {
  const c = contract('search', {
    readiness: { declared: true, installed: true, available: true, authorized: false, verified: false, reason: '未授权' }
  })
  const descriptor = handContractToDescriptor(c)
  assert.equal(descriptor.id, 'test:tool:search')
  assert.equal(descriptor.enabled, false)
  assert.match(descriptor.disabledReason, /未获授权|未授权/)
  assert.equal(handContractFromDescriptor(descriptor).semantics.readOnly, true)
  const tool = projectToolSpec(c, { type: 'object', properties: {} })
  assert.equal(tool.name, 'search')
  assert.match(tool.description, /只读/)
  assert.equal(toHandResult({ callId: '1', ok: false, content: '', error: '权限不足' }).error.code, 'execution_failed')
  assert.equal(classifyHandError('权限不足').code, 'permission_denied')
  assert.equal(classifyHandError('超时').retryable, true)
  assert.equal(classifyHandError('服务不可用').code, 'service_unavailable')
})

test('self model separates declared/available/authorized/verified and renders context', () => {
  const registry = new ToolRegistry()
  registry.register(
    { name: 'search', description: 'search files', inputSchema: { type: 'object', properties: {} }, source: 'builtin', risk: 'safe' },
    async () => ({ ok: true, content: 'ok' })
  )
  const catalog = collectCapabilityCatalog([
    staticCapabilityProvider('tools', () => registryToolDescriptors(registry.list()))
  ])
  const e = contract('search', {
    readiness: { declared: true, installed: true, available: true, authorized: false, verified: false, reason: '需要确认' }
  })
  const model = buildSelfModel({
    host: { kind: 'test', version: '2.0.0' },
    identity: { id: 'main', name: '知了', purpose: '帮助用户', values: ['诚实'], coreVersion: '0.1.0' },
    contracts: [e],
    environment: {
      platform: 'darwin',
      workspace: { root: '/repo', readable: true, writable: true, vcs: 'git', branch: 'main', dirty: false, provenance: { source: 'observed' } },
      toolchains: { node: true, git: true },
      provenance: { source: 'observed' }
    },
    state: { commitments: [{ id: 'c1', title: '完成计划' }] },
    peers: [{ id: 'p1', name: '小美', role: '文档' }],
    now: 1000
  })
  const search = model.capabilities.find((c) => c.name === 'search')
  assert.equal(search.state.declared, true)
  assert.equal(search.state.available, true)
  assert.equal(search.state.authorized, false)
  assert.equal(search.state.verified, false)
  const text = renderSelfContext(model, { now: 1000 })
  assert.match(text, /自我上下文/)
  assert.match(text, /知了/)
  assert.match(text, /已知但当前不可用 \/ 未授权/)
  assert.match(text, /完成计划/)
  assert.match(text, /小美/)
  assert.match(text, /不是永久写死/)

  const authorized = buildSelfModel({
    host: { kind: 'test' },
    identity: { id: 'main', name: '知了', purpose: '帮助用户' },
    contracts: [{ ...e, readiness: { ...e.readiness, authorized: true } }],
    previous: model,
    now: 2000
  })
  const changes = diffSelfModels(model, authorized)
  assert.ok(changes.some((c) => c.kind === 'capability-state' && /已获授权/.test(c.description)))
  const verified = applySelfActivity(authorized, { name: 'search', ok: true, at: 3000 })
  assert.equal(verified.capabilities.find((c) => c.name === 'search').state.verified, true)
  assert.equal(verified.revision, authorized.revision + 1)
  const revoked = applySelfActivity(verified, {
    name: 'search',
    ok: false,
    at: 4000,
    code: 'permission_denied',
    message: '用户收回了权限'
  })
  assert.equal(revoked.capabilities.find((c) => c.name === 'search').state.authorized, false)
})

test('perception isolates providers, runs only safe probes and detects changes', async t => {
  let available = true
  const manager = new PerceptionManager({
    host: { kind: 'test', version: '1' },
    identity: { id: 'main', name: '知了' },
    freshForMs: 100,
    clock: () => 1000,
    providers: [
      {
        id: 'broken',
        snapshot() {
          throw new Error('provider down')
        }
      },
      {
        id: 'caps',
        snapshot() {
          return {
            contracts: [
              contract('read', {
                readiness: { declared: true, installed: true, available, authorized: true, verified: false }
              })
            ],
            environment: { platform: 'darwin', provenance: { source: 'observed' } }
          }
        },
        probe: {
          id: 'safe-probe',
          readOnly: true,
          triggers: ['first-contact'],
          run: () => ({ unknowns: ['探测确认未知项'] })
        }
      },
      {
        id: 'unsafe',
        snapshot: () => ({}),
        probe: {
          id: 'network-probe',
          readOnly: false,
          triggers: ['first-contact'],
          run: () => {
            throw new Error('不应执行')
          }
        }
      }
    ]
  })
  const first = await manager.observe('first-contact')
  assert.equal(first.model.capabilities.length, 1)
  assert.ok(first.issues.some((i) => i.includes('provider down')))
  assert.ok(first.issues.some((i) => i.includes('未声明为无副作用')))
  assert.deepEqual(first.probesRun, ['safe-probe'])
  assert.ok(first.model.unknowns.includes('探测确认未知项'))
  assert.equal(manager.hasFirstContact, true)
  assert.equal(first.model.revision, 1)
  available = false
  const second = await manager.observe('capability-change')
  assert.ok(second.changes.some((c) => c.kind === 'capability-state'))
  assert.equal(second.model.capabilities[0].state.available, false)
  assert.equal(manager.isFresh(1050), true)
  assert.equal(manager.isFresh(1200), false)
})

test('continuous self store migrates forward, snapshots old format and preserves unknown fields', t => {
  const root = tmp(t)
  const v1 = new SelfStateStore(root, { clock: () => 1000 })
  const init = v1.initialize({ id: 'main', name: '知了', purpose: '成长', values: ['诚实'] })
  assert.equal(init.ok, true)
  assert.equal(init.created, true)
  assert.equal(v1.initialize({ id: 'other', name: '别人' }).ok, false)
  v1.addCommitment({ id: 'c1', title: '完成自我模型', status: 'open', priority: 5, source: 'user' })
  v1.changeIdentity('purpose', '持续成长', '用户更新目标', 'user')
  assert.throws(() => v1.changeIdentity('purpose', 'x', '', 'user'), /理由和来源/)
  const state = v1.mutate((draft) => {
    draft.extensions.unknownTopLevel = { keep: true }
    draft.futureField = '保留'
  })
  assert.equal(state.extensions.unknownTopLevel.keep, true)
  assert.ok(v1.listSnapshots().length === 0)

  const v2 = new SelfStateStore(root, {
    targetVersion: 2,
    clock: () => 2000,
    migrations: [
      {
        from: 1,
        to: 2,
        migrate(doc) {
          return { ...doc, formatVersion: 2, addedInV2: true }
        }
      }
    ]
  })
  const migrated = v2.read()
  assert.equal(migrated.ok, true)
  assert.equal(migrated.migrated, true)
  assert.equal(migrated.state.formatVersion, 2)
  assert.equal(migrated.state.addedInV2, true)
  assert.equal(migrated.state.extensions.unknownTopLevel.keep, true)
  assert.equal(migrated.state.commitments[0].id, 'c1')
  assert.ok(migrated.snapshotPath)
  const snap = v2.readSnapshot(migrated.snapshotPath)
  assert.equal(snap.ok, true)
  assert.equal(snap.raw.formatVersion, 1)
  assert.equal(snap.raw.commitments[0].id, 'c1')
  // 回退后的旧内核会明确拒绝更新格式，而不会用损坏数据覆盖。
  const oldAgain = v1.read()
  assert.equal(oldAgain.ok, false)
  assert.equal(oldAgain.code, 'newer-format')

  const missingMigration = new SelfStateStore(root, { targetVersion: 3, clock: () => 3000 })
  const failed = missingMigration.read()
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'migration-failed')
})

test('reflection triggers from facts, requires evidence and chooses lowest rung', () => {
  const model = {
    capabilities: [{ id: 'builtin:tool:shell', name: 'shell', kind: 'tool', state: { available: false, authorized: false, verified: false, degraded: false } }],
    unknowns: ['网络状态未知'],
    state: {
      commitments: [{ id: 'c1', title: '提交报告', status: 'open' }],
      recentFailures: [
        { message: '超时', at: 1, code: 'timed_out' },
        { message: '超时', at: 2, code: 'timed_out' }
      ]
    }
  }
  const triggers = evaluateReflectionTriggers({
    model,
    failures: [
      { name: 'shell', message: '超时', at: 3, code: 'timed_out' },
      { name: 'shell', message: '超时', at: 4, code: 'timed_out' }
    ],
    capabilityGaps: [{ commitmentId: 'c1', capability: 'shell', reason: '不可用' }],
    stalledCommitments: [{ id: 'c1', title: '提交报告', blockedCount: 2, lastBlockedReason: '缺少依赖', updatedAt: 10 }],
    completedAction: { taskId: 't1', summary: '完成读取', at: 11 },
    idleSinceLastReflectionMs: 60 * 60_000,
    now: 100
  })
  assert.ok(triggers.some((tr) => tr.kind === 'repeated-failure' && tr.requiresModel))
  assert.ok(triggers.some((tr) => tr.kind === 'stalled-commitment'))
  assert.ok(triggers.some((tr) => tr.kind === 'capability-gap'))
  assert.ok(triggers.some((tr) => tr.kind === 'important-action' && !tr.requiresModel))
  assert.ok(triggers.some((tr) => tr.kind === 'idle'))
  assert.throws(() => createIntentFromReflection({ title: '空想', evidence: [] }), /依据/)
  assert.throws(
    () => createEvolutionFromReflection({ title: '改源码', rung: 5, evidence: [], acceptanceCriteria: ['测试通过'] }),
    /依据/
  )
  assert.throws(
    () => createEvolutionFromReflection({ title: '改源码', rung: 5, evidence: [{ kind: 'x', summary: '失败' }], acceptanceCriteria: [] }),
    /验收标准/
  )
})

test('reflection budget, outcomes and evolution lifecycle persist', async t => {
  const root = tmp(t)
  const store = new SelfStateStore(root, { clock: () => 1000 })
  const init = store.initialize({ id: 'main', name: '知了' })
  const state = init.state
  const budget = defaultReflectionBudget({ maxPerHour: 1, modelCallsRemaining: 2 })
  const trigger = { kind: 'repeated-failure', reason: '反复失败', evidence: [{ kind: 'failure', summary: 'shell 超时两次' }], requiresModel: true, severity: 'high' }
  const first = await runReflection({
    trigger,
    state,
    budget,
    now: 1000,
    reflect: async () => ({ kind: 'no-change', summary: '现有方式仍有效', reason: '重试后成功' })
  })
  assert.equal(first.ran, true)
  assert.equal(first.outcome.kind, 'no-change')
  assert.equal(first.budget.modelCallsRemaining, 1)
  const blocked = await runReflection({
    trigger,
    state,
    budget: first.budget,
    now: 2000,
    reflect: async () => {
      throw new Error('预算内一小时只能一次')
    }
  })
  assert.equal(blocked.ran, false)
  assert.match(blocked.reason, /上限/)

  const changed = await runReflection({
    trigger,
    state,
    budget: defaultReflectionBudget(),
    now: 3000,
    reflect: async () => ({
      kind: 'capability-change',
      title: '增加只读文件工具',
      need: 'declarative-capability',
      evidence: [{ kind: 'failure', summary: '缺少读取接口' }],
      expectedEffect: '可以读取工作区文本',
      cost: '低',
      risk: '只读',
      acceptanceCriteria: ['能读取测试文件', '不修改文件']
    })
  })
  assert.equal(changed.intent.rung, 3)
  assert.equal(changed.evolution.rung, 3)
  assert.equal(changed.evolution.status, 'proposed')
  const manager = new (await import('../dist/index.js')).EvolutionManager({ store, clock: () => 4000, maxAttempts: 2 })
  manager.recordReflection(changed)
  assert.equal(manager.acceptIntent(changed.intent.id).status, 'accepted')
  const started = manager.startEvolution(changed.evolution.id)
  assert.equal(started.attempts, 1)
  assert.equal(started.status, 'executing')
  const failedFirst = manager.completeEvolution(changed.evolution.id, { ok: false, failureReason: '测试失败' })
  assert.equal(failedFirst.record.status, 'accepted')
  assert.equal(failedFirst.exhausted, false)
  manager.startEvolution(changed.evolution.id)
  const failedSecond = manager.completeEvolution(changed.evolution.id, { ok: false, failureReason: '仍然失败' })
  assert.equal(failedSecond.record.status, 'failed')
  assert.equal(failedSecond.exhausted, true)
  assert.equal(failedSecond.record.failureReasons.length, 2)
  store.addCommitment({ id: 'c1', title: '提交报告', status: 'open', priority: 1, source: 'user' })
  assert.equal(manager.noteCommitmentBlocked('c1', '缺少依赖').blockedCount, 1)
  assert.equal(manager.noteCommitmentBlocked('c1', '缺少依赖').blockedCount, 2)
  const fromState = evaluateReflectionFromState(store.read().state, { now: 5000 })
  assert.ok(fromState.some((tr) => tr.kind === 'stalled-commitment'))
})

test('declarative growth computes diffs and validates without installing', () => {
  const before = {
    tools: [{ name: 'list_files', description: '列文件', source: 'list' }],
    skills: ['---\nname: old\ndescription: 旧技能\n---\n旧内容']
  }
  const skill = '---\nname: pick\ndescription: 挑出需要的行\n---\n使用筛选工具'
  const draft = createCapabilityGrowthDraft({
    title: '增加筛选技能',
    evidence: ['用户反复要求筛选文本'],
    changes: [
      { kind: 'skill', action: 'put', name: 'pick', content: skill },
      { kind: 'tool', action: 'put', name: 'pick_tool', recipe: { name: 'pick_tool', description: '筛行', source: 'list', contains: '.md' } }
    ],
    expectedEffect: '可以保存筛选做法',
    risk: '只读',
    acceptanceCriteria: ['技能可加载', '工具出现在能力目录'],
    now: 10
  })
  const validation = validateCapabilityGrowth(before, draft)
  assert.equal(validation.ok, true, validation.errors.join(';'))
  assert.deepEqual(validation.diff.skillsAdded, ['pick'])
  assert.deepEqual(validation.diff.toolsAdded, ['pick_tool'])
  assert.equal(validation.after.skills.includes(skill), true)
  const diff = diffCapabilityPacks(before, validation.after)
  assert.deepEqual(diff.toolsAdded, ['pick_tool'])
  assert.deepEqual(diff.skillsAdded, ['pick'])
  let installed = false
  const app = prepareHostGrowthApplication(before, draft)
  assert.equal(app.ok, true)
  assert.equal(installed, false)
  assert.equal(app.application.requiresHostApply, true)
  assert.equal(app.application.grantsPermissions, false)
  // 非法数据源 / 额外权限 / 坏技能结构。
  const bad = { ...draft, changes: [{ kind: 'tool', action: 'put', name: 'x', recipe: { name: 'x', description: 'x', source: 'shell' } }] }
  assert.equal(validateCapabilityGrowth(before, bad).ok, false)
  const badSkill = { ...draft, changes: [{ kind: 'skill', action: 'put', name: 'pick', content: 'no frontmatter' }] }
  assert.equal(validateCapabilityGrowth(before, badSkill).ok, false)
  const extra = { ...draft, changes: [{ kind: 'tool', action: 'put', name: 'x', recipe: { name: 'x', description: 'x', source: 'list', command: 'rm' } }] }
  assert.equal(validateCapabilityGrowth(before, extra).ok, false)
})

test('code capability package reads, searches, patches with preimages and verifies in a no-Electron host', async t => {
  const root = tmp(t, 'core-code-')
  const outside = tmp(t, 'core-code-outside-')
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello world\nsecond line\n')
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret')
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'))
  const host = createNodeCodeWorkspaceHost({
    root,
    trusted: true,
    permission: 'granted',
    allowedCommands: ['node'],
    networkAllowed: false
  })
  const registry = new ToolRegistry()
  const registered = registerCodeCapability(registry, { host, authorized: true })
  assert.equal(registered.tools.length, 7)
  for (const c of registered.contracts) assert.equal(validateHandContract(c).ok, true)
  const ctx = { taskId: 'task-1', goal: 'test', signal: AbortSignal.timeout(30000), source: 'test', agentId: 'main', hooks: {} }

  const read = await registry.execute('code_read', { path: 'a.txt' }, ctx, 'c1')
  assert.equal(read.ok, true)
  assert.match(read.content, /hello world/)
  const sha = read.meta.sha256
  assert.match(sha, /^[a-f0-9]{64}$/)

  const search = await registry.execute('code_search', { query: 'second' }, ctx, 'c2')
  assert.match(search.content, /a\.txt:2/)

  const traversal = await registry.execute('code_read', { path: '../outside.txt' }, ctx, 'c3')
  assert.equal(traversal.ok, false)
  const escape = await registry.execute('code_read', { path: 'link.txt' }, ctx, 'c4')
  assert.equal(escape.ok, false)
  const escapeWrite = await registry.execute(
    'code_apply_patch',
    { changes: [{ path: 'link.txt', kind: 'update', find: 'secret', replace: 'changed' }] },
    ctx,
    'c5'
  )
  assert.equal(escapeWrite.ok, false)
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret')

  const dry = await registry.execute(
    'code_apply_patch',
    { dryRun: true, changes: [{ path: 'a.txt', kind: 'update', find: 'hello', replace: 'hi' }] },
    ctx,
    'c6'
  )
  assert.equal(dry.ok, true)
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'hello world\nsecond line\n')
  assert.equal(dry.meta.effect.status, 'not_applied')

  const wrongPreimage = await registry.execute(
    'code_apply_patch',
    { changes: [{ path: 'a.txt', kind: 'update', find: 'hello', replace: 'hi', expectedSha256: 'deadbeef' }] },
    ctx,
    'c7'
  )
  assert.equal(wrongPreimage.ok, false)
  assert.equal(wrongPreimage.meta.effect.status, 'not_applied')
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'hello world\nsecond line\n')

  const applied = await registry.execute(
    'code_apply_patch',
    {
      changes: [
        { path: 'a.txt', kind: 'update', find: 'hello', replace: 'hi', expectedSha256: sha },
        { path: 'b.txt', kind: 'create', content: 'new file\n' }
      ],
      expectedPreimages: [{ path: 'a.txt', exists: true, sha256: sha }]
    },
    ctx,
    'c8'
  )
  assert.equal(applied.ok, true)
  assert.equal(applied.meta.effect.status, 'applied')
  assert.equal(applied.meta.reversible, true)
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'hi world\nsecond line\n')
  assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'new file\n')

  const duplicate = await registry.execute(
    'code_apply_patch',
    { changes: [{ path: 'a.txt', kind: 'update', find: 'l', replace: 'L' }] },
    ctx,
    'c9'
  )
  assert.equal(duplicate.ok, false)

  const verify = await registry.execute(
    'code_verify',
    { checks: [{ name: 'ok', command: 'node', args: ['-e', 'process.exit(0)'] }] },
    ctx,
    'c10'
  )
  assert.equal(verify.ok, true)
  assert.match(verify.content, /验证通过/)
  const verifyFail = await registry.execute(
    'code_verify',
    { checks: [{ name: 'bad', command: 'node', args: ['-e', 'process.exit(1)'] }] },
    ctx,
    'c11'
  )
  assert.equal(verifyFail.ok, false)
  const deniedCommand = await registry.execute(
    'code_verify',
    { checks: [{ name: 'denied', command: 'python3', args: ['-c', 'pass'] }] },
    ctx,
    'c12'
  )
  assert.equal(deniedCommand.ok, false)
  assert.match(deniedCommand.content, /不在宿主允许列表/)
})

test('code readiness separates environment confirmation from permission confirmation', async () => {
  const base = {
    root: '/repo',
    readable: true,
    writable: true,
    vcs: 'git',
    branch: 'main',
    isolation: false,
    isolatedWorktree: false,
    trusted: true,
    toolchains: { node: true, git: true },
    validationAvailable: true,
    networkAllowed: false,
    permission: 'unknown'
  }
  const fake = (overrides = {}) => ({
    describe: async () => ({ ...base, ...overrides }),
    readFile: async () => {},
    listFiles: async () => [],
    search: async () => [],
    applyPatch: async () => {},
    diff: async () => ({ ok: true, text: '' }),
    run: async () => ({ ok: true, command: 'x', args: [], cwd: '/repo', exitCode: 0, stdout: '', stderr: '', durationMs: 1 })
  })
  const preparing = await assessCodeReadiness(fake(), {})
  assert.equal(preparing.state, 'preparing')
  assert.equal(preparing.allowsEditing, false)
  const unauthorized = await assessCodeReadiness(fake(), { authorized: false })
  assert.equal(unauthorized.state, 'blocked')
  assert.equal(unauthorized.allowsEditing, false)
  const ready = await assessCodeReadiness(fake({ permission: 'granted' }), {
    authorized: true,
    requireToolchains: ['node'],
    requireValidation: true,
    requireNetwork: false
  })
  assert.equal(ready.state, 'ready')
  assert.equal(ready.allowsEditing, true)
  const blocked = await assessCodeReadiness(fake({ writable: false, permission: 'granted' }), { authorized: true })
  assert.equal(blocked.state, 'blocked')
  assert.ok(blocked.blockers.some((b) => b.id === 'workspace-writable'))
  const degraded = await assessCodeReadiness(fake(), { authorized: true, requireNetwork: true })
  assert.equal(degraded.state, 'blocked')
  const evolution = await assessCodeReadiness(fake({ isolatedWorktree: false, permission: 'granted' }), {
    mode: 'evolution',
    authorized: true
  })
  assert.equal(evolution.state, 'blocked')
  assert.ok(evolution.blockers.some((b) => b.id === 'isolated-worktree'))
  const evolutionReady = await assessCodeReadiness(
    fake({ isolatedWorktree: true, permission: 'granted', trusted: true }),
    { mode: 'evolution', authorized: true }
  )
  assert.equal(evolutionReady.state, 'ready')
  let isolate = true
  const trackerHost = fake({ isolatedWorktree: true, permission: 'granted' })
  trackerHost.describe = async () => ({ ...base, isolatedWorktree: isolate, permission: 'granted' })
  const tracker = new CodeReadinessTracker(trackerHost, { mode: 'evolution', authorized: true })
  const first = await tracker.refresh()
  assert.equal(first.readiness.state, 'ready')
  isolate = false
  const second = await tracker.refresh()
  assert.notEqual(second.readiness.state, 'ready')
  assert.equal(second.readiness.allowsEditing, false)
  assert.ok(second.changes.some((c) => c.includes('停止允许新的改动')))
})

test('handoff, recovery, unknown effects, health self-check and supervisor rollback', async t => {
  const root = tmp(t)
  const store = new SelfStateStore(path.join(root, 'self'), { clock: () => 1000 })
  const init = store.initialize({ id: 'main', name: '知了', purpose: '持续成长' })
  const before = init.state
  store.addCommitment({ id: 'c1', title: '完成自感知', status: 'open', priority: 5, source: 'user', nextStep: '补测试' })
  const stateBefore = store.read().state
  const modelBefore = buildSelfModel({
    host: { kind: 'desktop', version: '0.16.4' },
    identity: { id: 'main', name: '知了', purpose: '持续成长', coreVersion: '0.16.4' },
    environment: { platform: 'darwin', provenance: { source: 'observed' } },
    state: { commitments: [{ id: 'c1', title: '完成自感知', status: 'open' }] },
    now: 1000
  })
  const handoff = buildUpdateHandoff({
    state: stateBefore,
    kernelVersion: '0.16.4',
    previousStableVersion: '0.16.3',
    rollbackLocation: '/slots/0.16.3',
    preUpdateModel: modelBefore,
    runningWork: [{ id: 'task-1', title: '写测试', status: 'running' }],
    candidate: { version: '0.16.5', branch: 'evolution/self', commit: 'abc123', expectedChange: '增加自我上下文' },
    unknownExternalEffects: [
      { id: 'e1', capability: 'git_push', description: '推送候选分支', at: 900, effectId: 'op-1' },
      { id: 'e2', capability: 'shell', description: '删除临时文件', at: 901, effectId: 'op-2' }
    ]
  })
  assert.equal(verifyUpdateHandoff(handoff).ok, true)
  const tampered = { ...handoff, kernelVersion: '9.9.9' }
  assert.equal(verifyUpdateHandoff(tampered).ok, false)
  const handoffs = new HandoffStore(path.join(root, 'handoff'))
  handoffs.write(handoff)
  const modelAfter = buildSelfModel({
    host: { kind: 'desktop', version: '0.16.5' },
    identity: { id: 'main', name: '知了', purpose: '持续成长', coreVersion: '0.16.5' },
    contracts: [contract('new_tool')],
    environment: { platform: 'darwin', provenance: { source: 'observed' } },
    state: { commitments: [{ id: 'c1', title: '完成自感知', status: 'open' }] },
    now: 2000
  })
  const report = await recoverAfterUpdate({
    store,
    handoffs,
    kernelVersion: '0.16.5',
    now: 2000,
    host: {
      async checkUnknownEffect(effect) {
        return effect.id === 'e1'
          ? { status: 'applied', note: '远端分支已存在提交 abc123' }
          : { status: 'not_applied', note: '临时文件仍存在' }
      },
      async perceive() {
        return modelAfter
      },
      async verifyExpectedChange() {
        return { ok: true, note: '自我上下文已出现在提示中' }
      }
    }
  })
  assert.equal(report.ok, true)
  assert.equal(report.identityContinuous, true)
  assert.equal(report.unknownEffectsRemaining.length, 0)
  assert.equal(report.expectedChange.ok, true)
  assert.ok(report.changes.some((c) => c.kind === 'capability-added'))
  assert.ok(report.nextActions.some((a) => a.includes('补测试')))
  assert.equal(handoffs.exists(), false)
  assert.ok(report.archivedHandoff)

  // 未核对出的未知副作用保留现场，不能自动重放。
  const second = new HandoffStore(path.join(root, 'handoff2'))
  second.write(handoff)
  const report2 = await recoverAfterUpdate({
    store,
    handoffs: second,
    kernelVersion: '0.16.5',
    now: 3000,
    host: {
      async checkUnknownEffect() {
        return { status: 'unknown', note: '远端不可达' }
      },
      async perceive() {
        return modelAfter
      },
      async verifyExpectedChange() {
        return { ok: false, note: '没有观察到新工具' }
      }
    }
  })
  assert.equal(report2.ok, false)
  assert.equal(report2.unknownEffectsRemaining.length, 2)
  assert.ok(report2.manualAttention.some((m) => m.includes('不能自动重放')))
  assert.equal(second.exists(), true)
  assert.ok(report2.nextActions.some((a) => a.includes('核对结果未知')))

  // 没有交接时正常启动。
  const fresh = new HandoffStore(path.join(root, 'handoff3'))
  const normal = await recoverAfterUpdate({
    store,
    handoffs: fresh,
    kernelVersion: '0.16.5',
    host: { async checkUnknownEffect() { return { status: 'not_applied' } }, perceive: () => modelAfter }
  })
  assert.equal(normal.ok, true)
  assert.equal(normal.handoff, undefined)

  // 分层健康：外部故障只降级，不误回退版本。
  const healthy = healthyCheck()
  assert.equal(healthy.verdict, 'healthy')
  assert.equal(healthy.rollbackRecommended, false)
  const external = healthyCheck({
    runtime: { ok: false, failures: [{ message: '模型服务断网', cause: 'external' }] }
  })
  assert.equal(external.verdict, 'degraded')
  assert.equal(external.rollbackRecommended, false)
  assert.equal(external.externalFailures.length, 1)
  const versionFailure = healthyCheck({
    self: { ok: false, failures: [{ message: '无法读取旧状态', cause: 'version' }] }
  })
  assert.equal(versionFailure.verdict, 'failed')
  assert.equal(versionFailure.rollbackRecommended, true)
  const optionalFailure = healthyCheck({
    capabilities: { critical: { ok: true }, optional: { ok: false, detail: '可选扩展崩溃' } }
  })
  assert.equal(optionalFailure.verdict, 'degraded')
  assert.equal(optionalFailure.rollbackRecommended, false)
  const observationFailure = healthyCheck({
    observation: { ok: false, failures: [{ message: '仅新版本出现崩溃', cause: 'version' }] }
  })
  assert.equal(observationFailure.rollbackRecommended, true)

  // 监督者：观察期、激活、回退与隔离。
  let now = 1000
  const supervisor = new UpdateSupervisor({
    statePath: path.join(root, 'supervisor.json'),
    clock: () => now,
    observationWindowMs: 100,
    maxCandidateFailures: 2
  })
  supervisor.registerCurrent({ id: 'v1', version: '0.16.4', path: '/slots/v1' })
  supervisor.registerCandidate({ id: 'v2', version: '0.16.5', path: '/slots/v2' })
  assert.equal(supervisor.canWriteIdentity('v2'), false)
  assert.equal(supervisor.canWriteIdentity('v1'), true)
  const observe = supervisor.reportCandidateHealth('v2', healthy)
  assert.equal(observe.action, 'observe')
  assert.equal(supervisor.promoteCandidate('v2').action, 'none')
  now += 200
  assert.equal(supervisor.promoteCandidate('v2').action, 'activate')
  assert.equal(supervisor.current.current, 'v2')
  assert.equal(supervisor.current.stable, 'v1')
  assert.equal(supervisor.canWriteIdentity('v2'), true)
  const rollback = supervisor.reportActiveHealth('v2', versionFailure)
  assert.equal(rollback.action, 'rollback')
  assert.equal(supervisor.current.current, 'v1')
  assert.match(supervisor.current.lastRollbackReason, /无法读取旧状态/)

  // 候选连续失败 → 隔离，不再无限重启坏版本。
  supervisor.registerCandidate({ id: 'v3', version: '0.16.6', path: '/slots/v3' })
  supervisor.noteLaunch('v3')
  const firstFail = supervisor.reportCandidateHealth('v3', versionFailure)
  assert.equal(firstFail.action, 'rollback')
  const secondFail = supervisor.reportCandidateHealth('v3', versionFailure)
  assert.equal(secondFail.action, 'quarantine')
  assert.equal(supervisor.current.candidate, undefined)
  const status = supervisor.status()
  assert.ok(status.quarantined.some((q) => q.id === 'v3'))
  // 外部故障不会让候选或活动版本被回退。
  supervisor.registerCandidate({ id: 'v4', version: '0.16.7', path: '/slots/v4' })
  assert.equal(supervisor.reportCandidateHealth('v4', external).action, 'observe')
  now += 200
  assert.equal(supervisor.promoteCandidate('v4').action, 'activate')
  assert.equal(supervisor.reportActiveHealth('v4', external).action, 'none')
  assert.equal(supervisor.current.current, 'v4')
})

test('executor lease enforces a single identity writer and records explicit user stop', async t => {
  let now = 1000
  let alive = true
  const root = tmp(t)
  const opts = { ttlMs: 100, clock: () => now, pidAlive: () => alive }
  const first = new ExecutorLease(root, { pid: 111, kernelVersion: '1', identityId: 'main' }, opts)
  const a1 = first.acquire()
  assert.equal(a1.ok, true)
  const second = new ExecutorLease(root, { pid: 222, identityId: 'main' }, opts)
  const blocked = second.acquire()
  assert.equal(blocked.ok, false)
  assert.match(blocked.reason, /只能作为客户端/)
  now += 200
  const takeover = second.acquire()
  assert.equal(takeover.ok, true)
  assert.match(takeover.takeover.reason, /过期/)
  assert.equal(first.renew().ok, false)
  assert.equal(second.renew().ok, true)
  assert.equal(second.release('user'), true)
  const stopped = ExecutorLease.stoppedReason(root)
  assert.equal(stopped.reason, 'user')
  // 用户主动停止的语义与崩溃不同；监督者可据此不自动拉起。
  const third = new ExecutorLease(root, { pid: 333, identityId: 'main' }, opts)
  alive = true
  const restarted = third.acquire()
  assert.equal(restarted.ok, true)
  assert.match(restarted.takeover.reason, /已释放（user）/)
  alive = false
  const fourth = new ExecutorLease(root, { pid: 444, identityId: 'main' }, opts)
  const crashed = fourth.acquire()
  assert.equal(crashed.ok, true)
  assert.match(crashed.takeover.reason, /进程已不存在/)

  const serviceRoot = tmp(t, 'core-service-')
  const service = new KernelService({
    root: serviceRoot,
    identityId: 'main',
    kernelVersion: '0.16.5',
    hostType: 'test',
    clock: () => now
  })
  const started = service.start()
  assert.equal(started.ok, true)
  assert.equal(service.heartbeat({ degraded: ['shell'], currentVersion: '0.16.5' }), true)
  const serviceStatus = KernelService.readStatus(serviceRoot)
  assert.equal(serviceStatus.degraded[0], 'shell')
  const competing = new KernelService({
    root: serviceRoot,
    identityId: 'main',
    kernelVersion: '0.16.5',
    hostType: 'test',
    clock: () => now,
    pid: process.pid
  })
  const competingStart = competing.start()
  assert.equal(competingStart.ok, false)
  service.stop('user')
  const stoppedStatus = KernelService.readStatus(serviceRoot)
  assert.equal(stoppedStatus.userStopped, true)
  assert.equal(stoppedStatus.stopReason, 'user')
  assert.equal(ExecutorLease.stoppedReason(serviceRoot).reason, 'user')
})

test('standalone run injects self context and persists continuous self', async t => {
  const { run, install, SELF_TASK } = await import('../dist/index.js')
  const root = tmp(t, 'core-standalone-')
  install(root)
  let firstSystem = ''
  let round = 0
  const result = await run({
    root,
    model: async (messages, tools) => {
      round++
      if (round === 1) {
        assert.equal(messages.at(-1).content, SELF_TASK)
        firstSystem = messages[0].content
        const inspect = tools.find((tool) => tool.name.startsWith('inspect_'))
        assert.ok(inspect)
        return { text: '', toolCalls: [{ id: 'call-1', name: inspect.name, args: {} }] }
      }
      return { text: '完成一次自检', toolCalls: [] }
    }
  })
  assert.equal(result, '完成一次自检')
  assert.match(firstSystem, /自我上下文/)
  assert.match(firstSystem, /我现在能做什么/)
  assert.match(firstSystem, /我在哪里/)
  assert.match(firstSystem, /根据宿主观察自动生成/)
  const store = new SelfStateStore(path.join(root, 'self'))
  const read = store.read()
  assert.equal(read.ok, true)
  assert.ok(read.state.selfModelHistory.length >= 1)
  assert.equal(read.state.lastCompleted.summary, '完成一次自检')
  const lastModel = read.state.selfModelHistory.at(-1).model
  const inspect = lastModel.capabilities.find((c) => c.name.startsWith('inspect_'))
  assert.equal(inspect.state.verified, true)
  // 第二次运行按新事实开始，而不是把第一次接入时的认识写死。
  let secondSystem = ''
  await run({
    root,
    model: async (messages) => {
      secondSystem = messages[0].content
      return { text: '第二次完成', toolCalls: [] }
    }
  })
  assert.match(secondSystem, /自我上下文/)
  assert.match(secondSystem, /最近验证过/)
  const readAgain = store.read()
  assert.ok(readAgain.state.revision > read.state.revision)
})

test('an empty capability snapshot removes stale tools and activity never mutates history', async () => {
  const host = { kind: 'standalone', version: '1' }
  const identity = { id: 'main', name: '测试' }
  const previous = buildSelfModel({ host, identity, contracts: [contract('old_tool')] })
  const copy = structuredClone(previous)
  const updated = buildSelfModel({
    host, identity, previous, activities: [{ name: 'old_tool', at: 99, ok: true }]
  })
  assert.equal(updated.capabilities[0].lastUsedAt, 99)
  assert.deepEqual(previous, copy)
  const perception = new PerceptionManager({
    host, identity, previous, providers: [{ id: 'empty', snapshot: () => ({ descriptors: [] }) }]
  })
  assert.deepEqual((await perception.observe('capability-change')).model.capabilities, [])
})

test('update recovery isolates identities, preserves completion and keeps handoff on write failure', async t => {
  const root = tmp(t)
  const store = new SelfStateStore(path.join(root, 'self'))
  const other = new SelfStateStore(path.join(root, 'other'))
  const identity = { id: 'main', name: '知了', purpose: '测试' }
  store.initialize(identity)
  other.initialize({ ...identity, id: 'other' })
  store.recordResume({ at: 1, taskId: 'done', note: '真实任务' })
  const state = store.read().state
  const handoffs = new HandoffStore(path.join(root, 'update'))
  let checks = 0
  const host = {
    checkUnknownEffect() { checks++; return { status: 'applied' } },
    perceive: () => buildSelfModel({ host: { kind: 'desktop' }, identity })
  }
  const args = { host, store, handoffs, kernelVersion: '2' }
  const failed = await recoverAfterUpdate({ ...args, host: { ...host, perceive() { throw new Error('offline') } } })
  assert.equal(failed.ok, false)
  handoffs.write(buildUpdateHandoff({
    state, kernelVersion: '1',
    unknownExternalEffects: [{ id: 'old', capability: 'save', description: '保存', at: 1 }]
  }))
  assert.equal((await recoverAfterUpdate({ ...args, store: other })).ok, false)
  assert.equal(checks, 0)
  const write = store.recordSelfModel
  store.recordSelfModel = () => { throw new Error('disk full') }
  assert.equal((await recoverAfterUpdate(args)).ok, false)
  assert.ok(handoffs.exists())
  store.recordSelfModel = write
  assert.equal((await recoverAfterUpdate(args)).ok, true)
  assert.deepEqual(store.read().state.lastCompleted, state.lastCompleted)
})

test('a former lease holder cannot overwrite successor status on shutdown', t => {
  let now = 1
  const root = tmp(t)
  const options = { root, identityId: 'main', kernelVersion: '1', hostType: 'test', clock: () => now }
  const first = new KernelService(options)
  const second = new KernelService(options)
  assert.ok(first.start().ok)
  now += 60_000
  assert.ok(second.start().ok)
  const current = KernelService.readStatus(root)
  first.stop('user')
  assert.deepEqual(KernelService.readStatus(root), current)
  second.stop()
})
