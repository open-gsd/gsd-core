'use strict';
/**
 * phase-resolution-parity.test.cjs — #2528 resolution-path parity gate
 *
 * The phase-directory matching logic historically existed in three independent
 * copies that had already diverged (different scan idioms, different ambiguity
 * handling): the shared locator (`phase-locator.cjs :: searchPhaseInDir`, used
 * by `findPhaseInternal` and the `init.*` queries), the `find-phase` command
 * scan, and the `phase-plan-index` command scan. #2043/#2232 fixed the shared
 * tokenizer, but any fix needing resolution-level context had to be applied
 * per copy — which is how this bug class kept resurfacing (#2528 is the third
 * instance).
 *
 * A FOURTH copy survived the first pass of that consolidation and was caught in
 * review: `smart-entry.cjs :: detectVerifyFailed`, which resolves the current
 * phase's directory to decide whether its verification failed. It is the worst
 * of the four to get wrong — an unresolved directory reports "not failed",
 * which is indistinguishable from a healthy phase, so the bug is silent by
 * construction. Its absence from this gate is exactly why it was missed.
 *
 * The selection now delegates to one owner (`phase-id.cjs :: matchPhaseDirs`).
 * This gate is the durable guard the #2528 triage asked for: for every corpus
 * scenario, the four resolution paths MUST agree on the same directory for
 * the same bare input — found, not-found, and ambiguous alike. It fails the
 * moment any path re-implements selection and drifts.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

const { findPhaseInternal, resolvePhase } = require('../gsd-core/bin/lib/phase-locator.cjs');
const { detectSignals } = require('../gsd-core/bin/lib/smart-entry.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { listAs, failListing } = require('./helpers/listing-mock.cjs');
const { resolvePhaseDirByToken } = require('../gsd-core/bin/lib/gate-phase-context.cjs');

// Path 4 has no JSON resolution surface to read: `detectVerifyFailed` resolves a
// directory and then reports a boolean about its contents. So selection is
// observed indirectly — plant the failing verification artifact in exactly one
// directory and see whether the signal fires. `verify_failed === true` means
// that directory is the one smart-entry chose; `false` means it chose another
// or resolved nothing.
const FAILED_SUMMARY = '# Summary\n\nSTATUS: failed\n';
const PASSED_SUMMARY = '# Summary\n\nSTATUS: passed\n';

function writeState(tmpDir, currentPhase) {
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'STATE.md'),
    `---\nstatus: executing\ntotal_phases: 99\ncurrent_phase: ${currentPhase}\n---\n\n# State\n\n**Status:** executing\n`,
  );
}

function smartEntrySeesFailureIn(tmpDir, dirs, failingDirs) {
  for (const d of dirs) {
    // Every directory always gets a summary — a passing one where the failure
    // is not planted. Deleting instead would let "resolved a dir with no
    // artifact" pass for the same reason as "resolved the right dir".
    const summary = path.join(tmpDir, '.planning', 'phases', d, 'SUMMARY.md');
    fs.writeFileSync(summary, failingDirs.includes(d) ? FAILED_SUMMARY : PASSED_SUMMARY);
  }
  return detectSignals(stubProjectContext(tmpDir)).verify_failed;
}

// Each scenario: phase dirs on disk, the user's bare input, and the expected
// resolution ('10-24-7-autonomy' → that dir; null → not found; 'AMBIGUOUS' →
// every path must surface the ambiguity instead of silently picking one).
const SCENARIOS = [
  {
    name: '#2528 tokenizer fix: 2-digit slug word + 1-digit word ("24/7 Autonomy")',
    dirs: ['10-24-7-autonomy', '11-other'],
    query: '10',
    expect: '10-24-7-autonomy',
  },
  {
    name: '#2528 bare-integer fallback: 2-digit slug run with non-digit tail ("80/20 Cleanup")',
    dirs: ['05-80-20-cleanup', '11-other'],
    query: '5',
    expect: '05-80-20-cleanup',
  },
  {
    name: '#2528 bare-integer fallback: "12-Factor Refactor"',
    dirs: ['30-12-factor-refactor'],
    query: '30',
    expect: '30-12-factor-refactor',
  },
  {
    name: '#2528 prefixed fallback preserves phase number and phase name boundaries',
    dirs: ['MEM-05-80-20-cleanup'],
    query: '5',
    expect: 'MEM-05-80-20-cleanup',
    expectPhaseNumber: 'MEM-05',
    expectPhaseName: '80-20-cleanup',
  },
  {
    name: '#2232 regression stays green: year-leading slug',
    dirs: ['14-2026-photos-performance'],
    query: '14',
    expect: '14-2026-photos-performance',
  },
  {
    name: '#2043 regression stays green: 1-digit slug word',
    dirs: ['46-6-rs-pipeline-orchestrator'],
    query: '46',
    expect: '46-6-rs-pipeline-orchestrator',
  },
  {
    name: 'genuine sub-phase is still resolvable by its full id',
    dirs: ['10-24-setup'],
    query: '10-24',
    expect: '10-24-setup',
  },
  {
    // #2528 re-review: the regression pin. A genuine sub-phase whose slug starts
    // with a bare digit ("7-Zip Integration") is string-identical to a phase
    // named "24/7 Autonomy", and must stay resolvable by its OWN id on every
    // path — the property an earlier tokenizer-side rewind silently broke.
    name: 'a sub-phase with a digit-leading slug resolves by its full id',
    dirs: ['10-24-7-zip'],
    query: '10-24',
    expect: '10-24-7-zip',
  },
  {
    // The fallback is strictly second: a directory that carries the number in
    // its token wins outright, and the digit-leading NAME is not a rival
    // candidate for it. (Fallback-vs-fallback collisions DO go ambiguous — see
    // the next scenario.)
    name: 'a primary token match is never shadowed by a digit-leading phase name',
    dirs: ['10-24-7-autonomy', '10-second'],
    query: '10',
    expect: '10-second',
  },
  {
    name: 'fallback collisions are ambiguous, never a silent first match',
    dirs: ['05-80-20-a', '05-90-till-late'],
    query: '5',
    expect: 'AMBIGUOUS',
  },
  {
    name: 'a missing phase stays not-found on every path',
    dirs: ['10-24-7-autonomy'],
    query: '99',
    expect: null,
  },
];

describe('#2528 resolution-path parity — locator / find-phase / phase-plan-index / smart-entry', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
    tmpDir = null;
  });

  for (const { name, dirs, query, expect, expectPhaseNumber, expectPhaseName } of SCENARIOS) {
    test(name, () => {
      const phasesDir = path.join(tmpDir, '.planning', 'phases');
      for (const d of dirs) {
        const dir = path.join(phasesDir, d);
        fs.mkdirSync(dir, { recursive: true });
        // One canonical plan per dir so a resolved phase-plan-index proves it
        // actually read the directory (plans: [] was the reported symptom).
        const leadingDigits = d.match(/^\d+/);
        const padded = leadingDigits ? leadingDigits[0] : '01';
        fs.writeFileSync(path.join(dir, `${padded}-01-PLAN.md`), '---\nwave: 1\n---\n');
      }

      // ── Path 1: the shared locator (ADR-7241: resolvePhase owns the record;
      // findPhaseInternal is its directory projection, null unless one resolves) ─
      const record = resolvePhase(stubProjectContext(tmpDir), query);
      const located = findPhaseInternal(stubProjectContext(tmpDir), query);
      const locatorDir = record.status === 'directory' ? path.basename(record.phase.directory) : null;
      const locatorAmbiguous = record.status === 'ambiguous';
      const locatorCandidates = record.candidates;
      assert.deepStrictEqual(located, record.status === 'directory' ? record.phase : null,
        'findPhaseInternal is the record\'s directory projection');

      // ── Path 2: find-phase ────────────────────────────────────────────────
      const findRes = runGsdTools(`find-phase ${query}`, tmpDir);
      assert.ok(findRes.success, `find-phase failed: ${findRes.error}`);
      const findOut = JSON.parse(findRes.output);
      const findDir = findOut.found ? path.basename(findOut.directory) : null;
      const findAmbiguous = Boolean(findOut.ambiguous_matches);

      // ── Path 3: phase-plan-index ──────────────────────────────────────────
      const idxRes = runGsdTools(`phase-plan-index ${query}`, tmpDir);
      assert.ok(idxRes.success, `phase-plan-index failed: ${idxRes.error}`);
      const idxOut = JSON.parse(idxRes.output);
      const idxAmbiguous = Boolean(idxOut.ambiguous_matches);
      const idxResolved = !idxOut.error && idxOut.plans.length > 0;

      // ── Path 4: smart-entry (detectSignals → detectVerifyFailed) ──────────
      // Not a resolution API — it answers "did the current phase fail
      // verification". But it resolves the same directory from the same bare
      // input, and a miss here is SILENT: an unresolved phase reports
      // "not failed", which is byte-identical to a healthy phase. That is why
      // it belongs in this gate and not merely in its own unit test.
      writeState(tmpDir, query);

      if (expect === 'AMBIGUOUS') {
        assert.ok(locatorAmbiguous, 'locator must surface ambiguity');
        assert.ok(findAmbiguous, 'find-phase must surface ambiguity');
        assert.ok(idxAmbiguous, 'phase-plan-index must surface ambiguity');
        assert.deepStrictEqual(
          [...locatorCandidates].sort(),
          [...(findOut.ambiguous_matches || [])].sort(),
          'locator and find-phase must list the same candidates',
        );
        assert.deepStrictEqual(
          [...(findOut.ambiguous_matches || [])].sort(),
          [...(idxOut.ambiguous_matches || [])].sort(),
          'find-phase and phase-plan-index must list the same candidates',
        );
        // Path 4 deliberately does NOT fail loud on ambiguity: it is a routing
        // signal with no way to ask the user, so it keeps the first candidate
        // in the already-sorted list, exactly as its prior `.find()` did. What
        // parity still requires is that it picks from the SAME candidate set —
        // so a failure in any ambiguous candidate must be reachable, and a
        // failure outside the set must not be.
        const candidates = [...locatorCandidates].map((c) => path.basename(c));
        assert.ok(
          smartEntrySeesFailureIn(tmpDir, dirs, candidates),
          'smart-entry must resolve into the ambiguous candidate set',
        );
        const outsiders = dirs.filter((d) => !candidates.includes(d));
        if (outsiders.length > 0) {
          assert.ok(
            !smartEntrySeesFailureIn(tmpDir, dirs, outsiders),
            'smart-entry must not resolve to a directory outside the candidate set',
          );
        }
      } else if (expect === null) {
        assert.strictEqual(locatorDir, null, 'locator must report not-found');
        assert.strictEqual(findDir, null, 'find-phase must report not-found');
        assert.strictEqual(idxOut.error, 'Phase not found', 'phase-plan-index must report not-found');
        assert.ok(
          !smartEntrySeesFailureIn(tmpDir, dirs, dirs),
          'smart-entry must report not-found too — a failing artifact in every '
          + 'directory must still not be attributed to an unresolvable phase',
        );
      } else {
        assert.strictEqual(locatorDir, expect, 'locator resolved the wrong dir');
        if (expectPhaseNumber) {
          assert.strictEqual(located.phase_number, expectPhaseNumber);
          assert.strictEqual(located.phase_name, expectPhaseName);
        }
        assert.strictEqual(findDir, expect, 'find-phase resolved the wrong dir');
        assert.ok(
          idxResolved,
          `phase-plan-index must resolve and index plans, got: ${idxRes.output}`,
        );
        assert.ok(
          smartEntrySeesFailureIn(tmpDir, dirs, [expect]),
          `smart-entry resolved a different dir — it did not see the failure planted in ${expect}`,
        );
        for (const other of dirs.filter((d) => d !== expect)) {
          assert.ok(
            !smartEntrySeesFailureIn(tmpDir, dirs, [other]),
            `smart-entry resolved ${other} instead of ${expect}`,
          );
        }
      }
    });
  }
});

// ─── ADR-7241 command parity (#7253) ─────────────────────────────────────────
/**
 * One reference, one answer: findPhaseInternal, `find-phase` and every init phase verb name the same directory across
 * the active phases and both archive layouts, or all name none. The scenarios above hold directories in `phases/` only,
 * so the archives, where find-phase used to keep its own walk, had no parity row.
 *
 * `init`, when set, is where an init verb differs by design: ADR-7241 rule 5 reads an archived phase the current
 * ROADMAP lists as not yet created, and only the init verbs apply it (#4801).
 */
