#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// gsd-pause-hook.js — Stop hook of the autopause capability (#4846, ADR-7025 Decisions 2, 4, 5).
// Default off: with `autopause.enabled` unset or false it exits with no output and no write.
// When on, a Stop does one of two things:
//   1. Clear stage — the session's own role-keyed handoff pair is written, newer than the session and unchanged across
//      two reads one second apart: create `.planning/autopause/pending.<host_pid>.json` exclusively, then spawn the
//      user's `clear_command` detached (once per pause). A `keep-session` request record opts the session out.
//   2. Request stage — context used is at or above `autopause.threshold_used_pct` (or a `request-now` record exists):
//      answer with `decision: block` asking for /gsd:pause-work, at most once per `request_interval_minutes`, never
//      when `stop_hook_active` is set, never when `guard_command` says "not now".
// With a subcommand argument the same file is the operator entry (hooks/lib/autopause-cli.js): `status`, `arm`, `logs`.
// Crash policy ALLOW. `*_command` values come from user defaults and the environment only; the GSD_CLEAR_* environment is
// data, never interpolated into a command. Windows has no host-process reader: there the cycle degrades to the request.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { HOOK_ON_CRASH, allow, crash } = require('./lib/hook-exit.js');
const shared = require('./lib/autopause-shared.js');
const { findContextFile } = require('./lib/private-temp.js');

const ON_CRASH = HOOK_ON_CRASH.ALLOW;

const BRIDGE_STALE_SECONDS = 60;
const SETTLE_MS = 1000;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function statSnapshot(file) {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

const sameSnapshot = (a, b) => a !== null && b !== null && a.size === b.size && a.mtimeMs === b.mtimeMs;

/** Context used from the statusline bridge file, or null when absent, unusable or stale. */
function bridgeUsedPct(tmpdir, sessionId, nowMs) {
  const file = findContextFile(sessionId, { tmpdir });
  if (file === null) return null;
  const body = shared.readSmallJson(file);
  if (body === null) return null;
  const { used_pct: used, timestamp } = body;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return null;
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null;
  return nowMs / 1000 - timestamp > BRIDGE_STALE_SECONDS ? null : used;
}

/** The role slug the session recorded in `.planning/sessions/<session>.json`, or null. */
function sessionRole(cwd, sessionId) {
  const body = shared.readSmallJson(path.join(cwd, '.planning', 'sessions', `${sessionId}.json`));
  const id = body === null ? null : body.role_id;
  return typeof id === 'string' && shared.handoffPairNames(id) !== null ? id : null;
}

/** Whether the role's handoff pair is both written after the session began and unchanged across two reads. */
function pairIsSettled(cwd, names, floorMs, settle) {
  const files = [path.join(cwd, '.planning', names.json), path.join(cwd, '.planning', names.md)];
  const first = files.map(statSnapshot);
  if (first.some((snap) => snap === null || !(snap.mtimeMs > floorMs))) return false;
  settle();
  const second = files.map(statSnapshot);
  return first.every((snap, i) => sameSnapshot(snap, second[i]));
}

// A NUL in an env value makes spawn throw, so every control character is stripped from the session name.
const isControl = (ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127;
const cleanName = (name) => (typeof name === 'string' ? Array.from(name).filter((ch) => !isControl(ch)).join('') : '');

function spawnDetached(command, env, cwd) {
  const child = spawn(command, [], { shell: !shared.isPlainProgram(command), detached: true, stdio: 'ignore', env, cwd, windowsHide: true });
  child.on('error', () => {});
  child.unref();
}

function runGuard(command, env, cwd) {
  const r = spawnSync(command, [], { shell: !shared.isPlainProgram(command), stdio: 'ignore', env, cwd, windowsHide: true });
  return r.error ? 1 : r.status === null ? 1 : r.status;
}

function settleWait() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SETTLE_MS);
}

function productionDeps() {
  return {
    env: process.env,
    home: os.homedir(),
    tmpdir: os.tmpdir(),
    now: () => Date.now(),
    host: undefined,
    settle: settleWait,
    spawnDetached,
    runGuard,
  };
}

