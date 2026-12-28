'use strict';

/**
 * The autopause operator entry (#4846 Phase 4, ADR-7025): `node gsd-pause-hook.js <subcommand>` reaches `run` here, so
 * The autopause command and the `pause-work` workflow have one implementation of host-process identity, the state-directory
 * guards and the configuration view, beside the hooks that act on the records this writes.
 *
 *   status                  - what is configured and what is on disk (never the text of a `*_command`)
 *   arm request-now         - ask this session to pause at its next Stop, below the threshold too
 *   arm keep-session        - pause without clearing: the Stop hook skips `clear_command` for this session
 *   logs                    - the newest records under `.planning/autopause/`
 *
 * Every subcommand prints exactly one JSON line and exits 0: a pause command that errors must not break the workflow
 * that called it, so a refusal is data (`armed: false`, `reason`), not an exit code. Nothing is written unless
 * `autopause.enabled` is true, the host process is identified (fail closed, ADR-7025 Decision 3) and the state
 * directory is a plain directory.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const shared = require('./autopause-shared.js');

const ARM_MODES = Object.freeze(['request-now', 'keep-session']);
const LOG_LIMIT = 20;
const LOG_VALUE_MAX = 64;
const LOG_VALUE_SAFE = /^[A-Za-z0-9._:+@=/-]*$/;
const USAGE = 'status | arm request-now | arm keep-session | logs';
const ACTIVATION_HINT = 'autopause is off: set autopause.enabled to true in .planning/config.json or ~/.gsd/defaults.json ' +
  '(see docs/how-to/pause-and-resume-unattended.md)';
const LOG_FIELDS = Object.freeze([
  'mode', 'at', 'host_pid', 'role_id', 'old_session_id', 'session_id', 'created_at', 'resumed_at', 'session_resume', 'commit',
  'commit_reason',
]);

const line = (body) => ({ exitCode: 0, stdout: `${JSON.stringify(body)}\n` });

function hostOf(deps, env, home) {
  return shared.resolveHost(deps.host, { env, home });
}

function status(ctx) {
  const { config, dir, host } = ctx;
  if (config.enabled !== true) return { autopause: 'off', hint: ACTIVATION_HINT, ignored: config.ignored, invalid: config.invalid };
  const request = host === null ? null : shared.readRequest(dir, host.pid);
  const pendingFile = host === null ? null : shared.pidRecordPath(dir, 'pending', host.pid);
  return {
    autopause: 'on',
    threshold_used_pct: config.threshold_used_pct,
    request_interval_minutes: config.request_interval_minutes,
    pending_ttl_minutes: config.pending_ttl_minutes,
    commands: {
      guard: config.guard_command !== null,
      clear: config.clear_command !== null,
      claim: config.claim_command !== null,
      context: config.context_command !== null,
    },
    ignored: config.ignored,
    invalid: config.invalid,
    host: host === null ? null : { pid: host.pid, via: host.via },
    request: request === null ? null : request.mode,
    pending: pendingFile !== null && fs.existsSync(pendingFile),
  };
}

function arm(ctx, mode) {
  const { config, dir, host, nowMs } = ctx;
  if (config.enabled !== true) return { autopause: 'off', armed: false, mode, hint: ACTIVATION_HINT };
  if (host === null) return { autopause: 'on', armed: false, mode, reason: 'host-process-unidentified' };
  if (!shared.stateDirIsPlain(dir)) return { autopause: 'on', armed: false, mode, reason: 'state-directory-unsafe' };
  const file = shared.pidRecordPath(dir, 'request', host.pid);
  if (file === null) return { autopause: 'on', armed: false, mode, reason: 'host-process-unidentified' };
  // The host's start time tells the Stop hook that this process armed the record (#7314).
  if (shared.writeReplace(file, { mode, at: new Date(nowMs).toISOString(), host_started_at: host.startedAt }) !== 'written') {
    return { autopause: 'on', armed: false, mode, reason: 'write-failed' };
  }
  const result = { autopause: 'on', armed: true, mode, host_pid: host.pid };
  if (mode === 'request-now') result.clear_command = config.clear_command === null ? 'unset' : 'set';
  return result;
}

function logs(ctx) {
  const { dir } = ctx;
  if (!shared.stateDirIsPlain(dir)) return { entries: [], reason: 'state-directory-unsafe' };
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return { entries: [] };
  }
  const rows = [];
  for (const name of names) {
    let st = null;
    try { st = fs.lstatSync(path.join(dir, name)); } catch { /* vanished between readdir and stat */ }
    if (st !== null && st.isFile()) rows.push({ name, mtimeMs: st.mtimeMs });
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const entries = rows.slice(0, LOG_LIMIT).map(({ name, mtimeMs }) => {
    const body = shared.readSmallJson(path.join(dir, name));
    const entry = { name, mtime: new Date(mtimeMs).toISOString() };
    if (body === null) {
      entry.unreadable = true;
      return entry;
    }
    for (const key of LOG_FIELDS) {
      const value = body[key];
      if (typeof value === 'number') entry[key] = value;
      // A record is repository-writable text the session reads back: only short, plain tokens are shown.
      else if (typeof value === 'string') entry[key] = value.length <= LOG_VALUE_MAX && LOG_VALUE_SAFE.test(value) ? value : '(not shown)';
    }
    return entry;
  });
  return { entries };
}

/**
 * Run one subcommand. `deps` carries the seams a test replaces: `cwd`, `env`, `home`, `now` and `host` (a
 * `hostProcess` result, or null for "not identified"). Never throws.
 */
function run(argv, deps = {}) {
  try {
    const words = Array.isArray(argv) ? argv.map(String) : [];
    const cwd = deps.cwd || process.cwd();
    const env = deps.env || process.env;
    const home = deps.home || os.homedir();
    const sub = words.length === 0 ? 'status' : words[0];
    const usage = () => ({ error: 'usage', usage: USAGE });

    let wantsHost = false;
    if (sub === 'status' && words.length <= 1) wantsHost = true;
    else if (sub === 'arm' && words.length === 2 && ARM_MODES.includes(words[1])) wantsHost = true;
    else if (!(sub === 'logs' && words.length === 1)) return line(usage());

    const config = shared.autopauseConfig({ cwd, env, home });
    const dir = shared.statePaths(cwd).dir;
    const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
    const host = wantsHost && config.enabled === true ? hostOf(deps, env, home) : null;
    const ctx = { config, dir, host, nowMs };

    if (sub === 'arm') return line(arm(ctx, words[1]));
    if (sub === 'logs') return line(logs(ctx));
    return line(status(ctx));
  } catch {
    return line({ error: 'internal' });
  }
}

module.exports = { run, ARM_MODES };
