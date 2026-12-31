'use strict';

/**
 * CI job timeout budgets — .github/workflows/test.yml (#2952).
 *
 * A GitHub Actions job that exceeds its `timeout-minutes` is reported
 * `cancelled`, not `failed`. That conclusion propagates into `Required tests`
 * and reddens the branch, while reading like someone hit the cancel button —
 * which is what makes this failure mode expensive to diagnose and worth a gate.
 *
 * It has now happened three times in this repo: #1051 and #1212 on the Windows
 * full-test lane, and #2952 on the unsharded `test` lane, whose
 * `ubuntu-latest / 24` entry is the only `scope: full` matrix entry — it runs
 * the whole unit suite under c8 coverage, then the scripts/ coverage floor,
 * integration, security, install and slow, serially on one runner. Every one of
 * those was the same root cause: a budget sized to what the lane cost that
 * week, with no headroom for the suite to grow into.
 *
 * So the rule enforced here is not a fixed number per lane — it is a HEADROOM
 * FACTOR over each lane's measured cost. A lane may be slow; what it may not be
 * is budgeted to finish with seconds to spare.
 *
 * This is a budget assertion, not a duration assertion. No unit test can prove
 * a lane still FITS its budget — only a real CI run measures that. What this
 * file guarantees is that a budget cannot be quietly lowered back beneath what
 * its lane is already known to need.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const fc = require('./helpers/fast-check-setup.cjs');
const { COVERED } = require('../scripts/mutation-matrix.cjs');
const { THRESHOLD_PCT, isNearCap } = require('../scripts/lib/ci-job-timing.cjs');
const { CONFORMANCE_TIER_FILES } = require('../scripts/lib/platform-conformance-tier.generated.cjs');
const { declaredWindowsConformanceShards } = require('./helpers/shard-spec.cjs');

const WORKFLOWS_DIR = path.join(__dirname, '..', '.github', 'workflows');

function loadWorkflow(name) {
  return yaml.load(fs.readFileSync(path.join(WORKFLOWS_DIR, name), 'utf8'));
}

/**
 * Multiplier applied to a lane's measured cost to get its required budget.
 * 1.5x is enough slack for ordinary suite growth across a release cycle without
 * letting a genuinely runaway lane hide behind a large number.
 */
const HEADROOM_FACTOR = 1.5;

/**
 * #8081: the measured runs of the full Ubuntu lane with its current shard count.
 * `runs` holds three entries `{ id, slowestSeconds }`: the GitHub run id and the
 * job time of the slowest shard of that run, all on `commit`.
 *
 * Which runs count: the first three runs on the commit. Only these three were
 * started and none was dropped. The Ubuntu lane of each run was complete; macOS
 * and Windows jobs of the runs were still in progress when this was written. A
 * run that misses the limit is not replaced: the miss stays in the `test` entry
 * of LANE_COSTS as history. A change of the shard count empties the record.
 *
 * The margin is thin: 15 s in the slowest run (1,141 of 1,156 s). The model said
 * at most 997 s for the slowest shard (940 to 997 s for the seven), so the real
 * maximum was 144 s above it. The error of about 75 s that was given for the
 * model is too low. Do not use it: a change of the layout needs measured runs.
 */
const SHARD_RECORD = {
  shards: 7,
  commit: 'b1d9bea4990bcae8833cf3938768376e0775cf5b',
  runs: [
    { id: 53031955297, slowestSeconds: 1089 },
    { id: 53031965070, slowestSeconds: 1141 },
    { id: 53031974553, slowestSeconds: 1109 },
  ],
};

// The 32-minute cap over a runner that is 1.66 times slower (#7299).
const SLOWEST_SHARD_LIMIT_SECONDS = 1156;

/** Why `record` does not prove a lane of `shards` shards; empty when it does. */
function shardRecordFaults(record, shards) {
  const faults = [];
  if (record.shards !== shards) faults.push(`the record is for ${record.shards} shards, the matrix has ${shards}`);
  if (!/^[0-9a-f]{40}$/.test(record.commit)) faults.push('no commit is recorded');
  const ids = new Set(record.runs.map((run) => run.id).filter((id) => Number.isInteger(id) && id > 0));
  if (record.runs.length !== 3 || ids.size !== 3) faults.push('three runs with different run ids are not recorded');
  // The maximum, not the median: one slow run is a cancelled shard.
  if (record.runs.some((run) => !(run.slowestSeconds > 0 && run.slowestSeconds <= SLOWEST_SHARD_LIMIT_SECONDS))) {
    faults.push(`a slowest shard is over ${SLOWEST_SHARD_LIMIT_SECONDS} s`);
  }
  return faults;
}

