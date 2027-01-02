/**
 * #4915, #6813, #6258: what execute-phase once carried from one fenced `bash` block to the next in shell state.
 *
 * #7879 gives these values to verbs and to the run record. The #4915 assertions (wave failures, regression files) are
 * in tests/execute-phase-run-blocks.process.test.cjs and tests/gate-execute-run.process.test.cjs. The cases of #6813 (which
 * verification reports are prior ones) and of #6258 (what the start of a phase writes) are here, on their verbs.
 */
'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');
const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempGitProject } = require('./helpers.cjs');
const { cli, ok, record } = require('./helpers/execute-run.cjs');

// #6813: the gate excludes the current phase by its resolved directory, never by a substring of its number.
describe('#6813: check prior-verifications excludes exactly the current phase\'s directory', () => {
  /**
   * One run over a fixture whose phase directories are `dirs` (relative to `.planning/`), each holding a
   * `<token>-VERIFICATION.md`. `links` maps a path under `.planning/` to the directory it is a symlink to. The run
   * holds a list of test files first; `stale` says whether it survived the verb.
   */
  function runGate({ dirs, phase, args = phase, project = '', subdir = '', links = {} }) {
    const proj = createTempGitProject('gsd-6813-');
    try {
      for (const rel of dirs) {
        const dir = path.join(proj, '.planning', ...rel.split('/'));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `${path.basename(dir).split('-')[0]}-VERIFICATION.md`), '# v\n');
      }
      for (const [link, target] of Object.entries(links)) {
        const at = path.join(proj, '.planning', ...link.split('/'));
        cleanup(at); // createTempGitProject seeds an empty phases/
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.symlinkSync(path.join(proj, '.planning', ...target.split('/')), at, process.platform === 'win32' ? 'junction' : 'dir');
      }
      const cwd = subdir ? path.join(proj, subdir) : proj;
      fs.mkdirSync(cwd, { recursive: true });
      const env = project ? { GSD_PROJECT: project } : {};
      const ws = /--ws (\S+)/.exec(args)?.[1];
      const planning = path.join(proj, '.planning', ...(project ? [project] : []), ...(ws ? ['workstreams', ws] : []));
      const run = ok(cwd, ['run', 'start', 'execute-phase', '--stdin'], { input: `${args}\n`, env }).run;
      ok(cwd, ['run', 'test-files', '--run', run, '--stdin'], { input: 'tests/old.py\n', env });
      const result = cli(cwd, ['check', 'prior-verifications', '--run', run], { env });
      const kept = result.exitCode !== 0 ? null : result.json.verifications
        .map((p) => p.split(path.sep).join('/'))
        .map((p) => p.slice(p.lastIndexOf('/phases/') + '/phases/'.length)).sort();
      const stale = (record(planning, run).state.test_files ?? []).length > 0;
      return { result, kept, stale };
    } finally {
      cleanup(proj);
    }
  }

  const passed = (result) => assert.equal(result.exitCode, 0, result.stderr);
  const keptDirs = (dirs, drop) => dirs.filter((d) => d !== drop)
    .map((d) => { const base = d.split('/').pop(); return `${base}/${base.split('-')[0]}-VERIFICATION.md`; }).sort();

  const UNPADDED = ['1-auth', '2-api', '3-current', '13-x', '23-x', '30-x'].map((d) => `phases/${d}`);
  const PADDED = ['03-dates-rfc-2010', '09-api', '10-current', '10.1-x', '11-ui', '100-x'].map((d) => `phases/${d}`);
  const DECIMAL = ['01-auth', '03-current', '03.1-hotfix', '03.10-x', '04-next'].map((d) => `phases/${d}`);

  for (const [label, dirs, phase, current, extra] of [
    ['unpadded phase 3 keeps 13-*, 23-* and 30-*', UNPADDED, '3', 'phases/3-current'],
    ['padded phase 10 keeps 10.1-*, 100-* and a slug containing 10', PADDED, '10', 'phases/10-current'],
    ['a decimal phase is its own phase: phase 03 keeps 03.1-* and 03.10-*', DECIMAL, '03', 'phases/03-current'],
    ['a decimal phase excludes only itself: phase 03.1 keeps 03-* and 03.10-*', DECIMAL, '03.1', 'phases/03.1-hotfix'],
    ['from a subdirectory of the project the same set is kept', PADDED, '10', 'phases/10-current', { subdir: 'src' }],
  ]) {
    test(label, () => {
      const { result, kept, stale } = runGate({ dirs, phase, ...extra });
      passed(result);
      assert.deepEqual(kept, keptDirs(dirs, current));
      assert.equal(stale, false, 'a list of test files from an earlier pass must not survive');
    });
  }

  test('a --ws argument scopes the listing and the exclusion to the workstream\'s phases', () => {
    const dirs = ['workstreams/ws1/phases/06-prior', 'workstreams/ws1/phases/07-current', 'workstreams/ws1/phases/07.1-hotfix', 'phases/06-root'];
    const { result, kept } = runGate({ dirs, phase: '07', args: '07 --ws ws1' });
    passed(result);
    assert.deepEqual(kept, ['06-prior/06-VERIFICATION.md', '07.1-hotfix/07.1-VERIFICATION.md']);
  });

  test('a GSD_PROJECT scope lists and excludes within the project\'s phases', () => {
    const dirs = ['beta/phases/06-prior', 'beta/phases/07-current', 'beta/phases/17-x', 'phases/06-root'];
    const { result, kept } = runGate({ dirs, phase: '7', project: 'beta' });
    passed(result);
    assert.deepEqual(kept, ['06-prior/06-VERIFICATION.md', '17-x/17-VERIFICATION.md']);
  });

  test('a current phase found only in a milestone archive excludes nothing from the active phases', () => {
    const { result, kept } = runGate({ dirs: ['milestones/v1.0-phases/03-old', 'phases/04-next', 'phases/13-x'], phase: '3' });
    passed(result);
    assert.deepEqual(kept, ['04-next/04-VERIFICATION.md', '13-x/13-VERIFICATION.md']);
  });

  test('a symlinked phases directory and a symlinked phase inside it are both listed and searched', () => {
    const dirs = ['../store/06-prior', '../store/07-current', '../store/17-x', '../elsewhere/08-next'];
    const links = { phases: '../store', '../store/08-next': '../elsewhere/08-next' };
    const { result, kept } = runGate({ dirs, phase: '07', links });
    passed(result);
    assert.deepEqual(kept, ['06-prior/06-VERIFICATION.md', '08-next/08-VERIFICATION.md', '17-x/17-VERIFICATION.md']);
  });

  test('a newline in a prior phase\'s directory name does not drop that phase', {
    skip: process.platform === 'win32' ? 'Windows file names cannot hold a newline' : false,
  }, () => {
    const { result } = runGate({ dirs: ['phases/06-prior', 'phases/07-current', 'phases/08-a\nb'], phase: '07' });
    passed(result);
    assert.ok(result.json.verifications.some((p) => p.endsWith('/phases/08-a\nb/08-VERIFICATION.md')), result.stdout);
  });

  test('property: every phase but the current one is kept, whatever digits the numbers and slugs share', () => {
    const TOKEN = fc.tuple(fc.integer({ min: 1, max: 31 }), fc.option(fc.integer({ min: 1, max: 12 }), { nil: null }))
      .map(([n, d]) => String(n).padStart(2, '0') + (d === null ? '' : `.${d}`));
    const SLUG = fc.tuple(fc.constantFrom('x', 'api', 'rfc'), fc.integer({ min: 0, max: 2031 })).map(([w, n]) => `${w}${n}`);
    // Every draw also holds a child of the current number, so a pattern on the number fails every draw.
    fc.assert(fc.property(fc.uniqueArray(fc.tuple(TOKEN, SLUG), { minLength: 2, maxLength: 8, selector: ([t]) => t }), fc.nat(), (phases, pick) => {
      const at = pick % phases.length;
      const current = phases[at][0];
      const child = current.includes('.') ? `${current}1` : `${current}.1`;
      const dirs = phases.map(([t, s]) => `phases/${t}-${s}`);
      if (!phases.some(([t]) => t === child)) dirs.push(`phases/${child}-x0`);
      const { result, kept } = runGate({ dirs, phase: current });
      passed(result);
      assert.deepEqual(kept, keptDirs(dirs, dirs[at]), `current phase ${dirs[at]} among ${dirs.join(', ')}`);
    }), { numRuns: 5 });
  });

  for (const [label, dirs] of [
    ['a phase with no directory', ['phases/06-prior', 'phases/08-next']],
    ['an ambiguous phase number', ['phases/06-prior', 'phases/07-a', 'phases/07-b']],
  ]) {
    test(`${label} stops the verb before any file list is reported, after clearing an earlier list`, () => {
      const { result, kept, stale } = runGate({ dirs, phase: '07' });
      assert.notEqual(result.exitCode, 0, result.stdout);
      assert.equal(kept, null);
      assert.equal(stale, false, 'a list of test files from an earlier pass must not survive a failed lookup');
    });
  }

  test('a {phase_number} placeholder that was not written in is refused at the start of the run', (t) => {
    const proj = createTempGitProject('gsd-6813-');
    t.after(() => cleanup(proj));
    const result = cli(proj, ['run', 'start', 'execute-phase', '--stdin'], { input: '{phase_number}\n' });
    assert.notEqual(result.exitCode, 0, result.stdout);
  });
});

