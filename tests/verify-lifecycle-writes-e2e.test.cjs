/**
 * tests/verify-lifecycle-writes-e2e.test.cjs — #5105 test matrix rows
 * T15, T15c (CONTROL), T16.
 *
 * Builds a phase whose v3 VERIFICATION.md is produced by the real
 * `verification.fingerprint` command, with UAT/SECURITY/VALIDATION declared
 * as covered — mirroring tests/verification-status.test.cjs's "fingerprint
 * input set is closed and idempotent" fixture pattern.
 *
 * T15 (fail-first): the fixed post-fingerprint verbs (render-hooks
 * --after-fingerprint, uat.complete-session, verification.append-audit) must
 * leave the report FRESH (`passed`) on an unchanged re-run — this needs R1-R3
 * (40-design.md §R), so it fails until they land.
 *
 * T15c is the CONTROL for T15: it runs TODAY's pre-fix behavior (a raw dated
 * audit-block append + a raw UAT `updated:` rewrite) against the identical
 * fixture and asserts the report goes STALE — proving the fixture is capable
 * of detecting the defect the fix removes. This control does not require
 * any of R1-R3 and should pass unmodified before and after the fix.
 *
 * T16: a GENUINE change (a changed audit count, or a UAT row flip) must still
 * publish and stale the report — invariant 5 (never launder a real change).
 *
 * Design: .gsd/phase/fix-5105-verify-lifecycle-writes/40-design.md §R.
 * Matrix: .gsd/phase/fix-5105-verify-lifecycle-writes/50-test-matrix.md T15/T15c/T16.
 */

'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempGitProject, cleanup } = require('./helpers.cjs');
const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { start: startRun } = require('./helpers/execute-run.cjs');

function auditBlock(heading, date, rows) {
  const lines = [`## ${heading} ${date}`, '', '| Metric | Count |', '|---|---|'];
  for (const [k, v] of Object.entries(rows)) lines.push(`| ${k} | ${v} |`);
  return lines.join('\n') + '\n';
}

function uatContent({ updated = '2026-01-01T00:00:00Z', row2Result = 'pass' } = {}) {
  return [
    '---',
    'status: complete',
    'phase: 01-foo',
    'started: 2026-01-01T00:00:00Z',
    `updated: ${updated}`,
    '---',
    '',
    '## Current Test',
    '',
    '[testing complete]',
    '',
    '## Tests',
    '',
    '### 1. Login Form',
    'expected: Form displays correctly',
    'result: pass',
    '',
    '### 2. Submit Button',
    'expected: Submitting shows loading state',
    `result: ${row2Result}`,
    '',
  ].join('\n');
}

function securityContent(rows, date = '2026-01-01') {
  return '---\nstatus: draft\nthreats_open: 0\n---\n\n# Security\n\n' + auditBlock('Security Audit', date, rows);
}

function validationContent(rows, date = '2026-01-01') {
  return '---\nstatus: validated\nnyquist_compliant: true\n---\n\n# Validation\n\n' + auditBlock('Validation Audit', date, rows);
}

// Build a phase directory with UAT/SECURITY/VALIDATION, fingerprint it via the
// real `verification.fingerprint` command declaring all three, and write the
// v3 report. Returns { projectDir, phaseDir, uatPath, securityPath, validationPath }.
// #5118: `withImpl` also declares a covered implementation file (`src/impl.ts`)
// so a covered-source drift can stale the report, and `declared` is returned so
// the stale route's regeneration re-fingerprints the same set.
function buildFingerprintedPhase(t, { withImpl = false } = {}) {
  const projectDir = createTempGitProject();
  t.after(() => cleanup(projectDir));
  const phaseDir = path.join(projectDir, '.planning', 'phases', '01-foo');
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# Plan\n');
  fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '# Summary\n');
  const uatPath = path.join(phaseDir, '01-UAT.md');
  const securityPath = path.join(phaseDir, '01-SECURITY.md');
  const validationPath = path.join(phaseDir, '01-VALIDATION.md');
  fs.writeFileSync(uatPath, uatContent());
  fs.writeFileSync(securityPath, securityContent({ 'Threats found': 1, Closed: 1, Open: 0 }));
  fs.writeFileSync(validationPath, validationContent({ Gaps: 0, Resolved: 0, Escalated: 0 }));

  const declared = [
    '.planning/phases/01-foo/01-01-PLAN.md',
    '.planning/phases/01-foo/01-01-SUMMARY.md',
    '.planning/phases/01-foo/01-UAT.md',
    '.planning/phases/01-foo/01-SECURITY.md',
    '.planning/phases/01-foo/01-VALIDATION.md',
  ];
  if (withImpl) {
    fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, 'src', 'impl.ts'), 'export const x = 1;\n');
    declared.push('src/impl.ts');
  }
  const fp = runGsdTools(['verification', 'fingerprint', phaseDir, ...declared], projectDir);
  assert.ok(fp.success, `fingerprint must succeed: ${fp.error}`);
  const parsed = JSON.parse(fp.output);
  fs.writeFileSync(
    path.join(phaseDir, '01-VERIFICATION.md'),
    `---\nstatus: passed\ncovered_files:\n${parsed.covered_files.map((f) => `  - ${f}`).join('\n')}\ncovered_digest: "${parsed.covered_digest}"\n---\n`,
  );

  const { execFileSync } = require('child_process');
  execFileSync('git', ['add', '-A'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });
  execFileSync('git', ['commit', '-q', '-m', 'seed fingerprinted phase'], { cwd: projectDir, timeout: GIT_TIMEOUT_MS });

  return { projectDir, phaseDir, uatPath, securityPath, validationPath, covered_digest: parsed.covered_digest, declared };
}

function statusOf(projectDir, phaseDir) {
  const res = runGsdTools(['verification', 'status', phaseDir, '--pick', 'status'], projectDir);
  assert.ok(res.success, `verification status must run: ${res.error}`);
  return res.output;
}

