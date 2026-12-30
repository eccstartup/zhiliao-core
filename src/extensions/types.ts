/**
 * 可执行扩展的声明语义。
 *
 * 扩展沿用 self/contract.ts 的统一手脚契约：身份、观察 / 行动语义、
 * 权限边界、就绪事实、调用结果与版本兼容都不另立一套。这里只增加
 * 「一个可执行扩展包如何声明它的工具、运行时入口和验证用例」。
 *
 * 内核只读声明、做结构校验和投影；加载、沙箱、进程、安装、权限授予
 * 与回滚由默认最小运行时 / 宿主负责。
 */

import {
  HAND_ADAPTER_INTERFACE_VERSIONS,
  HAND_CONTRACT_VERSION,
  validateHandContract,
  type HandContract,
  type HandHealth,
  type HandHealthState,
  type HandInvocation,
  type HandPermissionScope,
  type HandPermissions,
  type HandReadiness,
  type HandValidationIssue,
  type HandValidationResult
} from '../self/contract.js'

/** 清单格式版本；未知版本必须拒绝，不能“尽量读”。 */
export const EXTENSION_MANIFEST_VERSION = 1

/** 扩展宿主与扩展进程之间的协议版本。 */
export const EXTENSION_RUNNER_PROTOCOL_VERSION = 1

export interface ExtensionRuntimeDeclaration {
  kind: 'node'
  /** 相对扩展根目录的入口模块。只允许是根目录内的普通文件。 */
  entry: string
  engines?: { node?: string }
}

export interface ExtensionToolDeclaration {
  /** 完整的手脚契约；宿主在安装 / 启用时用真实事实覆盖 readiness 与 health。 */
  contract: HandContract
  /** 模型参数表；与 contract 一起投影成 ToolSpec。 */
  inputSchema: Record<string, unknown>
}

/**
 * 候选验证用例：在隔离环境里实际调用一次只读工具（或声明 expectOk=false 的失败路径）。
 * 需要写真实用户数据、联网或费用的行为不能作为安装前自动验证。
 */
export interface ExtensionVerificationCheck {
  name: string
  tool: string
  args?: Record<string, unknown>
  expectOk?: boolean
}

export interface ExtensionLimits {
  /** 单个扩展进程的 V8 堆上限。默认 256 MB。 */
  memoryMb?: number
  /** 启动到就绪的最长时间。默认 10 秒。 */
  startupTimeoutMs?: number
  /** 单次调用默认超时；工具契约里的 invocation.timeoutMs 优先。 */
  callTimeoutMs?: number
  /** 同时进行的调用上限；默认 1（与 HandInvocation.concurrency 取较小值）。 */
  maxConcurrency?: number
}

export interface ExtensionManifest {
  formatVersion: typeof EXTENSION_MANIFEST_VERSION
  /** 扩展包 id，也是能力 identity.packageId / namespace；形如 ext:markdown-report。 */
  id: string
  name: string
  version: string
  description: string
  publisher?: string
  /** 可选图标：相对扩展根目录的 png / svg / webp / jpeg，宿主展示时会限制大小。 */
  icon?: string
  runtime: ExtensionRuntimeDeclaration
  /** 扩展级权限边界；应覆盖所有工具声明的必需权限。 */
  permissions: HandPermissions
  tools: ExtensionToolDeclaration[]
  limits?: ExtensionLimits
  /** 隔离验证时运行的用例。 */
  checks?: ExtensionVerificationCheck[]
  /** 自述变更 / 限制（只用于展示与审计）。 */
  notes?: string
}

/** 解析后的扩展状态；由宿主持久化，内核只消费其中“当前真实可用”的事实。 */
export type ExtensionStatus = 'installed' | 'active' | 'disabled' | 'failed' | 'quarantined'

export interface ExtensionHistoryEntry {
  version: string
  at: number
  action: 'install' | 'activate' | 'deactivate' | 'rollback' | 'uninstall' | 'verify' | 'failure'
  note?: string
}

