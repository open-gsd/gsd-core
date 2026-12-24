'use strict';

/**
 * Tool-availability probe for tests that extract a documented bash block and run it (#5170).
 *
 * A test that executes a workflow's or agent's shell snippet needs `bash` (and sometimes `curl`,
 * `jq`, `node`) on PATH. `have(cmd)` answers that without a mocked environment, so the suite can
 * `skip` with a reason instead of failing on a host that lacks the tool.
 *
 * A skip must not be silent (#6677): the gsd-test tester image has no `curl` or `jq`, and a skipped
 * `describe` registers none of its children, so a skip left no trace in the verdict. `skipUnless`
 * now announces each skip as a named skipped test, and fails the file at load, like CI does, when
 * `GSD_REQUIRE_BASH_TOOLS` is set (docs/how-to/make-a-missing-test-tool-fail.md).
 */

const fs = require('node:fs');
const path = require('node:path');
const { runHook, OUTCOME } = require('./process-seam.cjs');

/**
 * Fixed search dirs (not a split of the inherited PATH) so `findExecutable` answers the same on
 * every host and never picks up a node-bearing wrapper dir.
 */
const EXECUTABLE_DIRS = ['/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'];

/**
 * Absolute path of the first executable regular file `name` in EXECUTABLE_DIRS, or null. A test
 * that runs under a PATH of stub dirs spawns shells by this path: a bare `bash` would not resolve
 * there and the spawn would fail (#6810).
 */
function findExecutable(name) {
  for (const dir of EXECUTABLE_DIRS) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* not in this dir */ }
  }
  return null;
}

/**
 * The switches under which a missing tool is a failure, never a skip: a skipped suite there would
 * report green having executed nothing. CI is first: it is the one named when both are set.
 */
const REQUIRE_ENV_KEYS = ['CI', 'GSD_REQUIRE_BASH_TOOLS'];

/** True when `cmd` resolves on PATH under bash. `cmd` is an argument to the probe, never part of its shell text. */
function have(cmd) {
  // Through the process seam (#7179): the seam's default backstop applies. A bash that cannot start
  // (including win32 with no Git Bash, where runHook returns spawn_failed) is not an EXITED outcome,
  // so it reads as "tool absent": off CI a skip, under CI or GSD_REQUIRE_BASH_TOOLS a load-time throw
  // from skipUnless. A seam that cannot run at all (win32 with gsd-core/bin/lib unbuilt) throws its
  // own "run npm run build:lib" error, which is not caught here and surfaces as itself.
  const r = runHook('-c', ['command -v -- "$1"', 'bash', cmd], { interpreter: 'bash' });
  return r.outcome === OUTCOME.EXITED && r.exitCode === 0;
}

const FAIL_INSTEAD_HINT = '; set GSD_REQUIRE_BASH_TOOLS=1 to fail instead of skipping';

/** Register the skip as a named skipped test, so it shows in the run summary and the reporter events. */
function announceSkip(reason, hint = FAIL_INSTEAD_HINT) {
  const { test } = require('node:test');
  const title = `bash-block behavior tests skipped on this host: ${reason}`;
  test(title, { skip: `${reason}${hint}` }, () => {});
}

/**
 * A skip for a host fact no switch can change (the fence is POSIX bash, so win32 never runs it):
 * announced like a missing tool, without the GSD_REQUIRE_BASH_TOOLS hint, which would not help.
 */
function platformSkip(reason, announce = announceSkip) {
  announce(reason, '');
  return reason;
}

/**
 * A `skipUnless` over the given host: `have` answers whether a tool is there, `env` is read at each
 * call (not captured), and `announce` records a skip. The default instance below is the one tests use.
 */
function createSkipUnless({ have: haveTool = have, env = process.env, announce = announceSkip } = {}) {
  return function skipUnless(...tools) {
    if (tools.every(haveTool)) return false;
    const reason = `${tools.join(' and ')} ${tools.length === 1 ? 'is' : 'are'} required`;
    const key = REQUIRE_ENV_KEYS.find((name) => env[name]);
    if (key) throw new Error(`${reason} under ${key}: a bash-block behavior test must run, not skip`);
    announce(reason);
    return reason;
  };
}

/**
 * A `skip` value for `node:test`: false when every named tool is available, else the reason. Under
 * CI or GSD_REQUIRE_BASH_TOOLS a missing tool throws, which fails the test file at load.
 */
const skipUnless = createSkipUnless();

/**
 * Skip the running test, announced, when an OPTIONAL shell (one the file does not require and some CI
 * images lack, such as zsh on ubuntu) is absent from the fixed system dirs. Call it first inside the
 * test body with the test context: `if (skipIfNoShell(t, 'zsh')) return;`. It never throws, under CI
 * or not, and it skips per test (not per describe) so the skip shows in the run summary. A tool the
 * file cannot do without (bash) stays on `skipUnless`, which fails under CI. Same shape as
 * `find` is a seam for tests (tests/bash-probe.test.cjs).
 */
function skipIfNoShell(t, name, find = findExecutable) {
  if (find(name)) return false;
  t.skip(`${name} is not installed`);
  return true;
}

module.exports = { have, findExecutable, EXECUTABLE_DIRS, skipUnless, createSkipUnless, skipIfNoShell, platformSkip, REQUIRE_ENV_KEYS };
