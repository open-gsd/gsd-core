'use strict';

/**
 * Unit coverage for the phase-resolution drift lint
 * (scripts/lint-phase-resolution-drift.cjs, issue #7254): only the phase
 * locator may pick one phase directory out of a phases listing.
 *
 * The lint is loaded inside each test, so each test fails on its own if the
 * script cannot be loaded.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..');

function lint() {
  return require(path.join(ROOT, 'scripts', 'lint-phase-resolution-drift.cjs'));
}

const LIST = 'fs.readdirSync(phasesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)';

/** A one-function resolver. `body` lines start on line 2; `dirs` is on line 2. */
function resolver(body, name = 'locate') {
  return [
    `function ${name}(phasesDir: string, wanted: string): string | null {`,
    `  const dirs = ${LIST};`,
    ...body.map((l) => `  ${l}`),
    '}',
  ].join('\n');
}

const FIND = 'return dirs.find((d) => d.startsWith(`${wanted}-`)) ?? null;';

/** `found` is free text, so it is checked for presence and then dropped. */
function shape(records) {
  return records.map(({ found, ...rest }) => {
    assert.equal(typeof found, 'string');
    assert.notEqual(found, '');
    return rest;
  });
}

function scanSource(source, relPath = 'src/fake.cts', options = { exemptions: [] }) {
  return shape(lint().findPhaseResolutionDrift(source, relPath, options));
}

function plantRepo(t, files) {
  const dir = createTempDir('gsd-resolution-lint-');
  t.after(() => cleanup(dir));
  for (const [rel, source] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
  }
  return dir;
}

describe('#7254 phase-resolution drift lint: what is reported', () => {
  test('a matcher call outside the owner is reported', () => {
    const cases = [
      {
        source: [
          'function locate(dirs: string[], query: PhaseDirectoryLookup): string | null {',
          '  const { matches } = matchPhaseDirs(dirs, query);',
          '  return matches.length === 1 ? matches[0] : null;',
          '}',
        ],
        expected: [{ line: 2, symbol: 'locate', kind: 'matcher' }],
      },
      {
        source: [
          'const locateForLookup = (dirs: string[], query: PhaseDirectoryLookup) =>',
          '  phaseId.matchPhaseDirsForLookup(dirs, query).matches;',
        ],
        expected: [{ line: 2, symbol: 'locateForLookup', kind: 'matcher' }],
      },
      {
        source: [
          'function first(dirs: string[], a: PhaseDirectoryLookup) {',
          '  return matchPhaseDirsForLookup(dirs, a);',
          '}',
          '',
          'function second(dirs: string[], b: PhaseDirectoryLookup) {',
          '  return matchPhaseDirs(dirs, b);',
          '}',
        ],
        expected: [
          { line: 2, symbol: 'first', kind: 'matcher' },
          { line: 6, symbol: 'second', kind: 'matcher' },
        ],
      },
    ];
    for (const { source, expected } of cases) {
      assert.deepEqual(scanSource(source.join('\n')), expected, source.join('\n'));
    }
  });

  test('a listing that picks one phase is reported', () => {
    const one = (kind, line = 3, symbol = 'locate') => [{ line, symbol, kind }];
    const cases = [
      { source: resolver([FIND]), expected: one('pick') },
      { source: resolver(['return dirs.filter((d) => d.startsWith(wanted))[0] ?? null;']), expected: one('index') },
      { source: resolver(['return dirs.filter((d) => d.startsWith(wanted)).at(0) ?? null;']), expected: one('pick') },
      { source: resolver(['return dirs.sort()[0] ?? null;']), expected: one('index') },
      { source: resolver(['const hits = dirs.filter((d) => d.includes(wanted));', 'return hits.shift() ?? null;']), expected: one('pick', 4) },
      { source: resolver(['return dirs.filter((d) => d.includes(wanted)).pop() ?? null;']), expected: one('pick') },
      { source: resolver(['return dirs.findLast((d) => d.includes(wanted)) ?? null;']), expected: one('pick') },
      { source: resolver(['const at = dirs.findIndex((d) => d.includes(wanted));', 'return at < 0 ? null : dirs[at];']), expected: [...one('pick'), ...one('index', 4)] },
      { source: resolver(['for (let i = 0; i < dirs.length; i++) if (dirs[i] === wanted) return "found";', 'return null;']), expected: one('index') },
      {
        source: resolver(['for (const d of dirs) if (d.split("-")[0] === wanted) return d;', 'return null;']),
        expected: one('loop-return'),
      },
      {
        source: resolver([
          'let chosen: string | null = null;',
          'for (const d of dirs) { if (d.startsWith(wanted)) { chosen = d; break; } }',
          'return chosen;',
        ]),
        expected: one('loop-break', 4),
      },
      {
        source: [
          'const locate = (phasesDir: string, wanted: string) => {',
          `  const dirs = ${LIST};`,
          `  ${FIND}`,
          '};',
        ].join('\n'),
        expected: one('pick'),
      },
      {
        source: [
          'class PhaseStore {',
          '  locate(phasesDir: string, wanted: string): string | undefined {',
          `    return ${LIST}.find((d) => d.startsWith(wanted));`,
          '  }',
          '}',
        ].join('\n'),
        expected: one('pick', 3, 'PhaseStore.locate'),
      },
      {
        source: [
          "const phasesDir: string = path.join(process.cwd(), '.planning', 'phases');",
          `const current = ${LIST}.find((d) => d.startsWith('01-'));`,
        ].join('\n'),
        expected: one('pick', 2, 'current'),
      },
      {
        source: [
          "const phasesDir: string = path.join(process.cwd(), '.planning', 'phases');",
          `process.stdout.write(String(${LIST}.find((d) => d.startsWith('01-'))));`,
        ].join('\n'),
        expected: one('pick', 2, '<module>'),
      },
    ];
    for (const { source, expected } of cases) {
      assert.deepEqual(scanSource(source), expected, source);
    }
  });

  test('a second resolver is reported however it names its root', () => {
    const readDirs = (dir) =>
      `  const names = fs.readdirSync(${dir}, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);`;
    const pick = '  return names.find((n) => n.startsWith(wanted));';
    const cases = [
      {
        source: [
          'function locate(root: string, wanted: string) {',
          "  const dir = path.join(root, '.planning', 'phases');",
          readDirs('dir'),
          pick,
          '}',
        ],
        line: 4,
      },
      {
        source: [
          'function locate(ctx: PlanningContext, wanted: string) {',
          '  const where = planningPaths(ctx).phases;',
          readDirs('where'),
          pick,
          '}',
        ],
        line: 4,
      },
      {
        source: [
          'function locate(milestonesDir: string, version: string, wanted: string) {',
          '  const archive = path.join(milestonesDir, `${version}-phases`);',
          readDirs('archive'),
          pick,
          '}',
        ],
        line: 4,
      },
      {
        source: [
          'function locate(dir: string, wanted: string) {',
          '  return listAllPhaseDirs(dir, { includeSentinels: true }).value.find((n) => n.startsWith(wanted));',
          '}',
        ],
        line: 2,
      },
      {
        source: [
          'function locate(dir: string, cwd: string, wanted: string) {',
          '  const { value: names } = listMilestonePhaseDirs(dir, { cwd });',
          pick,
          '}',
        ],
        line: 3,
      },
    ];
    for (const { source, line } of cases) {
      assert.deepEqual(
        scanSource(source.join('\n')),
        [{ line, symbol: 'locate', kind: 'pick' }],
        source.join('\n'),
      );
    }
  });
});

