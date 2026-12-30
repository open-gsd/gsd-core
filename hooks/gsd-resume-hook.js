#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// gsd-resume-hook.js — SessionStart(clear) hook of the autopause capability (#4846, ADR-7025 Decisions 2, 3, 4, 5).
// Default off: with `autopause.enabled` unset or false it exits with no output and no write.
// When on, the first SessionStart(clear) of a host process that has a fresh `pending.<host_pid>.json` (written by the
// Stop hook) resumes the paused role: it claims the role's handoff slot (ADR-4962 Decision 3), runs the user's
// `claim_command`, consumes the handoff through `state session-resume`, commits the removal when the files are tracked
// and clean, runs the user's `context_command`, writes `resumed.<host_pid>.json` and injects the handoff as
// `additionalContext`. With nothing addressed to this process it prints one line naming the unclaimed handoffs.
// Process identity fails closed (a record is read only for the host process found by ancestry), crash policy ALLOW, and
// `*_command` values come from user defaults and the environment only; the GSD_RESUME_* environment is data.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { HOOK_ON_CRASH, allow, crash } = require('./lib/hook-exit.js');
const shared = require('./lib/autopause-shared.js');

const ON_CRASH = HOOK_ON_CRASH.ALLOW;

const HANDOFF_FULL_MAX = 32768;
const HANDOFF_EXCERPT = 8192;
const STATE_EXCERPT = 4096;
const CONTEXT_MAX = 4096;
const LISTING_MAX = 8;
const CLAIM_STALE_SECONDS = 86400;
const COMMIT_MESSAGE = 'docs(resume): consume the pause handoff';
const COMMIT_REASON_RE = /^[a-z][a-z0-9_]{0,63}$/;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isControl = (ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127;
// A NUL in an env value makes spawn throw, so every control character is stripped from the session name.
const cleanName = (name) => (typeof name === 'string' ? Array.from(name).filter((ch) => !isControl(ch)).join('') : '');

// `query commit` exits 0 when it skips on purpose (commit_docs, .gitignore), finds nothing to commit, or reports a
// failed stage or commit in its JSON. Returns `{ commit: 'skipped' | 'failed', reason }` for any of those (reason is
// a plain token, else 'not_committed'), or null when the output reports no non-commit.
function commitOutcome(stdout) {
  let body;
  try { body = JSON.parse(stdout); } catch { return null; }
  if (!isObject(body) || (body.skipped !== true && body.committed !== false)) return null;
  const reason = typeof body.reason === 'string' && COMMIT_REASON_RE.test(body.reason) ? body.reason : 'not_committed';
  const skipped = body.skipped === true || (reason === 'nothing_to_commit' && body.error === undefined);
  return { commit: skipped ? 'skipped' : 'failed', reason };
}

/**
 * `{ text, size, cut }` for the first `max` bytes of a regular file (no symlink, no FIFO), or null when the file is absent
 * or unreadable. `size` is the file's whole size; `cut` is true when more than `max` bytes were not read.
 */
function readBounded(file, max) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return null;
    const take = Math.min(st.size, max);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const buf = Buffer.alloc(take);
      const got = fs.readSync(fd, buf, 0, take, 0);
      const text = buf.subarray(0, got).toString('utf8').replace(/�+$/, '');
      return { text, size: st.size, cut: st.size > max };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** The unclaimed handoff file names (kinds latest, session, legacy) in `.planning/`, sorted. Never throws. */
function unclaimedHandoffs(cwd) {
  try {
    return fs.readdirSync(path.join(cwd, '.planning'))
      .filter((name) => {
        const entry = shared.classifyHandoffName(name);
        return entry !== null && entry.kind !== 'claimed';
      })
      .sort();
  } catch {
    return [];
  }
}

function listing(cwd) {
  const names = unclaimedHandoffs(cwd);
  if (names.length === 0) return null;
  const shown = names.slice(0, LISTING_MAX).join(', ');
  const more = names.length > LISTING_MAX ? ` (+${names.length - LISTING_MAX} more)` : '';
  return `Unclaimed handoffs in .planning/: ${shown}${more}. Run /gsd:resume-work to pick one up.`;
}

const elsewhere = (project) => 'The current directory is not this session\'s project, to which the handoff\'s paths and git ' +
  `state are relative; before acting on them run this command as it is, alone, and stop if it fails: ${shared.cdCommand(project)}`;

const hookOutput = (text) => ({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } });

/**
 * The verdict for a pending record against the host process and the new session:
 *   malformed — not a record this hook understands (left on disk untouched)
 *   foreign   — names another process, or a start / session id that disagrees with the host (left on disk untouched)
 *   self      — written for the session that is starting, not a pause that cleared (removed)
 *   stale     — older than `pending_ttl_minutes` (removed)
 *   ok        — act on it
 */
