'use strict';
/**
 * audit-command-cutover.test.cjs — ADR-959 phase 4d-impl-3 equivalence tests.
 *
 * Verifies that `audit-uat` and `audit-open`, after cutover from the hardcoded
 * `case 'audit-uat':` and `case 'audit-open':` arms in gsd-tools.cjs to the
 * capability registry dispatch path (default → dispatchCapabilityCommand →
 * audit-command-router.cjs → routeAuditUat | routeAuditOpen), behave
 * identically to the old inline cases.
 *
 * Test categories:
 *   1. UNIT (recording mock) — precise arg/call equivalence for each router
 *   2. DISPATCH — commands reach routers via default-case registry dispatch
 *   3. BEHAVIOR — subprocess tests with real output-shape assertions
 *   4. JSON-ERRORS — structured {ok:false,reason,message} for error paths
 *   5. REGISTRY — commandFamilies entries, audit capability in registry
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

const registry = require('../gsd-core/bin/lib/capability-registry.cjs');
const { routeAuditUat, routeAuditOpen } = require('../gsd-core/bin/lib/audit-command-router.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeErrorRecorder() {
  const calls = [];
  const fn = (msg, reason) => calls.push({ msg, reason });
  fn.calls = calls;
  return fn;
}

// ─── 1. UNIT — recording mocks (precise routing equivalence) ─────────────────

describe('audit routers: unit tests via recording mocks', () => {
  const CWD = '/fake/cwd';
  const CTX = { projectRoot: CWD };
  const RAW = false;

  // ── routeAuditUat ──────────────────────────────────────────────────────────

  test('routeAuditUat: calls _uat.cmdAuditUat(ctx, raw) exactly once', () => {
    const uatCalls = [];
    const mockUat = {
      cmdAuditUat: (ctx, raw) => uatCalls.push({ ctx, raw }),
    };
    const errFn = makeErrorRecorder();

    routeAuditUat({
      args: ['audit-uat'],
      cwd: CWD, ctx: CTX, raw: RAW, error: errFn,
      _uat: mockUat,
    });

    assert.strictEqual(errFn.calls.length, 0, 'error must not be called');
    assert.strictEqual(uatCalls.length, 1, 'cmdAuditUat must be called exactly once');
    assert.strictEqual(uatCalls[0].ctx, CTX, 'ctx passed through correctly');
    assert.strictEqual(uatCalls[0].raw, RAW, 'raw passed through correctly');
  });

  test('routeAuditUat: raw=true is forwarded correctly', () => {
    const uatCalls = [];
    const mockUat = {
      cmdAuditUat: (ctx, raw) => uatCalls.push({ ctx, raw }),
    };
    routeAuditUat({
      args: ['audit-uat'],
      cwd: CWD, ctx: CTX, raw: true, error: makeErrorRecorder(),
      _uat: mockUat,
    });
    assert.strictEqual(uatCalls[0].raw, true, 'raw=true must be forwarded');
  });

  // ── routeAuditOpen ─────────────────────────────────────────────────────────

  test('routeAuditOpen (no --json): calls auditOpenArtifacts, formatAuditReport; output(null, true, report)', () => {
    const auditCalls = [];
    const coreCalls = [];
    const FAKE_RESULT = { fake: true };
    const FAKE_REPORT = 'REPORT TEXT';
    const ctx = { sentinel: 'resolved-context' };
    const mockAudit = {
      auditOpenArtifacts: (ctxArg) => { auditCalls.push({ fn: 'auditOpenArtifacts', ctx: ctxArg }); return FAKE_RESULT; },
      formatAuditReport: (res) => { auditCalls.push({ fn: 'formatAuditReport', res }); return FAKE_REPORT; },
    };
    // Inject a recording _core stub so no bytes reach the real process stdout.
    const mockCore = {
      output: (...callArgs) => coreCalls.push(callArgs),
    };
    routeAuditOpen({
      args: ['audit-open'],
      cwd: CWD, raw: RAW, error: makeErrorRecorder(), ctx,
      _audit: mockAudit,
      _core: mockCore,
    });
    // auditOpenArtifacts called first, then formatAuditReport with its result
    assert.strictEqual(auditCalls.length, 2, 'must call auditOpenArtifacts then formatAuditReport');
    assert.strictEqual(auditCalls[0].fn, 'auditOpenArtifacts', 'first call must be auditOpenArtifacts');
    assert.strictEqual(auditCalls[0].ctx, ctx, 'auditOpenArtifacts must receive the resolved context');
    assert.strictEqual(auditCalls[1].fn, 'formatAuditReport', 'second call must be formatAuditReport');
    assert.strictEqual(auditCalls[1].res, FAKE_RESULT, 'formatAuditReport must receive auditOpenArtifacts result');
    // Assert the exact 3-arg core.output call form for text mode:
    //   core.output(null, true, formatAuditReport(result))
    assert.strictEqual(coreCalls.length, 1, 'core.output must be called exactly once');
    assert.strictEqual(coreCalls[0][0], null, 'text mode: first arg to core.output must be null');
    assert.strictEqual(coreCalls[0][1], true, 'text mode: second arg to core.output must be true');
    assert.strictEqual(coreCalls[0][2], FAKE_REPORT, 'text mode: third arg to core.output must be the formatted report');
  });

  test('routeAuditOpen (--json): calls auditOpenArtifacts but NOT formatAuditReport; output(result, raw)', () => {
    const auditCalls = [];
    const coreCalls = [];
    const FAKE_RESULT = { fake: true };
    const ctx = { sentinel: 'resolved-context' };
    const mockAudit = {
      auditOpenArtifacts: (ctxArg) => { auditCalls.push({ fn: 'auditOpenArtifacts', ctx: ctxArg }); return FAKE_RESULT; },
      formatAuditReport: (res) => { auditCalls.push({ fn: 'formatAuditReport', res }); return 'REPORT'; },
    };
    // Inject a recording _core stub so no bytes reach the real process stdout.
    const mockCore = {
      output: (...callArgs) => coreCalls.push(callArgs),
    };
    routeAuditOpen({
      args: ['audit-open', '--json'],
      cwd: CWD, raw: RAW, error: makeErrorRecorder(), ctx,
      _audit: mockAudit,
      _core: mockCore,
    });
    // auditOpenArtifacts called; formatAuditReport must NOT be called for --json
    const fmtCalls = auditCalls.filter(c => c.fn === 'formatAuditReport');
    assert.strictEqual(fmtCalls.length, 0, '--json mode must NOT call formatAuditReport');
    const artifactCalls = auditCalls.filter(c => c.fn === 'auditOpenArtifacts');
    assert.strictEqual(artifactCalls.length, 1, '--json mode must call auditOpenArtifacts once');
    assert.strictEqual(artifactCalls[0].ctx, ctx, '--json mode must pass the resolved context');
    // Assert the exact 2-arg core.output call form for JSON mode:
    //   core.output(result, raw)
    assert.strictEqual(coreCalls.length, 1, 'core.output must be called exactly once');
    assert.strictEqual(coreCalls[0][0], FAKE_RESULT, 'json mode: first arg to core.output must be the result object');
    assert.strictEqual(coreCalls[0][1], RAW, 'json mode: second arg to core.output must be raw');
    assert.strictEqual(coreCalls[0].length, 2, 'json mode: core.output must be called with exactly 2 args');
  });
});

// ─── 2. DISPATCH — commands reach routers via default-case ───────────────────

describe('audit cutover: dispatch path (default-case → capability registry)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-audit-cutover-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('audit-uat dispatches via capability registry (no "Unknown command" error)', () => {
    const result = runGsdTools(['audit-uat'], tmpDir);
    // audit-uat with a minimal project may succeed or fail on file-not-found;
    // the key assertion is it never emits "Unknown command: audit-uat"
    const isUnknownCmd = (result.error || '').includes('Unknown command: audit-uat');
    assert.strictEqual(isUnknownCmd, false,
      `Must not emit "Unknown command: audit-uat". stderr: ${result.error}`);
    assert.ok(result.success,
      `audit-uat must exit 0. stderr: ${result.error}`);
  });

  test('audit-open dispatches via capability registry (no "Unknown command" error)', () => {
    const result = runGsdTools(['audit-open'], tmpDir);
    const isUnknownCmd = (result.error || '').includes('Unknown command: audit-open');
    assert.strictEqual(isUnknownCmd, false,
      `Must not emit "Unknown command: audit-open". stderr: ${result.error}`);
    assert.ok(result.success,
      `audit-open must exit 0. stderr: ${result.error}`);
  });

  test('audit-open --json dispatches via capability registry', () => {
    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    const isUnknownCmd = (result.error || '').includes('Unknown command: audit-open');
    assert.strictEqual(isUnknownCmd, false,
      `Must not emit "Unknown command: audit-open" with --json. stderr: ${result.error}`);
    // Must also produce valid JSON output
    assert.ok(result.success,
      `audit-open --json must succeed. stderr: ${result.error}`);
    assert.doesNotThrow(
      () => JSON.parse(result.output),
      'audit-open --json must produce valid JSON',
    );
  });
});

// ─── 3. BEHAVIOR — subprocess output shape (equivalence to old inline cases) ──

describe('audit cutover: output shape equivalence', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-audit-behavior-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('audit-open (text) succeeds and produces non-empty output', () => {
    const result = runGsdTools(['audit-open'], tmpDir);
    assert.ok(result.success,
      `audit-open must succeed. stderr: ${result.error}`);
    assert.ok(result.output && result.output.length > 0,
      'audit-open text output must be non-empty');
    // Must be raw text, not JSON-encoded (regression guard from #2911)
    assert.ok(!result.output.startsWith('"'),
      'text mode must not start with a JSON quote');
    assert.ok(!result.output.includes('\\n'),
      'text mode must not contain literal \\n sequences');
  });

  test('audit-open --json produces valid JSON with expected shape', () => {
    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(result.success,
      `audit-open --json must succeed. stderr: ${result.error}`);
    let parsed;
    assert.doesNotThrow(
      () => { parsed = JSON.parse(result.output); },
      'audit-open --json must emit valid JSON',
    );
    assert.equal(typeof parsed, 'object', 'parsed payload must be an object');
    assert.ok(parsed !== null, 'parsed payload must not be null');
    // Shape contract from auditOpenArtifacts() (regression guard from #2911)
    assert.equal(typeof parsed.scanned_at, 'string', 'must include scanned_at');
    assert.equal(typeof parsed.has_open_items, 'boolean', 'must include has_open_items');
    assert.equal(typeof parsed.counts, 'object', 'must include counts');
    assert.equal(typeof parsed.items, 'object', 'must include items');
  });

  test('audit-open (text) report title present as standalone line', () => {
    const result = runGsdTools(['audit-open'], tmpDir);
    assert.ok(result.success,
      `audit-open must succeed. stderr: ${result.error}`);
    const lines = result.output.split('\n').map(l => l.trim()).filter(Boolean);
    assert.ok(
      lines.includes('### Milestone Close: Open Artifact Audit'),
      `report title must appear as a standalone Markdown heading line; got: ${JSON.stringify(lines.slice(0, 5))}`,
    );
  });

  test('audit-uat succeeds and produces non-empty stdout', () => {
    const result = runGsdTools(['audit-uat'], tmpDir);
    assert.ok(result.success,
      `audit-uat must succeed. stderr: ${result.error}`);
    assert.ok(result.output && result.output.length > 0,
      'audit-uat must write non-empty output to stdout');
  });

  test('audit-uat --raw flag passes through (does not break dispatch)', () => {
    const result = runGsdTools(['audit-uat', '--raw'], tmpDir);
    // --raw is a gsd-tools global flag; it modifies output encoding but
    // the command must still succeed and produce output
    assert.ok(result.success,
      `audit-uat --raw must succeed. stderr: ${result.error}`);
  });
});

// ─── 4. JSON-ERRORS — GSD_JSON_ERRORS mode passes through cleanly ────────────

describe('audit cutover: GSD_JSON_ERRORS mode (both commands succeed without structured error)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-audit-jsonerr-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('audit-open --json with GSD_JSON_ERRORS=1 succeeds (no spurious error payload)', () => {
    // Successful commands must not emit JSON error payloads; verify exit 0.
    const result = runGsdTools(['audit-open', '--json'], tmpDir, { GSD_JSON_ERRORS: '1' });
    assert.ok(result.success,
      `audit-open --json must succeed even with GSD_JSON_ERRORS=1; stderr: ${result.error}`);
  });

  test('audit-open text with GSD_JSON_ERRORS=1 succeeds (no spurious error payload)', () => {
    const result = runGsdTools(['audit-open'], tmpDir, { GSD_JSON_ERRORS: '1' });
    assert.ok(result.success,
      `audit-open text mode must succeed even with GSD_JSON_ERRORS=1; stderr: ${result.error}`);
  });

  test('audit-uat with GSD_JSON_ERRORS=1 succeeds (no spurious error payload)', () => {
    const result = runGsdTools(['audit-uat'], tmpDir, { GSD_JSON_ERRORS: '1' });
    assert.ok(result.success,
      `audit-uat must succeed even with GSD_JSON_ERRORS=1; stderr: ${result.error}`);
  });
});

// ─── 5. REGISTRY — commandFamilies entries ───────────────────────────────────

describe('audit cutover: registry entries correct', () => {
  test('commandFamilies["audit-uat"] present and well-shaped', () => {
    const entry = registry.commandFamilies['audit-uat'];
    assert.ok(entry, 'commandFamilies["audit-uat"] must be present');
    assert.strictEqual(entry.capId, 'audit',
      'commandFamilies["audit-uat"].capId must be "audit"');
    assert.strictEqual(entry.module, 'audit-command-router.cjs',
      'commandFamilies["audit-uat"].module must be "audit-command-router.cjs"');
    assert.strictEqual(entry.router, 'routeAuditUat',
      'commandFamilies["audit-uat"].router must be "routeAuditUat"');
  });

  test('commandFamilies["audit-open"] present and well-shaped', () => {
    const entry = registry.commandFamilies['audit-open'];
    assert.ok(entry, 'commandFamilies["audit-open"] must be present');
    assert.strictEqual(entry.capId, 'audit',
      'commandFamilies["audit-open"].capId must be "audit"');
    assert.strictEqual(entry.module, 'audit-command-router.cjs',
      'commandFamilies["audit-open"].module must be "audit-command-router.cjs"');
    assert.strictEqual(entry.router, 'routeAuditOpen',
      'commandFamilies["audit-open"].router must be "routeAuditOpen"');
  });

  test('capabilities.audit present with role:feature and tier:full', () => {
    const cap = registry.capabilities.audit;
    assert.ok(cap, 'capabilities.audit must be present');
    assert.strictEqual(cap.role, 'feature', 'audit capability must have role: feature');
    assert.strictEqual(cap.tier, 'full', 'audit capability must have tier: full');
  });

  test('capabilities.audit.commands has both audit-uat and audit-open entries', () => {
    const cap = registry.capabilities.audit;
    assert.ok(Array.isArray(cap.commands) && cap.commands.length === 2,
      'audit capability must have exactly 2 commands');

    const uatCmd = cap.commands.find(c => c.family === 'audit-uat');
    assert.ok(uatCmd, 'commands must include audit-uat family');
    assert.strictEqual(uatCmd.module, 'audit-command-router.cjs');
    assert.strictEqual(uatCmd.router, 'routeAuditUat');

    const openCmd = cap.commands.find(c => c.family === 'audit-open');
    assert.ok(openCmd, 'commands must include audit-open family');
    assert.strictEqual(openCmd.module, 'audit-command-router.cjs');
    assert.strictEqual(openCmd.router, 'routeAuditOpen');
  });

  test('routeAuditUat and routeAuditOpen are exported functions', () => {
    assert.strictEqual(typeof routeAuditUat, 'function',
      'routeAuditUat must be an exported function');
    assert.strictEqual(typeof routeAuditOpen, 'function',
      'routeAuditOpen must be an exported function');
  });

  test('profileMembership.audit is vacuous (no skills → no skill-cluster entry)', () => {
    // audit declares skills:[] → no skill-cluster-based profileMembership entry.
    // This is correct: profileMembership tracks skill ownership, not capability existence.
    const pm = registry.profileMembership.audit;
    assert.strictEqual(pm, undefined,
      'profileMembership.audit must be undefined (no skills declared)');
  });

  test('capabilityClusters.audit is vacuous (no skills → no cluster entry)', () => {
    // Same as profileMembership — skill-less capabilities produce no cluster entries.
    const clusters = registry.capabilityClusters.audit;
    assert.strictEqual(clusters, undefined,
      'capabilityClusters.audit must be undefined (no skills declared)');
  });

  test('audit has no skills — vacuous install/surface (no skill-index entries)', () => {
    // audit capability declares no skills, so bySkill has no "audit" entry
    // (there is no skill named "audit")
    const cap = registry.capabilities.audit;
    assert.deepStrictEqual(cap.skills, [],
      'audit capability must have empty skills array');
  });

  test('graphify commandFamilies entry still present (no regression)', () => {
    const entry = registry.commandFamilies['graphify'];
    assert.ok(entry, 'commandFamilies["graphify"] must still be present');
    assert.strictEqual(entry.capId, 'graphify');
    assert.strictEqual(entry.module, 'graphify-command-router.cjs');
    assert.strictEqual(entry.router, 'routeGraphifyCommand');
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2659-audit-open-crash.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2659-audit-open-crash (consolidation epic #1969 B2 #1971)", () => {
'use strict';

/**
 * Regression test for #2659.
 *
 * The `audit-open` dispatch case in bin/gsd-tools.cjs previously called bare
 * `output(...)` on both the --json and text branches. `output` is never in
 * local scope — the entire core module is imported as `const core`, so every
 * other case uses `core.output(...)`. The bare calls therefore crashed with
 * `ReferenceError: output is not defined` the moment `audit-open` ran.
 *
 * This test runs both invocations against a minimal temp project and asserts
 * they exit successfully with non-empty stdout. It fails with the
 * ReferenceError on any revision that still has the bare `output(...)` calls.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

describe('audit-open — does not crash with ReferenceError (#2659)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-bug-2659-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('audit-open (text output) succeeds and produces stdout', () => {
    const result = runGsdTools('audit-open', tmpDir);
    assert.ok(
      result.success,
      `audit-open must not crash. stderr: ${result.error}`
    );
    assert.ok(
      !/ReferenceError.*output is not defined/.test(result.error || ''),
      `audit-open must not throw ReferenceError. stderr: ${result.error}`
    );
    assert.ok(
      result.output && result.output.length > 0,
      'audit-open must write a non-empty report to stdout'
    );
  });

  test('audit-open --json succeeds and produces stdout', () => {
    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(
      result.success,
      `audit-open --json must not crash. stderr: ${result.error}`
    );
    assert.ok(
      !/ReferenceError.*output is not defined/.test(result.error || ''),
      `audit-open --json must not throw ReferenceError. stderr: ${result.error}`
    );
    assert.ok(
      result.output && result.output.length > 0,
      'audit-open --json must write output to stdout'
    );
    let parsed;
    assert.doesNotThrow(
      () => { parsed = JSON.parse(result.output); },
      'audit-open --json must emit valid JSON'
    );
    assert.ok(
      parsed !== null && typeof parsed === 'object',
      'audit-open --json must emit a JSON object or array'
    );
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2911-audit-open-output-shape.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2911-audit-open-output-shape (consolidation epic #1969 B2 #1971)", () => {
'use strict';

/**
 * Regression test for #2911.
 *
 * Two bugs in the `audit-open` dispatch case in bin/gsd-tools.cjs:
 *
 *   1. Bare `output(...)` calls (only `core.output` is in scope) → ReferenceError.
 *   2. Even after switching to `core.output(formatted, raw)`, the human-readable
 *      branch JSON-stringifies the formatted string because `core.output` only
 *      bypasses JSON encoding when called as `core.output(null, true, rawValue)`.
 *      Result: stdout contains `"### Milestone Close: …\n…"` (a JSON string
 *      literal) instead of the rendered report.
 *
 * The shape assertions below catch both regressions structurally — never via
 * substring matching on serialized output:
 *
 *   - text mode: parse stdout as a sequence of lines and assert the expected
 *     section headers exist as standalone lines (i.e. raw text, not escaped).
 *     If the report is JSON-stringified, the stdout is a single line wrapped
 *     in double quotes with `\n` escapes — line-array assertions fail.
 *   - --json mode: JSON.parse the stdout and assert the keys returned by
 *     `auditOpenArtifacts(cwd)` (scanned_at, has_open_items, counts, items)
 *     are present and well-typed.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

// ─── #3458 fixtures: phase-scoped scanners must also see archived phases ─────
//
// scanUatGaps, scanVerificationGaps, scanContextQuestions, and scanDeferredItems
// resolve ONLY the active `.planning/phases/` root. Once a milestone closes and
// its phase dirs move to `.planning/milestones/v<X.Y>-phases/`, items still
// unresolved at that moment become invisible to every later audit — these
// fixtures carry one item of each of the four kinds, in both an "unresolved"
// (must be counted) and a "resolved" (must NOT be counted) shape, verified
// against the real scanner formats before being repurposed for the archived
// layout below.

const UAT_GAP_UNRESOLVED = [
  '# UAT',
  '',
  '## Gaps',
  '',
  '- truth: an unresolved UAT gap that survived milestone close',
  '  status: open',
  '',
].join('\n');

const UAT_GAP_RESOLVED = [
  '---',
  'status: resolved',
  '---',
  '',
  '# UAT',
  '',
  '## Gaps',
  '',
  '- truth: a gap that was resolved',
  '',
].join('\n');

const VERIFICATION_GAP_UNRESOLVED = [
  '---',
  'status: gaps_found',
  '---',
  '',
  '# Verification',
  '',
  'Gaps found during verification.',
  '',
].join('\n');

const VERIFICATION_GAP_RESOLVED = [
  '---',
  'status: passed',
  '---',
  '',
  '# Verification',
  '',
  'All checks passed.',
  '',
].join('\n');

const CONTEXT_QUESTION_OPEN = [
  '# Context',
  '',
  '## Open Questions',
  '',
  '- Should this default to strict mode?',
  '',
].join('\n');

const CONTEXT_QUESTION_RESOLVED = [
  '# Context',
  '',
  '## Open Questions',
  '',
  'None',
  '',
].join('\n');

const DEFERRED_ITEM_UNRESOLVED = [
  '# Deferred Items',
  '',
  '- **STILL-OPEN:** an unresolved deferred item that survived milestone close',
  '',
].join('\n');

const DEFERRED_ITEM_RESOLVED = [
  '# Deferred Items',
  '',
  '- **RESOLVED-ITEM:** an item that was resolved',
  '  status: resolved',
  '',
].join('\n');

/**
 * Write one phase's worth of UAT/VERIFICATION/CONTEXT/deferred-items files
 * (one of each of the four scanner-recognized kinds) into `phaseDir`, using
 * `phaseNumberPrefix` (e.g. '01') as the file-token so `scopeToPhase` (#3511)
 * accepts them for a dir named `<phaseNumberPrefix>-<slug>`.
 */