describe('#7254 phase-resolution drift lint: what is not reported', () => {
  test('enumerations and sweeps are not reported', () => {
    const cases = [
      [
        'function countPlans(phasesDir: string, cwd: string): number[] {',
        '  const { value: dirs } = listMilestonePhaseDirs(phasesDir, { cwd });',
        '  return dirs.map((d) => fs.readdirSync(path.join(phasesDir, d)).length);',
        '}',
      ],
      [
        'function clearPhases(phasesDir: string): void {',
        `  for (const d of ${LIST}) {`,
        '    fs.rmSync(path.join(phasesDir, d), { recursive: true, force: true });',
        '  }',
        '}',
      ],
      [
        'function hasPhases(phasesDir: string, wanted: string): boolean {',
        `  const dirs = ${LIST};`,
        '  return dirs.length > 0 && dirs.some((d) => d.startsWith(wanted));',
        '}',
      ],
      [
        'function firstPlan(phasesDir: string, dir: string): string | undefined {',
        "  return fs.readdirSync(path.join(phasesDir, dir)).find((f) => f.endsWith('-PLAN.md'));",
        '}',
      ],
      [
        'function unfinished(phasesDir: string): string[] {',
        '  const out: string[] = [];',
        `  for (const d of ${LIST}) {`,
        "    if (fs.existsSync(path.join(phasesDir, d, 'SUMMARY.md'))) continue;",
        '    out.push(d);',
        '  }',
        '  return out;',
        '}',
      ],
    ];
    for (const source of cases) {
      assert.deepEqual(scanSource(source.join('\n')), [], source.join('\n'));
    }
  });

  test('a flag search and prose are not reported', () => {
    const cases = [
      [
        'function firstStatusError(phasesDir: string) {',
        `  const entries = ${LIST}.map((dir) => inspect(phasesDir, dir));`,
        '  return entries.find((entry) => entry.statusError);',
        '}',
      ],
      [
        'function noop(): void {',
        `  // const dirs = ${LIST};`,
        `  /* ${FIND} */`,
        '  // matchPhaseDirs(dirs, query)',
        '}',
      ],
      [
        'const HELP: string[] = [',
        `  ${JSON.stringify(`const dirs = ${LIST};`)},`,
        `  ${JSON.stringify(FIND)},`,
        "  'matchPhaseDirs(dirs, query)',",
        '];',
      ],
    ];
    for (const source of cases) {
      assert.deepEqual(scanSource(source.join('\n')), [], source.join('\n'));
    }
  });
});

