/**
 * URL templates and placeholders for provider presets.
 *
 * - User-supplied `urlParams` (`{account_id}`) are resolved once per connection.
 * - Reserved `{model}` (in `messagesPath`) and `{api_key}` (in header values) are
 *   filled from the explicit `model` / `apiKey` options.
 */

export const RESERVED_MODEL = 'model';
export const RESERVED_API_KEY = 'api_key';

function isIdent(name: string): boolean {
  return name.length > 0 && /^[a-z_]+$/.test(name);
}

/** All `{lowercase_ident}` placeholders in a template, in order of appearance. */
export function placeholders(template: string): string[] {
  const out: string[] = [];
  let rest = template;
  for (;;) {
    const start = rest.indexOf('{');
    if (start === -1) break;
    const after = rest.slice(start + 1);
    const end = after.indexOf('}');
    if (end === -1) break;
    const name = after.slice(0, end);
    if (isIdent(name)) {
      out.push(name);
      rest = after.slice(end + 1);
    } else {
      rest = after;
    }
  }
  return out;
}

/** Replace every `{key}` for keys present in `params`; unknown placeholders stay intact. */
export function resolveTemplate(template: string, params: Readonly<Record<string, string>>): string {
  let out = template;
  for (const key of Object.keys(params).sort()) {
    out = out.split(`{${key}}`).join(params[key] ?? '');
  }
  return out;
}

export function fillModel(template: string, model: string): string {
  return template.split(`{${RESERVED_MODEL}}`).join(model);
}

export function fillApiKey(template: string, apiKey: string): string {
  return template.split(`{${RESERVED_API_KEY}}`).join(apiKey);
}

/** Join a base URL and a path, normalizing slashes. */
export function joinBasePath(base: string, path: string): string {
  const trimmedBase = base.replace(/\/+$/, '');
  if (path.startsWith('/')) return `${trimmedBase}${path}`;
  return `${trimmedBase}/${path}`;
}