const INIT_PHASE_VERBS = ['plan-phase', 'execute-phase', 'verify-work', 'phase-op', 'code-review', 'review', 'discuss-phase-assumptions'];
const V10 = '.planning/milestones/v1.0-phases';
const V11 = '.planning/milestones/v1.1-phases';
const WS = '.planning/milestones/ws-feat-2026-01-01/phases';
const COMMAND_SCENARIOS = [
  { name: 'an active phase wins over an archived one', dirs: ['.planning/phases/03-live', `${V10}/03-old`], query: '3', directory: '.planning/phases/03-live' },
  { name: 'a phase one flat archive holds', dirs: [`${V10}/03-old`], query: '3', directory: `${V10}/03-old` },
  { name: 'a phase only a workstream archive holds', dirs: [`${WS}/03-side`], query: '3', directory: `${WS}/03-side` },
  { name: 'a phase a suffixed-version archive holds', dirs: ['.planning/milestones/v1.0-rc1-phases/03-trial'], query: '3', directory: '.planning/milestones/v1.0-rc1-phases/03-trial' },
  { name: 'a number two flat archives hold', dirs: [`${V10}/03-old`, `${V11}/03-new`], query: '3', ambiguous: [`${V10}/03-old`, `${V11}/03-new`] },
  { name: 'a number a flat and a workstream archive hold', dirs: [`${V10}/03-old`, `${WS}/03-side`], query: '3', ambiguous: [`${V10}/03-old`, `${WS}/03-side`] },
  { name: 'two directories of one archive', dirs: [`${V10}/03-a`, `${V10}/03-b`], query: '3', ambiguous: [`${V10}/03-a`, `${V10}/03-b`] },
  { name: 'two active directories', dirs: ['.planning/phases/03-a', '.planning/phases/03-b'], query: '3', ambiguous: ['03-a', '03-b'] },
  { name: "another project's code never falls back to the bare number", dirs: ['.planning/phases/03-live'], config: { project_code: 'PROJ' }, query: 'OTHER-03' },
  { name: "another project's code in an archive never falls back either", dirs: [`${V10}/03-old`], config: { project_code: 'PROJ' }, query: 'OTHER-03' },
  { name: "the project's own code resolves", dirs: ['.planning/phases/PROJ-03-live'], config: { project_code: 'PROJ' }, query: 'PROJ-03', directory: '.planning/phases/PROJ-03-live' },
  { name: 'a phase nothing holds', dirs: ['.planning/phases/04-other'], query: '3' },
  { name: 'an archived phase the current ROADMAP lists', dirs: [`${V10}/03-old`], roadmap: '# Roadmap\n\n### Phase 3: Again\n\n**Goal:** g\n', query: '3', directory: `${V10}/03-old`, init: null },
];

