#!/usr/bin/env bash
# gsd-hook-version: {{GSD_VERSION}}
# gsd-phase-boundary.sh — PostToolUse hook: detect .planning/ file writes
# Outputs a reminder when planning files are modified outside normal workflow.
# Uses Node.js for JSON parsing (always available in GSD projects, no jq dependency).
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

INPUT=$(cat)

# Extract file_path from JSON using Node (handles escaping correctly).
# #2304: Kimi CLI registers this hook with matcher 'WriteFile|StrReplaceFile'
# and its file tools name the field `path`, not `file_path` (kimi-cli
# src/kimi_cli/tools/file/write.py + replace.py) — fall back to tool_input.path
# when file_path is absent, mirroring normalizeKimiPayload in the JS guards.
# #2752: `path` is AUTHORITATIVE (kimi-cli executes on it; it sends `path` only,
# never `file_path`). `file_path` is model-controlled on Kimi, so consulting it
# first let a model-supplied decoy suppress/fabricate the reminder. `path` wins,
# `file_path` is the fallback (Claude Code emits `file_path` and no `path`, so the
# fallback must remain). The JS guards reach the same "path authoritative" outcome
# via an upstream normalizeKimiPayload step (copies path→file_path before any guard
# reads); this shell hook parses tool_input once, raw, so it applies the precedence
# directly at the read site.
FILE=$(printf '%s' "$INPUT" | "$NODE" -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{const i=JSON.parse(d).tool_input||{};process.stdout.write((typeof i.path==='string'&&i.path)||(typeof i.file_path==='string'&&i.file_path)||'')}catch{}})" 2>/dev/null | LC_ALL=C tr -d '\000') || FILE=""

# Emit a structured JSON envelope (#2974). additionalContext carries the
# user-visible reminder text; the typed `planning_modified` boolean and
# `file_path` let tests assert on the structured contract without grepping.
PLANNING_MODIFIED="false"
# #6816: Windows tools hand back backslash paths (`C:\proj\.planning\STATE.md`,
# UNC, mixed). Match on a separator-normalised copy; the emitted file_path stays
# the original $FILE. `tr` is linear; bash's `${FILE//\\//}` is quadratic on a 2 MiB
# path under macOS /bin/bash 3.2 (43 s). $FILE has no trailing newline (the capture above
# strips it), so the second command substitution drops nothing.
FILE_NORM=$(printf '%s' "$FILE" | LC_ALL=C tr '\\' '/')
if [[ "$FILE_NORM" == *.planning/* ]] || [[ "$FILE_NORM" == .planning/* ]]; then
  PLANNING_MODIFIED="true"
fi

if [ "$PLANNING_MODIFIED" = "true" ]; then
  # $FILE is the tool-supplied path, so it goes to node on STDIN, never as an argument:
  # a dash-led one (`--require=./.planning/x.cjs`) would run as a node option, a
  # `/`-led one is rewritten to a Windows path by MSYS2 (Git Bash) when a native
  # executable starts, and a path above the OS argv limit fails E2BIG (#6816).
  printf '%s' "$FILE" | "$NODE" -e '
    // No encoding argument: Node 24.21-24.24 can overflow the heap in the utf8 fd read (nodejs/node#66939).
    const file = require("fs").readFileSync(0).toString("utf8");
    const additionalContext = ".planning/ file modified: " + file + "\n" +
      "Check: Should STATE.md be updated to reflect this change?";
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext,
        planning_modified: true,
        file_path: file,
      },
    }));
  ' || true
fi

exit 0
