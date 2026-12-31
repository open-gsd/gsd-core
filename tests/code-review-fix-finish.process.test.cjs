'use strict';

// #7878: review.accept and review.fix-finish make the messages and commits of the shell of code-review and its fix.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const OLD_COMMIT = fs.readFileSync(path.join(__dirname, 'fixtures', 'code-review-fix-ecded80a68', 'commit-fix-report.sh'), 'utf-8');
const OLD_CLEANUP = fs.readFileSync(path.join(__dirname, 'fixtures', 'code-review-fix-ecded80a68', 'cleanup-iteration-backups.sh'), 'utf-8');
const DOCS = { commit_docs: true };

const review = (status) => ['---', 'phase: 02-b', `status: ${status}`, 'depth: standard', 'files_reviewed: 1', 'files_reviewed_list:', '  - src/a.js', '---', ''].join('\n');
const report = (status = 'all_fixed') => ['---', 'phase: 02-b', ...(status ? [`status: ${status}`] : []), 'findings_in_scope: 1', 'fixed: 1', 'skipped: 0', 'iteration: 1', '---', ''].join('\n');
const REPORTS = { valid: report(), malformed: report(null), missing: null };

/** The state of a fix whose loop has ended, so that review.fix-finish has a fix to finish. */
const ENDED = { loop: { iteration: 1, waiting: 'done', files: ['src/a.js'] }, owed: { stopped: null, report: false } };

function fixture(t, { text = '2', config = DOCS, workstream = null, state = ENDED } = {}) {
  const { root, phase } = h.project(t, { config, workstream });
  const paths = { review: `${phase}/02-REVIEW.md`, fix: `${phase}/02-REVIEW-FIX.md` };
  const { run } = h.start(root, text);
  if (state !== null) h.setState(root, run, state);
  return { root, phase, run, paths, call: (name, ...rest) => h.verb(root, name, run, ...rest) };
}
const said = (answer) => answer.messages.join('\n');

describe('#7878: review.accept (row 16)', () => {
  test('a missing report and a report without a status give the messages of today and no commit', (t) => {
    const missing = fixture(t);
    const before = h.lastSubject(missing.root);
    assert.ok(said(missing.call('review.accept')).includes('Warning: Agent completed but REVIEW.md not found at '));
    const bad = fixture(t);
    h.write(bad.root, bad.paths.review, '---\nphase: 02-b\n---\n');
    assert.ok(said(bad.call('review.accept')).includes('invalid or missing frontmatter (no status field)'));
    assert.equal(h.lastSubject(missing.root), before);
    assert.notEqual(h.lastSubject(bad.root), 'docs(02): add code review report');
  });

  test('a clean, a CRLF and a findings report are committed with commit_docs, and not without it', (t) => {
    for (const text of [review('clean'), review('issues_found'), review('clean').replaceAll('\n', '\r\n')]) {
      const f = fixture(t);
      h.write(f.root, f.paths.review, text);
      assert.ok(said(f.call('review.accept')).includes('REVIEW.md created at '));
      assert.equal(h.lastSubject(f.root), 'docs(02): add code review report');
      assert.deepEqual(h.filesOfHead(f.root), [f.paths.review]);
    }
    // #6699: the archives of the earlier passes are committed with the report.
    const archived = fixture(t);
    const pass = `${archived.phase}/02-REVIEW.pass-1.md`;
    h.write(archived.root, pass, review('issues_found'));
    h.write(archived.root, archived.paths.review, review('clean'));
    archived.call('review.accept');
    assert.deepEqual(h.filesOfHead(archived.root), [pass, archived.paths.review].sort());
    const off = fixture(t, { config: { commit_docs: false } });
    h.write(off.root, off.paths.review, review('clean'));
    const before = h.lastSubject(off.root);
    off.call('review.accept');
    assert.equal(h.lastSubject(off.root), before);
  });

  test('a history that cannot be read for the id check is a warning, and the review goes on', (t) => {
    const f = fixture(t);
    h.write(f.root, `${f.phase}/02-REVIEW.pass-1.md`, 'a\0b');
    h.write(f.root, f.paths.review, review('issues_found'));
    const answer = said(f.call('review.accept'));
    assert.ok(answer.includes('Warning: the finding ids were not checked ('), answer);
    assert.ok(answer.includes('Code Review Complete'), answer);
  });

  test('a commit of the backups that the commit_docs policy of the phase skips is said (#5506)', (t) => {
    const f = fixture(t, { text: '2 --fix --auto', config: { commit_docs: true, phase_commit_docs: { 2: false } } });
    h.write(f.root, f.paths.review, review('issues_found'));
    h.write(f.root, f.paths.fix, report());
    const backup = `${f.phase}/02-REVIEW.iter2.md`;
    h.write(f.root, backup, 'b\n');
    const before = h.lastSubject(f.root);
    const answer = said(f.call('review.fix-finish'));
    assert.ok(answer.includes('Note: commit skipped by the commit_docs policy'), answer);
    assert.equal(h.exists(f.root, backup), true);
    assert.equal(h.lastSubject(f.root), before);
  });
});