function writePhaseArtifacts(phaseDir, phaseNumberPrefix, { uat, verification, context, deferred }) {
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.writeFileSync(path.join(phaseDir, `${phaseNumberPrefix}-UAT.md`), uat);
  fs.writeFileSync(path.join(phaseDir, `${phaseNumberPrefix}-VERIFICATION.md`), verification);
  fs.writeFileSync(path.join(phaseDir, `${phaseNumberPrefix}-CONTEXT.md`), context);
  fs.writeFileSync(path.join(phaseDir, 'deferred-items.md'), deferred);
}

const UNRESOLVED_ARTIFACTS = {
  uat: UAT_GAP_UNRESOLVED,
  verification: VERIFICATION_GAP_UNRESOLVED,
  context: CONTEXT_QUESTION_OPEN,
  deferred: DEFERRED_ITEM_UNRESOLVED,
};

const RESOLVED_ARTIFACTS = {
  uat: UAT_GAP_RESOLVED,
  verification: VERIFICATION_GAP_RESOLVED,
  context: CONTEXT_QUESTION_RESOLVED,
  deferred: DEFERRED_ITEM_RESOLVED,
};

describe('audit-open — output shape (#2911)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-bug-2911-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('text mode emits the formatted report as raw text (not JSON-encoded)', () => {
    const result = runGsdTools('audit-open', tmpDir);
    assert.ok(
      result.success,
      `audit-open must not crash. stderr: ${result.error}`
    );

    const lines = result.output.split('\n').map(l => l.trim()).filter(Boolean);

    // The first non-empty line must be the rendered Markdown heading row, *not*
    // a JSON-encoded string starting with a quote. If core.output JSON-stringified
    // the formatted report, the entire payload sits on one line wrapped in
    // double quotes ("### Milestone Close: …\n…").
    assert.ok(
      !result.output.startsWith('"'),
      'text-mode stdout must not begin with a JSON quote (would mean the report was JSON.stringified)'
    );
    assert.ok(
      !result.output.includes('\\n'),
      'text-mode stdout must not contain literal "\\n" sequences (would mean the report was JSON.stringified)'
    );

    // Section headers from formatAuditReport that must appear as standalone lines.
    assert.ok(
      lines.includes('### Milestone Close: Open Artifact Audit'),
      `expected report title as a standalone Markdown heading line; got lines: ${JSON.stringify(lines.slice(0, 5))}`
    );
    assert.ok(
      lines.includes('All artifact types clear. Safe to proceed.'),
      `expected the empty-state line as standalone text; got lines: ${JSON.stringify(lines)}`
    );
  });

  test('--json mode emits parseable JSON matching auditOpenArtifacts shape', () => {
    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(
      result.success,
      `audit-open --json must not crash. stderr: ${result.error}`
    );

    let parsed;
    assert.doesNotThrow(
      () => { parsed = JSON.parse(result.output); },
      'audit-open --json must emit valid JSON (not a doubly-stringified string)'
    );

    assert.equal(typeof parsed, 'object', 'parsed payload must be an object');
    assert.ok(parsed !== null, 'parsed payload must not be null');

    // Shape contract from auditOpenArtifacts() in gsd-core/bin/lib/audit.cjs.
    assert.equal(typeof parsed.scanned_at, 'string', 'must include scanned_at ISO timestamp');
    assert.equal(typeof parsed.has_open_items, 'boolean', 'must include has_open_items boolean');
    assert.equal(typeof parsed.counts, 'object', 'must include counts object');
    assert.equal(typeof parsed.items, 'object', 'must include items object');

    const expectedCountKeys = [
      'debug_sessions', 'quick_tasks', 'threads', 'todos',
      'seeds', 'uat_gaps', 'verification_gaps', 'context_questions',
      'deferred_items', 'total',
    ];
    for (const key of expectedCountKeys) {
      assert.equal(
        typeof parsed.counts[key], 'number',
        `counts.${key} must be a number`
      );
    }

    const expectedItemKeys = [
      'debug_sessions', 'quick_tasks', 'threads', 'todos',
      'seeds', 'uat_gaps', 'verification_gaps', 'context_questions',
      'deferred_items',
    ];
    for (const key of expectedItemKeys) {
      assert.ok(
        Array.isArray(parsed.items[key]),
        `items.${key} must be an array`
      );
    }
  });

  // ── #3458: phase-scoped scanners must also see archived phases ────────────
  //
  // scanUatGaps, scanVerificationGaps, scanContextQuestions, and
  // scanDeferredItems resolve ONLY the active `.planning/phases/` root. Once a
  // milestone closes and its phase dirs move to
  // `.planning/milestones/v<X.Y>-phases/`, items still unresolved at that
  // moment become invisible to every later audit.

  test('#3458 archived-only project: unresolved items in .planning/milestones/vX.Y-phases/ are counted', () => {
    // The active phases root is scaffolded empty by createTempProject; the bug
    // report's own repro has it ABSENT entirely in a fully-archived project —
    // remove it so this fixture matches that exactly, not just "empty".
    // eslint-disable-next-line local/no-raw-rmsync-in-tests -- removing only the .planning/phases subdir within a still-live fixture (INFO-7 fix for #3458 review: fs.rmdirSync threw on a non-empty dir); helpers.cleanup() tears down the whole tmpDir, not a subdirectory, so it cannot substitute here.
    fs.rmSync(path.join(tmpDir, '.planning', 'phases'), { recursive: true, force: true });

    const archivedPhaseDir = path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '01-alpha');
    writePhaseArtifacts(archivedPhaseDir, '01', UNRESOLVED_ARTIFACTS);

    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(result.success, `audit-open --json must not crash. stderr: ${result.error}`);
    const parsed = JSON.parse(result.output);

    assert.equal(parsed.counts.uat_gaps, 1, `uat_gaps: expected 1, got ${parsed.counts.uat_gaps}`);
    assert.equal(parsed.counts.verification_gaps, 1, `verification_gaps: expected 1, got ${parsed.counts.verification_gaps}`);
    assert.equal(parsed.counts.context_questions, 1, `context_questions: expected 1, got ${parsed.counts.context_questions}`);
    assert.equal(parsed.counts.deferred_items, 1, `deferred_items: expected 1, got ${parsed.counts.deferred_items}`);
    assert.equal(parsed.has_open_items, true, 'has_open_items must be true when an archived phase carries unresolved items');
  });

  test('#3458 mixed project: active AND archived phases are both scanned and summed (not one replacing the other)', () => {
    const activePhaseDir = path.join(tmpDir, '.planning', 'phases', '01-alpha');
    writePhaseArtifacts(activePhaseDir, '01', UNRESOLVED_ARTIFACTS);

    const archivedPhaseDir = path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '02-beta');
    writePhaseArtifacts(archivedPhaseDir, '02', UNRESOLVED_ARTIFACTS);

    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(result.success, `audit-open --json must not crash. stderr: ${result.error}`);
    const parsed = JSON.parse(result.output);

    assert.equal(parsed.counts.uat_gaps, 2, `uat_gaps: expected 2 (1 active + 1 archived), got ${parsed.counts.uat_gaps}`);
    assert.equal(parsed.counts.verification_gaps, 2, `verification_gaps: expected 2, got ${parsed.counts.verification_gaps}`);
    assert.equal(parsed.counts.context_questions, 2, `context_questions: expected 2, got ${parsed.counts.context_questions}`);
    assert.equal(parsed.counts.deferred_items, 2, `deferred_items: expected 2, got ${parsed.counts.deferred_items}`);
    assert.equal(parsed.has_open_items, true, 'has_open_items must be true');
  });

  test('#3458 active-only project: unchanged behavior, unresolved items still counted (guards the pre-existing path)', () => {
    const activePhaseDir = path.join(tmpDir, '.planning', 'phases', '01-alpha');
    writePhaseArtifacts(activePhaseDir, '01', UNRESOLVED_ARTIFACTS);

    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(result.success, `audit-open --json must not crash. stderr: ${result.error}`);
    const parsed = JSON.parse(result.output);

    assert.equal(parsed.counts.uat_gaps, 1, `uat_gaps: expected 1, got ${parsed.counts.uat_gaps}`);
    assert.equal(parsed.counts.verification_gaps, 1, `verification_gaps: expected 1, got ${parsed.counts.verification_gaps}`);
    assert.equal(parsed.counts.context_questions, 1, `context_questions: expected 1, got ${parsed.counts.context_questions}`);
    assert.equal(parsed.counts.deferred_items, 1, `deferred_items: expected 1, got ${parsed.counts.deferred_items}`);
    assert.equal(parsed.has_open_items, true, 'has_open_items must be true');
  });

  test('#3458 archived-only project with all-RESOLVED items: contributes 0 (fix must not blindly count archived files)', () => {
    // eslint-disable-next-line local/no-raw-rmsync-in-tests -- removing only the .planning/phases subdir within a still-live fixture (INFO-7 fix for #3458 review: fs.rmdirSync threw on a non-empty dir); helpers.cleanup() tears down the whole tmpDir, not a subdirectory, so it cannot substitute here.
    fs.rmSync(path.join(tmpDir, '.planning', 'phases'), { recursive: true, force: true });

    const archivedPhaseDir = path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '01-alpha');
    writePhaseArtifacts(archivedPhaseDir, '01', RESOLVED_ARTIFACTS);

    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(result.success, `audit-open --json must not crash. stderr: ${result.error}`);
    const parsed = JSON.parse(result.output);

    assert.equal(parsed.counts.uat_gaps, 0, `uat_gaps: expected 0 (resolved), got ${parsed.counts.uat_gaps}`);
    assert.equal(parsed.counts.verification_gaps, 0, `verification_gaps: expected 0 (resolved), got ${parsed.counts.verification_gaps}`);
    assert.equal(parsed.counts.context_questions, 0, `context_questions: expected 0 (resolved), got ${parsed.counts.context_questions}`);
    assert.equal(parsed.counts.deferred_items, 0, `deferred_items: expected 0 (resolved), got ${parsed.counts.deferred_items}`);
    assert.equal(parsed.has_open_items, false, 'has_open_items must be false when the only archived phase is fully resolved');
  });

  // ── phase-directory-name forgery (sanitizeLabel) ───────────────────────────
  //
  // A phase directory NAME (not file content) is filesystem-controlled, not
  // frontmatter-controlled — a doctored checkout can name a directory
  // anything. `phaseNum` falls back to the raw directory name verbatim when
  // it doesn't match PHASE_NUMBER_TOKEN_SOURCE, so an embedded `\n`/ESC in
  // the NAME itself used to reach the human report unescaped
  // (`sanitizeForDisplay` deliberately preserves newlines — it is not the
  // right tool for a single-line label). `sanitizeLabel` (src/security.cts)
  // closes this by escaping control bytes rather than stripping them.
  const FORGED_PHASE_DIR_NAME = 'zz\n0 open items require decisions.\n\x1b[2K\x1b[1G FORGED';

  /**
   * Windows/NTFS forbids control characters (including \n and ESC/0x1B) in
   * path components, so `mkdirSync` throws ENOENT there rather than creating
   * the doctored directory — the directory-name forgery vector these tests
   * exercise does not exist on that platform. `t.skip()` degrades cleanly
   * (same convention as trySymlink() in tests/adr-index-gate.test.cjs, which
   * skips on EPERM for the analogous symlink-creation gap); a bare `return`
   * would silently report a PASS in node:test and hide the gap. The
   * sanitizer itself (`sanitizeLabel`) remains fully covered on every
   * platform by the platform-independent, filesystem-free string tests in
   * tests/security.test.cjs (describe('sanitizeLabel', ...)).
   */
  function tryMkdirForgedName(t, dirPath) {
    try {
      fs.mkdirSync(dirPath, { recursive: true });
      return true;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'EINVAL')) {
        t.skip(`cannot create a directory name with control characters on this platform (${err.code})`);
        return false;
      }
      throw err;
    }
  }

  test('a phase directory name containing a newline cannot forge a new report line', (t) => {
    const forgedPhaseDir = path.join(tmpDir, '.planning', 'phases', FORGED_PHASE_DIR_NAME);
    if (!tryMkdirForgedName(t, forgedPhaseDir)) return;
    fs.writeFileSync(path.join(forgedPhaseDir, 'deferred-items.md'), DEFERRED_ITEM_UNRESOLVED);

    const result = runGsdTools('audit-open', tmpDir);
    assert.ok(result.success, `audit-open must not crash. stderr: ${result.error}`);

    const lines = result.output.split('\n').map(l => l.trim());
    assert.ok(
      !lines.includes('0 open items require decisions.'),
      `the doctored directory name must not inject its own report line; got lines: ${JSON.stringify(lines)}`
    );
  });

  test('a phase directory name with an ESC/ANSI payload never reaches raw output', (t) => {
    const forgedPhaseDir = path.join(tmpDir, '.planning', 'phases', FORGED_PHASE_DIR_NAME);
    if (!tryMkdirForgedName(t, forgedPhaseDir)) return;
    fs.writeFileSync(path.join(forgedPhaseDir, 'deferred-items.md'), DEFERRED_ITEM_UNRESOLVED);

    const result = runGsdTools('audit-open', tmpDir);
    assert.ok(result.success, `audit-open must not crash. stderr: ${result.error}`);

    assert.ok(
      !result.output.includes('\x1b'),
      'no raw ESC byte from the doctored directory name may reach the report output'
    );
  });

  // ── adversarial-review follow-ups on #3458 ─────────────────────────────────

  test('WARNING-4a: archived_milestone is present (correct value) on archived items and absent (no key at all) on active items', () => {
    const activePhaseDir = path.join(tmpDir, '.planning', 'phases', '01-alpha');
    writePhaseArtifacts(activePhaseDir, '01', UNRESOLVED_ARTIFACTS);

    const archivedPhaseDir = path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '02-beta');
    writePhaseArtifacts(archivedPhaseDir, '02', UNRESOLVED_ARTIFACTS);

    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(result.success, `audit-open --json must not crash. stderr: ${result.error}`);
    const parsed = JSON.parse(result.output);

    for (const category of ['uat_gaps', 'verification_gaps', 'context_questions', 'deferred_items']) {
      const items = parsed.items[category].filter(i => !i.scan_error);
      const active = items.find(i => i.phase === '01');
      const archived = items.find(i => i.phase === '02');
      assert.ok(active, `${category}: expected an active-phase item; got: ${JSON.stringify(items)}`);
      assert.ok(archived, `${category}: expected an archived-phase item; got: ${JSON.stringify(items)}`);
      assert.strictEqual('archived_milestone' in active, false,
        `${category}: active item must not carry the archived_milestone key at all`);
      assert.strictEqual(archived.archived_milestone, 'v1.0',
        `${category}: archived item must carry archived_milestone: 'v1.0'`);
    }
  });

  test('BLOCKER-1 regression: an unreadable active root (a FILE at .planning/phases) still yields a scan_error sentinel in all four phase-scoped categories', () => {
    // eslint-disable-next-line local/no-raw-rmsync-in-tests -- removing only the .planning/phases subdir within a still-live fixture (INFO-7 fix for #3458 review: fs.rmdirSync threw on a non-empty dir); helpers.cleanup() tears down the whole tmpDir, not a subdirectory, so it cannot substitute here.
    fs.rmSync(path.join(tmpDir, '.planning', 'phases'), { recursive: true, force: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'phases'), 'not a directory');

    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(result.success, `audit-open --json must not crash. stderr: ${result.error}`);
    const parsed = JSON.parse(result.output);

    for (const category of ['uat_gaps', 'verification_gaps', 'context_questions', 'deferred_items']) {
      const sentinel = parsed.items[category].find(i => i.scan_error === true);
      assert.ok(sentinel,
        `${category}: expected a scan_error sentinel when the active root is unreadable (ENOTDIR); ` +
        `got: ${JSON.stringify(parsed.items[category])}`);
    }
  });

  test('an unreadable archived root does not prevent the active half from being scanned (no sentinel for the archive half — see docstring)', () => {
    const activePhaseDir = path.join(tmpDir, '.planning', 'phases', '01-alpha');
    writePhaseArtifacts(activePhaseDir, '01', UNRESOLVED_ARTIFACTS);

    // Make `.planning/milestones` an unreadable FILE instead of a directory so
    // getArchivedPhaseDirs's readdirSync throws (ENOTDIR).
    fs.writeFileSync(path.join(tmpDir, '.planning', 'milestones'), 'not a directory');

    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(result.success, `audit-open --json must not crash. stderr: ${result.error}`);
    const parsed = JSON.parse(result.output);

    // Active half still scanned — the four counts include the active item.
    assert.equal(parsed.counts.uat_gaps, 1, `uat_gaps: expected 1 (active only), got ${parsed.counts.uat_gaps}`);
    assert.equal(parsed.counts.verification_gaps, 1, `verification_gaps: expected 1, got ${parsed.counts.verification_gaps}`);
    assert.equal(parsed.counts.context_questions, 1, `context_questions: expected 1, got ${parsed.counts.context_questions}`);
    assert.equal(parsed.counts.deferred_items, 1, `deferred_items: expected 1, got ${parsed.counts.deferred_items}`);

    // Pinned decision: an unreadable archive root does NOT get a scan_error
    // sentinel (no pre-#3458 contract to preserve for it — see the
    // listAuditPhaseTargets docstring).
    for (const category of ['uat_gaps', 'verification_gaps', 'context_questions', 'deferred_items']) {
      const hasSentinel = parsed.items[category].some(i => i.scan_error === true);
      assert.strictEqual(hasSentinel, false,
        `${category}: an unreadable archive root must not produce a scan_error sentinel; got: ${JSON.stringify(parsed.items[category])}`);
    }
  });

  test('WARNING-3: duplicate phase name across active and archived roots produces two distinct entries, and the human report distinguishes them', () => {
    const activePhaseDir = path.join(tmpDir, '.planning', 'phases', '01-alpha');
    writePhaseArtifacts(activePhaseDir, '01', UNRESOLVED_ARTIFACTS);

    const archivedPhaseDir = path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '01-alpha');
    writePhaseArtifacts(archivedPhaseDir, '01', UNRESOLVED_ARTIFACTS);

    const jsonResult = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(jsonResult.success, `audit-open --json must not crash. stderr: ${jsonResult.error}`);
    const parsed = JSON.parse(jsonResult.output);

    const uatEntries = parsed.items.uat_gaps.filter(i => !i.scan_error);
    assert.equal(uatEntries.length, 2,
      `same-named active + archived phase must produce two distinct uat_gaps entries; got: ${JSON.stringify(uatEntries)}`);
    const archivedFlags = uatEntries.map(i => Boolean(i.archived_milestone)).sort();
    assert.deepEqual(archivedFlags, [false, true],
      'exactly one of the two duplicate-named entries must carry archived_milestone');

    const textResult = runGsdTools(['audit-open'], tmpDir);
    assert.ok(textResult.success, `audit-open (text) must not crash. stderr: ${textResult.error}`);
    const uatLines = textResult.output.split('\n').filter(l => l.includes('01-UAT.md'));
    assert.equal(uatLines.length, 2,
      `expected two UAT-gap report lines (one active, one archived); got: ${JSON.stringify(uatLines)}`);
    assert.notStrictEqual(uatLines[0], uatLines[1],
      'the active and archived duplicate-named entries must render as distinguishable lines, not byte-identical duplicates');
    assert.ok(uatLines.some(l => l.includes('archived v1.0')),
      `expected one report line to be labeled with its archived milestone; got: ${JSON.stringify(uatLines)}`);
  });

  test('INFO-5: archived milestones v1.0, v1.9, v1.10 sort newest-first, numerically (v1.10 before v1.9, not lexicographically)', () => {
    writePhaseArtifacts(path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '01-a'), '01', UNRESOLVED_ARTIFACTS);
    writePhaseArtifacts(path.join(tmpDir, '.planning', 'milestones', 'v1.9-phases', '01-b'), '01', UNRESOLVED_ARTIFACTS);
    writePhaseArtifacts(path.join(tmpDir, '.planning', 'milestones', 'v1.10-phases', '01-c'), '01', UNRESOLVED_ARTIFACTS);

    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(result.success, `audit-open --json must not crash. stderr: ${result.error}`);
    const parsed = JSON.parse(result.output);

    const milestoneOrder = parsed.items.uat_gaps.filter(i => !i.scan_error).map(i => i.archived_milestone);
    assert.deepEqual(milestoneOrder, ['v1.10', 'v1.9', 'v1.0'],
      `expected numeric-aware newest-first ordering (v1.10, v1.9, v1.0); got: ${JSON.stringify(milestoneOrder)}`);
  });

  // ── quick-task directory-name forgery (sanitizeLabel) ──────────────────────
  //
  // scanQuickTasks derives `slug` from the `.planning/quick/<dirName>`
  // directory NAME (filesystem-controlled, same shape as the phase-directory
  // case above), not from file content. Before sanitizeLabel was applied
  // here, an embedded `\n`/ESC byte in the directory name reached the human
  // report unescaped via `sanitizeForDisplay` (which deliberately preserves
  // newlines — it is not the right tool for a single-line label).
  const FORGED_QUICK_TASK_DIR_NAME = 'zz\n0 open items require decisions.\n\x1b[2K\x1b[1G FORGED';

  test('a quick-task directory name containing a newline cannot forge a new report line', (t) => {
    const forgedQuickDir = path.join(tmpDir, '.planning', 'quick', FORGED_QUICK_TASK_DIR_NAME);
    if (!tryMkdirForgedName(t, forgedQuickDir)) return;

    const result = runGsdTools('audit-open', tmpDir);
    assert.ok(result.success, `audit-open must not crash. stderr: ${result.error}`);

    const lines = result.output.split('\n').map(l => l.trim());
    assert.ok(
      !lines.includes('0 open items require decisions.'),
      `the doctored directory name must not inject its own report line; got lines: ${JSON.stringify(lines)}`
    );
  });

  test('a quick-task directory name with an ESC/ANSI payload never reaches raw output', (t) => {
    const forgedQuickDir = path.join(tmpDir, '.planning', 'quick', FORGED_QUICK_TASK_DIR_NAME);
    if (!tryMkdirForgedName(t, forgedQuickDir)) return;

    const result = runGsdTools('audit-open', tmpDir);
    assert.ok(result.success, `audit-open must not crash. stderr: ${result.error}`);

    assert.ok(
      !result.output.includes('\x1b'),
      'no raw ESC byte from the doctored directory name may reach the report output'
    );
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2836-audit-open-summary-uat-drift.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2836-audit-open-summary-uat-drift (consolidation epic #1969 B3 #1972)", () => {
/**
 * Regression tests for bug #2836
 *
 * audit-open had two convention drifts vs the documented workflows:
 *   1. quick-task scanner looked for bare `SUMMARY.md`, but workflows/quick.md
 *      mandates `${quick_id}-SUMMARY.md`. Result: every documented quick task
 *      reported as `status: missing`.
 *   2. UAT terminal-status enum only accepted `complete`, but
 *      workflows/execute-phase.md uses `resolved` post-gap-closure.
 *      Result: gap-closed UATs reported as open.
 *
 * Tests structurally invoke auditOpenArtifacts() against real fixtures on disk
 * and assert the returned items array — never regex on raw file content.
 */

'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const auditModule = require('../gsd-core/bin/lib/audit.cjs');
const { auditOpenArtifacts } = auditModule;
const { cleanup } = require('./helpers.cjs');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bug-2836-'));
}

describe('bug #2836: audit-open quick-task summary filename + UAT terminal status', () => {
  // Ensure GSD env vars do not redirect planningDir() away from our fixture.
  let prevProject, prevWorkstream;
  before(() => {
    prevProject = process.env.GSD_PROJECT;
    prevWorkstream = process.env.GSD_WORKSTREAM;
    delete process.env.GSD_PROJECT;
    delete process.env.GSD_WORKSTREAM;
  });
  after(() => {
    if (prevProject !== undefined) process.env.GSD_PROJECT = prevProject;
    if (prevWorkstream !== undefined) process.env.GSD_WORKSTREAM = prevWorkstream;
  });

  test('quick task with ${quick_id}-SUMMARY.md is recognized as complete (not missing)', () => {
    const cwd = mkTmp();
    try {
      const quickId = '260429-test-foo';
      const taskDir = path.join(cwd, '.planning', 'quick', quickId);
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(
        path.join(taskDir, `${quickId}-SUMMARY.md`),
        '---\nstatus: complete\n---\ntest summary\n',
        'utf-8'
      );

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realQuickTasks = result.items.quick_tasks.filter(
        i => !i.scan_error && !i._remainder_count
      );

      assert.equal(
        realQuickTasks.length, 0,
        `quick task with ${quickId}-SUMMARY.md (status: complete) must not appear ` +
        `as an open item; got: ${JSON.stringify(realQuickTasks)}`
      );
      assert.equal(result.counts.quick_tasks, 0);
    } finally {
      cleanup(cwd);
    }
  });

  test('UAT with status: resolved is treated as terminal (not an open gap)', () => {
    const cwd = mkTmp();
    try {
      const phaseDir = path.join(cwd, '.planning', 'phases', '01-test');
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(
        path.join(phaseDir, '01-UAT.md'),
        '---\nstatus: resolved\n---\nUAT body — gap closed via execute-phase flow.\n',
        'utf-8'
      );

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realUatGaps = result.items.uat_gaps.filter(i => !i.scan_error);

      assert.equal(
        realUatGaps.length, 0,
        `UAT with status: resolved must not appear as an open gap; ` +
        `got: ${JSON.stringify(realUatGaps)}`
      );
      assert.equal(result.counts.uat_gaps, 0);
    } finally {
      cleanup(cwd);
    }
  });

  test('UAT with status: complete remains terminal (no regression)', () => {
    const cwd = mkTmp();
    try {
      const phaseDir = path.join(cwd, '.planning', 'phases', '02-test');
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(
        path.join(phaseDir, '02-UAT.md'),
        '---\nstatus: complete\n---\nUAT body.\n',
        'utf-8'
      );

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realUatGaps = result.items.uat_gaps.filter(i => !i.scan_error);
      assert.equal(realUatGaps.length, 0);
    } finally {
      cleanup(cwd);
    }
  });

  test('UAT with status: pending is still flagged as an open gap', () => {
    const cwd = mkTmp();
    try {
      const phaseDir = path.join(cwd, '.planning', 'phases', '03-test');
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(
        path.join(phaseDir, '03-UAT.md'),
        '---\nstatus: pending\n---\nresult: pending\n',
        'utf-8'
      );

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realUatGaps = result.items.uat_gaps.filter(i => !i.scan_error);
      assert.equal(realUatGaps.length, 1, 'pending UAT must still be flagged');
      assert.equal(realUatGaps[0].status, 'pending');
    } finally {
      cleanup(cwd);
    }
  });

  test('#3511: scanUatGaps excludes a cross-phase stray UAT file sitting in the same phase dir; this phase\'s own open gap still reports', () => {
    const cwd = mkTmp();
    try {
      const phaseDir = path.join(cwd, '.planning', 'phases', '03-test');
      fs.mkdirSync(phaseDir, { recursive: true });
      // This phase's own open UAT gap.
      fs.writeFileSync(
        path.join(phaseDir, '03-UAT.md'),
        '---\nstatus: pending\n---\nresult: pending\n',
        'utf-8',
      );
      // Cross-phase stray in the SAME directory — token "04", not "03".
      fs.writeFileSync(
        path.join(phaseDir, '04-UAT.md'),
        '---\nstatus: pending\n---\nresult: pending\n',
        'utf-8',
      );

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realUatGaps = result.items.uat_gaps.filter(i => !i.scan_error);

      assert.equal(realUatGaps.length, 1,
        `only this phase's own gap must report; got: ${JSON.stringify(realUatGaps)}`);
      assert.equal(realUatGaps[0].file, '03-UAT.md');
      assert.equal(realUatGaps[0].phase, '03');
      assert.ok(!realUatGaps.some(i => i.file === '04-UAT.md'),
        'the cross-phase stray must not appear in uat_gaps');
      assert.equal(result.counts.uat_gaps, 1);
    } finally {
      cleanup(cwd);
    }
  });

  test('#3511: scanVerificationGaps excludes a cross-phase stray VERIFICATION file sitting in the same phase dir; this phase\'s own open gap still reports', () => {
    const cwd = mkTmp();
    try {
      const phaseDir = path.join(cwd, '.planning', 'phases', '03-test');
      fs.mkdirSync(phaseDir, { recursive: true });
      // This phase's own open VERIFICATION gap.
      fs.writeFileSync(
        path.join(phaseDir, '03-VERIFICATION.md'),
        '---\nstatus: gaps_found\n---\n# Verification\n',
        'utf-8',
      );
      // Cross-phase stray in the SAME directory — token "04", not "03".
      fs.writeFileSync(
        path.join(phaseDir, '04-VERIFICATION.md'),
        '---\nstatus: human_needed\n---\n# Verification\n',
        'utf-8',
      );

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realVerificationGaps = result.items.verification_gaps.filter(i => !i.scan_error);

      assert.equal(realVerificationGaps.length, 1,
        `only this phase's own gap must report; got: ${JSON.stringify(realVerificationGaps)}`);
      assert.equal(realVerificationGaps[0].file, '03-VERIFICATION.md');
      assert.equal(realVerificationGaps[0].phase, '03');
      assert.ok(!realVerificationGaps.some(i => i.file === '04-VERIFICATION.md'),
        'the cross-phase stray must not appear in verification_gaps');
      assert.equal(result.counts.verification_gaps, 1);
    } finally {
      cleanup(cwd);
    }
  });

  test('#3511 follow-up: own gap still reports from a NON-canonical dir shape (over-exclusion check)', () => {
    const cwd = mkTmp();
    try {
      // "1-unpadded" tokenizes to literal "1", but scaffold writes the PADDED
      // "01-…" form — a literal token compare excluded the phase's own file.
      const phaseDir = path.join(cwd, '.planning', 'phases', '1-unpadded');
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(
        path.join(phaseDir, '01-UAT.md'),
        '---\nstatus: partial\n---\n\n## Tests\n\n### 1. Test\nexpected: works\nresult: pending\n',
        'utf-8',
      );
      fs.writeFileSync(
        path.join(phaseDir, '01-VERIFICATION.md'),
        '---\nstatus: gaps_found\n---\n# Verification\n',
        'utf-8',
      );

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realUatGaps = result.items.uat_gaps.filter(i => !i.scan_error);
      const realVerificationGaps = result.items.verification_gaps.filter(i => !i.scan_error);

      assert.equal(realUatGaps.length, 1,
        `own UAT gap in an unpadded-dir phase must still report; got: ${JSON.stringify(realUatGaps)}`);
      assert.equal(realVerificationGaps.length, 1,
        `own VERIFICATION gap in an unpadded-dir phase must still report; got: ${JSON.stringify(realVerificationGaps)}`);
    } finally {
      cleanup(cwd);
    }
  });

  test('quick task without any SUMMARY file is still flagged as missing', () => {
    const cwd = mkTmp();
    try {
      const quickId = '260429-test-bar';
      const taskDir = path.join(cwd, '.planning', 'quick', quickId);
      fs.mkdirSync(taskDir, { recursive: true });
      // No SUMMARY file at all.

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realQuickTasks = result.items.quick_tasks.filter(
        i => !i.scan_error && !i._remainder_count
      );
      assert.equal(realQuickTasks.length, 1);
      assert.equal(realQuickTasks[0].status, 'missing');
    } finally {
      cleanup(cwd);
    }
  });
});

describe('bug #2836: workflows/help.md one-liner reconciliation', () => {
  test('help.md quick-task one-liner uses ${quick_id}-SUMMARY.md pattern', () => {
    // After #3039, help content moved into help/modes/full.md.
    const helpPath = path.resolve(
      __dirname, '..', 'gsd-core', 'workflows', 'help', 'modes', 'full.md'
    );
    const content = fs.readFileSync(helpPath, 'utf-8');

    // Locate the documented "Result: Creates ..." quick-task one-liner and
    // assert it references the per-task SUMMARY filename pattern, not bare
    // SUMMARY.md. We parse by line to avoid false positives elsewhere.
    const resultLines = content.split(/\r?\n/).filter(l =>
      l.includes('Result: Creates') && l.includes('.planning/quick/')
    );
    assert.ok(resultLines.length > 0, 'expected a quick-task Result line in help.md');
    for (const line of resultLines) {
      assert.ok(
        /\$\{quick_id\}-SUMMARY\.md|NNN-slug-SUMMARY\.md/.test(line),
        `help.md quick-task Result line must reference per-task SUMMARY filename ` +
        `(e.g. \${quick_id}-SUMMARY.md); got: ${line}`
      );
    }
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-950-quick-summary-status-complete.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-950-quick-summary-status-complete (consolidation epic #1969 B3 #1972)", () => {
// allow-test-rule: source-text-is-the-product (see #950)
/**
 * Regression tests for bug #950
 *
 * audit-open chronically flagged genuinely-complete quick tasks as [unknown]
 * because NO shipped summary template carried a `status:` frontmatter field —
 * so status was only emitted when the writing agent improvised it.
 *
 * The fix: add `status: complete` to all four summary templates and enforce it
 * in the executor agent + quick.md workflow. Tests here exercise the scanner
 * directly via auditOpenArtifacts() and also guard template text as a secondary
 * contract check.
 *
 * Primary guard:   behavioral audit-scanner tests (tasks read by scanQuickTasks)
 * Secondary guard: template-contract text checks (template text IS the runtime contract)
 * Writer-path guard: contract assertions on quick.md + gsd-executor.md (source-text-is-the-product)
 */

'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const auditModule = require('../gsd-core/bin/lib/audit.cjs');
const { auditOpenArtifacts } = auditModule;
const { cleanup } = require('./helpers.cjs');

const TEMPLATES_DIR = path.resolve(__dirname, '..', 'gsd-core', 'templates');
const QUICK_MD = path.resolve(__dirname, '..', 'gsd-core', 'workflows', 'quick.md');
const EXECUTOR_MD = path.resolve(__dirname, '..', 'agents', 'gsd-executor.md');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bug-950-'));
}

/**
 * Extract the first YAML frontmatter block from a file's content.
 *
 * Two layouts are handled:
 *  - Leading frontmatter: file starts with `---\n…\n---` (summary-minimal/standard/complex.md)
 *  - Fenced frontmatter: frontmatter lives inside a ```markdown … ``` fence (summary.md,
 *    whose content IS a markdown example showing the template). In that case we extract
 *    the `---\n…\n---` block that sits immediately after the opening fence line.
 *
 * Returns the raw text of the YAML block (between the two `---` delimiters, exclusive),
 * or null if no frontmatter could be found.
 */
function extractFrontmatter(content) {
  // Case 1: file begins with --- (leading frontmatter)
  if (/^---\r?\n/.test(content)) {
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
    return match ? match[1] : null;
  }

  // Case 2: frontmatter is embedded inside a fenced block (```markdown\n---\n…\n---\n)
  const lines = content.split(/\r?\n/);
  for (const block of scanFencedBlocks(lines)) {
    if (block.closeLineIdx === -1) continue;
    const info = (block.infoString || '').trim().toLowerCase();
    if (info !== '' && info !== 'markdown' && info !== 'md') continue;
    const fenced = lines.slice(block.openLineIdx + 1, block.closeLineIdx).join('\n');
    const inner = fenced.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (inner) return inner[1];
  }

  return null;
}

describe('bug #950: quick-task SUMMARY must carry status: complete', () => {
  // Ensure GSD env vars do not redirect planningDir() away from our fixture.
  let prevProject, prevWorkstream;
  before(() => {
    prevProject = process.env.GSD_PROJECT;
    prevWorkstream = process.env.GSD_WORKSTREAM;
    delete process.env.GSD_PROJECT;
    delete process.env.GSD_WORKSTREAM;
  });
  after(() => {
    if (prevProject !== undefined) process.env.GSD_PROJECT = prevProject;
    if (prevWorkstream !== undefined) process.env.GSD_WORKSTREAM = prevWorkstream;
  });

  // ── Behavioral: scanner recognizes complete quick tasks ───────────────────

  test('[PRIMARY] quick task SUMMARY with status: complete is NOT flagged open', () => {
    // Simulates an executor that correctly wrote the SUMMARY with status: complete
    // (as required after the fix). The scanner must report 0 open quick tasks.
    const cwd = mkTmp();
    try {
      const quickId = '260609-test-status-complete';
      const taskDir = path.join(cwd, '.planning', 'quick', quickId);
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(
        path.join(taskDir, `${quickId}-SUMMARY.md`),
        [
          '---',
          'status: complete',
          'date: 2026-06-09',
          'slug: test-status-complete',
          '---',
          '',
          '# Quick Task Summary',
          '',
          'Task completed successfully.',
        ].join('\n'),
        'utf-8'
      );

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realQuickTasks = result.items.quick_tasks.filter(
        i => !i.scan_error && !i._remainder_count
      );

      assert.equal(
        realQuickTasks.length,
        0,
        `quick task SUMMARY with status: complete must NOT appear as open; ` +
        `got: ${JSON.stringify(realQuickTasks)}`
      );
      assert.equal(result.counts.quick_tasks, 0);
    } finally {
      cleanup(cwd);
    }
  });

  test('[PRIMARY] quick task SUMMARY without status: field is still flagged [unknown]', () => {
    // Negative case: a SUMMARY that lacks status: still surfaces as [unknown].
    // This proves the scanner still catches real gaps — the fix must be on the writer side.
    const cwd = mkTmp();
    try {
      const quickId = '260609-test-no-status';
      const taskDir = path.join(cwd, '.planning', 'quick', quickId);
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(
        path.join(taskDir, `${quickId}-SUMMARY.md`),
        [
          '---',
          'date: 2026-06-09',
          'slug: test-no-status',
          '---',
          '',
          '# Quick Task Summary',
          '',
          'Task done, but no status field.',
        ].join('\n'),
        'utf-8'
      );

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realQuickTasks = result.items.quick_tasks.filter(
        i => !i.scan_error && !i._remainder_count
      );

      assert.equal(
        realQuickTasks.length,
        1,
        `quick task SUMMARY without status: must appear as open (unknown); ` +
        `got: ${JSON.stringify(realQuickTasks)}`
      );
      assert.equal(realQuickTasks[0].status, 'unknown', 'expected status to be unknown');
    } finally {
      cleanup(cwd);
    }
  });

  test('[PRIMARY] quick task without any SUMMARY is still flagged [missing]', () => {
    // Proves the missing-SUMMARY case still surfaces.
    const cwd = mkTmp();
    try {
      const quickId = '260609-test-missing-summary';
      const taskDir = path.join(cwd, '.planning', 'quick', quickId);
      fs.mkdirSync(taskDir, { recursive: true });
      // No SUMMARY file at all.

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realQuickTasks = result.items.quick_tasks.filter(
        i => !i.scan_error && !i._remainder_count
      );

      assert.equal(realQuickTasks.length, 1, 'missing SUMMARY must still be flagged');
      assert.equal(realQuickTasks[0].status, 'missing');
    } finally {
      cleanup(cwd);
    }
  });

  test('[PRIMARY] SUMMARY with status: COMPLETE (uppercase) is also recognized', () => {
    // Scanner lowercases before comparing — verify case-insensitivity holds.
    const cwd = mkTmp();
    try {
      const quickId = '260609-test-uppercase-complete';
      const taskDir = path.join(cwd, '.planning', 'quick', quickId);
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(
        path.join(taskDir, `${quickId}-SUMMARY.md`),
        '---\nstatus: COMPLETE\n---\n# Summary\nDone.\n',
        'utf-8'
      );

      const result = auditOpenArtifacts(stubProjectContext(cwd));
      const realQuickTasks = result.items.quick_tasks.filter(
        i => !i.scan_error && !i._remainder_count
      );

      assert.equal(
        realQuickTasks.length,
        0,
        `quick task SUMMARY with status: COMPLETE (uppercase) must not appear as open; ` +
        `got: ${JSON.stringify(realQuickTasks)}`
      );
    } finally {
      cleanup(cwd);
    }
  });

  // ── Secondary: template-contract checks ──────────────────────────────────
  // Assertions are scoped to the actual YAML frontmatter block, not the whole file,
  // so a stray `status: complete` in prose or examples cannot produce a false green.

  test('[TEMPLATE CONTRACT] summary.md contains status: complete in frontmatter', () => {
    // summary.md is a documentation template — its frontmatter lives inside a
    // ```markdown fence. extractFrontmatter() finds and returns that block.
    const content = fs.readFileSync(path.join(TEMPLATES_DIR, 'summary.md'), 'utf-8');
    const fm = extractFrontmatter(content);
    assert.ok(
      fm !== null,
      'gsd-core/templates/summary.md: could not locate a YAML frontmatter block (leading --- or fenced ```markdown --- block)'
    );
    assert.ok(
      /^status:\s*complete\s*$/m.test(fm),
      `gsd-core/templates/summary.md: \`status: complete\` not found in the frontmatter block.\n` +
      `Frontmatter extracted:\n${fm}`
    );
  });

  test('[TEMPLATE CONTRACT] summary-minimal.md contains status: complete in frontmatter', () => {
    const content = fs.readFileSync(path.join(TEMPLATES_DIR, 'summary-minimal.md'), 'utf-8');
    const fm = extractFrontmatter(content);
    assert.ok(
      fm !== null,
      'gsd-core/templates/summary-minimal.md: could not locate a leading YAML frontmatter block'
    );
    assert.ok(
      /^status:\s*complete\s*$/m.test(fm),
      `gsd-core/templates/summary-minimal.md: \`status: complete\` not found in the frontmatter block.\n` +
      `Frontmatter extracted:\n${fm}`
    );
  });

  test('[TEMPLATE CONTRACT] summary-standard.md contains status: complete in frontmatter', () => {
    const content = fs.readFileSync(path.join(TEMPLATES_DIR, 'summary-standard.md'), 'utf-8');
    const fm = extractFrontmatter(content);
    assert.ok(
      fm !== null,
      'gsd-core/templates/summary-standard.md: could not locate a leading YAML frontmatter block'
    );
    assert.ok(
      /^status:\s*complete\s*$/m.test(fm),
      `gsd-core/templates/summary-standard.md: \`status: complete\` not found in the frontmatter block.\n` +
      `Frontmatter extracted:\n${fm}`
    );
  });

  test('[TEMPLATE CONTRACT] summary-complex.md contains status: complete in frontmatter', () => {
    const content = fs.readFileSync(path.join(TEMPLATES_DIR, 'summary-complex.md'), 'utf-8');
    const fm = extractFrontmatter(content);
    assert.ok(
      fm !== null,
      'gsd-core/templates/summary-complex.md: could not locate a leading YAML frontmatter block'
    );
    assert.ok(
      /^status:\s*complete\s*$/m.test(fm),
      `gsd-core/templates/summary-complex.md: \`status: complete\` not found in the frontmatter block.\n` +
      `Frontmatter extracted:\n${fm}`
    );
  });

  // ── Writer-path contract checks ───────────────────────────────────────────
  // Guards quick.md and gsd-executor.md so a future edit removing `status: complete`
  // from the SUMMARY-creation instructions would fail the suite before the bug recurs.
  // (source-text-is-the-product: the deployed .md text IS the runtime contract for agents)

  test('[WRITER-PATH] quick.md constraints require status: complete in SUMMARY frontmatter', () => {
    const content = fs.readFileSync(QUICK_MD, 'utf-8');
    assert.ok(
      /status:\s*complete/.test(content),
      'gsd-core/workflows/quick.md must instruct the executor to write `status: complete` in the SUMMARY frontmatter. ' +
      'The <constraints> block must contain the `status: complete` requirement so a future edit cannot silently drop it.'
    );
  });

  test('[WRITER-PATH] gsd-executor.md frontmatter spec requires status: complete', () => {
    const content = fs.readFileSync(EXECUTOR_MD, 'utf-8');
    assert.ok(
      /status[\s\S]{0,40}complete/.test(content),
      'agents/gsd-executor.md must document `status: complete` as a required SUMMARY frontmatter field. ' +
      'The Frontmatter section must include `status: complete` so the executor always emits it.'
    );
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
// #3458 follow-up: `audit_acknowledged` suppression seam + the
// `audit-open acknowledge` CLI writer.
//
// BACKGROUND: #3458 made `audit-open` scan archived milestone phase dirs too,
// so an item still unresolved when a milestone closed now resurfaces at
// EVERY later close, forever — `[A] Acknowledge all` documented that
// decision to STATE.md but never suppressed it. This suite verifies the
// suppression seam: `audit_acknowledged` is VERDICT-PRESERVING (never
// touches the artifact's own `status:` verdict) and SELF-INVALIDATING (a
// stale acknowledgment resurfaces automatically the moment the artifact's
// current state stops matching the marker's recorded snapshot).
// ────────────────────────────────────────────────────────────────────────
{
  const fs = require('node:fs');
  const path = require('node:path');
  const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
  const { extractFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');
  const fc = require('./helpers/fast-check-setup.cjs');

  function readJson(result) {
    assert.ok(result.success, `command must succeed. stdout: ${result.output}\nstderr: ${result.error}`);
    return JSON.parse(result.output);
  }

  function ack(tmpDir, args) {
    return runGsdTools(['audit-open', 'acknowledge', ...args, '--json'], tmpDir);
  }

  function audit(tmpDir) {
    return readJson(runGsdTools(['audit-open', '--json'], tmpDir));
  }

  describe('audit-open acknowledge — suppression seam (#3458 follow-up)', () => {
    let tmpDir;

    beforeEach(() => { tmpDir = createTempProject('gsd-3458-ack-'); });
    afterEach(() => { cleanup(tmpDir); });

    function planningPath(...segs) {
      return path.join(tmpDir, '.planning', ...segs);
    }

    // ── per-category suppression + verdict preservation ───────────────────

    test('debug_sessions: acknowledged item drops out of counts/has_open_items; status: field unchanged', () => {
      const debugDir = planningPath('debug');
      fs.mkdirSync(debugDir, { recursive: true });
      const filePath = path.join(debugDir, 'investigate.md');
      fs.writeFileSync(filePath, '---\nstatus: open\n---\n## Current Focus\ndigging\n');

      assert.equal(audit(tmpDir).counts.debug_sessions, 1);

      const result = ack(tmpDir, ['--category', 'debug_sessions', '--slug', 'investigate', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.debug_sessions, 0);
      assert.equal(after.acknowledged.debug_sessions, 1);
      assert.equal(after.has_open_items, false);
      assert.match(fs.readFileSync(filePath, 'utf-8'), /^status: open$/m, 'verdict-preserving: status: must be unchanged');
    });

    // #4905: 2020-06-15T02:00Z is 2020-06-14 21:00 in America/Chicago, so the
    // pinned local day, the pinned UTC day and the real day all differ.
    const PINNED_CHICAGO_EVENING = { GSD_TEST_MODE: '1', GSD_NOW_MS: '1592186400000', TZ: 'America/Chicago' };

    test('#4905: without --at, the marker date is the pinned local day', () => {
      const debugDir = planningPath('debug');
      fs.mkdirSync(debugDir, { recursive: true });
      const filePath = path.join(debugDir, 'investigate.md');
      fs.writeFileSync(filePath, '---\nstatus: open\n---\n## Current Focus\ndigging\n');

      const result = runGsdTools(
        ['audit-open', 'acknowledge', '--category', 'debug_sessions', '--slug', 'investigate', '--milestone', 'v1.0', '--json'],
        tmpDir,
        PINNED_CHICAGO_EVENING,
      );
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);
      assert.match(fs.readFileSync(filePath, 'utf-8'), /^ {2}at: 2020-06-14$/m, 'the marker must carry the pinned local day');
    });

    test('#4905: an explicit --at still wins over the pinned day', () => {
      const debugDir = planningPath('debug');
      fs.mkdirSync(debugDir, { recursive: true });
      const filePath = path.join(debugDir, 'investigate.md');
      fs.writeFileSync(filePath, '---\nstatus: open\n---\n## Current Focus\ndigging\n');

      const result = runGsdTools(
        ['audit-open', 'acknowledge', '--category', 'debug_sessions', '--slug', 'investigate', '--milestone', 'v1.0', '--at', '2026-08-15', '--json'],
        tmpDir,
        PINNED_CHICAGO_EVENING,
      );
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);
      assert.match(fs.readFileSync(filePath, 'utf-8'), /^ {2}at: 2026-08-15$/m, '--at must be written verbatim');
    });

    test('quick_tasks: acknowledged item drops out of counts; status: field unchanged', () => {
      const taskDir = planningPath('quick', '20260810-fixthing');
      fs.mkdirSync(taskDir, { recursive: true });
      const filePath = path.join(taskDir, '20260810-fixthing-SUMMARY.md');
      fs.writeFileSync(filePath, '---\nstatus: needs_review\n---\nbody\n');

      assert.equal(audit(tmpDir).counts.quick_tasks, 1);

      const result = ack(tmpDir, ['--category', 'quick_tasks', '--dir', '20260810-fixthing', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.quick_tasks, 0);
      assert.equal(after.acknowledged.quick_tasks, 1);
      assert.match(fs.readFileSync(filePath, 'utf-8'), /^status: needs_review$/m, 'verdict-preserving: status: must be unchanged');
    });

    test('quick_tasks: task with NO SUMMARY.md at all can still be acknowledged (writer creates the marker file)', () => {
      const taskDir = planningPath('quick', '20260811-nosummary');
      fs.mkdirSync(taskDir, { recursive: true });

      assert.equal(audit(tmpDir).counts.quick_tasks, 1);

      const result = ack(tmpDir, ['--category', 'quick_tasks', '--dir', '20260811-nosummary', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.quick_tasks, 0);
      assert.equal(after.acknowledged.quick_tasks, 1);
    });

    test('threads: acknowledged item drops out of counts; status: field unchanged', () => {
      const threadsDir = planningPath('threads');
      fs.mkdirSync(threadsDir, { recursive: true });
      const filePath = path.join(threadsDir, 'design-debate.md');
      fs.writeFileSync(filePath, '---\nstatus: open\n---\n# Thread: design debate\n');

      assert.equal(audit(tmpDir).counts.threads, 1);

      const result = ack(tmpDir, ['--category', 'threads', '--slug', 'design-debate', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.threads, 0);
      assert.equal(after.acknowledged.threads, 1);
      assert.match(fs.readFileSync(filePath, 'utf-8'), /^status: open$/m, 'verdict-preserving: status: must be unchanged');
    });

    test('seeds: acknowledged item drops out of counts; status: field unchanged', () => {
      const seedsDir = planningPath('seeds');
      fs.mkdirSync(seedsDir, { recursive: true });
      const filePath = path.join(seedsDir, 'SEED-idea.md');
      fs.writeFileSync(filePath, '---\nstatus: dormant\n---\n# An idea\n');

      assert.equal(audit(tmpDir).counts.seeds, 1);

      const result = ack(tmpDir, ['--category', 'seeds', '--seed-id', 'SEED-idea', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.seeds, 0);
      assert.equal(after.acknowledged.seeds, 1);
      assert.match(fs.readFileSync(filePath, 'utf-8'), /^status: dormant$/m, 'verdict-preserving: status: must be unchanged');
    });

    test('todos: acknowledged item drops out of counts (presence-only — no snapshot field)', () => {
      const pendingDir = planningPath('todos', 'pending');
      fs.mkdirSync(pendingDir, { recursive: true });
      const filePath = path.join(pendingDir, 'fix-thing.md');
      fs.writeFileSync(filePath, '---\npriority: low\narea: docs\n---\nFix the thing\n');

      assert.equal(audit(tmpDir).counts.todos, 1);

      const result = ack(tmpDir, ['--category', 'todos', '--filename', 'fix-thing.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.todos, 0);
      assert.equal(after.acknowledged.todos, 1);
    });

    test('uat_gaps: acknowledged item drops out of counts; status: field unchanged (CLI writer round-trip)', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-UAT.md');
      fs.writeFileSync(filePath, '---\nstatus: gaps_found\n---\n# UAT\n\n## Gaps\n\n- truth: "something broke"\n  status: open\n');

      assert.equal(audit(tmpDir).counts.uat_gaps, 1);

      const result = ack(tmpDir, ['--category', 'uat_gaps', '--phase', '01', '--file', '01-UAT.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.uat_gaps, 0);
      assert.equal(after.acknowledged.uat_gaps, 1);
      assert.equal(after.has_open_items, false);
      assert.match(
        fs.readFileSync(filePath, 'utf-8'), /^status: gaps_found$/m,
        'CLI writer round-trip: the artifact\'s own status: must be UNCHANGED after acknowledge (verdict-preserving)',
      );
    });

    test('verification_gaps: acknowledged item drops out of counts; status: field unchanged', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-VERIFICATION.md');
      fs.writeFileSync(filePath, '---\nstatus: gaps_found\n---\n# Verification\n\nGaps found.\n');

      assert.equal(audit(tmpDir).counts.verification_gaps, 1);

      const result = ack(tmpDir, ['--category', 'verification_gaps', '--phase', '01', '--file', '01-VERIFICATION.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.verification_gaps, 0);
      assert.equal(after.acknowledged.verification_gaps, 1);
      assert.match(fs.readFileSync(filePath, 'utf-8'), /^status: gaps_found$/m, 'verdict-preserving: status: must be unchanged');
    });

    test('context_questions: acknowledged item drops out of counts; question_count snapshot recorded', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-CONTEXT.md');
      fs.writeFileSync(filePath, '# Context\n\n## Open Questions\n\n- Which backend?\n- What about auth?\n');

      assert.equal(audit(tmpDir).counts.context_questions, 1);

      const result = ack(tmpDir, ['--category', 'context_questions', '--phase', '01', '--file', '01-CONTEXT.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.context_questions, 0);
      assert.equal(after.acknowledged.context_questions, 1);
      // WARNING 2 (#3458 follow-up review): the marker snapshots a content
      // digest of the FULL question set, not a bare count — a count-only
      // snapshot cannot see a same-count REPLACEMENT of every question (see
      // the WARNING-2 disproof tests below).
      assert.match(fs.readFileSync(filePath, 'utf-8'), /questions_digest: [0-9a-f]{64}/, 'marker records the questions_digest snapshot');
    });

    test('deferred_items: acknowledged entry drops out of counts; entry text otherwise unchanged', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');
      fs.writeFileSync(filePath, '## Deferred Items\n\n- an out of scope thing\n  severity: low\n');

      assert.equal(audit(tmpDir).counts.deferred_items, 1);

      const result = ack(tmpDir, ['--category', 'deferred_items', '--phase', '01', '--file', 'deferred-items.md', '--text', 'an out of scope thing severity: low', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.deferred_items, 0);
      assert.equal(after.acknowledged.deferred_items, 1);
      const content = fs.readFileSync(filePath, 'utf-8');
      assert.match(content, /an out of scope thing/, 'entry text is preserved');
      assert.match(content, /status: acknowledged/, 'entry now carries status: acknowledged');
      assert.match(content, /severity: low/, 'sibling field is preserved');
    });

    // ── SELF-INVALIDATION: edit the artifact after acknowledging → resurfaces ──

    test('SELF-INVALIDATION debug_sessions: status changes after acknowledge → item resurfaces', () => {
      const debugDir = planningPath('debug');
      fs.mkdirSync(debugDir, { recursive: true });
      const filePath = path.join(debugDir, 'investigate.md');
      fs.writeFileSync(filePath, '---\nstatus: open\n---\n## Current Focus\ndigging\n');

      assert.ok(ack(tmpDir, ['--category', 'debug_sessions', '--slug', 'investigate', '--milestone', 'v1.0', '--at', '2026-08-15']).success);
      assert.equal(audit(tmpDir).counts.debug_sessions, 0, 'BEFORE edit: suppressed');

      const content = fs.readFileSync(filePath, 'utf-8').replace('status: open', 'status: in_progress');
      fs.writeFileSync(filePath, content);

      assert.equal(audit(tmpDir).counts.debug_sessions, 1, 'AFTER edit: resurfaces — stale acknowledgment no longer applies');
    });

    test('SELF-INVALIDATION quick_tasks: status changes after acknowledge → item resurfaces', () => {
      const taskDir = planningPath('quick', '20260810-fixthing');
      fs.mkdirSync(taskDir, { recursive: true });
      const filePath = path.join(taskDir, '20260810-fixthing-SUMMARY.md');
      fs.writeFileSync(filePath, '---\nstatus: needs_review\n---\nbody\n');

      assert.ok(ack(tmpDir, ['--category', 'quick_tasks', '--dir', '20260810-fixthing', '--milestone', 'v1.0', '--at', '2026-08-15']).success);
      assert.equal(audit(tmpDir).counts.quick_tasks, 0, 'BEFORE edit: suppressed');

      const content = fs.readFileSync(filePath, 'utf-8').replace('status: needs_review', 'status: in_progress');
      fs.writeFileSync(filePath, content);

      assert.equal(audit(tmpDir).counts.quick_tasks, 1, 'AFTER edit: resurfaces');
    });

    test('SELF-INVALIDATION threads: status changes after acknowledge → item resurfaces', () => {
      const threadsDir = planningPath('threads');
      fs.mkdirSync(threadsDir, { recursive: true });
      const filePath = path.join(threadsDir, 'design-debate.md');
      fs.writeFileSync(filePath, '---\nstatus: open\n---\n# Thread: design debate\n');

      assert.ok(ack(tmpDir, ['--category', 'threads', '--slug', 'design-debate', '--milestone', 'v1.0', '--at', '2026-08-15']).success);
      assert.equal(audit(tmpDir).counts.threads, 0, 'BEFORE edit: suppressed');

      const content = fs.readFileSync(filePath, 'utf-8').replace('status: open', 'status: in_progress');
      fs.writeFileSync(filePath, content);

      assert.equal(audit(tmpDir).counts.threads, 1, 'AFTER edit: resurfaces (still open, but a DIFFERENT open status than the snapshot)');
    });

    test('SELF-INVALIDATION seeds: status changes after acknowledge → item resurfaces', () => {
      const seedsDir = planningPath('seeds');
      fs.mkdirSync(seedsDir, { recursive: true });
      const filePath = path.join(seedsDir, 'SEED-idea.md');
      fs.writeFileSync(filePath, '---\nstatus: dormant\n---\n# An idea\n');

      assert.ok(ack(tmpDir, ['--category', 'seeds', '--seed-id', 'SEED-idea', '--milestone', 'v1.0', '--at', '2026-08-15']).success);
      assert.equal(audit(tmpDir).counts.seeds, 0, 'BEFORE edit: suppressed');

      const content = fs.readFileSync(filePath, 'utf-8').replace('status: dormant', 'status: active');
      fs.writeFileSync(filePath, content);

      assert.equal(audit(tmpDir).counts.seeds, 1, 'AFTER edit: resurfaces');
    });

    test('SELF-INVALIDATION uat_gaps: status changes after acknowledge → item resurfaces', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-UAT.md');
      fs.writeFileSync(filePath, '---\nstatus: gaps_found\n---\n# UAT\n\n## Gaps\n\n- truth: "something broke"\n  status: open\n');

      assert.ok(ack(tmpDir, ['--category', 'uat_gaps', '--phase', '01', '--file', '01-UAT.md', '--milestone', 'v1.0', '--at', '2026-08-15']).success);
      assert.equal(audit(tmpDir).counts.uat_gaps, 0, 'BEFORE edit: suppressed');

      const content = fs.readFileSync(filePath, 'utf-8').replace('status: gaps_found', 'status: human_needed');
      fs.writeFileSync(filePath, content);

      assert.equal(audit(tmpDir).counts.uat_gaps, 1, 'AFTER edit: resurfaces');
    });

    test('SELF-INVALIDATION verification_gaps: status changes after acknowledge → item resurfaces', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-VERIFICATION.md');
      fs.writeFileSync(filePath, '---\nstatus: gaps_found\n---\n# Verification\n\nGaps found.\n');

      assert.ok(ack(tmpDir, ['--category', 'verification_gaps', '--phase', '01', '--file', '01-VERIFICATION.md', '--milestone', 'v1.0', '--at', '2026-08-15']).success);
      assert.equal(audit(tmpDir).counts.verification_gaps, 0, 'BEFORE edit: suppressed');

      const content = fs.readFileSync(filePath, 'utf-8').replace('status: gaps_found', 'status: human_needed');
      fs.writeFileSync(filePath, content);

      assert.equal(audit(tmpDir).counts.verification_gaps, 1, 'AFTER edit: resurfaces');
    });

    test('SELF-INVALIDATION context_questions: question_count changes after acknowledge → item resurfaces', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-CONTEXT.md');
      fs.writeFileSync(filePath, '# Context\n\n## Open Questions\n\n- Which backend?\n- What about auth?\n');

      assert.ok(ack(tmpDir, ['--category', 'context_questions', '--phase', '01', '--file', '01-CONTEXT.md', '--milestone', 'v1.0', '--at', '2026-08-15']).success);
      assert.equal(audit(tmpDir).counts.context_questions, 0, 'BEFORE edit: suppressed');

      const content = fs.readFileSync(filePath, 'utf-8') + '- What about the third thing?\n';
      fs.writeFileSync(filePath, content);

      assert.equal(audit(tmpDir).counts.context_questions, 1, 'AFTER a new open question is added: resurfaces');
    });

    test('SELF-INVALIDATION deferred_items: reopening the entry (status changed away from acknowledged) → item resurfaces', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');
      fs.writeFileSync(filePath, '## Deferred Items\n\n- an out of scope thing\n  severity: low\n');

      assert.ok(ack(tmpDir, ['--category', 'deferred_items', '--phase', '01', '--file', 'deferred-items.md', '--text', 'an out of scope thing severity: low', '--milestone', 'v1.0', '--at', '2026-08-15']).success);
      assert.equal(audit(tmpDir).counts.deferred_items, 0, 'BEFORE reopen: suppressed');

      const content = fs.readFileSync(filePath, 'utf-8').replace('status: acknowledged', 'status: reopened');
      fs.writeFileSync(filePath, content);

      assert.equal(audit(tmpDir).counts.deferred_items, 1, 'AFTER reopen: resurfaces');
    });

    // ── malformed marker never suppresses ──────────────────────────────────

    test('malformed audit_acknowledged (not a map) does NOT suppress — item still surfaces', () => {
      const debugDir = planningPath('debug');
      fs.mkdirSync(debugDir, { recursive: true });
      const filePath = path.join(debugDir, 'investigate.md');
      // Hand-authored, deliberately malformed: audit_acknowledged is a bare
      // scalar, not a map — must be treated as ABSENT, never suppress.
      fs.writeFileSync(filePath, '---\nstatus: open\naudit_acknowledged: not-a-map\n---\nstill open\n');

      const parsed = audit(tmpDir);
      assert.equal(parsed.counts.debug_sessions, 1, 'a malformed marker must never suppress');
      assert.equal(parsed.acknowledged.debug_sessions, 0);
    });

    test('malformed audit_acknowledged (missing milestone/at) does NOT suppress — item still surfaces', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-UAT.md');
      fs.writeFileSync(
        filePath,
        '---\nstatus: gaps_found\naudit_acknowledged:\n  status: gaps_found\n---\n# UAT\n\n## Gaps\n\n- truth: "x"\n  status: open\n',
      );

      const parsed = audit(tmpDir);
      assert.equal(parsed.counts.uat_gaps, 1, 'a marker missing milestone/at must never suppress');
    });

    // ── deferred_items status matrix ───────────────────────────────────────

    test('deferred_items status matrix: acknowledged suppresses, resolved still suppresses, no status still surfaces', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');
      fs.writeFileSync(
        filePath,
        [
          '## Deferred Items',
          '',
          '- an acknowledged item',
          '  status: acknowledged',
          '- a resolved item',
          '  status: resolved',
          '- a plain open item with no status field',
          '',
        ].join('\n'),
      );

      const parsed = audit(tmpDir);
      assert.equal(parsed.counts.deferred_items, 1, 'only the no-status entry is open');
      assert.equal(parsed.acknowledged.deferred_items, 1, 'the acknowledged entry is tallied, not silenced');
      assert.deepEqual(
        parsed.items.deferred_items.map((i) => i.text),
        ['a plain open item with no status field'],
      );
    });

    // ── BLOCKER 1 (#3458 follow-up review): deferred_items writer must be
    // section-anchored, never write into the wrong span, and refuse rather
    // than guess on every shape it cannot safely handle ────────────────────

    test('BLOCKER 1: an identical bullet OUTSIDE `## Deferred Items` is never targeted — mixed-section fixture', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');
      // The SAME bullet text appears once under an unrelated `# Notes`
      // section and once under `## Deferred Items`. Before the fix, the
      // unanchored regex matched the FIRST occurrence anywhere in the file —
      // i.e. the one under `# Notes` — not the one `matches`/`ambiguous`
      // were computed over.
      fs.writeFileSync(
        filePath,
        [
          '# Notes',
          '',
          '- Fix the parser',
          '',
          '## Deferred Items',
          '',
          '- Fix the parser',
          '',
        ].join('\n'),
      );

      const result = ack(tmpDir, ['--category', 'deferred_items', '--phase', '01', '--file', 'deferred-items.md', '--text', 'Fix the parser', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const content = fs.readFileSync(filePath, 'utf-8');
      const notesSection = content.slice(content.indexOf('# Notes'), content.indexOf('## Deferred Items'));
      const deferredSection = content.slice(content.indexOf('## Deferred Items'));
      assert.doesNotMatch(notesSection, /status: acknowledged/, 'the UNRELATED # Notes bullet must never be touched');
      assert.match(deferredSection, /status: acknowledged/, 'the actual Deferred Items entry must carry the marker');

      const after = audit(tmpDir);
      assert.equal(after.counts.deferred_items, 0, 're-audit: the correct entry is suppressed');
      assert.equal(after.acknowledged.deferred_items, 1);
    });

    test('BLOCKER 1: --text matching 2+ deferred entries is refused as ambiguous, nothing written', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');
      const before = ['## Deferred Items', '', '- duplicated text', '- duplicated text', ''].join('\n');
      fs.writeFileSync(filePath, before);

      const result = ack(tmpDir, ['--category', 'deferred_items', '--phase', '01', '--file', 'deferred-items.md', '--text', 'duplicated text', '--milestone', 'v1.0']);
      assert.equal(result.success, false, 'ambiguous --text must be refused');
      assert.match(result.error, /matches more than one/i);
      assert.equal(fs.readFileSync(filePath, 'utf-8'), before, 'file must be byte-identical — nothing written on refusal');
    });

    test('BLOCKER 1: --text matching no deferred entry is refused as not_found', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');
      fs.writeFileSync(filePath, '## Deferred Items\n\n- a real entry\n');

      const result = ack(tmpDir, ['--category', 'deferred_items', '--phase', '01', '--file', 'deferred-items.md', '--text', 'no such entry', '--milestone', 'v1.0']);
      assert.equal(result.success, false, 'unmatched --text must be refused');
      assert.match(result.error, /no deferred item matched/i);
    });

    test('BLOCKER 1 (updated for #3781): heading-delimited (#3457) entries ack via the CLI; only table-embedded spans still refuse', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');

      // #3781: the heading shape is now SUPPORTED — a bullet-bearing leaf
      // acks through the CLI writer.
      const ackable = ['## Deferred Items', '', '### Something out of scope', '', '- a real bullet', ''].join('\n');
      fs.writeFileSync(filePath, ackable);
      // --text must be the reader-derived identity: rawGapEntryText joins the
      // heading text, the blank line, and the bullet with single spaces —
      // the blank line contributes an empty segment, hence the double space.
      const okResult = ack(tmpDir, ['--category', 'deferred_items', '--phase', '01', '--file', 'deferred-items.md', '--text', 'Something out of scope  - a real bullet', '--milestone', 'v1.0']);
      assert.equal(okResult.success, true, `heading-shaped entries must be acknowledgeable; stderr: ${okResult.error}`);
      assert.match(fs.readFileSync(filePath, 'utf-8'), /status: acknowledged/);

      // A table row embedded in the entry's span is still refused — a
      // non-contiguous span cannot anchor a safe write. The row sits BETWEEN
      // two entry lines: a row after the entry's last line is outside its
      // span, and that write is anchored and safe (#3702 round 5).
      const tabled = ['## Deferred Items', '', '### Tabled finding', '', '- a bullet', '| x | y |', '- more evidence', ''].join('\n');
      fs.writeFileSync(filePath, tabled);
      const refuse = ack(tmpDir, ['--category', 'deferred_items', '--phase', '01', '--file', 'deferred-items.md', '--text', 'Tabled finding  - a bullet - more evidence', '--milestone', 'v1.0']);
      assert.equal(refuse.success, false, 'table-embedded spans must still refuse');
      assert.match(refuse.error, /GFM table row/i);
      assert.equal(fs.readFileSync(filePath, 'utf-8'), tabled, 'file must be byte-identical — nothing written on refusal');

      // Prose-only headings were never items (reader contract) — not_found,
      // never a write.
      const proseOnly = ['## Deferred Items', '', '### Something out of scope', '', 'Some detail line.', ''].join('\n');
      fs.writeFileSync(filePath, proseOnly);
      const nf = ack(tmpDir, ['--category', 'deferred_items', '--phase', '01', '--file', 'deferred-items.md', '--text', 'Something out of scope', '--milestone', 'v1.0']);
      assert.equal(nf.success, false, 'prose-only headings contribute no entry');
      assert.match(nf.error, /no deferred item matched/i);
      assert.equal(fs.readFileSync(filePath, 'utf-8'), proseOnly, 'file must be byte-identical');
    });

    test('#3702 round 2 (m3, updated for #3781): a heading-delimited file written with `*`, `+` or `1.` SURFACES its entries, and the CLI writer acknowledges them', () => {
      // Before #3702 such a file parsed to zero entries and `complete-milestone`
      // closed over it silently. It now yields entries; under #3781 (merged in
      // round 5) the heading shape is acknowledgeable, so the milestone loop
      // suppresses them through the same two CLI calls it makes for a hyphen
      // file: the listing that puts the entry in front of the writer, and the
      // acknowledge that takes it. (Until #3781 the writer refused the shape
      // and the loop halted — that contract is gone from `next`.)
      const fixtures = [['*', '02-star'], ['+', '03-plus'], ['1.', '04-ordered']];
      const files = new Map();
      for (const [marker, slug] of fixtures) {
        const phaseDir = planningPath('phases', slug);
        fs.mkdirSync(phaseDir, { recursive: true });
        const filePath = path.join(phaseDir, 'deferred-items.md');
        const before = ['## Deferred Items', '', `### Out of scope under ${slug}`, '', `${marker} **What:** detail.`, ''].join('\n');
        fs.writeFileSync(filePath, before);
        files.set(slug, { filePath, before });
      }

      const listed = audit(tmpDir).items.deferred_items.filter((i) => /^Out of scope under /.test(i.text));
      assert.equal(listed.length, fixtures.length, `every marker's heading entry must be listed: ${JSON.stringify(listed)}`);

      for (const item of listed) {
        const slug = /under (\S+)/.exec(item.text)[1];
        const { filePath, before } = files.get(slug);
        // `--text` is the audit's own reported text, exactly as the loop passes it.
        const result = ack(tmpDir, ['--category', 'deferred_items', '--phase', slug.slice(0, 2), '--file', 'deferred-items.md', '--text', item.text, '--milestone', 'v1.0']);
        assert.equal(result.success, true, `${slug}: a widened-marker heading entry must acknowledge; stderr: ${result.error}`);
        const after = fs.readFileSync(filePath, 'utf-8');
        assert.notEqual(after, before, `${slug}: the file must carry the marker`);
        assert.match(after, /status: acknowledged/, slug);
      }
      // And the loop's next listing no longer surfaces them.
      const relisted = audit(tmpDir).items.deferred_items.filter((i) => /^Out of scope under /.test(i.text));
      assert.equal(relisted.length, 0, `acknowledged entries must leave the listing: ${JSON.stringify(relisted)}`);
    });

    // ── F1 (#3458 follow-up review, HIGH): the writer must splice by the
    // SELECTED entry's own carried span, never re-find it by searching —
    // otherwise a byte-identical substring living inside an EARLIER entry
    // (a continuation/quoted line) can steal the write ─────────────────────

    test('F1: a target entry text appearing as a continuation line INSIDE an earlier entry is never targeted — the earlier (CRITICAL) entry is untouched', () => {
      const phaseDir = planningPath('phases', '03-x');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');
      const before = [
        '## Deferred Items',
        '',
        '- CRITICAL unfixed auth bypass',
        '  see also: - minor typo',
        '- minor typo',
        '',
      ].join('\n');
      fs.writeFileSync(filePath, before);

      const result = ack(tmpDir, ['--category', 'deferred_items', '--phase', '03', '--file', 'deferred-items.md', '--text', 'minor typo', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const content = fs.readFileSync(filePath, 'utf-8');
      // Derive the CRITICAL entry's block by LINES, not by `content.indexOf('- minor typo')`
      // on the raw string — that substring also occurs INSIDE the CRITICAL entry's own
      // continuation line ("  see also: - minor typo"), so an indexOf-based slice truncates
      // before the continuation line is fully captured. Walk lines from the CRITICAL bullet
      // up to (not including) the next TOP-LEVEL bullet (a line starting with "- ", no
      // leading indentation) to get the entry's own span, continuation lines included.
      const lines = splitLines(content);
      const criticalIdx = lines.findIndex((l) => l.startsWith('- CRITICAL'));
      let criticalEndIdx = lines.length;
      for (let i = criticalIdx + 1; i < lines.length; i++) {
        if (lines[i].startsWith('- ')) { criticalEndIdx = i; break; }
      }
      const criticalBlock = lines.slice(criticalIdx, criticalEndIdx).join('\n');
      assert.doesNotMatch(criticalBlock, /status: acknowledged/, 'the CRITICAL entry (and its continuation line) must NEVER be touched');
      assert.match(criticalBlock, /see also: - minor typo/, 'the CRITICAL entry continuation line is preserved verbatim');
      // The write seam's `_normalizeMd` carries no before-a-bullet insertion
      // rule: #3854 guarded the indented-continuation predecessor, #4725
      // removed the prose-predecessor case outright. No blank line is
      // injected between the CRITICAL continuation line and the "- minor
      // typo" bullet by this write — repo-wide `.md`-write normalization
      // (50 callers through the single write seam), not something specific
      // to this feature.
      assert.match(content, /- minor typo\n {2}status: acknowledged/, 'the standalone "minor typo" entry (its OWN span) now carries the marker');

      const after = audit(tmpDir);
      assert.equal(after.counts.deferred_items, 1, 're-audit: the CRITICAL entry is still open');
      assert.equal(after.acknowledged.deferred_items, 1, 're-audit: only the typo entry is acknowledged');
      assert.deepEqual(
        after.items.deferred_items.filter((i) => !i.scan_error).map((i) => i.text),
        ['CRITICAL unfixed auth bypass see also: - minor typo'],
        'the still-open item must be the CRITICAL one, not suppressed',
      );
    });

    test('F1 (weaker/prose variant): the target text also appears as a decoy substring INLINE inside an earlier entry\'s prose — the decoy prose must never be corrupted, and the one real matching entry is acknowledged (pre-fix: the decoy prose line was split mid-sentence, the real entry was never touched, and the CLI still exited 0)', () => {
      const phaseDir = planningPath('phases', '03-x');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');
      const before = [
        '## Deferred Items',
        '',
        '- Note: reference - minor typo elsewhere, ignore',
        '- minor typo',
        '',
      ].join('\n');
      fs.writeFileSync(filePath, before);

      const result = ack(tmpDir, ['--category', 'deferred_items', '--phase', '03', '--file', 'deferred-items.md', '--text', 'minor typo', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed — the real "minor typo" entry unambiguously matches. stderr: ${result.error}`);

      const content = fs.readFileSync(filePath, 'utf-8');
      assert.match(
        content,
        /- Note: reference - minor typo elsewhere, ignore\n/,
        'the decoy prose line must be preserved VERBATIM, never split mid-sentence by an inserted status: field',
      );
      assert.match(content, /- minor typo\n {2}status: acknowledged/, 'the real, standalone "minor typo" entry (its OWN carried span) is the one acknowledged');

      const after = audit(tmpDir);
      // The decoy `- Note: reference - minor typo elsewhere, ignore` line is ITSELF a
      // separate, un-acknowledged deferred entry — it was never targeted or written to,
      // so it remains open. Only the real "minor typo" entry was suppressed.
      assert.equal(after.counts.deferred_items, 1, 're-audit: the decoy Note entry remains open — it was never acknowledged');
      assert.equal(after.acknowledged.deferred_items, 1, 're-audit: only the real "minor typo" entry is acknowledged');
      assert.deepEqual(
        after.items.deferred_items.filter((i) => !i.scan_error).map((i) => i.text),
        ['Note: reference - minor typo elsewhere, ignore'],
        'the one remaining open item is the decoy Note entry — proving the REAL entry (not the decoy) was the one suppressed',
      );
    });

    test('F1: --text matching only a SUBSTRING of a prose entry (no entry\'s OWN text equals it) is refused as not_found, not silently corrupted', () => {
      const phaseDir = planningPath('phases', '03-x');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');
      const before = [
        '## Deferred Items',
        '',
        '- Some unrelated note mentioning minor typo inline as commentary',
        '',
      ].join('\n');
      fs.writeFileSync(filePath, before);

      const result = ack(tmpDir, ['--category', 'deferred_items', '--phase', '03', '--file', 'deferred-items.md', '--text', 'minor typo', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.equal(result.success, false, 'a --text that only matches a SUBSTRING of an entry (not the whole entry) must be refused, never silently split/corrupted');
      assert.match(result.error, /no deferred item matched/i);
      assert.equal(fs.readFileSync(filePath, 'utf-8'), before, 'file must be byte-identical — nothing written on refusal');

      const after = audit(tmpDir);
      assert.equal(after.counts.deferred_items, 1, 'the prose entry remains open and intact — not silently acknowledged/corrupted');
    });

    // ── WARNING 1 (#3458 follow-up review): every `.md` write normalizes to
    // LF — a CRLF deferred-items.md is normalized, not byte-preserved,
    // matching every other `.md` writer in this codebase ─────────────────

    test('WARNING 1: acknowledging an entry in a CRLF deferred-items.md normalizes the whole file to LF (no dead CRLF preservation)', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, 'deferred-items.md');
      fs.writeFileSync(filePath, '## Deferred Items\r\n\r\n- a crlf entry\r\n  severity: low\r\n');

      const result = ack(tmpDir, ['--category', 'deferred_items', '--phase', '01', '--file', 'deferred-items.md', '--text', 'a crlf entry severity: low', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const content = fs.readFileSync(filePath, 'utf-8');
      assert.ok(!content.includes('\r'), 'the whole file normalizes to LF on any .md write — no stray \\r bytes');
      assert.match(content, /status: acknowledged/, 'the entry still carries the marker after normalization');
      assert.match(content, /a crlf entry/, 'entry text is preserved');

      const after = audit(tmpDir);
      assert.equal(after.counts.deferred_items, 0);
      assert.equal(after.acknowledged.deferred_items, 1);
    });

    // ── BLOCKER 2 (#3458 follow-up review): todos beyond the display cap
    // must not be permanently hidden by acknowledging the displayed 5 ─────

    test('BLOCKER 2: acknowledging the 5 displayed todos surfaces the remaining 2, not zero — filter-before-cap', () => {
      const pendingDir = planningPath('todos', 'pending');
      fs.mkdirSync(pendingDir, { recursive: true });
      for (let i = 1; i <= 7; i++) {
        fs.writeFileSync(path.join(pendingDir, `t${i}.md`), `---\npriority: low\narea: misc\n---\ntodo ${i}\n`);
      }

      const before = audit(tmpDir);
      // #3817: the display cap truncates the DETAIL list, not the count —
      // 7 pending files means counts.todos is 7 (5 shown + remainder 2).
      assert.equal(before.counts.todos, 7, 'counts include the truncation remainder (#3817)');
      assert.equal(before.has_open_items, true);

      const shown = before.items.todos.filter((i) => !i.scan_error && !i._remainder_count).map((i) => i.filename);
      assert.equal(shown.length, 5);

      for (const filename of shown) {
        const result = ack(tmpDir, ['--category', 'todos', '--filename', filename, '--milestone', 'v1.0', '--at', '2026-08-15']);
        assert.ok(result.success, `acknowledge must succeed for ${filename}. stderr: ${result.error}`);
      }

      const after = audit(tmpDir);
      // Pre-fix this was 0 (the 2 unshown files were permanently invisible —
      // `mdFiles.length` drove both the cap and the remainder count, so once
      // the raw 7 dropped to the still-raw-7-minus-nothing count computation
      // never noticed 2 files had never been shown at all).
      assert.equal(after.counts.todos, 2, 'the 2 never-displayed todos must still surface');
      assert.equal(after.has_open_items, true, 'must not report clean while 2 todos remain unacknowledged');
      assert.equal(after.acknowledged.todos, 5);
    });

    // ── WARNING 2 (#3458 follow-up review): the snapshot must identify
    // CONTENT, not just its size — a same-count/same-status change must
    // still resurface ───────────────────────────────────────────────────

    test('WARNING-2 disproof: replacing every acknowledged open_question with a NEW one (same count) resurfaces the item', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-CONTEXT.md');
      fs.writeFileSync(filePath, '---\nopen_questions:\n  - "Which backend?"\n  - "What about auth?"\n---\n# Context\n');

      assert.ok(ack(tmpDir, ['--category', 'context_questions', '--phase', '01', '--file', '01-CONTEXT.md', '--milestone', 'v1.0', '--at', '2026-08-15']).success);
      assert.equal(audit(tmpDir).counts.context_questions, 0, 'BEFORE replacement: suppressed');

      // Same COUNT (2), completely different TEXT.
      fs.writeFileSync(filePath, '---\nopen_questions:\n  - "BRAND NEW BLOCKER: is data loss possible?"\n  - "ANOTHER NEW BLOCKER: auth bypass?"\n---\n# Context\n');

      const after = audit(tmpDir);
      assert.equal(after.counts.context_questions, 1, 'AFTER replacement: must RESURFACE — a count-only snapshot cannot see this');
      assert.deepEqual(
        after.items.context_questions.filter((i) => !i.scan_error).map((i) => i.questions),
        [['BRAND NEW BLOCKER: is data loss possible?', 'ANOTHER NEW BLOCKER: auth bypass?']],
      );
    });

    // ── F2 (#3458 follow-up review): the digest must see the WHOLE question
    // set, not the first-3-display-truncated slice `deriveOpenQuestions` used
    // to hash — a 4th+ question was invisible to the snapshot ─────────────

    test('F2: a 4th open question added after acknowledging a 3-question body-section set RESURFACES the item (digest was blind past position 3)', () => {
      const phaseDir = planningPath('phases', '02-beta');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '02-CONTEXT.md');
      fs.writeFileSync(
        filePath,
        '# Context\n\n## Open Questions\n\n- Q1?\n- Q2?\n- Q3?\n- Q4?\n',
      );

      const before = audit(tmpDir);
      const beforeItem = before.items.context_questions.find((i) => !i.scan_error && i.file === '02-CONTEXT.md');
      assert.equal(beforeItem.question_count, 4, 'question_count must reflect all 4 questions, not the display cap');

      const result = ack(tmpDir, ['--category', 'context_questions', '--phase', '02', '--file', '02-CONTEXT.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);
      assert.equal(audit(tmpDir).items.context_questions.filter((i) => !i.scan_error && i.file === '02-CONTEXT.md').length, 0, 'BEFORE mutation: suppressed');

      // Q1–Q3 UNCHANGED (still the first 3 lines — a pre-fix digest hashing
      // only `slice(0, 3)` would see NO difference at all); Q4 replaced with
      // two brand-new unanswered blockers.
      fs.writeFileSync(
        filePath,
        '# Context\n\n## Open Questions\n\n- Q1?\n- Q2?\n- Q3?\n- Brand new unanswered blocker A?\n- Brand new unanswered blocker B?\n',
      );

      const after = audit(tmpDir);
      const afterItem = after.items.context_questions.find((i) => !i.scan_error && i.file === '02-CONTEXT.md');
      assert.ok(afterItem, 'AFTER replacing Q4 with new blockers: the item must RESURFACE — a slice(0,3) digest cannot see past position 3');
      assert.equal(afterItem.question_count, 5);
    });

    // ── SWEEP finding (#3458 follow-up review): the digest's element-join
    // must be unambiguous — two DIFFERENT question sets must never encode to
    // the same joined string and collide on the same digest ───────────────

    test('SWEEP: two different open-question sets that collide under a naive separator-join must record DIFFERENT digests', () => {
      const phase1Dir = planningPath('phases', '03-one');
      const phase2Dir = planningPath('phases', '04-two');
      fs.mkdirSync(phase1Dir, { recursive: true });
      fs.mkdirSync(phase2Dir, { recursive: true });
      const file1 = path.join(phase1Dir, '03-CONTEXT.md');
      const file2 = path.join(phase2Dir, '04-CONTEXT.md');

      // Both sets embed a literal NUL codepoint (via the YAML `\x00`
      // double-quoted hex escape) at the exact position needed to make the
      // TWO DIFFERENT arrays below encode to the byte-identical string under
      // ANY single-character-separator join (a plain space join, OR the
      // separator this seam actually shipped with) — the general proof that
      // NO fixed separator closes this class, only a length-prefixed,
      // self-delimiting encoding does.
      //   Set 1: ["foo\0bar", "baz"]  →  "foo\0bar" + SEP + "baz"
      //   Set 2: ["foo", "bar\0baz"]  →  "foo" + SEP + "bar\0baz"
      // For SEP = "\0" both concatenate to the identical "foo\0bar\0baz".
      fs.writeFileSync(file1, '---\nopen_questions:\n  - "foo\\x00bar"\n  - "baz"\n---\n# Context\n');
      fs.writeFileSync(file2, '---\nopen_questions:\n  - "foo"\n  - "bar\\x00baz"\n---\n# Context\n');

      const r1 = ack(tmpDir, ['--category', 'context_questions', '--phase', '03', '--file', '03-CONTEXT.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
      const r2 = ack(tmpDir, ['--category', 'context_questions', '--phase', '04', '--file', '04-CONTEXT.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(r1.success, `stderr: ${r1.error}`);
      assert.ok(r2.success, `stderr: ${r2.error}`);

      const digest1 = fs.readFileSync(file1, 'utf-8').match(/questions_digest:\s*([0-9a-f]{64})/)[1];
      const digest2 = fs.readFileSync(file2, 'utf-8').match(/questions_digest:\s*([0-9a-f]{64})/)[1];
      assert.notEqual(digest1, digest2, 'two DIFFERENT question sets must never record the same digest, even when they collide under a naive separator-join');
    });

    test('WARNING-2 disproof: adding more pending scenarios to an acknowledged UAT gap (status unchanged) resurfaces the item', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-UAT.md');
      fs.writeFileSync(filePath, '---\nstatus: gaps_found\n---\n# UAT\n\n## Scenarios\n\n1. result: pending\n');

      assert.ok(ack(tmpDir, ['--category', 'uat_gaps', '--phase', '01', '--file', '01-UAT.md', '--milestone', 'v1.0', '--at', '2026-08-15']).success);
      let after = audit(tmpDir);
      assert.equal(after.counts.uat_gaps, 0, 'BEFORE: 1 pending scenario, suppressed');

      // status: stays `gaps_found` — only the scenario count moves, 1 → 6.
      fs.writeFileSync(
        filePath,
        '---\nstatus: gaps_found\n---\n# UAT\n\n## Scenarios\n\n1. result: pending\n2. result: pending\n3. result: pending\n4. result: pending\n5. result: pending\n6. result: pending\n',
      );

      after = audit(tmpDir);
      assert.equal(after.counts.uat_gaps, 1, 'AFTER: same status, MORE pending scenarios — must RESURFACE');
      const item = after.items.uat_gaps.find((i) => !i.scan_error);
      assert.equal(item.open_scenario_count, 6);
    });

    // ── WARNING 3 (#3458 follow-up review): the human report must carry the
    // same "clean vs silenced" signal --json already did ──────────────────

    test('WARNING 3: human-readable report shows the acknowledged tally, per-category and in the all-clear footer', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-UAT.md');
      fs.writeFileSync(filePath, '---\nstatus: gaps_found\n---\n# UAT\n\n## Gaps\n\n- truth: "x"\n  status: open\n');
      assert.ok(ack(tmpDir, ['--category', 'uat_gaps', '--phase', '01', '--file', '01-UAT.md', '--milestone', 'v1.0', '--at', '2026-08-15']).success);

      // All-clear case: the only item left is a previously-acknowledged one.
      const clearReport = runGsdTools(['audit-open'], tmpDir);
      assert.ok(clearReport.success, `stderr: ${clearReport.error}`);
      assert.match(clearReport.output, /1 previously acknowledged item/i, 'all-clear footer must disclose the suppressed item');

      // Now add a genuinely NEW open item so has_open_items is true, and
      // confirm the per-category line also discloses the acknowledged one
      // still sitting alongside it.
      const debugDir = planningPath('debug');
      fs.mkdirSync(debugDir, { recursive: true });
      fs.writeFileSync(path.join(debugDir, 'investigate.md'), '---\nstatus: open\n---\n## Current Focus\ndigging\n');

      const openReport = runGsdTools(['audit-open'], tmpDir);
      assert.ok(openReport.success, `stderr: ${openReport.error}`);
      assert.match(openReport.output, /previously acknowledged item/i, 'footer must still disclose the acknowledged item while other items are open');
    });

    // ── writer refuses a path outside the project ──────────────────────────

    test('writer refuses to acknowledge a path that escapes the project (path traversal)', () => {
      const result = ack(tmpDir, ['--category', 'debug_sessions', '--slug', '../../../../etc/passwd', '--milestone', 'v1.0']);
      assert.equal(result.success, false, 'a traversal-shaped --slug must be refused, not written');
    });

    test('writer refuses to acknowledge a category with a required flag missing', () => {
      const result = ack(tmpDir, ['--category', 'uat_gaps', '--milestone', 'v1.0']); // no --phase/--file
      assert.equal(result.success, false, 'missing --phase/--file must be refused');
    });

    // ── #7418: reader, snapshot and splice share the normalized frontmatter
    // frame; only the frontmatter block is rewritten and the original body
    // bytes are appended unchanged. A lone-CR artifact exercises the shared
    // read/splice path; an LF control proves the common path is not broken. ──

    test('#7418: context_questions acknowledge on a lone-CR artifact actually suppresses the item', () => {
      // A lone-CR CONTEXT.md discriminates the shared normalized read:
      // raw lone-CR content has no `\n`, so a raw-content digest would hash a
      // zero-question set and never match the scanner's normalized value.
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-CONTEXT.md');
      fs.writeFileSync(filePath, '# Context\r\r## Open Questions\r\r- Which backend?\r- What about auth?\r');

      const before = audit(tmpDir);
      assert.equal(before.counts.context_questions, 1, 'lone-CR CONTEXT file must be parsed as having open questions before acknowledge');

      const result = ack(tmpDir, ['--category', 'context_questions', '--phase', '01', '--file', '01-CONTEXT.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);
      assert.notEqual(
        JSON.parse(result.output).questions_digest,
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        'the recorded digest must reflect the REAL 2-question set, not sha256 of an empty set (the pre-fix raw-content bug)',
      );

      const after = audit(tmpDir);
      assert.equal(after.counts.context_questions, 0, 'lone-CR context_questions item must be SUPPRESSED, not resurface as a silent no-op');
      assert.equal(after.acknowledged.context_questions, 1);
      assert.deepEqual(
        (after.items.context_questions || []).filter((i) => !i.scan_error).map((i) => i.file),
        [],
        'the specific acknowledged file must be gone from the open items, by identity — not just a smaller count',
      );
    });

    test('#7418 control: context_questions acknowledge on an LF artifact still suppresses the item (round trip not broken by the CR fix)', () => {
      const phaseDir = planningPath('phases', '02-beta');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '02-CONTEXT.md');
      fs.writeFileSync(filePath, '# Context\n\n## Open Questions\n\n- Which backend?\n- What about auth?\n');

      const before = audit(tmpDir);
      assert.equal(before.counts.context_questions, 1);

      const result = ack(tmpDir, ['--category', 'context_questions', '--phase', '02', '--file', '02-CONTEXT.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const after = audit(tmpDir);
      assert.equal(after.counts.context_questions, 0, 'LF context_questions item must still be suppressed after the fix');
      assert.equal(after.acknowledged.context_questions, 1);
      assert.deepEqual(
        (after.items.context_questions || []).filter((i) => !i.scan_error).map((i) => i.file),
        [],
        'the specific acknowledged file must be gone from the open items, by identity',
      );
      assert.ok(!fs.readFileSync(filePath, 'utf-8').includes('\r'), 'LF file stays LF — the fix must not introduce CR bytes on the common path');
    });

    const ACK7418_CASES = [
      {
        category: 'verification_gaps',
        rel: 'phases/01-alpha/01-VERIFICATION.md',
        fmLines: ['phase: 01-alpha', 'status: gaps_found'],
        bodyLines: ['# Verification Report', 'Body line'],
        ack: ['--category', 'verification_gaps', '--phase', '01', '--file', '01-VERIFICATION.md'],
        expectedStatus: 'gaps_found',
        snapshotKey: 'status',
        assertOutput: (out) => assert.equal(out.status, 'gaps_found'),
        mutate: (written) => written.replace(/^status: gaps_found$/m, 'status: human_needed'),
      },
      {
        category: 'uat_gaps',
        rel: 'phases/01-alpha/01-UAT.md',
        fmLines: ['phase: 01-alpha', 'status: gaps_found'],
        bodyLines: ['# UAT Report', '## Scenarios', '1. result: pending'],
        ack: ['--category', 'uat_gaps', '--phase', '01', '--file', '01-UAT.md'],
        expectedStatus: 'gaps_found',
        snapshotKey: 'gap_snapshot',
        assertOutput: (out) => assert.equal(out.gap_snapshot, 'gaps_found::scenarios=1'),
        mutate: (written, eol) => written.replace('1. result: pending', '1. result: pending' + eol + '2. result: pending'),
      },
      {
        category: 'context_questions',
        rel: 'phases/01-alpha/01-CONTEXT.md',
        fmLines: ['phase: 01-alpha', 'status: open'],
        bodyLines: ['# Context', '## Open Questions', '- Which backend?', '- What about auth?'],
        ack: ['--category', 'context_questions', '--phase', '01', '--file', '01-CONTEXT.md'],
        expectedStatus: 'open',
        snapshotKey: 'questions_digest',
        assertOutput: (out) => assert.match(out.questions_digest, /^[0-9a-f]{64}$/),
        mutate: (written, eol) => written.replace('- What about auth?', '- What about auth?' + eol + '- New blocker?'),
      },
      {
        category: 'debug_sessions',
        rel: 'debug/investigate.md',
        fmLines: ['phase: 01-alpha', 'status: investigating', 'updated: "2026-08-15"'],
        bodyLines: ['# Debug Session', 'Current focus line'],
        ack: ['--category', 'debug_sessions', '--slug', 'investigate'],
        expectedStatus: 'investigating',
        snapshotKey: 'status',
        assertOutput: (out) => assert.equal(out.status, 'investigating'),
        mutate: (written) => written.replace(/^status: investigating$/m, 'status: open'),
      },
      {
        category: 'threads',
        rel: 'threads/test-thread.md',
        fmLines: ['phase: 01-alpha', 'status: open', 'title: Test thread'],
        bodyLines: ['# Thread: Test thread', 'Body line'],
        ack: ['--category', 'threads', '--slug', 'test-thread'],
        expectedStatus: 'open',
        snapshotKey: 'status',
        assertOutput: (out) => assert.equal(out.status, 'open'),
        mutate: (written) => written.replace(/^status: open$/m, 'status: in_progress'),
      },
      {
        category: 'seeds',
        rel: 'seeds/SEED-081-region.md',
        fmLines: ['phase: 01-alpha', 'id: SEED-081', 'status: active', 'title: Seed title'],
        bodyLines: ['# SEED-081: region becomes', 'Body line'],
        ack: ['--category', 'seeds', '--seed-id', 'SEED-081'],
        expectedStatus: 'active',
        snapshotKey: 'status',
        assertOutput: (out) => assert.equal(out.status, 'active'),
        mutate: (written) => written.replace(/^status: active$/m, 'status: triggered'),
      },
      {
        category: 'quick_tasks',
        rel: 'quick/20260815-quick/20260815-quick-SUMMARY.md',
        fmLines: ['phase: 01-alpha', 'status: incomplete'],
        bodyLines: ['# Summary', 'Body line'],
        ack: ['--category', 'quick_tasks', '--dir', '20260815-quick'],
        expectedStatus: 'incomplete',
        snapshotKey: 'status',
        assertOutput: (out) => assert.equal(out.status, 'incomplete'),
        mutate: (written) => written.replace(/^status: incomplete$/m, 'status: blocked'),
      },
      {
        category: 'todos',
        rel: 'todos/pending/t1.md',
        fmLines: ['phase: 01-alpha', 'priority: low', 'area: misc'],
        bodyLines: ['todo body'],
        ack: ['--category', 'todos', '--filename', 't1.md'],
        expectedStatus: undefined,
        snapshotKey: null,
        assertOutput: (out) => assert.equal(out.status, undefined),
        mutate: null,
      },
    ];

    function writeAck7418File(dir, spec, eol) {
      const filePath = path.join(dir, '.planning', spec.rel);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const body = eol + spec.bodyLines.join(eol) + eol;
      const content = ['---', ...spec.fmLines, '---'].join(eol) + body;
      fs.writeFileSync(filePath, content);
      return { filePath, body };
    }

    for (const spec of ACK7418_CASES) {
      test(`#7418: ${spec.category} acknowledge on a lone-CR file records the real status/snapshot, keeps one frontmatter block and preserves body bytes`, () => {
        const cr = writeAck7418File(tmpDir, spec, '\r');
        const before = audit(tmpDir);
        assert.equal(before.counts[spec.category], 1, 'the lone-CR artifact is open before acknowledge');
        const result = ack(tmpDir, [...spec.ack, '--milestone', 'v1.0', '--at', '2026-08-15']);
        assert.ok(result.success, `${spec.category} acknowledge must succeed. stderr: ${result.error}`);

        const out = readJson(result);
        spec.assertOutput(out);
        const written = fs.readFileSync(cr.filePath, 'utf-8');
        assert.ok(written.endsWith(cr.body), `the body bytes must be unchanged; input=${JSON.stringify(cr.body)} output=${JSON.stringify(written)}`);

        const normalized = written.replace(/\r\n?/g, '\n');
        assert.equal(splitLines(normalized).filter((line) => line.trim() === '---').length, 2, `the file keeps exactly one frontmatter block; got ${JSON.stringify(written)}`);
        const parsed = extractFrontmatter(normalized);
        assert.equal(parsed.status, spec.expectedStatus, 'top-level status stays the artifact verdict (or stays absent for todos)');
        assert.equal(parsed.phase, '01-alpha', 'top-level phase is preserved');
        assert.ok(parsed.audit_acknowledged && typeof parsed.audit_acknowledged === 'object', 'the marker is in the parsed frontmatter');

        const after = audit(tmpDir);
        assert.equal(after.counts[spec.category], 0, 'the acknowledged item is no longer open');
        assert.equal(after.acknowledged[spec.category], 1, 'and it is counted as acknowledged, not dropped');

        // The snapshot must be identical to the LF control, so CR handling
        // never changes what the marker records.
        const lfDir = createTempProject('gsd-7418-lf-');
        try {
          writeAck7418File(lfDir, spec, '\n');
          const lfResult = ack(lfDir, [...spec.ack, '--milestone', 'v1.0', '--at', '2026-08-15']);
          assert.ok(lfResult.success, `${spec.category} LF control acknowledge must succeed. stderr: ${lfResult.error}`);
          const crOut = JSON.parse(result.output);
          const lfOut = JSON.parse(lfResult.output);
          const pickSnapshot = (o) => (spec.snapshotKey ? o[spec.snapshotKey] : { acknowledged: o.acknowledged, category: o.category });
          assert.deepEqual(pickSnapshot(crOut), pickSnapshot(lfOut), 'the recorded snapshot equals the LF control');
        } finally {
          cleanup(lfDir);
        }

        if (spec.mutate) {
          fs.writeFileSync(cr.filePath, spec.mutate(written, '\r'));
          const reopened = audit(tmpDir);
          assert.equal(reopened.counts[spec.category], 1, 'the item reopens when its status/snapshot changes');
          assert.equal(reopened.acknowledged[spec.category], 0, 'the stale marker no longer counts as acknowledged');
        }
      });
    }

    test('#7418: an LF report body with two lone CRs keeps both CR bytes (no new line breaks)', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-VERIFICATION.md');
      const body = '\n# Report\n\nprogress 10%\rprogress 20%\rDone\n';
      fs.writeFileSync(filePath, '---\nphase: 01-alpha\nstatus: gaps_found\n---' + body);

      assert.equal(audit(tmpDir).counts.verification_gaps, 1);
      const result = ack(tmpDir, ['--category', 'verification_gaps', '--phase', '01', '--file', '01-VERIFICATION.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
      assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);

      const written = fs.readFileSync(filePath, 'utf-8');
      assert.ok(written.endsWith(body), `the LF body's lone CR bytes must be unchanged; got ${JSON.stringify(written)}`);
      assert.ok(written.includes('progress 10%\rprogress 20%\rDone'), 'both lone CRs stay inline in the body');
      assert.equal(splitLines(written).filter((line) => line.trim() === '---').length, 2, 'one frontmatter block');
      const parsed = extractFrontmatter(written);
      assert.equal(parsed.status, 'gaps_found');
      assert.equal(parsed.phase, '01-alpha');
      const after = audit(tmpDir);
      assert.equal(after.counts.verification_gaps, 0);
      assert.equal(after.acknowledged.verification_gaps, 1);
    });

    test('#7418 property: any mix of LF, CRLF and lone-CR line endings keeps one frontmatter block and the same body bytes', () => {
      const phaseDir = planningPath('phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '01-VERIFICATION.md');
      const eolArb = fc.constantFrom('\n', '\r\n', '\r');
      const lineArb = fc.constantFrom('alpha', 'beta', 'gamma');
      fc.assert(
        fc.property(
          fc.array(eolArb, { minLength: 6, maxLength: 14 }),
          fc.array(lineArb, { minLength: 1, maxLength: 4 }),
          (eols, bodyLines) => {
            const [fmEol1, fmEol2, fmEol3, bodyLeadEol, ...bodyEols] = eols;
            let body = bodyLeadEol;
            for (let i = 0; i < bodyLines.length; i++) {
              body += bodyLines[i];
              body += i < bodyLines.length - 1 ? bodyEols[i % bodyEols.length] : bodyEols[bodyEols.length - 1];
            }
            const content = '---' + fmEol1 + 'phase: 01-alpha' + fmEol2 + 'status: gaps_found' + fmEol3 + '---' + body;
            fs.writeFileSync(filePath, content);

            const result = ack(tmpDir, ['--category', 'verification_gaps', '--phase', '01', '--file', '01-VERIFICATION.md', '--milestone', 'v1.0', '--at', '2026-08-15']);
            assert.ok(result.success, `acknowledge must succeed. stderr: ${result.error}`);
            const written = fs.readFileSync(filePath, 'utf-8');
            assert.ok(written.endsWith(body), `body bytes changed; input=${JSON.stringify(body)} output=${JSON.stringify(written)}`);
            const normalized = written.replace(/\r\n?/g, '\n');
            assert.equal(splitLines(normalized).filter((line) => line.trim() === '---').length, 2, `exactly one frontmatter block; got ${JSON.stringify(written)}`);
            assert.equal(extractFrontmatter(normalized).status, 'gaps_found');
          },
        ),
        { numRuns: 25 },
      );
    });

    test('#7418 compatibility: a HAND-AUTHORED pre-existing LF acknowledgment marker (never touched by this change\'s writer) is still recognised', () => {
      const phaseDir = planningPath('phases', '03-gamma');
      fs.mkdirSync(phaseDir, { recursive: true });
      const filePath = path.join(phaseDir, '03-UAT.md');
      // The marker's `gap_snapshot` value is computed BY HAND here, per
      // `deriveUatGapSnapshotValue`'s documented shape
      // (`${status}::scenarios=${openScenarioCount}`) — NOT produced by
      // calling the writer — so this exercises the scanner's READ side in
      // isolation against a marker that predates this change entirely. This
      // content has zero `result: pending`/`[pending]` matches, so the open
      // scenario count is 0.
      fs.writeFileSync(
        filePath,
        '---\nstatus: gaps_found\naudit_acknowledged:\n  milestone: v1.0\n  at: "2026-08-15"\n  gap_snapshot: "gaps_found::scenarios=0"\n---\n# UAT\n\n## Gaps\n\n- truth: "something broke"\n  status: open\n',
      );

      const after = audit(tmpDir);
      assert.equal(after.counts.uat_gaps, 0, 'a pre-existing LF acknowledgment marker must still suppress the item after the #7418 fix');
      assert.equal(after.acknowledged.uat_gaps, 1);
    });
  });

  // The scanners trim `status:` before they compare it with the marker, so the
  // writer has to record the same value.
  describe('#7357: acknowledging an item with a padded status', () => {
    const { extractFrontmatter: parseFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');
    let tmpDir;

    beforeEach(() => { tmpDir = createTempProject('gsd-7357-padded-'); });
    afterEach(() => { cleanup(tmpDir); });

    function writePlanning(rel, lines) {
      const filePath = path.join(tmpDir, '.planning', ...rel);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, [...lines, ''].join('\n'));
      return filePath;
    }

    // A status is written inside double quotes, so its padding survives the parse.
    const report = (status) => writePlanning(['phases', '01-alpha', '01-VERIFICATION.md'],
      ['---', `status: "${status}"`, '---', '# Verification']);
    const seed = (statusLines) => writePlanning(['seeds', 'SEED-idea.md'],
      ['---', ...statusLines, '---', '# An idea']);

    const REPORT_ARGS = ['--category', 'verification_gaps', '--phase', '01', '--file', '01-VERIFICATION.md'];
    const SEED_ARGS = ['--category', 'seeds', '--seed-id', 'SEED-idea'];

    function acknowledge(args) {
      return readJson(ack(tmpDir, [...args, '--milestone', 'v1.0', '--at', '2026-08-15']));
    }

    function assertCounts(category, open, acknowledged, message) {
      const out = audit(tmpDir);
      assert.equal(out.counts[category], open, `open ${category}: ${message}`);
      assert.equal(out.acknowledged[category], acknowledged, `acknowledged ${category}: ${message}`);
    }

    function markerStatus(filePath) {
      return parseFrontmatter(fs.readFileSync(filePath, 'utf-8'), filePath).audit_acknowledged.status;
    }

    function assertRoundTrip({ category, args, filePath, expected }) {
      assertCounts(category, 1, 0, 'before acknowledge');
      assert.equal(acknowledge(args).status, expected, 'printed status');
      assert.equal(markerStatus(filePath), expected, 'stored status');
      assertCounts(category, 0, 1, 'after acknowledge');
    }

    for (const [label, written, expected] of [
      ['a trailing space', 'gaps_found ', 'gaps_found'],
      ['a leading space', ' human_needed', 'human_needed'],
      ['tabs on both sides', '\tgaps_found\t', 'gaps_found'],
    ]) {
      test(`#7357: a verification report status with ${label} is acknowledged and stored without it`, () => {
        const filePath = report(written);
        assertRoundTrip({ category: 'verification_gaps', args: REPORT_ARGS, filePath, expected });
      });
    }

    for (const [label, written, expected] of [
      ['a trailing space', 'dormant ', 'dormant'],
      ['spaces on both sides and capitals', ' Triggered ', 'triggered'],
    ]) {
      test(`#7357: a seed status with ${label} is acknowledged and stored without it`, () => {
        const filePath = seed([`status: "${written}"`]);
        assertRoundTrip({ category: 'seeds', args: SEED_ARGS, filePath, expected });
      });
    }

    test('#7357: a seed with a bare `status:` line is acknowledged as dormant', () => {
      const filePath = seed(['status:']);
      assertRoundTrip({ category: 'seeds', args: SEED_ARGS, filePath, expected: 'dormant' });
    });

    test('#7357 control: a seed with no status line is acknowledged as dormant', () => {
      const filePath = seed(['title: An idea']);
      assertRoundTrip({ category: 'seeds', args: SEED_ARGS, filePath, expected: 'dormant' });
    });

    test('#7357: an acknowledged padded verification report reopens when its status changes', () => {
      report('gaps_found ');
      acknowledge(REPORT_ARGS);
      assertCounts('verification_gaps', 0, 1, 'before the edit');

      const filePath = path.join(tmpDir, '.planning', 'phases', '01-alpha', '01-VERIFICATION.md');
      fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf-8').replace('"gaps_found "', '"human_needed "'));

      assertCounts('verification_gaps', 1, 0, 'after the status changed');
    });

    test('#7357: an acknowledged padded seed reopens when its status changes', () => {
      const filePath = seed(['status: "dormant "']);
      acknowledge(SEED_ARGS);
      assertCounts('seeds', 0, 1, 'before the edit');

      fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf-8').replace('"dormant "', '"active "'));

      assertCounts('seeds', 1, 0, 'after the status changed');
    });

    for (const [category, args, write, status] of [
      ['verification_gaps', REPORT_ARGS, (s) => report(s), 'gaps_found'],
      ['seeds', SEED_ARGS, (s) => seed([`status: "${s}"`]), 'dormant'],
    ]) {
      test(`#7357: ${category} stays acknowledged when only the status padding changes`, () => {
        const filePath = write(`${status} `);
        acknowledge(args);
        assertCounts(category, 0, 1, 'before the edit');

        for (const repadded of [`  ${status}`, status]) {
          fs.writeFileSync(filePath, fs.readFileSync(filePath, 'utf-8')
            .replace(/^status: ".*"$/m, `status: "${repadded}"`));
          assertCounts(category, 0, 1, `status written as ${JSON.stringify(repadded)}`);
        }
      });

      test(`#7357: ${category} with a padded marker from an older version stays open until acknowledged again`, () => {
        const filePath = writePlanning(
          category === 'seeds' ? ['seeds', 'SEED-idea.md'] : ['phases', '01-alpha', '01-VERIFICATION.md'],
          ['---', `status: "${status} "`, 'audit_acknowledged:', '  milestone: v1.0', '  at: "2026-08-15"',
            `  status: "${status} "`, '---', '# Old marker'],
        );
        assertCounts(category, 1, 0, 'the old marker does not match');

        acknowledge(args);

        assert.equal(markerStatus(filePath), status, 'stored status');
        assertCounts(category, 0, 1, 'after the second acknowledge');
      });
    }

    for (const [category, args, rel, body] of [
      ['uat_gaps', ['--category', 'uat_gaps', '--phase', '01', '--file', '01-UAT.md'],
        ['phases', '01-alpha', '01-UAT.md'], ['# UAT', '', '## Gaps', '', '- truth: "something broke"', '  status: open']],
      ['debug_sessions', ['--category', 'debug_sessions', '--slug', 'investigate'],
        ['debug', 'investigate.md'], ['## Current Focus', 'digging']],
      ['quick_tasks', ['--category', 'quick_tasks', '--dir', '20260810-fixthing'],
        ['quick', '20260810-fixthing', '20260810-fixthing-SUMMARY.md'], ['body']],
    ]) {
      test(`#7357 control: ${category} with a padded status is still acknowledged`, () => {
        writePlanning(rel, ['---', 'status: "gaps_found "', '---', ...body]);
        assertCounts(category, 1, 0, 'before acknowledge');
        acknowledge(args);
        assertCounts(category, 0, 1, 'after acknowledge');
      });
    }

    // One item per category that keys its marker on `status:`. `word` is a
    // status the scan lists; a thread with no status needs the body heading.
    const UAT_GAPS = ['# UAT', '', '## Gaps', '', '- truth: "something broke"', '  status: open'];
    const CATEGORIES = {
      debug_sessions: {
        word: 'open', body: ['## Current Focus', 'digging'], id: (item) => item.slug,
        rel: (name) => ['debug', `${name}.md`],
        args: (name) => ['--category', 'debug_sessions', '--slug', name],
      },
      quick_tasks: {
        word: 'needs_review', body: ['body'], id: (item) => item.slug,
        rel: (name) => ['quick', name, `${name}-SUMMARY.md`],
        args: (name) => ['--category', 'quick_tasks', '--dir', name],
      },
      threads: {
        word: 'open', body: ['# Thread: idea', '', '## Status: OPEN'], id: (item) => item.slug,
        rel: (name) => ['threads', `${name}.md`],
        args: (name) => ['--category', 'threads', '--slug', name],
      },
      seeds: {
        word: 'dormant', body: ['# An idea'], id: (item) => item.seed_id,
        rel: (name) => ['seeds', `SEED-${name}.md`],
        args: (name) => ['--category', 'seeds', '--seed-id', `SEED-${name}`],
        itemName: (name) => `SEED-${name}`,
      },
      uat_gaps: {
        word: 'gaps_found', body: UAT_GAPS, id: (item) => item.file,
        rel: (name) => ['phases', `${name}-phase`, `${name}-UAT.md`],
        args: (name) => ['--category', 'uat_gaps', '--phase', name, '--file', `${name}-UAT.md`],
        itemName: (name) => `${name}-UAT.md`,
      },
      verification_gaps: {
        word: 'gaps_found', body: ['# Verification'], id: (item) => item.file,
        rel: (name) => ['phases', `${name}-phase`, `${name}-VERIFICATION.md`],
        args: (name) => ['--category', 'verification_gaps', '--phase', name, '--file', `${name}-VERIFICATION.md`],
        itemName: (name) => `${name}-VERIFICATION.md`,
      },
    };

    function writeItem(spec, name, statusLines) {
      return writePlanning(spec.rel(name), ['---', ...statusLines, '---', ...spec.body]);
    }

    function openIds(category) {
      return audit(tmpDir).items[category].map(CATEGORIES[category].id).sort();
    }

    // A report outside the closed set makes the scan itself refuse, so
    // verification reports have their own tests below.
    for (const category of ['debug_sessions', 'quick_tasks', 'threads', 'seeds', 'uat_gaps']) {
      test(`#7357: ${category} with a bare \`status:\` line is listed, and acknowledged, beside another open item`, () => {
        const spec = CATEGORIES[category];
        const itemName = spec.itemName || ((name) => name);
        writeItem(spec, '01', ['status:']);
        writeItem(spec, '02', [`status: ${spec.word}`]);
        assert.deepEqual(openIds(category), [itemName('01'), itemName('02')], 'both are listed');

        acknowledge(spec.args('01'));

        assert.deepEqual(openIds(category), [itemName('02')], 'only the other item is still open');
        assert.equal(audit(tmpDir).acknowledged[category], 1);
      });
    }

    for (const [label, statusLine] of [
      ['a bare `status:` line', 'status:'],
      ['a status in capitals', 'status: GAPS_FOUND'],
      ['a status outside the closed set', 'status: done'],
    ]) {
      test(`#7357: acknowledging a verification report with ${label} is refused and writes nothing`, () => {
        const spec = CATEGORIES.verification_gaps;
        const filePath = writeItem(spec, '01', [statusLine]);
        const before = fs.readFileSync(filePath);

        const result = ack(tmpDir, [...spec.args('01'), '--milestone', 'v1.0', '--json-errors']);

        assert.equal(result.success, false, `acknowledge must fail. stdout: ${result.output}`);
        assert.equal(JSON.parse(result.error).reason, 'verification_status_invalid');
        assert.ok(fs.readFileSync(filePath).equals(before), 'the file is unchanged');
      });
    }

    test('#7357 control: a verification report with no status line is acknowledged as unknown', () => {
      const spec = CATEGORIES.verification_gaps;
      writeItem(spec, '01', ['title: A report']);
      assert.equal(acknowledge(spec.args('01')).status, 'unknown');
    });

    const FORMS = {
      'a plain string': (word) => [`status: ${word}`],
      'a padded string': (word) => [`status: " ${word} "`],
      'capitals': (word) => [`status: ${word.toUpperCase()}`],
      'an empty string': () => ['status: ""'],
      'a bare line': () => ['status:'],
      'no line': () => ['title: An item'],
      'a list': (word) => [`status: [${word}]`],
    };

    // Parity between writer and scanner: whenever acknowledge succeeds, the
    // next scan compares the value it stored, so the item is not open.
    for (const [category, spec] of Object.entries(CATEGORIES)) {
      for (const [form, statusLines] of Object.entries(FORMS)) {
        test(`#7357 parity: ${category} with ${form} never stays open once acknowledged`, () => {
          writeItem(spec, '01', statusLines(spec.word));
          const refused = category === 'verification_gaps' && ['capitals', 'a bare line', 'a list'].includes(form);
          // A report with no status is not a gap, so the scan does not list it.
          const listed = !(category === 'verification_gaps' && (form === 'an empty string' || form === 'no line'));
          if (!refused) assertCounts(category, listed ? 1 : 0, 0, 'before acknowledge');

          const result = ack(tmpDir, [...spec.args('01'), '--milestone', 'v1.0', '--at', '2026-08-15']);

          assert.equal(result.success, !refused, `stdout: ${result.output}\nstderr: ${result.error}`);
          if (!refused) assertCounts(category, 0, listed ? 1 : 0, 'after acknowledge');
        });
      }
    }

    test('#7357: a UAT file with a bare `result:` line is listed beside another open item', () => {
      writeItem(CATEGORIES.uat_gaps, '01', ['result:']);
      writeItem(CATEGORIES.uat_gaps, '02', ['status: gaps_found']);
      assert.deepEqual(openIds('uat_gaps'), ['01-UAT.md', '02-UAT.md']);
    });

    // A status that is there but cannot be read reads as `unknown`, not as absent.
    test('#7357: a thread with a list status and no body heading is listed beside another open item', () => {
      writePlanning(['threads', '01.md'], ['---', 'status: [open]', '---', '# Thread: idea']);
      writeItem(CATEGORIES.threads, '02', ['status: open']);
      assert.deepEqual(openIds('threads'), ['01', '02']);
    });

    test('#7357: a thread with the literal text `status: unknown` is not listed as open', () => {
      writeItem(CATEGORIES.threads, '01', ['status: unknown']);
      writeItem(CATEGORIES.threads, '02', ['status: open']);
      assert.deepEqual(openIds('threads'), ['02']);
    });

    test('#7357: a UAT file with a list status and `result: all_pass` is listed beside another open item', () => {
      writeItem(CATEGORIES.uat_gaps, '01', ['status: [gaps_found]', 'result: all_pass']);
      writeItem(CATEGORIES.uat_gaps, '02', ['status: gaps_found']);
      assert.deepEqual(openIds('uat_gaps'), ['01-UAT.md', '02-UAT.md']);
    });

    for (const [label, statusLine] of [['a bare `status:` line', 'status:'], ['a list status', 'status: [testing]']]) {
      test(`#7357: audit-uat reads a UAT file with ${label}, before and after it is acknowledged`, () => {
        const scenario = (name, line) => writePlanning(['phases', `${name}-phase`, `${name}-UAT.md`],
          ['---', line, '---', '## Tests', '', '### 1. Boot', 'expected: it boots', 'result: pending']);
        const auditUat = () => readJson(runGsdTools(['query', 'audit-uat'], tmpDir));
        const listed = () => auditUat().results.map((entry) => entry.file).sort();
        scenario('01', statusLine);
        scenario('02', 'status: testing');
        assert.deepEqual(listed(), ['01-UAT.md', '02-UAT.md']);

        acknowledge(CATEGORIES.uat_gaps.args('01'));

        assert.deepEqual(listed(), ['02-UAT.md']);
        assert.equal(auditUat().acknowledged_files, 1);
      });
    }
  });
}


// ────────────────────────────────────────────────────────────────────────
// #4378 — audit seed identity agrees with list-seeds; acknowledge resolves
// by canonical id (legacy stems still resolve for back-compat).
// ────────────────────────────────────────────────────────────────────────
{
  const fs = require('node:fs');
  const path = require('node:path');
  const { cleanup } = require('./helpers.cjs');

  function readJson4546(result) {
    assert.ok(result.success, `command must succeed. stdout: ${result.output}\nstderr: ${result.error}`);
    return JSON.parse(result.output);
  }

  function auditJson(tmpDir) {
    return readJson4546(runGsdTools(['audit-open', '--json'], tmpDir));
  }

  function ack4546(tmpDir, args) {
    return runGsdTools(['audit-open', 'acknowledge', ...args, '--json'], tmpDir);
  }

  describe('audit seed identity agrees with list-seeds (#4378)', () => {
    let tmpDir;

    beforeEach(() => { tmpDir = createTempProject('gsd-4378-seedident-'); });
    afterEach(() => { cleanup(tmpDir); });

    function planningPath(...segs) {
      return path.join(tmpDir, '.planning', ...segs);
    }

    function seedItem(output, seedId) {
      const item = output.items.seeds.find((s) => s.seed_id === seedId);
      assert.ok(item, `expected a seed item with seed_id ${seedId}; got: ${JSON.stringify(output.items.seeds.map((s) => s.seed_id))}`);
      return item;
    }

    test('legacy seed publishes the canonical frontmatter id, not the fused filename stem', () => {
      const seedsDir = planningPath('seeds');
      fs.mkdirSync(seedsDir, { recursive: true });
      fs.writeFileSync(path.join(seedsDir, 'SEED-081-region-becomes.md'),
        '---\nid: SEED-081\nstatus: dormant\n---\n# SEED-081: region idea\n', 'utf8');

      const output = auditJson(tmpDir);
      const item = seedItem(output, 'SEED-081');
      assert.strictEqual(item.slug, 'region-becomes',
        'slug is the remainder after the canonical id, matching list-seeds');
      assert.ok(!output.items.seeds.some((s) => s.seed_id === 'SEED-081-region-becomes'),
        'the fused filename stem must not resurface as a second id');
    });

    test('date-suffixed seed publishes its full id (never truncated at the date prefix)', () => {
      const seedsDir = planningPath('seeds');
      fs.mkdirSync(seedsDir, { recursive: true });
      fs.writeFileSync(path.join(seedsDir, 'SEED-260914-k3x-my-slug.md'),
        '---\nid: SEED-260914-k3x\nstatus: dormant\n---\n# SEED-260914-k3x: idea\n', 'utf8');

      const output = auditJson(tmpDir);
      const item = seedItem(output, 'SEED-260914-k3x');
      assert.strictEqual(item.slug, 'my-slug');
    });

    test('acknowledge resolves the canonical id to the real file and writes the marker', () => {
      const seedsDir = planningPath('seeds');
      fs.mkdirSync(seedsDir, { recursive: true });
      const legacyFile = path.join(seedsDir, 'SEED-081-region-becomes.md');
      fs.writeFileSync(legacyFile,
        '---\nid: SEED-081\nstatus: dormant\n---\n# SEED-081: region idea\n', 'utf8');

      const result = ack4546(tmpDir, ['--category', 'seeds', '--seed-id', 'SEED-081', '--milestone', 'v1.0', '--at', '2026-09-15']);
      assert.ok(result.success, `acknowledge by canonical id must succeed. stderr: ${result.error}`);
      assert.match(fs.readFileSync(legacyFile, 'utf-8'), /^status: dormant$/m,
        'verdict-preserving: the seed status line must be unchanged');

      const after = auditJson(tmpDir);
      assert.equal(after.counts.seeds, 0, 'acknowledged seed drops out of counts');
    });

    test('full filename stem still resolves (back-compat with pre-canonical callers)', () => {
      const seedsDir = planningPath('seeds');
      fs.mkdirSync(seedsDir, { recursive: true });
      fs.writeFileSync(path.join(seedsDir, 'SEED-081-region-becomes.md'),
        '---\nid: SEED-081\nstatus: dormant\n---\nbody\n', 'utf8');

      const result = ack4546(tmpDir, ['--category', 'seeds', '--seed-id', 'SEED-081-region-becomes', '--milestone', 'v1.0', '--at', '2026-09-15']);
      assert.ok(result.success, `acknowledge by legacy stem must succeed. stderr: ${result.error}`);
    });

    test('an unknown seed id still fails with the file-not-found error', () => {
      const seedsDir = planningPath('seeds');
      fs.mkdirSync(seedsDir, { recursive: true });
      fs.writeFileSync(path.join(seedsDir, 'SEED-081-region-becomes.md'),
        '---\nid: SEED-081\nstatus: dormant\n---\nbody\n', 'utf8');

      const result = ack4546(tmpDir, ['--category', 'seeds', '--seed-id', 'SEED-999', '--milestone', 'v1.0', '--at', '2026-09-15']);
      assert.equal(result.success, false, 'an unresolvable id must fail');
      assert.match(String(result.error), /file not found: seeds\/SEED-999\.md/,
        'the error names the unresolvable id exactly as before');
    });
  });
}

// ─── #4802: an unparseable frontmatter block must not be spliced over ──────

describe('#4802: acknowledge refuses targets whose frontmatter fails to parse', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject('gsd-4802-'); });
  afterEach(() => { cleanup(tmpDir); });

  function planningPath(...segs) {
    return path.join(tmpDir, '.planning', ...segs);
  }

  // A real YAML SYNTAX error (the issue's second shape: an invalid backslash
  // escape inside a double-quoted value). Note the issue's first shape
  // (unescaped colons inside a double-quoted value) is actually LEGAL YAML —
  // double-quoted scalars may contain colons — so the fixture uses a shape
  // that genuinely fails to parse. Empirically verified against the built
  // frontmatter.cjs: this content returns an object marked
  // FRONTMATTER_UNPARSEABLE.
  const UNPARSEABLE_FM = [
    '---',
    'status: complete',
    'ref: "bad\\q escape"',
    'key-decisions:',
    '  - decision one',
    '---',
  ].join('\n');

  function ack(tmpDir, args) {
    return runGsdTools(['audit-open', 'acknowledge', ...args, '--json'], tmpDir);
  }

  test('threads: an unparseable-frontmatter target is refused, file byte-identical', () => {
    const threadsDir = planningPath('threads');
    fs.mkdirSync(threadsDir, { recursive: true });
    const filePath = path.join(threadsDir, 'broken-yaml.md');
    const before = UNPARSEABLE_FM + '\n# Thread\n';
    fs.writeFileSync(filePath, before, 'utf-8');

    const result = ack(tmpDir, ['--category', 'threads', '--slug', 'broken-yaml', '--milestone', 'v1.0']);
    assert.ok(!result.success, `acknowledge must refuse; stdout: ${result.output}\nstderr: ${result.error}`);
    assert.ok(
      (result.error || '').includes('not parseable YAML') && (result.error || '').includes('broken-yaml.md'),
      `the refusal must name the file and the unparseable frontmatter; stderr: ${result.error}`,
    );
    assert.strictEqual(fs.readFileSync(filePath, 'utf-8'), before,
      'the file must be byte-identical — no splice may discard frontmatter');
  });

  test('uat_gaps (phase-scoped): an unparseable-frontmatter target is refused, file byte-identical', () => {
    const ctxDir = planningPath('phases', '01-init');
    fs.mkdirSync(ctxDir, { recursive: true });
    const filePath = path.join(ctxDir, 'CONTEXT.md');
    const before = UNPARSEABLE_FM + '\n# Context\n';
    fs.writeFileSync(filePath, before, 'utf-8');
    fs.writeFileSync(path.join(ctxDir, '01-01-PLAN.md'), '# Plan\n');

    const result = ack(tmpDir, ['--category', 'uat_gaps', '--phase', '01', '--file', 'CONTEXT.md', '--milestone', 'v1.0']);
    assert.ok(!result.success, `acknowledge must refuse; stdout: ${result.output}\nstderr: ${result.error}`);
    assert.strictEqual(fs.readFileSync(filePath, 'utf-8'), before,
      'the file must be byte-identical — no splice may discard frontmatter');
  });

  // Found while implementing #5105: a block that parses to a bare scalar (a lone
  // no-space `status:open` line) carries no FRONTMATTER_UNPARSEABLE marker, yet is
  // just as unsplicable — the writer's refusal (its one owner) covers it too.
  test('threads: a bare-scalar frontmatter block (`status:open`) is refused, file byte-identical', () => {
    const threadsDir = planningPath('threads');
    fs.mkdirSync(threadsDir, { recursive: true });
    const filePath = path.join(threadsDir, 'nospace.md');
    const before = '---\nstatus:open\n---\n# Thread\n';
    fs.writeFileSync(filePath, before, 'utf-8');

    const result = ack(tmpDir, ['--category', 'threads', '--slug', 'nospace', '--milestone', 'v1.0']);
    assert.ok(!result.success, `acknowledge must refuse; stdout: ${result.output}\nstderr: ${result.error}`);
    assert.ok(
      (result.error || '').includes('not parseable YAML') && (result.error || '').includes('nospace.md'),
      `the refusal must name the file and the unparseable frontmatter; stderr: ${result.error}`,
    );
    assert.strictEqual(fs.readFileSync(filePath, 'utf-8'), before);
  });

  test('threads: a duplicate-key frontmatter block is refused as unreconcilable, file byte-identical', () => {
    const threadsDir = planningPath('threads');
    fs.mkdirSync(threadsDir, { recursive: true });
    const filePath = path.join(threadsDir, 'dup-key.md');
    const before = '---\nstatus: open\nstatus: resolved\n---\n# Thread\n';
    fs.writeFileSync(filePath, before, 'utf-8');

    const result = ack(tmpDir, ['--category', 'threads', '--slug', 'dup-key', '--milestone', 'v1.0']);
    assert.ok(!result.success, `acknowledge must refuse; stdout: ${result.output}\nstderr: ${result.error}`);
    assert.ok(
      (result.error || '').includes('cannot be matched one-to-one') && (result.error || '').includes('dup-key.md'),
      `the refusal must name the file and the reason; stderr: ${result.error}`,
    );
    assert.strictEqual(fs.readFileSync(filePath, 'utf-8'), before);
  });
});

// ─── #4869: the debugger's knowledge base is not a debug session ──────────

describe('#4869: audit-open does not report the debug knowledge base as a session', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject('gsd-4869-'); });
  afterEach(() => { cleanup(tmpDir); });

  // The header gsd-debugger's archive_session step writes: a plain document, no frontmatter.
  const KNOWLEDGE_BASE = [
    '# GSD Debug Knowledge Base',
    '',
    'Resolved debug sessions. Used by `gsd-debugger` to surface known-pattern hypotheses at the start of new investigations.',
    '',
    '---',
    '',
  ].join('\n');

  function writeDebugFile(name, content) {
    const debugDir = path.join(tmpDir, '.planning', 'debug');
    fs.mkdirSync(debugDir, { recursive: true });
    fs.writeFileSync(path.join(debugDir, name), content, 'utf-8');
  }

  function openDebugSlugs() {
    const result = runGsdTools(['audit-open', '--json'], tmpDir);
    assert.ok(result.success, `audit-open must succeed. stderr: ${result.error}`);
    const parsed = JSON.parse(result.output);
    return { count: parsed.counts.debug_sessions, slugs: parsed.items.debug_sessions.map((i) => i.slug) };
  }

  test('a debug directory holding only the knowledge base reports no open session', () => {
    writeDebugFile('knowledge-base.md', KNOWLEDGE_BASE);
    assert.deepStrictEqual(openDebugSlugs(), { count: 0, slugs: [] });
  });

  test('a real session without frontmatter beside the knowledge base is still reported open', () => {
    writeDebugFile('knowledge-base.md', KNOWLEDGE_BASE);
    writeDebugFile('untriaged-crash.md', '# Untriaged crash\n\nNo frontmatter yet.\n');
    assert.deepStrictEqual(openDebugSlugs(), { count: 1, slugs: ['untriaged-crash'] });
  });

  test('resolved and complete sessions beside the knowledge base stay excluded', () => {
    writeDebugFile('knowledge-base.md', KNOWLEDGE_BASE);
    writeDebugFile('fixed-login.md', '---\nstatus: resolved\n---\n');
    writeDebugFile('done-export.md', '---\nstatus: complete\n---\n');
    assert.deepStrictEqual(openDebugSlugs(), { count: 0, slugs: [] });
  });
});
