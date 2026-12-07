'use strict';

/**
 * shell-tool-command.js — the one place a shell command run through a tool other than the
 * native `Bash` tool is mapped to the `Bash` payload shape (#6982).
 *
 * The commit-message, secret-read and workflow guards act on `tool_name === 'Bash'` and read
 * `tool_input.command`. A host that replaces `Bash` with another tool that runs a shell
 * (lean-ctx's `ctx_shell`, `ctx_execute` and `ctx_call`) skipped all three. Registration
 * matchers name these tools too (runtime-hooks-surface.cts SHELL_TOOL_MATCHER_NAMES, bound by
 * tests/shell-tool-guard-coverage.test.cjs); each guard calls normalizeShellToolPayload before
 * it reads the tool name, so the payload it judges is the one `Bash` would have sent.
 *
 * A call that runs no shell command stays as it was: `ctx_execute` with a language that is not
 * a shell, `ctx_call` of another tool, or an input with no command text. The guards then see a
 * tool name they do not act on, as before.
 */

// Each entry maps the tool's input to the command text it runs, or null when it runs none.
const SHELL_TOOLS = new Map([
  ['mcp__lean-ctx__ctx_shell', (input) => (typeof input.command === 'string' ? input.command : null)],
  ['mcp__lean-ctx__ctx_execute', (input) => (
    typeof input.language === 'string' && SHELL_LANGUAGES.has(input.language.trim().toLowerCase()) && typeof input.code === 'string'
      ? input.code : null)],
  ['mcp__lean-ctx__ctx_call', (input) => {
    if (typeof input.name !== 'string') return null;
    const target = SHELL_CALL_TARGETS.get(input.name.trim().toLowerCase());
    if (target === undefined) return null;
    let args = input.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); } catch { return null; }
    }
    if (args === null || typeof args !== 'object') return null;
    return SHELL_TOOLS.get(target)(args);
  }],
]);

const SHELL_LANGUAGES = new Set(['shell', 'bash', 'sh', 'zsh']);
// ctx_call dispatches to another lean-ctx tool by name; only the shell-running ones are mapped
// (never ctx_call itself, so the dispatch cannot recurse).
const SHELL_CALL_TARGETS = new Map([
  ['shell', 'mcp__lean-ctx__ctx_shell'],
  ['ctx_shell', 'mcp__lean-ctx__ctx_shell'],
  ['mcp__lean-ctx__ctx_shell', 'mcp__lean-ctx__ctx_shell'],
  ['ctx_execute', 'mcp__lean-ctx__ctx_execute'],
  ['mcp__lean-ctx__ctx_execute', 'mcp__lean-ctx__ctx_execute'],
]);

/** The tool names whose input is mapped, for the registration matchers. */
const SHELL_TOOL_NAMES = Object.freeze([...SHELL_TOOLS.keys()]);

/**
 * The command text a shell tool call runs, or null when `toolName` is not a shell tool or the
 * call runs no command.
 */
function shellToolCommand(toolName, toolInput) {
  if (typeof toolName !== 'string') return null;
  const map = SHELL_TOOLS.get(toolName);
  if (map === undefined || toolInput === null || typeof toolInput !== 'object') return null;
  return map(toolInput);
}

/**
 * Rewrites a shell tool call in `data` to the `Bash` shape (`tool_name: 'Bash'`, `tool_input:
 * { command }`) and returns `data`. Total over what JSON can express: any other payload comes
 * back untouched.
 */
function normalizeShellToolPayload(data) {
  if (data === null || typeof data !== 'object') return data;
  const command = shellToolCommand(data.tool_name, data.tool_input);
  if (command === null) return data;
  data.tool_name = 'Bash';
  data.tool_input = { command };
  return data;
}

module.exports = { SHELL_TOOL_NAMES, shellToolCommand, normalizeShellToolPayload };
