'use strict';

// #7879: one function gives the names of a plan (id, commit unit, SUMMARY file, file name part), so that the
// dispatch, the gates and the workflow cannot derive them by different rules.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fc = require('./helpers/fast-check-setup.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { planNames, planNameRefusal } = require('../gsd-core/bin/lib/plan-scan.cjs');
const { findUnsummarizedPlans } = require('../gsd-core/bin/lib/core-utils.cjs');
const { planSubjectPattern } = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { cli, ok, project, commit, start } = require('./helpers/execute-run.cjs');

const FRONTMATTER = '---\nwave: 1\n---\n# Plan\n';

/**
 * Phase folder, typed phase, then each plan as [file, unit, SUMMARY file].
 * The id and the file name part follow from the file.
 */
const PHASES = [
  ['05-x', '5', [
    ['05-01-PLAN.md', '05-01', '05-01-SUMMARY.md'],
    ['05-02-setup-PLAN.md', '05-02', '05-02-SUMMARY.md'],
    ['5-100-PLAN.md', '5-100', '5-100-SUMMARY.md'],
    ['plans/PLAN-03-y.md', '05-03', 'plans/SUMMARY-03-y.md'],
  ]],
  ['05-x', '05', [
    ['05-1-PLAN.md', '05-1', '05-1-SUMMARY.md'],
    ['05-1A-PLAN.md', '05-1A', '05-1A-SUMMARY.md'],
    ['plans/01-PLAN-03-y.md', '05-03', 'plans/01-SUMMARY-03-y.md'],
    ['plans/myplan-PLAN-04.md', '05-04', 'plans/myplan-SUMMARY-04.md'],
  ]],
  ['03A-x', '3A', [
    ['3A-01-PLAN.md', '3A-01', '3A-01-SUMMARY.md'],
    ['3A-02-setup-PLAN.md', '3A-02', '3A-02-SUMMARY.md'],
    ['plans/PLAN-03.md', '03A-03', 'plans/SUMMARY-03.md'],
  ]],
  ['23.1-x', '23.1', [
    ['23.1-04-PLAN.md', '23.1-04', '23.1-04-SUMMARY.md'],
    ['23.1-05-a-PLAN.md', '23.1-05', '23.1-05-SUMMARY.md'],
    ['plans/PLAN-06-n.md', '23.1-06', 'plans/SUMMARY-06-n.md'],
  ]],
  ['02-01-x', '2-01', [
    ['02-01-01-PLAN.md', '02-01-01', '02-01-01-SUMMARY.md'],
    ['02-01-02-setup-PLAN.md', '02-01-02', '02-01-02-SUMMARY.md'],
    ['plans/PLAN-03-n.md', '02-01-03', 'plans/SUMMARY-03-n.md'],
  ]],
  ['AUTH-1-x', 'AUTH-1', [
    ['AUTH-1-01-PLAN.md', 'AUTH-1-01', 'AUTH-1-01-SUMMARY.md'],
    ['01-02-setup-PLAN.md', 'AUTH-1-02', '01-02-setup-SUMMARY.md'],
    ['plans/PLAN-03-n.md', 'AUTH-1-03', 'plans/SUMMARY-03-n.md'],
  ]],
  ['AUTH-01-x', 'AUTH-01', [
    ['AUTH-01-02-PLAN.md', 'AUTH-01-02', 'AUTH-01-02-SUMMARY.md'],
    ['AUTH-01-03-setup-PLAN.md', 'AUTH-01-03', 'AUTH-01-03-setup-SUMMARY.md'],
    ['plans/PLAN-04-n.md', 'AUTH-01-04', 'plans/SUMMARY-04-n.md'],
  ]],
  ['PRJ-03-x', 'PRJ-03', [
    ['PRJ-03-01-PLAN.md', 'PRJ-03-01', 'PRJ-03-01-SUMMARY.md'],
    ['PRJ-03-02-setup-PLAN.md', 'PRJ-03-02', 'PRJ-03-02-setup-SUMMARY.md'],
    ['plans/PLAN-03-n.md', 'PRJ-03-03', 'plans/SUMMARY-03-n.md'],
  ]],
  ['CK-05-x', 'CK-05', [
    ['CK-05-01-PLAN.md', 'CK-05-01', 'CK-05-01-SUMMARY.md'],
    ['05-02-PLAN.md', 'CK-05-02', '05-02-SUMMARY.md'],
    ['plans/PLAN-03-n.md', 'CK-05-03', 'plans/SUMMARY-03-n.md'],
  ]],
];