describe('ADR-7241 command parity: findPhaseInternal, find-phase and the init phase verbs', () => {
  for (const { name, dirs, config, roadmap, query, directory = null, ambiguous, init = directory } of COMMAND_SCENARIOS) {
    test(name, (t) => {
      const tmpDir = createTempProject();
      t.after(() => cleanup(tmpDir));
      for (const rel of dirs) fs.mkdirSync(path.join(tmpDir, ...rel.split('/')), { recursive: true });
      if (config) fs.writeFileSync(path.join(tmpDir, '.planning', 'config.json'), JSON.stringify(config));
      if (roadmap) fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
      const json = (argv) => {
        const r = runGsdTools(argv, tmpDir);
        assert.ok(r.success, `${argv.join(' ')}: ${r.error}`);
        return JSON.parse(r.output);
      };
      const sorted = (list) => (list === undefined ? undefined : [...list].sort());

      assert.equal(findPhaseInternal(stubProjectContext(tmpDir), query)?.directory ?? null, directory, 'findPhaseInternal');
      const found = json(['find-phase', query]);
      assert.equal(found.directory, directory, 'find-phase');
      assert.equal(found.found, directory !== null, 'find-phase found means a directory exists');
      assert.deepEqual(sorted(found.ambiguous_matches), sorted(ambiguous), 'find-phase candidates');
      for (const verb of INIT_PHASE_VERBS) {
        const payload = json(['init', verb, query]);
        // The init verbs answer an absolute path (#2376); the project root is resolved, so compare from .planning/ on.
        const phaseDir = payload.phase_dir === null ? null : payload.phase_dir.replace(/\\/g, '/').replace(/^.*\/(?=\.planning\/)/, '');
        assert.equal(phaseDir, init, `init ${verb}`);
        assert.deepEqual(sorted(payload.ambiguous_matches), sorted(ambiguous), `init ${verb} candidates`);
      }
    });
  }
});

