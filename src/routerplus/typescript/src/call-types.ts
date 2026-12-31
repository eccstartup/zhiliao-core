/**
 * Canonical chat request / response / streaming types shared by every API style.
 *
 * The TypeScript API uses camelCase field names. `parseChatRequest` accepts the
 * shared snake_case JSON document (the format used by all three routerplus
 * libraries and by `testdata/call-cases.json`) and returns a native request.
 * `chatResponseToJson` and `streamEventToJson` convert native results back to
 * the canonical snake_case JSON shape.
 */

import { ModelConfigError } from './errors.js';
import type { ApiStyle, ReasoningEffort } from './types.js';

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

export type ChatRole = 'user' | 'assistant';

export interface TextContentBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface ImageContentBlock {
  readonly type: 'image';
  readonly url?: string;
  readonly mediaType?: string;
  readonly data?: string;
}

export interface ToolUseContentBlock {
  readonly type: 'tool_use';
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export type ToolResultContent = string | readonly TextContentBlock[];

export interface ToolResultContentBlock {
  readonly type: 'tool_result';
  readonly toolUseId: string;
  readonly content: ToolResultContent;
  readonly isError?: boolean;
}

export interface ThinkingContentBlock {
  readonly type: 'thinking';
  readonly thinking: string;
  readonly signature?: string;
}

export type ContentBlock =
  | TextContentBlock
  | ImageContentBlock
  | ToolUseContentBlock
  | ToolResultContentBlock
  | ThinkingContentBlock;

export interface ChatMessage {
  readonly role: ChatRole;
  readonly content: string | readonly ContentBlock[];
}

export interface ToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}

export type ToolChoice = 'auto' | 'none' | 'required' | { readonly type: 'tool'; readonly name: string };

export interface ChatRequest {
  readonly model?: string;
  readonly system?: string;
  readonly messages: readonly ChatMessage[];
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly stop?: readonly string[];
  readonly reasoningEffort?: ReasoningEffort;
  readonly tools?: readonly ToolDefinition[];
  readonly toolChoice?: ToolChoice;
}

export interface PreparedChatRequest {
  readonly method: 'POST';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly bodyJson: Readonly<Record<string, unknown>>;
  /** True when the upstream protocol answers with a stream even if the caller asked for JSON. */
  readonly upstreamStream: boolean;
  readonly apiStyle: ApiStyle;
  /** Model actually sent on the wire (`request.model` overrides `connection.model`). */
  readonly model: string;
}

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

export type StopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'stop_sequence'
  | 'tool_use'
  | 'refusal'
  | 'content_filter'
  | 'other';

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cacheReadInputTokens: number;
  readonly reasoningTokens: number;
}

export interface TextResponseBlock {
  readonly type: 'text';
  readonly text: string;
}

export interface ThinkingResponseBlock {
  readonly type: 'thinking';
  readonly thinking: string;
  readonly signature?: string;
}

export interface ToolUseResponseBlock {
  readonly type: 'tool_use';
  readonly id: string;
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export type ResponseContentBlock = TextResponseBlock | ThinkingResponseBlock | ToolUseResponseBlock;

export interface ChatResponse {
  readonly id: string;
  readonly model: string;
  readonly provider: string;
  readonly endpoint: string;
  readonly apiStyle: ApiStyle;
  readonly content: readonly ResponseContentBlock[];
  readonly stopReason: StopReason;
  readonly usage: Usage;
  /** Parsed upstream JSON for non-streaming calls; `null` for streamed responses. */
  readonly raw: unknown;
}

// ---------------------------------------------------------------------------
// Stream events
// ---------------------------------------------------------------------------

export type StreamEvent =
  | { readonly type: 'message_start'; readonly id: string; readonly model: string }
  | { readonly type: 'text_delta'; readonly text: string }
  | { readonly type: 'thinking_delta'; readonly thinking: string }
  | { readonly type: 'signature_delta'; readonly signature: string }
  | { readonly type: 'tool_call_start'; readonly index: number; readonly id: string; readonly name: string }
  | {
      readonly type: 'tool_call_delta';
      readonly index: number;
      readonly argumentsDelta: string;
    }
  | { readonly type: 'done'; readonly response: ChatResponse };

export interface ChatStreamDecoder {
  /** Feed a text or byte chunk. Returns all events completed by this chunk. */
  push(chunk: string | Uint8Array): StreamEvent[];
  /** Flush pending frames and emit `done` if the stream has not ended yet. */
  finish(): StreamEvent[];
}

// ---------------------------------------------------------------------------
// HTTP transport
// ---------------------------------------------------------------------------

export interface HttpRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** Read the entire response body as UTF-8 text. */
  text(): Promise<string>;
  /** Optional streaming body used by `streamModel` and by stream-only protocols. */
  readonly body?: AsyncIterable<Uint8Array | string>;
}