/**
 * Measured wall-clock cost per lane, in whole minutes rounded UP, each from a
 * named run. Raise an entry only alongside a fresh measurement — never to make
 * a red gate green. Raising a measurement raises the required budget with it,
 * which is the point: a lane that got slower must be re-budgeted, not excused.
 */
const LANE_COSTS = [
  {
    job: 'test',
    // #8081: SHARD_RECORD above sets the cost. The older figure below holds
    // only when a change of the shard count has emptied the record.
    // #4070: the `run 30677442953 — 7m12s` figure this entry carried before
    // was stale — it predated the aux-suite growth this entry now tracks, and
    // being stale meant this gate never caught the drift it exists to catch.
    // Real measured cost from issue #4070's cited evidence (independently
    // re-verified against the workflow's current step order): shard 1/3 hit
    // 13m48s on run 33278340189 (successful) and was CANCELLED at ~14m51s (99%
    // of the 15-minute cap) on run 33285384930. 14 minutes is the honest
    // figure — rounded up from the higher, cancelled-run observation, since a
    // cancelled run's own timestamp is still real elapsed time even though the
    // job never finished.
    // #4070's method applied again: the 14-minute figure went stale after
    // #4207's run-tests temp-root regression suite landed — its rows spawn
    // real runner instances on the windows scoped lane (each booting the full
    // build), and windows shards 1-2 were CANCELLED at 99% of the 21-minute
    // cap on three consecutive runs (33722188315 and two reruns; ubuntu and
    // macos lanes green throughout, other PRs' windows lanes green — the
    // long pole is this lane's windows matrix alone). A cancelled run's own
    // timestamp is still real elapsed time: >=21 minutes, so 21 is the
    // honest floor and the budget moves 21 -> 32 (1.5x headroom).
    measuredMinutes: SHARD_RECORD.runs.length === 0
      ? 21
      : Math.ceil(Math.max(...SHARD_RECORD.runs.map((run) => run.slowestSeconds)) / 60),
    // Sharded seven ways as of #8081 (four as of #7299, three as of #2952), so
    // this is ONE shard's cost, not the whole unit suite. Five shards were
    // measured at 1,249 to 1,319 s (runs 52925253807, 52925295566, 52925306900).
    // Six shards, with the extra suites on shard 1, were measured twice: the
    // slowest shard took 1,267 / 1,323 / 1,341 s with a reserve of 80 (runs
    // 52997703670, 52997707918, 52997711829) and 1,184 / 1,359 / 1,353 s with a
    // reserve of 140 (runs 53005675663, 53005689067, 53005702209). These two
    // records are the history of the two misses.
    //
    // Seven shards, with the extra suites in a job of their own and a new timing
    // table: the three runs are in SHARD_RECORD above.
    //
    // Before sharding the same lane cost 15m20s and blew a 15-minute cap (#2952).
    //
    // #7299 re-measured the long pole under the three-way shape: shard 3/3 ran
    // 30m58s — 96.8% of this cap — on push run 50606904472, and the post-merge
    // push run 50719363638 was CANCELLED at the cap on a ~1.66x-slower runner
    // (the same commit the merge queue passed in 20m38s). That pole was a
    // partitioning artifact, not the suite's inherent cost: the timing table
    // priced five files 126-267s that actually ran 2.6-23.1s, and their
    // phantom weight concentrated the genuinely heavy (serial, isolated) files
    // onto one shard. #7299's refresh + fourth shard removes the cause; 21
    // stays this entry's floor until a post-change run measures the new pole,
    // and the cap is NOT raised to absorb the old one — #2952's rule (raising
    // the cap treats the symptom) and #7299's done-when (headroom by
    // rebalancing, no tests removed) both point the same way.
    //
    // The `scope: windows` matrix entries this budget used to also cover were
    // deleted by #4641 (test-conformance is the sole Windows selector), so this
    // one job-level budget now covers the ubuntu rows alone.
    evidence: 'run 33278340189 — 13m48s completed; run 33285384930 — CANCELLED at ~14m51s (#4070)',
  },
  {
    job: 'test-extra-suites',
    measuredMinutes: 8,
    // #8081: the integration, security, install and slow suites. The job took
    // 345, 465 and 400 s in the three runs of SHARD_RECORD; 465 s is the figure.
    // The cap is the cap of the shards.
    evidence: 'run 53031965070: the job took 465 s, the longest of three',
  },
  {
    job: 'coverage-gate',
    measuredMinutes: 2,
    // Downloads each shard's compacted V8 dump, renders one merged report and runs
    // both thresholds. Run 30677442953: 1m20s end to end, most of it npm ci.
    evidence: 'run 30677442953 — 1m20s',
  },
  {
    job: 'test-inert',
    measuredMinutes: 2,
    // Runs only the targeted-test step when no product code changed; observed
    // around a minute. Listed so its budget cannot be dropped to nothing.
    evidence: 'targeted-only lane, ~1m observed',
  },
  {
    job: 'smoke',
    workflowFile: 'install-smoke.yml',
    measuredMinutes: 2,
    // Worst observed wall-clock across the two most recent PUSH-triggered
    // (full-matrix, macos-latest included) runs: 65s on macos-latest, run
    // 32260569855 (2026-08-19). A second push run (31240989202, 2026-08-08)
    // measured 43-56s across its three jobs, all under this figure. PR-context
    // runs are faster (~50-62s, ubuntu only, macOS full_only row skipped) and
    // are not the binding case. Rounded up to whole minutes per this file's
    // convention.
    evidence: 'run 32260569855 — 65s, macos-latest push (full matrix)',
  },
  {
    job: 'test-conformance',
    measuredMinutes: 23,
    // #5029: the first entry this lane has had. It ran uncovered from #4591
    // until now on the comment "no LANE_COSTS entry exists yet for this
    // brand-new job — generous until a real measurement exists", and that gap
    // is what let it drift to a 34m long pole against its 45m cap and start
    // cancelling shards whose every chunk passed (#4935).
    //
    // GitHub applies ONE job-level budget across every matrix combination, so
    // this figure is the slowest ROW, windows or macos shard.
    //
    // It is windows. Sharded SIX ways as of #5029, its long pole across
    // twenty 6-shard runs of this PR was 16m38s / 15m17s / 16m25s / 16m21s /
    // 17m22s / 18m15s / 16m31s / 18m07s / 15m34s / 18m49s / 18m38s / 19m15s /
    // 16m58s / 16m23s / 15m18s / 14m27s / 18m35s / 21m43s / 15m05s (those last
    // three at 367 tier files) / 16m35s (375 files, run 42078639141), then
    // 15m27s on run 42087947326, 14m49s-18m29s across the twelve fork runs
    // SHARD_BALANCE's baselines come from (367-375 files; worst shard 2/6, run
    // 42034565931), and 13m56s-22m15s across the eleven complete fork runs of
    // 2026-11-12 listed with its measurements in the read-ci-timeout-signals
    // how-to (319-330 files): 44 six-shard runs in all. The worst, 22m15s
    // (shard 2/6, run 43248156906, 330 files), came from a slow VM: the same
    // shard and partition took 18m45s on run 43136204941, every one of its
    // five chunks ran 1.05-1.28x longer, and #5473's spawn watcher logged a
    // slowest process sample of 8.5s against 2.3s. So did the previous worst,
    // 21m43s (shard 5/6, run 40802722711, 367 files; 18m17s on run
    // 40798310354). By this file's convention both count: 22m15s rounds up to
    // 23, so this cap may not drop below 35m.
    //
    // macOS was the slowest row until #5029 sharded it too. Unsharded it ran
    // 18m13s-26m01s across six runs on this PR (repo-wide p90 26.0m over 43
    // runs, 09-30..10-04, tests/ci-timeout-budget-history.jsonl), 26m58s on
    // run 34434252144 — and 39m43s on run 37086102648, a slow runner (every
    // chunk 1.1-2.1x slower on the same 228-file tier). By this file's
    // convention that observation counts: m=40 requires 60m, over the 45m
    // cap, so the row was split three ways rather than the observation
    // excluded. First 3-shard run (37694227292): 8m42s / 7m48s / 10m09s; the
    // worst 3-shard row since is 19m54s (shard 3/3, run 42078639141), which
    // rounds up to 20, so windows still sets this entry. At that slow runner's
    // worst 2.1x it would be ~42m, which requires 63m: over the 45m cap, so a
    // 3-shard row on such a runner could force this decision again. None has
    // been observed (in the twenty 3-shard runs #6148 lists, the next worst
    // row is 16m25s, run 43136204941), and the 19m54s row may
    // already be a slow one
    // (its two single-file chunks took 1.6-1.8x their time on fork run
    // 42019488063). #5029 names only Windows, so that headroom is tracked in
    // #6148. If a macOS shard ever outruns windows, it sets this entry —
    // re-measured, never scaled.
    //
    // Why six shards and not fewer, in budget terms: measured windows long
    // poles were 34m24s and 34m14s at 3 shards (runs 36322513056, 36357457440)
    // and 30m17s at 4 (run 36349891343), requiring 53m and 47m against a 45m
    // cap. Raising the cap was ruled out by #5029 — ADR-4641 records 45m as
    // the cliff #869 and #3057 were filed about — so the split moved instead.
    // #5071 -> #5097 has since priced Windows files by Windows measurements,
    // which collapsed shard imbalance to 1.01-1.02; if this lane is ever
    // resharded downward on the strength of that, re-measure the windows long
    // pole from that run and set this entry from the slowest row, rather than
    // scaling a figure.
    //
    // This comment is the one record of these long poles (test.yml and
    // the TESTING-SUITES doc point here). Per-shard medians, p90s and the
    // shard-balance gap live with SHARD_BALANCE's measured basis in the
    // read-ci-timeout-signals how-to.
    evidence: 'run 43248156906 — windows shard 2/6 22m15s, worst of 44 6-shard runs (binding row); macOS 3-shard worst 19m54s on run 42078639141',
  },
];

