/**
 * Execute-phase wave filter tests
 *
 * Validates the /gsd-execute-phase --wave feature contract:
 * - Command frontmatter advertises --wave
 * - Workflow parses WAVE_FILTER
 * - Workflow enforces lower-wave safety
 * - Partial wave runs do not mark the phase complete
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

const COMMAND_PATH = path.join(__dirname, '..', 'commands', 'gsd', 'execute-phase.md');
const WORKFLOW_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase.md');
const COMMANDS_DOC_PATH = path.join(__dirname, '..', 'docs', 'COMMANDS.md');
// After #3039, the comprehensive command reference moved to help/modes/full.md.
const HELP_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'help', 'modes', 'full.md');

// allow-test-rule: source-text-is-the-product
// The workflow and command .md files are the installed AI instructions — their text content
// IS what executes. String presence tests guard against accidental deletion of critical clauses.
// See #2692 for the missing behavioral test for --wave N argument parsing.
describe('execute-phase command: --wave flag', () => {
  test('command file exists', () => {
    assert.ok(fs.existsSync(COMMAND_PATH), 'commands/gsd/execute-phase.md should exist');
  });

  test('argument-hint includes --wave, --gaps-only, and --interactive', () => {
    const content = fs.readFileSync(COMMAND_PATH, 'utf-8');
    const hintLine = content.split(/\r?\n/).find(l => l.includes('argument-hint'));
    assert.ok(hintLine, 'should have argument-hint line');
    assert.ok(hintLine.includes('--wave N'), 'argument-hint should include --wave N');
    assert.ok(hintLine.includes('--gaps-only'), 'argument-hint should keep --gaps-only');
    assert.ok(hintLine.includes('--interactive'), 'argument-hint should preserve --interactive');
  });

  test('objective describes wave-filter execution', () => {
    const content = fs.readFileSync(COMMAND_PATH, 'utf-8');
    // eslint-disable-next-line local/no-unbounded-quantifier -- parses this repo's own command .md content, fixed-size author-controlled content
    const objectiveMatch = content.match(/<objective>([\s\S]*?)<\/objective>/);
    assert.ok(objectiveMatch, 'should have <objective> section');
    assert.ok(objectiveMatch[1].includes('--wave N'), 'objective should mention --wave N');
    assert.ok(
      objectiveMatch[1].includes('no incomplete plans remain'),
      'objective should mention phase completion guardrail'
    );
  });
});

describe('execute-phase workflow: wave filtering', () => {
  test('workflow file exists', () => {
    assert.ok(fs.existsSync(WORKFLOW_PATH), 'workflows/execute-phase.md should exist');
  });

  test('workflow parses WAVE_FILTER from arguments', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(content.includes('WAVE_FILTER'), 'workflow should reference WAVE_FILTER');
    assert.ok(content.includes('Optional `--wave N`'), 'workflow should parse --wave N');
  });

  test('workflow enforces lower-wave safety', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(
      content.includes('Wave safety check'),
      'workflow should contain a wave safety check section'
    );
    assert.ok(
      content.includes('finish earlier waves first'),
      'workflow should block later-wave execution when lower waves are incomplete'
    );
  });

  test('workflow has partial-wave completion guardrail', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    // handle_partial_wave_execution was extracted to
    // gsd-core/workflows/execute-phase/steps/partial-wave.md. The parent now only
    // references it via a <gsd:section> pointer, so assert the pointer is present here
    // and then read the actual step body from the extracted file below.
    assert.ok(
      content.includes('gsd-core/workflows/execute-phase/steps/partial-wave.md'),
      'workflow should reference the extracted partial-wave step file'
    );

    const PARTIAL_WAVE_STEP_PATH = path.join(
      __dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'partial-wave.md'
    );
    assert.ok(fs.existsSync(PARTIAL_WAVE_STEP_PATH), 'partial-wave step file should exist');
    const stepContent = fs.readFileSync(PARTIAL_WAVE_STEP_PATH, 'utf-8');

    assert.ok(
      stepContent.includes('<step name="handle_partial_wave_execution">'),
      'workflow should have a partial wave handling step'
    );
    assert.ok(
      stepContent.includes('Do NOT run phase verification'),
      'partial wave step should skip phase verification'
    );
    assert.ok(
      stepContent.includes('Do NOT mark the phase complete'),
      'partial wave step should skip phase completion'
    );
  });
});

// #2868: a phase whose plans are ALL summarized but which never reached
// verify_phase_goal (most commonly a retired checkpoint plan that still wrote a
// SUMMARY) must resume at the phase gates instead of exiting unconditionally —
// the prior behavior made `code_review_gate`, `regression_gate`, and
// `verify_phase_goal` (the only producer of *-VERIFICATION.md) unreachable.
describe('execute-phase workflow: #2868 stranded-phase resume on discover_and_group_plans', () => {
  test('W1: all-filtered outcome is no longer an unconditional exit; it consults verification status', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(
      !content.includes('If all filtered: "No matching incomplete plans" → exit.'),
      'the old unconditional all-filtered exit line must be gone (#2868)'
    );
    assert.ok(
      content.includes('VERIFY_STATUS'),
      'discover_and_group_plans should consult VERIFY_STATUS before exiting on all-filtered'
    );
    assert.ok(
      content.includes('verification all-summarized'),
      'discover_and_group_plans should call the verification all-summarized decision (#6096)'
    );
  });

  test('W2: the resume path names both code_review_gate and regression_gate', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const discoverIdx = content.indexOf('<step name="discover_and_group_plans">');
    const discoverEnd = content.indexOf('</step>', discoverIdx) + '</step>'.length;
    assert.ok(discoverIdx >= 0, 'discover_and_group_plans step should exist');
    const discoverSection = content.substring(discoverIdx, discoverEnd);

    assert.ok(
      discoverSection.includes('code_review_gate'),
      'discover_and_group_plans should name code_review_gate as the resume target'
    );
    assert.ok(
      discoverSection.includes('regression_gate'),
      'discover_and_group_plans should name regression_gate so a future rename breaks this test ' +
        'instead of silently orphaning the resume path'
    );
  });

  test('W3: the resume path is gated off when a filter is active (--gaps-only or WAVE_FILTER)', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const discoverIdx = content.indexOf('<step name="discover_and_group_plans">');
    const discoverEnd = content.indexOf('</step>', discoverIdx) + '</step>'.length;
    assert.ok(discoverIdx >= 0, 'discover_and_group_plans step should exist');
    const discoverSection = content.substring(discoverIdx, discoverEnd);

    const filterIdx = discoverSection.indexOf('**`exit-filtered`**');
    assert.ok(filterIdx >= 0, 'discover_and_group_plans should describe a filter-active branch (#6096: the exit-filtered decision)');
    // Both flags must be mentioned near the filter-active branch, not merely
    // anywhere in the step (e.g. in the pre-existing filtering prose above).
    const filterClause = discoverSection.substring(filterIdx, filterIdx + 200);
    assert.ok(
      filterClause.includes('--gaps-only'),
      'filter-active branch should mention --gaps-only'
    );
    assert.ok(
      filterClause.includes('WAVE_FILTER'),
      'filter-active branch should mention WAVE_FILTER'
    );
  });

  test('W4: the resume decision is gated on the absence of blocked_by-skipped plans', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const discoverIdx = content.indexOf('<step name="discover_and_group_plans">');
    const discoverEnd = content.indexOf('</step>', discoverIdx) + '</step>'.length;
    assert.ok(discoverIdx >= 0, 'discover_and_group_plans step should exist');
    const discoverSection = content.substring(discoverIdx, discoverEnd);

    // Scope to the resume-decision text specifically (from the "If all filtered" marker
    // onward), not the pre-existing #2830 filtering prose above it that already mentions
    // blocked_by unconditionally — otherwise this assertion would be vacuous.
    const decisionIdx = discoverSection.indexOf('If all filtered');
    assert.ok(decisionIdx >= 0, 'discover_and_group_plans should have an all-filtered decision block');
    const decisionText = discoverSection.substring(decisionIdx);

    assert.ok(
      decisionText.includes('blocked_by'),
      'the resume-decision text must reference blocked_by so an all-blocked phase is never ' +
        'reported as finished (#2868 finding 1)'
    );
    assert.ok(
      /stuck/i.test(decisionText),
      'the resume-decision text must call out the blocked-and-incomplete case as stuck, ' +
        'distinct from genuinely finished'
    );
  });

  test('W5: the resume path enters at aggregate_results, not code_review_gate', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const discoverIdx = content.indexOf('<step name="discover_and_group_plans">');
    const discoverEnd = content.indexOf('</step>', discoverIdx) + '</step>'.length;
    assert.ok(discoverIdx >= 0, 'discover_and_group_plans step should exist');
    const discoverSection = content.substring(discoverIdx, discoverEnd);

    const continueMatch = discoverSection.match(/continue (?:directly )?at\s+`([a-zA-Z_]+)`/);
    assert.ok(continueMatch, 'resume decision should state which step it continues at');
    assert.strictEqual(
      continueMatch[1],
      'aggregate_results',
      'the resume path must enter at aggregate_results (the only step running the ' +
        'SECURITY_FILE / secure-phase threats-open gate), not code_review_gate — skipping ' +
        'aggregate_results silently drops the only security gate (#2868 finding 3)'
    );
    assert.notStrictEqual(
      continueMatch[1],
      'code_review_gate',
      'resume entry point must not be code_review_gate'
    );
  });

  test('W6: RESUME_TAIL_ONLY (dead, write-only state) must not appear anywhere in the workflow', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(
      !content.includes('RESUME_TAIL_ONLY'),
      'RESUME_TAIL_ONLY was set but never read anywhere in the workflow or its steps files ' +
        '(#2868 finding 2) — remove it; the imperative instruction at the decision point is ' +
        'what actually carries control flow'
    );
  });
});

// #5843: the phase-start STATE.md write (`state.begin-phase`) must come after plan
// discovery and only when at least one plan will be dispatched. Every run that
// dispatches nothing (verify-only resume, blocked, not-ready, filtered-empty,
// finished) used to have rewritten Current Position / Status / Last activity to
// "Executing, Plan 1 of N" before discovery decided there was nothing to run.
// allow-test-rule: <runtime-contract-is-the-product> (see #5843) — the workflow .md is the
// installed AI instruction; step blocks are parsed structurally by <step name>.
describe('execute-phase workflow: #5843 phase-start STATE write follows plan discovery', () => {
  function workflow() {
    return fs.readFileSync(WORKFLOW_PATH, 'utf-8');
  }

  function stepBlock(content, name) {
    const open = `<step name="${name}">`;
    const start = content.indexOf(open);
    assert.ok(start >= 0, `step ${name} should exist`);
    const end = content.indexOf('</step>', start);
    assert.ok(end > start, `step ${name} should be closed`);
    return content.substring(start, end + '</step>'.length);
  }

  test('#5843 row 1: validate_phase contains no state.begin-phase call', () => {
    assert.ok(
      !/state\.begin-phase/.test(stepBlock(workflow(), 'validate_phase')),
      'validate_phase runs before plan discovery; the phase-start write must not live there'
    );
  });

  test('#5843 row 2: exactly one state.begin-phase call in the whole workflow', () => {
    const matches = workflow().match(/state\.begin-phase/g) || [];
    assert.strictEqual(matches.length, 1, 'the phase start is recorded exactly once');
  });

  test('#5843 row 3: the call lives in discover_and_group_plans after the Execution Plan report', () => {
    const step = stepBlock(workflow(), 'discover_and_group_plans');
    const callIdx = step.search(/state\.begin-phase/);
    assert.ok(callIdx >= 0, 'discover_and_group_plans should hold the state.begin-phase call');
    const reportIdx = step.indexOf('## Execution Plan');
    assert.ok(reportIdx >= 0, 'discover_and_group_plans should hold the Execution Plan report');
    assert.ok(callIdx > reportIdx, 'the call must come after the Execution Plan report');
  });

  test('#5843 row 4: the call is gated on at least one plan being dispatched', () => {
    const step = stepBlock(workflow(), 'discover_and_group_plans');
    const callIdx = step.search(/state\.begin-phase/);
    assert.ok(callIdx >= 0, 'discover_and_group_plans should hold the state.begin-phase call');
    const lead = step.substring(Math.max(0, callIdx - 700), callIdx);
    assert.match(
      lead,
      /at least one plan (?:will be|is about to be) dispatched/,
      'the text introducing the call must name the non-empty post-filter dispatch condition'
    );
  });

  test('#5843 row 5: the call precedes cross_ai_delegation and execute_waves', () => {
    const content = workflow();
    const callIdx = content.search(/state\.begin-phase/);
    assert.ok(callIdx >= 0, 'state.begin-phase call should exist');
    assert.ok(callIdx < content.indexOf('<step name="cross_ai_delegation">'));
    assert.ok(callIdx < content.indexOf('<step name="execute_waves">'));
  });

  test('#5843 row 6: the call keeps its --phase, --name and --plans arguments', () => {
    assert.ok(
      workflow().includes(
        // #5861: the verb carries the workstream token so the phase-start write lands in the scoped STATE.md
        'state.begin-phase ${GSD_WS:+--ws=${GSD_WS##* }} --phase "${PHASE_NUMBER}" --name "${PHASE_NAME}" --plans "${PLAN_COUNT}"'
      ),
      'the begin-phase arguments are unchanged by the move'
    );
  });

  test('#5843 row 7: verify-only, blocked and filtered-empty exits all precede the call', () => {
    const step = stepBlock(workflow(), 'discover_and_group_plans');
    const callIdx = step.search(/state\.begin-phase/);
    assert.ok(callIdx >= 0, 'discover_and_group_plans should hold the state.begin-phase call');
    const arms = [
      ['verify-only resume', 'continue directly at `aggregate_results`'],
      ['blocked exit', 'Phase stuck:'],
      ['filtered-empty exit', 'No matching incomplete plans'],
      ['2b not-ready exit', 'WAITING on incomplete predecessors'],
      ['#3684 resume arm', 'resuming at update_roadmap (#3684)'],
      ['gaps-only refusal STOP', '--gaps-only cannot read gap_closure'],
      ['wave-safety STOP', 'STOP and tell the user to finish earlier waves first'],
    ];
    for (const [label, marker] of arms) {
      const idx = step.lastIndexOf(marker);
      assert.ok(idx >= 0, `${label} arm (${marker}) should exist`);
      assert.ok(idx < callIdx, `${label} arm must appear before the state.begin-phase call`);
    }
  });
});

describe('execute-phase docs: user-facing wave flag', () => {
  test('COMMANDS.md documents --wave usage', () => {
    const content = fs.readFileSync(COMMANDS_DOC_PATH, 'utf-8');
    assert.ok(content.includes('`--wave N`'), 'COMMANDS.md should mention --wave N');
    assert.ok(
      content.includes('/gsd-execute-phase 1 --wave 2'),
      'COMMANDS.md should include a wave-filter example'
    );
  });

  test('help workflow documents --wave behavior', () => {
    const content = fs.readFileSync(HELP_PATH, 'utf-8');
    assert.ok(
      content.includes('Optional `--wave N` flag executes only Wave `N`'),
      'help.md should describe wave-specific execution'
    );
    assert.ok(
      content.includes('Usage: `/gsd:execute-phase 5 --wave 2`') || content.includes('Usage: `/gsd-execute-phase 5 --wave 2`'),
      'help.md should include wave-filter usage'
    );
  });

  test('workflow supports use_worktrees config toggle', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(
      content.includes('USE_WORKTREES'),
      'workflow should reference USE_WORKTREES variable'
    );
    assert.ok(
      content.includes('config-get workflow.use_worktrees'),
      'workflow should read use_worktrees from config'
    );
    assert.ok(
      content.includes('Sequential mode'),
      'workflow should document sequential mode when worktrees disabled'
    );
  });
});

describe('phase-plan-index: wave grouping behavior', () => {
  test('phase-plan-index groups plans by wave (DAG-bucketing: P002 depends on P001)', () => {
    const fs = require('fs');
    const path = require('path');
    const tmpDir = createTempProject();
    try {
      const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });

      // Wave 1 plan — no dependencies
      fs.writeFileSync(path.join(phaseDir, 'P001-PLAN.md'), [
        '---',
        'wave: 1',
        'objective: First wave task',
        'autonomous: true',
        'depends_on: []',
        '---',
        '',
        '# Plan 001',
        '',
        '<objective>First wave task</objective>',
        '',
        '<task>Do the thing</task>',
      ].join('\n'));

      // Wave 2 plan — depends on P001 so DAG places it in level 1 → wave 2
      fs.writeFileSync(path.join(phaseDir, 'P002-PLAN.md'), [
        '---',
        'wave: 2',
        'objective: Second wave task',
        'autonomous: true',
        'depends_on:',
        '  - P001',
        '---',
        '',
        '# Plan 002',
        '',
        '<objective>Second wave task</objective>',
        '',
        '<task>Do the other thing</task>',
      ].join('\n'));

      const result = runGsdTools(['phase-plan-index', '1', '--raw'], tmpDir);
      assert.ok(result.success, `phase-plan-index should succeed: ${result.error}`);

      const data = JSON.parse(result.output);

      // Wave grouping must be present
      assert.ok(data.waves, 'output should have a waves property');
      assert.deepEqual(data.waves['1'], ['P001'], 'wave 1 should contain P001');
      assert.deepEqual(data.waves['2'], ['P002'], 'wave 2 should contain P002');

      // Individual plan records must carry their wave numbers
      const p001 = data.plans.find(p => p.id === 'P001');
      const p002 = data.plans.find(p => p.id === 'P002');
      assert.ok(p001, 'P001 should be in plans array');
      assert.ok(p002, 'P002 should be in plans array');
      assert.equal(p001.wave, 1, 'P001 should have wave=1');
      assert.equal(p002.wave, 2, 'P002 should have wave=2');
      // No mismatch warning: declared wave 2 matches topo level 2
      assert.strictEqual(data.warnings, undefined, 'no warnings when declared wave matches DAG');
    } finally {
      cleanup(tmpDir);
    }
  });

  test('phase-plan-index defaults missing wave frontmatter to wave 1', () => {
    const fs = require('fs');
    const path = require('path');
    const tmpDir = createTempProject();
    try {
      const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });

      // Plan with no wave field in frontmatter
      fs.writeFileSync(path.join(phaseDir, 'P001-PLAN.md'), [
        '---',
        'objective: No wave specified',
        'autonomous: true',
        '---',
        '',
        '# Plan 001',
        '',
        '<task>Some work</task>',
      ].join('\n'));

      const result = runGsdTools(['phase-plan-index', '1', '--raw'], tmpDir);
      assert.ok(result.success, `phase-plan-index should succeed: ${result.error}`);

      const data = JSON.parse(result.output);
      const p001 = data.plans.find(p => p.id === 'P001');
      assert.ok(p001, 'P001 should appear in plans');
      assert.equal(p001.wave, 1, 'plan with no wave frontmatter should default to wave 1');
      assert.deepEqual(data.waves['1'], ['P001'], 'defaulted plan should land in wave 1 group');
    } finally {
      cleanup(tmpDir);
    }
  });
});

describe('use_worktrees config: cross-workflow structural coverage', () => {
  const QUICK_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick.md');
  const DIAGNOSE_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'diagnose-issues.md');
  const EXECUTE_PLAN_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-plan.md');
  const PLANNING_CONFIG_PATH = path.join(__dirname, '..', 'gsd-core', 'references', 'planning-config.md');

  test('quick workflow reads USE_WORKTREES from config', () => {
    const content = fs.readFileSync(QUICK_PATH, 'utf-8');
    assert.ok(
      content.includes('config-get workflow.use_worktrees'),
      'quick.md should read use_worktrees from config'
    );
    assert.ok(
      content.includes('USE_WORKTREES'),
      'quick.md should reference USE_WORKTREES variable'
    );
  });

  test('diagnose-issues workflow reads USE_WORKTREES from config', () => {
    const content = fs.readFileSync(DIAGNOSE_PATH, 'utf-8');
    assert.ok(
      content.includes('config-get workflow.use_worktrees'),
      'diagnose-issues.md should read use_worktrees from config'
    );
    assert.ok(
      content.includes('USE_WORKTREES'),
      'diagnose-issues.md should reference USE_WORKTREES variable'
    );
  });

  test('execute-plan workflow references use_worktrees config', () => {
    const content = fs.readFileSync(EXECUTE_PLAN_PATH, 'utf-8');
    assert.ok(
      content.includes('workflow.use_worktrees'),
      'execute-plan.md should reference workflow.use_worktrees'
    );
  });

  test('planning-config reference documents use_worktrees', () => {
    const content = fs.readFileSync(PLANNING_CONFIG_PATH, 'utf-8');
    assert.ok(
      content.includes('workflow.use_worktrees'),
      'planning-config.md should document workflow.use_worktrees'
    );
    assert.ok(
      content.includes('worktree'),
      'planning-config.md should describe worktree behavior'
    );
  });

  test('config-set accepts workflow.use_worktrees', () => {
    const tmpDir = createTempProject();
    try {
      const result = runGsdTools('config-set workflow.use_worktrees true', tmpDir);
      assert.ok(result.success, `config-set should accept workflow.use_worktrees: ${result.error}`);
    } finally {
      cleanup(tmpDir);
    }
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2410-stream-checkpoint-heartbeats.test.cjs — consolidation epic #1969 (B4 #1973)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2410-stream-checkpoint-heartbeats (consolidation epic #1969 B4 #1973)", () => {
// allow-test-rule: source-text-is-the-product (see #2410)
// Workflow .md / agent .md / command .md / reference .md files — their text
// IS what the runtime loads. Testing text content tests the deployed contract.
// Per CONTRIBUTING.md exception matrix.

/**
 * Bug #2410 — /gsd:manager background execute-phase Task fails with
 * "Stream idle timeout" on multi-plan phases.
 *
 * Fix: execute-phase.md instructs the orchestrator to emit `[checkpoint]`
 * heartbeat lines at every wave boundary AND every plan boundary so the
 * Claude API SSE stream never idles long enough to trigger the platform
 * timeout. This test validates the workflow contract that backs that fix.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const WORKFLOW_PATH = path.join(
  __dirname,
  '..',
  'gsd-core',
  'workflows',
  'execute-phase.md'
);
const COMMANDS_DOC_PATH = path.join(__dirname, '..', 'docs', 'COMMANDS.md');

describe('bug #2410: execute-phase emits checkpoint heartbeats', () => {
  const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf-8');

  test('workflow references the stream idle timeout symptom by name', () => {
    assert.ok(
      /Stream idle timeout/.test(workflow),
      'workflow should name the API error it is preventing'
    );
    assert.ok(
      workflow.includes('#2410'),
      'workflow should cite the tracking issue for future maintainers'
    );
  });

  test('workflow defines a [checkpoint] heartbeat line format', () => {
    assert.ok(
      workflow.includes('[checkpoint]'),
      'workflow should document the [checkpoint] marker prefix'
    );
  });

  test('workflow emits a wave-start heartbeat (A: wave-boundary checkpoint)', () => {
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses maintainer-authored execute-phase.md workflow, bounded prose, not adversarial input
      /\[checkpoint\][^\r\n]*wave \{N\}\/\{M\} starting/.test(workflow),
      'workflow should emit a wave-start [checkpoint] marker before spawning agents'
    );
  });

  test('workflow emits a wave-complete heartbeat (A: wave-boundary checkpoint)', () => {
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses maintainer-authored execute-phase.md workflow, bounded prose, not adversarial input
      /\[checkpoint\][^\r\n]*wave \{N\}\/\{M\} complete/.test(workflow),
      'workflow should emit a wave-complete [checkpoint] marker after spot-checks'
    );
  });

  test('workflow emits a plan-start heartbeat (B: plan-boundary checkpoint)', () => {
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses maintainer-authored execute-phase.md workflow, bounded prose, not adversarial input
      /\[checkpoint\][^\r\n]*plan \{plan_id\} starting/.test(workflow),
      'workflow should emit a plan-start [checkpoint] marker before each Task() dispatch'
    );
  });

  test('workflow emits a plan-complete heartbeat (B: plan-boundary checkpoint)', () => {
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses maintainer-authored execute-phase.md workflow, bounded prose, not adversarial input
      /\[checkpoint\][^\r\n]*plan \{plan_id\} complete/.test(workflow),
      'workflow should emit a plan-complete [checkpoint] marker after executor returns'
    );
  });

  test('workflow handles plan failure and checkpoint-gate heartbeats too', () => {
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses maintainer-authored execute-phase.md workflow, bounded prose, not adversarial input
      /\[checkpoint\][^\r\n]*plan \{plan_id\} failed/.test(workflow),
      'workflow should emit a plan-failed [checkpoint] marker on executor error'
    );
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses maintainer-authored execute-phase.md workflow, bounded prose, not adversarial input
      /\[checkpoint\][^\r\n]*plan \{plan_id\} checkpoint/.test(workflow),
      'workflow should emit a heartbeat when a plan returns a human-gate checkpoint'
    );
  });

  test('heartbeats include a monotonic plans-done counter', () => {
    // The {P}/{Q} counter lets grep-based recovery tools reconstruct progress
    // from a truncated transcript if the agent dies mid-phase.
    assert.ok(
      /\{P\}\/\{Q\} plans done/.test(workflow),
      'heartbeats should include a {P}/{Q} phase-wide completed-plan counter'
    );
  });

  test('wave-start heartbeat precedes the "Describe what\'s being built" text', () => {
    const describeIdx = workflow.indexOf("Describe what's being built");
    const heartbeatIdx = workflow.indexOf(
      '[checkpoint] phase {PHASE_NUMBER} wave {N}/{M} starting'
    );
    assert.ok(describeIdx !== -1, 'workflow should still have the describe step');
    assert.ok(heartbeatIdx !== -1, 'wave-start heartbeat template should be present');
    // The instruction to emit the heartbeat appears in step 2, which is the
    // step titled "Describe what's being built". The actual sentinel text we
    // look for is the inline literal template — it must be emitted BEFORE any
    // tool calls in that step.
    const step2 = workflow.slice(
      describeIdx,
      workflow.indexOf('3. **Spawn executor agents', describeIdx)
    );
    assert.ok(
      step2.includes('[checkpoint]'),
      'step 2 should instruct the orchestrator to emit a [checkpoint] heartbeat'
    );
    assert.ok(
      /before any further reasoning or spawning/i.test(step2) ||
        /before any tool call/i.test(step2) ||
        /no tool call/i.test(step2),
      'step 2 should make clear the heartbeat is an assistant-text line, not a tool call'
    );
  });

  test('plan-start heartbeat is inside the spawn step', () => {
    const spawnIdx = workflow.indexOf('3. **Spawn executor agents');
    const waitIdx = workflow.indexOf('4. **Wait for all agents', spawnIdx);
    assert.ok(spawnIdx !== -1 && waitIdx !== -1, 'spawn and wait steps must exist');
    const step3 = workflow.slice(spawnIdx, waitIdx);
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses a slice of maintainer-authored execute-phase.md workflow, bounded prose, not adversarial input
      /\[checkpoint\][^\r\n]*plan \{plan_id\} starting/.test(step3),
      'plan-start heartbeat should be emitted inside step 3 (spawn executor agents)'
    );
  });

  test('plan-complete and wave-complete heartbeats are inside the wait/report steps', () => {
    const waitIdx = workflow.indexOf('4. **Wait for all agents');
    const hookIdx = workflow.indexOf('5. **Post-wave hook validation', waitIdx);
    assert.ok(waitIdx !== -1 && hookIdx !== -1, 'wait + hook steps must exist');
    const step4 = workflow.slice(waitIdx, hookIdx);
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses a slice of maintainer-authored execute-phase.md workflow, bounded prose, not adversarial input
      /\[checkpoint\][^\r\n]*plan \{plan_id\} complete/.test(step4),
      'plan-complete heartbeat should be emitted in step 4 (wait for agents)'
    );

    const reportIdx = workflow.indexOf('6. **Report completion');
    const failureIdx = workflow.indexOf('7. **Handle failures', reportIdx);
    assert.ok(reportIdx !== -1 && failureIdx !== -1, 'report + failure steps must exist');
    const step6 = workflow.slice(reportIdx, failureIdx);
    assert.ok(
      // eslint-disable-next-line local/no-unbounded-quantifier -- parses a slice of maintainer-authored execute-phase.md workflow, bounded prose, not adversarial input
      /\[checkpoint\][^\r\n]*wave \{N\}\/\{M\} complete/.test(step6),
      'wave-complete heartbeat should be emitted in step 6 (report completion)'
    );
  });
});

describe('bug #2410: checkpoint heartbeat format is user-documented', () => {
  const commandsDoc = fs.readFileSync(COMMANDS_DOC_PATH, 'utf-8');

  test('COMMANDS.md documents the [checkpoint] format under /gsd-manager', () => {
    const managerIdx = commandsDoc.indexOf('### `/gsd-manager`');
    assert.ok(managerIdx !== -1, '/gsd-manager section should exist');
    const section = commandsDoc.slice(managerIdx, managerIdx + 4000);
    assert.ok(
      /\[checkpoint\]/.test(section),
      'COMMANDS.md /gsd-manager section should document [checkpoint] heartbeat markers'
    );
    assert.ok(
      /Stream idle timeout/i.test(section),
      'COMMANDS.md should explain what the heartbeats prevent'
    );
    assert.ok(
      /#2410/.test(section),
      'COMMANDS.md should reference the tracking issue'
    );
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/fix-1369-wave-stale-base.test.cjs — consolidation epic #1969 (B4 #1973)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:fix-1369-wave-stale-base (consolidation epic #1969 B4 #1973)", () => {
// allow-test-rule: source-text-is-the-product #1369
// Workflow .md files are the installed AI instructions — their text IS what the runtime
// loads. Testing text content tests the deployed contract. Per CONTRIBUTING.md exception matrix.

/**
 * Regression tests for bug #1369: execute-phase worktree agents fork from stale base after
 * a wave merge advances orchestrator HEAD past origin/HEAD.
 *
 * Steps 0.5 and 7b+7c are extracted to reference files to satisfy the ADR-857 size cap.
 * execute-phase.md contains @-reference pointers; the reference files hold the content.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const WORKFLOW_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase.md');
const WAVE_GUARD_PATH = path.join(__dirname, '..', 'gsd-core', 'references', 'execute-phase-wave-guard.md');
const BETWEEN_WAVE_PATH = path.join(__dirname, '..', 'gsd-core', 'references', 'execute-phase-between-wave-reset.md');

describe('execute-phase: inter-wave worktree base re-check (#1369)', () => {
  test('workflow file exists', () => {
    assert.ok(fs.existsSync(WORKFLOW_PATH), 'workflows/execute-phase.md should exist');
  });

  test('wave-guard reference file exists', () => {
    assert.ok(fs.existsSync(WAVE_GUARD_PATH), 'references/execute-phase-wave-guard.md should exist');
  });

  test('workflow contains @-reference pointer to wave-guard (step 0.5 injected at runtime)', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(
      content.includes('execute-phase-wave-guard.md'),
      'execute-phase.md must have an @-reference to execute-phase-wave-guard.md'
    );
  });

  test('workflow contains step 0.5 inter-wave base re-check section', () => {
    const content = fs.readFileSync(WAVE_GUARD_PATH, 'utf-8');
    assert.ok(
      content.includes('0.5.') && content.includes('Inter-wave worktree base re-check'),
      'execute-phase-wave-guard.md must have step 0.5 "Inter-wave worktree base re-check"'
    );
  });

  test('step 0.5 references #1369', () => {
    const content = fs.readFileSync(WAVE_GUARD_PATH, 'utf-8');
    assert.ok(content.includes('#1369'), 'step 0.5 must reference #1369 for traceability');
  });

  // #5966: `execute_waves` runs one wave per entry, so the per-wave body is headed "For the wave:".
  test('step 0.5 runs worktree.base-check inside the per-wave body', () => {
    const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const forEachIdx = workflow.indexOf('**For the wave:**');
    const refIdx = workflow.indexOf('execute-phase-wave-guard.md');
    assert.ok(forEachIdx !== -1, '"For the wave:" section must exist in execute-phase.md');
    assert.ok(refIdx !== -1, '@-reference to wave-guard must exist in execute-phase.md');
    assert.ok(refIdx > forEachIdx, 'wave-guard @-reference must appear AFTER "For the wave:" so step 0.5 runs per-wave');
  });

  test('step 0.5 runs worktree.base-check command', () => {
    const content = fs.readFileSync(WAVE_GUARD_PATH, 'utf-8');
    assert.ok(content.includes('worktree.base-check'), 'step 0.5 must invoke worktree.base-check');
  });

  test('step 0.5 sets USE_WORKTREES=false when shouldDegrade is true', () => {
    const content = fs.readFileSync(WAVE_GUARD_PATH, 'utf-8');
    assert.ok(content.includes('USE_WORKTREES=false'), 'step 0.5 must override USE_WORKTREES=false when base divergence is detected');
  });

  test('step 0.5 appears before step 1 (intra-wave overlap check)', () => {
    const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const forEachIdx = workflow.indexOf('**For the wave:**');
    const refIdx = workflow.indexOf('execute-phase-wave-guard.md');
    const step1Idx = workflow.indexOf('1. **Intra-wave', forEachIdx);
    assert.ok(refIdx !== -1, 'wave-guard @-reference must exist');
    assert.ok(step1Idx !== -1, 'step 1 (intra-wave overlap check) must exist');
    assert.ok(refIdx < step1Idx, 'wave-guard @-reference must appear before step 1');
  });

  // #2652: previously required `RUNTIME = "claude"`, encoding the pre-#2584 premise
  // that worktree isolation is Claude-specific. #2584 replaced that with the
  // negotiated dispatch.isolation capability — Cursor declares harness-worktree too,
  // and the harness fork-base caching this guard exists for is a property of the
  // isolation model, not of the runtime name.
  test('step 0.5 guards on the negotiated capability, not a runtime id', () => {
    const content = fs.readFileSync(WAVE_GUARD_PATH, 'utf-8');
    assert.ok(
      content.includes('ISOLATION') && content.includes('harness-worktree'),
      'step 0.5 must guard on ISOLATION = harness-worktree'
    );
    assert.ok(
      !/\[\s*"\$RUNTIME"\s*=/.test(content),
      'step 0.5 must NOT branch on a RUNTIME literal (#2584/#2652)'
    );
    assert.ok(
      content.includes('ISOLATION=none'),
      'degrade must clear ISOLATION as well as USE_WORKTREES — dispatch reads ISOLATION (#2652)'
    );
  });

  test('step 0.5 explains root cause: wave merges advance HEAD past origin/HEAD', () => {
    const content = fs.readFileSync(WAVE_GUARD_PATH, 'utf-8');
    assert.ok(content.includes('origin/HEAD'), 'step 0.5 must name origin/HEAD as the stale fork base');
  });

  test('step 0.5 cross-references #683 for worktree.baseRef configuration', () => {
    const content = fs.readFileSync(WAVE_GUARD_PATH, 'utf-8');
    assert.ok(content.includes('#683'), 'step 0.5 must cross-reference #683');
  });

  test('step 0.5 mentions worktree.baseRef:"head" as permanent fix', () => {
    const content = fs.readFileSync(WAVE_GUARD_PATH, 'utf-8');
    assert.ok(
      content.includes('worktree.baseRef') && content.includes('head'),
      'step 0.5 must mention worktree.baseRef:"head"'
    );
  });
});

describe('execute-phase: between-wave manifest reset (#1369, #3384)', () => {
  test('between-wave reference file exists', () => {
    assert.ok(fs.existsSync(BETWEEN_WAVE_PATH), 'references/execute-phase-between-wave-reset.md should exist');
  });

  test('workflow contains @-reference pointer to between-wave-reset', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(
      content.includes('execute-phase-between-wave-reset.md'),
      'execute-phase.md must have an @-reference to execute-phase-between-wave-reset.md'
    );
  });

  test('step 7c exists with between-wave manifest reset (#1369)', () => {
    const content = fs.readFileSync(BETWEEN_WAVE_PATH, 'utf-8');
    assert.ok(
      content.includes('7c.') && content.includes('Between-wave manifest reset'),
      'execute-phase-between-wave-reset.md must have step 7c "Between-wave manifest reset"'
    );
  });

  test('step 7c unsets WAVE_WORKTREE_MANIFEST between waves', () => {
    const content = fs.readFileSync(BETWEEN_WAVE_PATH, 'utf-8');
    assert.ok(content.includes('unset WAVE_WORKTREE_MANIFEST'), 'step 7c must unset WAVE_WORKTREE_MANIFEST');
  });

  test('step 7c references #1369 and #3384 for traceability', () => {
    const content = fs.readFileSync(BETWEEN_WAVE_PATH, 'utf-8');
    assert.ok(content.includes('#1369'), 'step 7c must reference #1369');
    assert.ok(content.includes('#3384'), 'step 7c must reference #3384');
  });

  test('step 7c runs the mode-threaded base-check and does NOT re-assert set-baseref (#3659)', () => {
    // The former pin required the set-baseref re-assert, whose stated mechanism
    // (#1369: "so the Claude Code harness re-reads the live HEAD") was fiction at
    // the time (#48; upstream claude-code#44965). The harness honors the setting
    // now (#4588), but the re-assert stays dead for its own reason: a setting
    // already in place needs no re-write between waves, and one deliberately
    // absent must not be re-imposed. The between-wave re-check threads --mode.
    const content = fs.readFileSync(BETWEEN_WAVE_PATH, 'utf-8');
    assert.ok(content.includes('worktree.base-check --mode "$ISOLATION"'),
      'step 7c must thread the isolation mode through the base-check');
    assert.ok(!content.includes('worktree.set-baseref'),
      'step 7c must not re-assert set-baseref — a re-write between waves changes nothing (#3659/#4588)');
  });

  test('step 7c appears after step 7b and before step 8 in the wave loop', () => {
    const ref = fs.readFileSync(BETWEEN_WAVE_PATH, 'utf-8');
    const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const idx7b = ref.indexOf('7b.');
    const idx7c = ref.indexOf('7c.');
    const refPtr = workflow.indexOf('execute-phase-between-wave-reset.md');
    const idx8 = workflow.indexOf('8. **Execute checkpoint', refPtr);
    assert.ok(idx7b !== -1, 'step 7b must exist in between-wave reference file');
    assert.ok(idx7c !== -1, 'step 7c must exist in between-wave reference file');
    assert.ok(idx8 !== -1, 'step 8 must exist in execute-phase.md after the between-wave @-reference');
    assert.ok(idx7b < idx7c, 'step 7c must appear after step 7b');
    assert.ok(refPtr < idx8, 'between-wave @-reference must appear before step 8');
  });

  // #2652: see the step 0.5 note above — migrated from the runtime-name premise to
  // the negotiated dispatch.isolation capability.
  test('step 7c guards on the negotiated capability, not a runtime id', () => {
    const content = fs.readFileSync(BETWEEN_WAVE_PATH, 'utf-8');
    assert.ok(
      content.includes('ISOLATION') && content.includes('harness-worktree'),
      'step 7c must guard on ISOLATION = harness-worktree'
    );
    assert.ok(
      !/\[\s*"\$RUNTIME"\s*=/.test(content),
      'step 7c must NOT branch on a RUNTIME literal (#2584/#2652)'
    );
    assert.ok(
      content.includes('ISOLATION=none'),
      'degrade must clear ISOLATION as well as USE_WORKTREES — dispatch reads ISOLATION (#2652)'
    );
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3096-ai-integration-phase-parallel-race.test.cjs — consolidation epic #1969 (B4 #1973)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3096-ai-integration-phase-parallel-race (consolidation epic #1969 B4 #1973)", () => {
'use strict';
// allow-test-rule: source-text-is-the-product (see #3096)
// Reads product workflow markdown (ai-integration-phase.md) to verify
// structural ordering contract.

// Regression guard for bug #3096.
//
// ai-integration-phase.md listed Steps 7+8 (gsd-ai-researcher +
// gsd-domain-researcher) without an explicit sequential ordering constraint.
// An orchestrator optimizing for speed could reasonably parallelize them
// since the sections appeared disjoint. When parallelized, gsd-domain-researcher's
// Write call at finalization replaced the whole AI-SPEC.md file with its
// in-memory copy (pre-researcher state), silently overwriting Sections 3/4.
//
// Confirmed at 40% incidence rate on a real run (2 of 5 worktree agents hit it).
// Recovery cost: one extra ai-researcher dispatch (~18 min wall).
//
// Fix:
//   1. Explicit "MUST run sequentially" note on Steps 7 and 8
//   2. Edit-only tool discipline injected into both agent prompts

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(
  path.join(ROOT, 'gsd-core', 'workflows', 'ai-integration-phase.md'),
  'utf8',
);

describe('bug #3096: ai-integration-phase sequential ordering and Edit-only discipline', () => {
  test('Step 7 documents sequential ordering requirement', () => {
    assert.ok(
      src.includes('sequentially') || src.includes('sequential'),
      'Steps 7+8 ordering note is missing — parallel dispatch race can recur',
    );
  });

  test('Step 7 gsd-ai-researcher prompt includes Edit-only tool discipline', () => {
    // The discipline block must appear before </objective> for gsd-ai-researcher
    const step7Idx = src.indexOf('## 7. Spawn gsd-ai-researcher');
    const step8Idx = src.indexOf('## 8. Spawn gsd-domain-researcher');
    assert.ok(step7Idx !== -1, 'Step 7 not found');
    assert.ok(step8Idx !== -1, 'Step 8 not found');
    const step7Block = src.slice(step7Idx, step8Idx);
    assert.ok(
      step7Block.includes('Edit tool') && step7Block.includes('NEVER use Write'),
      'Step 7 agent prompt missing Edit-only tool discipline',
    );
  });

  test('Step 8 gsd-domain-researcher prompt includes Edit-only tool discipline', () => {
    const step8Idx = src.indexOf('## 8. Spawn gsd-domain-researcher');
    const step9Idx = src.indexOf('## 9. Spawn gsd-eval-planner');
    assert.ok(step8Idx !== -1, 'Step 8 not found');
    assert.ok(step9Idx !== -1, 'Step 9 not found');
    const step8Block = src.slice(step8Idx, step9Idx);
    assert.ok(
      step8Block.includes('Edit tool') && step8Block.includes('NEVER use Write'),
      'Step 8 agent prompt missing Edit-only tool discipline',
    );
  });

  test('Step 8 references the wait instruction', () => {
    const step8Idx = src.indexOf('## 8. Spawn gsd-domain-researcher');
    const step9Idx = src.indexOf('## 9. Spawn gsd-eval-planner');
    const step8Block = src.slice(step8Idx, step9Idx);
    assert.ok(
      step8Block.includes('Wait') || step8Block.includes('wait') || step8Block.includes('complete'),
      'Step 8 does not instruct orchestrator to wait for Step 7',
    );
  });
});
  });
}

// ─── Issue #3210: auto-mode carve-out exempts precondition-unmet checkpoints ─
//
// The checkpoint_handling auto-spawn rule dispatched on checkpoint type alone;
// a checkpoint returned because a task's <precondition> was unmet would have
// been auto-approved with a synthetic "approved" — re-approving the very
// checkpoint the executor refused to auto-approve (it reports Gate:
// blocking-human). This file owns the execute-phase.md host-workflow contract.

describe('issue #3210: execute-phase auto-mode carve-out exempts precondition-unmet checkpoints', () => {
  test('the checkpoint_handling auto-spawn rule names precondition-unmet checkpoints', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const open = content.indexOf('<step name="checkpoint_handling">');
    assert.ok(open !== -1, 'checkpoint_handling step not found');
    const close = content.indexOf('</step>', open);
    const step = content.slice(open, close);
    const splitLines = require('../gsd-core/bin/lib/text-lines.cjs').splitLines;
    const carveOut = splitLines(step).find((l) => l.includes('Carve-out'));
    assert.ok(carveOut, 'checkpoint_handling must keep the blocking-human carve-out');
    assert.match(
      carveOut,
      /precondition/i,
      'the auto-mode carve-out must state that a precondition-unmet checkpoint reports ' +
      'blocking-human and is never auto-approved (#3210)'
    );
  });
});

// ─── #3684 — verified-but-never-marked-complete resume ───────────────────────
//
// #2868 covered stranding BEFORE verification; the symmetric gap one step later
// (VERIFICATION.md written, run died before update_roadmap) made condition 3's
// "genuinely finished" bullet exit cleanly forever — the phase stays verified on
// disk but permanently unticked, with update_roadmap / auto_copy_learnings /
// close_phase_todos / the transition handoff never running. The fix: that branch
// reads the ROADMAP's own completion marker (roadmap.analyze's roadmap_complete —
// the #2245-hardened, #3537-padding-tolerant read; NEVER a completion report
// field, which #3685 shows can claim a write that didn't happen) and resumes at
// update_roadmap when the marker is unticked, without redoing verification.

describe('execute-phase workflow: #3684 verified-unmarked resume', () => {
  function stepText() {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const start = content.indexOf('<step name="discover_and_group_plans">');
    const end = content.indexOf('</step>', start);
    return content.slice(start, end);
  }

  test('condition 3 reads the roadmap marker, not VERIFY_STATUS alone', () => {
    const step = stepText();
    assert.ok(
      /roadmap\.analyze/.test(step),
      'the finished branch must query roadmap.analyze for the completion marker',
    );
    assert.ok(
      /roadmap_complete/.test(step),
      'the finished branch must read roadmap_complete — the authoritative checkbox state',
    );
    // Report fields may be NAMED in the prohibition prose — what is
    // forbidden is reading them as the signal (a command/jq consumption).
    const branchBash = step.split('\n').filter((l) => /jq|gsd_run|pick/.test(l)).join('\n');
    assert.ok(
      !/roadmap_updated|state_updated/.test(branchBash),
      'completion report fields must never be READ as the already-complete signal (#3685)',
    );
  });

  test('verified-unmarked resume continues at update_roadmap', () => {
    const step = stepText();
    // #5118: the arm is keyed on `passed` — the old `≠ missing` arm collapsed
    // gaps_found / human_needed / unparseable into "verified" (#4765).
    // #6096: the arm is the `update-roadmap` decision, which the code computes from a fresh `passed` report and
    // an unmarked phase (the #6096 block of tests/verification-status.test.cjs pins the computation).
    const anchor = '**`update-roadmap`**';
    assert.ok(step.includes(anchor), 'the verified-unmarked arm must be the update-roadmap decision');
    const branch = step.slice(step.indexOf(anchor));
    assert.ok(
      branch.includes('update_roadmap'),
      'the unmarked-resume branch must continue at update_roadmap',
    );
    assert.ok(
      /not.*redo|do not redo|without redoing|verification already|already exists/i.test(branch),
      'the branch must state verification is not redone',
    );
    assert.ok(
      branch.includes('#3684'),
      'the branch must cite #3684',
    );
  });

  test('genuinely-finished exit and the 2868 branch are unchanged', () => {
    const step = stepText();
    assert.ok(
      step.includes('"No matching incomplete plans"'),
      'the genuinely-finished clean exit text stays',
    );
    assert.ok(
      /`VERIFY_STATUS == missing`/.test(step),
      'the #2868 missing-verification branch stays',
    );
    assert.ok(
      step.includes('resuming at the phase gates (#2868)'),
      'the #2868 resume message stays byte-recognizable',
    );
  });

  function buildStrandedFixture(t, { ticked }) {
    const proj = createTempProject('gsd-3684-');
    t.after(() => cleanup(proj));
    const phaseDir = path.join(proj, '.planning', 'phases', '01-alpha');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, 'P001-PLAN.md'), [
      '---', 'wave: 1', 'objective: Do the thing', 'autonomous: true', 'depends_on: []', '---', '',
      '# Plan 001', '', '<objective>Do the thing</objective>', '', '<task>Do it</task>',
    ].join('\n'));
    fs.writeFileSync(path.join(phaseDir, 'P001-SUMMARY.md'), '# Summary\nDone.\n');
    fs.writeFileSync(path.join(phaseDir, '01-alpha-VERIFICATION.md'), [
      '---', 'status: passed', '---', '', '# Verification', '', 'PASS',
    ].join('\n'));
    // Heading-shaped ROADMAP (analyze's parser keys on "### Phase N:" under
    // a sections heading); the checkbox line carries the marked-complete
    // marker roadmap_complete reads (- [x]/**Phase 1** vs - [ ]).
    fs.writeFileSync(path.join(proj, '.planning', 'ROADMAP.md'), [
      '# Roadmap v1.0', '', '## Phases', '',
      '### Phase 1: Alpha', '**Goal:** First phase', '',
      `- [${ticked ? 'x' : ' '}] **Phase 1: Alpha** - First phase`, '',
    ].join('\n'));
    return { proj, phaseDir };
  }

  test('routing queries yield passed + unmarked on the stranded fixture', (t) => {
    const { proj } = buildStrandedFixture(t, { ticked: false });
    const verify = runGsdTools(`verification status ${path.join(proj, '.planning', 'phases', '01-alpha')} --pick status`, proj);
    const analyze = runGsdTools(['roadmap.analyze', '--json'], proj);
    assert.ok(analyze.success, `roadmap.analyze should succeed: ${analyze.error}`);
    const phases = JSON.parse(analyze.output).phases || [];
    const p1 = phases.find((p) => String(p.number) === '1');
    assert.ok(p1, `phase 1 should appear in analyze output: ${JSON.stringify(phases)}`);
    assert.equal(p1.roadmap_complete, false, 'unticked checkbox must read as not complete');
    // The step's decision inputs: VERIFY_STATUS != missing AND !PHASE_MARKED →
    // the #3684 resume route, not the finished exit.
    assert.ok(verify.success, `verification status query should succeed: ${verify.error}`);
    assert.notEqual(String(verify.output).trim(), 'missing', 'the stranded fixture has a verification artifact');
  });

  test('routing queries yield marked after completion', (t) => {
    const { proj } = buildStrandedFixture(t, { ticked: true });
    const analyze = runGsdTools(['roadmap.analyze', '--json'], proj);
    const phases = JSON.parse(analyze.output).phases || [];
    const p1 = phases.find((p) => String(p.number) === '1');
    assert.ok(p1, 'phase 1 should appear');
    assert.equal(p1.roadmap_complete, true, 'ticked checkbox must read as complete');
  });

  test('phase.complete is idempotent on the already-complete fixture', (t) => {
    const { proj } = buildStrandedFixture(t, { ticked: false });
    const first = runGsdTools('phase complete 1', proj);
    assert.ok(first.success, `first completion should succeed: ${first.error}`);
    const roadmapAfterFirst = fs.readFileSync(path.join(proj, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(/\[x\]/.test(roadmapAfterFirst), 'first completion ticks the checkbox');
    const second = runGsdTools('phase complete 1', proj);
    assert.ok(second.success, 'second completion should succeed (no-op)');
    const roadmapAfterSecond = fs.readFileSync(path.join(proj, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.equal(roadmapAfterSecond, roadmapAfterFirst, 'second run must leave ROADMAP byte-identical (criterion 3)');
  });
});

describe('execute-phase workflow: #3684 review findings — join normalization', () => {
  const WORKFLOW_JQ_RE = /PHASE_MARKED=\$\(echo "\$ANALYZE"\|jq -r --arg p "\$PHASE_NUMBER" '([^']+)'\|head -1\)/;

  function extractWorkflowJq() {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    const m = content.match(WORKFLOW_JQ_RE);
    assert.ok(m, 'the workflow must carry the PHASE_MARKED jq line');
    return m[1];
  }

  test('the join key is padding-normalized on both sides (drifted shapes route correctly)', (t) => {
    // The join must tolerate the real-world drift every other resolver in the
    // pipeline tolerates (#3537/#3572/#2528): directory token "01" vs ROADMAP
    // heading "1" and vice versa. An exact-string compare misroutes a
    // verified AND ticked phase into the resume branch forever — the same
    // "permanently stuck" shape #3684 exists to fix, one level up.
    const jqFilter = extractWorkflowJq();
    assert.ok(
      /sub\("\^0\+\(\?=\[0-9\]\)";""\)/.test(jqFilter),
      `the jq must strip leading zeros on both sides: ${jqFilter}`,
    );

    const proj = createTempProject('gsd-3684-pad-');
    t.after(() => cleanup(proj));
    const phaseDir = path.join(proj, '.planning', 'phases', '01-alpha');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, 'P001-SUMMARY.md'), '# Summary\n');
    // Heading UNPADDED while the directory token is PADDED — the drifted shape.
    fs.writeFileSync(path.join(proj, '.planning', 'ROADMAP.md'), [
      '# Roadmap v1.0', '', '## Phases', '',
      '### Phase 1: Alpha', '**Goal:** g', '',
      '- [x] **Phase 1: Alpha** - done', '',
    ].join('\n'));

    const analyze = runGsdTools('roadmap.analyze --json', proj);
    assert.ok(analyze.success, `roadmap.analyze should succeed: ${analyze.error}`);
    // Evaluate the extracted filter's join semantics via a node mirror of
    // `sub("^0+(?=[0-9])";"")` — the bench hosts no jq binary, so the
    // filter string itself is pinned structurally above and its normalization
    // semantics are replayed here against real analyze output.
    const stripPad = (s) => String(s).replace(/^0+(?=[0-9])/, '');
    const phases = JSON.parse(analyze.output).phases || [];
    const evalJoin = (p) => {
      const hit = phases.find((ph) => stripPad(ph.number ?? ph.phase_number) === stripPad(p));
      return hit ? String(hit.roadmap_complete) : '';
    };
    // $p as init derives it (directory token "01") and the unpadded form —
    // both must find the ticked phase under the unpadded heading.
    for (const p of ['01', '1']) {
      assert.equal(evalJoin(p), 'true', `padded $p=${p} must match the unpadded heading`);
    }
  });

  test('idempotency row carries STATE.md and tolerates only the last_updated delta', (t) => {
    // Criterion 3 says "no observable change to roadmap OR tracked progress
    // state". The ROADMAP half is byte-identity; the STATE half legitimately
    // touches only last_updated (the transition runs unconditionally — the
    // triage's own empirical finding). Assert both halves explicitly.
    const proj = createTempProject('gsd-3684-state-');
    t.after(() => cleanup(proj));
    const phaseDir = path.join(proj, '.planning', 'phases', '01-alpha');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, 'P001-PLAN.md'), [
      '---', 'wave: 1', 'objective: x', 'autonomous: true', 'depends_on: []', '---', '', '# P', '',
      '<objective>x</objective>', '', '<task>t</task>',
    ].join('\n'));
    fs.writeFileSync(path.join(phaseDir, 'P001-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(phaseDir, '01-alpha-VERIFICATION.md'), '---\nstatus: passed\n---\n');
    fs.writeFileSync(path.join(proj, '.planning', 'ROADMAP.md'), [
      '# Roadmap v1.0', '', '## Phases', '',
      '### Phase 1: Alpha', '**Goal:** g', '',
      '- [ ] **Phase 1: Alpha** - todo', '',
    ].join('\n'));
    fs.writeFileSync(path.join(proj, '.planning', 'STATE.md'), [
      '---', 'current_phase: 1', 'current_phase_name: Alpha', 'status: executing', '',
      'last_updated: 2026-01-01', '---', '', '# STATE', '',
    ].join('\n'));

    const first = runGsdTools('phase complete 1', proj);
    assert.ok(first.success, `first completion should succeed: ${first.error}`);
    const roadmap1 = fs.readFileSync(path.join(proj, '.planning', 'ROADMAP.md'), 'utf-8');
    const state1 = fs.readFileSync(path.join(proj, '.planning', 'STATE.md'), 'utf-8');
    assert.ok(/\[x\]/.test(roadmap1), 'first completion ticks the checkbox');

    const second = runGsdTools('phase complete 1', proj);
    assert.ok(second.success, 'second completion should succeed');
    const roadmap2 = fs.readFileSync(path.join(proj, '.planning', 'ROADMAP.md'), 'utf-8');
    const state2 = fs.readFileSync(path.join(proj, '.planning', 'STATE.md'), 'utf-8');
    assert.equal(roadmap2, roadmap1, 'ROADMAP byte-identical on re-run');
    // Characterized delta (empirically pinned): a re-run never rewrites or
    // removes existing STATE content — it may only refresh the last_updated
    // stamp and ADD metrics keys the first run withheld (percent: the #3318
    // withhold lifts once the scope reads complete). Assert state2 is an
    // ordered superset of state1 modulo the stamp.
    const keep = (s) => s.split('\n').filter((l) => !/^last_updated:/.test(l));
    const lines1 = keep(state1);
    const lines2 = keep(state2);
    let i2 = 0;
    for (const line of lines1) {
      const at = lines2.indexOf(line, i2);
      assert.ok(at !== -1, `re-run must not rewrite STATE content; missing after ${i2}: ${line}`);
      i2 = at + 1;
    }
  });
});

// ── #4218: a live executor must not be steered or cut short ──────────────────
//
// allow-test-rule: source-text-is-the-product (#4218) — the workflow .md IS
// the instruction the orchestrator executes; its text is the artifact under test.
//
// Reported on Codex: an executor with recent RED/GREEN/REFACTOR commits and
// passing verification had not yet written its SUMMARY because it was finishing
// closeout. The parent saw no local OS test/build process, inferred an "idle
// tail", and sent "Finalize immediately" into a working child. In CLI runs the
// same inference interrupted an executor before GREEN, leaving a RED commit and
// an uncommitted edit.
//
// The policy lives in a step fragment: execute-phase.md is 77 bytes under the
// frozen #1168 ceiling, and "extract, not bump" is the repo's stated remedy.
describe('execute-phase: stall surveillance must not steer a working executor (#4218)', () => {
  const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
  const FRAGMENT_PATH = path.join(
    __dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'executor-progress-policy.md');
  const fragment = fs.existsSync(FRAGMENT_PATH) ? fs.readFileSync(FRAGMENT_PATH, 'utf-8') : '';

  test('the host routes to the policy before treating an executor as stalled', () => {
    assert.match(workflow, /A working executor is never steered \(#4218\)/,
      'the verdict must be visible where the orchestrator decides, not only in the fragment');
    assert.match(workflow, /time WITHOUT\s{1,10}PROGRESS, not total runtime/,
      'the threshold definition is the correction — it belongs in the host');
    assert.match(workflow, /before sending it\s{1,10}any message/,
      'the steering prohibition must be reachable before a message is sent, not after');
    assert.match(workflow, /execute-phase\/steps\/executor-progress-policy\.md/,
      'the host must point at the policy fragment');
  });

  test('the stall threshold is a period without progress, not a maximum runtime', () => {
    assert.ok(fragment.length > 0, 'execute-phase/steps/executor-progress-policy.md must exist');
    assert.match(fragment, /period \*\*without meaningful progress\*\*/,
      'the threshold must be defined by absence of progress');
    assert.match(fragment, /not a maximum\s{1,10}total runtime/,
      'a long-but-progressing plan must not be treated as stalled');
    assert.match(fragment, /from the LAST sign of progress, not from dispatch/,
      'measuring from dispatch is what turns a slow plan into a false stall');
  });

  test('commits + missing SUMMARY + recent activity resolves to KEEP WAITING', () => {
    assert.match(fragment, /KEEP\s{1,10}WAITING/, 'the verdict for a working executor must be explicit');
    assert.match(fragment, /Do not steer it, do not interrupt it, do not re-dispatch it/,
      'all three interventions the report describes must be named and forbidden');
  });

  test('urgency and finalization messages are forbidden outright', () => {
    assert.match(fragment, /Never inject urgency or finalization instructions into a live executor/,
      'the prohibition must be stated as a rule, not implied');
    assert.match(fragment, /Finalize immediately/,
      'the reported message must be named so it cannot be read as permitted');
  });

  test('a missing local OS process is not evidence of idleness', () => {
    assert.match(fragment, /absence of a local OS test\/build process is NOT idleness/,
      'the false signal the orchestrator acted on must be ruled out by name');
    assert.match(fragment, /A process listing is not one of them/,
      'the workflow must say which signals DO count, and that a process listing is not one');
  });

  test('the only sanctioned stop is the existing user-facing pause', () => {
    assert.match(fragment, /the pause in step 3 is the only route/,
      'stopping an executor must stay a user decision, not an orchestrator nudge');
    assert.match(fragment, /`kill and retry` is a\s{1,10}clean restart — not a nudge/,
      'the distinction between restarting and steering must be explicit');
  });

  test('the worktree-recovery arm moved with the policy, not left duplicated', () => {
    assert.match(fragment, /If a stalled executor ran in an isolated worktree/,
      'the recovery arm belongs with the stop policy it qualifies');
    assert.match(fragment, /worktree-recovery-policy\.md/,
      'it must still hand off to the worktree policy');
    assert.ok(
      !/kill and switch to inline execution` edits the primary checkout/.test(workflow),
      'the host must not keep a second copy of the arm that moved',
    );
    // The #3212 recovery options themselves stay in the host — tests/config.test.cjs
    // pins them there.
    for (const option of ['continue waiting', 'kill and retry', 'kill and switch to inline execution']) {
      assert.ok(workflow.includes(option), `the host must still offer "${option}"`);
    }
  });
});

/**
 * #5966: a plain run (no --wave) re-reads phase-plan-index at each wave boundary.
 *
 * Before this, step 1 read the index once and ready-wave-gate.md forbade dispatching a
 * not-ready plan "in this run", while the partial-wave footer ("Continue remaining
 * waves"), 2b ("the executor wave loop dispatches every ready plan of the earliest
 * ready wave onward") and step 9 ("Proceed to next wave.") implied the run crosses
 * into waves whose plans became ready mid-run. These rows pin the written refresh:
 * scope fixed at the first read, the re-read at step 9, its stop conditions, the
 * dispatch path it reuses, and the plain-run stop rule that keeps a stopped run out
 * of phase verification.
 */
describe('execute-phase workflow: #5966 wave-boundary refresh', () => {
  const STEPS_DIR = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps');
  const read = (p) => fs.readFileSync(p, 'utf-8');
  const flat = (text) => text.replace(/\s+/g, ' ');
  const workflow = () => read(WORKFLOW_PATH);
  const refresh = () => read(path.join(STEPS_DIR, 'wave-refresh.md'));
  const gate = () => read(path.join(STEPS_DIR, 'ready-wave-gate.md'));
  const partial = () => read(path.join(STEPS_DIR, 'partial-wave.md'));

  function stepBlock(content, name) {
    const open = `<step name="${name}">`;
    const start = content.indexOf(open);
    assert.ok(start >= 0, `step ${name} should exist`);
    const end = content.indexOf('</step>', start);
    assert.ok(end > start, `step ${name} should be closed`);
    return content.substring(start, end + '</step>'.length);
  }

  test('#5966 row 1: the readiness rule is scoped to the read, not the run', () => {
    const text = flat(gate());
    assert.ok(!/never be dispatched in this run/.test(text),
      'the run-scoped wording is what forbade the refresh');
    assert.match(text, /never be dispatched before the read that finds its dependencies complete/,
      'the rule keeps its strictness, scoped to the read that finds the dependencies complete');
    assert.match(text, /The run stops at the waiting condition when nothing is ready, at step 1 or at a refresh/,
      'the fail-closed paragraph must not read as "a not-ready plan ends the run"');
    assert.match(text, /An inline run has `--interactive` or Copilot's `COPILOT_SEQUENTIAL`\. It reads the index again only to end \(`execute-phase\/steps\/inline-run-end\.md`\), so there a not-ready plan waits for the next run/,
      'an inline run never reads wave-refresh.md, so the gate must not promise it that read');
  });

  test('#5966 row 2: step 9 reads the refresh fragment when no wave filter is set', () => {
    const step = stepBlock(workflow(), 'execute_waves');
    const nine = step.substring(step.indexOf('9. **Proceed to next wave.**'));
    assert.ok(nine.startsWith('9. **Proceed to next wave.**'), 'step 9 should exist');
    assert.match(nine, /Without `WAVE_FILTER`, or if a failure is unresolved, read and follow `execute-phase\/steps\/wave-refresh\.md`/,
      'a plain run must reach the refresh at step 9; --wave keeps partial-wave.md');
    assert.match(flat(refresh()), /A plain run here is one without `--wave` or `--interactive`/);
    assert.match(flat(refresh()), /`--interactive` runs plans inline instead of `execute_waves`\. So does a Copilot run that takes `check_interactive_mode`'s inline path \(`COPILOT_SEQUENTIAL`\)\. Neither reads this fragment, so they record no `RUN_SCOPE`/,
      '--interactive and the Copilot inline path keep their meaning');
    assert.match(flat(stepBlock(workflow(), 'check_interactive_mode')), /plans run sequentially \*\*inline\*\* \(no subagent spawning, ignoring wave grouping\)/,
      'the host still sends --interactive inline, away from execute_waves');
  });

  test('#5966 row 3: step 1 fixes the run scope, not-ready and blocked plans included', () => {
    const step = stepBlock(workflow(), 'discover_and_group_plans');
    assert.match(step, /\*\*Run scope:\*\* a run without `--wave`, `--interactive` or `COPILOT_SEQUENTIAL` records `RUN_SCOPE` here \(`execute-phase\/steps\/wave-refresh\.md`\)\./,
      'the original plan set must be recorded where the first read happens, and only by a run that can refresh');
    const text = flat(refresh());
    assert.match(text, /every incomplete plan in that first read that the `--gaps-only` filter \(when set\) keeps/,
      'a --gaps-only run keeps its gap-closure scope at every refresh');
    assert.match(text, /The `ready` and `blocked_by` values of a plan do not matter here/,
      'a plan that is not ready at the first read must be in scope, or no refresh could ever add it');
    assert.match(text, /A refresh never widens it/, 'the scope is fixed');
    assert.match(text, /A plan id that was not in that first read is never dispatched by this run/,
      'a plan added mid-run stays out of this run');
  });

  test('#5966 row 4: the refresh re-reads the index from the orchestrator worktree, inside the scope', () => {
    const text = refresh();
    assert.match(text, /\[ "\$\(git rev-parse --is-inside-work-tree 2>\/dev\/null\)" = true \] \|\| \{ .*exit 1; \}\nORCHESTRATOR_WT=\$\(gsd_run query project-context --raw\) \|\| exit\n\[ -n "\$ORCHESTRATOR_WT" \] \|\| \{ .*exit 1; \}\n/,
      'fenced blocks are separate shells: the re-read block must re-derive the root itself');
    assert.match(text, /case "\$\(git rev-parse --abbrev-ref HEAD 2>\/dev\/null\)" in agent-\*\|worktree-agent-\*\|worktree-wf_\*\) .*exit 1 ;; esac/,
      'the re-read must refuse inside an agent worktree, as the execute_waves guard does');
    assert.ok(!/ORCHESTRATOR_WT:-/.test(text), 'no fallback to the drifted cwd');
    assert.match(text, /PLAN_INDEX=\$\(cd "\$ORCHESTRATOR_WT" && gsd_run query phase-plan-index \$\{GSD_WS:\+--ws=\$\{GSD_WS##\* \}\} "\$\{PHASE_NUMBER\}"\)/);
    const t = flat(text);
    assert.match(t, /Give it the value step 1's read had: another one would read another set of plans\./,
      'the two reads must name the same workstream');
    assert.match(t, /Apply § Filtering from step 1 again, the #4628 readiness skip and the `blocked_by` skip included/,
      'readiness and the halted-plan skip still apply at every refresh');
    assert.match(t, /Keep only plans in `RUN_SCOPE`\./, 'the refresh stays inside the original scope');
    assert.match(t, /Drop every plan this run already dispatched/,
      'a failed plan the user continued past must not be re-dispatched by a refresh');
    assert.match(t, /Drop every plan that depends on a plan this run saw fail at step 6 or 7 and the user continued past\. The dependence can be direct or through another dropped plan\./,
      'a failed spot-check leaves a SUMMARY, which the index reads as complete; its dependents must still not run');
    assert.match(t, /So such a dependent reads `ready: true` with nothing unresolved: find it by its `depends_on`/,
      'depends_on is the only link left once the failed plan has a SUMMARY');
    assert.match(t, /Ignoring case, it names the first of these that exists: - the plan with that `id` - the plan whose phase and plan number it is \(`24-01` names `24-01-auth-hardening`, and `PROJ-24-01-auth` under a project code\) - the plan with that bare plan number \(`01`\)/,
      'the index prints a short form as written, so an id comparison alone misses it, and an id can open with a project code');
    assert.match(t, /An entry that fits more than one plan names each of them here/,
      'the index resolves such an entry to one plan and does not say which, so the refresh drops the dependent of either');
    assert.match(t, /From here on, a plan's JSON \(`id`, `files_modified` and the rest\) comes from this read, not step 1's/);
  });

  test('#5966 row 5: the stop conditions are written down, and checked before the re-read', () => {
    const text = flat(refresh());
    assert.match(text, /A checkpoint is still awaiting the user's response/, 'checkpoint stop');
    assert.match(text, /A failure is unresolved: a plan of the finished wave failed and no retry completed it\. A choice to continue at step 6 or 7 resolves it\./,
      'unresolved-failure stop, with its retry and Continue exceptions');
    assert.match(text, /Every plan of the finished wave failed and no retry completed one: `failure_handling`'s systemic stop\. Steps 6 and 7\.3 offer no Continue for such a wave\. Once a retry completes one of its plans, ask Continue\/Stop for each plan still failed before applying the condition above/,
      'the systemic all-failed stop agrees with failure_handling, and a retry that succeeded is not stopped');
    assert.ok(!/whatever was chosen/.test(text), 'the stop must not override a choice the user was offered');
    const host = flat(workflow());
    assert.match(host, /Ask "Retry plan\?", "Continue with remaining waves\?" \(not if the whole wave failed\) or "Stop"/,
      'step 6 must not offer a Continue the refresh cannot honour, and a user who wants no retry needs a choice');
    assert.match(host, /\*\*All agents in wave fail, retries too:\*\* Systemic issue: stop/,
      'failure_handling must not stop a wave whose retry succeeded');
    assert.match(host, /ask Continue\/Stop \(no Continue if the whole wave failed\)\./, 'nor step 7.3');
    assert.match(text, /Stop on no progress:\*\* the refreshed selection is empty while an incomplete plan in `RUN_SCOPE` remains/,
      'no-progress stop');
    assert.match(text, /so it can never select the same plans again/,
      'the approved "same plans as last time" case is closed by the dispatched-plan drop, and says so');
    assert.ok(text.indexOf('Stop instead of refreshing') < text.indexOf('PLAN_INDEX=$('),
      'checkpoint and failure stops are checked before the index is re-read');
  });

  test('#5966 row 6: a plain run that stops with incomplete plans never verifies or completes the phase', () => {
    const text = flat(refresh());
    assert.match(text, /Report every failed or incomplete plan in `RUN_SCOPE` by name with its reason/);
    assert.match(text, /Do NOT run `verify_phase_goal`, and do NOT mark the phase complete in ROADMAP or STATE/);
    assert.match(text, /headed `## Phase \{X\}: \{Name\} Execution Stopped` instead of `Execution Complete`/,
      'a stopped run must not print the "Execution Complete" heading');
    assert.match(text, /it replaces `aggregate_results` for this run/);
    assert.match(refresh(), /\n## Phase \{X\}: stopped with failed or incomplete plans\n\n\{failed or incomplete plan ids, each with its reason\}\n/,
      'a run stopped by a failed plan alone has no incomplete plan to list');
    assert.match(refresh(), /\n\/gsd:execute-phase \{phase\} \{gaps_flag\} \$\{GSD_WS\} +# Continue remaining waves once the reasons above are cleared\n/,
      'the stop footer re-runs the plain command, never a --wave form, and keeps --gaps-only');
    assert.match(text, /`\{gaps_flag\}` is `--gaps-only` when this run had it, and nothing otherwise/,
      'a gap-closure run must not be widened by its own footer');
    assert.match(text, /After it, add `--cross-ai` or `--no-cross-ai` when this run had one\./,
      'a run kept local must not be continued with the external command');
    assert.match(text, /Find each failed plan that wrote a `SUMMARY\.md`\. Look for the file: a stop at step 2 comes before the re-read, so the index in hand can be older\. Say in the report what the next run does: - It skips the plan\. Only a `status: blocked` SUMMARY reads as none, so that plan runs again\. - It dispatches the dependents this stop held back that nothing else blocks\. With `--wave`, those are only the ones in the wave it names\. A SUMMARY that says `status: halted` still holds them back\./,
      'the re-run the footer names builds on the failed plan, so the report must say so');
    assert.match(text, /To execute the plan again first, the user deletes its `SUMMARY\.md` before re-running \(and commits the deletion when `\.planning\/` is tracked\)\. If the plan has commits, they are still there\. `safe_resume_gate` checks only the active incomplete plan, once, before step 1\. It offers `re-execute from scratch` for that one when it finds production commits of the plan and no external job for it\. For any other plan without an external job, the user reverts its commits first, or it runs on top of them without a prompt\./,
      'the prompt comes for one plan, so the report must not promise it for every failed plan');
    assert.match(flat(stepBlock(workflow(), 'safe_resume_gate')), /derive `CURRENT_PLAN_ID` from the active incomplete plan in `INIT`/, 'control: the gate checks one plan');
    assert.match(flat(stepBlock(workflow(), 'safe_resume_gate')), /If production commits exist and `SUMMARY\.md is missing`/, 'control: a commit that only deletes the SUMMARY is not enough');
    assert.match(text, /Present the footer below, then exit: skip the rest of `execute-phase\.md`/,
      'the stop must end the run, not fall back into the host flow');
    const content = workflow();
    const sectionEnd = content.indexOf('<!-- /gsd:section -->', content.indexOf('<!-- gsd:section id="partial-wave"'));
    const guard = content.indexOf('A run stopped by `wave-refresh.md` or `ready-wave-gate.md` stops here');
    assert.ok(sectionEnd >= 0 && guard > sectionEnd,
      'the host stop must sit outside the --wave-gated partial-wave section, or a plain run never reads it');
    assert.ok(guard < content.indexOf('<step name="verify_phase_goal">'),
      'the stop must come before verify_phase_goal');
    assert.match(flat(content.substring(guard, guard + 400)), /stops here: never run `verify_phase_goal`/);
  });

  test('#5966 row 7: the partial-wave text and its footer agree with the refresh', () => {
    const text = partial();
    assert.match(text, /\n\/gsd:execute-phase \{phase\} \{gaps_flag\} \$\{GSD_WS\} +# Continue remaining waves\n\/gsd:execute-phase \{phase\} --wave \{next\} \{gaps_flag\} \$\{GSD_WS\} +# Run the next wave explicitly\n/,
      'the footer still advertises the plain command, and neither command drops --gaps-only');
    assert.match(text, /with `--gaps-only` in place of `\{gaps_flag\}` when this run had it, and nothing otherwise\.\n {2}Add `--cross-ai` or `--no-cross-ai` after it when this run had one:/);
    assert.match(text, /A plain run re-reads at every wave boundary instead, and stops by the rule in `execute-phase\/steps\/wave-refresh\.md`/,
      'partial-wave must no longer read as the only re-read');
    assert.match(flat(refresh()), /This is the partial-wave rule \(`partial-wave\.md`\) applied to a plain run/);
  });

  test('#5966 row 8: 2b names the refresh as what adds newly ready plans, and its stop', () => {
    const text = gate().replace(/>\s*/g, '').replace(/\s+/g, ' ');
    assert.match(text, /The executor wave loop dispatches every ready plan of the earliest ready wave\. The wave-boundary refresh dispatches each later wave, and adds each plan whose dependencies complete during the run\. An inline run has no refresh\./,
      'the wave loop runs one wave per entry; "onward" told it to run step 1\'s later waves itself');
    assert.ok(!/earliest ready wave onward/.test(text), 'no wording that has the wave loop run later waves itself');
    assert.match(text, /A refresh that finds nothing ready stops by `wave-refresh\.md`'s rule, naming these plans in this report's form/,
      'one stop rule, not two reports for the same condition');
  });

  test('#5966 row 9: a refreshed wave takes step 1\'s dispatch path, limited to that wave', () => {
    const text = flat(refresh());
    assert.match(text, /First run the pre-wave dependency check on that wave's plans \(step 7b, `gsd-core\/references\/execute-phase-between-wave-reset\.md`\)\. In a plain run this is the only place it runs/,
      'the key-links check must see the plans the refresh actually dispatches');
    assert.match(flat(read(path.join(__dirname, '..', 'gsd-core', 'references', 'execute-phase-between-wave-reset.md'))), /^7b\. \*\*Pre-wave dependency check \(waves 2\+ only\):\*\* A run without `WAVE_FILTER` skips this here\. Step 5 of `wave-refresh\.md` runs it once, on the plans the refresh picked/,
      'step 7b itself must not run the check a second time in a plain run');
    assert.match(text, /\*\*Dispatch\*\* the earliest wave of the refreshed selection/, 'the earliest wave, never a later one');
    assert.match(text, /`cross_ai_delegation` over that wave's plans only/,
      'cross-AI delegation must not mark ready plans outside the refreshed wave (or outside RUN_SCOPE)');
    assert.match(text, /Then run `execute_waves` from its entry, the cwd-drift guard first/,
      're-entering execute_waves must not skip its first action');
    assert.match(text, /When delegation handles all of them, run this fragment again from step 1/);
    const delegation = flat(stepBlock(workflow(), 'cross_ai_delegation'));
    assert.match(delegation, /If that empties the list, a run without `--wave`, `--interactive` or `COPILOT_SEQUENTIAL` goes on to the wave-boundary refresh/,
      'a selection cross-AI handled entirely must still refresh, not fall through to verification');
  });

  test('#5966 row 10: a plan added mid-run keeps a finished scope out of verification', () => {
    const text = flat(refresh());
    assert.match(text, /Stop as below, naming the plan, when either holds: - The index lists an incomplete plan whose id was not in step 1's read\./,
      'the loop may only complete into verification when no incomplete plan is left in the phase from this run\'s view');
  });

  test('#5966 row 13: a failed plan the user continued past stops the run even when no plan is left incomplete', () => {
    const text = flat(refresh());
    const done = text.indexOf('**When the refreshed selection is empty and no incomplete plan in `RUN_SCOPE` remains**');
    assert.ok(done >= 0, 'the loop-done paragraph should exist');
    const paragraph = text.substring(done, text.indexOf('Otherwise continue to `aggregate_results` as before', done));
    assert.match(paragraph, /This run continued past a failed plan at step 6 or 7\. Its SUMMARY makes it complete to the index, and this run counts it failed/,
      'with no dependents left incomplete, nothing else stops a run that continued past a failed spot-check before verification');
    assert.match(text, /Every stop above ends here, the one for a failed plan the user continued past included\./);
    assert.match(flat(read(COMMANDS_DOC_PATH)), /if it stops with plans still incomplete, or after you continued past a failed plan, it names them, skips phase verification/);
  });

  test('#5966 row 15: execute_waves runs one wave per entry, so the refresh is the only way to a later wave', () => {
    const step = flat(stepBlock(workflow(), 'execute_waves'));
    assert.ok(!/Execute each selected wave in sequence/.test(step),
      'an outer loop over step 1\'s selection would dispatch a wave the refresh already ran');
    assert.match(step, /Execute the earliest selected wave\. Step 9 picks any next one \(#5966\)/);
    assert.ok(!/\*\*For each wave:\*\*/.test(step), 'the per-wave body must not read as a loop over step 1\'s waves');
    assert.match(step, /\*\*For the wave:\*\*/);
    const text = flat(refresh());
    assert.match(text, /`execute_waves` runs one wave each time it is entered\. Step 1's selection supplies the first, and this fragment supplies every later one\. So a plain run never goes back to a later wave of step 1's selection/);
    assert.match(text, /`\{N\}` is the number of waves this run has dispatched, the current one included\. `\{M\}` is `\{N\}` plus the waves after the current one in the selection it came from/,
      'the heartbeat total must not keep step 1\'s wave count after a refresh');
  });

  test('#5966 row 16: a selection cross-AI handled whole reaches the refresh without a wave, and step 2 has nothing to read', () => {
    const text = flat(refresh());
    assert.match(text, /When `cross_ai_delegation` sent you here instead, no executor ran\./,
      'the reconcile step must not assume the post-wave steps ran for a delegated selection');
    assert.match(text, /Steps 5, 5\.5, 5\.7, 5\.75 and 6 to 8 stay skipped/, 'row 29 pins the two steps that do run');
    assert.match(text, /A failed delegation never reaches this step: retry and skip resolve it first, and an abort goes directly to § When the run stops\. So step 2 has no checkpoint or failed plan to read, and the refresh goes on at step 3/);
    assert.match(flat(stepBlock(workflow(), 'cross_ai_delegation')), /Offer \*\*retry\*\* \/ \*\*skip\*\* \(falls back to the normal executor\) \/ \*\*abort\*\*/,
      'the host still resolves a failed delegation before the refresh');
  });

  test('#5966 row 29: a wave cross-AI handled whole passes the build and test gate before anything later starts', () => {
    const text = flat(refresh());
    const reconcile = text.substring(text.indexOf('1. **Reconcile first.**'), text.indexOf('2. **Stop instead of refreshing**'));
    assert.match(reconcile, /So every wave it handled whole must have been through the post-merge build and test gate\. Without that, a build broken in one wave goes unnoticed while later waves run on top of it\./);
    assert.match(reconcile, /With the work committed, run step 5\.6 and then step 5\.8 for each such wave that has not had them yet\. Do this before anything else here\./,
      'inside step 1, so ahead of the stop conditions, the re-read and the next dispatch');
    assert.match(reconcile, /`workflow\.post_merge_gate` still decides whether the gate runs its commands\. A failure gets step 5\.8's choices, as in any other wave\./);
    assert.match(text, /When delegation handles all of them, run this fragment again from step 1\. That puts the wave through the build and test gate before the next re-read\./,
      'a refreshed wave is gated too, not only step 1\'s selection');
    // When a later wave of step 1's selection is left for the normal executor, the refresh is not read before it runs, so the host says it as well.
    assert.match(flat(stepBlock(workflow(), 'cross_ai_delegation')), /Delegate in wave order: a wave handled whole runs steps 5\.6 and 5\.8 before anything later starts \(#5966\)\./,
      'the host is read whatever workflow.compact_content is; elaboration.md is not');
    const detail = flat(read(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'detail', 'elaboration.md')));
    assert.match(detail, /\*\*For each cross-AI plan \(sequentially, in wave order\):\*\*/);
    assert.match(detail, /\*\*When every selected plan of a wave has been handled here\*\* \(none left for the normal executor\): run step 5\.6 \(post-merge build & test gate\), then step 5\.8, of `execute_waves` for that wave\. Do this before the next cross-AI plan, the wave-boundary refresh or `execute_waves` starts/);
    const waves = flat(stepBlock(workflow(), 'execute_waves'));
    assert.match(waves, /5\.6\. \*\*Post-merge build & test gate:\*\*.*?Read and execute `gsd-core\/workflows\/execute-phase\/steps\/post-merge-gate\.md`/, 'control: 5.6 is the gate');
    assert.match(waves, /5\.8\. \*\*Handle test gate failures/, 'control: 5.8 handles its failures');
  });

  test('#5966 row 17: the run\'s scope and its four sets live in its context, and losing one stops the run', () => {
    const text = flat(refresh());
    assert.match(text, /keeps four more sets beside it: - The plans it has dispatched\. A plan whose delegation failed is not among them until the normal executor runs it\. - The plans it saw fail at step 6 or 7 that the user continued past\. - The plans the user chose to `mark-and-skip` at `safe_resume_gate`\. - The plans whose failed cross-AI delegation the user chose to `skip`\./);
    assert.match(text, /all four sets start empty/);
    assert.match(text, /All five live in this run's context, not on disk/);
    assert.match(text, /A resumed run \(`\/gsd:pause-work`, then `\/gsd:execute-phase` in a fresh session\) is a new run\. Its step 1 records a new `RUN_SCOPE`/);
    assert.match(text, /a plan a retry completed never enters the second set/,
      'the continued-past stop must not fire on a plan a retry completed');
    assert.match(text, /stop as below if `RUN_SCOPE` or any of the sets can no longer be stated\. Do not put an empty one in its place: an empty scope would read as/,
      'an empty scope reads as "nothing incomplete" and would continue into verification');
  });

  test('#5966 row 14: a stopped run leaves REQUIREMENTS.md for a later run\'s verification, and says so', () => {
    const text = flat(refresh());
    const stop = text.substring(text.indexOf('## When the run stops'));
    assert.match(stop, /Leave `REQUIREMENTS\.md` as the waves left it, and say so in the report when this run counts a plan failed/);
    assert.match(stop, /The mark stays until a later run reaches `verify_phase_goal`, whose `gaps_found` verdict reverts it \(`execute-phase-requirement-revert\.md`\)/);
  });

  test('#5966 row 11: failure handling no longer offers to attempt not-ready dependents', () => {
    const content = workflow();
    const fh = content.substring(content.indexOf('<failure_handling>'), content.indexOf('</failure_handling>'));
    assert.ok(fh.length > 0, 'failure_handling should exist');
    assert.ok(!/user chooses attempt or skip/.test(fh), '"attempt" meant dispatching a dependent whose predecessor failed');
    assert.match(flat(fh), /its dependents are never dispatched in this run \(#4628\)/);
    assert.match(flat(fh), /Unless a retry completes it, a plain run's refresh stops on them/,
      'a successful retry must not stop the run on dependents that became ready');
    assert.ok(!/continuing may cascade into dependent plan failures/.test(content),
      'step 7.3 must not imply continuing dispatches dependents of a failed plan');
    assert.match(flat(content), /Continuing never dispatches its dependents in this run \(#4628\)/);
  });

  test('#5966 row 12: COMMANDS.md states the plain-run behaviour and its exclusions', () => {
    const doc = flat(read(COMMANDS_DOC_PATH));
    assert.match(doc, /\*\*Waves \(#5966\):\*\* without `--wave` or `--interactive`, the run re-reads the plan index after each wave/);
    assert.match(doc, /On Copilot, which runs plans inline, a run does not re-read to dispatch further waves/);
    assert.match(doc, /If a failed plan wrote a `SUMMARY\.md`, that next run skips the plan and dispatches the plans that depend on it once nothing else holds them back, except that `status: halted` in the file holds those dependents back and `status: blocked` makes the plan run again\. To execute a skipped plan again, delete its `SUMMARY\.md` before re-running/,
      '"re-running continues" alone hides that it builds on the failed plan');
  });

  test('#5966 row 25: the user guide\'s wave diagram is followed by the run that stops before the Verifier', () => {
    const guide = read(path.join(__dirname, '..', 'docs', 'USER-GUIDE.md'));
    const section = guide.substring(guide.indexOf('### Execution Wave Coordination'), guide.indexOf('### Isolated-run Recovery'));
    assert.match(section, /A run that stops at a wave boundary never reaches the Verifier\. .*\(how-to\/execute-a-phase\.md#resume-a-stalled-execution\)/);
    assert.match(read(path.join(__dirname, '..', 'docs', 'how-to', 'execute-a-phase.md')), /\n## Resume a stalled execution\n/, 'the heading the link names');
  });

  test('#5966 row 18: every read of the index has a rule for an output that was cut', () => {
    assert.match(flat(refresh()), /If any of the output was cut or shortened, read that file to its end before filtering\. With no path printed, or that file gone, run the block again with its output sent to a file\./);
    const rule = /cut or shortened, run (?:the|that) block again with its output sent to a file(?: and r|\. R)ead the file to its end before filtering/;
    assert.match(flat(gate()), rule, 'step 1 reads its rules from ready-wave-gate.md');
    assert.match(flat(partial()), rule, 'the --wave re-read decides whether the phase goes on to verification');
  });

  test('#5966 row 19: the workflows that launch execute-phase end on a stopped run', () => {
    const WORKFLOWS = path.join(__dirname, '..', 'gsd-core', 'workflows');
    assert.match(flat(refresh()), /headed `## Phase \{X\}: \{Name\} Execution Stopped`/, 'the heading the callers read');
    const chain = flat(read(path.join(WORKFLOWS, 'plan-phase', 'steps', 'auto-advance-check.md')));
    const returns = chain.substring(chain.indexOf('**Handle execute-phase return:**'));
    assert.match(returns, /- \*\*EXECUTION STOPPED\*\* \(the report is headed `Execution Stopped`, or says the phase is stuck on a halted plan or waiting on incomplete predecessors: the phase was not verified\) → Stop chain\. Display the report, then the footer if it ends with one/);
    const auto = flat(read(path.join(WORKFLOWS, 'autonomous.md')));
    // step 1's `exit-blocked` and `exit-not-ready` print no `Execution Stopped` heading, and a retry of a stopped phase can end in either
    const reports = 'is headed `Execution Stopped`, or says the phase is stuck on a halted plan or waiting on incomplete predecessors';
    const stop = auto.indexOf('When execute-phase returns here, apply 3a\'s execute-phase stop rule: if it stopped before verification (`Execution Stopped`, stuck or waiting), go to handle_blocker with that report; no 3c.5 or 3d.');
    assert.ok(stop > auto.indexOf('**3c. Execute**') && stop < auto.indexOf('**3c.5. Code Review and Fix**'),
      'autonomous reads the stop after it executes and before it reviews and fixes a phase with incomplete plans');
    const gap = flat(read(path.join(WORKFLOWS, 'autonomous', 'steps', 'gap-closure.md')));
    const gapStop = gap.indexOf(`If its report ${reports}, go to handle_blocker with that report`);
    assert.ok(gapStop > gap.indexOf('Re-execute:') && gapStop < gap.indexOf('Re-read verification status:'),
      'a stopped gap closure must not read the verification status an earlier run left');
    // plan-phase launches execute-phase itself under --auto and `workflow.auto_advance`, so each step that runs it reads the stop too
    const discussed = auto.indexOf('If an execute-phase run stopped before verification (`Execution Stopped`, stuck or waiting), here or after 3b or 3c: go to handle_blocker with that report, with 3c as the failed step; no rerun, 3c.5 or 3d.');
    assert.ok(discussed >= 0 && discussed < auto.indexOf('**3a.5. UI Design Contract'), 'after the interactive discuss chain');
    const planned = auto.indexOf('If plan-phase\'s chain ran execute-phase and that stopped before verification (`Execution Stopped`, stuck or waiting), go to handle_blocker with that report; do not go on to 3c.');
    assert.ok(planned > discussed && planned < auto.indexOf('**3c. Execute**'), 'after plan-phase, before 3c would execute the phase again');
    assert.match(gap.substring(0, gap.indexOf('Re-execute:')), /If it went on to run execute-phase and that run stopped as described below, go to handle_blocker with its report and the re-execute step below as the failed step\./,
      'handle_blocker re-runs the failed step, and a partly executed phase must not be planned again');
    assert.ok(flat(read(path.join(WORKFLOWS, 'next.md'))).includes(`An execute-phase run in the chain stopped before verification (its report ${reports}): display the report, and do not re-invoke`),
      'progress --next --auto must not chain past the stop');
    assert.ok(flat(read(path.join(WORKFLOWS, 'manager.md'))).includes(`Display \`⚠\` in place of \`✓\` when an execute-phase result ${reports}`));
    assert.match(flat(refresh()), /Keep the words `Execution Stopped` in English whatever `response_language` is/,
      'execute-phase-response-language.md has the report templates translated, and the callers look for these words');
  });

  test('#5966 row 20: an unresolved failure in a --wave run ends it at step 9, before checkpoint plans, the completion report and verification', () => {
    const content = workflow();
    const waves = stepBlock(content, 'execute_waves');
    assert.match(waves, /\n8\. \*\*Execute checkpoint plans between waves\*\* — see `<checkpoint_handling>`\. Skip if a failure is unresolved \(no successful retry, no Continue\)\.\n9\. \*\*Proceed to next wave\.\*\* Without `WAVE_FILTER`, or if a failure is unresolved, read and follow `execute-phase\/steps\/wave-refresh\.md`\.\n/,
      'a Stop must not run the wave\'s checkpoint plans, and must reach the stop rule whatever the filter');
    assert.ok(content.indexOf('<step name="execute_waves">') < content.indexOf('<step name="aggregate_results">')
      && content.indexOf('<step name="aggregate_results">') < content.indexOf('<!-- gsd:section id="partial-wave"'),
      'aggregate_results prints "Execution Complete" before partial-wave.md is read, so partial-wave.md is too late for the stop');
    const rule = flat(refresh());
    assert.match(rule, /A `--wave` run reads this fragment only to stop, when a failure in its wave is unresolved \(step 2 below says when\)\. It goes directly to § When the run stops\. Its `RUN_SCOPE` is the incomplete plans of wave \{WAVE_FILTER\} in step 1's read that the `--gaps-only` filter \(when set\) keeps\./,
      'a --wave run records no RUN_SCOPE, so the section needs one');
    assert.match(refresh(), /\n## When the run stops\n/, 'the section the rule sends the run to');
    assert.match(rule, /So does a `--wave` run with a failure unresolved\./);
    assert.match(rule, /When this run had `--wave N`, add its command to the footer too: `\/gsd:execute-phase \{phase\} --wave \{WAVE_FILTER\} \{gaps_flag\} \$\{GSD_WS\} +# Run only this wave's incomplete plans`/,
      '`{N}` is the heartbeat\'s count of dispatched waves, not the wave the user named');
    const text = flat(partial());
    const stop = text.indexOf('**If a failure in the wave is unresolved** (a plan failed, no retry completed it, and the user did not choose to continue): the run ended at step 9 of `execute_waves`, whatever the index lists. The index can count a failed plan that wrote a `SUMMARY.md` as complete, so no case below applies.');
    const skipped = text.indexOf('**Otherwise, if step 1 skipped a plan of wave {WAVE_FILTER} for its external job or for `mark-and-skip`**');
    const incomplete = text.indexOf('**Otherwise, if incomplete plans still remain anywhere in the phase:**');
    const none = text.indexOf('**Otherwise, if no incomplete plans remain after the selected wave finishes:**');
    assert.ok(stop >= 0 && stop < skipped && skipped < incomplete && incomplete < none,
      'the failure comes first: a failed plan with a SUMMARY.md leaves no incomplete plan, and the last case goes on to verification');
    const ending = text.substring(stop, skipped);
    assert.match(ending, /- Do NOT run phase verification - Do NOT mark the phase complete in ROADMAP\/STATE - Name each failed plan, in the report and footer of § When the run stops in `gsd-core\/workflows\/execute-phase\/steps\/wave-refresh\.md`\. If step 9 did not print them, do it now\./);
    assert.ok(!/finished successfully/.test(ending));
    assert.match(flat(read(COMMANDS_DOC_PATH)), /A `--wave N` run in which you choose Stop after a plan fails ends the same way: it names the failed plan and skips phase verification\./);
  });

  test('#5966 row 21: the stop report has a reason for every plan a stop can leave failed or incomplete', () => {
    const text = flat(refresh());
    assert.match(text, /with its reason: - blocked by halted `\{blocked_by\}` - waiting on incomplete predecessors `\{unresolved_dependencies\}` \(2b's form, from `ready-wave-gate\.md`\), leaving out those this run has completed since that read - waiting on failed `\{plan ids\}` - its SUMMARY says `status: blocked` - failed - awaiting a checkpoint - waiting on its external job \(`external_job_waiting`\), or, once that job has ended, its manifest's `status` - skipped by the user at `safe_resume_gate` - not started because the run stopped first - when none of these holds, what kept it from finishing/,
      'the index reads a blocked SUMMARY as none, and a stop at step 2 leaves plans that are ready or were never dispatched');
    const inline = flat(read(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'inline-run-end.md')));
    assert.match(inline, /- waiting on its external job \(`external_job_waiting`\), or, once that job has ended, its manifest's `status` \(find the job by the \*\*External job\*\* rule of `ready-wave-gate\.md`\)\. - ready now because its predecessor finished in this run;/,
      'the first reason that fits wins, and the next run holds such a plan again');
    assert.match(inline, /or from its step 1 through `ready-wave-gate\.md`\./, 'the gate sends an inline run there too');
  });

  test('#5966 row 23: a plan held back before the first wave is not dispatched by a refresh', () => {
    const text = flat(refresh());
    const filters = text.substring(text.indexOf('- Keep only plans in `RUN_SCOPE`.'), text.indexOf('This re-read is the only thing that widens the selection'));
    assert.match(filters, /- Drop every plan the user chose to `mark-and-skip` at `safe_resume_gate`, by the rule in `ready-wave-gate\.md`\. It has no SUMMARY, so the index still lists it as ready\./);
    assert.match(flat(gate()), /Step 1 and every wave-boundary refresh also skip a plan for which the user made that choice at `safe_resume_gate` in this run\. It has no SUMMARY, so the index lists it as ready\. Report it by name: "Skipping \{plan\.id\}: skipped by the user at safe_resume_gate"\./,
      'step 1 reads the same index after the choice, so the first wave would select the plan');
    assert.match(filters, /plan's dependents\. - Last, drop every plan that has an external job, by the \*\*External job\*\* rule of `ready-wave-gate\.md`\. Where that rule dispatches nothing because of a plan's manifests, stop as below and report the manifests\./,
      'both reads follow one rule, which row 26 pins, and a plan another drop removes must not stop the run with its manifests');
    assert.ok(!/async-jobs|plan_id/.test(filters), 'a second copy of the matching could drift from the one step 1 follows');
    const gateStep = flat(stepBlock(workflow(), 'safe_resume_gate'));
    assert.match(gateStep, /a match is a legal `external_job_waiting` deferral .* never re-dispatch/, 'control: the host holds the plan back');
    assert.match(gateStep, /- `mark-and-skip` — record the anomaly and move on/, 'control: the choice the rule names');
    assert.match(flat(read(path.join(__dirname, '..', 'docs', 'reference', 'planning-artifacts.md'))), /is excluded from EVERY dispatch path\. .*`execute-phase`'s wave-boundary refresh/);
  });

  test('#5966 row 26: the first wave skips a plan that has an external job, by the rule a refresh follows', () => {
    assert.match(flat(stepBlock(workflow(), 'discover_and_group_plans')), /read and follow `execute-phase\/steps\/ready-wave-gate\.md`/,
      'step 1 reads its skips from the gate');
    const text = flat(gate());
    const rule = text.substring(text.indexOf('**External job (#1165, #5966).**'), text.indexOf('**Waiting is not done (#4628).**'));
    assert.match(rule, /Step 1 and every wave-boundary refresh also skip an incomplete plan that has an external job, which the index lists as ready too\. Such a plan has a `\.planning\/async-jobs\/\*\.json` manifest, whatever its `status`, whose `plan_id` names the plan\. The name is the plan's `id`, or else its phase and plan number, padded or not and joined by `-` or `\.` \(`03-01` or `3\.1` for `03-01-train`\)/,
      'planning-artifacts.md keeps a plan with a manifest of any status out of every dispatch path');
    assert.match(rule, /Report it by name: "Skipping \{plan\.id\}: external job \{job_id\} is \{status\} \(\{manifest path\}\)"/,
      'a skipped plan is named, as the other skips do');
    assert.match(rule, /Dispatch nothing and report the manifests when a plan the other skips leave in the selection has one of these: - two manifests that name it - a manifest that is not valid JSON - a manifest with a `version` or `status` which that document does not recognize Step 1 then ends the run as below, and a refresh as `wave-refresh\.md` says\. A plan the index counts complete \(`has_summary: true`\) is not in the selection, so its old manifests stop nothing\./,
      'the contract fails closed on a conflict, and never picks a manifest');
    assert.match(rule, /reconcile it only as `docs\/reference\/planning-artifacts\.md` says for that `status`\. A job that is still waiting holds back only this plan: the run goes on with its other plans\. If reconciling writes the plan's SUMMARY, run the read again and filter its answer from the start\./,
      'a job closed here can leave nothing to skip, or make a dependent ready, and a waiting one must not end the run for the others');
    assert.match(rule, /Say in the report that the user can remove a file that is not for this plan\. Never remove one yourself\./,
      'plan numbers start again with a new milestone, and nothing clears the old manifests');
    const delegation = flat(read(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'detail', 'elaboration.md')));
    assert.match(delegation, /\*\*Activation logic:\*\* only a plan that step 1's skips left in its selection can be marked\. Never mark one with an external job or one the user chose to `mark-and-skip`/,
      '`--cross-ai` marks every ready plan, and the index lists a waiting one as ready');
    assert.match(text, /A plan either skip drops is not ready for `cross_ai_delegation` either, whatever `--cross-ai` or its frontmatter says\./,
      'the host says only that a ready plan can be delegated, and elaboration.md is not read when workflow.compact_content is on');
    assert.match(flat(refresh()), /A plan that `ready-wave-gate\.md` skipped for its external job or for `mark-and-skip` is in the scope too\./,
      'a plan left out of RUN_SCOPE would let the run go on to verification without it');
    const artifacts = flat(read(path.join(__dirname, '..', 'docs', 'reference', 'planning-artifacts.md')));
    assert.match(artifacts, /still waiting\. Report the job and leave the plan waiting\. `execute-phase` goes on with its other plans\. Resume later\. Never re-dispatch\./,
      '`safe_resume_gate` sends the agent to this sentence before it reads the gate');
    assert.match(artifacts, /`execute-phase`'s step 1 and its wave-boundary refresh only hold plans back\. They also accept the phase and plan number/);
    assert.match(artifacts, /is excluded from EVERY dispatch path\. .*`execute-phase` `discover_and_group_plans` \(normal and cross-AI\)/);
  });

  test('#5966 row 27: a run left with only skipped plans ends before the all-filtered decision, and its callers can tell', () => {
    const text = flat(gate());
    const rule = text.substring(text.indexOf('**A plan skipped this way is not done either.**'), text.indexOf('**Waiting is not done (#4628).**'));
    assert.match(rule, /This is for an external job and for `mark-and-skip`\. Such a plan counts when the run's filters keep it, even if another skip also applies to it\. If there is one and no plan is left in the selection, end the run before step 1's all-filtered decision\./);
    assert.match(rule, /headed `## Phase \{X\}: \{Name\} Execution Stopped`\. Keep those last two words in English whatever `response_language` is/,
      'the heading row 19 has the callers look for');
    assert.match(rule, /present the footer of `wave-refresh\.md` § When the run stops, and exit\./, 'the how-to sends the user to the command there');
    assert.match(rule, /A run that has `--wave` and skipped such a plan ends the same way after its other plans, before `aggregate_results`\. It does not report a finished wave or go on to verification\. An inline run, with `--wave` or without, never ends this way\. With no plan left, or after its other plans, it reads `execute-phase\/steps\/inline-run-end\.md`\. That file finds such a plan incomplete and names it\. Only a plan that the run's filters keep counts: with `--wave 1`, one skipped in wave 3 does not end the run this way\./,
      'aggregate_results prints "Execution Complete", so neither run may reach it with such a plan left');
    const inventory = stepBlock(workflow(), 'discover_and_group_plans');
    const gateRead = inventory.indexOf('read and follow `execute-phase/steps/ready-wave-gate.md`');
    assert.ok(gateRead >= 0 && gateRead < inventory.indexOf('**If all filtered'), 'step 1 reads the gate before it decides on an empty selection');
    assert.match(flat(stepBlock(workflow(), 'execute_waves')), /If pass \(when `ready-wave-gate\.md` skipped a plan of this wave for an external job or `mark-and-skip`, the heading is `## Wave \{N\}: \{skipped plan ids\} not done`\): ``` --- ## Wave \{N\} Complete/,
      'the template is read long after the gate, so it names the exception itself');
    assert.match(rule, /step 6 of `execute_waves` does not call such a plan's wave complete: it prints `## Wave \{N\}: \{skipped plan ids\} not done` in place of `## Wave \{N\} Complete`\./);
    // partial-wave.md is the last file a --wave run reads, so it must not call that wave finished.
    const last = flat(partial());
    const ending = last.substring(last.indexOf('**Otherwise, if step 1 skipped a plan'), last.indexOf('**Otherwise, if incomplete plans still remain anywhere in the phase:**'));
    assert.match(ending, /skipped a plan of wave \{WAVE_FILTER\} for its external job or for `mark-and-skip`\*\* \(with `--gaps-only`, only a plan that filter keeps counts\): the wave is not finished\. Neither case below applies\. The run ends by the rule in `gsd-core\/workflows\/execute-phase\/steps\/ready-wave-gate\.md`\. - Do NOT run phase verification - Do NOT mark the phase complete in ROADMAP\/STATE - Name each skipped plan with its reason, in the report headed `Execution Stopped`/);
    assert.ok(!/finished successfully/.test(ending));
    assert.match(flat(read(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'detail', 'elaboration.md'))),
      /3\. After the last plan, read `execute-phase\/steps\/inline-run-end\.md`: it names the plans left incomplete, or goes on to verification \(same as normal mode\) when none is\./);
    assert.match(flat(stepBlock(workflow(), 'check_interactive_mode')), /After the last plan, or on a stop, read `execute-phase\/steps\/inline-run-end\.md`\./);
  });

  test('#5966 row 28: a refresh does not delegate a plan again after the user chose skip', () => {
    const text = flat(refresh());
    const dispatch = text.substring(text.indexOf('5. **Dispatch** the earliest wave'), text.indexOf('**When the refreshed selection is empty'));
    assert.match(dispatch, /`cross_ai_delegation` over that wave's plans only\. Leave out each plan the user already chose to `skip` there: it goes to the normal executor\. - Then run `execute_waves` from its entry/,
      'step 1\'s delegation covers later waves too, so a plan skipped there comes back at a refresh');
    const branches = flat(read(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'detail', 'elaboration.md')));
    assert.match(branches, /- \*\*skip\*\* — fall back to normal executor for this plan \(re-add to execute_waves list\), in whichever wave it runs: a wave-boundary refresh does not delegate it again \(`gsd-core\/workflows\/execute-phase\/steps\/wave-refresh\.md`, #5966\)\. If the failed attempt left a `SUMMARY\.md` for the plan, tell the user and delete it: the index would count the plan complete/,
      'where the choice is made; a refresh drops a plan that reads complete, so nothing would run it');
    const gateRule = flat(gate()).substring(flat(gate()).indexOf('**Cross-AI delegation (#5966).**'));
    assert.match(gateRule, /On \*\*skip\*\*, if the failed attempt left a `SUMMARY\.md` for the plan, tell the user and delete it\. The index would count the plan complete, and no executor would run it\./,
      'elaboration.md is not read when workflow.compact_content is on; the gate is');
  });

  test('#5966 row 24: an aborted delegation ends the run at the stop report, in the first wave and in a later one', () => {
    const text = flat(refresh());
    const dispatch = text.substring(text.indexOf('5. **Dispatch** the earliest wave'), text.indexOf('**When the refreshed selection is empty'));
    assert.match(dispatch, /The run ends if the user aborts a delegation, in this wave or the first\. Then go directly to § When the run stops, and report the aborted plan as failed\./,
      'without the report the callers see neither a verified phase nor `Execution Stopped`');
    assert.match(text, /Read it also from `cross_ai_delegation` when delegation leaves `execute_waves` no plan to run or the user aborts it\./);
    const branches = flat(read(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'detail', 'elaboration.md')));
    assert.match(branches, /- \*\*abort\*\* — stop execution entirely, preserve state for resume\. Remove the files as below first\. A run without `--wave`, `--interactive` or `COPILOT_SEQUENTIAL` ends at § When the run stops in `gsd-core\/workflows\/execute-phase\/steps\/wave-refresh\.md`, which prints its report \(#5966\)\. In an inline run, read `execute-phase\/steps\/inline-run-end\.md` at once\. Count the plan as failed there, also when its `SUMMARY\.md` is written\./,
      'the abort choice is read here, so this is where it has to say how the run ends');
    assert.match(flat(gate()), /On \*\*abort\*\*, a run without `--wave`, `--interactive` or `COPILOT_SEQUENTIAL` ends at § When the run stops of `wave-refresh\.md`, which prints its report\. An inline run reads `execute-phase\/steps\/inline-run-end\.md` at once\. It counts the aborted plan as failed there, also when its `SUMMARY\.md` is written: the index would count it complete\./,
      'elaboration.md is not read when workflow.compact_content is on; the gate is');
  });

  test('#5966 row 30: a delegated plan\'s work is committed before the plan counts as complete', () => {
    const waves = flat(stepBlock(workflow(), 'execute_waves'));
    assert.match(waves, /EXPECTED_BASE=\$\(git rev-parse HEAD\)/, 'control: a worktree executor starts from HEAD, so an uncommitted change is not there');
    const text = flat(gate());
    const rule = text.substring(text.indexOf('**Cross-AI delegation (#5966).**'), text.indexOf('**Waiting is not done (#4628).**'));
    assert.match(rule, /`cross_ai_delegation` runs after this read\. Its full text in `execute-phase\/detail\/elaboration\.md` is not read when `workflow\.compact_content` is `true`/);
    assert.match(rule, /Before a plan's first attempt, `git status --porcelain -uall --ignore-submodules=none -- ':!\.planning'` must list nothing: .*? If it lists something, show it and ask for one of these: - \*\*go on\*\*: all of it is committed with this plan's work - \*\*clean up first\*\*: the user commits, stashes or ignores it, then check again - \*\*skip\*\* or \*\*abort\*\* as below Then note the branch, `HEAD` and `git for-each-ref refs\/heads refs\/stash`\. Before each attempt, a retry included, also save the index, which holds what the user has staged:/,
      'a change that was there before cannot be told from the command\'s');
    assert.match(rule, /After an attempt succeeds, that branch must still be checked out, and no other entry of that ref list may be new or changed\. There must be a new commit, or something the check lists now and did not before\. If not, show the user what you found and ask whether all of the plan's work is on this branch\. If some of it is not, it counts as work that cannot be committed\./,
      'part of the work can be here while another part is on another branch or in a stash');
    assert.match(rule, /Before writing the plan's `SUMMARY\.md`, list what the same check finds now, and show the list to the user:/,
      'with the SUMMARY first, a refused commit would leave a plan that reads complete without its work');
    assert.match(rule, /Ask about each new file \(`\?\?`, or `A` in either column\) that neither the plan's `files_modified` nor its tasks name, because it can be a log or a `\.env`\. The user has it committed, ignored or removed\. Take an ignored file out of the index too \(`git rm -q -f --cached --ignore-unmatch -- <file>`\)\. After either, run the list block again\. Then stage the listed paths by name and commit them:/,
      'the clean-tree question comes before the command runs, so nobody has seen what it then creates');
    assert.ok(!/git add (?:-A|--all|\.)/.test(rule), 'universal-anti-patterns.md: stage specific files only');
    assert.match(rule, /Generated output goes in `\.gitignore` first, not in the commit\..*? Afterwards the check must list nothing\./);
    assert.match(rule, /Write the `SUMMARY\.md`, update STATE and ROADMAP, and commit the three with `gsd_run query commit`\. It exits 0 even when a hook refuses, so check that `git status --porcelain` on the three files lists nothing\. Do not check when the `reason` it gives starts with `skipped_`, or when the project root is not a git repository\. If the check lists something, show the commit's answer to the user, and start nothing else until the three are committed or the user aborts\. The report of an aborted run names the files\. All of this comes before the next delegated plan, the gate and any wave\./);
    assert.match(rule, /\*\*When the work cannot be committed\*\* \(a hook refuses, or the check still lists something\), the delegation failed\. Write no `SUMMARY\.md`, count the plan complete nowhere, name the files, and offer \*\*retry\*\* \/ \*\*skip\*\* \/ \*\*abort\*\*\./);
    assert.match(rule, /\*\*Unstage a failed attempt\.\*\* Do this before you offer the three choices, whatever made the delegation fail\. First see that the branch you noted is checked out\. If it is not, ask the user to go back to it\. The normal executor commits the whole index, so after \*\*skip\*\* its commit would take in what the attempt left staged:/);
    assert.match(rule, /If it says that the files changed after the list was shown, go back to the list block and show the new list\./);
    assert.match(rule, /If the block fails, show the user its message and `git status`\. Offer the three choices only after the user has settled what is staged\./);
    assert.match(read(path.join(__dirname, '..', 'agents', 'gsd-executor.md')), /\ngit commit -m "\{type\}\(\{phase\}-\{plan\}\): \{concise task description\}/, 'control: the executor commits without a pathspec');
    assert.match(rule, /\*\*With `sub_repos` or git submodules\*\*, make the same checks, the same commit and the same unstaging in each of them first \(run each block in `\{repo\}`\)\. Skip a listed folder that is not a repository of its own \(#8113\)\. Then do so in the project's own repository, if it is one\. New work in any of them counts as work that is here\. In the project's own repository leave the sub-repos' directories out as you do `\.planning\/`: put `':!<directory>'` after each `':!\.planning'` in the blocks\. Never leave out a submodule: the commit it now points to is part of the work\./);
    const reconcile = flat(refresh()).split('2. **Stop instead of refreshing**')[0];
    assert.match(reconcile, /The \*\*Cross-AI delegation\*\* rule of `ready-wave-gate\.md` must have been followed for each plan it handled\. The plan's work is then in `HEAD`, where the next wave's worktree executors start\. If any of that is still open, do it first\./,
      'ahead of the gate, the re-read and the next dispatch');
    const detail = flat(read(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'detail', 'elaboration.md')));
    assert.match(detail, /git status --porcelain -uall --ignore-submodules=none -- ':!\.planning' ``` If it lists anything before the plan's first attempt, ask as the \*\*Cross-AI delegation\*\* rule of `gsd-core\/workflows\/execute-phase\/steps\/ready-wave-gate\.md` says/);
    assert.match(detail, /- See that the command's work is on the run's branch and commit it, by the same rule\..*?- Write it as the plan's SUMMARY\.md file - Update STATE\.md plan status to complete - Update ROADMAP\.md progress - Commit SUMMARY\.md, STATE\.md and ROADMAP\.md with `gsd_run query commit`, and check the result as the rule says/);
    assert.match(detail, /\*\*Failure \(non-zero exit or invalid summary\):\*\* .*? - Unstage what the attempt added, by the same rule - Offer three choices:/, 'a failed command can have staged files too');
    assert.match(stepBlock(workflow(), 'cross_ai_delegation'), /Ask on a dirty tree outside `\.planning\/`\. Run the command/, 'the host names the question, whatever workflow.compact_content is');
  });

  test('#5966 row 22: both discuss chains show the report of a stopped execution', () => {
    const WORKFLOWS = path.join(__dirname, '..', 'gsd-core', 'workflows');
    const chain = flat(read(path.join(WORKFLOWS, 'discuss-phase', 'modes', 'chain.md')));
    const returns = chain.substring(chain.indexOf('**Handle plan-phase return:**'));
    const stopped = returns.indexOf('- **EXECUTION STOPPED** (the report is headed `Execution Stopped`, or says the phase is stuck on a halted plan or waiting on incomplete predecessors: the phase was not verified) → Stop chain. Display the report, then the footer if it ends with one: ``` Auto-advance stopped: execution stopped with failed or incomplete plans. {the footer execute-phase printed: the plan ids with their reasons, and the command that continues} ```');
    assert.ok(stopped >= 0, 'the case names the reports and shows the plans with their reasons');
    assert.ok(stopped < returns.indexOf('- **PLANNING COMPLETE**'), 'before the case that says only that execution did not finish');
    assert.match(read(path.join(WORKFLOWS, 'discuss-phase-assumptions', 'steps', 'auto-advance-dispatch.md')), /^Handle return: .*\/ EXECUTION STOPPED$/m,
      'the assumptions chain uses the same handling');
  });
});

// ─── #5966 — the wave-boundary re-read fence, run ───────────────────────────────────────────────────────────
//
// The rows above pin the fragment's text. These run its re-read fence under bash, as the orchestrator does, in a
// real project against the real `phase-plan-index`: the index the refresh filters reaches the block's output, and
// every answer the refresh must not dispatch from ends the block with exit 1 and nothing on stdout. `Phase not
// found` and an ambiguous phase are answered with exit 0, so only the block's own check of the answer stops them.
{
const { runHook: runRefreshShell, runGit: refreshGit, requireExited: refreshExited } = require('./helpers/process-seam.cjs');
const { createTempGitProject: refreshProject, cleanup: refreshCleanup, TOOLS_PATH: REFRESH_TOOLS } = require('./helpers.cjs');
const { splitLines: refreshSplitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const REFRESH_FRAGMENT = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'wave-refresh.md');
const REAL_GSD_RUN = `gsd_run() { node '${REFRESH_TOOLS}' "$@"; }`;
// a workstream the test runner's own environment names must not decide which index a row reads
const { GSD_WORKSTREAM: _runnerWorkstream, GSD_WS: _runnerWs, ...REFRESH_ENV } = process.env;

function refreshFence() {
  const text = fs.readFileSync(REFRESH_FRAGMENT, 'utf8');
  // at column 0, as the lines inside it are
  const opener = '\n```bash\n';
  const open = text.indexOf(opener);
  assert.ok(open >= 0, 'the re-read fence must open at column 0');
  const body = open + opener.length;
  return refreshSplitLines(text.slice(body, text.indexOf('\n```', body))).join('\n');
}

function refreshFixture(t, phaseDirs = ['01-alpha']) {
  const proj = refreshProject();
  t.after(() => refreshCleanup(proj));
  for (const dir of phaseDirs) {
    const phaseDir = path.join(proj, '.planning', 'phases', dir);
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '---\nphase: 01\nplan: 01\nwave: 1\n---\n# Plan 01\n');
  }
  return proj;
}

/** A fence as the orchestrator runs it: the init JSON's values substituted for their placeholders. */
function fillFence(fence, { phase }) {
  return refreshSplitLines(fence.split('{phase_number}').join(phase)).join('\n');
}

/** The re-read fence, with a `gsd_run` that stands for the one on the session's PATH. */
function runRefresh(proj, { phase = '1', bound = "GSD_WS=''", gsdRun = REAL_GSD_RUN, env = {} } = {}) {
  const script = [gsdRun, bound, fillFence(refreshFence(), { phase })].join('\n');
  // TMPDIR is the project, so the copy of the index the block leaves behind goes with it
  return refreshExited(runRefreshShell('-c', [script], { interpreter: 'bash', cwd: proj, env: { ...REFRESH_ENV, TMPDIR: proj, ...env } }), 'wave-refresh fence');
}

describe('#5966: the wave-boundary re-read fence, run under bash', () => {
  test('the block prints the index it read, so the plans the refresh filters are in its output', (t) => {
    const r = runRefresh(refreshFixture(t));
    assert.equal(r.exitCode, 0, `the re-read must succeed: ${r.stderr}`);
    const index = JSON.parse(r.stdout);
    assert.deepEqual(index.plans.map((plan) => plan.id), ['01-01'], 'the index is printed, not only assigned');
  });

  test('the index reports the dependent of a plan with a SUMMARY as ready, and prints the short form its author wrote', (t) => {
    for (const [first, token, printed] of [
      ['01-01-auth', '01-01', '01-01'],
      ['PROJ-01-01-auth', '01-01', '01-01'],
      ['01-01-auth', '01', '01'],
      ['01-01-auth', '01-01-AUTH', '01-01-auth'],
    ]) {
      const label = `${first} named as ${token}`;
      const proj = refreshFixture(t, []);
      const phaseDir = path.join(proj, '.planning', 'phases', '01-alpha');
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(path.join(phaseDir, `${first}-PLAN.md`), '---\nphase: 01\nplan: 01\nwave: 1\n---\n# Plan 01\n');
      const dependent = path.join(phaseDir, '01-02-next-PLAN.md');
      fs.writeFileSync(dependent, `---\nphase: 01\nplan: 02\nwave: 2\ndepends_on: ["${token}"]\n---\n# Plan 02\n`);
      const read = () => {
        const r = runRefresh(proj);
        assert.equal(r.exitCode, 0, `${label}: ${r.stderr}`);
        return JSON.parse(r.stdout).plans.find((plan) => plan.id === '01-02-next');
      };
      assert.deepEqual(read().unresolved_dependencies, [first], `${label}: control: the index links the entry to the plan`);
      fs.writeFileSync(path.join(phaseDir, `${first}-SUMMARY.md`), '# Summary\n\n## Self-Check: FAILED\n');
      const after = read();
      assert.equal(after.ready, true, `${label}: the failed self-check does not hold the dependent back`);
      assert.equal(after.unresolved_dependencies, undefined, `${label}: and nothing is listed as unresolved`);
      assert.deepEqual(after.depends_on, [printed], `${label}: depends_on is what still names the failed plan`);
    }
  });

  test('the index reports a plan with an external job as ready, so only the refresh\'s own rule holds it back', (t) => {
    const proj = refreshFixture(t);
    const jobs = path.join(proj, '.planning', 'async-jobs');
    fs.mkdirSync(jobs, { recursive: true });
    fs.writeFileSync(path.join(jobs, '12345.json'), JSON.stringify({ version: '1.0', job_id: '12345', plan_id: '01-01', phase: '01', status: 'running' }));
    const r = runRefresh(proj);
    assert.equal(r.exitCode, 0, r.stderr);
    const [plan] = JSON.parse(r.stdout).plans;
    assert.deepEqual([plan.id, plan.has_summary, plan.ready], ['01-01', false, true]);
  });

  test('the all-filtered decision does not see an external job, so step 1 must stop before it', (t) => {
    const proj = refreshFixture(t);
    const jobs = path.join(proj, '.planning', 'async-jobs');
    fs.mkdirSync(jobs, { recursive: true });
    fs.writeFileSync(path.join(jobs, '12345.json'), JSON.stringify({ version: '1.0', job_id: '12345', plan_id: '01-01', phase: '01', status: 'running' }));
    const index = runRefresh(proj);
    assert.equal(index.exitCode, 0, index.stderr);
    fs.writeFileSync(path.join(proj, 'index.json'), index.stdout);
    const r = refreshExited(runRefreshShell('-c', [`node '${REFRESH_TOOLS}' query verification all-summarized .planning/phases/01-alpha --plan-index @file:index.json --phase-marked false`],
      { interpreter: 'bash', cwd: proj, env: REFRESH_ENV }), 'verification all-summarized');
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepEqual([JSON.parse(index.stdout).plans[0].has_summary, JSON.parse(r.stdout).decision], [false, 'resume-at-gates'], 'the code route goes on to verification with the plan incomplete');
  });

  test('the status in a failed plan\'s SUMMARY decides what the next run does with it and its dependents', (t) => {
    const proj = refreshFixture(t);
    const phaseDir = path.join(proj, '.planning', 'phases', '01-alpha');
    fs.writeFileSync(path.join(phaseDir, '01-02-PLAN.md'), '---\nphase: 01\nplan: 02\nwave: 2\ndepends_on: ["01-01"]\n---\n# Plan 02\n');
    for (const [status, skipped, dependentRuns] of [['complete', true, true], ['halted', true, false], ['blocked', false, false]]) {
      fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), `---\nstatus: ${status}\n---\n# Summary\n`);
      const r = runRefresh(proj);
      assert.equal(r.exitCode, 0, `${status}: ${r.stderr}`);
      const [failed, dependent] = JSON.parse(r.stdout).plans;
      assert.equal(failed.has_summary, skipped, `${status}: whether the plan is skipped`);
      assert.equal(dependent.ready && dependent.blocked_by.length === 0, dependentRuns, `${status}: whether its dependent is dispatched`);
    }
  });

  test('the block sets its own PHASE_NUMBER, since no earlier block\'s shell variable reaches it', (t) => {
    // a value left over from the caller's environment must not be what the block reads
    const r = runRefresh(refreshFixture(t), { env: { PHASE_NUMBER: '9' } });
    assert.equal(r.exitCode, 0, `the block must read the substituted phase: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout).plans.map((plan) => plan.id), ['01-01']);
  });

  test('a phase the index cannot find stops the block, though phase-plan-index exits 0 for it', (t) => {
    const r = runRefresh(refreshFixture(t), { phase: '9' });
    assert.equal(r.exitCode, 1, 'an index with no plans must never reach the filters');
    assert.equal(r.stdout, '', 'nothing is printed as an index');
    assert.match(r.stderr, /Phase not found/, 'the answer is shown');
    assert.match(r.stderr, /FATAL: the phase-plan-index re-read found no plans/);
  });

  test('a phase that matches two directories stops the block', (t) => {
    const r = runRefresh(refreshFixture(t, ['01-alpha', '01-beta']));
    assert.equal(r.exitCode, 1, 'an ambiguous phase carries an error and no plans');
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /ambiguous/);
  });

  test('a plan whose objective is a map with error or plans keys is still read as an index with plans', (t) => {
    const proj = refreshFixture(t);
    // a bare `objective:` with indented lines is a YAML map, and phase-plan-index keeps it nested in the plan object
    fs.writeFileSync(path.join(proj, '.planning', 'phases', '01-alpha', '01-01-PLAN.md'),
      '---\nphase: 01\nplan: 01\nwave: 1\nobjective:\n  error: boom\n  plans: []\n---\n# Plan 01\n');
    const direct = refreshExited(runRefreshShell('-c', [`node '${REFRESH_TOOLS}' query phase-plan-index 1`], { interpreter: 'bash', cwd: proj, env: REFRESH_ENV }), 'phase-plan-index');
    assert.equal(direct.exitCode, 0, direct.stderr);
    assert.deepEqual(JSON.parse(direct.stdout).plans[0].objective, { error: 'boom', plans: [] },
      'control: the index carries the map nested in the plan, so the keys do appear in the text');
    const r = runRefresh(proj);
    assert.equal(r.exitCode, 0, `a real plan's fields must not read as a top-level error or an empty plan list: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout).plans.map((plan) => plan.id), ['01-01']);
  });

  test('a read that fails stops the block', (t) => {
    const r = runRefresh(refreshFixture(t), { gsdRun: `gsd_run() { case "$2" in project-context) node '${REFRESH_TOOLS}' "$@" ;; *) return 3 ;; esac; }` });
    assert.equal(r.exitCode, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /FATAL: the phase-plan-index re-read failed/);
  });

  test('an answer that is not a plan index stops the block', (t) => {
    const r = runRefresh(refreshFixture(t), { gsdRun: `gsd_run() { case "$2" in project-context) node '${REFRESH_TOOLS}' "$@" ;; *) printf 'not json\\n' ;; esac; }` });
    assert.equal(r.exitCode, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /FATAL: the phase-plan-index re-read is not a plan index/);
  });

  test('the refresh reads the workstream its shell names, as the step 1 read does, and stops when it names none', (t) => {
    const proj = refreshFixture(t);
    const wsPhase = path.join(proj, '.planning', 'workstreams', 'other', 'phases', '01-alpha');
    fs.mkdirSync(wsPhase, { recursive: true });
    fs.writeFileSync(path.join(wsPhase, '01-02-PLAN.md'), '---\nphase: 01\nplan: 02\nwave: 1\n---\n# Plan 02\n');
    const flatRun = runRefresh(proj);
    assert.equal(flatRun.exitCode, 0, flatRun.stderr);
    assert.deepEqual(JSON.parse(flatRun.stdout).plans.map((plan) => plan.id), ['01-01'], 'control: an empty GSD_WS reads the flat index');
    const wsRun = runRefresh(proj, { bound: "GSD_WS='--ws other'" });
    assert.equal(wsRun.exitCode, 0, wsRun.stderr);
    assert.deepEqual(JSON.parse(wsRun.stdout).plans.map((plan) => plan.id), ['01-02'], 'the refresh reads the workstream the run was given');
    const unset = runRefresh(proj, { bound: '' });
    assert.notEqual(unset.exitCode, 0, 'no line gave GSD_WS a value');
    assert.equal(unset.stdout, '', 'no index is printed then');
  });

  /** A `gsd_run` that answers `phase-plan-index` with `answer` (a shell command) and passes other commands to the real CLI. */
  const answering = (answer) => `gsd_run() { case "$2" in phase-plan-index) ${answer} ;; *) node '${REFRESH_TOOLS}' "$@" ;; esac; }`;

  /** The file the block says holds the index it printed. */
  function indexCopyOf(r) {
    const named = /The whole plan index is also in (.+): read it there if this output is cut\./.exec(r.stderr);
    assert.ok(named, `the block names the file that holds the index: ${r.stderr}`);
    return named[1];
  }

  /** The index of a one-plan phase whose JSON is `length` characters, padded through the plan's objective. */
  function indexOfLength(length) {
    const doc = (objective) => JSON.stringify({ phase: '01', plans: [{ id: '01-01', objective }] }, null, 2);
    return doc('x'.repeat(length - doc('').length));
  }

  /** The plan file whose objective makes the real `phase-plan-index` answer `length` characters of JSON. */
  function growIndexTo(proj, length) {
    const plan = path.join(proj, '.planning', 'phases', '01-alpha', '01-01-PLAN.md');
    const write = (objective) => fs.writeFileSync(plan, `---\nphase: 01\nplan: 01\nwave: 1\nobjective: ${objective}\n---\n# Plan 01\n`);
    const query = () => {
      const r = refreshExited(runRefreshShell('-c', [`node '${REFRESH_TOOLS}' query phase-plan-index 1`], { interpreter: 'bash', cwd: proj, env: REFRESH_ENV }), 'phase-plan-index');
      assert.equal(r.exitCode, 0, r.stderr);
      return r.stdout.trimEnd();
    };
    write('x');
    write('x'.repeat(1 + length - query().length));
    return query();
  }

  test('an index at and around output()\'s 50,000-character limit is printed whole, as JSON or through an @file: pointer', (t) => {
    for (const length of [49999, 50000, 50001]) {
      const proj = refreshFixture(t);
      const direct = growIndexTo(proj, length);
      assert.equal(direct.length, length, 'control: the real phase-plan-index answers JSON of this length');
      const real = runRefresh(proj);
      assert.equal(real.exitCode, 0, `${length}: ${real.stderr}`);
      assert.equal(real.stdout, `${direct}\n`, `${length}: the whole index is printed`);
      const file = path.join(proj, 'answer.json');
      fs.writeFileSync(file, direct);
      const pointer = runRefresh(proj, { gsdRun: answering(`printf '%s' '@file:${file}'`) });
      assert.equal(pointer.exitCode, 0, `${length}: ${pointer.stderr}`);
      assert.equal(pointer.stdout, `${direct}\n`, `${length}: the file's index is printed, not its path`);
      for (const [label, r] of [['the real CLI', real], ['an @file: answer', pointer]]) {
        assert.equal(fs.readFileSync(indexCopyOf(r), 'utf8'), `${direct}\n`, `${length}: ${label}: the file named on stderr holds the whole index, in case the output is cut`);
        // by identity: Windows can spell the temp directory in a short and a long form
        const [holds, cleared] = [path.dirname(indexCopyOf(r)), path.join(proj, 'gsd')].map((dir) => fs.statSync(dir, { bigint: true }));
        assert.deepEqual([holds.dev, holds.ino], [cleared.dev, cleared.ino], `${length}: ${label}: this is the directory gsd-tools clears of files over five minutes old, each time it writes an answer over 50,000 characters`);
      }
    }
  });

  test('under Git Bash the block names the index copy as Windows tools do', (t) => {
    const proj = refreshFixture(t);
    const r = runRefresh(proj, { gsdRun: `${REAL_GSD_RUN}\ncygpath() { [ "$1" = -m ] && printf 'C:/mixed%s' "$2"; }` });
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(indexCopyOf(r), /^C:\/mixed.*\/gsd\/gsd-plan-index-\w+$/, 'a /tmp/ path is one that Windows tools cannot open');
  });

  test('an index whose copy cannot be written is still printed, and no file is offered', (t) => {
    const proj = refreshFixture(t);
    const r = runRefresh(proj, { gsdRun: `${REAL_GSD_RUN}\nmktemp() { return 1; }` });
    assert.equal(r.exitCode, 0, `the copy is a convenience, never a condition of the read: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout).plans.map((plan) => plan.id), ['01-01']);
    assert.ok(!r.stderr.includes('The whole plan index is also in'), 'no path is printed for a file that holds nothing');
  });

  test('a file path the block cannot read stops it', (t) => {
    const proj = refreshFixture(t);
    const r = runRefresh(proj, { gsdRun: answering(`printf '%s' '@file:${proj}/gone.json'`) });
    assert.equal(r.exitCode, 1);
    assert.equal(r.stdout, '', 'neither the path nor anything else is printed as an index');
    assert.match(r.stderr, /FATAL: the phase-plan-index re-read answered with .*gone\.json, which cannot be read/);
  });

  test('a file holding an answer with no plans stops the block like the answer itself', (t) => {
    const proj = refreshFixture(t);
    const file = path.join(proj, 'answer.json');
    fs.writeFileSync(file, JSON.stringify({ phase: '01', error: 'x'.repeat(50001), plans: [] }, null, 2));
    const r = runRefresh(proj, { gsdRun: answering(`printf '%s' '@file:${file}'`) });
    assert.equal(r.exitCode, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /FATAL: the phase-plan-index re-read found no plans/);
    assert.ok(!r.stderr.includes('The whole plan index is also in'), 'a refused answer is not offered as the index');
  });

  test('an answer is read as JSON, not by how its lines look', (t) => {
    const proj = refreshFixture(t);
    const file = path.join(proj, 'answer.txt');
    const one = [{ id: '01-01' }];
    for (const [label, answer, fatal] of [
      ['text with an indented id line', 'not a JSON document\n      "id": "fake"\n', /is not a plan index/],
      ['an empty answer', '', /is not a plan index/],
      ['JSON null', 'null', /is not a plan index/],
      ['an object with no plans key', '{"phase":"01"}', /is not a plan index/],
      ['a plan with no id', '{"plans":[{"wave":1}]}', /is not a plan index/],
      ['compact JSON with an error beside plans', JSON.stringify({ error: 'boom', plans: one }), /found no plans/],
      ['compact JSON with no plans', '{"plans":[]}', /found no plans/],
      ['compact JSON with a plan (control)', JSON.stringify({ plans: one }), null],
      ['a plan whose id is empty, as for a bare PLAN.md', '{"plans":[{"id":""}]}', null],
    ]) {
      fs.writeFileSync(file, answer);
      const r = runRefresh(proj, { gsdRun: answering(`cat '${file}'`) });
      assert.equal(r.exitCode, fatal ? 1 : 0, `${label}: ${r.stderr}`);
      assert.equal(r.stdout, fatal ? '' : `${answer}\n`, label);
      if (fatal) assert.match(r.stderr, fatal, label);
    }
  });

  test('property: only an answer with at least one plan, no error and string ids counts as a plan index', () => {
    const fc = require('./helpers/fast-check-setup.cjs');
    const program = /INDEX_KIND=\$\(printf '%s' "\$PLAN_INDEX" \| node -e '([^']+)' 2>\/dev\/null\) \|\| INDEX_KIND=other\n/.exec(refreshFence());
    assert.ok(program, 'the block sorts the answer with one node program, and a program that fails means "other"');
    // The block's own program, run in this process: a shell for each generated answer would take minutes.
    const classify = (text) => {
      const printed = [];
      try {
        require('node:vm').runInNewContext(program[1], { require: () => ({ readFileSync: () => text }), console: { log: (line) => printed.push(line) } });
      } catch {
        return 'other';
      }
      return printed.join('\n');
    };
    const id = fc.oneof({ weight: 4, arbitrary: fc.string() }, { weight: 1, arbitrary: fc.constantFrom(null, 7, true, [], {}) });
    const plan = fc.oneof({ weight: 6, arbitrary: fc.record({ id, wave: fc.nat() }, { requiredKeys: ['id'] }) },
      { weight: 1, arbitrary: fc.constantFrom(null, 'plan', {}, { wave: 1 }) });
    const plans = fc.oneof({ weight: 6, arbitrary: fc.array(plan, { maxLength: 4 }) }, { weight: 1, arbitrary: fc.constantFrom(null, {}, 'plans', 3) });
    const answer = fc.oneof({ weight: 8, arbitrary: fc.record({ phase: fc.string(), plans, error: fc.constantFrom('boom', '', null) }, { requiredKeys: ['phase'] }) },
      { weight: 1, arbitrary: fc.jsonValue() });
    fc.assert(fc.property(answer, (value) => {
      const index = JSON.parse(JSON.stringify(value));
      const usable = index !== null && typeof index === 'object' && index.error === undefined
        && Array.isArray(index.plans) && index.plans.length > 0 && index.plans.every((p) => p !== null && typeof p.id === 'string');
      assert.equal(classify(JSON.stringify(index)) === 'plans', usable, JSON.stringify(index));
    }));
    fc.assert(fc.property(fc.string(), (text) => {
      let json = true;
      try { JSON.parse(text); } catch { json = false; }
      if (!json) assert.equal(classify(text), 'other', text);
    }));
  });

  test('a phase that holds a bare PLAN.md is read like any other', (t) => {
    const proj = refreshFixture(t);
    fs.writeFileSync(path.join(proj, '.planning', 'phases', '01-alpha', 'PLAN.md'), '---\nphase: 01\nwave: 1\n---\n# Plan\n');
    const r = runRefresh(proj);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).plans.map((plan) => plan.id).sort(), ['', '01-01'], 'phase-plan-index gives PLAN.md an empty id');
  });

  // The step 1 read and the --wave re-read, each as the fenced block that holds it.
  const HOST_READS = [[WORKFLOW_PATH, 'PLAN_INDEX=$(gsd_run query phase-plan-index'],
    [path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'partial-wave.md'), 'POST_PLAN_INDEX=$(gsd_run query phase-plan-index']];
  function hostReadFence(file, assigned) {
    const text = fs.readFileSync(file, 'utf8');
    const at = text.indexOf(assigned);
    assert.ok(at >= 0, `${path.basename(file)} reads the index`);
    const open = text.lastIndexOf('```bash\n', at);
    return refreshSplitLines(text.slice(open + 8, text.indexOf('\n```', at))).join('\n');
  }

  /** One of the two reads above, filled in as the orchestrator does and run in a shell of its own. */
  function runHostRead([file, assigned], proj, { gsdRun = REAL_GSD_RUN, bound = "GSD_WS='' PHASE_NUMBER='1'" } = {}) {
    const script = [gsdRun, bound, hostReadFence(file, assigned)].join('\n');
    return refreshExited(runRefreshShell('-c', [script], { interpreter: 'bash', cwd: proj, env: REFRESH_ENV }), `${path.basename(file)} read`);
  }

  test('the step 1 read and the --wave re-read take the workstream their shell names, and stop when it names none', (t) => {
    const proj = refreshFixture(t);
    const wsPhase = path.join(proj, '.planning', 'workstreams', 'other', 'phases', '01-alpha');
    fs.mkdirSync(wsPhase, { recursive: true });
    fs.writeFileSync(path.join(wsPhase, '01-02-PLAN.md'), '---\nphase: 01\nplan: 02\nwave: 1\n---\n# Plan 02\n');
    for (const read of HOST_READS) {
      const name = path.basename(read[0]);
      const ids = (opts) => {
        const r = runHostRead(read, proj, opts);
        assert.equal(r.exitCode, 0, `${name}: ${r.stderr}`);
        return JSON.parse(r.stdout).plans.map((plan) => plan.id);
      };
      assert.deepEqual(ids({ bound: "GSD_WS='--ws other' PHASE_NUMBER='1'" }), ['01-02'], `${name} reads the workstream GSD_WS names`);
      assert.deepEqual(ids(), ['01-01'], `${name} reads the project's own plans when GSD_WS is empty`);
      const unset = runHostRead(read, proj, { bound: "PHASE_NUMBER='1'" });
      assert.notEqual(unset.exitCode, 0, `${name} stops when no line gave GSD_WS a value`);
      assert.equal(unset.stdout, '', `${name} prints no index then`);
    }
  });

  test('the step 1 read and the --wave re-read print the index they read too', (t) => {
    const proj = refreshFixture(t);
    const large = path.join(proj, 'large.json');
    fs.writeFileSync(large, indexOfLength(50001));
    for (const read of HOST_READS) {
      const name = path.basename(read[0]);
      const r = runHostRead(read, proj);
      assert.equal(r.exitCode, 0, `${name}: ${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout).plans.map((plan) => plan.id), ['01-01'], `${name} prints the index, not only assigns it`);
      const file = runHostRead(read, proj, { gsdRun: answering(`printf '%s' '@file:${large}'`) });
      assert.equal(file.exitCode, 0, `${name}: ${file.stderr}`);
      assert.equal(JSON.parse(file.stdout).plans[0].id, '01-01', `${name} prints the file an @file: answer names, not the path`);
      for (const [label, gsdRun] of [['a failed read', 'gsd_run() { echo "read failed" >&2; return 3; }'],
        ['an @file: path that is gone', answering(`printf '%s' '@file:${proj}/gone.json'`)]]) {
        const failed = runHostRead(read, proj, { gsdRun });
        assert.notEqual(failed.exitCode, 0, `${name}: the print must not replace the exit status of ${label}`);
        assert.equal(failed.stdout, '', `${name}: ${label} prints no index`);
      }
    }
  });

  test('inside an agent branch the block refuses before it reads the index', (t) => {
    const proj = refreshFixture(t);
    const branch = refreshExited(refreshGit(['checkout', '-q', '-b', 'worktree-agent-x'], { cwd: proj }), 'git checkout');
    assert.equal(branch.exitCode, 0, branch.stderr);
    const marker = path.join(proj, 'read.flag');
    const r = runRefresh(proj, { gsdRun: `gsd_run() { [ "$2" = phase-plan-index ] && : > '${marker}'; node '${REFRESH_TOOLS}' "$@"; }` });
    assert.equal(r.exitCode, 1);
    assert.match(r.stderr, /inside an agent worktree/);
    assert.equal(fs.existsSync(marker), false, 'the index is never read from an agent worktree');
  });
});
}

// ─── #5966 — the blocks that commit and unstage a cross-AI delegation's work, run ────────────────────────────
//
// The normal executor commits the whole index, so what a refused delegation commit leaves staged would go into its
// commit after `skip`. These run the rule's blocks from ready-wave-gate.md in a real repository with a real hook.
{
const { runHook: runDelegationShell, runGit: delegationGit, requireExited: delegationExited } = require('./helpers/process-seam.cjs');
const { createTempGitProject: delegationProject, cleanup: delegationCleanup, isolateGitConfigEnv } = require('./helpers.cjs');
const DELEGATION_RULE = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'ready-wave-gate.md');

/** One of the rule's blocks, by its gsd-handoff name, filled in as the orchestrator does. */
function delegationBlock(name) {
  const text = fs.readFileSync(DELEGATION_RULE, 'utf8').replace(/\r\n/g, '\n');
  const begin = text.indexOf(`# gsd-handoff:begin ${name}\n`);
  const end = text.indexOf(`# gsd-handoff:end ${name}\n`);
  assert.ok(begin >= 0 && end > begin, `the rule carries the ${name} block`);
  return text.slice(begin, end).replace('{type}({phase}-{plan}): {description}', 'feat(01-01): delegated work');
}

function delegationFixture(t, { inSubfolder = false } = {}) {
  // Before any git call: a global ignore file that lists `.env` would hide a file these rows make.
  t.after(isolateGitConfigEnv());
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const top = delegationProject();
  t.after(() => delegationCleanup(top));
  const dir = inSubfolder ? path.join(top, 'app') : top;
  fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const git = (...args) => {
    const r = delegationExited(delegationGit(args, { cwd: dir, env }), `git ${args.join(' ')}`);
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  };
  for (const [file, text] of [['kept.txt', 'kept\n'], ['gone.txt', 'gone\n'], ['mine.txt', 'mine\n'], ['.planning/NOTE.md', 'note\n']]) write(file, text);
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
  const run = (name) => delegationExited(runDelegationShell('-c', [delegationBlock(name)], { interpreter: 'bash', cwd: dir, env }), name);
  const ok = (name) => {
    const r = run(name);
    assert.equal(r.exitCode, 0, `${name}: ${r.stderr}`);
    return r.stdout;
  };
  const hook = (body) => {
    const file = path.join(git('rev-parse', '--absolute-git-dir').trim(), 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  };
  const staged = () => git('diff', '--cached', '--name-only', '--relative').split('\n').filter(Boolean).sort();
  // What the external command leaves: an edit, a deletion, new files, one of them staged by the command itself.
  const attempt = () => {
    write('kept.txt', 'kept\nmore\n');
    fs.unlinkSync(path.join(dir, 'gone.txt'));
    write('src/[id] page.ts', 'page\n');
    write('src/i', 'not the bracket file\n');
    write('self.txt', 'self\n');
    git('add', 'self.txt');
  };
  return { dir, env, write, git, run, ok, hook, staged, attempt };
}
const ATTEMPT_FILES = ['gone.txt', 'kept.txt', 'self.txt', 'src/[id] page.ts', 'src/i'];

describe('#5966: a cross-AI delegation\'s commit and its refusal, run under bash', () => {
  for (const inSubfolder of [false, true]) {
    const where = inSubfolder ? 'in a project below the repository root' : 'at the repository root';
    test(`a refused commit leaves nothing staged, so the executor's own commit holds only its files, ${where}`, (t) => {
      const { write, git, run, ok, hook, staged, attempt } = delegationFixture(t, { inSubfolder });
      ok('delegation-index-before');
      attempt();
      const listed = ok('delegation-list');
      for (const file of ATTEMPT_FILES) assert.ok(listed.includes(file), `the list shown to the user names ${file}: ${listed}`);
      hook('echo refused >&2; exit 1');
      const refused = run('delegation-commit');
      assert.notEqual(refused.exitCode, 0, 'the hook refuses the commit');
      assert.deepEqual(staged(), ATTEMPT_FILES, 'control: the refused work is still staged');
      ok('delegation-unstage');
      assert.deepEqual(staged(), [], 'nothing of the attempt is staged');
      hook('exit 0');
      write('executor.txt', 'executor\n');
      git('add', 'executor.txt');
      git('commit', '-q', '-m', 'feat(01-01): executor');
      assert.equal(git('show', '--name-only', '--format=', '--relative', 'HEAD').trim(), 'executor.txt');
      assert.match(git('status', '--porcelain', '-uall'), /kept\.txt/, 'the attempt\'s files are still in the working tree');
    });
  }

  test('what the user staged before the attempt stays staged, as it was staged', (t) => {
    const { write, git, run, ok, hook, staged, attempt } = delegationFixture(t);
    write('mine.txt', 'mine\nstaged\n');
    write('.planning/NOTE.md', 'note\nstaged\n');
    git('add', 'mine.txt', '.planning/NOTE.md');
    write('mine.txt', 'mine\nstaged\nnot staged\n');
    ok('delegation-index-before');
    attempt();
    ok('delegation-list');
    hook('exit 1');
    assert.notEqual(run('delegation-commit').exitCode, 0);
    ok('delegation-unstage');
    assert.deepEqual(staged(), ['.planning/NOTE.md', 'mine.txt']);
    assert.equal(git('show', ':mine.txt'), 'mine\nstaged\n', 'the index holds the staged version, not the later edit');
  });

  test('a failed command that staged files is unstaged by the same block', (t) => {
    const { ok, staged, attempt } = delegationFixture(t);
    ok('delegation-index-before');
    attempt();
    assert.deepEqual(staged(), ['self.txt'], 'control: the command staged a file');
    ok('delegation-unstage');
    assert.deepEqual(staged(), []);
  });

  for (const inSubfolder of [false, true]) {
    test(`the commit takes the listed files and leaves .planning/ staged, ${inSubfolder ? 'in a project below the repository root' : 'at the repository root'}`, (t) => {
      const { write, git, ok, attempt } = delegationFixture(t, { inSubfolder });
      write('.planning/NOTE.md', 'note\nstaged\n');
      git('add', '.planning/NOTE.md');
      ok('delegation-index-before');
      attempt();
      ok('delegation-list');
      ok('delegation-commit');
      assert.equal(git('log', '-1', '--format=%s').trim(), 'feat(01-01): delegated work');
      assert.deepEqual(git('show', '--name-only', '--format=', '--relative', 'HEAD').split('\n').filter(Boolean).sort(), ATTEMPT_FILES);
      assert.match(git('status', '--porcelain', '-uall'), /^M {2}(?:app\/)?\.planning\/NOTE\.md\n$/);
    });
  }

  test('a tracked file in an ignored folder is committed', (t) => {
    const { write, git, ok } = delegationFixture(t);
    write('.gitignore', '.vscode/\n');
    write('.vscode/settings.json', '{}\n');
    git('add', '-f', '.gitignore', '.vscode/settings.json');
    git('commit', '-q', '-m', 'settings');
    ok('delegation-index-before');
    write('.vscode/settings.json', '{"a":1}\n');
    write('.vscode/local.json', 'ignored\n');
    assert.ok(!ok('delegation-list').includes('local.json'), 'control: the list names no ignored new file');
    ok('delegation-commit');
    assert.equal(git('show', '--name-only', '--format=', 'HEAD').trim(), '.vscode/settings.json');
  });

  for (const [what, change] of [
    ['a new file', ({ write }) => write('.env', 'not seen by the user\n')],
    ['an edit of a tracked file', ({ write }) => write('mine.txt', 'edited\n')],
    ['a listed file that became a directory', ({ write, dir }) => { fs.unlinkSync(path.join(dir, 'src', 'i')); write('src/i/unseen', 'unseen\n'); }],
  ]) {
    test(`${what} after the list was shown stops the commit`, (t) => {
      const fixture = delegationFixture(t);
      fixture.ok('delegation-index-before');
      fixture.attempt();
      fixture.ok('delegation-list');
      change(fixture);
      const stopped = fixture.run('delegation-commit');
      assert.equal(stopped.exitCode, 1);
      assert.match(stopped.stderr, /the files changed after the list was shown: nothing was committed/);
      assert.equal(fixture.git('log', '-1', '--format=%s').trim(), 'seed');
      fixture.ok('delegation-list');
      fixture.ok('delegation-commit');
    });
  }

  test('what the command removed and renamed with git itself is committed too', (t) => {
    const { git, ok } = delegationFixture(t);
    ok('delegation-index-before');
    git('rm', '-q', 'gone.txt');
    git('mv', 'kept.txt', 'moved.txt');
    ok('delegation-list');
    ok('delegation-commit');
    assert.deepEqual(git('show', '--name-only', '--no-renames', '--format=', 'HEAD').split('\n').filter(Boolean).sort(), ['gone.txt', 'kept.txt', 'moved.txt']);
    assert.equal(git('status', '--porcelain'), '');
  });

  test('a file name that git would read as pathspec magic is taken as a name', { skip: process.platform === 'win32' && 'no colon in a file name there' }, (t) => {
    const { write, git, ok } = delegationFixture(t);
    ok('delegation-index-before');
    write(':(top) notes.txt', 'notes\n');
    ok('delegation-list');
    ok('delegation-commit');
    assert.equal(git('show', '--name-only', '--format=', 'HEAD').trim(), ':(top) notes.txt');
  });

  test('a SUMMARY that a failed command staged is not left for the executor\'s commit', (t) => {
    const { write, git, ok, staged } = delegationFixture(t);
    ok('delegation-index-before');
    write('.planning/01-01-SUMMARY.md', 'invalid\n');
    git('add', '.planning/01-01-SUMMARY.md');
    ok('delegation-unstage');
    assert.deepEqual(staged(), []);
  });

  test('a file the user only announced with `git add -N` is announced again', (t) => {
    const { write, git, ok, attempt } = delegationFixture(t);
    write('later.txt', 'later\n');
    git('add', '-N', 'later.txt');
    const before = git('status', '--porcelain');
    ok('delegation-index-before');
    attempt();
    ok('delegation-unstage');
    assert.equal(git('status', '--porcelain', '--', 'later.txt', 'self.txt'), ' A later.txt\n?? self.txt\n');
    assert.equal(before, ' A later.txt\n');
  });

  test('on a branch without a commit the user\'s staged files stay staged', (t) => {
    const { git, ok, staged, attempt } = delegationFixture(t);
    git('checkout', '-q', '--orphan', 'fresh');
    const before = git('ls-files', '--stage');
    ok('delegation-index-before');
    attempt();
    ok('delegation-unstage');
    assert.equal(git('ls-files', '--stage'), before);
    assert.ok(staged().includes('mine.txt'));
  });

  test('when the command made a commit itself, what the user had staged stays staged on top of it', (t) => {
    const { write, git, ok, staged, attempt } = delegationFixture(t);
    write('mine.txt', 'mine\nstaged\n');
    git('add', 'mine.txt');
    ok('delegation-index-before');
    write('own.txt', 'own\n');
    git('add', 'own.txt');
    git('commit', '-q', '-m', 'by the command', '--', 'own.txt');
    attempt();
    ok('delegation-unstage');
    assert.deepEqual(staged(), ['mine.txt'], 'own.txt is not shown as deleted, self.txt is not staged');
    assert.equal(git('show', ':mine.txt'), 'mine\nstaged\n');
  });

  test('when the command committed another version of a file the user had staged, the block stops and changes nothing', (t) => {
    const { write, git, run, ok } = delegationFixture(t);
    write('mine.txt', 'mine\nstaged\n');
    write('other.txt', 'other\n');
    git('add', 'mine.txt', 'other.txt');
    ok('delegation-index-before');
    write('mine.txt', 'from the command\n');
    git('commit', '-q', '-m', 'by the command', '--', 'mine.txt');
    const before = git('ls-files', '--stage');
    const stopped = run('delegation-unstage');
    assert.equal(stopped.exitCode, 1);
    assert.match(stopped.stderr, /the attempt made commits, and the index from before cannot be put on top of them: nothing was unstaged/);
    assert.equal(git('ls-files', '--stage'), before);
  });

  test('such a file outside the project\'s own folder stops the block too', (t) => {
    const { dir, git, run, ok } = delegationFixture(t, { inSubfolder: true });
    const above = path.join(dir, '..', 'above.txt');
    fs.writeFileSync(above, 'staged\n');
    git('add', '../above.txt');
    ok('delegation-index-before');
    fs.writeFileSync(above, 'from the command\n');
    git('commit', '-q', '-m', 'by the command', '--', '../above.txt');
    const before = git('ls-files', '--stage', '--full-name', '..');
    assert.equal(run('delegation-unstage').exitCode, 1);
    assert.equal(git('ls-files', '--stage', '--full-name', '..'), before);
  });

  test('a change that git was told not to report is not committed', (t) => {
    const { write, git, ok, attempt } = delegationFixture(t);
    git('update-index', '--assume-unchanged', 'mine.txt');
    write('mine.txt', 'private\n');
    ok('delegation-index-before');
    attempt();
    ok('delegation-list');
    ok('delegation-commit');
    assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort(), ATTEMPT_FILES);
    assert.equal(git('show', 'HEAD:mine.txt'), 'mine\n');
  });

  test('with an empty list the commit block commits nothing, not even what is staged in .planning/', (t) => {
    const { write, git, ok } = delegationFixture(t);
    write('.planning/NOTE.md', 'note\nstaged\n');
    git('add', '.planning/NOTE.md');
    ok('delegation-index-before');
    ok('delegation-list');
    assert.match(ok('delegation-commit'), /Nothing is left to commit/);
    assert.equal(git('log', '-1', '--format=%s').trim(), 'seed');
  });

  test('without a saved index the block stops and changes nothing', (t) => {
    const { git, run, staged, attempt } = delegationFixture(t);
    fs.mkdirSync(path.join(git('rev-parse', '--absolute-git-dir').trim(), 'gsd-handoff'));
    attempt();
    const stopped = run('delegation-unstage');
    assert.equal(stopped.exitCode, 1);
    assert.match(stopped.stderr, /the index was not saved before this attempt/);
    assert.deepEqual(staged(), ['self.txt']);
  });

  test('a file that the command staged and that is gone again does not stop the commit', (t) => {
    const { dir, write, git, ok } = delegationFixture(t);
    ok('delegation-index-before');
    write('kept.txt', 'kept\nmore\n');
    write('.env', 'removed when the user saw it\n');
    write('later.txt', 'announced\n');
    git('add', 'kept.txt', '.env');
    git('add', '-N', 'later.txt');
    fs.unlinkSync(path.join(dir, '.env'));
    fs.unlinkSync(path.join(dir, 'later.txt'));
    ok('delegation-list');
    ok('delegation-commit');
    assert.equal(git('show', '--name-only', '--format=', 'HEAD').trim(), 'kept.txt');
    assert.equal(git('status', '--porcelain'), '');
  });

  test('a hook that formats the files and stages them again leaves nothing to commit', (t) => {
    const { write, git, ok, hook } = delegationFixture(t);
    hook('echo formatted >> kept.txt; echo generated >> mine.txt; git add kept.txt mine.txt');
    ok('delegation-index-before');
    write('kept.txt', 'kept\nmore\n');
    ok('delegation-list');
    ok('delegation-commit');
    assert.equal(git('show', 'HEAD:kept.txt'), 'kept\nmore\nformatted\n', 'control: the hook changed the commit');
    assert.equal(git('show', 'HEAD:mine.txt'), 'mine\ngenerated\n', 'control: and added a file to it');
    assert.equal(git('status', '--porcelain'), '');
  });

  test('a deletion the user had staged survives a command that made a commit', (t) => {
    const { write, git, ok, staged } = delegationFixture(t);
    git('rm', '-q', '--cached', 'mine.txt');
    ok('delegation-index-before');
    write('own.txt', 'own\n');
    git('add', 'own.txt');
    git('commit', '-q', '-m', 'by the command', '--', 'own.txt');
    ok('delegation-unstage');
    assert.deepEqual(staged(), ['mine.txt']);
  });

  test('what the user had staged survives the first commit of a branch', (t) => {
    const { write, git, ok, staged } = delegationFixture(t);
    git('checkout', '-q', '--orphan', 'fresh');
    git('rm', '-q', '-r', '--cached', '.');
    git('add', 'mine.txt');
    ok('delegation-index-before');
    write('own.txt', 'own\n');
    git('add', 'own.txt');
    git('commit', '-q', '-m', 'by the command', '--', 'own.txt');
    ok('delegation-unstage');
    assert.deepEqual(staged(), ['mine.txt']);
  });

  test('an index with a mark that a tree cannot carry is left alone when the command made a commit', (t) => {
    const { write, git, run, ok } = delegationFixture(t);
    git('update-index', '--skip-worktree', 'mine.txt');
    ok('delegation-index-before');
    write('own.txt', 'own\n');
    git('add', 'own.txt');
    git('commit', '-q', '-m', 'by the command', '--', 'own.txt');
    assert.equal(run('delegation-unstage').exitCode, 1);
    assert.match(git('ls-files', '-v', 'mine.txt'), /^S /);
  });

  test('a merge that the command left open stops the block', (t) => {
    const { env, write, git, run, ok } = delegationFixture(t);
    git('checkout', '-q', '-b', 'other');
    write('mine.txt', 'other\n');
    git('commit', '-q', '-am', 'other');
    git('checkout', '-q', '-');
    write('mine.txt', 'here\n');
    git('commit', '-q', '-am', 'here');
    ok('delegation-index-before');
    assert.notEqual(delegationGit(['merge', 'other'], { cwd: path.join(git('rev-parse', '--show-toplevel').trim()), env }).exitCode, 0);
    const before = git('ls-files', '--stage');
    const stopped = run('delegation-unstage');
    assert.equal(stopped.exitCode, 1);
    assert.match(stopped.stderr, /left a merge, cherry-pick or revert open \(MERGE_HEAD\)/);
    assert.equal(git('ls-files', '--stage'), before);
  });
});
}

// ─── #6102 — shared requirements in a parallel worktree wave are marked after the merge ───────────────────
//
// A worktree executor's `update_requirements` gate sees only its own SUMMARY, so a requirement ID declared by two
// plans of one wave is blocked in every executor and none marks it. The orchestrator's post-wave step evaluates
// the same gate once on the merged tree. The real fence of the step fragment runs here against a real project,
// real `requirements ready-ids` / `mark-complete` / `commit`, with only `jq` replaced (the Tester Image has none).
{
const { spawnSync: spawnPostWave } = require('node:child_process');
const { createTempGitProject: postWaveProject, cleanup: postWaveCleanup, TOOLS_PATH: POST_WAVE_TOOLS } = require('./helpers.cjs');
const { HOOK_FANOUT_TIMEOUT_MS: POST_WAVE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { splitLines: postWaveSplitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const FRAGMENT = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'post-wave-requirements.md');

// The two filters the fence uses, with jq's semantics for them; any other filter fails loudly.
const JQ_STUB = [
  'const f = process.argv[process.argv.length - 1];',
  "let s = ''; process.stdin.on('data', (d) => { s += d; }).on('end', () => {",
  '  const doc = JSON.parse(s);',
  "  const table = { '.requirements[]?': doc.requirements, '.ready[]': doc.ready };",
  '  if (!Object.prototype.hasOwnProperty.call(table, f)) { process.stderr.write("jq stub: unsupported filter " + f); process.exit(3); }',
  "  for (const v of table[f] || []) process.stdout.write(v + '\\n');",
  '});',
].join('\n');

function fenceOf() {
  const text = fs.readFileSync(FRAGMENT, 'utf8');
  const open = text.indexOf('```bash\n');
  assert.ok(open >= 0, 'the fragment must carry its bash fence');
  const close = text.indexOf('\n```', open + 8);
  return postWaveSplitLines(text.slice(open + 8, close)).join('\n');
}

// Plan layouts the orchestrator meets: root plans named by stem, and a slug id plus a nested `plans/PLAN-<n>.md`.
const POST_WAVE_LAYOUTS = {
  root: { one: { id: '01-01', plan: '01-01-PLAN.md', summary: '01-01-SUMMARY.md' }, two: { id: '01-02', plan: '01-02-PLAN.md', summary: '01-02-SUMMARY.md' } },
  slugAndNested: {
    one: { id: '01-01-api', plan: '01-01-api-PLAN.md', summary: '01-01-api-SUMMARY.md' },
    two: { id: 'plans/PLAN-2.md', plan: 'plans/PLAN-2.md', summary: 'plans/SUMMARY-2.md' },
  },
};

function waveFixture(t, { summaries, layout = 'root' }) {
  const proj = postWaveProject();
  t.after(() => postWaveCleanup(proj));
  const phaseDir = path.join(proj, '.planning', 'phases', '01-alpha');
  fs.mkdirSync(path.join(phaseDir, 'plans'), { recursive: true });
  const { one, two } = POST_WAVE_LAYOUTS[layout];
  const plan = (n, reqs) => `---\nphase: 01-alpha\nplan: ${n}\nwave: 1\nrequirements: [${reqs}]\n---\n# Plan ${n}\n`;
  fs.writeFileSync(path.join(phaseDir, one.plan), plan('01', 'REQ-01, REQ-02'));
  fs.writeFileSync(path.join(phaseDir, two.plan), plan('02', 'REQ-01'));
  for (const n of summaries) fs.writeFileSync(path.join(phaseDir, n === '01' ? one.summary : two.summary), '# Summary\n');
  fs.writeFileSync(path.join(proj, '.planning', 'REQUIREMENTS.md'), [
    '# Requirements', '', '- [ ] **REQ-01**: shared by both plans', '- [ ] **REQ-02**: plan one only', '',
    '## Traceability', '', '| Requirement | Phase | Status |', '|---|---|---|',
    '| REQ-01 | Phase 1 | Pending |', '| REQ-02 | Phase 1 | Pending |', '',
  ].join('\n'));
  fs.writeFileSync(path.join(proj, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: Alpha\n\n**Goal**: g\n');
  fs.writeFileSync(path.join(proj, '.planning', 'config.json'), '{}');
  gitInProject(proj, ['add', '-A']);
  gitInProject(proj, ['commit', '-q', '-m', 'seed']);
  return { proj, phaseDir };
}
function gitInProject(proj, args) {
  const r = spawnPostWave('git', args, { cwd: proj, encoding: 'utf8', timeout: POST_WAVE_TIMEOUT_MS });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function runFence(proj, phaseDir, testExit, wavePlanIds = '01-01 01-02') {
  // the fence loops over `{completed_plan_ids}`: the orchestrator writes the completed plans out as a literal list
  const requirementsPath = path.join(proj, '.planning', 'REQUIREMENTS.md');
  const script = [
    `gsd_run() { node '${POST_WAVE_TOOLS}' "$@"; }`,
    "GSD_WS=''", // the assignment the fence's guard asks for; no workstream here
    `jq() { node -e '${JQ_STUB.replace(/'/g, "'\\''")}' -- "$@"; }`,
    `TEST_EXIT=${testExit} PHASE_DIR='${phaseDir}' PHASE_NUMBER=1 N=1`,
    fenceOf().split('{requirements_path}').join(requirementsPath).split('{completed_plan_ids}').join(wavePlanIds),
  ].join('\n');
  const r = spawnPostWave('bash', ['-c', script], { cwd: proj, encoding: 'utf8', timeout: POST_WAVE_TIMEOUT_MS });
  assert.equal(r.status, 0, `the fence must run clean: ${r.stderr}`);
  const text = fs.readFileSync(requirementsPath, 'utf8');
  return (id) => new RegExp(`- \\[x\\] \\*\\*${id}\\*\\*`).test(text);
}

describe('#6102: the orchestrator marks shared requirements complete once the wave has merged', () => {
  test('two plans declaring the same ID, both summarized: the shared ID and the single-plan ID are marked and committed', (t) => {
    const { proj, phaseDir } = waveFixture(t, { summaries: ['01', '02'] });
    const marked = runFence(proj, phaseDir, 0);
    assert.equal(marked('REQ-01'), true, 'the shared ID is complete');
    assert.equal(marked('REQ-02'), true, 'the single-plan ID is complete');
    assert.match(gitInProject(proj, ['log', '-1', '--format=%s']), /mark shared requirements complete after wave 1/);
    assert.equal(gitInProject(proj, ['status', '--porcelain', '--', '.planning/REQUIREMENTS.md']).trim(), '', 'the marked file is committed');
  });

  test('an ID with a declaring plan that has no summary is not marked; the ready ID still is', (t) => {
    // WAVE_PLAN_IDS lists the plans that COMPLETED in the wave: plan 02 produced no summary, so it is not in it
    const { proj, phaseDir } = waveFixture(t, { summaries: ['01'] });
    const marked = runFence(proj, phaseDir, 0, '01-01');
    assert.equal(marked('REQ-01'), false, 'plan 02 has no summary yet');
    assert.equal(marked('REQ-02'), true);
  });

  test('a slug plan id and a nested plan path resolve to their plan files: the shared ID is marked', (t) => {
    const { proj, phaseDir } = waveFixture(t, { summaries: ['01', '02'], layout: 'slugAndNested' });
    const marked = runFence(proj, phaseDir, 0, '01-01-api plans/PLAN-2.md');
    assert.equal(marked('REQ-01'), true, 'the shared ID is complete');
    assert.equal(marked('REQ-02'), true, 'the single-plan ID is complete');
  });

  test('a completed plan whose file cannot be found is skipped, never aborting the pass', (t) => {
    const { proj, phaseDir } = waveFixture(t, { summaries: ['01', '02'] });
    const marked = runFence(proj, phaseDir, 0, '09-99 01-01 01-02');
    assert.equal(marked('REQ-01'), true, 'the plans that exist are still settled');
    assert.equal(marked('REQ-02'), true);
  });

  test('nothing is marked when the post-merge tests failed or timed out', (t) => {
    for (const testExit of [1, 124]) {
      const { proj, phaseDir } = waveFixture(t, { summaries: ['01', '02'] });
      const marked = runFence(proj, phaseDir, testExit);
      assert.equal(marked('REQ-01') || marked('REQ-02'), false, `TEST_EXIT=${testExit}`);
      assert.equal(gitInProject(proj, ['log', '-1', '--format=%s']).trim(), 'seed', 'no commit either');
    }
  });

  test('a gaps_found revert still reverts what the post-wave pass marked', (t) => {
    const { proj, phaseDir } = waveFixture(t, { summaries: ['01', '02'] });
    runFence(proj, phaseDir, 0);
    const revert = spawnPostWave('node', [POST_WAVE_TOOLS, 'query', 'requirements.revert-phase', 'REQ-01', 'REQ-02'], { cwd: proj, encoding: 'utf8', timeout: POST_WAVE_TIMEOUT_MS });
    assert.equal(revert.status, 0, revert.stderr);
    const text = fs.readFileSync(path.join(proj, '.planning', 'REQUIREMENTS.md'), 'utf8');
    assert.equal(/- \[x\] \*\*REQ-0[12]\*\*/.test(text), false, 'both IDs are unchecked again');
  });

  test('the host step and execute-plan point at the fragment, and execute-plan no longer promises a worktree re-evaluation', () => {
    const host = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(host.includes('execute-phase/steps/post-wave-requirements.md'), 'step 5.7 must read the fragment');
    const executePlan = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-plan.md'), 'utf-8');
    assert.ok(executePlan.includes('in the same tree'), 'the re-evaluation claim is qualified to one tree');
    assert.ok(executePlan.includes('post-wave-requirements.md'), 'execute-plan names the orchestrator pass that settles worktree-mode shared IDs');
  });
});
}

// ─── #6117 — the stall check sees a worktree executor's commits before the wave merges ──────────────────────
//
// An `isolation="worktree"` executor commits to its own unmerged agent branch, so the `${EXPECTED_BRANCH}` probe read
// no progress from a working executor and the stall pause fired. The progress policy asks the evaluation-scope
// resolver for the plan's commits across every local branch. The real fence runs here against a real git repository
// with the variables the ORCHESTRATOR has (`PHASE_NUMBER`, `DISPATCH_TS`, and the `{plan_padded}` placeholder it
// substitutes): an executor that has committed on an agent branch after dispatch is progress; one that has not, one
// whose only commits predate dispatch, and a different plan's commits are not. Every date is fixed, so no assertion
// depends on the clock.
{
const { spawnSync: spawnStall } = require('node:child_process');
const { createTempGitProject: stallProject, cleanup: stallCleanup, TOOLS_PATH: STALL_TOOLS } = require('./helpers.cjs');
const { HOOK_FANOUT_TIMEOUT_MS: STALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { splitLines: stallSplitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const POLICY = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'executor-progress-policy.md');
const POLICY_HEADING = "## A `harness-worktree` executor's commits are not on the expected branch (#6117)";

function probeFence() {
  const text = fs.readFileSync(POLICY, 'utf8');
  const heading = text.indexOf(POLICY_HEADING);
  assert.ok(heading >= 0, 'the progress policy must carry the #6117 section');
  const open = text.indexOf('```bash\n', heading);
  assert.ok(open >= 0, 'the #6117 section must carry the probe fence');
  return stallSplitLines(text.slice(open + 8, text.indexOf('\n```', open + 8))).join('\n');
}

function stallGit(proj, args, env = {}) {
  const r = spawnStall('git', args, { cwd: proj, encoding: 'utf8', timeout: STALL_TIMEOUT_MS, env: { ...process.env, ...env } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

/** A commit on `branch` (created off the current HEAD when new) with `subject`, dated `iso` (always explicit). */
function commitOn(proj, branch, subject, iso) {
  const exists = spawnStall('git', ['rev-parse', '--verify', '-q', branch], { cwd: proj, timeout: STALL_TIMEOUT_MS }).status === 0;
  stallGit(proj, exists ? ['checkout', '-q', branch] : ['checkout', '-q', '-b', branch]);
  stallGit(proj, ['commit', '-q', '--allow-empty', '-m', subject], { GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso });
}

const epoch = (iso) => Math.floor(Date.parse(iso) / 1000);
const DISPATCH = '2026-03-10T10:00:00Z';
const AFTER = '2026-03-10T10:07:00Z';
const LATER = '2026-03-10T10:09:30Z';
const BEFORE = '2026-03-10T09:00:00Z';

/** The fence as the orchestrator runs it: `{plan_padded}` substituted, the orchestrator's own variables set. */
function spawnProbe(proj, { dispatchTs = DISPATCH, plan = '01', phase = '08', gsdRun = null, fence = probeFence() } = {}) {
  const run = gsdRun ?? `gsd_run() { node '${STALL_TOOLS}' "$@"; }`;
  // GSD_WS: the assignment the fence's guard asks for; no workstream here.
  const script = [run, `GSD_WS='' DISPATCH_TS='${dispatchTs}' PHASE_NUMBER='${phase}'`, fence.split('{plan_padded}').join(plan), 'printf "%s" "$LAST_PLAN_COMMIT"'].join('\n');
  return spawnStall('bash', ['-c', script], { cwd: proj, encoding: 'utf8', timeout: STALL_TIMEOUT_MS });
}

function runProbe(proj, options) {
  const r = spawnProbe(proj, options);
  assert.equal(r.status, 0, `the probe must run clean: ${r.stderr}`);
  return r.stdout.trim();
}

describe('#6117: the stall probe counts a worktree executor\'s unmerged commits as progress', () => {
  function repo(t) {
    const proj = stallProject();
    t.after(() => stallCleanup(proj));
    stallGit(proj, ['checkout', '-q', '-b', 'orchestrator']);
    return proj;
  }

  test('a commit for the plan on an unmerged agent branch after dispatch is progress, at exactly its commit time', (t) => {
    const proj = repo(t);
    commitOn(proj, 'worktree-agent-abc', 'test(08-01): add failing tests', AFTER);
    stallGit(proj, ['checkout', '-q', 'orchestrator']);
    assert.equal(runProbe(proj), String(epoch(AFTER)));
    assert.equal(stallGit(proj, ['log', 'orchestrator', `--since=${DISPATCH}`, '--grep=(08-01)', '-F', '--oneline']).trim(), '', 'the expected-branch probe alone reads nothing');
  });

  test('the latest of several commits, on several agent branches, wins', (t) => {
    const proj = repo(t);
    commitOn(proj, 'worktree-agent-abc', 'test(08-01): first', AFTER);
    commitOn(proj, 'worktree-agent-def', 'feat(08-01): second', LATER);
    stallGit(proj, ['checkout', '-q', 'orchestrator']);
    assert.equal(runProbe(proj), String(epoch(LATER)));
  });

  test('no commit for the plan on any branch is no progress', (t) => {
    const proj = repo(t);
    commitOn(proj, 'worktree-agent-abc', 'feat(08-02): a different plan', AFTER);
    assert.equal(runProbe(proj), '');
  });

  test('commits that predate dispatch are no progress', (t) => {
    const proj = repo(t);
    commitOn(proj, 'worktree-agent-abc', 'feat(08-01): earlier work', BEFORE);
    assert.equal(runProbe(proj), '');
  });

  test('a commit made after dispatch is progress and one made before it is not, across the dispatch instant', (t) => {
    const proj = repo(t);
    commitOn(proj, 'worktree-agent-abc', 'feat(08-01): one second before', '2026-03-10T09:59:59Z');
    assert.equal(runProbe(proj), '', 'one second before dispatch');
    commitOn(proj, 'worktree-agent-abc', 'feat(08-01): one second after', '2026-03-10T10:00:01Z');
    assert.equal(runProbe(proj), String(epoch('2026-03-10T10:00:01Z')), 'one second after dispatch');
  });

  test('the plan token is matched as the whole plan: another phase and a longer plan number are not progress', (t) => {
    const proj = repo(t);
    commitOn(proj, 'worktree-agent-abc', 'feat(18-01): another phase', AFTER);
    commitOn(proj, 'worktree-agent-abc', 'feat(08-011): a longer plan number', AFTER);
    assert.equal(runProbe(proj), '', 'only `(08-01)` itself counts');
  });

  test('an unpadded phase number finds the padded subject', (t) => {
    const proj = repo(t);
    commitOn(proj, 'worktree-agent-abc', 'feat(08-01): padded subject', AFTER);
    assert.equal(runProbe(proj, { phase: '8' }), String(epoch(AFTER)), 'phase 8 finds the (08-01) subject');
  });

  test('a scope the resolver reports unavailable, or answers unreadably, is no progress and no error exit', (t) => {
    const proj = repo(t);
    commitOn(proj, 'worktree-agent-abc', 'feat(08-01): work', AFTER);
    assert.equal(runProbe(proj, { gsdRun: 'gsd_run() { return 69; }' }), '', 'the resolver reports unavailable');
    assert.equal(runProbe(proj, { gsdRun: 'gsd_run() { echo not-json; }' }), '', 'a non-JSON answer');
    assert.equal(runProbe(proj, { dispatchTs: '$(touch injected)' }), '', 'an unsafe dispatch timestamp is refused by the resolver, not executed');
    assert.equal(fs.existsSync(path.join(proj, 'injected')), false, 'nothing was executed');
  });

  // #7876: only the unavailable status (69) is an answer; every other failed call stops the probe.
  for (const status of [1, 68, 70, 127]) {
    test(`a resolver call that fails with status ${status} stops the probe with that status and its message`, (t) => {
      const proj = repo(t);
      const r = spawnProbe(proj, { gsdRun: `gsd_run() { echo "resolver failed" >&2; return ${status}; }` });
      assert.equal(r.status, status, r.stderr);
      assert.match(r.stderr, /resolver failed/);
      assert.equal(r.stdout, '', 'nothing after the failed call runs');
    });
  }

  test('the resolver keeps the reachable-from-ref contract without --all-branches, and the flag is for plan and quick units only', (t) => {
    const proj = repo(t);
    commitOn(proj, 'worktree-agent-abc', 'test(08-01): add failing tests', AFTER);
    stallGit(proj, ['checkout', '-q', 'orchestrator']);
    const scope = (...args) => {
      const r = spawnStall('node', [STALL_TOOLS, 'check', 'evaluation-scope', ...args, '--raw'], { cwd: proj, encoding: 'utf8', timeout: STALL_TIMEOUT_MS });
      return { status: r.status, json: r.stdout.trim() === '' ? null : JSON.parse(r.stdout) };
    };
    const plain = scope('--plan', '08-01', '--commits-only');
    assert.equal(plain.json.commits.length, 0, 'the unmerged agent branch is not reachable from the orchestrator ref (#5164 contract)');
    assert.equal('latestCommitTime' in plain.json, false, 'the field exists only with --all-branches');
    const wide = scope('--plan', '08-01', '--commits-only', '--all-branches');
    assert.equal(wide.json.commits.length, 1);
    assert.equal(wide.json.latestCommitTime, epoch(AFTER));
    assert.equal(scope('--plan', '08-02', '--commits-only', '--all-branches').json.latestCommitTime, null, 'null when nothing matched');
    const quick = scope('--quick', '260310-abc', '--commits-only', '--all-branches');
    assert.equal(quick.json.latestCommitTime, null, 'quick units take the flag too');
    for (const args of [['--phase', '08', '--all-branches'], ['--plan', '08-01', '--all-branches', '--milestone-bound']]) {
      const r = spawnStall('node', [STALL_TOOLS, 'check', 'evaluation-scope', ...args, '--raw'], { cwd: proj, encoding: 'utf8', timeout: STALL_TIMEOUT_MS });
      assert.notEqual(r.status, 0, `${args.join(' ')} is a usage failure`);
    }
  });

  test('the step names the probe and the policy keeps the sequential probe and the three-option pause', () => {
    const host = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.ok(host.includes('`harness-worktree` plan: plan commits on any branch, #6117'), 'step 4 names the worktree-isolation probe');
    assert.ok(host.includes('`continue waiting`, `kill and retry`, or'), 'the three-option pause is unchanged');
    const policy = fs.readFileSync(POLICY, 'utf8');
    assert.ok(policy.includes('plans on `none` (sequential) keep the `${EXPECTED_BRANCH}` probe'), 'sequential and none isolation keep the expected-branch probe');
  });
});
}
