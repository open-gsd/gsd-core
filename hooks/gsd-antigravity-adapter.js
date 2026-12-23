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
//   node gsd-antigravity-adapter.js <SessionStart|PreToolUse|PostToolUse> <hook-script> [--blocking]
//
// It maps the payload to the Claude shape, runs the sibling hook script with it on stdin (stdin is
// written then closed; no timeout of its own, the host's hooks.json timeout bounds it), and
// translates the result back. On a `--blocking` row every adapter-side failure (malformed stdin,
// missing script, script crash) is a deny, so a guard keeps failing closed under the host's
// fail-open contract. Non-blocking rows fail open with `{}`. The adapter always exits 0.

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const EVENTS = new Set(['SessionStart', 'PreToolUse', 'PostToolUse']);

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
// {prompt, subagent_type} gsd-agent-isolation-guard reads, taken from the first subagent.
const SUBAGENT_ARG_TO_CLAUDE = Object.freeze({
  Prompt: 'prompt',
  TypeName: 'subagent_type',
});

function mapToolInput(toolName, args) {
  // A null-prototype object keeps a host-supplied `__proto__` key an ordinary own key.
  const out = Object.create(null);
  if (!isPlainObject(args)) return out;
  for (const key of Object.keys(args)) {
    let mapped = key;
    if (Object.prototype.hasOwnProperty.call(ARG_TO_CLAUDE, key)) mapped = ARG_TO_CLAUDE[key];
    else if (toolName === 'edit_file' && Object.prototype.hasOwnProperty.call(EDIT_ARG_TO_CLAUDE, key)) mapped = EDIT_ARG_TO_CLAUDE[key];
    out[mapped] = args[key];
  }
  if (toolName === 'invoke_subagent' && Array.isArray(args.Subagents) && isPlainObject(args.Subagents[0])) {
    const first = args.Subagents[0];
    for (const key of Object.keys(SUBAGENT_ARG_TO_CLAUDE)) {
      if (typeof first[key] === 'string') out[SUBAGENT_ARG_TO_CLAUDE[key]] = first[key];
    }
  }
  return out;
}

/** Host payload -> the Claude-shaped payload the shared scripts read. Pure. */
function toClaudePayload(event, host) {
  const payload = { hook_event_name: event };
  if (typeof host.cwd === 'string') payload.cwd = host.cwd;
  if (typeof host.conversationId === 'string') payload.session_id = host.conversationId;
  if (typeof host.transcriptPath === 'string') payload.transcript_path = host.transcriptPath;
  if (Array.isArray(host.workspacePaths)) payload.workspace_paths = host.workspacePaths;
  const call = host.toolCall;
  if (isPlainObject(call)) {
    const name = typeof call.name === 'string' ? call.name : '';
    payload.tool_name = Object.prototype.hasOwnProperty.call(TOOL_NAME_TO_CLAUDE, name) ? TOOL_NAME_TO_CLAUDE[name] : name;
    payload.tool_input = mapToolInput(name, call.args);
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

/**
 * Script result -> the host's stdout object. Pure: `run` is `{status, signal, stdout, stderr, error}`.
 * A deny is only ever expressed here, as a JSON object (the host ignores exit codes).
 */
function toHostOutput(event, blocking, run) {
  const stdoutText = typeof run.stdout === 'string' ? run.stdout : '';
  const stderrText = typeof run.stderr === 'string' ? run.stderr.trim() : '';
  const killed = run.signal !== null && run.signal !== undefined;
  const failed = Boolean(run.error) || killed || (run.status !== 0 && run.status !== 2);

  if (event === 'PreToolUse') {
    if (run.status === 2) {
      return { decision: 'deny', reason: stderrText || stdoutText.trim() || 'Blocked by a GSD hook' };
    }
    if (failed) {
      return blocking
        ? { decision: 'deny', reason: `GSD hook failed (${run.error ? String(run.error.message || run.error) : `exit ${run.status}`}); blocked because this guard fails closed` }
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
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function runScript(scriptPath, payload, cwd) {
  const isShell = scriptPath.endsWith('.sh');
  const options = {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
  };
  if (typeof cwd === 'string' && cwd) {
    try {
      if (fs.statSync(cwd).isDirectory()) options.cwd = cwd;
    } catch { /* an unusable cwd leaves the adapter's own */ }
  }
  return spawnSync(isShell ? 'bash' : process.execPath, [scriptPath], options);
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
  const run = runScript(scriptPath, toClaudePayload(event, host), host.cwd);
  return toHostOutput(event, blocking, run);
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
