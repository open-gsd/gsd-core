'use strict';

// #7878: what the fix verbs leave on disk over a whole run: the report files, the review history, the report that
// fix-start moves aside and the lane evidence.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { review, fixReport, fixture } = require('./helpers/code-review-fix-fixture.cjs');

// #7304: each pass leaves its own report, and an earlier run's report is not taken for the current one.
describe('#7878: the report files of a whole --auto run', () => {
  const marked = (marker) => `${fixReport(2)}${marker}\n`;
  const reportFiles = (f) => fs.readdirSync(path.join(f.root, f.phase)).filter((n) => n.startsWith('02-REVIEW-FIX')).sort();
  const dirty = (f) => h.git(f.root, 'status', '--porcelain').split('\n')
    .filter((line) => line && !line.includes('DISPOSITION') && !line.includes('.planning/runs/'));
  const started = (t) => {
    const f = fixture(t, { config: { commit_docs: true } });
    h.write(f.root, f.paths.fix, marked('earlier run'));
    h.commit(f.root, 'docs(02): add code review fix report');
    f.fixStart();
    return f;
  };
  const toThirdPass = (f) => {
    for (const marker of ['pass 1', 'pass 2']) {
      h.write(f.root, f.paths.fix, marked(marker));
      f.loop(marker === 'pass 1' ? undefined : 'fix');
      f.reviewer();
      f.loop('review');
    }
  };
  const finish = (f) => h.verb(f.root, 'review.fix-finish', f.run);

  test('three passes keep the replaced reports as backups and leave a clean tree (row 26)', (t) => {
    const f = started(t);
    toThirdPass(f);
    h.write(f.root, f.paths.fix, marked('pass 3'));
    assert.equal(f.loop('fix').action, 'done');
    finish(f);
    assert.deepEqual(reportFiles(f), ['02-REVIEW-FIX.iter2.md', '02-REVIEW-FIX.iter3.md', '02-REVIEW-FIX.md']);
    for (const [name, marker] of [['02-REVIEW-FIX.iter2.md', 'pass 1'], ['02-REVIEW-FIX.iter3.md', 'pass 2'], ['02-REVIEW-FIX.md', 'pass 3']]) {
      assert.equal(h.read(f.root, `${f.phase}/${name}`), marked(marker), name);
    }
    assert.deepEqual(dirty(f), []);
  });

  test('a third pass without a report does not point at REVIEW-FIX.md (row 28)', (t) => {
    const f = started(t);
    toThirdPass(f);
    const answer = f.loop('fix');
    assert.equal(answer.action, 'done');
    assert.ok(answer.message.includes('Iteration 3 fixer failed to produce fix report'), answer.message);
    assert.ok(answer.message.includes('Reached maximum iterations'), answer.message);
    assert.ok(!answer.message.includes('documented in REVIEW-FIX.md'), answer.message);
  });

  test('a converged loop keeps its last report and no other file (row 27)', (t) => {
    const f = started(t);
    h.write(f.root, f.paths.fix, marked('pass 1'));
    f.loop();
    f.reviewer('clean');
    assert.equal(f.loop('review').action, 'done');
    finish(f);
    assert.deepEqual(reportFiles(f), ['02-REVIEW-FIX.md']);
    assert.equal(h.read(f.root, f.paths.fix), marked('pass 1'));
    assert.deepEqual(dirty(f), []);
  });

  test('nothing in scope at the second pass stops the loop (row 19)', (t) => {
    const f = started(t);
    h.write(f.root, f.paths.fix, marked('pass 1'));
    f.loop();
    f.reviewer();
    f.loop('review');
    h.write(f.root, f.paths.fix, fixReport(0));
    const answer = f.loop('fix');
    assert.equal(answer.action, 'done');
    // "No findings in fix scope" is the line of the first pass; a later pass names its iteration.
    assert.ok(answer.message.includes('✓ No in-scope findings remain after iteration 2 (scope: critical_warning).'), answer.message);
  });
});

