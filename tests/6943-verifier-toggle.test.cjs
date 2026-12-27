'use strict';

/**
 * #6943: `workflow.verifier: false` turns the post-execution verifier off.
 *
 * The verification owner reads a reader-side `skipped` for an executed phase with no
 * report when the toggle is explicitly `false` and the gates before the verifier are
 * recorded for the phase's current plans and summaries (`verification record-gates`,
 * #7070 review); `skipped` completes the phase for the consumers ADR-3180 Amendment 12
 * rules on. A null `workflow` section is not that choice. The workflow text cases pin
 * the dispatch step, whose prose is the product.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { runGsdTools, createTempProject, createTempGitProject, createTempDir, cleanup } = require('./helpers.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook, assertSeamExit, OUTCOME } = require('./helpers/process-seam.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { gsdRunPrelude } = require('./helpers/gsd-run-prelude.cjs');
const { skipUnless, skipIfNoShell, platformSkip } = require('./helpers/bash-probe.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
// The check-then-use races below need a seam between the check and the use, so they call the owner in process.
const verification = require('../gsd-core/bin/lib/verification.cjs');
const { GATES_REFUSAL } = verification;
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const ROADMAP = [
  '# Roadmap', '',
  '## Phases', '',
  '- [ ] **Phase 1: Alpha** - first phase', '',
  '## Phase Details', '',
  '### Phase 1: Alpha',
  '**Goal:** Ship alpha',
  '**Plans:** 1 plans', '',
  'Plans:',
  '- [x] 01-01-PLAN.md', '',
].join('\n');

const STATE = [
  '---', 'gsd_state_version: 1.0', 'status: executing', '---', '',
  '# Project State', '',
  '## Current Position', '',
  'Phase: 1 (Alpha) — EXECUTING',
  'Plan: 1 of 1',
  'Status: Executing Phase 1', '',
].join('\n');

/** A fixed clock (the clock-seam convention): only the order of these mtimes matters. */
const EPOCH_S = Date.UTC(2026, 0, 1) / 1000;
const SUMMARY_TIME = EPOCH_S;
const REPORT_TIME = EPOCH_S + 60;
const LATER_TIME = EPOCH_S + 120;

const PASSING_UAT = [
  '---', 'status: passed', '---', '', '# UAT Results', '',
  '### 1. Alpha works', 'expected: alpha ships', 'result: passed', '',
].join('\n');

/** A one-phase project; `config` is written verbatim to .planning/config.json. */
function project(t, config, { executed = true } = {}) {
  const root = createTempProject('gsd-6943-');
  t.after(() => cleanup(root));
  const planning = path.join(root, '.planning');
  fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP);
  fs.writeFileSync(path.join(planning, 'STATE.md'), STATE);
  const phaseDir = path.join(planning, 'phases', '01-alpha');
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '---\nphase: 01\nplan: 01\n---\n\n# Plan\n');
  if (executed) {
    const summary = path.join(phaseDir, '01-01-SUMMARY.md');
    fs.writeFileSync(summary, '---\nphase: 01\nplan: 01\n---\n\n# Summary\n');
    fs.utimesSync(summary, SUMMARY_TIME, SUMMARY_TIME);
  }
  return { root, phaseDir };
}

function writeReport(phaseDir, frontmatter) {
  const file = path.join(phaseDir, '01-alpha-VERIFICATION.md');
  fs.writeFileSync(file, `---\n${frontmatter}\n---\n\n# Verification\n`);
  fs.utimesSync(file, REPORT_TIME, REPORT_TIME);
}

/** A passed report fingerprinted over src/a.js, as gsd-verifier writes one. */
function writeCoveredReport(root, phaseDir) {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'module.exports = 1;\n');
  const fingerprint = json(runGsdTools(['verification', 'fingerprint', phaseDir, 'src/a.js'], root), 'verification fingerprint');
  writeReport(phaseDir, `status: passed\ncovered_files: ${JSON.stringify(fingerprint.covered_files)}\ncovered_digest: ${JSON.stringify(fingerprint.covered_digest)}`);
}

function json(result, label) {
  assert.ok(result.success, `${label} should run: ${result.error}`);
  return JSON.parse(result.output);
}

const status = (root, phaseDir) => json(runGsdTools(['verification', 'status', phaseDir], root), 'verification status');
/** What execute-phase's verify step runs in place of the verifier once the gates are through. */
const recordGates = (root, phaseDir, env) => json(runGsdTools(['verification', 'record-gates', phaseDir], root, env), 'verification record-gates');
/** `verification all-summarized` for the one-plan phase, with the roadmap mark execute-phase passes. */
const allSummarized = (root, phaseDir, marked) => json(runGsdTools(['verification', 'all-summarized', phaseDir,
  '--plan-index', JSON.stringify({ phase: '01', plans: [{ id: '01-01', has_summary: true }] }), '--phase-marked', marked], root), 'all-summarized');
const analyze = (root) => json(runGsdTools(['roadmap', 'analyze'], root), 'roadmap analyze');
const phase1Analysis = (root) => analyze(root).phases.find((p) => String(p.number) === '1');
/** Phase 1's checkbox (`roadmap_complete`) and its ship record (`roadmap_record`, which reads the Progress row). */
const phase1 = (root) => {
  const roadmap = analyze(root);
  return { marked: roadmap.phases.find((p) => String(p.number) === '1').roadmap_complete, record: roadmap.roadmap_record['1'] };
};
const PROGRESS_TABLE = [
  '## Progress', '',
  '| Phase | Plans Complete | Status | Completed |',
  '| --- | --- | --- | --- |',
  '| 1. Alpha | 0/1 | In Progress | - |', '',
].join('\n');
/** Creating a symlink needs privilege on Windows: a case that cannot create one skips itself. */
const linked = (t, target, link, type) => {
  try {
    fs.symlinkSync(target, link, type);
    return true;
  } catch (err) {
    t.skip(`symlink creation failed here (${err.code})`);
    return false;
  }
};

const OFF = { workflow: { verifier: false } };
const ON = { workflow: { verifier: true } };

