'use strict';

/**
 * The full test lane and the scoped Windows lane are both sharded, and the
 * coverage gate that sharding displaced is still wired in —
 * .github/workflows/test.yml (#2952, #3057).
 *
 * The `scope: full` lane was the only unsharded lane in this file. It ran the
 * entire unit suite under c8 on a single runner, grew past a 15-minute cap, and
 * reddened `next` (#2952). Raising the cap treated the symptom; sharding is the
 * shape fix, and it is the same answer #1212 reached for the Windows lane at
 * the time.
 *
 * The `scope: windows` lane then hit the identical cliff itself: it reached
 * exactly 15m05s and was CANCELLED on PR #3094, four shas in a row, and was
 * sharded three ways (#3057). #4641 later deleted that lane outright: windows
 * coverage now runs only in the `test-conformance` job, whose windows and
 * macos rows are each a complete shard set since #5029.
 *
 * Sharding introduces two failure modes that stay GREEN while being wrong, so
 * both are pinned here:
 *
 *  1. An incomplete shard set. If the matrix declares shards 1/3 and 2/3 but
 *     never 3/3, a third of the unit suite simply stops running and every check
 *     still passes. The partition MATH is already covered — completeness,
 *     disjointness, balance and determinism are asserted against selectShard in
 *     run-tests-harness.test.cjs (#1212), including a fast-check property. What
 *     is NOT covered there, and is asserted here, is that the WORKFLOW asks for
 *     a complete set: same denominator everywhere, numerators exactly 1..N.
 *
 *  2. A dropped coverage gate. A sharded run leaves each runner with a partial
 *     picture — shard 2 never executes shard 1's files, so those read 0%. The
 *     ≥70% gate therefore cannot live on the shards; it moved to `coverage-gate`,
 *     which merges every shard's raw V8 dumps. If that job silently stopped
 *     being required, coverage enforcement would vanish without any red check.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const { escapeRegex } = require('../gsd-core/bin/lib/pattern.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const {
  parseShardSpec,
  isCompleteShardSet,
  declaredWindowsConformanceShards,
  SHARD_SPEC_ERROR,
} = require('./helpers/shard-spec.cjs');

const WORKFLOWS_DIR = path.join(__dirname, '..', '.github', 'workflows');

function loadWorkflow(name) {
  return yaml.load(fs.readFileSync(path.join(WORKFLOWS_DIR, name), 'utf8'));
}

test('the test job has no windows lane; test-conformance is the sole Windows selector (#4641)', () => {
  const workflow = loadWorkflow('test.yml');
  const testInclude = workflow.jobs.test.strategy.matrix.include;
  const testWindowsEntries = testInclude.filter((e) => e.os === 'windows-latest');
  assert.equal(
    testWindowsEntries.length, 0,
    `the \`test\` job's matrix.include still has ${testWindowsEntries.length} windows-latest `
    + `entr${testWindowsEntries.length === 1 ? 'y' : 'ies'} (${JSON.stringify(testWindowsEntries)}). `
    + '#4641 deletes the `test` job\'s windows lane; test-conformance is the sole Windows selector.',
  );

  const conformanceInclude = workflow.jobs['test-conformance'].strategy.matrix.include;
  const conformanceWindowsEntries = conformanceInclude.filter((e) => e.os === 'windows-latest');
  const conformanceMacosEntries = conformanceInclude.filter((e) => e.os === 'macos-latest');

  // Derived, not pinned: windows-latest must be a non-empty, COMPLETE shard
  // set (same denominator, numerators 1..N — see isCompleteShardSet),
  // whatever N the workflow currently declares. A bare `.length === 3` here
  // would break the moment the workflow is rebalanced to a different shard
  // count without a wiring regression, exactly the shape of bug this sweep
  // exists to remove (the sibling macOS-tier-count magic number already did
  // this once).
  assert.ok(
    conformanceWindowsEntries.length > 0,
    `test-conformance declares no windows-latest entries: ${JSON.stringify(conformanceInclude)}`,
  );
  assert.ok(
    isCompleteShardSet(conformanceWindowsEntries.map((e) => e.shard)),
    'the windows-latest entries in test-conformance are not a complete shard set: '
    + JSON.stringify(conformanceWindowsEntries),
  );

  // macos-latest was a single UNSHARDED entry until #5029, which sharded it
  // after a slow runner took the whole tier to 39m43s against the
  // job's 45m cap. Pinned the same way as windows above — a complete shard
  // set, whatever N is declared — which also keeps the two failure modes the
  // old single-entry check guarded against: an extra unsharded entry would
  // silently duplicate a full macOS run, and a missing or duplicated shard
  // would silently drop or double part of the tier. The run-tests.cjs
  // invocation appends `--shard` for any row that declares one.
  assert.ok(
    conformanceMacosEntries.length > 0,
    `test-conformance declares no macos-latest entries: ${JSON.stringify(conformanceInclude)}`,
  );
  assert.ok(
    isCompleteShardSet(conformanceMacosEntries.map((e) => e.shard)),
    'the macos-latest entries in test-conformance are not a complete shard set: '
    + JSON.stringify(conformanceMacosEntries),
  );
});

test('the full test lane is sharded and complete (#2952)', async (t) => {
  const workflow = loadWorkflow('test.yml');
  const include = workflow.jobs.test.strategy.matrix.include;
  const fullLanes = include.filter((e) => e.scope === 'full');
  // #4641: the `test` job's `scope: windows` lane is deleted — there is no
  // longer a second sharded scope in this job to pin alongside `full`.
  const shardedScopes = { full: fullLanes };

  for (const [scope, lanes] of Object.entries(shardedScopes)) {
    await t.test(`the \`scope: ${scope}\` lane is actually sharded, not a single runner`, () => {
      assert.ok(lanes.length > 0, `expected at least one \`scope: ${scope}\` matrix entry`);
      assert.ok(
        lanes.length > 1,
        `the \`scope: ${scope}\` lane is back to a single unsharded entry. That is `
        + 'the #2952/#3057 regression: the whole suite on one runner grows past '
        + 'its cap and reddens `next`.',
      );
      for (const lane of lanes) {
        assert.ok(
          lane.shard !== undefined,
          `a \`scope: ${scope}\` matrix entry declares no shard: ${JSON.stringify(lane)}`,
        );
      }
    });

    await t.test(`the \`scope: ${scope}\` lane's declared shards form one complete set`, () => {
      const specs = lanes.map((e) => e.shard);
      assert.ok(
        isCompleteShardSet(specs),
        `the \`scope: ${scope}\` lane's shards ${JSON.stringify(specs)} are not a `
        + 'complete set. Every entry must share one denominator N and the '
        + 'numerators must be exactly 1..N — a missing numerator silently stops '
        + 'running that slice of the suite while every check stays green.',
      );
    });
  }

  await t.test('no other lane is sharded', () => {
    // #4641: the `test` job's `scope: windows` lane is deleted, so `full` is
    // the only sharded scope left in this job's matrix.
    for (const lane of include.filter((e) => e.scope !== 'full')) {
      assert.equal(
        lane.shard, undefined,
        `lane ${JSON.stringify(lane)} declares a shard but is not \`scope: full\` — `
        + 'the targeted lane runs a selected file list, not a partition.',
      );
    }
  });

  await t.test('a scoped row that declares a shard passes it to run-tests.cjs', () => {
    const scopedStep = workflow.jobs.test.steps.find(
      (s) => s.name === 'Run scoped tests',
    );
    assert.ok(scopedStep, 'no "Run scoped tests" step in the test job');
    assert.match(
      scopedStep.run, /matrix\.shard/,
      'the "Run scoped tests" step does not reference matrix.shard, so each '
      + 'shard of a sharded scoped lane would run the entire selected file '
      + 'list — N times the cost, no speedup.',
    );
  });

  await t.test('each shard runs its own slice, not the whole suite', () => {
    const unitStep = workflow.jobs.test.steps.find(
      (s) => typeof s.run === 'string' && s.run.includes('test:coverage:unit:raw'),
    );
    assert.ok(unitStep, 'no step in the test job runs the raw unit coverage script');
    assert.match(
      unitStep.run, /--shard \$\{\{ matrix\.shard \}\}/,
      'the unit step does not pass matrix.shard through to run-tests.cjs, so '
      + 'every shard would run the ENTIRE suite — N times the cost, no speedup.',
    );
  });

  await t.test('the aux suites are pinned to one shard that actually exists', () => {
    // Pinning to a LIVE shard is the whole assertion. A pin to a shard the
    // matrix no longer declares — say the count moves to 4 and these `if:`
    // conditions keep naming 1/3 — means the aux suites stop running entirely
    // while every check stays green. Checking only that some shard literal is
    // present would not catch that, so the literal is resolved against the
    // shards the matrix actually declares.
    const declared = fullLanes.map((e) => String(e.shard));
    const auxScripts = ['test:integration', 'test:security', 'test:install', 'test:slow'];
    const pins = new Set();

    for (const script of auxScripts) {
      const step = workflow.jobs.test.steps.find(
        (s) => typeof s.run === 'string' && s.run.includes(script),
      );
      assert.ok(step, `no step runs \`npm run ${script}\``);

      const pin = /matrix\.shard == '([^']+)'/.exec(String(step.if));
      assert.ok(
        pin,
        `the \`${script}\` step is not pinned to a single shard; it would run `
        + 'once per shard and multiply its cost for no extra signal.',
      );
      assert.ok(
        declared.includes(pin[1]),
        `the \`${script}\` step is pinned to shard '${pin[1]}', which the matrix `
        + `does not declare (${JSON.stringify(declared)}). That condition can `
        + 'never be true, so this suite would silently never run.',
      );
      pins.add(pin[1]);
    }

    assert.equal(
      pins.size, 1,
      `the aux suites are split across shards ${JSON.stringify([...pins])}; they `
      + 'are meant to run together on exactly one.',
    );
  });
});

// #4070: the aux suites (integration/security/install/slow) are pinned to
// shard 1 only, but the LPT unit-test packer that balances the shards had
// no visibility into that fixed cost — it balanced the unit-test slice as if
// all shards carried equal fixed cost, structurally overloading shard
// 1. RUN_TESTS_SHARD_RESERVE tells scripts/run-tests.cjs's selectShard to
// give shard 1 a virtual head start in weight equal to the aux suites'
// measured cost, so the packer routes fewer unit-test files to it. See
// tests/run-tests-harness.test.cjs's "selectShard reserved-weight partition
// (#4070)" describe block for the packer-side math; this file only pins the
// WORKFLOW wiring — that the reserve literal actually reaches the full-scope
// shards and does NOT leak onto the unrelated windows lane.
test('shard 1\'s aux-suite cost is reserved out of the unit-test packer (#4070)', async (t) => {
  const workflow = loadWorkflow('test.yml');

  // Reserve value derivation (see .gsd/bug/fix-4070-shard1-aux-suite-budget/
  // 10-diagnosis.md "Rejected fixes" for the full computation): aux-suite
  // fixed cost measured at ~216-224s combined across two real runs (issue
  // #4070's cited evidence, runs 33278340189 and 33285384930); shard 1's
  // current unit-only real cost (~584-615s, same issue) divided by its
  // current unit-only LPT weight (209.46, computed locally against
  // tests/test-timings.json) gives an empirical ~2.86s-per-weight-unit
  // conversion; 220s / 2.86 ≈ 77 weight units — roughly 77 average-cost test
  // files' worth of virtual head start.
  //
  // #5805: tests/test-timings.json was re-measured from per-file durations
  // on the CI runners under c8 (push run 40895178866 on next), which moved the
  // table mean to ~6099ms of summed per-file duration per weight unit. The
  // same unit-vs-wall conversion, refit on that run (shard 2/3 held ~1066s
  // more summed per-file duration than shard 3/3 and ran ~550s longer, so
  // ~0.52s of wall per summed second, ~3.17s of wall per weight unit), gives
  // 220s / 3.17 ≈ 69 weight units for the same aux-suite wall cost.
  //
  // #7299: re-verified 69 — did NOT re-derive it upward — when the lane was
  // re-sharded four ways and the table refreshed from merge_group run
  // 50716807840's artifacts (the table mean moved 7557ms -> 5417ms). The aux
  // suites re-measure at ~279-307s combined (runs 50716807840 and
  // 50717931382). Refitting the #4070-original conversion (shard 1's unit-only
  // wall over its unit-only LPT weight) on run 50716807840 gives 643.8s /
  // 314.73 = 2.05s per weight unit, so a formula-sized reserve would be
  // 279-307s / 2.05 ≈ 136-150 weight units; the reserve stays 69 because its
  // job is to keep shard 1 OFF the pole, not
  // to balance shard 1 against the others. A simulation of the four-way
  // partition through the REAL packer (selectShard/packChunks/
  // partitionIsolatedFiles, sanity-checked to reproduce CI's observed
  // 398/402/402 split exactly — same files, same order) puts the predicted
  // pole at 965.7s with 1:69 versus 1015.8s at 1:143: the four-way per-bin
  // share (260.76 weight) is smaller than the three-way one (383.73), so a
  // formula-sized reserve over-reserves shard 1 and pushes the pole UP. The
  // refreshed table plus the fourth shard is what restores the headroom:
  // predicted pole 965.7s against the 32-minute cap, versus shard 3/3's
  // observed 30m58s = 96.8% of it (#7299).
  //
  // #8081: six shards, and the reserve is 80. A model with the real packer, on
  // the file times of CI runs 52912353178, 52915503921 and 52909941234, gives
  // these slowest shards of six (seconds):
  //   reserve 50:    999 / 1,169 / 1,057
  //   reserve 69:  1,034 / 1,162 / 1,014
  //   reserve 80:  1,007 / 1,115 /   993
  //   reserve 90:    983 / 1,146 / 1,013
  // The reserves from about 50 to 100 are equal within the noise of the model:
  // the slowest shard is 1,158 s at 78, 1,115 s at 80 and 1,146 s at 82, and one
  // new or repriced file moves such a low point. 80 is one of these reserves.
  // These are calculated values, not a measured six-shard run.
  const EXPECTED_RESERVE = '1:80';

  await t.test('the unit-test step reserves shard 1\'s aux-suite cost for the full-scope lane', () => {
    const unitStep = workflow.jobs.test.steps.find(
      (s) => typeof s.run === 'string' && s.run.includes('test:coverage:unit:raw'),
    );
    assert.ok(unitStep, 'no step in the test job runs the raw unit coverage script');
    const reserveEnv = unitStep.env && unitStep.env.RUN_TESTS_SHARD_RESERVE;
    assert.ok(
      reserveEnv,
      'the unit-test step declares no RUN_TESTS_SHARD_RESERVE env var — shard 1 would carry '
      + 'the aux-suite cost with no offsetting reduction in its unit-test share (#4070)',
    );
    assert.match(
      String(reserveEnv), /matrix\.scope == 'full'/,
      'RUN_TESTS_SHARD_RESERVE must be conditioned on `scope == \'full\'` — the windows lane '
      + 'runs no aux suites on its own shard 1 and must not be penalized for a cost it never pays',
    );
    assert.match(
      String(reserveEnv), new RegExp(escapeRegex(EXPECTED_RESERVE)),
      `RUN_TESTS_SHARD_RESERVE does not carry the documented reserve literal ${EXPECTED_RESERVE} — `
      + 'if the aux-suite cost was re-measured, update BOTH this literal and the derivation '
      + 'comment above (and the diagnosis doc) together, the same discipline LANE_COSTS uses',
    );
  });

  await t.test('the windows lane is not given a reserve it does not need', () => {
    // The reserve env is a single ternary string shared by every scope, so
    // this is really the same assertion as above stated the other way: for
    // any matrix entry that is NOT scope:full, the expression must resolve
    // falsy. Evaluated structurally (parsing the ternary) rather than by
    // simulating GitHub's expression engine.
    const unitStep = workflow.jobs.test.steps.find(
      (s) => typeof s.run === 'string' && s.run.includes('test:coverage:unit:raw'),
    );
    const reserveEnv = String((unitStep.env && unitStep.env.RUN_TESTS_SHARD_RESERVE) || '');
    const ternary = /\$\{\{\s*matrix\.scope == 'full'\s*&&\s*'[^']*'\s*\|\|\s*'([^']*)'\s*\}\}/.exec(reserveEnv);
    assert.ok(ternary, `RUN_TESTS_SHARD_RESERVE is not a scope-gated ternary: ${reserveEnv}`);
    assert.equal(
      ternary[1], '',
      'the non-full-scope branch of the reserve ternary must resolve to an empty string, so '
      + 'the windows and targeted lanes see no reserve at all',
    );
  });
});

test('the merged coverage gate survives sharding (#2952)', async (t) => {
  const workflow = loadWorkflow('test.yml');

  await t.test('a dedicated coverage-gate job exists and consumes the shards', () => {
    const gate = workflow.jobs['coverage-gate'];
    assert.ok(gate, '.github/workflows/test.yml declares no `coverage-gate` job');
    assert.ok(
      (gate.needs || []).includes('test'),
      'coverage-gate must depend on `test` — it merges that job\'s shard artifacts',
    );

    const merges = gate.steps.some(
      (s) => String(s.uses || '').includes('download-artifact')
        && s.with && s.with['merge-multiple'] === true,
    );
    assert.ok(
      merges,
      'coverage-gate does not download the shard artifacts with merge-multiple. '
      + 'Without every shard merged into one coverage/tmp, the gate scores a '
      + 'partial run: files no shard in hand executed read 0%.',
    );
  });

  await t.test('the gate stops unless the coverage of every shard arrived (#8081)', () => {
    const { steps } = workflow.jobs['coverage-gate'];
    const at = steps.findIndex((s) => s.env && s.env.EXPECTED_SHARDS !== undefined);
    assert.ok(at >= 0, 'coverage-gate has no step that counts the shard dumps');
    const rows = workflow.jobs.test.strategy.matrix.include.filter((e) => e.scope === 'full');
    assert.equal(steps[at].env.EXPECTED_SHARDS, rows.length,
      'EXPECTED_SHARDS differs from the number of `scope: full` rows');
    assert.equal(steps[at].if, undefined, 'a condition could skip the count');
    assert.equal(steps[at]['continue-on-error'], undefined, 'a wrong count must stop the gate');
    const download = steps.findIndex((s) => String(s.uses || '').includes('download-artifact'));
    const report = steps.findIndex((s) => String(s.run || '').includes('test:coverage:report'));
    assert.ok(download < at && at < report, 'the count must run after the download and before the report');
    // The counted names are the names that the compact step writes.
    const compact = workflow.jobs.test.steps.find((s) => String(s.run || '').includes('ci-compact-v8-coverage'));
    assert.match(compact.run, /coverage\/compact\/shard-\$\{\{ strategy\.job-index \}\}\.json/);
  });

  await t.test('the count step stops the gate for one shard too few or too many (#8081)', { skip: posixBashSkip() }, () => {
    const step = workflow.jobs['coverage-gate'].steps.find((s) => s.env && s.env.EXPECTED_SHARDS !== undefined);
    const expected = step.env.EXPECTED_SHARDS;
    for (const count of [expected - 1, expected, expected + 1]) {
      const dir = createTempDir('gsd-8081-shards-');
      try {
        const dumps = path.join(dir, 'coverage', 'tmp');
        fs.mkdirSync(dumps, { recursive: true });
        for (let i = 0; i < count; i++) fs.writeFileSync(path.join(dumps, `shard-${i}.json`), '{}');
        const res = runHook('-e', ['-c', step.run], {
          interpreter: 'bash', cwd: dir, env: isolatedEnv({ home: dir, override: { EXPECTED_SHARDS: String(expected) } }),
        });
        assert.equal(res.exitCode, count === expected ? 0 : 1, `${count} dumps: ${res.stdout}\n${res.stderr}`);
      } finally {
        cleanup(dir);
      }
    }
  });

  await t.test('both coverage thresholds are still enforced', () => {
    const runs = workflow.jobs['coverage-gate'].steps
      .map((s) => s.run).filter((r) => typeof r === 'string').join('\n');
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'),
    );

    assert.match(
      runs, /test:coverage:report/,
      'coverage-gate never runs the coverage report+gate script — the >=70% '
      + 'lines / >=60% branches gate on gsd-core/bin/lib would be gone',
    );
    assert.match(
      runs, /test:coverage:scripts-floor/,
      'coverage-gate never enforces the >=55% scripts/ floor',
    );

    // The workflow calls npm scripts precisely so the thresholds are defined
    // once. If a future edit inlines c8 into the YAML, the two surfaces can
    // drift silently — the gate would still be green while measuring something
    // other than what package.json says.
    assert.match(
      pkg.scripts['test:coverage:report'], /check-coverage-gate\.cjs/,
      'test:coverage:report no longer runs check-coverage-gate.cjs',
    );
    assert.match(
      pkg.scripts['test:coverage:scripts-floor'], /--lines 55/,
      'test:coverage:scripts-floor no longer enforces 55%',
    );
    assert.match(
      pkg.scripts['test:coverage:unit:raw'], /--suite unit/,
      'test:coverage:unit:raw no longer runs the unit suite',
    );
    assert.doesNotMatch(
      pkg.scripts['test:coverage:unit:raw'], /--shard/,
      'the shard must come from the workflow matrix, not be baked into the script',
    );
  });

  await t.test('required-tests fails when the coverage gate fails', () => {
    const required = workflow.jobs['required-tests'];
    assert.ok(
      (required.needs || []).includes('coverage-gate'),
      'required-tests does not depend on coverage-gate, so a red gate could not '
      + 'block a merge',
    );

    const summarize = required.steps[0];
    assert.ok(
      'COVERAGE_GATE_RESULT' in (summarize.env || {}),
      'required-tests does not read needs.coverage-gate.result',
    );
    assert.match(
      summarize.run, /coverage-gate did not pass/,
      'required-tests never fails on a red coverage-gate — depending on a job '
      + 'without checking its result makes the dependency decorative',
    );
  });

  await t.test('a skipped coverage gate is not treated as a failure', () => {
    // coverage-gate is conditioned on product_changed, exactly like the test
    // lane. A docs-only PR skips both; treating `skipped` as red would block
    // every one of them.
    assert.match(
      workflow.jobs['required-tests'].steps[0].run,
      /COVERAGE_GATE_RESULT" != "skipped"/,
      'required-tests treats a skipped coverage-gate as a failure',
    );
  });
});

test('shard-spec parsing is exact at its boundaries (#2952)', () => {
  assert.deepEqual(parseShardSpec('1/3'), { index: 1, total: 3 });
  assert.deepEqual(parseShardSpec('3/3'), { index: 3, total: 3 });
  assert.deepEqual(parseShardSpec('1/1'), { index: 1, total: 1 });

  // index 0 is below the range, index total+1 above it.
  assert.equal(parseShardSpec('0/3'), null);
  assert.equal(parseShardSpec('4/3'), null);
  assert.equal(parseShardSpec('1/0'), null);

  assert.equal(parseShardSpec('1'), null);
  assert.equal(parseShardSpec('a/3'), null);
  assert.equal(parseShardSpec(''), null);
  assert.equal(parseShardSpec(undefined), null);

  // A complete set, and the three ways one stops being complete.
  assert.equal(isCompleteShardSet(['1/3', '2/3', '3/3']), true);
  assert.equal(isCompleteShardSet(['1/3', '2/3']), false, 'missing numerator');
  assert.equal(isCompleteShardSet(['1/3', '2/3', '2/3']), false, 'duplicate numerator');
  assert.equal(isCompleteShardSet(['1/3', '2/3', '3/4']), false, 'mixed denominator');
  assert.equal(isCompleteShardSet([]), false, 'empty set');
});

// A missing shard key used to read as NaN, which isNearCap treats as clear, so
// the budget projection passed on a layout it had not read (#5029).
test('the declared windows shard total is read strictly (#5029)', () => {
  const workflowWith = (include) => ({ jobs: { 'test-conformance': { strategy: { matrix: { include } } } } });
  const windows = (shard) => ({ os: 'windows-latest', shard });
  const macos = (shard) => ({ os: 'macos-latest', shard });

  assert.equal(declaredWindowsConformanceShards(workflowWith([windows('1/2'), windows('2/2'), macos('1/3')])), 2);

  const missing = { code: SHARD_SPEC_ERROR.MISSING };
  assert.throws(() => declaredWindowsConformanceShards(workflowWith([windows(undefined)])), missing);
  assert.throws(() => declaredWindowsConformanceShards(workflowWith([windows('6')])), missing);
  assert.throws(() => declaredWindowsConformanceShards(workflowWith([macos('1/3')])), missing);
  assert.throws(
    () => declaredWindowsConformanceShards(workflowWith([windows('1/2'), windows('1/3')])),
    { code: SHARD_SPEC_ERROR.DISAGREE },
  );

  // The codes are the contract: adding, renaming or re-valuing one changes
  // this too.
  assert.deepEqual({ ...SHARD_SPEC_ERROR }, { MISSING: 'SHARD_SPEC_MISSING', DISAGREE: 'SHARD_SPEC_DISAGREE' });
  assert.equal(Object.isFrozen(SHARD_SPEC_ERROR), true);
});