export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

export interface CallOptions {
  /** Custom HTTP transport. Defaults to the runtime's `fetch` (Node 18+). */
  readonly transport?: HttpTransport;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const REASONING_EFFORTS: readonly ReasoningEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // fetch() hides the real network failure in `cause` (ECONNRESET, ETIMEDOUT,
  // TLS errors, ...). Keep the chain so callers can tell the user what broke.
  const seen = new Set<Error>();
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    const detail =
      typeof code === 'string' && code.length > 0 && !current.message.includes(code)
        ? current.message.length > 0
          ? `${current.message} [${code}]`
          : `[${code}]`
        : current.message;
    if (detail.length > 0 && !parts.includes(detail)) parts.push(detail);
    current = (current as { cause?: unknown }).cause;
  }
  return parts.length > 0 ? parts.join(' ← ') : error.message;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function errorCodeFromUnknown(error: unknown): string | undefined {
  if (error instanceof ModelConfigError) return error.code;
  if (isRecord(error) && typeof error.code === 'string') return error.code;
  return undefined;
}

function invalid(message: string): never {
  throw new ModelConfigError('INVALID_PARAM', message);
}

function optionalString(obj: Record<string, unknown>, key: string, path: string): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid(`${path}.${key} must be a string`);
  return value;
}

function optionalFiniteNumber(obj: Record<string, unknown>, key: string, path: string): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(`${path}.${key} must be a number`);
  return value;
}

function parseStringArray(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    invalid(`${path} must be an array of strings`);
  }
  return [...value] as string[];
}

function parseReasoningEffort(value: unknown, path: string): ReasoningEffort {
  if (typeof value !== 'string' || !(REASONING_EFFORTS as readonly string[]).includes(value)) {
    invalid(`${path} must be one of ${REASONING_EFFORTS.join(', ')}`);
  }
  return value as ReasoningEffort;
}

