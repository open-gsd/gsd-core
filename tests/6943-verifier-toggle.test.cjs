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
    const past = new Date(Date.now() - 120000);
    fs.utimesSync(summary, past, past);
  }
  return { root, phaseDir };
}

function writeReport(phaseDir, frontmatter) {
  const file = path.join(phaseDir, '01-alpha-VERIFICATION.md');
  fs.writeFileSync(file, `---\n${frontmatter}\n---\n\n# Verification\n`);
  const recent = new Date(Date.now() - 60000);
  fs.utimesSync(file, recent, recent);
}

function json(result, label) {
  assert.ok(result.success, `${label} should run: ${result.error}`);
  return JSON.parse(result.output);
}

const status = (root, phaseDir) => json(runGsdTools(['verification', 'status', phaseDir], root), 'verification status');
const OFF = { workflow: { verifier: false } };
const ON = { workflow: { verifier: true } };

describe('#6943: the owner reads skipped only for an explicit workflow.verifier: false', () => {
  test('toggle false, every plan summarized, no report: skipped, with no command to run', (t) => {
    const { root, phaseDir } = project(t, OFF);
    const r = status(root, phaseDir);
    assert.equal(r.status, 'skipped');
    assert.equal(r.next_command, '');
    assert.match(r.next_action, /workflow\.verifier/);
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

  test('init execute-phase reports verifier_enabled false for the explicit toggle', (t) => {
    const { root } = project(t, OFF);
    assert.equal(json(runGsdTools(['init', 'execute-phase', '1'], root), 'init execute-phase').verifier_enabled, false);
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

  test('no agent may write skipped: a report claiming it is refused as out of the closed set', (t) => {
    const { root, phaseDir } = project(t, OFF);
    writeReport(phaseDir, 'status: skipped');
    const r = runGsdTools(['verification', 'status', phaseDir], root);
    assert.equal(r.success, false, 'a report carrying status: skipped must be refused');
    assert.match(r.error, /status/);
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

  test('verification all-summarized does not resume at the gates for a skipped phase', (t) => {
    const { root, phaseDir } = project(t, OFF);
    const planIndex = JSON.stringify({ phase: '01', plans: [{ id: '01-01', has_summary: true }] });
    const run = (marked) => json(runGsdTools(['verification', 'all-summarized', phaseDir, '--plan-index', planIndex, '--phase-marked', marked], root), 'all-summarized').decision;
    assert.equal(run('false'), 'update-roadmap');
    assert.equal(run('true'), 'exit-unchanged');
  });

  test('phase complete accepts a skipped phase and marks it complete', (t) => {
    const { root } = project(t, OFF);
    json(runGsdTools(['phase', 'complete', '1'], root), 'phase complete');
    assert.match(fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md'), 'utf8'), /- \[x\] \*\*Phase 1: Alpha\*\*/);
  });

  test('phase complete still refuses a missing verdict with the verifier on', (t) => {
    const { root } = project(t, ON);
    const r = runGsdTools(['--json-errors', 'phase', 'complete', '1'], root);
    assert.equal(r.success, false);
    assert.match(r.error, /phase_verification_incomplete/);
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