describe('#6943: the owner reads skipped only for an explicit workflow.verifier: false', () => {
  test('toggle false, every plan summarized, no report: missing until the gates are recorded, then skipped with no command', (t) => {
    const { root, phaseDir } = project(t, OFF);
    assert.equal(status(root, phaseDir).status, 'missing', 'no gates record yet: the gates may not have run');
    assert.equal(recordGates(root, phaseDir).recorded, true);
    const r = status(root, phaseDir);
    assert.equal(r.status, 'skipped');
    assert.equal(r.next_command, '');
  });

  test('toggle true or absent: the same phase reads missing', (t) => {
    for (const config of [ON, {}]) {
      const { root, phaseDir } = project(t, config);
      assert.equal(status(root, phaseDir).status, 'missing', JSON.stringify(config));
    }
  });

  test('a null workflow section does not turn the verifier off: missing, and init keeps verifier_enabled true', (t) => {
    const { root, phaseDir } = project(t, { workflow: null });
    assert.equal(status(root, phaseDir).status, 'missing');
    const init = json(runGsdTools(['init', 'execute-phase', '1'], root), 'init execute-phase');
    assert.equal(init.verifier_enabled, true);
  });

  test('a flat top-level verifier key does not turn the verifier off: only workflow.verifier counts', (t) => {
    const { root, phaseDir } = project(t, { verifier: false });
    assert.equal(status(root, phaseDir).status, 'missing');
    assert.equal(json(runGsdTools(['init', 'execute-phase', '1'], root), 'init execute-phase').verifier_enabled, true);
  });

  test('a stray flat verifier key never vetoes an explicit workflow.verifier: false', (t) => {
    for (const flat of [false, true]) {
      const { root, phaseDir } = project(t, { verifier: flat, workflow: { verifier: false } });
      recordGates(root, phaseDir);
      assert.equal(status(root, phaseDir).status, 'skipped', `flat ${flat}`);
      assert.equal(json(runGsdTools(['init', 'execute-phase', '1'], root), 'init execute-phase').verifier_enabled, false, `flat ${flat}`);
    }
  });

  test('init execute-phase reports verifier_enabled false for the explicit toggle', (t) => {
    const { root } = project(t, OFF);
    assert.equal(json(runGsdTools(['init', 'execute-phase', '1'], root), 'init execute-phase').verifier_enabled, false);
  });

  test('with no project setting, ~/.gsd/defaults.json decides', (t) => {
    for (const [config, expected] of [[{}, 'skipped'], [ON, 'missing']]) {
      const { root, phaseDir } = project(t, config);
      const home = path.join(root, 'home');
      fs.mkdirSync(path.join(home, '.gsd'), { recursive: true });
      fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify(OFF));
      const env = isolatedEnv({ home });
      const label = JSON.stringify(config);
      assert.equal(recordGates(root, phaseDir, env).recorded, expected === 'skipped', label);
      assert.equal(json(runGsdTools(['verification', 'status', phaseDir], root, env), 'verification status').status, expected, label);
      assert.equal(json(runGsdTools(['init', 'execute-phase', '1'], root, env), 'init execute-phase').verifier_enabled, expected !== 'skipped', label);
    }
  });

  test('an unexecuted phase is not skipped, even with the toggle off', (t) => {
    const { root, phaseDir } = project(t, OFF, { executed: false });
    assert.deepEqual(recordGates(root, phaseDir), { recorded: false, reason: GATES_REFUSAL.PLANS_NOT_SUMMARIZED });
    assert.equal(status(root, phaseDir).status, 'missing');
  });

  const summary = (phaseDir, name, frontmatter) => fs.writeFileSync(path.join(phaseDir, name), `---\n${frontmatter}\n---\n\n# Summary\n`);

  test('a phase with a halted plan is refused: nothing is recorded, it stays missing and phase complete refuses it', (t) => {
    for (const value of ['halted', 'Halted', 'halted # designed stop']) {
      const { root, phaseDir } = project(t, OFF);
      summary(phaseDir, '01-01-SUMMARY.md', `status: ${value}`);
      assert.deepEqual(recordGates(root, phaseDir), { recorded: false, reason: 'plan_halted' }, value);
      assert.equal(fs.existsSync(path.join(phaseDir, 'GATES.json')), false, value);
      assert.equal(status(root, phaseDir).status, 'missing', value);
      const complete = runGsdTools(['--json-errors', 'phase', 'complete', '1'], root);
      assert.equal(complete.success, false, value);
      assert.equal(phase1(root).marked, false, value);
    }
  });

  test('a plan whose summary says blocked is not finished (#7392): nothing is recorded, and the phase reads missing', (t) => {
    const { root, phaseDir } = project(t, OFF);
    assert.equal(recordGates(root, phaseDir).recorded, true, 'control: the finished phase is recorded');
    assert.equal(status(root, phaseDir).status, 'skipped', 'control');
    summary(phaseDir, '01-01-SUMMARY.md', 'status: blocked');
    assert.deepEqual(recordGates(root, phaseDir), { recorded: false, reason: GATES_REFUSAL.PLANS_NOT_SUMMARIZED });
    const blocked = status(root, phaseDir);
    assert.deepEqual([blocked.status, 'halted_summaries' in blocked], ['missing', false]);
    assert.equal(runGsdTools(['--json-errors', 'phase', 'complete', '1'], root).success, false);
    assert.equal(phase1(root).marked, false);
  });

  test('a halted plan has a route of its own: no command, the halted summaries by name, the same next action in the manager', (t) => {
    const { root, phaseDir } = project(t, OFF);
    fs.writeFileSync(path.join(phaseDir, '01-02-PLAN.md'), '---\nphase: 01\nplan: 02\n---\n\n# Plan\n');
    summary(phaseDir, '01-02-SUMMARY.md', 'status: halted');
    const r = status(root, phaseDir);
    assert.deepEqual([r.status, r.route, r.next_command, r.halted_summaries], ['missing', '', '', ['01-02-SUMMARY.md']]);
    const ordinary = project(t, OFF);
    const missing = status(ordinary.root, ordinary.phaseDir);
    assert.equal(missing.route, 'execute-phase', 'control: without a halted plan the gates are what is left to run');
    assert.equal('halted_summaries' in missing, false);
    assert.notEqual(r.next_action, missing.next_action);
    for (const marked of ['false', 'true']) {
      const decided = allSummarized(root, phaseDir, marked);
      assert.deepEqual([decided.decision, decided.next_action], ['present-route', r.next_action], `marked ${marked}: execute-phase does not rerun the gates`);
    }
    const action = json(runGsdTools(['init', 'manager'], root), 'init manager').recommended_actions.find((a) => a.action === 'verify');
    assert.deepEqual([action.command, action.next_action], ['', r.next_action]);

    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(ON));
    const on = status(root, phaseDir);
    assert.deepEqual([on.status, on.route, 'halted_summaries' in on], ['missing', 'execute-phase', false], 'with the verifier on, execute-phase verifies the halted phase');
  });

  test('one halted plan among finished ones is enough, in the phase directory or in plans/', (t) => {
    const flat = project(t, OFF);
    fs.writeFileSync(path.join(flat.phaseDir, '01-02-PLAN.md'), '---\nphase: 01\nplan: 02\n---\n\n# Plan\n');
    summary(flat.phaseDir, '01-02-SUMMARY.md', 'status: halted');
    assert.deepEqual(recordGates(flat.root, flat.phaseDir), { recorded: false, reason: 'plan_halted' });

    const nested = project(t, OFF);
    fs.mkdirSync(path.join(nested.phaseDir, 'plans'));
    fs.writeFileSync(path.join(nested.phaseDir, 'plans', 'PLAN-02.md'), '---\nphase: 01\nplan: 02\n---\n\n# Plan\n');
    summary(path.join(nested.phaseDir, 'plans'), 'SUMMARY-02.md', 'status: halted');
    assert.deepEqual(recordGates(nested.root, nested.phaseDir), { recorded: false, reason: 'plan_halted' });
  });

  test('a record whose digest matches does not make a phase with a halted plan skipped', (t) => {
    const { root, phaseDir } = project(t, OFF);
    const sha = (text) => crypto.createHash('sha256').update(text, 'utf-8').digest('hex');
    /** The digest `record-gates` writes: every plan and summary, by its name after the phase number and its content. */
    const digest = () => `sha256:${sha(['01-01-PLAN.md', '01-01-SUMMARY.md']
      .map((name) => `${name.slice('01'.length)}\n${sha(fs.readFileSync(path.join(phaseDir, name), 'utf8'))}\n`).join(''))}`;
    const writeRecord = () => fs.writeFileSync(path.join(phaseDir, 'GATES.json'), JSON.stringify({ plan_set_digest: digest() }));
    assert.equal(recordGates(root, phaseDir).plan_set_digest, digest(), 'control: the test builds the digest the command writes');
    writeRecord();
    assert.equal(status(root, phaseDir).status, 'skipped', 'control: a record built here is read');
    summary(phaseDir, '01-01-SUMMARY.md', 'status: halted');
    writeRecord();
    assert.equal(status(root, phaseDir).status, 'missing');
  });

  test('controls: a halted summary of a superseded plan or of no plan is not a halted plan, and with the verifier on nothing changes', (t) => {
    const superseded = project(t, OFF);
    fs.writeFileSync(path.join(superseded.phaseDir, '01-02-PLAN.md'), '---\nphase: 01\nplan: 02\nstatus: superseded\n---\n\n# Plan\n');
    summary(superseded.phaseDir, '01-02-SUMMARY.md', 'status: halted');
    assert.equal(recordGates(superseded.root, superseded.phaseDir).recorded, true);
    assert.equal(status(superseded.root, superseded.phaseDir).status, 'skipped');

    const stray = project(t, OFF);
    summary(stray.phaseDir, '01-SPIKE-SUMMARY.md', 'status: halted');
    assert.equal(recordGates(stray.root, stray.phaseDir).recorded, true);

    const on = project(t, ON);
    summary(on.phaseDir, '01-01-SUMMARY.md', 'status: halted');
    assert.equal(recordGates(on.root, on.phaseDir).reason, GATES_REFUSAL.VERIFIER_ON);
    fs.utimesSync(path.join(on.phaseDir, '01-01-SUMMARY.md'), SUMMARY_TIME, SUMMARY_TIME);
    writeReport(on.phaseDir, 'status: passed');
    assert.equal(status(on.root, on.phaseDir).status, 'passed');
  });

  test('any report wins over the toggle: its own status, and a report with no status stays missing', (t) => {
    const gaps = project(t, OFF);
    writeReport(gaps.phaseDir, 'status: gaps_found');
    assert.equal(status(gaps.root, gaps.phaseDir).status, 'gaps_found');

    const blank = project(t, OFF);
    writeReport(blank.phaseDir, 'phase: 01');
    assert.equal(status(blank.root, blank.phaseDir).status, 'missing');
  });

  test('a stale report stays stale with the toggle off', (t) => {
    const { root, phaseDir } = project(t, OFF);
    writeReport(phaseDir, 'status: passed');
    assert.equal(status(root, phaseDir).status, 'passed', 'precondition: the report is fresh');
    fs.utimesSync(path.join(phaseDir, '01-01-SUMMARY.md'), LATER_TIME, LATER_TIME);
    assert.equal(status(root, phaseDir).status, 'stale');
  });

  test('with the toggle off, a report execute-phase cannot regenerate names the remedy, not execute-phase', (t) => {
    const stale = project(t, OFF);
    writeReport(stale.phaseDir, 'status: passed');
    fs.utimesSync(path.join(stale.phaseDir, '01-01-SUMMARY.md'), LATER_TIME, LATER_TIME);
    const blank = project(t, OFF);
    writeReport(blank.phaseDir, 'phase: 01');
    const broken = project(t, OFF);
    writeReport(broken.phaseDir, 'status: [unclosed');
    // A fingerprinted report whose covered file changed has its own stale detail; the remedy still wins over it.
    const moved = project(t, OFF);
    writeCoveredReport(moved.root, moved.phaseDir);
    assert.equal(status(moved.root, moved.phaseDir).status, 'passed', 'precondition: the fingerprint matches');
    fs.writeFileSync(path.join(moved.root, 'src', 'a.js'), 'module.exports = 2;\n');
    for (const [label, { root, phaseDir }, expected] of [['stale', stale, 'stale'], ['fingerprint-stale', moved, 'stale'], ['status-less', blank, 'missing'], ['unparseable', broken, 'unparseable']]) {
      const r = status(root, phaseDir);
      assert.equal(r.status, expected, label);
      assert.equal(r.route, '', `${label}: execute-phase would stop on the same report again`);
      assert.equal(r.next_command, '', label);
      assert.deepEqual(r.remedy, { delete_files: ['01-alpha-VERIFICATION.md'], or_set: { 'workflow.verifier': true } }, label);
      assert.equal(allSummarized(root, phaseDir, 'false').decision, 'present-route', `${label}: the remedy is shown, the gates do not rerun`);
    }
    const on = project(t, ON);
    writeReport(on.phaseDir, 'status: passed');
    fs.utimesSync(path.join(on.phaseDir, '01-01-SUMMARY.md'), LATER_TIME, LATER_TIME);
    const regenerated = status(on.root, on.phaseDir);
    assert.equal(regenerated.route, 'execute-phase', 'with the verifier on, execute-phase regenerates a stale report');
    assert.equal(regenerated.remedy, undefined);
  });

  test('the remedy for a report under the toggle reruns the gates, even over an earlier gates record', (t) => {
    const { root, phaseDir } = project(t, OFF);
    assert.equal(recordGates(root, phaseDir).recorded, true);
    // The verifier runs once (its report covers src/a.js), is turned off again, and the covered file changes.
    writeCoveredReport(root, phaseDir);
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'module.exports = 2;\n');
    const stale = status(root, phaseDir);
    assert.equal(stale.status, 'stale');
    // The record still matches the plan set, so the remedy has to name it.
    assert.deepEqual(stale.remedy.delete_files, ['01-alpha-VERIFICATION.md', 'GATES.json']);
    for (const file of stale.remedy.delete_files) fs.unlinkSync(path.join(phaseDir, file));
    assert.equal(status(root, phaseDir).status, 'missing');
    assert.equal(allSummarized(root, phaseDir, 'false').decision, 'resume-at-gates', 'the gates rerun');
  });

  test('a gaps_found report that outlives its gap closure under the toggle names the remedy; following it reads skipped', (t) => {
    const close = ({ phaseDir }) => {
      fs.writeFileSync(path.join(phaseDir, '01-02-PLAN.md'), '---\nphase: 01\nplan: 02\ngap_closure: true\n---\n\n# Plan\n');
      const summary = path.join(phaseDir, '01-02-SUMMARY.md');
      fs.writeFileSync(summary, '---\nphase: 01\nplan: 02\n---\n\n# Summary\n');
      fs.utimesSync(summary, LATER_TIME, LATER_TIME);
    };
    const off = project(t, OFF);
    writeReport(off.phaseDir, 'status: gaps_found');
    close(off);
    assert.deepEqual(recordGates(off.root, off.phaseDir), { recorded: false, reason: GATES_REFUSAL.REPORT_EXISTS });
    const r = status(off.root, off.phaseDir);
    assert.deepEqual([r.status, r.route], ['gaps_found', 'plan-phase'], 'the report still governs: open gaps are planned');
    assert.deepEqual(r.remedy, { delete_files: ['01-alpha-VERIFICATION.md'], or_set: { 'workflow.verifier': true } });
    for (const file of r.remedy.delete_files) fs.unlinkSync(path.join(off.phaseDir, file));
    assert.equal(recordGates(off.root, off.phaseDir).recorded, true);
    assert.equal(status(off.root, off.phaseDir).status, 'skipped');

    const on = project(t, ON);
    writeReport(on.phaseDir, 'status: gaps_found');
    close(on);
    assert.equal(status(on.root, on.phaseDir).remedy, undefined, 'with the verifier on, execute-phase regenerates the report');
  });

  test('a report that needs no regeneration carries no remedy under the toggle', (t) => {
    for (const verdict of ['passed', 'human_needed']) {
      const { root, phaseDir } = project(t, OFF);
      writeReport(phaseDir, `status: ${verdict}`);
      const r = status(root, phaseDir);
      assert.deepEqual([r.status, r.remedy], [verdict, undefined]);
    }
  });

  test('turning the verifier back on returns a recorded phase to missing, marked or not', (t) => {
    const { root, phaseDir } = project(t, OFF);
    recordGates(root, phaseDir);
    json(runGsdTools(['phase', 'complete', '1'], root), 'phase complete');
    assert.equal(status(root, phaseDir).status, 'skipped', 'precondition: the phase is recorded and closed');
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(ON));
    assert.equal(status(root, phaseDir).status, 'missing', 'the record alone never reads skipped');
    assert.notEqual(phase1Analysis(root).disk_status, 'complete');
    assert.equal(allSummarized(root, phaseDir, 'true').decision, 'resume-at-gates');
  });

  test('a phase directory that is its own phases root is not a phase', (t) => {
    const { root } = project(t, OFF);
    const loop = path.join(root, '.planning', 'phases', '02-loop');
    if (!linked(t, path.join(root, '.planning', 'phases'), loop, 'dir')) return;
    assert.deepEqual(recordGates(root, loop), { recorded: false, reason: GATES_REFUSAL.NOT_A_PHASE_DIRECTORY });
  });

  test('a quick task directory is not a phase: it reads missing with the toggle off', (t) => {
    const { root } = project(t, OFF);
    const quickDir = path.join(root, '.planning', 'quick', '260101-abc-fix-thing');
    fs.mkdirSync(quickDir, { recursive: true });
    fs.writeFileSync(path.join(quickDir, '260101-abc-PLAN.md'), '---\nquick_id: 260101-abc\n---\n\n# Plan\n');
    fs.writeFileSync(path.join(quickDir, '260101-abc-SUMMARY.md'), '---\nquick_id: 260101-abc\n---\n\n# Summary\n');
    assert.deepEqual(recordGates(root, quickDir), { recorded: false, reason: GATES_REFUSAL.NOT_A_PHASE_DIRECTORY });
    assert.equal(status(root, quickDir).status, 'missing');
    // Quick runs its own verifier whatever the toggle says, so its report keeps the ordinary route.
    fs.writeFileSync(path.join(quickDir, '260101-abc-VERIFICATION.md'), '---\nquick_id: 260101-abc\n---\n\n# Verification\n');
    assert.equal(status(root, quickDir).route, 'execute-phase');
  });

  test('a phases/ directory outside the planning tree is not a phase, whatever its name', (t) => {
    const { root, phaseDir } = project(t, OFF);
    const outside = path.join(root, 'notes', 'phases', '01-alpha');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, '01-01-PLAN.md'), '---\nphase: 01\nplan: 01\n---\n\n# Plan\n');
    fs.writeFileSync(path.join(outside, '01-01-SUMMARY.md'), '---\nphase: 01\nplan: 01\n---\n\n# Summary\n');
    // Relative, as a library caller may pass it: resolved against the project root, not the process cwd.
    const relative = path.join('notes', 'phases', '01-alpha');
    assert.deepEqual(recordGates(root, relative), { recorded: false, reason: GATES_REFUSAL.NOT_A_PHASE_DIRECTORY });
    // A record that matches its plan set byte for byte (the same files as the real phase's) still does not count.
    assert.equal(recordGates(root, phaseDir).recorded, true);
    fs.copyFileSync(path.join(phaseDir, 'GATES.json'), path.join(outside, 'GATES.json'));
    assert.equal(status(root, relative).status, 'missing');
  });

  test('a phase directory symlinked out of the planning tree is not a phase (Codex on #7070)', (t) => {
    const { root, phaseDir } = project(t, OFF);
    assert.equal(recordGates(root, phaseDir).recorded, true);
    // The executed phase, its matching record included, moves out of the planning tree and is linked back in.
    const outside = path.join(root, 'elsewhere', '01-alpha');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.renameSync(phaseDir, outside);
    if (!linked(t, outside, phaseDir, 'dir')) return;
    assert.equal(status(root, phaseDir).status, 'missing', 'a record outside the planning tree is no evidence');
    fs.unlinkSync(path.join(outside, 'GATES.json'));
    assert.deepEqual(recordGates(root, phaseDir), { recorded: false, reason: GATES_REFUSAL.NOT_A_PHASE_DIRECTORY });
    assert.equal(fs.existsSync(path.join(outside, 'GATES.json')), false, 'record-gates must not write outside the planning tree');
    assert.equal(status(root, phaseDir).status, 'missing');
  });

  test('a phases root symlinked out of the planning tree is not a planning store', (t) => {
    const { root } = project(t, OFF);
    // A milestone archive's `<v>-phases/` that is a link out of the planning tree: its phase is not one of this project's.
    const store = path.join(root, 'elsewhere', 'v1.0-phases');
    const archived = path.join(store, '01-alpha');
    fs.mkdirSync(archived, { recursive: true });
    fs.writeFileSync(path.join(archived, '01-01-PLAN.md'), '---\nphase: 01\nplan: 01\n---\n\n# Plan\n');
    fs.writeFileSync(path.join(archived, '01-01-SUMMARY.md'), '---\nphase: 01\nplan: 01\n---\n\n# Summary\n');
    const milestones = path.join(root, '.planning', 'milestones');
    fs.mkdirSync(milestones, { recursive: true });
    if (!linked(t, store, path.join(milestones, 'v1.0-phases'), 'dir')) return;
    const phaseDir = path.join(milestones, 'v1.0-phases', '01-alpha');
    assert.deepEqual(recordGates(root, phaseDir), { recorded: false, reason: GATES_REFUSAL.NOT_A_PHASE_DIRECTORY });
    assert.equal(fs.existsSync(path.join(archived, 'GATES.json')), false, 'record-gates must not write outside the planning tree');
    assert.equal(status(root, phaseDir).status, 'missing');
  });

  test('a GATES.json symlinked out of the phase is neither written through nor read', (t) => {
    const { root, phaseDir } = project(t, OFF);
    assert.equal(recordGates(root, phaseDir).recorded, true);
    const target = path.join(root, 'elsewhere', 'GATES.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(path.join(phaseDir, 'GATES.json'), target);
    if (!linked(t, target, path.join(phaseDir, 'GATES.json'), 'file')) return;
    assert.equal(status(root, phaseDir).status, 'missing', 'a matching record reached through a link is no evidence');
    const before = fs.readFileSync(target, 'utf-8');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '---\nphase: 01\nplan: 01\n---\n\n# Summary, re-executed\n');
    assert.deepEqual(recordGates(root, phaseDir), { recorded: false, reason: GATES_REFUSAL.RECORD_NOT_A_FILE });
    assert.equal(fs.readFileSync(target, 'utf-8'), before, 'record-gates must not write through the link');
  });

  test('a planning store or phases store behind a symlink still records and reads skipped', (t) => {
    // The whole .planning entry points at a store elsewhere.
    const a = project(t, OFF);
    const store = path.join(a.root, 'store', 'planning');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.renameSync(path.join(a.root, '.planning'), store);
    if (!linked(t, store, path.join(a.root, '.planning'), 'dir')) return;
    assert.equal(recordGates(a.root, a.phaseDir).recorded, true);
    assert.equal(status(a.root, a.phaseDir).status, 'skipped');
    // Only .planning/phases points at a store elsewhere (a per-scope phases store).
    const b = project(t, OFF);
    const phasesStore = path.join(b.root, 'store', 'phases');
    fs.mkdirSync(path.dirname(phasesStore), { recursive: true });
    fs.renameSync(path.join(b.root, '.planning', 'phases'), phasesStore);
    if (!linked(t, phasesStore, path.join(b.root, '.planning', 'phases'), 'dir')) return;
    assert.equal(recordGates(b.root, b.phaseDir).recorded, true);
    assert.equal(status(b.root, b.phaseDir).status, 'skipped');
  });

  test('a phase directory that cannot be listed is unknown, not a phase without a report (#6943)', (t) => {
    const { root, phaseDir } = project(t, OFF);
    assert.equal(recordGates(root, phaseDir).recorded, true);
    const ctx = resolveProjectContext(root);
    assert.equal(verification.readVerificationStatus(phaseDir, { ctx }).status, 'skipped', 'the control: listed, it is skipped');
    const refuse = () => { throw new Error('not read'); };
    const unread = verification.readVerificationStatus(phaseDir, { ctx, fs: { readdirSync: refuse, readFileSync: refuse, statSync: refuse } });
    assert.equal(unread.status, 'missing');
  });

  test('planning inspect reads missing, not skipped, for a phases store outside the planning directory (#6943)', (t) => {
    const { root, phaseDir } = project(t, OFF);
    assert.equal(recordGates(root, phaseDir).recorded, true);
    const row = () => json(runGsdTools(['planning', 'inspect'], root), 'planning inspect').phases[0];
    const inside = row();
    assert.deepEqual([inside.scope, inside.complete, inside.verification.status], ['complete', true, 'skipped'], 'the control: inside, it is complete');
    const store = path.join(root, 'store', 'phases');
    fs.mkdirSync(path.dirname(store), { recursive: true });
    fs.renameSync(path.join(root, '.planning', 'phases'), store);
    if (!linked(t, store, path.join(root, '.planning', 'phases'), 'dir')) return;
    const outside = row();
    assert.deepEqual([outside.scope, outside.complete, outside.verification.status], ['unreadable', false, 'missing']);
  });

  test('record-gates refuses an undeclared flag or a second word before it writes (ADR-4909)', (t) => {
    const { root, phaseDir } = project(t, OFF);
    for (const extra of ['--bogus', 'stray']) {
      const result = runGsdTools(['verification', 'record-gates', phaseDir, extra], root);
      assert.equal(result.success, false, extra);
      assert.equal(fs.existsSync(path.join(phaseDir, 'GATES.json')), false, extra);
    }
  });

  test('record-gates names a phase directory it cannot list as unreadable, not as one that holds a report (#6943)', (t) => {
    const { root, phaseDir } = project(t, OFF);
    if (process.platform === 'win32' || process.getuid() === 0) {
      t.skip('needs a directory whose listing its owner is refused');
      return;
    }
    fs.chmodSync(phaseDir, 0o300);
    const result = runGsdTools(['verification', 'record-gates', phaseDir], root);
    fs.chmodSync(phaseDir, 0o700); // before the project's cleanup, which has to list it
    assert.deepEqual(json(result, 'verification record-gates'), { recorded: false, reason: GATES_REFUSAL.PLAN_SET_UNREADABLE });
  });

  test('a project reached through a symlinked path records and reads skipped (macOS /var -> /private/var)', (t) => {
    const { root } = project(t, OFF);
    // The project as a user reaches it through a link (a symlinked home, checkout or temp root): every path
    // the CLI is handed is spelled through the link, while the process cwd resolves to the real directory.
    const viaLink = `${root}-link`;
    if (!linked(t, root, viaLink, 'dir')) return;
    t.after(() => fs.unlinkSync(viaLink));
    const phaseDir = path.join(viaLink, '.planning', 'phases', '01-alpha');
    assert.equal(recordGates(viaLink, phaseDir).recorded, true);
    assert.equal(status(viaLink, phaseDir).status, 'skipped');
    assert.equal(verification.gatesRecordedForPlanSet(phaseDir, resolveProjectContext(viaLink)), true);
  });

  /** Moves the phase directory out of the planning tree and links it back under its old name. */
  const swapPhaseDirForLink = (t, phaseDir, outside) => {
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.renameSync(phaseDir, outside);
    return linked(t, outside, phaseDir, 'dir');
  };

  test('record-gates: a phase directory swapped for a link after the checks gets no record (Codex on #7070)', (t) => {
    const { root, phaseDir } = project(t, OFF);
    const outside = path.join(root, 'elsewhere', '01-alpha');
    let swapped = null;
    const result = verification.recordGatesForPhase(phaseDir, resolveProjectContext(root), {
      afterConfinementCheck: () => { swapped = swapPhaseDirForLink(t, phaseDir, outside); },
    });
    assert.notEqual(swapped, null, 'the seam between the check and the use ran');
    if (!swapped) return;
    assert.deepEqual(result, { recorded: false, reason: GATES_REFUSAL.PHASE_DIRECTORY_CHANGED });
    assert.deepEqual(fs.readdirSync(outside).sort(), ['01-01-PLAN.md', '01-01-SUMMARY.md'], 'nothing is written outside the planning tree');
  });

  test('record-gates: a swap refusal never removes a record this run did not write (Codex on #7070)', (t) => {
    const { root, phaseDir } = project(t, OFF);
    assert.equal(recordGates(root, phaseDir).recorded, true);
    const before = fs.readFileSync(path.join(phaseDir, 'GATES.json'), 'utf-8');
    // The re-run finds identical bytes and skips the write; the swap then trips the re-check.
    const outside = path.join(root, 'elsewhere', '01-alpha');
    let swapped = null;
    const result = verification.recordGatesForPhase(phaseDir, resolveProjectContext(root), {
      afterConfinementCheck: () => { swapped = swapPhaseDirForLink(t, phaseDir, outside); },
    });
    assert.notEqual(swapped, null, 'the seam between the check and the use ran');
    if (!swapped) return;
    assert.deepEqual(result, { recorded: false, reason: GATES_REFUSAL.PHASE_DIRECTORY_CHANGED });
    assert.equal(fs.readFileSync(path.join(outside, 'GATES.json'), 'utf-8'), before, 'the earlier record stays');
  });

  test('record-gates: a phase directory swapped for a link to another directory gets no record there', (t) => {
    const { root, phaseDir } = project(t, OFF);
    // Unlike the rename above, the link points at a different directory (a copy), so the write's parent guard is what refuses it.
    const outside = path.join(root, 'elsewhere', '01-alpha');
    let swapped = null;
    const result = verification.recordGatesForPhase(phaseDir, resolveProjectContext(root), {
      afterConfinementCheck: () => {
        fs.cpSync(phaseDir, outside, { recursive: true });
        fs.renameSync(phaseDir, path.join(root, 'aside'));
        swapped = linked(t, outside, phaseDir, 'dir');
      },
    });
    assert.notEqual(swapped, null, 'the seam between the check and the use ran');
    if (!swapped) return;
    assert.deepEqual(result, { recorded: false, reason: GATES_REFUSAL.PHASE_DIRECTORY_CHANGED });
    assert.deepEqual(fs.readdirSync(outside).sort(), ['01-01-PLAN.md', '01-01-SUMMARY.md'], 'nothing is written outside the planning tree');
  });

  // Only an O_NOFOLLOW open closes this window; without it (Windows) the lstat before the open is the only link
  // check, the limit ADR-3180 Amendment 12 states.
  const NO_NOFOLLOW = {
    skip: (process.platform === 'win32' || fs.constants.O_NOFOLLOW === undefined)
      && platformSkip('no O_NOFOLLOW here: the documented limit (ADR-3180 Amendment 12)'),
  };

  test('verification status: a record swapped for a link after its check is not read (Codex on #7070)', NO_NOFOLLOW, (t) => {
    const { root, phaseDir } = project(t, OFF);
    assert.equal(recordGates(root, phaseDir).recorded, true);
    const record = path.join(phaseDir, 'GATES.json');
    const target = path.join(root, 'elsewhere', 'GATES.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(record, target);
    let swapped = null;
    const read = verification.gatesRecordedForPlanSet(phaseDir, resolveProjectContext(root), {
      afterRecordCheck: () => {
        fs.unlinkSync(record);
        swapped = linked(t, target, record, 'file');
      },
    });
    assert.notEqual(swapped, null, 'the seam between the check and the use ran');
    if (!swapped) return;
    assert.equal(read, false, 'a matching record reached through a link swapped in after the check is no evidence');
  });

  test('verification status: a phase directory swapped for a link after the record check is not read (Codex on #7070)', (t) => {
    const { root, phaseDir } = project(t, OFF);
    assert.equal(recordGates(root, phaseDir).recorded, true);
    // The swap moves the whole directory, matching record included, out of the tree and links it back.
    const outside = path.join(root, 'elsewhere', '01-alpha');
    let swapped = null;
    const read = verification.gatesRecordedForPlanSet(phaseDir, resolveProjectContext(root), {
      afterRecordCheck: () => { swapped = swapPhaseDirForLink(t, phaseDir, outside); },
    });
    assert.notEqual(swapped, null, 'the seam between the check and the use ran');
    if (!swapped) return;
    assert.equal(read, false, 'a record read from a directory swapped out of the tree after the check is no evidence');
  });

  // Nit 2 on #7070: record-gates reads an existing record the way the reader does, so its answer never disagrees with
  // the reader's. A link to a copy with the same bytes, outside the phase or beside the record, is no record: it is
  // replaced by a record of its own.
  for (const [where, targetOf] of [
    ['outside the phase', (root) => path.join(root, 'elsewhere', 'GATES.json')],
    ['beside the record', (root, phaseDir) => path.join(phaseDir, 'GATES.copy.json')],
  ]) {
    test(`record-gates: a record swapped for a link to a copy ${where} after its check is replaced, and the answer agrees with the reader`, NO_NOFOLLOW, (t) => {
      const { root, phaseDir } = project(t, OFF);
      assert.equal(recordGates(root, phaseDir).recorded, true);
      const record = path.join(phaseDir, 'GATES.json');
      const target = targetOf(root, phaseDir);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(record, target);
      let swapped = null;
      const result = verification.recordGatesForPhase(phaseDir, resolveProjectContext(root), {
        afterRecordCheck: () => {
          fs.unlinkSync(record);
          swapped = linked(t, target, record, 'file');
        },
      });
      assert.notEqual(swapped, null, 'the seam between the check and the read ran');
      if (!swapped) return;
      const read = verification.gatesRecordedForPlanSet(phaseDir, resolveProjectContext(root));
      assert.equal(result.recorded, read, `record-gates answered ${JSON.stringify(result)}; the reader answers ${read}`);
      // The no-follow read takes no record through the link, so record-gates writes its own in the link's place.
      assert.deepEqual({ recorded: result.recorded, link: fs.lstatSync(record).isSymbolicLink() }, { recorded: true, link: false });
    });
  }

  // Nit 1 on #7070: the record is size-checked before it is parsed. The writer's record is under 100 bytes.
  test('a gates record over the size cap is no record, and record-gates rewrites it', (t) => {
    const { root, phaseDir } = project(t, OFF);
    const { plan_set_digest: digest } = recordGates(root, phaseDir);
    const record = path.join(phaseDir, 'GATES.json');
    // Valid JSON with the matching digest, padded past the cap.
    fs.writeFileSync(record, `{"plan_set_digest": ${JSON.stringify(digest)}${' '.repeat(8192)}}\n`);
    assert.equal(status(root, phaseDir).status, 'missing', 'an oversized record is not parsed');
    assert.equal(verification.gatesRecordedForPlanSet(phaseDir, resolveProjectContext(root)), false);
    assert.equal(recordGates(root, phaseDir).recorded, true);
    assert.ok(fs.statSync(record).size < 200, 'record-gates wrote its own record in place of the oversized one');
    assert.equal(status(root, phaseDir).status, 'skipped');
  });

  // Nit 1 on #7070 (2026-12-16): the cap's boundary, limit-1, limit and limit+1. A record of exactly 4096 bytes is
  // still a record, so a `>` turned `>=` in either size check (the lstat in gatesRecordedForPlanSet, or
  // platformReadBytesSync's) fails the 4096 row.
  const GATES_RECORD_MAX_BYTES = 4096;
  const recordOfSize = (digest, bytes) => {
    const head = `{"plan_set_digest": ${JSON.stringify(digest)}`;
    const tail = '}\n';
    return head + ' '.repeat(bytes - head.length - tail.length) + tail;
  };
  for (const [bytes, read] of [
    [GATES_RECORD_MAX_BYTES - 1, true],
    [GATES_RECORD_MAX_BYTES, true],
    [GATES_RECORD_MAX_BYTES + 1, false],
  ]) {
    test(`a matching gates record of ${bytes} bytes ${read ? 'is read as the record' : 'is refused as over the cap'}`, (t) => {
      const { root, phaseDir } = project(t, OFF);
      const { plan_set_digest: digest } = recordGates(root, phaseDir);
      const record = path.join(phaseDir, 'GATES.json');
      fs.writeFileSync(record, recordOfSize(digest, bytes));
      assert.equal(fs.statSync(record).size, bytes);
      assert.equal(verification.gatesRecordedForPlanSet(phaseDir, resolveProjectContext(root)), read);
      assert.equal(status(root, phaseDir).status, read ? 'skipped' : 'missing');
    });
  }

  test('a gates record that grows past the size cap after its lstat is not parsed (the cap holds on the descriptor)', (t) => {
    const { root, phaseDir } = project(t, OFF);
    const { plan_set_digest: digest } = recordGates(root, phaseDir);
    const record = path.join(phaseDir, 'GATES.json');
    let grown = false;
    const read = verification.gatesRecordedForPlanSet(phaseDir, resolveProjectContext(root), {
      afterRecordCheck: () => {
        fs.writeFileSync(record, `{"plan_set_digest": ${JSON.stringify(digest)}${' '.repeat(8192)}}\n`);
        grown = true;
      },
    });
    assert.equal(grown, true, 'the seam between the lstat and the read ran');
    assert.equal(read, false, 'the record past the cap is refused on the open descriptor, not parsed');
  });

  test('no agent may write skipped: a report claiming it is refused as out of the closed set', (t) => {
    const { root, phaseDir } = project(t, OFF);
    writeReport(phaseDir, 'status: skipped');
    const r = runGsdTools(['--json-errors', 'verification', 'status', phaseDir], root);
    assert.equal(r.success, false, 'a report carrying status: skipped must be refused');
    assert.equal(JSON.parse(r.error).reason, 'verification_status_invalid');
  });
});