function judgePending(record, host, sessionId, nowMs, config) {
  const role = record.role_id;
  const names = typeof role === 'string' ? shared.handoffPairNames(role) : null;
  const created = typeof record.created_at === 'string' ? Date.parse(record.created_at) : NaN;
  const wellFormed = Number.isInteger(record.host_pid)
    && Number.isFinite(record.host_started_at)
    && typeof record.old_session_id === 'string'
    && shared.sanitizeSessionId(record.old_session_id) === record.old_session_id
    && names !== null
    && isObject(record.handoff)
    && record.handoff.json === names.json
    && record.handoff.md === names.md
    && Number.isFinite(created)
    && created <= nowMs;
  if (!wellFormed) return { verdict: 'malformed' };
  const sameProcess = record.host_pid === host.pid && shared.sameHostStart(record.host_started_at, host);
  const sessionAgrees = host.sessionId === null || host.sessionId === undefined || host.sessionId === sessionId || host.sessionId === record.old_session_id;
  if (!sameProcess || !sessionAgrees) return { verdict: 'foreign' };
  if (record.old_session_id === sessionId) return { verdict: 'self' };
  if (nowMs - created > config.pending_ttl_minutes * 60000) return { verdict: 'stale' };
  return { verdict: 'ok', role, names };
}

/** 'won' (marker held, caller must release), 'lost' (another session holds the role), 'failed' (cannot write here). */
function takeMarker(marker, nowMs) {
  const attempt = () => {
    try {
      const fd = fs.openSync(marker, 'wx');
      try {
        fs.writeFileSync(fd, String(Math.floor(nowMs / 1000)));
      } finally {
        fs.closeSync(fd);
      }
      return 'won';
    } catch (err) {
      return err && err.code === 'EEXIST' ? 'exists' : 'failed';
    }
  };
  const first = attempt();
  if (first !== 'exists') return first;
  // An empty or non-numeric marker is a live one being written; a numeric one older than a day is a crash leftover.
  const held = readBounded(marker, 64);
  const stamp = held === null ? '' : held.text.trim();
  let ageSeconds;
  if (/^\d+$/.test(stamp)) {
    ageSeconds = Math.floor(nowMs / 1000) - Number(stamp);
  } else {
    // An empty or unreadable marker is a live one being written until its own modification time says a day has passed.
    try { ageSeconds = Math.floor((nowMs - fs.lstatSync(marker).mtimeMs) / 1000); } catch { return 'lost'; }
  }
  if (ageSeconds <= CLAIM_STALE_SECONDS) return 'lost';
  try { fs.unlinkSync(marker); } catch { /* another session swept it first */ }
  const second = attempt();
  return second === 'won' ? 'won' : second === 'exists' ? 'lost' : 'failed';
}

