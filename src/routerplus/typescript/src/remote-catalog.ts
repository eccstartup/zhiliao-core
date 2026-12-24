/**
 * Config-driven provider catalog loading.
 *
 * The provider catalog is data, not code: it is published as a static JSON file
 * (GitHub Pages). Applications call `refreshProviderCatalog()` at startup and
 * then keep using the normal lookup / resolve / listModels functions — no new
 * routerplus release is needed when the catalog changes.
 *
 * Resolution order on refresh:
 *   1. fresh local cache (unless `force`)
 *   2. network (conditional GET with ETag; 304 reuses the cache)
 *   3. stale local cache (network / validation failure)
 *   4. the catalog that is already active in this process (bundled or earlier)
 */

import {
  catalogSnapshot,
  installProviderCatalogProviders,
  providers as activeProviders,
  type CatalogInstallMeta,
  type CatalogSnapshot,
} from './catalog.js';
import { parseProviderCatalog } from './config.js';
import { ModelConfigError } from './errors.js';
import type { Provider } from './types.js';

/** The published catalog used when no explicit `url` is given. */
export const DEFAULT_CATALOG_URL = 'https://luyi.science/routerplus/catalog.json';

const CACHE_VERSION = 1;
const DEFAULT_TTL_SECONDS = 6 * 60 * 60;
const DEFAULT_TIMEOUT_SECONDS = 10;
const MAX_CATALOG_BYTES = 10 * 1024 * 1024;

type HeaderBag =
  | { readonly get?: (name: string) => string | null }
  | Readonly<Record<string, string>>
  | undefined
  | null;

/** Minimal response shape accepted from a custom fetch implementation. */
export interface CatalogFetchResponseLike {
  readonly status: number;
  readonly ok?: boolean;
  readonly headers?: HeaderBag;
  text(): Promise<string>;
}

export type CatalogFetchLike = (
  url: string,
  init?: { readonly method?: string; readonly headers?: Record<string, string>; readonly cache?: string },
) => Promise<CatalogFetchResponseLike>;

/** Options accepted by `refreshProviderCatalog`. */
export interface RefreshProviderCatalogOptions {
  /** Catalog document URL. Defaults to `DEFAULT_CATALOG_URL`. */
  readonly url?: string;
  /** Custom fetch implementation (defaults to the runtime's global `fetch`). */
  readonly fetch?: CatalogFetchLike;
  /** Optional JSON cache file. Recommended in Node; omit in browsers. */
  readonly cacheFile?: string;
  /** How long a cached copy is considered fresh. Default 6 hours. `0` always revalidates. */
  readonly ttlSeconds?: number;
  /** Network timeout in seconds. Default 10. */
  readonly timeoutSeconds?: number;
  /** Ignore the TTL and contact the network (ETag revalidation still applies). */
  readonly force?: boolean;
  /** When every source fails, keep serving the active / stale catalog instead of throwing. Default true. */
  readonly fallback?: boolean;
}

