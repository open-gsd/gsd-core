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
      if (shell === 'zsh' && skipIfNoShell(t, 'zsh')) return;
      const f = fixture(t);
      const run =(words, without = []) => {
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
