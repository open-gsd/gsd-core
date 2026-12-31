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
const { planNames } = require('../gsd-core/bin/lib/plan-scan.cjs');
const { cli, ok, project, commit, start } = require('./helpers/execute-run.cjs');

const FRONTMATTER = '---\nwave: 1\n---\n# Plan\n';

/** [plan file, id, unit, SUMMARY file, file name part] in phase 05. */
const FORMS = [
  ['05-01-PLAN.md', '05-01', '05-01', '05-01-SUMMARY.md', '05-01'],
  ['05-02-setup-PLAN.md', '05-02-setup', '05-02', '05-02-SUMMARY.md', '05-02-setup'],
  ['plans/PLAN-01-setup.md', 'plans/PLAN-01-setup.md', '05-01', 'plans/SUMMARY-01-setup.md', 'plans+PLAN-01-setup.md'],
  ['plans/01-PLAN-03-y.md', 'plans/01-PLAN-03-y.md', '05-03', 'plans/01-SUMMARY-03-y.md', 'plans+01-PLAN-03-y.md'],
  ['plans/PLAN-1A-x.md', 'plans/PLAN-1A-x.md', '05-1A', 'plans/SUMMARY-1A-x.md', 'plans+PLAN-1A-x.md'],
];

/** A phase 05 that holds the given plan files. */
function phase(t, files) {
  const p = project(t, { phase: '05', plans: [] });
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(p.phaseDir, file)), { recursive: true });
    fs.writeFileSync(path.join(p.phaseDir, file), FRONTMATTER);
  }
  commit(p.dir, 'chore: plans');
  return p;
}
const started = (t, files) => {
  const p = phase(t, files);
  return { ...p, run: start(p.dir, p.phase).run };
};

describe('#7879: the names of a plan', () => {
  for (const [file, id, unit, summary, part] of FORMS) {
    test(`${file}: its names, and the index pairs the SUMMARY of that name`, (t) => {
      assert.deepStrictEqual(planNames('05', file), { id, unit, summary, file: part });
      const p = phase(t, [file]);
      fs.writeFileSync(path.join(p.phaseDir, summary), '# Summary\n');
      assert.strictEqual(ok(p.dir, ['phase-plan-index', '5']).plans[0].has_summary, true);
    });
  }

  test('a plan file without a plan number has no unit', () => {
    for (const file of ['setup-PLAN.md', 'PLAN.md', 'my-setup-PLAN.md']) assert.strictEqual(planNames('05', file).unit, null, file);
  });

  test('two ids never give one file name part', () => {
    const word = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,8}$/);
    const planFile = fc.tuple(fc.boolean(), word).map(([nested, name]) => (nested ? `plans/PLAN-1-${name}.md` : `PLAN-1-${name}.md-PLAN.md`));
    fc.assert(fc.property(planFile, planFile, (a, b) => {
      const [first, second] = [planNames('05', a), planNames('05', b)];
      assert.strictEqual(first.file === second.file, first.id === second.id);
    }));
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
    assert.strictEqual(ok(p.dir, ['phase-plan-index', '5', '--run', next]).plans[0].has_summary, true);
    assert.strictEqual(ok(p.dir, ['check', 'safe-resume', '--run', next, '--plan', plan]).block, false);
  });
});

describe('#7879: plans that the release allows or refuses', () => {
  test('commits of a unit that two plans share name the other plan', (t) => {
    const p = started(t, ['05-01-PLAN.md', 'plans/PLAN-01-setup.md']);
    ok(p.dir, ['run', 'dispatch', '--run', p.run, '--plan', '05-01']);
    commit(p.dir, 'feat(05-01): work');
    for (const verb of ['safe-resume', 'plan-completion']) {
      const answer = ok(p.dir, ['check', verb, '--run', p.run, '--plan', '05-01']);
      assert.match(answer.message, /plans\/PLAN-01-setup\.md/, verb);
    }
  });

  test('a plan without a plan number is refused, never read as a plan without commits', (t) => {
    const p = started(t, ['setup-PLAN.md']);
    for (const args of [['run', 'dispatch'], ['check', 'safe-resume'], ['check', 'plan-completion']]) {
      const result = cli(p.dir, [...args, '--run', p.run, '--plan', 'setup']);
      assert.notStrictEqual(result.exitCode, 0, result.stdout);
      assert.match(result.stderr, /plan number/);
    }
    const index = cli(p.dir, ['phase-plan-index', '5', '--run', p.run]);
    assert.notStrictEqual(index.exitCode, 0, index.stdout);
    assert.match(index.stderr, /plan number/);
  });

  test('the rename advice for a bare PLAN.md names the next free number', (t) => {
    const p = started(t, ['05-01-PLAN.md', 'plans/PLAN-02-y.md', 'PLAN.md']);
    const refused = cli(p.dir, ['phase-plan-index', '5', '--run', p.run]);
    assert.match(refused.stderr, /05-03-PLAN\.md/);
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
      assert.strictEqual(result.stdout, `m.${planNames('05', plan).file}.deletions`, line);
    }
  });
});
