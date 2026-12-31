/**
 * Internal helpers shared by every protocol adapter: SSE framing, the canonical
 * response/stream builder, and small parsing utilities.
 */

import { ModelConfigError } from './errors.js';
import type {
  ChatResponse,
  ChatStreamDecoder,
  ResponseContentBlock,
  StopReason,
  StreamEvent,
  Usage,
} from './call-types.js';
import { isRecord } from './call-types.js';
import type { Connection } from './types.js';

export interface UsageUpdate {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly reasoningTokens?: number;
}

interface InternalText {
  kind: 'text';
  text: string;
}

interface InternalThinking {
  kind: 'thinking';
  text: string;
  signature?: string;
}

interface InternalTool {
  kind: 'tool';
  id: string;
  name: string;
  argsRaw: string;
  toolIndex: number;
  input?: Record<string, unknown>;
}

type InternalBlock = InternalText | InternalThinking | InternalTool;

/** Server-sent events parser supporting arbitrary chunk boundaries and CRLF. */
export class SseParser {
  private readonly decoder = new TextDecoder('utf-8');
  private buffer = '';
  private eventName: string | null = null;
  private dataLines: string[] = [];
  private readonly onFrame: (event: string | null, data: string) => void;

  constructor(onFrame: (event: string | null, data: string) => void) {
    this.onFrame = onFrame;
  }

  push(chunk: string | Uint8Array): void {
    if (typeof chunk === 'string') this.buffer += chunk;
    else this.buffer += this.decoder.decode(chunk, { stream: true });
    this.drain(false);
  }

  finish(): void {
    this.buffer += this.decoder.decode();
    this.drain(true);
    if (this.dataLines.length > 0) this.dispatch();
  }

  private drain(final: boolean): void {
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline === -1) break;
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.processLine(line);
    }
    if (final && this.buffer.length > 0) {
      let line = this.buffer;
      this.buffer = '';
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.processLine(line);
    }
  }

  private processLine(line: string): void {
    if (line.length === 0) {
      this.dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.eventName = value;
    else if (field === 'data') this.dataLines.push(value);
  }

  private dispatch(): void {
    const dataLines = this.dataLines;
    const eventName = this.eventName;
    this.eventName = null;
    this.dataLines = [];
    if (dataLines.length === 0) return;
    this.onFrame(eventName, dataLines.join('\n'));
  }
}

/** Wrap an SSE parser into the public decoder shape, collecting this push's events. */
export function makeSseDecoder(
  onFrame: (event: string | null, data: string, events: StreamEvent[]) => void,
  onFinish: (events: StreamEvent[]) => void,
): ChatStreamDecoder {
  let current: StreamEvent[] = [];
  const parser = new SseParser((event, data) => onFrame(event, data, current));
  return {
    push(chunk: string | Uint8Array): StreamEvent[] {
      current = [];
      parser.push(chunk);
      const out = current;
      current = [];
      return out;
    },
    finish(): StreamEvent[] {
      current = [];
      parser.finish();
      onFinish(current);
      const out = current;
      current = [];
      return out;
    },
  };
}

/** Tolerant numeric token parsing (number or numeric string). */
export function tokenValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function tokenOrZero(value: unknown): number {
  return tokenValue(value) ?? 0;
}

