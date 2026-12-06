'use strict';

/**
 * Shared reader for the autopause capability (#4846, ADR-7025): the configuration view, the state directory and the
 * handoff pair names that its two hooks use. It never writes, never spawns and never throws into a hook.
 *
 * Executable keys (`*_command`) are honored only from `$GSD_HOME/.gsd/defaults.json` and the environment, never from
 * the project's `.planning/config.json` (ADR-7025 Decision 4): a cloned repository must not be able to run a command on
 * a session event.
 */

const os = require('node:os');
const path = require('node:path');
const { readConfigFileBounded, projectConfigPath, globalDefaultsPath } = require('./config-read.js');

// --- Handoff filename grammar (sanctioned INLINE COPY, ADR-7025 Decision 6) --------------------------
// src/session-store.cts owns the grammar (ADR-4962 Decision 7). A hook cannot require the compiled CLI beyond the
// modules the statusline already names (#3582), so this block is a follower of the store, registered in
// tests/fixtures/session-handoff-cases.json (`followers`): tests/session-handoff-parity.test.cjs runs it over the shared
// case table and against the store. Change the grammar in the store first, then here and in the statusline, in one PR.
const SESSION_ENV_KEYS = Object.freeze([
  'GSD_SESSION_KEY', 'CODEX_THREAD_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID',
  'OPENCODE_SESSION_ID', 'GEMINI_SESSION_ID', 'CURSOR_SESSION_ID', 'WINDSURF_SESSION_ID',
]);
const SESSION_ID_MAX = 160;
const ROLE_ID_MAX = 80;
const ROLE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_FIRST_SEGMENTS = new Set(['latest', 'claimed', 'json']);

function sanitizeSessionId(value) {
  if (typeof value !== 'string') return null;
  let id = value.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[^A-Za-z0-9]+/, '');
  if (id === '') return null;
  if (RESERVED_FIRST_SEGMENTS.has(id.split('.')[0])) id = `s_${id}`;
  id = id.slice(0, SESSION_ID_MAX).replace(/[._-]+$/, '');
  return id === '' ? null : id;
}

// A runtime-issued key, never a terminal token (a wrong "this is mine" would act on another session's handoff).
function resolveSessionId(opts = {}) {
  const fromFlag = sanitizeSessionId(opts.session);
  if (fromFlag !== null) return fromFlag;
  const env = opts.env ?? process.env;
  for (const key of SESSION_ENV_KEYS) {
    const id = sanitizeSessionId(env[key]);
    if (id !== null) return id;
  }
  return null;
}

function classifyHandoffName(name) {
  if (typeof name !== 'string') return null;
  if (name === 'HANDOFF.json') return { kind: 'legacy', role_id: null, session_id: null };
  if (!name.startsWith('HANDOFF.') || !name.endsWith('.json')) return null;
  const middle = name.slice('HANDOFF.'.length, name.length - '.json'.length);
  if (middle === '') return null;
  const first = middle.split('.')[0];
  if (first === 'latest') {
    const role = middle.startsWith('latest.') ? middle.slice('latest.'.length) : '';
    if (!ROLE_ID_RE.test(role) || role.length > ROLE_ID_MAX) return null;
    return { kind: 'latest', role_id: role, session_id: null };
  }
  if (first === 'claimed') {
    const rest = middle.startsWith('claimed.') ? middle.slice('claimed.'.length) : '';
    const dot = rest.indexOf('.');
    if (dot <= 0) return null;
    const role = rest.slice(0, dot);
    const sid = rest.slice(dot + 1);
    if (!ROLE_ID_RE.test(role) || role.length > ROLE_ID_MAX || sanitizeSessionId(sid) !== sid) return null;
    return { kind: 'claimed', role_id: role, session_id: sid };
  }
  if (sanitizeSessionId(middle) !== middle) return null;
  return { kind: 'session', role_id: null, session_id: middle };
}

// A legacy body names a role only through a `role_id` that is already a valid slug; free-text `role` names none.
function bodyRoleId(body) {
  const id = body && body.role_id;
  return typeof id === 'string' && id.length <= ROLE_ID_MAX && ROLE_ID_RE.test(id) ? id : null;
}

function isOwnHandoff(entry, identity) {
  if (identity.session_id === null) return false;
  switch (entry.kind) {
    case 'latest':
      return identity.role_id !== null && entry.role_id === identity.role_id;
    case 'session':
    case 'claimed':
      return entry.session_id === identity.session_id;
    case 'legacy': {
      const named = bodyRoleId(entry.body || {});
      return named === null || named === identity.role_id;
    }
    default:
      return false;
  }
}

// --- Handoff pair names and state paths ---------------------------------------------------------------

/** The two files one role's pause writes, or null when `roleId` is not a valid role slug. */
function handoffPairNames(roleId) {
  if (typeof roleId !== 'string' || roleId.length > ROLE_ID_MAX || !ROLE_ID_RE.test(roleId)) return null;
  return { json: `HANDOFF.latest.${roleId}.json`, md: `.continue-here.latest.${roleId}.md` };
}

/** Where the capability keeps its records. Computed only: nothing is created here. */
function statePaths(cwd) {
  return { dir: path.join(cwd, '.planning', 'autopause') };
}

