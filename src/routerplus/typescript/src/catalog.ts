import { parseProviderCatalog } from './config.js';
import { CATALOG_CONFIG } from './generated/catalog.js';
import { ModelConfigError } from './errors.js';
import type { Language, LocalizedText, ModelMatch, Provider } from './types.js';

/** Normalize a provider id: trim, lowercase, turn hyphens into underscores. */
export function normalizeProviderId(id: string): string {
  return id.trim().toLowerCase().replace(/-/g, '_');
}

/** Where the currently active provider catalog came from. */
export type CatalogSource = 'bundled' | 'network' | 'cache' | 'custom';

/**
 * Descriptive metadata for the currently active provider catalog. The providers
 * themselves are exposed by `providers`, `getProvider`, `resolveConnection`, ...
 */
export interface CatalogSnapshot {
  readonly source: CatalogSource;
  readonly url: string | null;
  /** Unix time in seconds when this snapshot was fetched/written. */
  readonly fetchedAt: number | null;
  readonly etag: string | null;
  readonly revision: string | null;
  /** True when the last refresh failed and an older snapshot is being served. */
  readonly stale: boolean;
  /** Message of the last refresh error, if any. */
  readonly error: string | null;
  readonly providerCount: number;
  readonly endpointCount: number;
}

/** Options describing where an installed catalog came from (used by the remote loader). */
export interface CatalogInstallMeta {
  readonly source?: CatalogSource;
  readonly url?: string | null;
  readonly fetchedAt?: number | null;
  readonly etag?: string | null;
  readonly revision?: string | null;
  readonly stale?: boolean;
  readonly error?: string | null;
}

interface ActiveCatalog {
  readonly providers: readonly Provider[];
  readonly byId: ReadonlyMap<string, Provider>;
  readonly snapshot: CatalogSnapshot;
}

function buildIndex(providers: readonly Provider[]): ReadonlyMap<string, Provider> {
  const map = new Map<string, Provider>();
  for (const provider of providers) {
    map.set(provider.id, provider);
    map.set(normalizeProviderId(provider.id), provider);
  }
  return map;
}

function makeSnapshot(
  providers: readonly Provider[],
  meta: CatalogInstallMeta,
  source: CatalogSource,
): CatalogSnapshot {
  return Object.freeze({
    source: meta.source ?? source,
    url: meta.url ?? null,
    fetchedAt: meta.fetchedAt ?? null,
    etag: meta.etag ?? null,
    revision: meta.revision ?? null,
    stale: meta.stale ?? false,
    error: meta.error ?? null,
    providerCount: providers.length,
    endpointCount: providers.reduce((sum, p) => sum + p.endpoints.length, 0),
  });
}

function makeActive(providers: readonly Provider[], meta: CatalogInstallMeta, source: CatalogSource): ActiveCatalog {
  return {
    providers,
    byId: buildIndex(providers),
    snapshot: makeSnapshot(providers, meta, source),
  };
}

const BUNDLED_PROVIDERS: readonly Provider[] = parseProviderCatalog(CATALOG_CONFIG);

let active: ActiveCatalog = makeActive(BUNDLED_PROVIDERS, {}, 'bundled');

/**
 * All providers in the currently active catalog (alphabetical order, frozen).
 *
 * This is a live binding: after `installProviderCatalog` / `refreshProviderCatalog`
 * it points at the newly installed providers. Destructure/copy it if you need a
 * stable snapshot of a previous catalog.
 */
export let providers: readonly Provider[] = active.providers;

/** Metadata for the catalog currently used by the lookup/resolve functions. */
export function catalogSnapshot(): CatalogSnapshot {
  return active.snapshot;
}

/**
 * Make a provider catalog document active.
 *
 * The input is the shared snake_case catalog format (`{ schema_version: 1,
 * providers: [...] }` or a bare array of provider presets). Everything keeps
 * using the same lookup functions; they simply see the new data from now on.
 * Parse/validation failures leave the previous catalog untouched.
 */
export function installProviderCatalog(input: unknown, meta: CatalogInstallMeta = {}): CatalogSnapshot {
  const parsed = parseProviderCatalog(input);
  return installProviderCatalogProviders(parsed, meta);
}

/**
 * Low-level variant of `installProviderCatalog` for an already-decoded provider
 * list. Used by the remote loader (which may obtain providers from a parse).
 */
export function installProviderCatalogProviders(
  list: readonly Provider[],
  meta: CatalogInstallMeta = {},
  source: CatalogSource = 'custom',
): CatalogSnapshot {
  const next = makeActive(list, meta, source);
  active = next;
  providers = next.providers;
  return next.snapshot;
}

/** Restore the provider catalog bundled with this package. */
export function resetProviderCatalog(): CatalogSnapshot {
  return installProviderCatalogProviders(BUNDLED_PROVIDERS, {}, 'bundled');
}

/**
 * Look up a provider by id. Ids are case-insensitive and accept hyphens in place
 * of underscores (`google-ai-studio` → `google_ai_studio`).
 */
export function getProvider(id: string): Provider | undefined {
  return active.byId.get(id) ?? active.byId.get(normalizeProviderId(id));
}

/** Like `getProvider`, but throws `PROVIDER_NOT_FOUND` when the id is unknown. */
export function requireProvider(id: string): Provider {
  const provider = getProvider(id);
  if (!provider) {
    throw new ModelConfigError(
      'PROVIDER_NOT_FOUND',
      `Unknown provider "${id}". Known providers: ${providerIds().join(', ')}`,
    );
  }
  return provider;
}

/** Provider ids in catalog order. */
export function providerIds(): string[] {
  return active.providers.map((p) => p.id);
}

/** Pick one language from a `LocalizedText` (defaults to English). */
export function localizedText(text: LocalizedText, language: Language = 'en'): string {
  return text[language];
}

/**
 * Search the example models shipped with the currently active catalog.
 * Case-insensitive substring match; an empty query returns every known example.
 */
export function findModels(query: string): ModelMatch[] {
  const needle = query.trim().toLowerCase();
  const matches: ModelMatch[] = [];
  for (const provider of active.providers) {
    const seen = new Set<string>();
    const all = [...provider.modelDiscovery.exampleModels, ...provider.endpoints.flatMap((e) => e.exampleModels)];
    for (const model of all) {
      if (seen.has(model)) continue;
      seen.add(model);
      if (needle === '' || model.toLowerCase().includes(needle)) {
        matches.push({ providerId: provider.id, providerName: provider.displayName.en, model });
      }
    }
  }
  return matches;
}
