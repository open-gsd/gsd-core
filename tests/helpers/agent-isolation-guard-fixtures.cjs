'use strict';

/**
 * Fixtures shared by the two test files of hooks/gsd-agent-isolation-guard.js: the isolation suite
 * (tests/gsd-agent-isolation-guard.test.cjs) and the Agent-model check suite (tests/agent-model-check.test.cjs, #5328).
 * One owner of the hook runner, the git-inited project fixture and the config writer.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runHook: runHookSeam } = require('./process-seam.cjs');
const { toLegacyResult } = require('./git-fixture.cjs');
const { PROBE_TIMEOUT_MS } = require('./timeouts.cjs');
const { createFixture } = require('../fixtures/index.cjs');
const { isolatedEnv } = require('./isolated-env.cjs');

const HOOK_PATH = path.join(__dirname, '..', '..', 'hooks', 'gsd-agent-isolation-guard.js');

/**
 * Run the hook with a given payload against a given cwd.
 * isolatedEnv strips every ambient GSD_*, so no runtime override leaks into a test that expects the config.json
 * `runtime` key (or the 'claude' default). The runner's sandbox GSD_HOME stays unless `extraEnv` names one (#5017).
 */
function runHook(payload, cwd, extraEnv = {}) {
  const home = os.homedir();
  const env = isolatedEnv({ home, override: { GSD_TEST_MODE: '1', GSD_HOME: process.env.GSD_HOME || home, ...extraEnv } });
  const r = runHookSeam(HOOK_PATH, [], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    cwd,
    env,
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  return toLegacyResult(r);
}

function mkProject(prefix) {
  // #4734: git-inited with a real HEAD. Production GSD project roots are git
  // repositories, and the guard's fallback now degrades to 'none' when the
  // root has NO repository — a non-git fixture here would exercise that
  // degrade instead of the fallback enforcement these suites pin. The
  // dedicated non-git world lives in the #4734 describe of the isolation suite.
  return createFixture({ prefix, planning: true, git: true, projectDoc: false });
}

function writeConfig(dir, content) {
  fs.writeFileSync(path.join(dir, '.planning', 'config.json'), content);
}

module.exports = { HOOK_PATH, runHook, mkProject, writeConfig };
