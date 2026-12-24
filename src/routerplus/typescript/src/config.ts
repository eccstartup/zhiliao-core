/**
 * Shared configuration format (schema_version 1).
 *
 * Provider presets use the same snake_case JSON shape as `catalog/providers.json`.
 * Connection configs are snake_case JSON objects with `provider`, `api_key` and
 * optional `endpoint`, `model`, `params`, `extra_headers`. The TypeScript, Python
 * and Rust packages accept exactly the same documents.
 */

import { resolveConnection } from './connection.js';
import { listModels } from './discovery.js';
import { ModelConfigError } from './errors.js';
import type {
  Auth,
  AuthHeaderFormat,
  AuthType,
  BalanceDiscovery,
  BalanceHttpMethod,
  BalanceParser,
  Compatibility,
  Connection,
  EndpointFamily,
  EndpointProtocol,
  EndpointTransport,
  FetchLike,
  HeaderMap,
  JsonBalanceSpec,
  LocalizedText,
  ModelDiscovery,
  ModelInfo,
  ModelsEnvelopeKind,
  Provider,
  ProviderCategory,
  ProviderEndpoint,
  ReasoningEffort,
  ResolveOptions,
  ServerTool,
  SystemoneWire,
  UrlParam,
} from './types.js';

const AUTH_TYPES: readonly AuthType[] = [
  'api_key',
  'chatgpt_oauth',
  'kiro_oauth',
  'gemini_api_key',
  'openai_responses_api_key',
  'openai_chat_completions_api_key',
  'gemini_interactions_api_key',
  'bearer',
  'header',
  'query',
];
const AUTH_HEADER_FORMATS: readonly AuthHeaderFormat[] = ['raw', 'bearer', 'token', 'key'];
const ENDPOINT_PROTOCOLS: readonly EndpointProtocol[] = ['messages', 'systemone', 'other'];
const ENDPOINT_FAMILIES: readonly EndpointFamily[] = [
  'chat',
  'realtime',
  'speech_to_text',
  'speech_translation',
  'text_to_speech',
  'embeddings',
  'rerank',
  'image_generation',
  'image_edit',
  'video_generation',
  'music_generation',
  'moderation',
  'ocr',
  '3d_generation',
  'other',
];
const ENDPOINT_TRANSPORTS: readonly EndpointTransport[] = ['http', 'websocket'];
const SYSTEMONE_WIRES: readonly SystemoneWire[] = ['standard', 'cloudflare_run'];
const MODELS_ENVELOPES: readonly ModelsEnvelopeKind[] = ['openai', 'gemini', 'cloudflare'];
const COMPATIBILITIES: readonly Compatibility[] = ['verified', 'partial', 'untested'];
const PROVIDER_CATEGORIES: readonly ProviderCategory[] = ['first_party', 'second_party', 'aggregator'];
const BALANCE_PARSERS: readonly BalanceParser[] = ['deepseek', 'openrouter', 'json'];
const BALANCE_METHODS: readonly BalanceHttpMethod[] = ['GET', 'POST'];
const REASONING_EFFORTS: readonly ReasoningEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const SERVER_TOOLS: readonly ServerTool[] = ['web_search'];
const UINT32_MAX = 4294967295;