// #6699: findings of earlier passes reach the fixer, and the re-review continues their numbering.
describe('#7878: the review history in the fix verbs', () => {
  const found = (id) => review('issues_found', { body: ['## Critical Issues', '', `### ${id}: an earlier one`, '', '**Issue:** x', ''] });
  const withEarlier = (t, status = 'issues_found') => {
    const f = fixture(t, { status });
    h.write(f.root, `${f.phase}/02-REVIEW.pass-1.md`, found('CR-07'));
    f.carried = `${f.phase}/02-REVIEW-CARRIED.md`;
    return f;
  };
  const inAnswer = (answer, text) => JSON.stringify(answer).includes(JSON.stringify(text).slice(1, -1));
  const start = (f) => h.cli(f.root, ['query', 'review.fix-start', '--run', f.run]);

  test('a clean review with an earlier open finding still goes to the fix, with the carried file (row 25)', (t) => {
    const f = withEarlier(t, 'clean');
    const answer = f.fixStart();
    assert.equal(answer.action, 'fix');
    assert.ok(inAnswer(answer, '02-REVIEW-CARRIED.md'), JSON.stringify(answer));
    assert.ok(h.read(f.root, f.carried).includes('CR-07'));

    const none = fixture(t);
    const plain = none.fixStart();
    assert.equal(h.exists(none.root, `${none.phase}/02-REVIEW-CARRIED.md`), false);
    assert.ok(!inAnswer(plain, '02-REVIEW-CARRIED.md'), JSON.stringify(plain));
  });

  test('a history that cannot be read, or a carried file that cannot be written, stops before the fix (row 25)', (t) => {
    for (const blocked of ['02-REVIEW-DISPOSITION.md', '02-REVIEW-CARRIED.md']) {
      const f = withEarlier(t, 'clean');
      fs.mkdirSync(path.join(f.root, `${f.phase}/${blocked}`));
      const result = start(f);
      assert.notEqual(result.exitCode, 0, `${blocked}: ${result.text}`);
    }
  });

  test('the carried file goes when the fixer returned, and the re-review gets the id seed (rows 25 and 26)', (t) => {
    const f = withEarlier(t);
    f.fixStart();
    f.fixer();
    const answer = f.loop();
    assert.equal(answer.action, 'review');
    assert.equal(h.exists(f.root, f.carried), false);
    // A fixer that failed leaves no carried file behind either.
    const failed = withEarlier(t);
    failed.fixStart();
    assert.equal(failed.loop().action, 'done');
    assert.equal(h.exists(failed.root, failed.carried), false);
    const seed = h.ok(f.root, ['query', 'review.id-seed', '--phase', '2', '--raw']).stdout.trim();
    assert.ok(seed.includes('7'), seed);
    assert.ok(inAnswer(answer, seed), JSON.stringify(answer));

    // The next fixer gets the earlier finding again, because no report says that it is fixed.
    f.reviewer();
    assert.equal(f.loop('review').action, 'fix');
    assert.ok(h.read(f.root, f.carried).includes('CR-07'));
  });

  test('a re-review that numbers from 01 again is named (row 26)', (t) => {
    const f = withEarlier(t);
    f.fixStart();
    f.fixer();
    f.loop();
    h.write(f.root, f.paths.review, found('CR-01'));
    const answer = f.loop('review');
    const report = h.ok(f.root, ['query', 'review.check-ids', '--phase', '2', '--raw']).stdout.trim();
    assert.notEqual(report, '', 'the fixture repeats a number');
    assert.ok(inAnswer(answer, report), JSON.stringify(answer));
  });
});

