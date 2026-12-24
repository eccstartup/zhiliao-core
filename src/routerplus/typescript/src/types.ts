/**
 * Public types for routerplus.
 *
 * All objects in the built-in catalog are frozen at runtime and typed as readonly.
 */

export type Language = 'zh' | 'zh-Hant' | 'en' | 'ja';

/** UI text available in four languages. The catalog always contains all four. */
export interface LocalizedText {
  readonly zh: string;
  readonly 'zh-Hant': string;
  readonly en: string;
  readonly ja: string;
}

export type Compatibility = 'verified' | 'partial' | 'untested';

/** UI grouping only: model vendor, subscription app, or API aggregator. */
export type ProviderCategory = 'first_party' | 'second_party' | 'aggregator';

/**
 * How the upstream authenticates and which wire dialect it speaks.
 *
 * - `api_key` — Anthropic Messages passthrough
 * - `openai_responses_api_key` — OpenAI Responses API
 * - `openai_chat_completions_api_key` — OpenAI Chat Completions API
 * - `gemini_api_key` — Google Gemini generateContent
 * - `gemini_interactions_api_key` — Google Gemini Interactions API
 * - `chatgpt_oauth` — ChatGPT subscription OAuth (Responses shape)
 * - `kiro_oauth` — Kiro / AWS CodeWhisperer OAuth
 */
export type AuthType =
  | 'api_key'
  | 'chatgpt_oauth'
  | 'kiro_oauth'
  | 'gemini_api_key'
  | 'openai_responses_api_key'
  | 'openai_chat_completions_api_key'
  | 'gemini_interactions_api_key'
  | 'bearer'
  | 'header'
  | 'query';

export type AuthHeaderFormat = 'raw' | 'bearer' | 'token' | 'key';

/**
 * `messages` = chat pipeline; `systemone` = decision protocol (/v1/systemone);
 * `other` = a non-chat family endpoint whose concrete wire shape is given by
 * the endpoint's `apiStyle` (e.g. `openai_embeddings`).
 */
export type EndpointProtocol = 'messages' | 'systemone' | 'other';

/** What kind of model API an endpoint exposes. Independent of `protocol`. */
export type EndpointFamily =
  | 'chat'
  | 'realtime'
  | 'speech_to_text'
  | 'speech_translation'
  | 'text_to_speech'
  | 'embeddings'
  | 'rerank'
  | 'image_generation'
  | 'image_edit'
  | 'video_generation'
  | 'music_generation'
  | 'moderation'
  | 'ocr'
  | '3d_generation'
  | 'other';

/** Transport used to reach an endpoint. */
export type EndpointTransport = 'http' | 'websocket';

/** Wire dialect of a System One endpoint. */
export type SystemoneWire = 'standard' | 'cloudflare_run';

/** Shape of a provider's model-list response. */
export type ModelsEnvelopeKind = 'openai' | 'gemini' | 'cloudflare';

/** Server-side tools executed natively by the upstream. */
export type ServerTool = 'web_search';

export type BalanceParser = 'deepseek' | 'openrouter' | 'json';
export type BalanceHttpMethod = 'GET' | 'POST';

export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Protocol family a caller must speak when sending a request to the resolved
 * upstream. Derived from the endpoint protocol plus the auth type.
 */
export type ChatApiStyle =
  | 'anthropic_messages'
  | 'openai_responses'
  | 'openai_chat_completions'
  | 'gemini_generate_content'
  | 'gemini_interactions'
  | 'systemone'
  | 'kiro_codewhisperer';

/**
 * Wire shape a caller speaks to the resolved upstream. Chat endpoints use the
 * translated protocol families above; non-chat endpoints use the endpoint's
 * explicit `api_style` string (e.g. `openai_embeddings`).
 */
export type ApiStyle = ChatApiStyle | (string & {});

/** Plain header map. Keys keep the spelling from the provider config. */
export type HeaderMap = Readonly<Record<string, string>>;

/** A value the user supplies when creating a connection; referenced as `{id}` in templates. */
export interface UrlParam {
  readonly id: string;
  readonly label: LocalizedText;
  readonly placeholder: LocalizedText | null;
  /** Regular expression the trimmed value must match. */
  readonly pattern: string;
}

export interface ProviderEndpoint {
  readonly id: string;
  readonly label: LocalizedText;
  readonly description: LocalizedText | null;
  /** API family; defaults to `chat` for documents that predate `family`. */
  readonly family: EndpointFamily;
  /** Transport; defaults to `http`. */
  readonly transport: EndpointTransport;
  readonly baseUrl: string;
  /** Canonical path template (alias of `messagesPath`). May include a query string. */
  readonly path: string;
  /** Backwards-compatible alias of `path`. */
  readonly messagesPath: string;
  readonly region: string | null;
  readonly billing: string | null;
  readonly protocol: EndpointProtocol;
  /** Exact wire API shape for non-chat families (e.g. `openai_embeddings`). */
  readonly apiStyle: string | null;
  /** Per-endpoint auth override; `null` means use the provider-level auth. */
  readonly auth: Auth | null;
  /** Overrides provider-level `modelDiscovery.exampleModels` when non-empty. */
  readonly exampleModels: readonly string[];
  readonly headers: HeaderMap;
  readonly systemoneWire: SystemoneWire;
  /** Official documentation URL that this endpoint config was verified against. */
  readonly sourceUrl: string | null;
  /** Date (YYYY-MM-DD) this endpoint config was verified. */
  readonly verifiedAt: string | null;
}

