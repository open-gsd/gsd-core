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

/** A credential word, or a name written as one word that ends in one (#7525). */
const CREDENTIAL_END = /(?:apikeys?|secrets?|passwords?|passwd|passphrases?|passcodes?|credentials?|authorization|(?:access|auth|bearer|refresh|api|github|gitlab)tokens?|(?:private|secret|access|ssh|signing|encryption|auth)keys?)$/;
/** With one of these in the name, `token` counts something (`max_token`), and so does `tokens`. */
const LIMIT_WORDS = /^(?:max|min|num|total|count|limit|window|budget|zone)$/;
/** `tokens` is also a count with one of these (`output_tokens`); a `prompt_token` string can be a key. */
const USAGE_WORDS = /^(?:context|prompt|input|output|cache|cached|reasoning|thinking|completion)$/;
/** Sections whose entries are named by an agent, so an entry's own name says nothing about its value. */
const AGENT_MAPS: ReadonlySet<string> = new Set(['agent_skills', 'model_overrides', 'agent_tools']);

/** The words of a name, however they are joined. A trailing number is not a word (`apikey2`). */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((word) => word.replace(/\d+$/, ''))
    .filter(Boolean);
}

/**
 * Is this a name a credential is kept under? Judged by its words (camelCase, snake_case, kebab-case,
 * spaces): `api key` anywhere, and the other credential words at the end, `_value` aside. A name that
 * says where a key is (`api_key_env`, `api_key_file`) or turns one off (`no-password`) is not one.
 */
function isCredentialName(name: string): boolean {
  const words = wordsOf(name);
  if (/^values?$/.test(words.at(-1) ?? '')) words.pop();
  const last = words.at(-1) ?? '';
  if (words[0] === 'no' || /^(?:env|file|path|dir|name)$/.test(last)) return false;
  if (CREDENTIAL_END.test(last) || /^(?:bearer|auth|pat)$/.test(last)) return true;
  if (words.some((word, i) => /^(?:api|access|secret|private|ssh|signing|encryption|auth)$/.test(word) && /^(?:api)?keys?$/.test(words[i + 1] ?? ''))) return true;
  if (words.some((word) => LIMIT_WORDS.test(word))) return false;
  // `tokens` alone is a count (`--tokens 500`).
  return last === 'token' || (last === 'tokens' && words.length > 1 && !words.some((word) => USAGE_WORDS.test(word)));
}

/** A value that only names where a key comes from (`$KEY`, `${KEY}`, `$(…)`) holds none. */
const REFERENCE = /^(?:\$\w+|\$\{\w+\}|\$\((?:[^()]|\([^()]*\))*\))$/;
const VARIABLE = /^(?:\$\w+|\$\{\w+\})$/;