/** `project` is null unless the session stands outside it (#7314). The command ends the text, so it is copied whole. */
function blockReason(used, threshold, project) {
  const where = project === null ? '' : ' This session\'s project is not the current directory, and autopause looks for the ' +
    'handoff in the project. Before the pause, run the next command as it is, alone; when it fails, stop and write no handoff: ' +
    shared.cdCommand(project);
  return `Context is ${used}% used (autopause threshold ${threshold}%). Run /gsd:pause-work now, unattended: measure the ` +
    'state and write the handoff without asking questions, then stop. The session is cleared and resumed from that handoff automatically.' +
    where;
}

/**
 * A request this host process armed in `dir`, a directory that is not the session's project (#7314): the arm step runs
 * in the shell's directory, which does not know the project. That directory may be a foreign repository with planted
 * files, so the record counts only when it names this process's start time, was armed between then and now, and can be
 * spent: one that cannot be renamed would be acted on at every stop. The rename is tried and undone.
 */
function requestElsewhere(dir, host, nowMs) {
  if (!shared.stateDirIsPlain(dir)) return null;
  const request = shared.readRequest(dir, host.pid);
  if (request === null || !shared.sameHostStart(request.host_started_at, host)) return null;
  const armedAt = shared.requestTime(request);
  if (!(armedAt >= host.startedAt && armedAt <= nowMs)) return null;
  if (!shared.consumeRequest(dir, host.pid)) return null;
  shared.restoreRequest(dir, host.pid);
  return request;
}

/**
 * The one of two records that holds: the one armed later, as in one directory, where a later record replaces the earlier.
 * A record without a readable `at` is the older one. With the same time, keep-session holds: it does less.
 */
function laterRequest(first, second) {
  const time = (request) => {
    const at = shared.requestTime(request);
    return Number.isNaN(at) ? -Infinity : at;
  };
  if (time(first) !== time(second)) return time(first) > time(second) ? first : second;
  return second.mode === 'keep-session' ? second : first;
}

/**
 * The hook's whole behavior. Returns `{ outcome: 'allow' | 'block', output }`, where `output` is the Stop decision to
 * print or null. Every host seam is in `deps` so a test supplies the clock, the host process, the spawns and the settle.
 */