describe('#7878: review.fix-finish', () => {
  test('without --auto the old block and the verb make the same message and commit (row 18)', { skip: h.BASH_SKIP }, (t) => {
    for (const [name, text] of Object.entries(REPORTS)) {
      const oldSide = fixture(t, { text: '2 --fix' });
      const newSide = fixture(t, { text: '2 --fix' });
      for (const side of [oldSide, newSide]) {
        h.write(side.root, side.paths.review, review('issues_found'));
        h.commit(side.root, 'docs(02): add code review report');
        if (text !== null) h.write(side.root, side.paths.fix, text);
      }
      const res = h.shell(OLD_COMMIT, oldSide.root, {
        env: {
          GSD_WS: '', AUTO_MODE: 'false', COMMIT_DOCS: 'true', PADDED_PHASE: '02',
          FIX_REPORT_PATH: path.join(oldSide.root, oldSide.paths.fix), REVIEW_PATH: path.join(oldSide.root, oldSide.paths.review),
        },
      });
      assert.equal(res.exitCode, 0, res.stderr);
      const answer = said(newSide.call('review.fix-finish'));
      const first = res.stdout.split('\n')[0].split(' at ')[0];
      assert.ok(answer.includes(first), `${name}: ${first} not in ${answer}`);
      assert.equal(h.lastSubject(newSide.root), h.lastSubject(oldSide.root), name);
      assert.deepEqual(h.filesOfHead(newSide.root), h.filesOfHead(oldSide.root), name);
    }
  });

  test('the old cleanup of iteration backups and the verb leave the same folder and commits (row 18)', { skip: h.BASH_SKIP }, (t) => {
    for (const [auto, status] of [[false, 'clean'], [true, 'clean'], [true, 'issues_found']]) {
      const text = auto ? '2 --fix --auto' : '2 --fix';
      const [oldSide, newSide] = [fixture(t, { text }), fixture(t, { text })];
      for (const side of [oldSide, newSide]) {
        h.write(side.root, side.paths.review, review(status));
        h.write(side.root, `${side.phase}/02-REVIEW.iter2.md`, 'committed backup\n');
        h.commit(side.root, 'docs(02): add code review report');
        h.write(side.root, `${side.phase}/02-REVIEW-FIX.iter3.md`, 'untracked backup\n');
        h.write(side.root, side.paths.fix, report());
      }
      const env = {
        GSD_WS: '', AUTO_MODE: String(auto), COMMIT_DOCS: 'true', PADDED_PHASE: '02',
        FIX_REPORT_PATH: path.join(oldSide.root, oldSide.paths.fix), REVIEW_PATH: path.join(oldSide.root, oldSide.paths.review),
      };
      for (const source of [OLD_COMMIT, OLD_CLEANUP]) {
        const res = h.shell(source, oldSide.root, { env });
        assert.equal(res.exitCode, 0, res.stderr);
      }
      newSide.call('review.fix-finish');
      const stateOf = ({ root }) => ({
        log: h.git(root, 'log', '--format=%s', '--name-status'),
        status: h.git(root, 'status', '--porcelain', '-uall').split('\n').filter((line) => !line.includes('.planning/runs/')),
        files: fs.readdirSync(path.join(root, oldSide.phase)).sort(),
      });
      assert.deepEqual(stateOf(newSide), stateOf(oldSide), `auto ${auto}, ${status}`);
    }
  });

  test('a review that failed still ends the run: the run end block removes the record (row 30)', { skip: h.BASH_SKIP }, (t) => {
    const f = fixture(t);
    assert.ok(said(f.call('review.accept')).includes('REVIEW.md not found'), 'the review failed');
    assert.equal(h.exists(f.root, `.planning/runs/${f.run}.json`), true);
    const res = h.shell(h.block('code-review.md', ['run end'], { run: f.run }), f.root);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(h.exists(f.root, `.planning/runs/${f.run}.json`), false);
  });

  test('which files each kind of report commits, with and without --auto (row 25)', (t) => {
    for (const auto of [false, true]) {
      for (const [name, text] of Object.entries(REPORTS)) {
        const f = fixture(t, { text: auto ? '2 --fix --auto' : '2 --fix' });
        h.write(f.root, f.paths.review, review('issues_found'));
        h.commit(f.root, 'docs(02): add code review report');
        h.write(f.root, f.paths.review, review('clean'));
        if (text !== null) h.write(f.root, f.paths.fix, text);
        const before = h.lastSubject(f.root);
        f.call('review.fix-finish');
        const expected = [...(name === 'valid' ? [f.paths.fix] : []), ...(auto ? [f.paths.review] : [])].sort();
        const label = `${name}, auto ${auto}`;
        if (expected.length === 0) {
          assert.equal(h.lastSubject(f.root), before, label);
          continue;
        }
        assert.equal(h.lastSubject(f.root), `docs(02): ${name === 'valid' ? 'add code review fix report' : 'update code review report'}`, label);
        assert.deepEqual(h.filesOfHead(f.root), expected, label);
      }
    }
  });

  test('backups are removed only after a clean end of the --auto loop (row 25)', (t) => {
    for (const [status, stays] of [['clean', false], ['issues_found', true]]) {
      const f = fixture(t, { text: '2 --fix --auto' });
      h.write(f.root, f.paths.review, review(status));
      h.write(f.root, f.paths.fix, report());
      const backup = `${f.phase}/02-REVIEW.iter2.md`;
      const note = `${f.phase}/02-REVIEW.iter2-notes.md`;
      h.write(f.root, backup, 'b\n');
      h.write(f.root, note, 'n\n');
      const pass = `${f.phase}/02-REVIEW.pass-1.md`;
      h.write(f.root, pass, review('issues_found'));
      f.call('review.fix-finish');
      assert.equal(h.exists(f.root, pass), true, 'an archive of a pass is not a backup');
      assert.equal(h.exists(f.root, backup), stays, status);
      assert.equal(h.exists(f.root, note), true, 'only <stem>.iter<digits>.md is a backup');
    }
  });

  test('without commit_docs the backups follow the same rule and nothing is committed (row 25)', (t) => {
    for (const [status, stays] of [['clean', false], ['issues_found', true]]) {
      const f = fixture(t, { text: '2 --fix --auto', config: { commit_docs: false } });
      h.write(f.root, f.paths.review, review(status));
      h.write(f.root, f.paths.fix, report());
      const backup = `${f.phase}/02-REVIEW.iter2.md`;
      h.write(f.root, backup, 'b\n');
      const before = h.lastSubject(f.root);
      f.call('review.fix-finish');
      assert.equal(h.exists(f.root, backup), stays, status);
      assert.equal(h.lastSubject(f.root), before, status);
    }
  });

  test('a commit of the retained backups that fails is reported, and the backups stay (#5506)', (t) => {
    const f = fixture(t, { text: '2 --fix --auto' });
    h.write(f.root, f.paths.review, review('issues_found'));
    h.write(f.root, f.paths.fix, report());
    const backup = `${f.phase}/02-REVIEW.iter2.md`;
    h.write(f.root, backup, 'b\n');
    fs.writeFileSync(path.join(f.root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const answer = said(f.call('review.fix-finish'));
    assert.ok(answer.includes('iteration backup commit failed'), answer);
    assert.equal(h.exists(f.root, backup), true);
  });

  test('the summary reads the fields of the fix report and names what is left (rows 18, 26)', (t) => {
    const finish = (fixReport, earlier = null) => {
      const f = fixture(t, { text: '2 --fix' });
      h.write(f.root, f.paths.review, review('issues_found'));
      h.write(f.root, f.paths.fix, fixReport);
      if (earlier !== null) h.write(f.root, `${f.phase}/02-REVIEW.iter2.md`, earlier);
      return said(f.call('review.fix-finish'));
    };
    const all = finish(report());
    assert.match(all, /Findings:\s*1\b/);
    assert.match(all, /Fixed:\s*1\b/);
    assert.match(all, /Status:\s*all_fixed\b/);
    assert.ok(all.includes('All issues resolved.'), all);

    const none = finish(report().replace('findings_in_scope: 1', 'findings_in_scope: 0'));
    assert.ok(none.includes('No findings were in fix scope') && !none.includes('All issues resolved'), none);

    const partial = finish(report('partial'));
    assert.ok(partial.includes('Some issues could not be fixed automatically.') && !partial.includes('All issues resolved'), partial);

    const open = finish(report(), `${review('issues_found')}\n### CR-02: Still here\n\ntext\n`);
    assert.ok(open.includes('remain open: CR-02') && !open.includes('All issues resolved'), open);

    // The next command of each summary.
    assert.ok(all.includes('verify-work'), all);
    assert.ok(open.includes('code-review 2 --fix') && !open.includes('verify-work'), open);
    assert.ok(partial.includes('verify-work') && partial.includes('Re-review code'), partial);
  });

  test('a review history that cannot be read is said, and nothing is called resolved (#6699)', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    h.write(f.root, f.paths.review, review('issues_found'));
    h.write(f.root, f.paths.fix, report());
    fs.mkdirSync(path.join(f.root, `${f.phase}/02-REVIEW-DISPOSITION.md`));
    const answer = said(f.call('review.fix-finish'));
    assert.ok(answer.includes('the review history could not be read') && !answer.includes('All issues resolved'), answer);
  });

  test('a follow-up command names the workstream only in a workstream run (row 26)', (t) => {
    const inRoot = said(fixture(t).call('review.accept'));
    assert.ok(inRoot.includes('code-review 2') && !inRoot.includes('--ws'), inRoot);
    const inFoo = said(fixture(t, { text: '2 --ws foo', workstream: 'foo' }).call('review.accept'));
    assert.match(inFoo, /code-review 2 .*--ws foo|code-review 2 --ws foo/);
  });
});

describe('#7878: the summaries of review.accept and review.fix-finish', () => {
  const findings = (key, count) => ['---', 'phase: 02-b', 'status: issues_found', 'depth: standard', 'files_reviewed: 1', 'findings:',
    `  ${key}: ${count}`, '  warning: 2', '  info: 1', `  total: ${count + 3}`, '---', '', `### ${key === 'blocker' ? 'BL' : 'CR'}-01: The first problem`, '',
    'text', ''].join('\n');

  test('critical and blocker counts are the Critical count, and the first headings are shown (row 16)', (t) => {
    for (const [key, count, id] of [['critical', 5, 'CR-01'], ['blocker', 8, 'BL-01']]) {
      for (const eol of ['\n', '\r\n']) {
        const f = fixture(t);
        h.write(f.root, f.paths.review, findings(key, count).replaceAll('\n', eol));
        const answer = said(f.call('review.accept'));
        assert.match(answer, new RegExp(`Critical:\\s*${count}\\b`), answer);
        assert.match(answer, /Warning:\s*2\b/, answer);
        assert.ok(answer.includes(`### ${id}: The first problem`), answer);
      }
    }
  });

  test('a fix report with CRLF line ends is valid and committed (row 18)', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    h.write(f.root, f.paths.review, review('issues_found'));
    h.commit(f.root, 'docs(02): add code review report');
    h.write(f.root, f.paths.fix, report().replaceAll('\n', '\r\n'));
    assert.ok(said(f.call('review.fix-finish')).includes('REVIEW-FIX.md created at '));
    assert.equal(h.lastSubject(f.root), 'docs(02): add code review fix report');
    assert.deepEqual(h.filesOfHead(f.root), [f.paths.fix]);
  });

  test('without a fix report the earlier one is put back, or the newest saved one is named (row 18)', (t) => {
    const earlier = fixture(t, { text: '2 --fix' });
    h.write(earlier.root, earlier.paths.review, review('issues_found'));
    h.write(earlier.root, `${earlier.phase}/02-REVIEW-FIX.previous.md`, report());
    const restored = said(earlier.call('review.fix-finish'));
    assert.ok(restored.includes('No fix report generated') && restored.includes('is from an earlier run'), restored);
    assert.ok(restored.includes('code-review 2 --fix'), restored);
    assert.equal(h.read(earlier.root, earlier.paths.fix), report());
    assert.equal(h.exists(earlier.root, `${earlier.phase}/02-REVIEW-FIX.previous.md`), false);
    // One finish never says both that the file is missing and that it is from an earlier run.
    assert.ok(restored.includes('The fixer wrote no report in this pass') && !restored.includes('REVIEW-FIX.md not found'), restored);
    // #7304: the report that was put back belongs to the earlier run, so no commit touches it.
    assert.equal(h.git(earlier.root, 'log', '--format=%s', '--', earlier.paths.fix).trim(), '');

    const saved = fixture(t, { text: '2 --fix' });
    h.write(saved.root, saved.paths.review, review('issues_found'));
    h.write(saved.root, `${saved.phase}/02-REVIEW-FIX.iter2.md`, report());
    const named = said(saved.call('review.fix-finish'));
    assert.match(named, /Latest saved report \(may be from an earlier run\): [^\n]*02-REVIEW-FIX\.iter2\.md/);
    assert.equal(h.exists(saved.root, saved.paths.fix), false);
  });

  test('a tracked fix report that the --auto loop removed is committed as removed, and not without --auto (row 25)', (t) => {
    for (const [auto, text] of [[true, '2 --fix --auto'], [false, '2 --fix']]) {
      const f = fixture(t, { text });
      h.write(f.root, f.paths.review, review('issues_found'));
      h.write(f.root, f.paths.fix, report());
      h.commit(f.root, 'docs(02): add code review fix report');
      fs.unlinkSync(path.join(f.root, f.paths.fix));
      const before = h.lastSubject(f.root);
      f.call('review.fix-finish');
      if (!auto) {
        assert.equal(h.lastSubject(f.root), before);
        continue;
      }
      assert.equal(h.lastSubject(f.root), 'docs(02): update code review report');
      assert.ok(h.filesOfHead(f.root).includes(f.paths.fix));
      assert.equal(h.git(f.root, 'ls-files', '--', f.paths.fix).trim(), '');
    }
  });

  test('after a failed fixer a valid partial report is not committed and no backup is removed (rows 24, 33)', (t) => {
    for (const [auto, text] of [[true, '2 --fix --auto'], [false, '2 --fix']]) {
      const f = fixture(t, { text });
      h.write(f.root, f.paths.review, review('issues_found'));
      h.commit(f.root, 'docs(02): add code review report');
      // A clean review is what lets a good --auto run remove the backups and commit REVIEW.md.
      h.write(f.root, f.paths.review, review('clean'));
      h.write(f.root, f.paths.fix, report('partial'));
      const backup = `${f.phase}/02-REVIEW.iter2.md`;
      h.write(f.root, backup, 'b\n');
      const before = h.lastSubject(f.root);
      const answer = said(f.call('review.fix-finish', '--agent-failed'));
      assert.ok(answer.includes('Partial success') && answer.includes('git log for fix(02)'), answer);
      assert.ok(answer.includes('code-review 2 --fix'), answer);
      assert.equal(h.lastSubject(f.root), before, `auto ${auto}`);
      assert.equal(h.exists(f.root, backup), true, `auto ${auto}`);
    }
  });

  test('after a failed fixer no summary says success, whatever the report says', (t) => {
    for (const text of [report(), report().replace('findings_in_scope: 1', 'findings_in_scope: 0'), report(null)]) {
      const f = fixture(t, { text: '2 --fix' });
      h.write(f.root, f.paths.review, review('issues_found'));
      h.write(f.root, f.paths.fix, text);
      const answer = said(f.call('review.fix-finish', '--agent-failed'));
      assert.doesNotMatch(answer, /Code Review Fix Complete|All issues resolved|No findings were in fix scope|created at /, answer);
      assert.ok(answer.includes('Partial success'), answer);
    }
  });

  test('after a failed fixer without a report the earlier one is put back, and each line is said one time', (t) => {
    const f = fixture(t, { text: '2 --fix --ws foo', workstream: 'foo' });
    h.write(f.root, f.paths.review, review('issues_found'));
    h.write(f.root, `${f.phase}/02-REVIEW-FIX.previous.md`, report());
    const answer = said(f.call('review.fix-finish', '--agent-failed'));
    assert.ok(answer.includes('No fixes applied.') && answer.includes('is from an earlier run'), answer);
    assert.equal(answer.split('git log').length, 2, answer);
    assert.match(answer, /code-review 2 --fix --ws foo/);
    assert.equal(h.read(f.root, f.paths.fix), report());
  });

  test('"no findings were in fix scope" is said for all_fixed only (#4100)', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    h.write(f.root, f.paths.review, review('issues_found'));
    h.write(f.root, f.paths.fix, report('partial').replace('findings_in_scope: 1', 'findings_in_scope: 0'));
    const answer = said(f.call('review.fix-finish'));
    assert.ok(answer.includes('Some issues could not be fixed') && !answer.includes('No findings were in fix scope'), answer);
  });

  test('both summaries name the phase and its name', (t) => {
    const f = fixture(t, { text: '2 --fix' });
    h.write(f.root, f.paths.review, review('issues_found'));
    h.write(f.root, f.paths.fix, report());
    assert.match(said(f.call('review.accept')), /Code Review Complete: Phase \S+ \(b\)/);
    assert.match(said(f.call('review.fix-finish')), /Code Review Fix Complete: Phase \S+ \(b\)/);
  });
});

