/**
 * 可生长手脚的统一契约（Hand Contract）。
 *
 * 所有来源的能力——宿主原生适配器、MCP、能力包、人工编写的扩展、
 * 知了自己生成并在宿主中安装的扩展——都使用这一份声明语义：
 * 身份与来源、观察与行动语义、权限与数据边界、就绪与健康、
 * 调用与结果、生命周期与版本、审计与隔离。
 *
 * 这里只定义纯数据、校验与投影。真正的执行、权限执法、进程隔离和
 * 凭据注入由宿主负责；内核不加载、不解释、不执行扩展源码。
 * 模型看到的工具参数表只是这份契约的投影，不是契约的全部。
 */

import type {
  CapabilityContextInfo,
  CapabilityDescriptor,
  CapabilityHealth,
  CapabilityOrigin,
  CapabilityToolInfo
} from '../capability/types.js'
import type { ToolResult, ToolRisk, ToolSpec } from '../types.js'

/** 当前内核实现的契约版本。声明必须给出它遵守的版本。 */
export const HAND_CONTRACT_VERSION = 1

/** 内核能接受的适配器接口版本；宿主实现的适配器必须声明其中之一。 */
export const HAND_ADAPTER_INTERFACE_VERSIONS = [1] as const

/** 声明来源；比 CapabilityOrigin 多出 generated（知了自己生成、宿主安装）。 */
export type HandOrigin = CapabilityOrigin | 'generated'

export type HandKind = 'tool' | 'skill' | 'context' | 'trigger' | 'session' | 'surface'

/** 观察 / 行动语义：这项能力是看、是动，还是两者兼有。 */
export type HandMode = 'observe' | 'act' | 'both'

/** 可逆性：是否能够明确回到调用前。 */
export type HandReversibility = 'yes' | 'no' | 'partial' | 'unknown'

/** 效果被宿主追踪的方式；用于任务恢复时核对“到底发生没有”。 */
export type HandEffectTracking =
  | 'none'
  | 'file-preimage'
  | 'transaction-id'
  | 'host-defined'

export interface HandIdentity {
  /** 带命名空间的能力 id，例如 builtin:tool:fs_read / mcp:github:tool:list_issues。 */
  id: string
  /** 命名空间（provider 段），用于冲突检测与来源展示。 */
  namespace: string
  /** 提供给模型的短名（工具名 / Skill 名 / 会话名等）。 */
  name: string
  title?: string
  description: string
  /** 提供者：内置内核、桌面宿主、某个适配器或第三方包。 */
  provider: string
  /** 所属能力包 / 适配器；用于 provenance。 */
  packageId: string
  origin: HandOrigin
  /** 能力自身版本（与适配器接口版本分开）。 */
  version: string
  /** 来源说明（配置位置、安装包名等）。 */
  source?: string
}

/**
 * 观察与行动语义。仅仅返回“成功”不够，调用结果还要能区分
 * 明确生效 / 确认没有生效 / 结果未知（见 HandEffect）。
 */
export interface HandSemantics {
  mode: HandMode
  /** 只读：不改变任何外部状态。 */
  readOnly: boolean
  /** 会改动的对象类别，例如 files / git / ui / external-service / memory。 */
  mutates: string[]
  /** 是否可能产生外部副作用（写入磁盘之外的系统、网络、界面、不可逆动作）。 */
  externalSideEffect: boolean
  /** 是否支持先预览将要发生的改变。 */
  previewable: boolean
  reversible: HandReversibility
  /** 同样的输入再执行一次是否安全（幂等 / 只读）。 */
  safeToRetry: boolean
  /** 输入与输出的含义（自然语言，简短）。 */
  input: string
  output: string
  effectTracking: HandEffectTracking
}

/** 权限边界声明：宿主按任务授予实际范围，声明本身不是沙箱。 */
export interface HandPermissionScope {
  kind: 'filesystem' | 'command' | 'network' | 'ui' | 'resource' | 'credential'
  /** 授权范围，例如 workspace / path:/repo / git / display / credential:github。 */
  scope: string
  /** 需要的访问方式；credential 只声明名字，不携带值。 */
  access: 'read' | 'write' | 'execute' | 'connect' | 'use'
  required: boolean
  description?: string
}