describe('T15: fixed post-fingerprint verbs leave an unchanged report fresh (#4887/#4981, fail-first)', () => {
  test('render-hooks --after-fingerprint (no covered step dispatched) + uat.complete-session no-op + append-audit no-op → status stays passed', (t) => {
    const { projectDir, phaseDir, covered_digest: before } = buildFingerprintedPhase(t);
    assert.strictEqual(statusOf(projectDir, phaseDir), 'passed', 'sanity: freshly fingerprinted phase is passed');

    // 1. render-hooks with the gating flag — the design says no covered step
    // should even be dispatched, since SECURITY/VALIDATION/UI-REVIEW already
    // exist. We assert this by checking skippedHooks names them.
    const { runNode } = require('./helpers/process-seam.cjs');
    const ROOT = path.resolve(__dirname, '..');
    const GSD_TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');
    const hooksResult = runNode(
      [GSD_TOOLS, 'loop', 'render-hooks', 'verify:post', '--cwd', projectDir, '--raw', '--after-fingerprint', phaseDir],
      { cwd: ROOT },
    );
    assert.strictEqual(hooksResult.exitCode, 0, `render-hooks must succeed: ${hooksResult.stderr}`);
    const envelope = JSON.parse(hooksResult.stdout.trim());
    const securitySkip = envelope.skippedHooks && envelope.skippedHooks.find((s) => s.capId === 'security');
    assert.ok(securitySkip, 'SECURITY.md already exists — the security step must be skipped, not dispatched');

    // 2. uat.complete-session on the already-complete UAT: no-op.
    const uatResult = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(uatResult.success, `uat.complete-session must succeed: ${uatResult.error}`);
    assert.strictEqual(JSON.parse(uatResult.output).changed, false);

    // 3. append-audit with the SAME counts already on record: no-op.
    const auditResult = runGsdTools(
      [
        'query', 'verification.append-audit', '.planning/phases/01-foo/01-SECURITY.md',
        '--heading', 'Security Audit',
        '--rows', JSON.stringify({ 'Threats found': 1, Closed: 1, Open: 0 }),
        '--date', '2026-01-02',
      ],
      projectDir,
    );
    assert.ok(auditResult.success, `append-audit must succeed: ${auditResult.error}`);
    assert.strictEqual(JSON.parse(auditResult.output).appended, false);

    // The report must still be fresh, and the digest must be byte-identical
    // (never restamped — invariant 5).
    assert.strictEqual(statusOf(projectDir, phaseDir), 'passed', 'an unchanged post-fingerprint re-run must leave the report fresh');
    const finalFp = runGsdTools(
      ['verification', 'fingerprint', phaseDir,
        '.planning/phases/01-foo/01-01-PLAN.md', '.planning/phases/01-foo/01-01-SUMMARY.md',
        '.planning/phases/01-foo/01-UAT.md', '.planning/phases/01-foo/01-SECURITY.md', '.planning/phases/01-foo/01-VALIDATION.md'],
      projectDir,
    );
    assert.ok(finalFp.success);
    assert.strictEqual(JSON.parse(finalFp.output).covered_digest, before, 'the digest must never be restamped by a publish verb');
  });
});

describe('T15c: CONTROL — the pre-fix sequence stales the identical fixture (proves the fixture can detect the defect)', () => {
  test('raw dated audit append + raw UAT `updated:` rewrite → status reads stale', (t) => {
    const { projectDir, phaseDir, uatPath, securityPath } = buildFingerprintedPhase(t);
    assert.strictEqual(statusOf(projectDir, phaseDir), 'passed', 'sanity: freshly fingerprinted phase is passed');

    // Pre-fix secure-phase behavior: append an audit row unconditionally,
    // identical counts, just a new date — bytes of the covered file change.
    fs.appendFileSync(securityPath, '\n' + auditBlock('Security Audit', '2026-01-02', { 'Threats found': 1, Closed: 1, Open: 0 }));

    // Pre-fix verify-work complete_session behavior: rewrite `updated:` even
    // though nothing material changed.
    const uat = fs.readFileSync(uatPath, 'utf-8');
    fs.writeFileSync(uatPath, uat.replace(/updated: .*/, 'updated: 2026-03-03T00:00:00Z'));

    assert.strictEqual(
      statusOf(projectDir, phaseDir), 'stale',
      'raw unconditional writes to covered files must stale the report — this is the defect #5105 fixes',
    );
  });
});

