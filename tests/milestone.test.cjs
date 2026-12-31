// allow-test-rule: source-text-is-the-product
// Reads .md/.json/.yml product files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * GSD Tools Tests - Milestone
 *
 * Covers: milestone complete command, phases clear command,
 * requirements mark-complete command (regex-global fix), new-milestone
 * workflow verification gate, milestone complete version scoping (#3043).
 */

'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup, parseFrontmatter, TOOLS_PATH, TEST_ENV_BASE } = require('./helpers.cjs');
const { runNode, runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');
const { skipUnless, skipIfNoShell, findExecutable } = require('./helpers/bash-probe.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { escapeRegex } = require('../gsd-core/bin/lib/pattern.cjs');

// ─── helpers ─────────────────────────────────────────────────────────────────

function assertShellExit(res, detail) {
  const message = detail || res.stderr || res.stdout;
  assert.strictEqual(res.outcome, OUTCOME.EXITED, message);
  assert.strictEqual(res.timedOut, false, message);
  assert.strictEqual(res.exitCode, 0, message);
}

// Pattern asserting that a `RESOLVED_PLAN_PATH=` line names `name` literally (#7047).
function planPathPattern(name) {
  return new RegExp(`RESOLVED_PLAN_PATH=.*${escapeRegex(name)}`);
}

describe('planPathPattern builds a literal pattern from a file name (#7047)', () => {
  const metachars = ['.', '*', '+', '?', '^', '$', '{', '}', '(', ')', '|', '[', ']', '\\'];

  for (const c of metachars) {
    test(`matches a name containing ${JSON.stringify(c)} literally`, () => {
      const name = `x${c}y.md`;
      assert.match(`RESOLVED_PLAN_PATH=/p/${name}`, planPathPattern(name));
    });
  }

  test('does not read + as a quantifier', () => {
    assert.doesNotMatch('RESOLVED_PLAN_PATH=/p/aab.md', planPathPattern('a+b.md'));
  });

  test('does not read a later . as a wildcard', () => {
    assert.doesNotMatch('RESOLVED_PLAN_PATH=/p/aXbXc', planPathPattern('a.b.c'));
  });
});

// zsh is absent on the ubuntu and windows CI images. skipUnless('zsh') throws
// there; skipIfNoShell (tests/helpers/bash-probe.cjs, the one owner of the rule) skips the test instead.
const skipIfNoZsh = (t) => skipIfNoShell(t, 'zsh');

function makePhaseDir(parentDir) {
  const dir = path.join(parentDir, '.planning', 'phases', '05-05-feature');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeState(tmpDir, extra = '') {
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'STATE.md'),
    `# State\n\n**Status:** In progress\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n${extra}`,
  );
}

function writeRoadmap(tmpDir, content) {
  fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), content);
}

function mkPhaseDir(tmpDir, name, opts = {}) {
  const p = path.join(tmpDir, '.planning', 'phases', name);
  fs.mkdirSync(p, { recursive: true });
  if (opts.plan) fs.writeFileSync(path.join(p, `${name.split('-')[0]}-01-PLAN.md`), '# Plan\n');
  if (opts.oneLiner) {
    fs.writeFileSync(
      path.join(p, `${name.split('-')[0]}-01-SUMMARY.md`),
      `---\none-liner: ${opts.oneLiner}\n---\n# Summary\n`,
    );
  }
  return p;
}

// ─────────────────────────────────────────────────────────────────────────────
// milestone complete command
// ─────────────────────────────────────────────────────────────────────────────

describe('milestone complete command', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('preserves current_phase frontmatter through milestone complete (#2111)', () => {
    // Seed STATE.md mid-phase-19: the real current_phase lives in frontmatter
    // and the only body phase source is the `Phase:` prose line (no explicit
    // `Current Phase:` field — matching what milestoneCompleteCore writes).
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `---\ncurrent_phase: "19"\n---\n# State\n\n**Status:** In progress\n` +
      `**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n\n` +
      `## Current Position\n\nPhase: 19 — EXECUTING\nPlan: 1 of 1\n` +
      `Status: Executing\nLast activity: 2025-01-01 — Running phase\n`,
    );
    // No ROADMAP.md — mirrors 'handles missing ROADMAP.md gracefully' so the
    // milestone-phase-filter guard never fires.

    const result = runGsdTools('milestone complete v0.5 --name Test --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    const fm = parseFrontmatter(state);
    // Fails pre-migration: the unanchored parser mined "5" from
    // "Phase: Milestone v0.5 complete" and clobbered current_phase.
    assert.strictEqual(
      fm.current_phase, '19',
      `current_phase must be preserved across milestone complete, not mined from ` +
      `the version string (#2111); got ${JSON.stringify(fm.current_phase)}`,
    );
  });

  test('archives roadmap, requirements, creates MILESTONES.md', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0 MVP\n\n### Phase 1: Foundation\n**Goal:** Setup\n`);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements\n\n- [ ] User auth\n- [ ] Dashboard\n`,
    );
    writeState(tmpDir);
    mkPhaseDir(tmpDir, '01-foundation', { oneLiner: 'Set up project infrastructure' });

    const result = runGsdTools('milestone complete v1.0 --name MVP Foundation --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.version, 'v1.0');
    assert.strictEqual(output.phases, 1);
    assert.ok(output.archived.roadmap, 'roadmap should be archived');
    assert.ok(output.archived.requirements, 'requirements should be archived');
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'milestones', 'v1.0-ROADMAP.md')),
      'archived roadmap should exist',
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'milestones', 'v1.0-REQUIREMENTS.md')),
      'archived requirements should exist',
    );
    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'MILESTONES.md')));
    const milestones = fs.readFileSync(path.join(tmpDir, '.planning', 'MILESTONES.md'), 'utf-8');
    assert.ok(milestones.includes('v1.0 MVP Foundation'));
    assert.ok(milestones.includes('Set up project infrastructure'));
    // B6 (ADR-3408 §8.3/#3469, independence): the new preservation-warnings
    // channel must not disturb archival/roadmap behavior — it is additive.
    assert.ok(Array.isArray(output.preservation_warnings), 'preservation_warnings must be an array');
  });

  test('#2118 — --dry-run does NOT mutate: no archive, no STATE.md rewrite, no phase move', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0 MVP\n\n### Phase 1: Foundation\n**Goal:** Setup\n`);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements\n\n- [x] User auth\n`,
    );
    writeState(tmpDir);
    const phasePath = mkPhaseDir(tmpDir, '01-foundation', { oneLiner: 'Set up project infrastructure' });

    // Capture pre-state
    const stateBefore = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');

    const result = runGsdTools('milestone complete v1.0 --name Test --dry-run', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.dry_run, true, 'dry_run must be true');
    assert.strictEqual(output.version, 'v1.0');
    assert.ok(output.stats.phases >= 1, 'should count at least 1 phase');
    assert.ok(output.would_archive.roadmap, 'should list roadmap archive plan');
    assert.ok(output.would_archive.requirements, 'should list requirements archive plan');
    assert.ok(
      output.would_archive.phases.includes('01-foundation'),
      'should list phase dir for archive',
    );
    assert.ok(
      Array.isArray(output.accomplishments) && output.accomplishments.includes('Set up project infrastructure'),
      'dry-run preview should surface accomplishments from phase SUMMARY one-liners (#2118)',
    );

    // CRITICAL: no mutations occurred
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'ROADMAP.md')),
      'ROADMAP.md must NOT be archived (dry-run)',
    );
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md')),
      'REQUIREMENTS.md must NOT be archived (dry-run)',
    );
    assert.ok(
      fs.existsSync(phasePath),
      'phase directory must NOT be moved (dry-run)',
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'MILESTONES.md')),
      'MILESTONES.md must NOT be created (dry-run)',
    );
    assert.strictEqual(
      fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8'),
      stateBefore,
      'STATE.md must be unchanged (dry-run)',
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'milestones')),
      'archive dir must NOT be created (dry-run) — platformEnsureDir must be gated',
    );
  });

  test('#2118 — --dry-run --no-archive-phases omits phase list from preview', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0 MVP\n\n### Phase 1: Foundation\n**Goal:** Setup\n`);
    writeState(tmpDir);
    mkPhaseDir(tmpDir, '01-foundation');

    const result = runGsdTools('milestone complete v1.0 --dry-run --no-archive-phases', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.dry_run, true);
    assert.deepStrictEqual(output.would_archive.phases, [], 'phases list must be empty with --no-archive-phases');
  });

  test('#2118 — --dry-run --force bypasses the unstarted-phases guard', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0 MVP\n\n### Phase 1: Foundation\n**Goal:** Setup\n`);
    writeState(tmpDir, 'milestone: v1.0\n');
    // No phase directory for Phase 1 — guard would block without --force

    // Capture pre-state
    const stateBefore = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');

    const result = runGsdTools('milestone complete v1.0 --dry-run --force', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.dry_run, true, 'preview should run past the guard with --force');

    // CRITICAL: --force must still be a zero-mutation dry-run preview
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'milestones')),
      'archive dir must NOT be created (dry-run --force) — platformEnsureDir must be gated',
    );
    assert.strictEqual(
      fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8'),
      stateBefore,
      'STATE.md must be unchanged (dry-run --force)',
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'MILESTONES.md')),
      'MILESTONES.md must NOT be created (dry-run --force)',
    );
  });

  test('#2118 — --dry-run --raw emits structured preview JSON, not the literal "dry-run" string', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0 MVP\n\n### Phase 1: Foundation\n**Goal:** Setup\n`);
    writeState(tmpDir);
    mkPhaseDir(tmpDir, '01-foundation', { oneLiner: 'Set up project infrastructure' });

    const result = runGsdTools(['milestone', 'complete', 'v1.0', '--name', 'Test', '--dry-run', '--raw'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    // Before the fix, output(dryRunResult, raw, 'dry-run') meant --raw discarded
    // the structured payload and printed only the literal string "dry-run",
    // which is not parseable JSON.
    let output;
    assert.doesNotThrow(
      () => { output = JSON.parse(result.output); },
      `--dry-run --raw output must be parseable JSON, not the literal "dry-run" string; got ${JSON.stringify(result.output)}`,
    );
    assert.strictEqual(output.dry_run, true, 'dry_run must be true, not the literal string "dry-run"');
    assert.strictEqual(output.version, 'v1.0');
    assert.ok(
      Array.isArray(output.accomplishments) && output.accomplishments.includes('Set up project infrastructure'),
      'structured preview surviving --raw should include accomplishments',
    );
  });

  test('prepends to existing MILESTONES.md (reverse chronological)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'MILESTONES.md'),
      `# Milestones\n\n## v0.9 Alpha (Shipped: 2025-01-01)\n\n---\n\n`,
    );
    writeRoadmap(tmpDir, `# Roadmap v1.0\n`);
    writeState(tmpDir);

    const result = runGsdTools('milestone complete v1.0 --name Beta --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const milestones = fs.readFileSync(path.join(tmpDir, '.planning', 'MILESTONES.md'), 'utf-8');
    assert.ok(milestones.includes('v0.9 Alpha'));
    assert.ok(milestones.includes('v1.0 Beta'));
    assert.ok(milestones.indexOf('v1.0 Beta') < milestones.indexOf('v0.9 Alpha'), 'new entry before old');
  });

  test('three sequential completions maintain reverse-chronological order', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'MILESTONES.md'),
      `# Milestones\n\n## v1.0 First (Shipped: 2025-01-01)\n\n---\n\n`,
    );
    writeRoadmap(tmpDir, `# Roadmap v1.1\n`);
    writeState(tmpDir);

    assert.ok(runGsdTools('milestone complete v1.1 --name Second --confirm', tmpDir).success);
    writeRoadmap(tmpDir, `# Roadmap v1.2\n`);
    assert.ok(runGsdTools('milestone complete v1.2 --name Third --confirm', tmpDir).success);

    const m = fs.readFileSync(path.join(tmpDir, '.planning', 'MILESTONES.md'), 'utf-8');
    const [i10, i11, i12] = ['v1.0 First', 'v1.1 Second', 'v1.2 Third'].map(s => m.indexOf(s));
    assert.ok(i10 !== -1 && i11 !== -1 && i12 !== -1);
    assert.ok(i12 < i11, 'v1.2 before v1.1');
    assert.ok(i11 < i10, 'v1.1 before v1.0');
  });

  test('archives phase directories with --archive-phases flag', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0\n`);
    writeState(tmpDir);
    mkPhaseDir(tmpDir, '01-foundation', { oneLiner: 'Set up project infrastructure' });

    const result = runGsdTools('milestone complete v1.0 --name MVP --archive-phases --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.archived.phases, true, 'phases should be archived');
    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '01-foundation')));
    assert.ok(!fs.existsSync(path.join(tmpDir, '.planning', 'phases', '01-foundation')));
  });

  test('archived REQUIREMENTS.md contains archive header', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'REQUIREMENTS.md'),
      `# Requirements\n\n- [ ] **TEST-01**: core.cjs has tests\n- [ ] **TEST-02**: more tests\n`,
    );
    writeRoadmap(tmpDir, `# Roadmap v1.0\n`);
    writeState(tmpDir);

    assert.ok(runGsdTools('milestone complete v1.0 --name MVP --confirm', tmpDir).success);

    const archivedReq = fs.readFileSync(
      path.join(tmpDir, '.planning', 'milestones', 'v1.0-REQUIREMENTS.md'), 'utf-8',
    );
    assert.ok(archivedReq.includes('Requirements Archive: v1.0'));
    assert.ok(archivedReq.includes('SHIPPED'));
    assert.ok(archivedReq.includes('Archived:'));
    assert.ok(archivedReq.includes('# Requirements'));
    assert.ok(archivedReq.includes('**TEST-01**'));
  });

  test('STATE.md gets updated during milestone complete', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0\n`);
    writeState(tmpDir);

    const result = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.state_updated, true);

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(state.includes('v1.0 milestone complete'));
    assert.ok(state.includes('v1.0 milestone completed and archived'));
  });

  test('normalizes stale STATE.md narrative tails after milestone complete (#3088)', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0\n`);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\n**Status:** In progress\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n\n## Current Position\n\nPhase: 03 — EXECUTING\nPlan: 03-02\nStatus: Executing\nLast activity: 2025-01-01 — Running phase\n\n## Operator Next Steps\n\n- Re-run /gsd:complete-milestone v1.0\n`,
    );

    const result = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(state.includes('Phase: Milestone v1.0 complete'));
    assert.ok(state.includes('Status: Awaiting next milestone'));
    assert.ok(!state.includes('Re-run /gsd:complete-milestone'));
    assert.ok(state.includes('/gsd-new-milestone'));
  });

  test('appends canonical narrative sections when STATE.md headings are missing (#3088)', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0\n`);
    writeState(tmpDir);

    const result = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(state.includes('## Current Position'));
    assert.ok(state.includes('Phase: Milestone v1.0 complete'));
    assert.ok(state.includes('## Operator Next Steps'));
    assert.ok(state.includes('/gsd-new-milestone'));
  });

  test('handles missing ROADMAP.md gracefully', () => {
    writeState(tmpDir);

    const result = runGsdTools('milestone complete v1.0 --name NoRoadmap --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.archived.roadmap, false);
    assert.strictEqual(output.archived.requirements, false);
    assert.strictEqual(output.milestones_updated, true);
    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'MILESTONES.md')));
  });

  test('scopes stats to current milestone phases only', () => {
    writeRoadmap(tmpDir,
      `# Roadmap v1.1\n\n### Phase 3: New Feature\n**Goal:** Build it\n\n### Phase 4: Polish\n**Goal:** Ship it\n`,
    );
    writeState(tmpDir);

    // Previous milestone phases — must be excluded
    mkPhaseDir(tmpDir, '01-old-setup', { plan: true, oneLiner: 'Old setup work' });
    mkPhaseDir(tmpDir, '02-old-core', { plan: true, oneLiner: 'Old core work' });
    // Current milestone phases
    mkPhaseDir(tmpDir, '03-new-feature', { plan: true, oneLiner: 'Built new feature' });
    const p4 = path.join(tmpDir, '.planning', 'phases', '04-polish');
    fs.mkdirSync(p4, { recursive: true });
    fs.writeFileSync(path.join(p4, '04-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(p4, '04-02-PLAN.md'), '# Plan 2\n');
    fs.writeFileSync(path.join(p4, '04-01-SUMMARY.md'), '---\none-liner: Polished UI\n---\n# Summary\n');

    const result = runGsdTools('milestone complete v1.1 --name "Second Release" --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases, 2, 'should count only phases 3 and 4');
    assert.strictEqual(output.plans, 3, 'should count only plans from phases 3 and 4');
    assert.ok(output.accomplishments.includes('Built new feature'));
    assert.ok(output.accomplishments.includes('Polished UI'));
    assert.ok(!output.accomplishments.includes('Old setup work'));
    assert.ok(!output.accomplishments.includes('Old core work'));
  });

  test('archive-phases only archives current milestone phases', () => {
    writeRoadmap(tmpDir,
      `# Roadmap v1.1\n\n### Phase 2: Current Work\n**Goal:** Do it\n`,
    );
    writeState(tmpDir);
    mkPhaseDir(tmpDir, '01-old', { plan: true });
    mkPhaseDir(tmpDir, '02-current', { plan: true });

    assert.ok(runGsdTools('milestone complete v1.1 --name Test --archive-phases --confirm', tmpDir).success);

    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'milestones', 'v1.1-phases', '02-current')));
    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'phases', '01-old')));
  });

  test('phase 1 in roadmap does NOT match directory 10-something (no prefix collision)', () => {
    writeRoadmap(tmpDir,
      `# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n`,
    );
    writeState(tmpDir);
    mkPhaseDir(tmpDir, '01-foundation', { plan: true, oneLiner: 'Foundation work' });
    mkPhaseDir(tmpDir, '10-scaling', { plan: true, oneLiner: 'Scaling work' });

    const result = runGsdTools('milestone complete v1.0 --name MVP --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases, 1, 'should count only phase 1, not phase 10');
    assert.strictEqual(output.plans, 1);
    assert.ok(output.accomplishments.includes('Foundation work'));
    assert.ok(!output.accomplishments.includes('Scaling work'));
  });

  test('non-numeric directory is excluded when milestone scoping is active', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0\n\n### Phase 1: Core\n**Goal:** Build core\n`);
    writeState(tmpDir);
    mkPhaseDir(tmpDir, '01-core', { plan: true });
    const misc = path.join(tmpDir, '.planning', 'phases', 'notes');
    fs.mkdirSync(misc, { recursive: true });
    fs.writeFileSync(path.join(misc, 'PLAN.md'), '# Not a phase\n');

    const result = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(result.success);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases, 1);
    assert.strictEqual(output.plans, 1);
  });

  test('large phase numbers (456, 457) scope correctly', () => {
    writeRoadmap(tmpDir,
      `# Roadmap v1.49\n\n### Phase 456: DACP\n**Goal:** Ship DACP\n\n### Phase 457: Integration\n**Goal:** Integrate\n`,
    );
    writeState(tmpDir);
    mkPhaseDir(tmpDir, '456-dacp', { plan: true });
    mkPhaseDir(tmpDir, '457-integration', { plan: true });
    mkPhaseDir(tmpDir, '45-old', { plan: true });

    const result = runGsdTools('milestone complete v1.49 --name DACP --confirm', tmpDir);
    assert.ok(result.success);
    assert.strictEqual(JSON.parse(result.output).phases, 2);
  });

  test('counts tasks from **Tasks:** N in summary body', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n`);
    writeState(tmpDir);
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(
      path.join(p1, '01-01-SUMMARY.md'),
      `---\none-liner: Built the foundation\n---\n\n# Phase 1: Foundation Summary\n\n**Built the foundation**\n\n## Performance\n\n- **Duration:** 28 min\n- **Tasks:** 7\n- **Files modified:** 12\n`,
    );

    const result = runGsdTools('milestone complete v1.0 --name MVP --confirm', tmpDir);
    assert.ok(result.success);
    assert.strictEqual(JSON.parse(result.output).tasks, 7);
  });

  test('extracts one-liner from body when not in frontmatter', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0\n\n### Phase 1: Foundation\n**Goal:** Setup\n`);
    writeState(tmpDir);
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(
      path.join(p1, '01-01-SUMMARY.md'),
      `---\nphase: "01"\n---\n\n# Phase 1: Foundation Summary\n\n**JWT auth with refresh rotation using jose library**\n\n## Performance\n`,
    );

    const result = runGsdTools('milestone complete v1.0 --name MVP --confirm', tmpDir);
    assert.ok(result.success);
    assert.ok(JSON.parse(result.output).accomplishments.includes('JWT auth with refresh rotation using jose library'));
  });

  test('updates STATE.md with plain format fields', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0\n`);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `# State\n\nStatus: In progress\nLast Activity: 2025-01-01\nLast Activity Description: Working\n`,
    );

    const result = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(result.success);
    assert.ok(fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8').includes('v1.0 milestone complete'));
  });

  test('handles empty phases directory', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0\n`);
    writeState(tmpDir);

    const result = runGsdTools('milestone complete v1.0 --name EmptyPhases --confirm', tmpDir);
    assert.ok(result.success);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases, 0);
    assert.strictEqual(output.plans, 0);
    assert.strictEqual(output.tasks, 0);
  });

  // #3685: state_updated/milestones_updated were reported via
  // fs.existsSync(statePath) and a hardcoded `true` respectively — neither
  // consulted whether the file's content actually changed in the
  // transaction. Both now mirror requirements_updated's diff-tracking
  // contract. Clock is pinned (GSD_TEST_MODE + GSD_NOW_MS) because
  // syncStateFrontmatter stamps a millisecond-resolution `last_updated:`
  // field on every STATE.md write — an unpinned second run would genuinely
  // differ by that timestamp alone, masking the no-op this test needs to
  // observe.
  describe('write-flag content-change contract (#3685)', () => {
    const PINNED_CLOCK_ENV = { GSD_TEST_MODE: '1', GSD_NOW_MS: '1750000000000' };

    test('state_updated is true and STATE.md content actually changes on a genuine completion', () => {
      writeRoadmap(tmpDir, `# Roadmap v1.0\n`);
      writeState(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');
      const stateBefore = fs.readFileSync(statePath, 'utf-8');

      const result = runGsdTools(['milestone', 'complete', 'v1.0', '--name', 'Test', '--confirm'], tmpDir, PINNED_CLOCK_ENV);
      assert.ok(result.success, `Command failed: ${result.error}`);

      const output = JSON.parse(result.output);
      const stateAfter = fs.readFileSync(statePath, 'utf-8');
      assert.notEqual(stateAfter, stateBefore, 'precondition: STATE.md content must actually change');
      assert.strictEqual(output.state_updated, true, 'state_updated must be true for a genuine rewrite');
      assert.strictEqual(output.milestones_updated, true, 'milestones_updated must be true for a genuine rewrite');
    });

    test('state_updated is false when a second identical completion rewrites nothing (#3685)', () => {
      writeRoadmap(tmpDir, `# Roadmap v1.0\n`);
      writeState(tmpDir);
      const statePath = path.join(tmpDir, '.planning', 'STATE.md');

      const run1 = runGsdTools(['milestone', 'complete', 'v1.0', '--name', 'Test', '--force', '--confirm'], tmpDir, PINNED_CLOCK_ENV);
      assert.ok(run1.success, `first milestone complete failed: ${run1.error}`);
      const stateAfter1 = fs.readFileSync(statePath, 'utf-8');

      // Second call: STATE.md is already in its "milestone complete" closure
      // shape, so re-running the same closure transform against it is a
      // genuine no-op for STATE.md content, even though MILESTONES.md still
      // gains a new (duplicate-looking) entry each call — the two flags are
      // independent and must not be conflated.
      const run2 = runGsdTools(['milestone', 'complete', 'v1.0', '--name', 'Test', '--force', '--confirm'], tmpDir, PINNED_CLOCK_ENV);
      assert.ok(run2.success, `second milestone complete failed: ${run2.error}`);
      const stateAfter2 = fs.readFileSync(statePath, 'utf-8');

      assert.equal(stateAfter2, stateAfter1, 'STATE.md must be byte-identical across the no-op second run');
      const output2 = JSON.parse(run2.output);
      assert.strictEqual(
        output2.state_updated, false,
        'fs.existsSync() reported true here, masking the no-op (#3685)',
      );
      // milestones_updated has no reachable no-op path: the MILESTONES.md
      // write unconditionally inserts a new entry block every call, so its
      // content always differs from the pre-call file — pinning the
      // true-direction here instead of fabricating a no-op case.
      assert.strictEqual(output2.milestones_updated, true, 'milestones_updated stays true — MILESTONES.md always gains a new entry');
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ADR-3408 §8.3 Matrix B (#3469): cmdMilestoneComplete now routes through the
// shared write-seam composition (syncAndPreserveStateMd) instead of the bare
// writeStateMd — the "real exposure" Finding 2 identified (the #3374 shape,
// applied to milestone.complete). Test matrix:
// .gsd/phase/refactor-3469-one-write-seam/50-test-matrix.md
// ─────────────────────────────────────────────────────────────────────────────

describe('ADR-3408 §8.3 Matrix B: cmdMilestoneComplete preserves + warns (#3469)', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  // Frontmatter + a ## Session Stopped at body line milestoneCompleteCore
  // never touches — the delta is therefore always "unchanged" for this
  // field, exactly the #3374 shape (a stale body value vs. a curated
  // frontmatter value) that Finding 2 says was silently clobbered pre-#3469.
  function writeStateWithSession(dir, { fmStoppedAt, sessionStoppedAt, fmStatus = 'executing' } = {}) {
    const fmLines = ['---', 'gsd_state_version: 1.0'];
    if (fmStatus !== null) fmLines.push(`status: ${fmStatus}`);
    if (fmStoppedAt !== undefined && fmStoppedAt !== null) fmLines.push(`stopped_at: "${fmStoppedAt}"`);
    fmLines.push('---', '');
    const bodyLines = [
      '# State',
      '',
      '**Status:** In progress',
      '**Last Activity:** 2025-01-01',
      '**Last Activity Description:** Working',
      '',
      '## Session',
      '',
      '**Last session:** 2025-01-01T00:00:00.000Z',
    ];
    if (sessionStoppedAt !== undefined && sessionStoppedAt !== null) {
      bodyLines.push(`**Stopped at:** ${sessionStoppedAt}`);
    }
    bodyLines.push('');
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), fmLines.concat(bodyLines).join('\n'));
  }

  // B1: stale body stopped_at, fresher frontmatter — frontmatter preserved.
  test('B1: stale body Stopped at does not clobber a fresher curated frontmatter stopped_at', () => {
    writeStateWithSession(tmpDir, { fmStoppedAt: 'Phase 7 verified PASS', sessionStoppedAt: 'Phase 3 work' });

    const result = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    const fm = parseFrontmatter(state);
    assert.strictEqual(
      fm.stopped_at,
      'Phase 7 verified PASS',
      `frontmatter stopped_at must be preserved over the stale body value; got ${JSON.stringify(fm.stopped_at)}`,
    );
  });

  // B2 (consumer-level, the criterion-6 substitute): the preserved value is
  // observable through a SEPARATE subsequent CLI call reading the persisted
  // file — not just this test's own fs.readFileSync of the writer's output.
  test('B2: the preserved frontmatter value is observable via a separate `state get` call', () => {
    writeStateWithSession(tmpDir, { fmStoppedAt: 'Phase 7 verified PASS', sessionStoppedAt: 'Phase 3 work' });

    const complete = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(complete.success, `Command failed: ${complete.error}`);

    const got = runGsdTools('state get stopped_at', tmpDir);
    assert.ok(got.success, `state get failed: ${got.error}`);
    const gotOutput = JSON.parse(got.output);
    assert.ok(
      typeof gotOutput.stopped_at === 'string' && gotOutput.stopped_at.includes('Phase 7 verified PASS'),
      `a second, independent CLI call must observe the preserved value; got ${JSON.stringify(gotOutput)}`,
    );
  });

  // B3: divergence emits a structured, typed warning — never a rendered
  // message. `preservation_warnings` (NOT `warnings`) is a distinct field
  // shape from cmdPhaseComplete's prose `warnings: string[]` — see
  // milestone.cts's own comment on Generative Fix Divergence.
  test('B3: a preserved divergence emits preservation_warnings[0].field === "stopped_at"', () => {
    writeStateWithSession(tmpDir, { fmStoppedAt: 'Phase 7 verified PASS', sessionStoppedAt: 'Phase 3 work' });

    const result = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.ok(Array.isArray(output.preservation_warnings));
    assert.ok(output.preservation_warnings.length > 0, 'a divergence must produce at least one warning');
    assert.strictEqual(output.preservation_warnings[0].field, 'stopped_at');
    assert.strictEqual(output.preservation_warnings[0].reason, 'preserved-over-disagreeing-derived');
  });

  // B4 (the false-positive guard): the body is genuinely newer THIS write —
  // milestoneCompleteCore unconditionally rewrites body Status, so the delta
  // always fires "changed" for `status`; the stale curated frontmatter value
  // must NOT be restored, and no warning is emitted for it.
  test('B4: a body field genuinely changed by this write is not preserved, and emits no warning', () => {
    // #3469: `normalizeStateStatus` keyword-maps any "complete"-containing
    // text to 'completed', and this write's own new body value ("v1.0
    // milestone complete") legitimately derives to 'completed' too — so a
    // stale curated value of 'completed' cannot discriminate "body won" from
    // "stale value survived". Use a stale value that cannot collide with the
    // derived result.
    writeStateWithSession(tmpDir, { fmStatus: 'executing', fmStoppedAt: undefined, sessionStoppedAt: undefined });

    const result = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const statusWarning = output.preservation_warnings.find((w) => w.field === 'status');
    assert.strictEqual(statusWarning, undefined, 'status changed this write — must not be reported preserved');

    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    const fm = parseFrontmatter(state);
    assert.notStrictEqual(fm.status, 'executing', 'the stale curated status must not survive — body won');
    assert.strictEqual(fm.status, 'completed', 'body-derived status must land');
  });

  // B5 (boundary): no pre-existing curated frontmatter to diverge from — no
  // warning is emitted at all, and output is otherwise unaffected.
  test('B5: no divergence at all — preservation_warnings is empty', () => {
    writeRoadmap(tmpDir, `# Roadmap v1.0 MVP\n\n### Phase 1: Foundation\n**Goal:** Setup\n`);
    // #3469: give Phase 1 a matching phase directory so the pre-existing
    // unstarted-phase guard (src/milestone.cts) does not trip before any
    // write-seam code runs — keeps this test exercising the real happy path.
    mkPhaseDir(tmpDir, '01-foundation', { oneLiner: 'Setup' });
    writeState(tmpDir); // no frontmatter at all — nothing curated to diverge from

    const result = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(output.preservation_warnings, []);
  });

  // ADR-3408 §8.5 Matrix B3 (#3471, regression-only): D1's guard deletion and
  // D3's cmdStateJson change both scope explicitly to `state.cts`/the write
  // seam — `cmdMilestoneComplete` (src/milestone.cts) is untouched by this
  // phase (per the implementation report: "No changes to src/milestone.cts").
  // Re-runs the exact B1/B3 shape above as this phase's own pin, so a future
  // change cannot silently regress it without a Phase-4-owned test noticing.
  test('B3 (#3471 regression pin): preservation_warnings shape and content unchanged by Phase 4', () => {
    writeStateWithSession(tmpDir, { fmStoppedAt: 'Phase 7 verified PASS', sessionStoppedAt: 'Phase 3 work' });

    const result = runGsdTools('milestone complete v1.0 --name Test --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.deepStrictEqual(
      output.preservation_warnings,
      [{ field: 'stopped_at', reason: 'preserved-over-disagreeing-derived' }],
      'cmdMilestoneComplete\'s preservation_warnings shape must be unaffected by Phase 4 (#3471)',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phases clear command
// ─────────────────────────────────────────────────────────────────────────────

describe('phases clear command', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('deletes normal phase directories when --confirm is passed', () => {
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan\n');

    const result = runGsdTools('phases clear --confirm', tmpDir);
    assert.ok(result.success);
    assert.strictEqual(JSON.parse(result.output).cleared, 1);
    assert.ok(!fs.existsSync(p1));
  });

  test('requires --confirm when phase directories exist', () => {
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.mkdirSync(p1, { recursive: true });
    assert.ok(!runGsdTools('phases clear', tmpDir).success);
  });

  test('preserves 999.x backlog phase directories during clear (#1853)', () => {
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-setup');
    const p999a = path.join(tmpDir, '.planning', 'phases', '999.1-some-idea');
    const p999b = path.join(tmpDir, '.planning', 'phases', '999.2-another-idea');
    fs.mkdirSync(p1, { recursive: true });
    fs.mkdirSync(p999a, { recursive: true });
    fs.mkdirSync(p999b, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(p999a, 'PLAN.md'), '# Backlog\n');
    fs.writeFileSync(path.join(p999b, 'PLAN.md'), '# Backlog 2\n');

    const result = runGsdTools('phases clear --confirm', tmpDir);
    assert.ok(result.success);
    assert.strictEqual(JSON.parse(result.output).cleared, 1);
    assert.ok(!fs.existsSync(p1));
    assert.ok(fs.existsSync(p999a));
    assert.ok(fs.existsSync(p999b));
  });

  test('reports 0 cleared when only backlog phases exist', () => {
    const p999a = path.join(tmpDir, '.planning', 'phases', '999.1-idea');
    fs.mkdirSync(p999a, { recursive: true });

    const result = runGsdTools('phases clear --confirm', tmpDir);
    assert.ok(result.success);
    assert.strictEqual(JSON.parse(result.output).cleared, 0);
    assert.ok(fs.existsSync(p999a));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// requirements mark-complete command — regex global-state fix (#milestone-regex-global)
// ─────────────────────────────────────────────────────────────────────────────

describe('requirements mark-complete command', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  function writeRequirements(tmpDir, content) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), content, 'utf-8');
  }

  function readRequirements(tmpDir) {
    return fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
  }

  const STANDARD_REQUIREMENTS = `# Requirements

## Test Coverage
- [ ] **TEST-01**: core.cjs has tests for loadConfig
- [ ] **TEST-02**: core.cjs has tests for resolveModelInternal
- [x] **TEST-03**: core.cjs has tests for escapeRegex (already complete)

## Bug Regressions
- [ ] **REG-01**: Test confirms loadConfig returns model_overrides

## Infrastructure
- [ ] **INFRA-01**: GitHub Actions workflow runs tests

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| TEST-01 | Phase 1 | Pending |
| TEST-02 | Phase 1 | Pending |
| TEST-03 | Phase 1 | Complete |
| REG-01 | Phase 1 | Pending |
| INFRA-01 | Phase 6 | Pending |
`;

  // #2140: a traceability table EXISTS but has no row for the ID being completed.
  // Only the checkbox can reconcile; the table surface is unsynced. The CLI must
  // not report this as a payload indistinguishable from a full reconcile.
  const TABLE_WITHOUT_FOO = `# Requirements

## Coverage
- [ ] **FOO-01**: feature one
- [ ] **BAR-01**: feature two

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| BAR-01 | Phase 1 | Pending |
`;

  test('#2140 checkbox-only reconcile surfaces table_unmatched (not silent success)', () => {
    writeRequirements(tmpDir, TABLE_WITHOUT_FOO);

    const result = runGsdTools('requirements mark-complete FOO-01', tmpDir);
    assert.ok(result.success);

    const out = JSON.parse(result.output);
    // The checkbox WAS written, so it is in marked_complete...
    assert.ok(out.marked_complete.includes('FOO-01'), 'checkbox reconcile is reported');
    // ...but the traceability table had no FOO-01 row, which must be surfaced.
    assert.ok(Array.isArray(out.table_unmatched), 'table_unmatched bucket must exist');
    assert.ok(out.table_unmatched.includes('FOO-01'),
      'an ID with a checkbox but no table row must be surfaced as table_unmatched');

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **FOO-01**'), 'checkbox should be checked');
    // The table is untouched (no FOO-01 row synthesized).
    assert.ok(!content.includes('FOO-01 | Phase'), 'no FOO-01 row should be invented');

    // ADR-2143 §6 write-set: additive structured read of the same per-surface
    // facts — checkbox surface applied (fresh write this run), traceability
    // surface did NOT (no row existed to flip), so the set is not complete.
    // This does not change `updated`/`marked_complete` above. Per-ID: each
    // outcome carries `requirement` so a multi-ID batch cannot OR one ID's
    // outcome into another's (the #2140 class one level up).
    assert.deepStrictEqual(out.write_set, [
      { requirement: 'FOO-01', surface: 'checkbox', applied: true },
      { requirement: 'FOO-01', surface: 'traceability', applied: false },
    ]);
    assert.strictEqual(out.write_set_complete, false,
      'writeSetComplete requires EVERY surface applied, not an OR — a checkbox-only write is not complete');
  });

  test('#2140 re-run on the half-written file does NOT mask the drift as already_complete', () => {
    writeRequirements(tmpDir, TABLE_WITHOUT_FOO);
    // First run: flips the checkbox, surfaces table_unmatched.
    runGsdTools('requirements mark-complete FOO-01', tmpDir);
    // Second run on the now-[x]-checkbox-with-no-row file.
    const result = runGsdTools('requirements mark-complete FOO-01', tmpDir);
    assert.ok(result.success);
    const out = JSON.parse(result.output);

    assert.ok(!out.already_complete.includes('FOO-01'),
      'a [x] checkbox with no table row is PARTIALLY reconciled, not already_complete');
    assert.ok(!out.marked_complete.includes('FOO-01'),
      'nothing flipped on re-run, so not marked_complete');
    assert.ok(out.table_unmatched.includes('FOO-01'),
      'the drift must still be surfaced as table_unmatched on re-run');

    // ADR-2143 §6 write-set: nothing was written THIS run on either surface
    // (checkbox was already [x], the row still doesn't exist), so both
    // surfaces report applied:false and the set is not complete.
    assert.deepStrictEqual(out.write_set, [
      { requirement: 'FOO-01', surface: 'checkbox', applied: false },
      { requirement: 'FOO-01', surface: 'traceability', applied: false },
    ]);
    assert.strictEqual(out.write_set_complete, false);
  });

  test('#2140 no traceability table at all → still a clean success (no table_unmatched)', () => {
    // A REQUIREMENTS.md with no traceability table is legitimate; a checkbox-only
    // reconcile must remain an unqualified success with no table_unmatched entry.
    writeRequirements(tmpDir, '# Requirements\n\n- [ ] **NO-TABLE-01**: thing\n');
    const result = runGsdTools('requirements mark-complete NO-TABLE-01', tmpDir);
    assert.ok(result.success);
    const out = JSON.parse(result.output);
    assert.ok(out.marked_complete.includes('NO-TABLE-01'));
    assert.ok(!out.table_unmatched || !out.table_unmatched.includes('NO-TABLE-01'),
      'no table_unmatched when there is no traceability table');

    // ADR-2143 §6 write-set: the traceability surface is omitted entirely
    // (not reported as a false applied:false) when the file has no
    // traceability table — nothing was required of it. A single-surface
    // write-set that fully applied is complete.
    assert.deepStrictEqual(out.write_set, [
      { requirement: 'NO-TABLE-01', surface: 'checkbox', applied: true },
    ]);
    assert.strictEqual(out.write_set_complete, true);
  });

  test('#2140-class multi-ID: one ID\'s partial reconcile is not masked by another ID\'s full one', () => {
    // Adversarial-review regression: write_set/write_set_complete were built
    // from two INVOCATION-WIDE booleans OR-accumulated across every ID in the
    // batch, so a fully-reconciled REQ-02 in the same call could mask a
    // checkbox-only partial write on REQ-01. The write-set must be tracked
    // PER (requirement, surface) so REQ-01's unmatched traceability row
    // cannot be hidden by REQ-02 reconciling cleanly.
    writeRequirements(
      tmpDir,
      `# Requirements

## Coverage
- [ ] **REQ-01**: feature one (no traceability row)
- [ ] **REQ-02**: feature two (has traceability row)

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| REQ-02 | Phase 1 | Pending |
`,
    );

    const result = runGsdTools('requirements mark-complete REQ-01,REQ-02', tmpDir);
    assert.ok(result.success);
    const out = JSON.parse(result.output);

    // Pre-existing fields are unchanged: both checkboxes flip (marked_complete),
    // REQ-01 has no table row so it surfaces as table_unmatched.
    assert.deepStrictEqual(out.marked_complete.sort(), ['REQ-01', 'REQ-02']);
    assert.deepStrictEqual(out.table_unmatched, ['REQ-01']);
    assert.deepStrictEqual(out.not_found, []);
    assert.deepStrictEqual(out.already_complete, []);

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **REQ-01**'), 'REQ-01 checkbox should be checked');
    assert.ok(content.includes('- [x] **REQ-02**'), 'REQ-02 checkbox should be checked');
    assert.ok(content.includes('| REQ-02 | Phase 1 | Complete |'), 'REQ-02 table row should be Complete');
    assert.ok(!content.includes('REQ-01 | Phase'), 'no REQ-01 row should be invented');

    // The write-set is now per-ID: REQ-01's traceability surface did NOT
    // apply (no row to flip) even though REQ-02's did — the aggregate must
    // not OR REQ-02's success into REQ-01's outcome.
    assert.deepStrictEqual(out.write_set, [
      { requirement: 'REQ-01', surface: 'checkbox', applied: true },
      { requirement: 'REQ-01', surface: 'traceability', applied: false },
      { requirement: 'REQ-02', surface: 'checkbox', applied: true },
      { requirement: 'REQ-02', surface: 'traceability', applied: true },
    ]);
    // Because REQ-01's traceability entry did not apply, the batch as a
    // whole is NOT complete — this is the exact bug the fix closes.
    assert.strictEqual(out.write_set_complete, false,
      'REQ-01\'s unmatched traceability row must not be masked by REQ-02 fully reconciling');
  });

  test('#2140-class multi-ID: fully-reconciled batch reports write_set_complete:true', () => {
    writeRequirements(
      tmpDir,
      `# Requirements

## Coverage
- [ ] **REQ-01**: feature one
- [ ] **REQ-02**: feature two

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| REQ-01 | Phase 1 | Pending |
| REQ-02 | Phase 1 | Pending |
`,
    );

    const result = runGsdTools('requirements mark-complete REQ-01,REQ-02', tmpDir);
    assert.ok(result.success);
    const out = JSON.parse(result.output);

    assert.deepStrictEqual(out.marked_complete.sort(), ['REQ-01', 'REQ-02']);
    assert.deepStrictEqual(out.table_unmatched, []);

    assert.deepStrictEqual(out.write_set, [
      { requirement: 'REQ-01', surface: 'checkbox', applied: true },
      { requirement: 'REQ-01', surface: 'traceability', applied: true },
      { requirement: 'REQ-02', surface: 'checkbox', applied: true },
      { requirement: 'REQ-02', surface: 'traceability', applied: true },
    ]);
    assert.strictEqual(out.write_set_complete, true);
  });

  test('marks single requirement complete (checkbox + table)', () => {
    writeRequirements(tmpDir, STANDARD_REQUIREMENTS);

    const result = runGsdTools('requirements mark-complete TEST-01', tmpDir);
    assert.ok(result.success);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, true);
    assert.ok(output.marked_complete.includes('TEST-01'));

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **TEST-01**'), 'checkbox should be checked');
    assert.ok(content.includes('| TEST-01 | Phase 1 | Complete |'), 'table row should be Complete');
    assert.ok(content.includes('- [ ] **TEST-02**'), 'TEST-02 should remain unchecked');

    // ADR-2143 §6 write-set: both surfaces got a fresh write this run, so the
    // write-set is complete.
    assert.deepStrictEqual(output.write_set, [
      { requirement: 'TEST-01', surface: 'checkbox', applied: true },
      { requirement: 'TEST-01', surface: 'traceability', applied: true },
    ]);
    assert.strictEqual(output.write_set_complete, true);
  });

  test('#2245 F1: traceability write is NOT fooled by an earlier Out of Scope table', () => {
    // The shipped requirements template (gsd-core/templates/requirements.md)
    // puts an `## Out of Scope` table (`| Feature | Reason |`, no Status
    // column) BEFORE `## Traceability`. updateTableCell binds to the FIRST
    // GFM table in whatever text it is given — an unscoped whole-file call
    // targets the Out-of-Scope table instead and silently fails with
    // `unknown column: Status`, so the real Traceability row is never
    // flipped even though the checkbox surface flips and the command
    // reports success (the #2140 silent-divergence class one level deeper).
    writeRequirements(
      tmpDir,
      `# Requirements

## Coverage
- [ ] **REQ-001**: feature one

## Out of Scope

| Feature | Reason |
|---------|--------|
| Foo | Bar |

## Traceability

| REQ-ID | Phase | Status |
|--------|-------|--------|
| REQ-001 | 1 | Pending |
`,
    );

    const result = runGsdTools('requirements mark-complete REQ-001', tmpDir);
    assert.ok(result.success);
    const out = JSON.parse(result.output);

    assert.ok(out.marked_complete.includes('REQ-001'));
    assert.deepStrictEqual(out.table_unmatched, [],
      'the Traceability row for REQ-001 DOES exist — it must not be reported as unmatched');
    assert.deepStrictEqual(out.write_set, [
      { requirement: 'REQ-001', surface: 'checkbox', applied: true },
      { requirement: 'REQ-001', surface: 'traceability', applied: true },
    ]);
    assert.strictEqual(out.write_set_complete, true,
      'both surfaces applied — the write is fully reconciled, not just the checkbox');

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **REQ-001**'), 'checkbox should be checked');
    assert.ok(content.includes('| REQ-001 | 1 | Complete |'),
      'the Traceability row (NOT the Out of Scope table) must be flipped to Complete');
    assert.ok(content.includes('| Foo | Bar |'), 'the Out of Scope table must be left untouched');
  });

  test('handles mixed prefixes in single call (TEST-XX, REG-XX, INFRA-XX)', () => {
    writeRequirements(tmpDir, STANDARD_REQUIREMENTS);

    const result = runGsdTools('requirements mark-complete TEST-01,REG-01,INFRA-01', tmpDir);
    assert.ok(result.success);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.marked_complete.length, 3);
    assert.ok(output.marked_complete.includes('TEST-01'));
    assert.ok(output.marked_complete.includes('REG-01'));
    assert.ok(output.marked_complete.includes('INFRA-01'));

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **TEST-01**'));
    assert.ok(content.includes('- [x] **REG-01**'));
    assert.ok(content.includes('- [x] **INFRA-01**'));
    assert.ok(content.includes('| TEST-01 | Phase 1 | Complete |'));
    assert.ok(content.includes('| REG-01 | Phase 1 | Complete |'));
    assert.ok(content.includes('| INFRA-01 | Phase 6 | Complete |'));
  });

  test('accepts space-separated IDs', () => {
    writeRequirements(tmpDir, STANDARD_REQUIREMENTS);

    const result = runGsdTools('requirements mark-complete TEST-01 TEST-02', tmpDir);
    assert.ok(result.success);
    assert.strictEqual(JSON.parse(result.output).marked_complete.length, 2);

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **TEST-01**'));
    assert.ok(content.includes('- [x] **TEST-02**'));
  });

  test('accepts bracket-wrapped IDs [REQ-01, REQ-02]', () => {
    writeRequirements(tmpDir, STANDARD_REQUIREMENTS);

    const result = runGsdTools('requirements mark-complete [TEST-01,TEST-02]', tmpDir);
    assert.ok(result.success);
    assert.strictEqual(JSON.parse(result.output).marked_complete.length, 2);

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **TEST-01**'));
    assert.ok(content.includes('- [x] **TEST-02**'));
  });

  test('returns not_found for invalid IDs while updating valid ones', () => {
    writeRequirements(tmpDir, STANDARD_REQUIREMENTS);

    const result = runGsdTools('requirements mark-complete TEST-01,FAKE-99', tmpDir);
    assert.ok(result.success);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, true);
    assert.ok(output.marked_complete.includes('TEST-01'));
    assert.ok(output.not_found.includes('FAKE-99'));
    assert.strictEqual(output.total, 2);
  });

  test('idempotent — re-marking already-complete requirement does not corrupt', () => {
    writeRequirements(tmpDir, STANDARD_REQUIREMENTS);

    const result = runGsdTools('requirements mark-complete TEST-03', tmpDir);
    assert.ok(result.success);

    const output = JSON.parse(result.output);
    assert.ok(output.already_complete.includes('TEST-03'));
    assert.deepStrictEqual(output.not_found, []);

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **TEST-03**'));
    assert.ok(!content.includes('[xx]'));
    assert.ok(!content.includes('- [x] [x]'));
  });

  test('returns already_complete for idempotent calls on completed requirements', () => {
    writeRequirements(tmpDir, STANDARD_REQUIREMENTS);

    const output = JSON.parse(runGsdTools('requirements mark-complete TEST-03', tmpDir).output);
    assert.deepStrictEqual(output.already_complete, ['TEST-03']);
    assert.deepStrictEqual(output.not_found, []);
  });

  test('mixed: updates pending, reports already-complete, and flags missing', () => {
    writeRequirements(tmpDir, STANDARD_REQUIREMENTS);

    const output = JSON.parse(
      runGsdTools('requirements mark-complete TEST-01,TEST-03,FAKE-99', tmpDir).output,
    );
    assert.deepStrictEqual(output.marked_complete, ['TEST-01']);
    assert.deepStrictEqual(output.already_complete, ['TEST-03']);
    assert.deepStrictEqual(output.not_found, ['FAKE-99']);
  });

  test('missing REQUIREMENTS.md returns expected error structure', () => {
    const output = JSON.parse(runGsdTools('requirements mark-complete TEST-01', tmpDir).output);
    assert.strictEqual(output.updated, false);
    assert.strictEqual(output.reason, 'REQUIREMENTS.md not found');
  });

  // #2788: a requirement row stranded at `Gaps Found` (by revert-phase, the
  // gaps_found response) must be recoverable — mark-complete moves it to Complete.
  // Pre-fix the `/^pending$/i` guard rejected `Gaps Found`, stranding the row
  // permanently (no inverse transition existed) AND mark-complete reported
  // `updated: true` while the row stayed `Gaps Found` (defect 2, the lie).
  const GAPS_FOUND_REQUIREMENTS = `# Requirements

## Coverage
- [ ] **REQ-01**: feature one
- [ ] **REQ-02**: feature two

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| REQ-01 | Phase 1 | Gaps Found |
| REQ-02 | Phase 1 | Complete |
`;

  test('#2788 defect 1: a Gaps Found row moves to Complete via mark-complete (no longer terminal)', () => {
    writeRequirements(tmpDir, GAPS_FOUND_REQUIREMENTS);
    const result = runGsdTools('requirements mark-complete REQ-01', tmpDir);
    assert.ok(result.success);
    const out = JSON.parse(result.output);
    // The row EXISTS and moved to Complete, so updated/marked_complete are truthful.
    assert.ok(out.updated, 'the stranded Gaps Found row must be recoverable');
    assert.ok(out.marked_complete.includes('REQ-01'));
    const content = readRequirements(tmpDir);
    assert.ok(/REQ-01 \| Phase 1 \| Complete/.test(content),
      'the row must read Complete after mark-complete; got:\n' + content);
    assert.ok(content.includes('- [x] **REQ-01**'), 'the checkbox must be checked');
  });

  test('#2788 defect 2: when a row EXISTS but the write is rejected, updated is FALSE (no false success)', () => {
    // A row at `Blocked` (a status mark-complete does not accept) EXISTS for REQ-01.
    // The checkbox flips, but the row does not move — `updated` must be false so the
    // operator is not told it worked while the audit row still reads Blocked.
    const blockedRequirements = `# Requirements

## Coverage
- [ ] **REQ-01**: feature one

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| REQ-01 | Phase 1 | Blocked |
`;
    writeRequirements(tmpDir, blockedRequirements);
    const result = runGsdTools('requirements mark-complete REQ-01', tmpDir);
    assert.ok(result.success);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, false,
      'a checkbox flip on a table-bearing file whose row EXISTS but did not move must NOT report updated:true');
    assert.ok(!out.marked_complete.includes('REQ-01'),
      'REQ-01 must not be in marked_complete when the row write was rejected');
    const content = readRequirements(tmpDir);
    assert.ok(/REQ-01 \| Phase 1 \| Blocked/.test(content),
      'the row must still read Blocked (write rejected); got:\n' + content);
    // #2788 defect 2: the checkbox must NOT flip when the row write is rejected —
    // the checkbox and the row are two representations of the same fact, so they
    // must not silently diverge. The checkbox stays unchecked on disk.
    assert.ok(content.includes('- [ ] **REQ-01**'),
      'the checkbox must stay unchecked when the row write was rejected; got:\n' + content);
    // write_set carries the truth: NEITHER surface applied (checkbox rolled back,
    // traceability rejected).
    const checkboxEntry = out.write_set.find(
      (e) => e.requirement === 'REQ-01' && e.surface === 'checkbox');
    assert.ok(checkboxEntry && checkboxEntry.applied === false,
      'write_set must record the checkbox surface as not applied (rolled back)');
    const traceabilityEntry = out.write_set.find(
      (e) => e.requirement === 'REQ-01' && e.surface === 'traceability');
    assert.ok(traceabilityEntry && traceabilityEntry.applied === false,
      'write_set must record the traceability surface as not applied');
  });

  test('#2788 end-to-end: revert-phase (Complete → Gaps Found) then mark-complete (Gaps Found → Complete) round-trips', () => {
    const completeRequirements = `# Requirements

## Coverage
- [x] **REQ-01**: feature one

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| REQ-01 | Phase 1 | Complete |
`;
    writeRequirements(tmpDir, completeRequirements);
    // revert-phase strands the row at Gaps Found (the gaps_found response).
    const reverted = JSON.parse(runGsdTools('requirements revert-phase REQ-01', tmpDir).output);
    assert.ok(reverted.reverted.includes('REQ-01'));
    let content = readRequirements(tmpDir);
    assert.ok(/REQ-01 \| Phase 1 \| Gaps Found/.test(content), 'revert should strand at Gaps Found');
    // Now the requirement is genuinely satisfied again — mark-complete must recover it.
    const marked = JSON.parse(runGsdTools('requirements mark-complete REQ-01', tmpDir).output);
    assert.ok(marked.updated, 'the stranded row must be recoverable via mark-complete');
    content = readRequirements(tmpDir);
    assert.ok(/REQ-01 \| Phase 1 \| Complete/.test(content),
      'after mark-complete the row must read Complete again');
  });

  test('#2788 negative-space: the normal Pending → Complete path is unchanged', () => {
    writeRequirements(tmpDir, STANDARD_REQUIREMENTS);
    const out = JSON.parse(runGsdTools('requirements mark-complete TEST-01', tmpDir).output);
    assert.ok(out.updated);
    assert.ok(out.marked_complete.includes('TEST-01'));
    const content = readRequirements(tmpDir);
    assert.ok(/TEST-01 \| Phase 1 \| Complete/.test(content), 'Pending row still moves to Complete');
  });
});

