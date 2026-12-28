/**
 * #7252 (ADR-7241 Phase 1): one phase-resolution owner in the phase locator.
 *
 * `resolvePhase(ctx, phase, opts)` returns the phase resolution record and
 * `findPhaseInternal` is its directory projection (the directory facts when
 * one directory resolves, else null). The init verbs project their payloads
 * from the same record. ADR-7241 §2 rules:
 *   1. an active directory wins over any archive;
 *   2. a reference matching more than one candidate is refused with the
 *      candidates, never resolved to one of them (active pool or archives);
 *   3. a foreign-prefixed reference never collapses to the bare number;
 *   4. flat `vX.Y-phases` and `ws-*` archives are both searched;
 *   5. a ROADMAP-listed phase with no active directory is not yet created (resolvePhase only, #4801);
 *   6. a named milestone is an exact scope with no fallback (#7253).
 */

'use strict';

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const phaseLocator = require('../gsd-core/bin/lib/phase-locator.cjs');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { mockListing, listAs, failListing } = require('./helpers/listing-mock.cjs');

const { resolvePhase, resolvePhaseDirectory, findPhaseInternal } = phaseLocator;

const ROADMAP_PHASE_1 = ['# Roadmap', '', '### Phase 1: Foundation Work', '', '**Goal:** bootstrap', ''].join('\n');

function mkdirs(root, rels) {
  for (const rel of rels) fs.mkdirSync(path.join(root, rel), { recursive: true });
}

function writePlanning(root, name, content) {
  fs.writeFileSync(path.join(root, '.planning', name), content);
}

function activeDirs(root, names) {
  mkdirs(root, names.map((n) => path.join('.planning', 'phases', n)));
}

function archiveDirs(root, archive, names) {
  const base = archive.startsWith('ws-')
    ? path.join('.planning', 'milestones', archive, 'phases')
    : path.join('.planning', 'milestones', `${archive}-phases`);
  mkdirs(root, names.map((n) => path.join(base, n)));
}

function runInitJson(argv, cwd) {
  const result = runGsdTools(argv, cwd);
  assert.ok(result.success, `gsd-tools ${argv.join(' ')} failed: ${result.error}`);
  return JSON.parse(result.output);
}

let tmpDir;
afterEach(() => {
  if (tmpDir) { cleanup(tmpDir); tmpDir = null; }
});

