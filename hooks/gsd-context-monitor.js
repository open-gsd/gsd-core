#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// Context Monitor - PostToolUse/AfterTool hook (Gemini uses AfterTool)
// Reads context metrics from the statusline bridge file and injects
// warnings when context usage is high. This makes the AGENT aware of
// context limits (the statusline only shows the user).
//
// How it works:
// 1. The statusline hook writes metrics to claude-ctx-{session_id}.json in the
//    context folder (lib/private-temp.js)
// 2. This hook reads those metrics after each tool use
// 3. When remaining context drops below thresholds, it injects a warning
//    as additionalContext, which the agent sees in its conversation
//
// Thresholds:
//   WARNING  (remaining <= 35%): Agent should wrap up current task
//   CRITICAL (remaining <= 25%): Agent should stop immediately and save state
// "remaining" is of the auto-compact threshold — the statusline puts the
// bridge on that scale (#4985), so both fire before Claude Code compacts.
// Both fire-points are overridable per project via .planning/config.json
// (hooks.context_warning_threshold / hooks.context_critical_threshold, #4285);
// the values above are the defaults used when the keys are absent or unusable.
//
// Debounce: 5 tool uses between warnings to avoid spam
// Severity escalation bypasses debounce (WARNING -> CRITICAL fires immediately)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { HOOK_ON_CRASH, allow, crash } = require('./lib/hook-exit.js');
const { readConfigFileBounded, projectConfigPath } = require('./lib/config-read.js');
const { contextFileName, contextTempDir, findContextFile, ownFileState } = require('./lib/private-temp.js');

// This hook only injects an advisory context-usage warning; it never blocks
// the tool call it rides in on. A crash here (e.g. a malformed bridge file)
// must not turn a PostToolUse advisory into a blocked tool call — losing a
// context warning is far cheaper than stalling the agent's work (#3911).
const ON_CRASH = HOOK_ON_CRASH.ALLOW;

const WARNING_THRESHOLD = 35;  // remaining_percentage <= 35% (default, see resolveThresholds)
const CRITICAL_THRESHOLD = 25; // remaining_percentage <= 25% (default, see resolveThresholds)
const STALE_SECONDS = 60;      // ignore metrics older than 60s
const DEBOUNCE_CALLS = 5;      // min tool uses between warnings
// How long after a PreCompact readings stay suspect. The watermark records the
// compaction's START; the compaction keeps running after it, and a statusline
// render during it stamps the PRE-compaction reading with a CURRENT timestamp
// (Codex review of #3808, round 3) — so "newer than the watermark" alone still
// admits it. Everything inside this window is dropped instead. The cost is
// bounded: a healthy reading dropped here behaves identically to an accepted
// one (it would exit above-threshold anyway). A genuine exhaustion reading
// inside the window is SKIPPED, not queued — its warning and its #1974
// breadcrumb both fire on the next reading after the window, so they are
// delayed by at most this window plus the accepted skew below when a later
// reading comes, and lost when
// none does, i.e. when the session ends inside the window (review of #3808,
// round 9). That loss is accepted over the alternative, which is trusting a
// reading that may be the pre-compaction value under a fresh timestamp.
const COMPACT_GRACE_SECONDS = 60;
// How far AHEAD of this process's clock a watermark may be and still be
// honored. PreCompact stamps it from the same clock as the reader, so the
// legitimate skew is 0; this tolerance only absorbs a clock step. It is a
// THRESHOLD, so it is named rather than inlined and carries its own boundary
// trio (Codex review of #3808, round 4). Note it also extends the mute: a
// watermark this far ahead pushes first recovery from +61 to +66 (measured).
const WATERMARK_SKEW_SECONDS = 5;