describe('requirements mark-complete: status_refused bucket (#6651)', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  const reqPathOf = (dir) => path.join(dir, '.planning', 'REQUIREMENTS.md');
  const readRequirements = (dir) => fs.readFileSync(reqPathOf(dir), 'utf-8');

  function fixture({ header = 'Requirement', checkbox = ' ', id = 'REQ-02', status = 'Blocked' } = {}) {
    return [
      '# Requirements',
      '',
      '## Coverage',
      `- [${checkbox}] **${id}**: feature`,
      '',
      '## Traceability',
      '',
      `| ${header} | Phase | Status |`,
      '|---|---|---|',
      `| ${id} | 1 | ${status} |`,
      '',
    ].join('\n');
  }

  function run(dir, content, ids) {
    fs.writeFileSync(reqPathOf(dir), content, 'utf-8');
    const result = runGsdTools(`requirements mark-complete ${ids}`, dir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    return JSON.parse(result.output);
  }

  test('a refused row is reported apart from an absent ID, naming the status', () => {
    const out = run(tmpDir, fixture(), 'REQ-02 REQ-99');
    assert.deepStrictEqual(out.not_found, ['REQ-99']);
    assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Blocked' }]);
    assert.deepStrictEqual(out.marked_complete, []);
  });

  test('the requirements file stays byte-unchanged for a refused row and an absent ID', () => {
    const content = fixture();
    run(tmpDir, content, 'REQ-02 REQ-99');
    assert.strictEqual(readRequirements(tmpDir), content);
  });

  test('the checkbox of a refused row does not flip (#2788 rollback holds)', () => {
    run(tmpDir, fixture(), 'REQ-02');
    assert.match(readRequirements(tmpDir), /- \[ \] \*\*REQ-02\*\*/);
  });

  test('an absent ID alone: not_found unchanged, status_refused present and empty', () => {
    const out = run(tmpDir, fixture(), 'REQ-99');
    assert.deepStrictEqual(out.not_found, ['REQ-99']);
    assert.deepStrictEqual(out.status_refused, []);
  });

  test('a checked checkbox with a refused row is status_refused, in no other bucket', () => {
    const out = run(tmpDir, fixture({ checkbox: 'x' }), 'REQ-02');
    assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Blocked' }]);
    assert.deepStrictEqual(out.not_found, []);
    assert.deepStrictEqual(out.table_unmatched, []);
    assert.deepStrictEqual(out.already_complete, []);
    assert.deepStrictEqual(out.marked_complete, []);
  });

  test('an annotated status is reported as the trimmed cell as written', () => {
    const out = run(tmpDir, fixture({ status: 'Blocked (waiting on vendor)' }), 'REQ-02');
    assert.deepStrictEqual(out.status_refused, [
      { requirement: 'REQ-02', status: 'Blocked (waiting on vendor)' },
    ]);
  });

  for (const status of ['Pending', 'Gaps Found']) {
    test(`a ${status} row advances: marked_complete, status_refused empty`, () => {
      const out = run(tmpDir, fixture({ id: 'REQ-01', status }), 'REQ-01');
      assert.deepStrictEqual(out.marked_complete, ['REQ-01']);
      assert.deepStrictEqual(out.status_refused, []);
      assert.match(readRequirements(tmpDir), /\| REQ-01 \| 1 \| Complete \|/);
    });
  }

  test('a Complete row is already_complete, not status_refused', () => {
    const out = run(tmpDir, fixture({ id: 'REQ-01', checkbox: 'x', status: 'Complete' }), 'REQ-01');
    assert.deepStrictEqual(out.already_complete, ['REQ-01']);
    assert.deepStrictEqual(out.status_refused, []);
  });

  test('a checked checkbox with no row stays table_unmatched', () => {
    const content = fixture({ id: 'REQ-01', checkbox: 'x' }).replace('| REQ-01 | 1 | Blocked |', '| REQ-07 | 1 | Pending |');
    const out = run(tmpDir, content, 'REQ-01');
    assert.deepStrictEqual(out.table_unmatched, ['REQ-01']);
    assert.deepStrictEqual(out.status_refused, []);
  });

  test('no traceability table: the checkbox completes the ID, status_refused empty', () => {
    const out = run(tmpDir, '# Requirements\n\n## Coverage\n- [ ] **REQ-01**: feature\n', 'REQ-01');
    assert.deepStrictEqual(out.marked_complete, ['REQ-01']);
    assert.deepStrictEqual(out.status_refused, []);
  });

  test('a REQ-ID-headed table reports a Deferred row as status_refused', () => {
    const out = run(tmpDir, fixture({ header: 'REQ-ID', status: 'Deferred' }), 'REQ-02');
    assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Deferred' }]);
    assert.deepStrictEqual(out.not_found, []);
  });

  for (const header of ['ID', 'Req']) {
    test(`a ${header}-headed table reports a Blocked row as status_refused, not not_found`, () => {
      const content = fixture({ header });
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Blocked' }]);
      assert.deepStrictEqual(out.not_found, []);
      assert.strictEqual(readRequirements(tmpDir), content);
    });
  }

  // An unnamed first column holds the ID and a bare `Requirement` column holds a
  // description: a row matches by its first-column cell or its Requirement cell
  // (altIdIndex); here the first column holds the ID, so a refused row is never
  // mistaken for a missing one and a Pending row still advances.
  const describedFixture = ({ header, checkbox = ' ', status }) => [
    '# Requirements',
    '',
    '## Coverage',
    `- [${checkbox}] **REQ-02**: feature`,
    '',
    '## Traceability',
    '',
    `| ${header} | Requirement | Phase | Status |`,
    '|---|---|---|---|',
    `| REQ-02 | Users can sign in with a passkey | 1 | ${status} |`,
    '',
  ].join('\n');

  for (const header of ['#', 'Ref', 'Code', 'Key']) {
    test(`a ${header}-headed ID column beside a Requirement description: a Blocked row is status_refused and the file is byte-unchanged`, () => {
      const content = describedFixture({ header, status: 'Blocked' });
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Blocked' }]);
      assert.deepStrictEqual(out.not_found, []);
      assert.deepStrictEqual(out.marked_complete, []);
      assert.strictEqual(readRequirements(tmpDir), content);
    });

    test(`a ${header}-headed ID column beside a Requirement description: a Pending row is flipped to Complete`, () => {
      const out = run(tmpDir, describedFixture({ header, status: 'Pending' }), 'REQ-02');
      assert.deepStrictEqual(out.marked_complete, ['REQ-02']);
      assert.deepStrictEqual(out.status_refused, []);
      assert.match(readRequirements(tmpDir), /\| REQ-02 \| Users can sign in with a passkey \| 1 \| Complete \|/);
    });

    test(`a ${header}-headed ID column beside a Requirement description: a checked Blocked row is status_refused, not table_unmatched`, () => {
      const out = run(tmpDir, describedFixture({ header, checkbox: 'x', status: 'Blocked' }), 'REQ-02');
      assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Blocked' }]);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.deepStrictEqual(out.already_complete, []);
    });
  }

  // The same shapes through `phase complete`, which binds through the same
  // updateTraceabilityCell seam.
  function phaseCompleteFixture(dir, { header, status }) {
    const planDir = path.join(dir, '.planning');
    const phaseDir = path.join(planDir, 'phases', '01-foundation');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(planDir, 'REQUIREMENTS.md'), describedFixture({ header, status }), 'utf-8');
    fs.writeFileSync(path.join(planDir, 'ROADMAP.md'), [
      '# Roadmap', '',
      '- [ ] Phase 01: Foundation', '',
      '### Phase 01: Foundation',
      '**Goal:** Build the foundation',
      '**Requirements:** REQ-02',
      '**Plans:** 1 plans', '',
      '## Progress', '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 01. Foundation | 0/1 | Not started | - |', '',
    ].join('\n'), 'utf-8');
    fs.writeFileSync(path.join(planDir, 'STATE.md'), '# State\n\n**Current Phase:** 01\n**Current Phase Name:** Foundation\n**Status:** In progress\n**Completed Phases:** 0\n**Total Phases:** 1\n**Progress:** 0%\n', 'utf-8');
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# Plan 1\nDo the work.\n', 'utf-8');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '# Summary 1\nDone.\n', 'utf-8');
    fs.writeFileSync(path.join(phaseDir, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n# V\n', 'utf-8');
  }

  for (const header of ['#', 'Ref', 'Code', 'Key']) {
    test(`phase complete, ${header}-headed ID column beside a Requirement description: a Blocked row keeps its checkbox and row`, () => {
      phaseCompleteFixture(tmpDir, { header, status: 'Blocked' });
      const result = runGsdTools(['phase', 'complete', '1'], tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      assert.match(readRequirements(tmpDir), /- \[ \] \*\*REQ-02\*\*/);
      assert.match(readRequirements(tmpDir), /\| REQ-02 \| Users can sign in with a passkey \| 1 \| Blocked \|/);
    });

    test(`phase complete, ${header}-headed ID column beside a Requirement description: a Pending row is flipped to Complete`, () => {
      phaseCompleteFixture(tmpDir, { header, status: 'Pending' });
      const result = runGsdTools(['phase', 'complete', '1'], tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      assert.match(readRequirements(tmpDir), /- \[x\] \*\*REQ-02\*\*/);
      assert.match(readRequirements(tmpDir), /\| REQ-02 \| Users can sign in with a passkey \| 1 \| Complete \|/);
    });
  }

  test('a Phase column before a Requirement column holding the ID still binds Requirement', () => {
    const content = [
      '# Requirements',
      '',
      '- [ ] **REQ-02**: feature',
      '',
      '## Traceability',
      '',
      '| Phase | Requirement | Status |',
      '|---|---|---|',
      '| Phase 1 | REQ-02 | Pending |',
      '',
    ].join('\n');
    const out = run(tmpDir, content, 'REQ-02');
    assert.deepStrictEqual(out.marked_complete, ['REQ-02']);
    assert.match(readRequirements(tmpDir), /\| Phase 1 \| REQ-02 \| Complete \|/);
  });

  test('a blank Status cell is reported as an empty string, as written', () => {
    const content = fixture({ status: '' });
    const out = run(tmpDir, content, 'REQ-02');
    assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: '' }]);
    assert.deepStrictEqual(out.not_found, []);
    assert.strictEqual(readRequirements(tmpDir), content);
  });

  test('write_set for a refused row reports both surfaces unapplied', () => {
    const out = run(tmpDir, fixture(), 'REQ-02');
    assert.deepStrictEqual(out.write_set, [
      { requirement: 'REQ-02', surface: 'checkbox', applied: false },
      { requirement: 'REQ-02', surface: 'traceability', applied: false },
    ]);
    assert.strictEqual(out.write_set_complete, false);
  });

  // The traceability row is read from the requirement's OWN table: outside
  // fenced code, header with a requirement-ID column (any position), scoped to
  // `## Traceability` when present. Checkbox and row always agree (both change
  // or neither); status_refused only ever names a status read from that row.
  const F = '```';
  const checkboxOf = (content) => (/- \[(.)\] \*\*REQ-02\*\*/.exec(content) || [])[1];

  describe('traceability table binding', () => {
    const base = ['# Requirements', '', '## Coverage', '- [ ] **REQ-02**: x', ''];

    test('P1: a fenced example table is not a row: checkbox is the sole surface, example untouched', () => {
      const content = [...base, '## Format example', '', `${F}markdown`, '| Requirement | Phase | Status |', '|---|---|---|', '| REQ-02 | 1 | Blocked |', F, ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.status_refused, []);
      assert.deepStrictEqual(out.not_found, []);
      assert.deepStrictEqual(out.marked_complete, ['REQ-02']);
      const after = readRequirements(tmpDir);
      assert.strictEqual(checkboxOf(after), 'x');
      assert.match(after, /\| REQ-02 \| 1 \| Blocked \|/);
    });

    test('P2: a risk table with a Status column is not a requirement row', () => {
      const content = [...base, '## Risks', '', '| Item | Owner | Status |', '|---|---|---|', '| REQ-02 | ops | Open |', ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.status_refused, []);
      assert.deepStrictEqual(out.marked_complete, ['REQ-02']);
      const after = readRequirements(tmpDir);
      assert.strictEqual(checkboxOf(after), 'x');
      assert.match(after, /\| REQ-02 \| ops \| Open \|/);
    });

    test('P3: a Status table in another section never supplies the status; the Traceability table has no row', () => {
      const content = [...base, '## Risks', '', '| Item | Status |', '|---|---|', '| REQ-02 | Open |', '', '## Traceability', '', '| Requirement | Phase | Status |', '|---|---|---|', '| REQ-01 | 1 | Pending |', ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.status_refused, []);
      assert.deepStrictEqual(out.table_unmatched, ['REQ-02']);
      const after = readRequirements(tmpDir);
      assert.strictEqual(checkboxOf(after), 'x');
      assert.match(after, /\| REQ-02 \| Open \|/);
    });

    test('P4: a fenced example inside Traceability is skipped for the real table', () => {
      const content = [...base, '## Traceability', '', F, '| Requirement | Phase | Status |', '|---|---|---|', '| REQ-02 | 1 | Blocked |', F, '', '| Requirement | Phase | Status |', '|---|---|---|', '| REQ-01 | 1 | Pending |', ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.status_refused, []);
      assert.deepStrictEqual(out.table_unmatched, ['REQ-02']);
      assert.match(readRequirements(tmpDir), /\| REQ-02 \| 1 \| Blocked \|/);
    });

    for (const header of ['ID', 'Req', 'Requirement']) {
      test(`P5/P6: a checked checkbox with a Blocked row under a ${header} header is status_refused, never already_complete`, () => {
        const content = fixture({ header, checkbox: 'x' });
        const out = run(tmpDir, content, 'REQ-02');
        assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Blocked' }]);
        assert.deepStrictEqual(out.already_complete, []);
        assert.deepStrictEqual(out.marked_complete, []);
        assert.strictEqual(readRequirements(tmpDir), content);
      });
    }

    test('P7: a summary table with a Status column ahead of the requirement table: checkbox and row both unchanged', () => {
      const content = [...base, '## Traceability', '', '| Phase | Count | Status |', '|---|---|---|', '| 1 | 2 | Active |', '', '| Requirement | Phase | Status |', '|---|---|---|', '| REQ-02 | 1 | Blocked |', ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Blocked' }]);
      assert.deepStrictEqual(out.marked_complete, []);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.strictEqual(readRequirements(tmpDir), content);
    });

    test('P7b: the same layout advances the real row and the checkbox together when the row is Pending', () => {
      const content = [...base, '## Traceability', '', '| Phase | Count | Status |', '|---|---|---|', '| 1 | 2 | Active |', '', '| Requirement | Phase | Status |', '|---|---|---|', '| REQ-02 | 1 | Pending |', ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.marked_complete, ['REQ-02']);
      const after = readRequirements(tmpDir);
      assert.strictEqual(checkboxOf(after), 'x');
      assert.match(after, /\| REQ-02 \| 1 \| Complete \|/);
      assert.match(after, /\| 1 \| 2 \| Active \|/);
    });

    test('P8: the requirement column need not be first: a Blocked row leaves checkbox and row unchanged', () => {
      const content = [...base, '## Traceability', '', '| Phase | Requirement | Status |', '|---|---|---|', '| 1 | REQ-02 | Blocked |', ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Blocked' }]);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.strictEqual(readRequirements(tmpDir), content);
    });

    test('P8b: the requirement column need not be first: a Pending row advances with the checkbox', () => {
      const content = [...base, '## Traceability', '', '| Phase | Requirement | Status |', '|---|---|---|', '| 1 | REQ-02 | Pending |', ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.marked_complete, ['REQ-02']);
      const after = readRequirements(tmpDir);
      assert.strictEqual(checkboxOf(after), 'x');
      assert.match(after, /\| 1 \| REQ-02 \| Complete \|/);
    });

    test('P9: a Status table with no requirement-ID header and no checkbox is not_found, never status_refused', () => {
      const content = ['# Requirements', '', '## Changes', '', '| Ref | Status |', '|---|---|', '| REQ-02 | Superseded |', ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.not_found, ['REQ-02']);
      assert.deepStrictEqual(out.status_refused, []);
      assert.strictEqual(readRequirements(tmpDir), content);
    });

    // An explicit `## Traceability` section binds its first Status table even
    // when no header names a requirement ID: the ID is the column whose cells
    // score highest as requirement IDs (here the first column, the only one
    // holding REQ-02), the pre-#6651 binding. Headers the matcher does name as
    // IDs bind by header. Checkbox and row agree on every header, both commands.
    const NON_ID_HEADERS = ['Requirements', 'REQ_ID', 'Item', 'Story', '**Requirement**', 'Requirement(s)', 'Feature'];
    const NAMED_ID_HEADERS = ['Requirement-ID', 'Req #', '#', 'Key'];
    const HEADER_KINDS = [['non-ID', NON_ID_HEADERS], ['named-ID', NAMED_ID_HEADERS]];

    function scaffoldPhase(dir, requirements) {
      const planning = path.join(dir, '.planning');
      const phaseDir = path.join(planning, 'phases', '01-foo');
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(path.join(planning, 'REQUIREMENTS.md'), requirements);
      fs.writeFileSync(path.join(planning, 'ROADMAP.md'), [
        '# Roadmap', '', '## Phases', '', '- [ ] **Phase 1: Foo**', '', '## Phase Details', '', '### Phase 1: Foo',
        '**Goal**: foo', '**Requirements**: REQ-02', '**Plans**: 1 plans', '', 'Plans:', '- [ ] 01-01-PLAN.md', '',
        '## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 1. Foo | 0/1 | In Progress | - |', '',
      ].join('\n'));
      fs.writeFileSync(path.join(planning, 'STATE.md'), ['# Project State', '', '## Current Position', '', 'Phase: 1 of 1 (Foo)', 'Plan: 1 of 1', 'Status: Executing', ''].join('\n'));
      fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '---\nphase: 01\nplan: 01\nrequirements: [REQ-02]\n---\n# Plan\n');
      fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '---\nphase: 01\nplan: 01\n---\n# Summary\n');
      fs.writeFileSync(path.join(phaseDir, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');
    }

    for (const [kind, header] of HEADER_KINDS.flatMap(([k, hs]) => hs.map((h) => [k, h]))) {
      test(`B1 mark-complete: a Pending row under a ${kind} "${header}" header advances with its checkbox`, () => {
        const out = run(tmpDir, fixture({ header, status: 'Pending' }), 'REQ-02');
        assert.deepStrictEqual(out.marked_complete, ['REQ-02']);
        assert.deepStrictEqual(out.table_unmatched, []);
        const after = readRequirements(tmpDir);
        assert.strictEqual(checkboxOf(after), 'x');
        assert.match(after, /\| REQ-02 \| 1 \| Complete \|/);
      });

      test(`B1 mark-complete: a Blocked row under a ${kind} "${header}" header is status_refused, file unchanged`, () => {
        const content = fixture({ header, status: 'Blocked' });
        const out = run(tmpDir, content, 'REQ-02');
        assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status: 'Blocked' }]);
        assert.deepStrictEqual(out.marked_complete, []);
        assert.deepStrictEqual(out.not_found, []);
        assert.strictEqual(readRequirements(tmpDir), content);
      });

      test(`B1 phase complete: a Pending row under a ${kind} "${header}" header advances with its checkbox`, () => {
        scaffoldPhase(tmpDir, fixture({ header, status: 'Pending' }));
        const result = runGsdTools('phase complete 1', tmpDir);
        assert.ok(result.success, `Command failed: ${result.error}`);
        const after = readRequirements(tmpDir);
        assert.strictEqual(checkboxOf(after), 'x');
        assert.match(after, /\| REQ-02 \| 1 \| Complete \|/);
      });

      test(`B1 phase complete: a Blocked row under a ${kind} "${header}" header leaves checkbox and row unchanged`, () => {
        const content = fixture({ header, status: 'Blocked' });
        scaffoldPhase(tmpDir, content);
        const result = runGsdTools('phase complete 1', tmpDir);
        assert.ok(result.success, `Command failed: ${result.error}`);
        assert.strictEqual(readRequirements(tmpDir), content);
      });
    }

    test('M1: a Decisions table headed ID, with no traceability table, is not a traceability table', () => {
      const content = ['# Requirements', '', '- [x] **REQ-02**: x', '- [ ] **REQ-03**: y', '', '## Decisions', '', '| ID | Decision |', '|---|---|', '| D-1 | use X |', ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02 REQ-03');
      assert.deepStrictEqual(out.already_complete, ['REQ-02']);
      assert.deepStrictEqual(out.marked_complete, ['REQ-03']);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.deepStrictEqual(out.write_set, [
        { requirement: 'REQ-02', surface: 'checkbox', applied: false },
        { requirement: 'REQ-03', surface: 'checkbox', applied: true },
      ]);
    });
  });

  describe('`#` / `Key` tables, Status-less catalogs and cell normalisation (#6651 r8)', () => {
    const questions = ['| # | Question | Status |', '|---|---|---|', '| 1 | Which DB? | Open |'];

    test('K1: a lone `# | Question | Status` table is not a traceability table: the checkbox is the sole surface', () => {
      const content = ['# Requirements', '', '- [ ] **REQ-02**: x', '', '## Open Questions', '', ...questions, ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.marked_complete, ['REQ-02']);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.deepStrictEqual(out.status_refused, []);
      assert.deepStrictEqual(out.write_set, [{ requirement: 'REQ-02', surface: 'checkbox', applied: true }]);
      assert.match(readRequirements(tmpDir), /\| 1 \| Which DB\? \| Open \|/);
    });

    test('K2: an `ID | Description` catalog holding the ID beside a `#` question table: a checked checkbox is already_complete', () => {
      const content = ['# Requirements', '', '- [x] **REQ-02**: x', '', '| ID | Description |', '|---|---|', '| REQ-02 | Log in |', '', '## Open Questions', '', ...questions, ''].join('\n');
      const out = run(tmpDir, content, 'REQ-02');
      assert.deepStrictEqual(out.already_complete, ['REQ-02']);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.strictEqual(readRequirements(tmpDir), content);
    });

    test('K4b: a numeric ID writes the `ID` table, not a later `#` question table', () => {
      const content = ['# Requirements', '', '- [ ] **1**: x', '', '| ID | Phase | Status |', '|---|---|---|', '| 1 | 1 | Pending |', '', '## Open Questions', '', '| # | Question | Status |', '|---|---|---|', '| 1 | Which DB? | Pending |', ''].join('\n');
      const out = run(tmpDir, content, '1');
      assert.deepStrictEqual(out.marked_complete, ['1']);
      const after = readRequirements(tmpDir);
      assert.match(after, /\| 1 \| 1 \| Complete \|/);
      assert.match(after, /\| 1 \| Which DB\? \| Pending \|/);
    });

    test('K4c: a numeric ID writes the Traceability `Item` table, not a later `#` note table', () => {
      const content = ['# Requirements', '', '- [ ] **1**: x', '', '## Traceability', '', '| Item | Phase | Status |', '|---|---|---|', '| 1 | 1 | Pending |', '', '| # | Note | Status |', '|---|---|---|', '| 1 | n | Pending |', ''].join('\n');
      const out = run(tmpDir, content, '1');
      assert.deepStrictEqual(out.marked_complete, ['1']);
      const after = readRequirements(tmpDir);
      assert.match(after, /\| 1 \| 1 \| Complete \|/);
      assert.match(after, /\| 1 \| n \| Pending \|/);
    });

    test('`Req #` still names the ID column and outranks an earlier generic `ID` table', () => {
      const content = ['# Requirements', '', '- [ ] **1**: x', '', '| ID | Phase | Status |', '|---|---|---|', '| 1 | 1 | Pending |', '', '| Req # | Phase | Status |', '|---|---|---|', '| 1 | 1 | Pending |', ''].join('\n');
      const out = run(tmpDir, content, '1');
      assert.deepStrictEqual(out.marked_complete, ['1']);
      const rows = readRequirements(tmpDir).split('\n').filter((l) => l.startsWith('| 1 |'));
      assert.deepStrictEqual(rows, ['| 1 | 1 | Pending |', '| 1 | 1 | Complete |']);
    });

    const noStatusThenRegister = ['| Requirement | Phase |', '|---|---|', '| REQ-02 | 1 |', '', '| ID | Area | Status |', '|---|---|---|', '| A-1 | ui | Open |'];
    const headedDoc = (checkbox, table) => ['# Requirements', '', `- [${checkbox}] **REQ-02**: x`, '', '## Traceability', '', ...table, ''].join('\n');

    test('A6: a row in a Status-less Requirement table above an ID + Status register is a row: an unchecked checkbox is not table_unmatched', () => {
      const out = run(tmpDir, headedDoc(' ', noStatusThenRegister), 'REQ-02');
      assert.deepStrictEqual(out.marked_complete, ['REQ-02']);
      assert.deepStrictEqual(out.table_unmatched, []);
    });

    test('A6b: the same layout with a checked checkbox is already_complete, in no other bucket', () => {
      const out = run(tmpDir, headedDoc('x', noStatusThenRegister), 'REQ-02');
      assert.deepStrictEqual(out.already_complete, ['REQ-02']);
      assert.deepStrictEqual(out.table_unmatched, []);
      assert.deepStrictEqual(out.marked_complete, []);
      assert.deepStrictEqual(out.not_found, []);
    });

    test('A6c: an ID in neither the Status-less table nor the Status register is still table_unmatched', () => {
      const table = ['| Requirement | Phase |', '|---|---|', '| OTHER-01 | 1 |', '', '| ID | Area | Status |', '|---|---|---|', '| A-1 | ui | Open |'];
      const out = run(tmpDir, headedDoc('x', table), 'REQ-02');
      assert.deepStrictEqual(out.table_unmatched, ['REQ-02']);
      assert.deepStrictEqual(out.already_complete, []);
    });

    describe('requirement-ID cell normalisation', () => {
      const { normalizeRequirementIdCell, stripEdgeMarks } = require('../gsd-core/bin/lib/markdown-table.cjs');
      const probes = (text) => {
        let n = 0;
        stripEdgeMarks(text, () => { n++; });
        return n;
      };

      test('mark stripping inspects each character once: probes double when the cell doubles', () => {
        const shapes = [
          (n) => '*'.repeat(n),
          (n) => 'x' + '*'.repeat(n) + 'x',
          (n) => '*'.repeat(n) + 'x',
          (n) => 'x' + '*'.repeat(n),
          (n) => '`_*'.repeat(n) + 'REQ-02' + '*_`'.repeat(n),
        ];
        for (const shape of shapes) {
          for (const n of [1, 1000, 4000]) {
            const small = probes(shape(n));
            const big = probes(shape(2 * n));
            assert.ok(small <= shape(n).length + 2, `probes ${small} for n=${n} exceed the cell length`);
            assert.ok(big <= 2 * small + 2, `probes grew from ${small} to ${big} when the cell doubled`);
          }
        }
      });

      test('property (fast-check): the index scans give the same cell as the leading/trailing mark regex', () => {
        const fc = require('./helpers/fast-check-setup.cjs');
        const cellGen = fc
          .array(fc.constantFrom('*', '_', '`', ' ', '\t', 'a', 'Z', '1', '-', '.'), { maxLength: 30 })
          .map((chars) => chars.join(''));
        fc.assert(
          fc.property(cellGen, (cell) => {
            const expected = String(cell).trim().replace(/^[*_`]+|[*_`]+$/g, '').trim();
            assert.strictEqual(normalizeRequirementIdCell(cell), expected);
          }),
          { numRuns: 500 },
        );
      });
    });
  });

  test('property (fast-check): a row with any non-advanceable status is status_refused, an absent ID is not_found', () => {
    const fc = require('./helpers/fast-check-setup.cjs');
    const { leadingRequirementStatus } = require('../gsd-core/bin/lib/markdown-table.cjs');
    const statusGen = fc
      .stringMatching(/^[A-Za-z][A-Za-z0-9 ()-]{0,15}[A-Za-z0-9)]$/)
      .filter((w) => leadingRequirementStatus(w, ['pending', 'gaps found', 'complete']) === null && w === w.trim());

    fc.assert(
      fc.property(statusGen, (status) => {
        const content = fixture({ status });
        const out = run(tmpDir, content, 'REQ-02 REQ-99');
        assert.deepStrictEqual(out.status_refused, [{ requirement: 'REQ-02', status }]);
        assert.deepStrictEqual(out.not_found, ['REQ-99']);
        assert.strictEqual(readRequirements(tmpDir), content);
      }),
      { numRuns: 15 },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// requirements mark-complete: traceability write (regression, ADR-2143 §7)
// ─────────────────────────────────────────────────────────────────────────────

describe('requirements mark-complete: traceability write (regression, ADR-2143 §7)', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  function writeRequirements(tmpDir, content) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), content, 'utf-8');
  }

  function readRequirements(tmpDir) {
    return fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
  }

  test('multi-ID batch: both rows flip, no regex lastIndex/global-state leak', () => {
    // Behavioural replacement for the retired structural guard: the old
    // test()+replace() idiom on a global regex would advance lastIndex on the
    // first ID's probe and silently miss the second ID's row. Two Pending
    // rows in one table, both IDs in a single invocation, both must flip.
    writeRequirements(
      tmpDir,
      `# Requirements

## Coverage
- [ ] **REQ-001**: feature one
- [ ] **REQ-002**: feature two

## Traceability

| REQ-ID | Phase | Status |
|--------|-------|--------|
| REQ-001 | Phase 1 | Pending |
| REQ-002 | Phase 1 | Pending |
`,
    );

    const result = runGsdTools('requirements mark-complete REQ-001,REQ-002', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const out = JSON.parse(result.output);
    assert.deepStrictEqual(out.marked_complete.sort(), ['REQ-001', 'REQ-002']);

    const content = readRequirements(tmpDir);
    assert.ok(
      content.includes('| REQ-001 | Phase 1 | Complete |'),
      'REQ-001 row should flip to Complete',
    );
    assert.ok(
      content.includes('| REQ-002 | Phase 1 | Complete |'),
      'REQ-002 row should flip to Complete — a global-regex lastIndex leak would miss this row',
    );
  });

  for (const header of ['REQ-ID', 'Requirement']) {
    test(`traceability row matched regardless of ID-column header name ('${header}') (#2769/#2203)`, () => {
      // Real tables head the requirement-ID column 'REQ-ID'; some head it
      // 'Requirement'. The row must be matched by the cell in its requirement-ID
      // column, named by header in any position (#6651).
      writeRequirements(
        tmpDir,
        `# Requirements

## Coverage
- [ ] **REQ-001**: feature one

## Traceability

| ${header} | Phase | Status |
|${'-'.repeat(header.length + 2)}|-------|--------|
| REQ-001 | Phase 1 | Pending |
`,
      );

      const result = runGsdTools('requirements mark-complete REQ-001', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);

      const out = JSON.parse(result.output);
      assert.ok(
        out.marked_complete.includes('REQ-001'),
        `REQ-001 should be marked complete under '${header}' header`,
      );

      const content = readRequirements(tmpDir);
      assert.ok(
        content.includes('| REQ-001 | Phase 1 | Complete |'),
        `REQ-001 row should flip to Complete under '${header}' header`,
      );
    });
  }

  test('REQ-ID-headed table participates in write_set (#2769/#2203)', () => {
    // hasTable must recognize a REQ-ID header (not just 'Requirement') so the
    // traceability surface is tracked in write_set, not silently omitted
    // despite the row actually flipping.
    writeRequirements(
      tmpDir,
      `# Requirements

## Coverage
- [ ] **REQ-001**: feature one

## Traceability

| REQ-ID | Phase | Status |
|--------|-------|--------|
| REQ-001 | Phase 1 | Pending |
`,
    );

    const result = runGsdTools('requirements mark-complete REQ-001', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const out = JSON.parse(result.output);
    assert.deepStrictEqual(out.write_set, [
      { requirement: 'REQ-001', surface: 'checkbox', applied: true },
      { requirement: 'REQ-001', surface: 'traceability', applied: true },
    ]);
    assert.strictEqual(out.write_set_complete, true);
  });

  test('REQ-ID-headed table trips #2140 table_unmatched drift check on a missing row', () => {
    // Checkbox flips, but there is no REQ-001 row in the REQ-ID-headed table.
    // Before the hasTable fix this was silently treated as "no table
    // required" (hasTable false for REQ-ID headers) and table_unmatched never
    // fired — masking the exact #2140 partial-reconcile class for the
    // real-world table format.
    writeRequirements(
      tmpDir,
      `# Requirements

## Coverage
- [ ] **REQ-001**: feature one (no traceability row)
- [ ] **REQ-002**: feature two (has traceability row)

## Traceability

| REQ-ID | Phase | Status |
|--------|-------|--------|
| REQ-002 | Phase 1 | Pending |
`,
    );

    const result = runGsdTools('requirements mark-complete REQ-001', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const out = JSON.parse(result.output);
    assert.deepStrictEqual(out.table_unmatched, ['REQ-001']);

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **REQ-001**'), 'REQ-001 checkbox should be checked');
    assert.ok(!content.includes('REQ-001 | Phase'), 'no REQ-001 row should be invented');
  });

  test('idempotent: already-Complete row reports already_complete, no double-write/corruption', () => {
    writeRequirements(
      tmpDir,
      `# Requirements

## Coverage
- [x] **REQ-001**: feature one

## Traceability

| REQ-ID | Phase | Status |
|--------|-------|--------|
| REQ-001 | Phase 1 | Complete |
`,
    );

    const result = runGsdTools('requirements mark-complete REQ-001', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const out = JSON.parse(result.output);
    assert.deepStrictEqual(out.already_complete, ['REQ-001']);
    assert.deepStrictEqual(out.marked_complete, []);

    const content = readRequirements(tmpDir);
    const rowMatches = content.match(/\|\s*REQ-001\s*\|\s*Phase 1\s*\|\s*Complete\s*\|/g) || [];
    assert.strictEqual(
      rowMatches.length, 1,
      `expected exactly one unchanged REQ-001 row, got ${rowMatches.length} (no double-write/corruption)`,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// requirements ready-ids command — shared-ID sibling-plan gate (#2388)
// ─────────────────────────────────────────────────────────────────────────────

describe('requirements ready-ids command (#2388 shared-ID gate)', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  function writeRequirements(tmpDir, content) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), content, 'utf-8');
  }

  function readRequirements(tmpDir) {
    return fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
  }

  const SHARED_REQUIREMENTS = `# Requirements

## Feature

- [ ] **SHARED-01**: shared across two plans
- [ ] **SOLO-01**: only plan-02 declares this

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| SHARED-01 | Phase 5 | Pending |
| SOLO-01 | Phase 5 | Pending |
`;

  // #2388 acceptance criteria 2+3: a requirement ID shared by two plans in
  // the same phase must not read Complete until BOTH plans have a SUMMARY —
  // then, once the last declaring plan finishes, it marks Complete via the
  // normal (unmodified) mark-complete path.
  test('shared ID stays Pending until every declaring plan has a SUMMARY, then marks Complete', () => {
    writeRequirements(tmpDir, SHARED_REQUIREMENTS);
    const dir = makePhaseDir(tmpDir);
    const plan1 = path.join(dir, '05-05-01-a-PLAN.md');
    const plan2 = path.join(dir, '05-05-02-b-PLAN.md');
    fs.writeFileSync(plan1, '---\nphase: 05-05\nplan: 01\nrequirements: [SHARED-01]\n---\nPlan A\n');
    fs.writeFileSync(plan2, '---\nphase: 05-05\nplan: 02\nrequirements: [SHARED-01, SOLO-01]\n---\nPlan B\n');

    // Plan 01 finishes first (its own SUMMARY now exists) and gates its own
    // requirement IDs before calling mark-complete — plan 02 has not
    // finished yet, so SHARED-01 must be blocked.
    fs.writeFileSync(path.join(dir, '05-05-01-a-SUMMARY.md'), 'done\n');
    const readyForPlan1 = JSON.parse(
      runGsdTools(['query', 'requirements.ready-ids', plan1, 'SHARED-01'], tmpDir).output,
    );
    assert.deepStrictEqual(readyForPlan1.ready, [], 'SHARED-01 must be blocked — plan 02 has not finished yet');
    assert.deepStrictEqual(readyForPlan1.blocked, ['SHARED-01']);

    // The workflow only hands the READY subset to mark-complete (empty here),
    // so REQUIREMENTS.md must be untouched.
    let content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SHARED-01**'), 'SHARED-01 checkbox must stay unchecked');
    assert.ok(content.includes('| SHARED-01 | Phase 5 | Pending |'), 'SHARED-01 traceability must stay Pending');

    // Plan 02 finishes: its own SUMMARY now exists too, so when IT gates its
    // own IDs, plan 01 (the sibling) already has a SUMMARY — SHARED-01 is
    // ready. SOLO-01 has no sibling declaring it at all, so it was always ready.
    fs.writeFileSync(path.join(dir, '05-05-02-b-SUMMARY.md'), 'done\n');
    const readyForPlan2 = JSON.parse(
      runGsdTools(['query', 'requirements.ready-ids', plan2, 'SHARED-01,SOLO-01'], tmpDir).output,
    );
    assert.deepStrictEqual(readyForPlan2.ready.sort(), ['SHARED-01', 'SOLO-01']);
    assert.deepStrictEqual(readyForPlan2.blocked, []);

    // Hand the ready subset to the UNMODIFIED mark-complete path.
    runGsdTools(['query', 'requirements.mark-complete', ...readyForPlan2.ready], tmpDir);
    content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **SHARED-01**'), 'SHARED-01 checkbox should now be checked');
    assert.ok(content.includes('| SHARED-01 | Phase 5 | Complete |'), 'SHARED-01 traceability should now be Complete');
  });

  // #2388 acceptance criteria 4: a single-plan (non-shared) ID must not incur
  // any added latency — it is ready even before its OWN plan has a SUMMARY,
  // as long as no sibling plan also declares it.
  test('a single-plan (non-shared) requirement ID is always ready — no added latency', () => {
    writeRequirements(tmpDir, SHARED_REQUIREMENTS);
    const dir = makePhaseDir(tmpDir);
    const plan1 = path.join(dir, '05-05-01-a-PLAN.md');
    fs.writeFileSync(plan1, '---\nphase: 05-05\nplan: 01\nrequirements: [SOLO-01]\n---\nSolo plan\n');

    const result = JSON.parse(
      runGsdTools(['query', 'requirements.ready-ids', plan1, 'SOLO-01'], tmpDir).output,
    );
    assert.deepStrictEqual(result.ready, ['SOLO-01']);
    assert.deepStrictEqual(result.blocked, []);
  });

  test('no sibling *-PLAN.md files at all → every ID is ready', () => {
    writeRequirements(tmpDir, SHARED_REQUIREMENTS);
    const dir = makePhaseDir(tmpDir);
    const plan1 = path.join(dir, '05-05-01-a-PLAN.md');
    fs.writeFileSync(plan1, '---\nphase: 05-05\nplan: 01\nrequirements: [SHARED-01]\n---\nOnly plan\n');

    const result = JSON.parse(
      runGsdTools(['query', 'requirements.ready-ids', plan1, 'SHARED-01'], tmpDir).output,
    );
    assert.deepStrictEqual(result.ready, ['SHARED-01']);
    assert.deepStrictEqual(result.blocked, []);
  });
});

describe('requirements ready-ids: a blocked or halted plan holds its shared IDs (#7319)', () => {
  let tmpDir;
  let dir;

  beforeEach(() => { tmpDir = createTempProject(); dir = makePhaseDir(tmpDir); });
  afterEach(() => { cleanup(tmpDir); });

  const summaryOf = (status) => `---\nstatus: ${status}\n---\nbody\n`;

  // summary: null writes no SUMMARY; any string is the SUMMARY file's whole content.
  function writePlan(n, reqs, summary = null, { nested = false, frontmatter = '' } = {}) {
    const planDir = nested ? path.join(dir, 'plans') : dir;
    fs.mkdirSync(planDir, { recursive: true });
    const [planName, summaryName] = nested
      ? [`PLAN-0${n}.md`, `SUMMARY-0${n}.md`]
      : [`05-05-0${n}-p-PLAN.md`, `05-05-0${n}-p-SUMMARY.md`];
    const plan = path.join(planDir, planName);
    fs.writeFileSync(plan, `---\nphase: 05-05\nplan: 0${n}\n${frontmatter}requirements: [${reqs.join(', ')}]\n---\nbody\n`);
    if (summary !== null) fs.writeFileSync(path.join(planDir, summaryName), summary);
    return plan;
  }

  const readyIds = (plan, ...ids) => {
    const { ready, blocked } = JSON.parse(runGsdTools(['query', 'requirements.ready-ids', plan, ...ids], tmpDir).output);
    return { ready, blocked };
  };
  const held = { ready: [], blocked: ['SHARED-01'] };
  const released = { ready: ['SHARED-01'], blocked: [] };

  for (const status of ['blocked', 'halted']) {
    for (const nested of [false, true]) {
      test(`a sibling SUMMARY with status: ${status} holds the shared ID (${nested ? 'nested plans/' : 'flat'} layout)`, () => {
        writePlan(1, ['SHARED-01'], summaryOf(status), { nested });
        const asking = writePlan(2, ['SHARED-01'], summaryOf('complete'), { nested });
        assert.deepStrictEqual(readyIds(asking, 'SHARED-01'), held);
      });
    }

    test(`the asking plan's own status: ${status} SUMMARY holds a shared ID`, () => {
      writePlan(1, ['SHARED-01'], summaryOf('complete'));
      const asking = writePlan(2, ['SHARED-01'], summaryOf(status));
      assert.deepStrictEqual(readyIds(asking, 'SHARED-01'), held);
    });

    test(`control: an ID only the asking plan declares stays ready with its own status: ${status}`, () => {
      writePlan(1, ['OTHER-01'], summaryOf('complete'));
      const asking = writePlan(2, ['SHARED-01'], summaryOf(status));
      assert.deepStrictEqual(readyIds(asking, 'SHARED-01'), released);
    });
  }

  for (const [label, summary] of [
    ['status: Blocked', summaryOf('Blocked')],
    ['status: halted with a trailing comment', summaryOf('halted  # designed stop')],
    ['a CRLF SUMMARY with status: halted', summaryOf('halted').replace(/\n/g, '\r\n')],
  ]) {
    test(`spelling: ${label} holds the shared ID`, () => {
      writePlan(1, ['SHARED-01'], summary);
      const asking = writePlan(2, ['SHARED-01']);
      assert.deepStrictEqual(readyIds(asking, 'SHARED-01'), held);
    });
  }

  for (const [label, summary] of [
    ['status: complete', summaryOf('complete')],
    ['frontmatter without status', '---\nphase: 05-05\n---\nbody\n'],
    ['an empty SUMMARY', ''],
  ]) {
    test(`control: a sibling with ${label} leaves the ID ready`, () => {
      writePlan(1, ['SHARED-01'], summary);
      const asking = writePlan(2, ['SHARED-01'], summaryOf('complete'));
      assert.deepStrictEqual(readyIds(asking, 'SHARED-01'), released);
    });
  }

  test('control: an asking plan without a SUMMARY gets the ID when its sibling is complete', () => {
    writePlan(1, ['SHARED-01'], summaryOf('complete'));
    const asking = writePlan(2, ['SHARED-01']);
    assert.deepStrictEqual(readyIds(asking, 'SHARED-01'), released);
  });

  test('control: a superseded sibling with a blocked SUMMARY does not hold the ID', () => {
    writePlan(1, ['SHARED-01'], summaryOf('blocked'), { frontmatter: 'status: superseded\n' });
    const asking = writePlan(2, ['SHARED-01'], summaryOf('complete'));
    assert.deepStrictEqual(readyIds(asking, 'SHARED-01'), released);
  });

  test('of three plans, a halted one holds only the ID it declares', () => {
    const asking = writePlan(1, ['A-01', 'B-01'], summaryOf('complete'));
    writePlan(2, ['A-01', 'B-01'], summaryOf('complete'));
    writePlan(3, ['A-01'], summaryOf('halted'));
    assert.deepStrictEqual(readyIds(asking, 'A-01', 'B-01'), { ready: ['B-01'], blocked: ['A-01'] });
  });

  test('a halted SUMMARY rewritten as complete releases the ID', () => {
    writePlan(1, ['SHARED-01'], summaryOf('halted'));
    const asking = writePlan(2, ['SHARED-01'], summaryOf('complete'));
    assert.deepStrictEqual(readyIds(asking, 'SHARED-01'), held);
    writePlan(1, ['SHARED-01'], summaryOf('complete'));
    assert.deepStrictEqual(readyIds(asking, 'SHARED-01'), released);
  });

  test('property: a shared ID is held exactly when a declaring plan is unfinished, blocked or halted', () => {
    const fc = require('./helpers/fast-check-setup.cjs');
    const stopped = (status) => status === 'blocked' || status === 'halted';
    const status = fc.constantFrom(null, 'blocked', 'halted', 'complete');
    fc.assert(
      fc.property(
        fc.array(fc.record({ declares: fc.boolean(), status }), { minLength: 1, maxLength: 4 }),
        status,
        (siblings, own) => {
          cleanup(dir);
          dir = makePhaseDir(tmpDir);
          const contentOf = (s) => (s === null ? null : summaryOf(s));
          siblings.forEach((s, i) => writePlan(i + 2, [s.declares ? 'SHARED-01' : 'OTHER-01'], contentOf(s.status)));
          const asking = writePlan(1, ['SHARED-01'], contentOf(own));
          const declaring = siblings.filter((s) => s.declares);
          const expectHeld = declaring.length > 0 &&
            (stopped(own) || declaring.some((s) => s.status === null || stopped(s.status)));
          assert.deepStrictEqual(readyIds(asking, 'SHARED-01'), expectHeld ? held : released);
        },
      ),
      // The example fails without the fix.
      { seed: 7319, numRuns: 50, examples: [[[{ declares: true, status: 'halted' }], 'complete']] },
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers for requirements ready-ids tests (#4956, #4944)
// ─────────────────────────────────────────────────────────────────────────────

const writeRequirements = (dir, content) =>
  fs.writeFileSync(path.join(dir, '.planning', 'REQUIREMENTS.md'), content, 'utf-8');

const readRequirements = (dir) =>
  fs.readFileSync(path.join(dir, '.planning', 'REQUIREMENTS.md'), 'utf-8');

function extractFencedBash(content, anchor) {
  const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
  const lines = splitLines(content);
  const start = lines.findIndex((line) => line.includes(anchor));
  assert.notEqual(start, -1, `Anchor "${anchor}" not found`);

  let inBash = false;
  for (let i = start; i >= 0; i--) {
    if (/^```bash\s*$/.test(lines[i])) { inBash = true; break; }
    if (/^```\s*$/.test(lines[i]) && i !== start) { break; }
  }

  const body = [];
  for (const line of lines.slice(inBash ? start : start + 1)) {
    if (!inBash && /^```bash\s*$/.test(line)) inBash = true;
    else if (inBash && /^```\s*$/.test(line)) return body.join('\n');
    else if (inBash) body.push(line);
  }
  throw new Error(`No bash block found after anchor: ${anchor}`);
}

const REQUIREMENTS = `# Requirements

## Feature

- [ ] **SHARED-01**: declared by both plans
- [ ] **SOLO-01**: only plan-02 declares this
- [ ] **ONLY1-01**: only plan 01 declares this
- [ ] **ONLY2-01**: only plan 02 declares this

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| SHARED-01 | Phase 5 | Pending |
| SOLO-01 | Phase 5 | Pending |
| ONLY1-01 | Phase 5 | Pending |
| ONLY2-01 | Phase 5 | Pending |
`;

// ─────────────────────────────────────────────────────────────────────────────
// execute-plan.md update_requirements — the shared-ID gate runs as written (#4956)
// ─────────────────────────────────────────────────────────────────────────────

describe('execute-plan.md update_requirements block runs as written (#4956)', () => {
  const { readWorkflowCombined } = require('./helpers.cjs');
  const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
  const workflow = (name) => readWorkflowCombined(path.join(__dirname, '..', 'gsd-core', 'workflows', name));

  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  /** The first ```bash block inside <step name="update_requirements"> of execute-plan.md. */
  const updateRequirementsBash = () =>
    extractFencedBash(workflow('execute-plan.md'), '<step name="update_requirements">');

  function fixture() {
    writeRequirements(tmpDir, REQUIREMENTS);
    const dir = path.join(tmpDir, '.planning', 'phases', '05-05-feature');
    fs.mkdirSync(dir, { recursive: true });
    const plan1 = path.join(dir, '05-05-01-a-PLAN.md');
    const plan2 = path.join(dir, '05-05-02-b-PLAN.md');
    fs.writeFileSync(plan1, '---\nphase: 05-05\nplan: 01\nrequirements: [SHARED-01, ONLY1-01]\n---\nA\n');
    fs.writeFileSync(plan2, '---\nphase: 05-05\nplan: 02\nrequirements: [SHARED-01, ONLY2-01]\n---\nB\n');
    return { dir, plan1, plan2 };
  }

  /** Run the workflow's own bash with `gsd_run` bound to the real CLI, as the finishing plan would. */
  function runBlock(planPath, reqIds) {
    const script = [
      `gsd_run() { node "${TOOLS_PATH}" "$@"; }`,
      `PLAN_PATH="${planPath}"`,
      `REQ_IDS="${reqIds}"`,
      updateRequirementsBash(),
    ].join('\n');
    const result = runHook('-c', [script], {
      interpreter: 'bash',
      cwd: tmpDir,
      env: { ...process.env, ...TEST_ENV_BASE },
    });
    assertShellExit(result, result.stderr);
  }

  const requirements = () => readRequirements(tmpDir);

  test('an ID only this plan declares is marked Complete; a shared ID whose sibling has not finished is not', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const { dir, plan1 } = fixture();
    fs.writeFileSync(path.join(dir, '05-05-01-a-SUMMARY.md'), 'done\n');

    runBlock(plan1, 'SHARED-01 ONLY1-01');

    const out = requirements();
    assert.match(out, /- \[x\] \*\*ONLY1-01\*\*/, 'a single-plan ID is ready and must be marked');
    assert.match(out, /\| ONLY1-01 \| Phase 5 \| Complete \|/);
    assert.match(out, /- \[ \] \*\*SHARED-01\*\*/, 'a shared ID must wait for plan 02');
    assert.match(out, /\| SHARED-01 \| Phase 5 \| Pending \|/);
  });

  test('the plan that finishes last marks the shared ID Complete', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const { dir, plan2 } = fixture();
    fs.writeFileSync(path.join(dir, '05-05-01-a-SUMMARY.md'), 'done\n');
    fs.writeFileSync(path.join(dir, '05-05-02-b-SUMMARY.md'), 'done\n');

    runBlock(plan2, 'SHARED-01 ONLY2-01');

    const out = requirements();
    assert.match(out, /- \[x\] \*\*SHARED-01\*\*/);
    assert.match(out, /\| SHARED-01 \| Phase 5 \| Complete \|/);
    assert.match(out, /- \[x\] \*\*ONLY2-01\*\*/);
  });

  test('CONTROL: a plan whose IDs are all blocked marks nothing', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const { dir, plan1 } = fixture();
    fs.writeFileSync(path.join(dir, '05-05-01-a-SUMMARY.md'), 'done\n');

    runBlock(plan1, 'SHARED-01');

    assert.equal(requirements(), REQUIREMENTS);
  });

  test('no workflow or agent passes --raw to requirements.ready-ids, whose --raw output is prose', () => {
    const offenders = [];
    for (const rel of ['execute-plan.md', 'execute-phase.md', 'quick.md']) {
      splitLines(workflow(rel)).forEach((line, i) => {
        if (/requirements\.ready-ids\b/.test(line) && /--raw\b/.test(line) && /gsd_run|gsd-tools/.test(line)) {
          offenders.push(`${rel}:${i + 1}`);
        }
      });
    }
    assert.deepEqual(offenders, []);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// gsd-executor.md requirements ready-ids gate (#4944)
// ─────────────────────────────────────────────────────────────────────────────

describe('gsd-executor.md requirements ready-ids gate (#4944)', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  function extractExecutorReadyIdsBash() {
    const executorPath = path.join(__dirname, '..', 'agents', 'gsd-executor.md');
    const executor = fs.readFileSync(executorPath, 'utf-8');
    assert.match(
      executor,
      /@~\/\.claude\/gsd-core\/references\/executor-ready-ids-gate\.md/,
      'the executor must load the ready-ids gate from the shared reference',
    );
    const refPath = path.join(__dirname, '..', 'gsd-core', 'references', 'executor-ready-ids-gate.md');
    return extractFencedBash(
      fs.readFileSync(refPath, 'utf-8'),
      '# Locate assigned plan path for ready-ids check; fail closed if not found (#4944)',
    );
  }

  function runExtractedExecutorBash(cwd, envOverrides = {}, scriptPrefix = '', shell = 'bash', scriptSuffix = '') {
    const bashSnippet = extractExecutorReadyIdsBash();
    const fullScript = [
      `gsd_run() { node "${TOOLS_PATH}" "$@"; }`,
      scriptPrefix,
      bashSnippet,
      scriptSuffix,
      'echo "RESOLVED_PLAN_PATH=$PLAN_PATH"',
    ].filter(Boolean).join('\n');

    const baseEnv = {
      ...process.env,
      ...TEST_ENV_BASE,
      PLAN: '',
      PHASE: '',
      PHASE_DIR: '',
      INIT: '',
      PLAN_PATH: '',
      ...envOverrides,
    };
    for (const k of Object.keys(envOverrides)) {
      if (envOverrides[k] === undefined) {
        delete baseEnv[k];
      }
    }

    return runHook('-c', [fullScript], {
      // zsh is spawned by the path skipIfNoZsh probed (fixed dirs), not by a PATH lookup.
      interpreter: shell === 'zsh' ? (findExecutable('zsh') || shell) : shell,
      cwd,
      env: baseEnv,
    });
  }

  test('behavioral: extracted executor bash gates shared requirement until sibling plan finishes', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const dir = makePhaseDir(tmpDir);
    const plan1 = path.join(dir, '05-05-01-a-PLAN.md');
    const plan2 = path.join(dir, '05-05-02-b-PLAN.md');
    fs.writeFileSync(plan1, '---\nphase: 05-05\nplan: 01\nrequirements: [SHARED-01]\n---\nPlan A\n');
    fs.writeFileSync(plan2, '---\nphase: 05-05\nplan: 02\nrequirements: [SHARED-01, ONLY2-01]\n---\nPlan B\n');

    // Step 1: Plan 1 finishes first (writes its summary). Sibling Plan 2 has no summary yet.
    fs.writeFileSync(path.join(dir, '05-05-01-a-SUMMARY.md'), 'done\n');

    // Execute the extracted prompt bash directly
    const res1 = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: plan1,
      PHASE_DIR: path.dirname(plan1),
      PLAN: '01',
      REQ_IDS: 'SHARED-01',
    });
    assertShellExit(res1, `extracted bash failed: ${res1.stderr || res1.stdout}`);
    assert.match(res1.stderr, /WARN: No requirement IDs ready to mark complete/, 'Must emit warning when shared IDs are blocked');

    // Assert REQUIREMENTS.md on disk still keeps SHARED-01 unchecked
    let content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SHARED-01**'), 'SHARED-01 checkbox must stay unchecked on disk');
    assert.ok(content.includes('| SHARED-01 | Phase 5 | Pending |'), 'SHARED-01 traceability must stay Pending');

    // Step 2: Plan 2 finishes (writes its summary).
    fs.writeFileSync(path.join(dir, '05-05-02-b-SUMMARY.md'), 'done\n');

    // Execute the extracted prompt bash for Plan 2
    const res2 = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: plan2,
      PHASE_DIR: path.dirname(plan2),
      PLAN: '02',
      REQ_IDS: 'SHARED-01 ONLY2-01',
    });
    assertShellExit(res2, `extracted bash failed: ${res2.stderr || res2.stdout}`);
    assert.doesNotMatch(res2.stderr, /WARN: No requirement IDs ready to mark complete/);

    // Assert REQUIREMENTS.md on disk now has both checked
    content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **SHARED-01**'), 'SHARED-01 checkbox should now be checked on disk');
    assert.ok(content.includes('- [x] **ONLY2-01**'), 'ONLY2-01 checkbox should now be checked on disk');
  });

  test('behavioral: bogus preset PLAN_PATH re-resolves when directory is resolvable', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const dir = makePhaseDir(tmpDir);
    const plan = path.join(dir, '05-05-01-a-PLAN.md');
    fs.writeFileSync(plan, '---\nphase: 05-05\nplan: 01\nrequirements: [SOLO-01]\n---\nPlan A\n');
    fs.writeFileSync(path.join(dir, '05-05-01-a-SUMMARY.md'), 'done\n');

    // Execute with a bogus PLAN_PATH, but valid INIT directory pointing to the phase
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: path.join(tmpDir, '.planning', 'phases', 'nonexistent', 'bogus-PLAN.md'),
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-05-feature' }),
      PHASE: '05-05',
      PLAN: '01',
      REQ_IDS: 'SOLO-01',
    });
    assertShellExit(res, `extracted bash failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*05-05-01-a-PLAN.md/, 'Must re-resolve to valid plan path on disk');

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **SOLO-01**'), 'SOLO-01 must be marked complete after re-resolution');
  });

  test('negative control: nonexistent plan path with unresolvable directory fails closed', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const dir = makePhaseDir(tmpDir);
    // Plant plan1 without sibling summary
    const plan1 = path.join(dir, '05-05-01-a-PLAN.md');
    fs.writeFileSync(plan1, '---\nphase: 05-05\nplan: 01\nrequirements: [SHARED-01]\n---\nPlan A\n');

    // Execute extracted bash with a nonexistent plan path and no INIT/PHASE_DIR
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: path.join(tmpDir, '.planning', 'phases', 'nonexistent', 'bogus-PLAN.md'),
      REQ_IDS: 'SHARED-01',
    });
    assertShellExit(res, `extracted bash should exit 0 on graceful fail-close: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /(^|\n)RESOLVED_PLAN_PATH=(\n|$)/, 'Unresolvable plan path must clear PLAN_PATH');
    assert.match(res.stderr, /WARN: Phase directory not found for plan resolution/, 'Must warn on stderr');

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SHARED-01**'), 'REQUIREMENTS.md must stay unchecked when PLAN_PATH does not exist');
  });

  test('negative control: missing jq fails closed, warns on stderr, and preserves requirements', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const dir = makePhaseDir(tmpDir);
    const plan = path.join(dir, '05-05-01-a-PLAN.md');
    fs.writeFileSync(plan, '---\nphase: 05-05\nplan: 01\nrequirements: [SOLO-01]\n---\nPlan A\n');
    fs.writeFileSync(path.join(dir, '05-05-01-a-SUMMARY.md'), 'done\n');

    // Shadow jq with a failing stub script in a temporary bin directory prepended to PATH
    const noJqDir = path.join(tmpDir, 'shadow-jq');
    fs.mkdirSync(noJqDir, { recursive: true });
    fs.writeFileSync(path.join(noJqDir, 'jq'), '#!/bin/sh\nexit 127\n', { mode: 0o755 });

    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: plan,
      PHASE_DIR: path.dirname(plan),
      PLAN: '01',
      REQ_IDS: 'SOLO-01',
      PATH: `${noJqDir}:${process.env.PATH}`,
    });
    assertShellExit(res, `extracted bash should exit 0 on fail-close: ${res.stderr || res.stdout}`);
    assert.match(res.stderr, /WARN: No requirement IDs ready to mark complete/, 'Must emit warning on stderr when jq fails');

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SOLO-01**'), 'SOLO-01 must stay unchecked when jq is unavailable');
  });

  test('negative control: failing ready-ids query fails closed, warns on stderr, and preserves requirements', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const dir = makePhaseDir(tmpDir);
    const plan = path.join(dir, '05-05-01-a-PLAN.md');
    fs.writeFileSync(plan, '---\nphase: 05-05\nplan: 01\nrequirements: [SOLO-01]\n---\nPlan A\n');
    fs.writeFileSync(path.join(dir, '05-05-01-a-SUMMARY.md'), 'done\n');

    // Override gsd_run to simulate ready-ids query failure
    const failingGsdRunPrefix = `gsd_run() { if [ "$2" = "requirements.ready-ids" ]; then return 1; fi; node "${TOOLS_PATH}" "$@"; }`;
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: plan,
      PHASE_DIR: path.dirname(plan),
      PLAN: '01',
      REQ_IDS: 'SOLO-01',
    }, failingGsdRunPrefix);
    assertShellExit(res, `extracted bash should exit 0 on fail-close: ${res.stderr || res.stdout}`);
    assert.match(res.stderr, /WARN: No requirement IDs ready to mark complete/, 'Must emit warning on stderr when ready-ids fails');

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SOLO-01**'), 'SOLO-01 must stay unchecked when ready-ids query fails');
  });

  test('negative control: empty or unset PLAN does not cause arithmetic error', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    makePhaseDir(tmpDir);

    for (const emptyVal of ['', undefined]) {
      const env = {
        PLAN_PATH: '',
        INIT: JSON.stringify({ phase_dir: '.planning/phases/05-05-feature' }),
        PHASE: '05-05',
        REQ_IDS: 'SOLO-01',
        PLAN: emptyVal,
      };

      const res = runExtractedExecutorBash(tmpDir, env);
      assertShellExit(res, `must exit 0 on unset/empty PLAN: ${res.stderr || res.stdout}`);
      assert.doesNotMatch(res.stderr, /invalid integer constant|arithmetic error/, 'Must not trigger arithmetic error in bash');
      assert.match(res.stderr, /WARN: Could not resolve unambiguous PLAN_PATH/, 'Must warn on unambiguous resolution failure');
      assert.match(res.stdout, /(^|\n)RESOLVED_PLAN_PATH=(\n|$)/, 'PLAN_PATH must be cleared');
    }
  });

  test('caller set -u with unset PLAN does not abort and warns (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    const plan = path.join(phaseDir, '05-01-PLAN.md');
    fs.writeFileSync(plan, '---\nphase: 5\nplan: 1\nrequirements: [SOLO-01]\n---\nPlan\n');
    fs.writeFileSync(path.join(phaseDir, '05-01-SUMMARY.md'), 'done\n');

    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: plan,
      PHASE_DIR: phaseDir,
      PHASE: '5',
      PLAN: undefined,
      REQ_IDS: 'SOLO-01',
    }, 'set -u');
    assertShellExit(res, `caller set -u with unset PLAN must exit 0: ${res.stderr || res.stdout}`);
    assert.doesNotMatch(res.stderr, /unbound variable|parameter not set/, 'Must not abort under set -u');
    assert.match(res.stderr, /WARN: Could not resolve unambiguous PLAN_PATH/);
    assert.match(res.stdout, /(^|\n)RESOLVED_PLAN_PATH=(\n|$)/, 'PLAN_PATH must be cleared when PLAN is unset');
  });

  test('behavioral: extracted executor bash resolves nested plans layout from INIT JSON', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-05-feature');
    const plansDir = path.join(phaseDir, 'plans');
    fs.mkdirSync(plansDir, { recursive: true });

    // Nested layout: .planning/phases/05-05-feature/plans/PLAN-01.md (#3139)
    const planNested = path.join(plansDir, 'PLAN-01.md');
    fs.writeFileSync(planNested, '---\nphase: 05-05\nplan: 01\nrequirements: [SOLO-01]\n---\nPlan Nested\n');

    // Run without explicit PLAN_PATH, passing INIT JSON with phase_dir
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: '',
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-05-feature' }),
      PHASE: '05-05',
      PLAN: '01',
      REQ_IDS: 'SOLO-01',
    });
    assertShellExit(res, `extracted bash failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*\/plans\/PLAN-01\.md/, 'Must resolve nested PLAN_PATH directly');

    // SOLO-01 has no sibling blockers, so it completes
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **SOLO-01**'), 'SOLO-01 should be marked complete via nested plan resolution');
  });

  test('behavioral: extracted executor bash resolves flat layout with slug from INIT JSON', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Flat layout with slug: .planning/phases/05-05-feature/05-05-01-a-PLAN.md
    const planFlat = path.join(phaseDir, '05-05-01-a-PLAN.md');
    fs.writeFileSync(planFlat, '---\nphase: 05-05\nplan: 01\nrequirements: [SOLO-01]\n---\nPlan Flat\n');

    // Run without explicit PLAN_PATH, passing INIT JSON with phase_dir
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: '',
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-05-feature' }),
      PHASE: '05-05',
      PLAN: '01',
      REQ_IDS: 'SOLO-01',
    });
    assertShellExit(res, `extracted bash failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*05-05-01-a-PLAN.md/, 'Must resolve flat layout with slug directly');

    // SOLO-01 has no sibling blockers, so it completes
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **SOLO-01**'), 'SOLO-01 should be marked complete via flat layout resolution');
  });

  test('behavioral: extracted executor bash resolves canonical on-disk shape with padded PHASE and PLAN', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Canonical shape: 05-01-PLAN.md and sibling 05-02-PLAN.md
    const plan1 = path.join(phaseDir, '05-01-PLAN.md');
    const plan2 = path.join(phaseDir, '05-02-PLAN.md');
    fs.writeFileSync(plan1, '---\nphase: 05\nplan: 01\nrequirements: [SHARED-01, SOLO-01]\n---\nPlan 1\n');
    fs.writeFileSync(plan2, '---\nphase: 05\nplan: 02\nrequirements: [SHARED-01]\n---\nPlan 2\n');

    // Sibling plan 2 has no summary yet. Plan 1 writes its summary.
    fs.writeFileSync(path.join(phaseDir, '05-01-SUMMARY.md'), 'done\n');

    // Run without explicit PLAN_PATH, passing padded PHASE="05", PLAN="01"
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: '',
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
      PHASE: '05',
      PLAN: '01',
      REQ_IDS: 'SHARED-01 SOLO-01',
    });
    assertShellExit(res, `extracted bash failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*05-01-PLAN.md/, 'Must resolve canonical padded plan path directly');

    // SHARED-01 remains blocked by sibling 05-02; SOLO-01 completes
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SHARED-01**'), 'SHARED-01 must stay unchecked while sibling plan is incomplete');
    assert.ok(content.includes('- [x] **SOLO-01**'), 'SOLO-01 should be marked complete');
  });

  test('behavioral: extracted executor bash resolves canonical on-disk shape with unpadded PHASE and PLAN', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Canonical shape: 05-01-PLAN.md and sibling 05-02-PLAN.md
    const plan1 = path.join(phaseDir, '05-01-PLAN.md');
    const plan2 = path.join(phaseDir, '05-02-PLAN.md');
    fs.writeFileSync(plan1, '---\nphase: 5\nplan: 1\nrequirements: [SHARED-01, SOLO-01]\n---\nPlan 1\n');
    fs.writeFileSync(plan2, '---\nphase: 5\nplan: 2\nrequirements: [SHARED-01]\n---\nPlan 2\n');

    // Sibling plan 2 has no summary yet. Plan 1 writes its summary.
    fs.writeFileSync(path.join(phaseDir, '05-01-SUMMARY.md'), 'done\n');

    // Run without explicit PLAN_PATH, passing unpadded PHASE="5", PLAN="1"
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: '',
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
      PHASE: '5',
      PLAN: '1',
      REQ_IDS: 'SHARED-01 SOLO-01',
    });
    assertShellExit(res, `extracted bash failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*05-01-PLAN.md/, 'Must resolve canonical unpadded plan path directly');

    // SHARED-01 remains blocked by sibling 05-02; SOLO-01 completes
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SHARED-01**'), 'SHARED-01 must stay unchecked while sibling plan is incomplete');
    assert.ok(content.includes('- [x] **SOLO-01**'), 'SOLO-01 should be marked complete');
  });

  test('negative control: multi-digit sibling containing target plan digit does not hijack PLAN_PATH', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Target plan is 05-02-PLAN.md (PLAN=2).
    // Sibling file 05-01-20-decoy-PLAN.md contains the target plan digit in its slug,
    // but frontmatter declares plan: 20 (which the resolver parses and rejects for PLAN=2).
    const planTarget = path.join(phaseDir, '05-02-PLAN.md');
    const planDecoyBefore = path.join(phaseDir, '05-01-20-decoy-PLAN.md');
    fs.writeFileSync(planTarget, '---\nphase: 5\nplan: 2\nrequirements: [SHARED-01]\n---\nTarget Plan 02\n');
    fs.writeFileSync(planDecoyBefore, '---\nphase: 5\nplan: 20\nrequirements: [SHARED-01]\n---\nDecoy Plan 20\n');

    // Target plan 02 finishes (has summary), but decoy sibling 20 has NO summary
    fs.writeFileSync(path.join(phaseDir, '05-02-SUMMARY.md'), 'done\n');

    // Run for PLAN=2 with unpadded PHASE=5
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: '',
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
      PHASE: '5',
      PLAN: '2',
      REQ_IDS: 'SHARED-01',
    });
    assertShellExit(res, `extracted bash failed: ${res.stderr || res.stdout}`);
    // Assert PLAN_PATH resolved directly to the target plan, NOT the alphabetically prior decoy
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*05-02-PLAN.md/, 'Must resolve to target plan 05-02-PLAN.md, not decoy');

    // SHARED-01 must remain unchecked because sibling 20 is incomplete
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SHARED-01**'), 'SHARED-01 must stay unchecked when decoy sibling is incomplete');
    assert.ok(content.includes('| SHARED-01 | Phase 5 | Pending |'), 'SHARED-01 traceability must remain Pending');
  });

  test('negative control: ambiguous plan candidates fail closed and warn on stderr', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Two candidates matching PLAN=1:
    const cand1 = path.join(phaseDir, '05-01-a-PLAN.md');
    const cand2 = path.join(phaseDir, '05-01-b-PLAN.md');
    fs.writeFileSync(cand1, '---\nphase: 5\nplan: 1\nrequirements: [SOLO-01]\n---\nCand A\n');
    fs.writeFileSync(cand2, '---\nphase: 5\nplan: 1\nrequirements: [SOLO-01]\n---\nCand B\n');

    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: '',
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
      PHASE: '5',
      PLAN: '1',
      REQ_IDS: 'SOLO-01',
    });
    assertShellExit(res, `extracted bash should exit 0 on graceful fail-close: ${res.stderr || res.stdout}`);
    // Ambiguity must clear PLAN_PATH (fail closed) and emit warning on stderr citing matches: 2
    assert.match(res.stdout, /(^|\n)RESOLVED_PLAN_PATH=(\n|$)/, 'Ambiguous match must clear PLAN_PATH');
    assert.match(res.stderr, /WARN: Could not resolve unambiguous PLAN_PATH.*\(matches: 2\)/, 'Ambiguity must emit stderr diagnostic warning citing matches: 2');

    // Requirements must remain untouched
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SOLO-01**'), 'SOLO-01 must remain unchecked when plan path is ambiguous');
  });

  test('negative control: unresolved directory emits diagnostic warning on stderr', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);

    // Completely unset phase_dir, INIT, and PHASE_DIR so directory cannot be resolved
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: '',
      INIT: '',
      PHASE_DIR: '',
      PHASE: '05-05',
      PLAN: '03',
      REQ_IDS: 'SOLO-01',
    });
    assertShellExit(res, `extracted bash should exit 0 on graceful fail-close: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /(^|\n)RESOLVED_PLAN_PATH=(\n|$)/, 'Unresolved directory must clear PLAN_PATH');
    assert.match(res.stderr, /WARN: Phase directory not found for plan resolution/, 'Must emit stderr diagnostic warning when directory cannot be resolved');

    // Requirements must remain untouched
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SOLO-01**'), 'SOLO-01 must remain unchecked when directory cannot be resolved');
  });

  test('behavioral: plan number equal to phase tail in slug layout resolves unambiguously', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Populate plans 05-05-01 through 05-05-05 in flat slug layout
    for (let i = 1; i <= 5; i++) {
      const pad = String(i).padStart(2, '0');
      fs.writeFileSync(path.join(phaseDir, `05-05-${pad}-step-PLAN.md`), `---\nphase: 05-05\nplan: ${pad}\nrequirements: [SOLO-01]\n---\nPlan ${pad}\n`);
    }

    // Target plan 05 has its summary
    fs.writeFileSync(path.join(phaseDir, '05-05-05-step-SUMMARY.md'), 'done\n');

    // Test with PLAN=5 (unpadded)
    const resUnpadded = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: '',
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-05-feature' }),
      PHASE: '05-05',
      PLAN: '5',
      REQ_IDS: 'SOLO-01',
    });
    assertShellExit(resUnpadded, `extracted bash failed for PLAN=5: ${resUnpadded.stderr || resUnpadded.stdout}`);
    assert.match(resUnpadded.stdout, /RESOLVED_PLAN_PATH=.*05-05-05-step-PLAN.md/, 'PLAN=5 must resolve to 05-05-05-step-PLAN.md, not match all 5 plans via phase prefix');
    assert.doesNotMatch(resUnpadded.stderr, /WARN: Could not resolve unambiguous PLAN_PATH/, 'No ambiguity warning on valid unique resolution');
    assert.match(resUnpadded.stderr, /WARN: No requirement IDs ready to mark complete/, 'Emits warning that shared requirements are blocked');

    // Test with PLAN=05 (padded)
    const resPadded = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: '',
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-05-feature' }),
      PHASE: '05-05',
      PLAN: '05',
      REQ_IDS: 'SOLO-01',
    });
    assertShellExit(resPadded, `extracted bash failed for PLAN=05: ${resPadded.stderr || resPadded.stdout}`);
    assert.match(resPadded.stdout, /RESOLVED_PLAN_PATH=.*05-05-05-step-PLAN.md/, 'PLAN=05 must resolve to 05-05-05-step-PLAN.md');
    assert.doesNotMatch(resPadded.stderr, /WARN: Could not resolve unambiguous PLAN_PATH/, 'No ambiguity warning on valid unique resolution');
    assert.match(resPadded.stderr, /WARN: No requirement IDs ready to mark complete/, 'Emits warning that shared requirements are blocked');
  });

  test('boundary cases: plan padding handles limits and non-numeric PLAN without spurious digits', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    const boundaryCases = [
      { plan: '9', file: '05-09-PLAN.md' },
      { plan: '10', file: '05-10-PLAN.md' },
      { plan: '11', file: '05-11-PLAN.md' },
      { plan: '99', file: '05-99-PLAN.md' },
      { plan: '100', file: '05-100-PLAN.md' },
      { plan: '101', file: '05-101-PLAN.md' },
      { plan: '1a', file: '05-1a-PLAN.md' },
    ];

    for (const b of boundaryCases) {
      writeRequirements(tmpDir, REQUIREMENTS);
      const targetPath = path.join(phaseDir, b.file);
      const summaryPath = path.join(phaseDir, b.file.replace('-PLAN.md', '-SUMMARY.md'));
      fs.writeFileSync(targetPath, `---\nphase: 5\nplan: ${b.plan}\nrequirements: [SOLO-01]\n---\nBoundary\n`);
      fs.writeFileSync(summaryPath, 'done\n');

      const res = runExtractedExecutorBash(tmpDir, {
        PLAN_PATH: '',
        INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
        PHASE: '05',
        PLAN: b.plan,
        REQ_IDS: 'SOLO-01',
      });
      assertShellExit(res, `failed for PLAN=${b.plan}: ${res.stderr || res.stdout}`);
      assert.match(res.stdout, planPathPattern(b.file), `PLAN=${b.plan} must resolve to ${b.file}`);

      const content = readRequirements(tmpDir);
      assert.ok(content.includes('- [x] **SOLO-01**'), `SOLO-01 must be marked complete for PLAN=${b.plan}`);

      fs.unlinkSync(targetPath);
      fs.unlinkSync(summaryPath);
    }
  });

  test('behavioral: slug-layout with unpadded PHASE and PLAN resolves target plan without matching prefix sibling (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    // Slug-layout siblings:
    // 05-01-step-02-PLAN.md has slug ending in -02, but declares plan: 01.
    // 05-02-api-PLAN.md declares plan: 02.
    const plan1 = path.join(phaseDir, '05-01-step-02-PLAN.md');
    const plan2 = path.join(phaseDir, '05-02-api-PLAN.md');
    fs.writeFileSync(plan1, '---\nphase: 5\nplan: 01\nrequirements: [SHARED-01]\n---\nPlan 01\n');
    fs.writeFileSync(plan2, '---\nphase: 5\nplan: 02\nrequirements: [SHARED-01, ONLY2-01]\n---\nPlan 02\n');

    // Plan 02 completes its summary; Plan 01 has not finished.
    fs.writeFileSync(path.join(phaseDir, '05-02-api-SUMMARY.md'), 'done\n');

    // Run for PLAN=2 (unpadded) and PHASE=5 (unpadded)
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: '',
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
      PHASE: '5',
      PLAN: '2',
      REQ_IDS: 'SHARED-01 ONLY2-01',
    });
    assertShellExit(res, `extracted bash failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*05-02-api-PLAN.md/, 'Must resolve to 05-02-api-PLAN.md, not 05-01-step-02-PLAN.md');
    assert.doesNotMatch(res.stdout, /05-01-step-02-PLAN.md/);

    // SHARED-01 remains blocked by unfinished sibling 01; ONLY2-01 completes
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SHARED-01**'), 'SHARED-01 must stay unchecked while sibling 01 is unfinished');
    assert.ok(content.includes('- [x] **ONLY2-01**'), 'ONLY2-01 must be marked complete');
  });

  test('behavioral: bracketed requirement IDs are preserved and not dropped by shell globbing (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const dir = makePhaseDir(tmpDir);
    const plan = path.join(dir, '05-05-01-a-PLAN.md');
    fs.writeFileSync(plan, '---\nphase: 05-05\nplan: 01\nrequirements: [ONLY1-01]\n---\nPlan 1\n');
    fs.writeFileSync(path.join(dir, '05-05-01-a-SUMMARY.md'), 'done\n');

    // Pass bracketed ID as given in executor prompt examples: [ONLY1-01]
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: plan,
      PHASE_DIR: path.dirname(plan),
      PLAN: '01',
      REQ_IDS: '[ONLY1-01]',
    });
    assertShellExit(res, `extracted bash failed: ${res.stderr || res.stdout}`);
    assert.doesNotMatch(res.stderr, /WARN: No requirement IDs ready to mark complete/, 'Must not drop bracketed requirement ID');

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **ONLY1-01**'), 'ONLY1-01 must be marked complete when passed as [ONLY1-01]');
  });

  test('behavioral: preset PLAN_PATH naming wrong plan is rejected and re-resolved (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    const plan1 = path.join(phaseDir, '05-01-PLAN.md');
    const plan2 = path.join(phaseDir, '05-02-PLAN.md');
    fs.writeFileSync(plan1, '---\nphase: 5\nplan: 01\nrequirements: [SHARED-01]\n---\nPlan 1\n');
    fs.writeFileSync(plan2, '---\nphase: 5\nplan: 02\nrequirements: [ONLY2-01]\n---\nPlan 2\n');
    fs.writeFileSync(path.join(phaseDir, '05-02-SUMMARY.md'), 'done\n');

    // Preset PLAN_PATH erroneously points to plan 1 while target PLAN is 2
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: plan1,
      PHASE_DIR: path.dirname(plan1),
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
      PHASE: '5',
      PLAN: '2',
      REQ_IDS: 'ONLY2-01',
    });
    assertShellExit(res, `extracted bash failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*05-02-PLAN.md/, 'Must reject mismatched preset and re-resolve to plan 2');

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **ONLY2-01**'), 'ONLY2-01 must be marked complete');
  });

  test('behavioral: parity between executor resolver and the orchestrator plan identity (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const workflow = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-plan.md'), 'utf-8');
    const lines = workflow.split(/\r?\n/);
    const bound = lines.findIndex((l) => l.startsWith('PLAN='));
    assert.notEqual(bound, -1, 'execute-plan.md must publish the plan-identity lines');
    const identity = lines.slice(lines.lastIndexOf('```bash', bound) + 1, bound + 1).join('\n');
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    // Nested plans/PLAN-NN.md carries no phase in its name. The nested-layout test covers that shape.
    const names = [
      '05-01-PLAN.md',
      '05-02-auth-gate-PLAN.md',
      '05.1-03-PLAN.md',
      '05.10-04-PLAN.md',
      '05A-05-PLAN.md',
    ];
    for (const name of names) {
      // The phase number init returns for these files is the part before the first dash.
      const out = runHook('-c', [`${identity}\nprintf '%s|%s' "$PHASE" "$PLAN"`], {
        interpreter: 'bash', cwd: tmpDir, env: { ...process.env, PLAN_PATH: name, PHASE_NUMBER: name.slice(0, name.indexOf('-')) },
      });
      assertShellExit(out, `${name}: ${out.stderr}`);
      const [phase, plan] = out.stdout.split('|');
      assert.match(out.stdout, /^05[A-Z0-9.]*\|0\d$/, `${name} must give a phase and a plan`);
      const file = path.join(phaseDir, name);
      fs.writeFileSync(file, `---\nplan: ${plan}\n---\n${name}\n`);
      const res = runExtractedExecutorBash(tmpDir, {
        PLAN_PATH: '',
        PHASE_DIR: phaseDir,
        PHASE: phase,
        PLAN: plan,
        REQ_IDS: '',
      });
      assertShellExit(res, `${name} failed: ${res.stderr || res.stdout}`);
      assert.match(res.stdout, planPathPattern(name), `${name} phase ${phase} plan ${plan}`);
      fs.unlinkSync(file);
    }
  });

  test('behavioral: parity between executor ready-ids gate and orchestrator requirements step (#4944)', () => {
    const workflowPath = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-plan.md');
    const workflowContent = fs.readFileSync(workflowPath, 'utf-8');
    const refPath = path.join(__dirname, '..', 'gsd-core', 'references', 'executor-ready-ids-gate.md');
    const refContent = fs.readFileSync(refPath, 'utf-8');

    // Neither surface may pass --raw (prints prose instead of JSON, #4956)
    assert.ok(!workflowContent.includes('requirements.ready-ids "${PLAN_PATH}" ${REQ_IDS} --raw'), 'execute-plan.md must not pass --raw');
    assert.ok(!workflowContent.includes('requirements.ready-ids --raw'), 'execute-plan.md must not mention ready-ids --raw');
    assert.ok(!refContent.includes('--raw'), 'executor-ready-ids-gate.md must not pass --raw');

    const workstreamArg = `\${GSD_WS:+--ws=\${GSD_WS##* }}`;
    const executorWorkstreamArg = `\${GSD_WS:+--ws=\${_ready_ws_name}}`;
    assert.ok(workflowContent.includes('requirements.ready-ids ' + workstreamArg + ' "${PLAN_PATH}" ${REQ_IDS}'));
    assert.ok(refContent.includes('requirements.ready-ids ' + executorWorkstreamArg + ' "${PLAN_PATH}" "$@"'));

    // Both surfaces must extract ready IDs using jq -r '.ready[]'
    const jqExtractionPattern = /jq\s+-r\s+['"]\.ready\[\]['"]/;
    assert.match(workflowContent, jqExtractionPattern, 'execute-plan.md must extract ready IDs via jq -r \'.ready[]\'');
    assert.match(refContent, jqExtractionPattern, 'executor-ready-ids-gate.md must extract ready IDs via jq -r \'.ready[]\'');

    // Both surfaces must guard mark-complete with non-empty check on READY_IDS
    const guardPattern = /if\s+\[\s+-n\s+"?\$\(printf\s+['"]%s['"]\s+"?\$(\{READY_IDS\}|READY_IDS)"?\s+\|\s+tr\s+-d\s+['"]\[:space:\]['"]\)"?\s+\];\s*then/;
    assert.match(workflowContent, guardPattern, 'execute-plan.md must check READY_IDS is non-empty before mark-complete');
    assert.match(refContent, guardPattern, 'executor-ready-ids-gate.md must check READY_IDS is non-empty before mark-complete');

    const markComplete = 'requirements.mark-complete ' + workstreamArg + ' ${READY_IDS}';
    assert.ok(workflowContent.includes(markComplete));
    assert.ok(refContent.includes('requirements.mark-complete ' + executorWorkstreamArg + ' ${READY_IDS}'));
  });

  for (const shell of ['bash', 'zsh']) {
    test(`executor splits ready requirement IDs and preserves the caller's IFS under ${shell}`, (t) => {
      const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
      if (shell === 'zsh' && skipIfNoZsh(t)) return;
      writeRequirements(tmpDir, REQUIREMENTS);
      const phaseDir = makePhaseDir(tmpDir);
      const planPath = path.join(phaseDir, '05-05-01-PLAN.md');
      fs.writeFileSync(planPath, '---\nplan: 01\nrequirements: [ONLY1-01, ONLY2-01]\n---\n');
      fs.writeFileSync(path.join(phaseDir, '05-05-01-SUMMARY.md'), 'done\n');
      const result = runExtractedExecutorBash(tmpDir, {
        PHASE: '05-05', PHASE_DIR: phaseDir, PLAN: '01', PLAN_PATH: planPath,
        REQ_IDS: 'ONLY1-01,ONLY2-01',
      }, "IFS=$'\\n\\t'", shell, "[ \"$IFS\" = $'\\n\\t' ] && printf '\\nIFS_PRESERVED\\n'");
      assertShellExit(result, result.stderr);
      assert.match(result.stdout, /^IFS_PRESERVED$/m);
      const requirements = readRequirements(tmpDir);
      assert.ok(requirements.includes('- [x] **ONLY1-01**'));
      assert.ok(requirements.includes('- [x] **ONLY2-01**'));
    });

    test(`executor ready-ids forwards the active workstream to both calls under ${shell}`, (t) => {
      const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
      if (shell === 'zsh' && skipIfNoZsh(t)) return;
      const dir = makePhaseDir(tmpDir);
      const planPath = path.join(dir, '05-01-PLAN.md');
      fs.writeFileSync(planPath, '---\nplan: 01\nrequirements: [ONLY1-01]\n---\n');
      const result = runExtractedExecutorBash(tmpDir, {
        PHASE: '05', PHASE_DIR: dir, PLAN: '01', PLAN_PATH: planPath,
        REQ_IDS: 'ONLY1-01', GSD_WS: '--ws stream-a',
      }, `gsd_run() {
        case "$2:$3" in
          requirements.ready-ids:--ws=stream-a) printf '%s' '{"ready":["ONLY1-01"]}' ;;
          requirements.mark-complete:--ws=stream-a) printf '%s\\n' "$4" ;;
          *) return 1 ;;
        esac
      }`, shell);
      assertShellExit(result, result.stderr);
      assert.match(result.stdout, /^ONLY1-01$/m);
    });

    // #7876: the gate ends with the status of the failed call. A caller without errexit keeps running and reads
    // it; an errexit caller stops with it. Neither marks anything, and the message of the call shows.
    for (const errexit of [false, true]) {
      test(`a failed ready-ids query gives its status to ${errexit ? 'an errexit' : 'the'} caller under ${shell}`, (t) => {
        const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
        if (shell === 'zsh' && skipIfNoZsh(t)) return;
        const dir = makePhaseDir(tmpDir);
        const planPath = path.join(dir, '05-01-PLAN.md');
        fs.writeFileSync(planPath, '---\nplan: 01\nrequirements: [ONLY1-01]\n---\n');
        const result = runExtractedExecutorBash(tmpDir, {
          PHASE: '05', PHASE_DIR: dir, PLAN: '01', PLAN_PATH: planPath, REQ_IDS: 'ONLY1-01',
        }, `${errexit ? 'set -e\n' : ''}gsd_run() { echo "CALL:$2" >&2; return 3; }`, shell, 'echo "STATUS=$?"');
        assert.equal(result.outcome, 'exited');
        assert.equal(result.exitCode, errexit ? 3 : 0, result.stderr);
        assert.deepEqual(result.stdout.match(/^STATUS=\d+$/gm), errexit ? null : ['STATUS=3']);
        assert.match(result.stderr, /WARN: No requirement IDs ready to mark complete/);
        assert.match(result.stderr, /CALL:requirements\.ready-ids/);
        assert.doesNotMatch(result.stderr, /CALL:requirements\.mark-complete/);
      });
    }

    // #7876: with no temporary file the gate still shows why a call failed.
    const runWithoutMktemp = (gsdRun, reqIds = 'ONLY1-01') => {
      const dir = makePhaseDir(tmpDir);
      const planPath = path.join(dir, '05-01-PLAN.md');
      fs.writeFileSync(planPath, '---\nplan: 01\nrequirements: [ONLY1-01]\n---\n');
      const bin = path.join(tmpDir, 'stub-bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'mktemp'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      const result = runExtractedExecutorBash(tmpDir, {
        PHASE: '05', PHASE_DIR: dir, PLAN: '01', PLAN_PATH: planPath, REQ_IDS: reqIds,
      }, `PATH="$(cd stub-bin && pwd):$PATH"\n${gsdRun}`, shell, 'echo "STATUS=$?"');
      assertShellExit(result, result.stderr);
      return result;
    };

    test(`with no temporary file, a failed ready-ids query still shows its message under ${shell}`, (t) => {
      const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
      if (shell === 'zsh' && skipIfNoZsh(t)) return;
      const result = runWithoutMktemp("gsd_run() { echo 'ready-ids-boom' >&2; return 3; }");
      assert.match(result.stderr, /ready-ids-boom/);
      assert.match(result.stderr, /WARN: No requirement IDs ready to mark complete/);
      assert.match(result.stdout, /^STATUS=3$/m);
    });

    test(`with no temporary file, a successful gate reports no failure under ${shell}`, (t) => {
      const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
      if (shell === 'zsh' && skipIfNoZsh(t)) return;
      const result = runWithoutMktemp(`gsd_run() {
        case "$2" in
          requirements.ready-ids) printf '%s' '{"ready":["ONLY1-01"]}' ;;
          requirements.mark-complete) printf '%s\\n' "$3" ;;
          *) return 1 ;;
        esac
      }`);
      assert.match(result.stdout, /^ONLY1-01$/m);
      assert.match(result.stdout, /^STATUS=0$/m);
      assert.doesNotMatch(result.stderr, /WARN|fail|error/i);
    });

    test(`a ready-ids query that prints IDs and then fails marks nothing under ${shell}`, (t) => {
      const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
      if (shell === 'zsh' && skipIfNoZsh(t)) return;
      const result = runWithoutMktemp(`gsd_run() { echo "CALL:$2" >&2; printf '%s' '{"ready":["ONLY1-01"]}'; return 3; }`);
      assert.match(result.stderr, /CALL:requirements\.ready-ids/);
      assert.doesNotMatch(result.stderr, /CALL:requirements\.mark-complete/);
      assert.match(result.stderr, /WARN: No requirement IDs ready to mark complete/);
      assert.match(result.stdout, /^STATUS=3$/m);
    });

    test(`a refused requirement ID is printed as it is written under ${shell}`, (t) => {
      const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
      if (shell === 'zsh' && skipIfNoZsh(t)) return;
      // Backslash sequences as text: a shell that expands them would let an ID write its own lines.
      const result = runWithoutMktemp('gsd_run() { return 0; }', 'ONLY1-01\\nWARN:\\033[31mred');
      // The gate drops brackets from the list before it reads the IDs.
      assert.ok(result.stderr.includes('Invalid requirement ID: ONLY1-01\\nWARN:\\03331mred\n'), result.stderr);
      assert.match(result.stdout, /^STATUS=1$/m);
    });

    test(`executor resolves plans/ layout when CDPATH is set under ${shell}`, (t) => {
      const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
      if (shell === 'zsh' && skipIfNoZsh(t)) return;
      const dir = makePhaseDir(tmpDir);
      const plansDir = path.join(dir, 'plans');
      fs.mkdirSync(plansDir, { recursive: true });
      const planPath = path.join(plansDir, 'PLAN-01.md');
      fs.writeFileSync(planPath, '---\nplan: 01\nrequirements: [ONLY1-01]\n---\n');
      const result = runExtractedExecutorBash(tmpDir, {
        PHASE: '05', PHASE_DIR: path.relative(tmpDir, dir).split(path.sep).join('/'), PLAN: '01', PLAN_PATH: '',
        REQ_IDS: 'ONLY1-01', CDPATH: `.:${dir}`,
      }, `gsd_run() {
        case "$2" in
          requirements.ready-ids) printf '%s' '{"ready":["ONLY1-01"]}' ;;
          requirements.mark-complete) printf '%s\\n' "$3" ;;
          *) return 1 ;;
        esac
      }`, shell);
      assertShellExit(result, result.stderr);
      assert.match(result.stdout, /^ONLY1-01$/m);
    });

    test(`executor accepts hyphenated and underscored IDs under ${shell}`, (t) => {
      const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
      if (shell === 'zsh' && skipIfNoZsh(t)) return;
      const dir = makePhaseDir(tmpDir);
      const planPath = path.join(dir, '05-01-PLAN.md');
      fs.writeFileSync(planPath, '---\nplan: 01\nrequirements: [UI-SPEC-01, A-01_x]\n---\n');
      const result = runExtractedExecutorBash(tmpDir, {
        PHASE: '05', PHASE_DIR: dir, PLAN: '01', PLAN_PATH: planPath,
        REQ_IDS: 'UI-SPEC-01 A-01_x',
      }, `gsd_run() {
        case "$2" in
          requirements.ready-ids) shift 3; [ "$*" = "UI-SPEC-01 A-01_x" ] && printf '%s' '{"ready":["UI-SPEC-01","A-01_x"]}' ;;
          requirements.mark-complete) shift 2; printf '%s\\n' "$*" ;;
          *) return 1 ;;
        esac
      }`, shell);
      assertShellExit(result, result.stderr);
      assert.match(result.stdout.replace(/\r/g, ''), /^UI-SPEC-01 A-01_x$/m);
    });

    for (const [input, flag] of [['--raw', '--raw'], ['-h', '-h'], ['-r', '-r'], ['[ONLY1-01,-r]', '-r'], ['REQ-', 'REQ-'], ['not-an-id', 'not-an-id'], ['-A-01', '-A-01'], ['A-01;x', 'A-01;x']]) {
      test(`executor rejects ${input} before calling the requirement tools under ${shell}`, (t) => {
        const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
        if (shell === 'zsh' && skipIfNoZsh(t)) return;
        const dir = makePhaseDir(tmpDir);
        const planPath = path.join(dir, '05-01-PLAN.md');
        fs.writeFileSync(planPath, '---\nplan: 01\nrequirements: [ONLY1-01]\n---\n');
        const result = runExtractedExecutorBash(tmpDir, {
          PHASE: '05', PHASE_DIR: dir, PLAN: '01', PLAN_PATH: planPath,
          REQ_IDS: `ONLY1-01 ${input}`,
        }, 'gsd_run() { echo "UNEXPECTED_REQUIREMENTS_CALL:$*" >&2; }', shell);
        assertShellExit(result, result.stderr);
        assert.doesNotMatch(result.stderr, /UNEXPECTED_REQUIREMENTS_CALL/);
        assert.ok(result.stderr.includes(`Invalid requirement ID: ${flag}`));
      });
    }
  }

  test('negative control: preset PLAN_PATH with missing or empty plan frontmatter fails closed (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    // The filename matches the plan-01 glob. Rejection has to come from frontmatter,
    // not from the name failing to match.
    const planPath = path.join(phaseDir, '05-01-PLAN.md');
    const bodies = [
      '---\nrequirements: [ONLY1-01]\n---\nNotes without plan key\n',
      '---\nplan: 01\nrequirements: [ONLY1-01]\n',
      '---\nplan:\nrequirements: [ONLY1-01]\n---\nEmpty plan key\n',
      '---\nplan: ""\nrequirements: [ONLY1-01]\n---\nQuoted empty plan\n',
    ];
    for (const body of bodies) {
      writeRequirements(tmpDir, REQUIREMENTS);
      fs.writeFileSync(planPath, body);
      const res = runExtractedExecutorBash(tmpDir, {
        PLAN_PATH: planPath,
        PHASE_DIR: path.dirname(planPath),
        INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
        PHASE: '5',
        PLAN: '1',
        REQ_IDS: 'ONLY1-01',
      });
      assertShellExit(res, res.stderr || res.stdout);
      assert.match(res.stdout, /RESOLVED_PLAN_PATH=\s*$/, 'Must reject a file with no plan value and fail closed');
      const content = readRequirements(tmpDir);
      assert.ok(content.includes('- [ ] **ONLY1-01**'), 'ONLY1-01 must not be marked complete');
    }
  });

  test('negative control: empty PLAN does not keep an unchecked preset PLAN_PATH (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    const plan = path.join(phaseDir, '05-01-PLAN.md');
    fs.writeFileSync(plan, '---\nphase: 5\nplan: 1\nrequirements: [ONLY1-01]\n---\nPlan\n');
    fs.writeFileSync(path.join(phaseDir, '05-01-SUMMARY.md'), 'done\n');

    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: plan,
      PHASE_DIR: path.dirname(plan),
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
      PHASE: '5',
      PLAN: '',
      REQ_IDS: 'ONLY1-01',
    });
    assertShellExit(res, res.stderr || res.stdout);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=\s*$/, 'Empty PLAN must not keep a preset path');
    assert.match(res.stderr, /WARN: Could not resolve unambiguous PLAN_PATH/);
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **ONLY1-01**'), 'ONLY1-01 must stay unchecked when PLAN is empty');
  });

  test('plan resolution restores the caller nullglob state (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '05-01-PLAN.md'), '---\nphase: 5\nplan: 1\nrequirements: []\n---\nPlan\n');
    const env = {
      PLAN_PATH: '',
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
      PHASE: '5',
      PLAN: '1',
      REQ_IDS: '',
    };
    const bashProbe = 'if shopt -q nullglob; then echo NULLGLOB=on; else echo NULLGLOB=off; fi';
    const off = runExtractedExecutorBash(tmpDir, env, '', 'bash', bashProbe);
    assertShellExit(off, off.stderr || off.stdout);
    assert.match(off.stdout, /NULLGLOB=off/, 'nullglob that started off must stay off');
    assert.match(off.stdout, /05-01-PLAN\.md/);
    const on = runExtractedExecutorBash(tmpDir, env, 'shopt -s nullglob', 'bash', bashProbe);
    assertShellExit(on, on.stderr || on.stdout);
    assert.match(on.stdout, /NULLGLOB=on/, 'nullglob that started on must stay on');
  });

  for (const shell of ['bash', 'zsh']) {
    for (const option of ['nounset', 'noclobber']) test(`matching plan completes with caller ${option} in ${shell} (#4944)`, (t) => {
      const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
      if (shell === 'zsh' && skipIfNoZsh(t)) return;
      const interpreter = shell === 'bash' && process.platform === 'darwin' ? '/bin/bash' : shell;
      writeRequirements(tmpDir, REQUIREMENTS);
      const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
      fs.mkdirSync(phaseDir, { recursive: true });
      const plan = path.join(phaseDir, '05-01-PLAN.md');
      fs.writeFileSync(plan, '---\nphase: 5\nplan: 1\nrequirements: [SOLO-01]\n---\nPlan\n');
      fs.writeFileSync(path.join(phaseDir, '05-01-SUMMARY.md'), 'done\n');

      const result = runExtractedExecutorBash(tmpDir, {
        PHASE_DIR: phaseDir,
        PHASE: '5',
        PLAN: '1',
        REQ_IDS: 'SOLO-01',
      }, `set -o ${option}`, interpreter, `if [[ -o ${option} ]]; then echo CALLER_OPTION=on; else echo CALLER_OPTION=off; fi`);
      assertShellExit(result, result.stderr || result.stdout);
      assert.match(result.stdout, /RESOLVED_PLAN_PATH=.*05-01-PLAN\.md/);
      assert.match(result.stdout, /CALLER_OPTION=on/, 'the caller option must stay enabled');
      assert.ok(readRequirements(tmpDir).includes('- [x] **SOLO-01**'), `ready requirement must complete: ${result.stderr}`);
    });
  }

  test('caller failglob survives the gate and plan resolves under bash (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    const plan = path.join(phaseDir, '05-01-PLAN.md');
    fs.writeFileSync(plan, '---\nphase: 5\nplan: 1\nrequirements: [SOLO-01]\n---\nPlan\n');
    fs.writeFileSync(path.join(phaseDir, '05-01-SUMMARY.md'), 'done\n');

    const probe = 'shopt -q failglob && echo FAILGLOB=on || echo FAILGLOB=off';
    const res = runExtractedExecutorBash(tmpDir, {
      PHASE_DIR: phaseDir,
      PHASE: '5',
      PLAN: '1',
      REQ_IDS: 'SOLO-01',
    }, 'shopt -s failglob', 'bash', probe);
    assertShellExit(res, res.stderr || res.stdout);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*05-01-PLAN\.md/);
    assert.match(res.stdout, /FAILGLOB=on/, 'failglob must remain enabled after the gate completes');
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **SOLO-01**'), 'SOLO-01 must be marked complete when caller had failglob enabled');
  });

  test('behavioral: ready-ids gate splits requirement IDs and marks multiple complete under zsh (#4944)', (t) => {
    // zsh is not on the ubuntu or windows CI images. skipUnless would fail those
    // lanes; the review asks for the two-ID run where zsh is installed (macOS CI).
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    if (skipIfNoZsh(t)) return;
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });

    const planPath = path.join(phaseDir, '05-01-PLAN.md');
    fs.writeFileSync(planPath, '---\nphase: 5\nplan: 1\nrequirements: [ONLY1-01, ONLY2-01]\n---\nPlan 1\n');
    fs.writeFileSync(path.join(phaseDir, '05-01-SUMMARY.md'), 'done\n');

    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: planPath,
      PHASE_DIR: path.dirname(planPath),
      INIT: JSON.stringify({ phase_dir: '.planning/phases/05-feature' }),
      PHASE: '5',
      PLAN: '1',
      REQ_IDS: 'ONLY1-01 ONLY2-01',
    }, '', 'zsh');

    assertShellExit(res, `zsh execution failed: ${res.stderr || res.stdout}`);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*05-01-PLAN.md/);

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **ONLY1-01**'), 'ONLY1-01 must be marked complete under zsh');
    assert.ok(content.includes('- [x] **ONLY2-01**'), 'ONLY2-01 must be marked complete under zsh');
  });

  test('property (fast-check): resolver returns plan matching frontmatter plan or fails closed (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const fc = require('./helpers/fast-check-setup.cjs');

    const planGen = fc.record({
      phaseNum: fc.integer({ min: 1, max: 20 }),
      planIds: fc.uniqueArray(fc.integer({ min: 1, max: 20 }), { minLength: 1, maxLength: 4 }),
      targetPlan: fc.integer({ min: 1, max: 25 }),
      padPhase: fc.boolean(),
      padPlan: fc.boolean(),
    });

    fc.assert(
      fc.property(planGen, ({ phaseNum, planIds, targetPlan, padPhase, padPlan }) => {
        const pRoot = path.join(tmpDir, `prop-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        const padPh = String(phaseNum).padStart(2, '0');
        const phaseRelDir = path.join('.planning', 'phases', `${padPh}-prop`);
        const pPhaseDir = path.join(pRoot, phaseRelDir);
        fs.mkdirSync(pPhaseDir, { recursive: true });

        try {
          const createdFiles = new Map();
          for (const pid of planIds) {
            const padP = String(pid).padStart(2, '0');
            const filePath = path.join(pPhaseDir, `${padPh}-${padP}-step-${padP}-PLAN.md`);
            fs.writeFileSync(filePath, `---\nphase: ${phaseNum}\nplan: ${pid}\nrequirements: []\n---\nTest\n`);
            createdFiles.set(pid, filePath);
          }

          const padTarget = String(targetPlan).padStart(2, '0');
          const decoyPlan = String(targetPlan + 100);
          // #4944 shape: slug contains the target number, but not in the plan slot
          // the anchored glob searches (`${phase}-${other}-${target}-decoy-PLAN.md`).
          const otherPad = String(targetPlan === 1 ? 2 : 1).padStart(2, '0');
          const slugDecoy = path.join(pPhaseDir, `${padPh}-${otherPad}-${targetPlan}-decoy-PLAN.md`);
          fs.writeFileSync(slugDecoy, `---\nphase: ${phaseNum}\nplan: ${decoyPlan}\nrequirements: []\n---\nDecoy\n`);
          // Glob-eligible impostor. `${phase}-${plan}-*-PLAN.md` selects it; frontmatter
          // does not. Dropping _match_plan makes this the resolved path (or ambiguous).
          const impostor = path.join(pPhaseDir, `${padPh}-${padTarget}-impostor-PLAN.md`);
          fs.writeFileSync(impostor, `---\nphase: ${phaseNum}\nplan: ${decoyPlan}\nrequirements: []\n---\nImpostor\n`);

          const phaseStr = padPhase ? padPh : String(phaseNum);
          const planStr = padPlan ? String(targetPlan).padStart(2, '0') : String(targetPlan);

          const res = runExtractedExecutorBash(pRoot, {
            PLAN_PATH: '',
            INIT: JSON.stringify({ phase_dir: phaseRelDir }),
            PHASE: phaseStr,
            PLAN: planStr,
            REQ_IDS: '',
          });

          assertShellExit(res, res.stderr || res.stdout);
          const match = res.stdout.match(/RESOLVED_PLAN_PATH=(.*)/);
          const resolved = match ? match[1].trim() : '';
          const resolvedAbs = resolved ? path.resolve(pRoot, resolved) : '';

          if (createdFiles.has(targetPlan)) {
            assert.strictEqual(resolvedAbs, createdFiles.get(targetPlan), 'Must resolve to true target plan, never a decoy');
          } else {
            assert.strictEqual(resolved, '', 'Target plan not on disk must fail closed with empty path');
          }
          assert.notStrictEqual(resolvedAbs, slugDecoy, 'Resolver must never return a sibling whose slug contains the target plan number');
          assert.notStrictEqual(resolvedAbs, impostor, 'Resolver must never return a glob match whose frontmatter plan is not the target');
        } finally {
          cleanup(pRoot);
        }
      }),
      { numRuns: 30 }
    );
  });

  test('plan resolution restores caller noglob under bash (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    // Slug form so the match depends on the star glob, not the quoted exact name.
    fs.writeFileSync(path.join(phaseDir, '05-01-slug-PLAN.md'), '---\nplan: 1\nrequirements: [SOLO-01]\n---\n');
    fs.writeFileSync(path.join(phaseDir, '05-01-slug-SUMMARY.md'), 'done\n');
    // REQ_IDS is set so the gate's noglob section runs. PLAN_PATH is empty so
    // the plan is found by glob, which has to expand even when the caller set noglob.
    const env = { PHASE_DIR: phaseDir, PHASE: '5', PLAN: '1', PLAN_PATH: '', REQ_IDS: 'SOLO-01' };
    const probe = 'case $- in *f*) echo NOGLOB=on;; *) echo NOGLOB=off;; esac';
    const off = runExtractedExecutorBash(tmpDir, env, '', 'bash', probe);
    assertShellExit(off, off.stderr || off.stdout);
    assert.match(off.stdout, /NOGLOB=off/);
    assert.match(off.stdout, /05-01-slug-PLAN\.md/);
    const on = runExtractedExecutorBash(tmpDir, env, 'set -f', 'bash', probe);
    assertShellExit(on, on.stderr || on.stdout);
    assert.match(on.stdout, /NOGLOB=on/, 'noglob that started on must stay on');
    assert.match(on.stdout, /05-01-slug-PLAN\.md/, 'globs must still expand while the caller had noglob set');
  });

  test('plan resolution restores caller noglob under zsh (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    if (skipIfNoZsh(t)) return;
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '05-01-slug-PLAN.md'), '---\nplan: 1\nrequirements: [SOLO-01]\n---\n');
    fs.writeFileSync(path.join(phaseDir, '05-01-slug-SUMMARY.md'), 'done\n');
    const env = { PHASE_DIR: phaseDir, PHASE: '5', PLAN: '1', PLAN_PATH: '', REQ_IDS: 'SOLO-01' };
    const probe = '[[ -o noglob ]] && echo NOGLOB=on || echo NOGLOB=off';
    const off = runExtractedExecutorBash(tmpDir, env, '', 'zsh', probe);
    assertShellExit(off, off.stderr || off.stdout);
    assert.match(off.stdout, /NOGLOB=off/);
    assert.match(off.stdout, /05-01-slug-PLAN\.md/);
    const on = runExtractedExecutorBash(tmpDir, env, 'setopt noglob', 'zsh', probe);
    assertShellExit(on, on.stderr || on.stdout);
    assert.match(on.stdout, /NOGLOB=on/);
    assert.match(on.stdout, /05-01-slug-PLAN\.md/);
  });

  test('plan resolution restores caller nullglob under zsh (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    if (skipIfNoZsh(t)) return;
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '05-01-PLAN.md'), '---\nplan: 1\n---\n');
    const env = { PHASE_DIR: phaseDir, PHASE: '5', PLAN: '1', REQ_IDS: '' };
    const probe = '[[ -o nullglob ]] && echo NULLGLOB=on || echo NULLGLOB=off';
    const off = runExtractedExecutorBash(tmpDir, env, '', 'zsh', probe);
    assertShellExit(off, off.stderr || off.stdout);
    assert.match(off.stdout, /NULLGLOB=off/);
    const on = runExtractedExecutorBash(tmpDir, env, 'setopt NULL_GLOB', 'zsh', probe);
    assertShellExit(on, on.stderr || on.stdout);
    assert.match(on.stdout, /NULLGLOB=on/);
  });

  test('ready-ids gate restores caller SH_WORD_SPLIT under zsh with KSH_ARRAYS (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    if (skipIfNoZsh(t)) return;
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    const plan = path.join(phaseDir, '05-01-PLAN.md');
    fs.writeFileSync(plan, '---\nplan: 1\nrequirements: [ONLY1-01, ONLY2-01]\n---\n');
    fs.writeFileSync(path.join(phaseDir, '05-01-SUMMARY.md'), 'done\n');
    const env = { PLAN_PATH: plan, PHASE_DIR: phaseDir, PHASE: '5', PLAN: '1', REQ_IDS: 'ONLY1-01 ONLY2-01' };
    const probe = '[[ -o shwordsplit ]] && echo SPLIT=on || echo SPLIT=off';
    const off = runExtractedExecutorBash(tmpDir, env, '', 'zsh', probe);
    assertShellExit(off, off.stderr || off.stdout);
    assert.match(off.stdout, /SPLIT=off/);
    const on = runExtractedExecutorBash(tmpDir, env, 'setopt KSH_ARRAYS SH_WORD_SPLIT', 'zsh', probe);
    assertShellExit(on, on.stderr || on.stdout);
    assert.match(on.stdout, /SPLIT=on/);
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [x] **ONLY1-01**'));
    assert.ok(content.includes('- [x] **ONLY2-01**'));
  });

  test('executor resolves a plan with an inline comment under zsh EXTENDED_GLOB (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    if (skipIfNoZsh(t)) return;
    const phaseDir = makePhaseDir(tmpDir);
    const planPath = path.join(phaseDir, '05-05-01-PLAN.md');
    fs.writeFileSync(planPath, '---\nplan: 01 # assigned plan\n---\n');
    const result = runExtractedExecutorBash(tmpDir, {
      PHASE: '05-05', PHASE_DIR: phaseDir, PLAN: '01', REQ_IDS: '',
    }, 'setopt EXTENDED_GLOB', 'zsh');
    assertShellExit(result, result.stderr);
    assert.match(result.stdout, /RESOLVED_PLAN_PATH=.+05-05-01-PLAN\.md/);
  });

  test('ready-ids gate does not change zsh NO_RCS (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    if (skipIfNoZsh(t)) return;
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    const plan = path.join(phaseDir, '05-01-PLAN.md');
    fs.writeFileSync(plan, '---\nplan: 1\n---\n');
    const env = { PLAN_PATH: plan, PHASE_DIR: phaseDir, PHASE: '5', PLAN: '1', REQ_IDS: 'ONLY1-01' };
    const probe = '[[ -o norcs ]] && echo NORCS=on || echo NORCS=off';
    const off = runExtractedExecutorBash(tmpDir, env, '', 'zsh', probe);
    assertShellExit(off, off.stderr || off.stdout);
    assert.match(off.stdout, /RESOLVED_PLAN_PATH=.*05-01-PLAN\.md/);
    assert.match(off.stdout, /NORCS=off/);
    const on = runExtractedExecutorBash(tmpDir, env, 'set -f', 'zsh', probe);
    assertShellExit(on, on.stderr || on.stdout);
    assert.match(on.stdout, /RESOLVED_PLAN_PATH=.*05-01-PLAN\.md/);
    assert.match(on.stdout, /NORCS=on/, 'set -f means NO_RCS in zsh and must stay as the caller left it');
  });

  test('caller errexit and pipefail survive the gate and the gate still resolves (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '05-01-PLAN.md'), '---\nplan: 1\n---\n');
    const env = { PHASE_DIR: phaseDir, PHASE: '5', PLAN: '1', REQ_IDS: '' };
    const bashProbe = [
      'case $- in *e*) echo ERREXIT=on;; *) echo ERREXIT=off;; esac',
      'case ":$SHELLOPTS:" in *:pipefail:*) echo PIPEFAIL=on;; *) echo PIPEFAIL=off;; esac',
    ].join('\n');
    const bashRes = runExtractedExecutorBash(tmpDir, env, 'set -o pipefail; set -e', 'bash', bashProbe);
    assertShellExit(bashRes, bashRes.stderr || bashRes.stdout);
    assert.match(bashRes.stdout, /ERREXIT=on/);
    assert.match(bashRes.stdout, /PIPEFAIL=on/);
    assert.match(bashRes.stdout, /05-01-PLAN\.md/);
    const bashOff = runExtractedExecutorBash(tmpDir, env, 'set +o pipefail; set -e', 'bash', bashProbe);
    assertShellExit(bashOff, bashOff.stderr || bashOff.stdout);
    assert.match(bashOff.stdout, /ERREXIT=on/);
    assert.match(bashOff.stdout, /PIPEFAIL=off/, 'the probe must read off when the caller left pipefail off');
    if (skipIfNoZsh(t)) return;
    const zshProbe = [
      '[[ -o errexit ]] && echo ERREXIT=on || echo ERREXIT=off',
      '[[ -o pipefail ]] && echo PIPEFAIL=on || echo PIPEFAIL=off',
    ].join('\n');
    const zshRes = runExtractedExecutorBash(tmpDir, env, 'set -o pipefail; set -e', 'zsh', zshProbe);
    assertShellExit(zshRes, zshRes.stderr || zshRes.stdout);
    assert.match(zshRes.stdout, /ERREXIT=on/);
    assert.match(zshRes.stdout, /PIPEFAIL=on/);
    assert.match(zshRes.stdout, /05-01-PLAN\.md/);
  });

  test('frontmatter plan is read from the first block only (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    const planPath = path.join(phaseDir, '05-01-PLAN.md');
    const cases = [
      { name: 'crlf', body: '---\r\nplan: 01\r\n---\r\n', plan: '1', ok: true },
      { name: 'bom', body: '\uFEFF---\nplan: 01\n---\n', plan: '1', ok: true },
      { name: 'double quote', body: '---\nplan: "01"\n---\n', plan: '1', ok: true },
      { name: 'single quote', body: "---\nplan: '01'\n---\n", plan: '1', ok: true },
      { name: 'comment', body: '---\nplan: 01 # note\n---\n', plan: '1', ok: true },
      { name: 'trailing space on fence', body: '--- \nplan: 01\n--- \n', plan: '1', ok: true },
      { name: 'cr inside the plan line', body: '---\nplan: 01\r\n---\n', plan: '1', ok: true },
      { name: 'later fence is not frontmatter', body: '---\nplan: 01\n---\n\n---\nplan: 07\n---\n', plan: '1', ok: true },
      { name: 'later fence does not supply plan 07', body: '---\nplan: 01\n---\n\n---\nplan: 07\n---\n', plan: '7', ok: false },
    ];
    for (const c of cases) {
      fs.writeFileSync(planPath, c.body);
      const res = runExtractedExecutorBash(tmpDir, {
        PHASE_DIR: phaseDir, PHASE: '5', PLAN: c.plan, REQ_IDS: '',
      });
      assertShellExit(res, `${c.name}: ${res.stderr || res.stdout}`);
      if (c.ok) {
        assert.match(res.stdout, /05-01-PLAN\.md/, c.name);
      } else {
        assert.match(res.stdout, /RESOLVED_PLAN_PATH=\s*$/, c.name);
        assert.match(res.stderr, /matches: 0/, c.name);
      }
    }
  });

  test('phase normalization agrees with the canonical helper', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const { normalizePhaseName } = require('../gsd-core/bin/lib/phase-id.cjs');
    const phases = ['5', '05', '5.1', '5.10', '5.1.2', '5A', '5A.1', '5-5', '05-05', '5-5A.1', '005', 'CK-01', '5-foo', '007-2'];
    for (const [index, phase] of phases.entries()) {
      const caseRoot = path.join(tmpDir, `phase-case-${index}`);
      const prefix = normalizePhaseName(phase);
      const phaseDir = path.join(caseRoot, '.planning', 'phases', `${prefix}-feature`);
      fs.mkdirSync(phaseDir, { recursive: true });
      const filename = `${prefix}-01-PLAN.md`;
      fs.writeFileSync(path.join(phaseDir, filename), '---\nplan: 1\n---\n');
      const result = runExtractedExecutorBash(caseRoot, { PHASE_DIR: phaseDir, PHASE: phase, PLAN: '1', REQ_IDS: '' }, '', 'bash', 'printf \'NORMALIZED_PHASE=%s\\n\' "$(_pph "$PHASE")"');
      assertShellExit(result, result.stderr || result.stdout);
      assert.ok(result.stdout.split('\n').includes(`NORMALIZED_PHASE=${prefix}`), `${phase}: ${result.stdout}`);
      const resolved = result.stdout.split('\n').find((line) => line.startsWith('RESOLVED_PLAN_PATH='));
      assert.ok(resolved && resolved.endsWith(filename), `${phase}: ${resolved}`);
    }
  });

  for (const shell of ['bash', 'zsh']) test(`phase normalization matches normalizePhaseName over generated tokens in ${shell}`, (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    if (shell === 'zsh' && skipIfNoZsh(t)) return;
    const fc = require('./helpers/fast-check-setup.cjs');
    const { normalizePhaseName } = require('../gsd-core/bin/lib/phase-id.cjs');
    const corpus = fc.record({
      leadingZeros: fc.integer({ min: 0, max: 3 }),
      major: fc.integer({ min: 0, max: 999 }),
      suffix: fc.constantFrom('', '.1', '.10', '.1.2', 'A', 'a.1', '-2', '-02A.1', '-foo'),
      project: fc.constantFrom('', 'CK-', 'ABC_2-'),
    });
    fc.assert(fc.property(corpus, ({ leadingZeros, major, suffix, project }) => {
      const phase = `${project}${'0'.repeat(leadingZeros)}${major}${suffix}`;
      const result = runExtractedExecutorBash(tmpDir, { PHASE: phase, PLAN: '1', REQ_IDS: '' }, '', shell, 'printf \'NORMALIZED_PHASE=%s\\n\' "$(_pph "$PHASE")"');
      assertShellExit(result, result.stderr || result.stdout);
      const line = result.stdout.split('\n').find((value) => value.startsWith('NORMALIZED_PHASE='));
      assert.equal(line, `NORMALIZED_PHASE=${normalizePhaseName(phase)}`);
    }), { numRuns: 40 });
  });

  test('an unresolved phase directory discards a cross-phase preset', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const foreignDir = path.join(tmpDir, '.planning', 'phases', '06-foreign');
    fs.mkdirSync(foreignDir, { recursive: true });
    const foreignPlan = path.join(foreignDir, '06-01-PLAN.md');
    fs.writeFileSync(foreignPlan, '---\nplan: 1\nrequirements: [SOLO-01]\n---\n');
    fs.writeFileSync(path.join(foreignDir, '06-01-SUMMARY.md'), 'done\n');
    const result = runExtractedExecutorBash(tmpDir, { PHASE: '5', PLAN: '1', PLAN_PATH: foreignPlan, REQ_IDS: 'SOLO-01' });
    assertShellExit(result, result.stderr || result.stdout);
    assert.match(result.stdout, /RESOLVED_PLAN_PATH=\s*$/);
    assert.match(result.stderr, /Phase directory not found/);
    assert.ok(readRequirements(tmpDir).includes('- [ ] **SOLO-01**'));
  });

  test('resolver candidates cannot traverse outside the phase directory', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '..', 'foreign-01-PLAN.md'), '---\nplan: 1\n---\n');
    const result = runExtractedExecutorBash(tmpDir, { PHASE_DIR: phaseDir, PHASE: '../foreign', PLAN: '1', REQ_IDS: '' });
    assertShellExit(result, result.stderr || result.stdout);
    assert.match(result.stdout, /RESOLVED_PLAN_PATH=\s*$/);
    assert.match(result.stderr, /matches: 0/);
  });

  test('a symlinked plan candidate pointing outside the phase directory is rejected (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '06-b');
    const otherDir = path.join(tmpDir, '.planning', 'other');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    const targetPlan = path.join(otherDir, '06-01-PLAN.md');
    fs.writeFileSync(targetPlan, '---\nphase: 6\nplan: 1\nrequirements: [SOLO-01]\n---\nTarget\n');
    const symlinkPlan = path.join(phaseDir, '06-01-PLAN.md');
    try {
      fs.symlinkSync(path.join('..', '..', 'other', '06-01-PLAN.md'), symlinkPlan);
    } catch (err) {
      return t.skip(`symlink not permitted: ${err.code || err.message}`);
    }
    const result = runExtractedExecutorBash(tmpDir, { PHASE_DIR: phaseDir, PHASE: '6', PLAN: '1', REQ_IDS: 'SOLO-01' });
    assertShellExit(result, result.stderr || result.stdout);
    assert.match(result.stdout, /(^|\n)RESOLVED_PLAN_PATH=(\n|$)/, 'Symlinked plan candidate must not resolve');
    assert.match(result.stderr, /matches: 0/, 'Symlinked candidate must be rejected by containment check');
    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **SOLO-01**'), 'SOLO-01 must stay unchecked when plan is a symlink');
  });

  test('a preset path from another phase with the same plan number is dropped (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const phaseA = path.join(tmpDir, '.planning', 'phases', '05-a');
    const phaseB = path.join(tmpDir, '.planning', 'phases', '06-b');
    fs.mkdirSync(phaseA, { recursive: true });
    fs.mkdirSync(phaseB, { recursive: true });
    const planA = path.join(phaseA, '05-01-PLAN.md');
    const planB = path.join(phaseB, '06-01-PLAN.md');
    fs.writeFileSync(planA, '---\nplan: 01\n---\n');
    fs.writeFileSync(planB, '---\nplan: 01\n---\n');
    const res = runExtractedExecutorBash(tmpDir, {
      PHASE_DIR: phaseA,
      PLAN_PATH: planB,
      PHASE: '5',
      PLAN: '1',
      REQ_IDS: '',
    });
    assertShellExit(res, res.stderr || res.stdout);
    assert.match(res.stdout, /RESOLVED_PLAN_PATH=.*05-01-PLAN\.md/);
    assert.doesNotMatch(res.stdout, /06-01-PLAN\.md/);
  });

  test('a preset path is kept when it is inside the phase dir, including relative, symlink, and trailing slash (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const real = path.join(tmpDir, 'real-phase');
    fs.mkdirSync(real, { recursive: true });
    const plan = path.join(real, '05-01-PLAN.md');
    fs.writeFileSync(plan, '---\nplan: 1\n---\n');
    const link = path.join(tmpDir, 'link-phase');
    try {
      fs.symlinkSync(real, link, 'dir');
    } catch (err) {
      return t.skip(`symlink not permitted: ${err.code || err.message}`);
    }
    const abs = runExtractedExecutorBash(tmpDir, {
      PHASE_DIR: link, PLAN_PATH: plan, PHASE: '5', PLAN: '1', REQ_IDS: '',
    });
    assertShellExit(abs, abs.stderr || abs.stdout);
    assert.match(abs.stdout, /05-01-PLAN\.md/);
    const rel = runExtractedExecutorBash(tmpDir, {
      PHASE_DIR: path.relative(tmpDir, real),
      PLAN_PATH: path.relative(tmpDir, plan),
      PHASE: '5', PLAN: '1', REQ_IDS: '',
    });
    assertShellExit(rel, rel.stderr || rel.stdout);
    assert.match(rel.stdout, /05-01-PLAN\.md/);
    const slash = runExtractedExecutorBash(tmpDir, {
      PHASE_DIR: `${real}/`, PLAN_PATH: plan, PHASE: '5', PLAN: '1', REQ_IDS: '',
    });
    assertShellExit(slash, slash.stderr || slash.stdout);
    assert.match(slash.stdout, /05-01-PLAN\.md/);
  });

  test('plan numbers of 8 and 9 digits resolve and 10 or more are rejected before arithmetic (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    const eight = '99999999';
    const nine = '999999999';
    const ten = '1000000000';
    const twenty = '26213023705161793535';
    const wrapped = '7766279631452241919';
    fs.writeFileSync(path.join(phaseDir, `05-${eight}-PLAN.md`), `---\nplan: ${eight}\n---\n`);
    fs.writeFileSync(path.join(phaseDir, `05-${nine}-PLAN.md`), `---\nplan: ${nine}\n---\n`);
    fs.writeFileSync(path.join(phaseDir, `05-${ten}-PLAN.md`), `---\nplan: ${ten}\n---\n`);
    fs.writeFileSync(path.join(phaseDir, `05-${wrapped}-PLAN.md`), `---\nplan: ${wrapped}\n---\n`);
    fs.writeFileSync(path.join(phaseDir, `05-${twenty}-PLAN.md`), `---\nplan: ${twenty}\n---\n`);
    for (const plan of [eight, nine]) {
      const res = runExtractedExecutorBash(tmpDir, { PHASE_DIR: phaseDir, PHASE: '5', PLAN: plan, REQ_IDS: '' });
      assertShellExit(res, res.stderr || res.stdout);
      assert.match(res.stdout, new RegExp(`05-${plan}-PLAN\\.md`));
    }
    for (const plan of [ten, twenty]) {
      const res = runExtractedExecutorBash(tmpDir, { PHASE_DIR: phaseDir, PHASE: '5', PLAN: plan, REQ_IDS: '' });
      assertShellExit(res, res.stderr || res.stdout);
      assert.match(res.stdout, /RESOLVED_PLAN_PATH=\s*$/);
      assert.match(res.stderr, /plan number too long/);
      assert.doesNotMatch(res.stdout, new RegExp(wrapped));
    }
  });

  test('a failed ready-ids lookup shows the underlying error and the warning (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    const plan = path.join(phaseDir, '05-01-PLAN.md');
    fs.writeFileSync(plan, '---\nplan: 1\nrequirements: [SOLO-01]\n---\n');
    const prefix = `gsd_run() { if [ "$2" = "requirements.ready-ids" ]; then echo 'ready-ids-boom' >&2; return 1; fi; node "${TOOLS_PATH}" "$@"; }`;
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: plan, PHASE_DIR: phaseDir, PLAN: '1', REQ_IDS: 'SOLO-01',
    }, prefix);
    assertShellExit(res, res.stderr || res.stdout);
    assert.match(res.stderr, /blocked or query failed/);
    assert.match(res.stderr, /ready-ids-boom/);
    assert.ok(readRequirements(tmpDir).includes('- [ ] **SOLO-01**'));
  });

  test('a bracketed requirement id is not expanded when a matching filename exists (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    const plan = path.join(phaseDir, '05-01-PLAN.md');
    fs.writeFileSync(plan, '---\nplan: 1\nrequirements: [ONLY1-01]\n---\n');
    fs.writeFileSync(path.join(phaseDir, '05-01-SUMMARY.md'), 'done\n');
    fs.writeFileSync(path.join(tmpDir, '1'), 'not-an-id\n');
    const env = { PLAN_PATH: plan, PLAN: '1', REQ_IDS: '[ONLY1-01]', PHASE_DIR: phaseDir };
    const bashRes = runExtractedExecutorBash(tmpDir, env);
    assertShellExit(bashRes, bashRes.stderr || bashRes.stdout);
    assert.ok(readRequirements(tmpDir).includes('- [x] **ONLY1-01**'));
    if (skipIfNoZsh(t)) return;
    writeRequirements(tmpDir, REQUIREMENTS);
    const zshRes = runExtractedExecutorBash(tmpDir, env, '', 'zsh');
    assertShellExit(zshRes, zshRes.stderr || zshRes.stdout);
    assert.ok(readRequirements(tmpDir).includes('- [x] **ONLY1-01**'));
  });

  test('a phase directory whose name is a command substitution is not executed (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const hostile = path.join(tmpDir, '$(touch pwned)');
    fs.mkdirSync(hostile, { recursive: true });
    fs.writeFileSync(path.join(hostile, '05-01-PLAN.md'), '---\nplan: 1\n---\n');
    const ticks = path.join(tmpDir, '`touch pwned2`');
    fs.mkdirSync(ticks, { recursive: true });
    fs.writeFileSync(path.join(ticks, '05-01-PLAN.md'), '---\nplan: 1\n---\n');
    for (const dir of [hostile, ticks]) {
      const res = runExtractedExecutorBash(tmpDir, { PHASE_DIR: dir, PHASE: '5', PLAN: '1', REQ_IDS: '' });
      assertShellExit(res, res.stderr || res.stdout);
      assert.match(res.stdout, /05-01-PLAN\.md/);
    }
    assert.equal(fs.existsSync(path.join(tmpDir, 'pwned')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'pwned2')), false);
    if (skipIfNoZsh(t)) return;
    for (const dir of [hostile, ticks]) {
      const res = runExtractedExecutorBash(tmpDir, { PHASE_DIR: dir, PHASE: '5', PLAN: '1', REQ_IDS: '' }, '', 'zsh');
      assertShellExit(res, res.stderr || res.stdout);
      assert.match(res.stdout, /05-01-PLAN\.md/);
    }
    assert.equal(fs.existsSync(path.join(tmpDir, 'pwned')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'pwned2')), false);
  });

  test('a failed mark-complete restores noglob before the shell stops (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    writeRequirements(tmpDir, REQUIREMENTS);
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '05-feature');
    fs.mkdirSync(phaseDir, { recursive: true });
    const plan = path.join(phaseDir, '05-01-PLAN.md');
    fs.writeFileSync(plan, '---\nplan: 1\nrequirements: [SOLO-01]\n---\n');
    fs.writeFileSync(path.join(phaseDir, '05-01-SUMMARY.md'), 'done\n');
    const trapFile = path.join(tmpDir, 'trap-out');
    const prefix = [
      `trap 'case $- in *f*) echo NOGLOB=on;; *) echo NOGLOB=off;; esac > "${trapFile}"' EXIT`,
      'set -e',
      `gsd_run() { if [ "$2" = "requirements.mark-complete" ]; then echo 'mark-boom' >&2; return 1; fi; node "${TOOLS_PATH}" "$@"; }`,
    ].join('\n');
    const res = runExtractedExecutorBash(tmpDir, {
      PLAN_PATH: plan, PLAN: '1', REQ_IDS: 'SOLO-01', PHASE_DIR: phaseDir,
    }, prefix);
    assert.strictEqual(res.outcome, OUTCOME.EXITED, res.stderr || res.stdout);
    assert.strictEqual(res.timedOut, false);
    assert.notStrictEqual(res.exitCode, 0);
    assert.match(res.stderr, /mark-boom/);
    assert.strictEqual(fs.readFileSync(trapFile, 'utf-8').trim(), 'NOGLOB=off');
  });

  test('property (fast-check): decimal and letter phase tails resolve to the padded file (#4944)', (t) => {
    const skipReason = skipUnless('bash', 'jq'); if (skipReason) return t.skip(skipReason);
    const fc = require('./helpers/fast-check-setup.cjs');
    const gen = fc.record({
      major: fc.integer({ min: 1, max: 12 }),
      letter: fc.constantFrom('', 'A'),
      tail: fc.constantFrom('', '.1', '.10', '.1.2'),
      plan: fc.integer({ min: 1, max: 12 }),
    });
    fc.assert(fc.property(gen, ({ major, letter, tail, plan }) => {
      const { normalizePhaseName } = require('../gsd-core/bin/lib/phase-id.cjs');
      const phasePrefix = normalizePhaseName(`${major}${letter}${tail}`);
      const phaseDir = path.join(tmpDir, '.planning', 'phases', `${phasePrefix}-feature`);
      cleanup(phaseDir);
      fs.mkdirSync(phaseDir, { recursive: true });
      const paddedMajor = String(major).padStart(2, '0');
      const paddedPlan = String(plan).padStart(2, '0');
      const file = `${paddedMajor}${letter}${tail}-${paddedPlan}-PLAN.md`;
      fs.writeFileSync(path.join(phaseDir, file), `---\nplan: ${plan}\n---\n`);
      if (tail === '.1') {
        fs.writeFileSync(
          path.join(phaseDir, `${paddedMajor}${letter}.10-${paddedPlan}-PLAN.md`),
          '---\nplan: 99\n---\n',
        );
      }
      const res = runExtractedExecutorBash(tmpDir, {
        PHASE_DIR: phaseDir,
        PHASE: `${major}${letter}${tail}`,
        PLAN: String(plan),
        REQ_IDS: '',
      });
      assertShellExit(res, res.stderr || res.stdout);
      const line = res.stdout.split('\n').find((l) => l.startsWith('RESOLVED_PLAN_PATH=')) || '';
      assert.ok(line.endsWith(file), line);
    }), { numRuns: 20 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// requirements revert-phase command — gaps_found revert (#2388)
// ─────────────────────────────────────────────────────────────────────────────

describe('requirements revert-phase command (#2388 gaps_found revert)', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  function writeRequirements(tmpDir, content) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), content, 'utf-8');
  }

  function readRequirements(tmpDir) {
    return fs.readFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), 'utf-8');
  }

  // #2388 acceptance criterion 5 (phase-scoping): reverting one phase's IDs
  // must never touch a DIFFERENT phase's Complete row.
  test('reverts a phase\'s own Complete IDs (checkbox + traceability) without touching another phase\'s Complete', () => {
    writeRequirements(
      tmpDir,
      `# Requirements

## Feature

- [x] **PHASE5-01**: phase 5 thing
- [x] **PHASE6-01**: phase 6 thing

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| PHASE5-01 | Phase 5 | Complete |
| PHASE6-01 | Phase 6 | Complete |
`,
    );

    const result = runGsdTools('requirements revert-phase PHASE5-01', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.deepStrictEqual(out.reverted, ['PHASE5-01']);
    assert.deepStrictEqual(out.unchanged, []);

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **PHASE5-01**'), 'PHASE5-01 checkbox must revert to unchecked');
    assert.ok(content.includes('| PHASE5-01 | Phase 5 | Gaps Found |'), 'PHASE5-01 traceability must revert to Gaps Found');
    assert.ok(content.includes('- [x] **PHASE6-01**'), 'a DIFFERENT phase\'s Complete checkbox must be untouched');
    assert.ok(content.includes('| PHASE6-01 | Phase 6 | Complete |'), 'a DIFFERENT phase\'s traceability row must be untouched');
  });

  test('an ID that is not currently Complete is reported unchanged, not reverted', () => {
    writeRequirements(
      tmpDir,
      `# Requirements

## Feature

- [ ] **PHASE5-01**: not complete yet

## Traceability

| Requirement | Phase | Status |
|-------------|-------|--------|
| PHASE5-01 | Phase 5 | Pending |
`,
    );

    const result = runGsdTools('requirements revert-phase PHASE5-01', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.deepStrictEqual(out.reverted, []);
    assert.deepStrictEqual(out.unchanged, ['PHASE5-01']);

    const content = readRequirements(tmpDir);
    assert.ok(content.includes('- [ ] **PHASE5-01**'), 'checkbox must stay unchecked (nothing to revert)');
    assert.ok(content.includes('| PHASE5-01 | Phase 5 | Pending |'), 'traceability status must stay Pending (nothing to revert)');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// new-milestone workflow verification gate (#1269)
// ─────────────────────────────────────────────────────────────────────────────

describe('new-milestone workflow verification gate', () => {
  test('new-milestone workflow has verification step before writing PROJECT.md', () => {
    const workflowPath = path.join(__dirname, '..', 'gsd-core', 'workflows', 'new-milestone.md');
    const content = fs.readFileSync(workflowPath, 'utf8');

    assert.ok(content.includes('Verify Milestone Understanding'));
    const verifyIdx = content.indexOf('Verify Milestone Understanding');
    const updateIdx = content.indexOf('## 4. Update PROJECT.md');
    assert.ok(verifyIdx > 0);
    assert.ok(updateIdx > 0);
    assert.ok(verifyIdx < updateIdx);
  });

  test('verification step uses AskUserQuestion with adjust loop', () => {
    const workflowPath = path.join(__dirname, '..', 'gsd-core', 'workflows', 'new-milestone.md');
    const content = fs.readFileSync(workflowPath, 'utf8');

    const section = content.slice(content.indexOf('## 3.5'), content.indexOf('## 4.'));
    assert.ok(section.includes('AskUserQuestion'));
    assert.ok(section.includes('Adjust'));
    assert.ok(section.includes('Looks good'));
    assert.ok(
      section.includes('Loop until') || section.includes('loop until') || section.includes('re-present'),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// milestone complete respects explicit version scope (#3043)
// ─────────────────────────────────────────────────────────────────────────────

describe('milestone complete explicit version scope (#3043)', () => {
  test('milestone.complete v3.6 uses v3.6 phases even when STATE milestone is v3.5', () => {
    const tmpDir = createTempProject('gsd-bug-3043-');
    try {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v3.5\n---\n');
      writeRoadmap(
        tmpDir,
        '# Roadmap\n\n## 🚧 v3.5 Paused\n### Phase 103: old\n### Phase 104: old2\n\n## 🚧 v3.6 Current\n### Phase 108: new\n',
      );
      fs.writeFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), '# Requirements\n');

      for (const [dir, liner] of [['103-old', 'old milestone A'], ['104-old', 'old milestone B'], ['108-new', 'new milestone']]) {
        const p = path.join(tmpDir, '.planning', 'phases', dir);
        fs.mkdirSync(p, { recursive: true });
        fs.writeFileSync(path.join(p, 'SUMMARY.md'), `one-liner: ${liner}\n\n## Summary\n${liner.split(' ')[0]}\n`);
      }

      const result = runGsdTools(['milestone', 'complete', 'v3.6', '--raw', '--confirm'], tmpDir);
      assert.equal(result.success, true, result.error || result.output);
      const payload = JSON.parse(result.output);
      assert.equal(payload.version, 'v3.6');
      assert.equal(payload.phases, 1, `expected 1 phase for v3.6, got ${payload.phases}`);
    } finally {
      cleanup(tmpDir);
    }
  });

  test('milestone.complete fails when explicit milestone version resolves no phases', () => {
    const tmpDir = createTempProject('gsd-bug-3043-empty-');
    try {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
      writeRoadmap(tmpDir, '# Roadmap\n\n## 🚧 v1.0\n### Phase 1: foundation\n');
      fs.writeFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), '# Requirements\n');
      fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });

      const result = runGsdTools(['milestone', 'complete', 'v9.9', '--raw', '--confirm'], tmpDir);
      assert.equal(result.success, false, 'expected command to fail when no phases match explicit version');
      assert.match(result.error || '', /no phases|phase/i);
    } finally {
      cleanup(tmpDir);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #1911: milestone complete --ws must archive to the workstream, not root
// ─────────────────────────────────────────────────────────────────────────────

describe('#1911 — milestone complete --ws archives to the workstream', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => cleanup(tmpDir));

  test('--ws archives roadmap/requirements into the workstream milestones dir, not root', () => {
    const wsBase = path.join(tmpDir, '.planning', 'workstreams', 'ws1');
    fs.mkdirSync(path.join(wsBase, 'phases', '01-foo'), { recursive: true });
    fs.writeFileSync(path.join(wsBase, 'STATE.md'), 'milestone: v2.0\nstatus: executing\n');
    fs.writeFileSync(
      path.join(wsBase, 'ROADMAP.md'),
      '# Roadmap\n## Milestones\n- v2.0 Test (Phases 1) — IN PROGRESS\n## Phases\n### Phase 1: Foo\n**Goal:** foo\n',
    );
    fs.writeFileSync(path.join(wsBase, 'REQUIREMENTS.md'), '# Requirements\n- [ ] REQ-01\n');
    fs.writeFileSync(path.join(wsBase, 'phases', '01-foo', '01-SUMMARY.md'), '---\none-liner: foo done\n---\n# Summary\n');
    // Root milestones dir pre-exists; it must NOT receive the workstream archive.
    fs.mkdirSync(path.join(tmpDir, '.planning', 'milestones'), { recursive: true });

    const result = runGsdTools('milestone complete v2.0 --ws ws1 --force --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    // Archive lands inside the workstream.
    assert.ok(
      fs.existsSync(path.join(wsBase, 'milestones', 'v2.0-ROADMAP.md')),
      'v2.0-ROADMAP.md should be archived into the workstream milestones dir',
    );
    assert.ok(
      fs.existsSync(path.join(wsBase, 'milestones', 'v2.0-REQUIREMENTS.md')),
      'v2.0-REQUIREMENTS.md should be archived into the workstream milestones dir',
    );
    // And NOT in root.
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'milestones', 'v2.0-ROADMAP.md')),
      'must not archive to root .planning/milestones/ in workstream mode',
    );
  });

  test('#1993 — --ws requirements archive header points at the workstream REQUIREMENTS.md, not root', () => {
    const wsBase = path.join(tmpDir, '.planning', 'workstreams', 'ws1');
    fs.mkdirSync(path.join(wsBase, 'phases', '01-foo'), { recursive: true });
    fs.writeFileSync(path.join(wsBase, 'STATE.md'), 'milestone: v2.0\nstatus: executing\n');
    fs.writeFileSync(
      path.join(wsBase, 'ROADMAP.md'),
      '# Roadmap\n## Milestones\n- v2.0 Test (Phases 1) — IN PROGRESS\n## Phases\n### Phase 1: Foo\n**Goal:** foo\n',
    );
    fs.writeFileSync(path.join(wsBase, 'REQUIREMENTS.md'), '# Requirements\n- [ ] REQ-01\n');
    fs.writeFileSync(path.join(wsBase, 'phases', '01-foo', '01-SUMMARY.md'), '---\none-liner: foo done\n---\n# Summary\n');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'milestones'), { recursive: true });

    const result = runGsdTools('milestone complete v2.0 --ws ws1 --force --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const archivedReq = fs.readFileSync(
      path.join(wsBase, 'milestones', 'v2.0-REQUIREMENTS.md'), 'utf-8',
    );
    // Header must point readers at the WORKSTREAM requirements file...
    assert.ok(
      archivedReq.includes('see `.planning/workstreams/ws1/REQUIREMENTS.md`'),
      `workstream archive header must reference the workstream path; got:\n${archivedReq.split(/\r?\n/).slice(0, 6).join('\n')}`,
    );
    // ...and must NOT point at the root path (the #1993 bug).
    assert.ok(
      !/\bsee\s+`\.planning\/REQUIREMENTS\.md`\b/.test(archivedReq),
      'workstream archive header must not hardcode the root REQUIREMENTS.md path',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #1871: milestone complete archives phase dirs by default
// ─────────────────────────────────────────────────────────────────────────────

describe('#1871 — milestone complete archives phase dirs by default', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => cleanup(tmpDir));

  function seedCompletableMilestone() {
    writeRoadmap(tmpDir, '# Roadmap v1.0 MVP\n\n### Phase 1: Foundation\n**Goal:** Setup\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'REQUIREMENTS.md'), '# Requirements\n- [ ] x\n');
    writeState(tmpDir);
    mkPhaseDir(tmpDir, '01-foundation', { oneLiner: 'Set up project infrastructure' });
  }

  test('archives phase dirs by default (no --archive-phases flag needed)', () => {
    seedCompletableMilestone();
    const result = runGsdTools('milestone complete v1.0 --name MVP --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.ok(out.archived.phases, 'phases should be archived by default');
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '01-foundation')),
      'phase dir should be archived under milestones/v1.0-phases/',
    );
  });

  test('--no-archive-phases opts out of default archiving', () => {
    seedCompletableMilestone();
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    const result = runGsdTools('milestone complete v1.0 --name MVP --no-archive-phases --confirm', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.ok(!out.archived.phases, 'phases should NOT be archived with --no-archive-phases');
    assert.ok(fs.existsSync(phaseDir), 'phase dir should remain in place with --no-archive-phases');
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-978-milestone-complete-force.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-978-milestone-complete-force (consolidation epic #1969 B2 #1971)", () => {
'use strict';

/**
 * Regression test for bug #978: `gsd-tools milestone complete --force` was a
 * dead flag.  The milestone source (src/milestone.cts) has a guard that checks
 * `options.force` and tells users to "Re-run with --force to override", but the
 * CLI dispatcher (gsd-core/bin/gsd-tools.cjs) never parsed `--force` and never
 * passed it into the options object.  So `options.force` was always `undefined`
 * and the guard could never be overridden regardless of what the user typed.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

/**
 * Build a fixture where the guard will fire:
 *  - STATE.md has `milestone: <version>` so the guard's version-match check is
 *    satisfied.
 *  - ROADMAP.md lists a `### Phase 2: Real Work` heading for that milestone, but
 *    there is NO on-disk phase directory for it.
 *
 * This guarantees "unstarted phase" detection without touching any real phases.
 * NOTE: the unstarted phase must be a REAL phase number — Phase 0 and Phase 999
 * are backlog/pre-milestone sentinels that are intentionally excluded from this
 * guard (#1580), so they would not fire it.
 */
function makeGuardFixture(tmpDir, version) {
  // STATE.md with frontmatter milestone field matching the version
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'STATE.md'),
    `---\nmilestone: ${version}\n---\n# State\n\n**Status:** In progress\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`,
  );

  // ROADMAP.md — the heading must include the version so getMilestonePhaseFilter
  // does not return missingExplicitVersion.  Phase 2 has no on-disk dir.
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'ROADMAP.md'),
    `# Roadmap ${version}\n\n### Phase 2: Real Work\n**Goal:** Not started\n`,
  );
}

