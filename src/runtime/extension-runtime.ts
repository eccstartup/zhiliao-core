/**
 * 默认最小运行时的可执行扩展运行时。
 *
 * 职责：
 * - 读取并校验扩展清单，复制到受管目录（版本不可变）；
 * - 在临时权限 / 临时环境中做结构 + 安全一致性检查和声明的前置验证；
 * - 按宿主预授权策略安装、启用、停用、卸载、回滚；
 * - 为每个扩展创建独立 Node 子进程，用权限模型、内存上限、超时、
 *   单并发和崩溃隔离承载调用；
 * - 把当前实际可用的扩展投影成统一手脚契约 / 能力描述，供内核发现。
 *
 * 扩展源码永远不在内核或宿主进程里执行；来源是“知了自己生成”还是
 * “人编写”走同一个入口、同一套校验与授权。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  collectExtensionPermissions,
  contractsWithHostFacts,
  isSafeExtensionPath,
  missingExtensionPermissions,
  requiredExtensionPermissions,
  validateExtensionManifest,
  type ExtensionLimits,
  type ExtensionManifest,
  type ExtensionRegistryDocument,
  type ExtensionRecord,
  type HandContract,
  type HandPermissionScope
} from '../extensions/types.js'
import type { CapabilityDescriptor } from '../capability/types.js'
import { handContractToDescriptor, runHandConsistencyChecks } from '../self/index.js'
import { projectToolSpec } from '../self/contract.js'
import type { ToolContext, ToolProgressUpdate, ToolRegistry } from '../registry.js'
import type { ToolResult } from '../types.js'
import { EXTENSION_RUNNER_FILENAME, EXTENSION_RUNNER_SOURCE } from './extension-runner-source.js'
import { EXTENSION_GUARD_FILENAME, EXTENSION_GUARD_SOURCE } from './extension-guard-source.js'
import {
  buildExtensionSandbox,
  offlineExtensionCommand,
  canonicalPath,
  detectExtensionSandboxCapabilities,
  type ExtensionNetworkPolicy,
  type ExtensionSandboxCapabilities
} from './sandbox.js'

export const EXTENSION_STATE_FORMAT_VERSION = 1

export interface ExtensionPermissionPolicy {
  /** 总开关；关闭时不加载任何扩展，也不允许安装。 */
  enabled?: boolean
  /** 用户预先授权的范围；自动安装 / 启用只在该范围内发生。 */
  scopes: HandPermissionScope[]
  /** 范围内是否自动启用；默认 true。超出范围始终需要用户决定。 */
  autoActivate?: boolean
  /** 已授权的凭据名 → 值。宿主按最小范围提供；不会写进环境或命令行。 */
  credentialValues?: Record<string, string>
  /**
   * 按扩展 id 分组的凭据值：优先于同名的全局 credentialValues。
   * 不同扩展可以复用同名凭据而不互相串值；宿主仍只在调用时通过受限子进程消息传递。
   */
  credentialValuesByExtension?: Record<string, Record<string, string>>
  /** 传给扩展进程的额外环境变量。 */
  env?: Record<string, string>
  /**
   * `command` 范围里的可执行白名单：文件名或前缀（例如 `node`、`npm test`）。
   * 未设置表示沿用整个 command 范围；空数组拒绝所有子进程。
   */
  commandAllowlist?: string[]
  /** `network` 范围里的域名 / 代理策略；未设置表示沿用整个 network 范围。 */
  networkPolicy?: ExtensionNetworkPolicy
  /** 明确允许当前 Node 无法强制的权限；默认 false。 */
  allowUnenforcedPermissions?: boolean
  /** 按扩展 id 停用的工具名；工具开关只影响投影，不改变扩展权限 / 审批边界。 */
  disabledTools?: Record<string, string[]>
}

/** 默认最小运行时预授权的范围：自己的运行目录与宿主工作区（读写）。 */
export function defaultExtensionPolicy(workspaceRoot?: string): ExtensionPermissionPolicy {
  return {
    enabled: true,
    autoActivate: true,
    scopes: [
      {
        kind: 'filesystem',
        scope: 'workspace',
        access: 'write',
        required: false,
        description: workspaceRoot ? `宿主工作区：${workspaceRoot}` : '宿主工作区'
      },
      {
        kind: 'resource',
        scope: 'extension-data',
        access: 'write',
        required: false,
        description: '扩展自己的数据目录'
      }
    ]
  }
}

export interface ExtensionRuntimeOptions {
  /** 扩展状态目录：state.json / installed / data / runner / tmp。 */
  root: string
  workspaceRoot?: string
  policy?: ExtensionPermissionPolicy
  limits?: ExtensionLimits
  clock?: () => number
  logger?: (message: string) => void
  /** 宿主注入的 Node 可执行文件；默认 process.execPath（测试可用 process.execPath）。 */
  nodePath?: string
  offlineSandbox?: boolean
  /** 测试注入。 */
  sandboxCapabilities?: ExtensionSandboxCapabilities
  /** 测试注入。 */
  spawnProcess?: typeof spawn
  /** 是否立即创建 runner 文件；默认 true。 */
  prepareRunner?: boolean
}

export interface ExtensionInstallOptions {
  /** 是否在安装后按预授权策略启用；默认 true。 */
  activate?: boolean
  /** 跳过隔离验证只用于宿主自己的受信任测试路径；默认 false。 */
  skipVerification?: boolean
  /** 显式请求启用时的用户授权（新增权限必须用户决定）。 */
  approve?: boolean
  /** 覆盖默认策略（测试 / 宿主配置）。 */
  policy?: ExtensionPermissionPolicy
}

export interface ExtensionActivationOptions {
  version?: string
  /** 用户明确同意新增权限；只有用户 / 宿主显式给出才为 true。 */
  approve?: boolean
  /** 重新启动已在运行的进程（用于健康恢复）。 */
  restart?: boolean
}

export interface ExtensionVerificationCheckResult {
  name: string
  tool: string
  ok: boolean
  message: string
  durationMs: number
}

export interface ExtensionVerificationResult {
  ok: boolean
  id?: string
  version?: string
  checks: ExtensionVerificationCheckResult[]
  errors: string[]
  warnings: string[]
  verifiedAt: number
  /** 需要真实副作用 / 网络 / 凭据，安装前跳过、批准后在真实环境验证的用例。 */
  deferred?: Array<{ name: string; tool: string; reason: string }>
}

export interface DeferredExtensionCheck {
  name: string
  tool: string
  args?: Record<string, unknown>
  expectOk?: boolean
  reason: string
}

export interface ExtensionIntegrationResult {
  ok: boolean
  ran: boolean
  id?: string
  version?: string
  checks: Array<{ name: string; tool: string; ok: boolean; message: string }>
  errors: string[]
  verifiedAt: number
  /** 声明了真实行为但没有任何自动集成验证的工具 / 能力。 */
  unverified: string[]
}

export type ExtensionActivationFailureCode =
  | 'not_found'
  | 'not_installed'
  | 'invalid_manifest'
  | 'needs_approval'
  | 'missing_credential'
  | 'unsupported_permission'
  | 'disabled_by_policy'
  | 'startup_failed'
  | 'unavailable'

export type ExtensionActivationResult =
  | { ok: true; record: ExtensionRecord; manifest: ExtensionManifest; tools: string[] }
  | {
      ok: false
      code: ExtensionActivationFailureCode
      reason: string
      missing?: HandPermissionScope[]
      errors?: string[]
      record?: ExtensionRecord
    }

export type ExtensionInstallResult =
  | {
      ok: true
      id: string
      version: string
      record: ExtensionRecord
      manifest: ExtensionManifest
      reused: boolean
      activated: boolean
      verification: ExtensionVerificationResult
      activation?: ExtensionActivationResult
      warnings: string[]
    }
  | {
      ok: false
      id?: string
      version?: string
      stage: 'manifest' | 'copy' | 'verify' | 'persist'
      errors: string[]
      verification?: ExtensionVerificationResult
      record?: ExtensionRecord
    }

export type ExtensionUninstallResult =
  | { ok: true; id: string; removedVersions: string[]; keptData: boolean }
  | { ok: false; id: string; reason: string }

export interface ExtensionSummary {
  id: string
  name?: string
  version?: string
  description?: string
  enabled: boolean
  status: ExtensionRecord['status']
  activeVersion?: string
  previousVersion?: string
  installedVersions: string[]
  health: ExtensionRecord['health']
  healthReason?: string
  tools: string[]
  requires: HandPermissionScope[]
  missingPermissions: HandPermissionScope[]
  generated: boolean
  updatedAt: number
}

export interface ExtensionDescriptorView {
  id: string
  record: ExtensionRecord
  manifest?: ExtensionManifest
  contracts: HandContract[]
  descriptors: CapabilityDescriptor[]
  errors: string[]
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer?: NodeJS.Timeout
  onProgress?: (raw: unknown) => void
}

interface ChildHandle {
  id: string
  version: string
  process: ChildProcessWithoutNullStreams
  pending: Map<number, PendingRequest>
  buffer: string
  stderr: string
  ready: Promise<void>
  closing: boolean
  /** 是否登记为活动扩展进程；隔离验证进程不进入 children 表。 */
  tracked: boolean
  lastExit?: string
}

function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, text)
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmp, file)
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/** 扩展 id 在磁盘上的安全目录名；id 只含小写字母、数字、连字符和冒号。 */
export function extensionDirName(id: string): string {
  return id.replace(/:/g, '__')
}