function requiredBudgetMinutes(measuredMinutes, headroomFactor = HEADROOM_FACTOR) {
  return Math.ceil(measuredMinutes * headroomFactor);
}

function hasSufficientBudget(budgetMinutes, measuredMinutes, headroomFactor = HEADROOM_FACTOR) {
  return Number.isInteger(budgetMinutes)
    && budgetMinutes >= requiredBudgetMinutes(measuredMinutes, headroomFactor);
}

test('three measured runs with the current shard count are recorded (#8081)', () => {
  const rows = loadWorkflow('test.yml').jobs.test.strategy.matrix.include.filter((e) => e.scope === 'full');
  assert.deepEqual(shardRecordFaults(SHARD_RECORD, rows.length), []);
});

test('the shard record check refuses each incomplete record (#8081)', () => {
  const run = (id, slowestSeconds) => ({ id, slowestSeconds });
  const good = { shards: 7, commit: 'a'.repeat(40), runs: [run(1, 900), run(2, 1000), run(3, 1155)] };
  const faults = (change) => shardRecordFaults({ ...good, ...change }, 7).length;
  assert.equal(faults({}), 0);
  assert.equal(faults({ runs: [run(1, 900), run(2, 1000), run(3, SLOWEST_SHARD_LIMIT_SECONDS)] }), 0);
  assert.equal(faults({ runs: [run(1, 900), run(2, 1000), run(3, SLOWEST_SHARD_LIMIT_SECONDS + 1)] }), 1);
  assert.equal(faults({ runs: [run(1, 900), run(2, 1000)] }), 1);
  assert.equal(faults({ runs: [run(1, 900), run(2, 1000), run(3, 1100), run(4, 1100)] }), 1);
  assert.equal(faults({ runs: [run(1, 900), run(1, 1000), run(3, 1100)] }), 1);
  assert.equal(faults({ shards: 6 }), 1);
  assert.equal(faults({ commit: '' }), 1);
});