// Resolve the two fire-points from the project's `.planning/config.json`
// (#4285). The constants above are the DEFAULTS; a project overrides either one
// through `hooks.context_warning_threshold` / `hooks.context_critical_threshold`,
// which is what keeps a tuned fire-point alive across updates — this file is in
// the MANAGED registry, so an edit to the constants is re-staged away by the
// next install.
//
// TOTAL and never-throwing: this hook must not block the tool call it rides in
// on, so every unusable input degrades to the default instead of raising.
// Unusable is decided by Number.isFinite, which is type-strict (the string
// "30" and true are both rejected, unlike the global isFinite), plus the 0-100
// domain of the remaining_percentage these are compared against.
//
// The PAIR is validated too, and falls back TOGETHER. `critical >= warning` has
// no coherent reading — critical fires deeper into the window than warning —
// and honouring one side of an inconsistent pair silently picks which of the
// operator's two numbers to discard. This also rejects a single override that
// contradicts the OTHER key's default (warning 20 with critical absent, i.e.
// 25); the resulting pair is the same nonsense either way. Set-time validation
// cannot stand in for this check: `config-set` writes one key per call, so
// tuning both (warning first, then critical) is transiently inconsistent on
// disk, and refusing it there would block a legitimate configuration.
function resolveThresholds(hooks) {
  const defaults = { warning: WARNING_THRESHOLD, critical: CRITICAL_THRESHOLD };
  if (!hooks || typeof hooks !== 'object') return defaults;

  const usable = (value, fallback) =>
    (Number.isFinite(value) && value >= 0 && value <= 100) ? value : fallback;

  const warning = usable(hooks.context_warning_threshold, WARNING_THRESHOLD);
  const critical = usable(hooks.context_critical_threshold, CRITICAL_THRESHOLD);

  return critical < warning ? { warning, critical } : defaults;
}

// One DEFINITION of what counts as a lifecycle event name, shared by the #3709
// PreCompact reset and the #2289 output-envelope allowlist. Two call sites, one
// rule — so the two cannot drift into disagreeing about what "no event name" is.
// TOTAL, and STRICT about type: only an actual string is an event name. The old
// inline expression threw on a truthy non-string, and hoisting it ahead of the
// pipeline would have moved that throw ahead of the side effects #2289
// documents as always running; a String() coercion is no better — it renders
// ['PreCompact'] as 'PreCompact' and would run the reset off a malformed
// payload, and a hostile toString still throws (Codex review of #3808,
// round 3). typeof does neither: any non-string reads as "no event" — silent,
// side effects intact — on both call sites.
function readEventName(data) {
  const name = data && data.hook_event_name;
  if (typeof name === 'string') return name.trim();
  // ABSENT vs MALFORMED are not the same event (Codex review of #3808, round 7,
  // measured base-vs-head). A MISSING name is the documented pre-#2289 Gemini
  // fallback: under GEMINI_API_KEY it means AfterTool and still emits. A name
  // that is PRESENT but not a string is a malformed payload and must not
  // inherit that fallback — at the merge-base it threw on `.trim()` after the
  // side effects, so no envelope was ever produced, and collapsing both onto ''
  // silently turned `42`, `{}` and `['PreCompact']` into emitting AfterTool
  // events. Measured: base silent, head emitted, for both `42` and
  // `['PreCompact']`. null keeps them distinguishable while staying unequal to
  // every event name, so the PreCompact reset and the allowlist below are
  // byte-for-byte unchanged for every well-formed payload.
  return (name === undefined || name === null) ? '' : null;
}

// SENTINEL WRITE HARDENING (review of #3808, round 7). `warnPath` lives in the
// context folder, a temporary folder whose files persist across invocations —
// so an object already sitting there may be a symlink. The three routine debounce-accounting writes were bare
// writeFileSync, which follows one and writes through to its target, while the
// PreCompact clear and the compaction watermark in this same file already
// refuse to. Unlink-then-O_EXCL is the watermark's own shape (the watermark
// write itself now calls this helper — review round 10): the unlink
// removes any existing object (regular file or link) and O_EXCL then refuses
// to create through one, so the write can only ever land on a fresh regular
// file this process made. Best effort by design — a lost sentinel write costs
// only debounce accounting, which is never worth breaking the hook over, so
// every failure is swallowed exactly as the watermark write's is.
// NOT an atomic read-modify-write, and not claimed to be (Codex review of
// #3808, round 7): two concurrent invocations can read the same state and race
// through unlink/create, so one invocation's accounting can be lost — the same
// lost-update race the bare writeFileSync already had, not a class this change
// introduces. What a lost write leaves behind is whatever the competing writer
// wrote, which may be a perfectly valid sentinel; it does not reliably mean
// "defaults on the next call". Advisory debounce bookkeeping is the right place
// to accept that.
// The read-side twin of writeSentinel (review of #3808, round 9). Both
// sentinel files this hook reads — the compaction watermark and the warn
// state — must be read the same way: lstat first so a planted link, FIFO or
// directory is refused before any open; O_NOFOLLOW so a link raced in between
// is refused by the kernel too (0 on Windows, where lstat already carries the
// check); a 4096-byte bound so a planted large file cannot stall a
// synchronous read. Rounds 4 and 7 each wrote that sequence inline at their
// own call site, which left two copies to keep in step by hand. One place
// now. Refusal THROWS; every caller already wraps the read in a try/catch and
// degrades to "no file", which is the same behaviour the inline copies had.
function readSentinel(target) {
  const st = fs.lstatSync(target);
  if (!st.isFile() || st.size > 4096) throw new Error('not a plain sentinel');
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const buf = Buffer.alloc(st.size);
    // The RETURN VALUE, not just the call (review of #3808, round 11). A file that shrinks
    // between the lstat above and this read — a concurrent legitimate writer truncating
    // mid-write, not the planted-object case the rest of this function guards — leaves the tail
    // of `buf` zero-filled, and those NULs reach JSON.parse as garbage. Every caller already
    // treats a throw here as "no file", so refusing a short read is both safer and the same
    // outcome the caller would reach one line later, stated on purpose rather than by accident.
    const bytesRead = fs.readSync(fd, buf, 0, st.size, 0);
    if (bytesRead !== st.size) throw new Error('sentinel shrank under the read');
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}