describe('#7878: the fix verbs with a phases folder that leads out of the project', () => {
  /** Moves `.planning/phases` to a folder outside the project and leaves a link to it. */
  function linkPhasesOut(t, root) {
    const outside = createTempDir('gsd-7878-phases-');
    t.after(() => cleanup(outside));
    const inside = path.join(root, '.planning', 'phases');
    fs.renameSync(inside, path.join(outside, 'phases'));
    fs.symlinkSync(path.join(outside, 'phases'), inside, 'junction');
    return path.join(outside, 'phases', '02-b');
  }

  test('fix-start, fix-loop and fix-finish are refused and remove nothing there', (t) => {
    for (const name of ['review.fix-start', 'review.fix-loop', 'review.fix-finish']) {
      const f = fixture(t, { text: '2 --fix --auto' });
      h.write(f.root, f.paths.review, review('issues_found'));
      h.write(f.root, `${f.phase}/02-REVIEW-FIX.previous.md`, report());
      const out = linkPhasesOut(t, f.root);
      for (const file of ['02-REVIEW-FIX.md', '02-REVIEW-CARRIED.md', '02-REVIEW.iter2.md']) fs.writeFileSync(path.join(out, file), report());
      const before = fs.readdirSync(out).sort();
      const result = h.cli(f.root, ['query', name, '--run', f.run]);
      assert.notEqual(result.exitCode, 0, `${name}: ${result.text}`);
      for (const file of before) assert.ok(fs.existsSync(path.join(out, file)), `${name} removed ${file}`);
    }
  });
});

