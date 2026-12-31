import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildExtensionAcquisitionPlan,
  collectExtensionPermissions,
  contractsWithHostFacts,
  missingExtensionPermissions,
  requiredExtensionPermissions,
  EvolutionManager,
  SelfStateStore,
  ToolRegistry,
  validateExtensionManifest
} from '../dist/index.js'
import {
  ExtensionRuntime,
  buildExtensionSandbox,
  createModelExtensionAuthor,
  defaultExtensionPolicy,
  detectExtensionSandboxCapabilities,
  parseReflectionOutcome,
  readExtensionPolicy,
  readExtensionManifest,
  reconcileExtensionGrowthApproval,
  runtimePolicy,
  runExtensionGrowth,
  runStandaloneSupervisor,
  StandaloneRuntime
} from '../dist/runtime/index.js'

function tmp(t, prefix = 'core-ext-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function contract(id, name, extra = {}) {
  return {
    contractVersion: 1,
    adapterInterfaceVersion: 1,
    kind: 'tool',
    identity: {
      id: `${id}:tool:${name}`,
      namespace: id,
      name,
      description: `${name} tool`,
      provider: 'test-publisher',
      packageId: id,
      origin: 'generated',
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
      input: 'args',
      output: 'text',
      effectTracking: 'none'
    },
    permissions: { scopes: [], credentials: [] },
    readiness: { declared: true, installed: false, available: false, authorized: false, verified: false },
    health: { state: 'ready' },
    invocation: { timeoutMs: 5000, cancelable: true, concurrency: 1, progress: false, partialResults: false },
    audit: { logArguments: false, redactFields: [], trace: true },
    tool: { name, risk: 'safe', source: 'custom' },
    ...extra
  }
}

function manifest(id, version, tools, extra = {}) {
  const scopes = []
  return {
    formatVersion: 1,
    id,
    name: id.split(':')[1] ?? id,
    version,
    description: `${id} extension`,
    runtime: { kind: 'node', entry: 'main.mjs' },
    permissions: { scopes, credentials: [] },
    tools: tools.map((tool) => ({
      contract: tool.contract ?? tool,
      inputSchema: tool.inputSchema ?? {
        type: 'object',
        properties: {
          name: { type: 'string' },
          path: { type: 'string' },
          shouldFail: { type: 'boolean' }
        },
        additionalProperties: false
      }
    })),
    ...extra
  }
}

function helloEntry(version = '1') {
  return [
    'export async function createExtension(context) {',
    '  return {',
    '    tools: {',
    `      hello: async (args) => ({ ok: true, content: 'hi ' + (args.name ?? '') + ' v${version}' }),`,
    '      slow: async () => { await new Promise((resolve) => setTimeout(resolve, 10000)); return { ok: true, content: "late" } },',
    '      crash: async () => { process.exit(3); return { ok: true, content: "never" } },',
    '      boom: async () => { throw new Error("tool exploded") },',
    '      read_secret: async (args) => {',
    '        const fs = await import("node:fs")',
    '        return { ok: true, content: fs.readFileSync(args.path, "utf8") }',
    '      }',
    '    }',
    '  }',
    '}',
    ''
  ].join('\n')
}

function writeExtension(dir, m, entry = helloEntry()) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2))
  fs.writeFileSync(path.join(dir, 'main.mjs'), entry)
  return dir
}

function helloManifest(id = 'ext:hello', version = '1.0.0', extra = {}) {
  const secondContract = extra.secondContract
  delete extra.secondContract
  const tools = [contract(id, 'hello')]
  if (secondContract) tools.push(secondContract)
  return manifest(id, version, tools, { checks: [{ name: 'greets', tool: 'hello', args: { name: 'world' } }], ...extra })
}

function fullManifest(id = 'ext:hello', version = '1.0.0') {
  return manifest(
    id,
    version,
    [
      contract(id, 'hello'),
      contract(id, 'boom'),
      contract(id, 'crash'),
      contract(id, 'slow', {
        invocation: { timeoutMs: 5000, cancelable: true, concurrency: 1, progress: false, partialResults: false }
      }),
      contract(id, 'read_secret')
    ],
    { checks: [{ name: 'greets', tool: 'hello', args: { name: 'world' } }] }
  )
}

function registerAndCall(runtime, name, args = {}) {
  const registry = new ToolRegistry()
  runtime.attach(registry)
  return registry
    .execute(
      name,
      args,
      { taskId: 'task-1', goal: 'test', signal: new AbortController().signal, source: 'test', hooks: {} },
      'call-1'
    )
    .then((result) => ({ registry, result }))
}

test('extension manifest validates unified hand contract, namespace and safe paths', () => {
  const good = helloManifest()
  assert.equal(validateExtensionManifest(good).ok, true)

  const badVersion = helloManifest('ext:bad', '1.0.0', { formatVersion: 99 })
  assert.equal(validateExtensionManifest(badVersion).ok, false)

  const badNamespace = structuredClone(good)
  badNamespace.tools[0].contract.identity.namespace = 'ext:other'
  const ns = validateExtensionManifest(badNamespace)
  assert.equal(ns.ok, false)
  assert.ok(ns.errors.some((e) => /namespace/.test(e.path)))

  const badEntry = structuredClone(good)
  badEntry.runtime.entry = '../escape.mjs'
  assert.equal(validateExtensionManifest(badEntry).ok, false)

  const badContract = structuredClone(good)
  badContract.tools[0].contract.contractVersion = 9
  assert.equal(validateExtensionManifest(badContract).ok, false)

  const duplicate = structuredClone(good)
  duplicate.tools.push(structuredClone(good.tools[0]))
  const dup = validateExtensionManifest(duplicate)
  assert.equal(dup.ok, false)
  assert.ok(dup.errors.some((e) => /重复/.test(e.message)))

  const credentialValue = structuredClone(good)
  credentialValue.permissions.credentials = ['github']
  credentialValue.permissions.scopes = [{ kind: 'credential', scope: 'github', access: 'use', required: true, value: 'secret' }]
  assert.equal(validateExtensionManifest(credentialValue).ok, false)
})

test('extension permissions use access and path coverage semantics', () => {
  const id = 'ext:perm'
  const permissioned = helloManifest(id)
  permissioned.tools[0].contract.permissions = {
    scopes: [{ kind: 'filesystem', scope: 'workspace', access: 'read', required: true }],
    credentials: []
  }
  permissioned.permissions = {
    scopes: [{ kind: 'filesystem', scope: 'workspace', access: 'read', required: true }],
    credentials: []
  }
  const collected = collectExtensionPermissions(permissioned)
  assert.equal(collected.scopes.length, 1)
  assert.equal(requiredExtensionPermissions(permissioned).length, 1)

  const required = requiredExtensionPermissions(permissioned)
  assert.equal(
    missingExtensionPermissions(required, [
      { kind: 'filesystem', scope: 'workspace', access: 'write', required: false }
    ]).length,
    0,
    '写权限覆盖读权限'
  )
  assert.equal(
    missingExtensionPermissions(required, [
      { kind: 'filesystem', scope: 'workspace', access: 'read', required: false }
    ]).length,
    0
  )
  assert.equal(
    missingExtensionPermissions(
      [{ kind: 'network', scope: 'api.example.com', access: 'connect', required: true }],
      []
    ).length,
    1
  )
  assert.equal(
    missingExtensionPermissions(
      [{ kind: 'filesystem', scope: 'path:/repo/sub', access: 'read', required: true }],
      [{ kind: 'filesystem', scope: 'path:/repo', access: 'read', required: false }]
    ).length,
    0,
    '父目录授权覆盖子路径'
  )
  assert.equal(
    missingExtensionPermissions(
      [{ kind: 'filesystem', scope: 'path:/other', access: 'read', required: true }],
      [{ kind: 'filesystem', scope: 'path:/repo', access: 'read', required: false }]
    ).length,
    1
  )
})

test('host facts override declared readiness and health', () => {
  const m = helloManifest()
  const contracts = contractsWithHostFacts(m, {
    installed: true,
    available: false,
    authorized: false,
    verified: false,
    disabled: true,
    disabledReason: '已停用',
    reason: '扩展进程已退出',
    health: 'error',
    healthReason: '扩展进程已退出'
  })
  assert.equal(contracts.length, 1)
  assert.equal(contracts[0].readiness.available, false)
  assert.equal(contracts[0].readiness.authorized, false)
  assert.equal(contracts[0].readiness.disabled, true)
  assert.equal(contracts[0].health.state, 'error')
  assert.equal(m.tools[0].contract.readiness.installed, false, '声明对象本身不被修改')

  assert.equal(typeof ExtensionRuntime, 'function')
  assert.equal(typeof defaultExtensionPolicy, 'function')
})