describe('T16: a genuine change still publishes and stales the report (invariant 5, digest untouched)', () => {
  test('append-audit with a changed count → status reads stale; digest bytes identical before/after', (t) => {
    const { projectDir, phaseDir, securityPath, covered_digest: before } = buildFingerprintedPhase(t);
    assert.strictEqual(statusOf(projectDir, phaseDir), 'passed');

    const auditResult = runGsdTools(
      [
        'query', 'verification.append-audit', '.planning/phases/01-foo/01-SECURITY.md',
        '--heading', 'Security Audit',
        '--rows', JSON.stringify({ 'Threats found': 2, Closed: 1, Open: 1 }),
        '--date', '2026-01-02',
      ],
      projectDir,
    );
    assert.ok(auditResult.success, `append-audit must succeed: ${auditResult.error}`);
    assert.strictEqual(JSON.parse(auditResult.output).appended, true, 'a genuinely changed count must append');
    assert.match(fs.readFileSync(securityPath, 'utf-8'), /Threats found \| 2/);

    assert.strictEqual(statusOf(projectDir, phaseDir), 'stale', 'a material change must publish and stale the report');

    const finalFp = runGsdTools(
      ['verification', 'fingerprint', phaseDir,
        '.planning/phases/01-foo/01-01-PLAN.md', '.planning/phases/01-foo/01-01-SUMMARY.md',
        '.planning/phases/01-foo/01-UAT.md', '.planning/phases/01-foo/01-SECURITY.md', '.planning/phases/01-foo/01-VALIDATION.md'],
      projectDir,
    );
    assert.ok(finalFp.success);
    assert.notStrictEqual(
      JSON.parse(finalFp.output).covered_digest, before,
      'sanity: the CONTENT digest recomputed fresh does change (the file changed) — but nothing ever restamps the stored covered_digest in the report itself',
    );
  });

  test('complete-session on a UAT whose row genuinely flipped → status reads stale', (t) => {
    const { projectDir, phaseDir, uatPath } = buildFingerprintedPhase(t);
    assert.strictEqual(statusOf(projectDir, phaseDir), 'passed');

    fs.writeFileSync(uatPath, uatContent({ row2Result: '[issue]' }));
    const uatResult = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
    assert.ok(uatResult.success, `uat.complete-session must succeed: ${uatResult.error}`);
    assert.strictEqual(JSON.parse(uatResult.output).changed, true, 'a real row flip is material');

    assert.strictEqual(statusOf(projectDir, phaseDir), 'stale', 'a material UAT change must publish and stale the report');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// #5118 (Phase 4 of #5056): `stale` has ONE route, that route's step is the
// one regeneration action shared by execute-phase and verify-work, and the
// two-cycle ratchet holds (#5118, ADR-5057 §3). Rows V41–V47.
//
// HONESTY NOTE (V46/V47): these rows do NOT execute the verify-work WORKFLOW.
// They run the real CLI verbs the workflow prose names, and they simulate two
// things in test JS: (1) the workflow's route-following (`verifyWorkCycle`
// follows the `route` field the way the prose instructs) and (2) the
// gsd-verifier agent's report write. That verify-work follows the route at
// runtime is asserted structurally against the shipped workflow text
// (tests/verify-work-auto-transition.test.cjs, #5118 / ADR-5057 Phase 4).
// ═══════════════════════════════════════════════════════════════════════════

const ROOT_5118 = path.resolve(__dirname, '..');
const WORKFLOWS_5118 = path.join(ROOT_5118, 'gsd-core', 'workflows');
const EXEC_STEPS_5118 = path.join(WORKFLOWS_5118, 'execute-phase', 'steps');
const SHARED_STEP_5118 = 'verify-phase-goal.md';

// The shared verification step's deterministic CLI sequence (#5118, V46):
// the step's own bash fences must run `verification.fingerprint` and then read
// `verification.status` — asserted from the shipped file, then performed.
// The verifier AGENT's report write is the one non-deterministic action in the
// step; it is SIMULATED here as the stand-in for the LLM (clearly labeled
// below): it copies the real fingerprint command's output verbatim, exactly as
// agents/gsd-verifier.md instructs. The fingerprint and the status read are the
// real CLI calls. Code review / regression gates are skills with no fixture
// effect and are not simulated.
function runSharedVerificationStep(projectDir, phaseDir, declared) {
  const step = bashFenceText(fs.readFileSync(path.join(EXEC_STEPS_5118, SHARED_STEP_5118), 'utf-8'));
  const fpAt = step.search(/verification[. ]fingerprint\b/);
  const readAt = step.search(/verification[. ]status\b/);
  assert.ok(fpAt !== -1 && readAt !== -1 && fpAt < readAt, 'the shared step fingerprints, then reads the owner');

  // REAL: the fingerprint command the verifier runs over the covered set.
  const fp = runGsdTools(['verification', 'fingerprint', phaseDir, ...declared], projectDir);
  assert.ok(fp.success, `fingerprint must succeed: ${fp.error}`);
  const parsed = JSON.parse(fp.output);
  // SIMULATED (stand-in for the gsd-verifier LLM agent): write the report from
  // the command's own output, verbatim.
  fs.writeFileSync(
    path.join(phaseDir, '01-VERIFICATION.md'),
    `---\nstatus: passed\ncovered_files:\n${parsed.covered_files.map((f) => `  - ${f}`).join('\n')}\ncovered_digest: "${parsed.covered_digest}"\n---\n`,
  );
  // REAL: the step's read of the regenerated verdict (stderr kept, exit 0).
  const read = runGsdTools(['verification', 'status', phaseDir], projectDir);
  assert.ok(read.success, `the step's status read must succeed: ${read.error}`);
  return JSON.parse(read.output);
}

// One verify-work cycle: the CLI verbs verify-work's complete_session runs
// after fingerprint time, in order (ADR-5057 §3), including its read of
// the owner's answer. `followRoute` (the declared covered set) makes the cycle
// do what complete_session instructs when the owner routes to execute-phase:
// run the shared step. The route is ALWAYS read first — no cycle regenerates
// before reading it. The human_needed canonicalization branch is not reached by
// these fixtures (every report is written `passed`), so it is not simulated.
function verifyWorkCycle(projectDir, phaseDir, { followRoute = null } = {}) {
  const { runNode } = require('./helpers/process-seam.cjs');
  const gsdTools = path.join(ROOT_5118, 'gsd-core', 'bin', 'gsd-tools.cjs');
  const hooks = runNode(
    [gsdTools, 'loop', 'render-hooks', 'verify:post', '--cwd', projectDir, '--raw', '--after-fingerprint', phaseDir],
    { cwd: ROOT_5118 },
  );
  assert.strictEqual(hooks.exitCode, 0, `render-hooks must succeed: ${hooks.stderr}`);
  const uat = runGsdTools(['query', 'uat.complete-session', '.planning/phases/01-foo/01-UAT.md'], projectDir);
  assert.ok(uat.success, `uat.complete-session must succeed: ${uat.error}`);
  const audit = runGsdTools(
    [
      'query', 'verification.append-audit', '.planning/phases/01-foo/01-SECURITY.md',
      '--heading', 'Security Audit',
      '--rows', JSON.stringify({ 'Threats found': 1, Closed: 1, Open: 0 }),
      '--date', '2026-01-02',
    ],
    projectDir,
  );
  assert.ok(audit.success, `append-audit must succeed: ${audit.error}`);
  // complete_session reads the owner's answer — status AND route — first.
  const owner = runGsdTools(['verification', 'status', phaseDir], projectDir);
  assert.ok(owner.success, `verification.status must answer: ${owner.error}`);
  const read = JSON.parse(owner.output);
  let regenerated = null;
  if (followRoute && read.status !== 'passed' && read.route === 'execute-phase') {
    regenerated = runSharedVerificationStep(projectDir, phaseDir, followRoute);
  }
  const gate = runGsdTools(['phase', 'uat-passed', '01', '--require-verification'], projectDir);
  assert.ok([0, 1].includes(gate.exitCode), `uat-passed must run (exit 0 or 1 is a verdict, #5170): ${gate.error}`);
  const verdict = JSON.parse(gate.output);
  return {
    statusRead: read.status,
    routeRead: read.route,
    regenerated,
    status: statusOf(projectDir, phaseDir),
    uatPassed: verdict.passed,
    blockers: verdict.blockers,
  };
}

function bashFenceText(markdown) {
  const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
  const lines = markdown.split(/\r?\n/);
  const out = [];
  for (const block of scanFencedBlocks(lines)) {
    if (block.closeLineIdx === -1) continue;
    // Since #7879 the fingerprint command, which the verifier runs, is a `text` fence.
    if (!['bash', 'sh', 'text'].includes((block.infoString || '').trim())) continue;
    out.push(lines.slice(block.openLineIdx + 1, block.closeLineIdx).join('\n'));
  }
  return out.join('\n');
}

describe('#5118 C3: one stale route — the regeneration step is ONE file included by execute-phase and verify-work', () => {
  const { findOrphanStepFiles } = require('../scripts/gen-section-manifest.cjs');

  test('V41: execute-phase/steps/verify-phase-goal.md exists and execute-phase.md reaches it (step-include resolver)', () => {
    assert.ok(fs.existsSync(path.join(EXEC_STEPS_5118, SHARED_STEP_5118)), 'the shared regeneration step must exist');
    const orphans = findOrphanStepFiles(fs.readFileSync(path.join(WORKFLOWS_5118, 'execute-phase.md'), 'utf-8'), EXEC_STEPS_5118);
    assert.equal(orphans.includes(SHARED_STEP_5118), false, 'execute-phase.md must include the shared step');
  });

  test('V42: verify-work.md reaches the SAME step file (no copy under verify-work/steps)', () => {
    assert.ok(fs.existsSync(path.join(EXEC_STEPS_5118, SHARED_STEP_5118)), 'precondition: the shared step exists (else the orphan check is vacuous)');
    const orphans = findOrphanStepFiles(fs.readFileSync(path.join(WORKFLOWS_5118, 'verify-work.md'), 'utf-8'), EXEC_STEPS_5118);
    assert.equal(orphans.includes(SHARED_STEP_5118), false, 'verify-work.md must include the shared step');
    assert.equal(
      fs.existsSync(path.join(WORKFLOWS_5118, 'verify-work', 'steps', SHARED_STEP_5118)), false,
      'one step file, not a second copy',
    );
  });

  // Review D: the shared step is the ONLY place the verification sequence is
  // written. Through the step-include resolver: every verification-gate step
  // file (code-review disposition, regression gate + its runner) is reached by
  // BOTH workflows, and by neither once the shared step is taken away — so no
  // workflow holds a gate include of its own outside the step.
  test('V42b: both workflows reach the verification gates ONLY through the shared step (step-include resolver)', (t) => {
    const GATE_FILES = ['code-review-disposition.md', 'regression-gate.md', 'regression-gate-run.md'];
    const withoutShared = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gsd-5118-steps-'));
    t.after(() => cleanup(withoutShared));
    for (const f of fs.readdirSync(EXEC_STEPS_5118)) {
      if (f.endsWith('.md') && f !== SHARED_STEP_5118) fs.copyFileSync(path.join(EXEC_STEPS_5118, f), path.join(withoutShared, f));
    }
    for (const wf of ['execute-phase.md', 'verify-work.md']) {
      const text = fs.readFileSync(path.join(WORKFLOWS_5118, wf), 'utf-8');
      const reachedWith = findOrphanStepFiles(text, EXEC_STEPS_5118);
      for (const gate of GATE_FILES) {
        assert.equal(reachedWith.includes(gate), false, `${wf} must reach ${gate} (through the shared step)`);
      }
      const reachedWithout = findOrphanStepFiles(text, withoutShared);
      for (const gate of GATE_FILES) {
        assert.equal(reachedWithout.includes(gate), true, `${wf} reaches ${gate} OUTSIDE the shared step`);
      }
    }
    // The gate STEPS themselves live in the shared file, not in either workflow.
    for (const wf of ['execute-phase.md', 'verify-work.md']) {
      const text = fs.readFileSync(path.join(WORKFLOWS_5118, wf), 'utf-8');
      assert.equal(/<step name="code_review_gate"/.test(text), false, `${wf} holds its own code_review_gate step`);
    }
    assert.ok(/<step name="code_review_gate"/.test(fs.readFileSync(path.join(EXEC_STEPS_5118, SHARED_STEP_5118), 'utf-8')));
  });

  test('V43: the second reading of stale is deleted — no stale-reverification step, and the inventory manifest does not list it', () => {
    assert.ok(!fs.existsSync(path.join(EXEC_STEPS_5118, 'stale-reverification.md')), 'the second reading of stale is deleted');
    const manifest = fs.readFileSync(path.join(ROOT_5118, 'docs', 'INVENTORY-MANIFEST.json'), 'utf-8');
    assert.equal(manifest.includes('execute-phase/steps/stale-reverification.md'), false);
  });

  test('V44: no workflow branches on the status word `stale` — execute-phase has no stale arm, progress has no Route V.stale / V.unknown', () => {
    const { readWorkflowCombined } = require('./helpers.cjs');
    const execute = readWorkflowCombined(path.join(WORKFLOWS_5118, 'execute-phase.md')).split(/\r?\n/);
    assert.deepEqual(execute.filter((line) => /VERIFY_STATUS\s*==\s*`?stale\b/.test(line)), []);
    const progress = readWorkflowCombined(path.join(WORKFLOWS_5118, 'progress.md')).split(/\r?\n/);
    assert.deepEqual(progress.filter((line) => /Route V\.(stale|unknown)\b/.test(line)), []);
  });
});

describe('#5118 C1 (T15 extension): a green phase run through verify-work twice ends passed', () => {
  test('V45: two verify-work cycles on a freshly fingerprinted phase → passed after each, uat-passed true', (t) => {
    const { projectDir, phaseDir } = buildFingerprintedPhase(t);
    assert.strictEqual(statusOf(projectDir, phaseDir), 'passed', 'sanity: freshly fingerprinted phase is passed');
    for (const cycle of [1, 2]) {
      const result = verifyWorkCycle(projectDir, phaseDir);
      assert.strictEqual(result.status, 'passed', `cycle ${cycle}: verification must stay passed`);
      assert.strictEqual(result.uatPassed, true, `cycle ${cycle}: blockers ${JSON.stringify(result.blockers)}`);
    }
  });
});

describe('#5118 C2 (CLI verbs + SIMULATED route-following): stale → route read from the owner → simulated follow through the shared step\'s CLI sequence → passed', () => {
  test('V46 (route-following and verifier report write simulated in test JS): cycle 1 reads stale/execute-phase and follows the route; cycle 2 reads passed and does nothing; both end passed', (t) => {
    const { projectDir, phaseDir, declared } = buildFingerprintedPhase(t, { withImpl: true });
    assert.strictEqual(statusOf(projectDir, phaseDir), 'passed', 'sanity: freshly fingerprinted phase is passed');
    fs.writeFileSync(path.join(projectDir, 'src', 'impl.ts'), 'export const x = 2;\n');
    assert.strictEqual(statusOf(projectDir, phaseDir), 'stale');
    const next = runGsdTools(['verification', 'status', phaseDir, '--pick', 'next_command'], projectDir);
    assert.strictEqual(next.output, '/gsd-execute-phase 01', 'the one stale route, projected');

    const first = verifyWorkCycle(projectDir, phaseDir, { followRoute: declared });
    assert.strictEqual(first.statusRead, 'stale', 'cycle 1 read the owner BEFORE any regeneration');
    assert.strictEqual(first.routeRead, 'execute-phase', 'stale has one route');
    assert.ok(first.regenerated, 'cycle 1 followed the route through the shared step');
    assert.strictEqual(first.regenerated.status, 'passed', 'the step\'s own status read sees the regenerated verdict');
    assert.strictEqual(first.status, 'passed');
    assert.strictEqual(first.uatPassed, true, `cycle 1: blockers ${JSON.stringify(first.blockers)}`);

    const second = verifyWorkCycle(projectDir, phaseDir, { followRoute: declared });
    assert.strictEqual(second.statusRead, 'passed');
    assert.strictEqual(second.routeRead, '');
    assert.strictEqual(second.regenerated, null, 'a passed report routes nowhere — nothing regenerates');
    assert.strictEqual(second.status, 'passed');
    assert.strictEqual(second.uatPassed, true, `cycle 2: blockers ${JSON.stringify(second.blockers)}`);
  });

  test('V47 CONTROL (CLI verbs only; nothing simulated): the same stale fixture through two verify-work cycles NOT following the route stays stale (#4887 Defect 1)', (t) => {
    const { projectDir, phaseDir } = buildFingerprintedPhase(t, { withImpl: true });
    fs.writeFileSync(path.join(projectDir, 'src', 'impl.ts'), 'export const x = 2;\n');
    for (const cycle of [1, 2]) {
      const result = verifyWorkCycle(projectDir, phaseDir);
      assert.strictEqual(result.routeRead, 'execute-phase', `cycle ${cycle}: the route is there to follow`);
      assert.strictEqual(result.regenerated, null);
      assert.strictEqual(result.status, 'stale', `cycle ${cycle}: verify-work alone cannot clear stale`);
      assert.strictEqual(result.uatPassed, false);
      assert.ok(result.blockers.some((b) => String(b).includes('stale')), `blockers name stale: ${JSON.stringify(result.blockers)}`);
    }
  });
});

describe('#5118: the duplicate-phase-key warning prints once per command, not once per scan', () => {
  const DUPLICATE_KEY_WARNING = /both normalize to phase key/g;

  // Two in-scope directories that normalize to phase key 01 (`01-alpha`,
  // `01-beta`) plus a ROADMAP-only Phase 9 (no directory) to remove: the remove
  // is not refused as ambiguous (that check is about the TARGET's directories),
  // and the STATE.md body carries `Total Phases` so the rewrite changes bytes
  // and the frontmatter rebuild — the second scan — actually runs.
  function buildDuplicateKeyProject(t) {
    const projectDir = createTempGitProject();
    t.after(() => cleanup(projectDir));
    const planning = path.join(projectDir, '.planning');
    fs.writeFileSync(
      path.join(planning, 'ROADMAP.md'),
      ['# Roadmap', '', '### Phase 1: Alpha', '**Goal:** A', '', '### Phase 9: Ghost', '**Goal:** G', ''].join('\n'),
    );
    fs.writeFileSync(path.join(planning, 'STATE.md'), '# Project State\n\nTotal Phases: 3\n');
    fs.mkdirSync(path.join(planning, 'phases', '01-alpha'), { recursive: true });
    fs.mkdirSync(path.join(planning, 'phases', '01-beta'), { recursive: true });
    return projectDir;
  }

  function runCli(projectDir, args) {
    const { runNode } = require('./helpers/process-seam.cjs');
    const gsdTools = path.join(ROOT_5118, 'gsd-core', 'bin', 'gsd-tools.cjs');
    return runNode([gsdTools, ...args, '--cwd', projectDir], { cwd: ROOT_5118 });
  }

  test('DEFAULT (control): a command that scans once — `state json` — warns exactly once', (t) => {
    const projectDir = buildDuplicateKeyProject(t);
    const res = runCli(projectDir, ['state', 'json']);
    assert.strictEqual(res.exitCode, 0, `state json must succeed: ${res.stderr}`);
    assert.strictEqual((res.stderr.match(DUPLICATE_KEY_WARNING) || []).length, 1, `stderr: ${res.stderr}`);
  });

  test('`phase remove` — pre-write validation scan then the STATE rebuild scan — warns exactly once', (t) => {
    const projectDir = buildDuplicateKeyProject(t);
    const res = runCli(projectDir, ['phase', 'remove', '9']);
    assert.strictEqual(res.exitCode, 0, `phase remove must succeed: ${res.stderr}`);
    assert.strictEqual((res.stderr.match(DUPLICATE_KEY_WARNING) || []).length, 1, `stderr: ${res.stderr}`);
    // Non-vacuity: the rebuild ran (Total Phases was decremented by the rewrite).
    assert.match(fs.readFileSync(path.join(projectDir, '.planning', 'STATE.md'), 'utf-8'), /Total Phases:\s*2/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// #7233: validate-phase marks VALIDATION.md compliant before the verifier runs.
// On a final `gaps_found` the verifier takes the mark back with the block it
// ships in agents/gsd-verifier.md, BEFORE it fingerprints. These rows run that
// block; the verifier's report write is simulated as above.
// ═══════════════════════════════════════════════════════════════════════════

// The one shipped bash fence of `file` that matches. Exactly one, else no row
// below can say what runs.
function shippedFence(file, pattern) {
  const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
  const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);
  const blocks = scanFencedBlocks(lines)
    .filter((b) => b.closeLineIdx !== -1 && (b.infoString || '').trim() === 'bash')
    .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n'))
    .filter((text) => pattern.test(text));
  assert.strictEqual(blocks.length, 1, `${path.basename(file)} ships exactly one bash fence matching ${pattern}`);
  return blocks[0];
}

// Runs shipped shell text against the real CLI. `jq` is the pinned stand-in:
// the Tester Image ships none.
function runShipped(projectDir, phaseDir, body, { gsdRun = '"$GSD_NODE" "$GSD_TOOLS" "$@"', exitCode = 0 } = {}) {
  const { runHook, requireExited } = require('./helpers/process-seam.cjs');
  const script = `gsd_run() { ${gsdRun}; }\njq() { "$GSD_NODE" "$GSD_JQ" "$@"; }\n${body}`;
  const res = requireExited(runHook('-c', [script], {
    interpreter: 'bash',
    cwd: projectDir,
    env: {
      ...process.env,
      GSD_NODE: process.execPath,
      GSD_TOOLS: path.join(ROOT_5118, 'gsd-core', 'bin', 'gsd-tools.cjs'),
      GSD_JQ: path.join(__dirname, 'helpers', 'jq-subset-stub.cjs'),
      PHASE_DIR: phaseDir,
      PHASE_NUMBER: '01',
    },
  }), 'shipped fence');
  assert.strictEqual(res.exitCode, exitCode, `the fence must exit ${exitCode}: ${res.stderr}`);
  return res;
}

function runComplianceBlock(projectDir, phaseDir, options) {
  const block = shippedFence(path.join(ROOT_5118, 'agents', 'gsd-verifier.md'), /--field nyquist_compliant --value false\b/);
  return runShipped(projectDir, phaseDir, block, options);
}

// The shared step's commit of VALIDATION.md (#7879: one call of the commit verb, which reads the phase folder from
// the run record). The step decides on `gaps_found` in words, which scripts/static-checks holds. `warning` is the
// step's own rule: a reason other than committed, nothing_to_commit or skipped*, or a failed call.
function runValidationCommit(projectDir) {
  const fence = shippedFence(path.join(EXEC_STEPS_5118, SHARED_STEP_5118), /query commit "docs\(phase-\{phase_number\}\): record VALIDATION/);
  const { run } = startRun(projectDir, '01');
  const res = runShipped(projectDir, '', fence.replaceAll('{phase_number}', '01').replaceAll('{run}', run));
  const { reason } = JSON.parse(res.stdout);
  return { ...res, reason, warning: !/^(committed|nothing_to_commit|skipped.*)$/.test(reason) };
}

function git(projectDir, ...args) {
  const { runGit, requireExited } = require('./helpers/process-seam.cjs');
  const res = requireExited(runGit(args, { cwd: projectDir }), `git ${args[0]}`);
  assert.strictEqual(res.exitCode, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

// The verifier's last two actions: fingerprint the covered set, write the report.
function writeReport(projectDir, phaseDir, declared, status) {
  const fp = runGsdTools(['verification', 'fingerprint', phaseDir, ...declared], projectDir);
  assert.ok(fp.success, `fingerprint must succeed: ${fp.error}`);
  const parsed = JSON.parse(fp.output);
  fs.writeFileSync(
    path.join(phaseDir, '01-VERIFICATION.md'),
    `---\nstatus: ${status}\ncovered_files:\n${parsed.covered_files.map((f) => `  - ${f}`).join('\n')}\ncovered_digest: "${parsed.covered_digest}"\n---\n`,
  );
}

function complianceMark(projectDir, validationPath) {
  const res = runGsdTools(['query', 'frontmatter.get', validationPath, '--field', 'nyquist_compliant', '--pick', 'nyquist_compliant'], projectDir);
  assert.ok(res.success, `frontmatter.get must answer: ${res.error}`);
  return res.output;
}

describe('#7233: a gaps_found verdict takes back the Nyquist compliance mark', () => {
  const posixOnly = { skip: process.platform === 'win32' ? 'bash step body' : false };
  const NOT_FALSE = /ERROR: .*01-VALIDATION\.md does not read nyquist_compliant: false/;

  test('gaps_found takes back the compliance mark', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath, declared } = buildFingerprintedPhase(t);
    assert.strictEqual(complianceMark(projectDir, validationPath), 'true', 'sanity: the phase claims compliance');

    runComplianceBlock(projectDir, phaseDir);
    writeReport(projectDir, phaseDir, declared, 'gaps_found');

    assert.strictEqual(complianceMark(projectDir, validationPath), 'false');
    assert.strictEqual(statusOf(projectDir, phaseDir), 'gaps_found', 'not stale: the write sits before the fingerprint');
  });

  test('control: a late correction stales the report', posixOnly, (t) => {
    const { projectDir, phaseDir, declared } = buildFingerprintedPhase(t);
    writeReport(projectDir, phaseDir, declared, 'gaps_found');
    assert.strictEqual(statusOf(projectDir, phaseDir), 'gaps_found');

    runComplianceBlock(projectDir, phaseDir);

    assert.strictEqual(statusOf(projectDir, phaseDir), 'stale');
  });

  test('no VALIDATION.md, nothing created', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath } = buildFingerprintedPhase(t);
    fs.unlinkSync(validationPath);
    const before = fs.readdirSync(phaseDir).sort();

    runComplianceBlock(projectDir, phaseDir);

    assert.deepStrictEqual(fs.readdirSync(phaseDir).sort(), before);
  });

  test('a later run can set the mark again', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath, declared } = buildFingerprintedPhase(t);
    runComplianceBlock(projectDir, phaseDir);
    writeReport(projectDir, phaseDir, declared, 'gaps_found');

    // Gaps closed: validate-phase marks it again, the verifier passes it.
    const set = runGsdTools(['query', 'frontmatter.set', validationPath, '--field', 'nyquist_compliant', '--value', 'true'], projectDir);
    assert.ok(set.success, `frontmatter.set must succeed: ${set.error}`);
    writeReport(projectDir, phaseDir, declared, 'passed');

    assert.strictEqual(complianceMark(projectDir, validationPath), 'true');
    assert.strictEqual(statusOf(projectDir, phaseDir), 'passed');
  });

  test('nothing to take back', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath } = buildFingerprintedPhase(t);
    const content = '---\nstatus: validated\nnyquist_compliant: false\n---\n\n# Validation\n';
    fs.writeFileSync(validationPath, content);

    const res = runComplianceBlock(projectDir, phaseDir);

    assert.doesNotMatch(res.stderr, NOT_FALSE);
    assert.strictEqual(fs.readFileSync(validationPath, 'utf-8'), content);
  });

  test('a file without the key reads not compliant', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath } = buildFingerprintedPhase(t);
    fs.writeFileSync(validationPath, '---\nstatus: validated\n---\n\n# Validation\n');

    const res = runComplianceBlock(projectDir, phaseDir);

    assert.doesNotMatch(res.stderr, NOT_FALSE);
    assert.strictEqual(
      fs.readFileSync(validationPath, 'utf-8'),
      '---\nstatus: validated\nnyquist_compliant: false\n---\n\n# Validation\n',
    );
  });

  test('a file without frontmatter gets a block holding only the mark', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath } = buildFingerprintedPhase(t);
    fs.writeFileSync(validationPath, '# Validation\n\nbody\n');

    const res = runComplianceBlock(projectDir, phaseDir);

    assert.doesNotMatch(res.stderr, /ERROR/);
    assert.strictEqual(
      fs.readFileSync(validationPath, 'utf-8'),
      '---\nnyquist_compliant: false\n---\n\n# Validation\n\nbody\n',
    );
  });

  test('every spelling that reads as true is taken back', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath } = buildFingerprintedPhase(t);
    for (const line of ['True', 'TRUE', 'yes', 'on', '"true"', "'true'", 'true\r'].map((v) => `nyquist_compliant: ${v}`)
      .concat('nyquist_compliant : true', '"nyquist_compliant": true')) {
      fs.writeFileSync(validationPath, `---\nstatus: validated\n${line}\n---\n`);

      const res = runComplianceBlock(projectDir, phaseDir);

      assert.strictEqual(complianceMark(projectDir, validationPath), 'false', `${JSON.stringify(line)}: ${res.stderr}`);
    }
  });

  test('an indented mapping is reported and left alone', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath } = buildFingerprintedPhase(t);
    const indented = '---\n  nyquist_compliant: true\n  status: validated\n---\n';
    fs.writeFileSync(validationPath, indented);

    const res = runComplianceBlock(projectDir, phaseDir);

    assert.match(res.stderr, NOT_FALSE);
    assert.strictEqual(fs.readFileSync(validationPath, 'utf-8'), indented);
  });

  test('a claim in the body is not the mark', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath } = buildFingerprintedPhase(t);
    const content = '---\nstatus: validated\nnyquist_compliant: false\n---\n\nnyquist_compliant: true\n';
    fs.writeFileSync(validationPath, content);

    const res = runComplianceBlock(projectDir, phaseDir);

    assert.doesNotMatch(res.stderr, NOT_FALSE);
    assert.strictEqual(fs.readFileSync(validationPath, 'utf-8'), content);
  });

  test('a PHASE_DIR that does not exist is an error and creates nothing', posixOnly, (t) => {
    const { projectDir, phaseDir } = buildFingerprintedPhase(t);
    const missing = `${phaseDir}-missing`;

    const res = runComplianceBlock(projectDir, missing, { exitCode: 1 });

    assert.match(res.stderr, /ERROR: PHASE_DIR is not a directory/);
    assert.strictEqual(fs.existsSync(missing), false);
  });

  test('a failing gsd_run is reported, stops the fence with its status, and the file is left alone', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath } = buildFingerprintedPhase(t);
    const before = fs.readFileSync(validationPath, 'utf-8');

    const res = runComplianceBlock(projectDir, phaseDir, { gsdRun: 'return 7', exitCode: 7 });

    assert.match(res.stderr, /ERROR: .*01-VALIDATION\.md was not updated/);
    assert.strictEqual(fs.readFileSync(validationPath, 'utf-8'), before);
  });

  test('frontmatter that does not parse is reported and left alone', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath } = buildFingerprintedPhase(t);
    const broken = '---\nnyquist_compliant: true\nfoo: [unclosed\n---\n';
    fs.writeFileSync(validationPath, broken);

    // The set answers 0 and writes nothing; the read-back fails, so the mark cannot be confirmed.
    const res = runComplianceBlock(projectDir, phaseDir, { exitCode: 1 });

    assert.match(res.stderr, /ERROR: cannot read .*01-VALIDATION\.md/);
    assert.strictEqual(fs.readFileSync(validationPath, 'utf-8'), broken);
  });
});

describe('#7233: the shared step commits the corrected VALIDATION.md on gaps_found', () => {
  const posixOnly = { skip: process.platform === 'win32' ? 'bash step body' : false };
  // A seeded phase whose VALIDATION.md the verifier has (or has not) changed
  // and whose report then reads `status`.
  function seeded(t, status, { change = true } = {}) {
    const phase = buildFingerprintedPhase(t);
    if (change) fs.appendFileSync(phase.validationPath, '\ncorrected by the verifier\n');
    writeReport(phase.projectDir, phase.phaseDir, phase.declared, status);
    return { ...phase, head: git(phase.projectDir, 'rev-parse', 'HEAD') };
  }

  test('gaps_found with a changed VALIDATION.md → one commit holding only that file', posixOnly, (t) => {
    const { projectDir, phaseDir, head } = seeded(t, 'gaps_found');

    const res = runValidationCommit(projectDir);

    assert.strictEqual(git(projectDir, 'rev-list', '--count', `${head}..HEAD`), '1', res.stdout);
    assert.strictEqual(git(projectDir, 'show', '--name-only', '--format=', 'HEAD'), '.planning/phases/01-foo/01-VALIDATION.md');
    assert.strictEqual(git(projectDir, 'log', '-1', '--format=%s'), 'docs(phase-01): record VALIDATION.md after gaps found');
    assert.strictEqual(res.warning, false, res.stdout);
  });

  // The verb expands the pattern itself (#7473): the name stays one word.
  test('a VALIDATION.md whose name holds a space is the one committed', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath, declared } = buildFingerprintedPhase(t);
    fs.renameSync(validationPath, path.join(phaseDir, '01 b-VALIDATION.md'));
    writeReport(projectDir, phaseDir, declared.filter((f) => !f.endsWith('-VALIDATION.md')), 'gaps_found');
    const head = git(projectDir, 'rev-parse', 'HEAD');

    const res = runValidationCommit(projectDir);

    assert.strictEqual(git(projectDir, 'rev-list', '--count', `${head}..HEAD`), '1', res.stdout);
    assert.strictEqual(git(projectDir, 'show', '--name-only', '--format=', 'HEAD'), '.planning/phases/01-foo/01 b-VALIDATION.md');
  });

  test('no VALIDATION.md → no commit, no warning', posixOnly, (t) => {
    const { projectDir, phaseDir, validationPath, declared } = buildFingerprintedPhase(t);
    fs.unlinkSync(validationPath);
    writeReport(projectDir, phaseDir, declared.filter((f) => !f.endsWith('-VALIDATION.md')), 'gaps_found');
    const head = git(projectDir, 'rev-parse', 'HEAD');

    const res = runValidationCommit(projectDir);

    assert.strictEqual(git(projectDir, 'rev-parse', 'HEAD'), head);
    assert.strictEqual(res.warning, false, res.stdout);
  });

  test('nothing to commit, or commit_docs false → no commit, no warning', posixOnly, (t) => {
    const unchanged = seeded(t, 'gaps_found', { change: false });
    const optedOut = seeded(t, 'gaps_found');
    fs.writeFileSync(path.join(optedOut.projectDir, '.planning', 'config.json'), '{"commit_docs": false}\n');

    for (const { projectDir, phaseDir, head } of [unchanged, optedOut]) {
      const res = runValidationCommit(projectDir);

      assert.strictEqual(git(projectDir, 'rev-parse', 'HEAD'), head);
      assert.strictEqual(res.warning, false, res.stdout);
    }
  });

  test('a refused commit is reported and does not block', posixOnly, (t) => {
    const { projectDir, phaseDir, head } = seeded(t, 'gaps_found');
    const hooksDir = path.join(projectDir, '.git', 'refusing-hooks');
    fs.mkdirSync(hooksDir);
    fs.writeFileSync(path.join(hooksDir, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    git(projectDir, 'config', 'core.hooksPath', hooksDir);

    const res = runValidationCommit(projectDir);

    assert.strictEqual(res.reason, 'commit_failed', res.stdout);
    assert.strictEqual(res.warning, true);
    assert.strictEqual(git(projectDir, 'rev-parse', 'HEAD'), head);
  });
});