function cloneScopes(scopes: HandPermissionScope[]): HandPermissionScope[] {
  return scopes.map((s) => ({ ...s }))
}

function scopeKey(scope: HandPermissionScope): string {
  return `${scope.kind}|${scope.scope}|${scope.access}|${scope.required}`
}

function isStrictSubset(required: HandPermissionScope[], granted: HandPermissionScope[]): boolean {
  return required.length > 0 && missingExtensionPermissions(required, granted).length === 0
}

function cloneRecord(record: ExtensionRecord): ExtensionRecord {
  return structuredClone(record)
}

interface ManifestReadResult {
  ok: boolean
  manifest?: ExtensionManifest
  errors: string[]
  warnings: string[]
}

/** 读取并校验扩展目录里的 manifest.json；拒绝越界入口与超大清单。 */
export function readExtensionManifest(directory: string): ManifestReadResult {
  const errors: string[] = []
  const warnings: string[] = []
  let root: string
  try {
    const stat = fs.lstatSync(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return { ok: false, errors: ['扩展目录必须是普通目录，不能是符号链接'], warnings }
    }
    root = fs.realpathSync(directory)
  } catch {
    return { ok: false, errors: [`扩展目录不存在：${directory}`], warnings }
  }
  const manifestFile = path.join(root, 'manifest.json')
  let text: string
  try {
    const stat = fs.lstatSync(manifestFile)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { ok: false, errors: ['manifest.json 必须是普通文件'], warnings }
    }
    if (stat.size > 1024 * 1024) return { ok: false, errors: ['manifest.json 超过 1MB'], warnings }
    text = fs.readFileSync(manifestFile, 'utf8')
  } catch {
    return { ok: false, errors: ['缺少 manifest.json'], warnings }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return {
      ok: false,
      errors: [`manifest.json 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`],
      warnings
    }
  }
  const validation = validateExtensionManifest(parsed)
  if (!validation.ok) {
    return {
      ok: false,
      errors: validation.errors.map((e) => `${e.path || '(root)'} ${e.message}`),
      warnings: validation.warnings.map((w) => `${w.path || '(root)'} ${w.message}`)
    }
  }
  const manifest = parsed as ExtensionManifest
  // 入口必须是扩展目录内已存在的普通文件，不能借符号链接越界。
  const entryAbs = path.join(root, manifest.runtime.entry)
  try {
    const entryStat = fs.lstatSync(entryAbs)
    if (!entryStat.isFile() || entryStat.isSymbolicLink()) {
      errors.push(`入口不是普通文件：${manifest.runtime.entry}`)
    } else if (!isInside(root, fs.realpathSync(entryAbs))) {
      errors.push(`入口越出扩展目录：${manifest.runtime.entry}`)
    }
  } catch {
    errors.push(`扩展入口不存在：${manifest.runtime.entry}`)
  }
  return { ok: errors.length === 0, manifest, errors, warnings: validation.warnings.map((w) => `${w.path} ${w.message}`) }
}

interface TreeFile {
  path: string
  bytes: Buffer
}

/** 安全遍历扩展目录：拒绝符号链接、越界、过多文件与过大体积。 */
function readExtensionTree(directory: string): { ok: true; files: TreeFile[]; hash: string } | { ok: false; error: string } {
  let root: string
  try {
    const stat = fs.lstatSync(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { ok: false, error: '扩展目录必须是普通目录' }
    root = fs.realpathSync(directory)
  } catch {
    return { ok: false, error: '扩展目录不存在' }
  }
  const files: TreeFile[] = []
  const maxFiles = 2000
  const maxBytes = 50 * 1024 * 1024
  let total = 0
  let failure: string | undefined
  const walk = (dir: string, depth: number) => {
    if (failure) return
    if (depth > 8) {
      failure = '扩展目录超过 8 层'
      return
    }
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch (err) {
      failure = `读取扩展目录失败：${err instanceof Error ? err.message : String(err)}`
      return
    }
    for (const entry of entries) {
      if (failure) return
      const abs = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        failure = `扩展目录不允许符号链接：${path.relative(root, abs)}`
        return
      }
      if (entry.isDirectory()) {
        walk(abs, depth + 1)
      } else if (entry.isFile()) {
        if (files.length >= maxFiles) {
          failure = `扩展文件数超过上限 ${maxFiles}`
          return
        }
        let buffer: Buffer
        try {
          buffer = fs.readFileSync(abs)
        } catch (err) {
          failure = `读取扩展文件失败：${err instanceof Error ? err.message : String(err)}`
          return
        }
        total += buffer.length
        if (total > maxBytes) {
          failure = '扩展总体积超过 50MB'
          return
        }
        files.push({ path: path.relative(root, abs).split(path.sep).join('/'), bytes: buffer })
      }
    }
  }
  walk(root, 0)
  if (failure) return { ok: false, error: failure }
  files.sort((a, b) => a.path.localeCompare(b.path))
  const hash = crypto.createHash('sha256')
  for (const file of files) {
    hash.update(file.path)
    hash.update('\0')
    hash.update(String(file.bytes.length))
    hash.update('\0')
    hash.update(file.bytes)
  }
  return { ok: true, files, hash: hash.digest('hex') }
}

function writeTree(target: string, files: TreeFile[]): void {
  fs.mkdirSync(target, { recursive: true, mode: 0o700 })
  for (const file of files) {
    const abs = path.join(target, file.path)
    fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 })
    fs.writeFileSync(abs, file.bytes, { mode: 0o600 })
  }
}