function safely(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function runUserCommand(deps, command, env, cwd) {
  const r = safely(() => deps.runCommand(command, env, cwd), null);
  return r === null || r === undefined || r.status !== 0 ? { ok: false, status: r === null || r === undefined ? null : r.status, stdout: '' } : { ok: true, status: 0, stdout: typeof r.stdout === 'string' ? r.stdout : '' };
}

const describeFailure = (what, result) => `${what} failed${result.status === null || result.status === undefined ? ' to start' : ` (exit ${result.status})`}.`;

function resume(ctx) {
  const { cwd, dir, host, sessionId, nowMs, config, deps, env, role, names, pending } = ctx;
  const notes = [];
  for (const entry of config.ignored) {
    notes.push(`${entry.key} in the project's .planning/config.json was ignored: a project value never runs a command. Set it in ~/.gsd/defaults.json or GSD_AUTOPAUSE_${entry.key.toUpperCase()}.`);
  }

  const slotRel = `.planning/${names.json}`;
  const mdRel = `.planning/${names.md}`;
  const slotFile = path.join(cwd, slotRel);
  const mdFile = path.join(cwd, mdRel);
  // Recorded before the slot is touched: the claim renames it, and only a path that was tracked and clean is committed.
  const git = safely(() => deps.gitState(cwd, [slotRel, mdRel]), {}) || {};
  const tracked = (rel) => isObject(git[rel]) && git[rel].tracked === true && git[rel].clean === true;

  const marker = path.join(cwd, '.planning', `.handoff-claim.${role}`);
  const marked = takeMarker(marker, nowMs);
  if (marked !== 'won') shared.restorePending(dir, host.pid);
  if (marked === 'lost') return { text: [`Autopause: the handoff for role ${role} is being claimed by another session; nothing was consumed here.`, ...notes].join('\n') };
  if (marked === 'failed') return { text: [`Autopause: the claim marker for role ${role} could not be written; nothing was consumed.`, ...notes].join('\n') };

  const claimedName = shared.claimedHandoffName(role, sessionId);
  const claimedFile = path.join(cwd, '.planning', claimedName);
  let claimed = false;
  try {
    fs.renameSync(slotFile, claimedFile);
    claimed = true;
  } catch { /* another session consumed the slot first */ }
  try { fs.unlinkSync(marker); } catch { /* already gone */ }
  if (!claimed) return { text: [`Autopause: no unclaimed handoff for role ${role}: another session consumed ${names.json} first.`, ...notes].join('\n') };

  // The continue-here markdown is read before anything removes it (session-resume removes only the claimed JSON).
  const md = readBounded(mdFile, HANDOFF_FULL_MAX + 1);
  let handoffText;
  let mdWhole = false;
  let mdCut = false;
  if (md !== null) {
    if (md.size <= HANDOFF_FULL_MAX) {
      handoffText = md.text;
      mdWhole = true;
    } else {
      handoffText = readBounded(mdFile, HANDOFF_EXCERPT).text;
      mdCut = true;
    }
  } else {
    const json = readBounded(claimedFile, HANDOFF_FULL_MAX);
    handoffText = json === null ? '(the handoff file could not be read)' : json.text;
    if (json !== null && json.cut) notes.push(`${claimedName} is larger than ${HANDOFF_FULL_MAX} bytes: only the first ${HANDOFF_FULL_MAX} bytes are shown here.`);
  }

  const commandEnv = {
    ...env,
    GSD_RESUME_CLAUDE_PID: String(host.pid),
    GSD_RESUME_OLD_SESSION_ID: pending.old_session_id,
    GSD_RESUME_SESSION_ID: sessionId,
    GSD_RESUME_SESSION_NAME: cleanName(host.name),
    GSD_RESUME_ROLE_ID: role,
    GSD_RESUME_HANDOFF_JSON: claimedName,
    GSD_RESUME_CONTINUE_HERE: names.md,
    GSD_RESUME_CWD: cwd,
  };

  if (config.claim_command !== null) {
    const result = runUserCommand(deps, config.claim_command, commandEnv, cwd);
    if (!result.ok) notes.push(describeFailure('claim_command', result));
  }

  // Before anything is consumed: a command that stalls past the host's hook timeout must leave the handoff claimed, not lost.
  let contextText = '';
  let contextCut = false;
  if (config.context_command !== null) {
    const result = runUserCommand(deps, config.context_command, commandEnv, cwd);
    if (!result.ok) notes.push(describeFailure('context_command', result));
    else {
      const bytes = Buffer.from(result.stdout, 'utf8');
      contextCut = bytes.length > CONTEXT_MAX;
      contextText = bytes.subarray(0, CONTEXT_MAX).toString('utf8').replace(/�+$/, '');
    }
  }

  const resumeResult = safely(() => deps.runTool(['state', 'session-resume', '--handoff', claimedName, '--session', sessionId, '--role-id', role, '--action', 'resume'], cwd), null);
  const resumed = resumeResult !== null && resumeResult !== undefined && resumeResult.status === 0;
  let committed = 'skipped';
  let commitReason = null;
  if (!resumed) {
    notes.push(`state session-resume failed${resumeResult && resumeResult.status !== undefined && resumeResult.status !== null ? ` (exit ${resumeResult.status})` : ' to run'}; ${claimedName} stays in .planning/ for /gsd:resume-work.`);
  } else {
    const consumed = [slotRel];
    if (mdWhole) {
      try { fs.rmSync(mdFile, { force: true }); consumed.push(mdRel); } catch { notes.push(`${names.md} could not be removed.`); }
    } else if (mdCut) {
      notes.push(`${names.md} is larger than ${HANDOFF_FULL_MAX} bytes: only the first ${HANDOFF_EXCERPT} bytes are shown here and the file is left on disk.`);
    }
    const files = consumed.filter(tracked);
    if (files.length > 0) {
      const commit = safely(() => deps.runTool(['query', 'commit', COMMIT_MESSAGE, '--files', ...files, '.planning/STATE.md', '--files-removed', ...files], cwd), null);
      if (commit !== null && commit !== undefined && commit.status === 0) {
        const outcome = commitOutcome(typeof commit.stdout === 'string' ? commit.stdout : '');
        committed = outcome === null ? 'requested' : outcome.commit;
        commitReason = outcome === null ? null : outcome.reason;
        if (committed === 'failed') notes.push(`The commit of the consumed handoff failed (${commitReason}); the removal is in the working tree.`);
      } else {
        committed = 'failed';
        notes.push(`The commit of the consumed handoff failed${commit && commit.status !== undefined && commit.status !== null ? ` (exit ${commit.status})` : ' to run'}; the removal is in the working tree.`);
      }
    }
  }

  const state = readBounded(path.join(cwd, '.planning', 'STATE.md'), STATE_EXCERPT);

  const written = shared.writeReplace(path.join(dir, `resumed.${host.pid}.json`), {
    host_pid: host.pid,
    host_started_at: host.startedAt,
    old_session_id: pending.old_session_id,
    session_id: sessionId,
    role_id: role,
    claimed_as: claimedName,
    resumed_at: new Date(nowMs).toISOString(),
    session_resume: resumed ? 'ok' : 'failed',
    commit: committed,
    commit_reason: commitReason,
  });
  if (written !== 'written') notes.push('The resumed record could not be written.');

  const lines = [
    `Autopause resumed role ${role}: session ${pending.old_session_id} was paused and cleared, and this is session ${sessionId}. The handoff below was written by the paused session; continue from it without asking the user to repeat it.`,
    ...notes,
    '',
    '## Handoff',
    handoffText,
  ];
  if (state !== null) lines.push('', '## STATE.md', state.text);
  if (contextText !== '') lines.push('', '## Context command output', contextText, ...(contextCut ? [`[output truncated at ${CONTEXT_MAX} bytes]`] : []));
  return { text: lines.join('\n') };
}

function gitState(cwd, rels) {
  // A hook cannot require the compiled CLI (#3582), so readOnlyGitEnv() is unavailable; GIT_OPTIONAL_LOCKS=0 below is the same block.
  const run = (args) => spawnSync('git', ['-c', 'core.quotepath=off', ...args], { // allow-index-refresh: GIT_OPTIONAL_LOCKS=0 keeps `status` from taking .git/index.lock
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  const out = {};
  for (const rel of rels) {
    const tracked = run(['ls-files', '--error-unmatch', '--', rel]);
    const status = run(['status', '--porcelain', '--', rel]);
    out[rel] = { tracked: tracked.status === 0, clean: status.status === 0 && status.stdout.trim() === '' };
  }
  return out;
}

function runCommand(command, env, cwd) {
  const r = spawnSync(command, [], { shell: !shared.isPlainProgram(command), stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', env, cwd, windowsHide: true, maxBuffer: 4 * CONTEXT_MAX });
  const overflow = r.error && r.error.code === 'ENOBUFS';
  return { status: overflow ? 0 : r.error || r.status === null ? null : r.status, stdout: typeof r.stdout === 'string' ? r.stdout : '' };
}

function runTool(args, cwd) {
  const tools = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
  const r = spawnSync(process.execPath, [tools, ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { status: r.error || r.status === null ? null : r.status, stdout: typeof r.stdout === 'string' ? r.stdout : '' };
}

function productionDeps() {
  return { env: process.env, home: os.homedir(), now: () => Date.now(), host: undefined, runCommand, runTool, gitState };
}

/**
 * The hook's whole behavior. Returns `{ outcome: 'allow', output }`, where `output` is the SessionStart object to print or
 * null. Every host seam is in `deps` so a test supplies the clock, the host process, the spawns and the git state.
 */
function decide(input, deps = productionDeps()) {
  const allowed = { outcome: 'allow', output: null };
  try {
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
    if (input.source !== 'clear') return allowed;

    const nowMs = deps.now();
    const dir = shared.statePaths(cwd).dir;
    const host = deps.host === undefined ? shared.hostProcess({ env, home }) : deps.host;
    // A session outside its project is told first where the paths below belong.
    const say = (text) => ({ outcome: 'allow', output: hookOutput(moved ? `${elsewhere(cwd)}\n${text}` : text) });
    const unaddressed = () => {
      const line = listing(cwd);
      return line === null ? allowed : say(line);
    };
    if (host === null) return unaddressed();

    const pending = shared.readPending(dir, host.pid);
    if (pending === null) return unaddressed();
    const judged = judgePending(pending, host, sessionId, nowMs, config);
    if (judged.verdict === 'self' || judged.verdict === 'stale') shared.removePending(dir, host.pid);
    if (judged.verdict !== 'ok') return unaddressed();
    if (!shared.claimPending(dir, host.pid)) return unaddressed();

    const result = resume({ cwd, dir, host, sessionId, nowMs, config, deps, env, role: judged.role, names: judged.names, pending });
    return say(result.text);
  } catch {
    return allowed;
  }
}

function main() {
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

module.exports = { decide, COMMIT_REASON_RE };