export interface ExtensionRecord {
  id: string
  enabled: boolean
  status: ExtensionStatus
  activeVersion?: string
  previousVersion?: string
  installedVersions: string[]
  /** 用户 / 宿主明确授予过的范围（不是工具声明本身）。 */
  grantedScopes: HandPermissionScope[]
  grantedCredentials: string[]
  installedAt: number
  updatedAt: number
  lastVerifiedAt?: number
  verificationNote?: string
  health: HandHealthState
  healthReason?: string
  failureReason?: string
  history: ExtensionHistoryEntry[]
}

/** 宿主可按需扩展的持久化记录；未知字段需要原样保留。 */
export interface ExtensionRegistryDocument {
  formatVersion: number
  records: Record<string, ExtensionRecord>
  updatedAt: number
  extensions?: Record<string, unknown>
}

export interface ExtensionHostFacts {
  installed: boolean
  available: boolean
  authorized: boolean
  verified: boolean
  disabled?: boolean
  disabledReason?: string
  reason?: string
  health: HandHealthState
  healthReason?: string
  checkedAt?: number
  degraded?: boolean
}

const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}:[a-z0-9][a-z0-9-]{0,63}$/
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const TOOL_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 只允许扩展根目录内的相对普通文件路径；不允许绝对路径、..、反斜杠与空字节。 */
export function isSafeExtensionPath(relative: string): boolean {
  if (typeof relative !== 'string' || !relative.trim()) return false
  if (relative.includes('\0') || relative.includes('\\')) return false
  if (relative.startsWith('/') || /^[a-zA-Z]:/.test(relative)) return false
  const parts = relative.split('/')
  return parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

function toPosixPath(relative: string): string {
  return relative.split('\\').join('/')
}

/**
 * 校验扩展清单。除了结构，还校验它是否正确使用了统一手脚契约：
 * 命名空间与包 id 一致、工具类能力有工具元数据、契约版本兼容。
 */
export function validateExtensionManifest(value: unknown): HandValidationResult {
  const errors: HandValidationIssue[] = []
  const warnings: HandValidationIssue[] = []
  const push = (severity: 'error' | 'warning', path: string, message: string) => {
    const issue: HandValidationIssue = { path, message, severity }
    if (severity === 'error') errors.push(issue)
    else warnings.push(issue)
  }
  if (!isObject(value)) {
    return {
      ok: false,
      errors: [{ path: '', message: '扩展清单必须是对象', severity: 'error' }],
      warnings: []
    }
  }
  const m = value as Partial<ExtensionManifest>
  if (m.formatVersion !== EXTENSION_MANIFEST_VERSION) {
    push('error', 'formatVersion', `只接受清单格式版本 ${EXTENSION_MANIFEST_VERSION}`)
  }
  if (typeof m.id !== 'string' || !EXTENSION_ID_RE.test(m.id)) {
    push('error', 'id', '扩展 id 必须形如 ext:name（小写字母、数字和连字符）')
  }
  if (typeof m.name !== 'string' || !m.name.trim()) push('error', 'name', '扩展名称不能为空')
  if (typeof m.version !== 'string' || !VERSION_RE.test(m.version)) {
    push('error', 'version', '扩展版本必须是 x.y.z 语义化版本')
  }
  if (typeof m.description !== 'string' || !m.description.trim()) {
    push('error', 'description', '扩展说明不能为空')
  }
  if (m.publisher !== undefined && typeof m.publisher !== 'string') {
    push('error', 'publisher', 'publisher 必须是字符串')
  }
  if (!isObject(m.runtime) || m.runtime.kind !== 'node') {
    push('error', 'runtime', 'runtime 必须是 { kind: "node", entry }')
  } else {
    if (!isSafeExtensionPath(m.runtime.entry ?? '')) {
      push('error', 'runtime.entry', '入口必须是扩展根目录内的相对路径')
    }
    if (m.runtime.engines !== undefined) {
      if (!isObject(m.runtime.engines) || typeof m.runtime.engines.node !== 'string') {
        push('error', 'runtime.engines.node', 'engines.node 必须是字符串')
      }
    }
  }
  if (!isObject(m.permissions)) {
    push('error', 'permissions', '缺少扩展级权限边界')
  } else {
    const permissions = m.permissions as Partial<HandPermissions>
    if (!Array.isArray(permissions.scopes)) push('error', 'permissions.scopes', '权限范围必须是数组')
    else {
      for (const [i, scope] of permissions.scopes.entries()) {
        if (!isObject(scope)) {
          push('error', `permissions.scopes[${i}]`, '权限项必须是对象')
          continue
        }
        if (!['filesystem', 'command', 'network', 'ui', 'resource', 'credential'].includes(String(scope.kind))) {
          push('error', `permissions.scopes[${i}].kind`, '未知权限类别')
        }
        if (typeof scope.scope !== 'string' || !scope.scope.trim()) {
          push('error', `permissions.scopes[${i}].scope`, '权限范围不能为空')
        }
        if (!['read', 'write', 'execute', 'connect', 'use'].includes(String(scope.access))) {
          push('error', `permissions.scopes[${i}].access`, '未知访问方式')
        }
        if (typeof scope.required !== 'boolean') {
          push('error', `permissions.scopes[${i}].required`, '必须声明是否必需')
        }
        if ('value' in scope) push('error', `permissions.scopes[${i}]`, '声明中不得携带凭据值')
      }
    }
    if (!Array.isArray(permissions.credentials) || !permissions.credentials.every((x) => typeof x === 'string')) {
      push('error', 'permissions.credentials', 'credentials 只能列出凭据名称')
    }
  }
  if (!Array.isArray(m.tools) || !m.tools.length) {
    push('error', 'tools', '扩展至少声明一个工具')
  } else {
    const names = new Set<string>()
    for (const [i, declaration] of m.tools.entries()) {
      const base = `tools[${i}]`
      if (!isObject(declaration)) {
        push('error', base, '工具声明必须是对象')
        continue
      }
      const tool = declaration as Partial<ExtensionToolDeclaration>
      if (!isObject(tool.contract)) {
        push('error', `${base}.contract`, '缺少手脚契约')
        continue
      }
      const contract = tool.contract as HandContract
      const check = validateHandContract(contract)
      for (const e of check.errors) push('error', `${base}.contract.${e.path}`, e.message)
      for (const w of check.warnings) push('warning', `${base}.contract.${w.path}`, w.message)
      if (contract.contractVersion !== HAND_CONTRACT_VERSION) {
        push('error', `${base}.contract.contractVersion`, `内核只支持契约版本 ${HAND_CONTRACT_VERSION}`)
      }
      if (!HAND_ADAPTER_INTERFACE_VERSIONS.includes(contract.adapterInterfaceVersion as 1)) {
        push('error', `${base}.contract.adapterInterfaceVersion`, '适配器接口版本不受支持')
      }
      if (contract.kind !== 'tool') push('error', `${base}.contract.kind`, '可执行扩展当前只能声明工具类能力')
      const provided = Array.isArray(contract.provides) ? contract.provides[0] : undefined
      const toolName = contract.tool?.name
      if (!provided || !TOOL_NAME_RE.test(provided)) {
        push('error', `${base}.contract.provides`, '工具名必须是合法标识符')
      }
      if (toolName !== provided) {
        push('error', `${base}.contract.tool.name`, '工具元数据名必须与 provides[0] 一致')
      }
      if (typeof m.id === 'string') {
        if (contract.identity?.packageId !== m.id) {
          push('error', `${base}.contract.identity.packageId`, `packageId 必须等于扩展 id ${m.id}`)
        }
        if (contract.identity?.namespace !== m.id) {
          push('error', `${base}.contract.identity.namespace`, `namespace 必须等于扩展 id ${m.id}`)
        }
        if (typeof contract.identity?.id === 'string' && !contract.identity.id.startsWith(`${m.id}:`)) {
          push('error', `${base}.contract.identity.id`, `能力 id 必须以 ${m.id}: 开头`)
        }
      }
      if (contract.identity && contract.identity.origin !== 'local' && contract.identity.origin !== 'generated') {
        push('error', `${base}.contract.identity.origin`, '可执行扩展的来源只能是 local 或 generated')
      }
      if (!isObject(tool.inputSchema)) {
        push('error', `${base}.inputSchema`, '缺少工具参数表')
      } else if (tool.inputSchema['type'] !== 'object') {
        push('warning', `${base}.inputSchema.type`, '工具参数表顶层通常是 object')
      }
      // 工具契约里的必需权限必须出现在扩展级权限声中，避免宿主只按一侧做授权判断。
      if (isObject(m.permissions) && Array.isArray((m.permissions as HandPermissions).scopes)) {
        const declaredKeys = new Set(
          ((m.permissions as HandPermissions).scopes ?? []).map(
            (s) => `${s.kind}|${s.scope}|${s.access}|${s.required}`
          )
        )
        for (const scope of contract.permissions?.scopes ?? []) {
          const key = `${scope.kind}|${scope.scope}|${scope.access}|${scope.required}`
          if (!declaredKeys.has(key)) {
            push(
              'warning',
              `${base}.contract.permissions`,
              `工具声明的权限 ${scope.kind}:${scope.scope}:${scope.access} 没有在扩展级 permissions 中列出`
            )
          }
        }
      }
      if (provided) {
        if (names.has(provided)) push('error', `${base}.contract.provides`, `工具名重复：${provided}`)
        names.add(provided)
      }
    }
  }
  if (m.limits !== undefined) {
    if (!isObject(m.limits)) push('error', 'limits', 'limits 必须是对象')
    else {
      for (const key of ['memoryMb', 'startupTimeoutMs', 'callTimeoutMs', 'maxConcurrency'] as const) {
        const v = m.limits[key]
        if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v <= 0)) {
          push('error', `limits.${key}`, '必须是正数')
        }
      }
      if (m.limits.maxConcurrency !== undefined && !Number.isInteger(m.limits.maxConcurrency)) {
        push('error', 'limits.maxConcurrency', '必须是整数')
      }
    }
  }
  if (m.checks !== undefined) {
    if (!Array.isArray(m.checks)) push('error', 'checks', 'checks 必须是数组')
    else {
      const toolNames = new Set(
        Array.isArray(m.tools)
          ? m.tools
              .map((t) => (isObject(t) && isObject(t.contract) ? t.contract.provides?.[0] : undefined))
              .filter((x): x is string => typeof x === 'string')
          : []
      )
      for (const [i, check] of m.checks.entries()) {
        if (!isObject(check)) {
          push('error', `checks[${i}]`, '验证用例必须是对象')
          continue
        }
        if (typeof check.name !== 'string' || !check.name.trim()) {
          push('error', `checks[${i}].name`, '验证用例需要名字')
        }
        if (typeof check.tool !== 'string' || !toolNames.has(check.tool)) {
          push('error', `checks[${i}].tool`, '验证用例引用了未声明的工具')
        }
        if (check.args !== undefined && !isObject(check.args)) {
          push('error', `checks[${i}].args`, 'args 必须是对象')
        }
        if (check.expectOk !== undefined && typeof check.expectOk !== 'boolean') {
          push('error', `checks[${i}].expectOk`, 'expectOk 必须是布尔值')
        }
      }
    }
  }
  if (m.icon !== undefined) {
    if (typeof m.icon !== 'string' || !isSafeExtensionPath(m.icon)) {
      push('error', 'icon', 'icon 必须是扩展根目录内的安全相对路径')
    } else if (!/\.(png|svg|webp|jpe?g)$/i.test(m.icon)) {
      push('error', 'icon', 'icon 只支持 png / svg / webp / jpeg')
    }
  }
  if (m.notes !== undefined && typeof m.notes !== 'string') push('error', 'notes', 'notes 必须是字符串')
  return { ok: errors.length === 0, errors, warnings }
}

