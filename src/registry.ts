import type { ToolResult, ToolSpec } from './types.js'

export interface ToolProgressUpdate {
  percent?: number
  message?: string
  data?: Record<string, unknown>
}

export interface ToolContext {
  taskId: string
  goal: string
  signal: AbortSignal
  /** 子代理 / 后台任务等来源 */
  source: string
  /** 任务所属智能体身份 */
  agentId?: string
  /** 这个身份的工作区根；文件工具据此解析相对路径并限制越界访问 */
  workspaceRoot?: string
  /** 由 Runtime 注入的能力钩子 */
  hooks: Record<string, unknown>
  /** 当前工具调用的 id；由 ToolRegistry.execute 绑定。 */
  callId?: string
  /** 宿主转发工具的有界增量进度。 */
  onProgress?: (callId: string, update: ToolProgressUpdate) => void
}

export type ToolOutput = Omit<ToolResult, 'callId'> | ToolResult
export type ToolHandler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolOutput>

interface Registered {
  spec: ToolSpec
  handler: ToolHandler
}

function schemaError(schema: Record<string, unknown>, args: Record<string, unknown>): string | null {
  const required = schema['required']
  if (Array.isArray(required)) {
    for (const k of required) {
      if (typeof k === 'string' && (args[k] === undefined || args[k] === null || args[k] === '')) {
        return `缺少必填参数 ${k}`
      }
    }
  }
  const props = schema['properties']
  if (props && typeof props === 'object') {
    for (const [k, def] of Object.entries(props as Record<string, unknown>)) {
      const v = args[k]
      if (v === undefined || v === null || !def || typeof def !== 'object') continue
      const d = def as Record<string, unknown>
      const type = d['type']
      if (type === 'string' && typeof v !== 'string') return `参数 ${k} 应为字符串`
      if (type === 'number' && typeof v !== 'number') return `参数 ${k} 应为数字`
      if (type === 'integer' && !Number.isInteger(v)) return `参数 ${k} 应为整数`
      if (type === 'boolean' && typeof v !== 'boolean') return `参数 ${k} 应为布尔值`
      if (type === 'array' && !Array.isArray(v)) return `参数 ${k} 应为数组`
      if (Array.isArray(d['enum']) && !(d['enum'] as unknown[]).includes(v)) {
        return `参数 ${k} 只能是 ${(d['enum'] as unknown[]).join(' / ')}`
      }
    }
  }
  return null
}

function clampOutput(spec: ToolSpec, text: string, defaultMax: number): string {
  const max = spec.maxOutputChars ?? defaultMax
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…（结果过长，已截断 ${text.length - max} 字）`
}

export class ToolRegistry {
  private tools = new Map<string, Registered>()
  private readonly defaultTimeoutMs: number
  private readonly defaultMaxOutputChars: number
  private readonly spillOutput?: (input: {
    taskId: string
    callId: string
    spec: ToolSpec
    text: string
    maxChars: number
  }) => { content: string; artifactId?: string } | null

  constructor(
    opts: {
      defaultTimeoutMs?: number
      defaultMaxOutputChars?: number
      spillOutput?: (input: {
        taskId: string
        callId: string
        spec: ToolSpec
        text: string
        maxChars: number
      }) => { content: string; artifactId?: string } | null
    } = {}
  ) {
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 60_000
    this.defaultMaxOutputChars = opts.defaultMaxOutputChars ?? 4000
    this.spillOutput = opts.spillOutput
  }

  register(spec: ToolSpec, handler: ToolHandler): void {
    this.tools.set(spec.name, { spec, handler })
  }

  unregister(name: string): void {
    this.tools.delete(name)
  }

  clear(): void {
    this.tools.clear()
  }

  has(name: string): boolean {
    return this.tools.has(name)
  }

  getSpec(name: string): ToolSpec | undefined {
    return this.tools.get(name)?.spec
  }

  /** 合并工具元数据覆盖（工具不存在时忽略） */
  updateSpec(name: string, patch: Partial<ToolSpec>): void {
    const reg = this.tools.get(name)
    if (!reg) return
    reg.spec = { ...reg.spec, ...patch }
  }

  list(): ToolSpec[] {
    return [...this.tools.values()].map((t) => t.spec)
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
    callId: string
  ): Promise<ToolResult> {
    const reg = this.tools.get(name)
    if (!reg) {
      return { callId, ok: false, content: '', error: `没有这个工具：${name}` }
    }
    if (ctx.signal.aborted) {
      return { callId, ok: false, content: '', error: '任务已停止' }
    }
    const bad = schemaError(reg.spec.inputSchema, args)
    if (bad) {
      return { callId, ok: false, content: '', error: `参数不对：${bad}` }
    }
    const timeout = reg.spec.timeoutMs ?? this.defaultTimeoutMs
    const deadline = new AbortController()
    const signal = AbortSignal.any([ctx.signal, deadline.signal])
    let timer: NodeJS.Timeout | undefined
    try {
      const raced = await Promise.race([
        reg.handler(args, { ...ctx, signal, callId }),
        new Promise<ToolOutput>((resolve) => {
          timer = setTimeout(
            () => {
              resolve({ ok: false, content: '', error: `工具超时（${timeout}ms）`, meta: { effect: { status: 'unknown' } } })
              deadline.abort(new DOMException('工具调用超时', 'TimeoutError'))
            },
            timeout
          )
        })
      ])
      const out = raced as ToolOutput
      const maxChars = reg.spec.maxOutputChars ?? this.defaultMaxOutputChars
      const raw = out.content ?? ''
      let content = raw
      let artifactId: string | undefined
      if (raw.length > maxChars && this.spillOutput) {
        const spilled = this.spillOutput({
          taskId: ctx.taskId,
          callId,
          spec: reg.spec,
          text: raw,
          maxChars
        })
        if (spilled) {
          content = spilled.content
          artifactId = spilled.artifactId
        }
      }
      if (!this.spillOutput || (raw.length > maxChars && !artifactId)) {
        content = clampOutput(reg.spec, raw, this.defaultMaxOutputChars)
      }
      const result: ToolResult = {
        callId,
        ok: out.ok,
        content,
        output: out.output,
        image: out.image,
        verified: out.verified,
        ...(out.partial !== undefined ? { partial: out.partial } : {}),
        meta: artifactId ? { ...(out.meta ?? {}), artifactId } : out.meta,
        error: out.error
      }
      return result
    } catch (err) {
      return {
        callId,
        ok: false,
        content: '',
        ...(reg.spec.risk !== 'safe' ? { meta: { effect: { status: 'unknown' } } } : {}),
        error: err instanceof Error ? err.message.slice(0, 400) : String(err).slice(0, 400)
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