export interface HandPermissions {
  scopes: HandPermissionScope[]
  /**
   * 需要的凭据名称（只记录名字）。真实值由宿主在调用时按最小范围注入，
   * 扩展与模型不持有长期密钥，结果也不能把凭据带回上下文。
   */
  credentials: string[]
}

/**
 * 就绪事实。五种状态互不替代：
 * 已声明、已安装、当前可用、已被授权、已验证。
 */
export interface HandReadiness {
  declared: boolean
  installed: boolean
  /** 当前依赖、服务、工具链是否可用。 */
  available: boolean
  /** 对当前任务 / 主体是否已经授权。 */
  authorized: boolean
  /** 最近是否通过安全探测或真实调用验证过。 */
  verified: boolean
  /** 当前是否只是降级可用（部分能力缺失）。 */
  degraded?: boolean
  /** 不可用 / 降级 / 未授权的原因。 */
  reason?: string
  disabled?: boolean
  disabledReason?: string
  requires?: string[]
}

export type HandHealthState = 'ready' | 'needs-config' | 'needs-auth' | 'error' | 'disabled' | 'unknown'

/**
 * 安全探测声明。需要联网、读取敏感数据、产生费用或改变状态的探测
 * 不能作为自动健康检查（validateHandContract 会拒绝）。
 */
export interface HandProbe {
  kind: 'none' | 'host-observe' | 'read-only-call'
  description?: string
  /** 探测结果的最长可信时间；超过后视为过期。 */
  maxAgeMs: number
  /** 探测是否会触碰任何上述受限条件；必须为 false 才能作为自动探测。 */
  requiresNetwork?: boolean
  requiresSensitiveData?: boolean
  incursCost?: boolean
  changesState?: boolean
}

export interface HandHealth {
  state: HandHealthState
  checkedAt?: number
  reason?: string
  probe?: HandProbe
}

export interface HandInvocation {
  timeoutMs: number
  cancelable: boolean
  /** 并发上限；1 表示串行。 */
  concurrency: number
  progress: boolean
  partialResults: boolean
}

export interface HandAudit {
  /** 是否在调用审计中保留参数；敏感字段始终遮蔽。 */
  logArguments: boolean
  /** 需要遮蔽的参数字段名。 */
  redactFields: string[]
  /** 每次调用可追溯到任务 / 智能体 / 能力版本。 */
  trace: boolean
}

export interface HandContract {
  contractVersion: number
  /** 宿主要实现的适配器接口版本（与能力版本分开）。 */
  adapterInterfaceVersion: number
  kind: HandKind
  identity: HandIdentity
  /** 这项能力提供给模型的 / 可寻址的名字。 */
  provides: string[]
  semantics: HandSemantics
  permissions: HandPermissions
  readiness: HandReadiness
  health: HandHealth
  invocation: HandInvocation
  audit: HandAudit
  /** 工具类能力的风险与来源元数据（供既有策略层使用）。 */
  tool?: CapabilityToolInfo
  /** 上下文类能力的只读快照。 */
  context?: CapabilityContextInfo
  keywords?: string[]
  configSchema?: Record<string, unknown>
}

/** 结构化错误码：避免把权限、依赖、服务、执行、取消、未知副作用混为一谈。 */
export type HandErrorCode =
  | 'permission_denied'
  | 'dependency_missing'
  | 'service_unavailable'
  | 'execution_failed'
  | 'invalid_arguments'
  | 'cancelled'
  | 'timed_out'
  | 'side_effect_unknown'
  | 'not_ready'

export interface HandError {
  code: HandErrorCode
  message: string
  retryable?: boolean
  detail?: string
}

/** 一次调用明确处在哪种结果上。unknown 不能自动重试。 */
export type HandEffectStatus = 'none' | 'applied' | 'not_applied' | 'unknown'

