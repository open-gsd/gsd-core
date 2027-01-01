#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}

// Antigravity hook protocol adapter (#6648).
//
// Antigravity runs the commands in hooks.json with a camelCase payload on stdin
// (hookEventName, cwd, conversationId, transcriptPath, toolCall{id,name,args}) and only honours a
// block delivered as exit 0 plus a JSON object on stdout; a non-zero exit, a timeout or invalid
// JSON FAILS OPEN. The shared GSD hook scripts speak the Claude Code protocol. This adapter is the
// one seam between the two:
//
//   node gsd-antigravity-adapter.js <SessionStart|PreToolUse|PostToolUse> <hook-script> [--blocking] [--bash=<path>]
//
// It maps the payload to the Claude shape, runs the sibling hook script with it on stdin (from a
// temp file; no timeout of its own, the host's hooks.json timeout bounds it), and
// translates the result back. On a `--blocking` row every adapter-side failure (malformed stdin,
// missing script, script crash) is a deny, so a guard keeps failing closed under the host's
// fail-open contract. Non-blocking rows fail open with `{}`. The adapter always exits 0.

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const EVENTS = new Set(['SessionStart', 'PreToolUse', 'PostToolUse']);

// Each subagent is one script run in series. Past this many the runs could pass the host's timeout,
// which allows the call, so a blocking row denies up front.
const MAX_SUBAGENTS = 100;

// The largest payload trusted to a stdin pipe when no temp file can be made (see runScript).
const MAX_PIPED_BYTES = 60000;

// What spawnSync reports when a script exits while its stdin is still being written.
const UNREAD_PIPE_CODES = new Set(['EPIPE', 'EOF']);

// Antigravity tool name -> the Claude Code name the shared scripts match on.
const TOOL_NAME_TO_CLAUDE = Object.freeze({
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  run_command: 'Bash',
  invoke_subagent: 'Agent',
});

