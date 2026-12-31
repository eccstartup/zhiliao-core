/**
 * High-level model invocation API: prepare requests, send them through a
 * transport, and translate upstream responses and streams into the canonical
 * routerplus shapes.
 */

import { ModelConfigError } from './errors.js';
import { resolveConnectionFromConfig, type ConnectionConfig } from './config.js';
import type { Connection } from './types.js';
import {
  errorMessage,
  parseChatRequest,
  type CallOptions,
  type ChatRequest,
  type ChatResponse,
  type ChatStreamDecoder,
  type HttpRequest,
  type HttpResponse,
  type HttpTransport,
  type PreparedChatRequest,
  type StreamEvent,
} from './call-types.js';
import {
  createProtocolDecoder,
  httpErrorFromResponseText,
  interpretSystemOneResponse,
  parseProtocolResponse,
  prepareProtocolRequest,
  prepareSystemOneRequest,
} from './call-protocols.js';

// ---------------------------------------------------------------------------
// Default fetch transport
// ---------------------------------------------------------------------------

interface FetchHeadersLike {
  forEach(callback: (value: string, key: string) => void): void;
}

interface FetchBodyReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  releaseLock?(): void;
}

interface FetchResponseLike {
  status: number;
  headers?: FetchHeadersLike;
  text(): Promise<string>;
  body?: { getReader?: () => FetchBodyReader } | null;
}

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<FetchResponseLike>;

/** Origin of the request target (never includes query strings, which can carry keys). */
function requestOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function requestFailure(context: string, url: string, error: unknown): ModelConfigError {
  const origin = requestOrigin(url);
  return new ModelConfigError(
    'HTTP_ERROR',
    `${context}${origin.length > 0 ? ` (${origin})` : ''}: ${errorMessage(error)}`,
  );
}

/** Default transport backed by the runtime's global `fetch` (Node 18+, browsers, Deno, Bun). */
export const defaultTransport: HttpTransport = async (request: HttpRequest): Promise<HttpResponse> => {
  const fetchFn = (globalThis as unknown as { fetch?: FetchLike }).fetch;
  if (typeof fetchFn !== 'function') {
    throw new ModelConfigError(
      'HTTP_ERROR',
      'No global fetch implementation is available; pass options.transport',
    );
  }
  let response: FetchResponseLike;
  try {
    response = await fetchFn(request.url, {
      method: request.method,
      headers: { ...request.headers },
      body: request.body,
    });
  } catch (error) {
    throw requestFailure('HTTP request failed', request.url, error);
  }
  const headers: Record<string, string> = {};
  response.headers?.forEach((value, key) => {
    headers[key] = value;
  });
  const bodyStream = response.body;
  let body: AsyncIterable<Uint8Array | string> | undefined;
  if (bodyStream && typeof bodyStream.getReader === 'function') {
    const reader = bodyStream.getReader();
    body = {
      async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array | string, void, void> {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value !== undefined) yield value;
          }
        } finally {
          reader.releaseLock?.();
        }
      },
    };
  }
  const text = (): Promise<string> => response.text();
  return {
    status: response.status,
    headers,
    text,
    ...(body !== undefined ? { body } : {}),
  };
};

// ---------------------------------------------------------------------------
// Transport helpers
// ---------------------------------------------------------------------------

async function send(transport: HttpTransport, request: HttpRequest): Promise<HttpResponse> {
  try {
    return await transport(request);
  } catch (error) {
    if (error instanceof ModelConfigError) throw error;
    throw requestFailure('HTTP request failed', request.url, error);
  }
}

async function* responseChunks(response: HttpResponse): AsyncIterable<string | Uint8Array> {
  if (response.body) {
    for await (const chunk of response.body) yield chunk;
    return;
  }
  yield await response.text();
}

async function readResponseText(response: HttpResponse): Promise<string> {
  if (!response.body) return response.text();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  for await (const chunk of response.body) {
    text += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  return text;
}

function parseJsonResponse(text: string, context: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ModelConfigError(
      'INVALID_RESPONSE',
      `${context}: response is not valid JSON (${errorMessage(error)})`,
    );
  }
}

function checkStatus(response: HttpResponse, text: string): void {
  if (response.status < 200 || response.status >= 300) {
    throw httpErrorFromResponseText(response.status, text);
  }
}

// ---------------------------------------------------------------------------
// Protocol-level public helpers
// ---------------------------------------------------------------------------

/** Build the upstream URL, headers, and wire body for a canonical request. */
export function prepareChatRequest(
  connection: Connection,
  request: ChatRequest,
  options: { readonly stream?: boolean } = {},
): PreparedChatRequest {
  return prepareProtocolRequest(connection, request, options.stream === true);
}

/** Parse an upstream non-streaming chat response into the canonical shape. */
export function parseChatResponse(connection: Connection, body: string | unknown): ChatResponse {
  return parseProtocolResponse(connection, body);
}