test('acquisition plan only starts from evidence at rung 4', () => {
  const base = {
    id: 'evo_1',
    title: '能读写 Parquet 文件',
    rung: 4,
    evidence: ['任务需要读取 parquet 文件，但当前没有合适工具'],
    acceptanceCriteria: ['能读取示例 parquet 并返回行数'],
    status: 'proposed',
    attempts: 0,
    failureReasons: [],
    expectedEffect: '能读取示例 parquet 并返回行数',
    createdAt: 1,
    updatedAt: 1,
    decidedBy: 'kernel',
    source: 'reflection'
  }
  const ok = buildExtensionAcquisitionPlan({
    evolution: base,
    gap: { capability: '读取 Parquet 文件', reason: '没有能解析 parquet 的工具' }
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.plan.constraints.isolatedVerification, true)
  assert.equal(ok.plan.constraints.requireUserApprovalForNewPermissions, true)
  assert.ok(ok.plan.evidence.length >= 2)

  const low = buildExtensionAcquisitionPlan({ evolution: { ...base, rung: 3 } })
  assert.equal(low.ok, false)
  assert.ok(low.errors.some((e) => /低于第 4 层/.test(e)))

  const noCriteria = buildExtensionAcquisitionPlan({ evolution: { ...base, acceptanceCriteria: [] } })
  assert.equal(noCriteria.ok, false)

  const noEvidence = buildExtensionAcquisitionPlan({ evolution: { ...base, evidence: [] } })
  assert.equal(noEvidence.ok, false)
})

test('runtime installs, verifies, calls, disables, re-enables and uninstalls in a separate process', async (t) => {
  const root = tmp(t)
  const source = writeExtension(path.join(root, 'source'), fullManifest())
  const runtime = new ExtensionRuntime({
    root: path.join(root, 'state'),
    workspaceRoot: path.join(root, 'workspace')
  })
  t.after(() => runtime.close())
  await runtime.initialize()
  const installed = await runtime.installFromDirectory(source)
  assert.equal(installed.ok, true, JSON.stringify(installed))
  assert.equal(installed.activated, true)
  assert.equal(installed.verification.ok, true)
  assert.equal(installed.verification.checks.length, 1)

  const { registry, result } = await registerAndCall(runtime, 'hello', { name: 'world' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.content, 'hi world v1')
  assert.equal(registry.has('hello'), true)

  const throwing = await registerAndCall(runtime, 'boom')
  assert.equal(throwing.result.ok, false)
  assert.match(throwing.result.error, /tool exploded/)
  assert.equal(runtime.list()[0].status, 'active', '工具抛错不杀死扩展进程')

  const disabled = await runtime.disable('ext:hello')
  assert.equal(disabled.ok, true)
  assert.equal(registry.has('hello'), false, '停用后从已挂载的工具表移除')
  assert.equal(runtime.list()[0].status, 'disabled')
  assert.equal((await registerAndCall(runtime, 'hello')).result.ok, false)

  const enabled = await runtime.activate('ext:hello')
  assert.equal(enabled.ok, true)
  assert.equal((await registerAndCall(runtime, 'hello', { name: 'again' })).result.content, 'hi again v1')

  const uninstalled = await runtime.uninstall('ext:hello')
  assert.equal(uninstalled.ok, true)
  assert.equal(uninstalled.removedVersions.length, 1)
  assert.equal(runtime.list().length, 0)
  assert.equal(registry.has('hello'), false)
  assert.equal(fs.existsSync(path.join(root, 'state', 'installed', 'ext__hello')), false)
})

test('extension state persists and re-mounts after runtime restart', async (t) => {
  const root = tmp(t)
  const source = writeExtension(path.join(root, 'source'), helloManifest())
  const stateRoot = path.join(root, 'state')
  const first = new ExtensionRuntime({ root: stateRoot, workspaceRoot: path.join(root, 'workspace') })
  await first.initialize()
  const installed = await first.installFromDirectory(source)
  assert.equal(installed.ok, true)
  await first.close()

  const second = new ExtensionRuntime({ root: stateRoot, workspaceRoot: path.join(root, 'workspace') })
  t.after(() => second.close())
  await second.initialize()
  const summaries = second.list()
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].status, 'active')
  const { result } = await registerAndCall(second, 'hello', { name: 'reboot' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.content, 'hi reboot v1')
})

test('extension crash is isolated, marks unavailable and can be restarted', async (t) => {
  const root = tmp(t)
  const source = writeExtension(path.join(root, 'source'), fullManifest())
  const runtime = new ExtensionRuntime({
    root: path.join(root, 'state'),
    workspaceRoot: path.join(root, 'workspace')
  })
  t.after(() => runtime.close())
  await runtime.initialize()
  assert.equal((await runtime.installFromDirectory(source)).ok, true)
  const { registry, result } = await registerAndCall(runtime, 'crash')
  assert.equal(result.ok, false)
  assert.match(result.error, /退出|不可用/)
  await new Promise((resolve) => setTimeout(resolve, 100))
  const summary = runtime.list()[0]
  assert.equal(summary.status, 'failed')
  assert.equal(summary.health, 'error')
  assert.equal(registry.has('hello'), false, '崩溃后不再向内核暴露该扩展工具')
  const views = runtime.describe()
  assert.equal(views[0].descriptors[0].enabled, false)
  assert.equal(views[0].descriptors[0].health, 'error')

  const restarted = await runtime.restart('ext:hello')
  assert.equal(restarted.ok, true, JSON.stringify(restarted))
  const again = await registerAndCall(runtime, 'hello', { name: 'recovered' })
  assert.equal(again.result.ok, true)
  assert.equal(again.result.content, 'hi recovered v1')
})

test('extension calls enforce timeout and cancellation without killing the kernel', async (t) => {
  const root = tmp(t)
  const id = 'ext:slow'
  const slowContract = contract(id, 'slow', { invocation: { timeoutMs: 150, cancelable: true, concurrency: 1, progress: false, partialResults: false } })
  const m = manifest(id, '1.0.0', [slowContract])
  m.checks = [{ name: 'slow-start', tool: 'slow', expectOk: false }]
  // 验证用例会等 150ms × 超时，允许失败路径；这里只验证安装后单次调用超时。
  delete m.checks
  const source = writeExtension(path.join(root, 'source'), m)
  const runtime = new ExtensionRuntime({ root: path.join(root, 'state'), workspaceRoot: path.join(root, 'workspace') })
  t.after(() => runtime.close())
  await runtime.initialize()
  assert.equal((await runtime.installFromDirectory(source)).ok, true)
  const { result } = await registerAndCall(runtime, 'slow')
  assert.equal(result.ok, false)
  assert.match(result.error, /超时/)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(runtime.list()[0].status, 'failed')
})

test('permissions outside the host policy require explicit approval and are sandboxed', async (t) => {
  const root = tmp(t)
  const secretFile = path.join(root, 'secret.txt')
  fs.writeFileSync(secretFile, 'top-secret')
  const id = 'ext:reader'
  const readContract = contract(id, 'read_secret', {
    semantics: {
      mode: 'observe',
      readOnly: true,
      mutates: [],
      externalSideEffect: false,
      previewable: false,
      reversible: 'yes',
      safeToRetry: true,
      input: 'path',
      output: 'text',
      effectTracking: 'none'
    },
    permissions: {
      scopes: [{ kind: 'filesystem', scope: `path:${secretFile}`, access: 'read', required: true }],
      credentials: []
    }
  })
  const m = manifest(id, '1.0.0', [readContract])
  m.permissions = { scopes: [{ kind: 'filesystem', scope: `path:${secretFile}`, access: 'read', required: true }], credentials: [] }
  const source = writeExtension(path.join(root, 'source'), m)
  const runtime = new ExtensionRuntime({ root: path.join(root, 'state'), workspaceRoot: path.join(root, 'workspace') })
  t.after(() => runtime.close())
  await runtime.initialize()
  const installed = await runtime.installFromDirectory(source)
  assert.equal(installed.ok, true, JSON.stringify(installed))
  assert.equal(installed.activated, false, '超出预授权范围的权限不能自动启用')
  assert.equal(installed.activation.code, 'needs_approval')
  assert.equal(installed.activation.missing.length, 1)
  const record = runtime.list()[0]
  assert.equal(record.status, 'installed')
  assert.equal(record.missingPermissions.length, 1)

  // 用户明确批准后才会授予，并真正把范围传给沙箱。
  const activated = await runtime.activate(id, { approve: true })
  assert.equal(activated.ok, true, JSON.stringify(activated))
  const { result } = await registerAndCall(runtime, 'read_secret', { path: secretFile })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.content, 'top-secret')

  // 没有声明 / 授权的路径在进程内无法读取。
  const other = path.join(root, 'other.txt')
  fs.writeFileSync(other, 'other-secret')
  const denied = await registerAndCall(runtime, 'read_secret', { path: other })
  assert.equal(denied.result.ok, false)
  assert.ok(/ERR_ACCESS_DENIED|permission|权限/i.test(denied.result.error ?? ''), denied.result.error)
})

