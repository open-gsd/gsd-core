/**
 * Secrets handling — masking convention for API keys and other
 * credentials managed via /gsd-settings-integrations (ADR-457 build-at-publish:
 * bin/lib/secrets.cjs is built from this TypeScript source).
 *
 * This module does not read the filesystem.
 */

/** The config fields that accept a string API key (docs/CONFIGURATION.md, "Search API keys"). */
export const SECRET_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'brave_search',
  'firecrawl',
  'exa_search',
  'tavily_search',
  'ref_search',
  'perplexity',
  'jina',
  'serply_search',
  'keenable_search',
]);

/**
 * True when the dot path starts at a key field: a value held inside one is the key too. Key fields
 * are top-level only, so the same name further down (`agent_skills.jina`) is a normal key.
 */
export function isSecretKey(keyPath: string): boolean {
  return SECRET_CONFIG_KEYS.has(keyPath.split('.')[0]);
}

/** Scalar types that stringify meaningfully. */
type MaskableValue = string | number | boolean | null | undefined;

export function maskSecret(value: MaskableValue): string {
  if (value === null || value === undefined || value === '')
    return '(unset)';
  // #7417: String() of an array or object would keep the tail of a key held inside it.
  if (typeof value === 'object')
    return '****';
  const s = String(value);
  if (s.length < 8)
    return '****';
  return '****' + s.slice(-4);
}

/** `true`/`false` on a secret key are switches, not keys, so they stay readable. */
export function maskIfSecret(keyPath: string, value: MaskableValue): MaskableValue {
  return isSecretKey(keyPath) && typeof value !== 'boolean' ? maskSecret(value) : value;
}

/** A shallow copy of a config object, safe to print: each top-level key goes through maskIfSecret. */
export function maskConfigSecrets(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [key, maskIfSecret(key, value as MaskableValue)]),
  );
}
