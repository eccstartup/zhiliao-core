import { requireProvider } from './catalog.js';
import { ModelConfigError } from './errors.js';
import { fillApiKey, fillModel, joinBasePath, placeholders, resolveTemplate } from './template.js';
import type {
  ApiStyle,
  Auth,
  AuthType,
  Connection,
  EndpointProtocol,
  ModelsEnvelopeKind,
  ModelDiscoveryTarget,
  Provider,
  ProviderEndpoint,
  ResolveOptions,
} from './types.js';

export const AUTH_TYPES: readonly AuthType[] = [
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

/** Format an API key according to the provider's `auth.headerFormat`. */
export function authHeaderValue(auth: Pick<Auth, 'headerFormat'>, apiKey: string): string {
  switch (auth.headerFormat) {
    case 'bearer':
      return `Bearer ${apiKey}`;
    case 'token':
      return `Token ${apiKey}`;
    case 'key':
      return `Key ${apiKey}`;
    default:
      return apiKey;
  }
}

/**
 * Protocol family a caller must speak for this upstream: only `api_key` is
 * Anthropic Messages passthrough; the others use protocol translation.
 */
export function apiStyleFor(
  authType: AuthType,
  protocol: EndpointProtocol = 'messages',
  explicit: string | null = null,
): ApiStyle {
  if (explicit !== null && explicit !== '') return explicit;
  if (protocol === 'systemone') return 'systemone';
  switch (authType) {
    case 'api_key':
      return 'anthropic_messages';
    case 'openai_responses_api_key':
    case 'chatgpt_oauth':
      return 'openai_responses';
    case 'openai_chat_completions_api_key':
      return 'openai_chat_completions';
    case 'gemini_api_key':
      return 'gemini_generate_content';
    case 'gemini_interactions_api_key':
      return 'gemini_interactions';
    case 'kiro_oauth':
      return 'kiro_codewhisperer';
    case 'bearer':
    case 'header':
    case 'query':
      return 'other';
  }
}

/** Conventional model-list path for an auth type when `modelDiscovery.path` is empty. */
export function defaultModelsPath(authType: AuthType): string {
  return authType === 'gemini_api_key' || authType === 'gemini_interactions_api_key'
    ? '/v1beta/models'
    : '/v1/models';
}

/** Response envelope for a provider: explicit config wins, else chosen by auth type. */
export function resolveModelsEnvelope(
  authType: AuthType,
  explicit: ModelsEnvelopeKind | null | undefined,
): ModelsEnvelopeKind {
  if (explicit) return explicit;
  return authType === 'gemini_api_key' || authType === 'gemini_interactions_api_key' ? 'gemini' : 'openai';
}

/** Declared url_params referenced by this endpoint, in declaration order. */
export function paramsUsed(provider: Provider, endpoint: ProviderEndpoint): string[] {
  const found: string[] = [];
  const scan = (s: string): void => {
    found.push(...placeholders(s));
  };
  scan(endpoint.baseUrl);
  scan(endpoint.messagesPath);
  for (const v of Object.values(endpoint.headers)) scan(v);
  for (const v of Object.values(provider.requiredHeaders)) scan(v);
  if (provider.modelDiscovery.url !== null) scan(provider.modelDiscovery.url);
  return provider.urlParams.filter((p) => found.includes(p.id)).map((p) => p.id);
}

function setHeader(target: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  for (const existing of Object.keys(target)) {
    if (existing.toLowerCase() === lower) delete target[existing];
  }
  target[name] = value;
}

function buildModelDiscovery(
  provider: Provider,
  baseUrl: string,
  baseHeaders: Record<string, string>,
  resolvedParams: Readonly<Record<string, string>>,
  exampleModels: readonly string[],
  auth: Auth,
  apiKey: string,
): ModelDiscoveryTarget | null {
  // OAuth providers (ChatGPT subscription, Kiro) discover models through their
  // own OAuth flows; the generic base_url + path rule does not apply to them.
  if (auth.type === 'chatgpt_oauth' || auth.type === 'kiro_oauth') return null;
  const md = provider.modelDiscovery;
  if (!md.enabled) return null;

  let url: string;
  if (md.url !== null) {
    url = resolveTemplate(md.url, resolvedParams);
  } else {
    const trimmedPath = md.path.trim();
    const path = trimmedPath === '' ? defaultModelsPath(auth.type) : trimmedPath;
    url = joinBasePath(baseUrl, path);
  }
  url = withQueryAuth(url, auth, apiKey);

  return {
    url,
    headers: Object.freeze({ ...baseHeaders }),
    envelope: resolveModelsEnvelope(auth.type, md.envelope),
    cacheTtlHours: md.cacheTtlHours,
    exampleModels,
  };
}

/** Append a `query`-authenticated key to a URL. Other auth types are untouched. */
function withQueryAuth(url: string, auth: Auth, apiKey: string): string {
  if (auth.type !== 'query') return url;
  const pair = `${encodeURIComponent(auth.headerName)}=${encodeURIComponent(apiKey)}`;
  const hashIndex = url.indexOf('#');
  const base = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : url.slice(hashIndex);
  return `${base}${base.includes('?') ? '&' : '?'}${pair}${hash}`;
}

/**
 * Resolve a provider + endpoint + credentials into everything needed to call it:
 * the messages URL, outbound headers, model-list endpoint, examples, and protocol hints.
 *
 * Throws `ModelConfigError` with a stable `code` when the provider/endpoint is
 * unknown, a required url_param is missing or malformed, the API key is empty,
 * or a `{model}` path placeholder was not filled.
 */
function resolveConnectionImpl(options: ResolveOptions, allowUnfilledModel: boolean): Connection {
  const provider: Provider =
    typeof options.provider === 'string' ? requireProvider(options.provider) : options.provider;

  if (!provider || !Array.isArray(provider.endpoints) || provider.endpoints.length === 0) {
    throw new ModelConfigError('INVALID_PROVIDER', 'Provider must define at least one endpoint');
  }

  let endpoint: ProviderEndpoint | undefined;
  if (options.endpoint !== undefined) {
    endpoint = provider.endpoints.find((e) => e.id === options.endpoint);
    if (!endpoint) {
      const known = provider.endpoints.map((e) => e.id).join(', ');
      throw new ModelConfigError(
        'ENDPOINT_NOT_FOUND',
        `Unknown endpoint "${options.endpoint}" for provider "${provider.id}". Known endpoints: ${known}`,
      );
    }
  } else if (provider.defaultEndpoint !== null) {
    endpoint = provider.endpoints.find((e) => e.id === provider.defaultEndpoint);
    if (!endpoint) {
      throw new ModelConfigError(
        'ENDPOINT_NOT_FOUND',
        `Provider "${provider.id}" declares default endpoint "${provider.defaultEndpoint}" which is not in its endpoints`,
      );
    }
  } else {
    endpoint = provider.endpoints[0];
  }
  if (!endpoint) {
    throw new ModelConfigError('INVALID_PROVIDER', `Provider "${provider.id}" has no usable endpoint`);
  }
  const auth = endpoint.auth ?? provider.auth;

  const apiKey = options.apiKey;
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new ModelConfigError('MISSING_API_KEY', 'apiKey must be a non-empty string');
  }

  // 1. Validate and collect the url_params this endpoint references.
  const resolvedParams: Record<string, string> = {};
  for (const id of paramsUsed(provider, endpoint)) {
    const decl = provider.urlParams.find((p) => p.id === id);
    if (!decl) continue;
    const value = (options.params?.[id] ?? '').trim();
    const label = decl.label.en || decl.label.zh || id;
    if (value === '') {
      throw new ModelConfigError('MISSING_PARAM', `Missing required URL parameter "${id}" (${label})`);
    }
    let pattern: RegExp;
    try {
      pattern = new RegExp(decl.pattern);
    } catch {
      throw new ModelConfigError(
        'INVALID_PROVIDER',
        `Provider "${provider.id}" has an invalid pattern for URL parameter "${id}": ${decl.pattern}`,
      );
    }
    if (!pattern.test(value)) {
      throw new ModelConfigError(
        'INVALID_PARAM',
        `Invalid value for URL parameter "${id}" (${label}): does not match ${decl.pattern}`,
      );
    }
    resolvedParams[id] = value;
  }

  // 2. Resolve the endpoint URLs (url_params first, then the `{model}` placeholder).
  const baseUrl = fillApiKey(resolveTemplate(endpoint.baseUrl, resolvedParams), apiKey);
  let messagesPath = fillApiKey(resolveTemplate(endpoint.messagesPath, resolvedParams), apiKey);
  if (messagesPath.includes('{model}')) {
    if (options.model === undefined || options.model === '') {
      if (!allowUnfilledModel) {
        throw new ModelConfigError(
          'MISSING_MODEL',
          `Endpoint "${endpoint.id}" of provider "${provider.id}" requires a model (its messages path contains {model})`,
        );
      }
    } else {
      messagesPath = fillModel(messagesPath, options.model);
    }
  }
  const url = withQueryAuth(joinBasePath(baseUrl, messagesPath), auth, apiKey);

  // 3. Build outbound headers: provider headers < endpoint headers < extra headers < auth header.
  const baseHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(provider.requiredHeaders)) {
    setHeader(baseHeaders, k, fillApiKey(resolveTemplate(v, resolvedParams), apiKey));
  }
  for (const [k, v] of Object.entries(endpoint.headers)) {
    setHeader(baseHeaders, k, fillApiKey(resolveTemplate(v, resolvedParams), apiKey));
  }
  for (const [k, v] of Object.entries(options.extraHeaders ?? {})) {
    setHeader(baseHeaders, k, fillApiKey(v, apiKey));
  }
  if (auth.type !== 'query') {
    setHeader(baseHeaders, auth.headerName, authHeaderValue(auth, apiKey));
  }

  const headers: Record<string, string> = { ...baseHeaders };
  setHeader(headers, 'content-type', 'application/json');

  // 4. Effective example models and model discovery target.
  const exampleModels =
    endpoint.exampleModels.length > 0
      ? [...endpoint.exampleModels]
      : [...provider.modelDiscovery.exampleModels];
  // The generic model-list endpoints are chat-model lists; non-chat families
  // rely on their curated `example_models` until family-specific discovery lands.
  const modelDiscovery =
    endpoint.family === 'chat'
      ? buildModelDiscovery(provider, baseUrl, baseHeaders, resolvedParams, exampleModels, auth, apiKey)
      : null;

  return Object.freeze({
    providerId: provider.id,
    providerName: provider.displayName,
    provider,
    endpointId: endpoint.id,
    endpoint,
    family: endpoint.family,
    transport: endpoint.transport,
    authType: auth.type,
    apiStyle: apiStyleFor(auth.type, endpoint.protocol, endpoint.apiStyle),
    protocol: endpoint.protocol,
    systemoneWire: endpoint.systemoneWire,
    apiKey,
    model: options.model ?? null,
    params: Object.freeze({ ...resolvedParams }),
    baseUrl,
    path: messagesPath,
    messagesPath,
    url,
    headers: Object.freeze(headers),
    modelDiscovery: modelDiscovery ? Object.freeze(modelDiscovery) : null,
    exampleModels: Object.freeze(exampleModels),
    exposeReasoning: provider.exposeReasoning,
    defaultReasoningEffort: provider.defaultReasoningEffort,
    injectMissingThinkingPlaceholder: provider.injectMissingThinkingPlaceholder,
    serverTools: provider.serverTools,
    forwardHeaders: provider.forwardHeaders,
  });
}

/**
 * Resolve a connection for model discovery, where a `{model}` path placeholder
 * does not matter (the model-list URL never contains it).
 */
export function resolveConnectionForDiscovery(options: ResolveOptions): Connection {
  return resolveConnectionImpl(options, true);
}

/**
 * Resolve a provider + endpoint + credentials into everything needed to call it:
 * the messages URL, outbound headers, model-list endpoint, examples, and protocol hints.
 *
 * Throws `ModelConfigError` with a stable `code` when the provider/endpoint is
 * unknown, a required url_param is missing or malformed, the API key is empty,
 * or a `{model}` path placeholder was not filled.
 */
export function resolveConnection(options: ResolveOptions): Connection {
  return resolveConnectionImpl(options, false);
}