export function assertExtensionManifest(value: unknown): ExtensionManifest {
  const result = validateExtensionManifest(value)
  if (!result.ok) {
    throw new Error(
      '扩展清单无效：' +
        result.errors.map((e) => `${e.path || '(root)'} ${e.message}`).join('；')
    )
  }
  return value as ExtensionManifest
}

function normalizeScope(scope: HandPermissionScope): HandPermissionScope {
  return { ...scope }
}

/** 合并扩展级与各工具契约声明的权限；凭据名也转成可授权判断的 scope。 */
export function collectExtensionPermissions(manifest: ExtensionManifest): {
  scopes: HandPermissionScope[]
  credentials: string[]
} {
  const scopes: HandPermissionScope[] = []
  const byKey = new Map<string, HandPermissionScope>()
  const add = (scope: HandPermissionScope) => {
    const key = `${scope.kind}|${scope.scope}|${scope.access}`
    const existing = byKey.get(key)
    if (existing) {
      // 同一范围只要任何一处声明为必需，整个扩展就按必需处理，不能被较宽的声明“降级”。
      if (scope.required) existing.required = true
      if (!existing.description && scope.description) existing.description = scope.description
      return
    }
    const next = normalizeScope(scope)
    byKey.set(key, next)
    scopes.push(next)
  }
  for (const scope of manifest.permissions?.scopes ?? []) add(scope)
  const credentials = new Set<string>(manifest.permissions?.credentials ?? [])
  for (const tool of manifest.tools ?? []) {
    for (const scope of tool.contract?.permissions?.scopes ?? []) add(scope)
    for (const credential of tool.contract?.permissions?.credentials ?? []) credentials.add(credential)
  }
  for (const credential of credentials) {
    add({ kind: 'credential', scope: credential, access: 'use', required: true })
  }
  return { scopes, credentials: [...credentials] }
}

