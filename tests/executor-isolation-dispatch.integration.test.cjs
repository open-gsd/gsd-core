// #5531, #7292: the TDD lookup of the executor dispatch blocks, run in real bash. The TDD gates keep their shell
// (#7881). The executor-prompt file is the verb `check executor-prompt` (#7879); its cases are in
// tests/execute-run-gates.process.test.cjs.
// The text checks that no shell run can show stay in the executor-isolation-prompt-contract text contract (scripts/static-checks/text-contracts/).
// Integration suite: the Linux lane; the generator's suffix rule keeps *.integration.test.cjs out of the Windows and macOS tiers.
'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

const { describe, test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, readFileNormalized, createTempDir } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const {
  DISPATCH_STEP_PATH, RESOLUTION_STEP_PATH, extractFencedBashBlock, extractFencedBashBlockContaining,
} = require('./qa/tdd-walk.cjs');

describe('executor-isolation-dispatch: the TDD lookup blocks run in real bash (#5531)', () => {
  // Read at run time, so a missing fragment fails one hook, not the load of the file.
  let content;
  before(() => {
    content = readFileNormalized(DISPATCH_STEP_PATH);
  });
  const dispatchBlock = () => extractFencedBashBlockContaining(content, '_TDD_APPLICABLE_RAW=');

  /** A temp dir removed when the test `t` ends. */
  function tempDir(t) {
    const dir = createTempDir('gsd-5531-');
    t.after(() => cleanup(dir));
    return dir;
  }

  /** `text` as its own bash command with this plan's identifiers substituted, as the orchestrator does. */
  function runBlock(root, text) {
    const script = `${root}.sh`;
    const code = text.replaceAll('{phase_number}', '7').replaceAll('{plan_number}', '3');
    fs.writeFileSync(script, `set -euo pipefail\nshopt -s failglob\n${code}\n`);
    return runHook(script, [], {
      interpreter: 'bash', timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
      env: isolatedEnv({ home: path.dirname(root), override: { GSD_WS: '', ORCH_ROOT: root, WAVE_WORKTREE_MANIFEST: path.join(path.dirname(root), 'gsd-worktree-wave-aBc123.json') } }),
    });
  }

  test('#5531: the dispatch block prints the TDD verdict it resolved, so the orchestrator can fill the ${TDD_APPLICABLE ? ...} line', (t) => {
    const root = path.join(tempDir(t), 'orch');
    for (const verdict of ['true', 'false']) {
      const r = runBlock(root, `gsd_run() { echo ${verdict}; }\n${dispatchBlock()}`);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.match(r.stdout, new RegExp(`^TDD_APPLICABLE=${verdict}$`, 'm'));
    }
  });

  test('#7292: both TDD blocks halt when the query exits 0 without answering true or false', (t) => {
    const root = path.join(tempDir(t), 'orch');
    // The harness backend's block; the stub supplies gsd_run.
    const harness = extractFencedBashBlock(readFileNormalized(RESOLUTION_STEP_PATH), 0)
      .replaceAll('{phase_dir}', 'phase-dir').replaceAll('{plan_file}', 'plan.md');
    for (const [name, block] of [['dispatch', dispatchBlock()], ['harness', harness]]) {
      for (const stub of [':', 'echo maybe']) {
        const r = runBlock(root, `gsd_run() { ${stub}; }\n${block}`);
        assert.equal(r.exitCode, 1, `${name}, gsd_run() { ${stub}; }: ${r.stderr}`);
        assert.match(r.stderr, /could not resolve TDD-applicability/, `${name}, ${stub}`);
      }
    }
  });
});
