/**
 * 统一能力层契约（纯数据，主进程 / 渲染层 / 宿主共用）。
 *
 * 这里只描述“能力是什么、来自哪里、这次任务被授予了什么”，
 * 不包含任何执行器、连接对象或管理器。真正的执行仍然在
 * ToolRegistry、Skills、上下文来源和宿主提供的执行器里。
 */

import type { ToolRisk, ToolSource } from '../types.js'

export type CapabilityKind = 'tool' | 'skill' | 'context' | 'trigger' | 'session' | 'surface'

export type CapabilityOrigin = 'builtin' | 'local' | 'agent-plugin' | 'agent-skill' | 'context-bundle'

export type CapabilityHealth = 'ready' | 'needs-config' | 'needs-auth' | 'error' | 'disabled'

/** 工具类能力的只读解析元数据；Resolver 用它做身份范围 / 风险判定。 */
export interface CapabilityToolInfo {
  name: string
  risk: ToolRisk
  source: ToolSource
  server?: string
}

/** context 类能力携带的只读快照（只作为上下文，不执行）。 */
export interface CapabilityContextInfo {
  kind: 'instructions' | 'knowledge' | 'artifact'
  /** 已按长度上限截断的上下文正文；knowledge/artifact 可以只留引用。 */
  content?: string
  /** 数值越大优先级越高；只影响展示顺序，不覆盖系统安全边界。 */
  priority?: number
  /** 相对工作区根或包根的路径（用于审计与提示词来源标签）。 */
  path?: string
  sha256?: string
  /** 知识资料 / 用户成果的不可变快照标识与时间；只用于来源解释。 */
  snapshotId?: string
  snapshotAt?: number
  /** 显式来源 URL、许可与大小（仅在原数据有值时填写）。 */
  sourceUrl?: string
  license?: string
  /** 知识正文的字符数（资料快照）；只用于来源解释。 */
  chars?: number
  bytes?: number
  truncated?: boolean
}

/**
 * 标准化后的能力声明。
 *
 * id 必须带提供方 / 命名空间（如 builtin:tool:shell、mcp:github:tool:...），
 * 不能只用工具或 Skill 的短名。provides 里放它实际提供的名字。
 */
export interface CapabilityDescriptor {
  id: string
  kind: CapabilityKind
  /** 所属能力包；用于 provenance。没有独立安装包的本地能力也有稳定包 id。 */
  packageId: string
  origin: CapabilityOrigin
  version?: string
  title?: string
  description?: string
  /** 提供的工具名 / Skill 名 / 资源 URI。 */
  provides: string[]
  /** 声明的资源或配置需求；不是操作系统级沙箱。 */
  requires?: string[]
  configSchema?: Record<string, unknown>
  health: CapabilityHealth
  healthReason?: string
  enabled: boolean
  disabledReason?: string
  /** 来源说明（例如“用户设置”“本地 skills 目录”“MCP 配置”）。 */
  source?: string
  /** 触发 / 相关性提示词（例如 Skill 的 triggers）；不参与授权判断。 */
  keywords?: string[]
  /** 仅用于目录展示 / 健康诊断、不能被直接调用的条目（如 MCP Server 汇总行）。 */
  diagnostic?: boolean
  tool?: CapabilityToolInfo
  context?: CapabilityContextInfo
}

export interface TaskCapabilityContext {
  /** 稳定来源 id，例如 context:project-instructions 或 context:agents-md:AGENTS.md */
  source: string
  kind: 'instructions' | 'knowledge' | 'artifact'
  title?: string
  priority: number
  path?: string
  sha256?: string
  snapshotId?: string
  snapshotAt?: number
  sourceUrl?: string
  license?: string
  chars?: number
  bytes?: number
  truncated?: boolean
  /** instructions 的正文快照（已限长）；知识/成果仍由原执行器按引用读取。 */
  content?: string
}

export interface TaskCapabilityExclusion {
  id: string
  kind: CapabilityKind
  name?: string
  /** 面向用户的简短原因（为什么这次任务没有这项能力）。 */
  reason: string
  /** 机器可读的稳定原因码；界面可以据此分组。 */
  code: string
}

/**
 * 任务开始时计算一次的确定性能力计划。
 *
 * 计划是纯数据：可以写入任务事件、诊断日志和界面。
 * 默认策略变化只影响之后的新任务；显式安全撤销可以立即收紧当前任务。
 */
export interface TaskCapabilityPlan {
  taskId: string
  agentId: string
  revision: string
  source: string
  /** 本次任务可以使用的工具名（已经是 Registry 中的名字，含 MCP 映射名）。 */
  tools: string[]
  /** 本次任务可用的 Skill 名（只放索引；正文仍按需 load_skill）。 */
  skills: string[]
  /** 有来源的上下文绑定：指令、知识、成果。 */
  context: TaskCapabilityContext[]
  triggers: string[]
  /**
   * 本次任务可使用的特权长会话能力（descriptor.provides[0]）。
   * 它只是“可见 / 可请求”的绑定；真正启动会话仍由宿主领域服务持有资源并校验调用者。
   */
  sessions: string[]
  /**
   * 生效授权的审计：capability descriptor id → 本次计划实际授予的范围
   * （如 risk:write / skill:load / context:read）。它是声明和解析结果，不是沙箱。
   */
  grants: Record<string, string[]>
  /** 工具名 / Skill 名 → packageId。外部来源必须一直保留。 */
  provenance: Record<string, string>
  /** 没有进入计划的目录条目及原因，便于回答“为什么刚才那个工具不可用”。 */
  excluded: TaskCapabilityExclusion[]
  createdAt: number
}