function writeSentinel(target, payload) {
  try {
    try {
      fs.unlinkSync(target);
    } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e;
    }
    const fd = fs.openSync(
      target,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
    );
    try {
      // LOOP, and check progress (Codex review of round 11). A single `fs.writeSync` is
      // permitted to write fewer bytes than it was given, and the return value was discarded —
      // a short write left a truncated sentinel that JSON.parse rejects, silently defeating the
      // debounce accounting or the compaction watermark this write exists to record. Node's own
      // `writeFileSync` loops for exactly this reason; the explicit no-progress guard keeps a
      // pathological fd from spinning. Symmetric with the bytesRead check in readSentinel.
      const buf = Buffer.from(payload, 'utf8');
      let written = 0;
      while (written < buf.length) {
        const n = fs.writeSync(fd, buf, written, buf.length - written);
        if (!(n > 0)) throw new Error('sentinel write made no progress');
        written += n;
      }
    } finally { fs.closeSync(fd); }
  } catch (e) { /* best effort — see above */ }
}

// The calendar day the CRITICAL auto-record writes into STATE.md (#4905): the
// operator's LOCAL day through the clock seam, which honors GSD_NOW_MS under
// GSD_TEST_MODE, like every other date GSD stamps into planning files. The
// clock is compiled into gsd-core/bin/lib/, so it is reached through the
// self-healing build seam (#3582). If the library is missing and cannot
// self-build, the host's local day stands in — still never the UTC day.
function localDayStamp() {
  try {
    const { ensureRuntimeBuild } = require('../gsd-core/bin/ensure-runtime-build.cjs');
    ensureRuntimeBuild();
    return require('../gsd-core/bin/lib/clock.cjs').realClock.localToday();
  } catch {
    const now = new Date();
    return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  }
}

// The Stopped At breadcrumb for /gsd:resume-work (#1974). usedPct is coerced to
// a safe number in case the bridge file is malformed.
function criticalStoppedAt(usedPct) {
  return `context exhaustion at ${Number(usedPct) || 0}% (${localDayStamp()})`;
}

/**
 * Whether `state record-session` would end on a refused session pointer (#7975). Nobody reads the output of that
 * detached command, so the same read runs here first. A refusal writes its error to stderr and throws ExitError.
 * Any other failure refuses nothing. The check builds no runtime: with no library, the detached command builds it.
 */
function sessionPointerRefused(cwd) {
  if ((process.env.GSD_WORKSTREAM || '').trim()) return false;
  let ExitError;
  try {
    ({ ExitError } = require('../gsd-core/bin/lib/cli-exit.cjs'));
    const { peekActiveWorkstream } = require('../gsd-core/bin/lib/active-workstream-store.cjs');
    const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
    peekActiveWorkstream(resolveProjectContext(cwd));
    return false;
  } catch (err) {
    return ExitError !== undefined && err instanceof ExitError;
  }
}

/**
 * The autopause view the message needs, `{ enabled, threshold_used_pct }`, or null when autopause is off, unreadable or
 * unavailable (#4846 Phase 4). Read only when a message is about to be emitted, and never allowed to break the hook.
 */
