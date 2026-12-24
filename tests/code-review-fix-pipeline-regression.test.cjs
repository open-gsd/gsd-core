// allow-test-rule: source-text-is-the-product (see #3190)
// The workflow .md IS the product: these cases read the deployed step text and call the
// lane-evidence verbs in-process. The cases that execute its shell or node snippets are in
// code-review-fix-pipeline-regression.process.test.cjs.

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isolatedEnv, setEnvForTest } = require('./helpers/isolated-env.cjs');
const { stepRegion } = require('./helpers/workflow-step.cjs');
const laneSandbox = require('./helpers/lane-sandbox.cjs');
// The helper loads lane-evidence.cjs only if it exists, so a tree without that module still loads
// this file and fails case by case, not at require.
const { persistLaneEvidence, readLaneEvidence, laneStatePath } = laneSandbox.laneEvidence;
const { createTempDir, cleanup, runGsdToolsCaptured } = require('./helpers.cjs');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW_PATH = path.join(ROOT, 'gsd-core', 'workflows', 'code-review-fix.md');

describe('#3190 — code-review-fix --auto REVIEW.md commit + FIX_REPORT_PATH env wiring', () => {
  // -------------------------------------------------------------------------
  // Criterion 3 — docs-parity: the commit_fix_report HAS_STATUS validator must
  // export FIX_REPORT_PATH (the var its body reads), not REVIEW_PATH.
  // -------------------------------------------------------------------------
  test('T3 — commit_fix_report HAS_STATUS exports FIX_REPORT_PATH, not REVIEW_PATH', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const region = stepRegion(src, 'commit_fix_report');
    assert.ok(
      region.includes('HAS_STATUS=$(FIX_REPORT_PATH="${FIX_REPORT_PATH}" node -e'),
      'HAS_STATUS must launch node with FIX_REPORT_PATH exported to match the process.env.FIX_REPORT_PATH its body reads',
    );
    assert.ok(
      !region.includes('HAS_STATUS=$(REVIEW_PATH="${REVIEW_PATH}" node -e'),
      'HAS_STATUS must not export REVIEW_PATH into a script that reads process.env.FIX_REPORT_PATH',
    );
  });

  // -------------------------------------------------------------------------
  // Criterion 3 — docs-parity: the present_results FIX_FRONTMATTER extractor
  // must export FIX_REPORT_PATH, not REVIEW_PATH (else every summary field is
  // blank).
  // -------------------------------------------------------------------------
  test('T4 — present_results FIX_FRONTMATTER exports FIX_REPORT_PATH, not REVIEW_PATH', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const region = stepRegion(src, 'present_results');
    assert.ok(
      region.includes('FIX_FRONTMATTER=$(FIX_REPORT_PATH="${FIX_REPORT_PATH}" node -e'),
      'FIX_FRONTMATTER must launch node with FIX_REPORT_PATH exported to match the process.env.FIX_REPORT_PATH its body reads',
    );
    assert.ok(
      !region.includes('FIX_FRONTMATTER=$(REVIEW_PATH="${REVIEW_PATH}" node -e'),
      'FIX_FRONTMATTER must not export REVIEW_PATH into a script that reads process.env.FIX_REPORT_PATH',
    );
  });

  // -------------------------------------------------------------------------
  // Criterion 1 — docs-parity: in --auto the single docs commit must stage the
  // converged REVIEW.md alongside REVIEW-FIX.md, gated on AUTO_MODE (non-auto
  // single-pass runs never rewrite REVIEW.md and stay out of scope).
  // -------------------------------------------------------------------------
  test('T5 — commit_fix_report stages REVIEW.md alongside REVIEW-FIX.md when AUTO_MODE', () => {
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const region = stepRegion(src, 'commit_fix_report');
    assert.ok(
      region.includes('AUTO_MODE'),
      'commit_fix_report must be aware of AUTO_MODE (only --auto rewrites REVIEW.md)',
    );
    assert.ok(
      region.includes('REVIEW_PATH') && region.includes('COMMIT_FILES'),
      'commit_fix_report must build a COMMIT_FILES list that includes REVIEW_PATH in --auto',
    );
    assert.ok(
      region.includes('--files "${COMMIT_FILES[@]}"'),
      'the docs commit must stage the assembled COMMIT_FILES array (REVIEW-FIX.md [+ REVIEW.md in --auto])',
    );
  });

  // -------------------------------------------------------------------------
  // Criterion 2 — docs-parity: on successful convergence the spent .iterN.md
  // backups are removed so the phase directory is clean. Backup CREATION is
  // unchanged (out of scope); they are retained when the loop degrades.
  // -------------------------------------------------------------------------
  test('T6 — spent .iterN.md backups are removed on convergence, AFTER the ledger reads them', () => {
    // #3190's SEMANTICS are unchanged and still asserted here: removed on convergence, retained on
    // degradation, creation intact. What moved is the PLACEMENT, and it had to. This workflow keeps
    // one final version of REVIEW.md and REVIEW-FIX.md rather than per-iteration copies, and the
    // re-review drops a finding once it is fixed — so the backups are the only surviving record of
    // what an early --auto iteration closed. Removing them at the end of the loop erased that record
    // before `record_disposition` could read it, and the ledger then reported those findings as
    // `open (not in the current review)`: indistinguishable from never triaged (#3861 round 5).
    const src = fs.readFileSync(WORKFLOW_PATH, 'utf8');
    const loop = stepRegion(src, 'auto_iteration_loop');
    const cleanup = stepRegion(src, 'cleanup_iteration_backups');

    // Backups are still CREATED before each overwrite (the unchanged mechanism).
    assert.ok(
      loop.includes('.iter${ITERATION}.md'),
      'backup creation (cp … .iter${ITERATION}.md) must remain intact',
    );
    // And no longer removed inside the loop — that is the regression this test now guards.
    assert.ok(
      !/rm -f[^\n]*\.iter[^\n]*\*[^\n]*\.md/.test(loop.replace(/\\\n[ \t]*/g, ' ')),
      'the loop must NOT remove the backups it wrote; the ledger has not read them yet',
    );
    // The token greps that stood here PASSED with the branch INVERTED — the round's own review drove
    // it by flipping `= "clean"` to `!=` and watching the test stay green. Checking that FINAL_STATUS,
    // rm and "retained" occur SOMEWHERE says nothing about which branch each sits in. Execute it.
    assert.match(cleanup, /FINAL_STATUS/, 'convergence must still be re-derived from the review status');
    // Ordering is the whole point of the move.
    const recordAt = src.indexOf('<step name="record_disposition">');
    const cleanupAt = src.indexOf('<step name="cleanup_iteration_backups">');
    assert.ok(recordAt > -1 && cleanupAt > -1, 'both steps must exist');
    assert.ok(recordAt < cleanupAt, 'the ledger reads the backups BEFORE they are removed');
  });
});