function parseBlock(value: unknown, path: string): ContentBlock {
  if (!isRecord(value)) invalid(`${path} must be an object`);
  const type = value.type;
  if (typeof type !== 'string') invalid(`${path}.type must be a string`);
  switch (type) {
    case 'text': {
      if (typeof value.text !== 'string') invalid(`${path}.text must be a string`);
      return { type: 'text', text: value.text };
    }
    case 'image': {
      const url = optionalString(value, 'url', path);
      const mediaType = optionalString(value, 'media_type', path);
      const data = optionalString(value, 'data', path);
      if (url === undefined && data === undefined) {
        invalid(`${path} must include "url" or "data"`);
      }
      return {
        type: 'image',
        ...(url !== undefined ? { url } : {}),
        ...(mediaType !== undefined ? { mediaType } : {}),
        ...(data !== undefined ? { data } : {}),
      };
    }
    case 'tool_use': {
      if (typeof value.id !== 'string') invalid(`${path}.id must be a string`);
      if (typeof value.name !== 'string' || value.name.length === 0) {
        invalid(`${path}.name must be a non-empty string`);
      }
      let input: Record<string, unknown> = {};
      if (value.input !== undefined) {
        if (!isRecord(value.input)) invalid(`${path}.input must be an object`);
        input = { ...value.input };
      }
      return { type: 'tool_use', id: value.id, name: value.name, input };
    }
    case 'tool_result': {
      if (typeof value.tool_use_id !== 'string') invalid(`${path}.tool_use_id must be a string`);
      let content: ToolResultContent = '';
      if (value.content !== undefined) {
        if (typeof value.content === 'string') {
          content = value.content;
        } else if (Array.isArray(value.content)) {
          const blocks: TextContentBlock[] = [];
          for (let i = 0; i < value.content.length; i += 1) {
            const item = value.content[i];
            if (!isRecord(item) || item.type !== 'text' || typeof item.text !== 'string') {
              invalid(`${path}.content[${i}] must be a text block`);
            }
            blocks.push({ type: 'text', text: item.text });
          }
          content = blocks;
        } else {
          invalid(`${path}.content must be a string or an array of text blocks`);
        }
      }
      let isError: boolean | undefined;
      if (value.is_error !== undefined) {
        if (typeof value.is_error !== 'boolean') invalid(`${path}.is_error must be a boolean`);
        isError = value.is_error;
      }
      return {
        type: 'tool_result',
        toolUseId: value.tool_use_id,
        content,
        ...(isError !== undefined ? { isError } : {}),
      };
    }
    case 'thinking': {
      if (typeof value.thinking !== 'string') invalid(`${path}.thinking must be a string`);
      const signature = optionalString(value, 'signature', path);
      return {
        type: 'thinking',
        thinking: value.thinking,
        ...(signature !== undefined ? { signature } : {}),
      };
    }
    default:
      invalid(`${path}.type: unknown content block type "${type}"`);
  }
}

function parseMessage(value: unknown, path: string): ChatMessage {
  if (!isRecord(value)) invalid(`${path} must be an object`);
  const role = value.role;
  if (role !== 'user' && role !== 'assistant') {
    invalid(`${path}.role must be "user" or "assistant"`);
  }
  if (typeof value.content === 'string') return { role, content: value.content };
  if (!Array.isArray(value.content)) {
    invalid(`${path}.content must be a string or an array of content blocks`);
  }
  const content = value.content.map((block, index) => parseBlock(block, `${path}.content[${index}]`));
  return { role, content };
}

function parseTools(value: unknown, path: string): readonly ToolDefinition[] {
  if (!Array.isArray(value)) invalid(`${path} must be an array`);
  return value.map((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (!isRecord(item)) invalid(`${itemPath} must be an object`);
    if (typeof item.name !== 'string' || item.name.length === 0) {
      invalid(`${itemPath}.name must be a non-empty string`);
    }
    const description = optionalString(item, 'description', itemPath);
    let inputSchema: Record<string, unknown> | undefined;
    if (item.input_schema !== undefined) {
      if (!isRecord(item.input_schema)) invalid(`${itemPath}.input_schema must be an object`);
      inputSchema = { ...item.input_schema };
    }
    return {
      name: item.name,
      ...(description !== undefined ? { description } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    };
  });
}

function parseToolChoice(value: unknown, path: string): ToolChoice {
  if (typeof value === 'string') {
    if (value === 'auto' || value === 'none' || value === 'required') return value;
    invalid(`${path} must be "auto", "none", "required", or {"type": "tool", "name": ...}`);
  }
  if (isRecord(value) && value.type === 'tool' && typeof value.name === 'string' && value.name.length > 0) {
    return { type: 'tool', name: value.name };
  }
  invalid(`${path} must be "auto", "none", "required", or {"type": "tool", "name": ...}`);
}

/** Parse the canonical snake_case JSON chat request into the native camelCase shape. */
export function parseChatRequest(input: unknown): ChatRequest {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input) as unknown;
    } catch (error) {
      invalid(`Invalid chat request JSON: ${errorMessage(error)}`);
    }
  }
  if (!isRecord(raw)) invalid('Chat request must be a JSON object');

  const model = optionalString(raw, 'model', 'request');
  const system = optionalString(raw, 'system', 'request');
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
    invalid('request.messages must be a non-empty array');
  }
  const messages = raw.messages.map((message, index) => parseMessage(message, `request.messages[${index}]`));
  const maxTokens = optionalFiniteNumber(raw, 'max_tokens', 'request');
  if (maxTokens !== undefined && maxTokens <= 0) invalid('request.max_tokens must be positive');
  const temperature = optionalFiniteNumber(raw, 'temperature', 'request');
  const topP = optionalFiniteNumber(raw, 'top_p', 'request');
  const stop = raw.stop === undefined ? undefined : parseStringArray(raw.stop, 'request.stop');
  const reasoningEffort =
    raw.reasoning_effort === undefined
      ? undefined
      : parseReasoningEffort(raw.reasoning_effort, 'request.reasoning_effort');
  const tools = raw.tools === undefined ? undefined : parseTools(raw.tools, 'request.tools');
  const toolChoice = raw.tool_choice === undefined ? undefined : parseToolChoice(raw.tool_choice, 'request.tool_choice');

  const request: ChatRequest = {
    ...(model !== undefined ? { model } : {}),
    ...(system !== undefined ? { system } : {}),
    messages,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(stop !== undefined ? { stop } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(toolChoice !== undefined ? { toolChoice } : {}),
  };
  validateChatRequest(request);
  return request;
}