// ─── #2528 consumer parity ───────────────────────────────────────────────────
/**
 * The four paths above are the resolution APIs. Review found eight further call
 * sites that had each re-implemented the same "resolve a phase directory from a
 * bare number" step by hand — `dirs.find/some(d => phaseTokenMatches(d, n))` —
 * and so reproduced the #2528 symptom in full even after the owner existed.
 *
 * They are covered here rather than in their own files because the failure this
 * gate exists to catch is not "command X is broken" but "a consumer stopped
 * agreeing with the owner". Splitting them up is how the first four drifted.
 *
 * Every path is observed through the surface a user actually sees, never
 * through the matcher:
 *
 *   1. `phases list --phase N`     → `error: 'Phase not found'` vs listed files
 *   2. `phase next-decimal N`      → `found`
 *   3. `phase remove N --force`    → `directory_deleted`
 *   4. `verify schema-drift N`     → `Phase directory not found` message
 *   5. `validate health`  (W021)   → milestone-complete-vs-roadmap consistency
 *   6. `init manager`              → the overview table's `disk_status`
 *   7. `milestone complete vX`     → the unstarted-phase completion guard
 *   8. `roadmap analyze`           → per-phase `disk_status`
 *
 * Paths 1-4 take the phase as a query. Paths 5-8 never see one: they walk the
 * ROADMAP and ask the disk about each phase in turn, so their "query" is the
 * roadmap heading and their answer is whether the phase looks started.
 */

const CONSUMER_SCENARIOS = [
  {
    name: '#2528 bare-integer fallback ("80/20 Cleanup")',
    dirs: ['05-80-20-cleanup', '11-other'],
    query: '5',
    resolvesTo: '05-80-20-cleanup',
  },
  {
    name: '#2528 tokenizer fix ("24/7 Autonomy")',
    dirs: ['10-24-7-autonomy', '11-other'],
    query: '10',
    resolvesTo: '10-24-7-autonomy',
  },
  {
    name: '#2528 bare-integer fallback ("12-Factor Refactor")',
    dirs: ['30-12-factor-refactor'],
    query: '30',
    resolvesTo: '30-12-factor-refactor',
  },
  {
    // Control. Without it every assertion below could be satisfied by a
    // consumer that resolves unconditionally.
    name: 'a phase with no directory stays unresolved on every consumer',
    dirs: ['11-other'],
    query: '99',
    resolvesTo: null,
  },
];

/**
 * #2528 re-review: the AMBIGUOUS row the rows above cannot express.
 *
 * Every scenario in CONSUMER_SCENARIOS is binary — a query either resolves to
 * one directory or to none — so a query that resolves to TWO fell through the
 * gate entirely. That gap is what let the destructive path regress unseen:
 * `phase remove` took `matches[0]` while every guarded sibling refuses, turning
 * "resolve nothing, delete nothing" at base into "delete one of two candidates,
 * and renumber every phase after it".
 *
 * This is a fallback ambiguity specifically: neither directory's TOKEN is `05`
 * (`05-80-20-a` tokenizes to `05-80-20`), so both are reached only by the
 * bare-integer fallback this PR adds — i.e. the ambiguity is one this PR
 * created, which is why the PR owes it a guard.
 */
const AMBIGUOUS_SCENARIO = {
  dirs: ['05-80-20-a', '05-90-till-late'],
  query: '5',
};

/**
 * #2528 re-review: sub-phase-shaped directories, pinned in BOTH directions.
 *
 * `05-01-auth` is a genuine deep-decomposition directory for phase 5.1, and it
 * has the same `NN-NN-<slug>` shape as `30-12-factor-refactor` (phase 30 named
 * "12-Factor Refactor"). No rule over directory names alone separates them —
 * "is the second segment a valid decimal sub-phase" accepts `5.1` and `30.12`
 * equally — so the bare-integer fallback necessarily reaches both, and a bare
 * `5` now resolves a lone `05-01-auth` where base found nothing.
 *
 * Both halves are pinned here because the docblock's claim about scope is only
 * true of the QUERY side, and nothing previously observed the directory side:
 *   - one such directory  → resolves, and the display number is the leading run
 *   - two such directories → ambiguous, and the destructive path deletes nothing
 */
const SUBPHASE_DIRS = ['05-01-auth', '05-02-api'];