test('CI job timeout budgets carry headroom over measured cost (#2952)', async (t) => {
  for (const lane of LANE_COSTS) {
    await t.test(`${lane.job} is budgeted above its measured cost`, () => {
      const workflowFile = lane.workflowFile || 'test.yml';
      const workflow = loadWorkflow(workflowFile);

      assert.ok(
        workflow.jobs && Object.prototype.hasOwnProperty.call(workflow.jobs, lane.job),
        `.github/workflows/${workflowFile} declares no job \`${lane.job}\`. If it was `
        + 'renamed or removed, update LANE_COSTS in this file to match — do not '
        + 'delete the entry to make this pass.',
      );

      const budget = workflow.jobs[lane.job]['timeout-minutes'];
      const required = requiredBudgetMinutes(lane.measuredMinutes);

      assert.equal(
        typeof budget, 'number',
        `.github/workflows/${workflowFile} jobs.${lane.job} must declare timeout-minutes`,
      );
      assert.ok(
        hasSufficientBudget(budget, lane.measuredMinutes),
        `jobs.${lane.job}.timeout-minutes is ${budget}, but the lane measured `
        + `${lane.measuredMinutes}m (${lane.evidence}) and needs at least `
        + `${required} — ${HEADROOM_FACTOR}x — so suite growth does not breach `
        + 'the cap. A job that exceeds timeout-minutes is reported `cancelled` '
        + 'and reddens `Required tests`.',
      );
    });
  }

  // Boundary coverage on the predicate that decides every lane above:
  // required-1 must be rejected, required and required+1 accepted.
  await t.test('budget sufficiency is exact at the boundary', () => {
    for (const lane of LANE_COSTS) {
      const required = requiredBudgetMinutes(lane.measuredMinutes);

      assert.equal(hasSufficientBudget(required - 1, lane.measuredMinutes), false,
        `${lane.job}: a budget one minute under the requirement must be rejected`);
      assert.equal(hasSufficientBudget(required, lane.measuredMinutes), true,
        `${lane.job}: a budget exactly at the requirement must be accepted`);
      assert.equal(hasSufficientBudget(required + 1, lane.measuredMinutes), true,
        `${lane.job}: a budget over the requirement must be accepted`);
    }
  });

  await t.test('a non-integer budget is not a sufficient budget', () => {
    // `timeout-minutes: 24.5` is not something GitHub accepts; treating it as
    // sufficient would let a malformed workflow through this gate.
    assert.equal(hasSufficientBudget(24.5, 16), false);
    assert.equal(hasSufficientBudget(Number.NaN, 16), false);
    assert.equal(hasSufficientBudget(undefined, 16), false);
  });

  await t.test('requiredBudgetMinutes rounds up rather than truncating', () => {
    // 15 * 1.5 = 22.5 — truncation would hand back 22 and under-budget the lane.
    assert.equal(requiredBudgetMinutes(15, 1.5), 23);
    assert.equal(requiredBudgetMinutes(16, 1.5), 24);
    assert.equal(requiredBudgetMinutes(19, 1.5), 29);
    assert.equal(requiredBudgetMinutes(10, 1.5), 15);
  });
});

