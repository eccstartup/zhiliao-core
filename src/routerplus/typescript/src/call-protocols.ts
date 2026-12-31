/**
 * Protocol adapters that translate between the canonical chat request/response
 * and each upstream API style:
 *
 * - anthropic_messages
 * - openai_responses (API-key and ChatGPT OAuth dialects)
 * - openai_chat_completions
 * - gemini_generate_content
 * - gemini_interactions
 * - kiro_codewhisperer (AWS Event Stream)
 * - systemone (raw JSON decision protocol)
 */

import { ModelConfigError } from './errors.js';
import { fillModel, joinBasePath, resolveTemplate } from './template.js';
import type {
  Connection,
  ReasoningEffort,
  SystemoneWire,
} from './types.js';
import { isRecord, validateChatRequest, errorMessage } from './call-types.js';
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ChatStreamDecoder,
  ContentBlock,
  HttpRequest,
  PreparedChatRequest,
  StopReason,
  StreamEvent,
  ToolChoice,
} from './call-types.js';
import {
  StreamBuilder,
  effortToBudget,
  imageToUrl,
  makeSseDecoder,
  parseToolArgs,
  tokenValue,
  toolResultText,
  toolResultTextBlocks,
} from './call-builder.js';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export function httpErrorFromResponseText(status: number, text: string): ModelConfigError {
  let detail = '';
  const trimmed = text.trim();
  if (trimmed.length > 0) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        const err = parsed.error;
        if (isRecord(err) && typeof err.message === 'string') detail = err.message;
        else if (typeof err === 'string') detail = err;
        else if (typeof parsed.message === 'string') detail = parsed.message;
        else if (
          Array.isArray(parsed.errors) &&
          parsed.errors.length > 0 &&
          isRecord(parsed.errors[0]) &&
          typeof parsed.errors[0].message === 'string'
        ) {
          detail = parsed.errors[0].message;
        }
      }
    } catch {
      // body is not JSON; use the text excerpt
    }
    if (detail.length === 0) {
      detail = trimmed.length > 500 ? `${trimmed.slice(0, 500)}...` : trimmed;
    }
  }
  return new ModelConfigError('HTTP_ERROR', `HTTP ${status}${detail.length > 0 ? `: ${detail}` : ''}`);
}

function parseJsonText(text: string, context: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ModelConfigError('INVALID_RESPONSE', `${context}: response is not valid JSON (${errorMessage(error)})`);
  }
}

function parseResponseObject(text: string, context: string): Record<string, unknown> {
  const parsed = parseJsonText(text, context);
  if (!isRecord(parsed)) {
    throw new ModelConfigError('INVALID_RESPONSE', `${context}: response must be a JSON object`);
  }
  return parsed;
}

function extractErrorMessage(obj: Record<string, unknown>, fallback: string): string {
  const err = obj.error;
  if (isRecord(err) && typeof err.message === 'string') return err.message;
  if (typeof err === 'string' && err.length > 0) return err;
  if (isRecord(obj.response)) {
    const nested = obj.response.error;
    if (isRecord(nested) && typeof nested.message === 'string') return nested.message;
    if (typeof nested === 'string' && nested.length > 0) return nested;
  }
  if (typeof obj.message === 'string' && obj.message.length > 0) return obj.message;
  return fallback;
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' ? value : undefined;
}

function nonEmptyStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function copyHeaders(connection: Connection): Record<string, string> {
  return { ...connection.headers };
}

function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      headers[key] = value;
      return;
    }
  }
  headers[name] = value;
}

function resolveModel(connection: Connection, request: ChatRequest): string {
  if (request.model !== undefined && request.model.length > 0) return request.model;
  if (connection.model !== null && connection.model.length > 0) return connection.model;
  throw new ModelConfigError('MISSING_MODEL', 'No model specified in request or connection');
}

function pathSafeModel(model: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(model);
}

function buildChatUrl(connection: Connection, model: string): string {
  const base = resolveTemplate(connection.endpoint.baseUrl, connection.params);
  let path = resolveTemplate(connection.endpoint.messagesPath, connection.params);
  if (path.includes('{model}')) {
    if (!pathSafeModel(model)) {
      throw new ModelConfigError('INVALID_PARAM', `Model "${model}" cannot be placed in a URL path`);
    }
    path = fillModel(path, model);
  }
  return joinBasePath(base, path);
}

function appendAltSse(url: string): string {
  return url.includes('?') ? `${url}&alt=sse` : `${url}?alt=sse`;
}

function buildPrepared(
  connection: Connection,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  upstreamStream: boolean,
  model: string,
): PreparedChatRequest {
  return {
    method: 'POST',
    url,
    headers,
    body: JSON.stringify(body),
    bodyJson: body,
    upstreamStream,
    apiStyle: connection.apiStyle,
    model,
  };
}

// ---------------------------------------------------------------------------
// Anthropic Messages
// ---------------------------------------------------------------------------

function anthropicBlock(block: ContentBlock): Record<string, unknown> {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text };
    case 'image':
      if (block.data !== undefined) {
        return {
          type: 'image',
          source: { type: 'base64', media_type: block.mediaType ?? 'image/png', data: block.data },
        };
      }
      if (block.url !== undefined) {
        return { type: 'image', source: { type: 'url', url: block.url } };
      }
      throw new ModelConfigError('INVALID_PARAM', 'Image block must include "url" or "data"');
    case 'tool_use':
      return { type: 'tool_use', id: block.id, name: block.name, input: block.input };
    case 'tool_result': {
      const content =
        typeof block.content === 'string'
          ? block.content
          : block.content.map((textBlock) => ({ type: 'text', text: textBlock.text }));
      return {
        type: 'tool_result',
        tool_use_id: block.toolUseId,
        content,
        ...(block.isError === true ? { is_error: true } : {}),
      };
    }
    case 'thinking':
      return { type: 'thinking', thinking: block.thinking, signature: block.signature ?? '' };
  }
}

function anthropicToolChoice(choice: ToolChoice): Record<string, unknown> {
  if (choice === 'auto') return { type: 'auto' };
  if (choice === 'none') return { type: 'none' };
  if (choice === 'required') return { type: 'any' };
  return { type: 'tool', name: choice.name };
}

function prepareAnthropic(
  connection: Connection,
  request: ChatRequest,
  model: string,
  stream: boolean,
): PreparedChatRequest {
  const messages = request.messages.map((message) => {
    if (typeof message.content === 'string') {
      return { role: message.role, content: message.content };
    }
    let blocks = message.content.map(anthropicBlock);
    if (
      message.role === 'assistant' &&
      connection.injectMissingThinkingPlaceholder &&
      !blocks.some((block) => block.type === 'thinking')
    ) {
      blocks = [{ type: 'thinking', thinking: '', signature: '' }, ...blocks];
    }
    return { role: message.role, content: blocks };
  });
  const body: Record<string, unknown> = {
    model,
    max_tokens: request.maxTokens ?? 1024,
    ...(request.system !== undefined && request.system.length > 0 ? { system: request.system } : {}),
    messages,
    stream,
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.topP !== undefined ? { top_p: request.topP } : {}),
    ...(request.stop !== undefined ? { stop_sequences: [...request.stop] } : {}),
    ...(request.reasoningEffort !== undefined ? { output_config: { effort: request.reasoningEffort } } : {}),
    ...(request.tools !== undefined && request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            name: tool.name,
            ...(tool.description !== undefined ? { description: tool.description } : {}),
            input_schema: tool.inputSchema ?? { type: 'object', properties: {} },
          })),
        }
      : {}),
    ...(request.toolChoice !== undefined ? { tool_choice: anthropicToolChoice(request.toolChoice) } : {}),
  };
  const headers = copyHeaders(connection);
  setHeader(headers, 'accept', stream ? 'text/event-stream' : 'application/json');
  return buildPrepared(connection, buildChatUrl(connection, model), headers, body, stream, model);
}

function anthropicStopReason(value: unknown): StopReason {
  switch (value) {
    case 'end_turn':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
      return 'max_tokens';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'refusal':
      return 'refusal';
    case 'pause_turn':
    case undefined:
    case null:
      return 'end_turn';
    default:
      return typeof value === 'string' ? 'other' : 'end_turn';
  }
}

function absorbAnthropicUsage(builder: StreamBuilder, usage: Record<string, unknown>): void {
  const input = tokenValue(usage.input_tokens);
  const output = tokenValue(usage.output_tokens);
  const cache = tokenValue(usage.cache_read_input_tokens);
  builder.setUsage({
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cache !== undefined ? { cacheReadInputTokens: cache } : {}),
  });
}

function parseAnthropicResponse(
  connection: Connection,
  root: Record<string, unknown>,
  fallbackModel: string,
): ChatResponse {
  if (root.type === 'error' || isRecord(root.error)) {
    throw new ModelConfigError('HTTP_ERROR', extractErrorMessage(root, 'Anthropic upstream error'));
  }
  if (!Array.isArray(root.content)) {
    throw new ModelConfigError('INVALID_RESPONSE', 'Anthropic response is missing content');
  }
  const builder = new StreamBuilder(connection, fallbackModel);
  builder.updateIdentity(stringField(root, 'id'), stringField(root, 'model'));
  for (const rawBlock of root.content) {
    if (!isRecord(rawBlock)) {
      throw new ModelConfigError('INVALID_RESPONSE', 'Anthropic response content block must be an object');
    }
    switch (rawBlock.type) {
      case 'text':
        if (typeof rawBlock.text === 'string') builder.pushTextBlock(rawBlock.text);
        break;
      case 'thinking': {
        const thinking = typeof rawBlock.thinking === 'string' ? rawBlock.thinking : '';
        const signature = nonEmptyStringField(rawBlock, 'signature');
        if (thinking.length > 0 || signature !== undefined) {
          builder.pushThinkingBlock(thinking, signature);
        }
        break;
      }
      case 'tool_use': {
        const id = typeof rawBlock.id === 'string' ? rawBlock.id : '';
        const name = typeof rawBlock.name === 'string' ? rawBlock.name : '';
        const input = isRecord(rawBlock.input) ? rawBlock.input : {};
        builder.pushToolBlock(id, name, input);
        break;
      }
      default:
        break;
    }
  }
  builder.setStopReason(anthropicStopReason(root.stop_reason));
  if (isRecord(root.usage)) absorbAnthropicUsage(builder, root.usage);
  return builder.finishResponse(root);
}

