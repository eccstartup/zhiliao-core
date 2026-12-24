import { resolveConnectionForDiscovery } from './connection.js';
import { ModelConfigError } from './errors.js';
import type {
  Connection,
  FetchLike,
  ModelInfo,
  ModelsEnvelopeKind,
  ResolveOptions,
} from './types.js';

function invalid(message: string): never {
  throw new ModelConfigError('INVALID_RESPONSE', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseOpenAiEnvelope(root: Record<string, unknown>): ModelInfo[] {
  const data = root.data;
  if (!Array.isArray(data) || data.length === 0) {
    invalid('OpenAI envelope: expected a non-empty "data" array');
  }
  const models: ModelInfo[] = [];
  for (const item of data) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id : typeof item.model === 'string' ? item.model : null;
    if (id === null) continue;
    const displayName = typeof item.display_name === 'string' ? item.display_name : null;
    models.push({ id, displayName });
  }
  if (models.length === 0) invalid('OpenAI envelope: no model ids could be parsed');
  return models;
}

function parseGeminiEnvelope(root: Record<string, unknown>): ModelInfo[] {
  const arr = root.models;
  if (!Array.isArray(arr)) invalid('Gemini envelope: missing "models" array');
  const models: ModelInfo[] = [];
  for (const item of arr) {
    if (!isRecord(item)) continue;
    const name = typeof item.name === 'string' ? item.name : '';
    if (name === '') continue;
    const methods = item.supportedGenerationMethods;
    const supportsGenerate = Array.isArray(methods) && methods.some((m) => m === 'generateContent');
    if (!supportsGenerate) continue;
    const id = name.startsWith('models/') ? name.slice('models/'.length) : name;
    const displayName = typeof item.displayName === 'string' ? item.displayName : null;
    models.push({ id, displayName });
  }
  if (models.length === 0) invalid('Gemini envelope: no models supporting generateContent');
  return models;
}

function parseCloudflareEnvelope(root: Record<string, unknown>): ModelInfo[] {
  const arr = root.result;
  if (!Array.isArray(arr)) invalid('Cloudflare envelope: missing "result" array');
  const models: ModelInfo[] = [];
  for (const item of arr) {
    if (!isRecord(item)) continue;
    const task = item.task;
    if (!isRecord(task) || task.name !== 'Text Generation') continue;
    const name = item.name;
    if (typeof name !== 'string') continue;
    // Clef is a System One decision model, LoRA bases need an adapter — neither works on chat.
    if (name.startsWith('@cf/cloudflare/clef') || name.endsWith('-lora')) continue;
    models.push({ id: name, displayName: null });
  }
  if (models.length === 0) invalid('Cloudflare envelope: no text-generation chat models found');
  return models;
}

/**
 * Parse a provider's model-list response. Accepts raw JSON text or a parsed object.
 * Supports three envelope parsers (openai / gemini / cloudflare).
 */
export function parseModelsResponse(body: string | unknown, envelope: ModelsEnvelopeKind): ModelInfo[] {
  let parsed: unknown = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch (err) {
      throw new ModelConfigError(
        'INVALID_RESPONSE',
        `Response is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!isRecord(parsed)) invalid('Response must be a JSON object');
  switch (envelope) {
    case 'openai':
      return parseOpenAiEnvelope(parsed);
    case 'gemini':
      return parseGeminiEnvelope(parsed);
    case 'cloudflare':
      return parseCloudflareEnvelope(parsed);
    default:
      return invalid(`Unknown models envelope "${String(envelope)}"`);
  }
}

/** Fetch the model list for an already-resolved connection using its discovery config. */
export async function listModelsFromConnection(
  connection: Connection,
  fetchImpl?: FetchLike,
): Promise<ModelInfo[]> {
  const target = connection.modelDiscovery;
  if (!target) {
    throw new ModelConfigError(
      'MODEL_DISCOVERY_UNAVAILABLE',
      `Provider "${connection.providerId}" (endpoint "${connection.endpointId}") has no automatic model discovery; use exampleModels or pass a model explicitly`,
    );
  }
  const doFetch: FetchLike | undefined =
    fetchImpl ?? (globalThis as { fetch?: unknown }).fetch as FetchLike | undefined;
  if (typeof doFetch !== 'function') {
    throw new ModelConfigError(
      'MODEL_DISCOVERY_UNAVAILABLE',
      'No fetch implementation available; pass one as the second argument',
    );
  }
  const response = await doFetch(target.url, { method: 'GET', headers: { ...target.headers } });
  if (!response.ok) {
    throw new ModelConfigError('HTTP_ERROR', `Model discovery request failed with HTTP ${response.status}`);
  }
  const text = await response.text();
  return parseModelsResponse(text, target.envelope);
}

/** Resolve options and fetch the provider's model list in one call. */
export async function listModels(options: ResolveOptions, fetchImpl?: FetchLike): Promise<ModelInfo[]> {
  return listModelsFromConnection(resolveConnectionForDiscovery(options), fetchImpl);
}