function invalid(path: string, message: string): never {
  throw new ModelConfigError('INVALID_PROVIDER', `${path}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) invalid(path, 'must be an object');
  return value;
}

function has(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined;
}

function requiredString(obj: Record<string, unknown>, key: string, path: string): string {
  const value = obj[key];
  if (typeof value !== 'string') invalid(`${path}.${key}`, 'must be a string');
  return value;
}

function optionalString(obj: Record<string, unknown>, key: string, path: string): string | null {
  if (!has(obj, key) || obj[key] === null) return null;
  const value = obj[key];
  if (typeof value !== 'string') invalid(`${path}.${key}`, 'must be a string or null');
  return value;
}

function optionalBoolean(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  fallback: boolean,
): boolean {
  if (!has(obj, key)) return fallback;
  const value = obj[key];
  if (typeof value !== 'boolean') invalid(`${path}.${key}`, 'must be a boolean');
  return value;
}

function requiredNumber(obj: Record<string, unknown>, key: string, path: string): number {
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    invalid(`${path}.${key}`, 'must be a number');
  }
  return value;
}

function optionalNumber(obj: Record<string, unknown>, key: string, path: string): number | null {
  if (!has(obj, key) || obj[key] === null) return null;
  return requiredNumber(obj, key, path);
}

function optionalUint32(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  fallback: number,
): number {
  if (!has(obj, key)) return fallback;
  const value = obj[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    invalid(`${path}.${key}`, 'must be a non-negative integer');
  }
  return value;
}

function requiredEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    invalid(path, `must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

function optionalEnum<T extends string>(
  obj: Record<string, unknown>,
  key: string,
  path: string,
  allowed: readonly T[],
  fallback: T,
): T {
  if (!has(obj, key)) return fallback;
  return requiredEnum(obj[key], allowed, `${path}.${key}`);
}

function decodeLocalized(value: unknown, path: string): LocalizedText {
  if (typeof value === 'string') {
    return Object.freeze({ zh: value, 'zh-Hant': value, en: value, ja: value });
  }
  const obj = expectRecord(value, path);
  let zh: string | undefined;
  let zhHant: string | undefined;
  let en: string | undefined;
  let ja: string | undefined;
  for (const [key, item] of Object.entries(obj)) {
    if (item === undefined) continue;
    if (typeof item !== 'string') invalid(`${path}.${key}`, 'must be a string');
    if (key === 'zh') zh = item;
    else if (key === 'zh-Hant' || key === 'zh_hant') zhHant = item;
    else if (key === 'en') en = item;
    else if (key === 'ja') ja = item;
  }
  const english = en ?? '';
  return Object.freeze({
    zh: zh ?? english,
    'zh-Hant': zhHant ?? english,
    en: english,
    ja: ja ?? '',
  });
}

function optionalLocalized(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): LocalizedText | null {
  if (!has(obj, key) || obj[key] === null) return null;
  return decodeLocalized(obj[key], `${path}.${key}`);
}

const EMPTY_LOCALIZED: LocalizedText = Object.freeze({ zh: '', 'zh-Hant': '', en: '', ja: '' });

function requiredLocalized(obj: Record<string, unknown>, key: string, path: string): LocalizedText {
  if (!has(obj, key)) invalid(`${path}.${key}`, 'is required');
  return decodeLocalized(obj[key], `${path}.${key}`);
}

function decodeStringList(obj: Record<string, unknown>, key: string, path: string): readonly string[] {
  if (!has(obj, key)) return Object.freeze([]);
  const value = obj[key];
  if (!Array.isArray(value)) invalid(`${path}.${key}`, 'must be an array of strings');
  return Object.freeze(
    value.map((item, index) => {
      if (typeof item !== 'string') invalid(`${path}.${key}[${index}]`, 'must be a string');
      return item;
    }),
  );
}

const EMPTY_HEADERS: HeaderMap = Object.freeze({});

function decodeStringMapValue(value: unknown, path: string): HeaderMap {
  const obj = expectRecord(value, path);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(obj)) {
    if (item === undefined) continue;
    if (typeof item !== 'string') invalid(`${path}.${key}`, 'must be a string');
    out[key] = item;
  }
  return Object.freeze(out);
}

function decodeOptionalStringMap(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): HeaderMap {
  if (!has(obj, key)) return EMPTY_HEADERS;
  return decodeStringMapValue(obj[key], `${path}.${key}`);
}

function decodeUrlParam(value: unknown, path: string): UrlParam {
  const obj = expectRecord(value, path);
  const id = requiredString(obj, 'id', path);
  const label = has(obj, 'label') ? decodeLocalized(obj.label, `${path}.label`) : EMPTY_LOCALIZED;
  const placeholder = optionalLocalized(obj, 'placeholder', path);
  const pattern = requiredString(obj, 'pattern', path);
  return Object.freeze({ id, label, placeholder, pattern });
}

function decodeEndpoint(value: unknown, path: string): ProviderEndpoint {
  const obj = expectRecord(value, path);
  const id = requiredString(obj, 'id', path);
  const label = has(obj, 'label') ? decodeLocalized(obj.label, `${path}.label`) : EMPTY_LOCALIZED;
  const description = optionalLocalized(obj, 'description', path);
  const family = optionalEnum(obj, 'family', path, ENDPOINT_FAMILIES, 'chat');
  const transport = optionalEnum(obj, 'transport', path, ENDPOINT_TRANSPORTS, 'http');
  const baseUrl = requiredString(obj, 'base_url', path);
  let endpointPath: string;
  if (has(obj, 'path')) {
    endpointPath = requiredString(obj, 'path', path);
    if (has(obj, 'messages_path') && obj.messages_path !== endpointPath) {
      invalid(`${path}.path`, 'path and messages_path must match when both are present');
    }
  } else {
    endpointPath = requiredString(obj, 'messages_path', path);
  }
  const messagesPath = endpointPath;
  const region = optionalString(obj, 'region', path);
  const billing = optionalString(obj, 'billing', path);
  const protocol = optionalEnum(obj, 'protocol', path, ENDPOINT_PROTOCOLS, 'messages');
  const apiStyle = optionalString(obj, 'api_style', path);
  let auth: Auth | null = null;
  if (has(obj, 'auth') && obj.auth !== null) {
    auth = decodeAuth(obj.auth, `${path}.auth`);
  }
  const exampleModels = decodeStringList(obj, 'example_models', path);
  const headers = decodeOptionalStringMap(obj, 'headers', path);
  const systemoneWire = optionalEnum(obj, 'systemone_wire', path, SYSTEMONE_WIRES, 'standard');
  const sourceUrl = optionalString(obj, 'source_url', path);
  const verifiedAt = optionalString(obj, 'verified_at', path);
  return Object.freeze({
    id,
    label,
    description,
    family,
    transport,
    baseUrl,
    path: endpointPath,
    messagesPath,
    region,
    billing,
    protocol,
    apiStyle,
    auth,
    exampleModels,
    headers,
    systemoneWire,
    sourceUrl,
    verifiedAt,
  });
}

function decodeAuth(value: unknown, path: string): Auth {
  const obj = expectRecord(value, path);
  const type = requiredEnum(obj.type, AUTH_TYPES, `${path}.type`);
  const headerName = requiredString(obj, 'header_name', path);
  const headerFormat = optionalEnum(obj, 'header_format', path, AUTH_HEADER_FORMATS, 'raw');
  return Object.freeze({ type, headerName, headerFormat });
}

function decodeModelDiscovery(
  obj: Record<string, unknown>,
  path: string,
): ModelDiscovery {
  if (!has(obj, 'model_discovery')) {
    return Object.freeze({
      enabled: true,
      path: '/v1/models',
      url: null,
      cacheTtlHours: 24,
      exampleModels: Object.freeze([]),
      envelope: null,
    });
  }
  const md = expectRecord(obj.model_discovery, `${path}.model_discovery`);
  const mdPath = `${path}.model_discovery`;
  const enabled = optionalBoolean(md, 'enabled', mdPath, true);
  const pathValue = has(md, 'path') ? requiredString(md, 'path', mdPath) : '/v1/models';
  const url = optionalString(md, 'url', mdPath);
  const cacheTtlHours = optionalUint32(md, 'cache_ttl_hours', mdPath, 24);
  const exampleModels = decodeStringList(md, 'example_models', mdPath);
  let envelope: ModelsEnvelopeKind | null = null;
  if (has(md, 'envelope') && md.envelope !== null) {
    envelope = requiredEnum(md.envelope, MODELS_ENVELOPES, `${mdPath}.envelope`);
  }
  return Object.freeze({ enabled, path: pathValue, url, cacheTtlHours, exampleModels, envelope });
}

function decodeJsonBalance(value: unknown, path: string): JsonBalanceSpec {
  const obj = expectRecord(value, path);
  const remaining = requiredString(obj, 'remaining', path);
  const used = optionalString(obj, 'used', path);
  const available = optionalString(obj, 'available', path);
  const divisor = optionalNumber(obj, 'divisor', path);
  const unit = requiredString(obj, 'unit', path);
  const lowBelow = optionalNumber(obj, 'low_below', path);
  return Object.freeze({ remaining, used, available, divisor, unit, lowBelow });
}

function decodeBalanceDiscovery(
  obj: Record<string, unknown>,
  path: string,
): BalanceDiscovery | null {
  if (!has(obj, 'balance_discovery') || obj.balance_discovery === null) return null;
  const balancePath = `${path}.balance_discovery`;
  const b = expectRecord(obj.balance_discovery, balancePath);
  const enabled = optionalBoolean(b, 'enabled', balancePath, true);
  const url = requiredString(b, 'url', balancePath);
  const method = optionalEnum(b, 'method', balancePath, BALANCE_METHODS, 'GET');
  const parser = optionalEnum(b, 'parser', balancePath, BALANCE_PARSERS, 'deepseek');
  const cacheTtlMinutes = optionalUint32(b, 'cache_ttl_minutes', balancePath, 10);
  let json: JsonBalanceSpec | null = null;
  if (has(b, 'json') && b.json !== null) {
    json = decodeJsonBalance(b.json, `${balancePath}.json`);
  }
  return Object.freeze({ enabled, url, method, parser, cacheTtlMinutes, json });
}

function decodeProvider(value: unknown, path: string): Provider {
  const obj = expectRecord(value, path);
  const id = requiredString(obj, 'id', path);
  const displayName = requiredLocalized(obj, 'display_name', path);
  const description = optionalLocalized(obj, 'description', path);
  const homepage = optionalString(obj, 'homepage', path);
  const docsUrl = optionalString(obj, 'docs_url', path);
  const apiKeyUrl = optionalString(obj, 'api_key_url', path);
  const compatibility = optionalEnum(obj, 'compatibility', path, COMPATIBILITIES, 'untested');
  const compatibilityNotes = optionalLocalized(obj, 'compatibility_notes', path);
  const category = optionalEnum(obj, 'category', path, PROVIDER_CATEGORIES, 'first_party');

  let urlParams: readonly UrlParam[] = Object.freeze([]);
  if (has(obj, 'url_params')) {
    if (!Array.isArray(obj.url_params)) invalid(`${path}.url_params`, 'must be an array');
    urlParams = Object.freeze(
      obj.url_params.map((item, i) => decodeUrlParam(item, `${path}.url_params[${i}]`)),
    );
  }

  let endpoints: readonly ProviderEndpoint[] = Object.freeze([]);
  if (has(obj, 'endpoints')) {
    if (!Array.isArray(obj.endpoints)) invalid(`${path}.endpoints`, 'must be an array');
    endpoints = Object.freeze(
      obj.endpoints.map((item, i) => decodeEndpoint(item, `${path}.endpoints[${i}]`)),
    );
  }

  const defaultEndpoint = optionalString(obj, 'default_endpoint', path);
  if (!has(obj, 'auth')) invalid(`${path}.auth`, 'is required');
  const auth = decodeAuth(obj.auth, `${path}.auth`);
  const requiredHeaders = decodeOptionalStringMap(obj, 'required_headers', path);
  const forwardHeaders = decodeStringList(obj, 'forward_headers', path);
  const modelDiscovery = decodeModelDiscovery(obj, path);
  const balanceDiscovery = decodeBalanceDiscovery(obj, path);
  const exposeReasoning = optionalBoolean(obj, 'expose_reasoning', path, false);
  let defaultReasoningEffort: ReasoningEffort | null = null;
  if (has(obj, 'default_reasoning_effort') && obj.default_reasoning_effort !== null) {
    defaultReasoningEffort = requiredEnum(
      obj.default_reasoning_effort,
      REASONING_EFFORTS,
      `${path}.default_reasoning_effort`,
    );
  }
  const injectMissingThinkingPlaceholder = optionalBoolean(
    obj,
    'inject_missing_thinking_placeholder',
    path,
    false,
  );
  const serverToolsRaw = decodeStringList(obj, 'server_tools', path);
  const serverTools = Object.freeze(
    serverToolsRaw.map((tool, i) =>
      requiredEnum(tool, SERVER_TOOLS, `${path}.server_tools[${i}]`),
    ),
  );

  return Object.freeze({
    id,
    displayName,
    description,
    homepage,
    docsUrl,
    apiKeyUrl,
    compatibility,
    compatibilityNotes,
    category,
    urlParams,
    endpoints,
    defaultEndpoint,
    auth,
    requiredHeaders,
    forwardHeaders,
    modelDiscovery,
    balanceDiscovery,
    exposeReasoning,
    defaultReasoningEffort,
    injectMissingThinkingPlaceholder,
    serverTools,
  });
}

function parseJsonInput(input: unknown, what: string): unknown {
  if (typeof input !== 'string') return input;
  try {
    return JSON.parse(input);
  } catch (error) {
    throw new ModelConfigError(
      'INVALID_PROVIDER',
      `Invalid ${what} JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Parse one provider preset in the shared snake_case configuration format. */
export function parseProviderConfig(input: unknown): Provider {
  const raw = parseJsonInput(input, 'provider config');
  return decodeProvider(raw, 'provider');
}

/**
 * Parse a provider catalog document (`{ schema_version: 1, providers: [...] }`)
 * or a bare array of provider presets in the shared configuration format.
 */
export function parseProviderCatalog(input: unknown): readonly Provider[] {
  const raw = parseJsonInput(input, 'provider catalog');
  if (Array.isArray(raw)) {
    return Object.freeze(raw.map((item, i) => decodeProvider(item, `providers[${i}]`)));
  }
  const obj = expectRecord(raw, 'catalog');
  if (has(obj, 'schema_version') && obj.schema_version !== 1) {
    invalid('catalog.schema_version', `unsupported version ${String(obj.schema_version)}`);
  }
  if (!Array.isArray(obj.providers)) invalid('catalog.providers', 'must be an array');
  return Object.freeze(
    obj.providers.map((item, i) => decodeProvider(item, `catalog.providers[${i}]`)),
  );
}

/** Connection configuration in the shared format, decoded into TypeScript names. */
export interface ConnectionConfig {
  /** Built-in provider id, or an inline provider preset. */
  readonly provider: string | Provider;
  /** API key (or OAuth access token). */
  readonly apiKey: string;
  readonly endpoint?: string;
  readonly model?: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly extraHeaders?: HeaderMap;
}

/** Input accepted by `createConnectionConfig` (TypeScript names). */
export interface ConnectionConfigInput {
  /** Built-in provider id, or an inline provider preset. */
  readonly provider: string | Provider;
  readonly apiKey: string;
  readonly endpoint?: string | null;
  readonly model?: string | null;
  readonly params?: Readonly<Record<string, string>>;
  readonly extraHeaders?: HeaderMap;
}

/**
 * Partial update accepted by `updateConnectionConfig`.
 *
 * Omitted fields stay unchanged. `endpoint: null` / `model: null` clear the
 * field; a map of `null` values removes keys; `params: null` /
 * `extraHeaders: null` clears the whole map.
 */
export interface ConnectionConfigPatch {
  readonly provider?: string | Provider;
  readonly apiKey?: string;
  readonly endpoint?: string | null;
  readonly model?: string | null;
  readonly params?: Readonly<Record<string, string | null>> | null;
  readonly extraHeaders?: Readonly<Record<string, string | null>> | null;
}

/** Options accepted by `providerCatalogToJson`. */
export interface ProviderCatalogJsonOptions {
  /** Informational catalog source; omitted when `null` or `undefined`. */
  readonly source?: string | null;
}

function localizedToJson(text: LocalizedText): Record<string, string> {
  return {
    zh: text.zh,
    'zh-Hant': text['zh-Hant'],
    en: text.en,
    ja: text.ja,
  };
}

function urlParamToJson(param: UrlParam): Record<string, unknown> {
  return {
    id: param.id,
    label: localizedToJson(param.label),
    placeholder: param.placeholder === null ? null : localizedToJson(param.placeholder),
    pattern: param.pattern,
  };
}

function endpointToJson(endpoint: ProviderEndpoint): Record<string, unknown> {
  return {
    id: endpoint.id,
    label: localizedToJson(endpoint.label),
    description: endpoint.description === null ? null : localizedToJson(endpoint.description),
    family: endpoint.family,
    transport: endpoint.transport,
    base_url: endpoint.baseUrl,
    path: endpoint.path,
    region: endpoint.region,
    billing: endpoint.billing,
    protocol: endpoint.protocol,
    api_style: endpoint.apiStyle,
    auth: endpoint.auth === null ? null : authToJson(endpoint.auth),
    example_models: [...endpoint.exampleModels],
    headers: { ...endpoint.headers },
    systemone_wire: endpoint.systemoneWire,
    source_url: endpoint.sourceUrl,
    verified_at: endpoint.verifiedAt,
  };
}

function authToJson(auth: Auth): Record<string, unknown> {
  return {
    type: auth.type,
    header_name: auth.headerName,
    header_format: auth.headerFormat,
  };
}

function modelDiscoveryToJson(discovery: ModelDiscovery): Record<string, unknown> {
  return {
    enabled: discovery.enabled,
    path: discovery.path,
    url: discovery.url,
    cache_ttl_hours: discovery.cacheTtlHours,
    example_models: [...discovery.exampleModels],
    envelope: discovery.envelope,
  };
}

function jsonBalanceToJson(spec: JsonBalanceSpec): Record<string, unknown> {
  return {
    remaining: spec.remaining,
    used: spec.used,
    available: spec.available,
    divisor: spec.divisor,
    unit: spec.unit,
    low_below: spec.lowBelow,
  };
}

function balanceDiscoveryToJson(balance: BalanceDiscovery): Record<string, unknown> {
  return {
    enabled: balance.enabled,
    url: balance.url,
    method: balance.method,
    parser: balance.parser,
    cache_ttl_minutes: balance.cacheTtlMinutes,
    json: balance.json === null ? null : jsonBalanceToJson(balance.json),
  };
}

function decodedProviderToJson(provider: Provider): Record<string, unknown> {
  return {
    id: provider.id,
    display_name: localizedToJson(provider.displayName),
    description: provider.description === null ? null : localizedToJson(provider.description),
    homepage: provider.homepage,
    docs_url: provider.docsUrl,
    api_key_url: provider.apiKeyUrl,
    compatibility: provider.compatibility,
    compatibility_notes:
      provider.compatibilityNotes === null ? null : localizedToJson(provider.compatibilityNotes),
    category: provider.category,
    url_params: provider.urlParams.map(urlParamToJson),
    endpoints: provider.endpoints.map(endpointToJson),
    default_endpoint: provider.defaultEndpoint,
    auth: authToJson(provider.auth),
    required_headers: { ...provider.requiredHeaders },
    forward_headers: [...provider.forwardHeaders],
    model_discovery: modelDiscoveryToJson(provider.modelDiscovery),
    balance_discovery:
      provider.balanceDiscovery === null ? null : balanceDiscoveryToJson(provider.balanceDiscovery),
    expose_reasoning: provider.exposeReasoning,
    default_reasoning_effort: provider.defaultReasoningEffort,
    inject_missing_thinking_placeholder: provider.injectMissingThinkingPlaceholder,
    server_tools: [...provider.serverTools],
  };
}

function isDecodedProvider(value: unknown): value is Provider {
  return isRecord(value) && 'displayName' in value && !('display_name' in value);
}

function coerceDecodedProvider(input: unknown): Provider {
  if (typeof input === 'string') return parseProviderConfig(input);
  if (isDecodedProvider(input)) {
    try {
      return parseProviderConfig(decodedProviderToJson(input));
    } catch (error) {
      if (error instanceof ModelConfigError) throw error;
      throw new ModelConfigError(
        'INVALID_PROVIDER',
        `Invalid provider config: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return parseProviderConfig(input);
}

/**
 * Serialize a provider preset (decoded `Provider`, raw shared-format object, or
 * JSON string) to the canonical snake_case configuration format.
 */
export function providerToJson(input: unknown): Record<string, unknown> {
  return decodedProviderToJson(coerceDecodedProvider(input));
}

/**
 * Serialize a provider catalog document (`schema_version: 1`) from provider
 * presets in the shared configuration format.
 */
export function providerCatalogToJson(
  providers: readonly unknown[],
  options: ProviderCatalogJsonOptions = {},
): Record<string, unknown> {
  if (!Array.isArray(providers)) invalid('catalog.providers', 'must be an array');
  if (
    options.source !== undefined &&
    options.source !== null &&
    typeof options.source !== 'string'
  ) {
    invalid('catalog.source', 'must be a string');
  }
  const out: Record<string, unknown> = { schema_version: 1 };
  if (typeof options.source === 'string') out.source = options.source;
  out.providers = providers.map((item) => providerToJson(item));
  return out;
}

function connectionConfigObject(config: ConnectionConfig): Record<string, unknown> {
  let provider: unknown;
  if (typeof config.provider === 'string') provider = config.provider;
  else if (isRecord(config.provider)) provider = providerToJson(config.provider);
  else invalid('config.provider', 'must be a provider id string or a provider config object');

  const out: Record<string, unknown> = { provider, api_key: config.apiKey };
  if (config.endpoint !== undefined && config.endpoint !== null) out.endpoint = config.endpoint;
  if (config.model !== undefined && config.model !== null) out.model = config.model;
  const params = config.params ?? {};
  if (Object.keys(params).length > 0) out.params = { ...params };
  const extraHeaders = config.extraHeaders ?? {};
  if (Object.keys(extraHeaders).length > 0) out.extra_headers = { ...extraHeaders };
  return out;
}

function normalizeConnectionConfig(input: unknown): ConnectionConfig {
  if (isConnectionConfigInput(input)) {
    return parseConnectionConfig(connectionConfigObject(input));
  }
  return parseConnectionConfig(input);
}

/**
 * Serialize a connection config (decoded `ConnectionConfig`, raw shared-format
 * object, or JSON string) to the canonical snake_case format.
 *
 * `endpoint` / `model` are included only when set; `params` / `extra_headers`
 * are included only when non-empty.
 */
export function connectionConfigToJson(input: unknown): Record<string, unknown> {
  return connectionConfigObject(normalizeConnectionConfig(input));
}

/** Create a validated, frozen connection config from TypeScript-named options. */
export function createConnectionConfig(input: ConnectionConfigInput): ConnectionConfig {
  if (!isRecord(input)) invalid('config', 'must be an object');
  if (typeof input.provider !== 'string' && !isRecord(input.provider)) {
    invalid('config.provider', 'must be a provider id string or a provider config object');
  }
  const raw: Record<string, unknown> = {
    provider: typeof input.provider === 'string' ? input.provider : providerToJson(input.provider),
    api_key: input.apiKey,
  };
  if (input.endpoint !== undefined && input.endpoint !== null) raw.endpoint = input.endpoint;
  if (input.model !== undefined && input.model !== null) raw.model = input.model;
  if (input.params !== undefined) raw.params = input.params;
  if (input.extraHeaders !== undefined) raw.extra_headers = input.extraHeaders;
  return parseConnectionConfig(raw);
}

function applyMapPatch(
  current: Readonly<Record<string, string>>,
  value: unknown,
  path: string,
): Record<string, string> {
  if (value === null) return {};
  if (!isRecord(value)) invalid(path, 'must be an object or null');
  const out: Record<string, string> = { ...current };
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    if (item === null) delete out[key];
    else if (typeof item === 'string') out[key] = item;
    else invalid(`${path}.${key}`, 'must be a string or null');
  }
  return out;
}

/**
 * Return a new connection config with a partial patch applied. The input is
 * not mutated; the result is validated and frozen.
 */
export function updateConnectionConfig(
  input: unknown,
  patch: ConnectionConfigPatch,
): ConnectionConfig {
  const current = normalizeConnectionConfig(input);
  if (!isRecord(patch)) invalid('patch', 'must be an object');
  const rawPatch = patch as Record<string, unknown>;

  let provider: string | Provider = current.provider;
  let apiKey = current.apiKey;
  let endpoint: string | undefined = current.endpoint;
  let model: string | undefined = current.model;
  let params: Record<string, string> = { ...(current.params ?? {}) };
  let extraHeaders: Record<string, string> = { ...(current.extraHeaders ?? {}) };

  if (has(rawPatch, 'provider') && rawPatch.provider !== undefined) {
    const value = rawPatch.provider;
    if (typeof value === 'string') provider = value;
    else if (isRecord(value)) provider = coerceDecodedProvider(value);
    else invalid('patch.provider', 'must be a provider id string or a provider config object');
  }
  if (has(rawPatch, 'apiKey') && rawPatch.apiKey !== undefined) {
    if (typeof rawPatch.apiKey !== 'string') invalid('patch.apiKey', 'must be a string');
    apiKey = rawPatch.apiKey;
  }
  if (has(rawPatch, 'endpoint') && rawPatch.endpoint !== undefined) {
    if (rawPatch.endpoint === null) endpoint = undefined;
    else if (typeof rawPatch.endpoint === 'string') endpoint = rawPatch.endpoint;
    else invalid('patch.endpoint', 'must be a string or null');
  }
  if (has(rawPatch, 'model') && rawPatch.model !== undefined) {
    if (rawPatch.model === null) model = undefined;
    else if (typeof rawPatch.model === 'string') model = rawPatch.model;
    else invalid('patch.model', 'must be a string or null');
  }
  if (has(rawPatch, 'params') && rawPatch.params !== undefined) {
    params = applyMapPatch(params, rawPatch.params, 'patch.params');
  }
  if (has(rawPatch, 'extraHeaders') && rawPatch.extraHeaders !== undefined) {
    extraHeaders = applyMapPatch(extraHeaders, rawPatch.extraHeaders, 'patch.extraHeaders');
  }

  return normalizeConnectionConfig({
    provider,
    apiKey,
    ...(endpoint !== undefined ? { endpoint } : {}),
    ...(model !== undefined ? { model } : {}),
    params,
    extraHeaders,
  });
}

function mergeConfigPatch(target: unknown, patch: Record<string, unknown>): unknown {
  const result: Record<string, unknown> = isRecord(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete result[key];
    else if (isRecord(value)) result[key] = mergeConfigPatch(result[key], value);
    else result[key] = value;
  }
  return result;
}

/**
 * Apply a JSON Merge Patch (RFC 7396 style) to a provider preset and return the
 * validated, decoded result. `null` deletes a field; objects merge recursively;
 * arrays and scalars replace the existing value.
 */
export function updateProviderConfig(input: unknown, patch: Record<string, unknown>): Provider {
  const base = decodedProviderToJson(coerceDecodedProvider(input));
  if (!isRecord(patch)) invalid('patch', 'must be an object');
  return parseProviderConfig(mergeConfigPatch(base, patch));
}

/** Parse a shared snake_case connection config object (or its JSON string). */
export function parseConnectionConfig(input: unknown): ConnectionConfig {
  const raw = parseJsonInput(input, 'connection config');
  return decodeConnectionConfigAt(expectRecord(raw, 'config'), 'config');
}

function decodeConnectionProvider(value: unknown, path: string): string | Provider {
  if (typeof value === 'string') return value;
  if (isDecodedProvider(value)) return coerceDecodedProvider(value);
  if (isRecord(value)) return decodeProvider(value, path);
  invalid(path, 'must be a provider id string or a provider config object');
}

function decodeConnectionConfigAt(
  obj: Record<string, unknown>,
  path: string,
): ConnectionConfig {
  let provider: string | Provider;
  const rawProvider = obj.provider;
  if (typeof rawProvider === 'string') {
    provider = rawProvider;
  } else if (isDecodedProvider(rawProvider)) {
    provider = coerceDecodedProvider(rawProvider);
  } else if (isRecord(rawProvider)) {
    provider = decodeProvider(rawProvider, `${path}.provider`);
  } else {
    invalid(`${path}.provider`, 'must be a provider id string or a provider config object');
  }
  const apiKey = requiredString(obj, 'api_key', path);
  const endpoint = optionalString(obj, 'endpoint', path);
  const model = optionalString(obj, 'model', path);
  const params = decodeOptionalStringMap(obj, 'params', path);
  const extraHeaders = decodeOptionalStringMap(obj, 'extra_headers', path);
  return Object.freeze({
    provider,
    apiKey,
    ...(endpoint !== null ? { endpoint } : {}),
    ...(model !== null ? { model } : {}),
    params,
    extraHeaders,
  });
}

function isConnectionConfigInput(input: unknown): input is ConnectionConfig {
  return (
    isRecord(input) &&
    !Object.prototype.hasOwnProperty.call(input, 'api_key') &&
    typeof (input as { apiKey?: unknown }).apiKey === 'string' &&
    ('provider' in input)
  );
}

function coerceConnectionConfig(input: unknown): ConnectionConfig {
  if (typeof input === 'string') return parseConnectionConfig(input);
  if (isConnectionConfigInput(input)) return input;
  return parseConnectionConfig(input);
}

function optionsFromConfig(config: ConnectionConfig): ResolveOptions {
  return {
    provider: config.provider,
    apiKey: config.apiKey,
    ...(config.endpoint !== undefined ? { endpoint: config.endpoint } : {}),
    ...(config.model !== undefined ? { model: config.model } : {}),
    ...(config.params !== undefined ? { params: config.params } : {}),
    ...(config.extraHeaders !== undefined ? { extraHeaders: config.extraHeaders } : {}),
  };
}

/**
 * Resolve a connection from a shared connection config object or JSON string.
 * `provider` may be a built-in id or an inline provider preset.
 */
export function resolveConnectionFromConfig(input: ConnectionConfig | string | unknown): Connection {
  return resolveConnection(optionsFromConfig(coerceConnectionConfig(input)));
}

/**
 * Resolve a shared connection config and fetch the provider's model list.
 * `provider` may be a built-in id or an inline provider preset.
 */
export async function listModelsFromConfig(
  input: ConnectionConfig | string | unknown,
  fetchImpl?: FetchLike,
): Promise<ModelInfo[]> {
  return listModels(optionsFromConfig(coerceConnectionConfig(input)), fetchImpl);
}

/**
 * One named connection in the Connection Catalog: a shared
 * {@link ConnectionConfig} plus a stable `id` and optional display `label`.
 *
 * Catalog entries never store a model; callers choose `(connection, model)` in
 * their own application config and pass the model explicitly when resolving or
 * calling a model.
 */
export interface ConnectionCatalogEntry extends ConnectionConfig {
  readonly id: string;
  readonly label?: string;
}

const CONNECTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function catalogEntryInputToRaw(value: unknown): unknown {
  if (
    !isRecord(value) ||
    Object.prototype.hasOwnProperty.call(value, 'api_key') ||
    typeof (value as { apiKey?: unknown }).apiKey !== 'string'
  ) {
    return value;
  }
  const raw: Record<string, unknown> = { ...value };
  raw.api_key = raw.apiKey;
  delete raw.apiKey;
  if ('extraHeaders' in raw) {
    raw.extra_headers = raw.extraHeaders;
    delete raw.extraHeaders;
  }
  return raw;
}

function decodeConnectionCatalogEntry(value: unknown, path: string): ConnectionCatalogEntry {
  const obj = expectRecord(catalogEntryInputToRaw(value), path);
  const id = requiredString(obj, 'id', path);
  if (!CONNECTION_ID_PATTERN.test(id)) {
    invalid(`${path}.id`, 'must match ^[A-Za-z0-9][A-Za-z0-9_-]*$');
  }
  let label: string | undefined;
  if (has(obj, 'label') && obj.label !== null) {
    if (typeof obj.label !== 'string') invalid(`${path}.label`, 'must be a string');
    label = obj.label;
  }
  const provider = decodeConnectionProvider(obj.provider, `${path}.provider`);
  let apiKey = '';
  if (has(obj, 'api_key') && obj.api_key !== undefined) {
    if (typeof obj.api_key !== 'string') invalid(`${path}.api_key`, 'must be a string');
    apiKey = obj.api_key;
  }
  const endpoint = optionalString(obj, 'endpoint', path);
  const params = decodeOptionalStringMap(obj, 'params', path);
  const extraHeaders = decodeOptionalStringMap(obj, 'extra_headers', path);
  const entry: ConnectionCatalogEntry = {
    id,
    ...(label !== undefined ? { label } : {}),
    provider,
    apiKey,
    ...(endpoint !== null ? { endpoint } : {}),
    params,
    extraHeaders,
  };
  return Object.freeze(entry);
}

/**
 * Parse a Connection Catalog document (`{ schema_version: 1, connections: [...] }`),
 * a bare array of catalog entries, or its JSON string.
 *
 * A catalog entry has no `model` field: a `model` supplied in the input is
 * ignored. `api_key` may be omitted or empty (empty keys are valid as unfilled
 * placeholders; resolving them still raises `MISSING_API_KEY`).
 */
export function parseConnectionCatalog(input: unknown): readonly ConnectionCatalogEntry[] {
  const raw = parseJsonInput(input, 'connection catalog');
  let items: unknown[];
  if (Array.isArray(raw)) {
    items = raw;
  } else {
    const obj = expectRecord(raw, 'connection_catalog');
    if (has(obj, 'schema_version') && obj.schema_version !== 1) {
      invalid(
        'connection_catalog.schema_version',
        `unsupported version ${String(obj.schema_version)}`,
      );
    }
    if (!Array.isArray(obj.connections)) {
      invalid('connection_catalog.connections', 'must be an array');
    }
    items = obj.connections;
  }
  const seen = new Set<string>();
  return Object.freeze(
    items.map((item, index) => {
      const path = `connections[${index}]`;
      const entry = decodeConnectionCatalogEntry(item, path);
      if (seen.has(entry.id)) invalid(`${path}.id`, `duplicate id "${entry.id}"`);
      seen.add(entry.id);
      return entry;
    }),
  );
}

function connectionCatalogEntryToJson(entry: ConnectionCatalogEntry): Record<string, unknown> {
  const base = connectionConfigObject(entry);
  delete base.model;
  const out: Record<string, unknown> = { id: entry.id };
  if (entry.label !== undefined) out.label = entry.label;
  Object.assign(out, base);
  return out;
}

/**
 * Serialize a Connection Catalog (parsed entries, a raw catalog document, or a
 * JSON string) to the canonical `{ schema_version: 1, connections: [...] }`
 * snake_case format. Unknown fields, `model`, and empty map fields are dropped.
 */
export function connectionCatalogToJson(entries: unknown): Record<string, unknown> {
  const parsed = parseConnectionCatalog(entries);
  return {
    schema_version: 1,
    connections: parsed.map(connectionCatalogEntryToJson),
  };
}

function findConnectionCatalogEntry(
  catalog: readonly ConnectionCatalogEntry[],
  id: string,
): ConnectionCatalogEntry {
  if (typeof id !== 'string') invalid('id', 'must be a string');
  const entry = catalog.find((item) => item.id === id);
  if (!entry) {
    throw new ModelConfigError(
      'PROVIDER_NOT_FOUND',
      `Connection "${id}" was not found in connection catalog`,
    );
  }
  return entry;
}

function connectionCatalogResolveOptions(
  entry: ConnectionCatalogEntry,
  model?: string,
): ResolveOptions {
  return {
    provider: entry.provider,
    apiKey: entry.apiKey,
    ...(entry.endpoint !== undefined ? { endpoint: entry.endpoint } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(entry.params !== undefined ? { params: entry.params } : {}),
    ...(entry.extraHeaders !== undefined ? { extraHeaders: entry.extraHeaders } : {}),
  };
}

/**
 * Resolve one Connection Catalog entry by `id`, optionally supplying the model
 * chosen by the application. The catalog entry itself never stores a model.
 */
export function resolveConnectionFromCatalog(
  entries: unknown,
  id: string,
  model?: string,
): Connection {
  const catalog = parseConnectionCatalog(entries);
  const entry = findConnectionCatalogEntry(catalog, id);
  return resolveConnection(connectionCatalogResolveOptions(entry, model));
}

/**
 * Fetch the model list for one Connection Catalog entry using its provider /
 * endpoint / params / api_key. An empty key raises `MISSING_API_KEY`.
 */
export async function listModelsFromCatalog(
  entries: unknown,
  id: string,
  fetchImpl?: FetchLike,
): Promise<ModelInfo[]> {
  const catalog = parseConnectionCatalog(entries);
  const entry = findConnectionCatalogEntry(catalog, id);
  return listModels(connectionCatalogResolveOptions(entry), fetchImpl);
}