/**
 * Nit 1 on #7070: `platformReadBytesSync`'s optional `maxBytes`, which both gates-record reads use. A file at the cap
 * is read whole; one past it fails with EFBIG before the read; a file whose fstat size understates its content (a
 * procfs file reports 0, the shape of a file that grows after the fstat) fails the same way, from the bounded read.
 */
describe('#6943: platformReadBytesSync refuses a file past maxBytes', () => {
  const { platformReadBytesSync } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
  const fileOf = (t, bytes) => {
    const dir = createTempDir('gsd-6943-cap-');
    t.after(() => cleanup(dir));
    const file = path.join(dir, 'f');
    fs.writeFileSync(file, bytes);
    return file;
  };

  test('one byte under the cap and at it the file is read whole; one byte past it is EFBIG; without maxBytes nothing changes', (t) => {
    assert.deepEqual(platformReadBytesSync(fileOf(t, Buffer.alloc(15, 'a')), { maxBytes: 16 }), Buffer.alloc(15, 'a'));
    const at = fileOf(t, Buffer.alloc(16, 'a'));
    assert.deepEqual(platformReadBytesSync(at, { maxBytes: 16 }), Buffer.alloc(16, 'a'));
    const past = fileOf(t, Buffer.alloc(17, 'a'));
    assert.throws(() => platformReadBytesSync(past, { maxBytes: 16 }), { code: 'EFBIG' });
    assert.deepEqual(platformReadBytesSync(past), Buffer.alloc(17, 'a'), 'no cap without maxBytes');
    assert.deepEqual(platformReadBytesSync(fileOf(t, Buffer.alloc(0))), Buffer.alloc(0));
    assert.deepEqual(platformReadBytesSync(fileOf(t, Buffer.alloc(0)), { maxBytes: 16 }), Buffer.alloc(0));
    assert.equal(platformReadBytesSync(path.join(path.dirname(at), 'absent'), { maxBytes: 16 }), null);
  });

  test('a file whose content outgrows its fstat size is refused by the bounded read', { skip: !fs.existsSync('/proc/self/status') && platformSkip('no procfs here') }, () => {
    // procfs reports size 0 for a file with content: the fstat check passes and only the bounded read can refuse it.
    assert.equal(fs.statSync('/proc/self/status').size, 0, 'precondition: procfs reports size 0');
    assert.throws(() => platformReadBytesSync('/proc/self/status', { maxBytes: 16 }), { code: 'EFBIG' });
    assert.ok(platformReadBytesSync('/proc/self/status', { maxBytes: 1 << 20 }).length > 16, 'under a large cap it reads');
  });
});