const idOf = (file) => (file.startsWith('plans/') ? file : file.replace(/-PLAN\.md$/, ''));

function writeFiles(dir, files) {
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), FRONTMATTER);
  }
}

/** A project whose one phase has the folder `folder` and holds the given plan files. */
function phase(t, files, folder = '05-x') {
  const typed = folder.replace(/-x$/, '');
  const p = project(t, { phase: typed, plans: [] });
  writeFiles(p.phaseDir, files);
  commit(p.dir, 'chore: plans');
  return p;
}
const started = (t, files, folder) => {
  const p = phase(t, files, folder);
  return { ...p, run: start(p.dir, p.phase).run };
};
const indexed = (p, typed, extra = []) => ok(p.dir, ['phase-plan-index', typed, ...extra]).plans;

describe('#7879: the names of a plan', () => {
  for (const [folder, typed, plans] of PHASES) {
    const files = plans.map(([file]) => file);

    test(`phase ${typed}: id, unit, SUMMARY file and file name part`, () => {
      for (const [file, unit, summary] of plans) {
        const id = idOf(file);
        assert.deepStrictEqual(planNames(folder, file, files), { id, unit, summary, file: id.replace('/', '+') }, file);
      }
    });

    test(`phase ${typed}: the index counts the SUMMARY for that plan alone, and takes the run`, (t) => {
      const p = started(t, files, folder);
      assert.strictEqual(indexed(p, typed, ['--run', p.run]).length, files.length);
      const [[file, , summary]] = plans;
      fs.writeFileSync(path.join(p.phaseDir, summary), '# Summary\n');
      assert.deepStrictEqual(indexed(p, typed).filter((plan) => plan.has_summary).map((plan) => plan.id), [idOf(file)]);
    });
  }

  test('a name without a plan number at its place has no unit', () => {
    const refused = ['setup-PLAN.md', 'PLAN.md', 'my-setup-PLAN.md', '05-setup-PLAN.md', 'setup-v2-PLAN.md', 'foo-1-PLAN.md',
      'PLAN-01-a.md-PLAN.md', '05-2fa-PLAN.md'];
    for (const file of refused) assert.strictEqual(planNames('05-x', file, [file]).unit, null, file);
    assert.strictEqual(planNames('02-01-x', '02-01-PLAN.md', ['02-01-PLAN.md']).unit, null);
  });

  test('a name that starts with the plan number alone is taken', () => {
    for (const [folder, file, unit] of [['05-x', '01-PLAN.md', '05-01'], ['05-x', '01-slug-PLAN.md', '05-01'],
      ['05-x', '05-PLAN.md', '05-05'], ['02-01-x', '01-PLAN.md', '02-01-01']]) {
      assert.strictEqual(planNames(folder, file, [file]).unit, unit, file);
    }
  });

  test('two ids never give one file name part', () => {
    const word = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,8}$/);
    const planFile = fc.tuple(fc.boolean(), word).map(([nested, name]) => (nested ? `plans/PLAN-1-${name}.md` : `PLAN-1-${name}.md-PLAN.md`));
    fc.assert(fc.property(planFile, planFile, (a, b) => {
      const [first, second] = [planNames('05-x', a, [a, b]), planNames('05-x', b, [a, b])];
      assert.strictEqual(first.file === second.file, first.id === second.id);
    }));
  });
});

