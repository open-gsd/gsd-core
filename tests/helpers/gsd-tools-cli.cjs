'use strict';

/**
 * Run the real `gsd-tools.cjs` CLI in a child process and report its exit status (#5170).
 *
 * The gate tests assert on the process exit code, so they cannot use an in-process call. Unlike
 * `runGsdTools` (tests/helpers.cjs), which reports `success`/`error` for the many callers that only
 * care about 0 versus not-0, this returns the numeric `exitCode` for every status, with `stdout` and
 * `stderr` trimmed — a verdict-driven verb exits 0, 1, 66 or 69 and each is a distinct answer.
 */

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { TEST_ENV_BASE } = require('../helpers.cjs');
const { LOOP_HOOK_POINT_CLI_TIMEOUT_MS } = require('./timeouts.cjs');
const { runNode } = require('./process-seam.cjs');
const { entryFor } = require('./launcher-entry.cjs');

const TOOLS_PATH = path.join(__dirname, '..', '..', 'gsd-core', 'bin', 'gsd-tools.cjs');

/**
 * `runTools(args, cwd, { preload })`: `args` is the argv after the entry file of its launcher; `preload` is an optional
 * `--require` module (a fault-injection preload) loaded before the CLI starts.
 */
function runTools(args, cwd, { preload } = {}) {
  const argv = [...(preload === undefined ? [] : ['--require', preload]), entryFor(args), ...args];
  try {
    const stdout = execFileSync(process.execPath, argv, {
      cwd,
      encoding: 'utf-8',
      env: { ...process.env, ...TEST_ENV_BASE },
      timeout: LOOP_HOOK_POINT_CLI_TIMEOUT_MS,
    });
    return { exitCode: 0, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    return {
      exitCode: err.status ?? 1,
      stdout: err.stdout?.toString().trim() ?? '',
      stderr: err.stderr?.toString().trim() ?? err.message,
    };
  }
}

/**
 * `runTools` whose `stderr` also holds what a command that SUCCEEDED printed there (`execFileSync`
 * returns stdout only, so `runTools` reports an empty stderr at exit 0).
 */
function runToolsKeepingStderr(args, cwd, { preload } = {}) {
  const argv = [...(preload === undefined ? [] : ['--require', preload]), entryFor(args), ...args];
  const run = runNode(argv, { cwd, env: { ...process.env, ...TEST_ENV_BASE }, timeout: LOOP_HOOK_POINT_CLI_TIMEOUT_MS });
  return { exitCode: run.exitCode, stdout: run.stdout.trim(), stderr: run.stderr.trim() };
}

module.exports = { runTools, runToolsKeepingStderr, TOOLS_PATH };