/**
 * Minor 1 on #7070: the gates record's plan-set digest is a function of the plan and summary files' names and
 * contents, with CRLF read as LF: equal for two phases exactly when they hold the same names with the same
 * LF-folded contents.
 */
describe('#6943: planSetDigest is keyed on names and LF-folded contents', () => {
  const NAMES = ['01-01-PLAN.md', '01-02-PLAN.md', '01-01-SUMMARY.md', '01-02-SUMMARY.md'];
  const HEAD = '---\nphase: 01\n---\n';
  const fold = (text) => text.replace(/\r\n/g, '\n');
  /** A phase directory holding `files` (name → body), each file the fixed frontmatter plus its body. */
  function phaseDirOf(t, files, dirName = '01-alpha') {
    const dir = path.join(createTempDir('gsd-6943-digest-'), dirName);
    t.after(() => cleanup(path.dirname(dir)));
    fs.mkdirSync(dir);
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), HEAD + body);
    return dir;
  }
  /** The same files with the i-th one (if any) renamed to the j-th unused name (if any). */
  function renamed(files, i, j) {
    const names = Object.keys(files);
    const unused = NAMES.filter((n) => !(n in files));
    if (names.length === 0 || unused.length === 0) return files;
    const from = names[i % names.length];
    const { [from]: moved, ...rest } = files;
    return { ...rest, [unused[j % unused.length]]: moved };
  }
  /** The same files with every bare LF of their bodies written as CRLF. */
  const crlf = (files) => Object.fromEntries(Object.entries(files).map(([name, text]) => [name, text.replace(/(?<!\r)\n/g, '\r\n')]));

  test('a CRLF checkout of the same plans and summaries has the same digest; a content change moves it', (t) => {
    const files = { '01-01-PLAN.md': '# Plan\n\n- step\n', '01-01-SUMMARY.md': '# Summary\n\ndone\n' };
    const lf = verification.planSetDigest(phaseDirOf(t, files));
    assert.match(lf, /^sha256:[0-9a-f]{64}$/);
    // The whole file in CRLF, frontmatter included.
    const crlfDir = phaseDirOf(t, {});
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(crlfDir, name), (HEAD + body).replace(/\n/g, '\r\n'));
    assert.equal(verification.planSetDigest(crlfDir), lf, 'CRLF is read as LF');
    assert.notEqual(verification.planSetDigest(phaseDirOf(t, { ...files, '01-01-SUMMARY.md': '# Summary\n\nredone\n' })), lf);
    assert.notEqual(verification.planSetDigest(phaseDirOf(t, { ...files, '01-01-SUMMARY.md': '# Summary\r\rdone\r' })), lf, 'a lone CR is content');
  });

  test('the phase\'s own number is not part of a name; any other number is', (t) => {
    const digestOf = (dirName, ...names) => verification.planSetDigest(phaseDirOf(t, Object.fromEntries(names.map((n) => [n, n.includes('PLAN') ? 'p' : 's'])), dirName));
    const base = digestOf('02-beta', '02-01-PLAN.md', '02-01-SUMMARY.md');
    for (const [dirName, token] of [['01-beta', '01'], ['2-beta', '02'], ['02-beta', '2'], ['06.3-beta', '06.3'], ['02A-beta', '02A'], ['CK.02-03-beta', 'CK.02-03'], ['CK.02-03-beta', '03'], ['CK.02-01.02-beta', '01.02']]) {
      assert.equal(digestOf(dirName, `${token}-01-PLAN.md`, `${token}-01-SUMMARY.md`), base, `${dirName}: ${token}-01`);
    }
    assert.notEqual(digestOf('02-beta', '02-02-PLAN.md', '02-02-SUMMARY.md'), base, 'another plan number');
    assert.notEqual(digestOf('02-beta', '03-01-PLAN.md', '03-01-SUMMARY.md'), base, 'files of another phase');
  });

  // Small bodies over a small alphabet, so equal and unequal pairs both occur often.
  const body = fc.array(fc.constantFrom('a', 'b', '\n', '\r\n', '\r'), { maxLength: 4 }).map((parts) => parts.join(''));
  const fileSet = fc.dictionary(fc.constantFrom(...NAMES), body, { maxKeys: NAMES.length });

  test('property: two phases have the same digest exactly when their names and LF-folded contents are the same', (t) => {
    // b is drawn on its own, or is a written in CRLF, or is a with one file renamed to an unused name.
    fc.assert(fc.property(fileSet, fileSet, fc.constantFrom('drawn', 'crlf', 'renamed'), fc.nat(), fc.nat(), (a, drawn, mode, i, j) => {
      const b = mode === 'drawn' ? drawn : mode === 'crlf' ? crlf(a) : renamed(a, i, j);
      const same = JSON.stringify(Object.keys(a).sort().map((n) => [n, fold(HEAD + a[n])]))
        === JSON.stringify(Object.keys(b).sort().map((n) => [n, fold(HEAD + b[n])]));
      const da = verification.planSetDigest(phaseDirOf(t, a));
      const db = verification.planSetDigest(phaseDirOf(t, b));
      assert.ok(da !== null && db !== null, 'a readable phase directory always has a digest');
      assert.equal(da === db, same, JSON.stringify({ a, b }));
    }), { numRuns: 100 });
  });
});