function createAnthropicDecoder(connection: Connection, model: string): ChatStreamDecoder {
  const builder = new StreamBuilder(connection, model);
  const blockMap = new Map<number, { kind: 'text' | 'thinking' | 'tool'; blockIndex: number }>();
  let ended = false;

  const onFrame = (eventName: string | null, data: string, events: StreamEvent[]): void => {
    if (data.length === 0) return;
    const parsed = parseJsonText(data, 'Anthropic stream');
    if (!isRecord(parsed)) {
      throw new ModelConfigError('INVALID_RESPONSE', 'Anthropic stream frame must be a JSON object');
    }
    const type = typeof parsed.type === 'string' && parsed.type.length > 0 ? parsed.type : eventName ?? '';
    switch (type) {
      case 'message_start': {
        const message = isRecord(parsed.message) ? parsed.message : {};
        builder.updateIdentity(stringField(message, 'id'), stringField(message, 'model'));
        if (isRecord(message.usage)) absorbAnthropicUsage(builder, message.usage);
        builder.ensureStarted(events);
        break;
      }
      case 'content_block_start': {
        const index = typeof parsed.index === 'number' ? parsed.index : 0;
        const block = isRecord(parsed.content_block) ? parsed.content_block : {};
        const blockType = typeof block.type === 'string' ? block.type : '';
        if (blockType === 'text') {
          const blockIndex = builder.addTextBlock();
          blockMap.set(index, { kind: 'text', blockIndex });
          if (typeof block.text === 'string' && block.text.length > 0) {
            builder.ensureStarted(events);
            builder.appendText(blockIndex, block.text, events);
          }
        } else if (blockType === 'thinking') {
          const blockIndex = builder.addThinkingBlock();
          blockMap.set(index, { kind: 'thinking', blockIndex });
          if (typeof block.thinking === 'string' && block.thinking.length > 0) {
            builder.ensureStarted(events);
            builder.appendThinking(blockIndex, block.thinking, events);
          }
          if (typeof block.signature === 'string' && block.signature.length > 0) {
            builder.ensureStarted(events);
            builder.setSignature(blockIndex, block.signature, events);
          }
        } else if (blockType === 'tool_use') {
          const id =
            typeof block.id === 'string' && block.id.length > 0
              ? block.id
              : `call_${builder.toolBlockCount}`;
          const name = typeof block.name === 'string' ? block.name : '';
          builder.ensureStarted(events);
          const blockIndex = builder.startTool(id, name, events);
          blockMap.set(index, { kind: 'tool', blockIndex });
        }
        break;
      }
      case 'content_block_delta': {
        const index = typeof parsed.index === 'number' ? parsed.index : 0;
        const delta = isRecord(parsed.delta) ? parsed.delta : {};
        const deltaType = typeof delta.type === 'string' ? delta.type : '';
        const entry = blockMap.get(index);
        if (deltaType === 'text_delta') {
          const text = typeof delta.text === 'string' ? delta.text : '';
          if (text.length > 0) {
            let target = entry && entry.kind === 'text' ? entry : undefined;
            if (!target) {
              const blockIndex = builder.addTextBlock();
              target = { kind: 'text', blockIndex };
              blockMap.set(index, target);
            }
            builder.ensureStarted(events);
            builder.appendText(target.blockIndex, text, events);
          }
        } else if (deltaType === 'thinking_delta') {
          const thinking = typeof delta.thinking === 'string' ? delta.thinking : '';
          if (thinking.length > 0) {
            let target = entry && entry.kind === 'thinking' ? entry : undefined;
            if (!target) {
              const blockIndex = builder.addThinkingBlock();
              target = { kind: 'thinking', blockIndex };
              blockMap.set(index, target);
            }
            builder.ensureStarted(events);
            builder.appendThinking(target.blockIndex, thinking, events);
          }
        } else if (deltaType === 'signature_delta') {
          const signature = typeof delta.signature === 'string' ? delta.signature : '';
          if (signature.length > 0) {
            let target = entry && entry.kind === 'thinking' ? entry : undefined;
            if (!target) {
              const blockIndex = builder.addThinkingBlock();
              target = { kind: 'thinking', blockIndex };
              blockMap.set(index, target);
            }
            builder.ensureStarted(events);
            builder.setSignature(target.blockIndex, signature, events);
          }
        } else if (deltaType === 'input_json_delta') {
          const partial = typeof delta.partial_json === 'string' ? delta.partial_json : '';
          if (partial.length > 0 && entry && entry.kind === 'tool') {
            builder.appendToolArgs(entry.blockIndex, partial, events);
          }
        }
        break;
      }
      case 'message_delta': {
        const delta = isRecord(parsed.delta) ? parsed.delta : {};
        if (delta.stop_reason !== undefined && delta.stop_reason !== null) {
          builder.setStopReason(anthropicStopReason(delta.stop_reason));
        }
        if (isRecord(parsed.usage)) absorbAnthropicUsage(builder, parsed.usage);
        break;
      }
      case 'message_stop':
        builder.finishEvents(events);
        ended = true;
        break;
      case 'error':
        throw new ModelConfigError('HTTP_ERROR', extractErrorMessage(parsed, 'Anthropic stream error'));
      case 'ping':
        break;
      default:
        break;
    }
  };

  return makeSseDecoder(onFrame, (events) => {
    if (!ended) {
      builder.finishEvents(events);
      ended = true;
    }
  });
}

// ---------------------------------------------------------------------------
// OpenAI Responses
// ---------------------------------------------------------------------------

function responsesToolChoice(choice: ToolChoice): unknown {
  if (typeof choice === 'string') return choice;
  return { type: 'function', name: choice.name };
}

function responsesInput(request: ChatRequest, exposeReasoning: boolean): unknown[] {
  const items: unknown[] = [];
  for (const message of request.messages) {
    if (typeof message.content === 'string') {
      items.push({
        type: 'message',
        role: message.role,
        content: [
          { type: message.role === 'assistant' ? 'output_text' : 'input_text', text: message.content },
        ],
      });
      continue;
    }
    let parts: unknown[] = [];
    const flush = (): void => {
      if (parts.length > 0) {
        items.push({ type: 'message', role: message.role, content: parts });
        parts = [];
      }
    };
    for (const block of message.content) {
      if (block.type === 'text') {
        parts.push({
          type: message.role === 'assistant' ? 'output_text' : 'input_text',
          text: block.text,
        });
      } else if (block.type === 'image') {
        if (message.role === 'assistant') continue;
        parts.push({ type: 'input_image', image_url: imageToUrl(block) });
      } else if (block.type === 'tool_use') {
        flush();
        items.push({
          type: 'function_call',
          call_id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.input),
        });
      } else if (block.type === 'tool_result') {
        flush();
        let output = toolResultText(block.content);
        if (block.isError === true) output = `Error: ${output}`;
        items.push({ type: 'function_call_output', call_id: block.toolUseId, output });
      } else if (block.type === 'thinking') {
        if (exposeReasoning && block.signature !== undefined && block.signature.length > 0) {
          flush();
          items.push({
            type: 'reasoning',
            encrypted_content: block.signature,
            summary:
              block.thinking.length > 0 ? [{ type: 'summary_text', text: block.thinking }] : [],
          });
        }
      }
    }
    flush();
  }
  return items;
}

function prepareResponses(
  connection: Connection,
  request: ChatRequest,
  model: string,
  stream: boolean,
): PreparedChatRequest {
  const isCodex = connection.authType === 'chatgpt_oauth';
  const upstreamStream = isCodex || stream;
  const effort = request.reasoningEffort ?? connection.defaultReasoningEffort ?? undefined;
  let instructions: string | undefined;
  if (isCodex) instructions = request.system ?? '';
  else if (request.system !== undefined && request.system.length > 0) instructions = request.system;

  const body: Record<string, unknown> = {
    model,
    stream: isCodex ? true : stream,
    store: false,
    ...(connection.exposeReasoning ? { include: ['reasoning.encrypted_content'] } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    input: responsesInput(request, connection.exposeReasoning),
    ...(request.tools !== undefined && request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            ...(tool.description !== undefined ? { description: tool.description } : {}),
            parameters: tool.inputSchema ?? {},
          })),
        }
      : {}),
    ...(request.toolChoice !== undefined ? { tool_choice: responsesToolChoice(request.toolChoice) } : {}),
    ...(!isCodex && request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.topP !== undefined ? { top_p: request.topP } : {}),
    ...(!isCodex && request.maxTokens !== undefined ? { max_output_tokens: request.maxTokens } : {}),
    ...(effort !== undefined ? { reasoning: { effort } } : {}),
  };
  const headers = copyHeaders(connection);
  setHeader(headers, 'accept', upstreamStream ? 'text/event-stream' : 'application/json');
  return buildPrepared(connection, buildChatUrl(connection, model), headers, body, upstreamStream, model);
}

function mapResponsesStatus(status: unknown, incomplete: unknown): StopReason {
  if (status === 'completed') return 'end_turn';
  if (status === 'incomplete' || status === 'truncated') {
    const reason = isRecord(incomplete) ? incomplete.reason : undefined;
    if (reason === 'content_filter') return 'content_filter';
    if (reason === 'refusal') return 'refusal';
    if (
      reason === undefined ||
      reason === null ||
      reason === 'max_output_tokens' ||
      reason === 'max_tokens' ||
      reason === 'none'
    ) {
      return 'max_tokens';
    }
    return 'end_turn';
  }
  if (status === 'cancelled' || status === 'canceled') return 'end_turn';
  if (status === 'failed') return 'other';
  return 'end_turn';
}

