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
const laneSandbox = require('./helpers/lane-sandbox.cjs');
// The helper loads lane-evidence.cjs only if it exists, so a tree without that module still loads
// this file and fails case by case, not at require.
const { persistLaneEvidence, readLaneEvidence, laneStatePath } = laneSandbox.laneEvidence;
const { createTempDir, cleanup, runGsdToolsCaptured } = require('./helpers.cjs');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOW_PATH = path.join(ROOT, 'gsd-core', 'workflows', 'code-review-fix.md');

// The fix report commit, the summary and the backup cleanup are cases of review.fix-finish
// (code-review-fix-finish.process.test.cjs); the loop is in code-review-fix-loop.process.test.cjs (#7878).
describe('#3861 — the ledger reads the iteration backups before review.fix-finish removes them', () => {
  test('code-review-fix.md records the disposition first', () => {
    const lines = fs.readFileSync(WORKFLOW_PATH, 'utf8').split(/\r?\n/);
    const recordAt = lines.indexOf('<step name="record_disposition">');
    // The finishing call that removes backups. The --agent-failed call above the step removes none.
    const finishAt = lines.indexOf('gsd_run query review.fix-finish --run {run}');
    assert.ok(recordAt > -1 && finishAt > -1, 'both must exist');
    assert.ok(recordAt < finishAt);
    const before = lines.slice(0, recordAt).filter((line) => line.startsWith('gsd_run query review.fix-finish'));
    assert.deepEqual(before, ['gsd_run query review.fix-finish --run {run} --agent-failed']);
  });

  // The finishing call removes reports that the ledger reads, so no other workflow makes it.
  test('code-review.md finishes an owed fix through step record_disposition of the fix workflow', () => {
    const text = fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', 'code-review.md'), 'utf8');
    assert.deepEqual(text.split(/\r?\n/).filter((line) => line.startsWith('gsd_run query review.fix-finish')), []);
    assert.ok(text.includes('record_disposition'), 'the step is named');
  });

  // #7610: a finish before `fix` would end a fix that the run can take up again.
  test('code-review.md finishes an owed fix on the way to review and stop, and not on the way to fix', () => {
    const lines = fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', 'code-review.md'), 'utf8').split(/\r?\n/);
    const rowOf = (action) => lines.find((line) => line.startsWith(`| \`${action}\` |`));
    for (const action of ['review', 'stop']) assert.ok(rowOf(action).includes('finish_owed_fix'), rowOf(action));
    assert.ok(!rowOf('fix').includes('finish_owed_fix'), rowOf('fix'));
    const from = lines.indexOf('<step name="compute_file_scope">');
    const step = lines.slice(from, lines.indexOf('</step>', from));
    assert.deepEqual(step.filter((line) => !line.startsWith('|') && line.includes('finish_owed_fix')), []);
  });
});

describe('#5019 — --auto re-review keeps the external reviewer lane evidence', () => {
  // The child env of a verb run: every temp dir is `dir`, and HOME is a folder of its own, because
  // `gsd_run` does not take the home folder for a temp folder (#7875). The in-process verb run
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
    const home = createTempDir('gsd-5019-home-');
    t.after(() => cleanup(home));
    return isolatedEnv({ home, override: { TMPDIR: dir, TEMP: dir, TMP: dir } });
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