describe('#7878: a review report that is a link', () => {
  function linkReview(t, f) {
    const outside = createTempDir('gsd-7878-report-');
    t.after(() => cleanup(outside));
    const target = path.join(outside, 'target.md');
    fs.writeFileSync(target, `${review('issues_found')}\n### CR-99: Text of the target\n`);
    if (h.exists(f.root, f.paths.review)) fs.unlinkSync(path.join(f.root, f.paths.review));
    fs.symlinkSync(target, path.join(f.root, f.paths.review));
  }
  const refused = (f, name, ...rest) => {
    const result = h.cli(f.root, ['query', name, '--run', f.run, ...rest]);
    assert.notEqual(result.exitCode, 0, `${name}: ${result.stdout}`);
    assert.ok(`${result.text}\n${result.stderr}`.includes('is a link'), result.text);
    assert.ok(!`${result.stdout}${result.stderr}`.includes('CR-99'), result.stdout);
  };

  test('accept and the start of the loop refuse it before a read or a copy', (t) => {
    if (process.platform === 'win32') return t.skip('a file link needs a privilege on Windows');
    const accept = fixture(t);
    linkReview(t, accept);
    refused(accept, 'review.accept');
    const loop = fixture(t, { text: '2 --fix --auto' });
    h.write(loop.root, loop.paths.fix, report());
    linkReview(t, loop);
    refused(loop, 'review.fix-loop');
    assert.equal(h.exists(loop.root, `${loop.phase}/02-REVIEW.iter2.md`), false);
  });

  test('a link that the re-review or the fix left is refused too', (t) => {
    if (process.platform === 'win32') return t.skip('a file link needs a privilege on Windows');
    for (const after of ['review', 'fix']) {
      const f = fixture(t, { text: '2 --fix --auto', state: null });
      h.write(f.root, f.paths.review, review('issues_found'));
      f.call('review.fix-start');
      h.write(f.root, f.paths.fix, report());
      f.call('review.fix-loop');
      if (after === 'fix') {
        f.call('review.fix-loop', '--after', 'review');
      }
      linkReview(t, f);
      refused(f, 'review.fix-loop', '--after', after);
    }
  });
});