describe('#6943: completion consumers accept skipped (ADR-3180 Amendment 12)', () => {
  test('roadmap analyze and init manager report the skipped phase complete, never passed', (t) => {
    const { root, phaseDir } = project(t, OFF);
    recordGates(root, phaseDir);
    const roadmap = json(runGsdTools(['roadmap', 'analyze'], root), 'roadmap analyze');
    const phase = roadmap.phases.find((p) => String(p.number) === '1');
    assert.equal(phase.disk_status, 'complete');

    const manager = json(runGsdTools(['init', 'manager'], root), 'init manager');
    const row = manager.phases.find((p) => String(p.number) === '1');
    assert.equal(row.verification_status, 'skipped');
    assert.equal(row.phase_complete, true);
    assert.equal(row.verification_passed, false);
  });

  /** `phase remove` of an earlier phase renames the recorded phase's directory and files; `to` is where it lands. */
  for (const [label, config, ids, removed, from, to] of [
    ['integer', {}, ['Phase 1', 'Phase 2'], '1', ['02-two', '02'], ['01-two', '01']],
    ['unpadded file', {}, ['Phase 1', 'Phase 2'], '1', ['02-two', '2'], ['01-two', '01']],
    ['decimal after an integer', {}, ['Phase 1', 'Phase 2', 'Phase 2.1'], '1', ['02.1-two', '02.1'], ['01.1-two', '01.1']],
    ['decimal', {}, ['Phase 1', 'Phase 1.1', 'Phase 1.2'], '1.1', ['01.2-two', '01.2'], ['01.1-two', '01.1']],
    ['bracket', { project_code: 'CK', phase_id_convention: 'bracket' }, ['[CK.02] 01', '[CK.02] 02'], '01', ['CK.02-02-two', '02'], ['CK.02-01-two', '01']],
    ['bracket sub-phase', { project_code: 'CK', phase_id_convention: 'bracket' }, ['[CK.02] 01', '[CK.02] 01.01', '[CK.02] 01.02'], '01.01', ['CK.02-01.02-two', '01.02'], ['CK.02-01.01-two', '01.01']],
  ]) {
    test(`phase remove keeps a recorded later phase skipped: ${label}`, (t) => {
      const root = createTempProject('gsd-6943-remove-');
      t.after(() => cleanup(root));
      const planning = path.join(root, '.planning');
      fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify({ ...OFF, ...config }));
      const heading = config.project_code ? ['## [CK.02] v2.0 — Current', ''] : ['## Phases', ''];
      fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ['# Roadmap', '', ...heading,
        ...ids.map((id) => `- [ ] ${id}: Two`), '', ...ids.flatMap((id) => [`### ${id}: Two`, '**Goal:** ship', ''])].join('\n'));
      fs.writeFileSync(path.join(planning, 'STATE.md'), '---\nmilestone: v2.0\n---\n\n# State\n\n**Status:** Planning\n');
      const [dirName, token] = from;
      const phaseDir = path.join(planning, 'phases', dirName);
      fs.mkdirSync(phaseDir, { recursive: true });
      for (const kind of ['PLAN', 'SUMMARY']) fs.writeFileSync(path.join(phaseDir, `${token}-01-${kind}.md`), `# ${kind}\n`);
      assert.equal(recordGates(root, phaseDir).recorded, true);
      assert.equal(status(root, phaseDir).status, 'skipped', 'precondition');
      json(runGsdTools(['phase', 'remove', removed], root), 'phase remove');
      const moved = path.join(planning, 'phases', to[0]);
      assert.deepEqual(fs.readdirSync(moved).sort(), [`${to[1]}-01-PLAN.md`, `${to[1]}-01-SUMMARY.md`, 'GATES.json'], 'precondition: directory and files were renumbered');
      assert.equal(status(root, moved).status, 'skipped');
      assert.equal(fs.readdirSync(path.join(planning, 'phases')).length, 1);
      if (label === 'integer') {
        assert.equal(phase1Analysis(root).disk_status, 'complete');
        assert.equal(json(runGsdTools(['init', 'manager'], root), 'init manager').recommended_actions.find((a) => a.phase === '1'), undefined);
      }
    });
  }

  test('the same phase with the verifier on stays incomplete', (t) => {
    const { root } = project(t, ON);
    const roadmap = json(runGsdTools(['roadmap', 'analyze'], root), 'roadmap analyze');
    assert.notEqual(roadmap.phases.find((p) => String(p.number) === '1').disk_status, 'complete');
  });

  test('a gate halted before the record: the phase stays incomplete to every reader, marked or not', (t) => {
    // The security, code-review or regression gate stopped the verify step, so record-gates never ran.
    const { root, phaseDir } = project(t, OFF);
    fs.writeFileSync(path.join(phaseDir, '01-UAT.md'), PASSING_UAT);
    assert.equal(status(root, phaseDir).status, 'missing');
    assert.notEqual(phase1Analysis(root).disk_status, 'complete');
    const row = json(runGsdTools(['init', 'manager'], root), 'init manager').phases.find((p) => String(p.number) === '1');
    assert.equal(row.phase_complete, false);
    const refused = runGsdTools(['--json-errors', 'phase', 'complete', '1'], root);
    assert.equal(refused.success, false, 'phase complete refuses a phase whose gates are not recorded');
    assert.equal(JSON.parse(refused.error).reason, 'phase_verification_incomplete');
    const uat = runGsdTools(['phase', 'uat-passed', '1', '--require-verification'], root);
    assert.equal(uat.exitCode, 1, 'the ship and transition predicate blocks');
    for (const marked of ['false', 'true']) {
      assert.equal(allSummarized(root, phaseDir, marked).decision, 'resume-at-gates', `marked ${marked}: the gates rerun`);
    }
  });

  test('verification all-summarized: recorded gates resume at update_roadmap while unmarked, exit once marked', (t) => {
    const { root, phaseDir } = project(t, OFF);
    recordGates(root, phaseDir);
    assert.equal(allSummarized(root, phaseDir, 'false').decision, 'update-roadmap');
    assert.equal(allSummarized(root, phaseDir, 'true').decision, 'exit-unchanged');
  });

  test('a marked skipped phase that gains and executes a new plan reads missing and resumes at the gates', (t) => {
    const { root, phaseDir } = project(t, OFF);
    recordGates(root, phaseDir);
    json(runGsdTools(['phase', 'complete', '1'], root), 'phase complete');
    assert.equal(phase1(root).marked, true, 'precondition: phase complete marked the phase');
    fs.writeFileSync(path.join(phaseDir, '01-02-PLAN.md'), '---\nphase: 01\nplan: 02\n---\n\n# Plan\n');
    fs.writeFileSync(path.join(phaseDir, '01-02-SUMMARY.md'), '---\nphase: 01\nplan: 02\n---\n\n# Summary\n');
    assert.equal(status(root, phaseDir).status, 'missing', 'the record covers the old plan set only');
    const planIndex = JSON.stringify({ phase: '01', plans: [{ id: '01-01', has_summary: true }, { id: '01-02', has_summary: true }] });
    const decision = json(runGsdTools(['verification', 'all-summarized', phaseDir, '--plan-index', planIndex, '--phase-marked', 'true'], root), 'all-summarized').decision;
    assert.equal(decision, 'resume-at-gates', 'the gates rerun for the new plan');
    assert.notEqual(phase1Analysis(root).disk_status, 'complete');
    const progress = json(runGsdTools(['roadmap', 'update-plan-progress', '1'], root), 'update-plan-progress');
    assert.equal(progress.complete, false, 'the plan-progress writer reads the same missing');
  });

  test('a summary rewritten after the record (a re-executed plan) reads missing', (t) => {
    const { root, phaseDir } = project(t, OFF);
    recordGates(root, phaseDir);
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '---\nphase: 01\nplan: 01\n---\n\n# Summary, re-executed\n');
    assert.equal(status(root, phaseDir).status, 'missing');
  });

  test('verification record-gates records only an executed phase with no report, and is idempotent', (t) => {
    const on = project(t, ON);
    assert.deepEqual(recordGates(on.root, on.phaseDir), { recorded: false, reason: GATES_REFUSAL.VERIFIER_ON });
    assert.equal(fs.existsSync(path.join(on.phaseDir, 'GATES.json')), false);

    const reported = project(t, OFF);
    writeReport(reported.phaseDir, 'status: gaps_found');
    assert.deepEqual(recordGates(reported.root, reported.phaseDir), { recorded: false, reason: GATES_REFUSAL.REPORT_EXISTS });

    const { root, phaseDir } = project(t, OFF);
    const first = recordGates(root, phaseDir);
    assert.equal(first.recorded, true);
    assert.match(first.plan_set_digest, /^sha256:[0-9a-f]{64}$/);
    const bytes = fs.readFileSync(path.join(phaseDir, 'GATES.json'), 'utf8');
    assert.deepEqual(recordGates(root, phaseDir), first);
    assert.equal(fs.readFileSync(path.join(phaseDir, 'GATES.json'), 'utf8'), bytes, 'a re-run writes the same bytes');
  });

  test('the reasons record-gates refuses for are one closed, frozen set', () => {
    assert.ok(Object.isFrozen(GATES_REFUSAL));
    assert.deepEqual(Object.values(GATES_REFUSAL).sort(), [
      'gates_record_not_a_file', 'not_a_phase_directory', 'phase_directory_changed', 'plan_halted', 'plan_set_unreadable',
      'plans_not_summarized', 'report_exists', 'verifier_on',
    ]);
  });

  test('record-gates without a phase directory, or with one that does not exist, is a typed error and writes nothing', (t) => {
    const { root } = project(t, OFF);
    const absent = path.join(root, '.planning', 'phases', '09-none');
    for (const [args, reason] of [[[], 'sdk_missing_arg'], [[absent], 'phase_not_found']]) {
      const r = runGsdTools(['--json-errors', 'verification', 'record-gates', ...args], root);
      assert.deepEqual([r.success, r.exitCode, r.output], [false, 1, ''], reason);
      assert.equal(JSON.parse(r.error).reason, reason);
    }
    assert.equal(fs.existsSync(absent), false);
  });

  test('record-gates refuses a plan set it cannot read, and the phase stays missing', (t) => {
    const { root, phaseDir } = project(t, OFF);
    // A directory under a summary's name: listed as one, but its content cannot be read on any platform.
    const summary = path.join(phaseDir, '01-01-SUMMARY.md');
    fs.unlinkSync(summary);
    fs.mkdirSync(summary);
    assert.deepEqual(recordGates(root, phaseDir), { recorded: false, reason: GATES_REFUSAL.PLAN_SET_UNREADABLE });
    assert.equal(fs.existsSync(path.join(phaseDir, 'GATES.json')), false);
    assert.equal(status(root, phaseDir).status, 'missing');
  });

  test('roadmap update-plan-progress never ticks a phase whose gates are not recorded', (t) => {
    const { root } = project(t, OFF);
    const progress = json(runGsdTools(['roadmap', 'update-plan-progress', '1'], root), 'update-plan-progress');
    assert.equal(progress.complete, false);
    assert.equal(phase1(root).marked, false);
  });

  test('roadmap update-plan-progress leaves a recorded phase that phase complete marked complete', (t) => {
    const { root, phaseDir } = project(t, OFF);
    const roadmapPath = path.join(root, '.planning', 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, ROADMAP.replace('## Phase Details', `${PROGRESS_TABLE}\n## Phase Details`));
    recordGates(root, phaseDir);
    json(runGsdTools(['phase', 'complete', '1'], root), 'phase complete');
    assert.deepEqual(phase1(root), { marked: true, record: true }, 'precondition: phase complete ticked the phase and stamped the row');
    const marked = fs.readFileSync(roadmapPath, 'utf8');
    // execute-phase passes init's zero-padded `phase_number` ('01') against the roadmap's `Phase 1`.
    for (const phaseArg of ['1', '01']) {
      const progress = json(runGsdTools(['roadmap', 'update-plan-progress', phaseArg], root), `update-plan-progress ${phaseArg}`);
      assert.equal(progress.complete, true, phaseArg);
      assert.equal(fs.readFileSync(roadmapPath, 'utf8'), marked, `the marked phase stays complete, row and date included (${phaseArg})`);
    }
  });

  test('init manager: a verify action with no command carries the owner\'s next action, one with a command does not', (t) => {
    const verifyAction = (root) => json(runGsdTools(['init', 'manager'], root), 'init manager').recommended_actions.find((a) => a.action === 'verify');
    const stale = ({ phaseDir }) => {
      writeReport(phaseDir, 'status: passed');
      fs.utimesSync(path.join(phaseDir, '01-01-SUMMARY.md'), LATER_TIME, LATER_TIME);
    };
    for (const [label, report] of [
      ['stale', stale],
      ['status-less', ({ phaseDir }) => writeReport(phaseDir, 'phase: 01')],
      ['unparseable', ({ phaseDir }) => writeReport(phaseDir, 'status: [unclosed')],
    ]) {
      const off = project(t, OFF);
      report(off);
      const action = verifyAction(off.root);
      assert.equal(action.command, '', `${label}: precondition, nothing regenerates the report`);
      assert.equal(action.next_action, status(off.root, off.phaseDir).next_action, label);
      const on = project(t, ON);
      report(on);
      const routed = verifyAction(on.root);
      // With the verifier on, only an unparseable report has no command (its YAML is fixed by hand).
      assert.equal(routed.command === '', label === 'unparseable', label);
      assert.equal(routed.next_action, label === 'unparseable' ? status(on.root, on.phaseDir).next_action : undefined, label);
    }
  });

  test('state validate reads a skipped phase as done (S006), an unrecorded one as awaiting its gates (S007)', (t) => {
    const { root, phaseDir } = project(t, OFF);
    const codes = () => json(runGsdTools(['state', 'validate'], root), 'state validate').warnings.map((w) => w.code).filter((c) => c === 'S006' || c === 'S007');
    assert.deepEqual(codes(), ['S007']);
    recordGates(root, phaseDir);
    assert.deepEqual(codes(), ['S006']);
  });

  test('state validate: the remedy for a skipped phase names the status STATE.md holds, planned or executing', (t) => {
    const { root, phaseDir } = project(t, OFF);
    recordGates(root, phaseDir);
    const remedy = () => json(runGsdTools(['state', 'validate'], root), 'state validate').warnings.find((w) => w.code === 'S006').remedy.args.command;
    const executing = remedy();
    assert.ok(executing.includes('"executing"') && !executing.includes('"planned"'), executing);
    const file = path.join(root, '.planning', 'STATE.md');
    const planned = fs.readFileSync(file, 'utf8').replace('status: executing', 'status: planned').replace('Status: Executing Phase 1', 'Status: Planned');
    fs.writeFileSync(file, planned);
    const forPlanned = remedy();
    assert.ok(forPlanned.includes('"planned"') && !forPlanned.includes('"executing"'), forPlanned);
  });

  test('phase complete accepts a skipped phase and marks it complete', (t) => {
    const { root, phaseDir } = project(t, OFF);
    recordGates(root, phaseDir);
    json(runGsdTools(['phase', 'complete', '1'], root), 'phase complete');
    assert.equal(phase1(root).marked, true);
  });

  test('phase complete still refuses a missing verdict with the verifier on', (t) => {
    const { root } = project(t, ON);
    const r = runGsdTools(['--json-errors', 'phase', 'complete', '1'], root);
    assert.equal(r.success, false);
    assert.equal(JSON.parse(r.error).reason, 'phase_verification_incomplete');
  });

  test('the workstream verification ledger records real verdicts, never skipped', (t) => {
    const { root } = project(t, OFF);
    const wsDir = path.join(root, '.planning', 'workstreams', 'beta');
    const skippedDir = path.join(wsDir, 'phases', '01-one');
    const phase = (slug, report) => {
      const dir = path.join(wsDir, 'phases', slug);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, '01-PLAN.md'), '# plan\n');
      fs.writeFileSync(path.join(dir, '01-SUMMARY.md'), '# summary\n');
      if (report) fs.writeFileSync(path.join(dir, `${slug.split('-')[0]}-VERIFICATION.md`), `---\nstatus: ${report}\n---\n`);
    };
    phase('01-one', null);
    phase('02-two', 'gaps_found');
    fs.writeFileSync(path.join(wsDir, 'STATE.md'), 'status: executing\n');
    fs.writeFileSync(path.join(wsDir, 'ROADMAP.md'), [
      '# Roadmap', '', '## Progress', '',
      '| Phase | Plans Complete | Status | Completed |',
      '| --- | --- | --- | --- |',
      '| 1. One | 1/1 | In Progress | - |',
      '| 2. Two | 1/1 | In Progress | - |', '',
    ].join('\n'));
    recordGates(root, skippedDir);
    assert.equal(status(root, skippedDir).status, 'skipped', 'precondition: the ledger is offered a skipped phase');
    json(runGsdTools(['workstream', 'status', 'beta'], root), 'workstream status');
    const ledger = JSON.parse(fs.readFileSync(path.join(wsDir, '.verification-ledger.json'), 'utf8'));
    const verdicts = [];
    (function collect(value) {
      if (typeof value === 'string') verdicts.push(value);
      else if (value !== null && typeof value === 'object') Object.values(value).forEach(collect);
    })(ledger);
    assert.ok(verdicts.includes('gaps_found'), 'precondition: the ledger records a real verdict');
    assert.ok(!verdicts.includes('skipped'), 'skipped is config, not a verdict');
  });

  test('phase uat-passed --require-verification has no verification blocker for a skipped phase', (t) => {
    const off = project(t, OFF);
    fs.writeFileSync(path.join(off.phaseDir, '01-UAT.md'), PASSING_UAT);
    recordGates(off.root, off.phaseDir);
    const verdict = json(runGsdTools(['phase', 'uat-passed', '1', '--require-verification'], off.root), 'uat-passed');
    assert.deepEqual(verdict.blockers, []);
    assert.equal(verdict.passed, true);

    const on = project(t, ON);
    fs.writeFileSync(path.join(on.phaseDir, '01-UAT.md'), PASSING_UAT);
    const blocked = runGsdTools(['phase', 'uat-passed', '1', '--require-verification'], on.root);
    assert.equal(blocked.exitCode, 1);
    assert.equal(JSON.parse(blocked.output).passed, false);
  });
});