// --- Configuration view -------------------------------------------------------------------------------

const COMMAND_KEYS = Object.freeze(['guard_command', 'clear_command', 'claim_command', 'context_command']);
const COMMAND_MAX = 4096;
const DEFAULT_THRESHOLD_USED_PCT = 75;
const DEFAULT_WINDOW_MINUTES = 30;
const MAX_WINDOW_MINUTES = 1440;

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A parsed JSON object, or null when the file is absent, unreadable, oversize, malformed or not an object. */
function readLayer(file) {
  try {
    const raw = readConfigFileBounded(file);
    if (raw === null || raw === undefined) return null;
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** { present, value } for `<section>.<key>`: the nested object wins over the flat dotted spelling. */
function lookup(layer, section, key) {
  if (layer === null) return { present: false, value: undefined };
  const nested = layer[section];
  if (isPlainObject(nested) && hasOwn(nested, key)) return { present: true, value: nested[key] };
  const flat = `${section}.${key}`;
  if (hasOwn(layer, flat)) return { present: true, value: layer[flat] };
  return { present: false, value: undefined };
}

function checkBoolean(value) {
  return typeof value === 'boolean' ? { ok: true, value } : { ok: false, reason: 'not-a-boolean' };
}

function checkIntegerIn(min, max) {
  return (value) => {
    if (typeof value !== 'number' || !Number.isInteger(value)) return { ok: false, reason: 'not-an-integer' };
    return value >= min && value <= max ? { ok: true, value } : { ok: false, reason: 'out-of-range' };
  };
}

// An empty or blank command is "unset" (not an error); anything else must be a bounded string without NUL.
function checkCommand(value) {
  if (typeof value !== 'string') return { ok: false, reason: 'not-a-string' };
  if (value.trim() === '') return { ok: true, value: null };
  if (value.length > COMMAND_MAX || value.includes('\u0000')) return { ok: false, reason: 'invalid-command' };
  return { ok: true, value };
}

/** 100 minus `hooks.context_critical_threshold` from the first layer that sets it, else the default. */
function derivedThreshold(layers) {
  for (const layer of layers) {
    const found = lookup(layer, 'hooks', 'context_critical_threshold');
    if (!found.present) continue;
    const critical = found.value;
    if (typeof critical === 'number' && Number.isInteger(critical) && critical >= 0 && critical <= 99) return 100 - critical;
    return DEFAULT_THRESHOLD_USED_PCT;
  }
  return DEFAULT_THRESHOLD_USED_PCT;
}

/**
 * The autopause configuration for `cwd`. Layers, for the non-executable keys: the project's `.planning/config.json`,
 * then `$GSD_HOME/.gsd/defaults.json`, then the default. For the `*_command` keys: the environment
 * (`GSD_AUTOPAUSE_<KEY>`), then the user defaults; a project value is ignored and named in `ignored`.
 * `invalid` names every value that was present and unusable. Never throws.
 */
function autopauseConfig({ cwd, env = process.env, home = os.homedir() } = {}) {
  const project = readLayer(projectConfigPath(cwd));
  const user = readLayer(globalDefaultsPath(env, home));
  const layers = [project, user];
  const ignored = [];
  const invalid = [];

  const pick = (key, check, fallback) => {
    for (const layer of layers) {
      const found = lookup(layer, 'autopause', key);
      if (!found.present) continue;
      const verdict = check(found.value);
      if (verdict.ok) return verdict.value;
      invalid.push({ key, reason: verdict.reason });
      return fallback;
    }
    return fallback;
  };

  const result = {
    enabled: pick('enabled', checkBoolean, false),
    threshold_used_pct: pick('threshold_used_pct', checkIntegerIn(1, 100), derivedThreshold(layers)),
    request_interval_minutes: pick('request_interval_minutes', checkIntegerIn(1, MAX_WINDOW_MINUTES), DEFAULT_WINDOW_MINUTES),
    pending_ttl_minutes: pick('pending_ttl_minutes', checkIntegerIn(1, MAX_WINDOW_MINUTES), DEFAULT_WINDOW_MINUTES),
  };

  for (const key of COMMAND_KEYS) {
    if (lookup(project, 'autopause', key).present) ignored.push({ key, reason: 'project-config' });
    const fromEnv = env[`GSD_AUTOPAUSE_${key.toUpperCase()}`];
    let value = null;
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
      const verdict = checkCommand(fromEnv);
      if (verdict.ok) value = verdict.value;
      else invalid.push({ key, reason: verdict.reason });
    } else {
      const found = lookup(user, 'autopause', key);
      if (found.present) {
        const verdict = checkCommand(found.value);
        if (verdict.ok) value = verdict.value;
        else invalid.push({ key, reason: verdict.reason });
      }
    }
    result[key] = value;
  }

  result.ignored = ignored;
  result.invalid = invalid;
  return result;
} // allow-adhoc-config-merge: a hook cannot require the compiled resolver (#3582); the layers and their order are fixed by ADR-7025 Decision 4

module.exports = {
  COMMAND_KEYS,
  SESSION_ENV_KEYS,
  autopauseConfig,
  classifyHandoffName,
  handoffPairNames,
  isOwnHandoff,
  resolveSessionId,
  sanitizeSessionId,
  statePaths,
};