describe('#5019 — --auto re-review keeps the external reviewer lane evidence', () => {
  // The child env of a verb run: HOME and every temp dir inside `dir`. The in-process verb run
  // still merges ambient GSD_* keys back in (tests/helpers.cjs runGsdToolsCaptured). Any one of
  // the git discovery variables (GIT_DISCOVERY_ENV in src/project-context.cts, not exported) sends
  // the verb's project lookup to `git rev-parse`, so all are unset for the test and restored after.
  const hermeticTmp = (t, dir) => {
    setEnvForTest(t, {
      GIT_CEILING_DIRECTORIES: undefined,
      GIT_DISCOVERY_ACROSS_FILESYSTEM: undefined,
      GIT_CONFIG_COUNT: undefined,
      GIT_CONFIG_PARAMETERS: undefined,
    });
    return isolatedEnv({ home: dir, override: { TMPDIR: dir, TEMP: dir, TMP: dir } });
  };
  // The typed `reason` of a verb's JSON error; a non-JSON stderr fails with the argv and raw text.
  const reasonOf = (r, argv) => {
    try { return JSON.parse(r.stderr).reason; } catch { return assert.fail(`${JSON.stringify(argv)}: stderr is not JSON: ${r.stderr}`); }
  };

  test('lane-evidence-clear: no argument is a usage error; an absent file is a quiet no-op', (t) => {
    const dir = createTempDir('gsd-5019-'); t.after(() => cleanup(dir));
    const env = hermeticTmp(t, dir);
    const noArg = runGsdToolsCaptured(['lane-evidence-clear'], dir, { ...env, GSD_JSON_ERRORS: '1' });
    assert.notStrictEqual(noArg.exitCode, 0);
    assert.strictEqual(reasonOf(noArg, ['lane-evidence-clear']), 'usage');
    const none = runGsdToolsCaptured(['lane-evidence-clear', path.join(dir, '01-REVIEW.md')], dir, env);
    assert.strictEqual(none.exitCode, 0);
  });

  // Hostile argv reaches the verb as opaque data (no shell sits between the test and the verb):
  // each pins its verdict, exit 0 or the typed `usage` error, and a usage error leaves no
  // state behind.
  const hostilePaths = (probe) => ['', '   ', `;touch ${probe};`, '$(touch ' + probe + ')', '--json-errors', 'a'.repeat(4096), 'é中\u{1F600}', '/', 'a//b', 'a b/01-REVIEW.md', 'a\nb'];
  test('lane-evidence verbs: empty, whitespace, shell-metacharacter and flag-shaped argv fail soft', (t) => {
    const dir = createTempDir('gsd-5019-'); t.after(() => cleanup(dir));
    const probe = path.join(dir, 'pwned');
    const review = path.join(dir, '01-REVIEW.md');
    // an empty-stdin persist removes a lane dir under TMPDIR: keep it inside `dir`
    const env = { ...hermeticTmp(t, dir), GSD_JSON_ERRORS: '1' };
    const hostile = hostilePaths(probe);
    // A review path is opaque data except the empty string and a lone flag name.
    const asPath = (arg) => (arg === '' || arg === '--json-errors' ? 'usage' : 'ok');
    // [argv, verdict]. A lone-argument persist lacks suffix and mode; a bad suffix or mode is a
    // usage error from persistLaneEvidence; a hostile review path with valid suffix and mode
    // is data.
    const cases = [];
    for (const arg of hostile) {
      cases.push([['lane-evidence-clear', arg], asPath(arg)], [['lane-evidence-read', arg], asPath(arg)], [['lane-evidence-persist', arg], 'usage']);
      cases.push([['lane-evidence-persist', arg, 'abc123', 'auto'], asPath(arg)], [['lane-evidence-persist', review, arg, 'auto'], 'usage'], [['lane-evidence-persist', review, 'abc123', arg], 'usage']);
    }
    // flag shapes: a repeated flag is accepted; malformed `--flag=value` assignments are usage
    // errors
    cases.push([['lane-evidence-clear', review, '--keep-auto', '--keep-auto'], 'ok'], [['lane-evidence-clear', review, '--keep-auto='], 'usage'], [['lane-evidence-clear', review, '--keep-auto==1'], 'usage']);
    for (const [argv, verdict] of cases) {
      const before = fs.readdirSync(dir).sort();
      const r = runGsdToolsCaptured(argv, dir, env);
      // a stack trace would not parse as the typed usage error
      assert.deepStrictEqual([r.exitCode === 0 ? 'ok' : reasonOf(r, argv)], [verdict], `${JSON.stringify(argv)}: exit ${r.exitCode}, ${r.stderr}`);
      if (verdict === 'usage') assert.deepStrictEqual(fs.readdirSync(dir).sort(), before, `${JSON.stringify(argv)}: a usage error leaves no file behind`);
    }
    assert.strictEqual(fs.existsSync(probe), false, 'argv was never shell-evaluated');
  });

  // The CLI rows above persist an empty block (empty stdin), which only removes a lane dir; a
  // non-empty block reaches the state-path and write code.
  test('lane-evidence-persist: a hostile review path with a block is stored as data under tmp', (t) => {
    const dir = createTempDir('gsd-5019-'); t.after(() => cleanup(dir));
    const probe = path.join(dir, 'pwned');
    fs.mkdirSync(path.join(dir, 'gsd-review-lanes-abc123'));
    for (const arg of hostilePaths(probe).filter((a) => a !== '' && a !== '--json-errors')) {
      persistLaneEvidence(arg, 'abc123', 'auto', 'BLOCK', dir);
      assert.strictEqual(readLaneEvidence(arg, dir), 'BLOCK', JSON.stringify(arg));
      assert.ok(fs.existsSync(laneStatePath(arg, dir)), JSON.stringify(arg));
    }
    assert.strictEqual(fs.readdirSync(dir).filter((n) => n.startsWith('gsd-review-lane-evidence-')).length,
      new Set(hostilePaths(probe).filter((a) => a !== '' && a !== '--json-errors')).size, 'one state file per distinct path, all under dir');
    assert.strictEqual(fs.existsSync(probe), false, 'the review path was never shell-evaluated');
  });

  test('lane-evidence verbs: an unknown flag or one positional past the registry bound is a usage error', (t) => {
    const dir = createTempDir('gsd-5019-'); t.after(() => cleanup(dir));
    const review = path.join(dir, '01-REVIEW.md');
    const env = hermeticTmp(t, dir);
    const cases = [
      ['lane-evidence-clear', review, '--weird'],
      ['lane-evidence-clear', review, '--keep-auto', 'x'],
      ['lane-evidence-read', review, 'x'],
      ['lane-evidence-persist', review, 'abc123', 'auto', 'x'],
    ];
    for (const argv of cases) {
      const r = runGsdToolsCaptured(argv, dir, { ...env, GSD_JSON_ERRORS: '1' });
      assert.notStrictEqual(r.exitCode, 0, JSON.stringify(argv));
      assert.strictEqual(reasonOf(r, argv), 'usage', JSON.stringify(argv));
    }
    assert.strictEqual(runGsdToolsCaptured(['lane-evidence-clear', review, '--keep-auto'], dir, env).exitCode, 0);
  });
});

describe('#4100 — code-review-fix --auto zero-scope convergence', () => {
  test('the loop consults the helper before iterating and after every fixer pass', () => {
    const region = stepRegion(fs.readFileSync(WORKFLOW_PATH, 'utf8'), 'auto_iteration_loop');
    const calls = region.split('_gsd_fix_scope_empty "${FIX_REPORT_PATH}"').length - 1;
    assert.ok(calls >= 2, 'helper must gate the loop entry and each iteration: found ' + calls);
    assert.ok(region.includes('while [ "$NO_SCOPE_LEFT" = false ] && [ $ITERATION -lt $MAX_ITERATIONS ]; do'),
      'the loop must not start once nothing is in scope');
    assert.ok(region.includes('if [ "$NO_SCOPE_LEFT" = false ] && [ "$REREVIEW_FAILED" = false ] &&\n    [ $ITERATION -ge $MAX_ITERATIONS ]; then'),
      'the degradation warning must not fire on a zero-scope or an unverified stop');
  });
});