test('network permission is gated, credentials need host values, and old runtimes reject unenforced permissions', async (t) => {
  const root = tmp(t)
  const id = 'ext:net'
  const netContract = contract(id, 'hello', {
    permissions: {
      scopes: [{ kind: 'network', scope: 'api.example.com', access: 'connect', required: true }],
      credentials: []
    }
  })
  const m = manifest(id, '1.0.0', [netContract])
  m.permissions = { scopes: [{ kind: 'network', scope: 'api.example.com', access: 'connect', required: true }], credentials: [] }
  const source = writeExtension(path.join(root, 'source'), m)
  const runtime = new ExtensionRuntime({ root: path.join(root, 'state'), workspaceRoot: path.join(root, 'workspace') })
  t.after(() => runtime.close())
  await runtime.initialize()
  const installed = await runtime.installFromDirectory(source)
  assert.equal(installed.ok, true)
  assert.equal(installed.activation.code, 'needs_approval')
  assert.equal(installed.activation.missing[0].kind, 'network')

  // 当前 Node 支持 --allow-net 时，用户批准后可以启用。
  const capabilities = detectExtensionSandboxCapabilities()
  const approved = await runtime.activate(id, { approve: true })
  if (capabilities.network) assert.equal(approved.ok, true, JSON.stringify(approved))
  else assert.equal(approved.ok, false)

  // 不支持联网强制的环境默认拒绝启用，而不是假装沙箱生效。
  const legacy = new ExtensionRuntime({
    root: path.join(root, 'state2'),
    workspaceRoot: path.join(root, 'workspace'),
    sandboxCapabilities: { ...capabilities, network: false }
  })
  t.after(() => legacy.close())
  await legacy.initialize()
  assert.equal((await legacy.installFromDirectory(source)).ok, true)
  const legacyApproved = await legacy.activate(id, { approve: true })
  assert.equal(legacyApproved.ok, false)
  assert.equal(legacyApproved.code, 'unsupported_permission')

  // 凭据只声明名字；没有宿主提供的值不能启用。
  const credId = 'ext:cred'
  const credContract = contract(credId, 'hello', {
    permissions: { scopes: [], credentials: ['github'] }
  })
  const cm = manifest(credId, '1.0.0', [credContract])
  cm.permissions = { scopes: [], credentials: ['github'] }
  const credSource = writeExtension(path.join(root, 'cred-source'), cm)
  const credRuntime = new ExtensionRuntime({ root: path.join(root, 'state3'), workspaceRoot: path.join(root, 'workspace') })
  t.after(() => credRuntime.close())
  await credRuntime.initialize()
  const credInstalled = await credRuntime.installFromDirectory(credSource, { approve: true })
  assert.equal(credInstalled.ok, true)
  assert.equal(credInstalled.activation.ok, false)
  assert.equal(credInstalled.activation.code, 'missing_credential')

  // 宿主显式允许不强制权限时才放行（仅用于已知环境）。
  const permissive = new ExtensionRuntime({
    root: path.join(root, 'state4'),
    workspaceRoot: path.join(root, 'workspace'),
    sandboxCapabilities: { ...capabilities, network: false },
    policy: { ...defaultExtensionPolicy(path.join(root, 'workspace')), allowUnenforcedPermissions: true }
  })
  t.after(() => permissive.close())
  await permissive.initialize()
  assert.equal((await permissive.installFromDirectory(source, { approve: true })).ok, true)
})

test('version rollback restores the previous working extension and versions are immutable', async (t) => {
  const root = tmp(t)
  const id = 'ext:versioned'
  const v1Source = writeExtension(path.join(root, 'v1'), helloManifest(id, '1.0.0'))
  const v1 = helloManifest(id, '1.0.0')
  v1.checks = [{ name: 'greets', tool: 'hello', args: { name: 'world' } }]
  writeExtension(path.join(root, 'v1'), v1, helloEntry('1'))
  const v2 = helloManifest(id, '2.0.0')
  v2.checks = [{ name: 'greets', tool: 'hello', args: { name: 'world' } }]
  writeExtension(path.join(root, 'v2'), v2, helloEntry('2'))
  const runtime = new ExtensionRuntime({ root: path.join(root, 'state'), workspaceRoot: path.join(root, 'workspace') })
  t.after(() => runtime.close())
  await runtime.initialize()
  const first = await runtime.installFromDirectory(path.join(root, 'v1'))
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal((await registerAndCall(runtime, 'hello', { name: 'x' })).result.content, 'hi x v1')

  const second = await runtime.installFromDirectory(path.join(root, 'v2'))
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.activated, true)
  assert.equal((await registerAndCall(runtime, 'hello', { name: 'x' })).result.content, 'hi x v2')
  const record = runtime.list()[0]
  assert.deepEqual(record.installedVersions.sort(), ['1.0.0', '2.0.0'])
  assert.equal(record.activeVersion, '2.0.0')

  // 版本不可变：同 id 同版本不同内容不能覆盖。
  const conflict = writeExtension(path.join(root, 'v2-conflict'), v2, helloEntry('conflict'))
  const rejected = await runtime.installFromDirectory(conflict)
  assert.equal(rejected.ok, false)
  assert.equal(rejected.stage, 'copy')

  const rolled = await runtime.rollback(id)
  assert.equal(rolled.ok, true, JSON.stringify(rolled))
  assert.equal(rolled.record.activeVersion, '1.0.0')
  assert.equal((await registerAndCall(runtime, 'hello', { name: 'x' })).result.content, 'hi x v1')
  const after = runtime.list()[0]
  assert.equal(after.status, 'active')
})

async function runGrowth(root, manifestObj, entry, options = {}) {
  const runtime = new ExtensionRuntime({
    root: path.join(root, 'state'),
    workspaceRoot: path.join(root, 'workspace')
  })
  const store = new SelfStateStore(path.join(root, 'self'))
  const initialized = store.initialize({ id: 'main', name: '知了', purpose: '测试自生长' })
  assert.equal(initialized.ok, true)
  const manager = new EvolutionManager({ store })
  const evolution = manager.createEvolution({
    title: '获得问候工具',
    rung: 4,
    evidence: [{ summary: '任务需要问候工具，但当前没有' }],
    acceptanceCriteria: ['能返回包含名字的问候语'],
    expectedEffect: '调用工具返回问候'
  })
  const plan = buildExtensionAcquisitionPlan({ evolution, gap: { capability: '问候', reason: '没有可用的问候工具' } })
  assert.equal(plan.ok, true)
  const authorCalls = []
  const author = async (request) => {
    authorCalls.push(request)
    if (options.failFirst && authorCalls.length === 1) {
      return { files: [{ path: 'manifest.json', content: '{}' }] }
    }
    return { files: manifestObj(request) }
  }
  const refreshed = []
  const result = await runExtensionGrowth({
    plan: plan.plan,
    runtime,
    author,
    evolution: { manager, id: evolution.id },
    refresh: (input) => {
      refreshed.push(input)
    },
    ...(options.approveNewPermissions !== undefined ? { approveNewPermissions: options.approveNewPermissions } : {})
  })
  return { runtime, manager, evolution, plan: plan.plan, result, authorCalls, refreshed }
}

test('growth loop: author writes via code workspace, verifies, installs, activates and records evolution', async (t) => {
  const root = tmp(t)
  const id = 'ext:grown'
  let refreshed
  const { runtime, manager, evolution, result, authorCalls } = await runGrowth(root, (request) => {
    const m = helloManifest(id, '1.0.0')
    const file = { path: 'manifest.json', content: JSON.stringify(m, null, 2) }
    return [file, { path: 'main.mjs', content: helloEntry('grown') }]
  }, helloEntry('grown'))
  t.after(() => runtime.close())
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.status, 'activated')
  assert.equal(result.extensionId, 'ext:grown')
  assert.equal(authorCalls.length, 1)
  assert.equal(authorCalls[0].attempt, 1)
  assert.ok(authorCalls[0].candidateDirectory.includes('attempt-1'))
  assert.ok(fs.existsSync(path.join(authorCalls[0].candidateDirectory, 'manifest.json')))
  const record = manager.get(evolution.id)
  assert.equal(record.status, 'succeeded')
  assert.match(record.verification, /已安装、验证并启用/)
  assert.equal(record.candidate.installPath, 'ext:grown@1.0.0')
  assert.equal(runtime.list()[0].status, 'active')
  assert.equal((await registerAndCall(runtime, 'hello', { name: '生命' })).result.content, 'hi 生命 vgrown')
  assert.ok(result.descriptors.some((view) => view.id === 'ext:grown'))
  void refreshed
})