describe('bug-978: milestone complete --force overrides unstarted-phase guard', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-bug-978-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('without --force the guard fires and emits the documented error message', () => {
    makeGuardFixture(tmpDir, 'v1.0');

    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--confirm'],
      tmpDir,
    );

    assert.strictEqual(result.success, false, 'command should fail without --force');
    assert.ok(
      result.error.includes('Re-run with --force to override'),
      `expected guard error message; got: ${result.error}`,
    );
  });

  test('with --force the guard is bypassed and the command succeeds', () => {
    makeGuardFixture(tmpDir, 'v1.0');

    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--force', '--confirm'],
      tmpDir,
    );

    assert.ok(
      result.success,
      `command should succeed with --force but failed: ${result.error}`,
    );

    const output = JSON.parse(result.output);
    assert.strictEqual(output.version, 'v1.0');
    // Milestone entry should have been created even though phase 2 has no dir
    assert.ok(
      fs.existsSync(path.join(tmpDir, '.planning', 'MILESTONES.md')),
      'MILESTONES.md should have been created',
    );
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
// bug #2946: milestone complete unstarted-phase guard fails open on STATE desync
// ────────────────────────────────────────────────────────────────────────
//
// The guard that refuses to archive a milestone while the ROADMAP still lists
// unstarted phases used to nest its entire ROADMAP scan inside
// `if (stateVersion && stateVersion === version)`. Any STATE.md `milestone:`
// value that did not exactly string-equal the version argument — a desynced
// value, or no `milestone:` field at all — skipped the scan with no warning,
// functionally equivalent to an implicit `--force`. The operation the guard
// fronts is a one-way door: ROADMAP.md and REQUIREMENTS.md are archived and
// phase directories are MOVED into `.planning/milestones/<version>-phases/`.
//
// The scan was already driven by the `version` argument through
// getMilestonePhaseFilter / extractCurrentMilestone; the STATE match was a
// redundant second gate that shadowed and broke it. After the fix the scan
// runs whenever `--force` is absent and the ROADMAP can be scoped for the
// version; a present-but-mismatched STATE.md `milestone:` field additionally
// emits a WARNING naming both values.

describe('bug #2946: unstarted-phase guard runs independent of STATE.md milestone field', () => {
  const { test, beforeEach, afterEach } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-bug-2946-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /**
   * Build a fixture where the guard MUST fire if it runs:
   *  - ROADMAP.md scopes for `version` (heading includes the version literal)
   *    and lists a `### Phase 2:` heading with no on-disk phase directory.
   *  - STATE.md `milestone:` field is shaped by `stateMode`:
   *      'sync'      → milestone: <version>
   *      'desync'    → milestone: <version>-closing
   *      'absent'    → no milestone: line in frontmatter
   *      'no-file'   → STATE.md not written at all
   * The unstarted phase is a REAL phase number (Phase 0 / 999 are sentinels
   * excluded by the scan, #1580, so they would not fire it).
   */
  function makeFixture(tmpDir, version, stateMode) {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap ${version}\n\n### Phase 2: Real Work\n**Goal:** Not started\n`,
    );
    if (stateMode === 'no-file') return;
    let frontmatter;
    if (stateMode === 'sync') frontmatter = `milestone: ${version}\n`;
    else if (stateMode === 'desync') frontmatter = `milestone: ${version}-closing\n`;
    else frontmatter = ''; // 'absent'
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `---\n${frontmatter}---\n# State\n\n**Status:** In progress\n**Last Activity:** 2025-01-01\n**Last Activity Description:** Working\n`,
    );
  }

  test('without --force the guard fires even when STATE.md milestone: desyncs from the requested version', () => {
    makeFixture(tmpDir, 'v1.0', 'desync');
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--dry-run'],
      tmpDir,
    );
    assert.strictEqual(result.success, false, 'guard must fire on STATE desync, not fail open');
    assert.ok(
      result.error.includes('Re-run with --force to override'),
      `expected guard error message; got: ${result.error}`,
    );
  });

  test('without --force the guard fires even when STATE.md has no milestone: field', () => {
    makeFixture(tmpDir, 'v1.0', 'absent');
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--dry-run'],
      tmpDir,
    );
    assert.strictEqual(result.success, false, 'guard must fire when milestone: field is absent');
    assert.ok(
      result.error.includes('Re-run with --force to override'),
      `expected guard error message; got: ${result.error}`,
    );
  });

  test('without --force the guard fires even when STATE.md does not exist', () => {
    makeFixture(tmpDir, 'v1.0', 'no-file');
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--dry-run'],
      tmpDir,
    );
    assert.strictEqual(result.success, false, 'guard must fire when STATE.md is missing entirely');
    assert.ok(
      result.error.includes('Re-run with --force to override'),
      `expected guard error message; got: ${result.error}`,
    );
  });

  test('with --force the guard is bypassed even when STATE.md milestone: desyncs', () => {
    makeFixture(tmpDir, 'v1.0', 'desync');
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--dry-run', '--force'],
      tmpDir,
    );
    assert.ok(
      result.success,
      `--force must override the guard on the desync path too; got: ${result.error}`,
    );
    const out = JSON.parse(result.output);
    assert.strictEqual(out.dry_run, true, 'preview should run past the guard with --force');
  });

  test('a STATE milestone mismatch emits a warning naming both versions', () => {
    makeFixture(tmpDir, 'v1.0', 'desync');
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--dry-run'],
      tmpDir,
    );
    // Guard fires (failure path) — the WARNING is written to stderr before
    // the `Error:` line, so it appears in result.error. Assert on the stable
    // operator-facing tokens (the WARNING marker and both version literals
    // the operator must see), not the surrounding prose — the prose is a
    // human formatter and may be reworded.
    assert.strictEqual(result.success, false);
    assert.ok(
      result.error.includes('WARNING:'),
      `expected a WARNING marker on stderr; got: ${result.error}`,
    );
    assert.ok(
      result.error.includes('v1.0-closing') && result.error.includes('v1.0'),
      `warning should name both the STATE value and the requested version; got: ${result.error}`,
    );
  });

  test('no WARNING is emitted when STATE.md milestone: field is absent (fresh project is not suspicious drift)', () => {
    // The scan still runs and fires (covered by the absent-field test above),
    // but a missing milestone: declaration is a normal fresh-project state,
    // not a mismatch — so no WARNING should accompany it.
    makeFixture(tmpDir, 'v1.0', 'absent');
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--dry-run'],
      tmpDir,
    );
    assert.strictEqual(result.success, false, 'guard must still fire on absent field');
    assert.ok(
      !result.error.includes('WARNING:'),
      `no WARNING expected for an absent milestone: field; got: ${result.error}`,
    );
  });

  // #5726: the mismatch check reads the STATE milestone through the one owner,
  // so a value that spells the requested version (quoted), a null/empty value and
  // a `milestone:` line in the body are not drift. The matching-version control
  // shows the guard fires identically with no WARNING.
  test('a genuinely different STATE version (v2.0) still emits the mismatch WARNING (positive control)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap v1.0\n\n### Phase 2: Real Work\n**Goal:** Not started\n',
    );
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\nstatus: active\n---\n# State\n');
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--dry-run'],
      tmpDir,
    );
    assert.ok(result.error.includes('WARNING:') && result.error.includes('v2.0'), result.error);
  });

  for (const [label, stateText] of [
    ['a matching unquoted version (control)', '---\nmilestone: v1.0\nstatus: active\n---\n# State\n'],
    ['a quoted matching version', '---\nmilestone: "v1.0"\nstatus: active\n---\n# State\n'],
    ['an explicit null', '---\nmilestone: null\nstatus: active\n---\n# State\n'],
    ['an empty quoted string', "---\nmilestone: ''\nstatus: active\n---\n# State\n"],
    ['no frontmatter key and a fenced body example', '---\nstatus: active\n---\n# State\n\n```\nmilestone: v9.9\n```\n'],
    ['a version spelled without the leading v', '---\nmilestone: 1.0\nstatus: active\n---\n# State\n'],
    ['a no-frontmatter line with a trailing comment', 'milestone: v1.0 # current\n# State\n'],
    ['a no-frontmatter double-quoted version (#5726)', 'milestone: "v1.0"\n# State\n'],
    ['a no-frontmatter single-quoted version (#5726)', "milestone: 'v1.0'\n# State\n"],
    ['a no-frontmatter empty quoted string reads as absent (#5726)', 'milestone: ""\n# State\n'],
    ['a no-frontmatter quoted version with a trailing comment (#5726)', 'milestone: "v1.0" # note\n# State\n'],
    ['a no-frontmatter quoted "null" reads as explicit null like the frontmatter path (#5726)', 'milestone: "null"\n# State\n'],
    ['a no-frontmatter tilde reads as explicit null (#5726)', 'milestone: ~\n# State\n'],
    ['a frontmatter quoted "null" reads as explicit null (FAILSAFE decodes it to null text) (#5726)', '---\nmilestone: "null"\nstatus: active\n---\n# State\n'],
  ]) {
    test(`no WARNING is emitted for ${label}`, () => {
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'ROADMAP.md'),
        '# Roadmap v1.0\n\n### Phase 2: Real Work\n**Goal:** Not started\n',
      );
      fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), stateText);
      const result = runGsdTools(
        ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--dry-run'],
        tmpDir,
      );
      assert.strictEqual(result.success, false, 'guard must still fire');
      assert.ok(
        !result.error.includes('WARNING:'),
        `no WARNING expected for ${label}; got: ${result.error}`,
      );
    });
  }

  // #5726: a `#` inside quotes is literal content, and YAML escapes decode the
  // way the frontmatter parser decodes them. Each names a version that is not v1.0.
  for (const [label, stateText, named] of [
    ['a no-frontmatter quoted version containing a hash', 'milestone: "v1.0 # x"\n# State\n', 'v1.0 # x'],
    ['a no-frontmatter single-quoted version with a doubled quote', "milestone: 'it''s v1'\n# State\n", "it's v1"],
    ['a no-frontmatter double-quoted version with an escaped quote', 'milestone: "a\\"b"\n# State\n', 'a"b'],
  ]) {
    test(`the mismatch WARNING names the decoded value for ${label} (#5726)`, () => {
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'ROADMAP.md'),
        '# Roadmap v1.0\n\n### Phase 2: Real Work\n**Goal:** Not started\n',
      );
      fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), stateText);
      const result = runGsdTools(
        ['milestone', 'complete', 'v1.0', '--name', 'Regression Test', '--dry-run'],
        tmpDir,
      );
      assert.ok(
        result.error.includes('WARNING:') && result.error.includes(named),
        `expected a WARNING naming ${named}; got: ${result.error}`,
      );
    });
  }

  // #5726: the raw (no-frontmatter) line and the frontmatter field decode through
  // the same YAML loader, so any milestone string rendered as a double-quoted,
  // single-quoted or plain scalar reads identically on both paths.
  test('a milestone scalar reads the same from raw STATE.md and from frontmatter (#5726)', () => {
    const fc = require('fast-check');
    const { extractCurrentMilestoneScoped } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
    const roadmap = '# Roadmap\n\n## v1.0 Shipped\n\n### Phase 1: A\n**Goal:** x\n\n## v2.0 Next\n\n### Phase 2: B\n**Goal:** y\n';
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    const quotedChars = ['a', 'Z', '0', '1', '.', '-', 'v', ' ', '#', "'", '"', '\\', ':', '~'];
    const plainChars = ['a', 'Z', '0', '1', '.', '-', 'v', '_'];
    const spellings = {
      double: (s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
      single: (s) => `'${s.replace(/'/g, "''")}'`,
      plain: (s) => s,
    };
    const read = (stateText) => {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), stateText);
      return JSON.stringify(extractCurrentMilestoneScoped(roadmap, resolveProjectContext(tmpDir)));
    };
    fc.assert(
      fc.property(
        fc.constantFrom('double', 'single', 'plain'),
        fc.array(fc.constantFrom(...quotedChars), { maxLength: 12 }).map((a) => a.join('')),
        fc.array(fc.constantFrom(...plainChars), { minLength: 1, maxLength: 8 }).map((a) => a.join('')),
        (kind, quotedValue, plainValue) => {
          const value = kind === 'plain' ? plainValue : quotedValue;
          const rendered = spellings[kind](value);
          return read(`milestone: ${rendered}\n# State\n`)
            === read(`---\nmilestone: ${rendered}\nstatus: active\n---\n# State\n`);
        },
      ),
      { numRuns: 100 },
    );
  });

  test('guard is a no-op when the scoped ROADMAP has no Phase headings (fresh project)', () => {
    // STATE in sync, ROADMAP scopes for v1.0 but lists NO phase headings →
    // scan yields zero unstarted phases, guard must not fire.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n\nThis milestone has no phases yet.\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `---\nmilestone: v1.0\n---\n# State\n\n**Status:** In progress\n`,
    );
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Fresh', '--dry-run'],
      tmpDir,
    );
    assert.ok(
      result.success,
      `guard must be a no-op when the scoped slice has no phase headings; got: ${result.error}`,
    );
  });

  test('Phase 0 and Phase 999 sentinels do not fire the unstarted-phase guard', () => {
    // STATE absent (the strictest case for the new guard). ROADMAP has only
    // sentinel phases with no directories — they must be skipped (#1580).
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n\n### Phase 0: Pre-milestone\n**Goal:** Setup\n\n### Phase 999: Backlog\n**Goal:** Later\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `---\n---\n# State\n\n**Status:** In progress\n`,
    );
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Sentinel', '--dry-run'],
      tmpDir,
    );
    assert.ok(
      result.success,
      `Phase 0 / 999 sentinels must not fire the guard; got: ${result.error}`,
    );
  });

  // ──────────────────────────────────────────────────────────────────────
  // #2946 × #2528: the guard now runs unconditionally, so whether it fires
  // rides entirely on the directory-resolution owner. `05-80-20-cleanup` is
  // a digit-leading slug (phase 05, slug "80-20-cleanup") — the exact shape
  // #2528 is about. Both directions must hold, and each fails a different
  // way: a phase whose directory does resolve must not be reported unstarted
  // (fail-closed: the guard blocks a legitimate one-way-door operation), and
  // a phase whose only lookalike on disk belongs to another phase must still
  // be reported (fail-open: the guard waves through an unstarted phase).
  // STATE.md carries no `milestone:` field in both fixtures, so the #2946
  // path — scan runs without a STATE match — is the one under test.
  // ──────────────────────────────────────────────────────────────────────

  function makeDigitLeadingFixture(tmpDir, roadmapPhase, dirName) {
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', dirName), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0\n\n### Phase ${roadmapPhase}: Digit Leading\n**Goal:** g\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      `---\n---\n# State\n\n**Status:** In progress\n`,
    );
  }

  test('guard does not fire for a started phase whose directory is digit-leading (#2528)', () => {
    makeDigitLeadingFixture(tmpDir, '5', '05-80-20-cleanup');
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Digit Leading', '--dry-run'],
      tmpDir,
    );
    assert.ok(
      result.success,
      `Phase 5 has a directory on disk (05-80-20-cleanup) — the guard must not call it unstarted; got: ${result.error}`,
    );
  });

  test('guard still fires for an unstarted phase whose only lookalike on disk is digit-leading (#2528)', () => {
    // Phase 80 is genuinely unstarted: `05-80-20-cleanup` is phase 05, and the
    // 80 inside it is slug text. Resolving it to Phase 80 would disarm the
    // guard on a one-way-door operation.
    makeDigitLeadingFixture(tmpDir, '80', '05-80-20-cleanup');
    const result = runGsdTools(
      ['milestone', 'complete', 'v1.0', '--name', 'Digit Leading', '--dry-run'],
      tmpDir,
    );
    assert.strictEqual(result.success, false, 'guard must fire — Phase 80 has no directory');
    assert.ok(
      result.error.includes('Phase 80') && result.error.includes('Re-run with --force to override'),
      `expected the guard to name Phase 80; got: ${result.error}`,
    );
  });
});

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2660-one-liner-extraction.test.cjs — consolidation epic #1969 (B3 #1972)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2660-one-liner-extraction (consolidation epic #1969 B3 #1972)", () => {
/**
 * Bug #2660: `gsd-tools milestone complete <version>` writes MILESTONES.md
 * bullets that read "- One-liner:" (the literal label) instead of the prose
 * after the label.
 *
 * Root cause: extractOneLinerFromBody() matches the first **...** span. In
 * `**One-liner:** prose`, the first span contains only `One-liner:` so the
 * function returns the label instead of the prose after it.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const { extractOneLinerFromBody } = require(
  path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'core-utils.cjs')
);

describe('bug #2660: extractOneLinerFromBody', () => {
  test('a) body-style **One-liner:** label returns prose after the label', () => {
    const content =
      '# Phase 2 Plan 01: Foundation Summary\n\n**One-liner:** Real prose here.\n';
    assert.strictEqual(extractOneLinerFromBody(content), 'Real prose here.');
  });

  test('b) frontmatter-only one-liner returns null (caller handles frontmatter)', () => {
    const content =
      '---\none-liner: Set up project\n---\n\n# Phase 1: Foundation Summary\n\nBody prose with no bold line.\n';
    assert.strictEqual(extractOneLinerFromBody(content), null);
  });

  test('c) no one-liner at all returns null', () => {
    const content =
      '# Phase 1: Foundation Summary\n\nJust some narrative, no bold line.\n';
    assert.strictEqual(extractOneLinerFromBody(content), null);
  });

  test('d) bold spans inside the prose are preserved', () => {
    const content =
      '# Phase 1: Foundation Summary\n\n**One-liner:** This is **important** stuff.\n';
    assert.strictEqual(
      extractOneLinerFromBody(content),
      'This is **important** stuff.'
    );
  });

  test('e) empty prose after label returns null (no bogus bullet)', () => {
    const empty =
      '# Phase 1: Foundation Summary\n\n**One-liner:**\n\nRest of body.\n';
    const whitespace =
      '# Phase 1: Foundation Summary\n\n**One-liner:**   \n\nRest of body.\n';
    assert.strictEqual(extractOneLinerFromBody(empty), null);
    assert.strictEqual(extractOneLinerFromBody(whitespace), null);
  });

  test('f) legacy bare **prose** format still works (no label, no colon)', () => {
    // Preserve pre-existing behavior: SUMMARY files historically used
    // `**bold prose**` with no label. See tests/commands.test.cjs:366 and
    // tests/milestone.test.cjs:451 — both assert this form.
    const content =
      '---\nphase: "01"\n---\n\n# Phase 1: Foundation Summary\n\n**JWT auth with refresh rotation using jose library**\n\n## Performance\n';
    assert.strictEqual(
      extractOneLinerFromBody(content),
      'JWT auth with refresh rotation using jose library'
    );
  });

  test('g) other **Label:** prefixes (e.g. Summary:) also capture prose after label', () => {
    const content =
      '# Phase 1: Foundation Summary\n\n**Summary:** Built the thing.\n';
    assert.strictEqual(extractOneLinerFromBody(content), 'Built the thing.');
  });

  test('h) CRLF line endings (Windows) are handled', () => {
    const content =
      '---\r\nphase: "01"\r\n---\r\n\r\n# Phase 1: Foundation Summary\r\n\r\n**One-liner:** Windows-authored prose.\r\n';
    assert.strictEqual(
      extractOneLinerFromBody(content),
      'Windows-authored prose.'
    );
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
describe('#3170: extractOneLinerFromBody anchors to a summary-shaped heading', () => {
  // Self-contained require (the #2660 block's require is fold-scoped).
  const path = require('path');
  const { extractOneLinerFromBody } = require(
    path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'core-utils.cjs')
  );

  test('row 1 — an incidental first heading does not contribute its bold run; the Summary heading does', () => {
    const content = [
      '# Rules',
      '',
      '**Rule 1 - Bug** Task 2 spawned a real agent CLI process on first attempt.',
      '',
      '## Summary',
      '',
      '**Shipped unattended dogfooding resume.** Real deliverable description.',
      '',
    ].join('\n');
    assert.strictEqual(
      extractOneLinerFromBody(content),
      'Shipped unattended dogfooding resume.',
      `must anchor to the Summary heading, not the incidental # Rules one`
    );
  });

  test('row 2 — no summary-shaped heading at all returns null (not the wrong text)', () => {
    const content = [
      '# Deviation Notes',
      '',
      '**NeutralPath** is the production fix.',
      '',
      '## Follow-ups',
      '',
      '**The production fix is one expression.** Not a deliverable summary.',
      '',
    ].join('\n');
    assert.strictEqual(
      extractOneLinerFromBody(content),
      null,
      `no Summary/Overview/Accomplishments heading → null, not incidental bold text`
    );
  });

  test('row 3 — an Overview heading is recognized', () => {
    const content = '# Overview\n\n**Shipped the thing.** Details follow.\n';
    assert.strictEqual(extractOneLinerFromBody(content), 'Shipped the thing.');
  });

  test('row 4 — #2660 form (heading contains "Summary") is unchanged', () => {
    const content = '# Phase 1: Foundation Summary\n\n**One-liner:** Real prose here.\n';
    assert.strictEqual(extractOneLinerFromBody(content), 'Real prose here.');
  });
});

// Folded from tests/enh-72-business-context.test.cjs — consolidation epic #1969 (B8 #1977)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:enh-72-business-context (consolidation epic #1969 B8 #1977)", () => {
// allow-test-rule: source-text-is-the-product (see #72)
// The PROJECT.md template + complete-milestone workflow .md ARE the product surface
// the runtime loads; asserting on their text tests the deployed contract directly.
/**
 * Enhancement #72 — optional Business Context section in the PROJECT.md template.
 *
 * Contract tests over the product-text surfaces (template + milestone workflow .md):
 * the template offers a Business Context section that is explicitly OPTIONAL, capped
 * at the four approved one-line fields, and the milestone evolution review treats it
 * as conditional so non-business projects that deleted it are never forced to review it.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const TEMPLATE = path.join(__dirname, '..', 'gsd-core', 'templates', 'project.md');
const COMPLETE_MILESTONE = path.join(__dirname, '..', 'gsd-core', 'workflows', 'complete-milestone.md');

function parseTemplateContract(content) {
  const lines = content.split(/\r?\n/);
  const lower = content.toLowerCase();
  // The Business Context block lives between its heading and the next "## " heading.
  const startIdx = lines.findIndex(l => l.trim() === '## Business Context');
  let sectionBody = '';
  if (startIdx !== -1) {
    const rest = lines.slice(startIdx + 1);
    const endOffset = rest.findIndex(l => l.startsWith('## '));
    sectionBody = (endOffset === -1 ? rest : rest.slice(0, endOffset)).join('\n');
  }
  const fieldOf = (label) => new RegExp(`^- \\*\\*${label}\\*\\*:`, 'm').test(sectionBody);
  return {
    hasSection: startIdx !== -1,
    // Optional-by-default: an HTML comment tells non-business projects to delete it.
    hasOptionalMarker: /<!--\s*OPTIONAL/i.test(sectionBody) && /delete this section/i.test(sectionBody),
    fields: {
      customer: fieldOf('Customer'),
      revenueModel: fieldOf('Revenue model'),
      successMetric: fieldOf('Success metric'),
      strategyNotes: fieldOf('Strategy notes'),
    },
    fieldCount: (sectionBody.match(/^- \*\*/gm) || []).length,
    // Positioned between Core Value and Requirements.
    orderedBetweenCoreValueAndRequirements:
      lower.indexOf('## core value') < lower.indexOf('## business context') &&
      lower.indexOf('## business context') < lower.indexOf('## requirements'),
    hasGuidelinesEntry: /\*\*Business Context:\*\*/.test(content),
  };
}