function absorbResponsesUsage(builder: StreamBuilder, usage: Record<string, unknown>): void {
  const input = tokenValue(usage.input_tokens);
  const output = tokenValue(usage.output_tokens);
  const total = tokenValue(usage.total_tokens);
  const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  const promptDetails = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
  const outputDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : undefined;
  const cache =
    tokenValue(usage.cache_read_input_tokens) ??
    (inputDetails ? tokenValue(inputDetails.cached_tokens) : undefined) ??
    (promptDetails ? tokenValue(promptDetails.cached_tokens) : undefined);
  const reasoning = outputDetails ? tokenValue(outputDetails.reasoning_tokens) : undefined;
  builder.setUsage({
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
    ...(cache !== undefined ? { cacheReadInputTokens: cache } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  });
}

function responsesReasoningText(item: Record<string, unknown>): string {
  const summaryParts: string[] = [];
  if (Array.isArray(item.summary)) {
    for (const entry of item.summary) {
      if (isRecord(entry) && typeof entry.text === 'string' && entry.text.length > 0) {
        summaryParts.push(entry.text);
      }
    }
  }
  const summaryText = summaryParts.join('\n');
  if (summaryText.length > 0) return summaryText;
  const contentParts: string[] = [];
  if (Array.isArray(item.content)) {
    for (const entry of item.content) {
      if (
        isRecord(entry) &&
        entry.type === 'reasoning_text' &&
        typeof entry.text === 'string' &&
        entry.text.length > 0
      ) {
        contentParts.push(entry.text);
      }
    }
  }
  return contentParts.join('\n');
}

function addResponsesItem(builder: StreamBuilder, item: Record<string, unknown>, exposeReasoning: boolean): void {
  if (item.type === 'message') {
    if (!Array.isArray(item.content)) return;
    const textParts: string[] = [];
    for (const part of item.content) {
      if (isRecord(part) && part.type === 'output_text' && typeof part.text === 'string') {
        textParts.push(part.text);
      }
    }
    const text = textParts.join('');
    if (text.length > 0) builder.pushTextBlock(text);
  } else if (item.type === 'function_call') {
    const callId =
      nonEmptyStringField(item, 'call_id') ?? nonEmptyStringField(item, 'id') ?? 'call_unknown';
    const name = typeof item.name === 'string' ? item.name : '';
    let rawArgs = '';
    if (typeof item.arguments === 'string') rawArgs = item.arguments;
    else if (item.arguments !== undefined && item.arguments !== null) {
      rawArgs = JSON.stringify(item.arguments);
    }
    const input = parseToolArgs(rawArgs, 'Responses function_call');
    builder.pushToolBlock(callId, name, input);
  } else if (item.type === 'reasoning') {
    if (!exposeReasoning) return;
    const thinking = responsesReasoningText(item);
    const signature = nonEmptyStringField(item, 'encrypted_content');
    if (thinking.length > 0 || signature !== undefined) {
      builder.pushThinkingBlock(thinking, signature);
    }
  }
}

function parseResponsesResponse(
  connection: Connection,
  root: Record<string, unknown>,
  fallbackModel: string,
): ChatResponse {
  if (root.status === 'failed' || (isRecord(root.error) && !Array.isArray(root.output))) {
    throw new ModelConfigError('HTTP_ERROR', extractErrorMessage(root, 'Responses upstream error'));
  }
  if (!Array.isArray(root.output)) {
    throw new ModelConfigError('INVALID_RESPONSE', 'Responses response is missing output');
  }
  const builder = new StreamBuilder(connection, fallbackModel);
  builder.updateIdentity(stringField(root, 'id'), stringField(root, 'model'));
  for (const item of root.output) {
    if (isRecord(item)) addResponsesItem(builder, item, connection.exposeReasoning);
  }
  builder.setStopReason(mapResponsesStatus(root.status, root.incomplete_details));
  if (isRecord(root.usage)) absorbResponsesUsage(builder, root.usage);
  return builder.finishResponse(root);
}

function createResponsesDecoder(connection: Connection, model: string): ChatStreamDecoder {
  const builder = new StreamBuilder(connection, model);
  const expose = connection.exposeReasoning;
  interface Entry {
    kind: 'text' | 'thinking' | 'tool';
    blockIndex: number;
    deltaSeen: boolean;
  }
  const entries = new Map<number, Entry>();
  let ended = false;

  const getTextEntry = (index: number, events: StreamEvent[]): Entry => {
    const existing = entries.get(index);
    if (existing && existing.kind === 'text') return existing;
    builder.ensureStarted(events);
    const entry: Entry = { kind: 'text', blockIndex: builder.addTextBlock(), deltaSeen: false };
    entries.set(index, entry);
    return entry;
  };
  const getThinkingEntry = (index: number, events: StreamEvent[]): Entry => {
    const existing = entries.get(index);
    if (existing && existing.kind === 'thinking') return existing;
    builder.ensureStarted(events);
    const entry: Entry = { kind: 'thinking', blockIndex: builder.addThinkingBlock(), deltaSeen: false };
    entries.set(index, entry);
    return entry;
  };
  const getToolEntry = (
    index: number,
    callId: string,
    name: string,
    events: StreamEvent[],
  ): Entry => {
    const existing = entries.get(index);
    if (existing && existing.kind === 'tool') return existing;
    builder.ensureStarted(events);
    const blockIndex = builder.startTool(callId, name, events);
    const entry: Entry = { kind: 'tool', blockIndex, deltaSeen: false };
    entries.set(index, entry);
    return entry;
  };

  const onFrame = (eventName: string | null, data: string, events: StreamEvent[]): void => {
    if (data.length === 0) return;
    if (data.trim() === '[DONE]') return;
    const parsed = parseJsonText(data, 'Responses stream');
    if (!isRecord(parsed)) {
      throw new ModelConfigError('INVALID_RESPONSE', 'Responses stream frame must be a JSON object');
    }
    const eventType =
      eventName !== null && eventName.length > 0
        ? eventName
        : typeof parsed.type === 'string'
          ? parsed.type
          : '';

    switch (eventType) {
      case 'response.created': {
        const response = isRecord(parsed.response) ? parsed.response : parsed;
        builder.updateIdentity(stringField(response, 'id'), stringField(response, 'model'));
        builder.ensureStarted(events);
        break;
      }
      case 'response.in_progress': {
        const response = isRecord(parsed.response) ? parsed.response : parsed;
        builder.updateIdentity(stringField(response, 'id'), stringField(response, 'model'));
        break;
      }
      case 'response.output_item.added': {
        const index = typeof parsed.output_index === 'number' ? parsed.output_index : 0;
        const item = isRecord(parsed.item) ? parsed.item : {};
        if (item.type === 'message') {
          builder.ensureStarted(events);
          const entry: Entry = { kind: 'text', blockIndex: builder.addTextBlock(), deltaSeen: false };
          entries.set(index, entry);
        } else if (item.type === 'function_call') {
          const callId = nonEmptyStringField(item, 'call_id') ?? nonEmptyStringField(item, 'id') ?? 'call_unknown';
          const name = typeof item.name === 'string' ? item.name : '';
          const entry = getToolEntry(index, callId, name, events);
          if (typeof item.arguments === 'string' && item.arguments.length > 0) {
            builder.appendToolArgs(entry.blockIndex, item.arguments, events);
            entry.deltaSeen = true;
          }
        } else if (item.type === 'reasoning') {
          if (expose) {
            builder.ensureStarted(events);
            const entry: Entry = {
              kind: 'thinking',
              blockIndex: builder.addThinkingBlock(),
              deltaSeen: false,
            };
            entries.set(index, entry);
          }
        }
        break;
      }
      case 'response.output_text.delta':
      case 'response.refusal.delta': {
        const index = typeof parsed.output_index === 'number' ? parsed.output_index : 0;
        const delta = typeof parsed.delta === 'string' ? parsed.delta : '';
        if (delta.length === 0) break;
        const existing = entries.get(index);
        if (existing && existing.kind !== 'text') break;
        const entry = existing ?? getTextEntry(index, events);
        builder.ensureStarted(events);
        builder.appendText(entry.blockIndex, delta, events);
        entry.deltaSeen = true;
        break;
      }
      case 'response.function_call_arguments.delta': {
        const index = typeof parsed.output_index === 'number' ? parsed.output_index : 0;
        const delta = typeof parsed.delta === 'string' ? parsed.delta : '';
        if (delta.length === 0) break;
        const entry = entries.get(index);
        if (!entry || entry.kind !== 'tool') break;
        builder.ensureStarted(events);
        builder.appendToolArgs(entry.blockIndex, delta, events);
        entry.deltaSeen = true;
        break;
      }
      case 'response.function_call_arguments.done': {
        const index = typeof parsed.output_index === 'number' ? parsed.output_index : 0;
        const args = typeof parsed.arguments === 'string' ? parsed.arguments : '';
        const entry = entries.get(index);
        if (!entry || entry.kind !== 'tool' || entry.deltaSeen || args.length === 0) break;
        builder.ensureStarted(events);
        builder.appendToolArgs(entry.blockIndex, args, events);
        entry.deltaSeen = true;
        break;
      }
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta': {
        if (!expose) break;
        const index = typeof parsed.output_index === 'number' ? parsed.output_index : 0;
        const delta = typeof parsed.delta === 'string' ? parsed.delta : '';
        if (delta.length === 0) break;
        const existing = entries.get(index);
        if (existing && existing.kind !== 'thinking') break;
        const entry = existing ?? getThinkingEntry(index, events);
        builder.ensureStarted(events);
        builder.appendThinking(entry.blockIndex, delta, events);
        entry.deltaSeen = true;
        break;
      }
      case 'response.output_item.done': {
        const index = typeof parsed.output_index === 'number' ? parsed.output_index : 0;
        const item = isRecord(parsed.item) ? parsed.item : {};
        if (item.type === 'message') {
          const existing = entries.get(index);
          const entry = existing && existing.kind === 'text' ? existing : getTextEntry(index, events);
          if (!entry.deltaSeen) {
            const textParts: string[] = [];
            if (Array.isArray(item.content)) {
              for (const part of item.content) {
                if (isRecord(part) && part.type === 'output_text' && typeof part.text === 'string') {
                  textParts.push(part.text);
                }
              }
            }
            const text = textParts.join('');
            if (text.length > 0) {
              builder.ensureStarted(events);
              builder.appendText(entry.blockIndex, text, events);
            }
            entry.deltaSeen = true;
          }
        } else if (item.type === 'function_call') {
          const callId = nonEmptyStringField(item, 'call_id') ?? nonEmptyStringField(item, 'id') ?? 'call_unknown';
          const name = typeof item.name === 'string' ? item.name : '';
          const existing = entries.get(index);
          const entry = existing && existing.kind === 'tool' ? existing : getToolEntry(index, callId, name, events);
          if (!entry.deltaSeen) {
            const args = typeof item.arguments === 'string' ? item.arguments : '';
            if (args.length > 0) {
              builder.ensureStarted(events);
              builder.appendToolArgs(entry.blockIndex, args, events);
            }
            entry.deltaSeen = true;
          }
        } else if (item.type === 'reasoning' && expose) {
          const existing = entries.get(index);
          const entry = existing && existing.kind === 'thinking' ? existing : getThinkingEntry(index, events);
          if (!entry.deltaSeen) {
            const thinking = responsesReasoningText(item);
            if (thinking.length > 0) {
              builder.ensureStarted(events);
              builder.appendThinking(entry.blockIndex, thinking, events);
            }
            entry.deltaSeen = true;
          }
          const signature = nonEmptyStringField(item, 'encrypted_content');
          if (signature !== undefined) {
            builder.ensureStarted(events);
            builder.setSignature(entry.blockIndex, signature, events);
          }
        }
        break;
      }
      case 'response.completed':
      case 'response.incomplete': {
        const response = isRecord(parsed.response) ? parsed.response : parsed;
        builder.updateIdentity(stringField(response, 'id'), stringField(response, 'model'));
        if (isRecord(response.usage)) absorbResponsesUsage(builder, response.usage);
        if (!builder.hasContent() && Array.isArray(response.output)) {
          for (const item of response.output) {
            if (isRecord(item)) addResponsesItem(builder, item, expose);
          }
        }
        const status =
          typeof response.status === 'string'
            ? response.status
            : eventType === 'response.incomplete'
              ? 'incomplete'
              : 'completed';
        builder.finishEvents(events, mapResponsesStatus(status, response.incomplete_details));
        ended = true;
        break;
      }
      case 'response.failed':
      case 'error': {
        const source = isRecord(parsed.response) ? parsed.response : parsed;
        throw new ModelConfigError('HTTP_ERROR', extractErrorMessage(source, 'Responses upstream error'));
      }
      default:
        break;
    }
  };

  return makeSseDecoder(onFrame, (events) => {
    if (!ended) {
      builder.finishEvents(events);
      ended = true;
    }
  });
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions
// ---------------------------------------------------------------------------

function isCloudflareHost(url: string): boolean {
  const match = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/.exec(url);
  if (!match) return false;
  let host = (match[1] ?? '').toLowerCase();
  if (!host.startsWith('[')) host = host.split(':')[0] ?? host;
  return host === 'api.cloudflare.com';
}

function collapseChatParts(parts: Record<string, unknown>[]): unknown {
  if (
    parts.length === 1 &&
    parts[0]?.type === 'text' &&
    typeof parts[0].text === 'string'
  ) {
    return parts[0].text;
  }
  return parts;
}

function convertChatMessages(request: ChatRequest, url: string): unknown[] {
  const messages: unknown[] = [];
  if (request.system !== undefined && request.system.length > 0) {
    messages.push({ role: 'system', content: request.system });
  }
  const allowNullContent = !isCloudflareHost(url);
  for (const message of request.messages) {
    if (typeof message.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    const parts: Record<string, unknown>[] = [];
    const toolCalls: Record<string, unknown>[] = [];
    const toolResults: Record<string, unknown>[] = [];
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          parts.push({ type: 'text', text: block.text });
          break;
        case 'image':
          parts.push({ type: 'image_url', image_url: { url: imageToUrl(block) } });
          break;
        case 'tool_use':
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: { name: block.name, arguments: JSON.stringify(block.input) },
          });
          break;
        case 'tool_result':
          toolResults.push({
            role: 'tool',
            tool_call_id: block.toolUseId,
            content: toolResultText(block.content),
          });
          break;
        case 'thinking':
          break;
      }
    }
    if (message.role === 'assistant') {
      const msg: Record<string, unknown> = { role: 'assistant' };
      if (parts.length > 0) msg.content = collapseChatParts(parts);
      else if (toolCalls.length === 0) msg.content = '';
      else msg.content = allowNullContent ? null : '';
      if (toolCalls.length > 0) msg.tool_calls = toolCalls;
      messages.push(msg);
      for (const result of toolResults) messages.push(result);
    } else {
      if (parts.length > 0) {
        messages.push({ role: 'user', content: collapseChatParts(parts) });
      }
      for (const result of toolResults) messages.push(result);
    }
  }
  return messages;
}