export interface Auth {
  readonly type: AuthType;
  readonly headerName: string;
  readonly headerFormat: AuthHeaderFormat;
}

export interface ModelDiscovery {
  readonly enabled: boolean;
  readonly path: string;
  /** Full URL used instead of `baseUrl + path` when present. May contain url_params. */
  readonly url: string | null;
  readonly cacheTtlHours: number;
  readonly exampleModels: readonly string[];
  /** Explicit response envelope; `null` = choose by auth type. */
  readonly envelope: ModelsEnvelopeKind | null;
}

export interface JsonBalanceSpec {
  readonly remaining: string;
  readonly used: string | null;
  readonly available: string | null;
  readonly divisor: number | null;
  readonly unit: string;
  readonly lowBelow: number | null;
}

export interface BalanceDiscovery {
  readonly enabled: boolean;
  readonly url: string;
  readonly method: BalanceHttpMethod;
  readonly parser: BalanceParser;
  readonly cacheTtlMinutes: number;
  readonly json: JsonBalanceSpec | null;
}

export interface Provider {
  readonly id: string;
  readonly displayName: LocalizedText;
  readonly description: LocalizedText | null;
  readonly homepage: string | null;
  readonly docsUrl: string | null;
  readonly apiKeyUrl: string | null;
  readonly compatibility: Compatibility;
  readonly compatibilityNotes: LocalizedText | null;
  readonly category: ProviderCategory;
  readonly urlParams: readonly UrlParam[];
  readonly endpoints: readonly ProviderEndpoint[];
  readonly defaultEndpoint: string | null;
  readonly auth: Auth;
  readonly requiredHeaders: HeaderMap;
  readonly forwardHeaders: readonly string[];
  readonly modelDiscovery: ModelDiscovery;
  readonly balanceDiscovery: BalanceDiscovery | null;
  /** OpenAI Responses translation only: expose upstream reasoning as thinking blocks. */
  readonly exposeReasoning: boolean;
  /** OpenAI Responses translation only: default reasoning effort when neither client nor slot sets one. */
  readonly defaultReasoningEffort: ReasoningEffort | null;
  /** Anthropic passthrough only: insert empty thinking placeholders into assistant messages. */
  readonly injectMissingThinkingPlaceholder: boolean;
  readonly serverTools: readonly ServerTool[];
}

/** Options accepted by `resolveConnection` / `listModels`. */
export interface ResolveOptions {
  /** Provider id (e.g. `deepseek`, `google_ai_studio`; hyphens are normalized) or a Provider object. */
  readonly provider: string | Provider;
  /** API key, or an OAuth access token for OAuth providers. Must be non-empty. */
  readonly apiKey: string;
  /** Endpoint id. Defaults to `provider.defaultEndpoint`. */
  readonly endpoint?: string;
  /** Model id. Required when the endpoint path contains `{model}` (e.g. Gemini, System One). */
  readonly model?: string;
  /** Values for the provider's `urlParams` (e.g. `account_id`). */
  readonly params?: Readonly<Record<string, string>>;
  /** Extra outbound headers. Override provider headers case-insensitively; the auth header still wins. */
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

/** Ready-to-use model discovery request for a resolved connection. */
export interface ModelDiscoveryTarget {
  readonly url: string;
  /** Auth + required + endpoint + extra headers (no content-type). */
  readonly headers: HeaderMap;
  readonly envelope: ModelsEnvelopeKind;
  readonly cacheTtlHours: number;
  readonly exampleModels: readonly string[];
}

/** Result of resolving a provider + endpoint + credentials into concrete connection details. */
export interface Connection {
  readonly providerId: string;
  readonly providerName: LocalizedText;
  readonly provider: Provider;
  readonly endpointId: string;
  readonly endpoint: ProviderEndpoint;
  readonly family: EndpointFamily;
  readonly transport: EndpointTransport;
  readonly authType: AuthType;
  readonly apiStyle: ApiStyle;
  readonly protocol: EndpointProtocol;
  readonly systemoneWire: SystemoneWire;
  readonly apiKey: string;
  readonly model: string | null;
  /** Only the url params actually used by the chosen endpoint (trimmed). */
  readonly params: Readonly<Record<string, string>>;
  readonly baseUrl: string;
  /** Canonical resolved path (alias of `messagesPath`). */
  readonly path: string;
  readonly messagesPath: string;
  /** Full URL for the messages call (baseUrl + messagesPath, params and `{model}` filled). */
  readonly url: string;
  /** Outbound headers for a messages call, including `content-type: application/json`. */
  readonly headers: HeaderMap;
  /** Model list endpoint, or `null` when discovery is unavailable/disabled. */
  readonly modelDiscovery: ModelDiscoveryTarget | null;
  readonly exampleModels: readonly string[];
  readonly exposeReasoning: boolean;
  readonly defaultReasoningEffort: ReasoningEffort | null;
  readonly injectMissingThinkingPlaceholder: boolean;
  readonly serverTools: readonly ServerTool[];
  readonly forwardHeaders: readonly string[];
}

export interface ModelInfo {
  readonly id: string;
  readonly displayName: string | null;
}

export interface ModelMatch {
  readonly providerId: string;
  readonly providerName: string;
  readonly model: string;
}

/** Minimal subset of the Fetch API used by `listModels`; pass any implementation as the second argument. */
export interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string> },
) => Promise<FetchResponseLike>;