function removeQuietly(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

function boundedPartial(value: unknown): unknown {
  if (typeof value === 'string') return value.slice(0, 2000)
  if (typeof value === 'boolean' || typeof value === 'number') return value
  try {
    const text = JSON.stringify(value)
    if (!text || text.length > 4000) return undefined
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function normalizeProgressUpdate(raw: unknown): ToolProgressUpdate | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const item = raw as Record<string, unknown>
  const out: ToolProgressUpdate = {}
  if (typeof item['percent'] === 'number' && Number.isFinite(item['percent'])) {
    out.percent = Math.max(0, Math.min(100, item['percent']))
  }
  if (typeof item['message'] === 'string') out.message = item['message'].slice(0, 500)
  if (item['data'] && typeof item['data'] === 'object' && !Array.isArray(item['data'])) {
    try {
      if (JSON.stringify(item['data']).length <= 4000) {
        out.data = item['data'] as Record<string, unknown>
      }
    } catch {
      /* ignore */
    }
  }
  return out.percent !== undefined || out.message !== undefined || out.data !== undefined ? out : undefined
}

function normalizeResultMessage(result: unknown): {
  ok: boolean
  content: string
  error?: string
  output?: string
  image?: string
  verified?: boolean
  meta?: Record<string, unknown>
  effect?: unknown
  partial?: unknown
} {
  if (!result || typeof result !== 'object') {
    return { ok: false, content: '', error: '扩展返回了无效结果' }
  }
  const r = result as Record<string, unknown>
  const ok = r.ok !== false
  return {
    ok,
    content: typeof r.content === 'string' ? r.content : '',
    ...(typeof r.error === 'string' && r.error ? { error: r.error } : ok ? {} : { error: '扩展执行失败' }),
    ...(typeof r.output === 'string' ? { output: r.output } : {}),
    ...(typeof r.image === 'string' ? { image: r.image } : {}),
    ...(typeof r.verified === 'boolean' ? { verified: r.verified } : {}),
    ...(r.meta && typeof r.meta === 'object' ? { meta: r.meta as Record<string, unknown> } : {}),
    ...(r.effect && typeof r.effect === 'object' ? { effect: r.effect } : {}),
    ...(r.partial !== undefined
      ? (() => {
          const partial = boundedPartial(r.partial)
          return partial !== undefined ? { partial } : {}
        })()
      : {})
  }
}

/**
 * 可执行扩展运行时。一个实例对应一个状态根目录（通常是一个 ZHILIAO_HOME）。
 */
export class ExtensionRuntime {
  readonly root: string
  readonly stateFile: string
  readonly runnerFile: string
  readonly guardFile: string
  readonly workspaceRoot?: string
  private readonly clock: () => number
  private readonly logger: (message: string) => void
  private readonly nodePath: string
  private readonly offlineSandbox: boolean
  private readonly capabilities: ExtensionSandboxCapabilities
  private readonly spawnProcess: typeof spawn
  private readonly defaultLimits: ExtensionLimits
  private readonly prepareRunner: boolean
  private policy: ExtensionPermissionPolicy
  private document: ExtensionRegistryDocument
  private readonly children = new Map<string, ChildHandle>()
  private readonly toolMap = new Map<string, { extensionId: string; tool: string; declaration: HandContract }>()
  private readonly attachments = new Set<{ registry: ToolRegistry; names: Set<string> }>()
  private initialized = false
  private closed = false
  private nextRequestId = 1
  private readonly issues: string[] = []

  constructor(options: ExtensionRuntimeOptions) {
    this.root = path.resolve(options.root)
    this.stateFile = path.join(this.root, 'state.json')
    this.runnerFile = path.join(this.root, 'runner', EXTENSION_RUNNER_FILENAME)
    this.guardFile = path.join(this.root, 'runner', EXTENSION_GUARD_FILENAME)
    this.workspaceRoot = options.workspaceRoot ? path.resolve(options.workspaceRoot) : undefined
    this.clock = options.clock ?? (() => Date.now())
    this.logger = options.logger ?? (() => undefined)
    this.offlineSandbox = options.offlineSandbox === true
    this.nodePath = options.nodePath ?? process.execPath
    this.capabilities = options.sandboxCapabilities ?? detectExtensionSandboxCapabilities()
    this.spawnProcess = options.spawnProcess ?? spawn
    this.defaultLimits = { memoryMb: 256, startupTimeoutMs: 10_000, callTimeoutMs: 60_000, maxConcurrency: 1, ...(options.limits ?? {}) }
    this.prepareRunner = options.prepareRunner ?? true
    this.policy = options.policy ?? defaultExtensionPolicy(this.workspaceRoot)
    this.document = this.loadDocument()
  }

  private loadDocument(): ExtensionRegistryDocument {
    if (!fs.existsSync(this.stateFile)) {
      return { formatVersion: EXTENSION_STATE_FORMAT_VERSION, records: {}, updatedAt: this.clock() }
    }
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
    } catch (err) {
      throw new Error(`扩展状态文件损坏，拒绝启动：${err instanceof Error ? err.message : String(err)}`)
    }
    if (!raw || typeof raw !== 'object') throw new Error('扩展状态文件损坏，拒绝启动')
    const doc = raw as Partial<ExtensionRegistryDocument>
    if (doc.formatVersion !== EXTENSION_STATE_FORMAT_VERSION) {
      throw new Error(
        `扩展状态格式版本 ${String(doc.formatVersion)} 与当前运行时 ${EXTENSION_STATE_FORMAT_VERSION} 不兼容；保留原文件不覆盖`
      )
    }
    if (!doc.records || typeof doc.records !== 'object') {
      throw new Error('扩展状态文件缺少 records')
    }
    return { ...(doc as ExtensionRegistryDocument), records: { ...(doc.records as ExtensionRegistryDocument['records']) } }
  }

  private persist(): void {
    this.document = { ...this.document, updatedAt: this.clock() }
    atomicWrite(this.stateFile, JSON.stringify(this.document, null, 2))
  }

  private ensureDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  private versionDir(id: string, version: string): string {
    return path.join(this.root, 'installed', extensionDirName(id), version)
  }

  private dataDir(id: string): string {
    return path.join(this.root, 'data', extensionDirName(id))
  }

  private ensureRunner(): void {
    this.ensureDir(path.dirname(this.runnerFile))
    const existing = fs.existsSync(this.runnerFile) ? fs.readFileSync(this.runnerFile, 'utf8') : undefined
    if (existing !== EXTENSION_RUNNER_SOURCE) atomicWrite(this.runnerFile, EXTENSION_RUNNER_SOURCE)
    const existingGuard = fs.existsSync(this.guardFile) ? fs.readFileSync(this.guardFile, 'utf8') : undefined
    if (existingGuard !== EXTENSION_GUARD_SOURCE) atomicWrite(this.guardFile, EXTENSION_GUARD_SOURCE)
  }

  /** 初始化：写 runner、清理僵尸临时目录、恢复状态里标记为启用的扩展。 */
  async initialize(): Promise<void> {
    if (this.initialized) return
    this.closed = false
    this.ensureDir(this.root)
    if (this.prepareRunner) this.ensureRunner()
    // 清理上次崩溃留下的临时目录；不会删除已安装版本。
    for (const base of [path.join(this.root, 'installed'), path.join(this.root, 'tmp')]) {
      if (!fs.existsSync(base)) continue
      const stack = [base]
      while (stack.length) {
        const dir = stack.pop()!
        let entries: fs.Dirent[]
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const entry of entries) {
          const abs = path.join(dir, entry.name)
          if (entry.isDirectory() && entry.name.startsWith('.staging-')) removeQuietly(abs)
          else if (entry.isDirectory()) stack.push(abs)
        }
      }
    }
    this.reconcileRecords()
    this.initialized = true
    // 重启后重新挂载：记录里启用的扩展重新启动；失败只记状态，不影响内核。
    if (this.policy.enabled !== false) {
      for (const record of Object.values(this.document.records)) {
        if (record.enabled && record.status === 'active' && record.activeVersion) {
          const result = await this.activate(record.id, { version: record.activeVersion })
          if (!result.ok) {
            this.issues.push(`重新挂载 ${record.id} 失败：${result.reason}`)
          }
        }
      }
    }
  }

  private reconcileRecords(): void {
    const records = this.document.records
    for (const [id, record] of Object.entries(records)) {
      record.installedVersions = record.installedVersions.filter((version) =>
        fs.existsSync(this.versionDir(id, version))
      )
      // 记录里标记 active 但版本已不存在，才降级为失败；正在运行的进程由 activate 重建。
      if (record.activeVersion && !record.installedVersions.includes(record.activeVersion)) {
        record.status = 'failed'
        record.enabled = false
        record.health = 'error'
        record.failureReason = `活动版本 ${record.activeVersion} 的目录不存在`
        record.updatedAt = this.clock()
      }
    }
  }

  get policySnapshot(): ExtensionPermissionPolicy {
    return {
      ...this.policy,
      scopes: cloneScopes(this.policy.scopes),
      ...(this.policy.networkPolicy
        ? { networkPolicy: { ...this.policy.networkPolicy } }
        : {}),
      ...(this.policy.commandAllowlist
        ? { commandAllowlist: [...this.policy.commandAllowlist] }
        : {})
    }
  }

  /** 宿主 / 用户修改预授权范围（例如设置变化）。不影响已授予的显式记录。 */
  setPolicy(policy: ExtensionPermissionPolicy): void {
    this.policy = {
      ...policy,
      scopes: cloneScopes(policy.scopes),
      ...(policy.networkPolicy ? { networkPolicy: { ...policy.networkPolicy } } : {}),
      ...(policy.commandAllowlist ? { commandAllowlist: [...policy.commandAllowlist] } : {})
    }
  }

  policyFor(options?: ExtensionPermissionPolicy): ExtensionPermissionPolicy {
    return options ?? this.policy
  }

  private readManifestForVersion(id: string, version: string): ManifestReadResult {
    return readExtensionManifest(this.versionDir(id, version))
  }

  private requiredFor(manifest: ExtensionManifest): HandPermissionScope[] {
    return requiredExtensionPermissions(manifest)
  }

  private grantedFor(record: ExtensionRecord, policy: ExtensionPermissionPolicy): HandPermissionScope[] {
    const byKey = new Map<string, HandPermissionScope>()
    for (const scope of policy.scopes ?? []) byKey.set(scopeKey(scope), { ...scope })
    for (const scope of record.grantedScopes ?? []) byKey.set(scopeKey(scope), { ...scope })
    return [...byKey.values()]
  }

  private missingFor(manifest: ExtensionManifest, record: ExtensionRecord, policy: ExtensionPermissionPolicy): HandPermissionScope[] {
    return missingExtensionPermissions(this.requiredFor(manifest), this.grantedFor(record, policy))
  }

  private credentialValuesFor(
    manifest: ExtensionManifest,
    record: ExtensionRecord,
    policy: ExtensionPermissionPolicy
  ): { values: Record<string, string>; missing: string[] } {
    const values: Record<string, string> = {}
    const needed = new Set<string>(collectExtensionPermissions(manifest).credentials)
    const missing: string[] = []
    for (const name of needed) {
      const granted =
        record.grantedScopes.some((g) => g.kind === 'credential' && g.scope === name) ||
        (policy.scopes ?? []).some((g) => g.kind === 'credential' && g.scope === name)
      const value =
        policy.credentialValuesByExtension?.[manifest.id]?.[name] ??
        policy.credentialValues?.[name]
      if (granted && value !== undefined) values[name] = value
      else if (granted && value === undefined) missing.push(name)
    }
    return { values, missing }
  }

  /** 清单里依赖真实副作用 / 网络 / 凭据的验证用例；安装前不运行，批准后在真实环境验证。 */
  deferredChecks(manifest: ExtensionManifest): DeferredExtensionCheck[] {
    const deferred: DeferredExtensionCheck[] = []
    for (const check of manifest.checks ?? []) {
      const declaration = manifest.tools.find((tool) => tool.contract.tool?.name === check.tool)
      if (!declaration) continue
      const semantics = declaration.contract.semantics
      const permissions = declaration.contract.permissions
      const needsRealEnvironment =
        !semantics.readOnly ||
        semantics.externalSideEffect ||
        (permissions?.credentials?.length ?? 0) > 0 ||
        (permissions?.scopes ?? []).some(
          (scope) =>
            (scope.kind === 'network' || scope.kind === 'credential') && scope.required !== false
        )
      if (!needsRealEnvironment) continue
      deferred.push({
        ...check,
        reason: !semantics.readOnly || semantics.externalSideEffect
          ? `工具 ${check.tool} 会写入或产生外部副作用`
          : `工具 ${check.tool} 需要网络 / 凭据等真实环境`
      })
    }
    return deferred
  }

  /**
   * 隔离验证：结构 / 契约一致性 + 清单声明的验证用例。
   * 只提供临时数据目录与临时工作区，不提供网络、命令、凭据或真实用户路径。
   */
  async verifyDirectory(
    directory: string,
    manifestArg?: ExtensionManifest,
    policyArg?: ExtensionPermissionPolicy
  ): Promise<ExtensionVerificationResult> {
    const verifiedAt = this.clock()
    const warnings: string[] = []
    const errors: string[] = []
    const checks: ExtensionVerificationCheckResult[] = []
    const manifestRead = manifestArg
      ? { ok: true, manifest: manifestArg, errors: [], warnings: [] }
      : readExtensionManifest(directory)
    if (!manifestRead.ok || !manifestRead.manifest) {
      return {
        ok: false,
        checks,
        errors: manifestRead.errors.length ? manifestRead.errors : ['扩展清单无效'],
        warnings: [...manifestRead.warnings],
        verifiedAt
      }
    }
    const manifest = manifestRead.manifest
    warnings.push(...manifestRead.warnings)
    for (const tool of manifest.tools) {
      const contractChecks = runHandConsistencyChecks(tool.contract)
      for (const check of contractChecks) {
        if (!check.ok) errors.push(`${tool.contract.tool?.name ?? tool.contract.identity.name}：${check.message}`)
      }
    }
    const deferred = this.deferredChecks(manifest)
    const deferredKeys = new Set(deferred.map((check) => `${check.tool}\u0000${check.name}`))
    for (const check of deferred) {
      warnings.push(`验证用例 ${check.name}（${check.reason}）安装前跳过；批准后在真实环境验证`)
    }
    if (errors.length) {
      return {
        ok: false,
        id: manifest.id,
        version: manifest.version,
        checks,
        errors,
        warnings,
        verifiedAt,
        ...(deferred.length ? { deferred: deferred.map(({ name, tool, reason }) => ({ name, tool, reason })) } : {})
      }
    }

    const policy = policyArg ?? this.policy
    const sandboxRoot = canonicalPath(path.join(this.root, 'tmp', `verify-${crypto.randomUUID()}`))
    const tempWorkspace = path.join(sandboxRoot, 'workspace')
    const tempData = path.join(sandboxRoot, 'data')
    this.ensureDir(tempWorkspace)
    this.ensureDir(tempData)
    const verificationDirectory = canonicalPath(directory)
    let handle: ChildHandle | undefined
    try {
      if (this.prepareRunner) this.ensureRunner()
      // 验证环境只授予临时文件范围；真实凭据 / 网络 / 命令一律不给。
      const tempScopes: HandPermissionScope[] = [
        { kind: 'filesystem', scope: 'workspace', access: 'write', required: false },
        { kind: 'filesystem', scope: 'extension-data', access: 'write', required: false }
      ]
      const sandbox = buildExtensionSandbox({
        extensionDir: verificationDirectory,
        dataDir: tempData,
        runnerFile: this.runnerFile,
        workspaceRoot: tempWorkspace,
        grantedScopes: tempScopes,
        memoryMb: manifest.limits?.memoryMb ?? this.defaultLimits.memoryMb,
        capabilities: this.capabilities,
        allowUnenforcedPermissions: policy.allowUnenforcedPermissions === true,
        commandAllowlist: policy.commandAllowlist,
        networkPolicy: policy.networkPolicy,
        guardFile: this.guardFile,
        env: policy.env
      })
      if (!sandbox.ok) throw new Error(sandbox.reason ?? '无法创建验证环境')
      const started = await this.spawnExtension(manifest, verificationDirectory, tempData, sandbox, {
        credentials: {},
        policy,
        startupTimeoutMs: manifest.limits?.startupTimeoutMs,
        trackRecord: false
      })
      handle = started
      for (const check of manifest.checks ?? []) {
        if (deferredKeys.has(`${check.tool}\u0000${check.name}`)) continue
        const startedAt = this.clock()
        const declaration = manifest.tools.find((t) => t.contract.tool?.name === check.tool)
        const timeout = declaration?.contract.invocation.timeoutMs ?? manifest.limits?.callTimeoutMs ?? this.defaultLimits.callTimeoutMs ?? 60_000
        try {
          const raw = await this.request(handle, 'invoke', {
            tool: check.tool,
            args: check.args ?? {},
            taskId: 'extension-verification',
            agentId: 'extension-verification',
            callId: `verify_${crypto.randomUUID()}`,
            credentials: {},
            timeoutMs: timeout
          })
          const result = normalizeResultMessage(raw)
          const expectOk = check.expectOk !== false
          const passed = result.ok === expectOk && !result.error?.includes('service_unavailable')
          checks.push({
            name: check.name,
            tool: check.tool,
            ok: passed,
            message: passed
              ? result.ok
                ? (result.content || '调用成功').slice(0, 200)
                : `按预期失败：${result.error ?? ''}`.slice(0, 200)
              : result.ok
                ? `验证用例期望失败，但调用成功`
                : `验证用例失败：${result.error ?? '未知错误'}`,
            durationMs: this.clock() - startedAt
          })
        } catch (err) {
          checks.push({
            name: check.name,
            tool: check.tool,
            ok: false,
            message: err instanceof Error ? err.message : String(err),
            durationMs: this.clock() - startedAt
          })
        }
      }
      for (const check of checks) if (!check.ok) errors.push(`${check.name}：${check.message}`)
      return {
        ok: errors.length === 0,
        id: manifest.id,
        version: manifest.version,
        checks,
        errors,
        warnings,
        verifiedAt,
        ...(deferred.length ? { deferred: deferred.map(({ name, tool, reason }) => ({ name, tool, reason })) } : {})
      }
    } catch (err) {
      return {
        ok: false,
        id: manifest.id,
        version: manifest.version,
        checks,
        errors: [...errors, err instanceof Error ? err.message : String(err)],
        warnings,
        verifiedAt,
        ...(deferred.length ? { deferred: deferred.map(({ name, tool, reason }) => ({ name, tool, reason })) } : {})
      }
    } finally {
      if (handle) await this.stopChild(handle, 'verify-finished')
      removeQuietly(sandboxRoot)
    }
  }

  /**
   * 批准 / 启用后在真实环境运行延迟的集成验证用例。
   * 会使用当前已授予的权限和凭据，可能产生真实副作用；调用方必须确认这是批准后的路径。
   */
  async verifyActiveExtension(
    id: string,
    options: { signal?: AbortSignal; onlyDeferred?: boolean } = {}
  ): Promise<ExtensionIntegrationResult> {
    await this.initialize()
    const verifiedAt = this.clock()
    const record = this.document.records[id]
    const child = this.children.get(id)
    if (!record || !child || record.status !== 'active' || !record.activeVersion) {
      return {
        ok: false,
        ran: false,
        id,
        checks: [],
        errors: [`扩展 ${id} 当前未启用，不能做集成验证`],
        verifiedAt,
        unverified: []
      }
    }
    const manifestRead = this.readManifestForVersion(id, record.activeVersion)
    if (!manifestRead.ok || !manifestRead.manifest) {
      return {
        ok: false,
        ran: false,
        id,
        version: record.activeVersion,
        checks: [],
        errors: manifestRead.errors,
        verifiedAt,
        unverified: []
      }
    }
    const manifest = manifestRead.manifest
    const deferred = this.deferredChecks(manifest)
    const deferredKeys = new Set(deferred.map((check) => `${check.tool}\u0000${check.name}`))
    const toRun = options.onlyDeferred === false
      ? [...(manifest.checks ?? [])]
      : deferred
    const verifiedToolNames = new Set(toRun.map((check) => check.tool))
    const unverified: string[] = []
    for (const tool of manifest.tools) {
      const name = tool.contract.tool?.name
      if (!name) continue
      const semantics = tool.contract.semantics
      const permissions = tool.contract.permissions
      const needsReal =
        !semantics.readOnly ||
        semantics.externalSideEffect ||
        (permissions?.credentials?.length ?? 0) > 0 ||
        (permissions?.scopes ?? []).some(
          (scope) =>
            (scope.kind === 'network' || scope.kind === 'credential') && scope.required !== false
        )
      if (needsReal && !verifiedToolNames.has(name)) {
        unverified.push(`${name}：需要真实副作用 / 网络 / 凭据，但没有对应的集成验证用例`)
      }
    }
    const checks: ExtensionIntegrationResult['checks'] = []
    const errors: string[] = []
    for (const check of toRun) {
      options.signal?.throwIfAborted()
      if (options.onlyDeferred !== false && !deferredKeys.has(`${check.tool}\u0000${check.name}`)) continue
      const controller = new AbortController()
      const onAbort = (): void => controller.abort()
      options.signal?.addEventListener('abort', onAbort, { once: true })
      const timeout = setTimeout(
        () => controller.abort(),
        manifest.limits?.callTimeoutMs ?? this.defaultLimits.callTimeoutMs ?? 60_000
      )
      const startedAt = this.clock()
      try {
        const result = await this.invokeHandler(check.tool, check.args ?? {}, {
          taskId: 'extension-integration-verification',
          goal: '批准后的真实环境集成验证',
          signal: controller.signal,
          source: 'host',
          hooks: {}
        })
        const expectOk = check.expectOk !== false
        const passed = result.ok === expectOk && !result.error?.includes('service_unavailable')
        checks.push({
          name: check.name,
          tool: check.tool,
          ok: passed,
          message: passed
            ? result.ok
              ? (result.content || '调用成功').slice(0, 200)
              : `按预期失败：${result.error ?? ''}`.slice(0, 200)
            : `集成验证失败：${result.error ?? result.content?.slice(0, 200) ?? '未知错误'}`,
          durationMs: this.clock() - startedAt
        } as ExtensionIntegrationResult['checks'][number] & { durationMs?: number })
      } catch (err) {
        checks.push({
          name: check.name,
          tool: check.tool,
          ok: false,
          message: err instanceof Error ? err.message : String(err)
        })
      } finally {
        clearTimeout(timeout)
        options.signal?.removeEventListener('abort', onAbort)
      }
    }
    for (const check of checks) if (!check.ok) errors.push(`${check.name}：${check.message}`)
    return {
      ok: errors.length === 0,
      ran: toRun.length > 0,
      id,
      version: record.activeVersion,
      checks,
      errors,
      verifiedAt,
      unverified
    }
  }

  /** 安装来源目录（人编写或知了生成都一样）。默认先验证再进入受管版本目录。 */
  async installFromDirectory(
    sourceDirectory: string,
    options: ExtensionInstallOptions = {}
  ): Promise<ExtensionInstallResult> {
    await this.initialize()
    const policy = this.policyFor(options.policy)
    if (policy.enabled === false) {
      return { ok: false, stage: 'manifest', errors: ['宿主已关闭可执行扩展；不能安装'] }
    }
    const manifestRead = readExtensionManifest(sourceDirectory)
    if (!manifestRead.ok || !manifestRead.manifest) {
      return { ok: false, stage: 'manifest', errors: manifestRead.errors }
    }
    const manifest = manifestRead.manifest
    const tree = readExtensionTree(sourceDirectory)
    if (!tree.ok) {
      return { ok: false, id: manifest.id, version: manifest.version, stage: 'copy', errors: [tree.error] }
    }
    const existing = this.document.records[manifest.id]
    if (existing) {
      // id 必须稳定指向同一扩展；版本目录不可变。
      const sameId = existing.installedVersions.includes(manifest.version)
      if (sameId) {
        const existingManifest = this.readManifestForVersion(manifest.id, manifest.version)
        const existingTree = readExtensionTree(this.versionDir(manifest.id, manifest.version))
        if (
          existingManifest.ok &&
          existingTree.ok &&
          existingTree.hash === tree.hash
        ) {
          // 幂等重装：内容一致时复用，不改变当前启用状态。
          const verification = await this.verifyDirectory(
            this.versionDir(manifest.id, manifest.version),
            manifest,
            policy
          )
          if (!verification.ok) {
            return {
              ok: false,
              id: manifest.id,
              version: manifest.version,
              stage: 'verify',
              errors: verification.errors,
              verification
            }
          }
          return {
            ok: true,
            id: manifest.id,
            version: manifest.version,
            record: cloneRecord(existing),
            manifest,
            reused: true,
            activated: existing.status === 'active',
            verification,
            warnings: [...manifestRead.warnings, ...verification.warnings]
          }
        }
        return {
          ok: false,
          id: manifest.id,
          version: manifest.version,
          stage: 'copy',
          errors: [`版本 ${manifest.version} 已存在且内容不同；扩展版本不可变，请提升版本号`]
        }
      }
    }

    const staging = path.join(this.root, 'installed', extensionDirName(manifest.id), `.staging-${crypto.randomUUID()}`)
    let verification: ExtensionVerificationResult
    try {
      writeTree(staging, tree.files)
      verification = options.skipVerification
        ? { ok: true, id: manifest.id, version: manifest.version, checks: [], errors: [], warnings: ['已跳过隔离验证（宿主显式要求）'], verifiedAt: this.clock() }
        : await this.verifyDirectory(staging, manifest, policy)
      if (!verification.ok) {
        removeQuietly(staging)
        return {
          ok: false,
          id: manifest.id,
          version: manifest.version,
          stage: 'verify',
          errors: verification.errors,
          verification
        }
      }
      const destination = this.versionDir(manifest.id, manifest.version)
      this.ensureDir(path.dirname(destination))
      if (fs.existsSync(destination)) {
        // 并发安装 / 已由别的路径写入：重新核对内容。
        const destTree = readExtensionTree(destination)
        if (!destTree.ok || destTree.hash !== tree.hash) {
          removeQuietly(staging)
          return {
            ok: false,
            id: manifest.id,
            version: manifest.version,
            stage: 'copy',
            errors: [`版本 ${manifest.version} 在安装过程中被另一份不同内容占用`]
          }
        }
        removeQuietly(staging)
      } else {
        fs.renameSync(staging, destination)
      }
    } catch (err) {
      removeQuietly(staging)
      return {
        ok: false,
        id: manifest.id,
        version: manifest.version,
        stage: 'copy',
        errors: [err instanceof Error ? err.message : String(err)]
      }
    }

    const now = this.clock()
    const record: ExtensionRecord = existing
      ? {
          ...existing,
          installedVersions: existing.installedVersions.includes(manifest.version)
            ? existing.installedVersions
            : [...existing.installedVersions, manifest.version],
          lastVerifiedAt: verification.verifiedAt,
          verificationNote: verification.checks.length
            ? `通过 ${verification.checks.length} 项隔离验证`
            : '结构与一致性检查通过',
          updatedAt: now,
          history: [
            ...existing.history,
            { version: manifest.version, at: now, action: 'install', note: recordVerifyNote(verification) }
          ]
        }
      : {
          id: manifest.id,
          enabled: false,
          status: 'installed',
          installedVersions: [manifest.version],
          grantedScopes: [],
          grantedCredentials: [],
          installedAt: now,
          updatedAt: now,
          lastVerifiedAt: verification.verifiedAt,
          verificationNote: recordVerifyNote(verification),
          health: 'needs-auth',
          healthReason: '已安装，尚未启用',
          history: [{ version: manifest.version, at: now, action: 'install', note: recordVerifyNote(verification) }]
        }
    this.document.records[manifest.id] = record
    this.persist()
    // 写一份验证记录，便于审计与升级后核对。
    try {
      const file = path.join(this.root, 'verifications', `${extensionDirName(manifest.id)}-${manifest.version}.json`)
      atomicWrite(file, JSON.stringify(verification, null, 2))
    } catch (err) {
      this.issues.push(`写入验证记录失败：${err instanceof Error ? err.message : String(err)}`)
    }

    let activation: ExtensionActivationResult | undefined
    // 宿主预授权范围内自动启用由 policy.autoActivate 决定；用户明确 approve 时即使
    // autoActivate=false 也进入启用流程（仍按权限范围判断，不会自动越权）。
    const shouldActivate =
      options.activate !== false && (policy.autoActivate !== false || options.approve === true)
    if (shouldActivate) {
      activation = await this.activate(manifest.id, {
        version: manifest.version,
        approve: options.approve === true
      })
    }
    return {
      ok: true,
      id: manifest.id,
      version: manifest.version,
      record: cloneRecord(this.document.records[manifest.id]!),
      manifest,
      reused: false,
      activated: Boolean(activation?.ok),
      verification,
      ...(activation ? { activation } : {}),
      warnings: [...manifestRead.warnings, ...verification.warnings]
    }
  }

  /** 按预授权策略启用扩展；超出范围的权限只有 approve=true 才会授予。 */
  async activate(id: string, options: ExtensionActivationOptions = {}): Promise<ExtensionActivationResult> {
    await this.initialize()
    if (this.closed) return { ok: false, code: 'disabled_by_policy', reason: '扩展运行时已关闭' }
    const policy = this.policy
    if (policy.enabled === false) {
      return { ok: false, code: 'disabled_by_policy', reason: '宿主已关闭可执行扩展' }
    }
    const record = this.document.records[id]
    if (!record) return { ok: false, code: 'not_found', reason: `没有这个扩展：${id}` }
    const version = options.version ?? record.activeVersion ?? record.installedVersions.at(-1)
    if (!version || !record.installedVersions.includes(version)) {
      return { ok: false, code: 'not_installed', reason: `扩展 ${id} 没有版本 ${version ?? '(未指定)'}` }
    }
    const manifestRead = this.readManifestForVersion(id, version)
    if (!manifestRead.ok || !manifestRead.manifest) {
      this.markFailed(record, `扩展 ${id}@${version} 清单损坏：${manifestRead.errors.join('；')}`)
      this.persist()
      return { ok: false, code: 'invalid_manifest', reason: manifestRead.errors.join('；'), errors: manifestRead.errors }
    }
    const manifest = manifestRead.manifest
    let missing = this.missingFor(manifest, record, policy)
    if (missing.length) {
      if (options.approve === true) {
        // 用户 / 宿主显式同意新增权限：写入授权记录（不是系统级沙箱）。
        const merged = new Map<string, HandPermissionScope>()
        for (const scope of record.grantedScopes) merged.set(scopeKey(scope), scope)
        for (const scope of missing) merged.set(scopeKey(scope), { ...scope })
        record.grantedScopes = [...merged.values()]
        record.updatedAt = this.clock()
        record.history.push({
          version,
          at: this.clock(),
          action: 'activate',
          note: `用户授权新增权限：${missing.map((s) => `${s.kind}:${s.scope}:${s.access}`).join('、')}`
        })
        this.persist()
        missing = []
      } else {
        record.health = 'needs-auth'
        record.healthReason = `需要授权：${missing.map((s) => `${s.kind}:${s.scope}:${s.access}`).join('、')}`
        record.updatedAt = this.clock()
        this.persist()
        return {
          ok: false,
          code: 'needs_approval',
          reason: `扩展 ${id} 需要宿主未预授权的权限：${missing.map((s) => `${s.kind}:${s.scope}:${s.access}`).join('、')}`,
          missing,
          record: cloneRecord(record)
        }
      }
    }
    const credentials = this.credentialValuesFor(manifest, record, policy)
    if (credentials.missing.length) {
      // 缺少凭据值的扩展保持停用；宿主配置后再由用户 / 预授权流程重新启用，
      // 不能让记录继续显示为 active 却没有可调用的进程。
      record.enabled = false
      record.status = 'disabled'
      record.health = 'needs-config'
      record.healthReason = `需要宿主提供凭据：${credentials.missing.join('、')}`
      record.failureReason = `缺少凭据：${credentials.missing.join('、')}`
      record.updatedAt = this.clock()
      this.persist()
      return {
        ok: false,
        code: 'missing_credential',
        reason: `扩展 ${id} 已获授权但宿主没有提供凭据值：${credentials.missing.join('、')}`,
        missing: credentials.missing.map((name) => ({ kind: 'credential' as const, scope: name, access: 'use' as const, required: true })),
        record: cloneRecord(record)
      }
    }
    if (this.children.has(id) && !options.restart && record.status === 'active' && record.activeVersion === version) {
      return { ok: true, record: cloneRecord(record), manifest, tools: manifest.tools.map((t) => t.contract.tool!.name) }
    }
    if (this.children.has(id)) await this.stopChild(this.children.get(id)!, 'reactivate')

    const dataDir = canonicalPath(this.dataDir(id))
    this.ensureDir(dataDir)
    const canonicalDataDir = canonicalPath(dataDir)
    if (this.prepareRunner) this.ensureRunner()
    // 宿主预授权是上限。每个版本仅取得清单请求且实际获准的范围。
    const available = this.grantedFor(record, policy)
    const granted = collectExtensionPermissions(manifest).scopes.filter(scope =>
      !missingExtensionPermissions([scope], available).length)
    for (const scope of granted) {
      if (scope.kind !== 'filesystem' || !scope.scope.startsWith('path:')) continue
      const resolved = { ...scope, scope: 'path:' + canonicalPath(scope.scope.slice(5)) }
      const realGrants = available.map(item => item.scope.startsWith('path:')
        ? { ...item, scope: 'path:' + canonicalPath(item.scope.slice(5)) } : item)
      if (missingExtensionPermissions([resolved], realGrants).length) {
        return { ok: false, code: 'unsupported_permission', reason: '扩展路径越出授权目录' }
      }
    }
    const extensionDir = canonicalPath(this.versionDir(id, version))
    const sandbox = buildExtensionSandbox({
      extensionDir,
      dataDir: canonicalDataDir,
      runnerFile: canonicalPath(this.runnerFile),
      workspaceRoot: this.workspaceRoot,
      grantedScopes: granted,
      memoryMb: manifest.limits?.memoryMb ?? this.defaultLimits.memoryMb,
      capabilities: this.capabilities,
      allowUnenforcedPermissions: policy.allowUnenforcedPermissions === true,
      commandAllowlist: policy.commandAllowlist,
      networkPolicy: policy.networkPolicy,
      guardFile: this.guardFile,
      env: policy.env
    })
    if (!sandbox.ok) {
      this.markFailed(record, sandbox.reason ?? '权限无法强制')
      this.persist()
      return {
        ok: false,
        code: 'unsupported_permission',
        reason: sandbox.reason ?? '当前环境无法强制所需权限',
        record: cloneRecord(record)
      }
    }
    try {
      const handle = await this.spawnExtension(manifest, extensionDir, canonicalDataDir, sandbox, {
        // 凭据值不放进初始化上下文；只在每次已授权的调用里按需传递。
        credentials: {},
        policy,
        startupTimeoutMs: manifest.limits?.startupTimeoutMs ?? this.defaultLimits.startupTimeoutMs,
        trackRecord: true
      })
      handle.ready.catch(() => undefined)
      // 重新启用时先清掉这个扩展旧的工具映射，再登记新版本的。
      for (const [name, info] of [...this.toolMap.entries()]) {
        if (info.extensionId === id) this.toolMap.delete(name)
      }
      // 登记工具映射；重名工具不会被静默覆盖。
      for (const tool of manifest.tools) {
        const name = tool.contract.tool!.name
        const existing = this.toolMap.get(name)
        if (existing && existing.extensionId !== id) {
          this.issues.push(`工具 ${name} 与扩展 ${existing.extensionId} 重名，${id} 的同名工具不进入能力目录`)
          continue
        }
        this.toolMap.set(name, { extensionId: id, tool: name, declaration: tool.contract })
      }
      const previousVersion = record.activeVersion && record.activeVersion !== version ? record.activeVersion : record.previousVersion
      record.activeVersion = version
      record.status = 'active'
      record.enabled = true
      record.health = 'ready'
      delete record.healthReason
      delete record.failureReason
      if (previousVersion && previousVersion !== version) record.previousVersion = previousVersion
      record.updatedAt = this.clock()
      record.history.push({ version, at: this.clock(), action: 'activate' })
      this.persist()
      this.syncRegistries()
      return { ok: true, record: cloneRecord(record), manifest, tools: manifest.tools.map((t) => t.contract.tool!.name) }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.markFailed(record, `扩展 ${id} 启动失败：${message}`)
      this.persist()
      return { ok: false, code: 'startup_failed', reason: message, record: cloneRecord(record) }
    }
  }

  private markFailed(record: ExtensionRecord, reason: string): void {
    record.status = 'failed'
    record.enabled = false
    record.health = 'error'
    record.healthReason = reason
    record.failureReason = reason
    record.updatedAt = this.clock()
    record.history.push({ version: record.activeVersion ?? 'unknown', at: this.clock(), action: 'failure', note: reason.slice(0, 300) })
  }

  /** 重启失败 / 崩溃的扩展；权限仍按已记录范围判断。 */
  async restart(id: string): Promise<ExtensionActivationResult> {
    return this.activate(id, { version: this.document.records[id]?.activeVersion, restart: true })
  }

  /** 停用：停止进程、移出工具映射，保留版本与数据。 */
  async disable(id: string): Promise<{ ok: boolean; reason?: string; record?: ExtensionRecord }> {
    await this.initialize()
    const record = this.document.records[id]
    if (!record) return { ok: false, reason: `没有这个扩展：${id}` }
    const child = this.children.get(id)
    if (child) await this.stopChild(child, 'disable')
    for (const [name, info] of [...this.toolMap.entries()]) {
      if (info.extensionId === id) this.toolMap.delete(name)
    }
    record.enabled = false
    record.status = 'disabled'
    record.health = 'disabled'
    record.healthReason = '已停用'
    record.updatedAt = this.clock()
    record.history.push({ version: record.activeVersion ?? 'unknown', at: this.clock(), action: 'deactivate' })
    this.persist()
    this.syncRegistries()
    return { ok: true, record: cloneRecord(record) }
  }

  /** 卸载：停止并删除已安装版本与记录；默认保留数据目录。 */
  async uninstall(id: string, options: { keepData?: boolean } = {}): Promise<ExtensionUninstallResult> {
    await this.initialize()
    const record = this.document.records[id]
    if (!record) return { ok: false, id, reason: `没有这个扩展：${id}` }
    const child = this.children.get(id)
    if (child) await this.stopChild(child, 'uninstall')
    for (const [name, info] of [...this.toolMap.entries()]) {
      if (info.extensionId === id) this.toolMap.delete(name)
    }
    const removed = [...record.installedVersions]
    // 只删除本运行时受管目录下的扩展目录，不跟随符号链接。
    const installed = path.join(this.root, 'installed', extensionDirName(id))
    if (fs.existsSync(installed) && isInside(path.join(this.root, 'installed'), installed)) {
      removeQuietly(installed)
    }
    if (options.keepData === false) {
      const data = this.dataDir(id)
      if (fs.existsSync(data) && isInside(path.join(this.root, 'data'), data)) removeQuietly(data)
    }
    delete this.document.records[id]
    this.persist()
    this.syncRegistries()
    return { ok: true, id, removedVersions: removed, keptData: options.keepData !== false }
  }

  /**
   * 撤回失败版本：回滚到上一版本（或指定版本）。
   * 新版本启动失败时保留原有可用版本为当前版本，不让备份也一起失效。
   */
  async rollback(id: string, version?: string): Promise<ExtensionActivationResult> {
    await this.initialize()
    const record = this.document.records[id]
    if (!record) return { ok: false, code: 'not_found', reason: `没有这个扩展：${id}` }
    const current = record.activeVersion
    const target = version ?? record.previousVersion
    if (!target || target === current) {
      return { ok: false, code: 'not_installed', reason: `扩展 ${id} 没有可回滚的上一版本` }
    }
    if (!record.installedVersions.includes(target)) {
      return { ok: false, code: 'not_installed', reason: `扩展 ${id} 的版本 ${target} 已不在受管目录` }
    }
    const oldChild = this.children.get(id)
    if (oldChild) await this.stopChild(oldChild, 'rollback')
    const result = await this.activate(id, { version: target })
    if (result.ok) {
      record.previousVersion = current
      record.updatedAt = this.clock()
      record.history.push({ version: target, at: this.clock(), action: 'rollback', note: current ? `从 ${current} 撤回` : undefined })
      this.persist()
      return result
    }
    if (current && record.installedVersions.includes(current)) {
      const restored = await this.activate(id, { version: current, restart: true })
      if (restored.ok) {
        return {
          ok: false,
          code: result.code,
          reason: `回滚到 ${target} 失败：${result.ok ? '' : result.reason}；已恢复 ${current}`,
          record: restored.record
        }
      }
    }
    return result
  }

  /** 列出扩展摘要（包含不可用 / 待授权的扩展）。 */
  list(): ExtensionSummary[] {
    const summaries: ExtensionSummary[] = []
    for (const record of Object.values(this.document.records)) {
      const version = record.activeVersion ?? record.installedVersions.at(-1)
      const manifest = version ? this.readManifestForVersion(record.id, version).manifest : undefined
      const requires = manifest ? requiredExtensionPermissions(manifest) : []
      const granted = manifest ? this.grantedFor(record, this.policy) : []
      const missing = manifest ? missingExtensionPermissions(requires, granted) : []
      const active = this.children.get(record.id)
      const available = Boolean(active && !active.closing)
      summaries.push({
        id: record.id,
        ...(manifest ? { name: manifest.name, version: manifest.version, description: manifest.description } : {}),
        enabled: record.enabled,
        status: available ? 'active' : record.status,
        ...(record.activeVersion ? { activeVersion: record.activeVersion } : {}),
        ...(record.previousVersion ? { previousVersion: record.previousVersion } : {}),
        installedVersions: [...record.installedVersions],
        health: available ? 'ready' : record.health,
        ...(record.healthReason ? { healthReason: record.healthReason } : {}),
        tools: manifest ? manifest.tools.map((t) => t.contract.tool?.name ?? '').filter(Boolean) : [],
        requires,
        missingPermissions: missing,
        generated: manifest ? manifest.tools.some((t) => t.contract.identity.origin === 'generated') : false,
        updatedAt: record.updatedAt
      })
    }
    return summaries.sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * 投影为能力目录条目。内核 / 宿主用这份事实判断“现在是否真的可用”，
   * 不再用声明里的 readiness 覆盖现实。
   */
  describe(): ExtensionDescriptorView[] {
    const views: ExtensionDescriptorView[] = []
    for (const record of Object.values(this.document.records)) {
      const version = record.activeVersion ?? record.installedVersions.at(-1)
      const errors: string[] = []
      let manifest: ExtensionManifest | undefined
      if (version) {
        const read = this.readManifestForVersion(record.id, version)
        manifest = read.manifest
        errors.push(...read.errors)
      } else {
        errors.push('没有已安装版本')
      }
      const active = this.children.get(record.id)
      const available = Boolean(active && !active.closing)
      const facts = {
        installed: Boolean(version),
        available,
        authorized: record.enabled && record.status === 'active',
        verified: Boolean(record.lastVerifiedAt),
        // 只有明确停用才投影为 disabled；崩溃 / 启动失败应显示为 error，而不是“已停用”。
        disabled: record.status === 'disabled',
        ...(record.status === 'disabled' ? { disabledReason: '已停用' } : {}),
        reason: record.healthReason ?? record.failureReason,
        health: available ? ('ready' as const) : record.health,
        healthReason: record.health === 'ready' ? undefined : record.healthReason ?? record.failureReason,
        ...(record.lastVerifiedAt !== undefined ? { checkedAt: record.lastVerifiedAt } : {})
      }
      const contracts = manifest ? contractsWithHostFacts(manifest, facts) : []
      const descriptors = contracts.map((contract) => handContractToDescriptor(contract))
      views.push({ id: record.id, record: cloneRecord(record), ...(manifest ? { manifest } : {}), contracts, descriptors, errors })
    }
    return views.sort((a, b) => a.id.localeCompare(b.id))
  }

  /** 当前扩展工具名 → 扩展 id。 */
  toolNames(): Array<{ name: string; extensionId: string }> {
    return [...this.toolMap.entries()].map(([name, info]) => ({ name, extensionId: info.extensionId }))
  }

  /**
   * 把当前启用的扩展工具注册到宿主工具表。返回解绑函数。
   * 注册失败只记录 issue，不抛出到内核。
   */
  attach(registry: ToolRegistry): { names: string[]; detach: () => void } {
    const attachment = { registry, names: new Set<string>() }
    this.attachments.add(attachment)
    this.syncAttachment(attachment)
    return {
      names: [...attachment.names],
      detach: () => {
        for (const name of attachment.names) {
          if (registry.has(name)) registry.unregister(name)
        }
        this.attachments.delete(attachment)
      }
    }
  }

  private syncRegistries(): void {
    for (const attachment of this.attachments) this.syncAttachment(attachment)
  }

  private syncAttachment(attachment: { registry: ToolRegistry; names: Set<string> }): void {
    for (const name of [...attachment.names]) {
      if (attachment.registry.has(name)) attachment.registry.unregister(name)
    }
    attachment.names.clear()
    for (const view of this.describe()) {
      if (view.record.status !== 'active' || !this.children.has(view.id)) continue
      const manifest = view.manifest
      if (!manifest) continue
      const disabledTools = new Set(this.policy.disabledTools?.[view.id] ?? [])
      for (let i = 0; i < manifest.tools.length; i++) {
        const declaration = manifest.tools[i]!
        const contract = view.contracts[i]!
        const toolName = contract.tool?.name
        if (!toolName) continue
        if (disabledTools.has(toolName)) continue
        const existing = this.toolMap.get(toolName)
        if (existing && existing.extensionId !== view.id) continue
        if (attachment.registry.has(toolName)) {
          this.issues.push(`工具 ${toolName} 已被其他工具占用，未注册扩展 ${view.id}`)
          continue
        }
        try {
          const spec = projectToolSpec(contract, declaration.inputSchema)
          attachment.registry.register(spec, async (args, ctx) => this.invokeHandler(toolName, args, ctx))
          attachment.names.add(toolName)
        } catch (err) {
          this.issues.push(`注册扩展工具 ${toolName} 失败：${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
  }

  private async invokeHandler(
    toolName: string,
    args: Record<string, unknown>,
    ctx: ToolContext
  ): Promise<Omit<ToolResult, 'callId'>> {
    const info = this.toolMap.get(toolName)
    if (!info) {
      return { ok: false, content: '', error: `扩展工具不可用：${toolName}` }
    }
    const record = this.document.records[info.extensionId]
    const child = this.children.get(info.extensionId)
    if (!record || !child || record.status !== 'active') {
      return {
        ok: false,
        content: '',
        error: `扩展 ${info.extensionId} 当前不可用，请重新启用或修复`,
        meta: { errorCode: 'service_unavailable' }
      }
    }
    const declaration = info.declaration
    const timeout = declaration.invocation.timeoutMs
    try {
      const raw = await this.request(child, 'invoke', {
        tool: toolName,
        args,
        taskId: ctx.taskId,
        agentId: ctx.agentId,
        callId: `ext_${crypto.randomUUID()}`,
        credentials: this.credentialValuesFor(
          (await this.readManifestForVersion(info.extensionId, record.activeVersion!)).manifest!,
          record,
          this.policy
        ).values,
        timeoutMs: timeout
      }, ctx.signal, timeout, (update) => ctx.onProgress?.(ctx.callId ?? '', update))
      const result = normalizeResultMessage(raw)
      return {
        ok: result.ok,
        content: result.content,
        ...(result.output !== undefined ? { output: result.output } : {}),
        ...(result.image !== undefined ? { image: result.image } : {}),
        ...(result.verified !== undefined ? { verified: result.verified } : {}),
        ...(result.partial !== undefined ? { partial: result.partial } : {}),
        ...(result.error ? { error: result.error } : {}),
        meta: {
          ...(result.meta ?? {}),
          extension: info.extensionId,
          ...(result.effect ? { effect: result.effect } : {}),
          ...(result.ok ? {} : { errorCode: 'execution_failed' })
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        content: '',
        error: message,
        meta: {
          extension: info.extensionId,
          effect: { status: 'unknown' },
          errorCode: /超时|timeout/i.test(message)
            ? 'timed_out'
            : /取消|abort/i.test(message)
              ? 'cancelled'
              : 'service_unavailable'
        }
      }
    }
  }

  private spawnExtension(
    manifest: ExtensionManifest,
    extensionDir: string,
    dataDir: string,
    sandbox: { args: string[]; env: Record<string, string>; cwd: string },
    options: {
      credentials: Record<string, string>
      policy: ExtensionPermissionPolicy
      startupTimeoutMs?: number
      trackRecord: boolean
    }
  ): Promise<ChildHandle> {
    return new Promise<ChildHandle>((resolve, reject) => {
      const args = [...sandbox.args, canonicalPath(this.runnerFile)]
      const [command, argv] = this.offlineSandbox
        ? offlineExtensionCommand(this.nodePath, args) : [this.nodePath, args] as const
      const child = this.spawnProcess(command, argv, {
        cwd: sandbox.cwd,
        env: sandbox.env,
        stdio: ['pipe', 'pipe', 'pipe']
      }) as ChildProcessWithoutNullStreams
      const handle: ChildHandle = {
        id: manifest.id,
        version: manifest.version,
        process: child,
        pending: new Map(),
        buffer: '',
        stderr: '',
        closing: false,
        tracked: options.trackRecord,
        ready: Promise.resolve()
      }
      let settled = false
      const startupTimeout = options.startupTimeoutMs ?? this.defaultLimits.startupTimeoutMs ?? 10_000
      const startupTimer = setTimeout(() => {
        if (settled) return
        settled = true
        this.killChild(child)
        reject(new Error(`扩展启动超时（${startupTimeout}ms）`))
      }, startupTimeout)
      const finishStartup = () => {
        if (settled) return
        settled = true
        clearTimeout(startupTimer)
        resolve(handle)
      }
      const failStartup = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(startupTimer)
        this.closeHandle(handle)
        reject(err)
      }
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        handle.buffer += chunk
        let index: number
        while ((index = handle.buffer.indexOf('\n')) >= 0) {
          const line = handle.buffer.slice(0, index).trim()
          handle.buffer = handle.buffer.slice(index + 1)
          if (!line) continue
          let message: Record<string, unknown>
          try {
            message = JSON.parse(line) as Record<string, unknown>
          } catch {
            this.logger(`扩展 ${manifest.id} 输出无法解析：${line.slice(0, 200)}`)
            continue
          }
          this.onMessage(handle, message, failStartup, finishStartup)
        }
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        handle.stderr = (handle.stderr + chunk).slice(-4000)
      })
      child.on('error', (err) => {
        this.issues.push(`扩展 ${manifest.id} 进程错误：${err.message}`)
        failStartup(err)
      })
      child.on('exit', (code, signal) => {
        handle.lastExit = `code=${code ?? 'null'} signal=${signal ?? 'null'}`
        if (!settled) {
          this.closeHandle(handle)
          failStartup(new Error(`扩展启动时退出（${handle.lastExit}）${handle.stderr ? `：${handle.stderr.slice(-200)}` : ''}`))
        } else if (!handle.closing && handle.tracked) {
          // 先同步标记失败并移出工具映射，再拒绝等待中的调用，避免“进程已走但状态仍 active”。
          void this.onChildExit(handle, code, signal)
          this.closeHandle(handle)
        } else {
          this.closeHandle(handle)
        }
      })
      if (options.trackRecord) this.children.set(manifest.id, handle)
      // 发送 init；ready 消息通过 pending 等待。
      const initId = this.nextRequestId++
      const pending = new Promise<unknown>((res, rej) => {
        handle.pending.set(initId, { resolve: res, reject: rej })
      })
      child.stdin.write(
        JSON.stringify({
          id: initId,
          type: 'init',
          params: {
            protocolVersion: 1,
            entry: manifest.runtime.entry,
            extensionDir,
            dataDir,
            tools: manifest.tools.map((t) => t.contract.tool!.name),
            limits: {
              memoryMb: manifest.limits?.memoryMb ?? this.defaultLimits.memoryMb,
              callTimeoutMs: manifest.limits?.callTimeoutMs ?? this.defaultLimits.callTimeoutMs
            },
            credentials: options.credentials,
            version: manifest.version,
            id: manifest.id
          }
        }) + '\n'
      )
      pending.then(
        () => finishStartup(),
        (err) => failStartup(err instanceof Error ? err : new Error(String(err)))
      )
    })
  }

  private onMessage(
    handle: ChildHandle,
    message: Record<string, unknown>,
    failStartup: (err: Error) => void,
    finishStartup: () => void
  ): void {
    const type = message['type']
    if (type === 'booted') return
    if (type === 'log') {
      this.logger(`[扩展 ${handle.id}] ${String(message['message'] ?? '').slice(0, 1000)}`)
      return
    }
    if (type === 'fatal') {
      const text = String(message['message'] ?? '扩展进程致命错误')
      this.logger(`[扩展 ${handle.id}] fatal: ${text.slice(0, 1000)}`)
      const err = new Error(text.slice(0, 1000))
      failStartup(err)
      for (const pending of handle.pending.values()) pending.reject(err)
      handle.pending.clear()
      return
    }
    const id = typeof message['id'] === 'number' ? message['id'] : undefined
    if (id === undefined) return
    const pending = handle.pending.get(id)
    if (!pending) return
    if (type === 'progress') {
      pending.onProgress?.(message['progress'])
      return
    }
    if (type === 'ready') {
      handle.pending.delete(id)
      if (pending.timer) clearTimeout(pending.timer)
      pending.resolve(message)
      finishStartup()
      return
    }
    if (type === 'pong' || type === 'result' || type === 'bye') {
      handle.pending.delete(id)
      if (pending.timer) clearTimeout(pending.timer)
      pending.resolve(type === 'result' ? message['result'] : message)
      return
    }
    if (type === 'error') {
      handle.pending.delete(id)
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(new Error(String(message['message'] ?? '扩展执行失败')))
    }
  }

  private request(
    handle: ChildHandle,
    type: 'invoke' | 'ping',
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
    onProgress?: (update: ToolProgressUpdate) => void
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (handle.closing) return reject(new Error('扩展进程已停止'))
      if (signal?.aborted) return reject(new Error('调用已取消'))
      const id = this.nextRequestId++
      const timeout = Math.max(1, Math.min(timeoutMs ?? this.defaultLimits.callTimeoutMs ?? 60_000, 600_000))
      let progressCount = 0
      // 先发协作取消消息，给扩展一个很短的清理窗口；超时后仍强制回收子进程。
      const cancelThenReap = (reason: 'aborted' | 'timeout'): void => {
        const pending = handle.pending.get(id)
        if (!pending) return
        handle.pending.delete(id)
        if (pending.timer) clearTimeout(pending.timer)
        signal?.removeEventListener('abort', onAbort)
        try {
          handle.process.stdin.write(
            JSON.stringify({ id, type: 'cancel', params: { reason } }) + '\n'
          )
        } catch {
          /* 管道已关闭，直接回收 */
        }
        const graceMs = reason === 'aborted' ? 500 : Math.max(20, Math.min(150, Math.floor(timeout * 0.1)))
        const reapTimer = setTimeout(() => {
          this.killChild(handle.process)
          handle.lastExit = handle.lastExit ?? reason
          if (handle.tracked) {
            void this.onChildExit(
              handle,
              null,
              null,
              reason === 'aborted' ? '调用被取消' : `调用超时（${timeout}ms）`
            )
          }
          reject(
            new Error(
              reason === 'aborted' ? '调用已取消' : `扩展调用超时（${timeout}ms）`
            )
          )
        }, graceMs)
        reapTimer.unref?.()
      }
      const onAbort = () => {
        cancelThenReap(signal?.reason?.name === 'TimeoutError' ? 'timeout' : 'aborted')
      }
      const timer = setTimeout(() => {
        cancelThenReap('timeout')
      }, timeout)
      handle.pending.set(id, {
        resolve: (value) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(value)
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
        timer,
        onProgress: (raw) => {
          if (progressCount >= 200) return
          const update = normalizeProgressUpdate(raw)
          if (!update) return
          progressCount += 1
          try {
            onProgress?.(update)
          } catch {
            /* 进度观察者失败不影响调用 */
          }
        }
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        handle.process.stdin.write(JSON.stringify({ id, type, params }) + '\n')
      } catch (err) {
        handle.pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private async onChildExit(
    handle: ChildHandle,
    code: number | null,
    signal: NodeJS.Signals | null,
    overrideReason?: string
  ): Promise<void> {
    const record = this.document.records[handle.id]
    if (!record || handle.closing) return
    // 只处理仍然是同一个活动进程的退出；已被替换的旧进程不影响新状态。
    if (this.children.get(handle.id) !== handle) return
    this.children.delete(handle.id)
    const reason = overrideReason ?? `扩展进程退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）${handle.stderr ? `：${handle.stderr.slice(-300)}` : ''}`
    this.markFailed(record, reason)
    for (const [name, info] of [...this.toolMap.entries()]) {
      if (info.extensionId === handle.id) this.toolMap.delete(name)
    }
    try {
      this.persist()
    } catch {
      /* ignore */
    }
    this.syncRegistries()
  }

  private closeHandle(handle: ChildHandle): void {
    const err = new Error('扩展进程已退出')
    for (const pending of handle.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.reject(err)
    }
    handle.pending.clear()
    if (this.children.get(handle.id) === handle) this.children.delete(handle.id)
  }

  private killChild(child: ChildProcessWithoutNullStreams): void {
    try {
      child.kill('SIGTERM')
    } catch {
      /* ignore */
    }
  }

  private async stopChild(handle: ChildHandle, reason: string): Promise<void> {
    handle.closing = true
    try {
      const id = this.nextRequestId++
      await Promise.race([
        new Promise<void>((resolve, reject) => {
          handle.pending.set(id, {
            resolve: () => resolve(),
            reject: (err) => reject(err),
            timer: setTimeout(() => {
              handle.pending.delete(id)
              reject(new Error('扩展停止超时'))
            }, 1500)
          })
          try {
            handle.process.stdin.write(JSON.stringify({ id, type: 'shutdown', params: { reason } }) + '\n')
          } catch {
            /* ignore */
          }
        }),
        new Promise<void>((resolve) => setTimeout(resolve, 1600))
      ])
    } catch {
      /* ignore */
    }
    this.closeHandle(handle)
    if (handle.process.exitCode === null && handle.process.signalCode === null) {
      try {
        handle.process.kill('SIGTERM')
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        if (handle.process.exitCode === null) {
          try {
            handle.process.kill('SIGKILL')
          } catch {
            /* ignore */
          }
        }
      }, 1200).unref?.()
    }
    if (this.children.get(handle.id) === handle) this.children.delete(handle.id)
  }

  /** 关闭运行时、停止所有扩展子进程（不改变已启用的持久化状态）。 */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const handles = [...this.children.values()]
    await Promise.all(handles.map((handle) => this.stopChild(handle, 'runtime-close')))
    for (const attachment of this.attachments) {
      for (const name of attachment.names) {
        if (attachment.registry.has(name)) attachment.registry.unregister(name)
      }
      attachment.names.clear()
    }
    this.attachments.clear()
    this.toolMap.clear()
  }

  /** 运行时内部诊断（不包含凭据值）。 */
  diagnostics(): string[] {
    return [...this.issues]
  }
}

function recordVerifyNote(verification: ExtensionVerificationResult): string {
  if (verification.checks.length) {
    return `隔离验证通过：${verification.checks.map((c) => c.name).join('、')}`
  }
  return '结构、契约一致性与启动检查通过'
}

export { isSafeExtensionPath as isSafeExtensionEntryPath, isStrictSubset as coversRequiredScopes }