function autopauseView(cwd) {
  try {
    // The session's project, which is not `cwd` once the session has left it (#7314): the same answer the hooks use.
    const { config } = require('./lib/autopause-shared.js').sessionProject({ cwd });
    return config.enabled === true ? { enabled: true, threshold_used_pct: config.threshold_used_pct } : null;
  } catch {
    return null;
  }
}

/**
 * The advisory text for one level. With autopause on the session gets one signal rather than a prompt to tell the user
 * (the Stop hook asks for the pause itself, so the session neither writes a handoff nor waits for a human); with it off
 * the messages are the ones the monitor has always sent. Never imperative beyond what #884 allows.
 */
function buildMessage({ level, isGsdActive, usage, autopause }) {
  const label = level === 'critical' ? 'CRITICAL' : 'WARNING';
  if (autopause && autopause.enabled === true) {
    const pct = autopause.threshold_used_pct;
    return level === 'critical'
      ? `CONTEXT ${label}: ${usage}` +
        `Autopause is on (the pause is requested at ${pct}% used) and context is nearly exhausted. Do not start new ` +
        'complex work and do not write the handoff yourself: the pause is requested at the next stop at or past that ' +
        'threshold, and this session is then cleared and resumed from its own handoff.'
      : `CONTEXT ${label}: ${usage}` +
        `Autopause is on: the pause runs at ${pct}% used. Wrap up the current task and avoid starting new complex ` +
        'work; the handoff is written when the pause is requested.';
  }
  if (level === 'critical') {
    return isGsdActive
      ? `CONTEXT CRITICAL: ${usage}` +
        'Context is nearly exhausted. Do NOT start new complex work or write handoff files — ' +
        'GSD state is already tracked in STATE.md. Inform the user so they can run ' +
        '/gsd:pause-work at the next natural stopping point.'
      : `CONTEXT CRITICAL: ${usage}` +
        'Context is nearly exhausted. Inform the user that context is low and ask how they ' +
        'want to proceed. Do NOT autonomously save state or write handoff files unless the user asks.';
  }
  return isGsdActive
    ? `CONTEXT WARNING: ${usage}` +
      'Context is getting limited. Avoid starting new complex work. If not between ' +
      'defined plan steps, inform the user so they can prepare to pause.'
    : `CONTEXT WARNING: ${usage}` +
      'Be aware that context is getting limited. Avoid unnecessary exploration or ' +
      'starting new complex work.';
}

let input = '';
// Assigned by main(); the handler below clears it. Declared out here rather
// than inside main() because the handler closes over it.
let stdinTimeout = null;

