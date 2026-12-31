import {
  callModel as routerplusCallModel,
  callSystemOne as routerplusCallSystemOne,
  ModelConfigError,
  streamModel as routerplusStreamModel,
  type ChatMessage as RouterPlusMessage,
  type ChatRequest,
  type ChatResponse,
  type Connection,
  type ContentBlock,
  type HttpTransport,
  type ReasoningEffort,
  type StreamEvent,
  type ToolDefinition as RouterPlusToolDefinition
} from './routerplus/typescript/src/index.js'
import type { ModelPricing } from './types.js'
import type { Usage } from './types.js'
import { ApiError, computeUsage } from './modelSupport.js'

export type RequestThinkingStyle = 'deepseek' | 'openai' | 'none' | 'auto'

export type SourceContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'high' | 'low' | 'auto' | 'original' } }

export interface SourceMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | SourceContentPart[]
  name?: string
  tool_calls?: Array<{
    id: string
    type: 'function'
    function: { name: string; arguments: string }
  }>
  tool_call_id?: string
}

export interface SourceToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface RouterPlusStreamOptions {
  connection: Connection
  model: string
  messages: SourceMessage[]
  tools?: SourceToolDefinition[]
  signal: AbortSignal
  onDelta?: (text: string) => void
  onReasoning?: (text: string) => void
  pricing?: ModelPricing
  thinking?: boolean
  thinkingStyle?: RequestThinkingStyle
  reasoningEffort?: string
  temperature?: number
  omitTemperature?: boolean
  extraBody?: Record<string, unknown>
  maxTokens?: number
  fetchImpl?: typeof fetch
  allowNativeFallback?: boolean
}

export interface RouterPlusStreamResult {
  text: string
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>
  usage?: Usage
  nativeFallback?: boolean
}

const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
]

function normalizeEffort(value: string | undefined): ReasoningEffort {
  const lowered = (value ?? '').trim().toLowerCase()
  return (REASONING_EFFORTS as readonly string[]).includes(lowered)
    ? (lowered as ReasoningEffort)
    : 'medium'
}

function parseImageDataUrl(url: string): ContentBlock {
  const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(url)
  if (match) return { type: 'image', mediaType: match[1], data: match[2] }
  return { type: 'image', url }
}

function contentBlocks(content: string | SourceContentPart[]): ContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  const blocks: ContentBlock[] = []
  for (const part of content) {
    if (part.type === 'text') blocks.push({ type: 'text', text: part.text })
    else blocks.push(parseImageDataUrl(part.image_url.url))
  }
  return blocks
}

function toolCallInput(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || '{}') as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* fall through to the raw fallback */
  }
  return { __raw: raw }
}

function systemText(content: string | SourceContentPart[]): string {
  if (typeof content === 'string') return content
  return content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
}

function toolResultContent(content: string | SourceContentPart[]): string {
  if (typeof content === 'string') return content
  return JSON.stringify(content)
}

/**
 * 把应用的对话（system/user/assistant/tool）转换成 routerplus 的统一消息格式。
 * tool 消息会合并成一条 user(tool_result) 消息，适配 Anthropic / Gemini 等协议。
 */
export function toRouterPlusMessages(messages: SourceMessage[]): {
  system?: string
  messages: RouterPlusMessage[]
} {
  const systems: string[] = []
  const out: RouterPlusMessage[] = []
  let index = 0
  while (index < messages.length) {
    const message = messages[index]
    if (!message) {
      index += 1
      continue
    }
    if (message.role === 'system') {
      const text = systemText(message.content).trim()
      if (text) systems.push(text)
      index += 1
      continue
    }
    if (message.role === 'tool') {
      const blocks: ContentBlock[] = []
      while (index < messages.length && messages[index]?.role === 'tool') {
        const tool = messages[index]!
        blocks.push({
          type: 'tool_result',
          toolUseId: tool.tool_call_id ?? '',
          content: toolResultContent(tool.content)
        })
        index += 1
      }
      out.push({ role: 'user', content: blocks })
      continue
    }
    if (message.role === 'assistant') {
      const blocks: ContentBlock[] = []
      if (typeof message.content === 'string') {
        if (message.content) blocks.push({ type: 'text', text: message.content })
      } else {
        for (const block of contentBlocks(message.content)) {
          if (block.type === 'text' && !block.text) continue
          blocks.push(block)
        }
      }
      for (const call of message.tool_calls ?? []) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.function.name,
          input: toolCallInput(call.function.arguments)
        })
      }
      if (blocks.length === 1 && blocks[0]?.type === 'text') {
        out.push({ role: 'assistant', content: blocks[0].text })
      } else if (blocks.length > 0) {
        out.push({ role: 'assistant', content: blocks })
      } else {
        out.push({ role: 'assistant', content: '' })
      }
      index += 1
      continue
    }
    // user
    if (typeof message.content === 'string') {
      out.push({ role: 'user', content: message.content })
    } else {
      const blocks = contentBlocks(message.content)
      out.push({ role: 'user', content: blocks.length ? blocks : '' })
    }
    index += 1
  }
  return {
    ...(systems.length ? { system: systems.join('\n\n') } : {}),
    messages: out
  }
}