test('growth loop retries with the real verification failure and then succeeds', async (t) => {
  const root = tmp(t)
  const id = 'ext:retry'
  let calls = 0
  const runtime = new ExtensionRuntime({ root: path.join(root, 'state'), workspaceRoot: path.join(root, 'workspace') })
  t.after(() => runtime.close())
  const store = new SelfStateStore(path.join(root, 'self'))
  store.initialize({ id: 'main', name: '知了', purpose: '测试重试' })
  const manager = new EvolutionManager({ store })
  const evolution = manager.createEvolution({
    title: '重试后获得工具',
    rung: 4,
    evidence: [{ summary: '缺少工具' }],
    expectedEffect: '获得可用工具',
    acceptanceCriteria: ['工具可用']
  })
  const plan = buildExtensionAcquisitionPlan({ evolution })
  assert.equal(plan.ok, true)
  const failures = []
  const result = await runExtensionGrowth({
    plan: plan.plan,
    runtime,
    evolution: { manager, id: evolution.id },
    author: async (request) => {
      calls += 1
      if (request.previousFailure) failures.push(request.previousFailure)
      if (calls === 1) {
        // manifest 无效：第一次应失败并把真实原因带进第二次请求。
        return { files: [{ path: 'manifest.json', content: '{"formatVersion":1}' }, { path: 'main.mjs', content: helloEntry() }] }
      }
      const m = helloManifest(id, '1.0.0')
      return {
        files: [
          { path: 'manifest.json', content: JSON.stringify(m, null, 2) },
          { path: 'main.mjs', content: helloEntry('retry') }
        ]
      }
    }
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.attempts, 2)
  assert.equal(calls, 2)
  assert.ok(failures.length === 1 && failures[0].includes('隔离验证失败'))
  const record = manager.get(evolution.id)
  assert.equal(record.status, 'succeeded')
  assert.ok(record.failureReasons.length >= 1)
})

test('growth loop activates within preauthorized scope when the host sets autoActivate=false', async (t) => {
  const root = tmp(t)
  const id = 'ext:explicit-activate'
  const workspaceRoot = path.join(root, 'workspace')
  const runtime = new ExtensionRuntime({
    root: path.join(root, 'state'),
    workspaceRoot,
    policy: { ...defaultExtensionPolicy(workspaceRoot), autoActivate: false }
  })
  t.after(() => runtime.close())
  const store = new SelfStateStore(path.join(root, 'self'))
  store.initialize({ id: 'main', name: '知了', purpose: '测试显式启用' })
  const manager = new EvolutionManager({ store })
  const evolution = manager.createEvolution({
    title: '在自动启用关闭时仍能获取工具',
    rung: 4,
    evidence: [{ summary: '任务需要但当前没有工具' }],
    expectedEffect: '获得问候工具',
    acceptanceCriteria: ['工具可用']
  })
  const plan = buildExtensionAcquisitionPlan({ evolution })
  assert.equal(plan.ok, true)
  const author = async () => {
    const m = helloManifest(id, '1.0.0')
    return {
      files: [
        { path: 'manifest.json', content: JSON.stringify(m, null, 2) },
        { path: 'main.mjs', content: helloEntry('explicit') }
      ]
    }
  }
  const result = await runExtensionGrowth({
    plan: plan.plan,
    runtime,
    author,
    evolution: { manager, id: evolution.id }
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(runtime.list()[0].status, 'active')
  assert.equal(manager.get(evolution.id).status, 'succeeded')
})

test('growth loop stops and reports needed permissions instead of granting them itself', async (t) => {
  const root = tmp(t)
  const id = 'ext:needs-net'
  const netContract = contract(id, 'hello', {
    permissions: { scopes: [{ kind: 'network', scope: 'api.example.com', access: 'connect', required: true }], credentials: [] }
  })
  const { runtime, manager, evolution, result } = await runGrowth(root, () => {
    const m = manifest(id, '1.0.0', [netContract])
    m.permissions = { scopes: [{ kind: 'network', scope: 'api.example.com', access: 'connect', required: true }], credentials: [] }
    return [
      { path: 'manifest.json', content: JSON.stringify(m, null, 2) },
      { path: 'main.mjs', content: helloEntry() }
    ]
  }, helloEntry())
  t.after(() => runtime.close())
  assert.equal(result.ok, false)
  assert.equal(result.status, 'needs-approval')
  assert.equal(result.missing[0].kind, 'network')
  assert.equal(runtime.list()[0].status, 'installed')
  const record = manager.get(evolution.id)
  assert.equal(record.status, 'accepted')
  assert.equal(record.pendingApproval?.extensionId, id)
  assert.equal(record.pendingApproval?.missing?.[0], 'network:api.example.com:connect')
  // 用户明确批准后，用运行时的真实 active 状态结算演化目标。
  const activation = await runtime.activate(id, { approve: true })
  assert.equal(activation.ok, true, JSON.stringify(activation))
  const reconciled = reconcileExtensionGrowthApproval({
    runtime,
    manager,
    evolution: manager.get(evolution.id)
  })
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled))
  assert.equal(manager.get(evolution.id).status, 'succeeded')
})

test('model author prompt is bounded JSON and parses fenced output', async () => {
  const requests = []
  const author = createModelExtensionAuthor({
    model: async (messages, tools) => {
      requests.push({ messages, tools })
      return {
        text: '```json\n' + JSON.stringify({ summary: 'ok', files: [{ path: 'manifest.json', content: '{}' }] }) + '\n```',
        toolCalls: []
      }
    }
  })
  const result = await author({
    plan: {
      id: 'plan',
      title: 't',
      goal: 'g',
      evidence: ['e'],
      acceptanceCriteria: ['a'],
      reason: 'r',
      requiredPermissions: [],
      constraints: { preferDeclarativeFirst: true, isolatedVerification: true, requireUserApprovalForNewPermissions: true, maxAttempts: 2 },
      createdAt: 1
    },
    attempt: 1,
    maxAttempts: 2,
    candidateDirectory: '/tmp/candidate',
    suggestedId: 'ext:t',
    preauthorizedScopes: [],
    existingTools: [],
    acceptanceCriteria: ['a']
  })
  assert.equal(result.summary, 'ok')
  assert.equal(result.files.length, 1)
  assert.equal(requests[0].tools.length, 0)
  assert.ok(requests[0].messages[0].content.includes('只能输出一个 JSON 对象'))
  assert.ok(requests[0].messages[0].content.includes('createExtension'))
  assert.ok(requests[0].messages[0].content.includes('请逐字段采用同样结构'))
  assert.ok(requests[0].messages[0].content.includes('"effectTracking"'))
  assert.ok(requests[0].messages[0].content.includes('"readiness"'))
})

test('minimal standalone runtime holds a lease, runs a tick with extension tools and persists status', async (t) => {
  const root = tmp(t)
  const id = 'ext:hello'
  // 预先安装一个启用的扩展，模拟重启后重新挂载。
  const runtime = new ExtensionRuntime({ root: path.join(root, 'extensions'), workspaceRoot: path.join(root, 'workspace') })
  await runtime.initialize()
  const source = writeExtension(path.join(root, 'source'), helloManifest(id))
  const installed = await runtime.installFromDirectory(source)
  assert.equal(installed.ok, true, JSON.stringify(installed))
  await runtime.close()

  const seenTools = []
  const model = async (messages, tools) => {
    seenTools.push(tools.map((tool) => tool.function?.name ?? tool.name))
    const hasToolResult = messages.some((message) => message.role === 'tool')
    if (!hasToolResult) {
      return {
        text: '',
        toolCalls: [{ id: 'call-1', name: 'hello', args: { name: 'service' } }]
      }
    }
    const toolMessage = messages.find((message) => message.role === 'tool')
    return { text: `extension said: ${toolMessage?.content}`, toolCalls: [] }
  }
  const service = new StandaloneRuntime({
    home: root,
    model,
    goal: '验证扩展',
    maxRounds: 3,
    intervalMs: 5,
    maxTicks: 1
  })
  const started = await service.start()
  assert.equal(started.ok, true, JSON.stringify(started))
  const status = StandaloneRuntime.readStatus(root)
  assert.equal(status.ticks, 1)
  assert.equal(status.lastTickOk, true)
  assert.equal(status.stopReason, 'shutdown')
  assert.ok(status.extensions.some((item) => item.id === id && item.status === 'active'))
  assert.ok(seenTools.some((names) => names.includes('hello')), JSON.stringify(seenTools))
  assert.ok(seenTools.some((names) => names.includes('code_workspace')), '最小运行时提供受控代码工作区')
  assert.ok(seenTools.some((names) => names.includes('code_apply_patch')))
  const events = fs.readFileSync(path.join(root, 'runtime', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(events.some((event) => event.type === 'tick'))
  assert.ok(events.some((event) => event.type === 'stop'))

  // 关闭后租约被释放；下一个服务可以接管，且仍能重新挂载同一扩展。
  const secondSeen = []
  const second = new StandaloneRuntime({
    home: root,
    model: async (messages, tools) => {
      secondSeen.push(tools.map((tool) => tool.function?.name ?? tool.name))
      return { text: 'done', toolCalls: [] }
    },
    goal: '再次启动',
    maxRounds: 1,
    intervalMs: 5,
    maxTicks: 1
  })
  const secondStarted = await second.start()
  assert.equal(secondStarted.ok, true, JSON.stringify(secondStarted))
  assert.ok(secondSeen.some((names) => names.includes('hello')))
  const finalStatus = StandaloneRuntime.readStatus(root)
  assert.equal(finalStatus.lastTickOk, true)
  assert.equal(finalStatus.stopReason, 'shutdown')
  assert.equal(finalStatus.ticks, 1, '服务状态属于当前进程；重启后的 tick 计数从本进程开始')
})

test('second service instance cannot take the executor lease while the first is running', async (t) => {
  const root = tmp(t)
  let release
  const blocking = new Promise((resolve) => {
    release = resolve
  })
  let tickStarted
  const startedTick = new Promise((resolve) => {
    tickStarted = resolve
  })
  const first = new StandaloneRuntime({
    home: root,
    model: async () => {
      tickStarted()
      await blocking
      return { text: 'blocked', toolCalls: [] }
    },
    goal: '占用租约',
    maxRounds: 1,
    intervalMs: 10,
    maxTicks: 1,
    runTimeoutMs: 5000
  })
  const firstRun = first.start()
  await startedTick
  const second = new StandaloneRuntime({
    home: root,
    model: async () => ({ text: 'should not run', toolCalls: [] }),
    goal: '不该运行',
    maxRounds: 1,
    maxTicks: 1
  })
  const secondStarted = await second.start()
  assert.equal(secondStarted.ok, false)
  assert.match(secondStarted.reason, /执行者|执行/)
  release()
  const firstResult = await firstRun
  assert.equal(firstResult.ok, true)
})

test('supervisor restarts crashes but respects explicit user stop', async (t) => {
  const root = tmp(t)
  const spawnFail = () => {
    const child = new EventEmitter()
    child.kill = () => undefined
    setImmediate(() => child.emit('exit', 1, null))
    return child
  }
  const crashed = await runStandaloneSupervisor({
    home: root,
    command: ['fake-node', 'service'],
    spawnProcess: spawnFail,
    restartDelayMs: 1,
    maxRestarts: 1
  })
  assert.equal(crashed.ok, false)
  assert.equal(crashed.restarts, 2)
  assert.match(crashed.reason, /上限/)

  // 用户主动释放了执行者租约：监督者不再拉起。
  const lockRoot = path.join(root, 'kernel-service')
  fs.mkdirSync(lockRoot, { recursive: true })
  fs.writeFileSync(
    path.join(lockRoot, 'executor.lock.json'),
    JSON.stringify({
      formatVersion: 1,
      owner: {
        id: 'owner',
        pid: 1,
        host: 'test',
        startedAt: 1,
        updatedAt: 1,
        expiresAt: 1,
        released: true,
        stopReason: 'user'
      }
    })
  )
  let spawns = 0
  const stopped = await runStandaloneSupervisor({
    home: root,
    command: ['fake-node', 'service'],
    spawnProcess: () => {
      spawns += 1
      const child = new EventEmitter()
      child.kill = () => undefined
      setImmediate(() => child.emit('exit', 0, null))
      return child
    },
    restartDelayMs: 1,
    maxRestarts: 3
  })
  assert.equal(spawns, 1)
  assert.equal(stopped.ok, true)
  assert.equal(stopped.reason, 'user-stop')
})

test('sandbox builder refuses unenforceable permissions unless host explicitly allows them', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-ext-sandbox-'))
  try {
    const extensionDir = path.join(dir, 'ext')
    const dataDir = path.join(dir, 'data')
    const runner = path.join(dir, 'runner.mjs')
    fs.mkdirSync(extensionDir, { recursive: true })
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(runner, '// runner')
    const capabilities = {
      permissionModel: false,
      permissionFlag: undefined,
      filesystem: false,
      network: false,
      childProcess: false
    }
    const denied = buildExtensionSandbox({
      extensionDir,
      dataDir,
      runnerFile: runner,
      grantedScopes: [{ kind: 'network', scope: 'api', access: 'connect', required: true }],
      capabilities
    })
    assert.equal(denied.ok, false)
    assert.match(denied.reason, /无法强制/)
    const allowed = buildExtensionSandbox({
      extensionDir,
      dataDir,
      runnerFile: runner,
      grantedScopes: [{ kind: 'network', scope: 'api', access: 'connect', required: true }],
      capabilities,
      allowUnenforcedPermissions: true
    })
    assert.equal(allowed.ok, true)
    assert.equal(allowed.enforced.network, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('manifest reader rejects symlinks and escaping entries', async (t) => {
  const root = tmp(t)
  const outside = path.join(root, 'outside.mjs')
  fs.writeFileSync(outside, 'export async function createExtension(){return {tools:{hello:async()=>({ok:true,content:"x"})}}}')
  const dir = path.join(root, 'ext')
  fs.mkdirSync(dir, { recursive: true })
  const m = helloManifest()
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m))
  fs.symlinkSync(outside, path.join(dir, 'main.mjs'))
  const read = readExtensionManifest(dir)
  assert.equal(read.ok, false)
  assert.match(read.errors.join('；'), /符号链接|普通文件|越出/)

  const runtime = new ExtensionRuntime({ root: path.join(root, 'state'), workspaceRoot: path.join(root, 'workspace') })
  t.after(() => runtime.close())
  await runtime.initialize()
  const installed = await runtime.installFromDirectory(dir)
  assert.equal(installed.ok, false)
})

test('extension state with an unknown format version is refused instead of overwritten', (t) => {
  const root = tmp(t)
  const stateRoot = path.join(root, 'state')
  fs.mkdirSync(stateRoot, { recursive: true })
  fs.writeFileSync(path.join(stateRoot, 'state.json'), JSON.stringify({ formatVersion: 99, records: {}, updatedAt: 1 }))
  assert.throws(() => new ExtensionRuntime({ root: stateRoot }), /格式版本/)
  const raw = JSON.parse(fs.readFileSync(path.join(stateRoot, 'state.json'), 'utf8'))
  assert.equal(raw.formatVersion, 99, '不覆盖未知版本状态')
})

test('standalone runtime grows an extension from a pending evolution and uses it on the next task', async (t) => {
  const root = tmp(t)
  const id = 'ext:auto'
  const store = new SelfStateStore(path.join(root, 'self'))
  store.initialize({ id: 'main', name: '知了', purpose: '测试自动获取扩展' })
  const manager = new EvolutionManager({ store })
  const evolution = manager.createEvolution({
    title: '自动获得问候工具',
    rung: 4,
    evidence: [{ summary: '任务需要问候工具，但当前没有' }],
    expectedEffect: '能对指定名字返回问候',
    acceptanceCriteria: ['扩展工具安装并可用']
  })
  const authorCalls = []
  const author = async () => {
    authorCalls.push(1)
    const m = helloManifest(id, '1.0.0')
    return {
      files: [
        { path: 'manifest.json', content: JSON.stringify(m, null, 2) },
        { path: 'main.mjs', content: helloEntry('auto') }
      ]
    }
  }
  let toolOutput = ''
  let toolCalled = false
  const model = async (messages, tools) => {
    const names = tools.map((tool) => tool.function?.name ?? tool.name)
    const toolMessage = messages.find((message) => message.role === 'tool')
    if (toolMessage) {
      toolOutput = String(toolMessage.content ?? '')
      return { text: '完成', toolCalls: [] }
    }
    if (names.includes('hello') && !toolCalled) {
      toolCalled = true
      return { text: '', toolCalls: [{ id: 'call-hello', name: 'hello', args: { name: '自动' } }] }
    }
    return { text: names.includes('hello') ? '有工具但未调用' : '等待获取能力', toolCalls: [] }
  }
  const service = new StandaloneRuntime({
    home: root,
    model,
    goal: '获得并使用问候工具',
    maxRounds: 3,
    intervalMs: 1,
    maxTicks: 2,
    growth: { enabled: true, author }
  })
  const started = await service.start()
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(authorCalls.length, 1)
  assert.equal(toolCalled, true, '第二次任务应看到并调用新扩展工具')
  assert.match(toolOutput, /hi 自动 vauto/)
  const status = StandaloneRuntime.readStatus(root)
  assert.equal(status.lastGrowth.status, 'activated')
  assert.equal(status.lastGrowth.extensionId, id)
  assert.ok(status.extensions.some((item) => item.id === id && item.status === 'active'))
  const record = manager.get(evolution.id)
  assert.equal(record.status, 'succeeded')
})

test('standalone runtime resumes an interrupted rung-4 evolution after restart', async (t) => {
  const root = tmp(t)
  const id = 'ext:resumed'
  const store = new SelfStateStore(path.join(root, 'self'))
  store.initialize({ id: 'main', name: '知了', purpose: '测试中断恢复' })
  const manager = new EvolutionManager({ store })
  const evolution = manager.createEvolution({
    title: '恢复被中断的扩展获取',
    rung: 4,
    evidence: [{ summary: '上次获取在完成前退出' }],
    expectedEffect: '重新取得问候工具',
    acceptanceCriteria: ['扩展工具安装并可用']
  })
  manager.startEvolution(evolution.id)
  assert.equal(manager.get(evolution.id).status, 'executing')
  let authors = 0
  const author = async () => {
    authors += 1
    const m = helloManifest(id, '1.0.0')
    return {
      files: [
        { path: 'manifest.json', content: JSON.stringify(m, null, 2) },
        { path: 'main.mjs', content: helloEntry('resumed') }
      ]
    }
  }
  const model = async () => ({ text: '等待能力', toolCalls: [] })
  const service = new StandaloneRuntime({
    home: root,
    model,
    goal: '继续上次的扩展获取',
    maxRounds: 1,
    intervalMs: 1,
    maxTicks: 1,
    growth: { enabled: true, author }
  })
  const started = await service.start()
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(authors, 1)
  assert.equal(manager.get(evolution.id).status, 'succeeded')
  assert.equal(StandaloneRuntime.readStatus(root).lastGrowth.status, 'activated')
})

test('standalone runtime reflects on a stalled commitment, plans an extension and grows it', async (t) => {
  const root = tmp(t)
  const id = 'ext:reflected'
  const store = new SelfStateStore(path.join(root, 'self'))
  store.initialize({ id: 'main', name: '知了', purpose: '测试反思驱动的扩展获取' })
  store.addCommitment({
    id: 'commit-hello',
    title: '需要一个问候工具',
    status: 'open',
    priority: 5,
    source: 'user',
    blockedCount: 2,
    lastBlockedReason: '当前没有能返回问候的工具'
  })
  let reflections = 0
  const reflect = async (input) => {
    reflections += 1
    assert.equal(input.trigger.kind, 'stalled-commitment')
    return {
      kind: 'capability-change',
      title: '获得问候工具',
      description: '承诺反复因为缺少问候工具无法推进',
      need: 'new-extension-code',
      evidence: input.trigger.evidence,
      expectedEffect: '能返回包含名字的问候语',
      cost: '一次模型调用',
      risk: '低',
      acceptanceCriteria: ['扩展工具安装并能在任务中调用']
    }
  }
  let authors = 0
  const author = async () => {
    authors += 1
    const m = helloManifest(id, '1.0.0')
    return {
      files: [
        { path: 'manifest.json', content: JSON.stringify(m, null, 2) },
        { path: 'main.mjs', content: helloEntry('reflected') }
      ]
    }
  }
  let toolOutput = ''
  let triggered = false
  const model = async (messages, tools) => {
    const names = tools.map((tool) => tool.function?.name ?? tool.name)
    const toolMessage = messages.find((message) => message.role === 'tool')
    if (toolMessage) {
      toolOutput = String(toolMessage.content ?? '')
      return { text: '完成', toolCalls: [] }
    }
    if (names.includes('hello') && !triggered) {
      triggered = true
      return { text: '', toolCalls: [{ id: 'call-reflected', name: 'hello', args: { name: '反思' } }] }
    }
    return { text: names.includes('hello') ? '已获得工具' : '暂时做不到', toolCalls: [] }
  }
  const service = new StandaloneRuntime({
    home: root,
    model,
    goal: '完成问候承诺',
    maxRounds: 3,
    intervalMs: 1,
    maxTicks: 2,
    growth: { enabled: true, author },
    reflection: { enabled: true, reflect, minIntervalMs: 60_000, maxPerDay: 5 }
  })
  const started = await service.start()
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(reflections, 1, '只触发一次反思（最小间隔内不重复调用模型）')
  assert.equal(authors, 1)
  assert.equal(triggered, true)
  assert.match(toolOutput, /hi 反思 vreflected/)
  const state = store.read()
  assert.equal(state.ok, true)
  if (!state.ok) return
  const evolution = state.state.evolutions.find((item) => item.title === '获得问候工具')
  assert.ok(evolution, '反思形成的演化目标应写入连续自我')
  assert.equal(evolution.rung, 4)
  assert.equal(evolution.status, 'succeeded')
  const status = StandaloneRuntime.readStatus(root)
  assert.equal(status.lastGrowth.status, 'activated')
})

test('reflection outcome parser maps model JSON to kernel outcomes and rejects invalid needs', () => {
  const trigger = {
    kind: 'capability-gap',
    reason: '缺少读取 Parquet 的能力',
    evidence: [{ kind: 'capability-gap', summary: '没有可用工具' }],
    requiresModel: true,
    severity: 'medium'
  }
  const parsed = parseReflectionOutcome(
    '```json\n' +
      JSON.stringify({
        kind: 'capabilityChange',
        title: '读取 Parquet',
        need: 'new-extension-code',
        expectedEffect: '能读取示例文件并返回行数',
        cost: '一次模型调用',
        risk: '低',
        acceptanceCriteria: ['能返回行数'],
        evidence: ['任务失败两次']
      }) +
      '\n```',
    trigger
  )
  assert.equal(parsed.kind, 'capability-change')
  assert.equal(parsed.need, 'new-extension-code')
  assert.ok(parsed.evidence.length >= 2)
  assert.ok(parsed.evidence.some((item) => item.summary.includes('任务失败两次')))

  assert.equal(parseReflectionOutcome('{"kind":"noChange","summary":"不需要改变"}', trigger).kind, 'no-change')
  assert.equal(
    parseReflectionOutcome('{"kind":"askUser","question":"允许联网吗？"}', trigger).kind,
    'ask-user'
  )
  assert.throws(
    () =>
      parseReflectionOutcome(
        JSON.stringify({
          kind: 'capabilityChange',
          title: 'x',
          need: 'make-it-up',
          expectedEffect: 'x',
          acceptanceCriteria: ['x']
        }),
        trigger
      ),
    /need 无效/
  )
  assert.throws(
    () =>
      parseReflectionOutcome(
        JSON.stringify({ kind: 'capabilityChange', title: 'x', need: 'new-extension-code' }),
        trigger
      ),
    /acceptanceCriteria/
  )
})

test('sandbox injects the command / network guard only for granted scopes and validates policy files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-ext-policy-guard-'))
  try {
    const extensionDir = path.join(dir, 'ext')
    const dataDir = path.join(dir, 'data')
    const runnerDir = path.join(dir, 'runner')
    fs.mkdirSync(extensionDir, { recursive: true })
    fs.mkdirSync(dataDir, { recursive: true })
    fs.mkdirSync(runnerDir, { recursive: true })
    const runner = path.join(runnerDir, 'runner.mjs')
    const guard = path.join(runnerDir, 'extension-guard.mjs')
    fs.writeFileSync(runner, '// runner')
    fs.writeFileSync(guard, '// guard')
    const scopes = [
      { kind: 'command', scope: 'node', access: 'execute', required: true },
      { kind: 'network', scope: 'api.example.com', access: 'connect', required: true }
    ]
    const built = buildExtensionSandbox({
      extensionDir,
      dataDir,
      runnerFile: runner,
      grantedScopes: scopes,
      commandAllowlist: ['node', 'npm test'],
      networkPolicy: { domains: ['api.example.com'] },
      guardFile: guard
    })
    assert.equal(built.ok, true)
    assert.ok(built.args.includes('--import'))
    assert.ok(built.args.includes(fs.realpathSync(guard)))
    assert.deepEqual(JSON.parse(built.env.ZHILIAO_EXTENSION_GUARD), {
      commands: ['node', 'npm test'],
      domains: ['api.example.com']
    })
    // 没有授予 command / network 时，即使策略里有更细配置也不预加载守卫。
    const withoutScopes = buildExtensionSandbox({
      extensionDir,
      dataDir,
      runnerFile: runner,
      grantedScopes: [],
      commandAllowlist: ['node'],
      networkPolicy: { domains: ['api.example.com'] },
      guardFile: guard
    })
    assert.equal(withoutScopes.args.includes('--import'), false)
    assert.equal(withoutScopes.env.ZHILIAO_EXTENSION_GUARD, undefined)
    // 代理策略只允许直连代理主机，并通过标准环境变量交给下游库。
    const proxied = buildExtensionSandbox({
      extensionDir,
      dataDir,
      runnerFile: runner,
      grantedScopes: [{ kind: 'network', scope: 'any', access: 'connect', required: true }],
      networkPolicy: { proxy: 'http://127.0.0.1:3128' },
      guardFile: guard
    })
    assert.equal(proxied.env.HTTP_PROXY, 'http://127.0.0.1:3128')
    assert.equal(proxied.env.HTTPS_PROXY, 'http://127.0.0.1:3128')
    assert.deepEqual(JSON.parse(proxied.env.ZHILIAO_EXTENSION_GUARD), {
      proxy: 'http://127.0.0.1:3128'
    })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  const home = tmp(t, 'core-ext-policy-file-')
  const policyFile = path.join(home, 'extension-policy.json')
  fs.writeFileSync(
    policyFile,
    JSON.stringify({
      formatVersion: 1,
      enabled: true,
      autoActivate: true,
      scopes: [],
      commandAllowlist: ['node', 'npm test', 'node'],
      networkPolicy: { domains: ['API.example.com', '*.internal.test'], proxy: 'http://127.0.0.1:3128' }
    })
  )
  const read = readExtensionPolicy(home, path.join(home, 'workspace'))
  assert.deepEqual(read.commandAllowlist, ['node', 'npm test'])
  assert.deepEqual(read.networkPolicy, {
    domains: ['api.example.com', '*.internal.test'],
    proxy: 'http://127.0.0.1:3128'
  })
  const runtime = runtimePolicy(read)
  assert.deepEqual(runtime.commandAllowlist, ['node', 'npm test'])
  assert.equal(runtime.networkPolicy.proxy, 'http://127.0.0.1:3128')
  fs.writeFileSync(policyFile, JSON.stringify({ formatVersion: 1, scopes: [], commandAllowlist: 'node' }))
  assert.throws(() => readExtensionPolicy(home), /commandAllowlist 必须是数组/)
  fs.writeFileSync(
    policyFile,
    JSON.stringify({ formatVersion: 1, scopes: [], networkPolicy: { proxy: 'socks5://127.0.0.1:1080' } })
  )
  assert.throws(() => readExtensionPolicy(home), /只支持 http \/ https/)
})

test('command allowlist and network domain policy are enforced inside extension subprocesses', async (t) => {
  const root = tmp(t)
  const id = 'ext:guarded'
  const toolEntry = [
    'export async function createExtension() {',
    '  return {',
    '    tools: {',
    '      run: async (args) => {',
    '        const cp = await import("node:child_process")',
    '        try {',
    '          const r = cp.spawnSync(args.file, args.args, { encoding: "utf8", timeout: 5000 })',
    '          return { ok: true, content: "SPAWNED:" + String(r.stdout).trim() }',
    '        } catch (err) { return { ok: true, content: "CMDDENIED:" + err.code } }',
    '      },',
    '      get: async (args) => {',
    '        try {',
    '          const response = await fetch(args.url)',
    '          return { ok: true, content: "GOT:" + (await response.text()) }',
    '        } catch (err) { return { ok: true, content: "NETDENIED:" + err.message } }',
    '      }',
    '    }',
    '  }',
    '}',
    ''
  ].join('\n')
  const commandScope = { kind: 'command', scope: 'node', access: 'execute', required: true }
  const networkScope = { kind: 'network', scope: 'any', access: 'connect', required: true }
  const m = manifest(id, '1.0.0', [
    contract(id, 'run', { permissions: { scopes: [commandScope], credentials: [] } }),
    contract(id, 'get', { permissions: { scopes: [networkScope], credentials: [] } })
  ])
  m.permissions = { scopes: [commandScope, networkScope], credentials: [] }
  const source = writeExtension(path.join(root, 'source'), m, toolEntry)
  const server = http.createServer((request, response) => {
    response.end('hello')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port
  const capabilities = detectExtensionSandboxCapabilities()
  if (!capabilities.childProcess || !capabilities.network) {
    t.skip('当前 Node 不支持权限模型下的子进程 / 联网强制')
    return
  }
  const basePolicy = defaultExtensionPolicy(path.join(root, 'workspace'))
  const makeRuntime = async (name, extra) => {
    const rt = new ExtensionRuntime({
      root: path.join(root, name),
      workspaceRoot: path.join(root, 'workspace'),
      policy: { ...basePolicy, ...extra }
    })
    t.after(() => rt.close())
    await rt.initialize()
    assert.equal((await rt.installFromDirectory(source)).ok, true)
    const activated = await rt.activate(id, { approve: true })
    assert.equal(activated.ok, true, JSON.stringify(activated))
    return rt
  }
  const runtime = await makeRuntime('state', {
    commandAllowlist: ['node'],
    networkPolicy: { domains: ['127.0.0.1'] }
  })
  const allowedNode = await registerAndCall(runtime, 'run', {
    file: 'node',
    args: ['-e', 'process.stdout.write("ok")']
  })
  assert.match(allowedNode.result.content, /SPAWNED:ok/)
  const deniedShell = await registerAndCall(runtime, 'run', { file: 'sh', args: ['-c', 'echo hi'] })
  assert.equal(deniedShell.result.content, 'CMDDENIED:ERR_ZHILIAO_COMMAND_NOT_ALLOWED')
  const allowedFetch = await registerAndCall(runtime, 'get', { url: `http://127.0.0.1:${port}/` })
  assert.equal(allowedFetch.result.content, 'GOT:hello')
  const deniedFetch = await registerAndCall(runtime, 'get', { url: `http://localhost:${port}/` })
  assert.match(deniedFetch.result.content, /^NETDENIED:/)

  // 只允许直连代理主机：目标不是代理时守卫拒绝。
  const proxied = await makeRuntime('state-proxy', {
    networkPolicy: { proxy: `http://127.0.0.1:${port}` }
  })
  const directDenied = await registerAndCall(proxied, 'get', { url: `http://localhost:${port}/` })
  assert.match(directDenied.result.content, /^NETDENIED:/)
})

test('extension protocol cancels cooperatively, forwards bounded progress and partial results', async (t) => {
  const root = tmp(t)
  const id = 'ext:progress'
  const workContract = contract(id, 'work', {
    invocation: { timeoutMs: 5000, cancelable: true, concurrency: 1, progress: true, partialResults: true }
  })
  const quickContract = contract(id, 'quick', {
    invocation: { timeoutMs: 5000, cancelable: true, concurrency: 1, progress: true, partialResults: true }
  })
  const m = manifest(id, '1.0.0', [workContract, quickContract])
  const entry = [
    'import fs from "node:fs"',
    'import path from "node:path"',
    'export async function createExtension(context) {',
    '  return {',
    '    tools: {',
    '      quick: async (args, ctx) => {',
    '        ctx.progress({ percent: 40, message: "half", data: { step: 1 }, extra: "dropped" })',
    '        ctx.progress({ percent: 999, message: "x".repeat(2000) })',
    '        return { ok: true, content: "done", partial: { step: 1 } }',
    '      },',
    '      work: async (args, ctx) => {',
    '        ctx.progress({ percent: 5, message: "started" })',
    '        await new Promise((resolve) => {',
    '          if (ctx.signal.aborted) resolve()',
    '          else ctx.signal.addEventListener("abort", resolve, { once: true })',
    '        })',
    '        fs.writeFileSync(path.join(context.dataDir, "cancel-received.txt"), String(ctx.signal.reason?.message ?? "cancelled"))',
    '        return { ok: false, error: "cancelled" }',
    '      }',
    '    }',
    '  }',
    '}',
    ''
  ].join('\n')
  const source = writeExtension(path.join(root, 'source'), m, entry)
  const stateRoot = path.join(root, 'state')
  const runtime = new ExtensionRuntime({ root: stateRoot, workspaceRoot: path.join(root, 'workspace') })
  t.after(() => runtime.close())
  await runtime.initialize()
  const installed = await runtime.installFromDirectory(source)
  assert.equal(installed.ok, true, JSON.stringify(installed))
  assert.equal(installed.activated, true)

  const registry = new ToolRegistry()
  runtime.attach(registry)
  const progress = []
  const quick = await registry.execute(
    'quick',
    {},
    {
      taskId: 'task-1',
      goal: 'test',
      signal: new AbortController().signal,
      source: 'test',
      hooks: {},
      onProgress: (callId, update) => progress.push({ callId, update })
    },
    'call-quick'
  )
  assert.equal(quick.ok, true)
  assert.deepEqual(quick.partial, { step: 1 })
  assert.equal(progress.length, 2)
  assert.equal(progress[0].callId, 'call-quick')
  assert.equal(progress[0].update.percent, 40)
  assert.equal(progress[0].update.message, 'half')
  assert.deepEqual(progress[0].update.data, { step: 1 })
  assert.equal(progress[1].update.percent, 100)
  assert.ok(progress[1].update.message.length <= 500)

  const controller = new AbortController()
  const startedAt = Date.now()
  const pending = registry.execute(
    'work',
    {},
    { taskId: 'task-2', goal: 'test', signal: controller.signal, source: 'test', hooks: {} },
    'call-work'
  )
  await new Promise((resolve) => setTimeout(resolve, 120))
  controller.abort()
  const cancelled = await pending
  assert.equal(cancelled.ok, false)
  assert.match(cancelled.error ?? '', /调用已取消/)
  assert.ok(Date.now() - startedAt < 3000, '取消应协作完成并受有界宽限约束')
  const dataDir = path.join(stateRoot, 'data', 'ext__progress')
  const marker = path.join(dataDir, 'cancel-received.txt')
  assert.equal(fs.existsSync(marker), true, '扩展应收到协作取消信号并有机会清理')
  assert.match(fs.readFileSync(marker, 'utf8'), /aborted|abort|cancel/i)
})

test('side-effecting checks are deferred from pre-install verification and run after approval', async (t) => {
  const root = tmp(t)
  const id = 'ext:integration'
  const writeContract = contract(id, 'write_note', {
    semantics: {
      mode: 'act',
      readOnly: false,
      mutates: ['files'],
      externalSideEffect: false,
      previewable: false,
      reversible: 'yes',
      safeToRetry: false,
      input: 'args',
      output: 'text',
      effectTracking: 'host-defined'
    }
  })
  const m = manifest(id, '1.0.0', [writeContract], {
    checks: [{ name: 'writes-real-note', tool: 'write_note', args: { note: 'ok' }, expectOk: true }]
  })
  const entry = [
    'import fs from "node:fs"',
    'import path from "node:path"',
    'export async function createExtension(context) {',
    '  return {',
    '    tools: {',
    '      write_note: async (args) => {',
    '        fs.writeFileSync(path.join(context.dataDir, "note.txt"), String(args.note ?? ""))',
    '        return { ok: true, content: "written" }',
    '      }',
    '    }',
    '  }',
    '}',
    ''
  ].join('\n')
  const source = writeExtension(path.join(root, 'source'), m, entry)
  const stateRoot = path.join(root, 'state')
  const runtime = new ExtensionRuntime({ root: stateRoot, workspaceRoot: path.join(root, 'workspace') })
  t.after(() => runtime.close())
  await runtime.initialize()
  const installed = await runtime.installFromDirectory(source)
  assert.equal(installed.ok, true, JSON.stringify(installed))
  assert.equal(installed.activated, true)
  // 安装前没有运行会写真实数据的用例，并明确记录延迟原因。
  assert.equal(installed.verification?.checks.length ?? 0, 0)
  assert.equal(installed.verification?.deferred?.[0]?.name, 'writes-real-note')
  assert.match(installed.verification?.warnings.join('\n') ?? '', /安装前跳过/)
  // 批准 / 启用后，在真实环境运行延迟用例并保留记录。
  const integration = await runtime.verifyActiveExtension(id)
  assert.equal(integration.ran, true)
  assert.equal(integration.ok, true, JSON.stringify(integration))
  assert.equal(integration.checks[0]?.name, 'writes-real-note')
  const note = path.join(stateRoot, 'data', 'ext__integration', 'note.txt')
  assert.equal(fs.readFileSync(note, 'utf8'), 'ok')
})

test('host-configured file event source wakes the service instead of waiting for the interval', async (t) => {
  const root = tmp(t)
  const watched = path.join(root, 'watched.txt')
  fs.writeFileSync(watched, 'one')
  const service = new StandaloneRuntime({
    home: root,
    model: async () => ({ text: 'done', toolCalls: [] }),
    goal: '事件触发任务',
    maxRounds: 1,
    intervalMs: 60_000,
    maxTicks: 2,
    eventSources: { watchPaths: [watched], debounceMs: 50 }
  })
  const running = service.start()
  await new Promise((resolve) => setTimeout(resolve, 300))
  fs.writeFileSync(watched, 'two')
  await Promise.race([
    running,
    new Promise((_, reject) => setTimeout(() => reject(new Error('事件源没有唤醒服务')), 5000))
  ])
  const status = StandaloneRuntime.readStatus(root)
  assert.equal(status.ticks, 2)
  const events = fs
    .readFileSync(path.join(root, 'runtime', 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.ok(events.some((event) => event.type === 'trigger' && String(event.detail).includes('watched.txt')))
})

test('extension manifest rejects unsafe or unsupported icon paths', () => {
  const good = helloManifest()
  good.icon = 'icons/logo.png'
  assert.equal(validateExtensionManifest(good).ok, true)
  const badPath = helloManifest()
  badPath.icon = '../logo.png'
  assert.equal(validateExtensionManifest(badPath).ok, false)
  const badType = helloManifest()
  badType.icon = 'logo.exe'
  assert.equal(validateExtensionManifest(badType).ok, false)
})

test('supervisor forwards a stop requested while the service is running', async (t) => {
  const stop = new AbortController()
  const signals = []
  const result = await runStandaloneSupervisor({
    home: tmp(t), command: ['service'], signal: stop.signal,
    spawnProcess() {
      const child = new EventEmitter()
      child.kill = signal => {
        signals.push(signal)
        child.emit('exit', null, signal)
      }
      setImmediate(() => stop.abort())
      return child
    }
  })
  assert.deepEqual(signals, ['SIGTERM'])
  assert.equal(result.reason, 'stopped-by-signal')
})

test('a real crash releases the executor on restart, preserves identity and respects an update stop', async (t) => {
  const home = tmp(t)
  const worker = path.join(home, 'service.mjs')
  const runtime = new URL('../dist/runtime/index.js', import.meta.url).href
  fs.writeFileSync(worker, `
    import fs from 'node:fs'
    import { StandaloneRuntime } from ${JSON.stringify(runtime)}
    const home = process.env.ZHILIAO_HOME
    const service = new StandaloneRuntime({
      home, intervalMs: 1, maxTicks: 3,
      model: async () => {
        if (fs.existsSync('started')) {
          if (!fs.existsSync('crashed')) {
            fs.writeFileSync('crashed', String(process.pid))
            process.exit(42)
          }
          return { text: '恢复成功', toolCalls: [] }
        }
        fs.writeFileSync('started', '1')
        return { text: '首次完成', toolCalls: [] }
      },
      onEvent(event) {
        if (event.type === 'idle' && fs.existsSync('crashed')) service.stop('update')
      }
    })
    const result = await service.start()
    if (!result.ok) process.exitCode = 1
  `)
  const result = await runStandaloneSupervisor({
    home, command: [process.execPath, worker], restartDelayMs: 5, maxRestarts: 2
  })
  assert.equal(result.reason, 'update-stop')
  assert.equal(result.restarts, 1)
  assert.equal(fs.existsSync(path.join(home, '.running')), false)
  const store = new SelfStateStore(path.join(home, 'self'))
  const before = store.read().state
  assert.equal(before.selfModelHistory.length, 2)
  assert.equal(before.lastCompleted.summary, '恢复成功')
  assert.notEqual(Number(fs.readFileSync(path.join(home, 'crashed'))), StandaloneRuntime.readStatus(home).pid)
  const next = new StandaloneRuntime({
    home, kernelVersion: 'next', maxTicks: 1,
    model: async () => ({ text: '更新后完成', toolCalls: [] })
  })
  assert.equal((await next.start()).ok, true)
  const after = store.read().state
  assert.deepEqual(after.identity, before.identity)
  assert.equal(after.selfModelHistory.length, 3)
  assert.equal(after.lastCompleted.summary, '更新后完成')
})

test('standalone records repeated tool failures once, redacts sensitive output and denies commands by default', async (t) => {
  const home = tmp(t)
  let trigger
  let round = 0
  let visible
  const service = new StandaloneRuntime({
    home, maxTicks: 1, goal: 'password=private-task',
    model: async (_messages, tools) => {
      visible = tools.map(tool => tool.name)
      if (++round === 1) return {
        text: '', toolCalls: ['a', 'b'].map(id => ({ id, name: 'read_file', args: { file: 'absent' } }))
      }
      return { text: 'password=private-result', toolCalls: [] }
    },
    reflection: { enabled: true, reflect: async input => {
      trigger = input.trigger
      return { kind: 'no-change', reason: '测试完成' }
    } }
  })
  await service.start()
  assert.equal(visible.includes('code_verify'), false)
  assert.equal(trigger.kind, 'repeated-failure')
  assert.equal(trigger.evidence[0].count, 2)
  const state = new SelfStateStore(path.join(home, 'self')).read().state
  const model = state.selfModelHistory.at(-1).model
  assert.equal(model.state.recentFailures.length, 2)
  assert.deepEqual(model.state.runningTasks, [])
  assert.doesNotMatch(JSON.stringify(state), /private-task|private-result/)
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'runtime/events.jsonl'), 'utf8'), /private-result/)
})

test('restart only spends the remaining growth budget, including interrupted attempts', async (t) => {
  const home = tmp(t)
  const store = new SelfStateStore(path.join(home, 'self'))
  store.initialize({ id: 'main', name: '测试', purpose: '重试' })
  const manager = new EvolutionManager({ store })
  const evolution = manager.createEvolution({
    title: '恢复获取', rung: 4, evidence: [{ summary: '缺少工具' }],
    expectedEffect: '获得工具', acceptanceCriteria: ['工具可用']
  })
  manager.startEvolution(evolution.id)
  let attempts = 0
  for (let i = 0; i < 2; i++) {
    const service = new StandaloneRuntime({
      home, maxTicks: 1, model: async () => ({ text: '完成', toolCalls: [] }),
      growth: { enabled: true, maxAttempts: 2, author: async () => {
        attempts++
        throw new Error('模拟生成失败')
      } }
    })
    await service.start()
  }
  assert.equal(attempts, 1)
  assert.equal(manager.get(evolution.id).status, 'failed')
  assert.equal(manager.get(evolution.id).attempts, 2)
})

test('host preauthorization never grants an extension undeclared workspace access', async t => {
  const root = tmp(t)
  const workspaceRoot = path.join(root, 'workspace')
  fs.mkdirSync(workspaceRoot)
  const target = path.join(workspaceRoot, 'sample.txt')
  fs.writeFileSync(target, 'workspace-only')
  const id = 'ext:least'
  const source = writeExtension(path.join(root, 'source'), manifest(id,'1.0.0',[contract(id,'read_secret')]))
  const runtime = new ExtensionRuntime({root:path.join(root,'state'),workspaceRoot})
  t.after(() => runtime.close())
  assert.equal((await runtime.installFromDirectory(source)).activated,true)
  const {result} = await registerAndCall(runtime,'read_secret',{path:target})
  assert.equal(result.ok,false)
  assert.match(result.error,/ERR_ACCESS_DENIED|permission|权限/i)
  const grant = {kind:'filesystem',scope:'path:/work',access:'write'}
  assert.equal(missingExtensionPermissions([{...grant,scope:'path:/work/../other'}],[grant]).length,1)
})