describe('#7879: a plan set that a run takes', () => {
  const FOLDERS = ['01-x', '02-x', '03-x', '05-x', '03A-x', '23.1-x', '02-01-x', 'AUTH-1-x', 'AUTH-01-x', 'PRJ-03-x', 'CK-05-x'];
  const forms = (folder) => {
    const token = folder.replace(/-x$/, '');
    return [...new Set(['', `${token}-`, `${token.replace(/^[A-Z]+-/, '').replace(/^0(?=\d)/, '')}-`])];
  };
  const planSet = fc.constantFrom(...FOLDERS).chain((folder) => fc.tuple(fc.constant(folder), fc.uniqueArray(
    fc.tuple(fc.constantFrom('flat', 'nested', 'named'), fc.constantFrom(...forms(folder)),
      fc.constantFrom('1', '01', '02', '100', '1A', '1.1'), fc.constantFrom('', '-a', '-setup', '-plan', '-2024'))
      .map(([layout, prefix, number, slug]) => {
        if (layout === 'flat') return `${prefix}${number}${slug}-PLAN.md`;
        return layout === 'nested' ? `plans/PLAN-${number}${slug}.md` : `plans/myplan-PLAN-${number}.md`;
      }),
    { minLength: 1, maxLength: 4, selector: (file) => file.toLowerCase() },
  )));
  const matches = (unit, commitUnit) => new RegExp(planSubjectPattern(unit)).test(`feat(${commitUnit}): work`);

  test('units and SUMMARY names differ, each SUMMARY is its own plan, and a unit matches only its commits', () => {
    fc.assert(fc.property(planSet, planSet, ([folder, files], [otherFolder, otherFiles]) => {
      fc.pre(planNameRefusal(files, folder, files) === null);
      const names = files.map((file) => planNames(folder, file, files));
      for (const [i, one] of names.entries()) {
        assert.deepStrictEqual(findUnsummarizedPlans(files, [one.summary]), files.filter((file) => file !== files[i]), one.summary);
        assert.ok(matches(one.unit, one.unit), one.unit);
        for (const [j, two] of names.entries()) {
          if (i === j) continue;
          assert.notStrictEqual(one.summary.toLowerCase(), two.summary.toLowerCase());
          assert.ok(!matches(one.unit, two.unit), `${one.unit} matches ${two.unit}`);
        }
        if (otherFolder === folder || planNameRefusal(otherFiles, otherFolder, otherFiles) !== null) continue;
        for (const file of otherFiles) {
          const { unit } = planNames(otherFolder, file, otherFiles);
          assert.ok(!matches(one.unit, unit), `${one.unit} of ${folder} matches ${unit} of ${otherFolder}`);
        }
      }
    }));
  });
});

describe('#7879: two open plans with one commit unit or one SUMMARY', () => {
  for (const files of [['05-01-a-PLAN.md', '05-01-b-PLAN.md'], ['05-1-PLAN.md', '05-01-x-PLAN.md'],
    ['05-01-PLAN.md', 'plans/PLAN-01-setup.md']]) {
    test(`${files.join(' and ')}: the index, init and run dispatch refuse and name both`, (t) => {
      const p = started(t, files);
      const calls = [['phase-plan-index', '5', '--run', p.run], ['init', 'execute-phase', '5', '--run', p.run],
        ...files.map((file) => ['run', 'dispatch', '--run', p.run, '--plan', idOf(file)])];
      for (const args of calls) {
        const result = cli(p.dir, args);
        assert.notStrictEqual(result.exitCode, 0, `${args.join(' ')}: ${result.stdout}`);
        for (const file of files) assert.ok(result.stderr.includes(file), `${args.join(' ')}: ${result.stderr}`);
      }
      assert.strictEqual(indexed(p, '5').length, 2, 'the index without a run still lists them');
    });
  }

  test('a finished plan with the unit of an open one is named, with its hidden characters escaped', (t) => {
    const finished = '05-01-\u202e-PLAN.md';
    const open = '05-01-b';
    const p = started(t, [`${open}-PLAN.md`, finished]);
    fs.writeFileSync(path.join(p.phaseDir, finished.replace('PLAN', 'SUMMARY')), '# Summary\n');
    ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', open]);
    commit(p.dir, 'feat(05-01): work');
    for (const verb of ['safe-resume', 'plan-completion']) {
      const answer = ok(p.dir, ['check', verb, '--run', p.run, '--plan', open]);
      assert.ok(answer.message.includes('05-01-\\u202e'), `${verb}: ${answer.message}`);
      assert.ok(!answer.message.includes('\u202e'), verb);
    }
  });
});

describe('#7879: a nested plan from dispatch to SUMMARY', () => {
  const plan = 'plans/PLAN-01-setup.md';

  test('the SUMMARY at the printed path completes it, and the next start does not block', (t) => {
    const p = started(t, [plan]);
    const sent = ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', plan]);
    assert.deepStrictEqual([sent.unit, sent.summary_file, sent.file_part], ['05-01', 'plans/SUMMARY-01-setup.md', 'plans+PLAN-01-setup.md']);
    commit(p.dir, `feat(${sent.unit}): work`);
    fs.writeFileSync(path.join(p.phaseDir, sent.summary_file), '# Summary\n');
    assert.strictEqual(ok(p.dir, ['check', 'plan-completion', '--run', p.run, '--plan', plan]).state, 'complete');
    const next = start(p.dir, p.phase).run;
    assert.strictEqual(indexed(p, '5', ['--run', next])[0].has_summary, true);
    assert.strictEqual(ok(p.dir, ['check', 'safe-resume', '--run', next, '--plan', plan]).block, false);
  });
});

