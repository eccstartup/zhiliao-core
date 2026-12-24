/**
 * Built-in Connection Catalog template: one connection per built-in provider
 * endpoint (provider / endpoint / URL selection metadata only).
 *
 * Every template has an empty `api_key` and no `model`. Applications can call
 * `listConnectionCatalogTemplate()` to present the common APIs for selection.
 */

import { parseConnectionCatalog, type ConnectionCatalogEntry } from './config.js';
import { CONNECTION_TEMPLATE_CONFIG } from './generated/connection-template.js';

const CONNECTION_TEMPLATE: readonly ConnectionCatalogEntry[] =
  parseConnectionCatalog(CONNECTION_TEMPLATE_CONFIG);

/** All built-in Connection Catalog template entries, frozen in catalog order. */
export function listConnectionCatalogTemplate(): readonly ConnectionCatalogEntry[] {
  return CONNECTION_TEMPLATE;
}
