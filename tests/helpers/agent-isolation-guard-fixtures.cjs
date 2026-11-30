'use strict';

/**
 * Fixtures shared by the two test files of hooks/gsd-agent-isolation-guard.js: the isolation suite
 * (tests/gsd-agent-isolation-guard.test.cjs) and the Agent-model check suite (tests/agent-model-check.test.cjs, #5328).
 * One owner of the hook runner, the git-inited project fixture and the config writer.
 */

const assert = require('node:assert/strict');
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

/**
 * #5328: a suite pins hooks.agent_model_guard off in `dir`, so its verdicts are the isolation ones.
 * Control: the same wrong-model dispatch warns once the pin is gone.
 */
function assertModelGuardPinnedOff(dir) {
  const pinned = fs.readFileSync(path.join(dir, '.planning', 'config.json'), 'utf8');
  const unpinned = JSON.parse(pinned);
  delete unpinned.hooks;
  const dispatch = { hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: dir, tool_input: { subagent_type: 'gsd-executor', isolation: 'worktree', model: 'haiku' } };
  assert.equal(runHook(dispatch, dir).stdout, '', 'the pinned config keeps the model guard silent');
  try {
    writeConfig(dir, JSON.stringify(unpinned));
    const warned = JSON.parse(runHook(dispatch, dir).stdout || '{}');
    assert.ok(warned.hookSpecificOutput?.additionalContext, 'without the pin, a mismatched model warns');
  } finally {
    writeConfig(dir, pinned);
  }
}

module.exports = { HOOK_PATH, runHook, mkProject, writeConfig, assertModelGuardPinnedOff };