export interface HandEffect {
  status: HandEffectStatus
  description?: string
  /** 恢复核对用的效果信息（前像哈希、事务 id、变更集 id 等）。 */
  before?: string
  after?: string
  id?: string
  recoveredAt?: number
}

export interface HandResult {
  ok: boolean
  content?: string
  output?: string
  image?: string
  verified?: boolean
  progress?: number
  partial?: boolean
  error?: HandError
  effect?: HandEffect
  meta?: Record<string, unknown>
}

/** 兼容 ToolResult 的输出形状。 */
export interface HandToolResult extends ToolResult {
  effect?: HandEffect
  errorCode?: HandErrorCode
}

export interface HandValidationIssue {
  path: string
  message: string
  severity: 'error' | 'warning'
}

export interface HandValidationResult {
  ok: boolean
  errors: HandValidationIssue[]
  warnings: HandValidationIssue[]
}

export interface HandContractCheck {
  id: string
  ok: boolean
  message: string
}

/**
 * 声明校验。只做结构 / 语义一致性检查，不执行能力，也不证明权限隔离正确；
 * 真实执行的一致性测试放在宿主测试环境中，不能用模型调用来证明。
 */
export function validateHandContract(value: unknown): HandValidationResult {
  const errors: HandValidationIssue[] = []
  const warnings: HandValidationIssue[] = []
  const push = (severity: 'error' | 'warning', path: string, message: string) =>
    (severity === 'error' ? errors : warnings).push({ path, message, severity })
  const obj = (v: unknown): v is Record<string, unknown> =>
    Boolean(v) && typeof v === 'object' && !Array.isArray(v)
  const str = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
  const arr = (v: unknown): v is unknown[] => Array.isArray(v)

  if (!obj(value)) {
    return {
      ok: false,
      errors: [{ path: '', message: '契约必须是对象', severity: 'error' }],
      warnings
    }
  }
  const c = value as Partial<HandContract>
  if (c.contractVersion !== HAND_CONTRACT_VERSION) {
    push('error', 'contractVersion', `内核只接受契约版本 ${HAND_CONTRACT_VERSION}`)
  }
  if (
    typeof c.adapterInterfaceVersion !== 'number' ||
    !(HAND_ADAPTER_INTERFACE_VERSIONS as readonly number[]).includes(c.adapterInterfaceVersion)
  ) {
    push(
      'error',
      'adapterInterfaceVersion',
      `适配器接口版本不受支持；兼容范围：${HAND_ADAPTER_INTERFACE_VERSIONS.join(', ')}`
    )
  }
  if (!obj(c.identity)) {
    push('error', 'identity', '缺少身份与来源')
  } else {
    const id = c.identity
    if (!str(id.id) || !/^[a-z0-9-]+(:[a-z0-9_.*-]+)+$/.test(id.id)) {
      push('error', 'identity.id', '能力 id 必须带命名空间，例如 builtin:tool:fs_read')
    }
    if (!str(id.namespace) || !str(id.name) || !str(id.provider) || !str(id.packageId)) {
      push('error', 'identity', 'id / namespace / name / provider / packageId 都必须填写')
    }
    if (!str(id.description)) push('error', 'identity.description', '能力说明不能为空')
    if (!str(id.version)) push('error', 'identity.version', '能力版本不能为空')
    if (!str(id.origin)) push('error', 'identity.origin', '必须声明来源 origin')
    if (str(id.name) && str(id.id) && id.kind !== 'context') {
      const suffix = id.id.endsWith(`:${id.name}`)
      if (!suffix && !id.id.endsWith(`:${id.namespace}:${id.name}`)) {
        warnings.push({
          path: 'identity.id',
          message: 'id 通常以提供者命名空间 + 能力名结尾，便于审计与去重',
          severity: 'warning'
        })
      }
    }
  }
  if (!str(c.kind)) {
    push('error', 'kind', '缺少能力种类')
  } else if (!['tool', 'skill', 'context', 'trigger', 'session', 'surface'].includes(c.kind)) {
    push('error', 'kind', `未知能力种类 ${String(c.kind)}`)
  }
  if (!arr(c.provides) || !c.provides.length || !c.provides.every((p) => typeof p === 'string' && p.trim())) {
    push('error', 'provides', 'provides 至少包含一个可寻址名字')
  }
  if (!obj(c.semantics)) {
    push('error', 'semantics', '缺少观察与行动语义')
  } else {
    const s = c.semantics
    if (!['observe', 'act', 'both'].includes(String(s.mode))) {
      push('error', 'semantics.mode', 'mode 只能是 observe / act / both')
    }
    if (typeof s.readOnly !== 'boolean') push('error', 'semantics.readOnly', '必须明确是否只读')
    if (!Array.isArray(s.mutates)) push('error', 'semantics.mutates', 'mutates 必须是字符串数组')
    if (typeof s.externalSideEffect !== 'boolean') {
      push('error', 'semantics.externalSideEffect', '必须明确是否有外部副作用')
    }
    if (typeof s.previewable !== 'boolean') push('error', 'semantics.previewable', '必须明确是否可预览')
    if (!['yes', 'no', 'partial', 'unknown'].includes(String(s.reversible))) {
      push('error', 'semantics.reversible', 'reversible 只能是 yes / no / partial / unknown')
    }
    if (typeof s.safeToRetry !== 'boolean') push('error', 'semantics.safeToRetry', '必须明确能否安全重试')
    if (!str(s.input) || !str(s.output)) push('error', 'semantics', '必须说明输入和输出含义')
    if (!['none', 'file-preimage', 'transaction-id', 'host-defined'].includes(String(s.effectTracking))) {
      push('error', 'semantics.effectTracking', '未知的效果追踪方式')
    }
    // 语义一致性：不能同时声称只读却有副作用 / 可逆。
    if (s.readOnly === true && s.externalSideEffect === true) {
      push('error', 'semantics', '只读能力不能同时声明外部副作用')
    }
    if (s.readOnly === true && !['yes', 'unknown'].includes(String(s.reversible))) {
      push('error', 'semantics.reversible', '只读能力应当可重复执行且可恢复，不应声明 no')
    }
    if (s.readOnly === true && s.mode !== 'observe' && s.mode !== 'both' && s.mode !== 'act') {
      push('error', 'semantics.mode', 'mode 取值无效')
    }
    if (s.readOnly !== true && s.safeToRetry === true && s.reversible === 'no') {
      warnings.push({
        path: 'semantics.safeToRetry',
        message: '不可逆的写操作声称可以安全重试，请确认幂等性有宿主保证',
        severity: 'warning'
      })
    }
    if (s.externalSideEffect === true && s.effectTracking === 'none') {
      warnings.push({
        path: 'semantics.effectTracking',
        message: '有外部副作用却不记录效果信息，恢复时无法核对是否已经发生',
        severity: 'warning'
      })
    }
  }
  if (!obj(c.permissions)) {
    push('error', 'permissions', '缺少权限边界声明')
  } else {
    const p = c.permissions
    if (!Array.isArray(p.scopes)) {
      push('error', 'permissions.scopes', 'scopes 必须是数组')
    } else {
      for (const [i, scope] of p.scopes.entries()) {
        if (!obj(scope)) {
          push('error', `permissions.scopes[${i}]`, '权限项必须是对象')
          continue
        }
        if (!['filesystem', 'command', 'network', 'ui', 'resource', 'credential'].includes(String(scope.kind))) {
          push('error', `permissions.scopes[${i}].kind`, '未知权限类别')
        }
        if (!str(scope.scope)) push('error', `permissions.scopes[${i}].scope`, '权限范围不能为空')
        if (!['read', 'write', 'execute', 'connect', 'use'].includes(String(scope.access))) {
          push('error', `permissions.scopes[${i}].access`, '未知访问方式')
        }
        if (typeof scope.required !== 'boolean') {
          push('error', `permissions.scopes[${i}].required`, '必须声明是否必需')
        }
        if (scope.kind === 'credential' && obj(scope) && 'value' in scope) {
          push('error', `permissions.scopes[${i}]`, '声明中不得携带凭据值')
        }
      }
    }
    if (!Array.isArray(p.credentials) || !p.credentials.every((x) => typeof x === 'string')) {
      push('error', 'permissions.credentials', 'credentials 只能列出凭据名称')
    }
  }
  if (!obj(c.readiness)) {
    push('error', 'readiness', '缺少就绪事实')
  } else {
    const r = c.readiness
    for (const key of ['declared', 'installed', 'available', 'authorized', 'verified'] as const) {
      if (typeof r[key] !== 'boolean') push('error', `readiness.${key}`, `${key} 必须是布尔值`)
    }
    if (r.declared === false) push('error', 'readiness.declared', '进入目录的声明必须 declared=true')
    if (r.installed === true && r.declared === false) {
      push('error', 'readiness.installed', '未声明的能力不能处于已安装状态')
    }
    if (r.verified === true && r.available === false) {
      push('warning', 'readiness.verified', '当前不可用的能力不应标记为已验证')
    }
  }
  if (!obj(c.health)) {
    push('error', 'health', '缺少健康状态')
  } else {
    const h = c.health
    if (!['ready', 'needs-config', 'needs-auth', 'error', 'disabled', 'unknown'].includes(String(h.state))) {
      push('error', 'health.state', '未知健康状态')
    }
    if (h.probe !== undefined) {
      if (!obj(h.probe)) {
        push('error', 'health.probe', '探测声明必须是对象')
      } else {
        const probe = h.probe
        if (!['none', 'host-observe', 'read-only-call'].includes(String(probe.kind))) {
          push('error', 'health.probe.kind', '未知探测方式')
        }
        if (typeof probe.maxAgeMs !== 'number' || !(probe.maxAgeMs > 0)) {
          push('error', 'health.probe.maxAgeMs', '探测新鲜度必须是正数毫秒')
        }
        // 需要联网 / 敏感数据 / 费用 / 改状态的事情不能作为自动健康检查。
        if (
          probe.requiresNetwork === true ||
          probe.requiresSensitiveData === true ||
          probe.incursCost === true ||
          probe.changesState === true
        ) {
          push('error', 'health.probe', '需要联网、读取敏感数据、产生费用或改变状态的探测不能作为自动健康检查')
        }
        if (
          probe.kind === 'read-only-call' &&
          obj(c.semantics) &&
          c.semantics.readOnly !== true
        ) {
          push('error', 'health.probe', '只有只读能力可以用调用结果做自动探测')
        }
      }
    }
  }
  if (!obj(c.invocation)) {
    push('error', 'invocation', '缺少调用语义')
  } else {
    const inv = c.invocation
    if (typeof inv.timeoutMs !== 'number' || !(inv.timeoutMs > 0)) {
      push('error', 'invocation.timeoutMs', '超时必须为正数毫秒')
    }
    if (typeof inv.cancelable !== 'boolean') push('error', 'invocation.cancelable', '必须声明能否取消')
    if (typeof inv.concurrency !== 'number' || !(Number.isInteger(inv.concurrency) && inv.concurrency > 0)) {
      push('error', 'invocation.concurrency', '并发上限必须是正整数')
    }
    if (typeof inv.progress !== 'boolean' || typeof inv.partialResults !== 'boolean') {
      push('error', 'invocation', '必须声明是否支持进度与部分结果')
    }
  }
  if (!obj(c.audit)) {
    push('error', 'audit', '缺少审计声明')
  } else {
    if (typeof c.audit.logArguments !== 'boolean' || typeof c.audit.trace !== 'boolean') {
      push('error', 'audit', '必须声明是否记录参数、是否追踪到任务')
    }
    if (!Array.isArray(c.audit.redactFields)) {
      push('error', 'audit.redactFields', 'redactFields 必须是字符串数组')
    }
  }
  if (c.kind === 'tool' && !c.tool) {
    push('error', 'tool', '工具类能力必须提供 tool 元数据（name / risk / source）')
  }
  return { ok: errors.length === 0, errors, warnings }
}