describe('#7252 resolvePhase: one directory or none, never a guess', () => {
  test('a single active directory resolves, active', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['01-setup']);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.status, 'directory');
    assert.equal(record.location, 'active');
    assert.equal(record.archive, null);
    assert.equal(record.phase.directory, '.planning/phases/01-setup');
    assert.deepEqual(record.candidates, []);
  });

  test('no directory and no ROADMAP entry resolves to absent', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['02-other']);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.status, 'absent');
    assert.equal(record.phase, null);
    assert.equal(findPhaseInternal(stubProjectContext(tmpDir), '1'), null);
  });

  test('a missing reference resolves to absent for every falsy form', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['01-setup']);
    for (const ref of [null, undefined, '', 0]) {
      assert.equal(resolvePhase(stubProjectContext(tmpDir), ref).status, 'absent', String(ref));
      assert.equal(findPhaseInternal(stubProjectContext(tmpDir), ref), null, String(ref));
    }
  });

  test('two active directories for one number are refused with both candidates (#2237)', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['01-alpha', '01-beta']);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.status, 'ambiguous');
    assert.equal(record.phase, null);
    assert.deepEqual([...record.candidates].sort(), ['01-alpha', '01-beta']);
    assert.equal(findPhaseInternal(stubProjectContext(tmpDir), '1'), null,
      'the projection never hands a caller an unresolved object');
  });

  test('an active directory wins over an archived one (rule 1)', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['01-active']);
    archiveDirs(tmpDir, 'v1.0.0', ['01-archived']);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.status, 'directory');
    assert.equal(record.location, 'active');
    assert.equal(record.phase.directory, '.planning/phases/01-active');
  });

  test('a phase only one archive holds resolves, archived', () => {
    tmpDir = createTempProject('gsd-7252-');
    archiveDirs(tmpDir, 'v1.0.0', ['01-setup']);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.status, 'directory');
    assert.equal(record.location, 'archived');
    assert.equal(record.archive, 'v1.0.0');
    assert.equal(record.phase.archived, 'v1.0.0');
    assert.equal(record.phase.directory, '.planning/milestones/v1.0.0-phases/01-setup');
  });

  test('a number two flat archives hold is refused, never the newest (rule 2)', () => {
    tmpDir = createTempProject('gsd-7252-');
    archiveDirs(tmpDir, 'v1.1.0', ['03-old']);
    archiveDirs(tmpDir, 'v1.2.0', ['03-new']);
    const record = resolvePhase(stubProjectContext(tmpDir), '3');
    assert.equal(record.status, 'ambiguous');
    assert.deepEqual([...record.candidates].sort(), [
      '.planning/milestones/v1.1.0-phases/03-old',
      '.planning/milestones/v1.2.0-phases/03-new',
    ]);
    assert.equal(findPhaseInternal(stubProjectContext(tmpDir), '3'), null);
  });

  test('archive candidates stay distinct when two archives use the same directory name', () => {
    tmpDir = createTempProject('gsd-7252-');
    archiveDirs(tmpDir, 'v1.0', ['01-setup']);
    archiveDirs(tmpDir, 'v2.0', ['01-setup']);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.status, 'ambiguous');
    assert.equal(new Set(record.candidates).size, 2);
  });

  test('a flat archive and a workstream archive holding one number are ambiguous (rules 2 and 4)', () => {
    tmpDir = createTempProject('gsd-7252-');
    archiveDirs(tmpDir, 'v1.0', ['04-flat']);
    archiveDirs(tmpDir, 'ws-api-2026-01-01', ['04-ws']);
    const record = resolvePhase(stubProjectContext(tmpDir), '4');
    assert.equal(record.status, 'ambiguous');
    assert.deepEqual([...record.candidates].sort(), [
      '.planning/milestones/v1.0-phases/04-flat',
      '.planning/milestones/ws-api-2026-01-01/phases/04-ws',
    ]);
  });

  test('a workstream archive alone resolves, labelled with its directory name (rule 4)', () => {
    tmpDir = createTempProject('gsd-7252-');
    archiveDirs(tmpDir, 'ws-api-2026-01-01', ['05-ws-only']);
    const record = resolvePhase(stubProjectContext(tmpDir), '5');
    assert.equal(record.status, 'directory');
    assert.equal(record.archive, 'ws-api-2026-01-01');
  });

  test('two matches inside one archive are ambiguous and project to null', () => {
    tmpDir = createTempProject('gsd-7252-');
    archiveDirs(tmpDir, 'v1.0', ['06-a', '06-b']);
    const record = resolvePhase(stubProjectContext(tmpDir), '6');
    assert.equal(record.status, 'ambiguous');
    assert.equal(record.candidates.length, 2);
    assert.equal(findPhaseInternal(stubProjectContext(tmpDir), '6'), null);
  });

  test('traversal-shaped references never name a path outside the phases directory', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['01-setup']);
    // Directory names come from readdir, never from the reference: '../01' and '..' match nothing,
    // and the lenient tokenizer reads '01/../../x' as phase 01, which names only the real entry.
    const expected = { '../01': 'absent', '..': 'absent', '01/../../x': 'directory' };
    for (const [ref, status] of Object.entries(expected)) {
      const record = resolvePhase(stubProjectContext(tmpDir), ref);
      assert.equal(record.status, status, ref);
      const projected = findPhaseInternal(stubProjectContext(tmpDir), ref);
      if (status === 'directory') {
        assert.equal(record.phase.directory, '.planning/phases/01-setup', ref);
        assert.deepEqual(projected, record.phase, ref);
      } else {
        assert.equal(projected, null, ref);
      }
    }
  });
});

describe('#7252 resolvePhase: the ROADMAP fallback lives in the owner (rule 5)', () => {
  test('an archived match the current ROADMAP lists is not yet created', () => {
    tmpDir = createTempProject('gsd-7252-');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
    archiveDirs(tmpDir, 'v1.0', ['01-old-setup']);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.status, 'roadmap_only');
    assert.equal(record.phase.directory, null);
    assert.equal(record.phase.found, true);
    const projected = findPhaseInternal(stubProjectContext(tmpDir), '1');
    assert.equal(projected.directory, '.planning/milestones/v1.0-phases/01-old-setup',
      'rule 5 is resolvePhase-only: directory callers keep the archived directory (#4801)');
    assert.equal(projected.archived, 'v1.0');
  });

  test('a ROADMAP-listed phase wins over archives that disagree', () => {
    tmpDir = createTempProject('gsd-7252-');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
    archiveDirs(tmpDir, 'v1.0', ['01-a']);
    archiveDirs(tmpDir, 'v2.0', ['01-b']);
    assert.equal(resolvePhase(stubProjectContext(tmpDir), '1').status, 'roadmap_only');
    assert.equal(findPhaseInternal(stubProjectContext(tmpDir), '1'), null,
      'without rule 5 the two archives are ambiguous for directory callers');
  });

  test('a ROADMAP-only phase carries the full not-yet-created record', () => {
    tmpDir = createTempProject('gsd-7252-');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.status, 'roadmap_only');
    assert.equal(record.displayName, 'Foundation Work');
    assert.equal(record.slug, 'foundation-work');
    assert.equal(record.roadmap.found, true);
    assert.deepEqual(record.phase, {
      found: true,
      directory: null,
      phase_number: record.roadmap.phase_number,
      phase_name: 'Foundation Work',
      phase_slug: 'foundation-work',
      plans: [],
      summaries: [],
      incomplete_plans: [],
      has_research: false,
      has_context: false,
      has_verification: false,
      has_reviews: false,
      halted_plans: [],
      blocked_by: {},
      runnable_plans: [],
      ready_plans: [],
    });
  });

  test('display name prefers the ROADMAP name and keeps the disk name', () => {
    tmpDir = createTempProject('gsd-7252-');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
    activeDirs(tmpDir, ['01-setup']);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.status, 'directory');
    assert.equal(record.displayName, 'Foundation Work');
    assert.equal(record.diskName, 'setup');
  });

  test('display name falls back to the disk name with no ROADMAP entry', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['01-setup']);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.displayName, 'setup');
    assert.equal(record.diskName, 'setup');
    assert.equal(record.slug, 'setup');
  });

  test('an unreadable ROADMAP does not throw and counts as no entry', () => {
    tmpDir = createTempProject('gsd-7252-');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'ROADMAP.md'));
    archiveDirs(tmpDir, 'v1.0', ['01-old']);
    const record = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(record.status, 'directory');
    assert.equal(record.location, 'archived');
    assert.equal(record.roadmap, null);
  });
});