/** 激活前必须满足的权限：显式 required 的范围加上所有声明的凭据。 */
export function requiredExtensionPermissions(manifest: ExtensionManifest): HandPermissionScope[] {
  return collectExtensionPermissions(manifest).scopes.filter((s) => s.required)
}

function accessRank(access: HandPermissionScope['access']): number {
  // 同一类别内 write 自然包含 read；其它访问方式只有完全相同才算覆盖。
  if (access === 'read') return 1
  return 2
}

function pathScopePath(scope: string): string | undefined {
  const match = /^path:(.+)$/.exec(scope)
  if (!match) return undefined
  const raw = match[1].replace(/\\/g, '/')
  return raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw
}

function scopeCovers(granted: HandPermissionScope, required: HandPermissionScope): boolean {
  if (granted.kind !== required.kind) return false
  const gPath = pathScopePath(granted.scope)
  const rPath = pathScopePath(required.scope)
  let scopeOk = granted.scope === '*' || granted.scope === required.scope
  if (!scopeOk && gPath && rPath) {
    scopeOk = rPath === gPath || rPath.startsWith(`${gPath}/`)
  }
  if (!scopeOk) return false
  if (granted.access === required.access) return true
  if (required.kind === 'filesystem' && granted.access === 'write' && required.access === 'read') return true
  // execute / connect / use 不是可以互相推导的访问方式。
  return accessRank(granted.access) >= accessRank(required.access) && granted.kind === 'filesystem'
}