/**
 * #5029's acceptance criterion: a test that fails against the previous shard
 * layout and passes against the new one. The test-conformance LANE_COSTS entry
 * cannot be that test, because it is a measured figure and the same at any
 * shard count. This one projects the Windows rows' worst shard from the shard
 * count test.yml declares and the current tier size, at the slow-runner skew
 * #5029's triage measured from #4935's cancellation (~1.62x), and requires it
 * to stay out of the near-cap band (THRESHOLD_PCT of timeout-minutes, from
 * scripts/lib/ci-job-timing.cjs). The macOS rows are held by that LANE_COSTS
 * entry's measured long pole instead.
 *
 * Model: a shard's long pole is a fixed cost plus its share of the tier,
 * fixedSecondsPerShard + secondsPerTierFile * tierFiles / shards, fitted by
 * least squares to the slowest Windows shard's job wall-clock in the 40 runs
 * on hand since #6002 changed which files the tier holds, each at its own
 * tier size:
 *   - the 29 consecutive `next` push runs 42520239603 to 43090201759
 *     (2026-11-08 to 11-11; 3 shards, 319-330 files);
 *   - eleven fork runs of 2026-11-12, each a `next` commit from that span
 *     with #5029's changes (43136204917, 43136204941, 43136205083,
 *     43140668487, 43140668934, 43140669065, 43248156906, 43253932817,
 *     43253932847, 43253934459, 43253940560; 6 shards, 319-330 files). A
 *     twelfth, 43253938926, is left out: one of its shards never got a runner.
 * The tier size barely moves across them. The slope comes from the two shard
 * counts: 106-110 files per shard at three shards, 53-55 at six.
 *
 * These constants are a refit (2026-11-12). The first fit (2026-10-28: 584s +
 * 8.32s per file, 45 runs at 285-367 files) stopped describing the lane when
 * #6002 took the tier from 380 files to 319. The files that left were light,
 * so the lane did not get faster: the 3-shard long pole has a median of 27.0m
 * (worst 31m11s, run 42651064527) over those 29 `next` runs, against 26.8m
 * over the 11 before them, and the old constants under-predict the 29 by a
 * median of 141s (up to 375s). At 330 files they put three shards at 89.95%
 * of the cap, just under the near-cap line, for a lane that still fails the
 * LANE_COSTS rule above (31m11s rounds to 32, which needs 48m). A model in
 * tier files cannot see which files a tier holds, so the rule is: when a
 * change moves many light or heavy files at once, refit from runs after it.
 * That is why no run from before #6002 is in this fit, the first fit's 45
 * included.
 *
 * The answer depends on which runs go in. The fits compared, as the share of
 * the cap at 330 files and the 1.62x skew ("before" is the 11 `next` runs
 * 42456493417 to 42517578294 at 378-380 files and the fourteen 6-shard runs
 * at 367-375 files that SHARD_BALANCE's measured basis lists in the
 * read-ci-timeout-signals how-to):
 *
 *   runs                                     fixed  per file  3 shards  6 shards
 *   after #6002, 29 + 11 (these constants)    500s    10.28s     97.8%     63.9%
 *   before and after, all 65                  460s     9.93s     93.1%     60.4%
 *   before #6002 only, 11 + 14                404s     9.25s     85.3%     54.8%
 *   the first fit's constants                 584s     8.32s    89.95%     62.5%
 *
 * The before-only fit passes three shards at 330 files, so the verdict on the
 * three-shard layout rests on fitting the tier as it is now. Every fit admits
 * four shards or more.
 *
 * The constants model a typical runner on the current tier, and single runs
 * fall on either side: residuals run from -249s to +244s over the 29 3-shard
 * runs (median +15s) and from -223s to +270s over the eleven 6-shard runs
 * (median +17s; they project 17.8m at 330 files, and the four 330-file runs
 * took 17m13s to 22m15s). They over-predict the tier as it was before #6002,
 * by a median of 170s on its 6-shard runs. The slow-runner skew is the margin
 * for the rest, and the last test below checks it covers the worst rows on
 * record.
 */