function chatToolChoice(choice: ToolChoice): unknown {
  if (typeof choice === 'string') return choice;
  return { type: 'function', function: { name: choice.name } };
}

function prepareChatCompletions(
  connection: Connection,
  request: ChatRequest,
  model: string,
  stream: boolean,
): PreparedChatRequest {
  const url = buildChatUrl(connection, model);
  const effort = request.reasoningEffort ?? connection.defaultReasoningEffort ?? undefined;
  const body: Record<string, unknown> = {
    model,
    messages: convertChatMessages(request, url),
    ...(request.tools !== undefined && request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            type: 'function',
            function: {
              name: tool.name,
              ...(tool.description !== undefined ? { description: tool.description } : {}),
              parameters: tool.inputSchema ?? { type: 'object', properties: {} },
            },
          })),
        }
      : {}),
    ...(request.toolChoice !== undefined ? { tool_choice: chatToolChoice(request.toolChoice) } : {}),
    ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.topP !== undefined ? { top_p: request.topP } : {}),
    ...(request.stop !== undefined ? { stop: [...request.stop] } : {}),
    ...(effort !== undefined ? { reasoning_effort: effort } : {}),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
  const headers = copyHeaders(connection);
  setHeader(headers, 'accept', stream ? 'text/event-stream' : 'application/json');
  return buildPrepared(connection, url, headers, body, stream, model);
}

function chatStopReason(value: unknown): StopReason {
  switch (value) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    case 'stop':
      return 'end_turn';
    default:
      return 'end_turn';
  }
}