/** 返回 required 中未被 granted 覆盖的范围。 */
export function missingExtensionPermissions(
  required: HandPermissionScope[],
  granted: HandPermissionScope[]
): HandPermissionScope[] {
  return required.filter((need) => !granted.some((have) => scopeCovers(have, need)))
}

/**
 * 宿主按真实事实为契约填入就绪状态。声明里的 readiness / health 只是作者的期望；
 * 是否已安装、当前可用、已授权、已验证只能由宿主根据实际生命周期给出。
 */
export function contractsWithHostFacts(
  manifest: ExtensionManifest,
  facts: ExtensionHostFacts
): HandContract[] {
  return manifest.tools.map((tool) => {
    const contract = structuredClone(tool.contract)
    const readiness: HandReadiness = {
      declared: true,
      installed: facts.installed,
      available: facts.available,
      authorized: facts.authorized,
      verified: facts.verified,
      ...(facts.degraded ? { degraded: true } : {}),
      ...(facts.disabled ? { disabled: true } : {}),
      ...(facts.disabledReason ? { disabledReason: facts.disabledReason } : {}),
      ...(facts.reason ? { reason: facts.reason } : {})
    }
    const health: HandHealth = {
      state: facts.health,
      ...(facts.checkedAt !== undefined ? { checkedAt: facts.checkedAt } : {}),
      ...(facts.healthReason ? { reason: facts.healthReason } : {})
    }
    return { ...contract, readiness, health }
  })
}

export {
  HAND_CONTRACT_VERSION,
  HAND_ADAPTER_INTERFACE_VERSIONS,
  type HandContract,
  type HandHealth,
  type HandHealthState,
  type HandInvocation,
  type HandPermissionScope,
  type HandPermissions,
  type HandReadiness,
  type HandValidationIssue,
  type HandValidationResult
}

/** 把反斜杠等文件系统差异统一成清单里的相对路径形式。 */
export { toPosixPath }
