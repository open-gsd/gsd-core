'use strict';

// #7878: review-lane dispatch-step takes its values from the run; its documented form stays as it was.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

/** A stand-in codex first on PATH, so that no installed reviewer is ever started. */
function stubLane(root) {
  const dir = path.join(root, 'stub');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'codex'), '#!/bin/sh\ncat >/dev/null 2>&1\necho "## Review"\necho ok\n', { mode: 0o755 });
  return { PATH: `${dir}${path.delimiter}${process.env.PATH}` };
}

describe('#7878: external reviewer lanes', { skip: h.BASH_SKIP }, () => {
  test('lanes asked for without a base are skipped with the warning of today (row 15)', (t) => {
    const { root } = h.project(t, { sources: [], summary: null });
    h.write(root, 'src/a.js', 'x\n');
    // A history with no commit of the phase: only then is there no diff base.
    h.git(root, 'checkout', '-q', '--orphan', 'unrelated');
    h.git(root, 'rm', '-r', '-q', '--cached', '.');
    h.commit(root, 'chore: unrelated', 'src/a.js');
    const env = stubLane(root);
    const { run } = h.start(root, '2 --codex --files src/a.js');
    assert.equal(h.verb(root, 'review.scope', run).base, '');
    const res = h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
    assert.ok(res.stderr.includes('external reviewer lane(s) requested (codex) but no diff base could be resolved'), res.stderr);
    assert.ok(!res.stdout.includes('<external_reviewer_evidence>'), res.stdout);
  });

  test('a lane gets the names of the top folder, not those of the folder of the shell', (t) => {
    const { root } = h.project(t, { sources: [], summary: null });
    fs.mkdirSync(path.join(root, 'app'));
    h.git(root, 'mv', '.planning', 'app/.planning');
    h.write(root, 'app/src/new.js', 'x\n');
    h.write(root, 'app/.planning/phases/02-b/02-01-SUMMARY.md', ['---', 'key-files:', '  created:', '    - src/new.js', '---', ''].join('\n'));
    h.commit(root, 'feat(02-01): work');
    h.write(root, 'app/app/src/new.js', 'other\n');
    const env = stubLane(root);
    // The stand-in keeps the prompt that it was given.
    fs.writeFileSync(path.join(root, 'stub', 'codex'), '#!/bin/sh\ncat >"$0.prompt"\necho "## Review"\necho ok\n', { mode: 0o755 });
    const app = path.join(root, 'app');
    const { run } = h.start(app, '2 --codex');
    h.verb(app, 'review.scope', run);
    h.ok(app, ['review-lane', 'dispatch-step', '--run', run], { env });
    const prompt = h.read(root, 'stub/codex.prompt');
    assert.ok(prompt.includes('app/src/new.js'), prompt);
    assert.ok(!prompt.includes('app/app/src/new.js'), prompt);
  });

  test('the evidence of a lane is printed as one element (row 15)', (t) => {
    const { root } = h.project(t);
    const env = stubLane(root);
    const { run } = h.start(root, '2 --codex');
    h.verb(root, 'review.scope', run);
    const res = h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
    assert.equal(res.stdout.split('<external_reviewer_evidence>').length - 1, 1, res.stdout);
    assert.ok(res.stdout.includes('</external_reviewer_evidence>') && res.stdout.includes('- codex: '), res.stdout);
    assert.ok(res.stdout.includes('UNVERIFIED'), res.stdout);
  });

  // coderabbit takes no prompt, so its lane fails in every host before anything is run.
  test('one of two lanes fails: it warns, and the evidence of the other is printed (row 15)', (t) => {
    const { root } = h.project(t);
    const env = stubLane(root);
    const { run } = h.start(root, '2 --codex --coderabbit');
    h.verb(root, 'review.scope', run);
    const res = h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
    assert.ok(res.stderr.includes("Warning: external reviewer lane 'coderabbit' failed (prompt_channel_unsupported"), res.stderr);
    assert.ok(res.stdout.includes('<external_reviewer_evidence>') && res.stdout.includes('- codex: '), res.stdout);
    assert.ok(!res.stdout.includes('- coderabbit: '), res.stdout);
  });

  test('a lane path with a control character is rejected with the warning of today (row 15)', (t) => {
    const { root } = h.project(t);
    const tmp = createTempDir('gsd-7878-\u0001-');
    t.after(() => cleanup(tmp));
    const env = { ...stubLane(root), TMPDIR: tmp };
    const { run } = h.start(root, '2 --codex');
    h.verb(root, 'review.scope', run);
    const res = h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
    assert.ok(res.stderr.includes('external reviewer dispatch rejected (invalid_provenance)'), res.stderr);
    assert.ok(!res.stdout.includes('<external_reviewer_evidence>'), res.stdout);
  });

  test('the documented form without a run gives the same result shape (row 33)', (t) => {
    const { root } = h.project(t);
    const env = stubLane(root);
    const runDir = createTempDir('gsd-review-lanes-');
    t.after(() => cleanup(runDir));
    const base = h.git(root, 'rev-parse', 'HEAD~2').trim();
    const res = h.ok(root, ['review-lane', 'dispatch-step', '--repo-root', root, '--depth', 'standard', '--base-sha', base,
      '--run-dir', runDir, '--explicit', 'codex', '--cap-id', 'code-review', '--point', 'execute:post', '--raw'],
    { input: 'src/a.js\n', env });
    assert.equal(res.json.ok, true, res.text);
    assert.deepEqual(res.json.results.map((r) => [r.slug, r.ok]), [['codex', true]]);
    assert.ok(fs.existsSync(res.json.results[0].reviewPath));
  });

  test('the evidence element tells the reviewer to verify each claim and names the four prohibitions (row 15)', (t) => {
    const { root } = h.project(t);
    const env = stubLane(root);
    const { run } = h.start(root, '2 --codex');
    h.verb(root, 'review.scope', run);
    const { stdout } = h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
    for (const words of ['UNVERIFIED', 're-open and re-read', 'no source mutation', 'no test execution', 'no background processes', 'no active polling']) {
      assert.ok(stdout.includes(words), `${words}: ${stdout}`);
    }
  });

  // SAFE-01: the lane gets the repository root, the depth and the base that the scope stored.
  test('the lane is given the root, the depth and the base of review.scope, also at the wave point (row 15)', (t) => {
    const { root } = h.project(t, { config: { workflow: { code_review_point: 'execute:wave:post' } } });
    const env = stubLane(root);
    fs.writeFileSync(path.join(root, 'stub', 'codex'), '#!/bin/sh\ncat >"${0%/*}/prompt"\necho "## Review"\necho ok\n', { mode: 0o755 });
    const { run } = h.start(root, '2 --codex --depth quick');
    const scope = h.verb(root, 'review.scope', run);
    h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
    const prompt = h.read(root, 'stub/prompt');
    assert.ok(prompt.includes('Repository root: ') && prompt.includes('Review depth: quick'), prompt);
    const sha = (ref) => h.git(root, 'rev-parse', ref).trim();
    assert.equal(sha(/Base SHA: (\S+)/.exec(prompt)[1]), sha(scope.base));
  });

  test('a lane gets the depth of the reviewer, which counts each file of the scope', (t) => {
    const outside = createTempDir('gsd-7878-outside-');
    t.after(() => cleanup(outside));
    const far = path.join(outside, 'far.js').replace(/\\/g, '/');
    fs.writeFileSync(far, 'x\n');
    // 50 files of the checkout and one outside: over the limit of a deep review only with the outside one.
    const sources = Array.from({ length: 50 }, (_, i) => `src/f${String(i).padStart(2, '0')}.js`);
    const { root } = h.project(t, { sources, summary: [...sources, far] });
    const env = stubLane(root);
    fs.writeFileSync(path.join(root, 'stub', 'codex'), '#!/bin/sh\ncat >"${0%/*}/prompt"\necho "## Review"\necho ok\n', { mode: 0o755 });
    const { run } = h.start(root, '2 --codex --depth deep');
    assert.equal(h.verb(root, 'review.scope', run).depth, 'standard');
    h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
    assert.ok(h.read(root, 'stub/prompt').includes('Review depth: standard'), h.read(root, 'stub/prompt'));
  });

  // COMP-01: without a lane flag the step does nothing.
  test('without a lane flag no lane runs and nothing is printed (row 15)', (t) => {
    const { root } = h.project(t);
    const env = stubLane(root);
    const { run } = h.start(root, '2');
    h.verb(root, 'review.scope', run);
    const res = h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
    assert.equal(res.stdout.trim(), '');
    assert.equal(res.stderr.includes('Warning'), false, res.stderr);
  });

  // #5019: the --auto loop reviews again, so the evidence of the first review is kept past review.accept.
  test('after review.accept the evidence is kept under --auto, and not without it or for a report that is not valid (row 16)', (t) => {
    for (const [text, report, kept] of [
      ['2 --codex --fix --auto', '---\nstatus: issues_found\n---\n', true],
      ['2 --codex', '---\nstatus: issues_found\n---\n', false],
      ['2 --codex --fix --auto', '---\nphase: 02-b\n---\n', false],
      ['2 --codex --fix --auto', null, false],
      // coderabbit takes no prompt, so this run has no evidence to keep.
      ['2 --coderabbit --fix --auto', '---\nstatus: issues_found\n---\n', false],
    ]) {
      const { root, phase } = h.project(t);
      const tmp = createTempDir('gsd-7878-tmp-');
      t.after(() => cleanup(tmp));
      const env = { ...stubLane(root), TMPDIR: tmp, TEMP: tmp, TMP: tmp };
      const { run } = h.start(root, text);
      const call = (args) => h.ok(root, args, { env });
      call(['query', 'review.scope', '--run', run]);
      call(['review-lane', 'dispatch-step', '--run', run]);
      if (report !== null) h.write(root, `${phase}/02-REVIEW.md`, report);
      call(['query', 'review.accept', '--run', run]);
      const saved = call(['lane-evidence-read', `${phase}/02-REVIEW.md`]).stdout;
      assert.equal(saved.includes('<external_reviewer_evidence>'), kept, `${text} ${report}: ${saved}`);
      const laneDirs = fs.readdirSync(tmp).filter((name) => name.startsWith('gsd-review-lanes-'));
      assert.equal(laneDirs.length > 0, kept, `${text} ${report}: ${laneDirs.join()}`);
    }
  });

  test('a commit of the report that fails is a warning, and the lane dir is still removed', (t) => {
    const { root, phase } = h.project(t, { config: { commit_docs: true } });
    const tmp = createTempDir('gsd-7878-tmp-');
    t.after(() => cleanup(tmp));
    const env = { ...stubLane(root), TMPDIR: tmp, TEMP: tmp, TMP: tmp };
    const { run } = h.start(root, '2 --codex');
    h.ok(root, ['query', 'review.scope', '--run', run], { env });
    h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
    h.write(root, `${phase}/02-REVIEW.md`, '---\nstatus: issues_found\n---\n');
    fs.writeFileSync(path.join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const res = h.ok(root, ['query', 'review.accept', '--run', run], { env });
    assert.match(`${res.stdout}${res.stderr}`, /not committed/);
    assert.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith('gsd-review-lanes-')), []);
  });
});