/** A member of a JSON object written inside a string, its quotes escaped or not. */
const JSON_MEMBER = /((\\{0,3}")([A-Za-z][\w.-]{0,80})\2\s{0,8}:\s{0,8}\2)((?:(?!\2)(?:\\[\s\S]|[^\\])){0,4096})(?=\2)/g;
/** Everything after `://`, up to white space, a quote or the next `scheme://`. */
const URL_REST = /:\/\/((?:(?![A-Za-z][\w+.-]{0,30}:\/\/)[^\s"'<>`])+)/g;
/** `name=`, after any character that is no part of a name. */
const ASSIGNMENT = /(?<![\w.[\]-])(-{0,2}[A-Za-z_][\w.[\]-]*)=/g;
/** A flag followed by another word. */
const FLAG = /(?<![^\s"'`(=;|[])(--?[A-Za-z][\w-]*)(?=\s)/g;
/** `Bearer`, `Basic` or a bare `name:` (a request header, or prose). */
const LOOSE = /(?<![\w.-])(?:(?:[Bb]earer|BEARER|Basic)(?=\s)|([A-Za-z][\w-]*):)/g;
/** A name in capitals that ends in `_KEY` or `_PWD` (`OPENAI_KEY`, `MYSQL_PWD`). */
// phase-id-owner: names of environment variables, not phase ids
const CAPITAL_KEY = /^[A-Z][A-Z0-9_]*_(?:KEY|PWD)$/;
const SHORT_FLAGS: ReadonlySet<string> = new Set(['k', 'key', 'pass', 'auth']);
/** One shell word: its quoted spans, `$(…)` and escapes belong to it. */
const WORD = /(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\$\((?:[^()]|\([^()]*\))*\)|\\[\s\S]|\$(?!\()|[^\s"'\\$])*/y;

/** The user info of a URL masked: the password, or the whole of it when it has none. */
function maskUrl(whole: string, rest: string): string {
  const authority = /^[^/?#]*/.exec(rest)?.[0] ?? '';
  let at = authority.lastIndexOf('@');
  // A password that holds `/`, `?` or `#`: the colon is followed by something that is no port.
  if (at < 0 && !authority.startsWith('[') && /:(?!\d+$)/.test(authority)) at = rest.lastIndexOf('@');
  if (at < 0) return whole;
  const info = rest.slice(0, at);
  const tail = rest.slice(at);
  const colon = info.indexOf(':');
  const user = colon < 0 ? info : info.slice(0, colon);
  const password = colon < 0 ? '' : info.slice(colon + 1);
  if (password === '' || password === 'x-oauth-basic') {
    if (user === '' || user === 'git' || REFERENCE.test(user)) return whole;
    return `://${maskSecret(user)}${info.slice(user.length)}${tail}`;
  }
  return REFERENCE.test(password) ? whole : `://${user}:${maskSecret(password)}${tail}`;
}

/** A value masked, inside its quotes when one pair holds the whole of it. */
function maskValue(value: string): string {
  const quote = value.length > 1 && (value[0] === '"' || value[0] === "'") && value.indexOf(value[0], 1) === value.length - 1 ? value[0] : '';
  const inner = quote ? value.slice(1, -1) : value;
  return inner === '' || REFERENCE.test(inner) ? value : `${quote}${maskSecret(inner)}${quote}`;
}

/** `user:password` with the password masked; `1000:1000` is a user and a group. */
function maskPassword(value: string): string {
  const quote = /^(["']).*\1$/s.test(value) ? value[0] : '';
  const inner = quote ? value.slice(1, -1) : value;
  const colon = inner.indexOf(':');
  return colon < 0 || /^\d+:\d+$/.test(inner) ? value : `${quote}${inner.slice(0, colon + 1)}${maskValue(inner.slice(colon + 1))}${quote}`;
}

/** Where a value stands and what is printed for it. */
type Found = [start: number, end: number, shown: string] | null;

/** The text with the value that each match of `form` leads to replaced. */
function maskAfter(text: string, form: RegExp, find: (match: RegExpExecArray, after: number) => Found): string {
  let out = '';
  let done = 0;
  for (const match of text.matchAll(form)) {
    if (match.index < done) continue;
    const found = find(match, match.index + match[0].length);
    if (!found || found[0] < done) continue;
    out += text.slice(done, found[0]) + found[2];
    done = found[1];
  }
  return out + text.slice(done);
}

/** The shell word at `start` masked; the rest of the string when a quote in it stays open. */
function maskWord(text: string, start: number, mask: (value: string) => string): Found {
  WORD.lastIndex = start;
  const value = WORD.exec(text)?.[0] ?? '';
  const end = start + value.length;
  if (text[end] === '"' || text[end] === "'" || text.startsWith('$(', end)) return [start, text.length, maskSecret(text.slice(start))];
  return [start, end, mask(value)];
}

/**
 * For the loose forms: the next token, masked only when it has the shape of a key. `seen.to` ends the
 * part already known to hold none, so that text full of names is not read again from each one.
 */
function maskShaped(text: string, from: number, seen: { to: number }): Found {
  const lead = /\s*(?:(?:bearer|basic|token|apikey)\s+)?["']?/iy;
  lead.lastIndex = from;
  const start = from + (lead.exec(text)?.[0].length ?? 0);
  if (start < seen.to || text[start] === '$') return null;
  const token = /[^\s"'`,;()<>]*/y;
  token.lastIndex = start;
  const read = token.exec(text)?.[0] ?? '';
  const value = read.replace(/(?<![.!?:])[.!?:]+$/, '');
  // Every later start up to the last `//` has it too, and no part of a shapeless token has the shape.
  if (value.includes('//')) seen.to = start + value.lastIndexOf('//') + 1;
  else if (!/\d/.test(value) && !(/[a-z]/.test(value) && /.[A-Z]/.test(value))) seen.to = start + read.length;
  else if (value.length >= 8) return [start, start + value.length, maskSecret(value)];
  return null;
}

/**
 * A string with the usual forms of a key masked: `name=value`, `--name value`, JSON members, a URL's
 * user info, and, for a value shaped like a key, `name: value`, `Bearer value` and `-k value`. A name
 * has to be a credential name. A value that only names a variable (`$KEY`, `$(…)`) stays. In prose,
 * the `--name` flags and the loose forms are left as written.
 */
function maskWithin(input: string, prose = false): string {
  const seen = { to: 0 };
  let text = input
    .replace(JSON_MEMBER, (whole: string, head: string, _quote: string, name: string, value: string) =>
      isCredentialName(name) && value !== '' && !REFERENCE.test(value) ? head + maskSecret(value) : whole)
    .replace(URL_REST, maskUrl);
  text = maskAfter(text, ASSIGNMENT, (match, from) => {
    const name = match[1].replace(/^(?:-D|-+)/, '');
    const flag = name !== match[1];
    if (prose && flag && !match[1].startsWith('-D')) return null;
    const before = text[match.index - 1];
    const query = before === '?' || before === '&';
    // `--user=name:password`: the password alone is the key.
    if (flag && name === 'user') return maskWord(text, from, maskPassword);
    if (!isCredentialName(name) && !CAPITAL_KEY.test(name) && !(query && name === 'key') && !(flag && SHORT_FLAGS.has(name))) return null;
    // `"NAME=a b"`: the quote ahead of the name ends the value.
    const close = before === '"' || before === "'" ? text.indexOf(before, from) : -1;
    if (close >= 0) return [from, close, maskValue(text.slice(from, close))];
    if (query && text[from] !== '"' && text[from] !== "'") {
      const rest = /[^&#\s"'`]*/y;
      rest.lastIndex = from;
      const value = rest.exec(text)?.[0] ?? '';
      return [from, from + value.length, maskValue(value)];
    }
    return maskWord(text, from, maskValue);
  });
  if (prose) return text;
  text = maskAfter(text, FLAG, (match, from) => {
    const name = match[1].replace(/^-+/, '');
    const user = name === 'u' || name === 'user';
    if (!user && !SHORT_FLAGS.has(name) && !isCredentialName(name)) return null;
    const gap = /\s+(?:--\s+)?/y;
    gap.lastIndex = from;
    const start = from + (gap.exec(text)?.[0].length ?? 0);
    // The next long flag or the end of the command: this flag has no value.
    const none = /(?:--[A-Za-z][\w-]*|&&|\|\|?|;)(?=[\s=]|$)/y;
    none.lastIndex = start;
    if (none.test(text)) return null;
    if (match[1] === '-k') return maskShaped(text, start, { to: 0 });
    return maskWord(text, start, user ? maskPassword : maskValue);
  });
  return maskAfter(text, LOOSE, (match, from) => (match[1] === undefined || isCredentialName(match[1]) ? maskShaped(text, from, seen) : null));
}

/**
 * A path through a key field: one of the listed fields at top level, where a value of any type
 * other than a switch is the key or holds it. The same name further down (`agent_skills.jina`,
 * `search.brave_search`) is a normal key.
 */
function isKeyField(segments: readonly string[]): boolean {
  return segments.length > 0 && SECRET_CONFIG_KEYS.has(segments[0].toLowerCase());
}

/** A path through a credential name, at any depth. An agent map's entry name is not one. */
function hasCredentialName(segments: readonly string[]): boolean {
  return segments.some((segment, i) => !(i === 1 && AGENT_MAPS.has(segments[0])) && isCredentialName(segment));
}

/** True when the value at this dot path is, or is held inside, a key. */
export function isSecretKey(keyPath: string): boolean {
  const segments = keyPath.split('.');
  return isKeyField(segments) || hasCredentialName(segments);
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

/** Settings that hold text for people to read, such as the body of a public pull request. */
const PROSE_SETTINGS = ['ship.pr_body_sections'];

/**
 * The value at `segments`, safe to print. `true`/`false` are switches, not keys, so they stay
 * readable. In a key field and under a credential name everything else but null is masked, an
 * object or list as a whole. Anywhere else a string has the keys written inside it
 * masked (maskWithin), sections and lists are walked, and one with nothing to mask is returned as
 * it is.
 */
function maskAt(segments: readonly string[], value: unknown, prose = true): unknown {
  if (typeof value === 'boolean') return value;
  if (isKeyField(segments)) return maskSecret(value as MaskableValue);
  const isObject = typeof value === 'object' && value !== null;
  if (hasCredentialName(segments)) return value === null || value === undefined ? value : maskSecret(value as MaskableValue);
  const path = segments.join('.');
  if (typeof value === 'string') return maskWithin(value, prose && PROSE_SETTINGS.some((name) => path === name || path.startsWith(`${name}.`)));
  if (!isObject) return value;
  let changed = false;
  const entries = Object.entries(value as Record<string, unknown>).map(([key, child]) => {
    const masked = maskAt([...segments, key], child, prose);
    const name = Array.isArray(value) ? key : maskWithin(key);
    changed = changed || masked !== child || name !== key;
    return [name, masked] as const;
  });
  if (!changed) return value;
  return Array.isArray(value) ? entries.map(([, masked]) => masked) : Object.fromEntries(entries);
}

export function maskIfSecret(keyPath: string, value: unknown): unknown {
  return maskAt(keyPath.split('.'), value);
}

/** A copy of a config object, safe to print, at any depth. */
export function maskConfigSecrets(config: Record<string, unknown>): Record<string, unknown> {
  return maskAt([], config) as Record<string, unknown>;
}

function isObjectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Words of letters, digits and `_ . / @ : -`, or `$NAME`, with `&&` between commands. */
const PLAIN_WORD = /^(?:[\w./@:-]+|\$\w+|\$\{\w+\})$/;
const HOST = String.raw`(?:[\w.-]+|\[[\dA-Fa-f:.]+\])(?::\d+)?`;
/** `host[:port]`, or `http(s)://host[:port]` with no path but `/api` and version segments. */
// allow-adhoc-regex-escape: the only value put in is the HOST pattern written above
const PLAIN_ADDRESS = new RegExp(String.raw`^(?:https?://${HOST}(?:/(?:api|v\d{1,3}))*/?|${HOST})$`);
/** The last word of a name that says its value, or everything under it, is run or connected to. */
const COMMAND_KIND = /^(?:commands?|cmds?|scripts?|args)$/;
const ADDRESS_KIND = /^(?:hosts?|hostnames?|urls?|uris?|endpoints?|servers?|proxy|proxies|address(?:es)?)$/;
/** The sections whose settings are also written flat (`base_branch` for `git.base_branch`). */
const FLAT_SECTIONS = ['git', 'workflow', 'planning', 'review'];

/** A command with no place for a key: no `=`, no quotes, no credential flag and no flag with a value. */
function isPlainCommand(value: string): boolean {
  const words = value.split(' ');
  return words.every((word, i) => {
    if (word === '&&') return i > 0 && i < words.length - 1 && words[i - 1] !== '&&';
    if (!PLAIN_WORD.test(word)) return false;
    if (!word.startsWith('-')) return true;
    // `python -m pytest` names a module.
    if (word === '-m' && /^(?:python3?|py)$/.test(words[i - 1] ?? '') && /^[a-z0-9_.]+$/.test(words[i + 1] ?? '')) return true;
    const flag = word.replace(/^-+/, '');
    const next = words[i + 1];
    return flag !== 'u' && !SHORT_FLAGS.has(flag) && !isCredentialName(flag) && (next === undefined || next === '&&' || next.startsWith('-'));
  });
}

/** Settings that shipped prompts read and the schema does not list. */
const READ_BY_PROMPTS: ReadonlySet<string> = new Set(['preferences.vendor_philosophy']);

/** Is the path a setting of the schema or one the prompts read, or inside one? */
function isKnownSetting(segments: readonly string[]): boolean {
  // Loaded here: a caller that only masks does not pay for the schema.
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- #7525: config-schema is a CJS export= module; goes when it exports ESM
  const configSchema = require('./config-schema.cjs') as typeof import('./config-schema.cjs');
  if (READ_BY_PROMPTS.has(segments.join('.'))) return true;
  return segments.some((_, i) => configSchema.isValidConfigKey(segments.slice(0, i + 1).join('.')))
    || FLAT_SECTIONS.some((section) => configSchema.isValidConfigKey(`${section}.${segments[0]}`));
}

/** The settings of a store that GSD knows. The config loader hands on no others. */
export function knownSettings(store: Record<string, unknown>, segments: readonly string[] = []): Record<string, unknown> {
  const known: [string, unknown][] = [];
  for (const [name, child] of Object.entries(store)) {
    const path = [...segments, name];
    if (isKnownSetting(path)) known.push([name, child]);
    else if (isObjectValue(child)) {
      const inside = knownSettings(child, path);
      if (Object.keys(inside).length > 0) known.push([name, inside]);
    }
  }
  return Object.fromEntries(known);
}

/**
 * Does the value at `segments` hold a key, or may it? A switch, null, the empty string and a `$NAME`
 * reference hold none. A number does under a credential name. A string does when the masking would
 * hide any part of it, when GSD does not know the setting, and, where any name on its path says it is
 * a command or an address, when it is not a plain one.
 */
function holdsKey(segments: readonly string[], value: unknown): boolean {
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([name, child]) => maskWithin(name) !== name || holdsKey([...segments, name], child));
  }
  if (typeof value === 'number') return isKeyField(segments) || hasCredentialName(segments);
  if (typeof value !== 'string' || value === '' || VARIABLE.test(value)) return false;
  // The copy goes by every form, prose or not.
  if (maskAt(segments, value, false) !== value || !isKnownSetting(segments)) return true;
  const kinds = segments.map((segment) => wordsOf(segment).at(-1) ?? '');
  if (kinds.some((kind) => COMMAND_KIND.test(kind))) return !isPlainCommand(value);
  return kinds.some((kind) => ADDRESS_KIND.test(kind)) && !PLAIN_ADDRESS.test(value);
}

/**
 * Split a global defaults store into what a new project may copy and the settings that hold an API
 * key or may hold one, which it may not (#7525, owner decisions 2026-12-25). See holdsKey. A list is
 * not merged key by key, so one is kept back whole, and so is an agent's entry under `agent_skills`.
 * `keys` holds those settings alone, in the store's shape, for the lookups that fall back to the
 * global file; `names` holds their dot paths.
 */
export function splitGlobalKeys(store: Record<string, unknown>): {
  rest: Record<string, unknown>;
  keys: Record<string, unknown>;
  names: string[];
} {
  const names: string[] = [];
  const split = (value: Record<string, unknown>, segments: readonly string[]): [Record<string, unknown>, Record<string, unknown>] => {
    const rest: [string, unknown][] = [];
    const keys: [string, unknown][] = [];
    for (const [name, child] of Object.entries(value)) {
      const path = [...segments, name];
      const whole = isKeyField(path) || hasCredentialName(path) || (segments.length === 1 && segments[0] === 'agent_skills');
      // A key written as the setting's own name keeps the setting back, and the name is printed masked.
      if (maskWithin(name) !== name || ((whole || !isObjectValue(child)) && holdsKey(path, child))) {
        names.push(path.map((segment) => maskWithin(segment)).join('.'));
        keys.push([name, child]);
      } else if (isObjectValue(child)) {
        const [keptHere, keysHere] = split(child, path);
        // A section that held only keys is left out whole.
        if (Object.keys(keptHere).length > 0 || Object.keys(keysHere).length === 0) rest.push([name, keptHere]);
        if (Object.keys(keysHere).length > 0) keys.push([name, keysHere]);
      } else {
        rest.push([name, child]);
      }
    }
    // Object.fromEntries defines own properties, so a stored `__proto__` name stays a plain name.
    return [Object.fromEntries(rest), Object.fromEntries(keys)];
  };
  const [rest, keys] = split(store, []);
  return { rest, keys, names };
}