function validateNativeBlock(block: unknown, path: string): void {
  if (!isRecord(block)) invalid(`${path} must be an object`);
  switch (block.type) {
    case 'text':
      if (typeof block.text !== 'string') invalid(`${path}.text must be a string`);
      return;
    case 'image': {
      const url = block.url;
      const data = block.data;
      if (url !== undefined && typeof url !== 'string') invalid(`${path}.url must be a string`);
      if (data !== undefined && typeof data !== 'string') invalid(`${path}.data must be a string`);
      if (block.mediaType !== undefined && typeof block.mediaType !== 'string') {
        invalid(`${path}.mediaType must be a string`);
      }
      if (url === undefined && data === undefined) invalid(`${path} must include "url" or "data"`);
      return;
    }
    case 'tool_use':
      if (typeof block.id !== 'string') invalid(`${path}.id must be a string`);
      if (typeof block.name !== 'string' || block.name.length === 0) {
        invalid(`${path}.name must be a non-empty string`);
      }
      if (!isRecord(block.input)) invalid(`${path}.input must be an object`);
      return;
    case 'tool_result': {
      if (typeof block.toolUseId !== 'string') invalid(`${path}.toolUseId must be a string`);
      const content = block.content;
      if (typeof content !== 'string') {
        if (!Array.isArray(content)) invalid(`${path}.content must be a string or an array of text blocks`);
        content.forEach((item, index) => {
          if (!isRecord(item) || item.type !== 'text' || typeof item.text !== 'string') {
            invalid(`${path}.content[${index}] must be a text block`);
          }
        });
      }
      if (block.isError !== undefined && typeof block.isError !== 'boolean') {
        invalid(`${path}.isError must be a boolean`);
      }
      return;
    }
    case 'thinking':
      if (typeof block.thinking !== 'string') invalid(`${path}.thinking must be a string`);
      if (block.signature !== undefined && typeof block.signature !== 'string') {
        invalid(`${path}.signature must be a string`);
      }
      return;
    default:
      invalid(`${path}.type: unknown content block type`);
  }
}

