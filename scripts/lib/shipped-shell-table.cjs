'use strict';

/**
 * The shipped-shell table (ADR-4909 D4, rule R7): what a shell fence in shipped
 * markdown may run. A command is refused by some user's agent settings or
 * missing on some platform, so a new one is added here on purpose. Every
 * EXTERNAL row must be used by a shipped call; a test fails on an unused one.
 */

const BUILTINS = Object.freeze([
  '.', ':', '[', 'alias', 'bg', 'bind', 'break', 'builtin', 'caller', 'cd', 'command', 'compgen',
  'complete', 'continue', 'declare', 'dirs', 'disown', 'echo', 'enable', 'eval', 'exec', 'exit',
  'export', 'false', 'fc', 'fg', 'getopts', 'hash', 'help', 'history', 'jobs', 'kill', 'let',
  'local', 'logout', 'mapfile', 'popd', 'printf', 'pushd', 'pwd', 'read', 'readarray', 'readonly',
  'return', 'set', 'setopt', 'shift', 'shopt', 'source', 'suspend', 'test', 'time', 'times', 'trap', 'true',
  'type', 'typeset', 'ulimit', 'umask', 'unalias', 'unset', 'unsetopt', 'wait',
]);

const PERL_REGEXP = Object.freeze({
  bannedFlags: Object.freeze(['-P', '--perl-regexp']),
  why: 'BSD grep on macOS has no PCRE engine (#4112); use grep -E or sed -E',
});

const plain = Object.freeze({});
const rows = (names) => Object.fromEntries(names.map((name) => [name, plain]));

const EXTERNAL = Object.freeze({
  // GSD's own entry points
  gsd_run: plain,
  gsd_exec: plain,
  'gsd-tools': plain,
  // POSIX and coreutils tools present on Linux, macOS and Git Bash
  ...rows([
    'awk', 'basename', 'bash', 'cat', 'cksum', 'cmp', 'cp', 'cut', 'date', 'dirname', 'head', 'ls',
    'mkdir', 'mktemp', 'mv', 'printenv', 'readlink', 'rm', 'rmdir', 'sed', 'sleep', 'sort', 'tail', 'touch',
    'tr', 'uniq', 'wc', 'which', 'xargs',
  ]),
  grep: PERL_REGEXP,
  // Probed for or used where present
  ...rows(['cygpath', 'sha256sum', 'jq', 'curl', 'wget']),
  // Toolchains of GSD and of the user's project
  ...rows([
    'brew', 'cargo', 'claude', 'ctx7', 'docker', 'gh', 'git', 'go', 'graphify', 'mempalace', 'node',
    'npm', 'npx', 'pg_isready', 'pip', 'pip3', 'pytest', 'python3', 'redis-cli', 'ruby',
    'xcodebuild', 'xcodegen', 'xcrun',
  ]),
});

const NO_TIMEOUT = 'stock macOS has no GNU timeout (#2351); use gsd_exec run-with-timeout <secs> -- <cmd>';

const REFUSED = Object.freeze({
  find: 'agent shells refuse it (#4805); use a guarded glob loop for a known shallow directory, '
    + "or git -c core.quotePath=false grep --no-color --no-index --exclude-standard -l -e '' -- <pathspec> for the project",
  timeout: NO_TIMEOUT,
  gtimeout: NO_TIMEOUT,
});

// Other spellings of a row above: judged by that row.
const ALIASES = Object.freeze({ egrep: 'grep', fgrep: 'grep' });

module.exports = { ALIASES, BUILTINS, EXTERNAL, REFUSED };