describe('#7254 phase-resolution drift lint: owners and exemptions', () => {
  test('an exemption covers one function only', () => {
    const source = [resolver([FIND], 'dirsForPhase'), resolver([FIND], 'neighbour')].join('\n');
    const exemptions = [{ file: 'src/alpha.cts', symbol: 'dirsForPhase', reason: 'pairs every declared phase' }];

    for (const owner of ['src/phase-locator.cts', 'src/phase-id.cts']) {
      assert.deepEqual(scanSource(source, owner), [], owner);
    }
    assert.deepEqual(scanSource(source, 'src/alpha.cts', { exemptions }), [
      { line: 7, symbol: 'neighbour', kind: 'pick' },
    ]);
    assert.deepEqual(scanSource(source, 'src/beta.cts', { exemptions }), [
      { line: 3, symbol: 'dirsForPhase', kind: 'pick' },
      { line: 7, symbol: 'neighbour', kind: 'pick' },
    ]);
  });

  test('an unused exemption fails the lint', (t) => {
    const dir = plantRepo(t, { 'src/alpha.cts': resolver([FIND], 'dirsForPhase') });
    const used = { file: 'src/alpha.cts', symbol: 'dirsForPhase', reason: 'pairs every declared phase' };
    const unused = { file: 'src/alpha.cts', symbol: 'gone', reason: 'was removed' };

    assert.deepEqual(shape(lint().scanRepo(dir, { exemptions: [used] })), []);
    assert.deepEqual(shape(lint().scanRepo(dir, { exemptions: [used, unused] })), [
      { file: 'src/alpha.cts', symbol: 'gone', kind: 'stale-exemption', line: 0 },
    ]);
  });
});

describe('#7254 phase-resolution drift lint: failure and repository scans', () => {
  test('the lint fails closed', (t) => {
    const broken = lint().findPhaseResolutionDrift('function broken( {', 'src/broken.cts', { exemptions: [] });
    assert.deepEqual(broken.map((r) => r.kind), ['unparsable']);

    const planted = plantRepo(t, { 'src/broken.cts': 'function broken( {' });
    assert.deepEqual(
      lint().scanRepo(planted, { exemptions: [] }).map((r) => [r.file, r.kind]),
      [['src/broken.cts', 'unparsable']],
    );

    const empty = plantRepo(t, {});
    assert.deepEqual(lint().scanRepo(empty, { exemptions: [] }).map((r) => r.kind), ['nothing-scanned']);
  });

  test('the repository is at a zero baseline', () => {
    const { scanRepo, EXEMPTIONS } = lint();
    for (const entry of EXEMPTIONS) {
      for (const key of ['file', 'symbol', 'reason']) {
        assert.equal(typeof entry[key], 'string', `${key} of ${JSON.stringify(entry)}`);
        assert.notEqual(entry[key].trim(), '', `${key} of ${JSON.stringify(entry)}`);
      }
    }
    const violations = scanRepo(ROOT);
    assert.deepEqual(
      violations,
      [],
      'phase lookup(s) outside the locator. Use lookupPhaseInDir or lookupPhaseInMilestone:\n' +
        violations.map((v) => `  ${v.file}:${v.line} ${v.symbol} ${v.kind} ${v.found}`).join('\n'),
    );
  });

  test('a second resolver planted under src fails the scan', (t) => {
    const dir = plantRepo(t, {
      'src/planted.cts': resolver([FIND], 'findMyPhase'),
      'src/nested/loop.cts': resolver(['for (const d of dirs) if (d.startsWith(wanted)) return d;', 'return null;']),
    });
    const records = shape(lint().scanRepo(dir, { exemptions: [] }));
    records.sort((a, b) => a.file.localeCompare(b.file));
    assert.deepEqual(records, [
      { file: 'src/nested/loop.cts', symbol: 'locate', kind: 'loop-return', line: 3 },
      { file: 'src/planted.cts', symbol: 'findMyPhase', kind: 'pick', line: 3 },
    ]);
  });
});