describe('#7879: the plans of a phase inside a milestone', () => {
  test('the SUMMARY of the first plan leaves the second open', (t) => {
    const p = started(t, ['02-01-01-PLAN.md', '02-01-02-PLAN.md'], '02-01-x');
    const sent = ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', '02-01-01']);
    assert.deepStrictEqual([sent.unit, sent.summary_file], ['02-01-01', '02-01-01-SUMMARY.md']);
    commit(p.dir, `feat(${sent.unit}): work`);
    fs.writeFileSync(path.join(p.phaseDir, sent.summary_file), '# Summary\n');
    assert.strictEqual(ok(p.dir, ['check', 'plan-completion', '--run', p.run, '--plan', '02-01-01']).state, 'complete');
    assert.deepStrictEqual(indexed(p, '2-01').map((plan) => plan.has_summary), [true, false]);
    assert.strictEqual(ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', '02-01-02']).unit, '02-01-02');
  });
});

describe('#7879: the number that a rename message proposes', () => {
  /** [folder, open plan files, finished plan files, the proposed name] */
  const CASES = [
    ['05-x', ['05-01-PLAN.md', 'PLAN.md'], ['05-07-PLAN.md'], '05-08-PLAN.md'],
    ['05-x', ['05-01-PLAN.md', 'plans/PLAN-02-y.md', 'PLAN.md'], [], '05-03-PLAN.md'],
    ['05-x', ['setup-PLAN.md'], ['05-02-PLAN.md'], '05-03-PLAN.md'],
    ['02-01-x', ['PLAN.md'], ['02-01-01-PLAN.md'], '02-01-02-PLAN.md'],
    ['02-01-x', ['setup-PLAN.md'], ['02-01-04-PLAN.md'], '02-01-05-PLAN.md'],
  ];
  for (const [folder, open, finished, proposed] of CASES) {
    test(`${folder} with ${open.join(', ')} and ${finished.length} finished: the index and init propose ${proposed}`, (t) => {
      const p = started(t, [...open, ...finished], folder);
      for (const file of finished) fs.writeFileSync(path.join(p.phaseDir, file.replace('PLAN', 'SUMMARY')), '# Summary\n');
      const typed = folder.replace(/-x$/, '');
      for (const args of [['phase-plan-index', typed, '--run', p.run], ['init', 'execute-phase', typed, '--run', p.run]]) {
        const refused = cli(p.dir, args);
        assert.notStrictEqual(refused.exitCode, 0, refused.stdout);
        assert.ok(refused.stderr.includes(`"${proposed}"`), `${args[0]}: ${refused.stderr}`);
      }
    });
  }

  test('a plan without a plan number is refused, never read as a plan without commits', (t) => {
    const p = started(t, ['setup-PLAN.md']);
    for (const args of [['run', 'dispatch'], ['check', 'safe-resume'], ['check', 'plan-completion']]) {
      const result = cli(p.dir, [...args, '--run', p.run, '--plan', 'setup']);
      assert.notStrictEqual(result.exitCode, 0, result.stdout);
      assert.match(result.stderr, /plan number/);
    }
  });
});

// The shell blocks build the name of a `.deletions` file from the plan id; the verb's rule is the reference.
describe('#7879: the file name part in the shell blocks', () => {
  const WORKFLOWS = path.join(__dirname, '..', 'gsd-core', 'workflows');
  const lines = [path.join(WORKFLOWS, 'execute-phase.md'), path.join(WORKFLOWS, 'execute-phase', 'steps', 'executor-isolation-dispatch.md')]
    .flatMap((file) => splitLines(fs.readFileSync(file, 'utf8')))
    .map((line) => line.trim())
    .filter((line) => /^(?:f|DECLARED)=.*\.deletions"$/.test(line));

  test('each block names the file of a nested plan as the verb does', { skip: process.platform === 'win32' }, (t) => {
    const p = project(t, { git: false });
    assert.ok(lines.length >= 4, `only ${lines.length} lines name a .deletions file`);
    const plan = 'plans/PLAN-01-setup.md';
    for (const line of lines) {
      const name = line.slice(0, line.indexOf('='));
      const script = path.join(p.dir, 'name.sh');
      fs.writeFileSync(script, ['WAVE_WORKTREE_MANIFEST=m', `plan_id='${plan}'`, line, `printf %s "$${name}"`].join('\n'));
      const result = runHook(script, [], { interpreter: 'bash', cwd: p.dir });
      assert.strictEqual(result.stdout, `m.${planNames('05-x', plan, [plan]).file}.deletions`, line);
    }
  });
});
