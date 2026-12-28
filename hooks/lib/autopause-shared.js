'use strict';

/**
 * Shared helpers for the autopause capability (#4846, ADR-7025): the configuration view, the state directory, the
 * handoff pair names, the per-process request/pending records and the host-process lookup that its two hooks
 * use. The configuration view and the lookups never write and never throw into a hook; the record helpers
 * write only under the state directory (`writeExclusive`, `consumeRequest`), and the only spawn is the process-table read.
 *
 * Executable keys (`*_command`) are honored only from `$GSD_HOME/.gsd/defaults.json` and the environment, never from
 * the project's `.planning/config.json` (ADR-7025 Decision 4): a cloned repository must not be able to run a command on
 * a session event.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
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

/** The name a consumed slot is renamed to: `HANDOFF.claimed.<role>.<session>.json` (ADR-4962 Decision 3). */
function claimedHandoffName(roleId, sessionId) {
  return `HANDOFF.claimed.${roleId}.${sessionId}.json`;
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

// --- The session's project ----------------------------------------------------------------------------

// What makes a directory's `.planning/` a project's. `autopause/`, `sessions/` and handoff files do not count: older
// versions left them wherever a session happened to stand.
const PROJECT_MARKERS = Object.freeze([
  'config.json', 'PROJECT.md', 'ROADMAP.md', 'STATE.md', 'phases', 'workstreams', 'spikes', 'sketches', 'deliberations',
]);
const isProject = (dir) => PROJECT_MARKERS.some((name) => fs.existsSync(path.join(dir, '.planning', name)));

// Control, format and line-separator characters: a path holding one cannot be shown to the session as it is.
const UNSHOWABLE_RE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/** The shell command that goes to `dir`, POSIX-quoted, so that nobody has to decode or quote the name (#7314). */
const cdCommand = (dir) => `cd -- '${dir.replace(/'/g, "'\\''")}'`;

/**
 * The project a session event belongs to, `{ root, moved, config }` with `config` the autopauseConfig of `root` (#7314).
 * The event's `cwd` follows the session's `cd`; `CLAUDE_PROJECT_DIR` names the directory the session started in. `cwd`
 * wins when it is a project with autopause enabled, then the start directory when it is one (`moved`), else `cwd`.
 * A start directory that is relative, or whose path holds a control, format or line-separator character, is not used.
 * No upward search.
 */
function sessionProject({ cwd, env = process.env, home = os.homedir() } = {}) {
  const config = autopauseConfig({ cwd, env, home });
  const stay = { root: cwd, moved: false, config };
  const start = env.CLAUDE_PROJECT_DIR;
  if (typeof start !== 'string' || !path.isAbsolute(start) || UNSHOWABLE_RE.test(start)) return stay;
  if (config.enabled === true && isProject(cwd)) return stay;
  if (!isProject(start)) return stay;
  const there = autopauseConfig({ cwd: start, env, home });
  return there.enabled === true ? { root: start, moved: true, config: there } : stay;
}

// --- Bounded record reads and writes ------------------------------------------------------------------

const RECORD_MAX_BYTES = 4096;

/**
 * A small JSON object from a regular file, or null: absent, a symlink, not a regular file, over the bound, short-read,
 * malformed or not an object. The lstat + O_NOFOLLOW pair keeps a planted link or FIFO in a shared directory from being
 * followed or blocked on (the statusline bridge file lives in the world-writable temp directory).
 */
function readSmallJson(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > RECORD_MAX_BYTES) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const buf = Buffer.alloc(st.size);
      if (fs.readSync(fd, buf, 0, st.size, 0) !== st.size) return null;
      const parsed = JSON.parse(buf.toString('utf8'));
      return isPlainObject(parsed) ? parsed : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** `<dir>/<name>.<pid>.json` for a positive integer pid, else null. */
function pidRecordPath(dir, name, pid) {
  return Number.isInteger(pid) && pid > 0 ? path.join(dir, `${name}.${pid}.json`) : null;
}

/** Exclusive create of a per-process record: 'written', 'exists', or 'failed'. Creates the directory only here. */
function writeExclusive(file, record) {
  try {
    const dir = path.dirname(file);
    // A committed directory symlink must not redirect the record out of the project.
    for (const candidate of [path.dirname(dir), dir]) {
      let st = null;
      try { st = fs.lstatSync(candidate); } catch { /* absent: created below */ }
      if (st !== null && !st.isDirectory()) return 'failed';
    }
    fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify(record));
    } finally {
      fs.closeSync(fd);
    }
    return 'written';
  } catch (err) {
    return err && err.code === 'EEXIST' ? 'exists' : 'failed';
  }
}