interface CacheEntry {
  readonly url: string;
  readonly etag: string | null;
  readonly fetchedAt: number;
  readonly revision: string | null;
  readonly catalog: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validateCatalogUrl(url: string): void {
  if (/^https:\/\//i.test(url)) return;
  if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(url)) return;
  throw new ModelConfigError(
    'INVALID_PARAM',
    `Catalog URL must use https (got "${url}"); plain http is only allowed for localhost development`,
  );
}

function headerValue(headers: HeaderBag, name: string): string | null {
  if (!headers) return null;
  const lower = name.toLowerCase();
  const get = (headers as { get?: unknown }).get;
  if (typeof get === 'function') {
    const value = (get as (key: string) => unknown).call(headers, name);
    return typeof value === 'string' ? value : null;
  }
  if (isRecord(headers)) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === lower && typeof value === 'string') return value;
    }
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, seconds: number, label: string): Promise<T> {
  const ms = Math.max(0.001, seconds) * 1000;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ModelConfigError('HTTP_ERROR', `${label} timed out after ${seconds}s`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function defaultFetch(): CatalogFetchLike {
  const fn = (globalThis as { fetch?: unknown }).fetch;
  if (typeof fn !== 'function') {
    throw new ModelConfigError(
      'HTTP_ERROR',
      'No global fetch implementation is available; pass options.fetch',
    );
  }
  return fn as CatalogFetchLike;
}

async function readCacheFile(path: string, url: string): Promise<CacheEntry | null> {
  let text: string;
  try {
    const fsp: typeof import('node:fs/promises') = await import('node:fs/promises');
    text = await fsp.readFile(path, 'utf8');
  } catch {
    return null;
  }
  try {
    const raw: unknown = JSON.parse(text);
    if (!isRecord(raw)) return null;
    if (raw.cache_version !== CACHE_VERSION) return null;
    if (raw.url !== url) return null;
    if (typeof raw.fetched_at !== 'number' || !Number.isFinite(raw.fetched_at)) return null;
    if (raw.etag !== null && raw.etag !== undefined && typeof raw.etag !== 'string') return null;
    if (raw.revision !== null && raw.revision !== undefined && typeof raw.revision !== 'string') return null;
    if (!('catalog' in raw)) return null;
    return {
      url,
      etag: typeof raw.etag === 'string' ? raw.etag : null,
      fetchedAt: Math.floor(raw.fetched_at),
      revision: typeof raw.revision === 'string' ? raw.revision : null,
      catalog: raw.catalog,
    };
  } catch {
    // A corrupt cache must never prevent loading the real catalog.
    return null;
  }
}

async function writeCacheFile(path: string, entry: CacheEntry): Promise<void> {
  try {
    const fsp: typeof import('node:fs/promises') = await import('node:fs/promises');
    const pathMod: typeof import('node:path') = await import('node:path');
    await fsp.mkdir(pathMod.dirname(path), { recursive: true });
    const payload =
      JSON.stringify(
        {
          cache_version: CACHE_VERSION,
          url: entry.url,
          etag: entry.etag,
          fetched_at: entry.fetchedAt,
          revision: entry.revision,
          catalog: entry.catalog,
        },
        null,
        2,
      ) + '\n';
    const tmp = `${path}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, payload, 'utf8');
    await fsp.rename(tmp, path);
  } catch {
    // Caching is best-effort; a read-only filesystem must not break the call.
  }
}

function installFromCache(entry: CacheEntry, url: string, stale: boolean, error: string | null): CatalogSnapshot {
  const parsed = parseProviderCatalog(entry.catalog);
  const meta: CatalogInstallMeta = {
    source: 'cache',
    url,
    fetchedAt: entry.fetchedAt,
    etag: entry.etag,
    revision: entry.revision,
    stale,
    error,
  };
  return installProviderCatalogProviders(parsed, meta, 'cache');
}

/**
 * Fetch the latest provider catalog and make it active (or keep the best
 * available snapshot). Returns metadata for the catalog now in use.
 *
 * This function does not throw when a usable fallback exists (the default).
 * After it resolves, `providers`, `getProvider`, `resolveConnection`,
 * `resolveConnectionFromConfig`, `findModels`, `listModels`, ... all use the
 * installed catalog.
 */
export async function refreshProviderCatalog(
  options: RefreshProviderCatalogOptions = {},
): Promise<CatalogSnapshot> {
  const url = options.url ?? DEFAULT_CATALOG_URL;
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const force = options.force ?? false;
  const fallback = options.fallback ?? true;
  const now = (): number => Math.floor(Date.now() / 1000);

  let cache: CacheEntry | null = null;
  let lastError: unknown = null;

  try {
    validateCatalogUrl(url);
    if (options.cacheFile) cache = await readCacheFile(options.cacheFile, url);

    if (cache && !force && ttlSeconds > 0 && now() - cache.fetchedAt < ttlSeconds) {
      try {
        return installFromCache(cache, url, false, null);
      } catch (error) {
        lastError = error;
        cache = null;
      }
    }

    const doFetch = options.fetch ?? defaultFetch();
    // Browsers treat cache-control / if-none-match as non-safelisted headers,
    // which would require a CORS preflight that GitHub Pages does not serve.
    // With the default browser fetch we let `cache: 'no-cache'` revalidate
    // instead; Node's fetch and custom fetch implementations keep ETag support.
    const browserDefaultFetch =
      typeof (globalThis as { window?: unknown }).window !== 'undefined' && options.fetch === undefined;
    const headers: Record<string, string> = { accept: 'application/json' };
    if (!browserDefaultFetch) {
      headers['cache-control'] = 'no-cache';
      if (cache?.etag) headers['if-none-match'] = cache.etag;
    }
    const init: { method: string; headers: Record<string, string>; cache?: string } = {
      method: 'GET',
      headers,
    };
    if (browserDefaultFetch) init.cache = 'no-cache';

    const response = await withTimeout(
      Promise.resolve(doFetch(url, init)),
      timeoutSeconds,
      'Provider catalog request',
    );

    if (response.status === 304) {
      if (!cache) {
        throw new ModelConfigError('HTTP_ERROR', 'Catalog server returned HTTP 304 without a cached copy');
      }
      const updated: CacheEntry = { ...cache, fetchedAt: now() };
      const snapshot = installFromCache(updated, url, false, null);
      if (options.cacheFile) await writeCacheFile(options.cacheFile, updated);
      return snapshot;
    }
    if (!(response.status >= 200 && response.status < 300)) {
      throw new ModelConfigError('HTTP_ERROR', `Catalog request failed with HTTP ${response.status}`);
    }

    const text = await response.text();
    if (typeof text !== 'string' || text.length > MAX_CATALOG_BYTES) {
      throw new ModelConfigError(
        'INVALID_RESPONSE',
        `Catalog response is too large (limit ${MAX_CATALOG_BYTES} characters)`,
      );
    }
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch (error) {
      throw new ModelConfigError('INVALID_RESPONSE', `Catalog response is not valid JSON: ${errorMessage(error)}`);
    }
    const parsed = parseProviderCatalog(document);
    const revision = sha256Hex(text);
    const etag = headerValue(response.headers, 'etag');
    const fetchedAt = now();
    const snapshot = installProviderCatalogProviders(
      parsed,
      { source: 'network', url, fetchedAt, etag, revision, stale: false, error: null },
      'network',
    );
    if (options.cacheFile) {
      await writeCacheFile(options.cacheFile, { url, etag, fetchedAt, revision, catalog: document });
    }
    return snapshot;
  } catch (error) {
    lastError = error;
  }

  const message = errorMessage(lastError);

  if (cache) {
    try {
      return installFromCache(cache, url, true, message);
    } catch (error) {
      lastError = error;
    }
  }

  if (fallback) {
    const current = catalogSnapshot();
    return installProviderCatalogProviders(
      activeProviders as readonly Provider[],
      {
        source: current.source,
        url: current.url,
        fetchedAt: current.fetchedAt,
        etag: current.etag,
        revision: current.revision,
        stale: true,
        error: message,
      },
      current.source,
    );
  }

  if (lastError instanceof ModelConfigError) throw lastError;
  throw new ModelConfigError('HTTP_ERROR', `Provider catalog refresh failed: ${message}`);
}

// ---------------------------------------------------------------------------
// Small dependency-free SHA-256 (used only for the catalog content revision).
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

function sha256Hex(input: string): string {
  const data = new TextEncoder().encode(input);
  const bitLength = data.length * 8;
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = hash[0];
    let b = hash[1];
    let c = hash[2];
    let d = hash[3];
    let e = hash[4];
    let f = hash[5];
    let g = hash[6];
    let h = hash[7];
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }
  let out = '';
  for (let i = 0; i < 8; i++) out += hash[i].toString(16).padStart(8, '0');
  return out;
}
