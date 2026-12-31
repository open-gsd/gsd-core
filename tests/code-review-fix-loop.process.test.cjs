'use strict';

// #7878 (#7610): the --fix --auto loop keeps its state in the run record. Each shipped block runs in a new shell with
// the run id only; the agents are file writes between the blocks.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const h = require('./helpers/code-review-run-cli.cjs');

const FIX = 'code-review-fix.md';
const PASSES = 3;

const review = (status, { files = ['src/a.js', 'src/b.js'], body = [] } = {}) => [
  '---', 'phase: 02-b', `status: ${status}`, 'depth: standard', 'files_reviewed: 2', 'files_reviewed_list:',
  ...files.map((f) => `  - ${f}`), '---', '', '# Phase 2: Code Review Report', '', ...body,
].join('\n');
const fixReport = (inScope) => [
  '---', 'phase: 02-b', 'status: partial', ...(inScope === null ? [] : [`findings_in_scope: ${inScope}`]),
  'fixed: 1', 'skipped: 1', 'iteration: 1', '---', '', '# Fixes', '',
].join('\n');

/** A project with a committed REVIEW.md and a started `--fix` run. */
function fixture(t, { text = '2 --fix --auto', status = 'issues_found', files, sources, workstream = null, config } = {}) {
  const { root, phase } = h.project(t, { workstream, sources, config });
  const paths = {
    review: `${phase}/02-REVIEW.md`,
    fix: `${phase}/02-REVIEW-FIX.md`,
  };
  h.write(root, paths.review, review(status, { files }));
  h.commit(root, 'docs(02): add code review report');
  const { run } = h.start(root, text);
  const call = (name, ...rest) => h.verb(root, name, run, ...rest);
  return {
    root,
    phase,
    run,
    paths,
    fixStart: () => call('review.fix-start'),
    loop: (after) => call('review.fix-loop', ...(after ? ['--after', after] : [])),
    fixer: (inScope = 2) => h.write(root, paths.fix, fixReport(inScope)),
    reviewer: (next = 'issues_found', options) => h.write(root, paths.review, review(next, options ?? { files })),
  };
}

const step = (answer) => [answer.action, answer.iteration];

describe('#7878: the shipped blocks of the loop', () => {
  for (const [shell, skip] of h.SHELLS) {
    test(`review, fix, review, fix, done in ${shell}, each block with the run id only (row 3)`, { skip }, (t) => {
      const f = fixture(t);
      const run = (words, without = []) => {
        const res = h.shell(h.block(FIX, words, { run: f.run }, without), f.root, { interpreter: shell });
        assert.equal(res.exitCode, 0, `${words.join(' ')}: ${res.stderr}`);
        return JSON.parse(res.stdout);
      };
      assert.equal(run(['review.fix-start']).action, 'fix');
      f.fixer();
      const first = run(['review.fix-loop'], ['--after']);
      assert.deepEqual(step(first), ['review', 2]);
      f.reviewer();
      assert.deepEqual(step(run(['review.fix-loop', '--after review'])), ['fix', 2]);
      f.fixer();
      assert.deepEqual(step(run(['review.fix-loop', '--after fix'])), ['review', 3]);
      f.reviewer();
      assert.deepEqual(step(run(['review.fix-loop', '--after review'])), ['fix', 3]);
      f.fixer();
      const last = run(['review.fix-loop', '--after fix']);
      assert.equal(last.action, 'done');
      assert.ok(last.message.includes('⚠ Reached maximum iterations (3). Remaining issues documented in REVIEW-FIX.md.'), last.message);
    });
  }
});