function chatUsageUpdate(usage: Record<string, unknown>): {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadInputTokens?: number;
  reasoningTokens?: number;
} {
  const input = tokenValue(usage.prompt_tokens);
  const output = tokenValue(usage.completion_tokens);
  const total = tokenValue(usage.total_tokens);
  const promptDetails = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
  const completionDetails = isRecord(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : undefined;
  const cache = promptDetails ? tokenValue(promptDetails.cached_tokens) : undefined;
  const reasoning = completionDetails ? tokenValue(completionDetails.reasoning_tokens) : undefined;
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
    ...(cache !== undefined ? { cacheReadInputTokens: cache } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

function absorbChatUsage(builder: StreamBuilder, usage: Record<string, unknown>, skipZeroOverNonZero: boolean): void {
  const update = chatUsageUpdate(usage);
  if (skipZeroOverNonZero) {
    const existing = builder.getUsage();
    const allZero =
      (update.inputTokens ?? 0) === 0 &&
      (update.outputTokens ?? 0) === 0 &&
      (update.totalTokens ?? 0) === 0 &&
      (update.cacheReadInputTokens ?? 0) === 0 &&
      (update.reasoningTokens ?? 0) === 0;
    const hasExisting =
      (existing.inputTokens ?? 0) > 0 ||
      (existing.outputTokens ?? 0) > 0 ||
      (existing.totalTokens ?? 0) > 0;
    if (allZero && hasExisting) return;
  }
  builder.setUsage(update);
}

function parseChatCompletionsResponse(
  connection: Connection,
  root: Record<string, unknown>,
  fallbackModel: string,
): ChatResponse {
  if (root.error !== undefined && root.error !== null) {
    throw new ModelConfigError('HTTP_ERROR', extractErrorMessage(root, 'Chat upstream error'));
  }
  if (!Array.isArray(root.choices) || root.choices.length === 0) {
    throw new ModelConfigError('INVALID_RESPONSE', 'Chat response is missing choices');
  }
  const choice = root.choices[0];
  if (!isRecord(choice) || !isRecord(choice.message)) {
    throw new ModelConfigError('INVALID_RESPONSE', 'Chat response is missing message');
  }
  const message = choice.message;
  const builder = new StreamBuilder(connection, fallbackModel);
  builder.updateIdentity(stringField(root, 'id'), stringField(root, 'model'));
  if (connection.exposeReasoning && typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
    builder.pushThinkingBlock(message.reasoning_content);
  }
  if (typeof message.content === 'string') {
    if (message.content.length > 0) builder.pushTextBlock(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (isRecord(part) && typeof part.text === 'string' && part.text.length > 0) {
        builder.pushTextBlock(part.text);
      }
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (let index = 0; index < message.tool_calls.length; index += 1) {
      const toolCall = message.tool_calls[index];
      if (!isRecord(toolCall)) {
        throw new ModelConfigError('INVALID_RESPONSE', 'Chat response tool_call must be an object');
      }
      const id =
        typeof toolCall.id === 'string' && toolCall.id.length > 0 ? toolCall.id : `call_${index}`;
      const fn = isRecord(toolCall.function) ? toolCall.function : {};
      const name = typeof fn.name === 'string' ? fn.name : '';
      const rawArgs =
        typeof fn.arguments === 'string'
          ? fn.arguments
          : fn.arguments !== undefined && fn.arguments !== null
            ? JSON.stringify(fn.arguments)
            : '';
      const input = parseToolArgs(rawArgs, 'Chat completions tool call');
      builder.pushToolBlock(id, name, input);
    }
  }
  builder.setStopReason(chatStopReason(choice.finish_reason));
  if (isRecord(root.usage)) absorbChatUsage(builder, root.usage, false);
  return builder.finishResponse(root);
}

function createChatCompletionsDecoder(connection: Connection, model: string): ChatStreamDecoder {
  const builder = new StreamBuilder(connection, model);
  interface ToolEntry {
    id: string;
    name: string;
    blockIndex: number | null;
    pendingArgs: string;
  }
  const entries = new Map<string, ToolEntry>();
  let autoSeq = 0;
  let finishReason: string | null = null;
  let stopped = false;

  const finishNow = (events: StreamEvent[], complete: boolean): void => {
    if (stopped) return;
    stopped = true;
    if (!complete && finishReason === null) {
      throw new ModelConfigError(
        'INVALID_RESPONSE',
        'Chat stream ended before completion (no finish_reason or [DONE] marker was received)',
      );
    }
    for (const [key, entry] of entries) {
      if (entry.blockIndex === null) {
        if (entry.pendingArgs.length > 0 || entry.name.length > 0) {
          const id = entry.id.length > 0 ? entry.id : `call_${builder.toolBlockCount}`;
          entry.id = id;
          const blockIndex = builder.startTool(id, entry.name, events);
          entry.blockIndex = blockIndex;
          if (entry.pendingArgs.length > 0) {
            builder.appendToolArgs(blockIndex, entry.pendingArgs, events);
            entry.pendingArgs = '';
          }
          entries.set(key, entry);
        }
      }
    }
    builder.finishEvents(events, chatStopReason(finishReason));
  };

  const onFrame = (_eventName: string | null, data: string, events: StreamEvent[]): void => {
    if (data.length === 0) return;
    if (data.trim() === '[DONE]') {
      finishNow(events, true);
      return;
    }
    const parsed = parseJsonText(data, 'Chat stream');
    if (!isRecord(parsed)) {
      throw new ModelConfigError('INVALID_RESPONSE', 'Chat stream frame must be a JSON object');
    }
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    if (
      parsed.error !== undefined &&
      parsed.error !== null &&
      choices.length === 0
    ) {
      throw new ModelConfigError('HTTP_ERROR', extractErrorMessage(parsed, 'Chat upstream error'));
    }
    builder.updateIdentity(stringField(parsed, 'id'), stringField(parsed, 'model'));
    if (isRecord(parsed.usage)) absorbChatUsage(builder, parsed.usage, true);
    if (choices.length === 0) return;
    const choice = choices[0];
    if (!isRecord(choice)) return;
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      finishReason = choice.finish_reason;
    }
    const delta = isRecord(choice.delta) ? choice.delta : undefined;
    if (!delta) return;
    builder.ensureStarted(events);
    if (
      connection.exposeReasoning &&
      typeof delta.reasoning_content === 'string' &&
      delta.reasoning_content.length > 0
    ) {
      builder.appendThinkingTail(delta.reasoning_content, events);
    }
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      builder.appendTextTail(delta.content, events);
    } else if (Array.isArray(delta.content)) {
      for (const part of delta.content) {
        if (isRecord(part) && typeof part.text === 'string' && part.text.length > 0) {
          builder.appendTextTail(part.text, events);
        }
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const rawToolCall of delta.tool_calls) {
        if (!isRecord(rawToolCall)) continue;
        const indexValue = typeof rawToolCall.index === 'number' ? rawToolCall.index : null;
        const idFragment = typeof rawToolCall.id === 'string' ? rawToolCall.id : '';
        const fn = isRecord(rawToolCall.function) ? rawToolCall.function : {};
        const nameFragment = typeof fn.name === 'string' ? fn.name : '';
        const argsFragment =
          typeof fn.arguments === 'string'
            ? fn.arguments
            : fn.arguments !== undefined && fn.arguments !== null
              ? JSON.stringify(fn.arguments)
              : '';
        let key: string | null = null;
        if (indexValue !== null) {
          key = `i:${indexValue}`;
        } else if (idFragment.length > 0) {
          for (const [existingKey, existingEntry] of entries) {
            if (existingEntry.id === idFragment) {
              key = existingKey;
              break;
            }
          }
          if (key === null) key = `id:${idFragment}`;
        } else if (entries.size > 0) {
          const keys = Array.from(entries.keys());
          key = keys[keys.length - 1] ?? `auto:${autoSeq}`;
        } else {
          key = `auto:${autoSeq}`;
          autoSeq += 1;
        }
        let entry = entries.get(key);
        if (!entry) {
          entry = { id: '', name: '', blockIndex: null, pendingArgs: '' };
          entries.set(key, entry);
        }
        if (idFragment.length > 0) entry.id = idFragment;
        if (nameFragment.length > 0) entry.name = nameFragment;
        if (entry.blockIndex === null) {
          if (argsFragment.length > 0) entry.pendingArgs += argsFragment;
          if (entry.id.length > 0) {
            const blockIndex = builder.startTool(entry.id, entry.name, events);
            entry.blockIndex = blockIndex;
            if (entry.pendingArgs.length > 0) {
              builder.appendToolArgs(blockIndex, entry.pendingArgs, events);
              entry.pendingArgs = '';
            }
          }
        } else if (argsFragment.length > 0) {
          builder.appendToolArgs(entry.blockIndex, argsFragment, events);
        }
      }
    }
  };

  return makeSseDecoder(onFrame, (events) => {
    finishNow(events, false);
  });
}

// ---------------------------------------------------------------------------
// Gemini generateContent
// ---------------------------------------------------------------------------

const GEMINI_DROPPED_SCHEMA_KEYS = new Set([
  '$schema',
  '$id',
  '$ref',
  '$defs',
  'definitions',
  'additionalProperties',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
  'dependentSchemas',
  'dependentRequired',
  'if',
  'then',
  'else',
  'not',
  'allOf',
  'prefixItems',
  'contains',
  'patternProperties',
  'readOnly',
  'writeOnly',
]);

function sanitizeGeminiSchema(schema: unknown): unknown {
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  const hasMinimum = Object.prototype.hasOwnProperty.call(schema, 'minimum');
  const hasMaximum = Object.prototype.hasOwnProperty.call(schema, 'maximum');
  for (const [key, value] of Object.entries(schema)) {
    if (GEMINI_DROPPED_SCHEMA_KEYS.has(key)) continue;
    if (key === 'exclusiveMinimum') {
      if (typeof value === 'number' && Number.isFinite(value) && !hasMinimum) {
        out.minimum = Number.isInteger(value) ? value + 1 : value;
      }
      continue;
    }
    if (key === 'exclusiveMaximum') {
      if (typeof value === 'number' && Number.isFinite(value) && !hasMaximum) {
        out.maximum = Number.isInteger(value) ? value - 1 : value;
      }
      continue;
    }
    if (key === 'const') {
      out.enum = [value];
      continue;
    }
    if (key === 'oneOf') {
      if (Array.isArray(value)) out.anyOf = value.map((item) => sanitizeGeminiSchema(item));
      continue;
    }
    if (key === 'properties' && isRecord(value)) {
      const properties: Record<string, unknown> = {};
      for (const [propertyName, propertySchema] of Object.entries(value)) {
        properties[propertyName] = sanitizeGeminiSchema(propertySchema);
      }
      out.properties = properties;
      continue;
    }
    if (key === 'items') {
      out.items = Array.isArray(value)
        ? value.map((item) => sanitizeGeminiSchema(item))
        : sanitizeGeminiSchema(value);
      continue;
    }
    if (key === 'anyOf' && Array.isArray(value)) {
      out.anyOf = value.map((item) => sanitizeGeminiSchema(item));
      continue;
    }
    out[key] = value;
  }
  return out;
}

function convertGeminiContents(request: ChatRequest, connection: Connection): unknown[] {
  const contents: unknown[] = [];
  const toolNames = new Map<string, string>();
  for (const message of request.messages) {
    const role = message.role === 'assistant' ? 'model' : 'user';
    if (typeof message.content === 'string') {
      if (message.content.length > 0) {
        contents.push({ role, parts: [{ text: message.content }] });
      }
      continue;
    }
    const parts: Record<string, unknown>[] = [];
    for (const block of message.content) {
      switch (block.type) {
        case 'text':
          if (block.text.length > 0) parts.push({ text: block.text });
          break;
        case 'image':
          if (block.data !== undefined) {
            parts.push({
              inlineData: { mimeType: block.mediaType ?? 'image/png', data: block.data },
            });
          }
          // URL-only images cannot be sent as inlineData and are skipped.
          break;
        case 'tool_use':
          parts.push({ functionCall: { name: block.name, args: block.input } });
          toolNames.set(block.id, block.name);
          break;
        case 'tool_result': {
          const name = toolNames.get(block.toolUseId) ?? block.toolUseId;
          parts.push({
            functionResponse: { name, response: { result: toolResultText(block.content) } },
          });
          break;
        }
        case 'thinking':
          if (
            connection.exposeReasoning &&
            block.signature !== undefined &&
            block.signature.length > 0
          ) {
            parts.push({ thoughtSignature: block.signature });
          }
          break;
      }
    }
    if (parts.length > 0) contents.push({ role, parts });
  }
  return contents;
}

function geminiFunctionCallingConfig(choice: ToolChoice): Record<string, unknown> {
  if (choice === 'auto') return { mode: 'AUTO' };
  if (choice === 'none') return { mode: 'NONE' };
  if (choice === 'required') return { mode: 'ANY' };
  return { mode: 'ANY', allowedFunctionNames: [choice.name] };
}

function prepareGemini(
  connection: Connection,
  request: ChatRequest,
  model: string,
  _stream: boolean,
): PreparedChatRequest {
  const contents = convertGeminiContents(request, connection);
  const generationConfig: Record<string, unknown> = {};
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
  if (request.topP !== undefined) generationConfig.topP = request.topP;
  if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;
  if (request.stop !== undefined) generationConfig.stopSequences = [...request.stop];
  const effort = request.reasoningEffort ?? connection.defaultReasoningEffort ?? undefined;
  const thinkingConfig: Record<string, unknown> = {};
  if (effort !== undefined) thinkingConfig.thinkingBudget = effortToBudget(effort);
  if (connection.exposeReasoning) thinkingConfig.includeThoughts = true;
  if (Object.keys(thinkingConfig).length > 0) generationConfig.thinkingConfig = thinkingConfig;

  const body: Record<string, unknown> = {
    ...(request.system !== undefined && request.system.length > 0
      ? { systemInstruction: { parts: [{ text: request.system }] } }
      : {}),
    contents,
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    ...(request.tools !== undefined && request.tools.length > 0
      ? {
          tools: [
            {
              functionDeclarations: request.tools.map((tool) => ({
                name: tool.name,
                description: tool.description ?? '',
                parameters: sanitizeGeminiSchema(tool.inputSchema ?? { type: 'object' }),
              })),
            },
          ],
        }
      : {}),
    ...(request.toolChoice !== undefined
      ? { toolConfig: { functionCallingConfig: geminiFunctionCallingConfig(request.toolChoice) } }
      : {}),
  };
  const headers = copyHeaders(connection);
  setHeader(headers, 'accept', 'text/event-stream');
  const url = appendAltSse(buildChatUrl(connection, model));
  return buildPrepared(connection, url, headers, body, true, model);
}

function geminiStopReason(finishReason: string | null | undefined, blockReason: string | null | undefined): StopReason {
  if (blockReason !== undefined && blockReason !== null && blockReason.length > 0) return 'content_filter';
  switch (finishReason) {
    case undefined:
    case null:
    case '':
    case 'FINISH_REASON_UNSPECIFIED':
      return 'end_turn';
    case 'STOP':
      return 'end_turn';
    case 'MAX_TOKENS':
      return 'max_tokens';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content_filter';
    default:
      return 'end_turn';
  }
}

function absorbGeminiUsage(builder: StreamBuilder, usage: Record<string, unknown>): void {
  const input = tokenValue(usage.promptTokenCount);
  const output = tokenValue(usage.candidatesTokenCount);
  const total = tokenValue(usage.totalTokenCount);
  const cache = tokenValue(usage.cachedContentTokenCount);
  const reasoning = tokenValue(usage.thoughtsTokenCount);
  builder.setUsage({
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(total !== undefined ? { totalTokens: total } : {}),
    ...(cache !== undefined ? { cacheReadInputTokens: cache } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  });
}

function processGeminiParts(
  builder: StreamBuilder,
  parts: unknown[],
  expose: boolean,
  events: StreamEvent[] | null,
): void {
  for (const rawPart of parts) {
    if (!isRecord(rawPart)) continue;
    const isThought = rawPart.thought === true;
    if (isThought && typeof rawPart.text === 'string' && rawPart.text.length > 0) {
      if (expose) {
        if (events) {
          builder.ensureStarted(events);
          builder.appendThinkingTail(rawPart.text, events);
        } else {
          builder.pushThinkingBlock(rawPart.text);
        }
      }
    }
    const signature = nonEmptyStringField(rawPart, 'thoughtSignature');
    if (signature !== undefined && expose) {
      if (events) {
        builder.ensureStarted(events);
        builder.setSignatureTail(signature, events);
      } else {
        builder.applySignatureTail(signature);
      }
    }
    if (!isThought && typeof rawPart.text === 'string' && rawPart.text.length > 0) {
      if (events) {
        builder.ensureStarted(events);
        builder.appendTextTail(rawPart.text, events);
      } else {
        builder.pushTextBlock(rawPart.text);
      }
    }
    if (isRecord(rawPart.functionCall)) {
      const fc = rawPart.functionCall;
      const name = typeof fc.name === 'string' ? fc.name : '';
      const args = isRecord(fc.args) ? fc.args : {};
      const ordinal = builder.toolBlockCount;
      const id = typeof fc.id === 'string' && fc.id.length > 0 ? fc.id : `call_${ordinal}`;
      if (events) {
        builder.ensureStarted(events);
        const blockIndex = builder.startTool(id, name, events);
        if (Object.keys(args).length > 0) {
          builder.appendToolArgs(blockIndex, JSON.stringify(args), events);
        }
      } else {
        builder.pushToolBlock(id, name, args);
      }
    }
  }
}

function parseGeminiResponse(
  connection: Connection,
  root: Record<string, unknown>,
  fallbackModel: string,
): ChatResponse {
  if (root.error !== undefined && root.error !== null) {
    throw new ModelConfigError('HTTP_ERROR', extractErrorMessage(root, 'Gemini upstream error'));
  }
  if (root.candidates !== undefined && !Array.isArray(root.candidates)) {
    throw new ModelConfigError('INVALID_RESPONSE', 'Gemini response candidates must be an array');
  }
  const builder = new StreamBuilder(connection, fallbackModel);
  builder.updateIdentity(
    stringField(root, 'responseId'),
    stringField(root, 'modelVersion'),
  );
  let finishReason: string | undefined;
  if (Array.isArray(root.candidates) && root.candidates.length > 0) {
    const candidate = root.candidates[0];
    if (isRecord(candidate)) {
      if (
        isRecord(candidate.content) &&
        Array.isArray(candidate.content.parts)
      ) {
        processGeminiParts(builder, candidate.content.parts, connection.exposeReasoning, null);
      }
      if (typeof candidate.finishReason === 'string' && candidate.finishReason.length > 0) {
        finishReason = candidate.finishReason;
      }
    }
  }
  let blockReason: string | undefined;
  if (isRecord(root.promptFeedback)) {
    blockReason = nonEmptyStringField(root.promptFeedback, 'blockReason');
  }
  if (isRecord(root.usageMetadata)) absorbGeminiUsage(builder, root.usageMetadata);
  builder.setStopReason(geminiStopReason(finishReason, blockReason));
  return builder.finishResponse(root);
}

function createGeminiDecoder(connection: Connection, model: string): ChatStreamDecoder {
  const builder = new StreamBuilder(connection, model);
  let finishReason: string | undefined;
  let blockReason: string | undefined;
  let ended = false;

  const onFrame = (_eventName: string | null, data: string, events: StreamEvent[]): void => {
    if (data.length === 0 || data.trim() === '[DONE]') return;
    const parsed = parseJsonText(data, 'Gemini stream');
    if (!isRecord(parsed)) {
      throw new ModelConfigError('INVALID_RESPONSE', 'Gemini stream frame must be a JSON object');
    }
    if (parsed.error !== undefined && parsed.error !== null) {
      throw new ModelConfigError('HTTP_ERROR', extractErrorMessage(parsed, 'Gemini upstream error'));
    }
    builder.updateIdentity(stringField(parsed, 'responseId'), stringField(parsed, 'modelVersion'));
    builder.ensureStarted(events);
    if (Array.isArray(parsed.candidates) && parsed.candidates.length > 0) {
      const candidate = parsed.candidates[0];
      if (isRecord(candidate)) {
        if (isRecord(candidate.content) && Array.isArray(candidate.content.parts)) {
          processGeminiParts(builder, candidate.content.parts, connection.exposeReasoning, events);
        }
        if (
          typeof candidate.finishReason === 'string' &&
          candidate.finishReason.length > 0 &&
          candidate.finishReason !== 'FINISH_REASON_UNSPECIFIED'
        ) {
          finishReason = candidate.finishReason;
        }
      }
    }
    if (isRecord(parsed.promptFeedback)) {
      const reason = nonEmptyStringField(parsed.promptFeedback, 'blockReason');
      if (reason !== undefined) blockReason = reason;
    }
    if (isRecord(parsed.usageMetadata)) absorbGeminiUsage(builder, parsed.usageMetadata);
  };

  return makeSseDecoder(onFrame, (events) => {
    if (!ended) {
      builder.finishEvents(events, geminiStopReason(finishReason, blockReason));
      ended = true;
    }
  });
}

// ---------------------------------------------------------------------------
// Gemini Interactions
// ---------------------------------------------------------------------------

function interactionsThinkingLevel(effort: ReasoningEffort): 'low' | 'medium' | 'high' {
  if (effort === 'minimal' || effort === 'low') return 'low';
  if (effort === 'medium') return 'medium';
  return 'high';
}

function convertInteractionsInput(request: ChatRequest): unknown[] {
  const steps: unknown[] = [];
  const toolNames = new Map<string, string>();
  for (const message of request.messages) {
    if (typeof message.content === 'string') {
      if (message.content.length > 0) {
        steps.push({
          type: message.role === 'assistant' ? 'model_output' : 'user_input',
          content: [{ type: 'text', text: message.content }],
        });
      }
      continue;
    }
    if (message.role === 'assistant') {
      let parts: { type: 'text'; text: string }[] = [];
      const flush = (): void => {
        if (parts.length > 0) {
          steps.push({ type: 'model_output', content: parts });
          parts = [];
        }
      };
      for (const block of message.content) {
        if (block.type === 'text') {
          if (block.text.length > 0) parts.push({ type: 'text', text: block.text });
        } else if (block.type === 'thinking') {
          if (block.signature !== undefined && block.signature.length > 0) {
            flush();
            steps.push({ type: 'thought', signature: block.signature });
          }
        } else if (block.type === 'tool_use') {
          flush();
          const step: Record<string, unknown> = {
            type: 'function_call',
            name: block.name,
            arguments: block.input,
          };
          if (block.id.length > 0) step.id = block.id;
          steps.push(step);
          toolNames.set(block.id, block.name);
        }
      }
      flush();
    } else {
      let parts: { type: 'text'; text: string }[] = [];
      const flush = (): void => {
        if (parts.length > 0) {
          steps.push({ type: 'user_input', content: parts });
          parts = [];
        }
      };
      for (const block of message.content) {
        if (block.type === 'text') {
          if (block.text.length > 0) parts.push({ type: 'text', text: block.text });
        } else if (block.type === 'tool_result') {
          flush();
          const callId = block.toolUseId;
          const name = toolNames.get(callId) ?? callId;
          const step: Record<string, unknown> = {
            type: 'function_result',
            name,
            result: toolResultTextBlocks(block.content),
          };
          if (callId.length > 0) step.call_id = callId;
          steps.push(step);
        }
      }
      flush();
    }
  }
  return steps;
}

function prepareInteractions(
  connection: Connection,
  request: ChatRequest,
  model: string,
  _stream: boolean,
): PreparedChatRequest {
  const input = convertInteractionsInput(request);
  const generationConfig: Record<string, unknown> = {};
  if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
  if (request.topP !== undefined) generationConfig.top_p = request.topP;
  if (request.maxTokens !== undefined) generationConfig.max_output_tokens = request.maxTokens;
  const effort = request.reasoningEffort ?? connection.defaultReasoningEffort ?? undefined;
  if (effort !== undefined) generationConfig.thinking_level = interactionsThinkingLevel(effort);

  const body: Record<string, unknown> = {
    model,
    stream: true,
    store: false,
    ...(request.system !== undefined && request.system.length > 0
      ? { system_instruction: request.system }
      : {}),
    input,
    ...(request.tools !== undefined && request.tools.length > 0
      ? {
          tools: request.tools.map((tool) => ({
            type: 'function',
            name: tool.name,
            description: tool.description ?? '',
            parameters: sanitizeGeminiSchema(tool.inputSchema ?? { type: 'object' }),
          })),
        }
      : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
  };
  const headers = copyHeaders(connection);
  setHeader(headers, 'accept', 'text/event-stream');
  const url = appendAltSse(buildChatUrl(connection, model));
  return buildPrepared(connection, url, headers, body, true, model);
}

function extractInteractionsStepText(step: Record<string, unknown>): string {
  if (typeof step.content === 'string') return step.content;
  if (Array.isArray(step.content)) {
    const texts: string[] = [];
    for (const part of step.content) {
      if (isRecord(part) && typeof part.text === 'string') texts.push(part.text);
    }
    return texts.join('');
  }
  if (typeof step.text === 'string') return step.text;
  return '';
}

function absorbInteractionsUsage(builder: StreamBuilder, usage: Record<string, unknown>): void {
  const input = tokenValue(usage.total_input_tokens);
  const output = tokenValue(usage.total_output_tokens);
  const cache = tokenValue(usage.total_cached_tokens);
  const reasoning = tokenValue(usage.total_thought_tokens);
  builder.setUsage({
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cache !== undefined ? { cacheReadInputTokens: cache } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  });
}

function interactionsBaseStop(status: string | undefined, sawTool: boolean): StopReason {
  if (sawTool || status === 'requires_action') return 'tool_use';
  if (status === 'incomplete' || status === 'budget_exceeded') return 'max_tokens';
  return 'end_turn';
}

function parseInteractionsResponse(
  connection: Connection,
  root: Record<string, unknown>,
  fallbackModel: string,
): ChatResponse {
  if (root.error !== undefined && root.error !== null) {
    throw new ModelConfigError('HTTP_ERROR', extractErrorMessage(root, 'Interactions upstream error'));
  }
  const container = isRecord(root.interaction) ? root.interaction : root;
  const builder = new StreamBuilder(connection, fallbackModel);
  builder.updateIdentity(stringField(container, 'id'), stringField(container, 'model'));
  const steps = Array.isArray(container.steps)
    ? container.steps
    : Array.isArray(root.steps)
      ? root.steps
      : undefined;
  if (steps === undefined) {
    throw new ModelConfigError('INVALID_RESPONSE', 'Interactions response is missing steps');
  }
  let sawTool = false;
  for (const rawStep of steps) {
    if (!isRecord(rawStep)) continue;
    if (rawStep.type === 'thought') {
      if (!connection.exposeReasoning) continue;
      const text = extractInteractionsStepText(rawStep);
      const signature = nonEmptyStringField(rawStep, 'signature');
      if (text.length > 0 || signature !== undefined) builder.pushThinkingBlock(text, signature);
    } else if (rawStep.type === 'model_output') {
      const text = extractInteractionsStepText(rawStep);
      if (text.length > 0) builder.pushTextBlock(text);
    } else if (rawStep.type === 'function_call') {
      sawTool = true;
      const name = typeof rawStep.name === 'string' ? rawStep.name : '';
      let args: Record<string, unknown> = {};
      if (isRecord(rawStep.arguments)) args = rawStep.arguments;
      else if (typeof rawStep.arguments === 'string') {
        args = parseToolArgs(rawStep.arguments, 'Interactions function_call');
      }
      const ordinal = builder.toolBlockCount;
      const id = nonEmptyStringField(rawStep, 'id') ?? `call_${ordinal}`;
      builder.pushToolBlock(id, name, args);
    }
  }
  const usage = isRecord(container.usage)
    ? container.usage
    : isRecord(root.usage)
      ? root.usage
      : undefined;
  if (usage) absorbInteractionsUsage(builder, usage);
  const status = typeof container.status === 'string' ? container.status : undefined;
  builder.setStopReason(interactionsBaseStop(status, sawTool));
  return builder.finishResponse(root);
}

function createInteractionsDecoder(connection: Connection, model: string): ChatStreamDecoder {
  const builder = new StreamBuilder(connection, model);
  const expose = connection.exposeReasoning;
  interface StepEntry {
    kind: 'thinking' | 'text' | 'tool' | 'hidden';
    blockIndex: number;
    argsSeen: boolean;
  }
  const stepBlocks = new Map<number, StepEntry>();
  let sawTool = false;
  let stopped = false;

  const onFrame = (eventName: string | null, data: string, events: StreamEvent[]): void => {
    if (data.length === 0 || data.trim() === '[DONE]') return;
    const parsed = parseJsonText(data, 'Interactions stream');
    if (!isRecord(parsed)) {
      throw new ModelConfigError('INVALID_RESPONSE', 'Interactions stream frame must be a JSON object');
    }
    const eventType =
      typeof parsed.event_type === 'string' && parsed.event_type.length > 0
        ? parsed.event_type
        : eventName ?? '';

    if (
      eventType === 'error' ||
      eventType === 'interaction.failed' ||
      (parsed.error !== undefined && parsed.error !== null)
    ) {
      const source = isRecord(parsed.interaction) ? parsed.interaction : parsed;
      throw new ModelConfigError('HTTP_ERROR', extractErrorMessage(source, 'Interactions upstream error'));
    }

    switch (eventType) {
      case 'interaction.created': {
        const interaction = isRecord(parsed.interaction) ? parsed.interaction : parsed;
        builder.updateIdentity(stringField(interaction, 'id'), stringField(interaction, 'model'));
        builder.ensureStarted(events);
        break;
      }
      case 'step.start': {
        builder.ensureStarted(events);
        const index = typeof parsed.index === 'number' ? parsed.index : 0;
        const step = isRecord(parsed.step) ? parsed.step : {};
        const stepType = typeof step.type === 'string' ? step.type : '';
        if (stepType === 'thought') {
          if (expose) {
            const blockIndex = builder.addThinkingBlock();
            stepBlocks.set(index, { kind: 'thinking', blockIndex, argsSeen: false });
          } else {
            stepBlocks.set(index, { kind: 'hidden', blockIndex: -1, argsSeen: false });
          }
        } else if (stepType === 'function_call') {
          sawTool = true;
          const name = typeof step.name === 'string' ? step.name : '';
          const ordinal = builder.toolBlockCount;
          const id = nonEmptyStringField(step, 'id') ?? `call_${ordinal}`;
          if (expose) {
            const signature = nonEmptyStringField(step, 'signature');
            if (signature !== undefined) {
              const thinkingBlock = builder.addThinkingBlock();
              builder.setSignature(thinkingBlock, signature, events);
            }
          }
          const blockIndex = builder.startTool(id, name, events);
          const entry: StepEntry = { kind: 'tool', blockIndex, argsSeen: false };
          stepBlocks.set(index, entry);
          if (step.arguments !== undefined && step.arguments !== null) {
            const argsText =
              typeof step.arguments === 'string'
                ? step.arguments
                : JSON.stringify(step.arguments);
            if (argsText.length > 0 && argsText !== '{}' && argsText !== 'null') {
              builder.appendToolArgs(blockIndex, argsText, events);
              entry.argsSeen = true;
            }
          }
        } else {
          const blockIndex = builder.addTextBlock();
          stepBlocks.set(index, { kind: 'text', blockIndex, argsSeen: false });
        }
        break;
      }
      case 'step.delta': {
        const index = typeof parsed.index === 'number' ? parsed.index : 0;
        const delta = isRecord(parsed.delta) ? parsed.delta : {};
        const deltaType = typeof delta.type === 'string' ? delta.type : '';
        let entry = stepBlocks.get(index);
        if (deltaType === 'text') {
          const text = typeof delta.text === 'string' ? delta.text : '';
          if (text.length === 0) break;
          if (!entry) {
            builder.ensureStarted(events);
            const blockIndex = builder.addTextBlock();
            entry = { kind: 'text', blockIndex, argsSeen: false };
            stepBlocks.set(index, entry);
          }
          if (entry.kind === 'hidden') break;
          if (entry.kind === 'thinking') {
            builder.ensureStarted(events);
            builder.appendThinking(entry.blockIndex, text, events);
          } else if (entry.kind === 'text') {
            builder.ensureStarted(events);
            builder.appendText(entry.blockIndex, text, events);
          }
        } else if (deltaType === 'thought_signature') {
          const signature = typeof delta.signature === 'string' ? delta.signature : '';
          if (signature.length === 0 || !expose) break;
          if (!entry) {
            builder.ensureStarted(events);
            const blockIndex = builder.addThinkingBlock();
            entry = { kind: 'thinking', blockIndex, argsSeen: false };
            stepBlocks.set(index, entry);
          }
          if (entry.kind === 'thinking') {
            builder.ensureStarted(events);
            builder.setSignature(entry.blockIndex, signature, events);
          }
        } else if (deltaType === 'arguments' || deltaType === 'arguments_delta') {
          if (!entry || entry.kind !== 'tool') break;
          const chunk =
            typeof delta.arguments === 'string'
              ? delta.arguments
              : typeof delta.partial_json === 'string'
                ? delta.partial_json
                : '';
          if (chunk.length === 0) break;
          builder.ensureStarted(events);
          builder.appendToolArgs(entry.blockIndex, chunk, events);
          entry.argsSeen = true;
        }
        break;
      }
      case 'step.stop':
        if (isRecord(parsed.usage)) absorbInteractionsUsage(builder, parsed.usage);
        break;
      case 'interaction.completed': {
        const interaction = isRecord(parsed.interaction) ? parsed.interaction : parsed;
        builder.updateIdentity(stringField(interaction, 'id'), stringField(interaction, 'model'));
        if (isRecord(interaction.usage)) absorbInteractionsUsage(builder, interaction.usage);
        else if (isRecord(parsed.usage)) absorbInteractionsUsage(builder, parsed.usage);
        const status = typeof interaction.status === 'string' ? interaction.status : 'completed';
        builder.finishEvents(events, interactionsBaseStop(status, sawTool));
        stopped = true;
        break;
      }
      default:
        break;
    }
  };

  return makeSseDecoder(onFrame, (events) => {
    if (!stopped) {
      builder.finishEvents(events, interactionsBaseStop(undefined, sawTool));
      stopped = true;
    }
  });
}

// ---------------------------------------------------------------------------
// Kiro / AWS CodeWhisperer
// ---------------------------------------------------------------------------

function normalizeKiroModel(model: string): string {
  const lower = model.toLowerCase();
  if (lower.includes('opus')) return 'claude-opus-4.5';
  if (lower.includes('haiku')) return 'claude-haiku-4.5';
  if (lower.includes('3-7-sonnet') || lower.includes('3.7-sonnet')) return 'claude-3-7-sonnet';
  if (lower.includes('sonnet-4-5') || lower.includes('sonnet-4.5')) return 'claude-sonnet-4.5';
  if (lower.includes('sonnet-4')) return 'claude-sonnet-4';
  return model;
}

const UTF8_ENCODER = new TextEncoder();
const FNV_MASK = (1n << 64n) - 1n;
const FNV_PRIME = 0x100000001b3n;
const FNV_OFFSET_A = 0xcbf29ce484222325n;
const FNV_OFFSET_B = 0x84222325cbf29ce4n;

function fnv1a64(bytes: Uint8Array, offset: bigint): bigint {
  let hash = offset & FNV_MASK;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= BigInt(bytes[i] as number);
    hash = (hash * FNV_PRIME) & FNV_MASK;
  }
  return hash;
}

function fnvUuid(text: string): string {
  const bytes = UTF8_ENCODER.encode(text);
  const a = fnv1a64(bytes, FNV_OFFSET_A).toString(16).padStart(16, '0');
  const b = fnv1a64(bytes, FNV_OFFSET_B).toString(16).padStart(16, '0');
  return `${a.slice(0, 8)}-${a.slice(8, 12)}-${a.slice(12, 16)}-${b.slice(0, 4)}-${b.slice(4, 16)}`;
}

function kiroLastUserText(message: ChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  const texts: string[] = [];
  for (const block of message.content) {
    if (block.type === 'text') texts.push(block.text);
  }
  return texts.join('\n');
}

function kiroSplitContent(content: string | readonly ContentBlock[]): {
  text: string;
  toolUses: unknown[];
  toolResults: unknown[];
} {
  if (typeof content === 'string') return { text: content, toolUses: [], toolResults: [] };
  const textParts: string[] = [];
  const toolUses: unknown[] = [];
  const toolResults: unknown[] = [];
  for (const block of content) {
    if (block.type === 'text') {
      textParts.push(block.text);
    } else if (block.type === 'tool_use') {
      toolUses.push({ toolUseId: block.id, name: block.name, input: block.input });
    } else if (block.type === 'tool_result') {
      const resultContent =
        typeof block.content === 'string'
          ? [{ text: block.content }]
          : block.content.map((item) => ({ text: item.text }));
      toolResults.push({
        toolUseId: block.toolUseId,
        content: resultContent,
        status: block.isError === true ? 'error' : 'success',
      });
    } else if (block.type === 'image') {
      if (block.mediaType !== undefined) textParts.push(`[image: ${block.mediaType}]`);
      else if (block.url !== undefined) textParts.push(`[image: ${block.url}]`);
    }
  }
  return { text: textParts.join('\n'), toolUses, toolResults };
}

function prepareKiro(
  connection: Connection,
  request: ChatRequest,
  model: string,
  _stream: boolean,
): PreparedChatRequest {
  if (request.messages.length === 0) {
    throw new ModelConfigError('INVALID_PARAM', 'Kiro requests require at least one message');
  }
  const last = request.messages[request.messages.length - 1];
  if (!last || last.role !== 'user') {
    throw new ModelConfigError('INVALID_PARAM', 'Kiro requests must end with a user message');
  }
  const system = request.system ?? '';
  const lastText = kiroLastUserText(last);
  const conversationId = fnvUuid(`${model}\x1f${system}\x1f${lastText}`);
  const invocationId = fnvUuid(`amz-sdk-invocation-id\x1f${conversationId}`);

  const lastSplit = kiroSplitContent(last.content);
  const currentContent = system.length > 0 ? `${system}\n\n${lastSplit.text}` : lastSplit.text;
  const current: Record<string, unknown> = {
    content: currentContent,
    modelId: normalizeKiroModel(model),
    origin: 'AI_EDITOR',
  };
  const context: Record<string, unknown> = {};
  if (request.tools !== undefined && request.tools.length > 0) {
    context.tools = request.tools.map((tool) => ({
      toolSpecification: {
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: { json: tool.inputSchema ?? {} },
      },
    }));
  }
  if (lastSplit.toolResults.length > 0) context.toolResults = lastSplit.toolResults;
  if (Object.keys(context).length > 0) current.userInputMessageContext = context;

  const history: unknown[] = [];
  for (let index = 0; index < request.messages.length - 1; index += 1) {
    const message = request.messages[index];
    if (!message) continue;
    const split = kiroSplitContent(message.content);
    if (message.role === 'user') {
      const userInput: Record<string, unknown> = { content: split.text };
      if (split.toolResults.length > 0) {
        userInput.userInputMessageContext = { toolResults: split.toolResults };
      }
      history.push({ userInputMessage: userInput });
    } else {
      const assistant: Record<string, unknown> = { content: split.text };
      if (split.toolUses.length > 0) assistant.toolUses = split.toolUses;
      history.push({ assistantResponseMessage: assistant });
    }
  }
  const body = {
    conversationState: {
      chatTriggerType: 'MANUAL',
      conversationId,
      currentMessage: { userInputMessage: current },
      history,
    },
  };
  const headers = copyHeaders(connection);
  setHeader(headers, 'accept', 'application/vnd.amazon.eventstream');
  setHeader(headers, 'amz-sdk-invocation-id', invocationId);
  return buildPrepared(connection, buildChatUrl(connection, model), headers, body, true, model);
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, length: number): number {
  let crc = 0xffffffff;
  const end = start + length;
  for (let i = start; i < end; i += 1) {
    const byte = bytes[i] as number;
    crc = ((CRC32_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU32Be(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] as number) * 16777216 +
      (bytes[offset + 1] as number) * 65536 +
      (bytes[offset + 2] as number) * 256 +
      (bytes[offset + 3] as number)) >>>
    0
  );
}

function readU16Be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] as number) << 8) | (bytes[offset + 1] as number);
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function createKiroDecoder(connection: Connection, model: string): ChatStreamDecoder {
  const builder = new StreamBuilder(connection, model);
  const toolBlocks = new Map<string, number>();
  const utf8 = new TextDecoder('utf-8');
  let buffer: Uint8Array = new Uint8Array(0);
  let finished = false;
  let sawToolStop = false;

  const parseHeaders = (frame: Uint8Array, start: number, end: number): Record<string, string> => {
    const headers: Record<string, string> = {};
    let pos = start;
    while (pos < end) {
      if (pos + 1 > end) {
        throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header');
      }
      const nameLength = frame[pos] as number;
      pos += 1;
      if (pos + nameLength + 1 > end) {
        throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header name');
      }
      const name = utf8.decode(frame.subarray(pos, pos + nameLength));
      pos += nameLength;
      const valueType = frame[pos] as number;
      pos += 1;
      let value: unknown;
      switch (valueType) {
        case 0:
          value = true;
          break;
        case 1:
          value = false;
          break;
        case 2:
          if (pos + 1 > end) throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header');
          value = frame[pos];
          pos += 1;
          break;
        case 3:
          if (pos + 2 > end) throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header');
          value = readU16Be(frame, pos);
          pos += 2;
          break;
        case 4:
          if (pos + 4 > end) throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header');
          value = readU32Be(frame, pos);
          pos += 4;
          break;
        case 5:
          if (pos + 8 > end) throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header');
          pos += 8;
          break;
        case 6: {
          if (pos + 2 > end) throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header');
          const length = readU16Be(frame, pos);
          pos += 2;
          if (pos + length > end) {
            throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header');
          }
          pos += length;
          break;
        }
        case 7: {
          if (pos + 2 > end) throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header');
          const length = readU16Be(frame, pos);
          pos += 2;
          if (pos + length > end) {
            throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header value');
          }
          value = utf8.decode(frame.subarray(pos, pos + length));
          pos += length;
          break;
        }
        case 8:
          if (pos + 8 > end) throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header');
          pos += 8;
          break;
        case 9:
          if (pos + 16 > end) throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream header');
          pos += 16;
          break;
        default:
          throw new ModelConfigError(
            'INVALID_RESPONSE',
            `Unsupported AWS Event Stream header value type ${valueType}`,
          );
      }
      if (valueType === 7 && typeof value === 'string') headers[name] = value;
    }
    return headers;
  };

  const handlePayload = (headers: Record<string, string>, payloadText: string, events: StreamEvent[]): void => {
    const messageType = headers[':message-type'] ?? 'event';
    const eventType = headers[':event-type'] ?? '';
    let payload: Record<string, unknown> = {};
    if (messageType === 'exception' || messageType === 'error') {
      try {
        const parsed: unknown = JSON.parse(payloadText);
        if (isRecord(parsed)) payload = parsed;
      } catch {
        // keep raw text as the error message
      }
      const message =
        typeof payload.message === 'string' && payload.message.length > 0
          ? payload.message
          : payloadText.length > 0
            ? payloadText
            : 'kiro upstream error';
      throw new ModelConfigError('HTTP_ERROR', message);
    }
    try {
      const parsed: unknown = JSON.parse(payloadText);
      if (isRecord(parsed)) payload = parsed;
    } catch {
      payload = {};
    }
    builder.ensureStarted(events);
    if (eventType === 'assistantResponseEvent') {
      if (typeof payload.content === 'string' && payload.content.length > 0) {
        builder.appendTextTail(payload.content, events);
      }
    } else if (eventType === 'toolUseEvent') {
      const toolUseId = typeof payload.toolUseId === 'string' ? payload.toolUseId : '';
      if (toolUseId.length === 0) return;
      const name = typeof payload.name === 'string' ? payload.name : '';
      const inputText =
        typeof payload.input === 'string'
          ? payload.input
          : payload.input !== undefined && payload.input !== null
            ? JSON.stringify(payload.input)
            : '';
      let blockIndex = toolBlocks.get(toolUseId);
      if (blockIndex === undefined) {
        blockIndex = builder.startTool(toolUseId, name, events);
        toolBlocks.set(toolUseId, blockIndex);
      }
      if (inputText.length > 0) builder.appendToolArgs(blockIndex, inputText, events);
      if (payload.stop === true) sawToolStop = true;
    } else if (eventType === 'contextUsageEvent') {
      const input = tokenValue(payload.inputTokenCount);
      const output = tokenValue(payload.outputTokenCount);
      builder.setUsage({
        ...(input !== undefined ? { inputTokens: input } : {}),
        ...(output !== undefined ? { outputTokens: output } : {}),
      });
    }
  };

  const push = (chunk: string | Uint8Array): StreamEvent[] => {
    const events: StreamEvent[] = [];
    const bytes = typeof chunk === 'string' ? UTF8_ENCODER.encode(chunk) : chunk;
    buffer = concatBytes(buffer, bytes);
    for (;;) {
      if (buffer.length < 12) break;
      const totalLength = readU32Be(buffer, 0);
      const headersLength = readU32Be(buffer, 4);
      const preludeCrc = readU32Be(buffer, 8);
      if (totalLength < 16 || headersLength > totalLength - 16) {
        throw new ModelConfigError('INVALID_RESPONSE', 'Invalid AWS Event Stream frame length');
      }
      if (crc32(buffer, 0, 8) !== preludeCrc) {
        throw new ModelConfigError('INVALID_RESPONSE', 'AWS Event Stream prelude CRC mismatch');
      }
      if (buffer.length < totalLength) break;
      const frame = buffer.slice(0, totalLength);
      const messageCrc = readU32Be(frame, totalLength - 4);
      if (crc32(frame, 0, totalLength - 4) !== messageCrc) {
        throw new ModelConfigError('INVALID_RESPONSE', 'AWS Event Stream message CRC mismatch');
      }
      const headersStart = 12;
      const headersEnd = 12 + headersLength;
      const headers = parseHeaders(frame, headersStart, headersEnd);
      const payloadText = utf8.decode(frame.subarray(headersEnd, totalLength - 4));
      buffer = buffer.slice(totalLength);
      handlePayload(headers, payloadText, events);
    }
    return events;
  };

  const finish = (): StreamEvent[] => {
    const events: StreamEvent[] = [];
    if (buffer.length > 0) {
      throw new ModelConfigError('INVALID_RESPONSE', 'Truncated AWS Event Stream frame');
    }
    if (!finished) {
      finished = true;
      builder.finishEvents(events, sawToolStop ? 'tool_use' : 'end_turn');
    }
    return events;
  };

  return { push, finish };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function unsupportedApiStyleMessage(connection: Connection): string {
  if (connection.family !== 'chat') {
    return `Endpoint family "${connection.family}" has API style "${String(connection.apiStyle)}"; callModel only handles chat requests. Use callEndpoint for non-chat HTTP endpoints`;
  }
  return `Unsupported API style: ${String(connection.apiStyle)}`;
}

export function prepareProtocolRequest(
  connection: Connection,
  request: ChatRequest,
  stream: boolean,
): PreparedChatRequest {
  if (connection.apiStyle === 'systemone') {
    throw new ModelConfigError(
      'UNSUPPORTED_API_STYLE',
      'Connection uses the System One API style; use callSystemOne instead of chat calls',
    );
  }
  validateChatRequest(request);
  const model = resolveModel(connection, request);
  switch (connection.apiStyle) {
    case 'anthropic_messages':
      return prepareAnthropic(connection, request, model, stream);
    case 'openai_responses':
      return prepareResponses(connection, request, model, stream);
    case 'openai_chat_completions':
      return prepareChatCompletions(connection, request, model, stream);
    case 'gemini_generate_content':
      return prepareGemini(connection, request, model, stream);
    case 'gemini_interactions':
      return prepareInteractions(connection, request, model, stream);
    case 'kiro_codewhisperer':
      return prepareKiro(connection, request, model, stream);
    default:
      throw new ModelConfigError('UNSUPPORTED_API_STYLE', unsupportedApiStyleMessage(connection));
  }
}

export function parseProtocolResponse(connection: Connection, body: unknown): ChatResponse {
  const fallbackModel = connection.model ?? '';
  const root = typeof body === 'string' ? parseResponseObject(body, 'Chat') : body;
  if (!isRecord(root)) {
    throw new ModelConfigError('INVALID_RESPONSE', 'Chat response must be a JSON object');
  }
  switch (connection.apiStyle) {
    case 'anthropic_messages':
      return parseAnthropicResponse(connection, root, fallbackModel);
    case 'openai_responses':
      return parseResponsesResponse(connection, root, fallbackModel);
    case 'openai_chat_completions':
      return parseChatCompletionsResponse(connection, root, fallbackModel);
    case 'gemini_generate_content':
      return parseGeminiResponse(connection, root, fallbackModel);
    case 'gemini_interactions':
      return parseInteractionsResponse(connection, root, fallbackModel);
    case 'kiro_codewhisperer':
      throw new ModelConfigError(
        'INVALID_RESPONSE',
        'Kiro responses use AWS Event Stream; use createChatStreamDecoder',
      );
    case 'systemone':
      throw new ModelConfigError(
        'UNSUPPORTED_API_STYLE',
        'System One endpoints do not return chat responses; use callSystemOne',
      );
    default:
      throw new ModelConfigError('UNSUPPORTED_API_STYLE', unsupportedApiStyleMessage(connection));
  }
}

export function createProtocolDecoder(connection: Connection, model?: string): ChatStreamDecoder {
  const fallbackModel = model !== undefined && model.length > 0 ? model : connection.model ?? '';
  switch (connection.apiStyle) {
    case 'anthropic_messages':
      return createAnthropicDecoder(connection, fallbackModel);
    case 'openai_responses':
      return createResponsesDecoder(connection, fallbackModel);
    case 'openai_chat_completions':
      return createChatCompletionsDecoder(connection, fallbackModel);
    case 'gemini_generate_content':
      return createGeminiDecoder(connection, fallbackModel);
    case 'gemini_interactions':
      return createInteractionsDecoder(connection, fallbackModel);
    case 'kiro_codewhisperer':
      return createKiroDecoder(connection, fallbackModel);
    case 'systemone':
      throw new ModelConfigError(
        'UNSUPPORTED_API_STYLE',
        'System One endpoints do not return chat streams; use callSystemOne',
      );
    default:
      throw new ModelConfigError('UNSUPPORTED_API_STYLE', unsupportedApiStyleMessage(connection));
  }
}

// ---------------------------------------------------------------------------
// System One
// ---------------------------------------------------------------------------

export function prepareSystemOneRequest(
  connection: Connection,
  body: unknown,
): { request: HttpRequest; wire: SystemoneWire } {
  if (connection.apiStyle !== 'systemone') {
    throw new ModelConfigError(
      'UNSUPPORTED_API_STYLE',
      `Connection uses API style "${connection.apiStyle}"; System One calls require a systemone endpoint`,
    );
  }
  let input: unknown = body;
  if (typeof body === 'string') {
    try {
      input = JSON.parse(body) as unknown;
    } catch (error) {
      throw new ModelConfigError('INVALID_PARAM', `Invalid System One request JSON: ${errorMessage(error)}`);
    }
  }
  if (!isRecord(input)) {
    throw new ModelConfigError('INVALID_PARAM', 'System One request body must be a JSON object');
  }
  const payload: Record<string, unknown> = { ...input };
  const connectionModel = connection.model !== null && connection.model.length > 0 ? connection.model : undefined;
  let bodyModel: string | undefined;
  if (payload.model !== undefined) {
    if (typeof payload.model !== 'string') {
      throw new ModelConfigError('INVALID_PARAM', 'System One request "model" must be a string');
    }
    if (payload.model.length > 0) bodyModel = payload.model;
  }
  const model = connectionModel ?? bodyModel;
  if (model === undefined) {
    throw new ModelConfigError(
      'MISSING_MODEL',
      'No model specified in connection config or System One request body',
    );
  }
  payload.model = model;

  const base = resolveTemplate(connection.endpoint.baseUrl, connection.params);
  let path = resolveTemplate(connection.endpoint.messagesPath, connection.params);
  if (path.includes('{model}')) {
    if (!pathSafeModel(model)) {
      throw new ModelConfigError('INVALID_PARAM', `Model "${model}" cannot be placed in a URL path`);
    }
    path = fillModel(path, model);
  }
  const url = joinBasePath(base, path);
  const headers = copyHeaders(connection);
  setHeader(headers, 'accept', 'application/json');
  return {
    request: { method: 'POST', url, headers, body: JSON.stringify(payload) },
    wire: connection.systemoneWire,
  };
}

export function interpretSystemOneResponse(connection: Connection, data: unknown): unknown {
  const root = typeof data === 'string' ? parseResponseObject(data, 'System One') : data;
  if (!isRecord(root)) {
    throw new ModelConfigError('INVALID_RESPONSE', 'System One response must be a JSON object');
  }
  if (connection.systemoneWire === 'cloudflare_run') {
    if (root.success === false) {
      let detail = 'Cloudflare System One error';
      if (Array.isArray(root.errors) && root.errors.length > 0) {
        const first = root.errors[0];
        if (isRecord(first)) {
          const code = first.code;
          const message = typeof first.message === 'string' ? first.message : '';
          if (code !== undefined && code !== null) {
            detail = `Cloudflare error ${String(code)}${message.length > 0 ? `: ${message}` : ''}`;
          } else if (message.length > 0) {
            detail = message;
          }
        }
      }
      throw new ModelConfigError('HTTP_ERROR', detail);
    }
    if (!isRecord(root.result)) {
      throw new ModelConfigError('INVALID_RESPONSE', 'Cloudflare System One response is missing "result"');
    }
    return root.result;
  }
  return root;
}