const handleStdinEnd = () => {
  clearTimeout(stdinTimeout);
  try {
    const data = JSON.parse(input);
    const sessionId = data.session_id;

    if (!sessionId) {
      allow(undefined);
    }

    // Reject session IDs that contain path traversal sequences or path separators.
    // session_id is used to construct temporary file paths — an unsanitized value
    // could escape the temp directory and read or write arbitrary files.
    if (/[/\\]|\.\./.test(sessionId)) {
      allow(undefined);
    }

    // #6360: a subagent's input carries the PARENT's session_id plus agent_id,
    // and every path below is keyed on session_id alone, so exit before any of
    // them is read or written, on every event. Only a non-empty string counts;
    // the why and the agent_type-only case: docs/context-monitor.md, "Safety".
    if (typeof data.agent_id === 'string' && data.agent_id !== '') {
      allow(undefined);
    }

    // #7975: the three files of a session live in the context folder
    // (lib/private-temp.js): the temporary directory itself when only this user
    // has access to it, else its private `gsd` folder. A statusline of an
    // earlier version still writes into the temporary directory. With no folder
    // to use, the debounce state has no place, so the monitor gives no warning
    // and starts nothing; PreCompact still removes the earlier file.
    const metricsName = contextFileName(sessionId);
    const earlierMetricsPath = path.join(os.tmpdir(), metricsName);
    const foundMetricsPath = findContextFile(sessionId);
    const contextDir = () => {
      try {
        return contextTempDir();
      } catch {
        return null;
      }
    };
    let warnPath = null;
    let watermarkPath = null;
    const useContextDir = () => {
      const dir = contextDir();
      if (dir === null) return null;
      warnPath = path.join(dir, `claude-ctx-${sessionId}-warned.json`);
      watermarkPath = path.join(dir, `claude-ctx-${sessionId}-compacted.json`);
      return dir;
    };

    // #3709: a compaction RESTARTS the context lifecycle, so neither the warn
    // sentinel nor the pre-compaction statusline reading may survive it. Full
    // rationale — what dies when the sentinel outlives a compaction, why the
    // reset sits ahead of the config gate and the metrics read, and why an
    // aborted compaction deliberately stays cleared — lives in ONE place:
    // docs/context-monitor.md, "PreCompact reset". Constraints the code itself
    // must keep are stated at their lines below.
    if (readEventName(data) === 'PreCompact') {
      // ORDERING ASSUMPTION, stated rather than enforced (review of #3808,
      // round 9): this reset and the debounce writeSentinel(warnPath) further
      // down are two writers to the same file, and nothing here serialises
      // them. A debounce invocation that read the pre-compaction state and
      // lands its write AFTER this unlink would resurrect exactly the stale
      // sentinel this block removes. The hook relies on the host dispatching a
      // session's hooks one at a time, which Claude Code does; the other
      // runtimes this hook is installed for are assumed to, and that is not
      // tested. A lock file would close it at the cost of a second file to
      // harden on every platform; not taken here.
      // BOTH files: with the sentinel gone but the bridge still holding the
      // pre-compaction reading (fresh for STALE_SECONDS), the next PostToolUse
      // would fire a spurious CRITICAL off a context the compaction just freed
      // (review of #3709).
      const dir = useContextDir();
      const staleFiles = new Set(dir === null ? [] : [warnPath, path.join(dir, metricsName)]);
      if (ownFileState(earlierMetricsPath) === 'own') staleFiles.add(earlierMetricsPath);
      for (const stale of staleFiles) {
        try {
          fs.unlinkSync(stale);
        } catch (e) {
          if (e && e.code === 'ENOENT') continue;   // already absent — that IS the reset
          // Best-effort fallback for a held handle (Windows EPERM/EBUSY):
          // truncate to EMPTY — the one state both readers treat exactly like
          // deletion, because JSON.parse('') throws. A well-formed "neutral"
          // value is NOT equivalent: '{}' debounces the first post-compaction
          // warning, '{"timestamp":0}' is never stale (falsy guard) and emits
          // "undefined%" (review of #3808). Never through a LINK: lstat
          // rejects non-regular files on every platform (Windows has no
          // effective O_NOFOLLOW — libuv defines it as 0 — and TEMP/TMP means
          // its tmpdir is not guaranteed per-user); O_NOFOLLOW additionally
          // closes the lstat→open substitution race where honored. Every
          // refusal lands in this give-up arm — including a Windows runner
          // refusing the write-open of a freshly written file outright —
          // which is why the fallback is best-effort, never asserted-on.
          try {
            if (fs.lstatSync(stale).isFile()) {
              fs.closeSync(fs.openSync(
                stale,
                fs.constants.O_WRONLY | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0)
              ));
            }
          } catch (e2) { /* give up, never throw */ }
        }
      }

      // COMPACTION WATERMARK (review of #3808, round 3). Deleting the bridge
      // only NARROWS the stale-reading window: the statusline is an
      // uncoordinated process that re-writes the bridge on every render, so a
      // render landing between this clear and the compaction's completion
      // re-creates the PRE-compaction reading with a CURRENT timestamp — and
      // it would sail past STALE_SECONDS as freshly valid. The watermark makes
      // the pre-compaction reading identifiable rather than merely absent: the
      // metrics read drops any reading not strictly newer than it. Written
      // through writeSentinel (review of #3808, round 10 — this block was the
      // shape writeSentinel was lifted from in round 7 and kept its own copy):
      // unlink-then-O_EXCL so an existing file — or a planted symlink — is
      // never followed or overwritten in place; failure to write degrades to
      // the old narrowing, never throws.
      writeSentinel(watermarkPath, JSON.stringify({ at: Math.floor(Date.now() / 1000) }));
      // allow(), not raw process.exit: #3911/ADR-3889 moved this hook onto the
      // declared-policy exit vocabulary while this PR was in review, and the
      // PreCompact branch is new here, so it needs the same conversion.
      // A compaction is never blocked by this hook — ALLOW is the policy the
      // rest of the file already declares.
      allow(undefined);
    }

    // Check if context warnings are disabled via config, and resolve the two
    // fire-points from the same read (#4285 — one config read, not two).
    // Collapsed existsSync+readFileSync into a single read guarded by try/catch
    // (ENOENT or parse error → use defaults, same as old "planningDir absent" branch).
    const cwd = data.cwd || process.cwd();
    let thresholds = { warning: WARNING_THRESHOLD, critical: CRITICAL_THRESHOLD };
    try {
      const configPath = projectConfigPath(cwd);
      const config = JSON.parse(readConfigFileBounded(configPath, { required: true }));
      if (config.hooks?.context_warnings === false) {
        allow(undefined);
      }
      // After the disable check, not before: a disabled monitor exits above and
      // never reaches a threshold, so resolving first would only add work to the
      // path that does nothing. allow() exits the process (it does not throw),
      // so this line is unreachable when warnings are off.
      thresholds = resolveThresholds(config.hooks);
    } catch (e) {
      // Missing or unparseable config → proceed with defaults (context warnings
      // enabled, thresholds at the constants above, which `thresholds` already holds)
    }

    // If no metrics file, this is a fresh session -- exit silently.
    // Collapsed existsSync+readFileSync: ENOENT → exit 0 (identical to old !existsSync branch),
    // other errors rethrow to the outer catch (swallowed → exit 0, as before).
    //
    // Through readSentinel, like the other two (review of #3808, round 11). This read was the
    // asymmetry left in this file: the metrics path sits beside `warnPath` and
    // `watermarkPath` (same folder, same predictable `claude-ctx-{sessionId}` shape), it is the
    // only one of the three read on EVERY invocation, and it was the only one still reached by a
    // bare readFileSync — so the symlink-to-FIFO stall the other two are hardened against was
    // still reachable here, on the highest-traffic path in the file. The 4096-byte bound is
    // ample: the statusline writes four fixed fields (`gsd-statusline.js`, ~140 bytes with a
    // UUID session id), so no legitimate bridge approaches it. A refusal throws and lands in the
    // rethrow below exactly as an unreadable or malformed bridge already did.
    if (foundMetricsPath === null || useContextDir() === null) allow(undefined);
    let metricsRaw;
    try {
      metricsRaw = readSentinel(foundMetricsPath);
    } catch (e) {
      if (e && e.code === 'ENOENT') allow(undefined);
      throw e;
    }
    const metrics = JSON.parse(metricsRaw);
    const now = Math.floor(Date.now() / 1000);

    // #3709 (round 3): a reading not clearly PAST the compaction is suspect,
    // whatever its timestamp says — the statusline re-writes the bridge on
    // every render, and a render during the compaction stamps the OLD
    // remaining_percentage with a current time. The watermark records the
    // compaction's START, so "newer than the watermark" alone still admits a
    // mid-compaction render (Codex review of #3808, round 3): the grace
    // window covers the compaction's own duration. `!(>)` rather than `<=` so
    // a missing/zero/garbage timestamp is also dropped once a compaction has
    // happened — an unstamped reading cannot prove it is post-compaction.
    //
    // The watermark itself must be SANE to count: one stamped in the future
    // (a clock step backwards, a stray file) would otherwise drop every
    // reading indefinitely and silently self-disable monitoring — so it is
    // honored only when its own timestamp is not ahead of this process's
    // clock (small skew allowed). No watermark, an unreadable one, or an
    // insane one all degrade to the plain STALE_SECONDS behaviour below.
    //
    // READ HARDENING (Codex review of #3808, round 4). The WRITE side already
    // refuses to follow or overwrite a planted object (unlink-then-O_EXCL
    // above), but this read was a bare readFileSync — so on any write-side
    // give-up the planted object survived and every later invocation followed
    // it. In a folder that another account can write, that is a mute primitive (a planted
    // recent watermark suppresses monitoring) and a stall primitive (a symlink
    // to a FIFO blocks this synchronous read indefinitely; measured: such a
    // read is still running after 300ms). The same lstat + O_NOFOLLOW pair the
    // sentinel path uses, plus a size bound, applied to the file this PR adds.
    // Every refusal degrades to "no watermark", never throws.
    try {
      const watermark = JSON.parse(readSentinel(watermarkPath));
      if (
        watermark && typeof watermark.at === 'number'
        && watermark.at <= now + WATERMARK_SKEW_SECONDS
        && !(metrics.timestamp > watermark.at + COMPACT_GRACE_SECONDS)
      ) {
        // Same #3911/ADR-3889 conversion as the PreCompact branch above: this
        // gate is new in this PR, so it did not exist to be migrated.
        allow(undefined);
      }
    } catch (e) { /* no watermark — nothing to compare against */ }

    // Ignore stale metrics
    if (metrics.timestamp && (now - metrics.timestamp) > STALE_SECONDS) {
      allow(undefined);
    }

    const remaining = metrics.remaining_percentage;
    const usedPct = metrics.used_pct;

    // No warning needed
    if (remaining > thresholds.warning) {
      allow(undefined);
    }

    // Debounce: check if we warned recently. `warnPath` is resolved above, next to
    // the metrics path, because the PreCompact reset needs it before this point.
    let warnData = { callsSinceWarn: 0, lastLevel: null };
    let firstWarn = true;

    // Collapsed existsSync+readFileSync: ENOENT or parse error → keep default warnData
    // (same as old "file absent" branch). firstWarn tracks whether we read a valid sentinel.
    //
    // READ HARDENING (self-found while addressing round 7; same class, same
    // file). Hardening the writes above leaves this read as a bare
    // readFileSync on warnPath, which is the exact asymmetry round 7 asks be
    // removed from the write side — and the watermark's read was hardened in
    // round 4 for this same reason, so leaving this one recreates it. It was
    // not the LAST bare read in the file: the statusline bridge kept its own
    // until round 11 found it. All three go through readSentinel now. The
    // exposure is real but bounded: the writes now unlink any planted object,
    // so only a read reaching this line BEFORE the first write of an
    // invocation can follow one, and re-planting reopens it every invocation.
    // Following it is a mute primitive — attacker-chosen callsSinceWarn keeps
    // the debounce arm below taken so no warning is ever emitted — and a
    // symlink to a FIFO stalls this synchronous read, the same two primitives
    // measured on the watermark. Same lstat + O_NOFOLLOW + size bound; every
    // refusal degrades to the default warnData this catch already produces,
    // so a normal regular file behaves exactly as before.
    try {
      warnData = JSON.parse(readSentinel(warnPath));
      firstWarn = false;
    } catch (e) {
      // Missing or corrupted sentinel → firstWarn stays true, warnData stays at defaults
    }

    warnData.callsSinceWarn = (warnData.callsSinceWarn || 0) + 1;

    const isCritical = remaining <= thresholds.critical;
    const currentLevel = isCritical ? 'critical' : 'warning';

    // Emit immediately on first warning, then debounce subsequent ones
    // Severity escalation (WARNING -> CRITICAL) bypasses debounce
    const severityEscalated = currentLevel === 'critical' && warnData.lastLevel === 'warning';
    if (!firstWarn && warnData.callsSinceWarn < DEBOUNCE_CALLS && !severityEscalated) {
      // Update counter and exit without warning
      writeSentinel(warnPath, JSON.stringify(warnData));
      allow(undefined);
    }

    // Reset debounce counter
    warnData.callsSinceWarn = 0;
    warnData.lastLevel = currentLevel;
    writeSentinel(warnPath, JSON.stringify(warnData));

    // Detect if GSD is active (has .planning/STATE.md in working directory)
    const isGsdActive = fs.existsSync(path.join(cwd, '.planning', 'STATE.md'));

    // On CRITICAL with active GSD project, auto-record session state as a
    // breadcrumb for /gsd:resume-work (#1974). Fire-and-forget subprocess —
    // doesn't block the hook or the agent. Fires ONCE per CRITICAL session,
    // guarded by warnData.criticalRecorded to prevent repeated overwrites
    // of the "crash moment" record on every debounce cycle.
    if (isCritical && isGsdActive && !warnData.criticalRecorded && !sessionPointerRefused(cwd)) {
      try {
        // Runtime-agnostic path: this hook lives at <runtime-config>/hooks/
        // and gsd-tools.cjs lives at <runtime-config>/gsd-core/bin/.
        // Using __dirname makes this work on Claude Code, OpenCode, Gemini,
        // Kilo, etc. without hardcoding ~/.claude/.
        const gsdTools = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
        const stoppedAt = criticalStoppedAt(usedPct);
        // #6797 (ADR-4962): attribute the breadcrumb to the session that ran out of context, so a second session on
        // this .planning/ is not read as the one that did. argv, never a shell: the id is data. A dash-led id would be
        // read as a flag by the CLI's argument parser and lose the breadcrumb, so it is not passed.
        const sessionArgs = String(sessionId).startsWith('-') ? [] : ['--session', sessionId];
        spawn(
          process.execPath,
          [gsdTools, 'state', 'record-session', '--stopped-at', stoppedAt, ...sessionArgs],
          { cwd, detached: true, stdio: 'ignore', windowsHide: true }
        ).unref();
        warnData.criticalRecorded = true;
        // Persist the sentinel so subsequent debounce cycles don't re-fire
        writeSentinel(warnPath, JSON.stringify(warnData));
      } catch { /* non-critical — don't let state recording break the hook */ }
    }

    // Build advisory warning message (never use imperative commands that
    // override user preferences — see #884). The percentages are of the
    // auto-compact threshold (#4985); the token counts, when the bridge has
    // them, are the ones /context shows (#2451).
    const kTokens = n => `${Math.round(n / 1000)}k`;
    const tokenDetail = Number.isFinite(metrics.used_tokens) && Number.isFinite(metrics.threshold_tokens)
      ? ` (${kTokens(metrics.used_tokens)} of ${kTokens(metrics.threshold_tokens)} usable tokens)`
      : '';
    const usage = `Usage at ${usedPct}%${tokenDetail}. Remaining: ${remaining}%. `;
    const message = buildMessage({ level: currentLevel, isGsdActive, usage, autopause: autopauseView(cwd) });

    // #2289: the hookSpecificOutput.additionalContext envelope is only a valid
    // output shape for the context-injection events (PostToolUse, and AfterTool
    // for the Gemini dialect). This hook is also wired to other lifecycle events
    // on some hosts — Codex registers it under Stop / SubagentStart /
    // SubagentStop / PreCompact (#772) — and those reject the envelope
    // ("hook returned invalid stop hook JSON output"). Use a POSITIVE allowlist:
    // emit only for injection-capable events; every other event, and a
    // missing/unrecognized name, exits 0 with no stdout. A Stop-only blacklist is
    // not enough — a missing name would still fall through to the injection path.
    // All side effects above (debounce counter, one-time critical-session
    // recording) have already run regardless of whether output is emitted.
    const eventName = readEventName(data);
    // Preserve the pre-#2289 Gemini fallback: a missing event name under a
    // Gemini-dialect runtime (GEMINI_API_KEY set) still means AfterTool, so its
    // advisory output is unchanged. A missing name on any other host is silent.
    const geminiFallback = eventName === "" && !!process.env.GEMINI_API_KEY;
    const injectionSupported = eventName === "PostToolUse" || eventName === "AfterTool" || geminiFallback;

    if (injectionSupported) {
      const output = {
        hookSpecificOutput: {
          hookEventName: eventName || "AfterTool",
          additionalContext: message,
          severity: currentLevel
        }
      };
      process.stdout.write(JSON.stringify(output));
    }
  } catch (e) {
    // Silent fail -- never block tool execution.
    // ON_CRASH is declared ALLOW at module top: this preserves today's
    // exit(0) fail-open behavior exactly (#3911).
    crash(ON_CRASH, undefined);
  }
};