describe('#7252 resolvePhase: the foreign-prefix guard reaches every caller (rule 3)', () => {
  function withProjectCode(root, code) {
    writePlanning(root, 'config.json', JSON.stringify({ project_code: code }, null, 2));
  }

  test('a foreign-prefixed reference never collapses to the bare-number directory', () => {
    tmpDir = createTempProject('gsd-7252-');
    withProjectCode(tmpDir, 'PROJ');
    activeDirs(tmpDir, ['01-setup']);
    const record = resolvePhase(stubProjectContext(tmpDir), 'OTHER-01');
    assert.equal(record.status, 'foreign_prefix');
    assert.equal(record.foreignPrefix, true);
    assert.equal(record.phase, null);
    assert.equal(findPhaseInternal(stubProjectContext(tmpDir), 'OTHER-01'), null);
  });

  test('a foreign-prefixed reference resolves its own exact directory', () => {
    tmpDir = createTempProject('gsd-7252-');
    withProjectCode(tmpDir, 'PROJ');
    activeDirs(tmpDir, ['OTHER-01-imported']);
    const record = resolvePhase(stubProjectContext(tmpDir), 'OTHER-01');
    assert.equal(record.status, 'directory');
    assert.equal(record.foreignPrefix, true);
  });

  test('the configured project code is never foreign', () => {
    tmpDir = createTempProject('gsd-7252-');
    withProjectCode(tmpDir, 'PROJ');
    activeDirs(tmpDir, ['PROJ-01-setup']);
    const record = resolvePhase(stubProjectContext(tmpDir), 'PROJ-01');
    assert.equal(record.status, 'directory');
    assert.equal(record.foreignPrefix, false);
  });

  test('a foreign-prefixed reference ignores the bare ROADMAP heading too', () => {
    tmpDir = createTempProject('gsd-7252-');
    withProjectCode(tmpDir, 'PROJ');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
    const record = resolvePhase(stubProjectContext(tmpDir), 'OTHER-01');
    assert.equal(record.roadmap, null);
    assert.equal(record.status, 'absent');
    assert.equal(record.foreignPrefix, true);
  });

  test('a CRLF ROADMAP resolves bare and foreign-coded headings without a trailing CR', () => {
    tmpDir = createTempProject('gsd-7252-');
    withProjectCode(tmpDir, 'PROJ');
    writePlanning(tmpDir, 'ROADMAP.md',
      '# Roadmap\r\n\r\n### Phase 1: Foundation Work\r\n\r\n**Goal:** bootstrap\r\n\r\n'
      + '### Phase OTHER-01: Imported Work\r\n\r\n**Goal:** import\r\n');
    const bare = resolvePhase(stubProjectContext(tmpDir), '1');
    assert.equal(bare.status, 'roadmap_only');
    assert.equal(bare.displayName, 'Foundation Work');
    assert.equal(bare.slug, 'foundation-work');
    const foreign = resolvePhase(stubProjectContext(tmpDir), 'OTHER-01');
    assert.equal(foreign.status, 'roadmap_only');
    assert.equal(foreign.foreignPrefix, true);
    assert.equal(foreign.displayName, 'Imported Work');
  });
});

