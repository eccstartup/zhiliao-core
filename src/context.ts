import type { SourceMessage as ModelMessage } from './routerplusClient.js'

export function approxTokens(text: string): number {
  if (!text) return 0
  // 中文约 1.5 字/token，英文约 4 字符/token；折中估算
  let cjk = 0
  for (const ch of text) if (ch >= '\u4e00' && ch <= '\u9fff') cjk++
  return Math.ceil(cjk / 1.5 + (text.length - cjk) / 4)
}

export function contentText(content: ModelMessage['content']): string {
  if (typeof content === 'string') return content
  return content
    .map((p) => (p.type === 'text' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
}

export function hasImage(content: ModelMessage['content']): boolean {
  return Array.isArray(content) && content.some((p) => p.type === 'image_url')
}

export function stripImages(content: ModelMessage['content']): ModelMessage['content'] {
  if (typeof content === 'string') return content
  const kept = content.filter((p) => p.type !== 'image_url')
  if (!kept.length) return '[此处曾有一张截图，已压缩省略]'
  return kept.map((p) => (p.type === 'text' ? p : { type: 'text' as const, text: '[截图已省略]' }))
}

export function messageTokens(m: ModelMessage): number {
  let tokens = approxTokens(contentText(m.content)) + 4
  if (hasImage(m.content)) tokens += 1000
  if (m.tool_calls?.length) {
    tokens += approxTokens(JSON.stringify(m.tool_calls)) + 8
  }
  return tokens
}

export interface CompactOptions {
  threshold: number
  targetTokens: number
  keepRounds: number
  pinned?: string[]
  summarize?: (transcript: string) => Promise<string>
}

export interface CompactResult {
  messages: ModelMessage[]
  beforeTokens: number
  afterTokens: number
  summary: string
  dropped: number
  compacted: boolean
}

function ruleSummary(transcript: string, pinned: string[]): string {
  const lines = transcript
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const important = lines.filter((l) =>
    /(必须|不要|禁止|约束|硬边界|不能|目标|计划|错误|失败|URL|https?:\/\/|来源|未完成|待确认)/.test(l)
  )
  const picked = [...new Set([...pinned, ...important])].slice(-40)
  const recent = lines.slice(-30)
  const body = [...new Set([...picked, ...recent])].join('\n').slice(0, 6000)
  return body || transcript.slice(-4000)
}

function transcriptOf(messages: ModelMessage[]): string {
  return messages
    .map((m) => {
      const role = m.role === 'tool' ? `工具结果(${m.name ?? ''})` : m.role
      return `[${role}] ${contentText(m.content).slice(0, 2000)}`
    })
    .join('\n')
}

/** 纯函数：按 must-keep 规则裁剪，必要时压缩旧轮次 */
export async function compactContext(
  input: ModelMessage[],
  opts: CompactOptions
): Promise<CompactResult> {
  const beforeTokens = input.reduce((n, m) => n + messageTokens(m), 0)
  if (beforeTokens < opts.threshold) {
    return {
      messages: input,
      beforeTokens,
      afterTokens: beforeTokens,
      summary: '',
      dropped: 0,
      compacted: false
    }
  }

  let messages = input.slice()
  const dropped = { count: 0 }
  // 1. 只保留最新一张截图
  let seenImage = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!hasImage(m.content)) continue
    if (seenImage) {
      messages[i] = { ...m, content: stripImages(m.content) }
    }
    seenImage = true
  }
  const tokenNow = (): number => messages.reduce((n, m) => n + messageTokens(m), 0)
  if (tokenNow() < opts.threshold) {
    return {
      messages,
      beforeTokens,
      afterTokens: tokenNow(),
      summary: '',
      dropped: 0,
      compacted: true
    }
  }

  // 2. 保留最近 keepRounds 轮，旧内容转成结构化摘要
  const keepRounds = Math.max(1, opts.keepRounds)
  let assistantSeen = 0
  let boundary = messages.length
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      assistantSeen++
      if (assistantSeen >= keepRounds) {
        boundary = i
        break
      }
    }
  }
  // 不能把第一个 system 或首条用户目标压掉
  const firstSystemCount = messages.findIndex((m) => m.role !== 'system')
  let headEnd = firstSystemCount < 0 ? messages.length : firstSystemCount
  if (headEnd < messages.length && messages[headEnd].role === 'user') headEnd += 1
  const head = messages.slice(0, headEnd)
  const tail = messages.slice(Math.max(boundary, head.length))
  const old = messages.slice(head.length, Math.max(boundary, head.length))

  let summary = ''
  if (old.length) {
    const transcript = transcriptOf(old)
    if (opts.summarize) {
      try {
        summary = await opts.summarize(transcript)
      } catch {
        summary = ''
      }
    }
    if (!summary) summary = ruleSummary(transcript, opts.pinned ?? [])
    dropped.count = old.length
    messages = [
      ...head,
      {
        role: 'system',
        content: `[较早对话的结构化摘要（原始记录在任务轨迹中）]\n${summary}\n[以下是最近的对话]`
      },
      ...tail
    ]
  }

  // 3. 还是超目标：继续从先旧后新丢弃 tail 里的历史轮次（保留最后 1 轮）
  let guard = 0
  while (tokenNow() > opts.targetTokens && guard++ < 200) {
    const idx = messages.findIndex(
      (m, i) =>
        i >= head.length + 1 &&
        m.role !== 'system' &&
        i < messages.length - 2
    )
    if (idx < 0) break
    // 丢掉一条 assistant 可能连带其 tool_calls；为协议安全，同时丢它后面的 tool 消息
    const droppedMsg = messages[idx]
    messages = [...messages.slice(0, idx), ...messages.slice(idx + 1)]
    let next = idx
    while (next < messages.length && messages[next].role === 'tool') {
      messages = [...messages.slice(0, next), ...messages.slice(next + 1)]
    }
    if (droppedMsg.role) dropped.count++
  }

  // 4. 仍超目标：去掉最新截图（改成文字观察）
  if (tokenNow() > opts.targetTokens) {
    messages = messages.map((m) =>
      hasImage(m.content) ? { ...m, content: stripImages(m.content) } : m
    )
  }

  // 5. 最后手段：截断超长 tool 结果
  if (tokenNow() > opts.targetTokens) {
    messages = messages.map((m) => {
      if (m.role !== 'tool') return m
      const text = contentText(m.content)
      return { ...m, content: text.slice(0, 1000) + (text.length > 1000 ? '…' : '') }
    })
  }

  return {
    messages,
    beforeTokens,
    afterTokens: tokenNow(),
    summary,
    dropped: dropped.count,
    compacted: true
  }
}

export class ContextManager {
  messages: ModelMessage[] = []
  constructor(private opts: { pinned: string[]; summarize?: (t: string) => Promise<string> }) {}

  async compact(
    settings: {
      threshold: number
      targetTokens: number
      keepRounds: number
    },
    summarize?: (transcript: string) => Promise<string>
  ): Promise<CompactResult> {
    const res = await compactContext(this.messages, {
      ...settings,
      pinned: this.opts.pinned,
      summarize: summarize ?? this.opts.summarize
    })
    this.messages = res.messages
    return res
  }
}