function buildRequest(
  opts: RouterPlusStreamOptions,
  config: { tools: boolean; thinking: boolean }
): ChatRequest {
  const converted = toRouterPlusMessages(opts.messages)
  const tools: RouterPlusToolDefinition[] | undefined =
    config.tools && opts.tools?.length
      ? opts.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema
        }))
      : undefined
  const thinking = config.thinking && opts.thinkingStyle !== 'none' && opts.thinkingStyle !== 'deepseek'
  const temperature =
    config.thinking || opts.omitTemperature ? undefined : opts.temperature ?? 0.6
  const maxTokens =
    opts.maxTokens ?? (opts.connection.apiStyle === 'anthropic_messages' ? 8192 : undefined)
  return {
    model: opts.model,
    ...converted,
    ...(tools?.length ? { tools, toolChoice: 'auto' as const } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(thinking ? { reasoningEffort: normalizeEffort(opts.reasoningEffort) } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {})
  }
}

function mergeExtraBody(
  body: string,
  opts: RouterPlusStreamOptions,
  config: { thinking: boolean }
): string {
  const deepseekThinking =
    opts.thinkingStyle === 'deepseek' &&
    opts.connection.apiStyle === 'openai_chat_completions'
  if (!deepseekThinking && !opts.extraBody) return body
  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    return body
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return body
  const record = parsed as Record<string, unknown>
  if (deepseekThinking) {
    record['thinking'] = { type: config.thinking ? 'enabled' : 'disabled' }
  }
  if (opts.extraBody) Object.assign(record, opts.extraBody)
  return JSON.stringify(record)
}

function toAsyncBody(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array | string> {
  return {
    async *[Symbol.asyncIterator]() {
      const reader = body.getReader()
      try {
        while (true) {
          const next = await reader.read()
          if (next.done) break
          if (next.value) yield next.value
        }
      } finally {
        reader.releaseLock()
      }
    }
  }
}

function makeTransport(
  opts: RouterPlusStreamOptions,
  config: { thinking: boolean }
): HttpTransport {
  const doFetch = opts.fetchImpl ?? fetch
  return async (request) => {
    const res = await doFetch(request.url, {
      method: request.method,
      headers: { ...request.headers },
      body: mergeExtraBody(request.body, opts, config),
      signal: opts.signal
    })
    const headers: Record<string, string> = {}
    res.headers.forEach((value, key) => {
      headers[key] = value
    })
    return {
      status: res.status,
      headers,
      text: () => res.text(),
      ...(res.body ? { body: toAsyncBody(res.body) } : {})
    }
  }
}

function asApiError(err: unknown): unknown {
  if (!(err instanceof ModelConfigError)) return err
  if (err.code !== 'HTTP_ERROR') return err
  const match = /^HTTP (\d{3})(?::\s*([\s\S]*))?$/.exec(err.message)
  if (!match) return err
  return new ApiError(Number(match[1]), (match[2] || err.message).trim())
}

function routerPlusUsage(response: ChatResponse, pricing?: ModelPricing): Usage | undefined {
  const usage = response.usage
  if (!usage) return undefined
  return computeUsage(
    {
      prompt_tokens: usage.inputTokens,
      completion_tokens: usage.outputTokens,
      prompt_cache_hit_tokens: usage.cacheReadInputTokens,
      prompt_cache_miss_tokens: Math.max(0, usage.inputTokens - usage.cacheReadInputTokens)
    },
    pricing
  )
}

function responseText(response: ChatResponse): string {
  return response.content
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

function responseToolCalls(
  response: ChatResponse
): Array<{ id: string; name: string; args: Record<string, unknown> }> {
  return response.content
    .filter((block): block is Extract<typeof block, { type: 'tool_use' }> => block.type === 'tool_use')
    .filter((block) => block.name)
    .map((block, index) => ({
      id: block.id || `call_${index}_${Date.now()}`,
      name: block.name,
      args: block.input
    }))
}

async function streamOnce(
  opts: RouterPlusStreamOptions,
  config: { tools: boolean; thinking: boolean }
): Promise<RouterPlusStreamResult> {
  const request = buildRequest(opts, config)
  const transport = makeTransport(opts, config)
  let done: ChatResponse | undefined
  try {
    for await (const event of routerplusStreamModel(opts.connection, request, { transport })) {
      const typed: StreamEvent = event
      if (typed.type === 'text_delta') opts.onDelta?.(typed.text)
      else if (typed.type === 'thinking_delta') opts.onReasoning?.(typed.thinking)
      else if (typed.type === 'done') done = typed.response
    }
  } catch (err) {
    throw asApiError(err)
  }
  if (!done) throw new ApiError(500, '模型流没有正常结束')
  return {
    text: responseText(done),
    toolCalls: responseToolCalls(done),
    usage: routerPlusUsage(done, opts.pricing)
  }
}

const STREAM_RETRY_DELAYS_MS: readonly number[] = [500, 1500]

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted')
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortReason(signal))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 上游瞬时故障，可以在没有向调用方吐出任何内容时安全重发。
 * 输出被 max_tokens 截断不算瞬时故障，重发大概率同样被截断。
 */
function isTransientModelError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return (
      err.status === 408 ||
      err.status === 425 ||
      err.status === 429 ||
      (err.status >= 500 && err.status < 600)
    )
  }
  if (err instanceof ModelConfigError) {
    if (err.code === 'HTTP_ERROR') {
      return /HTTP request failed|HTTP stream interrupted|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|terminated|other side closed/i.test(
        err.message
      )
    }
    if (err.code === 'INVALID_RESPONSE') {
      if (/max_tokens/.test(err.message)) return false
      return /Streamed tool call|ended before completion|without a final response/i.test(err.message)
    }
    return false
  }
  return (
    err instanceof Error &&
    /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|terminated|other side closed/i.test(
      err.message
    )
  )
}

