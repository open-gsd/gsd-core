'use strict';

// #7878 (#7696): one start verb reads the typed arguments of code-review, and each later process reads the record.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

/** A GSD_HOME whose global overlay capability declares the reviewer lane `--acme`. */
function overlayHome(t) {
  const home = createTempDir('gsd-7878-home-');
  t.after(() => cleanup(home));
  h.write(home, '.gsd/capabilities/acme-review/capability.json', JSON.stringify({
    id: 'acme-review', role: 'reviewer', version: '1.0.0', title: 'Acme', description: 'fixture', tier: 'full',
    requires: [], engines: { gsd: '>=1.7.0' },
    reviewer: {
      slug: 'acme', flags: ['--acme'], transport: 'spawn', probe: { kind: 'command-exists', binary: 'acme' },
      invoke: { binary: 'acme', args: ['review', '-p', '-'], promptChannel: 'stdin', outputChannel: 'stdout', effortChannel: 'none', modelArg: null },
      timeoutFloorMs: 900000, timeoutConfigKey: 'review.timeouts.acme', emptyOutput: 'stub-with-stderr', reviewsSection: 'Acme',
      evidenceClass: 'source-grounded', requiresBinaries: [], promptBudgetKey: null, modelConfigKey: 'review.models.acme', handler: null,
    },
    config: {
      'review.models.acme': { type: 'string', default: '', description: 'fixture' },
      'review.timeouts.acme': { type: 'number', default: -1, description: 'fixture' },
    },
  }));
  return home;
}

/** An environment in which every load of the capability registry, and so of the lane roster, throws. */
function noRoster(t) {
  const dir = createTempDir('gsd-7878-preload-');
  t.after(() => cleanup(dir));
  const loader = path.join(h.ROOT, 'gsd-core', 'bin', 'lib', 'capability-loader.cjs');
  h.write(dir, 'preload.cjs', `require(${JSON.stringify(loader)}).loadRegistry = () => { throw new Error('injected'); };\n`);
  return { NODE_OPTIONS: `--require=${JSON.stringify(path.join(dir, 'preload.cjs'))}` };
}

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

  test('a lane of a global overlay capability is stored and named like the others (row 6)', (t) => {
    const { root } = h.project(t);
    const env = { GSD_HOME: overlayHome(t) };
    const started = h.ok(root, ['run', 'start', 'code-review', '--stdin'], { input: '2 --acme --codex\n', env }).json;
    const got = h.ok(root, ['run', 'get', '--run', started.run], { env }).json.values;
    assert.deepEqual(got.reviewers.split(',').sort(), ['acme', 'codex']);
    const refusal = h.cli(root, ['run', 'start', 'code-review', '--stdin'], { input: '2 --fxi\n', env });
    assert.notEqual(refusal.exitCode, 0, refusal.text);
    assert.ok(refusal.json.message.includes('--acme'), refusal.text);
    assert.equal(h.startRefused(root, '2 --acme').reason, 'unknown_flag', 'without the overlay the flag is unknown');
  });

  test('a roster that cannot be read says nothing without an unknown flag and is named with one (row 6)', (t) => {
    const { root } = h.project(t);
    const env = noRoster(t);
    const quiet = h.ok(root, ['run', 'start', 'code-review', '--stdin'], { input: '2\n', env });
    assert.doesNotMatch(quiet.stderr, /roster/i);
    const refused = h.cli(root, ['run', 'start', 'code-review', '--stdin'], { input: '2 --fxi\n', env });
    assert.notEqual(refused.exitCode, 0, refused.text);
    assert.equal(refused.json.reason, 'unknown_flag', refused.text);
    assert.match(refused.json.message, /roster/i);
  });

  test('both workflows keep the message for an unknown phase (row 7)', () => {
    for (const workflow of ['code-review.md', 'code-review-fix.md']) {
      const text = fs.readFileSync(path.join(h.WORKFLOWS, workflow), 'utf-8');
      assert.match(text, /^Error: Phase \S+ not found\. Run \/gsd:progress to see available phases\.$/m, workflow);
    }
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