/**
 * The toggle belongs to the planning scope that holds the phase directory, not to the caller's: the workflow steps
 * name the directory without `--ws`, while `init execute-phase` and `phase complete` run in the workstream.
 */
describe('#6943: the toggle is read for the scope that holds the phase directory', () => {
  const CALLERS = [
    ['no scope', [], {}],
    ['--ws=feat', ['--ws=feat'], {}],
    ['--ws=other', ['--ws=other'], {}],
    ['GSD_PROJECT=acme', [], { GSD_PROJECT: 'acme' }],
  ];
  const writeConfig = (dir, config) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  };
  /** An executed phase 1 at `phasesRel` below .planning, in a project whose scopes carry `configs` (dir below .planning → config). */
  function scoped(t, phasesRel, configs) {
    const root = createTempProject('gsd-6943-scope-');
    t.after(() => cleanup(root));
    const planning = path.join(root, '.planning');
    for (const ws of ['feat', 'other']) fs.mkdirSync(path.join(planning, 'workstreams', ws), { recursive: true });
    fs.mkdirSync(path.join(planning, 'acme'), { recursive: true });
    for (const [scope, config] of Object.entries(configs)) writeConfig(path.join(planning, scope), config);
    const phaseDir = path.join(planning, phasesRel, '01-alpha');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '---\nphase: 01\nplan: 01\n---\n\n# Plan\n');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '---\nphase: 01\nplan: 01\n---\n\n# Summary\n');
    return { root, planning, phaseDir };
  }
  /** Every caller scope records and reads the directory the same way: `off` is what its own scope says. */
  function sameForEveryCaller(root, spelled, recordAt, off) {
    for (const [caller, flags, env] of CALLERS) {
      const earlier = path.join(recordAt, 'GATES.json');
      if (fs.existsSync(earlier)) fs.unlinkSync(earlier);
      const label = `${spelled} from ${caller}`;
      const recorded = json(runGsdTools(['verification', 'record-gates', spelled, ...flags], root, env), label);
      assert.deepEqual([recorded.recorded, recorded.reason], off ? [true, undefined] : [false, GATES_REFUSAL.VERIFIER_ON], label);
      assert.equal(json(runGsdTools(['verification', 'status', spelled, ...flags], root, env), label).status, off ? 'skipped' : 'missing', label);
    }
  }

  // [layout, phases root, scopes that say what the directory's scope says, scopes that say the opposite]
  for (const [layout, phasesRel, own, opposite] of [
    ['a root phase', 'phases', ['.'], ['workstreams/feat', 'workstreams/other', 'acme']],
    ['a root milestone archive', 'milestones/v1.0-phases', ['.'], ['workstreams/feat', 'workstreams/other', 'acme']],
    ['a workstream phase', 'workstreams/feat/phases', ['workstreams/feat'], ['.', 'workstreams/other', 'acme']],
    ['a workstream milestone archive', 'workstreams/feat/milestones/v1.0-phases', ['workstreams/feat'], ['.', 'workstreams/other', 'acme']],
    ['a phase of a workstream that inherits the root', 'workstreams/feat/phases', ['.'], ['workstreams/other', 'acme']],
    ['a project phase', 'acme/phases', ['acme'], ['.', 'workstreams/feat', 'workstreams/other']],
    ['a project workstream phase', 'acme/workstreams/feat/phases', ['acme/workstreams/feat'], ['.', 'acme', 'workstreams/feat', 'workstreams/other']],
    ['a project milestone archive', 'acme/milestones/v1.0-phases', ['acme'], ['.', 'workstreams/feat', 'workstreams/other']],
    ['a project workstream milestone archive', 'acme/workstreams/feat/milestones/v1.0-phases', ['acme/workstreams/feat'], ['.', 'acme', 'workstreams/feat', 'workstreams/other']],
    ['a phase in a completed workstream\'s archive', 'milestones/ws-feat-2026-01-01/phases', ['.'], ['workstreams/feat', 'workstreams/other', 'acme']],
  ]) {
    test(`${layout} has one answer for every caller scope, whichever side turns the verifier off`, (t) => {
      for (const off of [true, false]) {
        const configs = Object.fromEntries([...own.map((s) => [s, off ? OFF : ON]), ...opposite.map((s) => [s, off ? ON : OFF])]);
        const { root, phaseDir } = scoped(t, phasesRel, configs);
        sameForEveryCaller(root, phaseDir, phaseDir, off);
        sameForEveryCaller(root, path.relative(root, phaseDir), phaseDir, off);
      }
    });
  }

  test('a stale report routes by the toggle of the directory\'s scope, from every caller scope', (t) => {
    for (const off of [true, false]) {
      const { root, phaseDir } = scoped(t, 'workstreams/feat/phases', { '.': off ? ON : OFF, 'workstreams/feat': off ? OFF : ON });
      writeReport(phaseDir, 'status: passed');
      fs.utimesSync(path.join(phaseDir, '01-01-SUMMARY.md'), LATER_TIME, LATER_TIME);
      for (const [caller, flags, env] of CALLERS) {
        const r = json(runGsdTools(['verification', 'status', phaseDir, ...flags], root, env), caller);
        assert.deepEqual([r.status, r.route], ['stale', off ? '' : 'execute-phase'], `${caller}, off in the scope: ${off}`);
      }
    }
  });

  test('a `*-phases` directory no scope owns reads the root config, whatever the caller', (t) => {
    for (const off of [true, false]) {
      const [own, opposite] = off ? [OFF, ON] : [ON, OFF];
      const { root, phaseDir } = scoped(t, 'workstreams/other/x-phases', { '.': own, 'workstreams/feat': opposite, 'workstreams/other': opposite, acme: opposite });
      sameForEveryCaller(root, phaseDir, phaseDir, off);
    }
  });

  test('a project that sets nothing does not inherit the root toggle, from any caller scope', (t) => {
    const { root, phaseDir } = scoped(t, 'acme/phases', { '.': OFF, 'workstreams/feat': OFF, 'workstreams/other': OFF });
    sameForEveryCaller(root, phaseDir, phaseDir, false);
  });

  test('a flat legacy verifier key in the directory\'s own scope leaves the verifier on, from any caller scope', (t) => {
    const { root, phaseDir } = scoped(t, 'acme/phases', { '.': OFF, acme: { verifier: false } });
    sameForEveryCaller(root, phaseDir, phaseDir, false);
  });

  test('a workstream phases store behind a symlink reads its workstream\'s toggle, by either spelling', (t) => {
    for (const off of [true, false]) {
      const { root, planning, phaseDir } = scoped(t, 'workstreams/feat/phases', { '.': off ? ON : OFF, 'workstreams/feat': off ? OFF : ON });
      const store = path.join(root, 'store', 'phases');
      fs.mkdirSync(path.dirname(store), { recursive: true });
      fs.renameSync(path.dirname(phaseDir), store);
      if (!linked(t, store, path.join(planning, 'workstreams', 'feat', 'phases'), 'dir')) return;
      sameForEveryCaller(root, phaseDir, phaseDir, off);
      sameForEveryCaller(root, path.join(store, '01-alpha'), phaseDir, off);
    }
  });

  test('a phases store two scopes share is read under the scope the path names', (t) => {
    const { root, planning, phaseDir } = scoped(t, 'phases', { '.': OFF, 'workstreams/feat': ON });
    if (!linked(t, path.join(planning, 'phases'), path.join(planning, 'workstreams', 'feat', 'phases'), 'dir')) return;
    sameForEveryCaller(root, phaseDir, phaseDir, true);
    sameForEveryCaller(root, path.join(planning, 'workstreams', 'feat', 'phases', '01-alpha'), phaseDir, false);
  });

  test('execute-phase --ws: init, the step and phase complete agree for both config splits', (t) => {
    for (const off of [true, false]) {
      const { root, planning, phaseDir } = scoped(t, 'workstreams/feat/phases', { '.': off ? ON : OFF, 'workstreams/feat': off ? OFF : ON });
      fs.writeFileSync(path.join(planning, 'workstreams', 'feat', 'ROADMAP.md'), ROADMAP);
      fs.writeFileSync(path.join(planning, 'workstreams', 'feat', 'STATE.md'), STATE);
      const init = json(runGsdTools(['init', 'execute-phase', '1', '--ws=feat'], root), 'init execute-phase');
      assert.equal(init.verifier_enabled, !off);
      // The workflow steps name the directory and pass no --ws.
      assert.equal(recordGates(root, phaseDir).recorded, off);
      assert.equal(status(root, phaseDir).status, off ? 'skipped' : 'missing');
      assert.equal(runGsdTools(['phase', 'complete', '1', '--ws=feat'], root).success, off);
    }
  });
});

describe('#6943: execute-phase reads the toggle before dispatching the verifier', () => {
  // allow-test-rule: source-text-is-the-product (#6943) — the dispatch decision lives in the
  // workflow prose an orchestrator follows; no runtime surface executes it.
  const STEP_FILE = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'verify-phase-goal.md');
  const text = fs.readFileSync(STEP_FILE, 'utf8');
  const step = (name) => {
    const open = text.indexOf(`<step name="${name}"`);
    assert.notEqual(open, -1, `step ${name} must exist`);
    const close = text.indexOf('</step>', open);
    return text.slice(open, close);
  };

  test('verifier_dispatch branches on verifier_enabled before the Agent call', () => {
    const dispatch = step('verifier_dispatch');
    const toggle = dispatch.indexOf('`verifier_enabled` is `false`');
    assert.notEqual(toggle, -1, 'the dispatch step must read verifier_enabled');
    assert.ok(toggle < dispatch.indexOf('Agent('), 'the toggle must be read before the verifier is spawned');
    assert.match(step('verify_phase_goal_regeneration'), /`verifier_enabled`/, 'the step inputs must name verifier_enabled');
  });

  test('execute-phase parses verifier_enabled from the init bundle the dispatch step reads it from', () => {
    const parsed = splitLines(fs.readFileSync(path.join(STEP_FILE, '..', '..', '..', 'execute-phase.md'), 'utf8')).filter((l) => l.startsWith('Parse JSON for: `executor_model`'));
    assert.equal(parsed.length, 1);
    assert.ok(parsed[0].includes('`verifier_enabled`'), parsed[0]);
  });

  test('with the verifier off, the dispatch step records the gates before the verdict is read', () => {
    const dispatch = step('verifier_dispatch');
    const record = dispatch.indexOf('verification.record-gates "$PHASE_DIR"');
    assert.notEqual(record, -1, 'the toggle arm must record the gates');
    assert.ok(dispatch.indexOf('`verifier_enabled` is `false`') < record, 'only under the toggle');
    assert.ok(record < dispatch.indexOf('gsd_run query verification.status "$PHASE_DIR"'), 'before the verdict read');
  });

  test('the four gates before the verifier never read the toggle, nor do the step files they dispatch', () => {
    const TOGGLE = /verifier_enabled|workflow\.verifier/;
    const dispatched = new Map();
    const stepFiles = (body) => {
      for (const [, rel] of body.matchAll(/execute-phase\/steps\/([a-z0-9-]+\.md)/g)) {
        if (dispatched.has(rel) || rel === path.basename(STEP_FILE)) continue;
        dispatched.set(rel, fs.readFileSync(path.join(path.dirname(STEP_FILE), rel), 'utf8'));
        stepFiles(dispatched.get(rel));
      }
    };
    for (const name of ['verify_post_security_gate', 'code_review_gate', 'close_parent_artifacts_dispatch', 'regression_gate_dispatch']) {
      const gate = step(name);
      assert.ok(text.indexOf(`<step name="${name}"`) < text.indexOf('<step name="verifier_dispatch"'), `${name} runs before the verifier`);
      assert.doesNotMatch(gate, TOGGLE, `${name} must run whatever the toggle says`);
      stepFiles(gate);
    }
    // The gates' bodies live in the step files those blocks dispatch, and in the ones these dispatch in turn.
    for (const rel of ['regression-gate.md', 'regression-gate-run.md', 'code-review-disposition.md', 'gap-closure-artifacts.md']) {
      assert.ok(dispatched.has(rel), `${rel} must be among the dispatched files: ${[...dispatched.keys()]}`);
    }
    for (const [rel, body] of dispatched) assert.doesNotMatch(body, TOGGLE, `${rel} must run whatever the toggle says`);
  });
});

