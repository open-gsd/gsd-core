'use strict';

/**
 * #5231: runs a gsd-tools command in this process with the SDK's `git commit` (execGit) forced to time
 * out, and reports the `timeout` option execGit was handed, so the resolved commit bound is observable
 * without parsing prose. The fault is a `t.mock.method` on the projection module, undone after the call.
 */

const { runGsdTools } = require('../helpers.cjs');
const projection = require('../../gsd-core/bin/lib/shell-command-projection.cjs');

/**
 * @param {import('node:test').TestContext} t
 * @param {string[]} args gsd-tools argv
 * @param {string} cwd
 * @param {{stderr?: string, timeoutShape?: 'posix'|'windows'}} [opts] timeoutShape: SIGTERM+ETIMEDOUT (posix) or ETIMEDOUT only (windows, #3050).
 * @returns {{success: boolean, output: string, error?: string, timeout: number|null|undefined}} runGsdTools' result plus the timeout; null when `git commit` was never reached.
 */
function runWithTimedOutCommit(t, args, cwd, { stderr = '', timeoutShape = 'posix' } = {}) {
  // GSD_TEST_CLI_MODE=process runs the CLI in a child, which the in-process execGit swap cannot reach.
  if (process.env.GSD_TEST_CLI_MODE === 'process') throw new Error('runWithTimedOutCommit needs the in-process CLI: unset GSD_TEST_CLI_MODE=process');
  const real = projection.execGit;
  let timeout = null;
  const mock = t.mock.method(projection, 'execGit', (gitArgs, opts) => {
    if (gitArgs[0] !== 'commit') return real(gitArgs, opts);
    timeout = opts && opts.timeout;
    const e = new Error('spawnSync git ETIMEDOUT');
    e.code = 'ETIMEDOUT';
    return { exitCode: 1, stdout: '', stderr, signal: timeoutShape === 'posix' ? 'SIGTERM' : null, error: e };
  });
  const result = runGsdTools(args, cwd);
  mock.mock.restore(); // a throw above leaves the mock to the test context, which undoes it at test end
  return { ...result, timeout };
}

module.exports = { runWithTimedOutCommit };