describe('#7253 resolvePhase: a named milestone is an exact scope (rule 6)', () => {
  // The current milestone is v2.0; its ROADMAP lists phase 1.
  const ROADMAP_V2 = ['# Roadmap', '', '## v2.0 Current', '', '### Phase 1: Foundation Work', '', '**Goal:** g', ''].join('\n');
  const scoped = (ref, milestone) => resolvePhase(stubProjectContext(tmpDir), ref, { milestone });

  test('the current milestone resolves the active directory; another milestone never does', () => {
    tmpDir = createTempProject('gsd-7253-');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_V2);
    activeDirs(tmpDir, ['01-next']);
    archiveDirs(tmpDir, 'v1.0', ['01-setup']);
    for (const version of ['2.0', 'v2.0']) assert.equal(scoped('1', version).phase.directory, '.planning/phases/01-next', version);
    for (const version of ['1.0', 'v1.0']) {
      const record = scoped('1', version);
      assert.equal(record.location, 'archived', version);
      assert.equal(record.archive, 'v1.0', version);
      assert.equal(record.phase.directory, '.planning/milestones/v1.0-phases/01-setup', version);
    }
  });

  test('a number several archives hold resolves once the milestone is named', () => {
    tmpDir = createTempProject('gsd-7253-');
    archiveDirs(tmpDir, 'v1.0', ['03-old']);
    archiveDirs(tmpDir, 'v1.1', ['03-new']);
    assert.equal(resolvePhase(stubProjectContext(tmpDir), '3').status, 'ambiguous');
    assert.equal(scoped('3', '1.0').phase.directory, '.planning/milestones/v1.0-phases/03-old');
    assert.equal(scoped('3', '1.1').phase.directory, '.planning/milestones/v1.1-phases/03-new');
  });

  test('a phase the named milestone does not hold is absent: no other archive, no active directory, no ROADMAP entry', () => {
    tmpDir = createTempProject('gsd-7253-');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_V2);
    activeDirs(tmpDir, ['01-next']);
    archiveDirs(tmpDir, 'v1.0', ['01-setup']);
    archiveDirs(tmpDir, 'v1.5', ['02-other']);
    const record = scoped('1', '1.5');
    assert.equal(record.status, 'absent');
    assert.equal(record.roadmap, null);
    assert.equal(record.displayName, null);
    assert.deepEqual(record.searched, ['.planning/milestones/v1.5-phases']);
  });

  test('the current milestone reads its ROADMAP entry for a phase with no directory', () => {
    tmpDir = createTempProject('gsd-7253-');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_V2);
    archiveDirs(tmpDir, 'v1.0', ['01-setup']);
    const record = scoped('1', '2.0');
    assert.equal(record.status, 'roadmap_only');
    assert.equal(record.displayName, 'Foundation Work');
  });

  test('a workstream archive matches no named milestone, not even its own directory name', () => {
    tmpDir = createTempProject('gsd-7253-');
    archiveDirs(tmpDir, 'ws-feat-2026-01-01', ['04-side']);
    assert.equal(resolvePhase(stubProjectContext(tmpDir), '4').status, 'directory');
    for (const milestone of ['1.0', 'ws-feat-2026-01-01']) assert.equal(scoped('4', milestone).status, 'absent', milestone);
  });

  test('two matches inside the named archive are still refused', () => {
    tmpDir = createTempProject('gsd-7253-');
    archiveDirs(tmpDir, 'v1.0', ['03-a', '03-b']);
    const record = scoped('3', '1.0');
    assert.equal(record.status, 'ambiguous');
    assert.equal(record.candidates.length, 2);
  });

  test('a suffixed version is its own milestone, found with and without the scope', () => {
    tmpDir = createTempProject('gsd-7253-');
    archiveDirs(tmpDir, 'v1.0-rc1', ['05-trial']);
    const trial = '.planning/milestones/v1.0-rc1-phases/05-trial';
    assert.equal(findPhaseInternal(stubProjectContext(tmpDir), '5').directory, trial);
    assert.equal(scoped('5', '1.0-rc1').phase.directory, trial);
    assert.equal(scoped('5', '1.0').status, 'absent');
  });

  test('a blank milestone names none: it never widens to an unscoped lookup', () => {
    tmpDir = createTempProject('gsd-7253-');
    activeDirs(tmpDir, ['01-next']);
    for (const milestone of ['', '  ']) assert.equal(scoped('1', milestone).status, 'absent', JSON.stringify(milestone));
    assert.equal(scoped('1', null).status, 'directory');
  });
});

describe('#7253 resolvePhaseDirectory: the record without the ROADMAP (rules 1-4 and 6)', () => {
  test('an archived directory the current ROADMAP lists is named, where resolvePhase answers not yet created', () => {
    tmpDir = createTempProject('gsd-7253-');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
    archiveDirs(tmpDir, 'v1.0', ['01-setup']);
    const ctx = stubProjectContext(tmpDir);
    assert.equal(resolvePhase(ctx, '1').status, 'roadmap_only');
    const record = resolvePhaseDirectory(ctx, '1');
    assert.equal(record.status, 'directory');
    assert.equal(record.roadmap, null);
    assert.deepEqual(record.phase, findPhaseInternal(ctx, '1'));
  });

  test('a refusal lists every directory the scope covers, oldest archive first; a resolved phase lists none', () => {
    tmpDir = createTempProject('gsd-7253-');
    activeDirs(tmpDir, ['01-next']);
    for (const version of ['v1.10', 'v1.2']) archiveDirs(tmpDir, version, ['02-x']);
    archiveDirs(tmpDir, 'ws-feat-2026-01-01', ['03-y']);
    fs.mkdirSync(path.join(tmpDir, '.planning', 'milestones', 'ws-empty-2026-01-01'));
    const ctx = stubProjectContext(tmpDir);
    assert.deepEqual(resolvePhaseDirectory(ctx, '9').searched, [
      '.planning/phases',
      '.planning/milestones/v1.2-phases',
      '.planning/milestones/v1.10-phases',
      '.planning/milestones/ws-feat-2026-01-01/phases',
    ]);
    assert.deepEqual(resolvePhaseDirectory(ctx, '1').searched, []);
  });
});