async function streamWithNativeFallback(
  opts: RouterPlusStreamOptions
): Promise<RouterPlusStreamResult> {
  try {
    return await streamOnce(opts, {
      tools: true,
      thinking: opts.thinking === true
    })
  } catch (err) {
    const status = err instanceof ApiError ? err.status : undefined
    const hadTools = Boolean(opts.tools?.length)
    if (
      status === 400 &&
      opts.allowNativeFallback !== false &&
      (hadTools || opts.thinking === true)
    ) {
      try {
        const retry = await streamOnce(opts, { tools: false, thinking: false })
        return hadTools ? { ...retry, nativeFallback: true } : retry
      } catch (retryErr) {
        throw asApiError(retryErr)
      }
    }
    throw err
  }
}

/** 聊天 / Agent 共用的流式调用；原生 tools 不被支持时按旧行为回退到纯文本。 */
export async function streamRouterPlusModel(
  opts: RouterPlusStreamOptions
): Promise<RouterPlusStreamResult> {
  let emitted = false
  const tracked: RouterPlusStreamOptions = {
    ...opts,
    onDelta: (text: string) => {
      emitted = true
      opts.onDelta?.(text)
    },
    onReasoning: (text: string) => {
      emitted = true
      opts.onReasoning?.(text)
    }
  }
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await streamWithNativeFallback(tracked)
    } catch (err) {
      const delay = STREAM_RETRY_DELAYS_MS[attempt]
      if (emitted || delay === undefined || opts.signal.aborted || !isTransientModelError(err)) {
        throw err
      }
      await sleep(delay, opts.signal)
    }
  }
}

export interface RouterPlusChatOptions
  extends Omit<RouterPlusStreamOptions, 'tools' | 'messages' | 'onDelta' | 'allowNativeFallback'> {
  system?: string
  user: string
}

/** 非流式聊天（判断模型、连通测试），统一走 routerplus。 */
export async function callRouterPlusChat(
  opts: RouterPlusChatOptions
): Promise<{ text: string; response: ChatResponse; usage?: Usage }> {
  const messages: SourceMessage[] = [
    ...(opts.system?.trim() ? [{ role: 'system' as const, content: opts.system }] : []),
    { role: 'user', content: opts.user }
  ]
  const request = buildRequest(
    {
      ...opts,
      messages,
      thinkingStyle: opts.thinkingStyle ?? 'none'
    },
    { tools: false, thinking: opts.thinking === true }
  )
  const transport = makeTransport(
    {
      ...opts,
      messages
    },
    { thinking: opts.thinking === true }
  )
  try {
    const response = await routerplusCallModel(opts.connection, request, { transport })
    return {
      text: responseText(response),
      response,
      usage: routerPlusUsage(response, opts.pricing)
    }
  } catch (err) {
    throw asApiError(err)
  }
}

/** System One 决策协议（Jev）调用。 */
export async function callRouterPlusSystemOne(
  connection: Connection,
  body: unknown,
  signal: AbortSignal,
  fetchImpl?: typeof fetch
): Promise<unknown> {
  const doFetch = fetchImpl ?? fetch
  const transport: HttpTransport = async (request) => {
    const res = await doFetch(request.url, {
      method: request.method,
      headers: { ...request.headers },
      body: request.body,
      signal
    })
    const headers: Record<string, string> = {}
    res.headers.forEach((value, key) => {
      headers[key] = value
    })
    return {
      status: res.status,
      headers,
      text: () => res.text(),
      ...(res.body ? { body: toAsyncBody(res.body) } : {})
    }
  }
  try {
    return await routerplusCallSystemOne(connection, body, { transport })
  } catch (err) {
    throw asApiError(err)
  }
}
