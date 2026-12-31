'use strict';

// #7879: one function gives the names of a plan (id, commit unit, SUMMARY file, file name part), so that the
// dispatch, the gates and the workflow cannot derive them by different rules.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const scanPhasePlans = require('../gsd-core/bin/lib/plan-scan.cjs');
const coreUtils = require('../gsd-core/bin/lib/core-utils.cjs');
const { planSubjectPattern } = require('../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { cli, ok, project, commit, start } = require('./helpers/execute-run.cjs');

const { planNames, planNameRefusal, planCompletion } = scanPhasePlans;
const FRONTMATTER = '---\nwave: 1\n---\n# Plan\n';

/**
 * Phase folder, the phase as `init` resolves it, then each plan as [file, unit, SUMMARY file].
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
  // `_` and `.` end a plan number too, as the index reads these names.
  ['05-x', '5', [
    ['05-1_setup-PLAN.md', '05-1', '05-1_setup-SUMMARY.md'],
    ['05-2.setup-PLAN.md', '05-2', '05-2.setup-SUMMARY.md'],
    ['plans/PLAN-03_setup.md', '05-03', 'plans/SUMMARY-03_setup.md'],
    ['plans/PLAN-04.x.md', '05-04', 'plans/SUMMARY-04.x.md'],
  ]],
  // A number word of a folder's slug is no part of the phase.
  ['05-10-tests', '5', [['05-01-PLAN.md', '05-01', '05-01-SUMMARY.md'], ['05-02-PLAN.md', '05-02', '05-02-SUMMARY.md']]],
  // The index does not pair `03-02-SUMMARY.md` with `02-PLAN.md`, so its SUMMARY has the plan's own words.
  ['03-24-hour-cache', '3', [['03-01-PLAN.md', '03-01', '03-01-SUMMARY.md'], ['02-PLAN.md', '03-02', '02-SUMMARY.md']]],
  ['05-2-1-migration', '5', [['05-01-PLAN.md', '05-01', '05-01-SUMMARY.md'], ['plans/PLAN-02.md', '05-02', 'plans/SUMMARY-02.md']]],
  ['05-80-20-cleanup', '5', [['05-01-PLAN.md', '05-01', '05-01-SUMMARY.md']]],
  ['05-24-7-support', '5', [['05-01-PLAN.md', '05-01', '05-01-SUMMARY.md']]],
  ['02-01-x', '2-01', [['02-PLAN.md', '02-01-02', '02-SUMMARY.md'], ['02-01-01-PLAN.md', '02-01-01', '02-01-01-SUMMARY.md']]],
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
    // Without a ROADMAP the folder alone does not say the phase, so the SUMMARY has the plan's own words.
    ['02-01-02-setup-PLAN.md', '02-01-02', '02-01-02-setup-SUMMARY.md'],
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
  // ADR-612 bracket convention: `PRJ.02` of the folder is the milestone, `05` the phase, however the phase is typed.
  // The fourth value is the resolved phase.
  ...['5', 'PRJ.02-05'].map((typed) => ['PRJ.02-05-login', typed,
    [['05-01-PLAN.md', '05-01', '05-01-SUMMARY.md'], ['05-02-PLAN.md', '05-02', '05-02-SUMMARY.md']], '05']),
];

/** Makes `p` a project of the bracket convention. */
function useBrackets(p) {
  fs.writeFileSync(path.join(p.planning, 'config.json'), JSON.stringify({ project_code: 'PRJ', phase_id_convention: 'bracket' }));
  fs.writeFileSync(path.join(p.planning, 'ROADMAP.md'), '# Roadmap\n\n## Milestone v2.0: x\n\n### Phase [PRJ.02] 05: login\n**Goal:** g\n');
  fs.writeFileSync(path.join(p.planning, 'STATE.md'), '---\nmilestone: v2.0\n---\n# State\n');
}

/** A resolved phase, as `planPhaseAt` of the locator gives it for a folder. */
const at = (dir, number) => ({ dir, number });
const idOf = (file) => (file.startsWith('plans/') ? file : file.replace(/-PLAN\.md$/, ''));
const summaryOfFile = (file) => file.replace('PLAN', 'SUMMARY');

function writeFiles(dir, files, content = FRONTMATTER) {
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
}

/** A project whose one phase `typed` has the folder `folder` and holds the given plan files. */
function phase(t, files, folder = '05-x', typed = folder.replace(/-x$/, '')) {
  const p = project(t, { phase: typed, plans: [] });
  const phaseDir = path.join(path.dirname(p.phaseDir), folder);
  if (phaseDir !== p.phaseDir) fs.renameSync(p.phaseDir, phaseDir);
  writeFiles(phaseDir, files);
  commit(p.dir, 'chore: plans');
  return { ...p, phaseDir };
}
const started = (t, files, folder, typed) => {
  const p = phase(t, files, folder, typed);
  return { ...p, run: start(p.dir, p.phase).run };
};
const indexed = (p, typed, extra = []) => ok(p.dir, ['phase-plan-index', typed, ...extra]).plans;
const finish = (p, files) => writeFiles(p.phaseDir, files.map(summaryOfFile), '# Summary\n');

describe('#7879: the names of a plan', () => {
  for (const [folder, typed, plans, resolved = typed] of PHASES) {
    const files = plans.map(([file]) => file);
    const label = `phase ${typed} in ${folder} with ${files[0]}`;

    test(`${label}: id, unit, SUMMARY file and file name part`, () => {
      for (const [file, unit, summary] of plans) {
        const id = idOf(file);
        assert.deepStrictEqual(planNames(at(folder, resolved), file, files), { id, unit, summary, file: id.replace('/', '+') }, file);
      }
    });

    test(`${label}: the run takes the plans, dispatches that unit, and each SUMMARY counts for its plan alone`, (t) => {
      const made = phase(t, files, folder, resolved);
      if (resolved !== typed) useBrackets(made);
      const p = { ...made, run: start(made.dir, typed).run };
      assert.strictEqual(indexed(p, typed, ['--run', p.run]).length, files.length);
      ok(p.dir, ['init', 'execute-phase', typed, '--run', p.run]);
      const [[file, unit, summary]] = plans;
      assert.strictEqual(ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', idOf(file)]).unit, unit);
      fs.writeFileSync(path.join(p.phaseDir, summary), '# Summary\n');
      assert.deepStrictEqual(indexed(p, typed).filter((plan) => plan.has_summary).map((plan) => plan.id), [idOf(file)]);
    });
  }

  test('a name without a plan number at its place has no unit', () => {
    const refused = ['setup-PLAN.md', 'PLAN.md', 'my-setup-PLAN.md', '05-setup-PLAN.md', 'setup-v2-PLAN.md', 'foo-1-PLAN.md',
      'PLAN-01-a.md-PLAN.md', '05-2fa-PLAN.md'];
    for (const file of refused) assert.strictEqual(planNames(at('05-x', '5'), file, [file]).unit, null, file);
    assert.strictEqual(planNames(at('02-01-x', '2-01'), '02-01-PLAN.md', ['02-01-PLAN.md']).unit, null);
  });

  test('a name that starts with the plan number alone is taken', () => {
    for (const [folder, typed, file, unit] of [['05-x', '5', '01-PLAN.md', '05-01'], ['05-x', '5', '01-slug-PLAN.md', '05-01'],
      ['05-x', '5', '05-PLAN.md', '05-05'], ['02-01-x', '2-01', '01-PLAN.md', '02-01-01']]) {
      assert.strictEqual(planNames(at(folder, typed), file, [file]).unit, unit, file);
    }
  });

  test('two ids never give one file name part', () => {
    const word = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,8}$/);
    const planFile = fc.tuple(fc.boolean(), word).map(([nested, name]) => (nested ? `plans/PLAN-1-${name}.md` : `PLAN-1-${name}.md-PLAN.md`));
    fc.assert(fc.property(planFile, planFile, (a, b) => {
      const [first, second] = [planNames(at('05-x', '5'), a, [a, b]), planNames(at('05-x', '5'), b, [a, b])];
      assert.strictEqual(first.file === second.file, first.id === second.id);
    }));
  });
});