const WINDOWS_CONFORMANCE_PROJECTION = {
  fixedSecondsPerShard: 500,
  secondsPerTierFile: 10.28,
  slowRunnerSkew: 1.62,
};

function projectedLongPoleSeconds(shards, tierFiles, model = WINDOWS_CONFORMANCE_PROJECTION) {
  return model.fixedSecondsPerShard + (model.secondsPerTierFile * tierFiles) / shards;
}

// Fraction of the cap a slow runner's long pole would use. Throws an error
// with code PROJECTION_CAP_INVALID unless the cap is a finite positive number
// (#6329): any other cap gives a share isNearCap cannot judge.
function slowRunnerCapShare(shards, tierFiles, capMinutes, model = WINDOWS_CONFORMANCE_PROJECTION) {
  if (typeof capMinutes !== 'number' || !Number.isFinite(capMinutes) || capMinutes <= 0) {
    throw Object.assign(
      new Error(`the cap must be a finite positive number of minutes, got ${String(capMinutes)}`),
      { code: 'PROJECTION_CAP_INVALID' },
    );
  }
  return (projectedLongPoleSeconds(shards, tierFiles, model) * model.slowRunnerSkew) / (capMinutes * 60);
}

test('the Windows conformance worst shard clears its cap on a slow runner (#5029)', async (t) => {
  await t.test('at the shard count test.yml declares and the current tier size', () => {
    const workflow = loadWorkflow('test.yml');
    const cap = workflow.jobs['test-conformance']['timeout-minutes'];
    assert.ok(
      typeof cap === 'number' && Number.isFinite(cap) && cap > 0,
      `test-conformance timeout-minutes must be a finite positive number, got ${String(cap)}`,
    );
    const shards = declaredWindowsConformanceShards(workflow);
    assert.ok(Number.isInteger(shards) && shards > 0, `test.yml must declare a positive shard count, got ${shards}`);
    const tierFiles = CONFORMANCE_TIER_FILES.length;
    const share = slowRunnerCapShare(shards, tierFiles, cap);
    const projected = projectedLongPoleSeconds(shards, tierFiles);

    assert.equal(
      isNearCap(share), false,
      `${shards} windows shards over ${tierFiles} tier files project a ${(projected / 60).toFixed(1)}m worst `
      + `shard; at the ${WINDOWS_CONFORMANCE_PROJECTION.slowRunnerSkew}x slow-runner skew that is `
      + `${(share * 100).toFixed(1)}% of the ${cap}m cap, inside the ${THRESHOLD_PCT * 100}% near-cap band. `
      + 'Add shards (and re-measure SHARD_BALANCE and this lane\'s LANE_COSTS entry); do not raise the cap (ADR-4641).',
    );
  });

  // Boundary coverage on the predicate above, with a unit model so the share
  // is exact: one second under the near-cap line passes, at it and one over fail.
  await t.test('the near-cap line is exact at the boundary', () => {
    const unit = { fixedSecondsPerShard: 0, secondsPerTierFile: 1, slowRunnerSkew: 1 };
    const line = THRESHOLD_PCT * 45 * 60;
    assert.equal(isNearCap(slowRunnerCapShare(1, line - 1, 45, unit)), false);
    assert.equal(isNearCap(slowRunnerCapShare(1, line, 45, unit)), true);
    assert.equal(isNearCap(slowRunnerCapShare(1, line + 1, 45, unit)), true);
  });

  // #6329: a cap that is not a finite positive number used to give a NaN (or
  // infinite, or negative) share, and isNearCap reads NaN as clear, so the
  // projection passed without a cap to compare against.
  await t.test('a cap that is not a finite positive number is refused (#6329)', () => {
    const refused = { code: 'PROJECTION_CAP_INVALID' };
    for (const cap of [undefined, null, '45', 'not-a-number', Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
      assert.throws(() => slowRunnerCapShare(6, 330, cap), refused, `cap ${String(cap)} must be refused`);
    }
    // The limit is exclusive at zero: a finite cap just above it is accepted.
    assert.equal(Number.isFinite(slowRunnerCapShare(6, 330, 1e-9)), true);
    assert.equal(Number.isFinite(slowRunnerCapShare(6, 330, 1)), true);
  });

  // The budget-limit invariant (CONTEXT.md, RULESET.TESTS.property-based-testing).
  // It rejects one class of bad fit: a zero or negative per-file slope, which
  // least squares can return on a narrow range, or a model that stopped
  // reading the tier size. A tier that gains files must cost strictly more at
  // the same shard count. (#6329 removed an "adding shards never raises the
  // share" property: it held for any non-negative constants, and its second
  // assertion followed from its first.)
  await t.test('a larger tier always raises the projected share of the cap', () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 64 }),
      fc.nat({ max: 5000 }),
      fc.integer({ min: 1, max: 5000 }),
      fc.integer({ min: 1, max: 360 }),
      (shards, tierFiles, added, cap) => {
        const before = slowRunnerCapShare(shards, tierFiles, cap);
        const after = slowRunnerCapShare(shards, tierFiles + added, cap);
        assert.ok(
          after > before,
          `${tierFiles + added} files share ${after}, not above ${tierFiles} files at ${before} (${shards} shards)`,
        );
      },
    ));
  });

  // The property above cannot tell a good fit from one that is merely monotone.
  // This can: the projection at the slow-runner skew must cover the slowest
  // Windows row observed at each layout, at that run's own tier size. A refit
  // that lands too low fails here. Add a row when a run sets a new worst.
  await t.test('the skewed projection covers the worst row on record at each layout', () => {
    const worstRows = [
      { shards: 3, tierFiles: 329, seconds: 1871, run: '42651064527 (31m11s)' },
      { shards: 6, tierFiles: 330, seconds: 1335, run: '43248156906 (22m15s, slow VM)' },
      { shards: 6, tierFiles: 367, seconds: 1303, run: '40802722711 (21m43s, slow VM)' },
    ];
    for (const row of worstRows) {
      const covered = projectedLongPoleSeconds(row.shards, row.tierFiles)
        * WINDOWS_CONFORMANCE_PROJECTION.slowRunnerSkew;
      assert.ok(
        covered >= row.seconds,
        `run ${row.run}: ${row.seconds}s at ${row.shards} shards and ${row.tierFiles} files is above the `
        + `skewed projection (${covered.toFixed(0)}s)`,
      );
    }
  });
});