describe('#7252 property: resolution names a directory only when its tier has exactly one', () => {
  test('active tier first, then all archives together; ROADMAP rule 5 for resolvePhase only', () => {
    const archiveNames = ['v1.0', 'v1.1', 'ws-a-2026-01-01'];
    const world = fc.record({
      active: fc.integer({ min: 0, max: 3 }),
      archives: fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 3, maxLength: 3 }),
      listed: fc.boolean(),
    });
    fc.assert(fc.property(world, ({ active, archives, listed }) => {
      const root = createTempProject('gsd-7252-prop-');
      try {
        if (listed) writePlanning(root, 'ROADMAP.md', '# Roadmap\n\n### Phase 7: Seven\n\n**Goal:** x\n');
        activeDirs(root, ['02-noise', ...Array.from({ length: active }, (_, i) => `07-act${i}`)]);
        archives.forEach((count, a) => {
          archiveDirs(root, archiveNames[a], ['08-noise', ...Array.from({ length: count }, (_, i) => `07-arc${a}${i}`)]);
        });
        const ctx = stubProjectContext(root);
        const label = JSON.stringify({ active, archives, listed });
        const archived = archives.reduce((s, n) => s + n, 0);
        const tier = active > 0 ? active : archived;
        const byDirectory = tier === 0 ? 'absent' : tier === 1 ? 'directory' : 'ambiguous';
        // Rule 5: with no active directory, a ROADMAP-listed phase is not yet created,
        // whatever the archives hold (one or several).
        const expected = listed && active === 0 ? 'roadmap_only' : byDirectory;
        const record = resolvePhase(ctx, '7');
        assert.equal(record.status, expected, label);
        if (expected === 'directory') assert.equal(record.location, active > 0 ? 'active' : 'archived', label);
        if (expected === 'ambiguous') assert.equal(record.candidates.length, tier, label);
        // findPhaseInternal projects under rules 1-4 only.
        const projected = findPhaseInternal(ctx, '7');
        if (byDirectory === 'directory') {
          assert.ok(projected && /\/07-a(ct|rc)\d+$/.test(projected.directory), label);
          if (expected === 'directory') assert.deepEqual(projected, record.phase, label);
        } else {
          assert.equal(projected, null, label);
        }
      } finally {
        cleanup(root);
      }
    }), { numRuns: 40 });
  });
});

describe('#7253 property: a named milestone sees its own directories and nothing else', () => {
  test('the scoped answer is the answer a project holding only that milestone would give', () => {
    const versions = ['v1.0', 'v1.1', 'v2.0'];
    const world = fc.record({
      active: fc.integer({ min: 0, max: 2 }),
      archives: fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 3, maxLength: 3 }),
      ws: fc.integer({ min: 0, max: 1 }),
      asked: fc.constantFrom(...versions),
      bare: fc.boolean(),
    });
    fc.assert(fc.property(world, ({ active, archives, ws, asked, bare }) => {
      const root = createTempProject('gsd-7253-prop-');
      try {
        writePlanning(root, 'ROADMAP.md', '# Roadmap\n\n## v2.0 Current\n\n### Phase 1: One\n');
        activeDirs(root, Array.from({ length: active }, (_, i) => `07-act${i}`));
        archives.forEach((count, a) => archiveDirs(root, versions[a], Array.from({ length: count }, (_, i) => `07-arc${a}${i}`)));
        archiveDirs(root, 'ws-a-2026-01-01', Array.from({ length: ws }, (_, i) => `07-ws${i}`));
        const label = JSON.stringify({ active, archives, ws, asked, bare });
        const own = archives[versions.indexOf(asked)];
        const tier = asked === 'v2.0' && active > 0 ? active : own;
        const record = resolvePhaseDirectory(stubProjectContext(root), '7', { milestone: bare ? asked.slice(1) : asked });
        assert.equal(record.status, tier === 0 ? 'absent' : tier === 1 ? 'directory' : 'ambiguous', label);
        const from = asked === 'v2.0' && active > 0 ? '07-act' : `.planning/milestones/${asked}-phases/`;
        for (const candidate of record.candidates) assert.ok(candidate.startsWith(from), `${label}: ${candidate}`);
        if (tier === 1) assert.ok(record.phase.directory.includes(from), label);
      } finally {
        cleanup(root);
      }
    }), { numRuns: 40 });
  });
});

