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
    h.commit(root, 'chore: unrelated');
    const env = stubLane(root);
    const { run } = h.start(root, '2 --codex --files src/a.js');
    h.verb(root, 'review.scope', run);
    const res = h.ok(root, ['review-lane', 'dispatch-step', '--run', run], { env });
    assert.ok(res.stderr.includes('external reviewer lane(s) requested (codex) but no diff base could be resolved'), res.stderr);
    assert.ok(!res.stdout.includes('<external_reviewer_evidence>'), res.stdout);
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
    ]) {
      const { root, phase } = h.project(t);
      const tmp = createTempDir('gsd-7878-tmp-');
      t.after(() => cleanup(tmp));
      const env = { ...stubLane(root), TMPDIR: tmp };
      const { run } = h.start(root, text);
      const call = (args) => h.ok(root, args, { env });
      call(['query', 'review.scope', '--run', run]);
      call(['review-lane', 'dispatch-step', '--run', run]);
      h.write(root, `${phase}/02-REVIEW.md`, report);
      call(['query', 'review.accept', '--run', run]);
      const saved = call(['lane-evidence-read', `${phase}/02-REVIEW.md`]).stdout;
      assert.equal(saved.includes('<external_reviewer_evidence>'), kept, `${text} ${report}: ${saved}`);
      const laneDirs = fs.readdirSync(tmp).filter((name) => name.startsWith('gsd-review-lanes-'));
      assert.equal(laneDirs.length > 0, kept, `${text} ${report}: ${laneDirs.join()}`);
    }
  });
});
