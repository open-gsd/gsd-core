'use strict';

// #7878 (#7610): the --fix --auto loop keeps its state in the run record. Each shipped block runs in a new shell with
// the run id only; the agents are file writes between the blocks.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { skipIfNoShell } = require('./helpers/bash-probe.cjs');
const { review, fixReport, fixture } = require('./helpers/code-review-fix-fixture.cjs');

const FIX = 'code-review-fix.md';
const PASSES = 3;

const step = (answer) => [answer.action, answer.iteration];
/** Each name of the phase folder, with the text of a file. */
const snapshot = (f) => fs.readdirSync(path.join(f.root, f.phase)).sort().map((name) => {
  const file = path.join(f.root, f.phase, name);
  return [name, fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null];
});

describe('#7878: the shipped blocks of the loop', () => {
  for (const [shell, skip] of h.SHELLS) {
    test(`review, fix, review, fix, done in ${shell}, each block with the run id only (row 3)`, { skip }, (t) => {
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      const f = fixture(t);
      const run =(words, without = []) => {
        const res = h.shell(h.block(FIX, words, { run: f.run }, without), f.root, { interpreter: shell });
        assert.equal(res.exitCode, 0, `${words.join(' ')}: ${res.stderr}`);
        return JSON.parse(res.stdout);
      };
      assert.equal(run(['review.fix-start']).action, 'fix');
      f.fixer();
      const first = run(['review.fix-loop', '--after fix']);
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

describe('#7878: the pure step of the loop', () => {
  // `waiting` is null before the first call, then 'review' or 'fix' (the agent that the loop waits for), then 'done'.
  test('for any calls the count stays in 1 to 3, a wrong step repeats and done is final (row 22)', () => {
    const { nextFixStep } = require('../gsd-core/bin/lib/review-run.cjs');
    const input = fc.record({
      after: fc.constantFrom(null, 'review', 'fix'),
      report: fc.boolean(),
      inScope: fc.constantFrom(null, 0, 1, 7),
      status: fc.constantFrom('clean', 'issues_found', 'unknown'),
    });
    fc.assert(fc.property(fc.array(input, { minLength: 1, maxLength: 12 }), (inputs) => {
      let state = { iteration: 1, waiting: null };
      for (const given of inputs) {
        const before = Object.freeze({ ...state });
        const next = nextFixStep(before, Object.freeze(given));
        assert.equal(next.action, next.waiting, 'the action is the step that the loop waits for');
        assert.ok(['review', 'fix', 'done'].includes(next.action), next.action);
        assert.ok(next.iteration >= before.iteration && next.iteration <= PASSES, JSON.stringify(next));
        assert.equal(next.iteration > before.iteration, next.action === 'review' && before.waiting !== 'review', JSON.stringify([before, given, next]));
        const stale = before.waiting === 'done' || (before.waiting !== null && given.after !== before.waiting);
        if (stale) assert.deepEqual([next.iteration, next.waiting], [before.iteration, before.waiting]);
        else assert.notEqual(next.waiting, before.waiting, 'a matching call moves the loop');
        state = { iteration: next.iteration, waiting: next.waiting };
      }
    }));
  });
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

  // #4100: only a number 0 in the frontmatter proves that nothing is in scope.
  test('a value that is not zero in the frontmatter does not stop the loop, and 00 does (row 19)', (t) => {
    const cases = {
      negative: '---\nfindings_in_scope: -1\n---\n',
      blank: '---\nfindings_in_scope: \n---\n',
      word: '---\nfindings_in_scope: none\n---\n',
      quoted: '---\nfindings_in_scope: "0"\n---\n',
      'the first count decides': '---\nfindings_in_scope: 3\nfindings_in_scope: 0\n---\n',
      unclosed: '---\nfindings_in_scope: 0\n',
      'no frontmatter': 'findings_in_scope: 0\n',
      'in the body': '---\nstatus: partial\n---\nfindings_in_scope: 0\n',
      'zero-padded': '---\nfindings_in_scope: 00\n---\n',
    };
    for (const [name, text] of Object.entries(cases)) {
      const f = fixture(t);
      f.fixStart();
      h.write(f.root, f.paths.fix, text);
      assert.equal(f.loop().action, name === 'zero-padded' ? 'done' : 'review', name);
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

  test('a backup name that is a folder stops the loop and clears the carried file and the evidence (row 23)', (t) => {
    const f = fixture(t);
    const tmp = createTempDir('gsd-7878-tmp-');
    t.after(() => cleanup(tmp));
    const env = { TMPDIR: tmp };
    const states = () => fs.readdirSync(tmp).filter((name) => name.startsWith('gsd-review-lane-evidence-'));
    f.fixStart();
    f.fixer();
    f.loop();
    f.reviewer();
    fs.mkdirSync(path.join(tmp, 'gsd-review-lanes-AbC123'));
    h.ok(f.root, ['lane-evidence-persist', f.paths.review, 'AbC123', 'auto'], { input: 'evidence\n', env });
    assert.equal(states().length, 1, 'the fixture has evidence to clear');
    fs.mkdirSync(path.join(f.root, `${f.phase}/02-REVIEW-FIX.iter2.md`), { recursive: true });
    const result = h.cli(f.root, ['query', 'review.fix-loop', '--run', f.run, '--after', 'review'], { env });
    assert.ok(`${result.stdout}${result.stderr}`.includes('cannot move REVIEW-FIX.md aside'), result.text);
    assert.equal(h.exists(f.root, `${f.phase}/02-REVIEW-CARRIED.md`), false);
    assert.deepEqual(states(), []);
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

  test('CRLF line ends give the same status, scope count and file list as LF (rows 19, 20 and 24)', (t) => {
    const crlf = (text) => text.replaceAll('\n', '\r\n');

    const clean = fixture(t);
    clean.fixStart();
    clean.fixer();
    clean.loop();
    h.write(clean.root, clean.paths.review, crlf(review('clean')));
    assert.equal(clean.loop('review').action, 'done');

    const zero = fixture(t);
    zero.fixStart();
    h.write(zero.root, zero.paths.fix, crlf(fixReport(0)));
    const none = zero.loop();
    assert.equal(none.action, 'done');
    assert.ok(none.message.includes('No findings in fix scope (critical_warning)'), none.message);

    const listed = fixture(t);
    h.write(listed.root, listed.paths.review, crlf(review('issues_found')));
    listed.fixStart();
    listed.fixer();
    assert.deepEqual(listed.loop().files, ['src/a.js', 'src/b.js']);
  });

  test('a files_reviewed_list in bracket form is the file list of the re-review (row 24)', (t) => {
    const f = fixture(t);
    h.write(f.root, f.paths.review, '---\nphase: 02-b\nstatus: issues_found\ndepth: standard\nfiles_reviewed_list: [src/a.js, src/b.js]\n---\n');
    f.fixStart();
    f.fixer();
    assert.deepEqual(f.loop().files, ['src/a.js', 'src/b.js']);
  });

  test('a later pass without a report stops the loop and keeps the reports of the earlier passes (rows 19 and 23)', (t) => {
    const f = fixture(t);
    f.fixStart();
    f.fixer();
    f.loop();
    const firstReview = h.read(f.root, `${f.phase}/02-REVIEW.iter2.md`);
    assert.ok(firstReview.includes('status: issues_found'), firstReview);
    f.reviewer();
    f.loop('review');
    const answer = f.loop('fix');
    assert.equal(answer.action, 'done');
    assert.ok(answer.message.includes('Warning: Iteration 2 fixer failed to produce fix report. Stopping auto-loop.'), answer.message);
    assert.ok(!answer.message.includes('All issues resolved'), answer.message);
    assert.equal(h.read(f.root, `${f.phase}/02-REVIEW-FIX.iter2.md`), fixReport(2));
    assert.equal(h.exists(f.root, f.paths.fix), false);
  });
});

describe('#7878: the step that the run record keeps', () => {
  // The session ended after the loop, before `review.fix-finish`: the workflow of the resumed run reviews again.
  test('an ended loop answers ended, and the review that starts again gives its findings a fixer', (t) => {
    const f = fixture(t);
    f.fixStart();
    assert.equal(f.loop().action, 'done');
    assert.equal(f.fixStart().action, 'ended');

    h.verb(f.root, 'review.fix-finish', f.run);
    h.verb(f.root, 'review.start', f.run);
    f.reviewer();
    h.verb(f.root, 'review.accept', f.run);
    assert.deepEqual(step(f.fixStart()), ['fix', 1]);
  });

  test('a second fix-start repeats the fix, moves no file and says that it is a repeat', (t) => {
    for (const text of ['2 --fix', '2 --fix --auto']) {
      const f = fixture(t, { text });
      const previous = `${f.phase}/02-REVIEW-FIX.previous.md`;
      h.write(f.root, f.paths.fix, 'EARLIER-RUN\n');
      assert.equal(f.fixStart().resumed, undefined, text);
      const second = f.fixStart();
      assert.deepEqual([...step(second), second.resumed], ['fix', 1, true], text);
      assert.equal(h.read(f.root, previous), 'EARLIER-RUN\n', text);
      // A report that is there now is that of this pass, so the fixer has returned. The earlier copy stays until the
      // finish, because each later pass compares its report with it.
      h.write(f.root, f.paths.fix, 'THIS-RUN\n');
      assert.notEqual(f.fixStart().action, 'fix', text);
      assert.equal(h.read(f.root, previous), 'EARLIER-RUN\n', text);
      assert.equal(h.read(f.root, f.paths.fix), 'THIS-RUN\n', text);
    }
  });

  test('a fix-start that could not move the earlier report moves it in the next call', (t) => {
    const f = fixture(t);
    const previous = path.join(f.root, `${f.phase}/02-REVIEW-FIX.previous.md`);
    h.write(f.root, f.paths.fix, 'EARLIER-RUN\n');
    fs.mkdirSync(previous);
    assert.notEqual(h.cli(f.root, ['query', 'review.fix-start', '--run', f.run]).exitCode, 0);
    fs.rmdirSync(previous);
    assert.equal(f.fixStart().action, 'fix');
    assert.equal(h.exists(f.root, f.paths.fix), false, 'the earlier report cannot prove this pass');
  });

  test('a stored review and a stored fix of a later pass repeat with their iteration', (t) => {
    const f = fixture(t);
    f.fixStart();
    f.fixer();
    f.loop('fix');
    assert.deepEqual(step(f.fixStart()), ['review', 2]);
    f.reviewer();
    f.loop('review');
    assert.deepEqual(step(f.fixStart()), ['fix', 2]);
  });

  // The agent of a later pass failed, and the workflow left the loop.
  test('fix-finish after a loop that stopped early gives a partial result, never success', (t) => {
    for (const reviewed of [false, true]) {
      const f = fixture(t);
      f.fixStart();
      h.write(f.root, f.paths.fix, fixReport(2).replace('status: partial', 'status: all_fixed'));
      f.loop('fix');
      if (reviewed) {
        f.reviewer();
        f.loop('review');
      }
      const said = h.verb(f.root, 'review.fix-finish', f.run).messages.join('\n');
      assert.ok(said.includes(`The --auto loop stopped early at iteration 2: the ${reviewed ? 'fixer' : 'reviewer'} did not finish.`), said);
      assert.ok(!said.includes('All issues resolved'), said);
      assert.ok(!said.includes('verify-work'), said);
    }
  });

  test('a history that cannot be read for the id check of a re-review is a warning', (t) => {
    const f = fixture(t);
    f.fixStart();
    f.fixer();
    f.loop('fix');
    f.reviewer('clean');
    h.write(f.root, `${f.phase}/02-REVIEW.pass-1.md`, 'a\0b');
    const answer = f.loop('review');
    assert.equal(answer.action, 'done');
    assert.ok(answer.message.includes('Warning: the finding ids were not checked ('), answer.message);
  });
});

describe('#7878: a fix that was started is finished', () => {
  const said = (f) => h.verb(f.root, 'review.fix-finish', f.run).messages.join('\n');
  const newReview = (f, status, options) => {
    h.verb(f.root, 'review.start', f.run);
    f.reviewer(status, options);
  };
  /** review.start names the finish that is owed, and changes nothing. */
  const refusedStart = (f) => {
    const before = [h.stateOf(f.root, f.run), snapshot(f)];
    const result = h.cli(f.root, ['query', 'review.start', '--run', f.run]);
    assert.notEqual(result.exitCode, 0, result.text);
    assert.ok(`${result.text}\n${result.stderr}`.includes('review.fix-finish'), result.stderr);
    assert.deepEqual([h.stateOf(f.root, f.run), snapshot(f)], before);
  };

  test('a finish that is owed comes before the next review, and after it a new pass starts', (t) => {
    for (const text of ['2 --fix', '2 --fix --auto']) {
      const f = fixture(t, { text });
      f.fixStart();
      h.write(f.root, f.paths.fix, fixReport(2).replace('status: partial', 'status: all_fixed'));
      refusedStart(f);
      assert.ok(said(f).length > 0, text);
      assert.equal(h.git(f.root, 'status', '--porcelain', '--', f.paths.fix).trim(), '', `${text}: the report is committed`);
      newReview(f, 'issues_found');
      h.verb(f.root, 'review.accept', f.run);
      assert.deepEqual(step(f.fixStart()), ['fix', 1], text);
    }
  });

  test('a finish of a fixer that did not finish never reports success', (t) => {
    for (const text of ['2 --fix', '2 --fix --auto']) {
      const f = fixture(t, { text });
      f.fixStart();
      refusedStart(f);
      const messages = said(f);
      assert.ok(!messages.includes('All issues resolved'), `${text}: ${messages}`);
      assert.ok(/did not finish|No fix report/.test(messages), `${text}: ${messages}`);
    }
  });

  test('an open finding of the first pass is carried into the next, with and without a ledger', (t) => {
    const ledger = ['# Review Disposition', '', '| Finding | Severity | Disposition | Source |',
      '|---------|----------|-------------|--------|', '| CR-01 | critical | open | - |', ''].join('\n');
    for (const withLedger of [false, true]) {
      const f = fixture(t, { text: '2 --fix' });
      f.reviewer('issues_found', { body: ['## Critical Issues', '', '### CR-01: Token is logged', '', 'text', ''] });
      h.commit(f.root, 'docs(02): add code review report');
      f.fixStart();
      h.write(f.root, f.paths.fix, fixReport(2));
      refusedStart(f);
      if (withLedger) h.write(f.root, `${f.phase}/02-REVIEW-DISPOSITION.md`, ledger);
      said(f);
      const first = h.git(f.root, 'show', `HEAD:${f.paths.fix}`);
      assert.equal(first.trim(), fixReport(2).trim(), 'the report of the first pass is committed');
      newReview(f, 'issues_found', { body: ['## Warnings', '', '### WR-02: Other', '', 'text', ''] });
      h.verb(f.root, 'review.accept', f.run);
      assert.equal(f.fixStart().action, 'fix', `ledger ${withLedger}`);
      assert.ok(h.read(f.root, `${f.phase}/02-REVIEW-CARRIED.md`).includes('CR-01'), `ledger ${withLedger}`);
      // The second fixer fails: the committed report of the first pass comes back.
      h.verb(f.root, 'review.fix-finish', f.run, '--agent-failed');
      assert.equal(h.read(f.root, f.paths.fix).trim(), fixReport(2).trim());
    }
  });

  test('a resume does not run a fixer that has returned', (t) => {
    const once = fixture(t, { text: '2 --fix' });
    once.fixStart();
    once.fixer();
    assert.equal(once.fixStart().action, 'ended');

    const auto = fixture(t);
    auto.fixStart();
    auto.fixer();
    assert.deepEqual(step(auto.fixStart()), ['review', 2]);
  });

  test('a resume does not run a reviewer that has returned, and the earlier review is kept', (t) => {
    const f = fixture(t);
    f.fixStart();
    f.fixer();
    f.loop('fix');
    f.reviewer('issues_found', { body: ['### CR-09: new'] });
    assert.deepEqual(step(f.fixStart()), ['fix', 2]);
    assert.ok(h.exists(f.root, `${f.phase}/02-REVIEW.iter2.md`));

    const clean = fixture(t);
    clean.fixStart();
    clean.fixer();
    clean.loop('fix');
    clean.reviewer('clean');
    assert.equal(clean.fixStart().action, 'ended');
  });

  test('while the earlier report is not moved aside, only review.fix-start goes on', (t) => {
    const f = fixture(t);
    h.write(f.root, f.paths.fix, 'EARLIER-RUN\n');
    h.setState(f.root, f.run, { loop: { iteration: 1, waiting: 'fix', files: ['src/a.js'], unmoved: true } });
    const refused = (name) => {
      const result = h.cli(f.root, ['query', name, '--run', f.run]);
      assert.notEqual(result.exitCode, 0, result.text);
      assert.ok(!`${result.text}${result.stderr}`.includes('    at '), result.stderr);
      return `${result.text}${result.stderr}`;
    };
    for (const name of ['review.fix-loop', 'review.fix-finish']) assert.ok(refused(name).includes('no fix was attempted'), name);
    assert.equal(h.read(f.root, f.paths.fix), 'EARLIER-RUN\n');

    const later = fixture(t);
    later.fixStart();
    later.fixer();
    fs.mkdirSync(path.join(later.root, `${later.phase}/02-REVIEW-FIX.previous.md`));
    for (const name of ['review.fix-loop', 'review.fix-finish']) {
      const result = h.cli(later.root, ['query', name, '--run', later.run]);
      assert.notEqual(result.exitCode, 0, name);
      assert.ok(`${result.text}${result.stderr}`.includes('is a folder'), result.stderr);
      assert.ok(!`${result.text}${result.stderr}`.includes('    at '), result.stderr);
    }
  });

  /** A report of an earlier run, committed. */
  const earlierReport = (f) => {
    h.write(f.root, f.paths.fix, fixReport(2).replace('status: partial', 'status: all_fixed'));
    h.commit(f.root, 'docs(02): add code review fix report');
  };
  const finish = (f, ...rest) => h.verb(f.root, 'review.fix-finish', f.run, ...rest).messages.join('\n');

  test('a finish that worked is answered ended on resume, and a second finish says the same', (t) => {
    for (const text of ['2 --fix', '2 --fix --auto']) {
      const f = fixture(t, { text });
      f.fixStart();
      f.fixer();
      if (text.includes('--auto')) {
        f.loop('fix');
        f.reviewer('clean');
        f.loop('review');
      }
      const first = finish(f);
      assert.equal(f.fixStart().action, 'ended', text);
      assert.equal(finish(f), first, text);
    }
  });

  test('a finish of a loop that stopped early keeps its partial result on resume', (t) => {
    const f = fixture(t);
    f.fixStart();
    f.fixer();
    f.loop('fix');
    const first = finish(f);
    assert.ok(first.includes('did not finish'), first);
    assert.equal(f.fixStart().action, 'ended');
    assert.equal(finish(f), first);
  });

  test('after a finish with a failed fixer a resume starts pass 1, and the earlier report proves nothing', (t) => {
    for (const text of ['2 --fix', '2 --fix --auto']) {
      const f = fixture(t, { text });
      earlierReport(f);
      f.fixStart();
      finish(f, '--agent-failed');
      assert.deepEqual(step(f.fixStart()), ['fix', 1], text);
      const messages = finish(f);
      assert.ok(!messages.includes('All issues resolved'), `${text}: ${messages}`);
      assert.ok(/No fix report|did not finish/.test(messages), `${text}: ${messages}`);
    }
  });

  test('a fix that starts again after a failed fixer is owed its finish', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    f.fixStart();
    finish(f, '--agent-failed');
    f.fixStart();
    f.fixer();
    refusedStart(f);
    assert.equal(f.fixStart().action, 'ended');
    assert.ok(finish(f).includes('Code Review Fix Complete'));
  });

  // The pure decisions in a model of the run record and the report files, with an end of the session after each verb.
  test('no finished agent runs again, each started fix is finished, and no earlier report proves a pass (property)', () => {
    const { nextFixStep, resumeMove, finishPlan } =require('../gsd-core/bin/lib/review-run.cjs');
    const ops = fc.constantFrom('start', 'agent', 'after-fix', 'after-review', 'new-review', 'finish', 'finish-failed', 'finish-cut', 'run-end');
    fc.assert(fc.property(fc.boolean(), fc.array(ops, { maxLength: 24 }), (auto, sequence) => {
      // `report` and `previous` say whose report the file holds: that of the pass ('own') or an earlier one.
      const w = { loop: null, owed: null, finished: null, report: null, previous: false, review: 1, backup: null };
      const facts = () => ({ auto, report: w.report !== null, reviewChanged: w.backup !== w.review, inScope: 2, status: 'issues_found' });
      const advance = (after) => {
        const next = nextFixStep(w.loop, { after, report: w.report !== null, inScope: 2, status: 'issues_found' });
        if (next.waiting !== w.loop.waiting) {
          if (next.waiting === 'review') w.backup = w.review;
          if (next.waiting === 'fix') w.report = null;
        }
        w.loop = { iteration: next.iteration, waiting: next.waiting };
      };
      const start = () => {
        // No new pass starts over an owed finish.
        if (w.loop === null && w.owed !== null) return 'ended';
        if (w.loop === null) {
          Object.assign(w, { previous: w.previous || w.report !== null, report: null, finished: null });
          Object.assign(w, { loop: { iteration: 1, waiting: 'fix' }, owed: { stopped: null } });
          return 'fix';
        }
        const move = resumeMove(w.loop, facts());
        if (move === 'ended') return 'ended';
        if (move !== 'repeat') advance(move === 'after-fix' ? 'fix' : 'review');
        if (w.loop.waiting === 'done') return 'ended';
        Object.assign(w, { owed: { stopped: null }, finished: null });
        if (w.loop.waiting === 'fix') assert.equal(w.report, null, 'the fixer has returned');
        if (w.loop.waiting === 'review') assert.equal(w.review, w.backup, 'the reviewer has returned');
        return w.loop.waiting;
      };
      const agent = () => {
        if (w.loop?.waiting === 'fix') w.report = 'own';
        if (w.loop?.waiting === 'review') w.review += 1;
      };
      // `open`: a finish was begun and has no end. A new pass or the end of the run also closes it.
      let open = false;
      /** `cut`: the session ends between the stored state and the end of the finish. */
      const finishFix = (failed, cut) => {
        if (w.loop === null && w.owed === null && w.finished === null) return;
        if (w.finished !== null && w.owed === null) return;
        const plan = finishPlan(w.loop, w.owed, w.finished, facts(), failed);
        if (!plan.failed && plan.stopped === null && plan.report) assert.equal(w.report, 'own', 'success names a report of another pass');
        Object.assign(w, {
          loop: plan.loop,
          owed: { stopped: plan.stopped, report: plan.report },
          finished: { stopped: plan.stopped, report: plan.report, failed: plan.failed },
        });
        open = true;
        if (cut) return;
        // A second pass follows only a written report, so the earlier one is replaced then.
        if (plan.report || (w.loop?.iteration ?? 1) > 1) w.previous = false;
        else if (w.previous) Object.assign(w, { report: 'earlier', previous: false });
        w.owed = null;
        open = false;
      };
      for (const op of sequence) {
        const owed = w.owed !== null;
        if (op === 'start') {
          const action = start();
          if (action !== 'ended') assert.notEqual(w.owed, null, `${action} is answered without an owed finish`);
          if (w.finished === null) open = false;
        }
        if (op === 'agent') agent();
        if (op === 'after-fix' && w.loop) advance('fix');
        if (op === 'after-review' && w.loop) advance('review');
        // review.start refuses while a finish is owed, and changes nothing then.
        if (op === 'new-review' && w.owed === null) Object.assign(w, { loop: null, finished: null, review: w.review + 1 });
        if (op === 'run-end') {
          Object.assign(w, { loop: null, owed: null, finished: null });
          open = false;
        }
        if (op.startsWith('finish')) finishFix(op === 'finish-failed', op === 'finish-cut');
        else if (owed && op !== 'run-end') assert.notEqual(w.owed, null, `${op} dropped the owed finish`);
        if (open) assert.ok(w.owed !== null && w.finished !== null, `after ${op} a finish without its end is not owed`);
      }
      // A resumed run goes on until the loop has ended: a few steps, then its one finish.
      for (let steps = 0; w.owed !== null; steps += 1) {
        assert.ok(steps < 12, 'the loop does not end');
        if (start() === 'ended') finishFix(false, false);
        else agent();
      }
    }));
  });

  test('a second finish makes no commit, and --agent-failed does not turn it into a failed one', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    f.fixStart();
    f.fixer();
    const first = finish(f);
    h.write(f.root, f.paths.fix, `${fixReport(2)}an edit of the user\n`);
    const head = h.lastSubject(f.root);
    const commits = h.git(f.root, 'rev-list', '--count', 'HEAD');
    assert.equal(finish(f, '--agent-failed'), first);
    assert.deepEqual([h.lastSubject(f.root), h.git(f.root, 'rev-list', '--count', 'HEAD')], [head, commits]);
  });

  test('after a failed fixer with an earlier report, each finish says where that report is', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    earlierReport(f);
    f.fixStart();
    const first = finish(f, '--agent-failed');
    assert.ok(first.includes('is from an earlier run'), first);
    assert.equal(finish(f), first);
  });

  // The session ended between the first and the last store of a finish.
  test('a finish that was begun is done before the next review, and it commits the report', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    f.fixStart();
    f.fixer();
    h.setState(f.root, f.run, {
      loop: { iteration: 1, waiting: 'done', files: ['src/a.js'] },
      owed: { stopped: null, report: true },
      finished: { stopped: null, report: true, failed: false },
    });
    refusedStart(f);
    assert.ok(finish(f).includes('Code Review Fix Complete'));
    assert.equal(h.git(f.root, 'status', '--porcelain', '--', f.paths.fix).trim(), '');
    h.verb(f.root, 'review.start', f.run);
  });

  test('a finish that is done removes nothing, also not the saved lane evidence', (t) => {
    const f = fixture(t);
    f.fixStart();
    f.fixer();
    f.loop('fix');
    f.reviewer('clean');
    f.loop('review');
    const tmp = createTempDir('gsd-7878-tmp-');
    t.after(() => cleanup(tmp));
    const env = { TMPDIR: tmp };
    const states = () => fs.readdirSync(tmp).filter((name) => name.startsWith('gsd-review-lane-evidence-'));
    const call = () => h.ok(f.root, ['query', 'review.fix-finish', '--run', f.run], { env }).json.messages;
    const first = call();
    for (const stem of ['REVIEW.iter2', 'REVIEW-FIX.iter2', 'REVIEW-FIX.previous', 'REVIEW-CARRIED']) {
      h.write(f.root, `${f.phase}/02-${stem}.md`, `${stem}\n`);
    }
    fs.mkdirSync(path.join(tmp, 'gsd-review-lanes-AbC123'));
    h.ok(f.root, ['lane-evidence-persist', f.paths.review, 'AbC123', 'auto'], { input: 'evidence\n', env });
    const before = snapshot(f);
    assert.deepEqual(call(), first);
    assert.deepEqual(snapshot(f), before);
    assert.equal(states().length, 1);
  });

  // The fixer can restore the committed report of an earlier run with git.
  test('a report with the bytes of the earlier one is not the report of the pass', (t) => {
    for (const text of ['2 --fix', '2 --fix --auto']) {
      const f = fixture(t, { text });
      earlierReport(f);
      const earlier = h.read(f.root, f.paths.fix);
      f.fixStart();
      h.write(f.root, f.paths.fix, earlier);
      assert.equal(f.fixStart().action, 'fix', `${text}: the fixer runs again`);
      h.write(f.root, f.paths.fix, earlier);
      const loop = f.loop('fix');
      assert.equal(loop.action, 'done', text);
      if (text.includes('--auto')) assert.ok(loop.message.includes('failed to produce fix report'), loop.message);
      const messages = finish(f);
      assert.ok(!messages.includes('Code Review Fix Complete'), `${text}: ${messages}`);
      assert.ok(messages.includes('is from an earlier run'), `${text}: ${messages}`);
      assert.equal(h.read(f.root, f.paths.fix), earlier, text);
    }
  });

  test('a later pass does not take a restored report of an earlier run for its own', (t) => {
    const f = fixture(t);
    earlierReport(f);
    const earlier = h.read(f.root, f.paths.fix);
    f.fixStart();
    f.fixer();
    f.loop('fix');
    f.reviewer();
    assert.deepEqual(step(f.loop('review')), ['fix', 2]);
    h.write(f.root, f.paths.fix, earlier);
    const loop = f.loop('fix');
    assert.equal(loop.action, 'done');
    assert.ok(loop.message.includes('failed to produce fix report'), loop.message);
    const messages = finish(f);
    assert.ok(!messages.includes('Code Review Fix Complete'), messages);
    assert.ok(messages.includes('is from an earlier run'), messages);
    assert.match(messages, /Latest saved report[^\n]*02-REVIEW-FIX\.iter2\.md/);
    assert.equal(h.read(f.root, f.paths.fix), earlier);
  });

  // #7610: the scope of a resumed run is empty, so review.scope answers `fix`, and the fix goes on where it is.
  test('a resume with an empty scope takes up the owed fix, and the next agent is the next one', (t) => {
    for (const [text, returned, next] of [
      ['2 --fix', false, 'fix'], ['2 --fix --auto', false, 'fix'], ['2 --fix --auto', true, 'review'],
    ]) {
      const f = fixture(t, { text });
      f.fixStart();
      if (returned) f.fixer();
      const scope = h.verb(f.root, 'review.scope', f.run);
      assert.deepEqual([scope.action, scope.finish_owed], ['fix', true], text);
      const answer = f.fixStart();
      assert.deepEqual([answer.action, answer.resumed], [next, true], `${text} ${returned}`);
    }
  });

  test('after a finish, fix-start says that the fix is finished and that a new run starts a new pass', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    f.fixStart();
    f.fixer();
    const owed = f.fixStart();
    assert.deepEqual([owed.action, owed.finished], ['ended', false]);
    assert.ok(owed.message.includes('Finish the fix.'), owed.message);
    finish(f);
    const done = f.fixStart();
    assert.deepEqual([done.action, done.finished], ['ended', true]);
    assert.ok(!done.message.includes('Finish the fix'), done.message);
    assert.ok(done.message.includes('is finished. A new run starts a new pass.'), done.message);
  });

  // The session ended after the report moved aside and before the pass was stored.
  test('a new review after a cut fix-start puts the earlier report back', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    earlierReport(f);
    const earlier = h.read(f.root, f.paths.fix);
    fs.renameSync(path.join(f.root, f.paths.fix), path.join(f.root, `${f.phase}/02-REVIEW-FIX.previous.md`));
    h.setState(f.root, f.run, { loop: { iteration: 1, waiting: 'fix', files: ['src/a.js'], unmoved: true } });
    h.verb(f.root, 'review.start', f.run);
    assert.equal(h.read(f.root, f.paths.fix), earlier);
    assert.equal(h.exists(f.root, `${f.phase}/02-REVIEW-FIX.previous.md`), false);
    assert.equal(h.stateOf(f.root, f.run).loop, undefined);
  });

  // A stopped review has nothing to finish, so the report must not stay under its copy name.
  test('a stopped review after a cut fix-start puts the earlier report back', (t) => {
    for (const stop of ['lane-evidence-clear', 'review.scope']) {
      const f = fixture(t, { text: '2 --fix --files=.planning/ROADMAP.md' });
      earlierReport(f);
      const earlier = h.read(f.root, f.paths.fix);
      fs.renameSync(path.join(f.root, f.paths.fix), path.join(f.root, `${f.phase}/02-REVIEW-FIX.previous.md`));
      h.setState(f.root, f.run, { loop: { iteration: 1, waiting: 'fix', files: ['src/a.js'], unmoved: true } });
      if (stop === 'review.scope') {
        fs.unlinkSync(path.join(f.root, f.paths.review));
        assert.equal(h.verb(f.root, stop, f.run).action, 'stop');
      } else {
        h.ok(f.root, [stop, '--run', f.run]);
      }
      assert.equal(h.read(f.root, f.paths.fix), earlier, stop);
      assert.equal(h.exists(f.root, `${f.phase}/02-REVIEW-FIX.previous.md`), false, stop);
    }
    // The gate of the review workflow stops before any other verb.
    const lines = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'code-review.md'), 'utf8').split(/\r?\n/);
    const from = lines.indexOf('<step name="check_config_gate">');
    assert.ok(lines.slice(from, lines.indexOf('</step>', from)).includes('gsd_run lane-evidence-clear --run {run}'));
  });

  test('a new review does not move a linked copy back to the report', (t) => {
    if (process.platform === 'win32') return t.skip('a file link needs a privilege on Windows');
    const f = fixture(t);
    const previous = path.join(f.root, `${f.phase}/02-REVIEW-FIX.previous.md`);
    fs.symlinkSync(path.join(f.root, 'nowhere'), previous);
    h.setState(f.root, f.run, { loop: { iteration: 1, waiting: 'fix', files: ['src/a.js'], unmoved: true } });
    const result = h.cli(f.root, ['query', 'review.start', '--run', f.run]);
    assert.notEqual(result.exitCode, 0, result.text);
    assert.ok(`${result.text}${result.stderr}`.includes('is a link. Remove the link and run again.'), result.stderr);
    assert.ok(fs.lstatSync(previous).isSymbolicLink());
  });

  test('a folder at the name of the carried file stops fix-start by name, on the first call and on a resume', (t) => {
    for (const resumed of [false, true]) {
      const f = fixture(t);
      if (resumed) f.fixStart();
      const carried = path.join(f.root, `${f.phase}/02-REVIEW-CARRIED.md`);
      cleanup(carried);
      fs.mkdirSync(carried);
      const before = h.stateOf(f.root, f.run);
      const result = h.cli(f.root, ['query', 'review.fix-start', '--run', f.run]);
      const said = `${result.text}${result.stderr}`;
      assert.notEqual(result.exitCode, 0, said);
      assert.ok(said.includes('02-REVIEW-CARRIED.md is a folder. Remove it and run again.'), said);
      assert.ok(!said.includes('    at '), said);
      assert.deepEqual(h.stateOf(f.root, f.run), before);
    }
  });

  test('a folder at the name of the carried file is named before the finish stores anything', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    f.fixStart();
    f.fixer();
    fs.mkdirSync(path.join(f.root, `${f.phase}/02-REVIEW-CARRIED.md`), { recursive: true });
    const before = h.stateOf(f.root, f.run);
    const result = h.cli(f.root, ['query', 'review.fix-finish', '--run', f.run]);
    assert.notEqual(result.exitCode, 0, result.text);
    assert.ok(`${result.text}${result.stderr}`.includes('02-REVIEW-CARRIED.md is a folder. Remove it and run again.'), result.stderr);
    assert.deepEqual(h.stateOf(f.root, f.run), before);
  });
});

// The table of src/review-run.cts: each state of the fix with each verb.
describe('#7878: the state table of the fix', () => {
  const files = ['src/a.js', 'src/b.js'];
  const loop = (waiting, iteration = 1) => ({ iteration, waiting, files });
  const owed = { stopped: null, report: false };
  const finished = { stopped: null, report: false, failed: false };
  const failed = { ...finished, failed: true };
  const STATES = {
    none: {},
    unmoved: { loop: { ...loop('fix'), unmoved: true } },
    'unmoved, owed': { loop: { ...loop('fix'), unmoved: true }, owed },
    fix: { loop: loop('fix'), owed },
    review: { loop: loop('review', 2), owed },
    done: { loop: loop('done'), owed },
    finishing: { loop: loop('done'), owed, finished },
    'finishing, no loop': { owed, finished },
    'finishing, failed': { owed, finished: failed },
    finished: { loop: loop('done'), finished },
    failed: { finished: failed },
  };
  const nameOf = (state) => {
    if (state.loop?.unmoved) return state.owed ? 'unmoved, owed' : 'unmoved';
    if (state.finished) {
      if (!state.owed) return state.finished.failed ? 'failed' : 'finished';
      if (state.finished.failed) return 'finishing, failed';
      return state.loop ? 'finishing' : 'finishing, no loop';
    }
    return state.loop ? state.loop.waiting : 'none';
  };
  // For each state: the state after review.start, or `refused`; then the answer and the state after fix-start,
  // fix-loop and fix-finish. An answer is the `action` of the verb, `no fix` (nothing to do) or `refused`.
  const TABLE = {
    none: ['none', ['fix', 'fix'], ['no fix', 'none'], ['no fix', 'none']],
    unmoved: ['none', ['fix', 'fix'], ['refused', 'unmoved'], ['refused', 'unmoved']],
    'unmoved, owed': ['refused', ['fix', 'fix'], ['refused', 'unmoved, owed'], ['refused', 'unmoved, owed']],
    fix: ['refused', ['fix', 'fix'], ['done', 'done'], ['said', 'finished']],
    review: ['refused', ['review', 'review'], ['review', 'review'], ['said', 'finished']],
    done: ['refused', ['ended', 'done'], ['done', 'done'], ['said', 'finished']],
    finishing: ['refused', ['ended', 'finishing'], ['done', 'finishing'], ['said', 'finished']],
    'finishing, no loop': ['refused', ['ended', 'finishing, no loop'], ['refused', 'finishing, no loop'], ['said', 'finished']],
    'finishing, failed': ['refused', ['ended', 'finishing, failed'], ['refused', 'finishing, failed'], ['said', 'failed']],
    finished: ['none', ['ended', 'finished'], ['done', 'finished'], ['said', 'finished']],
    failed: ['none', ['fix', 'fix'], ['refused', 'failed'], ['said', 'failed']],
  };
  // Without --auto, a reviewer that the loop waits for ends the fix.
  const WITHOUT_AUTO = { review: ['refused', ['ended', 'review'], ['review', 'review'], ['said', 'finished']] };

  const inState = (t, name, text) => {
    const f = fixture(t, { text });
    if (name === 'review') h.write(f.root, `${f.phase}/02-REVIEW.iter2.md`, h.read(f.root, f.paths.review));
    // Files that a finish removes, so that a finish that is done shows that it removes none.
    if (name === 'finished' || name === 'failed') {
      for (const stem of ['REVIEW.iter2', 'REVIEW-FIX.iter2', 'REVIEW-FIX.previous', 'REVIEW-CARRIED']) {
        h.write(f.root, `${f.phase}/02-${stem}.md`, `${stem}\n`);
      }
    }
    h.setState(f.root, f.run, STATES[name]);
    assert.equal(nameOf(h.stateOf(f.root, f.run)), name, 'the fixture has the state under test');
    return f;
  };
  /** Runs `verb`. A refused verb names `next`; `keeps` says that the folder of the phase stays as it is. */
  const call = (f, verb, answer, after, { next, keeps }) => {
    const before = [h.stateOf(f.root, f.run), snapshot(f)];
    const result = h.cli(f.root, ['query', verb, '--run', f.run]);
    const text = `${result.text}\n${result.stderr}`;
    if (answer === 'refused') {
      assert.notEqual(result.exitCode, 0, text);
      assert.ok(text.includes(next), text);
    } else {
      assert.equal(result.exitCode, 0, text);
      const said = result.json.message ?? result.json.messages?.join('\n') ?? '';
      assert.equal(said.includes('No fix was started'), answer === 'no fix', said);
      if (answer !== 'no fix' && answer !== 'said') assert.equal(result.json.action, answer, said);
    }
    assert.equal(nameOf(h.stateOf(f.root, f.run)), after);
    if (answer === 'refused' || answer === 'no fix') assert.deepEqual(h.stateOf(f.root, f.run), before[0]);
    if (answer === 'refused' || keeps) assert.deepEqual(snapshot(f), before[1]);
  };

  for (const text of ['2 --fix --auto', '2 --fix']) {
    for (const [name, row] of Object.entries(TABLE)) {
      const [afterStart, ...rows] = (text === '2 --fix' && WITHOUT_AUTO[name]) || row;
      test(`${text}, ${name}: review.start`, (t) => {
        const f = inState(t, name, text);
        if (afterStart === 'refused') {
          call(f, 'review.start', 'refused', name, { next: 'review.fix-finish' });
          return;
        }
        h.verb(f.root, 'review.start', f.run);
        assert.equal(nameOf(h.stateOf(f.root, f.run)), afterStart);
      });
      for (const [index, verb] of ['review.fix-start', 'review.fix-loop', 'review.fix-finish'].entries()) {
        test(`${text}, ${name}: ${verb}`, (t) => {
          const keeps = verb === 'review.fix-finish' && (name === 'finished' || name === 'failed');
          call(inState(t, name, text), verb, ...rows[index], { next: 'review.fix-start', keeps });
        });
      }
    }
  }

  // No verb writes these, and each would leave a run that says one thing and does another.
  test('a record whose owed and finished finish disagree is refused', (t) => {
    const stopped = { iteration: 2, waiting: 'fix' };
    for (const state of [
      { loop: loop('done'), owed, finished: { ...finished, report: true } },
      { loop: loop('done'), owed, finished: { ...finished, stopped } },
      { loop: loop('done'), owed: { ...owed, stopped }, finished: { ...finished, stopped: { iteration: 2, waiting: 'review' } } },
      { loop: loop('fix'), owed, finished },
      { loop: loop('review', 2), finished },
      { owed },
      { loop: loop('fix') },
    ]) {
      const f = fixture(t);
      h.setState(f.root, f.run, state);
      for (const verb of ['review.start', 'review.fix-finish']) {
        const result = h.cli(f.root, ['query', verb, '--run', f.run]);
        assert.notEqual(result.exitCode, 0, `${verb} ${JSON.stringify(state)}`);
        assert.ok(`${result.text}${result.stderr}`.includes('its state'), result.stderr);
      }
      assert.deepEqual(h.stateOf(f.root, f.run), JSON.parse(JSON.stringify(state)));
    }
  });
});