describe('#7879: a plan set that a run takes', () => {
  /** [folder, resolved phase, the ways a file name can write it] */
  const FOLDERS = [
    ['01-x', '1', ['01-', '1-']], ['02-x', '2', ['02-']], ['05-x', '5', ['05-', '5-']], ['03A-x', '3A', ['03A-', '3A-']],
    ['23.1-x', '23.1', ['23.1-']], ['02-01-x', '2-01', ['02-01-', '2-01-']], ['AUTH-1-x', 'AUTH-1', ['AUTH-1-', '1-']],
    ['AUTH-01-x', 'AUTH-01', ['AUTH-01-']], ['PRJ-03-x', 'PRJ-03', ['PRJ-03-', '03-']], ['CK-05-x', 'CK-05', ['CK-05-', '05-']],
    ['05-10-tests', '5', ['05-', '5-']], ['03-24-hour-cache', '3', ['03-']], ['05-2-1-migration', '5', ['05-']],
    ['02-01-10-tests', '2-01', ['02-01-']], ['05-80-20-cleanup', '5', ['05-']], ['05-24-7-support', '5', ['05-']],
    ['PRJ.02-05-login', '05', ['05-', '5-']],
  ];
  /** [folder, the live plan files, the plan files with `status: superseded`] */
  const planSet = fc.constantFrom(...FOLDERS).chain((folder) => {
    const planFile = fc.tuple(fc.constantFrom('flat', 'nested', 'named'), fc.constantFrom('', ...folder[2]),
      fc.constantFrom('1', '01', '02', '100', '1A', '1.1'), fc.constantFrom('', '-a', '-setup', '-plan', '-2024', '_b', '.b'))
      .map(([layout, prefix, number, slug]) => {
        if (layout === 'flat') return `${prefix}${number}${slug}-PLAN.md`;
        return layout === 'nested' ? `plans/PLAN-${number}${slug}.md` : `plans/myplan-PLAN-${number}.md`;
      });
    return fc.uniqueArray(fc.tuple(planFile, fc.boolean()), { minLength: 1, maxLength: 4, selector: ([file]) => file.toLowerCase() })
      .map((entries) => [folder, entries.filter(([, retired], i) => i === 0 || !retired).map(([file]) => file),
        entries.filter(([, retired], i) => i > 0 && retired).map(([file]) => file)]);
  });
  const matches = (unit, commitUnit) => new RegExp(planSubjectPattern(unit)).test(`feat(${commitUnit}): work`);
  const open = (dir) => {
    const scan = scanPhasePlans(dir);
    return planCompletion(dir, scan.planFiles, scan.summaryFiles).incompletePlans;
  };

  test('units and SUMMARY names differ, each SUMMARY closes its own plan, and a unit matches only its commits', (t) => {
    const root = createTempDir('gsd-7879-names-');
    t.after(() => cleanup(root));
    let made = 0;
    let taken = 0;
    let runs = 0;
    const write = (folder, files, retired) => {
      const dir = path.join(root, String(++made), folder);
      fs.mkdirSync(dir, { recursive: true });
      writeFiles(dir, files);
      writeFiles(dir, retired, '---\nstatus: superseded\n---\n# Plan\n');
      return dir;
    };
    fc.assert(fc.property(planSet, planSet, ([[folder, typed], files, retired], [[otherFolder, otherTyped], otherFiles]) => {
      const dir = write(folder, files, retired);
      runs += 1;
      if (planNameRefusal(at(dir, typed)) !== null) return;
      taken += 1;
      const names = files.map((file) => planNames(at(dir, typed), file, files));
      for (const [i, one] of names.entries()) {
        const summary = path.join(dir, one.summary);
        fs.writeFileSync(summary, '# Summary\n');
        assert.deepStrictEqual(open(dir).sort(), files.filter((file) => file !== files[i]).sort(), one.summary);
        fs.unlinkSync(summary);
        assert.ok(matches(one.unit, one.unit), one.unit);
        for (const [j, two] of names.entries()) {
          if (i === j) continue;
          assert.notStrictEqual(one.summary.toLowerCase(), two.summary.toLowerCase());
          assert.ok(!matches(one.unit, two.unit), `${one.unit} matches ${two.unit}`);
        }
        if (typed.replace(/^0/, '') === otherTyped.replace(/^0/, '')) continue;
        for (const file of otherFiles) {
          const { unit } = planNames(at(otherFolder, otherTyped), file, otherFiles);
          if (unit !== null) assert.ok(!matches(one.unit, unit), `${one.unit} of ${folder} matches ${unit} of ${otherFolder}`);
        }
      }
    }));
    // Without accepted sets the property would hold nothing.
    assert.ok(taken * 4 >= runs, `only ${taken} of ${runs} generated sets were taken`);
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
        for (const file of files) assert.ok(result.json.message.includes(file), `${args.join(' ')}: ${result.stderr}`);
        // The rename changes the id and, with it, what the commits and `depends_on` of the plan say.
        assert.match(result.json.message, /commits of "05-0?1"/, args.join(' '));
        assert.match(result.json.message, /depends_on/, args.join(' '));
      }
      assert.strictEqual(indexed(p, '5').length, 2, 'the index without a run still lists them');
    });
  }

  test('beside a finished plan of the same unit, the open plan is the one to rename', (t) => {
    const p = started(t, ['05-01-PLAN.md', '05-01-a-PLAN.md']);
    finish(p, ['05-01-a-PLAN.md']);
    for (const args of [['phase-plan-index', '5', '--run', p.run], ['run', 'dispatch', '--run', p.run, '--plan', '05-01'],
      ['run', 'dispatch', '--run', p.run, '--plan', '05-01-a']]) {
      const result = cli(p.dir, args);
      assert.notStrictEqual(result.exitCode, 0, result.stdout);
      assert.match(result.json.message, /Rename the open plan "05-01-PLAN\.md"/, args.join(' '));
      assert.match(result.json.message, /05-01-a-PLAN\.md/, args.join(' '));
      // The commits under the shared unit can be the work of the open plan.
      assert.match(result.json.message, /write its SUMMARY under the new name, or do the work again/, args.join(' '));
    }
  });

  test('a superseded plan does not count: its number and its SUMMARY name stay free for the plan that replaces it', (t) => {
    const p = started(t, ['07-01-PLAN.md'], '07-x');
    writeFiles(p.phaseDir, ['07-01-old-PLAN.md'], '---\nstatus: superseded\n---\n# Plan\n');
    assert.strictEqual(indexed(p, '7', ['--run', p.run]).length, 1);
    const sent = ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', '07-01']);
    assert.deepStrictEqual([sent.unit, sent.summary_file], ['07-01', '07-01-SUMMARY.md']);
  });

  // A superseded plan shares its number with the plan that replaces it, whichever of the two left a SUMMARY.
  for (const summary of ['07-01-SUMMARY.md', '07-01-old-SUMMARY.md']) {
    test(`with ${summary}, a superseded plan given by name is refused as superseded by every verb that takes it`, (t) => {
      const p = started(t, ['07-01-PLAN.md'], '07-x');
      writeFiles(p.phaseDir, ['07-01-old-PLAN.md'], '---\nstatus: superseded\n---\n# Plan\n');
      writeFiles(p.phaseDir, [summary], '# Summary\n');
      for (const args of [['run', 'dispatch'], ['check', 'safe-resume'], ['check', 'plan-completion']]) {
        const refused = cli(p.dir, [...args, '--run', p.run, '--plan', '07-01-old']);
        assert.notStrictEqual(refused.exitCode, 0, `${args[1]}: ${refused.stdout}`);
        assert.match(refused.json.message, /"07-01-old-PLAN\.md" is superseded/, args[1]);
        assert.doesNotMatch(refused.json.message, /Rename/, args[1]);
      }
      const isolation = ok(p.dir, ['check', 'plan-isolation', '--run', p.run, '--plan', '07-01-old']);
      assert.strictEqual(isolation.block, true);
      assert.match(isolation.message, /"07-01-old-PLAN\.md" is superseded/);
    });
  }

  test('a finished plan with the unit of an open one is named, with its hidden characters escaped', (t) => {
    const finished = '05-01-\u202e-PLAN.md';
    const open = '05-01-b';
    const p = started(t, [`${open}-PLAN.md`]);
    ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', open]);
    writeFiles(p.phaseDir, [finished]);
    finish(p, [finished]);
    const refused = cli(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', open]);
    assert.ok(refused.json.message.includes('05-01-\\u202e') && !refused.stderr.includes('\u202e'), refused.stderr);
    commit(p.dir, 'feat(05-01): work');
    for (const verb of ['safe-resume', 'plan-completion']) {
      const answer = ok(p.dir, ['check', verb, '--run', p.run, '--plan', open]);
      assert.ok(answer.message.includes('05-01-\\u202e'), `${verb}: ${answer.message}`);
      assert.ok(!answer.message.includes('\u202e'), verb);
    }
  });
});