describe('#7252 init verbs refuse an ambiguous phase with their full payload', () => {
  const PHASE_FOUND_VERBS = ['execute-phase', 'plan-phase', 'verify-work', 'code-review', 'discuss-phase-assumptions'];

  for (const verb of PHASE_FOUND_VERBS) {
    test(`init ${verb} reports phase_found false and the candidates`, () => {
      tmpDir = createTempProject('gsd-7252-');
      writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
      activeDirs(tmpDir, ['01-alpha', '01-beta']);
      const out = runInitJson(['init', verb, '1'], tmpDir);
      assert.equal(out.phase_found, false);
      assert.equal(out.phase_dir, null);
      assert.deepEqual([...out.ambiguous_matches].sort(), ['01-alpha', '01-beta']);
      // The rest of the payload is still emitted: the ROADMAP display name survives the refusal.
      assert.equal(out.phase_name, 'Foundation Work');
      assert.equal(out.phase_number, null);
    });
  }

  test('init review reports no directory and the candidates', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['01-alpha', '01-beta']);
    const out = runInitJson(['init', 'review', '1'], tmpDir);
    assert.equal(out.phase_dir, null);
    assert.deepEqual([...out.ambiguous_matches].sort(), ['01-alpha', '01-beta']);
  });

  test('init phase-op keeps its ambiguity payload', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['01-alpha', '01-beta']);
    const out = runInitJson(['init', 'phase-op', '1'], tmpDir);
    assert.equal(out.phase_found, false);
    assert.equal(out.phase_dir, null);
    assert.equal(out.phase_number, null);
    assert.equal(out.phase_name, null);
    assert.deepEqual([...out.ambiguous_matches].sort(), ['01-alpha', '01-beta']);
    assert.match(out.warning, /ambiguous/);
  });

  test('init plan-phase refuses a number two archives hold', () => {
    tmpDir = createTempProject('gsd-7252-');
    archiveDirs(tmpDir, 'v1.0', ['01-a']);
    archiveDirs(tmpDir, 'v2.0', ['01-b']);
    const out = runInitJson(['init', 'plan-phase', '1'], tmpDir);
    assert.equal(out.phase_found, false);
    assert.equal(out.phase_dir, null);
    assert.equal(out.ambiguous_matches.length, 2);
  });
});

describe('#7252 init verbs keep their payloads for resolved and ROADMAP-only phases', () => {
  const VERBS = ['execute-phase', 'plan-phase', 'verify-work', 'code-review', 'discuss-phase-assumptions', 'phase-op'];

  for (const verb of VERBS) {
    test(`init ${verb}: a ROADMAP-only phase is found with no directory`, () => {
      tmpDir = createTempProject('gsd-7252-');
      writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
      const out = runInitJson(['init', verb, '1'], tmpDir);
      assert.equal(out.phase_found, true);
      assert.equal(out.phase_dir, null);
      assert.equal(out.phase_name, 'Foundation Work');
      assert.equal('ambiguous_matches' in out, false);
    });

    test(`init ${verb}: a resolved directory reports the ROADMAP display name`, () => {
      tmpDir = createTempProject('gsd-7252-');
      writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
      activeDirs(tmpDir, ['01-setup']);
      const out = runInitJson(['init', verb, '1'], tmpDir);
      assert.equal(out.phase_found, true);
      assert.equal(out.phase_dir.endsWith('/.planning/phases/01-setup'), true, out.phase_dir);
      assert.equal(out.phase_name, 'Foundation Work');
      assert.equal('ambiguous_matches' in out, false);
    });
  }

  test('init execute-phase: an archived match the ROADMAP lists is not yet created', () => {
    tmpDir = createTempProject('gsd-7252-');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
    archiveDirs(tmpDir, 'v1.0', ['01-old']);
    const out = runInitJson(['init', 'execute-phase', '1'], tmpDir);
    assert.equal(out.phase_found, true);
    assert.equal(out.phase_dir, null);
    assert.equal(out.phase_name, 'Foundation Work');
  });
});

describe('#7252 writers never act on the project root for an ambiguous phase', () => {
  test('phase list-plans reports no directory instead of scanning the project root', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['01-alpha', '01-beta']);
    fs.writeFileSync(path.join(tmpDir, '01-01-PLAN.md'), '# stray plan at project root\n');
    const out = runInitJson(['phase', 'list-plans', '1'], tmpDir);
    assert.equal(out.phase_dir, null);
    assert.equal(out.plan_count, 0);
    assert.deepEqual(out.plans, []);
  });

  test('scaffold context refuses an ambiguous phase and writes nothing at the project root', () => {
    tmpDir = createTempProject('gsd-7252-');
    activeDirs(tmpDir, ['01-alpha', '01-beta']);
    const result = runGsdTools(['scaffold', 'context', '--phase', '1'], tmpDir);
    assert.equal(result.success, false, 'scaffold must refuse');
    assert.match(result.error, /not found/i);
    assert.equal(fs.existsSync(path.join(tmpDir, '01-CONTEXT.md')), false);
  });

  test('phase complete refuses an ambiguous phase and leaves ROADMAP untouched', () => {
    tmpDir = createTempProject('gsd-7252-');
    writePlanning(tmpDir, 'ROADMAP.md', ROADMAP_PHASE_1);
    writePlanning(tmpDir, 'STATE.md', '# State\n');
    activeDirs(tmpDir, ['01-alpha', '01-beta']);
    const before = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const result = runGsdTools(['phase', 'complete', '1'], tmpDir);
    assert.equal(result.success, false, 'phase complete must refuse');
    assert.equal(fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8'), before);
  });
});