function parseMilestoneContract(content) {
  const lower = content.toLowerCase();
  const lines = content.split(/\r?\n/);
  const reviewLine = lines.find(l =>
    l.toLowerCase().includes('business context') &&
    (l.toLowerCase().includes('if present') || l.toLowerCase().includes('only if')),
  );
  return {
    mentionsBusinessContext: lower.includes('business context'),
    hasConditionalReview: Boolean(reviewLine),
  };
}

describe('enhancement #72 — Business Context template section', () => {
  const tpl = parseTemplateContract(fs.readFileSync(TEMPLATE, 'utf-8'));

  test('template includes a Business Context section', () => {
    assert.ok(tpl.hasSection, 'template must contain a "## Business Context" section');
  });

  test('section is marked OPTIONAL with delete-for-non-business guidance', () => {
    assert.ok(tpl.hasOptionalMarker, 'section must carry an OPTIONAL HTML comment telling non-business projects to delete it');
  });

  test('section carries exactly the four approved one-line fields', () => {
    assert.ok(tpl.fields.customer, 'missing **Customer** field');
    assert.ok(tpl.fields.revenueModel, 'missing **Revenue model** field');
    assert.ok(tpl.fields.successMetric, 'missing **Success metric** field');
    assert.ok(tpl.fields.strategyNotes, 'missing **Strategy notes** field');
    assert.strictEqual(tpl.fieldCount, 4, 'section is capped at four fields (constraint reference, not a business plan)');
  });

  test('section is positioned between Core Value and Requirements', () => {
    assert.ok(tpl.orderedBetweenCoreValueAndRequirements, 'Business Context must sit between Core Value and Requirements');
  });

  test('guidelines document the Business Context section', () => {
    assert.ok(tpl.hasGuidelinesEntry, 'guidelines block must include a **Business Context:** entry');
  });

  test('milestone evolution reviews Business Context only when present', () => {
    // The review lives in complete-milestone/steps/project-md-evolution-review.md (#5195), so read the workflow with its steps.
    const { readWorkflowCombined } = require('./helpers.cjs');
    const ms = parseMilestoneContract(readWorkflowCombined(COMPLETE_MILESTONE));
    assert.ok(ms.mentionsBusinessContext, 'complete-milestone must mention Business Context in its review');
    assert.ok(ms.hasConditionalReview, 'the Business Context milestone review must be conditional on the section being present');
  });
});
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// #3726: milestone complete requires --confirm before mutating
// ─────────────────────────────────────────────────────────────────────────────

