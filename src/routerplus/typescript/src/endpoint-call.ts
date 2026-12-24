/**
 * Generic, config-driven endpoint calls for non-chat families.
 *
 * routerplus's typed chat layer (`callModel` / `streamModel`) only understands
 * chat requests. Every other family (embeddings, rerank, image, speech, video,
 * OCR, ...) has its own request and response shape, so the library does not
 * try to invent a unified type for it. Instead `callEndpoint` sends a request
 * to the URL and auth headers already resolved from the catalog and returns the
 * raw response bytes. The caller supplies the family-specific payload; the
 * catalog (and therefore new providers/models) still updates without a new
 * routerplus release.
 */

import { ModelConfigError } from './errors.js';
import type { Connection } from './types.js';

type HeaderBag =
  | { readonly get?: (name: string) => string | null }
  | Readonly<Record<string, string>>
  | undefined
  | null;

/** Minimal response shape accepted from a custom endpoint fetch implementation. */
export interface EndpointFetchResponseLike {
  readonly ok?: boolean;
  readonly status: number;
  readonly headers?: HeaderBag;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type EndpointFetchLike = (
  url: string,
  init: { readonly method: string; readonly headers: Record<string, string>; readonly body?: unknown },
) => Promise<EndpointFetchResponseLike>;

/** What to send to a resolved (non-chat) endpoint. */
export interface EndpointRequest {
  /** HTTP method. Defaults to `POST`. */
  readonly method?: string;
  /** Extra headers merged over the connection headers (content-type is replaced, not duplicated). */
  readonly headers?: Readonly<Record<string, string>>;
  /** JSON body: serialized and sent with `content-type: application/json` if not set. */
  readonly json?: unknown;
  /** Raw body (text or bytes). Mutually exclusive with `json`. */
  readonly body?: string | Uint8Array;
  /** Extra query parameters appended to the resolved URL. */
  readonly query?: Readonly<Record<string, string>>;
}

export interface EndpointCallOptions {
  /** Custom fetch implementation (defaults to the runtime's global `fetch`). */
  readonly fetch?: EndpointFetchLike;
}

/** A raw endpoint response. Non-2xx responses are returned, not thrown. */
export interface EndpointResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly bytes: Uint8Array;
  /** Decode the body as UTF-8 text. */
  text(): string;
  /** Parse the body as JSON (throws the platform's JSON error on invalid JSON). */
  json(): unknown;
}

function deleteHeader(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
}

function setHeader(headers: Record<string, string>, name: string, value: string): void {
  deleteHeader(headers, name);
  headers[name] = value;
}

function getHeader(headers: HeaderBag, name: string): string | null {
  if (!headers) return null;
  const lower = name.toLowerCase();
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === 'function') {
    const value = (getter as (key: string) => unknown).call(headers, name);
    return typeof value === 'string' ? value : null;
  }
  if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === lower && typeof value === 'string') return value;
    }
  }
  return null;
}

function collectHeaders(headers: HeaderBag): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const forEach = (headers as { forEach?: unknown }).forEach;
  if (typeof forEach === 'function') {
    (forEach as (callback: (value: string, key: string) => void) => void).call(
      headers,
      (value, key) => {
        out[key] = value;
      },
    );
    return out;
  }
  if (typeof headers === 'object' && !(typeof (headers as { get?: unknown }).get === 'function')) {
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === 'string') out[key] = value;
    }
  }
  return out;
}

function encodeQueryValue(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, '%20');
}

function appendQuery(url: string, query: Readonly<Record<string, string>> | undefined): string {
  if (!query) return url;
  const entries = Object.entries(query);
  if (entries.length === 0) return url;
  const hashIndex = url.indexOf('#');
  const hash = hashIndex === -1 ? '' : url.slice(hashIndex);
  const base = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const suffix = entries
    .map(([key, value]) => `${encodeQueryValue(key)}=${encodeQueryValue(value)}`)
    .join('&');
  return `${base}${base.includes('?') ? '&' : '?'}${suffix}${hash}`;
}

function getDefaultFetch(): EndpointFetchLike {
  const fn = (globalThis as { fetch?: unknown }).fetch;
  if (typeof fn !== 'function') {
    throw new ModelConfigError('HTTP_ERROR', 'No global fetch implementation is available; pass options.fetch');
  }
  return fn as EndpointFetchLike;
}

/**
 * Send one HTTP request to the endpoint described by a resolved connection.
 *
 * The connection supplies the URL, endpoint-specific headers and auth; the
 * caller supplies the family-specific payload (`json` or raw `body`). This is
 * the generic path for non-chat families — it does not interpret the response.
 */
export async function callEndpoint(
  connection: Connection,
  request: EndpointRequest = {},
  options: EndpointCallOptions = {},
): Promise<EndpointResponse> {
  if (request.json !== undefined && request.body !== undefined) {
    throw new ModelConfigError('INVALID_PARAM', 'Pass either json or body, not both');
  }

  const headers: Record<string, string> = { ...connection.headers };
  // `Connection.headers` is prepared for the chat JSON pipeline; a generic
  // endpoint call decides its own content type.
  deleteHeader(headers, 'content-type');
  for (const [name, value] of Object.entries(request.headers ?? {})) setHeader(headers, name, value);

  let body: unknown;
  if (request.json !== undefined) {
    body = JSON.stringify(request.json);
    if (getHeader(headers, 'content-type') === null) setHeader(headers, 'content-type', 'application/json');
  } else if (request.body !== undefined) {
    body = request.body;
  }

  const method = (request.method ?? 'POST').toUpperCase();
  const url = appendQuery(connection.url, request.query);
  const fetchImpl = options.fetch ?? getDefaultFetch();
  const init: { method: string; headers: Record<string, string>; body?: unknown } = { method, headers };
  if (body !== undefined) init.body = body;

  let response: EndpointFetchResponseLike;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    if (error instanceof ModelConfigError) throw error;
    throw new ModelConfigError(
      'HTTP_ERROR',
      `Endpoint request failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw new ModelConfigError(
      'HTTP_ERROR',
      `Endpoint response could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const status = response.status;
  return {
    status,
    ok: response.ok ?? (status >= 200 && status < 300),
    headers: collectHeaders(response.headers),
    bytes,
    text: () => new TextDecoder().decode(bytes),
    json: () => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
  };
}
