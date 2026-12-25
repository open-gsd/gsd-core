#!/usr/bin/env bash
# gsd-hook-version: {{GSD_VERSION}}
# gsd-session-state.sh — SessionStart hook: inject project state reminder
# Outputs STATE.md head on every session start for orientation.
#
# OPT-IN: This hook is a no-op unless config.json has hooks.community: true.
# Enable with: "hooks": { "community": true } in .planning/config.json
set -euo pipefail

# #6810: this hook parses JSON with `node`, resolved through the one candidate
# list gsd-node-runner.sh owns (--resolve-only). With no runtime resolvable the
# opt-in config cannot be read, so the hook is a silent no-op (exit 0), never 127.
# The whole resolver runs only inside the config gate and reaches no PATH-resolved
# external (dirname, bash, ...) before it: a non-GSD repo forks nothing, and a
# repo-planted ./dirname, ./bash or gsd-node-runner.sh never runs.
if [ -f .planning/config.json ]; then
  _gsd_hook_src=${BASH_SOURCE[0]:-$0}
  # Only a win32 hook path (`D:\...`, `\\host\...`) uses `\` as a separator; a
  # POSIX path may legally contain a backslash and is left alone.
  case "$_gsd_hook_src" in
    [A-Za-z]:\\*|\\\\*) _gsd_hook_src=${_gsd_hook_src//\\//} ;;
  esac
  # The runner is only ever looked up beside this script, never in the cwd: an
  # unresolvable dir is a silent no-op. `%/*` is the dirname builtin (empty -> `/`).
  case "$_gsd_hook_src" in */*) ;; *) exit 0 ;; esac
  _gsd_hook_dir=${_gsd_hook_src%/*}
  [ -n "$_gsd_hook_dir" ] || _gsd_hook_dir=/
  # CDPATH= so a CDPATH entry cannot make `cd` print a second line.
  _gsd_hook_dir=$(CDPATH= cd -P -- "$_gsd_hook_dir" >/dev/null 2>&1 && pwd) || exit 0
  [ -n "$_gsd_hook_dir" ] || exit 0
  # The runner is sourced in a subshell by the shell running this hook (bash, sh,
  # zsh or ksh), never executed through a PATH-resolved or environment-named
  # interpreter: no PATH lookup of `bash` and no use of $BASH or $BASH_VERSION, so
  # an exported BASH has no effect. dash exits 2 at `set -o pipefail`, before this
  # point, as it did before #6810.
  NODE=$( . "$_gsd_hook_dir/gsd-node-runner.sh" --resolve-only 2>/dev/null ) || exit 0
  case "$NODE" in /*|[A-Za-z]:/*) ;; *) exit 0 ;; esac

  # Check opt-in config — exit silently if not enabled
  ENABLED=$("$NODE" -e "try{const c=require('./.planning/config.json');process.stdout.write(c.hooks?.community===true?'1':'0')}catch{process.stdout.write('0')}" 2>/dev/null) || ENABLED=0
  if [ "$ENABLED" != "1" ]; then exit 0; fi
else
  exit 0
fi

# Build the additionalContext text and emit it as a structured JSON
# envelope per the Claude Code SessionStart hook protocol (#2974). Tests
# parse the JSON and assert on typed fields (state_present: bool,
# config_mode: string, etc) rather than substring-matching free-form text.
STATE_PRESENT="false"
STATE_HEAD=""
if [ -f .planning/STATE.md ]; then
  STATE_PRESENT="true"
  STATE_HEAD=$(head -20 .planning/STATE.md | LC_ALL=C tr -d '\000')
fi

CONFIG_MODE="unknown"
if [ -f .planning/config.json ]; then
  CONFIG_MODE=$("$NODE" -e "try{const c=require('./.planning/config.json');process.stdout.write(String(c.mode||'unknown'))}catch{process.stdout.write('unknown')}" 2>/dev/null | LC_ALL=C tr -d '\000') || CONFIG_MODE="unknown"
fi

# Use Node for JSON encoding so embedded newlines/quotes are escaped correctly.
# additionalContext is the text Claude Code injects at session start; the
# typed fields (state_present, config_mode) let tests assert on the
# structured contract without grepping the prose.
# The three values go to node on STDIN as NUL-separated fields, never as arguments:
# STATE.md text and config.json's `mode` are file content, and a `/`-led value is
# rewritten to a Windows path by MSYS2 (Git Bash) and a large one fails E2BIG (exit 1
# under bash, 127 under zsh). Both captures above strip NUL with `tr -d`, because zsh
# command substitution keeps NUL and a NUL inside a value would shift the fields; with
# NUL stripped, NUL is a safe separator.
printf '%s\0%s\0%s' "$STATE_PRESENT" "$STATE_HEAD" "$CONFIG_MODE" | "$NODE" -e '
  // No encoding argument: Node 24.21-24.24 can overflow the heap in the utf8 fd read (nodejs/node#66939).
  const [statePresent, stateHead, configMode] = require("fs").readFileSync(0).toString("utf8").split("\u0000");
  const headerLines = ["## Project State Reminder", ""];
  if (statePresent === "true") {
    headerLines.push("STATE.md exists - check for blockers and current phase.");
    if (stateHead) headerLines.push(stateHead);
  } else {
    headerLines.push("No .planning/ found - suggest /gsd-new-project if starting new work.");
  }
  headerLines.push("");
  headerLines.push("Config: \"mode\": \"" + configMode + "\"");
  const additionalContext = headerLines.join("\n");
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext,
      state_present: statePresent === "true",
      config_mode: configMode,
    },
  }));
' || true

exit 0