/** Runtime validation for native `ChatRequest` objects. */
export function validateChatRequest(request: ChatRequest): void {
  if (!isRecord(request)) invalid('Chat request must be an object');
  if (request.model !== undefined && typeof request.model !== 'string') invalid('request.model must be a string');
  if (request.system !== undefined && typeof request.system !== 'string') {
    invalid('request.system must be a string');
  }
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    invalid('request.messages must be a non-empty array');
  }
  request.messages.forEach((message, index) => {
    const path = `request.messages[${index}]`;
    if (!isRecord(message)) invalid(`${path} must be an object`);
    if (message.role !== 'user' && message.role !== 'assistant') {
      invalid(`${path}.role must be "user" or "assistant"`);
    }
    if (typeof message.content === 'string') return;
    if (!Array.isArray(message.content)) {
      invalid(`${path}.content must be a string or an array of content blocks`);
    }
    message.content.forEach((block, blockIndex) => validateNativeBlock(block, `${path}.content[${blockIndex}]`));
  });
  for (const [key, value] of [
    ['maxTokens', request.maxTokens],
    ['temperature', request.temperature],
    ['topP', request.topP],
  ] as const) {
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      invalid(`request.${key} must be a number`);
    }
  }
  if (request.maxTokens !== undefined && request.maxTokens <= 0) invalid('request.maxTokens must be positive');
  if (request.stop !== undefined) {
    if (!Array.isArray(request.stop) || request.stop.some((item) => typeof item !== 'string')) {
      invalid('request.stop must be an array of strings');
    }
  }
  if (
    request.reasoningEffort !== undefined &&
    !(REASONING_EFFORTS as readonly string[]).includes(request.reasoningEffort)
  ) {
    invalid('request.reasoningEffort is invalid');
  }
  if (request.tools !== undefined) {
    if (!Array.isArray(request.tools)) invalid('request.tools must be an array');
    request.tools.forEach((tool, index) => {
      const path = `request.tools[${index}]`;
      if (!isRecord(tool)) invalid(`${path} must be an object`);
      if (typeof tool.name !== 'string' || tool.name.length === 0) {
        invalid(`${path}.name must be a non-empty string`);
      }
      if (tool.description !== undefined && typeof tool.description !== 'string') {
        invalid(`${path}.description must be a string`);
      }
      if (tool.inputSchema !== undefined && !isRecord(tool.inputSchema)) {
        invalid(`${path}.inputSchema must be an object`);
      }
    });
  }
  if (request.toolChoice !== undefined) {
    const choice = request.toolChoice;
    if (typeof choice === 'string') {
      if (choice !== 'auto' && choice !== 'none' && choice !== 'required') {
        invalid('request.toolChoice is invalid');
      }
    } else if (
      !isRecord(choice) ||
      choice.type !== 'tool' ||
      typeof choice.name !== 'string' ||
      choice.name.length === 0
    ) {
      invalid('request.toolChoice is invalid');
    }
  }
}

// ---------------------------------------------------------------------------
// Canonical JSON output
// ---------------------------------------------------------------------------

export function responseContentBlockToJson(block: ResponseContentBlock): Record<string, unknown> {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text };
    case 'thinking':
      return {
        type: 'thinking',
        thinking: block.thinking,
        ...(block.signature !== undefined ? { signature: block.signature } : {}),
      };
    case 'tool_use':
      return { type: 'tool_use', id: block.id, name: block.name, input: block.input };
  }
}

export function chatResponseToJson(response: ChatResponse): Record<string, unknown> {
  return {
    id: response.id,
    model: response.model,
    provider: response.provider,
    endpoint: response.endpoint,
    api_style: response.apiStyle,
    content: response.content.map(responseContentBlockToJson),
    stop_reason: response.stopReason,
    usage: {
      input_tokens: response.usage.inputTokens,
      output_tokens: response.usage.outputTokens,
      total_tokens: response.usage.totalTokens,
      cache_read_input_tokens: response.usage.cacheReadInputTokens,
      reasoning_tokens: response.usage.reasoningTokens,
    },
    raw: response.raw === undefined ? null : response.raw,
  };
}

export function streamEventToJson(event: StreamEvent): Record<string, unknown> {
  switch (event.type) {
    case 'message_start':
      return { type: 'message_start', id: event.id, model: event.model };
    case 'text_delta':
      return { type: 'text_delta', text: event.text };
    case 'thinking_delta':
      return { type: 'thinking_delta', thinking: event.thinking };
    case 'signature_delta':
      return { type: 'signature_delta', signature: event.signature };
    case 'tool_call_start':
      return { type: 'tool_call_start', index: event.index, id: event.id, name: event.name };
    case 'tool_call_delta':
      return { type: 'tool_call_delta', index: event.index, arguments_delta: event.argumentsDelta };
    case 'done':
      return { type: 'done', response: chatResponseToJson(event.response) };
  }
}
