import { AUTH_TYPES, paramsUsed } from './connection.js';
import { placeholders, RESERVED_API_KEY, RESERVED_MODEL } from './template.js';
import type { Provider } from './types.js';

const AUTH_TYPE_SET = new Set<string>(AUTH_TYPES);
const ENDPOINT_PROTOCOLS = new Set(['messages', 'systemone', 'other']);
const ENDPOINT_FAMILIES = new Set([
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
]);
const ENDPOINT_TRANSPORTS = new Set(['http', 'websocket']);
const SYSTEMONE_WIRES = new Set(['standard', 'cloudflare_run']);
const ENVELOPES = new Set(['openai', 'gemini', 'cloudflare']);
const BALANCE_PARSERS = new Set(['deepseek', 'openrouter', 'json']);
const BALANCE_UNITS = new Set(['USD', 'CNY', 'tokens', 'credits']);
const SERVER_TOOLS = new Set(['web_search']);

/** Validate the `$`-rooted JSON path subset (e.g. `$.data.list[0].n`). */
export function validateJsonPath(path: string): string | null {
  if (!path.startsWith('$')) return `path must start with $: ${path}`;
  const rest = path.slice(1);
  let i = 0;
  let segments = 0;
  while (i < rest.length) {
    const ch = rest[i];
    if (ch === '.') {
      const start = i + 1;
      let j = start;
      while (j < rest.length && /[A-Za-z0-9_-]/.test(rest[j] ?? '')) j += 1;
      if (j === start) return `empty field name in ${path}`;
      segments += 1;
      i = j;
    } else if (ch === '[') {
      const close = rest.indexOf(']', i);
      if (close === -1) return `unclosed [ in ${path}`;
      const inner = rest.slice(i + 1, close);
      if (!/^\d+$/.test(inner)) return `bad index in ${path}`;
      segments += 1;
      i = close + 1;
    } else {
      return `unexpected character in ${path}`;
    }
  }
  if (segments > 16) return `path too deep: ${path}`;
  return null;
}

/**
 * Validate the cross-field constraints that the provider schema cannot express.
 * Returns a list of human-readable problems; an empty list means valid.
 */