describe('#3726: milestone complete refuses to mutate without --confirm', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  function seedMutableMilestone() {
    writeRoadmap(tmpDir, `# Roadmap v1.0 MVP\n\n### Phase 1: Foundation\n**Goal:** Setup\n`);
    writeState(tmpDir);
    mkPhaseDir(tmpDir, '01-foundation', { plan: true, oneLiner: 'Set up foundation' });
  }

  // Full recursive content snapshot of .planning/ — "mutates nothing" is
  // asserted as byte-identity of the whole tree, not spot checks.
  function snapshotPlanning() {
    const root = path.join(tmpDir, '.planning');
    const out = {};
    (function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) { out[path.relative(root, p) + '/'] = '<dir>'; walk(p); }
        else out[path.relative(root, p)] = fs.readFileSync(p, 'utf-8');
      }
    })(root);
    return out;
  }

  // #3726 AC 1 + AC 5: the canonical form and the `query` meta-prefix form
  // resolve to the same implementation, so one test exercises the gate
  // through both. The query form is the one the original incident used —
  // `query milestone.complete <v>` read as a query and archived the
  // milestone.
  test('bare invocation refuses, names --confirm, and mutates nothing (canonical + query forms)', () => {
    seedMutableMilestone();
    const before = snapshotPlanning();
    for (const argv of [
      ['milestone', 'complete', 'v1.0', '--name', 'MVP'],
      ['query', 'milestone.complete', 'v1.0', '--name', 'MVP'],
    ]) {
      const result = runGsdTools(argv, tmpDir);
      assert.strictEqual(result.success, false, `${argv.join(' ')} must refuse without --confirm`);
      assert.match(result.error || '', /--confirm/, 'refusal must name the flag that proceeds');
      assert.match(result.error || '', /irreversible/i, 'refusal must say why it refused');
      assert.deepStrictEqual(snapshotPlanning(), before, `${argv.join(' ')} must leave .planning/ untouched`);
    }
  });

  // #3726 AC 4 boundary: --force keeps its narrow meaning (bypass the
  // TRUNCATED-scope / unstarted-phase guards) and does NOT double as the
  // mutation opt-in.
  test('--force alone does not satisfy the confirmation gate', () => {
    seedMutableMilestone();
    const before = snapshotPlanning();
    const result = runGsdTools(['milestone', 'complete', 'v1.0', '--force'], tmpDir);
    assert.strictEqual(result.success, false, '--force without --confirm must still refuse');
    assert.match(result.error || '', /--confirm/);
    assert.deepStrictEqual(snapshotPlanning(), before, '--force refusal must leave .planning/ untouched');
  });

  // #3726 boundary triple, third arm (review Minor 1): present-but-falsy.
  // The gate is an exact-token match (`args.includes('--confirm')`), so
  // `--confirm=false` / `--confirm=0` are not the token and refuse,
  // fail-closed. Pinned so a future `=`-aware or prefix-matching arg parser
  // cannot silently turn `--confirm=false` into a confirmed run of an
  // irreversible command with no test going red.
  test('--confirm=false / --confirm=0 do not satisfy the confirmation gate (canonical + query forms)', () => {
    seedMutableMilestone();
    const before = snapshotPlanning();
    for (const argv of [
      ['milestone', 'complete', 'v1.0', '--confirm=false'],
      ['milestone', 'complete', 'v1.0', '--confirm=0'],
      ['query', 'milestone.complete', 'v1.0', '--confirm=false'],
      ['query', 'milestone.complete', 'v1.0', '--confirm=0'],
    ]) {
      const result = runGsdTools(argv, tmpDir);
      assert.strictEqual(result.success, false, `${argv.join(' ')} must refuse — the exact token is absent`);
      assert.match(result.error || '', /--confirm/, 'refusal must name the flag that proceeds');
      assert.deepStrictEqual(snapshotPlanning(), before, `${argv.join(' ')} must leave .planning/ untouched`);
    }
  });

  // #3726 AC 3: the preview needs no confirmation and still mutates nothing.
  test('--dry-run previews without --confirm and mutates nothing', () => {
    seedMutableMilestone();
    const before = snapshotPlanning();
    const result = runGsdTools(['milestone', 'complete', 'v1.0', '--dry-run', '--raw'], tmpDir);
    assert.ok(result.success, `dry-run failed: ${result.error}`);
    const preview = JSON.parse(result.output);
    assert.strictEqual(preview.dry_run, true);
    assert.deepStrictEqual(snapshotPlanning(), before, 'dry-run must leave .planning/ untouched');
  });

  // #3726 AC 2: --confirm is the explicit opt-in and the archive then runs
  // exactly as before the gate existed.
  test('--confirm proceeds through the archive (query form)', () => {
    seedMutableMilestone();
    const result = runGsdTools(['query', 'milestone.complete', 'v1.0', '--name', 'MVP', '--confirm'], tmpDir);
    assert.ok(result.success, `--confirm run failed: ${result.error}`);
    assert.ok(fs.existsSync(path.join(tmpDir, '.planning', 'milestones', 'v1.0-ROADMAP.md')), 'ROADMAP archived');
    assert.ok(!fs.existsSync(path.join(tmpDir, '.planning', 'phases', '01-foundation')), 'phase dir moved');
  });

  // #3726 (PR #3774 review, Nit 1): the documented arg-discovery path is
  // "invoke the command without args and the error lists what is required"
  // (gsd-tools.cjs top-level usage). The version-required refusal is that
  // error for `milestone complete`, so it must name --confirm too — otherwise
  // discovering the flag takes a second round trip through the gate.
  test('the version-required refusal names --confirm (arg-discovery path)', () => {
    seedMutableMilestone();
    const before = snapshotPlanning();
    const result = runGsdTools(['milestone', 'complete'], tmpDir);
    assert.strictEqual(result.success, false, 'bare `milestone complete` must refuse');
    assert.match(result.error || '', /version required/, 'refusal must still name the missing version');
    assert.match(result.error || '', /--confirm/, 'refusal must name --confirm so one invocation lists everything required');
    assert.deepStrictEqual(snapshotPlanning(), before, 'a version-less invocation must leave .planning/ untouched');
  });
});

