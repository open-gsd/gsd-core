'use strict';

/**
 * #6943: `workflow.verifier: false` turns the post-execution verifier off.
 *
 * The verification owner reads a reader-side `skipped` for an executed phase with no
 * report when the toggle is explicitly `false`; `skipped` completes the phase for the
 * consumers ADR-3180 Amendment 11 rules on. A null `workflow` section is not that
 * choice. The workflow text cases pin the dispatch step, whose prose is the product.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');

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

function json(result, label) {
  assert.ok(result.success, `${label} should run: ${result.error}`);
  return JSON.parse(result.output);
}

const status = (root, phaseDir) => json(runGsdTools(['verification', 'status', phaseDir], root), 'verification status');
const analyze = (root) => json(runGsdTools(['roadmap', 'analyze'], root), 'roadmap analyze');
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
const OFF = { workflow: { verifier: false } };
const ON = { workflow: { verifier: true } };

describe('#6943: the owner reads skipped only for an explicit workflow.verifier: false', () => {
  test('toggle false, every plan summarized, no report: skipped, with no command to run', (t) => {
    const { root, phaseDir } = project(t, OFF);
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
      assert.equal(json(runGsdTools(['verification', 'status', phaseDir], root, env), 'verification status').status, expected, label);
      assert.equal(json(runGsdTools(['init', 'execute-phase', '1'], root, env), 'init execute-phase').verifier_enabled, expected !== 'skipped', label);
    }
  });

  test('an unexecuted phase is not skipped, even with the toggle off', (t) => {
    const { root, phaseDir } = project(t, OFF, { executed: false });
    assert.equal(status(root, phaseDir).status, 'missing');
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

  test('a quick task directory is not a phase: it reads missing with the toggle off', (t) => {
    const { root } = project(t, OFF);
    const quickDir = path.join(root, '.planning', 'quick', '260101-abc-fix-thing');
    fs.mkdirSync(quickDir, { recursive: true });
    fs.writeFileSync(path.join(quickDir, '260101-abc-PLAN.md'), '---\nquick_id: 260101-abc\n---\n\n# Plan\n');
    fs.writeFileSync(path.join(quickDir, '260101-abc-SUMMARY.md'), '---\nquick_id: 260101-abc\n---\n\n# Summary\n');
    assert.equal(status(root, quickDir).status, 'missing');
  });

  test('no agent may write skipped: a report claiming it is refused as out of the closed set', (t) => {
    const { root, phaseDir } = project(t, OFF);
    writeReport(phaseDir, 'status: skipped');
    const r = runGsdTools(['--json-errors', 'verification', 'status', phaseDir], root);
    assert.equal(r.success, false, 'a report carrying status: skipped must be refused');
    assert.equal(JSON.parse(r.error).reason, 'verification_status_invalid');
  });
});

describe('#6943: completion consumers accept skipped (ADR-3180 Amendment 11)', () => {
  test('roadmap analyze and init manager report the skipped phase complete, never passed', (t) => {
    const { root } = project(t, OFF);
    const roadmap = json(runGsdTools(['roadmap', 'analyze'], root), 'roadmap analyze');
    const phase = roadmap.phases.find((p) => String(p.number) === '1');
    assert.equal(phase.disk_status, 'complete');

    const manager = json(runGsdTools(['init', 'manager'], root), 'init manager');
    const row = manager.phases.find((p) => String(p.number) === '1');
    assert.equal(row.verification_status, 'skipped');
    assert.equal(row.phase_complete, true);
    assert.equal(row.verification_passed, false);
  });

  test('the same phase with the verifier on stays incomplete', (t) => {
    const { root } = project(t, ON);
    const roadmap = json(runGsdTools(['roadmap', 'analyze'], root), 'roadmap analyze');
    assert.notEqual(roadmap.phases.find((p) => String(p.number) === '1').disk_status, 'complete');
  });

  test('verification all-summarized resumes an unmarked skipped phase at the gates, which a skipped status does not prove ran', (t) => {
    const { root, phaseDir } = project(t, OFF);
    const planIndex = JSON.stringify({ phase: '01', plans: [{ id: '01-01', has_summary: true }] });
    const run = (marked) => json(runGsdTools(['verification', 'all-summarized', phaseDir, '--plan-index', planIndex, '--phase-marked', marked], root), 'all-summarized').decision;
    assert.equal(run('false'), 'resume-at-gates');
    assert.equal(run('true'), 'exit-unchanged');
  });

  test('roadmap update-plan-progress never ticks a skipped phase: only phase complete, after the gates, marks it', (t) => {
    const { root } = project(t, OFF);
    const progress = json(runGsdTools(['roadmap', 'update-plan-progress', '1'], root), 'update-plan-progress');
    assert.equal(progress.complete, false);
    assert.equal(phase1(root).marked, false);
  });

  test('roadmap update-plan-progress leaves a skipped phase that phase complete marked complete', (t) => {
    const { root } = project(t, OFF);
    const roadmapPath = path.join(root, '.planning', 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, ROADMAP.replace('## Phase Details', `${PROGRESS_TABLE}\n## Phase Details`));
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

  test('another phase\'s refused report neither blocks nor unmarks a marked skipped phase', (t) => {
    const { root } = project(t, OFF);
    fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), ROADMAP
      .replace('- [ ] **Phase 1: Alpha** - first phase', '- [x] **Phase 1: Alpha** - first phase\n- [ ] **Phase 2: Beta** - second phase')
      .concat('\n### Phase 2: Beta\n**Goal:** Ship beta\n**Plans:** 1 plans\n'));
    const beta = path.join(root, '.planning', 'phases', '02-beta');
    fs.mkdirSync(beta, { recursive: true });
    fs.writeFileSync(path.join(beta, '02-01-PLAN.md'), '---\nphase: 02\nplan: 01\n---\n\n# Plan\n');
    fs.writeFileSync(path.join(beta, '02-01-SUMMARY.md'), '---\nphase: 02\nplan: 01\n---\n\n# Summary\n');
    fs.writeFileSync(path.join(beta, '02-beta-VERIFICATION.md'), '---\nstatus: bogus\n---\n\n# Verification\n');
    const refused = runGsdTools(['--json-errors', 'roadmap', 'analyze'], root);
    assert.equal(refused.success, false, 'precondition: phase 2\'s report is outside the closed set');
    assert.equal(JSON.parse(refused.error).reason, 'verification_status_invalid');
    const progress = json(runGsdTools(['roadmap', 'update-plan-progress', '1'], root), 'update-plan-progress');
    assert.equal(progress.complete, true);
  });

  test('roadmap update-plan-progress reads the checkbox roadmap analyze reports: the first bullet for the phase', (t) => {
    const { root } = project(t, OFF);
    fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'),
      ROADMAP.replace('- [ ] **Phase 1: Alpha** - first phase', '- [x] **Phase 1: Alpha** - first phase\n- [ ] **Phase 1: Alpha** - a duplicate bullet'));
    assert.equal(phase1(root).marked, true, 'precondition: roadmap analyze reads the first bullet');
    const progress = json(runGsdTools(['roadmap', 'update-plan-progress', '1'], root), 'update-plan-progress');
    assert.equal(progress.complete, true);
  });

  test('a roadmap with no checklist bullet never marks a skipped phase: update-plan-progress reverts the row phase complete stamped', (t) => {
    const { root } = project(t, OFF);
    fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), [
      '# Roadmap', '', PROGRESS_TABLE,
      '## Phase Details', '',
      '### Phase 1: Alpha',
      '**Goal:** Ship alpha',
      '**Plans:** 1 plans', '',
    ].join('\n'));
    json(runGsdTools(['phase', 'complete', '1'], root), 'phase complete');
    assert.deepEqual(phase1(root), { marked: false, record: true }, 'precondition: phase complete stamped the row; there is no checkbox to tick');
    const progress = json(runGsdTools(['roadmap', 'update-plan-progress', '1'], root), 'update-plan-progress');
    assert.equal(progress.complete, false);
    assert.deepEqual(phase1(root), { marked: false, record: false }, 'unmarked, so execute-phase reruns the gates and phase complete');
  });

  test('a phase roadmap analyze does not list is never marked: update-plan-progress reverts the row phase complete stamped', (t) => {
    const { root } = project(t, OFF);
    fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), [
      '# Roadmap', '',
      '## Phases', '',
      '- [ ] **Phase 1: Alpha** - first phase', '',
      PROGRESS_TABLE,
    ].join('\n'));
    const record = () => analyze(root).roadmap_record['1'];
    json(runGsdTools(['phase', 'complete', '1'], root), 'phase complete');
    assert.equal(record(), true, 'precondition: phase complete stamped the row');
    assert.deepEqual(analyze(root).phases, [], 'precondition: with no phase section, roadmap analyze lists no phase');
    const progress = json(runGsdTools(['roadmap', 'update-plan-progress', '1'], root), 'update-plan-progress');
    assert.equal(progress.complete, false);
    assert.equal(record(), false, 'unmarked, so execute-phase reruns the gates and phase complete');
  });

  test('phase complete accepts a skipped phase and marks it complete', (t) => {
    const { root } = project(t, OFF);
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

  test('the four gates before the verifier never read the toggle', () => {
    for (const name of ['verify_post_security_gate', 'code_review_gate', 'close_parent_artifacts_dispatch', 'regression_gate_dispatch']) {
      const gate = step(name);
      assert.ok(text.indexOf(`<step name="${name}"`) < text.indexOf('<step name="verifier_dispatch"'), `${name} runs before the verifier`);
      assert.doesNotMatch(gate, /verifier_enabled|workflow\.verifier/, `${name} must run whatever the toggle says`);
    }
  });
});