test('mutation.yml mutate job timeout budgets (#4036)', async (t) => {
  await t.test('mutate job timeout-minutes is matrix-driven, not a fixed literal', () => {
    const workflow = loadWorkflow('mutation.yml');
    assert.equal(
      workflow.jobs.mutate['timeout-minutes'],
      '${{ matrix.timeoutMinutes }}',
      'mutation.yml jobs.mutate.timeout-minutes must stay matrix-driven so each covered '
      + 'module can declare its own per-shard budget via scripts/mutation-matrix.cjs — a '
      + 'fixed literal here would either under-budget a slow module or over-budget every '
      + 'fast one.',
    );
  });

  await t.test('every covered module declares a sane per-shard timeout', () => {
    for (const [name, mod] of Object.entries(COVERED)) {
      const timeoutMinutes = mod.timeoutMinutes || 15;
      assert.ok(
        Number.isInteger(timeoutMinutes) && timeoutMinutes >= 15,
        `COVERED.${name}.timeoutMinutes resolves to ${timeoutMinutes}, but must be an `
        + 'integer >= 15 (the shared default) — a module\'s override must never budget '
        + 'BELOW the shared floor every other module gets for free.',
      );
    }
  });

  await t.test('frontmatter mutate shard is budgeted above its measured cost', () => {
    // Measured: CI run 33026833181 — 713s (11m53s) under the tap runner
    // (coverageAnalysis: 'perTest'). See scripts/mutation-matrix.cjs's own
    // comment on the `frontmatter` COVERED entry for the full citation.
    const measuredMinutes = 12; // 713s rounded up
    const declared = COVERED.frontmatter.timeoutMinutes || 15;
    const required = requiredBudgetMinutes(measuredMinutes);
    assert.ok(
      hasSufficientBudget(declared, measuredMinutes),
      `COVERED.frontmatter.timeoutMinutes is ${declared}, but the shard measured `
      + `${measuredMinutes}m (run 33026833181 — 713s) and needs at least ${required} — `
      + `${HEADROOM_FACTOR}x — so this module cannot quietly regress toward its cap.`,
    );
  });
});