describe('#7254 lookup seams in the phase locator', () => {
  function project(t, names) {
    const root = createTempProject('gsd-7254-');
    t.after(() => cleanup(root));
    activeDirs(root, names);
    return { root, ctx: stubProjectContext(root), phasesDir: path.join(root, '.planning', 'phases') };
  }

  function lookup(ctx, phasesDir, phase, opts = {}) {
    const directoryContext = phaseLocator.phaseDirectoryOptions(ctx);
    const query = phaseLocator.resolvePhaseDirectoryLookup(ctx, phase, undefined, directoryContext);
    return phaseLocator.lookupPhaseInDir(phasesDir, query, { directoryContext, ...opts });
  }

  const BRACKET_QUERY = Object.freeze({
    normalized: '01.01',
    legacyNormalized: '01.1',
    convention: 'bracket',
    bracketContext: { project: 'CK', milestone: '02' },
  });

  test('lookupPhaseInDir finds the one directory a token names', (t) => {
    const { ctx, phasesDir } = project(t, ['05-alpha', '15-beta']);
    const found = lookup(ctx, phasesDir, '5');
    assert.deepEqual(found.matches, ['05-alpha']);
    assert.equal(found.readError, null);
  });

  test('lookupPhaseInDir keeps the listed order and never reorders', (t) => {
    const { ctx, phasesDir } = project(t, ['05-80-20-a', '05-90-till-late']);
    listAs(t, phasesDir, ['05-90-till-late', '05-80-20-a']);
    assert.deepEqual(lookup(ctx, phasesDir, '5').matches, ['05-90-till-late', '05-80-20-a']);
  });

  test('lookupPhaseInDir lets the caller choose which names may answer', (t) => {
    const { ctx, phasesDir } = project(t, ['05-80-20-a', '05-90-till-late', '05-80-30-c']);
    const found = lookup(ctx, phasesDir, '5', {
      candidates: () => ['05-90-till-late', '05-80-70-added', '05-80-20-a'],
    });
    assert.deepEqual(found.candidates, ['05-90-till-late', '05-80-70-added', '05-80-20-a']);
    assert.deepEqual(found.matches, ['05-90-till-late', '05-80-70-added', '05-80-20-a']);
  });

  test('lookupPhaseInDir answers with directories unless the caller says otherwise', (t) => {
    const { ctx, phasesDir } = project(t, []);
    fs.writeFileSync(path.join(phasesDir, '07-notes'), 'a file\n');
    const byDefault = lookup(ctx, phasesDir, '7');
    assert.deepEqual(byDefault.matches, []);
    assert.deepEqual(byDefault.candidates, []);
    const withFiles = lookup(ctx, phasesDir, '7', { candidates: (entries) => entries.map((e) => e.name) });
    assert.deepEqual(withFiles.matches, ['07-notes']);
  });

  test('lookupPhaseInDir with no phase named returns the candidates alone', (t) => {
    const { phasesDir } = project(t, ['01-a', '02-b']);
    listAs(t, phasesDir, ['02-b', '01-a']);
    const found = phaseLocator.lookupPhaseInDir(phasesDir, null, {});
    assert.deepEqual(found.matches, []);
    assert.deepEqual(found.candidates, ['02-b', '01-a']);
    assert.equal(found.readError, null);
  });

  test('lookupPhaseInDir matches a phase key by equality', (t) => {
    const { phasesDir } = project(t, ['05-alpha', '15-beta', '05-80-20-a']);
    const equal = phaseLocator.lookupPhaseInDir(phasesDir, { key: '05', convention: undefined }, {});
    assert.deepEqual(equal.matches, ['05-alpha']);
    const unequal = phaseLocator.lookupPhaseInDir(phasesDir, { key: '06', convention: undefined }, {});
    assert.deepEqual(unequal.matches, []);
  });

  test('lookupPhaseInDir reports why it could not list (absent)', (t) => {
    const { ctx, root } = project(t, []);
    const found = lookup(ctx, path.join(root, '.planning', 'no-such-dir'), '5');
    assert.deepEqual(found.matches, []);
    assert.deepEqual(found.candidates, []);
    assert.equal(found.readError.code, 'ENOENT');
  });

  test('lookupPhaseInDir reports why it could not list (unreadable)', (t) => {
    const { ctx, phasesDir } = project(t, ['05-alpha']);
    failListing(t, phasesDir, 'EACCES');
    const found = lookup(ctx, phasesDir, '5');
    assert.deepEqual(found.matches, []);
    assert.deepEqual(found.candidates, []);
    assert.equal(found.readError.code, 'EACCES');
  });

  test('lookupPhaseInDir matches an array of candidates without listing the directory', (t) => {
    const { ctx, phasesDir } = project(t, []);
    let listed = 0;
    mockListing(t, phasesDir, () => {
      listed += 1;
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    const found = lookup(ctx, phasesDir, '5', { candidates: ['05-alpha', '15-beta'] });
    assert.equal(listed, 0);
    assert.deepEqual(found.matches, ['05-alpha']);
    assert.deepEqual(found.candidates, ['05-alpha', '15-beta']);
    assert.equal(found.readError, null);
  });

  test('lookupPhaseInDir looks nowhere but the directory it is given', (t) => {
    const { ctx, root, phasesDir } = project(t, ['01-other']);
    archiveDirs(root, 'v1.0', ['05-archived']);
    assert.deepEqual(lookup(ctx, phasesDir, '5').matches, []);
  });

  test('lookupPhaseInDir tries the legacy spelling only when the query carries one', (t) => {
    const { phasesDir } = project(t, ['01.1-legacy']);
    const on = phaseLocator.lookupPhaseInDir(phasesDir, BRACKET_QUERY, {});
    assert.deepEqual(on.matches, ['01.1-legacy']);
    const off = phaseLocator.lookupPhaseInDir(phasesDir, { ...BRACKET_QUERY, legacyNormalized: undefined }, {});
    assert.deepEqual(off.matches, []);
  });

  test('lookupPhaseInDir filters and never reorders (fast-check, pinned seed)', (t) => {
    const { ctx, phasesDir } = project(t, []);
    const name = fc
      .tuple(fc.constantFrom('04', '05', '15'), fc.constantFrom('alpha', 'beta', 'gamma'))
      .map(([num, slug]) => `${num}-${slug}`);
    fc.assert(fc.property(fc.uniqueArray(name, { maxLength: 9 }), (names) => {
      const found = lookup(ctx, phasesDir, '5', { candidates: () => names });
      assert.deepEqual(found.candidates, names);
      assert.deepEqual(found.matches, names.filter((n) => n.startsWith('05-')));
    }));
  });

  function bracketWindowProject(t) {
    const made = project(t, ['CK.01-05-old', 'CK.02-05-new']);
    writePlanning(made.root, 'config.json', JSON.stringify({ phase_id_convention: 'bracket' }));
    writePlanning(made.root, 'STATE.md', ['---', 'milestone: v2.0', '---', '', '# State', ''].join('\n'));
    writePlanning(made.root, 'ROADMAP.md', ['# Roadmap', '', '## [CK.02] v2.0 — Current', '', '### [CK.02] 05: Five', ''].join('\n'));
    return made;
  }

  function inMilestone(ctx, phasesDir, query, phaseIdConvention) {
    const directoryContext = phaseLocator.phaseDirectoryOptions(ctx);
    return phaseLocator.lookupPhasesInMilestone(ctx, phasesDir, query, { directoryContext, phaseIdConvention });
  }

  const BRACKET_FIVE = Object.freeze({
    normalized: '05', legacyNormalized: undefined, convention: 'bracket', bracketContext: undefined,
  });
  const PLAIN_FIVE = Object.freeze({
    normalized: '05', legacyNormalized: undefined, convention: undefined, bracketContext: undefined,
  });

  test('lookupPhasesInMilestone prefers the current milestone', (t) => {
    const { ctx, phasesDir } = bracketWindowProject(t);
    assert.deepEqual(inMilestone(ctx, phasesDir, BRACKET_FIVE, 'bracket'), ['CK.02-05-new']);
  });

  test('lookupPhasesInMilestone falls back to the whole directory, else empty', (t) => {
    const { root, ctx, phasesDir } = project(t, ['05-outside']);
    writePlanning(root, 'ROADMAP.md', ['# Roadmap', '', '## v2.0 Current', '', '### Phase 1: One', ''].join('\n'));
    assert.deepEqual(inMilestone(ctx, phasesDir, PLAIN_FIVE, null), ['05-outside']);
    assert.deepEqual(inMilestone(ctx, phasesDir, { ...PLAIN_FIVE, normalized: '09' }, null), []);
  });

  test('lookupPhasesInMilestone is empty when the directory is unreadable', (t) => {
    const { ctx, phasesDir } = project(t, ['05-alpha']);
    failListing(t, phasesDir, 'EACCES');
    assert.deepEqual(inMilestone(ctx, phasesDir, PLAIN_FIVE, null), []);
  });

  test('selectPhaseTarget honours the milestone exactly', () => {
    const archived = { dir: '01-alpha', milestone: 'v1.0', fullPath: '/x/v1.0/01-alpha' };
    const later = { dir: '01-alpha', milestone: 'v1.1', fullPath: '/x/v1.1/01-alpha' };
    const active = { dir: '01-alpha', fullPath: '/x/phases/01-alpha' };
    const sibling = { dir: '01-beta', fullPath: '/x/phases/01-beta' };
    const targets = [archived, later, active, sibling];
    const select = (phase, milestone) => phaseLocator.selectPhaseTarget(targets, phase, milestone);
    assert.deepEqual(select('01', null), [active, sibling], 'a shared number answers with every folder, not the first');
    assert.deepEqual(select('01-beta', null), [sibling], 'a folder name picks its folder');
    assert.deepEqual(select('01', 'v1.1'), [later]);
    assert.deepEqual(select('01-alpha', 'v1.0'), [archived]);
    assert.deepEqual(select('01', 'v9.9'), []);
    assert.deepEqual(select('1', null), []);
    assert.deepEqual(phaseLocator.selectPhaseTarget([archived], '01', null), []);
  });
});