function decide(input, deps = productionDeps()) {
  const allowed = { outcome: 'allow', output: null };
  if (!isObject(input)) return allowed;
  const here = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : process.cwd();
  const env = deps.env || {};
  const home = deps.home || os.homedir();
  // Everything below acts on the session's project, which is not `here` once the session has left it (#7314).
  const { root: cwd, moved, config } = shared.sessionProject({ cwd: here, env, home });
  if (config.enabled !== true) return allowed;
  if (typeof input.agent_id === 'string' && input.agent_id !== '') return allowed;
  const sessionId = input.session_id;
  if (shared.sanitizeSessionId(sessionId) !== sessionId) return allowed;

  const nowMs = deps.now();
  const dir = shared.statePaths(cwd).dir;
  const host = shared.resolveHost(deps.host, { env, home });
  // The project's record first; from outside the project also the one armed where the session stands.
  const armedIn = [];
  if (host !== null) {
    const own = shared.readRequest(dir, host.pid);
    if (own !== null) armedIn.push({ dir, request: own });
    if (moved) {
      const hereDir = shared.statePaths(here).dir;
      const other = requestElsewhere(hereDir, host, nowMs);
      if (other !== null) armedIn.push({ dir: hereDir, request: other });
    }
  }
  // The later of two records holds, and acting on it spends every record found.
  const request = armedIn.length === 0 ? null : armedIn.map((found) => found.request).reduce(laterRequest);
  const spendRequest = () => { for (const found of armedIn) shared.consumeRequest(found.dir, host.pid); };

  // --- clear stage -----------------------------------------------------------------------------------------
  if (host !== null && request !== null && request.mode === 'keep-session' && config.clear_command === null) {
    // Nothing to keep the session out of: the record is spent at the first stop, so it cannot suppress a clear that is
    // configured later.
    spendRequest();
  } else if (host !== null && config.clear_command !== null) {
    if (request !== null && request.mode === 'keep-session') {
      spendRequest();
      return allowed;
    }
    const role = sessionRole(cwd, sessionId);
    const names = role === null ? null : shared.handoffPairNames(role);
    if (names !== null) {
      if (fs.existsSync(shared.pidRecordPath(dir, 'pending', host.pid))) {
        // A record the resume hook never took (no /clear followed, a reused pid) must not mute this process for good:
        // past `pending_ttl_minutes` it is stale, exactly as the resume hook treats it (ADR-7025 Decision 2).
        const left = shared.readPending(dir, host.pid);
        const created = left !== null && typeof left.created_at === 'string' ? Date.parse(left.created_at) : NaN;
        if (!Number.isFinite(created) || nowMs - created <= config.pending_ttl_minutes * 60000) return allowed;
        shared.removePending(dir, host.pid);
      }
      if (pairIsSettled(cwd, names, host.startedAt, deps.settle)) {
        const pendingFile = shared.pidRecordPath(dir, 'pending', host.pid);
        const written = shared.writeExclusive(pendingFile, {
          host_pid: host.pid,
          host_started_at: host.startedAt,
          old_session_id: sessionId,
          role_id: role,
          handoff: names,
          created_at: new Date(nowMs).toISOString(),
        });
        if (written === 'written') {
          try {
            deps.spawnDetached(config.clear_command, {
              ...env,
              GSD_CLEAR_CLAUDE_PID: String(host.pid),
              GSD_CLEAR_SESSION_ID: sessionId,
              GSD_CLEAR_SESSION_NAME: cleanName(host.name),
              GSD_CLEAR_ROLE_ID: role,
              GSD_CLEAR_HANDOFF_JSON: names.json,
              GSD_CLEAR_CONTINUE_HERE: names.md,
              GSD_CLEAR_PENDING_FILE: pendingFile,
              GSD_CLEAR_CWD: cwd,
            }, cwd);
          } catch { /* a command that cannot start is the project's to fix; the session is never held for it */ }
          // A request-now that led here is spent: left armed, it would ask the resumed session of this process to pause again.
          if (request !== null) spendRequest();
        }
        return allowed;
      }
    }
  }

  // --- request stage ---------------------------------------------------------------------------------------
  if (input.stop_hook_active === true) return allowed;
  const used = bridgeUsedPct(deps.tmpdir || os.tmpdir(), sessionId, nowMs);
  const armed = request !== null && request.mode === 'request-now';
  if (used === null) return allowed;
  if (!armed && used < config.threshold_used_pct) return allowed;

  const requestedFile = path.join(dir, `requested.${sessionId}.json`);
  const prior = shared.readSmallJson(requestedFile);
  // A record dated in the future (clock skew, a corrupt file) is not a recent request: it must not mute the hook.
  const elapsed = prior !== null && Number.isFinite(prior.at) ? nowMs - prior.at : null;
  if (elapsed !== null && elapsed >= 0 && elapsed < config.request_interval_minutes * 60000) return allowed;

  if (config.guard_command !== null) {
    try {
      const status = deps.runGuard(config.guard_command, { ...env, GSD_PAUSE_USED_PCT: String(used) }, cwd);
      if (status !== 0) return allowed;
    } catch {
      return allowed;
    }
  }

  try { fs.unlinkSync(requestedFile); } catch { /* none to replace */ }
  shared.writeExclusive(requestedFile, { at: nowMs, used_pct: used });
  if (armed) spendRequest();
  return { outcome: 'block', output: { decision: 'block', reason: blockReason(used, config.threshold_used_pct, moved ? cwd : null) } };
}

/**
 * `node gsd-pause-hook.js <subcommand>` is the operator entry (the autopause command, the pause-work arm step); the Stop hook
 * is the same file with no argument and the event on stdin. The entry prints one JSON line and always exits 0.
 */
function operatorEntry(argv) {
  let stdout;
  try {
    stdout = require('./lib/autopause-cli.js').run(argv).stdout;
  } catch {
    stdout = '{"error":"internal"}\n';
  }
  process.stdout.write(stdout);
}

function main() {
  if (process.argv.length > 2) {
    operatorEntry(process.argv.slice(2));
    return;
  }
  let raw = '';
  const stdinTimeout = setTimeout(() => allow(undefined), 8000);
  process.stdin.on('error', () => { clearTimeout(stdinTimeout); allow(undefined); });
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => {
    clearTimeout(stdinTimeout);
    try {
      const result = decide(JSON.parse(raw));
      allow(result.output === null ? undefined : result.output);
    } catch {
      crash(ON_CRASH, undefined);
    }
  });
}

if (require.main === module) main();

module.exports = { decide };