test('near-cap check CI_JOB_TIMEOUT_MINUTES literals match each job\'s own timeout-minutes (#4036)', async (t) => {
  const staticLanes = [
    { workflowFile: 'test.yml', jobKey: 'test', envLiteral: '32' },
    { workflowFile: 'test.yml', jobKey: 'test-extra-suites', envLiteral: '32' },
    { workflowFile: 'test.yml', jobKey: 'test-conformance', envLiteral: '45' },
    { workflowFile: 'install-smoke.yml', jobKey: 'smoke', envLiteral: '12' },
  ];

  for (const lane of staticLanes) {
    await t.test(`${lane.workflowFile} jobs.${lane.jobKey}: CI_JOB_TIMEOUT_MINUTES matches timeout-minutes`, () => {
      const workflow = loadWorkflow(lane.workflowFile);
      const declared = workflow.jobs[lane.jobKey]['timeout-minutes'];
      assert.equal(
        String(declared), lane.envLiteral,
        `.github/workflows/${lane.workflowFile} jobs.${lane.jobKey}.timeout-minutes is ${declared}, `
        + `but the near-cap check step's CI_JOB_TIMEOUT_MINUTES literal is hardcoded to '${lane.envLiteral}' `
        + '— these two must be updated together (GH Actions has no expression to read a sibling job-level '
        + 'key from within a step\'s env, so this parity test is the drift guard instead). Update BOTH the '
        + 'literal in this test AND the CI_JOB_TIMEOUT_MINUTES env value in the workflow step when the cap changes.',
      );
    });
  }

  await t.test('ci-timeout-report.cjs JOB_RULES prefixes still match each job\'s declared name: template', () => {
    const { JOB_RULES } = require('../scripts/ci-timeout-report.cjs');
    const testWorkflow = loadWorkflow('test.yml');

    const testRule = JOB_RULES.find((r) => r.workflowFile === 'test.yml' && r.jobKey === 'test');
    assert.ok(testWorkflow.jobs.test.name.startsWith('test ('),
      'test.yml jobs.test.name no longer starts with "test (" — update JOB_RULES in scripts/ci-timeout-report.cjs to match');
    assert.equal(testRule.test('test (ubuntu-latest, 24, shard 1/3)'), true);

    const extraRule = JOB_RULES.find((r) => r.workflowFile === 'test.yml' && r.jobKey === 'test-extra-suites');
    assert.equal(testWorkflow.jobs['test-extra-suites'].name, 'extra suites (ubuntu-latest, 24)',
      'test.yml jobs.test-extra-suites.name changed — update JOB_RULES to match');
    assert.equal(extraRule.test('extra suites (ubuntu-latest, 24)'), true);

    const testInertRule = JOB_RULES.find((r) => r.workflowFile === 'test.yml' && r.jobKey === 'test-inert');
    assert.equal(testWorkflow.jobs['test-inert'].name, 'test (inert CI)',
      'test.yml jobs.test-inert.name changed — update JOB_RULES to match');
    assert.equal(testInertRule.test('test (inert CI)'), true);

    const coverageGateRule = JOB_RULES.find((r) => r.workflowFile === 'test.yml' && r.jobKey === 'coverage-gate');
    assert.equal(testWorkflow.jobs['coverage-gate'].name, 'Coverage gate (merged shards)',
      'test.yml jobs.coverage-gate.name changed — update JOB_RULES to match');
    assert.equal(coverageGateRule.test('Coverage gate (merged shards)'), true);

    const testConformanceRule = JOB_RULES.find((r) => r.workflowFile === 'test.yml' && r.jobKey === 'test-conformance');
    assert.ok(testWorkflow.jobs['test-conformance'].name.startsWith('conformance test ('),
      'test.yml jobs.test-conformance.name no longer starts with "conformance test (" — update JOB_RULES to match');
    assert.equal(testConformanceRule.test('conformance test (windows-latest, 24, shard 1/3)'), true);
  });
});