export function validateProvider(provider: Provider): string[] {
  const problems: string[] = [];
  const fail = (msg: string): void => {
    problems.push(msg);
  };

  if (!provider.id || provider.id.trim() === '') fail('id must be non-empty');
  if (!provider.endpoints || provider.endpoints.length === 0) fail('endpoints must contain at least one endpoint');
  if (!AUTH_TYPE_SET.has(provider.auth.type)) fail(`invalid auth.type "${provider.auth.type}"`);
  if (!provider.auth.headerName) fail('auth.header_name must be non-empty');
  if (
    provider.auth.headerFormat !== 'raw' &&
    provider.auth.headerFormat !== 'bearer' &&
    provider.auth.headerFormat !== 'token' &&
    provider.auth.headerFormat !== 'key'
  ) {
    fail(`invalid auth.header_format "${provider.auth.headerFormat}"`);
  }

  // Endpoint ids unique + default endpoint exists.
  const endpointIds = new Set<string>();
  for (const e of provider.endpoints) {
    if (!e.id) fail('endpoint id must be non-empty');
    if (endpointIds.has(e.id)) fail(`endpoint id "${e.id}" is duplicated`);
    endpointIds.add(e.id);
    if (!ENDPOINT_PROTOCOLS.has(e.protocol)) fail(`endpoint "${e.id}": invalid protocol "${e.protocol}"`);
    if (!SYSTEMONE_WIRES.has(e.systemoneWire)) fail(`endpoint "${e.id}": invalid systemone_wire "${e.systemoneWire}"`);
    if (!ENDPOINT_FAMILIES.has(e.family)) fail(`endpoint "${e.id}": invalid family "${e.family}"`);
    if (!ENDPOINT_TRANSPORTS.has(e.transport)) fail(`endpoint "${e.id}": invalid transport "${e.transport}"`);
    if (e.family !== 'chat' && (e.apiStyle === null || e.apiStyle.trim() === '')) {
      fail(`endpoint "${e.id}": non-chat family "${e.family}" requires api_style`);
    }
    if (e.protocol === 'other' && (e.apiStyle === null || e.apiStyle.trim() === '')) {
      fail(`endpoint "${e.id}": protocol other requires api_style`);
    }
    if (e.auth !== null) {
      if (!AUTH_TYPE_SET.has(e.auth.type)) fail(`endpoint "${e.id}": invalid auth.type "${e.auth.type}"`);
      if (!e.auth.headerName) fail(`endpoint "${e.id}": auth.header_name must be non-empty`);
    }
  }
  if (provider.defaultEndpoint !== null && !endpointIds.has(provider.defaultEndpoint)) {
    fail(`default_endpoint "${provider.defaultEndpoint}" is not one of endpoints[].id`);
  }
  if (provider.modelDiscovery.envelope !== null && !ENVELOPES.has(provider.modelDiscovery.envelope)) {
    fail(`invalid model_discovery.envelope "${provider.modelDiscovery.envelope}"`);
  }
  if (!Number.isInteger(provider.modelDiscovery.cacheTtlHours) || provider.modelDiscovery.cacheTtlHours < 0) {
    fail('model_discovery.cache_ttl_hours must be a non-negative integer');
  }

  // 1. url_params declarations.
  const declared = new Set<string>();
  for (const param of provider.urlParams) {
    const okIdent = /^[a-z_]+$/.test(param.id);
    if (!okIdent || param.id === RESERVED_MODEL || param.id === RESERVED_API_KEY) {
      fail(`url_params "${param.id}": id must use lowercase letters and underscores only, and cannot be the reserved name model / api_key`);
    }
    if (declared.has(param.id)) fail(`url_params "${param.id}" is declared more than once`);
    try {
      new RegExp(param.pattern);
    } catch {
      fail(`url_params "${param.id}": pattern is not a valid regular expression`);
    }
    declared.add(param.id);
  }

  // 2. Every placeholder is declared, or a reserved name in its allowed place.
  const check = (where: string, template: string, allow?: string): void => {
    for (const name of placeholders(template)) {
      if (declared.has(name) || (allow !== undefined && allow === name)) continue;
      fail(`${where}: placeholder {${name}} is not declared in url_params or is not allowed here`);
    }
  };
  for (const e of provider.endpoints) {
    const endpointAuth = e.auth ?? provider.auth;
    if (e.protocol === 'systemone' && endpointAuth.type !== 'api_key') {
      fail(`endpoint "${e.id}": protocol systemone is only allowed when auth.type = api_key`);
    }
    if (e.systemoneWire !== 'standard' && e.protocol !== 'systemone') {
      fail(`endpoint "${e.id}": systemone_wire is only allowed on protocol: systemone endpoints`);
    }
    // Any endpoint may place `{model}` or `{api_key}` in its path/base_url.
    for (const name of placeholders(e.baseUrl)) {
      if (name !== RESERVED_API_KEY && !declared.has(name)) {
        fail(`endpoint "${e.id}" base_url: placeholder {${name}} is not declared in url_params or is not allowed here`);
      }
    }
    for (const name of placeholders(e.path)) {
      if (name !== RESERVED_MODEL && name !== RESERVED_API_KEY && !declared.has(name)) {
        fail(`endpoint "${e.id}" path: placeholder {${name}} is not declared in url_params or is not allowed here`);
      }
    }
    for (const [k, v] of Object.entries(e.headers)) check(`endpoint "${e.id}" header ${k}`, v, RESERVED_API_KEY);
  }
  for (const [k, v] of Object.entries(provider.requiredHeaders)) check(`required_headers ${k}`, v, RESERVED_API_KEY);
  if (provider.modelDiscovery.url !== null) check('model_discovery.url', provider.modelDiscovery.url);

  // 3. balance_discovery.
  if (provider.balanceDiscovery !== null) {
    const b = provider.balanceDiscovery;
    if (!BALANCE_PARSERS.has(b.parser)) fail(`balance_discovery: unknown parser "${b.parser}"`);
    if (b.parser === 'json') {
      if (b.json === null) {
        fail('balance_discovery: parser json requires json extraction rules');
      } else {
        const j = b.json;
        const paths: Array<[string, string | null]> = [
          ['remaining', j.remaining],
          ['used', j.used],
          ['available', j.available],
        ];
        for (const [name, path] of paths) {
          if (path === null) continue;
          const err = validateJsonPath(path);
          if (err !== null) fail(`balance_discovery.json.${name}: ${err}`);
        }
        if (j.divisor !== null && !(Number.isFinite(j.divisor) && j.divisor > 0)) {
          fail('balance_discovery.json.divisor must be a positive number');
        }
        if (!BALANCE_UNITS.has(j.unit)) {
          fail(`balance_discovery.json.unit must be one of ${[...BALANCE_UNITS].join(' / ')}`);
        }
      }
    } else if (b.json !== null) {
      fail('balance_discovery.json is only allowed together with parser: json');
    }
  }

  // 4. server_tools.
  if (provider.serverTools.length > 0 && provider.auth.type !== 'api_key') {
    fail('server_tools is only allowed when auth.type = api_key (translated upstreams drop server tools)');
  }
  const seenTools = new Set<string>();
  for (const tool of provider.serverTools) {
    if (!SERVER_TOOLS.has(tool)) fail(`server_tools: unknown tool "${tool}"`);
    if (seenTools.has(tool)) fail(`server_tools: "${tool}" is declared more than once`);
    seenTools.add(tool);
  }

  // 5. Every declared url_param is actually used by at least one endpoint.
  for (const param of provider.urlParams) {
    if (!provider.endpoints.some((e) => paramsUsed(provider, e).includes(param.id))) {
      fail(`url_params "${param.id}" is declared but no endpoint uses it`);
    }
  }

  return problems;
}