// ────────────────────────────────────────────────────────────────────────
// #3726 docs pin (PR #3774 review, Minor 1). The changeset is `type: Fixed`,
// which the docs-required lint exempts, so nothing in CI would notice a later
// edit that reinstated the bare-`--force` override prose or dropped
// `--confirm` from the synopsis — doc completeness for this command would
// otherwise rest on review attention alone. This block is that gate. It is
// registered in scripts/docs-guard-registry.cjs so it runs on the PR that
// changes these docs, not only after merge.
// ────────────────────────────────────────────────────────────────────────
describe('#3726 milestone complete docs pin', () => {
  const REPO_ROOT = path.join(__dirname, '..');
  const readDoc = (...segs) => fs.readFileSync(path.join(REPO_ROOT, 'docs', ...segs), 'utf-8');
  const SYNOPSIS = 'node gsd-tools.cjs milestone complete <version> (--confirm | --dry-run)';
  const MIRRORS = [['CLI-TOOLS.md'], ['ja-JP', 'CLI-TOOLS.md'], ['ko-KR', 'CLI-TOOLS.md'], ['pt-BR', 'CLI-TOOLS.md'], ['zh-CN', 'CLI-TOOLS.md']];

  test('the synopsis renders --confirm and --dry-run as alternatives in CLI-TOOLS.md and every localized mirror', () => {
    for (const rel of MIRRORS) {
      const synopsis = readDoc(...rel).split('\n').filter((l) => l.includes('milestone complete <version>'));
      assert.strictEqual(synopsis.length, 1, `docs/${rel.join('/')}: expected exactly one synopsis line`);
      assert.ok(synopsis[0].startsWith(SYNOPSIS), `docs/${rel.join('/')}: synopsis must begin "${SYNOPSIS}", got: ${synopsis[0]}`);
    }
  });

  test('the flag table documents --confirm as required to mutate and not implied by --force', () => {
    const row = readDoc('CLI-TOOLS.md').split('\n').find((l) => l.startsWith('| `--confirm` |'));
    assert.ok(row, 'docs/CLI-TOOLS.md: `--confirm` flag row missing');
    assert.ok(row.includes('Required to mutate'), '`--confirm` row must say it is required to mutate');
    assert.ok(row.includes('Not implied by `--force`'), '`--confirm` row must say --force does not imply it');
  });

  // The milestone-complete sections of each doc, bounded by heading — a
  // renamed heading fails loudly here instead of silently emptying the sweep.
  function section(text, doc, startRe, endRe) {
    const lines = text.split('\n');
    const from = lines.findIndex((l) => startRe.test(l));
    assert.ok(from >= 0, `docs/${doc}: section heading ${startRe} not found`);
    let to = lines.findIndex((l, i) => i > from && endRe.test(l));
    if (to < 0) to = lines.length;
    return lines.slice(from, to).map((line, i) => ({ line, n: from + i + 1 }));
  }
  const SECTIONS = () => {
    const cli = readDoc('CLI-TOOLS.md');
    return [
      { doc: 'CLI-TOOLS.md', rows: section(cli, 'CLI-TOOLS.md', /^### `milestone complete` refuses an untrustworthy window/, /^## /) },
      { doc: 'CLI-TOOLS.md', rows: section(cli, 'CLI-TOOLS.md', /^## Milestone Commands/, /^## /) },
      { doc: 'COMMANDS.md', rows: section(readDoc('COMMANDS.md'), 'COMMANDS.md', /^### `\/gsd-complete-milestone`/, /^### /) },
    ];
  };

  // Prose is soft-wrapped, so a line is the wrong unit: `Pass \`--force --confirm\`
  // to override … (\`--force\` alone does not imply it)` spans two lines in
  // docs/CLI-TOOLS.md, and the second reads bare on its own. A table row is a
  // paragraph on its own; every paragraph is joined and split at sentence
  // boundaries. The unit reported is the paragraph's first line.
  function units(rows) {
    const out = [];
    let para = [];
    const flush = () => {
      if (para.length === 0) return;
      const n = para[0].n;
      const text = para.map(({ line }) => line.trim()).join(' ');
      // Clause-level: a semicolon-spliced instruction ("…to override; or pass
      // `--force` alone…") must not coalesce with the compliant clause before it.
      for (const sentence of text.split(/(?<=[.!?;])\s+/)) out.push({ n, unit: sentence });
      para = [];
    };
    for (const row of rows) {
      const line = row.line.trim();
      if (line === '') { flush(); continue; }
      // A table row is its own paragraph, but it is still sentence-split: a
      // bare instruction appended inside the `--confirm` cell must not hide
      // behind that cell's own `--confirm` token (reviewer-found escape).
      if (line.startsWith('|')) { flush(); para.push({ line, n: row.n }); flush(); continue; }
      para.push(row);
    }
    flush();
    return out;
  }

  // Every --force unit that legitimately carries no --confirm, pinned EXACTLY —
  // the identity-ratchet shape scripts/lib/allowlist-ratchet.cjs uses for the
  // repo's lints. Classifying prose intent by regex is a snapshot of the shapes
  // seen so far (the first version of this pin was one, and a reviewer refuted
  // it with "re-run with `--force`"); pinning the benign set instead means a
  // new --force sentence or clause without --confirm fails, whatever its
  // wording, and an edit to a benign one fails loudly until the list is
  // updated by hand. Named residual: a bare instruction spliced into the SAME
  // clause as a compliant one ("…to override, or just `--force` if you like")
  // coalesces with it and passes here; the test below pins the four known
  // instructions by guard name (a substring match on each instruction's own
  // `--force --confirm` text), so those cannot lose the pairing unnoticed.
  const BENIGN_BARE_FORCE_UNITS = [
    '| `--force` | Override the unstarted-phase guard (see below).',
    'Not implied by `--force`, which only overrides the guards below.',
    '`--force` alone does not imply it).',
    "The guard runs whenever `--force` is absent, independent of `STATE.md`'s `milestone:` field — if that field is present but does not match `<version>`, a WARNING naming both values is emitted to stderr and the scan still runs (#2946).",
  ];

  test('inside the milestone complete sections, every --force unit without --confirm is a pinned benign one', () => {
    const bare = [];
    for (const { doc, rows } of SECTIONS()) {
      for (const { n, unit } of units(rows)) {
        if (unit.includes('--force') && !unit.includes('--confirm')) bare.push({ doc, n, unit });
      }
    }
    const unexpected = bare.filter(({ unit }) => !BENIGN_BARE_FORCE_UNITS.includes(unit));
    assert.deepStrictEqual(unexpected.map(({ doc, n, unit }) => `docs/${doc}:${n} ${unit.slice(0, 100)}`), [],
      'a --force sentence without --confirm that is not in BENIGN_BARE_FORCE_UNITS — --force alone refuses since #3726; an override instruction must say --force --confirm, and a genuinely benign new sentence is added to the pinned list by hand');
    const missing = BENIGN_BARE_FORCE_UNITS.filter((u) => !bare.some(({ unit }) => unit === u));
    assert.deepStrictEqual(missing, [], 'a pinned benign unit no longer appears verbatim — update BENIGN_BARE_FORCE_UNITS to the edited text (or drop it) so the pin stays exact');
  });

  test('both guard-override instructions in each doc read --force --confirm', () => {
    // Pinned by guard, not by count: a lost instruction cannot be masked by an
    // unrelated new match. CLI-TOOLS.md carries one guard per section; the
    // COMMANDS.md section carries both as blockquotes.
    const has = (rows, re) => rows.some(({ line }) => re.test(line));
    const [truncated, unstarted, commands] = SECTIONS();
    assert.ok(has(truncated.rows, /Pass `--force --confirm` to override/), 'docs/CLI-TOOLS.md truncated-window guard: override instruction missing or not --force --confirm');
    assert.ok(has(unstarted.rows, /Pass `--force --confirm` to override/), 'docs/CLI-TOOLS.md unstarted-phase guard: override instruction missing or not --force --confirm');
    assert.ok(has(commands.rows, /\*\*Truncated-window guard\.\*\*.*milestone complete <version> --force --confirm/), 'docs/COMMANDS.md truncated-window guard: override instruction missing or not --force --confirm');
    assert.ok(has(commands.rows, /\*\*Unstarted-phase guard\.\*\*.*milestone complete <version> --force --confirm/), 'docs/COMMANDS.md unstarted-phase guard: override instruction missing or not --force --confirm');
  });
});

// #5038: explicit `milestone: null` is "no milestone asserted" — no unbound warning, and
// the progress-counter withhold under a sectioned ROADMAP stays intact. Cases drive the
// real CLI; fixtures are original to this test (#2371).

describe('#5038 explicit `milestone: null` — no false warning, counters withheld under sectioning', () => {
  // A sectioned ROADMAP — two milestone headings, each owning its own phases.
  // v0.5 is not asserted by any STATE.md fixture below, so it plays no role
  // except making the document genuinely sectioned.
  const SECTIONED_ROADMAP = [
    '# Widget Factory Roadmap',
    '',
    '## v0.4 — Conveyor',
    '### Phase 1: Belt Alignment',
    '### Phase 2: Motor Calibration',
    '',
    '## v0.5 — Packaging',
    '### Phase 3: Box Folding',
    '### Phase 4: Label Printing',
    '',
  ].join('\n');

  // A flat ROADMAP — Phase headings only, no milestone sectioning at all.
  const FLAT_ROADMAP = [
    '# Widget Factory Roadmap',
    '',
    '### Phase 1: Belt Alignment',
    '### Phase 2: Motor Calibration',
    '### Phase 3: Box Folding',
    '',
  ].join('\n');

  // Sentinel stored counters for the WITHHOLD cases (1 and 3) — deliberately
  // not equal to any value a whole-document count, a section count, or an
  // on-disk phase-dir count for the sectioned fixture could produce, so a
  // substituted value is unambiguous.
  const STORED_TOTAL_PHASES = 41;
  const STORED_COMPLETED_PHASES = 9;
  const STORED_TOTAL_PLANS = 17;
  const STORED_COMPLETED_PLANS = 5;

  // Stored counters for the NOT-withheld cases (2 and 4) — deliberately at or
  // below whatever the fresh scan will derive, so the pre-existing "preserve
  // existing progress" ratchet (state-document.cts shouldPreserveExistingProgress,
  // #3242 Bug A — ratchets completed_phases/completed_plans upward and is
  // unrelated to this issue) cannot mask whether the withhold fired.
  const LOW_STORED_TOTAL_PHASES = 1;
  const LOW_STORED_COMPLETED_PHASES = 0;
  const LOW_STORED_TOTAL_PLANS = 0;
  const LOW_STORED_COMPLETED_PLANS = 0;

  /**
   * `milestoneLine` is inserted verbatim as the frontmatter's `milestone:`
   * value line, or omitted entirely when `null` (the baseline-sanity case).
   * `stored` supplies the four progress counters to seed into frontmatter.
   */
  function writeStateMdWithMilestone(tmpDir, { milestoneLine, stored }) {
    const lines = [
      '---',
      'gsd_state_version: 1.0',
      ...(milestoneLine !== null ? [`milestone: ${milestoneLine}`] : []),
      'current_phase: "01"',
      'status: executing',
      'progress:',
      `  total_phases: ${stored.totalPhases}`,
      `  completed_phases: ${stored.completedPhases}`,
      `  total_plans: ${stored.totalPlans}`,
      `  completed_plans: ${stored.completedPlans}`,
      '  percent: 22',
      '---',
      '',
      '# GSD State',
      '',
      '## Current Position',
      '',
      '**Current Phase:** 01',
      '**Status:** Executing',
      '',
    ];
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), lines.join('\n'));
  }

  /** Same call, but over the process seam directly so stderr is observable —
   * `runGsdTools` discards stderr on a successful (exit 0) run. */
  function stateJsonRawWithStderr(tmpDir) {
    const rec = runNode(
      [TOOLS_PATH, 'state', 'json', '--raw'],
      { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE } },
    );
    assert.equal(rec.exitCode, 0, `state json --raw failed: ${rec.stderr}`);
    return { parsed: JSON.parse(rec.stdout), stderr: rec.stderr || '' };
  }

  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('case 1: sectioned ROADMAP + explicit null — no warning, counters withheld at stored values', () => {
    writeRoadmap(tmpDir, SECTIONED_ROADMAP);
    writeStateMdWithMilestone(tmpDir, {
      milestoneLine: 'null',
      stored: {
        totalPhases: STORED_TOTAL_PHASES,
        completedPhases: STORED_COMPLETED_PHASES,
        totalPlans: STORED_TOTAL_PLANS,
        completedPlans: STORED_COMPLETED_PLANS,
      },
    });
    mkPhaseDir(tmpDir, '01-belt-alignment', { plan: true });
    mkPhaseDir(tmpDir, '02-motor-calibration', { plan: true });

    const { parsed, stderr } = stateJsonRawWithStderr(tmpDir);

    assert.ok(
      !stderr.includes('matches no ROADMAP heading'),
      `explicit \`milestone: null\` must never produce the asserted-but-unbound warning; got stderr=${JSON.stringify(stderr)}`,
    );
    assert.strictEqual(parsed.progress.total_phases, STORED_TOTAL_PHASES,
      `total_phases must stay at its stored value (withheld), not be recomputed from the whole document or disk. Got ${parsed.progress.total_phases}`);
    assert.strictEqual(parsed.progress.completed_phases, STORED_COMPLETED_PHASES,
      `completed_phases must stay at its stored value (withheld). Got ${parsed.progress.completed_phases}`);
    assert.strictEqual(parsed.progress.total_plans, STORED_TOTAL_PLANS,
      `total_plans must stay at its stored value (withheld). Got ${parsed.progress.total_plans}`);
    assert.strictEqual(parsed.progress.completed_plans, STORED_COMPLETED_PLANS,
      `completed_plans must stay at its stored value (withheld). Got ${parsed.progress.completed_plans}`);
  });

  test('case 2: flat ROADMAP + explicit null — whole-document count still used (pre-existing behavior unaffected)', () => {
    writeRoadmap(tmpDir, FLAT_ROADMAP);
    writeStateMdWithMilestone(tmpDir, {
      milestoneLine: 'null',
      stored: {
        totalPhases: LOW_STORED_TOTAL_PHASES,
        completedPhases: LOW_STORED_COMPLETED_PHASES,
        totalPlans: LOW_STORED_TOTAL_PLANS,
        completedPlans: LOW_STORED_COMPLETED_PLANS,
      },
    });
    // A finished phase (PLAN + SUMMARY) on disk: a "null"-named version filter would
    // match no directory and report 0 completed, so 1 proves the filter saw no version.
    mkPhaseDir(tmpDir, '01-belt-alignment', { plan: true, oneLiner: 'aligned' });

    const { parsed, stderr } = stateJsonRawWithStderr(tmpDir);

    assert.ok(
      !stderr.includes('matches no ROADMAP heading'),
      `flat roadmap + explicit null must never warn; got stderr=${JSON.stringify(stderr)}`,
    );
    assert.strictEqual(parsed.progress.total_phases, 3,
      `flat roadmap has nothing to conflate: total_phases is the whole-document count (3). Got ${parsed.progress.total_phases}`);
    assert.strictEqual(parsed.progress.completed_plans, 1,
      `completed_plans must come from an unfiltered disk scan (1). Got ${parsed.progress.completed_plans}`);
  });

  test('case 3 (negative control): a real unbound version still warns AND withholds', () => {
    writeRoadmap(tmpDir, SECTIONED_ROADMAP);
    writeStateMdWithMilestone(tmpDir, {
      milestoneLine: 'v9.9',
      stored: {
        totalPhases: STORED_TOTAL_PHASES,
        completedPhases: STORED_COMPLETED_PHASES,
        totalPlans: STORED_TOTAL_PLANS,
        completedPlans: STORED_COMPLETED_PLANS,
      },
    });
    mkPhaseDir(tmpDir, '01-belt-alignment', { plan: true });
    mkPhaseDir(tmpDir, '02-motor-calibration', { plan: true });

    const { parsed, stderr } = stateJsonRawWithStderr(tmpDir);

    assert.ok(
      stderr.includes('matches no ROADMAP heading') && stderr.includes('v9.9'),
      `a genuinely asserted-but-unbound version must still produce the #3354/#3642 warning naming it; got stderr=${JSON.stringify(stderr)}`,
    );
    assert.strictEqual(parsed.progress.total_phases, STORED_TOTAL_PHASES,
      `an unbound real version must still withhold at the stored value, exactly as before this fix. Got ${parsed.progress.total_phases}`);
    assert.strictEqual(parsed.progress.completed_phases, STORED_COMPLETED_PHASES,
      `completed_phases must still withhold. Got ${parsed.progress.completed_phases}`);
  });

  test('case 4 (baseline sanity): no `milestone:` key at all, flat ROADMAP — untouched', () => {
    writeRoadmap(tmpDir, FLAT_ROADMAP);
    writeStateMdWithMilestone(tmpDir, {
      milestoneLine: null,
      stored: {
        totalPhases: LOW_STORED_TOTAL_PHASES,
        completedPhases: LOW_STORED_COMPLETED_PHASES,
        totalPlans: LOW_STORED_TOTAL_PLANS,
        completedPlans: LOW_STORED_COMPLETED_PLANS,
      },
    });
    mkPhaseDir(tmpDir, '01-belt-alignment', { plan: true });

    const { parsed, stderr } = stateJsonRawWithStderr(tmpDir);

    assert.ok(
      !stderr.includes('matches no ROADMAP heading'),
      `a fresh/pre-milestone project (no \`milestone:\` key) must never warn; got stderr=${JSON.stringify(stderr)}`,
    );
    assert.strictEqual(parsed.progress.total_phases, 3,
      `a fresh project with a flat roadmap must use the whole-document heading count (3), exactly as before this fix. Got ${parsed.progress.total_phases}`);
  });

  test('case 5 (write path): `state sync` withholds frontmatter counters too, without warning (must not diverge from the read path)', () => {
    // Real write (not --verify); the read-back goes through `state json`, which
    // parses the persisted STATE.md, so it asserts what sync wrote to disk.
    const stored = {
      totalPhases: STORED_TOTAL_PHASES,
      completedPhases: STORED_COMPLETED_PHASES,
      totalPlans: STORED_TOTAL_PLANS,
      completedPlans: STORED_COMPLETED_PLANS,
    };
    const sync = () => runNode(
      [TOOLS_PATH, 'state', 'sync', '--raw'],
      { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE } },
    );
    mkPhaseDir(tmpDir, '01-belt-alignment', { plan: true });
    mkPhaseDir(tmpDir, '02-motor-calibration', { plan: true });

    // Control: with a real bound milestone, sync recomputes the sentinel total away.
    writeRoadmap(tmpDir, SECTIONED_ROADMAP);
    // Low stored counters so the #3242 upward ratchet cannot mask the recompute.
    writeStateMdWithMilestone(tmpDir, {
      milestoneLine: 'v0.4',
      stored: { totalPhases: LOW_STORED_TOTAL_PHASES, completedPhases: 0, totalPlans: 0, completedPlans: 0 },
    });
    assert.equal(sync().exitCode, 0);
    assert.strictEqual(stateJsonRawWithStderr(tmpDir).parsed.progress.total_phases, 2,
      'control: sync must recompute counters when the milestone is bound');

    writeStateMdWithMilestone(tmpDir, { milestoneLine: 'null', stored });
    const syncRec = sync();
    assert.equal(syncRec.exitCode, 0, `state sync failed: ${syncRec.stderr}`);
    assert.ok(
      !(syncRec.stderr || '').includes('matches no ROADMAP heading'),
      `state sync must not warn for an explicit null; got stderr=${JSON.stringify(syncRec.stderr)}`,
    );
    const { parsed } = stateJsonRawWithStderr(tmpDir);
    assert.deepStrictEqual(
      [parsed.progress.total_phases, parsed.progress.completed_phases, parsed.progress.total_plans, parsed.progress.completed_plans],
      [STORED_TOTAL_PHASES, STORED_COMPLETED_PHASES, STORED_TOTAL_PLANS, STORED_COMPLETED_PLANS],
      'state sync must persist the withheld stored counters',
    );
  });

  // Every YAML null spelling the shared normalizer accepts must behave like `null`.
  for (const spelling of ['null', 'Null', 'NULL', '~', 'null # no milestone', '"null"']) {
    test(`null spelling ${JSON.stringify(spelling)}: no warning, counters withheld`, () => {
      writeRoadmap(tmpDir, SECTIONED_ROADMAP);
      writeStateMdWithMilestone(tmpDir, {
        milestoneLine: spelling,
        stored: {
          totalPhases: STORED_TOTAL_PHASES,
          completedPhases: STORED_COMPLETED_PHASES,
          totalPlans: STORED_TOTAL_PLANS,
          completedPlans: STORED_COMPLETED_PLANS,
        },
      });
      mkPhaseDir(tmpDir, '01-belt-alignment', { plan: true });

      const { parsed, stderr } = stateJsonRawWithStderr(tmpDir);
      assert.ok(!stderr.includes('matches no ROADMAP heading'), `got stderr=${JSON.stringify(stderr)}`);
      assert.strictEqual(parsed.progress.total_phases, STORED_TOTAL_PHASES);
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// #6175 — MILESTONES.md "Key accomplishments" holds a curated list when the
// workflow supplies one, and de-duplicated entries otherwise.
//
// `milestone complete` pushed every SUMMARY one-liner into the entry with no
// filtering, so a milestone whose plans shared a one-liner listed it N times,
// and the workflow's curated 4-6 list (complete-milestone.md) had no input to
// reach the file through. The fix adds `--accomplishments-file` (modeled on
// `--release-map`: size-capped, validated before anything is mutated) and
// drops exact repeats when no curated list is passed. The raw list stays in
// the JSON result: it is the evidence the curated list was chosen from.
// ─────────────────────────────────────────────────────────────────────────────

describe('#6175: milestone complete accomplishments', () => {
  const fc = require('fast-check');
  const milestoneMod = require('../gsd-core/bin/lib/milestone.cjs');
  const A = 'Added the retry helper';
  const B = 'Wired retry helper into the client';
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-6175-');
    writeRoadmap(tmpDir, '# Roadmap v1.3 Example\n\n### Phase 1: Alpha\n**Goal:** a\n\n### Phase 2: Beta\n**Goal:** b\n');
    writeState(tmpDir);
    const p1 = mkPhaseDir(tmpDir, '01-alpha', { plan: true, oneLiner: A });
    fs.writeFileSync(path.join(p1, '01-02-SUMMARY.md'), `---\none-liner: ${B}\n---\n# Summary\n`);
    mkPhaseDir(tmpDir, '02-beta', { plan: true, oneLiner: B });
  });
  afterEach(() => { cleanup(tmpDir); });

  const milestonesText = () => fs.readFileSync(path.join(tmpDir, '.planning', 'MILESTONES.md'), 'utf-8');
  const bulletsOf = (text) => {
    const section = text.split('**Key accomplishments:**\n')[1].split('\n\n')[0];
    return section.split('\n');
  };
  const writeFile = (name, content) => {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
    return file;
  };
  const snapshot = () => {
    const out = {};
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else out[path.relative(tmpDir, full)] = fs.readFileSync(full, 'utf-8');
      }
    };
    walk(path.join(tmpDir, '.planning'));
    return out;
  };
  const complete = (...extra) => runGsdTools(['milestone', 'complete', 'v1.3', '--name', 'Example', '--confirm', ...extra], tmpDir);
  // A refused call's `--json-errors` envelope: the last stderr line that parses as `{ ok: false }`.
  const refusal = (args) => {
    const r = runGsdTools(['--json-errors', ...args], tmpDir);
    assert.equal(r.success, false, 'must exit non-zero');
    const lines = String(r.error || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && parsed.ok === false) return parsed;
      } catch {
        // not the envelope line
      }
    }
    return assert.fail(`expected a --json-errors envelope on stderr, got: ${r.error}`);
  };
  const COMPLETE = ['milestone', 'complete', 'v1.3', '--name', 'Example', '--confirm'];
  // The typed refusal: the reason, and one or more listed problems.
  const assertRefused = (envelope) => {
    assert.equal(envelope.reason, 'accomplishments_file_invalid');
    assert.ok(Array.isArray(envelope.errors) && envelope.errors.length > 0, 'errors lists the problems');
  };

  test('no flag: repeats are dropped (first kept, order preserved) and the JSON keeps all three', () => {
    const r = complete();
    assert.ok(r.success, r.error);
    assert.deepEqual(bulletsOf(milestonesText()), [`- ${A}`, `- ${B}`]);
    assert.deepEqual(JSON.parse(r.output).accomplishments, [A, B, B]);
  });

  test('--accomplishments-file: the entry lists exactly the supplied lines; the JSON keeps the raw list', () => {
    const file = writeFile('curated.json', ['Curated one', 'Curated two']);
    const r = complete('--accomplishments-file', file);
    assert.ok(r.success, r.error);
    assert.deepEqual(bulletsOf(milestonesText()), ['- Curated one', '- Curated two']);
    assert.deepEqual(JSON.parse(r.output).accomplishments, [A, B, B]);
    assert.deepEqual(JSON.parse(r.output).accomplishments_file, { entries: 2 }, 'the result says that the file was used');
  });

  test('--accomplishments-file: leading and trailing whitespace is dropped, inner spaces and U+00A0 are kept', () => {
    const r = complete('--accomplishments-file', writeFile('curated.json', ['  Curated  one  ', 'Curated\u00a0two']));
    assert.ok(r.success, r.error);
    assert.deepEqual(bulletsOf(milestonesText()), ['- Curated  one', '- Curated\u00a0two']);
  });

  test('no flag and no SUMMARY one-liner: the entry says `(none recorded)`', () => {
    cleanup(path.join(tmpDir, '.planning', 'phases'));
    mkPhaseDir(tmpDir, '01-alpha', { plan: true });
    const r = complete('--force');
    assert.ok(r.success, r.error);
    assert.deepEqual(bulletsOf(milestonesText()), ['- (none recorded)']);
  });

  // A SUMMARY that should give a line and gives none is named; the run goes on without it.
  const SUMMARY_REL = '.planning/phases/02-beta/02-01-SUMMARY.md';
  const namedInWarning = (...args) => {
    const r = runHook(TOOLS_PATH, ['milestone', 'complete', 'v1.3', ...args], { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE } });
    assertShellExit(r, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).accomplishments, [A, B]);
    return r.stderr.includes(SUMMARY_REL);
  };
  const noOneLiner = {
    'frontmatter that is not YAML': '---\none-liner: Real work\nbad: [a\n---\n# Summary\n',
    'a list-valued one-liner': '---\none-liner:\n  - x\n  - y\n---\n# Summary\n',
    'an empty one-liner': '---\none-liner:\n---\n# Summary\n',
  };
  for (const [label, content] of Object.entries(noOneLiner)) {
    test(`a SUMMARY with ${label} is named on stderr, in the dry run and in the real call`, () => {
      fs.writeFileSync(path.join(tmpDir, SUMMARY_REL), content);
      assert.ok(namedInWarning('--dry-run'));
      assert.ok(namedInWarning('--confirm'));
    });
  }

  test('a SUMMARY that cannot be read is named on stderr', (t) => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) return t.skip('permission bits do not apply');
    fs.chmodSync(path.join(tmpDir, SUMMARY_REL), 0o000);
    assert.ok(namedInWarning('--dry-run'));
  });

  test('a phase folder whose plans/ cannot be listed is named on stderr: its SUMMARY files give no line', () => {
    cleanup(path.join(tmpDir, SUMMARY_REL));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '02-beta', 'plans'), 'not a directory');
    for (const mode of ['--dry-run', '--confirm']) {
      const r = runHook(TOOLS_PATH, ['milestone', 'complete', 'v1.3', mode], { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE } });
      assertShellExit(r, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout).accomplishments, [A, B]);
      assert.ok(r.stderr.includes('.planning/phases/02-beta/plans gives no accomplishment'), r.stderr);
    }
  });

  test('a phase folder that cannot be listed is named on stderr', (t) => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) return t.skip('permission bits do not apply');
    const dir = path.join(tmpDir, '.planning', 'phases', '02-beta');
    fs.chmodSync(dir, 0o000);
    try {
      const r = runHook(TOOLS_PATH, ['milestone', 'complete', 'v1.3', '--dry-run'], { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE } });
      assertShellExit(r, r.stderr);
      assert.ok(r.stderr.includes('.planning/phases/02-beta gives no accomplishment'), r.stderr);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });

  test('a SUMMARY without a one-liner is normal and is not named', () => {
    fs.writeFileSync(path.join(tmpDir, SUMMARY_REL), '---\nphase: 2\n---\n# Summary\n');
    assert.ok(!namedInWarning('--dry-run'));
  });

  test('--dry-run validates the file too (a bad file is refused, a good one changes nothing)', () => {
    const bad = writeFile('bad.json', '{ nope');
    const before = snapshot();
    assertRefused(refusal(['milestone', 'complete', 'v1.3', '--dry-run', '--accomplishments-file', bad]));
    const good = writeFile('good.json', ['x']);
    const ok = runGsdTools(['milestone', 'complete', 'v1.3', '--dry-run', '--accomplishments-file', good], tmpDir);
    assert.ok(ok.success, ok.error);
    assert.deepEqual(snapshot(), before);
  });

  const badInputs = {
    'missing file': () => path.join(tmpDir, 'does-not-exist.json'),
    'a directory': () => tmpDir,
    'not JSON': () => writeFile('a.json', 'not json'),
    'not an array': () => writeFile('a.json', { lines: ['x'] }),
    'empty array': () => writeFile('a.json', []),
    'non-string entry': () => writeFile('a.json', ['ok', 7]),
    'blank entry': () => writeFile('a.json', ['ok', '   ']),
    'multi-line entry': () => writeFile('a.json', ['two\nlines']),
    'entry with NEL (U+0085)': () => writeFile('a.json', ['two\u0085lines']),
    'entry with LINE SEPARATOR (U+2028)': () => writeFile('a.json', ['two\u2028lines']),
    'entry with PARAGRAPH SEPARATOR (U+2029)': () => writeFile('a.json', ['two\u2029lines']),
    'entry with a C1 control (U+009B)': () => writeFile('a.json', ['a\u009b31mb']),
    'entry with a trailing tab': () => writeFile('a.json', ['line\t']),
    'entry with a leading line break': () => writeFile('a.json', ['\nline']),
    'a Latin-1 file': () => {
      const file = path.join(tmpDir, 'a.json');
      fs.writeFileSync(file, Buffer.from('["Caf\u00e9"]', 'latin1'));
      return file;
    },
    'over-long entry': () => writeFile('a.json', ['x'.repeat(milestoneMod.MAX_ACCOMPLISHMENT_LENGTH + 1)]),
    'oversized file': () => writeFile('a.json', JSON.stringify(['x']) + ' '.repeat(milestoneMod.MAX_ACCOMPLISHMENTS_FILE_BYTES)),
  };
  for (const [label, makeFile] of Object.entries(badInputs)) {
    test(`${label}: refused with accomplishments_file_invalid before any file is changed`, () => {
      const file = makeFile();
      const before = snapshot();
      assertRefused(refusal([...COMPLETE, '--accomplishments-file', file]));
      assert.deepEqual(snapshot(), before, 'no file may be created, moved or edited');
    });
  }

  test('a FIFO is refused without blocking', { skip: process.platform === 'win32' }, () => {
    const fifo = path.join(tmpDir, 'fifo');
    throwIfFailed(runHook(fifo, [], { interpreter: 'mkfifo' }), 'mkfifo');
    assertRefused(refusal([...COMPLETE, '--accomplishments-file', fifo]));
  });

  test('every problem is listed: too many entries, a blank one, and one both over-long and multi-line', () => {
    const list = Array.from({ length: milestoneMod.MAX_ACCOMPLISHMENTS_ENTRIES + 1 }, (_, i) => `Entry ${i}`);
    list[0] = ' ';
    list[1] = `${'x'.repeat(milestoneMod.MAX_ACCOMPLISHMENT_LENGTH)}\ny`;
    const { errors } = refusal([...COMPLETE, '--accomplishments-file', writeFile('a.json', list)]);
    assert.equal(errors.length, 4, JSON.stringify(errors));
  });

  test('together with --release-map: both reach the entry, and a bad list writes neither', () => {
    const map = writeFile('map.json', [{ repo: 'api', release: 'v2.0.0', reference: 'abc1234', environment: 'production', status: 'released', tag: 'created' }]);
    const before = snapshot();
    assertRefused(refusal([...COMPLETE, '--release-map', map, '--accomplishments-file', writeFile('bad.json', [])]));
    assert.deepEqual(snapshot(), before);
    const r = complete('--release-map', map, '--accomplishments-file', writeFile('good.json', ['Curated one']));
    assert.ok(r.success, r.error);
    assert.deepEqual(bulletsOf(milestonesText()), ['- Curated one']);
    assert.equal(JSON.parse(r.output).release_map.entries, 1);
  });

  test('an empty path fails before any file is changed', () => {
    const before = snapshot();
    const envelope = refusal([...COMPLETE, '--accomplishments-file', '']);
    assert.equal(envelope.reason, 'usage', 'a flag without a path is a usage refusal');
    assert.match(envelope.message, /nothing has been changed/);
    assert.deepEqual(snapshot(), before);
  });

  test('a bare --accomplishments-file (no value) fails before any file is changed', () => {
    const before = snapshot();
    const envelope = refusal([...COMPLETE, '--accomplishments-file']);
    assert.equal(envelope.reason, 'usage', 'a flag without a path is a usage refusal');
    assert.match(envelope.message, /nothing has been changed/);
    assert.deepEqual(snapshot(), before);
  });

  test('the refusal message carries the "nothing has been changed" wording --release-map uses', () => {
    const envelope = refusal([...COMPLETE, '--accomplishments-file', writeFile('a.json', 'not json')]);
    assertRefused(envelope);
    assert.match(envelope.message, /^milestone complete: invalid --accomplishments-file — nothing has been changed\./);
  });

  // Writes `content` to a fresh temp file, runs the loader on it, and cleans up.
  const loadText = (content) => {
    const t = createTempProject('gsd-6175-bound-');
    try {
      const f = path.join(t, 'a.json');
      fs.writeFileSync(f, content);
      return milestoneMod.loadAccomplishmentsFile(f);
    } finally { cleanup(t); }
  };

  test('boundary: MAX-1 and MAX entries are accepted, MAX+1 is refused', () => {
    const max = milestoneMod.MAX_ACCOMPLISHMENTS_ENTRIES;
    const entries = (n) => JSON.stringify(Array.from({ length: n }, (_, i) => `Accomplishment ${i + 1}`));
    for (const n of [max - 1, max]) assert.equal(loadText(entries(n)).accomplishments?.length, n, `${n} entries must be accepted`);
    assert.equal(loadText(entries(max + 1)).ok, false, `${max + 1} entries must be refused`);
  });

  test('boundary: an entry of MAX-1 and MAX characters is accepted, MAX+1 is refused', () => {
    const max = milestoneMod.MAX_ACCOMPLISHMENT_LENGTH;
    for (const n of [max - 1, max]) {
      const r = loadText(JSON.stringify(['a'.repeat(n)]));
      assert.equal(r.ok, true, `${n} characters must be accepted`);
      assert.equal(r.accomplishments[0].length, n);
    }
    const r = loadText(JSON.stringify(['a'.repeat(max + 1)]));
    assert.equal(r.ok, false, `${max + 1} characters must be refused`);
    assert.equal(r.errors.length, 1);
  });

  test('boundary: a file of MAX-1 and MAX bytes is accepted, MAX+1 is refused', () => {
    const max = milestoneMod.MAX_ACCOMPLISHMENTS_FILE_BYTES;
    // A valid JSON array padded with trailing whitespace to exactly `n` bytes.
    const fileOf = (n) => {
      const body = JSON.stringify(['Shipped the thing']);
      return body + ' '.repeat(n - Buffer.byteLength(body));
    };
    for (const n of [max - 1, max]) {
      assert.equal(Buffer.byteLength(fileOf(n)), n);
      const r = loadText(fileOf(n));
      assert.equal(r.ok, true, `${n} bytes must be accepted: ${JSON.stringify(r.errors)}`);
    }
    const r = loadText(fileOf(max + 1));
    assert.equal(r.ok, false, `${max + 1} bytes must be refused`);
    assert.equal(r.errors.length, 1);
  });

  test('property: dedupe is idempotent, order-preserving, drops only exact repeats', () => {
    fc.assert(fc.property(fc.array(fc.string({ maxLength: 6 }), { maxLength: 30 }), (list) => {
      const once = milestoneMod.dedupeAccomplishments(list);
      assert.deepEqual(milestoneMod.dedupeAccomplishments(once), once, 'idempotent');
      assert.equal(new Set(once).size, once.length, 'no repeats left');
      assert.deepEqual([...new Set(list)].sort(), [...once].sort(), 'same members');
      // order-preserving: each kept entry sits at its first-occurrence position
      assert.deepEqual(once, list.filter((v, i) => list.indexOf(v) === i));
    }));
  });
});