describe('#7878: review.fix-loop', () => {
  test('a missing report or nothing in scope is done; one finding or no number is a review (row 19)', (t) => {
    const missing = fixture(t);
    missing.fixStart();
    const none = missing.loop();
    assert.equal(none.action, 'done');
    assert.ok(none.message.includes('Warning: Iteration 1 fixer failed to produce fix report. Stopping auto-loop.'), none.message);

    const empty = fixture(t);
    empty.fixStart();
    empty.fixer(0);
    const zero = empty.loop();
    assert.equal(zero.action, 'done');
    assert.ok(zero.message.includes('No findings in fix scope (critical_warning) — skipping the re-review loop. Out-of-scope findings remain in '), zero.message);

    for (const inScope of [1, null]) {
      const f = fixture(t);
      f.fixStart();
      f.fixer(inScope);
      assert.deepEqual(step(f.loop()), ['review', 2], `findings_in_scope ${inScope}`);
    }
  });

  test('clean after a re-review, without and with an earlier open finding (row 20)', (t) => {
    const clean = fixture(t);
    clean.fixStart();
    clean.fixer();
    clean.loop();
    clean.reviewer('clean');
    const done = clean.loop('review');
    assert.equal(done.action, 'done');
    assert.ok(done.message.includes('✓ All issues resolved after iteration 2.'), done.message);

    const open = fixture(t);
    h.write(open.root, `${open.phase}/02-REVIEW.pass-1.md`,
      review('issues_found', { body: ['## Critical Issues', '', '### CR-07: an earlier one', '', '**Issue:** x', ''] }));
    open.fixStart();
    open.fixer();
    open.loop();
    open.reviewer('clean');
    const left = open.loop('review');
    assert.equal(left.action, 'done');
    for (const words of ['⚠ 1 earlier finding(s)', 'CR-07', 'Re-run /gsd', '2 --fix.']) assert.ok(left.message.includes(words), left.message);
  });

  test('a call without --after, with the wrong step or twice repeats the action and the count (row 21)', (t) => {
    const f = fixture(t);
    f.fixStart();
    f.fixer();
    const first = f.loop();
    assert.deepEqual(step(f.loop()), step(first));
    assert.deepEqual(step(f.loop('fix')), step(first));
    f.reviewer();
    const fix = f.loop('review');
    assert.deepEqual(step(fix), ['fix', 2]);
    assert.deepEqual(step(f.loop('review')), ['fix', 2]);
    assert.deepEqual(step(f.loop()), ['fix', 2]);
  });

  test('a re-review that leaves REVIEW.md as it was still ends after three passes (row 21)', (t) => {
    const f = fixture(t);
    f.fixStart();
    f.fixer();
    let answer = f.loop();
    const seen = [step(answer)];
    for (let calls = 0; answer.action !== 'done' && calls < 8; calls++) {
      const after = answer.action;
      if (after === 'fix') f.fixer();
      answer = f.loop(after);
      seen.push(step(answer));
    }
    assert.deepEqual(seen.map(([action]) => action), ['review', 'fix', 'review', 'fix', 'done']);
  });

  test('in any order of calls the count never falls or passes 3, and done is final (row 22)', (t) => {
    const call = fc.record({
      after: fc.constantFrom(null, 'review', 'fix'),
      status: fc.constantFrom('clean', 'issues_found'),
      report: fc.constantFrom(null, 0, 2),
    });
    fc.assert(fc.property(fc.array(call, { minLength: 1, maxLength: 8 }), (calls) => {
      const f = fixture(t);
      f.fixStart();
      f.fixer();
      let count = 1;
      let done = false;
      for (const { after, status, report } of calls) {
        f.reviewer(status);
        if (report !== null) f.fixer(report);
        const answer = f.loop(after);
        assert.ok(answer.iteration >= count && answer.iteration <= PASSES, JSON.stringify(answer));
        if (done) assert.equal(answer.action, 'done');
        count = answer.iteration;
        done = answer.action === 'done';
      }
    }), { numRuns: 6 });
  });

  test('a backup name that is a folder stops the loop and clears the carried file (row 23)', (t) => {
    const f = fixture(t);
    f.fixStart();
    f.fixer();
    f.loop();
    f.reviewer();
    fs.mkdirSync(path.join(f.root, `${f.phase}/02-REVIEW-FIX.iter2.md`), { recursive: true });
    const result = h.cli(f.root, ['query', 'review.fix-loop', '--run', f.run, '--after', 'review']);
    assert.ok(`${result.stdout}${result.stderr}`.includes('cannot move REVIEW-FIX.md aside'), result.text);
    assert.equal(h.exists(f.root, `${f.phase}/02-REVIEW-CARRIED.md`), false);
  });

  test('the files of the re-review are those of the first review, whatever their names (row 24)', (t) => {
    const names = ['src/two words.js', "src/q'uote.js", 'src/$HOME.js', 'src/ü.js'];
    const f = fixture(t, { files: names, sources: names });
    f.fixStart();
    f.fixer();
    const first = f.loop();
    assert.deepEqual(first.files, names);
    f.reviewer('issues_found', { files: ['src/other.js'] });
    f.loop('review');
    f.fixer();
    assert.deepEqual(f.loop('fix').files, names);

    const none = fixture(t, { files: [] });
    none.fixStart();
    none.fixer();
    assert.deepEqual(none.loop().files, []);
  });
});