/** Create an incremental decoder for an upstream streaming chat response. */
export function createChatStreamDecoder(connection: Connection, model?: string): ChatStreamDecoder {
  return createProtocolDecoder(connection, model);
}

// ---------------------------------------------------------------------------
// Model calls
// ---------------------------------------------------------------------------

/**
 * Call a model once and return the complete canonical response.
 *
 * For protocols that always answer with a stream (Gemini, Interactions, Kiro,
 * and ChatGPT OAuth Responses), the stream is consumed internally and the
 * returned response has `raw: null`.
 */
export async function callModel(
  connection: Connection,
  request: ChatRequest,
  options: CallOptions = {},
): Promise<ChatResponse> {
  const prepared = prepareChatRequest(connection, request, { stream: false });
  const transport = options.transport ?? defaultTransport;
  const response = await send(transport, {
    method: prepared.method,
    url: prepared.url,
    headers: prepared.headers,
    body: prepared.body,
  });
  if (prepared.upstreamStream) {
    if (response.status < 200 || response.status >= 300) {
      checkStatus(response, await readResponseText(response));
    }
    const decoder = createChatStreamDecoder(connection, prepared.model);
    let finalResponse: ChatResponse | undefined;
    try {
      for await (const chunk of responseChunks(response)) {
        for (const event of decoder.push(chunk)) {
          if (event.type === 'done') finalResponse = event.response;
        }
      }
      for (const event of decoder.finish()) {
        if (event.type === 'done') finalResponse = event.response;
      }
    } catch (error) {
      if (error instanceof ModelConfigError) throw error;
      throw requestFailure('HTTP stream interrupted', prepared.url, error);
    }
    if (!finalResponse) {
      throw new ModelConfigError('INVALID_RESPONSE', 'Upstream stream ended without a final response');
    }
    return finalResponse;
  }
  const text = await readResponseText(response);
  checkStatus(response, text);
  const parsed = parseJsonResponse(text, 'Chat');
  return parseChatResponse(connection, parsed);
}

/** Call a model and yield canonical stream events as they arrive. */
export async function* streamModel(
  connection: Connection,
  request: ChatRequest,
  options: CallOptions = {},
): AsyncGenerator<StreamEvent, void, void> {
  const prepared = prepareChatRequest(connection, request, { stream: true });
  const transport = options.transport ?? defaultTransport;
  const response = await send(transport, {
    method: prepared.method,
    url: prepared.url,
    headers: prepared.headers,
    body: prepared.body,
  });
  if (response.status < 200 || response.status >= 300) {
    checkStatus(response, await readResponseText(response));
  }
  const decoder = createChatStreamDecoder(connection, prepared.model);
  const iterator = responseChunks(response)[Symbol.asyncIterator]();
  for (;;) {
    let next: IteratorResult<string | Uint8Array>;
    try {
      next = await iterator.next();
    } catch (error) {
      if (error instanceof ModelConfigError) throw error;
      throw requestFailure('HTTP stream interrupted', prepared.url, error);
    }
    if (next.done) break;
    for (const event of decoder.push(next.value)) yield event;
  }
  for (const event of decoder.finish()) yield event;
}

/**
 * Send a raw System One decision-protocol request and return the parsed JSON
 * result. For `cloudflare_run` endpoints the `result` field is returned; for
 * standard endpoints the response object itself is returned.
 */
export async function callSystemOne(
  connection: Connection,
  body: unknown,
  options: CallOptions = {},
): Promise<unknown> {
  const { request } = prepareSystemOneRequest(connection, body);
  const transport = options.transport ?? defaultTransport;
  const response = await send(transport, request);
  const text = await readResponseText(response);
  checkStatus(response, text);
  const parsed = parseJsonResponse(text, 'System One');
  return interpretSystemOneResponse(connection, parsed);
}

// ---------------------------------------------------------------------------
// Configuration-driven helpers
// ---------------------------------------------------------------------------

/** Resolve a connection config then perform a non-streaming call. */
export async function callModelFromConfig(
  config: ConnectionConfig | string | unknown,
  request: unknown,
  options: CallOptions = {},
): Promise<ChatResponse> {
  const connection = resolveConnectionFromConfig(config);
  const parsed = parseChatRequest(request);
  return callModel(connection, parsed, options);
}

/** Resolve a connection config then stream a model call. */
export async function* streamModelFromConfig(
  config: ConnectionConfig | string | unknown,
  request: unknown,
  options: CallOptions = {},
): AsyncGenerator<StreamEvent, void, void> {
  const connection = resolveConnectionFromConfig(config);
  const parsed = parseChatRequest(request);
  yield* streamModel(connection, parsed, options);
}

/** Resolve a connection config then send a raw System One request. */
export async function callSystemOneFromConfig(
  config: ConnectionConfig | string | unknown,
  body: unknown,
  options: CallOptions = {},
): Promise<unknown> {
  const connection = resolveConnectionFromConfig(config);
  return callSystemOne(connection, body, options);
}