// The index pairs `01-01-SUMMARY.md` with every plan of the id 01-01, so a plan added later reads as done.
describe('#7879: a SUMMARY that counts for two plan files', () => {
  const files = ['01-01-a-PLAN.md', '01-01-b-PLAN.md'];
  const shared = (t, extra = []) => {
    const p = started(t, files, '01-x');
    writeFiles(p.phaseDir, ['01-01-SUMMARY.md', ...extra], '# Summary\n');
    return p;
  };
  const warnings = (p, args) => (ok(p.dir, ['phase-plan-index', '1', ...args]).warnings ?? []).filter((w) => w.includes('01-01-SUMMARY.md'));

  test('the index of a run names both plans and the SUMMARY, and stops nothing', (t) => {
    const p = shared(t);
    const [warning, ...more] = warnings(p, ['--run', p.run]);
    assert.deepStrictEqual(more, []);
    for (const file of files) assert.ok(warning.includes(file), warning);
    assert.deepStrictEqual(warnings(p, []), [], 'without a run nothing changes');
  });

  test('plans that each have a SUMMARY of their own are not reported', (t) => {
    const p = shared(t, files.map(summaryOfFile));
    assert.deepStrictEqual(warnings(p, ['--run', p.run]), []);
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

// A plan of a phase inside a milestone has a three-part id: `02-01-02`. Read as `02-01`, its id is the phase, so one
// `02-01-SUMMARY.md` finished every plan of the phase and `02-01-02-SUMMARY.md` did not finish a plan with a slug.
describe('#7879: the SUMMARY files of a plan with a three-part id', () => {
  const { extractCanonicalPlanId, findUnsummarizedPlans } = coreUtils;

  // [file, the id that the release reads]
  const TWO_PART = [
    ['68-01-PLAN.md', '68-01'], ['68-01-scaffolding-PLAN.md', '68-01'], ['68-01-02-refactor-PLAN.md', '68-01'],
    ['68-01-24-PLAN.md', '68-01'], ['14-06-2026-photos-PLAN.md', '14-06'], ['03-01-24-hour-cache-PLAN.md', '03-01'],
    ['10-01A-auth-setup-PLAN.md', '10-01A'], ['3A-01-02-x-PLAN.md', '3A-01'], ['03A-01-setup-PLAN.md', '03A-01'],
    ['05.1-01-02-y-PLAN.md', '05.1-01'], ['AUTH-1-01-02-setup-PLAN.md', '01-02'], ['PRJ-03-02-setup-PLAN.md', '03-02'],
    ['05-01-02-x-PLAN.md', '05-01'], ['05-10-PLAN.md', '05-10'], ['05-100-PLAN.md', '05-100'], ['46-6-rs-PLAN.md', '46-6-rs'],
  ];
  // The pairing functions take the resolved phase. The tests give its number.
  const phaseNumbered = (number) => ({ number });

  test('for a phase that is not inside a milestone, and without a phase, each file reads as in the release', () => {
    for (const [name, id] of TWO_PART) {
      for (const number of ['68', '05', '3A', '05.1', 'AUTH-1', 'PRJ-03']) {
        assert.equal(extractCanonicalPlanId(name, phaseNumbered(number)), id, `${number} ${name}`);
      }
      assert.equal(extractCanonicalPlanId(name, null), id, name);
    }
    assert.equal(extractCanonicalPlanId('02-01-02-PLAN.md', null), '02-01');
  });

  test('for a phase inside a milestone, the id keeps the whole plan number', () => {
    for (const [number, name, id] of [
      ['02-01', '02-01-02-PLAN.md', '02-01-02'], ['02-01', '02-01-02-setup-PLAN.md', '02-01-02'],
      ['02-01', '02-01-02_setup-PLAN.md', '02-01-02'], ['02-01', '02-01-02.setup-PLAN.md', '02-01-02'],
      ['02-01', '02-01-100-x-PLAN.md', '02-01-100'], ['02-01', '02-01-101-y-PLAN.md', '02-01-101'],
      ['02-01', '02-01-24-hour-PLAN.md', '02-01-24'], ['02-01', '02-01-02A-PLAN.md', '02-01-02A'],
      ['02-01', '02-01-2-setup-PLAN.md', '02-01-2'], ['02-01', '2-01-02-PLAN.md', '2-01-02'],
      ['2-01', '02-01-02-PLAN.md', '02-01-02'], ['PRJ-02-01', 'PRJ-02-01-03-api-PLAN.md', '02-01-03'],
      ['02-01', '02-01-02-SUMMARY.md', '02-01-02'],
      // A file that does not start with the phase reads as in the release.
      ['02-01', '02-PLAN.md', '02'], ['02-01', '02-01-PLAN.md', '02-01'], ['05-10', '05-01-02-x-PLAN.md', '05-01'],
    ]) assert.equal(extractCanonicalPlanId(name, phaseNumbered(number)), id, `${number} ${name}`);
  });

  test('02-01-02-SUMMARY.md finishes the plan 02-01-02 with a slug, and 02-01-SUMMARY.md finishes no plan', () => {
    const plans = ['02-01-02-setup-PLAN.md', '02-01-03-api-PLAN.md'];
    assert.deepStrictEqual(findUnsummarizedPlans(plans, ['02-01-02-SUMMARY.md'], phaseNumbered('02-01')), [plans[1]]);
    assert.deepStrictEqual(findUnsummarizedPlans(plans, ['02-01-SUMMARY.md'], phaseNumbered('02-01')), plans);
  });

  test('no file reads as a plan of another phase, and one SUMMARY never finishes two plans', () => {
    /** [the phase as its plan files write it, whether the phase is inside a milestone] */
    const PHASES_OF_FILES = [
      ['02-01', true], ['2-01', true], ['03A-01', true], ['68', false], ['03A', false], ['05.1', false], ['AUTH-1', false],
    ];
    const plan = fc.tuple(fc.integer({ min: 1, max: 1200 }), fc.constantFrom('', '-a', '-setup', '-2024', '-24-hour', '-02-refactor'));
    // Distinct modulo 99, so the two-digit numbers below are distinct too.
    fc.assert(fc.property(fc.constantFrom(...PHASES_OF_FILES), fc.uniqueArray(plan, { minLength: 2, maxLength: 4, selector: ([n]) => n % 99 }),
      ([phase, inMilestone], drawn) => {
        // A two-part id of the release has at most two digits in its plan number.
        const numbers = drawn.map(([n]) => String(inMilestone ? n : (n % 99) + 1).padStart(2, '0'));
        const plans = drawn.map(([, slug], i) => `${phase}-${numbers[i]}${slug}-PLAN.md`);
        for (const [i, name] of plans.entries()) {
          assert.equal(extractCanonicalPlanId(name, phaseNumbered(phase)),
            inMilestone ? `${phase}-${numbers[i]}` : extractCanonicalPlanId(name, null), `${phase} ${name}`);
        }
        const summaries = [`${phase}-SUMMARY.md`,
          ...plans.flatMap((name, i) => [name.replace('-PLAN', '-SUMMARY'), `${phase}-${numbers[i]}-SUMMARY.md`])];
        for (const summary of summaries) {
          assert.ok(plans.length - findUnsummarizedPlans(plans, [summary], phaseNumbered(phase)).length <= 1,
            `${summary} beside ${plans.join(', ')}`);
        }
      }));
  });

  // A caller that has only a folder gets the phase from the locator, which asks the ROADMAP: `05-10-tests` is phase 5
  // with the slug "10-tests" or phase 5-10, and only the ROADMAP says which. Where it does not, the release reads.
  /** [folder, typed phase, roadmap phases, plans, SUMMARY files, has_summary of each plan in file order] */
  const FOLDER_CASES = [];
  for (const [folder, typed, entry, plans, summaries] of [
    ['05-10-tests', '5', '5', ['05-01-PLAN.md', '05-02-x-PLAN.md', '05-10-2-x-PLAN.md'],
      ['05-01-SUMMARY.md', '05-02-SUMMARY.md', '05-10-SUMMARY.md']],
    ['03-10-tests', '3', '3', ['03-10-02-fix-PLAN.md'], ['03-10-SUMMARY.md']],
    ['68-x', '68', '68', ['68-01-24-PLAN.md'], ['68-01-SUMMARY.md']],
  ]) {
    for (const roadmap of [[entry], []]) FOLDER_CASES.push([folder, typed, roadmap, plans, summaries, plans.map(() => true)]);
  }
  const MILESTONE_PLANS = ['02-01-02-PLAN.md', '02-01-24-hour-PLAN.md'];
  FOLDER_CASES.push(
    ['02-01-m', '2-01', ['2-01'], MILESTONE_PLANS, ['02-01-SUMMARY.md'], [false, false]],
    ['02-01-m', '2-01', ['2-01'], MILESTONE_PLANS, ['02-01-02-SUMMARY.md'], [true, false]],
    ['02-01-m', '2-01', [], MILESTONE_PLANS, ['02-01-SUMMARY.md'], [true, true]],
    // The plan 10 of phase 5 beside the folder's slug.
    ['05-10-tests', '5', ['5'], ['05-01-PLAN.md', '05-02-PLAN.md', '05-10-PLAN.md'], ['05-02-SUMMARY.md', '05-10-SUMMARY.md'],
      [false, true, true]],
    // The ROADMAP declares 5-10 alone: the folder is that phase, and `05-10-SUMMARY.md` names no plan of it.
    ['05-10-tests', '5-10', ['5-10'], ['05-10-2-x-PLAN.md'], ['05-10-SUMMARY.md'], [false]],
    // Both phases are declared, so the name stays ambiguous.
    ['05-10-tests', '5', ['5', '5-10'], ['05-10-2-x-PLAN.md'], ['05-10-SUMMARY.md'], [true]],
  );
  for (const [folder, typed, roadmap, plans, summaries, expected] of FOLDER_CASES) {
    test(`${folder} with the ROADMAP phases [${roadmap.join(', ')}] and ${summaries.join(', ')}: ${expected.join(', ')}`, (t) => {
      const root = createTempDir('gsd-7879-folder-');
      t.after(() => cleanup(root));
      const planning = path.join(root, '.planning');
      writeFiles(path.join(planning, 'phases', folder), plans);
      writeFiles(path.join(planning, 'phases', folder), summaries, '# Summary\n');
      writeFiles(planning, ['config.json'], '{}\n');
      if (roadmap.length > 0) {
        writeFiles(planning, ['ROADMAP.md'], `# Roadmap\n\n${roadmap.map((n) => `### Phase ${n}: x\n**Goal:** g\n`).join('\n')}`);
      }
      assert.deepStrictEqual(ok(root, ['phase-plan-index', typed]).plans.map((plan) => plan.has_summary), expected);
    });
  }
});

describe('#7879: which ROADMAP entries decide the phase of a folder', () => {
  const { planPhaseOfDir } = require('../gsd-core/bin/lib/phase-locator.cjs');

  const state = '---\nmilestone: v2.0\n---\n# State\n';
  const current = '## v2.0 Now\n\n### Phase 2-01: x\n**Goal:** g\n';
  const roadmapOf = (before, after = '') => `# Roadmap\n\n${before}\n${current}\n${after}`;
  const shipped = '<details>\n<summary>v1.0 Shipped</summary>\n\n- [x] Phase 2: Billing\n\n### Phase 2: Billing\n\n</details>\n';

  /** The planning folder of a new project with this ROADMAP, and the number read for `folder` under `phases`. */
  function read(t, files, folder = path.join('phases', '02-01-m')) {
    const root = createTempDir('gsd-7879-window-');
    t.after(() => cleanup(root));
    const planning = path.join(root, '.planning');
    for (const [name, content] of Object.entries(files)) writeFiles(planning, [name], content);
    const dir = path.join(planning, folder);
    fs.mkdirSync(dir, { recursive: true });
    return { planning, number: () => planPhaseOfDir(dir)?.number ?? null };
  }

  for (const [title, before, after] of [
    ['a heading in an HTML comment', '<!-- ### Phase 2: Y -->\n', ''],
    ['a heading in a comment of several lines', '<!--\n### Phase 2: Y\n-->\n', ''],
    ['a heading in a code fence', '```\n### Phase 2: Y\n```\n', ''],
    ['a shipped entry in the details block of an earlier milestone', shipped, ''],
    ['a phase of a later milestone', '', '## v3.0 Later\n\n### Phase 2: Y\n'],
  ]) {
    test(`${title} does not declare phase 2`, (t) => {
      const p = read(t, { 'ROADMAP.md': roadmapOf(before, after), 'STATE.md': state });
      assert.equal(p.number(), '02-01');
    });
  }

  test('phase 2 of the current milestone leaves the name ambiguous, and a write is read by the next call', (t) => {
    const p = read(t, { 'ROADMAP.md': roadmapOf(''), 'STATE.md': state });
    assert.equal(p.number(), '02-01');
    writeFiles(p.planning, ['ROADMAP.md'], `${roadmapOf('')}\n### Phase 2: Y\n`);
    assert.equal(p.number(), null);
    writeFiles(p.planning, ['ROADMAP.md'], roadmapOf(''));
    assert.equal(p.number(), '02-01');
  });

  const later = '---\nmilestone: v3.0\n---\n# State\n';

  // The folder of a finished milestone stays in `phases/`, so its own number counts from the whole ROADMAP.
  test('a folder of an earlier milestone keeps its phase, and a new STATE.md is read by the next call', (t) => {
    const p = read(t, { 'ROADMAP.md': roadmapOf('', '## v3.0 Later\n\n### Phase 2: Y\n'), 'STATE.md': state });
    assert.equal(p.number(), '02-01');
    writeFiles(p.planning, ['STATE.md'], later);
    assert.equal(p.number(), null);
    writeFiles(p.planning, ['ROADMAP.md'], roadmapOf('', '## v3.0 Later\n\n### Phase 3-01: z\n'));
    assert.equal(p.number(), '02-01');
  });

  for (const [title, inside] of [
    ['a comment of three lines in the current milestone', '<!--\n### Phase 2: example\n-->\n'],
    ['an unclosed comment before the phases', '<!-- a note\n'],
    ['an unclosed comment before a heading of the example', '<!--\n'],
  ]) {
    test(`${title} declares no phase 2 and hides no phase`, (t) => {
      const content = `# Roadmap\n\n## v2.0 Now\n\n${inside}\n### Phase 2-01: x\n**Goal:** g\n`;
      assert.equal(read(t, { 'ROADMAP.md': content, 'STATE.md': state }).number(), '02-01');
    });
  }

  test('a comment opener in inline code hides no phase below it', (t) => {
    const content = '# Roadmap\n\n## v2.0 Now\n\nMark a note with `<!--`.\n\n### Phase 2-01: x\n**Goal:** g\n\n<!-- a -->\n';
    assert.equal(read(t, { 'ROADMAP.md': content, 'STATE.md': state }).number(), '02-01');
  });

  test('a comment of three lines in an archived roadmap declares no phase 2', (t) => {
    const p = read(t, { 'milestones/v1.0-ROADMAP.md': '# R\n\n<!--\n### Phase 2: example\n-->\n\n### Phase 2-01: x\n' },
      path.join('milestones', 'v1.0-phases', '02-01-m'));
    assert.equal(p.number(), '02-01');
  });

  test('the STATE.md of the folder that was asked for decides, whatever GSD_PROJECT says', (t) => {
    const before = process.env.GSD_PROJECT;
    t.after(() => (before === undefined ? delete process.env.GSD_PROJECT : (process.env.GSD_PROJECT = before)));
    const p = read(t, { 'ROADMAP.md': roadmapOf('', '## v3.0 Later\n\n### Phase 2: Y\n'), 'STATE.md': state,
      'other/STATE.md': later });
    process.env.GSD_PROJECT = 'other';
    assert.equal(p.number(), '02-01');
  });

  test('a planning folder given by its real path behind a linked .planning is read the same way', (t) => {
    const root = createTempDir('gsd-7879-linked-');
    t.after(() => cleanup(root));
    const store = path.join(root, 'store');
    const dir = path.join(store, 'phases', '02-01-m');
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(store, path.join(root, '.planning'), 'junction');
    writeFiles(store, ['ROADMAP.md'], roadmapOf(shipped));
    writeFiles(store, ['STATE.md'], state);
    assert.equal(planPhaseOfDir(dir)?.number, '02-01');
  });

  const { classifyMilestoneScalar, MILESTONE_SCALAR_MAX_LENGTH: max } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
  for (const [length, named] of [[max - 1, true], [max, true], [max + 1, false]]) {
    test(`a milestone value of ${length} characters names ${named ? 'its' : 'no'} milestone`, () => {
      const value = `v${'2'.repeat(length - 1)}`;
      assert.deepStrictEqual(classifyMilestoneScalar(value), { explicitNull: false, version: named ? value : null });
    });
  }

  test('a milestone value of 150 KB gives an answer', (t) => {
    const p = read(t, { 'ROADMAP.md': roadmapOf(''), 'STATE.md': `---\nmilestone: ${'v'.repeat(150 * 1024)}\n---\n# State\n` });
    assert.equal(p.number(), '02-01');
  });

  test('an archived folder is read with the roadmap file of its archive', (t) => {
    const p = read(t, {
      'ROADMAP.md': '# Roadmap\n\n## v2.0 Now\n\n### Phase 3: z\n',
      'STATE.md': state,
      'milestones/v1.0-ROADMAP.md': '# Roadmap\n\n<!-- ### Phase 2: Y -->\n\n### Phase 2-01: x\n',
    }, path.join('milestones', 'v1.0-phases', '02-01-m'));
    assert.equal(p.number(), '02-01');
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
    // The proposed number is one that no plan file has, also at the limit of the numbers that are counted on from.
    ['05-x', ['05-9998-PLAN.md', 'PLAN.md'], [], '05-9999-PLAN.md'],
    ['05-x', ['05-9999-PLAN.md', 'PLAN.md'], [], '05-10000-PLAN.md'],
    ['05-x', ['05-9999-PLAN.md', '05-10000-PLAN.md', 'PLAN.md'], [], '05-10001-PLAN.md'],
    // A number too long to be a plan number is not counted.
    ['05-x', ['05-99999999999999999999999-PLAN.md', 'PLAN.md'], [], '05-01-PLAN.md'],
  ];
  for (const [folder, open, finished, proposed] of CASES) {
    test(`${folder} with ${open.join(', ')} and ${finished.length} finished: the index and init propose ${proposed}`, (t) => {
      const p = started(t, [...open, ...finished], folder);
      finish(p, finished);
      const typed = folder.replace(/-x$/, '');
      for (const args of [['phase-plan-index', typed, '--run', p.run], ['init', 'execute-phase', typed, '--run', p.run]]) {
        const refused = cli(p.dir, args);
        assert.notStrictEqual(refused.exitCode, 0, refused.stdout);
        assert.ok(refused.json.message.includes(`"${proposed}"`), `${args[0]}: ${refused.stderr}`);
        assert.match(refused.json.message, /depends_on/, args[0]);
      }
    });
  }

  // A SUMMARY without a plan would count for a plan that takes its number, which then never runs.
  for (const [folder, plans, left, proposed] of [
    ['01-x', ['01-02-PLAN.md', 'foo-PLAN.md'], ['01-03-SUMMARY.md'], '01-04-PLAN.md'],
    ['05-x', ['05-01-PLAN.md', 'setup-PLAN.md'], ['05-02-old-SUMMARY.md', 'plans/SUMMARY-03-x.md'], '05-04-PLAN.md'],
  ]) {
    test(`with the left-over ${left.join(', ')}, the proposed name is ${proposed}`, (t) => {
      const p = started(t, plans, folder);
      writeFiles(p.phaseDir, left, '# Summary\n');
      const refused = cli(p.dir, ['phase-plan-index', folder.replace(/-x$/, ''), '--run', p.run]);
      assert.notStrictEqual(refused.exitCode, 0, refused.stdout);
      assert.ok(refused.json.message.includes(`"${proposed}"`), refused.json.message);
    });
  }

  test('a proposed name has no plan and no SUMMARY: the renamed plan is open', (t) => {
    const root = createTempDir('gsd-7879-free-');
    t.after(() => cleanup(root));
    let made = 0;
    const file = (kind) => fc.tuple(fc.constantFrom('', '05-', '5-'), fc.constantFrom('1', '01', '2', '03', '9999', '10000'),
      fc.constantFrom('', '-a', '-old', '-2024')).map(([prefix, number, slug]) => `${prefix}${number}${slug}-${kind}.md`);
    const set = (kind) => fc.uniqueArray(fc.oneof(file(kind), fc.constantFrom('1', '03').map((n) => `plans/${kind}-${n}-x.md`)),
      { maxLength: 4, selector: (name) => name.toLowerCase() });
    fc.assert(fc.property(set('PLAN'), set('SUMMARY'), (plans, summaries) => {
      const dir = path.join(root, String(++made), '05-x');
      fs.mkdirSync(dir, { recursive: true });
      writeFiles(dir, [...plans, 'setup-PLAN.md']);
      writeFiles(dir, summaries, '# Summary\n');
      const [, proposed] = /Rename it to "([^"]+)"/.exec(planNameRefusal(at(dir, '5'), 'setup-PLAN.md'));
      assert.ok(!fs.existsSync(path.join(dir, proposed)), proposed);
      fs.renameSync(path.join(dir, 'setup-PLAN.md'), path.join(dir, proposed));
      const scan = scanPhasePlans(dir);
      assert.ok(planCompletion(dir, scan.planFiles, scan.summaryFiles).incompletePlans.includes(proposed),
        `${proposed} beside ${summaries.join(', ')}`);
    }));
  });

  test('a plan without a plan number is refused, never read as a plan without commits', (t) => {
    const p = started(t, ['setup-PLAN.md']);
    for (const args of [['run', 'dispatch'], ['check', 'safe-resume'], ['check', 'plan-completion']]) {
      const result = cli(p.dir, [...args, '--run', p.run, '--plan', 'setup']);
      assert.notStrictEqual(result.exitCode, 0, result.stdout);
      assert.match(result.stderr, /plan number/);
    }
  });
});

// The clock says nothing here: the work is the number of times the SUMMARY names of a plan are worked out.
describe('#7879: the cost of the name check', () => {
  for (const count of [40, 80]) {
    test(`${count} open plans: the SUMMARY names of each plan are worked out once`, (t) => {
      const root = createTempDir('gsd-7879-cost-');
      t.after(() => cleanup(root));
      const dir = path.join(root, '05-x');
      fs.mkdirSync(dir);
      writeFiles(dir, Array.from({ length: count }, (_, i) => `05-${i + 1}-PLAN.md`));
      const candidates = t.mock.method(coreUtils, 'summaryCandidates');
      const pairings = t.mock.method(coreUtils, 'findUnsummarizedPlans');
      assert.strictEqual(planNameRefusal(at(dir, '5')), null);
      assert.strictEqual(candidates.mock.callCount(), count);
      assert.ok(pairings.mock.callCount() <= 2, `${pairings.mock.callCount()} pairing calls`);
    });
  }
});

// A worker of an earlier session: its unit is in the worker record, and no dispatch of this session holds it.
describe('#7879: the commit unit of a recorded worker', () => {
  const record = (p, unit) => cli(p.dir, ['worktree.worker-record', '--path', path.join(p.dir, 'wt'), '--pid', String(process.pid),
    '--plan', '01', '--summary-path', path.join(p.phaseDir, '05-01-SUMMARY.md'), '--unit', unit]);

  test('worker-record keeps the unit and worker-status gives it back', (t) => {
    const p = phase(t, ['05-01-PLAN.md']);
    const written = record(p, '05-01');
    assert.strictEqual(written.exitCode, 0, written.stderr);
    const status = ok(p.dir, ['worktree.worker-status', '--path', path.join(p.dir, 'wt')]);
    assert.ok(JSON.stringify(status).includes('"unit":"05-01"'), JSON.stringify(status));
  });

  for (const unit of ['{unit}', 'null', 'undefined', '', '--all-branches', '.*']) {
    test(`worker-record refuses the unit "${unit}" and writes no record`, (t) => {
      const p = phase(t, ['05-01-PLAN.md']);
      assert.notStrictEqual(record(p, unit).exitCode, 0);
      assert.ok(!fs.existsSync(`${path.join(p.dir, 'wt')}.worker.json`));
    });
  }

  // The record is a file beside the worktree, so what it says is checked again when it is read.
  for (const unit of ['--all-branches', ['a'], '.*', '{unit}', 'null', '']) {
    test(`worker-status reads a record with the unit ${JSON.stringify(unit)} as unreadable`, (t) => {
      const p = phase(t, ['05-01-PLAN.md']);
      const worktree = path.join(p.dir, 'wt');
      fs.writeFileSync(`${worktree}.worker.json`, JSON.stringify({ agentId: 'wt', pid: process.pid, plan: '01', unit,
        worktreePath: worktree, summaryPath: path.join(p.phaseDir, '05-01-SUMMARY.md'), logFile: '', startedAt: '2026-01-01T00:00:00Z',
        state: 'running', exitCode: null, note: '', completedAt: null }));
      for (const where of [['--path', worktree], ['--root', p.dir]]) {
        const [worker] = ok(p.dir, ['worktree.worker-status', ...where]).workers;
        assert.deepStrictEqual([worker.state, worker.needsReconciliation, worker.unit], ['unreadable', true, undefined], where[0]);
      }
    });
  }

  test('evaluation-scope refuses a unit that is no unit, and never answers with no commits', (t) => {
    const p = started(t, ['05-01-PLAN.md']);
    for (const unit of ['{unit}', 'null', 'undefined', '05-{plan_padded}']) {
      const result = cli(p.dir, ['check', 'evaluation-scope', '--plan', unit, '--commits-only', '--raw', '--run', p.run]);
      assert.notStrictEqual(result.exitCode, 0, `${unit}: ${result.stdout}`);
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
      assert.strictEqual(result.stdout, `m.${planNames(at('05-x', '5'), plan, [plan]).file}.deletions`, line);
    }
  });
});