export function parseToolArgs(raw: string, context: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch (error) {
    throw new ModelConfigError(
      'INVALID_RESPONSE',
      `${context}: tool arguments are not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!isRecord(parsed)) {
    throw new ModelConfigError('INVALID_RESPONSE', `${context}: tool arguments must be a JSON object`);
  }
  return parsed;
}

export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (isRecord(block) && typeof block.text === 'string' ? block.text : ''))
    .join('\n');
}

export function toolResultTextBlocks(content: unknown): { type: 'text'; text: string }[] {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'text', text: content }] : [{ type: 'text', text: '' }];
  }
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }];
  const blocks = content
    .filter((block): block is Record<string, unknown> => isRecord(block) && typeof block.text === 'string')
    .map((block) => ({ type: 'text' as const, text: block.text as string }));
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
}

export function imageToUrl(block: { mediaType?: string; data?: string; url?: string }): string {
  if (typeof block.data === 'string') {
    return `data:${block.mediaType ?? 'image/png'};base64,${block.data}`;
  }
  if (typeof block.url === 'string') return block.url;
  throw new ModelConfigError('INVALID_PARAM', 'Image block must include "url" or "data"');
}

export function effortToBudget(effort: string): number {
  switch (effort) {
    case 'minimal':
      return 512;
    case 'low':
      return 4096;
    case 'medium':
      return 16384;
    case 'high':
      return 65536;
    case 'xhigh':
      return 131072;
    case 'max':
      return -1;
    default:
      return -1;
  }
}

/**
 * Accumulates canonical response content and stream events while protocol
 * decoders translate upstream frames. Events are emitted in the order the
 * upstream produced them; the final response is assembled in `finishEvents`.
 */
export class StreamBuilder {
  readonly connection: Connection;
  id = 'msg_unknown';
  model: string;
  private started = false;
  private finished = false;
  private readonly blocks: InternalBlock[] = [];
  private toolCount = 0;
  private stopReason: StopReason | null = null;
  private inputTokens = 0;
  private outputTokens = 0;
  private totalTokens: number | undefined;
  private cacheRead = 0;
  private reasoningTokens = 0;

  constructor(connection: Connection, model: string) {
    this.connection = connection;
    this.model = model.length > 0 ? model : connection.model ?? '';
  }

  get toolBlockCount(): number {
    return this.toolCount;
  }

  hasContent(): boolean {
    return this.blocks.length > 0;
  }

  updateIdentity(id?: string, model?: string): void {
    if (id !== undefined && id.length > 0) this.id = id;
    if (model !== undefined && model.length > 0) this.model = model;
  }

  setStopReason(reason: StopReason): void {
    this.stopReason = reason;
  }

  setUsage(update: UsageUpdate): void {
    if (update.inputTokens !== undefined) this.inputTokens = update.inputTokens;
    if (update.outputTokens !== undefined) this.outputTokens = update.outputTokens;
    if (update.totalTokens !== undefined) this.totalTokens = update.totalTokens;
    if (update.cacheReadInputTokens !== undefined) this.cacheRead = update.cacheReadInputTokens;
    if (update.reasoningTokens !== undefined) this.reasoningTokens = update.reasoningTokens;
  }

  getUsage(): UsageUpdate {
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.totalTokens,
      cacheReadInputTokens: this.cacheRead,
      reasoningTokens: this.reasoningTokens,
    };
  }

  ensureStarted(events: StreamEvent[]): void {
    if (this.started) return;
    this.started = true;
    events.push({ type: 'message_start', id: this.id, model: this.model });
  }

  // -- streaming block operations ------------------------------------------

  addTextBlock(): number {
    this.blocks.push({ kind: 'text', text: '' });
    return this.blocks.length - 1;
  }

  addThinkingBlock(): number {
    this.blocks.push({ kind: 'thinking', text: '' });
    return this.blocks.length - 1;
  }

  addToolBlock(id: string, name: string): { blockIndex: number; toolIndex: number } {
    const toolIndex = this.toolCount;
    this.toolCount += 1;
    this.blocks.push({ kind: 'tool', id, name, argsRaw: '', toolIndex });
    return { blockIndex: this.blocks.length - 1, toolIndex };
  }

  startTool(id: string, name: string, events: StreamEvent[]): number {
    const { blockIndex, toolIndex } = this.addToolBlock(id, name);
    events.push({ type: 'tool_call_start', index: toolIndex, id, name });
    return blockIndex;
  }

  appendText(blockIndex: number, text: string, events: StreamEvent[]): void {
    if (text.length === 0) return;
    const block = this.blocks[blockIndex];
    if (!block || block.kind !== 'text') {
      throw new ModelConfigError('INVALID_RESPONSE', 'Internal text block mismatch');
    }
    block.text += text;
    events.push({ type: 'text_delta', text });
  }

  appendThinking(blockIndex: number, thinking: string, events: StreamEvent[]): void {
    if (thinking.length === 0) return;
    const block = this.blocks[blockIndex];
    if (!block || block.kind !== 'thinking') {
      throw new ModelConfigError('INVALID_RESPONSE', 'Internal thinking block mismatch');
    }
    block.text += thinking;
    events.push({ type: 'thinking_delta', thinking });
  }

  setSignature(blockIndex: number, signature: string, events: StreamEvent[]): void {
    if (signature.length === 0) return;
    const block = this.blocks[blockIndex];
    if (!block || block.kind !== 'thinking') {
      throw new ModelConfigError('INVALID_RESPONSE', 'Internal thinking block mismatch');
    }
    block.signature = signature;
    events.push({ type: 'signature_delta', signature });
  }

  appendToolArgs(blockIndex: number, chunk: string, events: StreamEvent[]): void {
    if (chunk.length === 0) return;
    const block = this.blocks[blockIndex];
    if (!block || block.kind !== 'tool') {
      throw new ModelConfigError('INVALID_RESPONSE', 'Internal tool block mismatch');
    }
    block.argsRaw += chunk;
    events.push({ type: 'tool_call_delta', index: block.toolIndex, argumentsDelta: chunk });
  }

  private lastBlock(): InternalBlock | undefined {
    return this.blocks[this.blocks.length - 1];
  }

  appendTextTail(text: string, events: StreamEvent[]): void {
    if (text.length === 0) return;
    const last = this.lastBlock();
    const blockIndex = last && last.kind === 'text' ? this.blocks.length - 1 : this.addTextBlock();
    this.appendText(blockIndex, text, events);
  }

  appendThinkingTail(thinking: string, events: StreamEvent[]): void {
    if (thinking.length === 0) return;
    const last = this.lastBlock();
    const blockIndex = last && last.kind === 'thinking' ? this.blocks.length - 1 : this.addThinkingBlock();
    this.appendThinking(blockIndex, thinking, events);
  }

  setSignatureTail(signature: string, events: StreamEvent[]): void {
    if (signature.length === 0) return;
    const last = this.lastBlock();
    const blockIndex = last && last.kind === 'thinking' ? this.blocks.length - 1 : this.addThinkingBlock();
    this.setSignature(blockIndex, signature, events);
  }

  // -- non-streaming block operations --------------------------------------

  pushTextBlock(text: string): void {
    this.addTextBlock();
    const block = this.lastBlock();
    if (block && block.kind === 'text') block.text = text;
  }

  pushThinkingBlock(thinking: string, signature?: string): void {
    this.addThinkingBlock();
    const block = this.lastBlock();
    if (block && block.kind === 'thinking') {
      block.text = thinking;
      if (signature !== undefined && signature.length > 0) block.signature = signature;
    }
  }

  pushToolBlock(id: string, name: string, input: Record<string, unknown>): void {
    const { blockIndex } = this.addToolBlock(id, name);
    const block = this.blocks[blockIndex];
    if (block && block.kind === 'tool') block.input = input;
  }

  applySignatureTail(signature: string, events?: StreamEvent[]): void {
    if (signature.length === 0) return;
    const last = this.lastBlock();
    if (last && last.kind === 'thinking') {
      if (events) this.setSignature(this.blocks.length - 1, signature, events);
      else last.signature = signature;
      return;
    }
    const blockIndex = this.addThinkingBlock();
    if (events) this.setSignature(blockIndex, signature, events);
    else {
      const block = this.blocks[blockIndex];
      if (block && block.kind === 'thinking') block.signature = signature;
    }
  }

  // -- response assembly ---------------------------------------------------

  private buildContent(): ResponseContentBlock[] {
    const out: ResponseContentBlock[] = [];
    for (const block of this.blocks) {
      if (block.kind === 'text') {
        if (block.text.length > 0) out.push({ type: 'text', text: block.text });
      } else if (block.kind === 'thinking') {
        const hasSignature = block.signature !== undefined && block.signature.length > 0;
        if (block.text.length > 0 || hasSignature) {
          out.push({
            type: 'thinking',
            thinking: block.text,
            ...(hasSignature ? { signature: block.signature as string } : {}),
          });
        }
      } else {
        let input: Record<string, unknown>;
        if (block.input !== undefined) {
          input = block.input;
        } else {
          try {
            input = parseToolArgs(block.argsRaw, 'Streamed tool call');
          } catch (error) {
            if (!(error instanceof ModelConfigError)) throw error;
            const stopReason = this.stopReason ?? 'end_turn';
            const hint =
              stopReason === 'max_tokens'
                ? `输出达到长度上限被截断（stop_reason=max_tokens，工具参数只收到 ${block.argsRaw.length} 个字符）`
                : `工具参数不完整（已收到 ${block.argsRaw.length} 个字符，stop_reason=${stopReason}）`;
            throw new ModelConfigError('INVALID_RESPONSE', `${error.message}；${hint}`);
          }
        }
        out.push({ type: 'tool_use', id: block.id, name: block.name, input });
      }
    }
    return out;
  }

  buildResponse(raw: unknown): ChatResponse {
    const content = this.buildContent();
    let stopReason: StopReason = this.stopReason ?? 'end_turn';
    if (stopReason === 'end_turn' && content.some((block) => block.type === 'tool_use')) {
      stopReason = 'tool_use';
    }
    const usage: Usage = {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.totalTokens !== undefined ? this.totalTokens : this.inputTokens + this.outputTokens,
      cacheReadInputTokens: this.cacheRead,
      reasoningTokens: this.reasoningTokens,
    };
    return {
      id: this.id,
      model: this.model,
      provider: this.connection.providerId,
      endpoint: this.connection.endpointId,
      apiStyle: this.connection.apiStyle,
      content,
      stopReason,
      usage,
      raw: raw === undefined ? null : raw,
    };
  }

  finishResponse(raw: unknown): ChatResponse {
    return this.buildResponse(raw);
  }

  finishEvents(events: StreamEvent[], stopReasonOverride?: StopReason): void {
    if (this.finished) return;
    this.finished = true;
    this.ensureStarted(events);
    if (this.stopReason === null && stopReasonOverride !== undefined) {
      this.stopReason = stopReasonOverride;
    }
    const response = this.buildResponse(null);
    events.push({ type: 'done', response });
  }
}