describe('#2528 consumer parity — the eight sites migrated to matchPhaseDirs', () => {
  const projects = [];

  afterEach(() => {
    for (const dir of projects.splice(0)) cleanup(dir);
  });

  // Each mutating path needs its own project: `phase remove` deletes and
  // renumbers, `milestone complete` archives the whole phases tree.
  function project(dirs, roadmapPhase, status = 'executing') {
    const tmpDir = createTempProject();
    projects.push(tmpDir);
    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    for (const d of dirs) {
      const dir = path.join(phasesDir, d);
      fs.mkdirSync(dir, { recursive: true });
      const padded = (d.match(/^\d+/) || ['01'])[0];
      fs.writeFileSync(path.join(dir, `${padded}-01-PLAN.md`), '---\nwave: 1\n---\n');
    }
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n## Phase ${roadmapPhase}: Target\n`,
    );
    // `milestone:` is load-bearing: milestone-complete only runs its
    // unstarted-phase guard when STATE names the version being completed.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `---\nstatus: ${status}\nmilestone: v1.0\ntotal_phases: 99\ncurrent_phase: ${roadmapPhase}\n---\n\n# State\n\n**Status:** ${status}\n`,
    );
    return tmpDir;
  }

  function json(cmd, cwd) {
    const res = runGsdTools(cmd, cwd);
    assert.ok(res.success, `${cmd} failed: ${res.error}`);
    return JSON.parse(res.output);
  }

  for (const { name, dirs, query, resolvesTo } of CONSUMER_SCENARIOS) {
    const resolves = resolvesTo !== null;

    test(`${name} — query-driven consumers`, () => {
      const tmpDir = project(dirs, query);

      // 1. phases list
      const listed = json(`phases list --phase ${query} --type plans`, tmpDir);
      if (resolves) {
        assert.ok(!listed.error, `phases list: ${listed.error}`);
        assert.deepStrictEqual(
          listed.files,
          [`${resolvesTo.match(/^\d+/)[0]}-01-PLAN.md`],
          'phases list resolved a different directory',
        );
      } else {
        assert.strictEqual(listed.error, 'Phase not found');
      }

      // 2. phase next-decimal — `found` is the base-phase existence check
      assert.strictEqual(
        json(`phase next-decimal ${query}`, tmpDir).found,
        resolves,
        'next-decimal disagreed on whether the base phase exists',
      );

      // 3. verify schema-drift — an unresolvable phase is "could not look" (#5170): the same JSON
      // message, but exit UNAVAILABLE (69) instead of a clean exit 0.
      const driftRun = runGsdTools(`verify schema-drift ${query}`, tmpDir);
      assert.strictEqual(
        driftRun.exitCode,
        resolves ? 0 : 69,
        `schema-drift exit status disagreed on whether the phase resolves: ${driftRun.error}`,
      );
      const drift = JSON.parse(driftRun.output);
      assert.strictEqual(
        drift.message === `Phase directory not found: ${query}`,
        !resolves,
        `schema-drift disagreed: ${drift.message}`,
      );

      // 4. phase remove — mutating, so it runs last and on its own project
      const removeProject = project(dirs, query);
      assert.strictEqual(
        json(`phase remove ${query} --force`, removeProject).directory_deleted,
        resolvesTo,
        'phase remove deleted the wrong directory (or none)',
      );
    });

    test(`${name} — roadmap-driven consumers`, () => {
      // 5. validate health, W026 (Phase 11, #3309 — split off the
      //    pre-migration 'W021' site for this exact subject; the OTHER W021
      //    subject, phase_id_convention mismatch, kept its code): STATE must
      //    claim the milestone is done for the roadmap-vs-disk consistency
      //    check to run at all.
      const health = json('validate health', project(dirs, query, 'milestone complete'));
      const w026 = health.warnings.filter((w) => w.code === 'W026');
      assert.strictEqual(
        w026.length > 0,
        !resolves,
        `W026 disagreed on whether Phase ${query} is started: ${JSON.stringify(w026)}`,
      );

      const tmpDir = project(dirs, query);

      // 6. init manager overview table
      const manager = json('init manager', tmpDir);
      const managed = manager.phases.find((p) => p.number === query);
      assert.ok(managed, `init manager did not list Phase ${query}`);
      assert.strictEqual(
        managed.disk_status === 'no_directory',
        !resolves,
        'init manager disagreed on disk_status',
      );

      // 7. roadmap analyze
      const analyzed = json('roadmap analyze', tmpDir).phases.find((p) => p.number === query);
      assert.ok(analyzed, `roadmap analyze did not list Phase ${query}`);
      assert.strictEqual(
        analyzed.disk_status === 'no_directory',
        !resolves,
        'roadmap analyze disagreed on disk_status',
      );
      assert.strictEqual(
        analyzed.disk_status,
        managed.disk_status,
        'roadmap analyze and init manager disagreed with each other',
      );

      // 8. milestone complete — mutating, own project. The guard blocks
      //    completion while any roadmap phase has no directory.
      const completion = runGsdTools('milestone complete v1.0 --confirm', project(dirs, query));
      assert.strictEqual(
        completion.success,
        resolves,
        `milestone-complete guard disagreed: ${completion.error || completion.output}`,
      );
      if (!resolves) {
        assert.match(completion.error, /Cannot mark milestone complete/);
      }
    });
  }

  test('two directories claiming one bare phase number — the destructive path deletes neither', () => {
    const { dirs, query } = AMBIGUOUS_SCENARIO;
    const tmpDir = project(dirs, query);
    const phasesDir = path.join(tmpDir, '.planning', 'phases');

    const removed = json(`phase remove ${query} --force`, tmpDir);

    assert.strictEqual(removed.directory_deleted, null, 'phase remove chose a directory');
    assert.deepStrictEqual(
      removed.ambiguous_matches,
      dirs,
      'phase remove did not surface both candidates',
    );
    assert.match(removed.error, /ambiguous/i);

    // The load-bearing assertion: the refusal is about the FILESYSTEM, not the
    // report. A `directory_deleted: null` printed after an `rmSync` would pass
    // every check above.
    assert.deepStrictEqual(
      fs.readdirSync(phasesDir).sort(),
      [...dirs].sort(),
      'phase remove deleted a directory it reported refusing to choose',
    );
    assert.deepStrictEqual(removed.renamed_directories, [], 'phase remove renumbered anyway');
  });

  test('a lone sub-phase-shaped directory resolves, and its two-directory twin does not', () => {
    const [first, second] = SUBPHASE_DIRS;

    // One directory: the fallback reaches it, and the displayed number is the
    // leading digit run — NOT the mis-absorbed `05-01` token.
    const lone = findPhaseInternal(stubProjectContext(project([first], '5')), '5');
    assert.ok(lone && lone.found, 'a lone sub-phase-shaped directory did not resolve');
    assert.strictEqual(lone.phase_number, '05');
    assert.strictEqual(lone.phase_name, '01-auth');
    assert.strictEqual(path.basename(lone.directory), first);

    // Two directories: the same shape is now ambiguous, and the destructive
    // path must delete neither — this is the case the reviewer measured as
    // "deletes 05-01-auth and renumbers 06-next → 05-next".
    const tmpDir = project(SUBPHASE_DIRS, '5');
    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    const removed = json('phase remove 5 --force', tmpDir);
    assert.strictEqual(removed.directory_deleted, null);
    assert.deepStrictEqual(removed.ambiguous_matches, [first, second]);
    assert.deepStrictEqual(fs.readdirSync(phasesDir).sort(), [...SUBPHASE_DIRS].sort());
  });

  test('validate health pairs a digit-leading directory with its roadmap phase (W006/W007)', () => {
    // #2528 re-review, the ninth site. W006/W007 resolve roadmap↔disk by
    // intersecting token SETS, which is a dir→token labelling rather than the
    // query→dir selection matchPhaseDirs owns — so the canonical fixture used
    // to emit BOTH halves of the contradiction at once: "Phase 5 … no directory
    // on disk" and "Phase 05-80-20 exists on disk but not in ROADMAP.md".
    const codes = (dirs, roadmapPhase) => json('validate health', project(dirs, roadmapPhase))
      .warnings.filter((w) => w.code === 'W006' || w.code === 'W007')
      .map((w) => w.code)
      .sort();

    assert.deepStrictEqual(
      codes(['05-80-20-cleanup'], '5'),
      [],
      'validate health still reports phase 5 as both missing and orphaned',
    );

    // Controls, so the assertion above cannot be satisfied by a check that
    // stopped reporting anything: a roadmap phase with no directory at all must
    // still raise W006, and a directory no roadmap phase resolves to must still
    // raise W007.
    assert.deepStrictEqual(codes(['07-orphan'], '5'), ['W006', 'W007']);
  });

  test('phase remove counts the surviving phases by identity, not by re-matching the query', () => {
    // #2640 (landed on `next` while this branch was open) resyncs STATE.md's
    // phase count after a removal by filtering `subdirs` for the directory that
    // was deleted. Re-deriving that directory from the QUERY is a tenth site of
    // the #2528 defect: the bare-integer fallback resolves `05-80-20-cleanup`
    // for query `5`, but `phaseTokenMatches` (whose token is the mis-absorbed
    // `05-80-20`) does not — so the just-deleted directory is counted as still
    // present and the written total is one too high. `targetDir` is already the
    // directory that was removed, so identity answers the question exactly.
    const total = (dirs, query) => {
      const tmpDir = project(dirs, query);
      json(`phase remove ${query} --force`, tmpDir);
      const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
      const m = state.match(/^Total Phases:\s*(\d+)/m);
      assert.ok(m, 'phase remove did not resync a phase count into STATE.md');
      return Number(m[1]);
    };

    assert.strictEqual(total(['05-80-20-cleanup', '11-other'], '5'), 1);

    // Control: on a directory the tokenizer reads correctly, identity and token
    // re-derivation agree — so the assertion above is about the digit-leading
    // shape, not about the counting rule changing for everything.
    assert.strictEqual(total(['05-cleanup', '11-other'], '5'), 1);
  });
});