// #6258: the start of a phase writes the number, the curated name and the plan count, all found by the one verb.
describe('#6258: state.begin-phase --phase finds the name and the plan count itself', () => {
  function begin(t, { roadmap = '# Roadmap\n\n### Phase 1: Foundation Setup\n- [ ] w\n', plans = 2, ws } = {}) {
    const proj = createTempGitProject('gsd-6258-');
    t.after(() => cleanup(proj));
    const planning = path.join(proj, '.planning', ...(ws ? ['workstreams', ws] : []));
    const phaseDir = path.join(planning, 'phases', '01-foundation-setup');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), roadmap);
    for (let i = 1; i <= plans; i += 1) fs.writeFileSync(path.join(phaseDir, `01-0${i}-PLAN.md`), '# Plan\n');
    const state = path.join(planning, 'STATE.md');
    fs.writeFileSync(state, [
      '---', "gsd_state_version: '1.0'", 'status: planning', '---', '', '# Project State', '',
      '## Current Position', '', 'Phase: 0 of 8 (Previous)', 'Plan: 1 of 1 in current phase', 'Status: Ready',
      'Last activity: 2026-08-09 — fixture', '', 'Progress: [░░░░░░░░░░] 0%', '',
    ].join('\n'));
    // #7879: the call of a run is the one that finds the name and the plan count; the run holds the workstream.
    const { run } = ok(proj, ['run', 'start', 'execute-phase', '--stdin'], { input: `${ws ? `01 --ws ${ws}` : '01'}\n` });
    const call = (phase) => cli(proj, ['query', 'state.begin-phase', '--phase', phase, '--run', run]);
    return { call, state: () => fs.readFileSync(state, 'utf8') };
  }

  test('STATE.md records the active phase, its curated name and the plan count', (t) => {
    const p = begin(t);
    const result = p.call('01');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(p.state(), /^Phase: 0?1 \(Foundation Setup\) — EXECUTING$/m);
    assert.match(p.state(), /^Plan: 1 of 2$/m);
    assert.match(p.state(), /^current_phase_name: Foundation Setup$/m);
    assert.match(p.state(), /^ {2}total_plans: 2$/m);
  });

  test('a phase the ROADMAP does not describe records its directory name, not the previous phase\'s', (t) => {
    const p = begin(t, { roadmap: '# Roadmap\n' });
    assert.equal(p.call('01').exitCode, 0);
    assert.match(p.state(), /^current_phase_name: foundation-setup$/m);
    assert.doesNotMatch(p.state(), /Previous/);
  });

  for (const plans of [0, 1]) {
    test(`a phase with ${plans} plans records that count`, (t) => {
      const p = begin(t, { plans });
      assert.equal(p.call('01').exitCode, 0);
      assert.match(p.state(), new RegExp(`^  total_plans: ${plans}$`, 'm'));
    });
  }

  test('a phase that is not found stops before STATE.md is written', (t) => {
    const p = begin(t);
    const before = p.state();
    const result = p.call('07');
    assert.notEqual(result.exitCode, 0, result.stdout);
    assert.match(result.stderr, /0?7/);
    assert.equal(p.state(), before);
  });

  test('a workstream scope reaches the lookups and the write', (t) => {
    const p = begin(t, { ws: 'alpha' });
    assert.equal(p.call('01').exitCode, 0);
    assert.match(p.state(), /^current_phase_name: Foundation Setup$/m);
  });
});
