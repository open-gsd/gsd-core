'use strict';

// #7878 (#7696): one start verb reads the typed arguments of code-review, and each later process reads the record.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const h = require('./helpers/code-review-run-cli.cjs');

describe('#7878: run start code-review', () => {
  test('the flags that were typed are set in a new process, for the run and for the init verb (rows 1 and 2)', (t) => {
    const { root, phase } = h.project(t);
    const started = h.start(root, '2 --fix --all --auto');
    const v = h.values(root, started.run);
    assert.deepEqual(
      { phase: v.phase, fix: v.fix, all: v.all, auto: v.auto },
      { phase: '2', fix: true, all: true, auto: true },
    );
    const init = h.verb(root, 'init.code-review', started.run);
    assert.equal(init.phase_found, true);
    assert.equal(init.padded_phase, '02');
    assert.ok(init.phase_dir.endsWith(phase), init.phase_dir);
    assert.ok(init.section_manifest === null || init.section_manifest.included.includes('dispatch-fix'), JSON.stringify(init.section_manifest));
  });

  test('a lane flag and its alias are stored as slugs (rows 5 and 6)', (t) => {
    const { root } = h.project(t);
    assert.equal(h.values(root, h.start(root, '2 --codex').run).reviewers, 'codex');
    assert.equal(h.values(root, h.start(root, '2 --agy').run).reviewers, 'antigravity');
    assert.equal(h.values(root, h.start(root, '2 --codex --agy').run).reviewers, 'codex,antigravity');
    assert.ok(!h.values(root, h.start(root, '2').run).reviewers, 'no lane flag, no reviewer');
  });

  test('a flag that is in neither list is refused and the message names the lane flags (row 6)', (t) => {
    const { root } = h.project(t);
    const refusal = h.startRefused(root, '2 --fxi');
    assert.equal(refusal.reason, 'unknown_flag');
    for (const flag of ['--fxi', '--codex', '--antigravity']) assert.ok(refusal.message.includes(flag), refusal.message);
  });

  test('no phase and two phases are refused; 2.1 and 3A are taken; an unknown phase is not found (row 7)', (t) => {
    const { root } = h.project(t);
    assert.equal(h.startRefused(root, '--fix').reason, 'missing_argument');
    assert.equal(h.startRefused(root, '2 3').reason, 'unexpected_argument');
    for (const phase of ['2.1', '3A', '9']) {
      const { run } = h.start(root, phase);
      assert.equal(h.values(root, run).phase, phase);
      assert.equal(h.verb(root, 'init.code-review', run).phase_found, false);
    }
  });

  test('the shipped run end block removes the record, and a run that stops at a dispatch keeps it (row 30)', (t) => {
    const { root } = h.project(t);
    const kept = h.start(root, '2').run;
    const ended = h.start(root, '2 --fix').run;
    h.verb(root, 'review.scope', kept);
    for (const workflow of ['code-review.md', 'code-review-fix.md', 'sync-skills.md']) {
      assert.ok(h.block(workflow, ['run end']), workflow);
    }
    const res = h.shell(h.block('code-review.md', ['run end'], { run: ended }), root);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(h.exists(root, `.planning/runs/${ended}.json`), false);
    assert.equal(h.exists(root, `.planning/runs/${kept}.json`), true);
  });

  test('the fix workflow continues the run with its workstream, and a direct start sets --fix (rows 17)', (t) => {
    const { root } = h.project(t, { workstream: 'foo' });
    const started = h.start(root, '2 --fix --ws foo');
    const startBlock = h.block('code-review-fix.md', ['run start code-review'], {
      random: 'q7x2', arguments: `2 --run ${started.run}`,
    });
    const resumed = h.shell(startBlock, root);
    assert.equal(resumed.exitCode, 0, resumed.stderr);
    const answer = JSON.parse(resumed.stdout);
    assert.deepEqual([answer.run, answer.workstream, answer.resumed, answer.values.fix], [started.run, 'foo', true, true]);

    const direct = h.shell(h.block('code-review-fix.md', ['run start code-review'], { random: 'q7x2', arguments: '2 --ws foo' }), root);
    assert.equal(direct.exitCode, 0, direct.stderr);
    const fresh = JSON.parse(direct.stdout);
    assert.deepEqual([fresh.resumed, fresh.values.fix, fresh.workstream], [false, true, 'foo']);
  });
});
