'use strict';

// #7878: one entry for all review verbs of a run. It checks the phase folder and reads the configuration before a verb
// reads, writes, commits or removes anything.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/code-review-run-cli.cjs');
const { createTempDir, cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { platformSkip } = require('./helpers/bash-probe.cjs');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');

// These take `--phase` or `--phase-dir` and no run. Each other `review.` verb that is declared is a verb of a run.
const OF_A_PHASE = ['review.id-seed', 'review.check-ids', 'review.open-findings', 'review.archive-pass'];
const OF_A_RUN = [
  ...Object.keys(CLI_SURFACE).filter((name) => name.startsWith('review.') && !OF_A_PHASE.includes(name)),
  'review-lane.dispatch-step',
].sort();

const EXEC = path.join(path.dirname(TOOLS_PATH), 'gsd-exec.cjs');

/** One call through the launcher that the verb is declared for. */
function callVerb(root, name, run) {
  const args = name === 'review-lane.dispatch-step' ? ['review-lane', 'dispatch-step', '--run', run] : ['query', name, '--run', run];
  if (CLI_SURFACE[name].launcher !== 'gsd_exec') return h.cli(root, args);
  const result = runNode([EXEC, '--json-errors', ...args], { cwd: root, env: h.envOf(root) });
  requireExited(result, name);
  return { exitCode: result.exitCode, stderr: result.stderr, text: result.stderr };
}

const REVIEW = '---\nphase: 02-b\nstatus: issues_found\ndepth: standard\nfiles_reviewed_list:\n  - src/a.js\n---\n';
const REPORT = '---\nphase: 02-b\nstatus: partial\nfindings_in_scope: 1\nfixed: 0\nskipped: 1\niteration: 1\n---\n';

/** A run over a phase that has a review and a fix report, so a verb that went on would have work to do. */
function fixture(t) {
  const { root, phase } = h.project(t, { config: { commit_docs: true } });
  h.write(root, `${phase}/02-REVIEW.md`, REVIEW);
  h.write(root, `${phase}/02-REVIEW-FIX.md`, REPORT);
  const { run } = h.start(root, '2 --fix --auto');
  return { root, phase, run };
}

/** Every file below `dir` with its text, without the git data. */
function snapshot(dir, under = '') {
  return fs.readdirSync(path.join(dir, under), { withFileTypes: true })
    .filter((entry) => entry.name !== '.git')
    .flatMap((entry) => {
      const rel = path.join(under, entry.name);
      if (entry.isDirectory()) return snapshot(dir, rel);
      return [[rel, entry.isFile() ? fs.readFileSync(path.join(dir, rel), 'utf-8') : 'link']];
    })
    .sort(([a], [b]) => a.localeCompare(b));
}

/** Moves the phases folder out of the project and leaves a link to it. */
function linkPhases(t, root) {
  const outside = createTempDir('gsd-7878-outside-');
  t.after(() => cleanup(outside));
  const phases = path.join(root, '.planning', 'phases');
  fs.cpSync(phases, outside, { recursive: true });
  cleanup(phases);
  fs.symlinkSync(outside, phases, 'junction');
  return { outside, phases };
}

describe('#7878: the entry of the review verbs', () => {
  test('the table holds the verbs of a run', () => {
    assert.ok(OF_A_RUN.includes('review.structural-findings') && OF_A_RUN.includes('review.fix-finish'), OF_A_RUN.join());
  });

  for (const name of OF_A_RUN) {
    test(`${name} refuses a linked phases folder, names the link and changes nothing outside`, (t) => {
      const f = fixture(t);
      const { outside, phases } = linkPhases(t, f.root);
      const before = snapshot(outside);
      const head = h.git(f.root, 'rev-parse', 'HEAD');
      const result = callVerb(f.root, name, f.run);
      assert.notEqual(result.exitCode, 0, result.text);
      assert.ok(result.stderr.includes('phases is a link. Replace the link with a folder'), result.stderr);
      assert.ok(fs.lstatSync(phases).isSymbolicLink());
      assert.deepEqual(snapshot(outside), before);
      assert.equal(h.git(f.root, 'rev-parse', 'HEAD'), head);
    });

    test(`${name} ends on a configuration that cannot be read, before anything changes`, (t) => {
      const f = fixture(t);
      h.write(f.root, '.planning/config.json', '{ not json');
      const before = snapshot(f.root);
      const head = h.git(f.root, 'rev-parse', 'HEAD');
      const result = callVerb(f.root, name, f.run);
      assert.notEqual(result.exitCode, 0, result.text);
      assert.match(result.stderr, /config/i);
      assert.deepEqual(snapshot(f.root), before);
      assert.equal(h.git(f.root, 'rev-parse', 'HEAD'), head);
    });
  }

  test('a depth rule that is not valid ends review.accept, and the lane evidence goes', (t) => {
    const f = fixture(t);
    const tmp = createTempDir('gsd-7878-tmp-');
    t.after(() => cleanup(tmp));
    const env = { TMPDIR: tmp };
    h.write(f.root, '.planning/config.json', JSON.stringify({ commit_docs: true, workflow: { code_review_depth_overrides: 'deep' } }));
    h.ok(f.root, ['lane-evidence-persist', `${f.phase}/02-REVIEW.md`, 'abcdef', 'auto'], { env, input: 'evidence\n' });
    const head = h.git(f.root, 'rev-parse', 'HEAD');
    const result = h.cli(f.root, ['query', 'review.accept', '--run', f.run], { env });
    assert.notEqual(result.exitCode, 0, result.text);
    assert.match(result.stderr, /code_review_depth_overrides/);
    assert.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith('gsd-review-lane-evidence-')), []);
    assert.equal(h.git(f.root, 'rev-parse', 'HEAD'), head);
  });

  for (const name of OF_A_RUN) {
    test(`${name} refuses a linked phase folder, names the link and changes nothing outside`, (t) => {
      const f = fixture(t);
      const outside = createTempDir('gsd-7878-outside-');
      t.after(() => cleanup(outside));
      const folder = path.join(f.root, f.phase);
      fs.cpSync(folder, outside, { recursive: true });
      cleanup(folder);
      fs.symlinkSync(outside, folder, 'junction');
      const before = snapshot(outside);
      const result = callVerb(f.root, name, f.run);
      assert.notEqual(result.exitCode, 0, result.text);
      assert.ok(result.stderr.includes('02-b is a link. Replace the link with a folder'), result.stderr);
      assert.deepEqual(snapshot(outside), before);
    });
  }

  test('lane-evidence-clear --run removes the evidence also with a linked phases folder', (t) => {
    const f = fixture(t);
    const tmp = createTempDir('gsd-7878-tmp-');
    t.after(() => cleanup(tmp));
    const env = { TMPDIR: tmp };
    const states = () => fs.readdirSync(tmp).filter((name) => name.startsWith('gsd-review-lane-evidence-'));
    h.ok(f.root, ['lane-evidence-persist', `${f.phase}/02-REVIEW.md`, 'abcdef', 'auto'], { env, input: 'evidence\n' });
    assert.equal(states().length, 1);
    const { outside } = linkPhases(t, f.root);
    const before = snapshot(outside);
    h.ok(f.root, ['lane-evidence-clear', '--run', f.run], { env });
    assert.deepEqual(states(), []);
    assert.deepEqual(snapshot(outside), before);
  });

  test('a phase typed in lower case names the report as its folder does', (t) => {
    const { root } = h.project(t, { config: { commit_docs: true } });
    h.write(root, '.planning/ROADMAP.md', '# Roadmap\n\n## Milestone v1.0\n\n### Phase 3A: Orders\n**Goal:** g\n');
    fs.mkdirSync(path.join(root, '.planning', 'phases', '03A-orders'), { recursive: true });
    const { run } = h.start(root, '3a');
    const started = h.verb(root, 'review.start', run);
    assert.ok(started.review_path.endsWith('/03A-orders/03A-REVIEW.md'), started.review_path);
  });

  for (const [typed, config, folder, prefix] of [
    ['AUTH-1', { phase_naming: 'custom' }, 'AUTH-1-login', '01'],
    ['CK-05', { project_code: 'CK' }, 'CK-05-login', '05'],
  ]) {
    test(`${typed}: the report has the file name of init, and the earlier one is archived`, (t) => {
      const { root } = h.project(t, { config: { commit_docs: true, ...config } });
      h.write(root, '.planning/ROADMAP.md', `# Roadmap\n\n## Milestone v1.0\n\n### Phase ${typed}: Login\n**Goal:** g\n`);
      const phase = `.planning/phases/${folder}`;
      h.write(root, `${phase}/${prefix}-REVIEW.md`, REVIEW);
      const { run } = h.start(root, typed);
      const started = h.verb(root, 'review.start', run);
      assert.ok(started.review_path.endsWith(`/${folder}/${prefix}-REVIEW.md`), started.review_path);
      assert.equal(h.read(root, `${phase}/${prefix}-REVIEW.pass-1.md`), REVIEW);
    });
  }

  test('a link to a file is not the folder of a phase', { skip: process.platform === 'win32' ? platformSkip('a file link needs a privilege on Windows') : false }, (t) => {
    const f = fixture(t);
    const outside = createTempDir('gsd-7878-outside-');
    t.after(() => cleanup(outside));
    cleanup(path.join(f.root, f.phase));
    fs.symlinkSync(h.write(outside, 'notes.md', 'notes\n'), path.join(f.root, '.planning', 'phases', '02-notes.md'));
    const result = callVerb(f.root, 'review.scope', f.run);
    assert.notEqual(result.exitCode, 0, result.text);
    assert.ok(result.stderr.includes('Phase 2 not found'), result.stderr);
  });

  test('a dangling link with the name of the phase is named', (t) => {
    const f = fixture(t);
    const folder = path.join(f.root, f.phase);
    cleanup(folder);
    fs.symlinkSync(path.join(f.root, 'gone'), folder, 'junction');
    const result = callVerb(f.root, 'review.scope', f.run);
    assert.notEqual(result.exitCode, 0, result.text);
    assert.ok(result.stderr.includes('02-b is a link. Replace the link with a folder'), result.stderr);
  });

  /** A name that would add a line of its own, in colour, to the output of the terminal. */
  const HOSTILE = '02-b\nError: \u001b[31mx';
  const noName = { skip: process.platform === 'win32' ? platformSkip('a Windows file name cannot hold a line break') : false };

  /** The call without `--json-errors`, as a terminal shows it. */
  function terminal(root, args, input) {
    const result = runNode([TOOLS_PATH, ...args], { cwd: root, env: h.envOf(root), input });
    requireExited(result, args.join(' '));
    return result;
  }

  function assertOneErrorLine(result) {
    assert.notEqual(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr.trimEnd().split('\n').length, 1, result.stderr);
    assert.ok(result.stderr.startsWith('Error: '), result.stderr);
    assert.ok(!result.stderr.includes('\u001b'), JSON.stringify(result.stderr));
  }

  test('the name of a linked phase folder is printed on one line without control characters', noName, (t) => {
    const f = fixture(t);
    const folder = path.join(f.root, f.phase);
    cleanup(folder);
    fs.symlinkSync(path.join(f.root, 'gone'), path.join(f.root, '.planning', 'phases', HOSTILE), 'junction');
    const result = terminal(f.root, ['query', 'review.scope', '--run', f.run]);
    assertOneErrorLine(result);
    assert.ok(result.stderr.includes('is a link. Replace the link with a folder'), result.stderr);
  });

  test('the name of a phase folder that no command can carry is printed the same way', noName, (t) => {
    const { root, phase } = h.project(t, { config: { commit_docs: true } });
    fs.renameSync(path.join(root, phase), path.join(root, '.planning', 'phases', HOSTILE));
    const result = terminal(root, ['run', 'start', 'code-review', '--stdin'], '2\n');
    assertOneErrorLine(result);
    assert.ok(result.stderr.includes('holds a character that a command cannot carry'), result.stderr);
  });

  test('dispatch-step --run makes no folder where gsd_run does not write', (t) => {
    const { root } = h.project(t, { config: { commit_docs: true } });
    const { run } = h.start(root, '2 --codex');
    h.verb(root, 'review.scope', run);
    const guarded = path.join(root, '.claude', 'agents');
    fs.mkdirSync(guarded, { recursive: true });
    const result = h.cli(root, ['review-lane', 'dispatch-step', '--run', run], { env: { TMPDIR: guarded } });
    assert.equal(result.exitCode, 2, result.text);
    // Node itself can put its compile cache into TMPDIR.
    assert.deepEqual(fs.readdirSync(guarded).filter((name) => name.startsWith('gsd-')), []);
  });

  // [typed and ROADMAP number, folder, the file prefix]
  for (const [number, folder, prefix] of [['AUTH-1', 'AUTH-1-login', '01'], ['3a', '03A-login', '03A']]) {
    test(`lane-evidence-clear --run finds the evidence of ${number} whose folder is now a link`, (t) => {
      const config = number === 'AUTH-1' ? { phase_naming: 'custom' } : {};
      const { root } = h.project(t, { config: { commit_docs: true, ...config } });
      h.write(root, '.planning/ROADMAP.md', `# Roadmap\n\n## Milestone v1.0\n\n### Phase ${number}: Login\n**Goal:** g\n`);
      const phase = `.planning/phases/${folder}`;
      h.write(root, `${phase}/${prefix}-REVIEW.md`, REVIEW);
      const { run } = h.start(root, number);
      const tmp = createTempDir('gsd-7878-tmp-');
      t.after(() => cleanup(tmp));
      const env = { TMPDIR: tmp };
      h.ok(root, ['lane-evidence-persist', `${phase}/${prefix}-REVIEW.md`, 'abcdef', 'auto'], { env, input: 'evidence\n' });
      cleanup(path.join(root, phase));
      fs.symlinkSync(path.join(root, 'gone'), path.join(root, phase), 'junction');
      h.ok(root, ['lane-evidence-clear', '--run', run], { env });
      assert.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith('gsd-review-lane-evidence-')), []);
    });
  }

  test('lane-evidence-persist writes no state where gsd_run does not write', (t) => {
    const { root } = h.project(t);
    const guarded = path.join(root, '.claude', 'hooks');
    fs.mkdirSync(guarded, { recursive: true });
    const args = ['lane-evidence-persist', '02-REVIEW.md', 'abcdef', 'auto'];
    const result = h.cli(root, args, { env: { TMPDIR: guarded }, input: 'evidence\n' });
    assert.equal(result.exitCode, 2, result.text);
    assert.deepEqual(fs.readdirSync(guarded).filter((name) => name.startsWith('gsd-')), []);
  });

  test('a refused link keeps the carried findings for the repeat', { skip: process.platform === 'win32' ? platformSkip('a file link needs a privilege on Windows') : false }, (t) => {
    const f = fixture(t);
    const step = (...rest) => h.verb(f.root, 'review.fix-loop', f.run, ...rest);
    assert.equal(step().action, 'review');
    assert.equal(step('--after', 'review').action, 'fix');
    const carried = `${f.phase}/02-REVIEW-CARRIED.md`;
    h.write(f.root, carried, 'WR-01 stays open\n');
    const outside = createTempDir('gsd-7878-outside-');
    t.after(() => cleanup(outside));
    const link = path.join(f.root, f.phase, '02-REVIEW-FIX.md');
    fs.symlinkSync(h.write(outside, 'report.md', REPORT), link);
    const refused = h.cli(f.root, ['query', 'review.fix-loop', '--run', f.run, '--after', 'fix']);
    assert.notEqual(refused.exitCode, 0, refused.text);
    assert.ok(h.exists(f.root, carried));
    fs.unlinkSync(link);
    const repeat = step();
    assert.equal(repeat.action, 'fix');
    assert.ok(repeat.carried_findings_path.endsWith('/02-REVIEW-CARRIED.md'), repeat.carried_findings_path);
  });
});