/** The one shipped fence of a workflow file that holds `marker`, without its launcher preamble. */
function shippedFence(rel, marker) {
  const lines = splitLines(fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', ...rel), 'utf8'));
  const hits = scanFencedBlocks(lines).filter((b) => b.closeLineIdx !== -1
    && lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n').includes(marker));
  assert.equal(hits.length, 1, `${rel.join('/')} must hold one fence with ${marker}`);
  return lines.slice(hits[0].openLineIdx + 1, hits[0].closeLineIdx).filter((l) => !l.startsWith('_GSD_SHIM_NAME=')).join('\n');
}

/** Run a fence in its own shell against this checkout's CLI. */
function runFence(shell, root, script) {
  const args = shell === 'bash' ? ['--noprofile', '--norc', '-c'] : ['-f', '-c'];
  return runHook(args[0], [...args.slice(1), gsdRunPrelude() + script], {
    interpreter: shell, cwd: root, env: isolatedEnv({ home: root }),
  });
}

/** The assignment the fences' guard asks for: this run has no workstream. */
const ROOT_RUN = 'GSD_WS=""\n';

/** bash is required (each describe gates on it); zsh, the macOS default shell, is optional: a row calls `noZsh` first. */
const SHELLS = ['bash', 'zsh'];
const noZsh = (t, shell) => shell === 'zsh' && skipIfNoShell(t, 'zsh');

const posix = (p) => p.split(path.sep).join('/');

describe('#6943: the regression gate covers a prior phase completed without a report', { skip: skipUnless('bash', 'node') }, () => {
  /** `project()` plus an executed phase 2, the one the gate runs for. */
  function twoPhases(t, config, options) {
    const p = project(t, config, options);
    const second = path.join(p.root, '.planning', 'phases', '02-beta');
    fs.mkdirSync(second);
    fs.writeFileSync(path.join(second, '02-01-PLAN.md'), '---\nphase: 02\nplan: 01\n---\n\n# Plan\n');
    fs.writeFileSync(path.join(second, '02-01-SUMMARY.md'), '---\nphase: 02\nplan: 01\n---\n\n# Summary\n');
    return { ...p, second };
  }
  const configure = (root, config) => fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(config));

  /** Phase 2's manifest admits the gate. */
  const admitted = (root) => json(runGsdTools(['init', 'execute-phase', '2'], root), 'init execute-phase')
    .section_manifest.included.includes('regression-gate');

  /** The gate's discovery fence, run for phase 2; it prints what it found after a MARK line. */
  function runDiscovery(shell, root, asReceived = (fence) => fence) {
    const fence = shippedFence(['execute-phase', 'steps', 'regression-gate.md'], 'PRIOR_VERIFICATIONS=')
      .split('\n').map((l) => (l === '$ARGUMENTS' ? '2' : l)).join('\n').replaceAll('{phase_number}', '2');
    return runFence(shell, root, `${asReceived(fence)}\nprintf '%s\\n' MARK "$PRIOR_VERIFICATIONS"`);
  }

  /** What the discovery fence lists, relative to phases/. */
  function discovered(root, shell = 'bash', asReceived = undefined) {
    const res = runDiscovery(shell, root, asReceived);
    assertSeamExit(assert, res, 0, `${shell}: the discovery fence must succeed`);
    const out = splitLines(res.stdout);
    return out.slice(out.indexOf('MARK') + 1).filter(Boolean)
      .map((p) => p.slice(p.lastIndexOf('/phases/') + '/phases/'.length)).sort();
  }

  for (const shell of SHELLS) {
    test(`${shell}: a prior phase that reads skipped is admitted and listed`, (t) => {
      if (noZsh(t, shell)) return;
      const { root, phaseDir } = twoPhases(t, OFF);
      assert.equal(recordGates(root, phaseDir).recorded, true);
      assert.equal(status(root, phaseDir).status, 'skipped');
      assert.equal(admitted(root), true);
      assert.deepEqual(discovered(root, shell), ['01-alpha/GATES.json']);
    });
  }

  for (const shell of SHELLS) {
    test(`${shell}: what phase remove set aside is no prior phase, with a report or with GATES.json`, (t) => {
      if (noZsh(t, shell)) return;
      const { root, phaseDir } = twoPhases(t, OFF);
      assert.equal(recordGates(root, phaseDir).recorded, true);
      const phases = path.dirname(phaseDir);
      const report = path.join(phases, '.removed-03-gamma-0a1b2c3d');
      fs.mkdirSync(report);
      fs.writeFileSync(path.join(report, '03-VERIFICATION.md'), '---\nstatus: passed\n---\n');
      assert.deepEqual(discovered(root, shell), ['01-alpha/GATES.json'], 'control: the phase that stayed is listed');
      fs.renameSync(phaseDir, path.join(phases, '.removing-01-alpha'));
      assert.deepEqual(discovered(root, shell), []);
      assert.equal(admitted(root), false);
    });
  }

  test('the discovery fence survives Git Bash, which reads two backslashes in a command argument as one', (t) => {
    // On Windows the fence reaches bash as an argument, so an expansion that ends in two backslashes and `}` never closes.
    const { root, phaseDir } = twoPhases(t, ON);
    writeReport(phaseDir, 'status: passed');
    assert.deepEqual(discovered(root, 'bash', (fence) => fence.replaceAll('\\\\', '\\')), ['01-alpha/01-alpha-VERIFICATION.md']);
  });

  for (const shell of SHELLS) {
    test(`${shell}: a report lookup that fails stops the discovery fence instead of dropping the phase`, (t) => {
      if (noZsh(t, shell)) return;
      const { root, phaseDir } = twoPhases(t, ON);
      writeReport(phaseDir, 'status: passed');
      const third = path.join(path.dirname(phaseDir), '03-gamma'); // looked up after the failing one, without a failure
      fs.mkdirSync(third);
      const failing = 'gsd_run() { case "$*" in *resolve-file*01-alpha*) return 7 ;; *) gsd_real "$@" ;; esac; }';
      const res = runDiscovery(shell, root, (fence) => `${gsdRunPrelude().replace('gsd_run()', 'gsd_real()')}${failing}\n${fence}`);
      assert.equal(res.outcome, OUTCOME.EXITED);
      assert.notEqual(res.exitCode, 0);
      assert.equal(splitLines(res.stdout).includes('MARK'), false, 'nothing after the lookup runs');
      assert.notEqual(res.stderr, '', 'the reader is told');
      assert.deepEqual(discovered(root, shell, (fence) => `${gsdRunPrelude().replace('gsd_run()', 'gsd_real()')}${failing.replace('return 7', 'gsd_real "$@"')}\n${fence}`),
        ['01-alpha/01-alpha-VERIFICATION.md'], 'control: the same wrapper without the failure');
    });
  }

  for (const shell of SHELLS) {
    test(`${shell}: a phases/ that cannot be listed stops the discovery fence instead of reading as no prior phase`, (t) => {
      if (noZsh(t, shell)) return;
      if (process.platform === 'win32' || process.getuid() === 0) {
        t.skip('needs a directory whose listing its owner is refused');
        return;
      }
      const { root, phaseDir } = twoPhases(t, ON);
      writeReport(phaseDir, 'status: passed');
      const phases = path.dirname(phaseDir);
      // The mode changes after the lookups before the listing, which would stop on it themselves.
      const withMode = (mode) => (fence) => {
        assert.equal(fence.split('\nPRIOR_VERIFICATIONS=').length, 2, 'the listing starts on its own line, once');
        return fence.replace('\nPRIOR_VERIFICATIONS=', `\nchmod ${mode} "$PLANNING_ROOT/phases"\nPRIOR_VERIFICATIONS=`);
      };
      for (const mode of ['300', '600']) { // no read: the pattern matches nothing; no search: no match is a directory
        const res = runDiscovery(shell, root, withMode(mode));
        fs.chmodSync(phases, 0o700); // before the next run and the project's cleanup, which have to list it
        assert.equal(res.outcome, OUTCOME.EXITED, mode);
        assert.notEqual(res.exitCode, 0, mode);
        assert.equal(splitLines(res.stdout).includes('MARK'), false, `${mode}: nothing after the listing runs`);
        assert.notEqual(res.stderr, '', `${mode}: the reader is told`);
      }
      assert.deepEqual(discovered(root, shell, withMode('700')), ['01-alpha/01-alpha-VERIFICATION.md'], 'control: the same fence over a phases/ it can list');
    });
  }

  test('a prior phase directory that cannot be listed stops the discovery fence', (t) => {
    const { root, phaseDir } = twoPhases(t, ON);
    if (process.platform === 'win32' || process.getuid() === 0) {
      t.skip('needs a directory whose listing its owner is refused');
      return;
    }
    fs.chmodSync(phaseDir, 0o300);
    const res = runDiscovery('bash', root);
    fs.chmodSync(phaseDir, 0o700); // before the project's cleanup, which has to list it
    assert.equal(res.outcome, OUTCOME.EXITED);
    assert.notEqual(res.exitCode, 0);
  });

  test('turning the verifier back on keeps the skipped phase in the regression set', (t) => {
    const { root, phaseDir } = twoPhases(t, OFF);
    recordGates(root, phaseDir);
    configure(root, ON);
    assert.equal(status(root, phaseDir).status, 'missing', 'precondition: the phase no longer reads skipped');
    assert.equal(admitted(root), true);
    assert.deepEqual(discovered(root), ['01-alpha/GATES.json']);
  });

  test('a plan added to a skipped phase leaves it in the regression set, as a stale report does', (t) => {
    const { root, phaseDir } = twoPhases(t, OFF);
    recordGates(root, phaseDir);
    fs.writeFileSync(path.join(phaseDir, '01-02-PLAN.md'), '---\nphase: 01\nplan: 02\n---\n\n# Plan\n');
    assert.equal(status(root, phaseDir).status, 'missing', 'precondition: the record no longer matches');
    assert.equal(admitted(root), true);
    assert.deepEqual(discovered(root), ['01-alpha/GATES.json']);
  });

  test('turning the verifier off midway keeps the reported phase and adds the skipped one', (t) => {
    const { root, phaseDir, second } = twoPhases(t, ON);
    writeReport(phaseDir, 'status: passed');
    configure(root, OFF);
    const third = path.join(path.dirname(second), '03-gamma');
    fs.cpSync(second, third, { recursive: true });
    for (const kind of ['PLAN', 'SUMMARY']) fs.renameSync(path.join(third, `02-01-${kind}.md`), path.join(third, `03-01-${kind}.md`));
    assert.equal(recordGates(root, third).recorded, true);
    assert.equal(admitted(root), true);
    assert.deepEqual(discovered(root), ['01-alpha/01-alpha-VERIFICATION.md', '03-gamma/GATES.json']);
  });

  test('control: no prior phase went through the gates, so the gate is neither admitted nor given a phase', (t) => {
    // Unexecuted, executed with the gates not recorded, and only the current phase recorded.
    for (const executed of [false, true]) {
      const { root, second } = twoPhases(t, OFF, { executed });
      assert.equal(recordGates(root, second).recorded, true);
      assert.equal(admitted(root), false, `executed: ${executed}`);
      assert.deepEqual(discovered(root), [], `executed: ${executed}`);
    }
  });

  for (const [label, evidence] of [
    ['a nested GATES.json', { 'archive/GATES.json': '{}\n' }],
    ['a nested report', { 'archive/01-VERIFICATION.md': '---\nstatus: passed\n---\n' }],
    ['another phase\'s stray report', { '07-VERIFICATION.md': '---\nstatus: passed\n---\n' }],
  ]) {
    test(`init and the step agree that ${label} is no evidence for the phase`, (t) => {
      const { root, phaseDir } = twoPhases(t, ON);
      for (const [rel, content] of Object.entries(evidence)) {
        fs.mkdirSync(path.dirname(path.join(phaseDir, rel)), { recursive: true });
        fs.writeFileSync(path.join(phaseDir, rel), content);
      }
      assert.equal(admitted(root), false);
      assert.deepEqual(discovered(root), []);
      // Beside the phase's own report, the step lists that report alone.
      writeReport(phaseDir, 'status: passed');
      assert.equal(admitted(root), true);
      assert.deepEqual(discovered(root), ['01-alpha/01-alpha-VERIFICATION.md']);
    });
  }

  test('init and the step agree on a phase that holds both a report and a gates record', (t) => {
    const { root, phaseDir } = twoPhases(t, OFF);
    assert.equal(recordGates(root, phaseDir).recorded, true);
    writeReport(phaseDir, 'status: passed');
    assert.equal(admitted(root), true);
    assert.deepEqual(discovered(root), ['01-alpha/01-alpha-VERIFICATION.md', '01-alpha/GATES.json']);
  });

  test('init and the step agree on a bare VERIFICATION.md and on a phase directory behind a symlink', (t) => {
    const bare = twoPhases(t, ON);
    fs.writeFileSync(path.join(bare.phaseDir, 'VERIFICATION.md'), '---\nstatus: passed\n---\n');
    assert.equal(admitted(bare.root), true);
    assert.deepEqual(discovered(bare.root), ['01-alpha/VERIFICATION.md']);

    const { root, phaseDir } = twoPhases(t, ON);
    writeReport(phaseDir, 'status: passed');
    const store = path.join(root, 'store');
    fs.renameSync(phaseDir, store);
    if (!linked(t, store, phaseDir, 'dir')) return;
    assert.equal(admitted(root), true);
    assert.deepEqual(discovered(root), ['01-alpha/01-alpha-VERIFICATION.md']);
  });
});

describe('#6943: the phase evidence is committed whichever file the phase has', { skip: skipUnless('bash', 'node', 'git') }, () => {
  /** A git project with an executed phase 1, everything but the evidence committed. */
  function repository(t, config, { report = false, gates = false } = {}) {
    const root = createTempGitProject('gsd-6943-commit-');
    t.after(() => cleanup(root));
    const planning = path.join(root, '.planning');
    const phaseDir = path.join(planning, 'phases', '01-alpha');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify(config));
    for (const name of ['ROADMAP.md', 'STATE.md', 'REQUIREMENTS.md']) fs.writeFileSync(path.join(planning, name), '# before\n');
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '# Summary\n');
    gitOrThrow(['add', '-A'], { cwd: root });
    gitOrThrow(['commit', '-qm', 'executed'], { cwd: root });
    if (gates) assert.equal(recordGates(root, phaseDir).recorded, true);
    if (report) writeReport(phaseDir, 'status: passed');
    return { root, planning, phaseDir };
  }
  const committed = (root) => splitLines(gitOrThrow(['show', '--name-only', '--format=', 'HEAD'], { cwd: root })).filter(Boolean).sort();
  const dirty = (root) => splitLines(gitOrThrow(['status', '--porcelain', '-uall'], { cwd: root })).filter(Boolean);

  for (const shell of SHELLS) {
    for (const [label, config, files, evidence] of [
      ['a skipped phase (GATES.json, no report)', OFF, { gates: true }, ['GATES.json']],
      ['a verified phase (a report, no GATES.json)', ON, { report: true }, ['01-alpha-VERIFICATION.md']],
      ['neither file', ON, {}, []],
    ]) {
      test(`${shell}: the completion commit carries ${label} and skips nothing`, (t) => {
        if (noZsh(t, shell)) return;
        const { root, planning, phaseDir } = repository(t, config, files);
        const tracking = ['ROADMAP.md', 'STATE.md', 'REQUIREMENTS.md'];
        for (const name of tracking) fs.writeFileSync(path.join(planning, name), '# after\n');
        fs.writeFileSync(path.join(phaseDir, 'GATES-notes.json'), '{}\n');
        const fence = shippedFence(['execute-phase.md'], 'complete phase execution')
          .replaceAll('{X}', '1').replaceAll('{phase_dir}', posix(phaseDir))
          .replaceAll('{roadmap_path}', posix(path.join(planning, 'ROADMAP.md')))
          .replaceAll('{state_path}', posix(path.join(planning, 'STATE.md')))
          .replaceAll('{requirements_path}', posix(path.join(planning, 'REQUIREMENTS.md')));
        const res = runFence(shell, root, ROOT_RUN + fence);
        assertSeamExit(assert, res, 0, `${shell}: the commit fence must run`);
        const result = JSON.parse(res.stdout);
        assert.equal(result.committed, true);
        assert.equal(result.skipped_files, undefined, 'a file the phase never has is not reported as missing');
        assert.deepEqual(committed(root), [
          ...tracking.map((name) => `.planning/${name}`), ...evidence.map((name) => `.planning/phases/01-alpha/${name}`),
        ].sort());
        assert.deepEqual(dirty(root), ['?? .planning/phases/01-alpha/GATES-notes.json'], 'a file that only resembles the record stays out');
      });
    }

    test(`${shell}: the shared verify step commits the record it writes, so verify-work leaves none behind`, (t) => {
      if (noZsh(t, shell)) return;
      const { root, phaseDir } = repository(t, OFF);
      const fence = shippedFence(['execute-phase', 'steps', 'verify-phase-goal.md'], 'verification.record-gates');
      const vars = `${ROOT_RUN}PHASE_DIR='${posix(phaseDir)}'; PHASE_NUMBER=01\n`;
      const res = runFence(shell, root, vars + fence);
      assertSeamExit(assert, res, 0, `${shell}: the record fence must run`);
      assert.deepEqual(committed(root), ['.planning/phases/01-alpha/GATES.json']);
      assert.deepEqual(dirty(root), []);
      const head = gitOrThrow(['rev-parse', 'HEAD'], { cwd: root });
      assertSeamExit(assert, runFence(shell, root, vars + fence), 0, 'a re-run with nothing new to commit is not a failure');
      assert.equal(gitOrThrow(['rev-parse', 'HEAD'], { cwd: root }), head);
    });
  }

  test('the shared verify step commits nothing when no gates were recorded', (t) => {
    const { root, phaseDir } = repository(t, OFF);
    fs.unlinkSync(path.join(phaseDir, '01-01-SUMMARY.md'));
    const head = gitOrThrow(['rev-parse', 'HEAD'], { cwd: root });
    const res = runFence('bash', root, `${ROOT_RUN}PHASE_DIR='${posix(phaseDir)}'; PHASE_NUMBER=01\n${shippedFence(['execute-phase', 'steps', 'verify-phase-goal.md'], 'verification.record-gates')}`);
    assertSeamExit(assert, res, 0, 'an unrecorded phase does not fail the fence');
    assert.equal(gitOrThrow(['rev-parse', 'HEAD'], { cwd: root }), head);
  });
});