// Antigravity PascalCase argument -> Claude tool_input key. Every other key passes through.
const ARG_TO_CLAUDE = Object.freeze({
  CommandLine: 'command',
  Path: 'file_path',
  Content: 'content',
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// edit_file {Path, Target, Replacement} -> the Claude Edit shape {file_path, old_string, new_string}
// the content scanners read (gsd-prompt-guard scans new_string). Scoped to edit_file so an unrelated
// tool's own `Target` argument is not renamed.
const EDIT_ARG_TO_CLAUDE = Object.freeze({
  Target: 'old_string',
  Replacement: 'new_string',
});

// invoke_subagent {Subagents:[{Prompt, Role, TypeName, Workspace}]} -> the Claude Agent shape
// {prompt, subagent_type} gsd-agent-isolation-guard reads, one run per subagent. The docs define no value of
// `Workspace`, so it is not mapped to `isolation`.
const SUBAGENT_ARG_TO_CLAUDE = Object.freeze({
  Prompt: 'prompt',
  TypeName: 'subagent_type',
});

function mapToolInput(toolName, args, subagent) {
  // A null-prototype object keeps a host-supplied `__proto__` key an ordinary own key.
  const out = Object.create(null);
  if (!isPlainObject(args)) return out;
  for (const key of Object.keys(args)) {
    let mapped = key;
    if (Object.prototype.hasOwnProperty.call(ARG_TO_CLAUDE, key)) mapped = ARG_TO_CLAUDE[key];
    else if (toolName === 'edit_file' && Object.prototype.hasOwnProperty.call(EDIT_ARG_TO_CLAUDE, key)) mapped = EDIT_ARG_TO_CLAUDE[key];
    out[mapped] = args[key];
  }
  if (toolName === 'invoke_subagent' && Array.isArray(args.Subagents) && isPlainObject(args.Subagents[subagent])) {
    const spec = args.Subagents[subagent];
    for (const key of Object.keys(SUBAGENT_ARG_TO_CLAUDE)) {
      if (typeof spec[key] === 'string') out[SUBAGENT_ARG_TO_CLAUDE[key]] = spec[key];
    }
  }
  return out;
}

/** Host payload -> the Claude-shaped payload the shared scripts read. Pure. `subagent` picks one of invoke_subagent's. */
function toClaudePayload(event, host, subagent = 0) {
  const payload = { hook_event_name: event };
  if (typeof host.cwd === 'string') payload.cwd = host.cwd;
  if (typeof host.conversationId === 'string') payload.session_id = host.conversationId;
  if (typeof host.transcriptPath === 'string') payload.transcript_path = host.transcriptPath;
  if (Array.isArray(host.workspacePaths)) payload.workspace_paths = host.workspacePaths;
  const call = host.toolCall;
  if (isPlainObject(call)) {
    const name = typeof call.name === 'string' ? call.name : '';
    payload.tool_name = Object.prototype.hasOwnProperty.call(TOOL_NAME_TO_CLAUDE, name) ? TOOL_NAME_TO_CLAUDE[name] : name;
    payload.tool_input = mapToolInput(name, call.args, subagent);
    // An append keeps what the file holds: it is an edit, not a whole-file Write. With Overwrite also
    // set the content may replace the file, so it stays a Write.
    if (name === 'write_file' && isPlainObject(call.args) && call.args.Append === true && call.args.Overwrite !== true) {
      payload.tool_name = 'Edit';
      payload.tool_input.old_string = '';
      payload.tool_input.new_string = typeof payload.tool_input.content === 'string' ? payload.tool_input.content : '';
      delete payload.tool_input.content;
    }
    if (typeof call.id === 'string') payload.tool_use_id = call.id;
  }
  if (event === 'PostToolUse') {
    if (host.result !== undefined) payload.tool_response = host.result;
    if (host.error !== undefined) payload.tool_error = host.error;
  }
  return payload;
}

function parseJsonObject(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    const value = JSON.parse(trimmed);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

function sessionContext(stdoutText, parsed) {
  if (parsed) {
    const hso = isPlainObject(parsed.hookSpecificOutput) ? parsed.hookSpecificOutput : null;
    if (hso && typeof hso.additionalContext === 'string' && hso.additionalContext) return hso.additionalContext;
    if (typeof parsed.additionalContext === 'string' && parsed.additionalContext) return parsed.additionalContext;
    return '';
  }
  return String(stdoutText || '').trim();
}

/** The deny reason of an exit-2 script: a JSON verdict's reason field, else the plain text it printed. */
function exitTwoReason(stderrText, stdoutText) {
  let plain = '';
  for (const text of [stderrText, stdoutText]) {
    const parsed = parseJsonObject(text);
    if (!parsed) {
      plain = plain || text;
      continue;
    }
    const hso = isPlainObject(parsed.hookSpecificOutput) ? parsed.hookSpecificOutput : {};
    const reason = [parsed.reason, parsed.permissionDecisionReason, hso.permissionDecisionReason]
      .find((value) => typeof value === 'string' && value);
    if (reason) return reason;
  }
  return plain || 'Blocked by a GSD hook';
}

/**
 * Script result -> the host's stdout object. Pure: `run` is `{status, signal, stdout, stderr, error}`.
 * A deny is only ever expressed here, as a JSON object (the host ignores exit codes).
 */
function toHostOutput(event, blocking, run) {
  const stdoutText = typeof run.stdout === 'string' ? run.stdout : '';
  const stderrText = typeof run.stderr === 'string' ? run.stderr.trim() : '';
  const killed = run.signal !== null && run.signal !== undefined;
  // A script may exit without reading stdin: the broken pipe that leaves (EPIPE on POSIX, EOF on
  // Windows) is not a failure, its exit status is.
  const unread = Boolean(run.error) && UNREAD_PIPE_CODES.has(run.error.code) && typeof run.status === 'number';
  const error = unread ? undefined : run.error;
  const failed = Boolean(error) || killed || (run.status !== 0 && run.status !== 2);

  if (event === 'PreToolUse') {
    if (run.status === 2) {
      return { decision: 'deny', reason: exitTwoReason(stderrText, stdoutText.trim()) };
    }
    if (failed) {
      return blocking
        ? { decision: 'deny', reason: `GSD hook failed (${error ? String(error.message || error) : `exit ${run.status}`}); blocked because this guard fails closed` }
        : {};
    }
    const parsed = parseJsonObject(stdoutText);
    if (parsed) {
      const hso = isPlainObject(parsed.hookSpecificOutput) ? parsed.hookSpecificOutput : {};
      const decision = hso.permissionDecision !== undefined ? hso.permissionDecision : parsed.permissionDecision;
      const reason = hso.permissionDecisionReason !== undefined ? hso.permissionDecisionReason
        : (typeof parsed.reason === 'string' ? parsed.reason : parsed.permissionDecisionReason);
      const text = typeof reason === 'string' && reason ? reason : 'Blocked by a GSD hook';
      if (decision === 'deny' || parsed.decision === 'block' || parsed.decision === 'deny') {
        return { decision: 'deny', reason: text };
      }
      if (decision === 'ask' || parsed.decision === 'ask') return { decision: 'ask', reason: text };
      // `reason` is the one PreToolUse field that carries a message without blocking.
      const notes = [hso.additionalContext, parsed.additionalContext, hso.systemMessage, parsed.systemMessage]
        .filter((note) => typeof note === 'string' && note);
      if (notes.length > 0) return { decision: 'allow', reason: [...new Set(notes)].join('\n') };
    }
    return {};
  }

  if (event === 'SessionStart') {
    if (failed) return {};
    const text = sessionContext(stdoutText, parseJsonObject(stdoutText));
    return text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {};
  }

  return {};
}

function failureOutput(event, blocking, reason) {
  return event === 'PreToolUse' && blocking ? { decision: 'deny', reason } : {};
}

function readStdin() {
  try {
    return fs.readFileSync(0).toString('utf8');
  } catch {
    return '';
  }
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* Windows keeps an open file until it is closed */ }
}

/** The payload as an open, private temp file, removed before it is filled; null when that fails. */
function openPayload(bytes) {
  let dir = null;
  let fd = null;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-antigravity-'));
    fd = fs.openSync(path.join(dir, 'payload.json'), 'wx+', 0o600);
    removeDir(dir);
    // Written at explicit offsets, so the script starts reading at the first byte.
    for (let at = 0; at < bytes.length;) at += fs.writeSync(fd, bytes, at, bytes.length - at, at);
    return { fd, dir };
  } catch {
    if (fd !== null) fs.closeSync(fd);
    if (dir !== null) removeDir(dir);
    return null;
  }
}

// On macOS spawnSync can lose the end of a large stdin pipe, and the script then waits forever
// (nodejs/node#67280). A file has no such end to lose; the pipe is only the fallback for a small payload.
function runScript(scriptPath, payload, cwd, bash) {
  const bytes = Buffer.from(JSON.stringify(payload));
  const file = openPayload(bytes);
  if (!file) {
    if (bytes.length > MAX_PIPED_BYTES) throw new Error(`no temp file for a large tool call could be made in ${os.tmpdir()}`);
    return spawnScript(scriptPath, { input: bytes }, cwd, bash);
  }
  try {
    return spawnScript(scriptPath, { stdio: [file.fd, 'pipe', 'pipe'] }, cwd, bash);
  } finally {
    fs.closeSync(file.fd);
    removeDir(file.dir);
  }
}

function spawnScript(scriptPath, stdin, cwd, bash) {
  const isShell = scriptPath.endsWith('.sh');
  const options = {
    ...stdin,
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
  };
  if (typeof cwd === 'string' && cwd) {
    try {
      if (fs.statSync(cwd).isDirectory()) options.cwd = cwd;
    } catch { /* an unusable cwd leaves the adapter's own */ }
  }
  return spawnSync(isShell ? bash : process.execPath, [scriptPath], options);
}

function main(argv) {
  const event = argv[0];
  const scriptName = argv[1];
  const blocking = argv.slice(2).includes('--blocking');
  if (!EVENTS.has(event) || typeof scriptName !== 'string' || !scriptName) {
    return failureOutput(event, blocking, 'gsd-antigravity-adapter: usage: <event> <hook-script> [--blocking]');
  }
  const raw = readStdin();
  const host = parseJsonObject(raw);
  if (host === null) {
    return failureOutput(event, blocking, 'gsd-antigravity-adapter: the host payload on stdin is not a JSON object');
  }
  if (event !== 'SessionStart' && !isPlainObject(host.toolCall)) {
    return failureOutput(event, blocking, 'gsd-antigravity-adapter: the host payload carries no toolCall');
  }
  const scriptPath = path.join(__dirname, path.basename(scriptName));
  if (!fs.existsSync(scriptPath)) {
    return failureOutput(event, blocking, `gsd-antigravity-adapter: hook script ${path.basename(scriptName)} is not installed`);
  }
  // The installer passes the bash it resolved (win32: never the System32 WSL launcher).
  const bash = argv.slice(2).find((arg) => arg.startsWith('--bash='))?.slice('--bash='.length) || 'bash';
  // invoke_subagent dispatches several subagents at once: every one is judged, any deny denies the call.
  const call = host.toolCall;
  const subagents = isPlainObject(call) && call.name === 'invoke_subagent' && isPlainObject(call.args)
    && Array.isArray(call.args.Subagents) ? call.args.Subagents.length : 0;
  if (event === 'PreToolUse' && blocking && subagents > MAX_SUBAGENTS) {
    return failureOutput(event, blocking, `gsd-antigravity-adapter: ${subagents} subagents in one call exceed the limit of ${MAX_SUBAGENTS}`);
  }
  let result = {};
  for (let index = 0; index < Math.max(subagents, 1); index += 1) {
    const out = toHostOutput(event, blocking, runScript(scriptPath, toClaudePayload(event, host, index), host.cwd, bash));
    if (out.decision === 'deny') return out;
    if (result.decision === undefined || (out.decision === 'ask' && result.decision !== 'ask')) result = out;
  }
  return result;
}

if (require.main === module) {
  let out;
  try {
    out = main(process.argv.slice(2));
  } catch (err) {
    const event = process.argv[2];
    out = failureOutput(event, process.argv.slice(4).includes('--blocking'), `gsd-antigravity-adapter: ${err && err.message ? err.message : String(err)}`);
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exitCode = 0;
}

module.exports = { toClaudePayload, toHostOutput, TOOL_NAME_TO_CLAUDE, ARG_TO_CLAUDE };