/**
 * The arming record the pause command leaves for a host process: `{mode: 'request-now'|'keep-session', at,
 * host_started_at}`, or null. `at` and `host_started_at` are as the file has them; a record of an older version has no
 * `host_started_at`.
 */
function readRequest(dir, pid) {
  const file = pidRecordPath(dir, 'request', pid);
  const body = file === null ? null : readSmallJson(file);
  if (body === null || (body.mode !== 'request-now' && body.mode !== 'keep-session')) return null;
  const request = { mode: body.mode, at: body.at };
  if (body.host_started_at !== undefined) request.host_started_at = body.host_started_at;
  return request;
}

/** When a request was armed, in ms; NaN when `at` is not a string that parses (parsing an object could throw). */
const requestTime = (request) => (typeof request.at === 'string' ? Date.parse(request.at) : NaN);

/**
 * Retire a request record by renaming it, so a hook that acted on it never acts on it twice. True when this call performed
 * the rename. Never throws.
 */
function consumeRequest(dir, pid) {
  const file = pidRecordPath(dir, 'request', pid);
  if (file === null) return false;
  try {
    fs.renameSync(file, path.join(dir, `request.${pid}.done.json`));
    return true;
  } catch {
    return false;
  }
}

/** Put a record taken by consumeRequest back. Never throws. */
function restoreRequest(dir, pid) {
  const file = pidRecordPath(dir, 'request', pid);
  if (file === null) return;
  try {
    fs.renameSync(path.join(dir, `request.${pid}.done.json`), file);
  } catch { /* stays spent */ }
}

/** False when the state directory or its parent is present but not a plain directory (a committed symlink must not redirect a record). */
function stateDirIsPlain(dir) {
  for (const candidate of [path.dirname(dir), dir]) {
    let st = null;
    try { st = fs.lstatSync(candidate); } catch { /* absent: nothing to follow */ }
    if (st !== null && !st.isDirectory()) return false;
  }
  return true;
}

/** The pending record a Stop hook left for a host process, or null: absent, oversize, not a regular file or not an object. */
function readPending(dir, pid) {
  const file = pidRecordPath(dir, 'pending', pid);
  return file === null || !stateDirIsPlain(dir) ? null : readSmallJson(file);
}

/**
 * Take a pending record by renaming it to `pending.<pid>.claimed.json`, so a hook that acted on it never acts on it twice.
 * True when this call performed the rename; false when the record was already gone (another resume took it) or the rename
 * failed. Never throws.
 */
function claimPending(dir, pid) {
  const file = pidRecordPath(dir, 'pending', pid);
  if (file === null || !stateDirIsPlain(dir)) return false;
  try {
    fs.renameSync(file, path.join(dir, `pending.${pid}.claimed.json`));
    return true;
  } catch {
    return false;
  }
}

/** Put a record taken by claimPending back, when the resume it was taken for could not go ahead. Never throws. */
function restorePending(dir, pid) {
  const file = pidRecordPath(dir, 'pending', pid);
  if (file === null || !stateDirIsPlain(dir)) return;
  try { fs.renameSync(path.join(dir, `pending.${pid}.claimed.json`), file); } catch { /* nothing to restore */ }
}

/** Remove a pending record that is stale or answers the session it was written for. Never throws. */
function removePending(dir, pid) {
  const file = pidRecordPath(dir, 'pending', pid);
  if (file === null || !stateDirIsPlain(dir)) return;
  try { fs.unlinkSync(file); } catch { /* already gone */ }
}

/** Create or replace a per-process record atomically (temp file + rename): 'written' or 'failed'. Same directory guard as writeExclusive. */
function writeReplace(file, record) {
  const tmpFile = `${file}.${process.pid}.tmp`;
  try {
    const dir = path.dirname(file);
    for (const candidate of [path.dirname(dir), dir]) {
      let st = null;
      try { st = fs.lstatSync(candidate); } catch { /* absent: created below */ }
      if (st !== null && !st.isDirectory()) return 'failed';
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpFile, JSON.stringify(record), { flag: 'wx' });
    fs.renameSync(tmpFile, file);
    return 'written';
  } catch {
    try { fs.unlinkSync(tmpFile); } catch { /* none to remove */ }
    return 'failed';
  }
}

// --- Commands the user configured --------------------------------------------------------------------