// Characterization of the single-phase lookups: each caller's order and failure policy.
describe('#7254 each lookup keeps its own order and failure policy', () => {
  // `files` maps a path under .planning/ to its content; a trailing slash makes a directory.
  function planningProject(t, files) {
    const root = createTempProject('gsd-7254-');
    t.after(() => cleanup(root));
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(root, '.planning', rel);
      if (rel.endsWith('/')) {
        fs.mkdirSync(full, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, body);
      }
    }
    return root;
  }

  const phasesOf = (root) => path.join(root, '.planning', 'phases');

  function runJson(args, root) {
    const result = runGsdTools(args, root);
    assert.ok(result.success, `gsd-tools ${args.join(' ')} failed: ${result.error}`);
    return JSON.parse(result.output);
  }

  function runRefused(args, root) {
    const result = runGsdTools(['--json-errors', ...args], root);
    assert.strictEqual(result.success, false, `gsd-tools ${args.join(' ')} must fail`);
    return JSON.parse(result.error);
  }

  // Phase order puts 20 before 100; a plain name sort does the reverse.
  const UNEVEN = ['05-80-100', '05-80-20'];
  // These two compare equal in phase order, so the listed order survives.
  const TIED = ['05-90-till-late', '05-80-20-a'];
  const ROADMAP_FIVE = ['# Roadmap', '', '### Phase 5: Five', ''].join('\n');

  function twoDirs(t, names) {
    const root = planningProject(t, {
      'ROADMAP.md': ROADMAP_FIVE,
      [`phases/${names[0]}/`]: '',
      [`phases/${names[1]}/`]: '',
    });
    listAs(t, phasesOf(root), names);
    return root;
  }

  for (const [label, listed, expected] of [
    ['phase order', UNEVEN, ['05-80-20', '05-80-100']],
    ['listed order on a tie', TIED, ['05-90-till-late', '05-80-20-a']],
  ]) {
    test(`phase-plan-index lists its candidates in phase order (${label})`, (t) => {
      const out = runJson(['phase-plan-index', '5'], twoDirs(t, listed));
      assert.deepStrictEqual(out.ambiguous_matches, expected);
      assert.deepStrictEqual(out.plans, []);
    });

    test(`phases list --phase keeps its first match (${label})`, (t) => {
      const out = runJson(['phases', 'list', '--phase', '5'], twoDirs(t, listed));
      assert.deepStrictEqual(out.directories, [expected[0]]);
      assert.strictEqual(out.count, 1);
    });

    test(`phase remove refuses an ambiguous number and deletes nothing (${label})`, (t) => {
      const root = twoDirs(t, listed);
      const out = runJson(['phase', 'remove', '5'], root);
      assert.strictEqual(out.removed, null);
      assert.strictEqual(out.directory_deleted, null);
      assert.deepStrictEqual(out.ambiguous_matches, expected);
      for (const name of listed) assert.ok(fs.existsSync(path.join(phasesOf(root), name)), name);
    });
  }

  test('phases list --phase keeps its first match (archive only)', (t) => {
    const root = planningProject(t, { 'phases/01-other/': '', 'milestones/v1.0-phases/05-old/': '' });
    const out = runJson(['phases', 'list', '--phase', '5', '--include-archived'], root);
    assert.deepStrictEqual(out.directories, ['05-old [v1.0]']);
  });

  test('phases list --phase keeps its first match (unreadable: not found)', (t) => {
    const root = planningProject(t, { 'phases/05-a/': '' });
    failListing(t, phasesOf(root), 'EACCES');
    const out = runJson(['phases', 'list', '--phase', '5'], root);
    assert.strictEqual(out.error, 'Phase not found');
    assert.strictEqual(out.phase_dir, null);
    assert.strictEqual(out.count, 0);
  });

  test('phases list --phase keeps its first match (unreadable: archive labels alone)', (t) => {
    const root = planningProject(t, { 'phases/05-a/': '', 'milestones/v1.0-phases/05-old/': '' });
    failListing(t, phasesOf(root), 'EACCES');
    const out = runJson(['phases', 'list', '--phase', '5', '--include-archived'], root);
    assert.deepStrictEqual(out.directories, ['05-old [v1.0]']);
  });

  function bracketRemoval(t, sibling) {
    return planningProject(t, {
      'config.json': JSON.stringify({ project_code: 'CK', phase_id_convention: 'bracket' }),
      'STATE.md': ['---', 'milestone: v2.0', '---', '', '# State', '', '**Status:** Planning', ''].join('\n'),
      'ROADMAP.md': [
        '# Roadmap', '', '## [CK.02] v2.0 — Current', '',
        '- [ ] [CK.02] 01: One', '- [ ] [CK.02] 02: Two', '',
        '### [CK.02] 01: One', '**Goal:** keep', '',
        '### [CK.02] 02: Two', '**Goal:** remove', '',
      ].join('\n'),
      'phases/CK.02-01-one/': '',
      'phases/CK.02-02-two/': '',
      [`phases/${sibling}/`]: '',
    });
  }

  test('phase remove deletes the current milestone\'s directory and keeps an older milestone\'s', (t) => {
    const root = bracketRemoval(t, 'CK.01-02-old');
    const out = runJson(['phase', 'remove', '2'], root);
    assert.strictEqual(out.directory_deleted, 'CK.02-02-two');
    assert.deepStrictEqual(fs.readdirSync(phasesOf(root)).sort(), ['CK.01-02-old', 'CK.02-01-one']);
  });

  test('phase remove refuses when a legacy-spelled directory shares the number, and deletes nothing', (t) => {
    const root = bracketRemoval(t, '02-legacy');
    assert.strictEqual(runRefused(['phase', 'remove', '2'], root).ok, false);
    assert.deepStrictEqual(
      fs.readdirSync(phasesOf(root)).sort(),
      ['02-legacy', 'CK.02-01-one', 'CK.02-02-two'],
    );
  });

  test('phase next-decimal reports whether the base exists', (t) => {
    const root = planningProject(t, { 'ROADMAP.md': '# Roadmap\n', 'phases/05-a/': '' });
    assert.strictEqual(runJson(['phase', 'next-decimal', '5'], root).found, true);
    assert.strictEqual(runJson(['phase', 'next-decimal', '7'], root).found, false);
  });

  test('phase next-decimal reports whether the base exists, and fails when it cannot list', (t) => {
    const root = planningProject(t, { 'ROADMAP.md': '# Roadmap\n', 'phases/05-a/': '' });
    failListing(t, phasesOf(root), 'EACCES');
    const refused = runRefused(['phase', 'next-decimal', '5'], root);
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.message, 'Failed to calculate next decimal phase: EACCES');
  });

  const STATE_FIVE = ['---', 'current_phase: 5', 'status: executing', '---', '', '# State', ''].join('\n');

  for (const [label, unreadable, message] of [
    ['no directory', false, 'Cannot validate phase drift: no phase directory matches phase 5'],
    ['unreadable', true, 'Cannot validate phase drift: phases directory is unreadable for phase 5'],
  ]) {
    test(`state validate tells no directory from an unreadable one (${label})`, (t) => {
      const root = planningProject(t, { 'STATE.md': STATE_FIVE, 'phases/01-a/': '' });
      if (unreadable) failListing(t, phasesOf(root), 'EACCES');
      const out = runJson(['state', 'validate'], root);
      assert.strictEqual(out.valid, false);
      assert.deepStrictEqual(out.warnings.map((w) => [w.code, w.message]), [['S004', message]]);
    });
  }

  const LAST_PLAN_STATE = [
    '---', 'gsd_state_version: 1.0', 'current_phase: 05', 'milestone: v2.0', 'status: executing', '---', '',
    '## Current Position', '', 'Phase: 05 of 8 (x)', 'Plan: 2 of 2 in current phase', 'Status: In progress',
    'Last activity: 2026-08-24 — working', '',
  ].join('\n');

  // Every directory holds one plan; all but `outstandingIn` also hold its summary.
  function advanceProject(t, names, outstandingIn, extra) {
    const files = { 'STATE.md': LAST_PLAN_STATE, ...extra };
    for (const name of names) {
      files[`phases/${name}/05-01-PLAN.md`] = '# plan\n';
      if (name !== outstandingIn) files[`phases/${name}/05-01-SUMMARY.md`] = '# summary\n';
    }
    return planningProject(t, files);
  }

  const BRACKET_WINDOW = {
    'config.json': JSON.stringify({ phase_id_convention: 'bracket' }),
    'ROADMAP.md': ['# Roadmap', '', '## [CK.02] v2.0 — Current', '', '### [CK.02] 05: Five', '**Goal:** x', ''].join('\n'),
  };
  const BOTH = ['CK.01-05-old', 'CK.02-05-new'];

  test('state advance-plan reads the current milestone\'s directory first (live has work)', (t) => {
    const out = runJson(['state', 'advance-plan'], advanceProject(t, BOTH, 'CK.02-05-new', BRACKET_WINDOW));
    assert.strictEqual(out.reason, 'plans_outstanding');
    assert.strictEqual(out.phase_dir, 'CK.02-05-new');
    assert.deepStrictEqual(out.outstanding_plans, ['05-01-PLAN.md']);
  });

  test('state advance-plan reads the current milestone\'s directory first (only the old one has work)', (t) => {
    const out = runJson(['state', 'advance-plan'], advanceProject(t, BOTH, 'CK.01-05-old', BRACKET_WINDOW));
    assert.strictEqual(out.reason, 'last_plan');
    assert.strictEqual(out.status, 'ready_for_verification');
  });

  test('state advance-plan reads the current milestone\'s directory first, then the whole directory', (t) => {
    const root = advanceProject(t, ['05-x'], '05-x', {
      'ROADMAP.md': ['# Roadmap', '', '## v2.0 Current', '', '### Phase 1: One', ''].join('\n'),
    });
    const out = runJson(['state', 'advance-plan'], root);
    assert.strictEqual(out.reason, 'plans_outstanding');
    assert.strictEqual(out.phase_dir, '05-x');
  });

  function gateProject(t) {
    const root = planningProject(t, {
      'phases/05-80-20-a/': '',
      'phases/05-90-till-late/': '',
      'phases/notes/': '',
      'outside/': '',
    });
    const ctx = stubProjectContext(root);
    return { root, phasesDir: phasesOf(root), resolve: (dir, arg) => resolvePhaseDirByToken(ctx, dir, arg) };
  }

  test('the drift gates\' lookup keeps its order, fallback and throw (first listed)', (t) => {
    const { phasesDir, resolve } = gateProject(t);
    listAs(t, phasesDir, ['05-90-till-late', '05-80-20-a', 'notes']);
    assert.strictEqual(path.resolve(resolve(phasesDir, '5')), path.resolve(phasesDir, '05-90-till-late'));
  });

  test('the drift gates\' lookup keeps its order, fallback and throw (exact name, escape, absent)', (t) => {
    const { root, phasesDir, resolve } = gateProject(t);
    assert.strictEqual(path.resolve(resolve(phasesDir, 'notes')), path.resolve(phasesDir, 'notes'));
    assert.strictEqual(resolve(phasesDir, '../outside'), null);
    assert.throws(() => resolve(path.join(root, 'absent'), '5'), { code: 'ENOENT' });
  });

  const PASSED = '# Summary\n\nSTATUS: passed\n';
  const FAILED = '# Summary\n\nSTATUS: failed\n';
  const NO_PHASE_STATE = ['---', 'status: executing', '---', '', '# State', ''].join('\n');

  function verifyFailed(root) {
    return detectSignals(stubProjectContext(root)).verify_failed;
  }

  for (const [label, files, expected] of [
    ['last candidate failed', { 'phases/01-a/SUMMARY.md': PASSED, 'phases/02-b/SUMMARY.md': FAILED }, true],
    ['only an earlier one failed', { 'phases/01-a/SUMMARY.md': FAILED, 'phases/02-b/SUMMARY.md': PASSED }, false],
    ['a file sorts last', { 'phases/02-b/SUMMARY.md': FAILED, 'phases/03-notes.md': 'notes\n' }, false],
  ]) {
    test(`smart-entry falls back to the last candidate (${label})`, (t) => {
      const root = planningProject(t, { 'STATE.md': NO_PHASE_STATE, ...files });
      assert.strictEqual(verifyFailed(root), expected);
    });
  }

  test('smart-entry falls back to the last candidate (unreadable phases)', (t) => {
    const root = planningProject(t, { 'STATE.md': NO_PHASE_STATE, 'phases/02-b/SUMMARY.md': FAILED });
    failListing(t, phasesOf(root), 'EACCES');
    assert.strictEqual(verifyFailed(root), false);
  });

  test('smart-entry with no phases directory leaves config.json byte-identical', (t) => {
    const root = planningProject(t, {
      'config.json': JSON.stringify({
        phase_id_convention: 'bracket', project_code: 'CK', depth: 'quick', unknown_key_x: 1,
      }),
      'STATE.md': ['---', 'current_phase: 5', 'milestone: v2.0', 'status: executing', '---', '# State', ''].join('\n'),
    });
    cleanup(phasesOf(root));
    assert.strictEqual(fs.existsSync(phasesOf(root)), false);
    const config = path.join(root, '.planning', 'config.json');
    const before = fs.readFileSync(config, 'utf-8');
    assert.strictEqual(verifyFailed(root), false);
    assert.strictEqual(fs.readFileSync(config, 'utf-8'), before);
  });

  const UAT = ['---', 'status: partial', '---', '', '# UAT', ''].join('\n');
  const AUDIT_DIRS = [
    'phases/01-alpha',
    'phases/01-beta',
    'milestones/v1.0-phases/01-alpha',
    'milestones/v1.1-phases/01-alpha',
  ];
  const ACKNOWLEDGE = [
    'audit-open', 'acknowledge', '--category', 'uat_gaps', '--milestone', 'v2.0',
    '--file', '01-UAT.md', '--at', '2026-01-01',
  ];

  function auditProject(t) {
    return planningProject(t, Object.fromEntries(AUDIT_DIRS.map((dir) => [`${dir}/01-UAT.md`, UAT])));
  }

  const marked = (root) => AUDIT_DIRS.filter((dir) => fs
    .readFileSync(path.join(root, '.planning', dir, '01-UAT.md'), 'utf-8')
    .includes('audit_acknowledged'));

  for (const [label, flags, expected] of [
    ['active', ['--phase', '01-alpha'], ['phases/01-alpha']],
    ['archived', ['--phase', '01', '--archived-milestone', 'v1.1'], ['milestones/v1.1-phases/01-alpha']],
  ]) {
    test(`audit acknowledge picks the target its milestone names (${label})`, (t) => {
      const root = auditProject(t);
      const out = runJson([...ACKNOWLEDGE, ...flags], root);
      assert.strictEqual(out.acknowledged, true);
      assert.deepStrictEqual(marked(root), expected);
    });
  }

  for (const [label, flags] of [
    ['unknown milestone', ['--phase', '01', '--archived-milestone', 'v9.9']],
    ['unpadded phase', ['--phase', '1']],
    ['a number two folders share', ['--phase', '01']],
  ]) {
    test(`audit acknowledge picks the target its milestone names (${label}: none)`, (t) => {
      const root = auditProject(t);
      assert.strictEqual(runRefused([...ACKNOWLEDGE, ...flags], root).ok, false);
      assert.deepStrictEqual(marked(root), []);
    });
  }
});
