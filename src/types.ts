export type ToolSource = 'builtin' | 'skill' | 'mcp' | 'memory' | 'custom'
export type ToolRisk = 'safe' | 'ui' | 'write' | 'exec' | 'network'

export interface ToolSpec {
  name: string
  title?: string
  description: string
  /** 仅在该工具可见时注入系统提示的使用指导（参考 DSH tool guidance） */
  guidance?: string
  inputSchema: Record<string, unknown>
  source: ToolSource
  server?: string
  risk: ToolRisk
  confirm?: 'never' | 'ask' | 'always'
  timeoutMs?: number
  maxOutputChars?: number
}

export interface ToolResult {
  callId: string
  ok: boolean
  content: string
  output?: string
  image?: string
  verified?: boolean
  meta?: Record<string, unknown>
  /** 扩展声明的部分结果（有界转发；不影响 ok / content 的最终语义）。 */
  partial?: unknown
  error?: string
}

export interface SkillMeta {
  name: string
  description: string
  version: number
  triggers: string[]
  tools: string[]
  risk: ToolRisk
  builtin: boolean
  updatedAt: number
  dir?: string
}

export interface Skill extends SkillMeta {
  body: string
  scripts: string[]
  /** references/ 与 assets/ 下的随附文件（相对技能目录，只读按需读取） */
  resources?: string[]
}

export interface ModelPricing {
  cacheHitPerMillion: number
  cacheMissPerMillion: number
  outputPerMillion: number
  peakCacheHitPerMillion?: number
  peakCacheMissPerMillion?: number
  peakOutputPerMillion?: number
}

export interface Usage {
  promptTokens: number
  completionTokens: number
  cacheHitTokens: number
  cacheMissTokens: number
  costUsd: number
  peak: boolean
}

export type MemoryKind = 'profile' | 'episodic'
export type MemoryScope = 'global' | 'app' | 'project'

export interface MemorySearchOpts {
  kinds?: MemoryKind[]
  topK?: number
  scope?: { scope: MemoryScope; scopeKey?: string }
  /** 只检索属于这个身份的上下文记忆；主身份兼容旧的无归属记录 */
  agentId?: string
  minConfidence?: number
  includeExpired?: boolean
  touch?: boolean
}

export interface MemoryRecord {
  id: string
  /** 这条记忆属于哪个智能体身份；缺省视为主身份（兼容旧数据） */
  agentId?: string
  kind: MemoryKind
  scope: MemoryScope
  scopeKey?: string
  content: string
  tags: string[]
  importance: number
  confidence: number
  source: 'user' | 'agent' | 'imported'
  sourceTaskId?: string
  createdAt: number
  updatedAt: number
  lastUsedAt?: number
  useCount: number
  expiresAt?: number
  pinned?: boolean
  /** 环境状态库里的版本号；旧 JSONL/内核内存实现可缺省。 */
  version?: number
  /** 可寻址引用，例如 mem://zhiliao/m_ab12@3。 */
  ref?: string
  /** 共享活链接的来源身份与链接 id。 */
  sharedFrom?: string
  sharedVia?: string
  sharedAccess?: 'read'
}