describe('#7878: review.fix-start', () => {
  const refused = (f) => {
    const result = h.cli(f.root, ['query', 'review.fix-start', '--run', f.run]);
    assert.notEqual(result.exitCode, 0, result.text);
    return `${result.text}\n${result.stderr}`;
  };

  test('an earlier fix report is moved aside, and a folder in its way stops before any fix (row 25)', (t) => {
    const f = fixture(t);
    h.write(f.root, f.paths.fix, fixReport(2));
    assert.equal(f.fixStart().action, 'fix');
    assert.equal(h.exists(f.root, f.paths.fix), false);
    assert.equal(h.read(f.root, `${f.phase}/02-REVIEW-FIX.previous.md`), fixReport(2));

    const blocked = fixture(t);
    h.write(blocked.root, blocked.paths.fix, fixReport(2));
    fs.mkdirSync(path.join(blocked.root, `${blocked.phase}/02-REVIEW-FIX.previous.md`));
    const text = refused(blocked);
    assert.ok(text.includes('cannot move the earlier REVIEW-FIX.md aside; no fix was attempted'), text);
    assert.equal(h.read(blocked.root, blocked.paths.fix), fixReport(2));
  });

  test('a report path that is a link is refused, for each name that the fix writes (row 25)', (t) => {
    if (process.platform === 'win32') return t.skip('a file link needs a privilege on Windows');
    const names = ['REVIEW', 'REVIEW-FIX', 'REVIEW-FIX.previous', 'REVIEW-CARRIED', 'REVIEW.iter2', 'REVIEW.iter3',
      'REVIEW-FIX.iter2', 'REVIEW-FIX.iter3'];
    for (const name of names) {
      const f = fixture(t);
      const file = path.join(f.root, `${f.phase}/02-${name}.md`);
      cleanup(file);
      fs.symlinkSync(path.join(f.root, 'nowhere'), file);
      const text = refused(f);
      assert.ok(text.includes(`02-${name}.md is a link. Remove the link and run again.`), `${name}: ${text}`);
    }
  });

  test('a clean or skipped review has nothing to fix, and a missing one names the command (row 25)', (t) => {
    for (const status of ['clean', 'skipped']) {
      const f = fixture(t, { status });
      const answer = f.fixStart();
      assert.notEqual(answer.action, 'fix', status);
      assert.ok(JSON.stringify(answer).includes(`No issues to fix in Phase 2 REVIEW.md (status: ${status}).`), JSON.stringify(answer));
    }
    const missing = fixture(t);
    fs.unlinkSync(path.join(missing.root, missing.paths.review));
    const text = refused(missing);
    assert.ok(text.includes('No REVIEW.md found for Phase 2. Run /gsd') && text.includes('code-review 2 first.'), text);
  });
});