describe('#6175: the complete-milestone workflow passes the curated list on every milestone complete call', () => {
  const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
  const wf = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'complete-milestone.md'), 'utf-8');

  test('the workflow names --accomplishments-file and applies it to the --no-archive-phases form', () => {
    assert.match(wf, /--accomplishments-file/);
    const noArchiveForm = splitLines(wf).filter((l) => /^gsd_run query milestone complete /.test(l) && l.includes('--no-archive-phases'));
    assert.ok(noArchiveForm.length > 0, 'the --no-archive-phases form must exist in the workflow');
    for (const l of noArchiveForm) assert.match(l, /--accomplishments-file/);
  });

  // The block as the runtime runs it: `[X.Y]` filled in, `gsd_run` bound to the built CLI.
  const runExtractBlock = (cwd, gsdWs = '') => runHook('-c', [
    `gsd_run() { node "${TOOLS_PATH}" "$@"; }\n${extractFencedBash(wf, '<step name="extract_accomplishments">').replaceAll('v[X.Y]', 'v1.3')}`,
  ], { interpreter: 'bash', cwd, env: { ...process.env, ...TEST_ENV_BASE, TMPDIR: cwd, GSD_WS: gsdWs } });
  // What a successful run prints: the scratch path, then the command's JSON.
  const readExtract = (r) => {
    assertShellExit(r, r.stderr);
    const [first, ...json] = splitLines(r.stdout);
    return { accomplishments: JSON.parse(json.join('\n')).accomplishments, file: first.replace(/^ACCOMPLISHMENTS_FILE=/, '') };
  };
  const extractProject = (t, roadmap) => {
    const tmpDir = createTempProject('gsd-6175-extract-');
    t.after(() => cleanup(tmpDir));
    writeRoadmap(tmpDir, roadmap);
    writeState(tmpDir);
    return tmpDir;
  };
  const ONE_PHASE = '# Roadmap v1.3 Example\n\n### Phase 1: Alpha\n**Goal:** a\n';

  test('the extract block reads the --ws workstream and prints a new scratch path on every run', (t) => {
    const skipReason = skipUnless('bash'); if (skipReason) return t.skip(skipReason);
    const tmpDir = extractProject(t, ONE_PHASE);
    mkPhaseDir(tmpDir, '01-root', { plan: true, oneLiner: 'Root work' });
    const wsRoot = path.join(tmpDir, '.planning', 'workstreams', 'alpha');
    const wsPhase = path.join(wsRoot, 'phases', '01-ws');
    fs.mkdirSync(wsPhase, { recursive: true });
    fs.writeFileSync(path.join(wsRoot, 'ROADMAP.md'), ONE_PHASE);
    fs.writeFileSync(path.join(wsPhase, '01-01-SUMMARY.md'), '---\none-liner: Workstream work\n---\n# Summary\n');
    const first = readExtract(runExtractBlock(tmpDir, '--ws alpha'));
    const second = readExtract(runExtractBlock(tmpDir, '--ws alpha'));
    assert.deepEqual(first.accomplishments, ['Workstream work']);
    assert.notEqual(first.file, second.file, 'two closings never share a scratch file');
    assert.ok(fs.statSync(path.dirname(first.file)).isDirectory(), 'the directory exists for the Write tool');
  });

  test('the extract block leaves out a phase that an earlier milestone left in place', (t) => {
    const skipReason = skipUnless('bash'); if (skipReason) return t.skip(skipReason);
    const tmpDir = extractProject(t, '# Roadmap\n\n## v1.2 Old (Shipped)\n\n### Phase 1: Alpha\n**Goal:** a\n\n## v1.3 New\n\n### Phase 2: Beta\n**Goal:** b\n');
    mkPhaseDir(tmpDir, '01-alpha', { plan: true, oneLiner: 'Shipped in v1.2' });
    mkPhaseDir(tmpDir, '02-beta', { plan: true, oneLiner: 'Shipped in v1.3' });
    assert.deepEqual(readExtract(runExtractBlock(tmpDir)).accomplishments, ['Shipped in v1.3']);
  });

  test('the extract block reads nested and bare SUMMARY files, as the command does', (t) => {
    const skipReason = skipUnless('bash'); if (skipReason) return t.skip(skipReason);
    const tmpDir = extractProject(t, `${ONE_PHASE}\n### Phase 2: Beta\n**Goal:** b\n`);
    const plans = path.join(mkPhaseDir(tmpDir, '01-alpha'), 'plans');
    fs.mkdirSync(plans);
    fs.writeFileSync(path.join(plans, 'PLAN-01-x.md'), '# Plan\n');
    fs.writeFileSync(path.join(plans, 'SUMMARY-01-x.md'), '---\none-liner: Nested work\n---\n# Summary\n');
    const bare = mkPhaseDir(tmpDir, '02-beta');
    fs.writeFileSync(path.join(bare, 'PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(bare, 'SUMMARY.md'), '---\none-liner: Bare work\n---\n# Summary\n');
    assert.deepEqual(readExtract(runExtractBlock(tmpDir)).accomplishments, ['Nested work', 'Bare work']);
  });

  test('the extract block stops when the command refuses, and prints no scratch path', (t) => {
    const skipReason = skipUnless('bash'); if (skipReason) return t.skip(skipReason);
    // Phase 1 has no directory, so the command refuses to close the milestone.
    const r = runExtractBlock(extractProject(t, ONE_PHASE));
    assert.equal(r.exitCode, 1, r.stderr);
    assert.equal(r.stdout, '');
    assert.notEqual(r.stderr, '', 'the message of the command reaches the user');
  });

  test('every mutating `milestone complete` invocation in the workflow carries --accomplishments-file', () => {
    const invocations = splitLines(wf).filter((l) => /^gsd_run query milestone[. ]complete /.test(l) && !l.includes('--dry-run'));
    assert.ok(invocations.length >= 2, `expected the default and --no-archive-phases forms; found ${invocations.length}`);
    for (const l of invocations) assert.match(l, /--accomplishments-file/, `invocation without the flag: ${l}`);
  });
});