// The stdin adapter is the only side-effecting statement in this file, so it is
// the only thing that must not run on `require()`. Gating it lets a test import
// `resolveThresholds` and drive it directly — the repo's own conclusion for a
// seam like this (CONTEXT-INDEX, on the ROADMAP Requirements parser: a closure
// reachable only by spawning the CLI is one "no fast-check property can do").
// A spawn-per-case property test is not the same test: it would exercise the
// resolver at whatever pairs survive to an observable severity, not over its
// whole numeric domain.
/* istanbul ignore next -- stdin adapter, exercised via spawnSync in tests */
function main() {
  // Timeout guard: if stdin doesn't close within 10s (e.g. pipe issues on
  // Windows/Git Bash, or slow Claude Code piping during large outputs),
  // exit silently instead of hanging until Claude Code kills the process
  // and reports "hook error". See #775, #1162.
  stdinTimeout = setTimeout(() => allow(undefined), 10000);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => input += chunk);
  process.stdin.on('end', handleStdinEnd);
}

if (require.main === module) {
  main();
}

// Exported for tests only. resolveThresholds and the two constants serve the
// #4285 property test; the constants ride along so a test asserts the fallback
// pair against the SOURCE of truth rather than re-hardcoding 35/25 — a test
// carrying its own copy of the defaults would stay green if the constants were
// edited. criticalStoppedAt lets the #4905 test pin the breadcrumb's day
// without waiting on the detached record-session writer (#3726).
// buildMessage is the pure message seam the #7029 autopause tests drive for every level x project x autopause case.
module.exports = { resolveThresholds, WARNING_THRESHOLD, CRITICAL_THRESHOLD, criticalStoppedAt, buildMessage };