describe('#6943: the consumer workflows carry the owner\'s answer', () => {
  // allow-test-rule: source-text-is-the-product (#6943) — these decisions live in the workflow prose an orchestrator
  // follows; no runtime surface executes them.
  const workflow = (...rel) => fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', ...rel), 'utf8').replace(/\r\n/g, '\n');

  const COMPLETION_TOOLS = skipUnless('bash', 'jq', 'node');
  for (const shell of SHELLS) {
    test(`${shell}: verify-work's completion block, run in its own shell, has the owner's next action to show`, { skip: COMPLETION_TOOLS }, (t) => {
      if (noZsh(t, shell)) return;
      const { root, phaseDir } = project(t, OFF);
      fs.writeFileSync(path.join(phaseDir, '01-UAT.md'), PASSING_UAT);
      writeReport(phaseDir, 'status: passed');
      fs.utimesSync(path.join(phaseDir, '01-01-SUMMARY.md'), LATER_TIME, LATER_TIME);
      const owner = status(root, phaseDir);
      assert.deepEqual([owner.status, owner.next_command], ['stale', ''], 'precondition: only next_action holds the remedy');
      const fence = shippedFence(['verify-work.md'], 'PHASE_COMPLETE=$(gsd_run phase uat-passed').replaceAll('{phase}', '1');
      const res = runFence(shell, root, `${ROOT_RUN}${fence}\nprintf '%s\\n' MARK "$PHASE_COMPLETE_PASSED" "$NEXT_ACTION" "$NEXT_COMMAND"`);
      assertSeamExit(assert, res, 0, `${shell}: the completion fence must run`);
      const out = splitLines(res.stdout);
      assert.deepEqual(out.slice(out.indexOf('MARK') + 1, out.indexOf('MARK') + 4), ['false', owner.next_action, '']);
    });
  }

  test('verify-work prints the owner\'s next action under the blockers when completion is blocked', () => {
    const text = workflow('verify-work.md');
    const blockers = text.indexOf('{PHASE_COMPLETE_BLOCKERS}');
    assert.notEqual(blockers, -1, 'the blocked report lists the blockers');
    const shown = text.indexOf('$NEXT_ACTION', blockers);
    assert.ok(shown !== -1 && shown < text.indexOf('**Auto-transition: mark phase complete', blockers), 'the blocked report prints it');
  });

  test('the manager\'s milestone banner names the phases that read skipped and calls nothing verified', () => {
    const text = workflow('manager.md');
    const section = text.slice(text.indexOf('If `all_complete` is true:'), text.indexOf('**Text mode (`workflow.text_mode: true`', text.indexOf('If `all_complete` is true:')));
    const banner = section.split('```')[1];
    assert.ok(banner.includes('MILESTONE COMPLETE') && !banner.includes('verified'), banner);
    const rule = section.split('\n').find((line) => line.includes('`verification_status`') && line.includes('`skipped`'));
    assert.ok(rule && rule.includes('Verification skipped (workflow.verifier: false)'), section);
  });

  test('the manager shows the next action of a verify action that has no command', () => {
    const rule = workflow('manager.md').split('\n').find((line) => line.startsWith('- If `command` is missing or unrecognized'));
    assert.ok(rule && rule.includes('`next_action`'), rule);
  });

  test('autonomous gap closure shows the owner\'s next action when gaps persist', () => {
    const rule = workflow('autonomous', 'steps', 'gap-closure.md').split('\n').find((line) => line.includes('Gaps persist after closure attempt.'));
    assert.ok(rule && rule.includes('`next_action`') && rule.includes('--pick next_action'), rule);
  });

  test('audit-milestone never calls a requirement of a skipped phase orphaned: matrix 5d decides both SUMMARY cases', () => {
    const rule = workflow('audit-milestone.md').split('\n').find((line) => line.startsWith('**Orphan detection:**'));
    assert.ok(rule, 'the orphan rule must exist');
    const exemption = rule.split(/(?<=\.)\s+/).find((sentence) => sentence.includes('`skipped`'));
    assert.ok(exemption, 'the rule must exempt a skipped phase');
    assert.doesNotMatch(exemption, /SUMMARY/, 'an unlisted requirement of a skipped phase is partial (5d), not orphaned');
  });

  test('ship never reports a skipped phase as verified: each place that does names the skipped wording', () => {
    const text = workflow('ship.md');
    const between = (from, to) => {
      const open = text.indexOf(from);
      const close = text.indexOf(to, open);
      assert.ok(open !== -1 && close !== -1, `ship.md must hold ${from}`);
      return text.slice(open, close);
    };
    for (const section of [
      between('**2. Summary section:**', '**3. Changes section:**'),
      between('**5. Testing section:**', '**6. Decisions section:**'),
      between('<step name="report">', '</step>'),
    ]) {
      assert.ok(section.includes('skipped (workflow.verifier: false)'), section);
    }
    assert.ok(between('**5. Testing section:**', '**6. Decisions section:**').includes('- [ ] Automated verification: skipped'), 'unticked');
    const rule = between('1. **Verification passed?**', '1a. **').split('\n').find((line) => line.includes('Only `passed` or `skipped` may ship'));
    assert.match(rule, /On `skipped` [^.]*use the `skipped` wording/, 'the preflight says which wording a skipped phase gets');
  });

  test('forensics exempts a phase that reads skipped from the missing-report anomaly', () => {
    const line = workflow('forensics.md').split('\n').find((l) => l.startsWith('- VERIFICATION.md missing'));
    assert.ok(line && line.includes('verification.status') && line.includes('`skipped`'), line);
  });

  test('the regression gate takes a reportless phase\'s test files from its summaries', () => {
    const text = workflow('execute-phase', 'steps', 'regression-gate.md');
    const step2 = text.slice(text.indexOf('**Step 2:'), text.indexOf('**Step 3:'));
    const rule = step2.split('\n\n').find((p) => p.includes('GATES.json'));
    assert.ok(rule && rule.includes('SUMMARY.md') && rule.includes('`key-files.created`'), rule);
  });

  // autonomous.md's two filters are pinned by the autonomous-converge text contract.
  test('complete-milestone reads completion from phase_complete, never from a status list', () => {
    const readiness = workflow('complete-milestone.md').split('\n').find((line) => line.includes('.phase_complete == true'));
    assert.equal(readiness.trim(), '| .phase_complete == true');
  });

  test('the closed-phase gate never says a closed phase passed verification', () => {
    const gate = workflow('plan-phase', 'steps', 'closed-phase-gate.md');
    const messages = [...gate.matchAll(/cat <<EOF >&2\n([\s\S]*?)\nEOF\n/g)];
    assert.equal(messages.length, 2);
    for (const [, message] of messages) {
      assert.doesNotMatch(message, /passed/, 'a skipped phase is closed too');
    }
    // A skipped phase has no report to point at, so the line that fills the placeholders names its directory.
    const fill = gate.split('\n').find((line) => line.includes('{…}'));
    assert.ok(fill && fill.includes('`verification_path`') && fill.includes('`phase_dir`'), fill);
  });
});