// A folder that became a link does not say what its report was named, so the run records its evidence.
describe('#7878: the lane evidence of a run whose phase folder is now a link', { skip: h.BASH_SKIP }, () => {
  // [typed, the number in the ROADMAP, the folder, the configuration]
  const CASES = [
    ['2', '2', 'proj-2-x', {}],
    ['3a', '3A', '03A-login', {}],
    ['AUTH-1', 'AUTH-1', 'AUTH-1-login', { phase_naming: 'custom' }],
    ['CK-05', '05', 'CK-05-login', { project_code: 'CK' }],
  ];
  const roadmapOf = (number) => `# Roadmap\n\n## Milestone v1.0\n\n### Phase ${number}: Login\n**Goal:** g\n`;
  const link = (root, target) => fs.symlinkSync(path.join(root, 'gone'), target, 'junction');

  /** A run of `typed` in `folder`, and the evidence of another review. With `dispatch`, the run saved evidence too. */
  function savedRun(t, typed, number, folder, config, { dispatch = true } = {}) {
    const { root, phase: unused } = h.project(t, { sources: [], summary: null, config });
    cleanup(path.join(root, unused));
    h.write(root, '.planning/ROADMAP.md', roadmapOf(number));
    const phase = `.planning/phases/${folder}`;
    h.write(root, `${phase}/.gitkeep`, '');
    h.commit(root, 'docs: plan the phase');
    h.write(root, 'src/a.js', 'module.exports = 1;\n');
    h.commit(root, 'feat: work');
    const tmp = createTempDir('gsd-7878-tmp-');
    t.after(() => cleanup(tmp));
    const stub = path.join(root, 'stub');
    fs.mkdirSync(stub);
    fs.writeFileSync(path.join(stub, 'codex'), '#!/bin/sh\ncat >/dev/null 2>&1\necho "## Review"\necho ok\n', { mode: 0o755 });
    const env = { TMPDIR: tmp, PATH: `${stub}${path.delimiter}${process.env.PATH}` };
    const named = (prefix) => fs.readdirSync(tmp).filter((name) => name.startsWith(prefix)).sort();
    const states = () => named('gsd-review-lane-evidence-');
    const lanes = () => named('gsd-review-lanes-');

    h.ok(root, ['lane-evidence-persist', 'other/REVIEW.md', 'XyZ789', 'auto'], { env, input: 'other\n' });
    const others = states();
    const { run } = h.start(root, `${typed} --codex --files src/a.js`);
    h.verb(root, 'review.scope', run);
    if (dispatch) {
      h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
      assert.equal(states().length, 2, 'the dispatch saved the evidence');
    }
    return { root, phase, env, run, states, others, lanes };
  }

  // The folder of the run got another name, or is gone: the record still names the evidence.
  const CHANGES = {
    renamed: { apply: (dir) => fs.renameSync(dir, `${dir}-moved`), says: 'Start a new run', clears: false },
    deleted: { apply: (dir) => cleanup(dir), says: 'Phase 2 not found', clears: true },
  };
  for (const [change, { apply, says, clears }] of Object.entries(CHANGES)) {
    for (const verb of [['query', 'review.fix-finish'], ['lane-evidence-clear']]) {
      for (const dispatch of [true, false]) {
        test(`${verb.at(-1)} after the folder is ${change}, ${dispatch ? 'with' : 'without'} saved evidence`, (t) => {
          const f = savedRun(t, '2', '2', '02-login', {}, { dispatch });
          apply(path.join(f.root, f.phase));
          const result = h.cli(f.root, [...verb, '--run', f.run], { env: f.env });
          // A deleted folder has no evidence to find, so the clear verb ends without an error.
          const passes = clears && verb[0] === 'lane-evidence-clear';
          assert.equal(result.exitCode === 0, passes, result.text);
          if (!passes) assert.ok(result.text.includes(says), result.text);
          assert.deepEqual(f.states(), f.others);
          assert.deepEqual(f.lanes(), []);
        });
      }
    }
  }

  for (const [typed, number, folder, config] of CASES) {
    for (const verb of [['query', 'review.start'], ['lane-evidence-clear']]) {
      test(`${verb.at(-1)} removes the evidence of ${typed} in ${folder}, and no other`, (t) => {
        const { root, phase, env, run, states, others } = savedRun(t, typed, number, folder, config);

        cleanup(path.join(root, phase));
        link(root, path.join(root, phase));
        const result = h.cli(root, [...verb, '--run', run], { env });
        // review.start refuses the link; the clear verb only removes.
        assert.equal(result.exitCode === 0, verb[0] === 'lane-evidence-clear', result.text);
        assert.deepEqual(states(), others);
      });
    }
  }

  test('a custom id without a folder is not found, whatever link has its file prefix', (t) => {
    const { root } = h.project(t, { config: { phase_naming: 'custom' } });
    h.write(root, '.planning/ROADMAP.md', roadmapOf('AUTH-1'));
    link(root, path.join(root, '.planning', 'phases', '01-setup'));
    const { run } = h.start(root, 'AUTH-1');
    const result = h.cli(root, ['query', 'review.scope', '--run', run]);
    assert.notEqual(result.exitCode, 0, result.text);
    assert.ok(result.text.includes('Phase AUTH-1 not found'), result.text);
    assert.ok(!result.text.includes('01-setup'), result.text);
  });
});