// A command with none of these is a plain program path: run it directly, with no shell between it and the user's value.
const SHELL_META_RE = /[\s|&;<>()$`\\"'*?[\]#~=%{}!]/;

/** True when `command` can be spawned as one program with no shell interpreting it. */
function isPlainProgram(command) {
  return typeof command === 'string' && command !== '' && !SHELL_META_RE.test(command);
}

// --- The host agent process -----------------------------------------------------------------------

const HOST_COMM_RE = /^claude(?:\.exe)?$/i;
const HOST_WALK_MAX = 16;
const HOST_START_SKEW_MS = 5000;

function parseElapsedMs(text) {
  // ps etime: [[dd-]hh:]mm:ss
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(text).trim());
  if (m === null) return null;
  const [, d, h, mi, se] = m;
  return ((((Number(d || 0) * 24) + Number(h || 0)) * 60 + Number(mi)) * 60 + Number(se)) * 1000;
}

/**
 * The process-table reader the host lookup uses on POSIX: `{ppid, comm, started}` for a pid, or null. Output is data
 * (stdin is closed; nothing is interpolated into a shell).
 */
function psReadProc(pid, now = Date.now()) {
  try {
    const r = spawnSync('ps', ['-o', 'ppid=,etime=,comm=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (r.status !== 0 || typeof r.stdout !== 'string') return null;
    const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(r.stdout.split('\n')[0] || '');
    if (m === null) return null;
    const elapsed = parseElapsedMs(m[2]);
    return { ppid: Number(m[1]), comm: m[3], started: elapsed === null ? null : now - elapsed };
  } catch {
    return null;
  }
}

/** True when a record's `host_started_at` is the start of `host`, within the tolerance of the two ways to read it. */
const sameHostStart = (startedAt, host) => Number.isFinite(startedAt) && Math.abs(startedAt - host.startedAt) <= HOST_START_SKEW_MS;

/**
 * The host agent process this hook runs under, or null (fail closed, ADR-7025 Decision 3). The hook's own process
 * ancestry is walked to a `claude` executable; its `<configDir>/sessions/<pid>.json` (an unpublished host file)
 * supplies the session id, the start and the name, and is accepted only when its start agrees with the process table.
 * Windows has no reader here: the cycle degrades to the pause request alone.
 */
function hostProcess({ startPid = process.ppid, readProc = psReadProc, platform = process.platform, configDir, env = process.env, home = os.homedir() } = {}) {
  if (platform === 'win32') return null;
  const seen = new Set();
  let pid = startPid;
  let found = null;
  for (let hops = 0; hops < HOST_WALK_MAX && Number.isInteger(pid) && pid > 1 && !seen.has(pid); hops += 1) {
    seen.add(pid);
    const proc = readProc(pid);
    if (proc === null || proc === undefined) return null;
    if (typeof proc.comm === 'string' && HOST_COMM_RE.test(path.basename(proc.comm.trim()))) {
      found = { pid, started: Number.isFinite(proc.started) ? proc.started : null };
      break;
    }
    pid = proc.ppid;
  }
  if (found === null) return null;
  const dir = configDir || env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const file = readSmallJson(path.join(dir, 'sessions', `${found.pid}.json`));
  const fileStart = file !== null && Number.isFinite(file.startedAt) ? file.startedAt : null;
  if (fileStart !== null) {
    if (found.started !== null && Math.abs(fileStart - found.started) > HOST_START_SKEW_MS) return null;
    return {
      pid: found.pid,
      startedAt: fileStart,
      sessionId: typeof file.sessionId === 'string' ? file.sessionId : null,
      name: typeof file.name === 'string' ? file.name : null,
      via: 'sessions-file',
    };
  }
  if (found.started === null) return null;
  return { pid: found.pid, startedAt: found.started, sessionId: null, name: null, via: 'process-table' };
}

/** The host process for one entry: a seam value (`undefined` = look it up, `null` = not identified) or the real lookup. */
function resolveHost(seam, { env, home }) {
  return seam === undefined ? hostProcess({ env, home }) : seam;
}

module.exports = {
  COMMAND_KEYS,
  SESSION_ENV_KEYS,
  autopauseConfig,
  cdCommand,
  classifyHandoffName,
  claimedHandoffName,
  consumeRequest,
  HOST_START_SKEW_MS,
  claimPending,
  handoffPairNames,
  hostProcess,
  resolveHost,
  stateDirIsPlain,
  isOwnHandoff,
  isPlainProgram,
  pidRecordPath,
  psReadProc,
  readPending,
  readRequest,
  removePending,
  requestTime,
  restorePending,
  restoreRequest,
  readSmallJson,
  resolveSessionId,
  sameHostStart,
  sanitizeSessionId,
  sessionProject,
  statePaths,
  writeExclusive,
  writeReplace,
};
