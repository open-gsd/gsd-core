#!/bin/sh
# gsd-hook-version: {{GSD_VERSION}}
# gsd-node-runner.sh — GSD portable node resolver (#3662).
#
# Managed JS hook commands under --portable-hooks route through this script:
#
#   bash "<hooks>/gsd-node-runner.sh" "<baked-node-path>" "<script.js>" [args...]
#
# so a config root shared across environments (mounted ~/.claude, shared
# containers) resolves node at hook-fire time instead of depending on the
# absolute path of whichever environment ran the installer. Candidates, in
# order — the first executable one wins:
#
#   1. the first argument — the install-time node path, tried FIRST and by
#      absolute path so the #2979/#3002/#3017/#3022 minimal-PATH guarantee
#      holds (GUI launches with a stripped PATH still resolve where the
#      baked path exists);
#   2. the first `node` found in an absolute PATH entry (`.`/empty entries are
#      skipped, never resolved against the cwd);
#   3. the well-known stable layouts: $HOME-derived mise/volta shims, the
#      Homebrew prefixes, /usr/local/bin/node, /usr/bin/node.
#
# No bare `node` lookup is ever depended on: a candidate is used only after
# an explicit executable check, and when nothing resolves this script fails
# visibly (stderr diagnostic + exit 127) rather than emitting a half-resolved
# invocation.
#
# The inline chain that buildNodeRunnerChainToken writes (its text is in
# src/gsd-hook-call.cts) has the same candidates in the same order, and a test
# compares the two (#7974). Change both together.
#
# Diagnostic escape: GSD_NODE_RUNNER_NO_FALLBACKS=1 disables candidates 2-3
# (first-argument-only resolution) — used by the test suite and useful to
# pin down which node a given environment picks.
#
# Resolve-only mode (#6810): `gsd-node-runner.sh --resolve-only` prints the
# resolved node path (candidates 2-3, no install-time path) and exits 0, or
# prints nothing and exits 127 when no runtime resolves. The community `.sh`
# hooks (gsd-phase-boundary.sh, gsd-session-state.sh) call it so they resolve
# node through this one candidate list instead of a second policy of their own.
# The exit-127 contract of the exec mode above is unchanged.
set -u

resolve_only=0
if [ "${1:-}" = "--resolve-only" ]; then
  resolve_only=1
  shift 1
fi

preferred=${1:-}
script=${2:-}
if [ -n "$script" ]; then
  shift 2
elif [ -n "$preferred" ]; then
  shift 1
  preferred=
fi

found=''

# check <path> — record <path> if it is an absolute, executable file.
# Absolute = POSIX root (/*) or a win32 drive-letter path (C:/…), which is
# what the installer bakes on Windows; anything else (a relative path, a bare
# name) is rejected so repo-cwd content can never reach the runner slot. On
# Linux and macOS a drive-letter path is relative to the start folder, so it
# counts only when ./<path> is not a file, which on Windows it cannot be.
check() {
  case "$1" in
    /*) if [ -f "$1" ] && [ -x "$1" ]; then found=$1; fi ;;
    [A-Za-z]:/*) if [ ! -f "./$1" ] && [ -f "$1" ] && [ -x "$1" ]; then found=$1; fi ;;
  esac
  [ -n "$found" ]
}

# path_walk — check <dir>/node for each absolute PATH entry, in order. An
# explicit walk instead of `command -v node`: under bash POSIX mode (/bin/sh on
# macOS, POSIXLY_CORRECT=1) `command -v node` answers "$PWD/./node" for a `.` or
# empty PATH entry, which check() would accept as absolute and so execute a
# repo-planted ./node. Only entries that are themselves absolute are tried.
# One IFS=: word split of PATH with globbing off (`set -o noglob`: `set -f` is
# NO_RCS in zsh, which would leave a GLOB_SUBST zsh globbing a `?`/`*` entry), so
# the walk copies PATH once and costs O(len(PATH)) -- not the O(n^2) of re-copying
# the unvisited rest per entry. The whole walk runs inside a command substitution
# (a subshell, like the inline chain token), so the IFS, noglob and zsh option
# changes below die with it: the caller's shell state is never saved or restored
# by hand and cannot leak. zsh does not word-split an unquoted ${PATH}, so zsh
# gets SH_WORD_SPLIT inside that subshell (a zsh that already has it skips the
# line and needs nothing from it). First absolute match wins; `.`, empty and
# relative entries are skipped. A colon-split PATH never carries a drive letter
# (MSYS/Git Bash uses /c/...), and on POSIX `a:/x` or `C:/x` are cwd-relative, so
# only `/*` entries are tried.
#
# The walk is its own function (_path_walk_scan) called through the command
# substitution, not an inline $( ... ) body: bash 3.2 mis-parses a `case` pattern
# or a comment holding quotes inside $( ).
_path_walk_scan() {
  # zsh is detected by behaviour, never by $ZSH_VERSION (environment-forgeable:
  # a non-zsh shell that believed it would look `setopt` up on PATH/FPATH). Only
  # zsh leaves an unquoted expansion of 'a b' unsplit under default IFS.
  _pw_n=0
  _pw_t='a b'
  for _pw_x in $_pw_t; do _pw_n=$((_pw_n + 1)); done
  if [ "$_pw_n" = "1" ]; then
    setopt SH_WORD_SPLIT NO_GLOB
  fi
  set -o noglob
  IFS=:
  for _pw_d in ${PATH-}; do
    case "$_pw_d" in
      /*) if check "$_pw_d/node"; then printf '%s' "$found"; return 0; fi ;;
    esac
  done
  return 1
}

path_walk() {
  _pw_r=$(_path_walk_scan)
  check "$_pw_r"
  _pw_r=''
  [ -n "$found" ]
}

check "$preferred" || {
  if [ "${GSD_NODE_RUNNER_NO_FALLBACKS:-0}" != "1" ]; then
    path_walk ||
      check "${HOME:-}/.local/share/mise/shims/node" ||
      check "${HOME:-}/.volta/bin/node" ||
      check /opt/homebrew/bin/node ||
      check /usr/local/bin/node ||
      check /usr/bin/node ||
      true
  fi
}

if [ "$resolve_only" = "1" ]; then
  [ -n "$found" ] || exit 127
  printf '%s\n' "$found"
  exit 0
fi

if [ -z "$found" ]; then
  echo "gsd-node-runner: no usable node found (preferred: ${preferred:-<none>})" >&2
  exit 127
fi

exec "$found" "$script" "$@"