/** 声明校验的断言版本；不通过时抛出带字段路径的错误。 */
export function assertHandContract(value: unknown): HandContract {
  const result = validateHandContract(value)
  if (!result.ok) {
    throw new Error(
      '能力契约无效：' +
        result.errors.map((e) => `${e.path || '(root)'} ${e.message}`).join('；')
    )
  }
  return value as HandContract
}

/**
 * 整组声明的约束：不同宿主 / 扩展 / 工具之间不得静默重名。
 * 同一短名只能由一个契约提供（来自不同来源的直接重名视为错误）。
 */
export function validateHandSet(contracts: HandContract[]): HandValidationResult {
  const errors: HandValidationIssue[] = []
  const warnings: HandValidationIssue[] = []
  const ids = new Map<string, number>()
  const names = new Map<string, HandContract>()
  for (const [i, c] of contracts.entries()) {
    const single = validateHandContract(c)
    for (const e of single.errors) errors.push({ ...e, path: `[${i}].${e.path}` })
    for (const w of single.warnings) warnings.push({ ...w, path: `[${i}].${w.path}` })
    if (ids.has(c.identity.id)) {
      errors.push({
        path: `[${i}].identity.id`,
        message: `能力 id 重复：${c.identity.id}`,
        severity: 'error'
      })
    }
    ids.set(c.identity.id, i)
    for (const provided of c.provides) {
      const existing = names.get(provided)
      if (existing && existing.identity.id !== c.identity.id) {
        errors.push({
          path: `[${i}].provides`,
          message: `能力名 ${provided} 与 ${existing.identity.provider} 提供的同名能力冲突，不能静默覆盖`,
          severity: 'error'
        })
      } else {
        names.set(provided, c)
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings }
}

/** 宿主要在测试环境执行的语义一致性检查（结构 + 安全边界）。 */
export function runHandConsistencyChecks(contract: HandContract): HandContractCheck[] {
  const checks: HandContractCheck[] = []
  const add = (id: string, ok: boolean, message: string) => checks.push({ id, ok, message })
  const validation = validateHandContract(contract)
  add('contract-version', contract.contractVersion === HAND_CONTRACT_VERSION, '契约版本兼容')
  add('adapter-interface', HAND_ADAPTER_INTERFACE_VERSIONS.includes(contract.adapterInterfaceVersion as 1), '适配器接口版本兼容')
  add('declaration-valid', validation.ok, validation.ok ? '声明结构与语义一致' : validation.errors.map((e) => e.message).join('；'))
  const s = contract.semantics
  add('readonly-no-side-effect', !(s.readOnly && s.externalSideEffect), '只读能力不声称外部副作用')
  add('retry-semantics', !(s.safeToRetry && s.externalSideEffect && s.reversible === 'no'), '不可逆外部动作不声明可安全重试')
  add('probe-safe', !contract.health.probe || contract.health.probe.kind !== 'read-only-call' || s.readOnly, '自动探测只使用只读能力')
  add(
    'permission-present',
    contract.permissions.scopes.length > 0 || !s.readOnly || s.mode === 'observe',
    '有行动的能力声明权限边界'
  )
  add('audit-trace', contract.audit.trace || contract.kind === 'context', '执行类能力可追溯到任务')
  return checks
}

/** 把声明投影成现有 CapabilityDescriptor，进入能力目录与任务计划。 */
export function handContractToDescriptor(contract: HandContract): CapabilityDescriptor {
  const r = contract.readiness
  const enabled = !r.disabled && r.declared && r.installed && r.available && r.authorized
  const health = readinessToHealth(contract)
  return {
    id: contract.identity.id,
    kind: contract.kind,
    packageId: contract.identity.packageId,
    origin: contract.identity.origin === 'generated' ? 'local' : contract.identity.origin,
    version: contract.identity.version,
    title: contract.identity.title || contract.identity.name,
    description: contract.identity.description,
    provides: [...contract.provides],
    requires: r.requires,
    configSchema: contract.configSchema,
    health,
    healthReason:
      health === 'ready'
        ? undefined
        : r.reason || r.disabledReason || contract.health.reason,
    enabled,
    disabledReason: !enabled
      ? r.disabled
        ? r.disabledReason || '已停用'
        : !r.installed
          ? '未安装'
          : !r.available
            ? r.reason || '当前不可用'
            : !r.authorized
              ? '未获授权'
              : undefined
      : undefined,
    source: contract.identity.source,
    keywords: contract.keywords,
    tool: contract.tool,
    context: contract.context
  }
}

function readinessToHealth(contract: HandContract): CapabilityHealth {
  if (contract.readiness.disabled) return 'disabled'
  const h = contract.health.state
  if (h === 'disabled') return 'disabled'
  if (h === 'needs-config') return 'needs-config'
  if (h === 'needs-auth') return 'needs-auth'
  if (h === 'error') return 'error'
  if (contract.readiness.degraded) return 'error'
  return 'ready'
}

/**
 * 从能力目录里已有的 descriptor 反推一份保守契约。
 * 旧能力没有显式声明观察 / 行动语义时，按风险做最保守的推断：
 * safe 视为只读观察，其余视为可能改变外部状态、默认不能安全重试。
 */
export function handContractFromDescriptor(descriptor: CapabilityDescriptor): HandContract {
  const risk: ToolRisk = descriptor.tool?.risk ?? 'safe'
  const isTool = descriptor.kind === 'tool'
  const readOnly = isTool && risk === 'safe'
  const hasSideEffect = isTool && !readOnly
  const name = descriptor.provides[0] ?? descriptor.title ?? descriptor.id
  const origin: HandOrigin =
    descriptor.origin === 'builtin' || descriptor.origin === 'local' || descriptor.origin === 'agent-plugin' ||
    descriptor.origin === 'agent-skill' || descriptor.origin === 'context-bundle'
      ? descriptor.origin
      : 'local'
  return {
    contractVersion: HAND_CONTRACT_VERSION,
    adapterInterfaceVersion: 1,
    kind: descriptor.kind,
    identity: {
      id: descriptor.id,
      namespace: descriptor.id.split(':')[0] ?? 'local',
      name,
      title: descriptor.title,
      description: descriptor.description ?? descriptor.title ?? descriptor.id,
      provider: descriptor.source ?? descriptor.origin,
      packageId: descriptor.packageId,
      origin,
      version: descriptor.version ?? '0.0.0',
      source: descriptor.source
    },
    provides: [...descriptor.provides],
    semantics: {
      mode: isTool ? (readOnly ? 'observe' : 'act') : 'observe',
      readOnly: isTool ? readOnly : true,
      mutates: hasSideEffect ? ['host-defined'] : [],
      externalSideEffect: hasSideEffect && risk !== 'ui' ? true : hasSideEffect,
      previewable: false,
      reversible: readOnly ? 'yes' : 'unknown',
      safeToRetry: readOnly,
      input: isTool ? '见工具参数表' : '读取上下文',
      output: isTool ? '见工具结果' : '只读上下文',
      effectTracking: readOnly ? 'none' : 'host-defined'
    },
    permissions: {
      scopes:
        descriptor.requires?.map((r) => ({
          kind: 'resource' as const,
          scope: r,
          access: 'read' as const,
          required: false
        })) ?? [],
      credentials: []
    },
    readiness: {
      declared: true,
      installed: true,
      available: descriptor.health !== 'disabled' && descriptor.health !== 'error',
      authorized: descriptor.enabled,
      // 目录健康只说明声明与配置状态；没有真实调用 / 探测就不能声称已验证。
      verified: false,
      disabled: !descriptor.enabled,
      disabledReason: descriptor.disabledReason,
      reason: descriptor.healthReason,
      requires: descriptor.requires
    },
    health: {
      state: descriptor.health === 'ready' ? 'ready' : descriptor.health,
      reason: descriptor.healthReason
    },
    invocation: {
      timeoutMs: 60_000,
      cancelable: isTool,
      concurrency: 1,
      progress: false,
      partialResults: false
    },
    audit: { logArguments: false, redactFields: [], trace: true },
    tool: descriptor.tool,
    context: descriptor.context,
    keywords: descriptor.keywords,
    configSchema: descriptor.configSchema
  }
}

/**
 * 把契约投影成模型请求里的工具参数表。工具说明由声明生成，
 * 不另维护一份可能过期的介绍。
 */
export function projectToolSpec(contract: HandContract, inputSchema: Record<string, unknown>): ToolSpec {
  if (contract.kind !== 'tool' || !contract.tool) {
    throw new Error('只有工具类能力可以投影成模型工具')
  }
  const title = contract.identity.title ? `${contract.identity.title}：` : ''
  const riskNote = contract.semantics.readOnly
    ? '只读'
    : contract.semantics.externalSideEffect
      ? '会产生外部影响'
      : '会改变状态'
  return {
    name: contract.tool.name,
    title: contract.identity.title,
    description: `${title}${contract.identity.description}（${riskNote}${contract.semantics.safeToRetry ? '，可安全重试' : ''}）`,
    inputSchema,
    source: contract.tool.source,
    server: contract.tool.server,
    risk: contract.tool.risk,
    timeoutMs: contract.invocation.timeoutMs
  }
}

/** 把工具返回归纳成统一结果；异步工具可带 effect / errorCode 扩展字段。 */
export function toHandResult(result: ToolResult | (Omit<ToolResult, 'callId'> & { effect?: HandEffect; errorCode?: HandErrorCode })): HandResult {
  const ext = result as ToolResult & { effect?: HandEffect; errorCode?: HandErrorCode }
  if (result.ok) {
    return {
      ok: true,
      content: result.content,
      output: result.output,
      image: result.image,
      verified: result.verified,
      effect: ext.effect,
      meta: result.meta
    }
  }
  return {
    ok: false,
    content: result.content,
    error: {
      code: ext.errorCode ?? 'execution_failed',
      message: result.error ?? '执行失败',
      retryable: false
    },
    effect: ext.effect,
    meta: result.meta
  }
}

/** 结构化失败：把错误文本分类成模型能正确决策的错误码。 */
export function classifyHandError(message: string): HandError {
  const text = String(message ?? '')
  if (/权限|未授权|拒绝访问|permission|not authorized|forbidden|denied/i.test(text)) {
    return { code: 'permission_denied', message: text, retryable: false }
  }
  if (/缺少依赖|not installed|command not found|ENOENT|依赖缺失/i.test(text)) {
    return { code: 'dependency_missing', message: text, retryable: false }
  }
  if (/超时|timeout|timed out/i.test(text)) {
    return { code: 'timed_out', message: text, retryable: true }
  }
  if (/取消|cancel|abort/i.test(text)) {
    return { code: 'cancelled', message: text, retryable: false }
  }
  if (/不可用|unavailable|ECONNREFUSED|断网|服务/i.test(text)) {
    return { code: 'service_unavailable', message: text, retryable: true }
  }
  if (/参数|invalid argument|参数不对/i.test(text)) {
    return { code: 'invalid_arguments', message: text, retryable: false }
  }
  return { code: 'execution_failed', message: text, retryable: false }
}

/**
 * 有写入 / 外部副作用的调用必须给出可供恢复核对的效果信息；
 * 没有给出且结果不明确时按“结果未知”处理，不能自动重放。
 */
export function effectFromOutcome(input: {
  ok: boolean
  readOnly: boolean
  externalSideEffect: boolean
  effect?: HandEffect
  error?: string
}): HandEffect {
  if (input.effect) return input.effect
  if (input.readOnly) return { status: 'none' }
  if (input.ok) return { status: 'applied' }
  if (!input.externalSideEffect) return { status: 'not_applied' }
  return { status: 'unknown', description: input.error || '调用失败但无法确认是否已发生外部效果' }
}

/** 结果未知的外部操作在恢复时不能被自动重放。 */
export function needsRecoveryCheck(effect: HandEffect | undefined): boolean {
  return effect?.status === 'unknown'
}