// #5019: the saved evidence lives only while the fix loop can still read it.
describe('#7878: the saved lane evidence in the later verbs', () => {
  const BLOCK = 'lane-evidence-marker-5019';

  /** A started run with a saved evidence state that names a lane dir. */
  function seeded(t, text, { review = 'issues_found', ...project } = {}) {
    const { root, phase } = h.project(t, project);
    const tmp = createTempDir('gsd-7878-tmp-');
    t.after(() => cleanup(tmp));
    const env = { TMPDIR: tmp, TEMP: tmp, TMP: tmp };
    const report = `${phase}/02-REVIEW.md`;
    if (review !== null) h.write(root, report, `---\nstatus: ${review}\nfiles_reviewed_list:\n  - src/a.js\n---\n`);
    const { run } = h.start(root, text);
    const lanes = path.join(tmp, 'gsd-review-lanes-AbC123');
    fs.mkdirSync(lanes);
    h.ok(root, ['lane-evidence-persist', report, 'AbC123', 'auto'], { input: `${BLOCK}\n`, env });
    const states = () => fs.readdirSync(tmp).filter((name) => name.startsWith('gsd-review-lane-evidence-'));
    assert.equal(states().length, 1, 'the fixture has evidence');
    const call = (name, ...rest) => h.cli(root, ['query', name, '--run', run, ...rest], { env });
    return { root, phase, tmp, env, run, lanes, states, call };
  }
  const gone = (f, label) => assert.deepEqual([f.states(), fs.existsSync(f.lanes)], [[], false], label);

  test('review.fix-start removes it when there is nothing to fix or no REVIEW.md', (t) => {
    for (const review of ['clean', null]) {
      const f = seeded(t, '2 --fix --auto', { review });
      f.call('review.fix-start');
      gone(f, `review ${review}`);
    }
  });

  test('review.fix-start removes it when the review history cannot be read', (t) => {
    const f = seeded(t, '2 --fix --auto', { review: 'clean' });
    fs.mkdirSync(path.join(f.root, `${f.phase}/02-REVIEW-DISPOSITION.md`));
    assert.notEqual(f.call('review.fix-start').exitCode, 0);
    gone(f, 'unreadable history');
  });

  test('review.fix-finish removes it', (t) => {
    for (const text of ['2 --fix', '2 --fix --auto']) {
      const f = seeded(t, text);
      assert.equal(f.call('review.fix-start').exitCode, 0);
      const res = f.call('review.fix-finish');
      assert.equal(res.exitCode, 0, res.stderr);
      gone(f, text);
    }
  });

  test('an empty scope removes it with --fix, and leaves the state of another run without --fix', (t) => {
    for (const [text, kept] of [['2 --fix', false], ['2', true]]) {
      const f = seeded(t, text, { sources: [], summary: null });
      const res = f.call('review.scope');
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(f.states().length === 1, kept, text);
    }
  });

  test('the re-review of review.fix-loop gets the saved evidence, and nothing without its lane dir', (t) => {
    for (const present of [true, false]) {
      const f = seeded(t, '2 --fix --auto');
      assert.equal(f.call('review.fix-start').exitCode, 0);
      h.write(f.root, `${f.phase}/02-REVIEW-FIX.md`, '---\nstatus: partial\nfindings_in_scope: 2\n---\n');
      if (!present) cleanup(f.lanes);
      const res = f.call('review.fix-loop');
      assert.equal(res.exitCode, 0, res.stderr);
      assert.equal(res.json.action, 'review');
      assert.equal(res.stdout.includes(BLOCK), present, res.stdout);
    }
  });

  // #6699: review.start is the step right before the first reviewer.
  const REVIEW = '---\nstatus: issues_found\n---\n\n## Warnings\n\n### WR-03: kept\n';
  const passes = (f) => fs.readdirSync(path.join(f.root, f.phase)).filter((name) => name.includes('.pass-'));
  const seedOf = (f) => h.cli(f.root, ['query', 'review.id-seed', '--phase-dir', f.phase, '--raw']);

  test('review.start archives the last pass, gives the seed and keeps the evidence; a second start archives nothing twice', (t) => {
    const f = seeded(t, '2');
    h.write(f.root, `${f.phase}/02-REVIEW.md`, REVIEW);
    const expected = seedOf(f).stdout.trim();
    assert.ok(expected.includes('WR=3'), expected);
    for (const call of ['first', 'second']) {
      const res = f.call('review.start');
      assert.equal(res.exitCode, 0, `${call}: ${res.stderr}`);
      assert.equal(res.json.id_seed, expected, call);
      assert.ok(res.json.review_path.endsWith(`${f.phase}/02-REVIEW.md`), res.json.review_path);
      assert.deepEqual(passes(f), ['02-REVIEW.pass-1.md'], call);
    }
    assert.equal(h.read(f.root, `${f.phase}/02-REVIEW.pass-1.md`), REVIEW);
    assert.equal(f.states().length, 1);
  });

  test('review.start refuses a REVIEW.md that is a link: evidence cleared, no archive, no seed', (t) => {
    // A link to a file and a dangling link.
    for (const name of ['target.md', 'gone.md']) {
      const f = seeded(t, '2', { review: null });
      h.write(f.root, 'target.md', REVIEW);
      try {
        fs.symlinkSync(path.join(f.root, name), path.join(f.root, f.phase, '02-REVIEW.md'));
      } catch (e) {
        if (e.code !== 'EPERM') throw e;
        t.skip('this host cannot create a symbolic link');
        return;
      }
      const res = f.call('review.start');
      assert.equal(res.exitCode, 1, `${name}: ${res.text}`);
      assert.ok(`${res.stdout}${res.stderr}`.includes('02-REVIEW.md is a link. Remove the link and run again.'), res.stderr);
      assert.ok(!res.stdout.includes('id_seed'), res.stdout);
      assert.deepEqual(passes(f), [], name);
      assert.equal(h.read(f.root, 'target.md'), REVIEW, name);
      assert.equal(h.exists(f.root, 'gone.md'), false, name);
      gone(f, name);
    }
  });

  test('review.start stops when the pass cannot be archived: evidence cleared, no seed', (t) => {
    const f = seeded(t, '2');
    h.write(f.root, `${f.phase}/02-REVIEW.md`, `${REVIEW}\0`);
    const res = f.call('review.start');
    assert.equal(res.exitCode, 1, res.text);
    assert.ok(`${res.stdout}${res.stderr}`.includes('pass not archived; reviewer not spawned'), res.stderr);
    assert.ok(!res.stdout.includes('id_seed'), res.stdout);
    assert.deepEqual(passes(f), []);
    gone(f, 'archive failure');
  });

  test('review.start stops with the status of the seed when the seed cannot be read: evidence cleared, no seed', (t) => {
    const f = seeded(t, '2');
    h.write(f.root, `${f.phase}/02-REVIEW.md`, REVIEW);
    fs.mkdirSync(path.join(f.root, f.phase, '02-REVIEW-DISPOSITION.md'));
    const failed = seedOf(f);
    assert.notEqual(failed.exitCode, 0, failed.text);
    const res = f.call('review.start');
    assert.equal(res.exitCode, failed.exitCode, res.text);
    assert.ok(!res.stdout.includes('id_seed'), res.stdout);
    assert.deepEqual(passes(f), ['02-REVIEW.pass-1.md'], 'the archive comes before the seed');
    gone(f, 'seed failure');
  });

  // The config gate and a failed fixer have no verb of their own, so the workflows clear by run.
  test('lane-evidence-clear --run clears the evidence of the review of that run only, and none is no error', (t) => {
    const f = seeded(t, '2');
    const other = path.join(f.tmp, 'gsd-review-lanes-XyZ789');
    fs.mkdirSync(other);
    h.ok(f.root, ['lane-evidence-persist', 'other/REVIEW.md', 'XyZ789', 'auto'], { input: 'other-block\n', env: f.env });
    for (const call of ['with evidence', 'without evidence']) {
      h.ok(f.root, ['lane-evidence-clear', '--run', f.run], { env: f.env });
      assert.deepEqual([f.states().length, fs.existsSync(f.lanes), fs.existsSync(other)], [1, false, true], call);
    }
    assert.ok(h.ok(f.root, ['lane-evidence-read', 'other/REVIEW.md'], { env: f.env }).stdout.includes('other-block'));
  });

  test('lane-evidence-clear --run refuses an unknown run and clears nothing; the form with a path stays', (t) => {
    const f = seeded(t, '2');
    const refused = h.cli(f.root, ['lane-evidence-clear', '--run', 'code-review-0123456789abcdef'], { env: f.env });
    assert.notEqual(refused.exitCode, 0, refused.text);
    assert.deepEqual([f.states().length, fs.existsSync(f.lanes)], [1, true]);
    h.ok(f.root, ['lane-evidence-clear', `${f.phase}/02-REVIEW.md`], { env: f.env });
    gone(f, 'the form with a path');
  });
});
