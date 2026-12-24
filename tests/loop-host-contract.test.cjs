'use strict';

/**
 * loop-host-contract.test.cjs — behavioral tests for gen-loop-host-contract.cjs.
 *
 * ADR-894 phase 3a-impl-2.
 * Uses node:test + node:assert/strict.
 * NO source-grep: tests use in-memory fixtures and real workflow files.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('fast-check');

const { cleanup } = require('./helpers.cjs');

const {
  parseLoopHostBlock,
  crossCheckRoles,
  crossCheckRoleFamilies,
  assertPointsCoverage,
  buildContract,
  serializeContract,
  normalizeLineEndings,
  STEP_WORKFLOWS,
  CANONICAL_POINTS,
  EXPECTED_POINTS_BY_STEP,
  ROLE_TO_AGENT,
  ROLE_FAMILY,
  ROLES_WITHOUT_AGENT_FILE,
} = require('../scripts/gen-loop-host-contract.cjs');

const { LOOP_HOST_CONTRACT } = require('../gsd-core/bin/lib/loop-host-contract.cjs');

const ROOT = path.resolve(__dirname, '..');
const CONTRACT_PATH = path.join(ROOT, 'gsd-core', 'bin', 'lib', 'loop-host-contract.cjs');

// ─── Helper: write a temporary workflows directory ────────────────────────────

function makeTempWorkflowsDir(files) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lhc-test-'));
  for (const [name, content] of Object.entries(files)) {
    // Auxiliary hosts may live in a step subdirectory (#5118:
    // execute-phase/steps/verify-phase-goal.md).
    fs.mkdirSync(path.dirname(path.join(tmpDir, name)), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, name), content, 'utf8');
  }
  return tmpDir;
}

// ─── Minimal valid workflow content templates ─────────────────────────────────

// `wiredPoints` defaults to every declared point: a real host both declares a
// point in its header AND renders it in its body (#5848). A test that needs a
// declared-but-undispatched point passes a shorter list.
function makeWorkflow(step, points, roles, produces, consumes, extraContent, wiredPoints) {
  const pointsList = points.join(', ');
  const rolesList = roles.join(', ');
  const producesList = produces.join(', ');
  const consumesList = consumes.join(', ');
  const sites = (wiredPoints || points)
    .map((p) => 'HOOKS_JSON=$(gsd_run loop render-hooks ' + p + ' --raw)\n')
    .join('');
  return (
    '<!-- gsd:loop-host\n' +
    'step: ' + step + '\n' +
    'points: ' + pointsList + '\n' +
    'agent-roles: ' + rolesList + '\n' +
    'produces: ' + producesList + '\n' +
    'consumes: ' + consumesList + '\n' +
    '-->\n' +
    sites +
    (extraContent || '')
  );
}

// #7143: an executor prompt block as the two templates hold it.
const EXECUTOR_PROMPT = '<objective>\n${EXECUTOR_CONTRIBUTIONS}\n</success_criteria>\n';

// Minimal valid set of 5 workflows matching the canonical contract
function makeValidWorkflowFiles() {
  return {
    'discuss-phase.md': makeWorkflow('discuss', ['discuss:pre', 'discuss:post'], ['orchestrator'], ['CONTEXT.md'], []),
    'plan-phase.md': makeWorkflow(
      'plan', ['plan:pre', 'plan:post'],
      ['researcher', 'planner', 'checker'],
      ['PLAN.md'], ['CONTEXT.md'],
      // Cross-check content: must contain the agent names
      'gsd-phase-researcher gsd-planner gsd-plan-checker',
    ),
    'quick.md': [
      'PLAN_PRE_HOOKS_JSON=$(gsd_run loop render-hooks plan:pre --raw)',
      'For each active entry where `kind == "contribution"` and `into == "planner"`: inject.',
      '',
    ].join('\n'),
    'execute-phase.md': makeWorkflow(
      'execute', ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'],
      ['executor', 'verifier'],
      ['SUMMARY.md'], ['PLAN.md'],
      `gsd-executor gsd-verifier\n${EXECUTOR_PROMPT}`,
    ),
    // #7143: the executor's landing site.
    'execute-phase/steps/executor-isolation-dispatch.md': EXECUTOR_PROMPT,
    'execute-phase/steps/per-plan-executor-routing.md':
      'EXECUTOR_CONTRIBUTIONS=$(gsd_run loop render-hooks execute:wave:pre --into executor)\n',
    // #5848: execute:pre's dispatch lives in its step file.
    'execute-phase/steps/pre-execute-gate-hooks.md': [
      'EXECUTE_PRE_HOOKS_JSON=$(gsd_run loop render-hooks execute:pre --raw)',
      'For each active entry where `kind == "contribution"`: inject.',
      'For each active entry where `kind == "step"`: dispatch.',
      'For each active entry where `kind == "gate"`: evaluate.',
      '',
    ].join('\n'),
    // #5118: the shared verification step hosts execute:post step/gate dispatch.
    'execute-phase/steps/verify-phase-goal.md': [
      'EXECUTE_POST_HOOKS_JSON=$(gsd_run loop render-hooks execute:post --raw)',
      'For each active entry where `kind == "step"`: dispatch.',
      'For each active entry where `kind == "gate"`: evaluate.',
      // #5984: the verifier's landing site, asserted by the generator's contribution/verifier auxiliary entry.
      'For each active entry where `kind == "contribution"` and `into == "verifier"`: inject.',
      '',
    ].join('\n'),
    'verify-work.md': makeWorkflow('verify', ['verify:pre', 'verify:post'], ['orchestrator'], ['UAT.md'], ['SUMMARY.md']),
    'ship.md': makeWorkflow('ship', ['ship:pre', 'ship:post'], ['orchestrator'], [], ['UAT.md']),
    // #3997: the review host is its own landing site for `into: reviewer` contributions.
    'review.md': makeWorkflow(
      'review', ['review:pre'], ['reviewer'], [], ['PLAN.md'],
      'For each active entry where `kind == "contribution"` and `into == "reviewer"`: insert.\n',
    ),
  };
}

// ─── 1. parseLoopHostBlock ────────────────────────────────────────────────────

describe('parseLoopHostBlock', () => {
  test('parses a valid block correctly', () => {
    const content = makeWorkflow(
      'plan', ['plan:pre', 'plan:post'],
      ['researcher', 'planner', 'checker'],
      ['PLAN.md'], ['CONTEXT.md'],
    );
    const result = parseLoopHostBlock(content, 'plan-phase.md');
    assert.strictEqual(result.step, 'plan');
    assert.deepEqual(result.points, ['plan:pre', 'plan:post']);
    assert.deepEqual(result.agentRoles, ['researcher', 'planner', 'checker']);
    assert.deepEqual(result.coreArtifacts.produces, ['PLAN.md']);
    assert.deepEqual(result.coreArtifacts.consumes, ['CONTEXT.md']);
  });

  test('parses empty produces field as empty array', () => {
    const content = makeWorkflow(
      'ship', ['ship:pre', 'ship:post'], ['orchestrator'], [], ['UAT.md'],
    );
    const result = parseLoopHostBlock(content, 'ship.md');
    assert.deepEqual(result.coreArtifacts.produces, []);
    assert.deepEqual(result.coreArtifacts.consumes, ['UAT.md']);
  });

  test('parses empty consumes field as empty array', () => {
    const content = makeWorkflow(
      'discuss', ['discuss:pre', 'discuss:post'], ['orchestrator'], ['CONTEXT.md'], [],
    );
    const result = parseLoopHostBlock(content, 'discuss-phase.md');
    assert.deepEqual(result.coreArtifacts.consumes, []);
    assert.deepEqual(result.coreArtifacts.produces, ['CONTEXT.md']);
  });

  test('throws when block is missing', () => {
    assert.throws(
      () => parseLoopHostBlock('no block here\n<purpose>hello</purpose>', 'test.md'),
      /missing.*gsd:loop-host/,
    );
  });

  test('throws when step field is missing from block', () => {
    const content =
      '<!-- gsd:loop-host\n' +
      'points: plan:pre, plan:post\n' +
      'agent-roles: orchestrator\n' +
      'produces:\n' +
      'consumes:\n' +
      '-->\n';
    assert.throws(
      () => parseLoopHostBlock(content, 'test.md'),
      /missing required field "step"/,
    );
  });

  test('throws when points field is empty', () => {
    const content =
      '<!-- gsd:loop-host\n' +
      'step: plan\n' +
      'points:\n' +
      'agent-roles: orchestrator\n' +
      'produces:\n' +
      'consumes:\n' +
      '-->\n';
    assert.throws(
      () => parseLoopHostBlock(content, 'test.md'),
      /"points" must have at least one value/,
    );
  });

  test('parses multi-value fields with spaces correctly', () => {
    const content = makeWorkflow(
      'execute',
      ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'],
      ['executor', 'verifier'],
      ['SUMMARY.md'], ['PLAN.md'],
    );
    const result = parseLoopHostBlock(content, 'execute-phase.md');
    assert.deepEqual(result.points, ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post']);
    assert.deepEqual(result.agentRoles, ['executor', 'verifier']);
  });
});

// ─── 2. crossCheckRoles ───────────────────────────────────────────────────────

describe('crossCheckRoles', () => {
  test('passes for orchestrator-only roles (no agent file needed)', () => {
    const errors = crossCheckRoles('anything', ['orchestrator'], 'discuss-phase.md');
    assert.deepEqual(errors, []);
  });

  test('passes when agent name is present in content', () => {
    const content = 'Agent(subagent_type="gsd-planner") Agent(subagent_type="gsd-phase-researcher") gsd-plan-checker';
    const errors = crossCheckRoles(content, ['researcher', 'planner', 'checker'], 'plan-phase.md');
    assert.deepEqual(errors, []);
  });

  test('fails when declared role has no agent reference in content', () => {
    const content = 'gsd-phase-researcher gsd-plan-checker'; // planner missing
    const errors = crossCheckRoles(content, ['researcher', 'planner', 'checker'], 'plan-phase.md');
    assert.strictEqual(errors.length, 1, 'expected exactly 1 error for missing planner');
    assert.match(errors[0], /planner.*gsd-planner/);
  });

  test('fails when declared role is unknown (not in ROLE_TO_AGENT)', () => {
    const content = 'gsd-executor gsd-verifier';
    const errors = crossCheckRoles(content, ['executor', 'nonexistent-role'], 'execute-phase.md');
    assert.ok(errors.some((e) => e.includes('nonexistent-role') && e.includes('ROLE_TO_AGENT')));
  });
});

// ─── 2b. crossCheckRoleFamilies (#4740) ──────────────────────────────────────

describe('crossCheckRoleFamilies (#4740)', () => {
  test('accepts the execution family at execute', () => {
    const errors = crossCheckRoleFamilies('execute', ['executor', 'verifier'], 'execute-phase.md');
    assert.deepEqual(errors, []);
  });

  test('accepts orchestrator at discuss', () => {
    const errors = crossCheckRoleFamilies('discuss', ['orchestrator'], 'discuss-phase.md');
    assert.deepEqual(errors, []);
  });

  test('accepts the planning family at plan', () => {
    const errors = crossCheckRoleFamilies('plan', ['researcher', 'planner', 'checker'], 'plan-phase.md');
    assert.deepEqual(errors, []);
  });

  test('accepts orchestrator at verify and ship', () => {
    assert.deepEqual(crossCheckRoleFamilies('verify', ['orchestrator'], 'verify-work.md'), []);
    assert.deepEqual(crossCheckRoleFamilies('ship', ['orchestrator'], 'ship.md'), []);
  });

  test('a strict subset of the family is legal', () => {
    const errors = crossCheckRoleFamilies('execute', ['executor'], 'execute-phase.md');
    assert.deepEqual(errors, []);
  });

  test('rejects orchestrator added to execute', () => {
    const errors = crossCheckRoleFamilies('execute', ['executor', 'verifier', 'orchestrator'], 'execute-phase.md');
    assert.strictEqual(errors.length, 1, 'expected exactly 1 error');
    assert.match(errors[0], /orchestrator/);
    assert.match(errors[0], /execute/);
  });

  test('rejects an execution role at an orchestration step', () => {
    const errors = crossCheckRoleFamilies('discuss', ['orchestrator', 'executor'], 'discuss-phase.md');
    assert.strictEqual(errors.length, 1, 'expected exactly 1 error');
    assert.match(errors[0], /executor/);
  });

  test('rejects an execution role at plan', () => {
    const errors = crossCheckRoleFamilies('plan', ['planner', 'executor'], 'plan-phase.md');
    assert.strictEqual(errors.length, 1, 'expected exactly 1 error');
    assert.match(errors[0], /executor/);
  });

  test('rejects a planning role at execute', () => {
    const errors = crossCheckRoleFamilies('execute', ['executor', 'planner'], 'execute-phase.md');
    assert.strictEqual(errors.length, 1, 'expected exactly 1 error');
    assert.match(errors[0], /planner/);
  });

  test('rejects a role with no family', () => {
    const errors = crossCheckRoleFamilies('execute', ['executer'], 'execute-phase.md');
    assert.ok(errors.length >= 1, 'expected at least 1 error');
    assert.ok(errors.some((e) => e.includes('executer')));
  });

  test('fails closed on an unknown step', () => {
    const errors = crossCheckRoleFamilies('audit', ['orchestrator'], 'audit.md');
    assert.strictEqual(errors.length, 1, 'expected exactly 1 error for unknown step');
    assert.match(errors[0], /audit/);
  });

  test('rejects a role whose capitalization does not match', () => {
    const errors = crossCheckRoleFamilies('execute', ['Orchestrator'], 'execute-phase.md');
    assert.ok(errors.length >= 1, 'capitalized role must not silently match');
    assert.ok(errors.some((e) => e.includes('Orchestrator')));
  });

  test('a duplicated in-family role is not an error', () => {
    const errors = crossCheckRoleFamilies('execute', ['executor', 'executor'], 'execute-phase.md');
    assert.deepEqual(errors, []);
  });

  test('reports every offending role, not just the first', () => {
    const errors = crossCheckRoleFamilies('execute', ['executor', 'orchestrator', 'planner'], 'execute-phase.md');
    assert.strictEqual(errors.length, 2, 'expected one error per offending role');
    const combined = errors.join('\n');
    assert.ok(combined.includes('orchestrator'));
    assert.ok(combined.includes('planner'));
  });

  test('is pure and does not mutate its arguments', () => {
    // Deliberately NOT alphabetically sorted — an in-place agentRoles.sort()
    // must be caught by THIS test, not merely coincide with already-sorted
    // input (#4740 review finding).
    const agentRoles = ['verifier', 'executor', 'orchestrator'];
    const snapshot = agentRoles.slice();
    const first = crossCheckRoleFamilies('execute', agentRoles, 'execute-phase.md');
    assert.deepEqual(agentRoles, snapshot, 'input array must not be mutated');
    const second = crossCheckRoleFamilies('execute', agentRoles, 'execute-phase.md');
    assert.deepEqual(first, second, 'repeated calls must produce identical results');
    assert.deepEqual(agentRoles, snapshot, 'input array must still not be mutated after second call');
  });

  test('ROLE_FAMILY and ROLE_TO_AGENT cover the exact same role-name domain (#4740)', () => {
    // Generative-fix-divergence guard: ROLE_FAMILY and ROLE_TO_AGENT are parallel
    // constants over the same role-name domain (every non-orchestrator role, plus
    // orchestrator which is family-only). Exact set equality both directions —
    // not a subset check — so adding a role to only one map is caught here.
    const familyKeys = new Set(Object.keys(ROLE_FAMILY));
    // Roles with no gsd agent file (the host itself, the external review lanes) are family-only.
    const expectedKeys = new Set([...Object.keys(ROLE_TO_AGENT), ...ROLES_WITHOUT_AGENT_FILE]);
    assert.deepEqual(
      [...familyKeys].sort(),
      [...expectedKeys].sort(),
      'ROLE_FAMILY keys must equal ROLE_TO_AGENT keys plus ROLES_WITHOUT_AGENT_FILE, exactly',
    );
    assert.deepEqual(
      Object.keys(ROLE_TO_AGENT).filter((r) => ROLES_WITHOUT_AGENT_FILE.has(r)),
      [],
      'a role cannot be both agent-mapped and exempt from the agent-file check',
    );
  });

  test('accepts reviewer at review and only there (#3997)', () => {
    assert.deepEqual(crossCheckRoleFamilies('review', ['reviewer'], 'review.md'), []);
    assert.strictEqual(crossCheckRoleFamilies('execute', ['reviewer'], 'execute-phase.md').length, 1);
    assert.strictEqual(crossCheckRoleFamilies('review', ['orchestrator'], 'review.md').length, 1);
  });

  test('property: in-family subsets pass, any foreign role fails', () => {
    const ROLE_FAMILY_LOCAL = {
      orchestrator: 'orchestration',
      researcher: 'planning', planner: 'planning', checker: 'planning',
      executor: 'execution', verifier: 'execution', 'code-reviewer': 'execution',
    };
    const familyRoles = {
      orchestration: ['orchestrator'],
      planning: ['researcher', 'planner', 'checker'],
      execution: ['executor', 'verifier', 'code-reviewer'],
    };
    const stepsByFamily = {
      discuss: 'orchestration', plan: 'planning', execute: 'execution',
      verify: 'orchestration', ship: 'orchestration',
    };
    const steps = Object.keys(stepsByFamily);

    fc.assert(
      fc.property(
        fc.constantFrom(...steps),
        fc.subarray(Object.keys(ROLE_FAMILY_LOCAL), { minLength: 1 }),
        (step, roles) => {
          const family = stepsByFamily[step];
          const inFamilySubset = familyRoles[family];
          const errors = crossCheckRoleFamilies(step, inFamilySubset, 'x.md');
          assert.deepEqual(errors, []);

          const hasForeign = roles.some((r) => ROLE_FAMILY_LOCAL[r] !== family);
          const errors2 = crossCheckRoleFamilies(step, roles, 'x.md');
          if (hasForeign) {
            assert.ok(errors2.length >= 1);
          } else {
            assert.deepEqual(errors2, []);
          }
        },
      ),
      { seed: 4740, numRuns: 200 },
    );
  });
});

// ─── 3. assertPointsCoverage ─────────────────────────────────────────────────

describe('assertPointsCoverage', () => {
  test('passes when all 13 canonical points are covered', () => {
    const entries = [
      { step: 'discuss', points: ['discuss:pre', 'discuss:post'] },
      { step: 'plan', points: ['plan:pre', 'plan:post'] },
      { step: 'execute', points: ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'] },
      { step: 'verify', points: ['verify:pre', 'verify:post'] },
      { step: 'ship', points: ['ship:pre', 'ship:post'] },
      { step: 'review', points: ['review:pre'] },
    ];
    const errors = assertPointsCoverage(entries);
    assert.deepEqual(errors, []);
  });

  test('fails when a canonical point is missing', () => {
    const entries = [
      { step: 'discuss', points: ['discuss:pre'] }, // missing discuss:post
      { step: 'plan', points: ['plan:pre', 'plan:post'] },
      { step: 'execute', points: ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'] },
      { step: 'verify', points: ['verify:pre', 'verify:post'] },
      { step: 'ship', points: ['ship:pre', 'ship:post'] },
      { step: 'review', points: ['review:pre'] },
    ];
    const errors = assertPointsCoverage(entries);
    assert.ok(errors.some((e) => e.includes('discuss:post') && e.includes('not declared')));
  });

  test('fails when an unknown point is declared', () => {
    const entries = [
      { step: 'discuss', points: ['discuss:pre', 'discuss:post', 'discuss:extra'] },
      { step: 'plan', points: ['plan:pre', 'plan:post'] },
      { step: 'execute', points: ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'] },
      { step: 'verify', points: ['verify:pre', 'verify:post'] },
      { step: 'ship', points: ['ship:pre', 'ship:post'] },
      { step: 'review', points: ['review:pre'] },
    ];
    const errors = assertPointsCoverage(entries);
    assert.ok(errors.some((e) => e.includes('discuss:extra') && e.includes('not in the canonical')));
  });

  test('fails when a point is declared twice', () => {
    const entries = [
      { step: 'discuss', points: ['discuss:pre', 'discuss:post'] },
      { step: 'plan', points: ['plan:pre', 'plan:post', 'discuss:pre'] }, // duplicate
      { step: 'execute', points: ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'] },
      { step: 'verify', points: ['verify:pre', 'verify:post'] },
      { step: 'ship', points: ['ship:pre', 'ship:post'] },
      { step: 'review', points: ['review:pre'] },
    ];
    const errors = assertPointsCoverage(entries);
    assert.ok(errors.some((e) => e.includes('discuss:pre') && e.includes('more than once')));
  });
});

// ─── 4. buildContract — from real workflows ───────────────────────────────────

describe('buildContract from real workflows', () => {
  test('produces a contract matching the inline LOOP_HOST_CONTRACT shape', () => {
    const contract = buildContract(); // reads real gsd-core/workflows/

    // Five lifecycle steps plus the review step (#3997)
    assert.strictEqual(contract.length, 6, 'contract must have 6 step entries');

    // Each entry must have step, points, agentRoles, coreArtifacts
    for (const entry of contract) {
      assert.ok(typeof entry.step === 'string', 'entry.step must be a string');
      assert.ok(Array.isArray(entry.points), 'entry.points must be an array');
      assert.ok(Array.isArray(entry.agentRoles), 'entry.agentRoles must be an array');
      assert.ok(typeof entry.coreArtifacts === 'object', 'entry.coreArtifacts must be an object');
      assert.ok(Array.isArray(entry.coreArtifacts.produces), 'entry.coreArtifacts.produces must be an array');
      assert.ok(Array.isArray(entry.coreArtifacts.consumes), 'entry.coreArtifacts.consumes must be an array');
    }

    // Verify exact match with the committed loop-host-contract.cjs
    assert.deepEqual(contract, LOOP_HOST_CONTRACT, 'built contract must match committed LOOP_HOST_CONTRACT');
  });

  test('covers exactly the 13 canonical points', () => {
    const contract = buildContract();
    const allPoints = contract.flatMap((e) => e.points);
    assert.strictEqual(allPoints.length, 13, 'must cover exactly 13 points');
    const pointSet = new Set(allPoints);
    assert.strictEqual(pointSet.size, 13, 'all 13 points must be distinct');
    for (const p of CANONICAL_POINTS) {
      assert.ok(pointSet.has(p), 'canonical point "' + p + '" must be declared');
    }
  });

  test('discuss step has orchestrator role and produces CONTEXT.md', () => {
    const contract = buildContract();
    const discuss = contract.find((e) => e.step === 'discuss');
    assert.ok(discuss, 'discuss step must be present');
    assert.deepEqual(discuss.agentRoles, ['orchestrator']);
    assert.deepEqual(discuss.coreArtifacts.produces, ['CONTEXT.md']);
    assert.deepEqual(discuss.coreArtifacts.consumes, []);
  });

  test('plan step has researcher/planner/checker roles and produces PLAN.md', () => {
    const contract = buildContract();
    const plan = contract.find((e) => e.step === 'plan');
    assert.ok(plan, 'plan step must be present');
    assert.deepEqual(plan.agentRoles, ['researcher', 'planner', 'checker']);
    assert.deepEqual(plan.coreArtifacts.produces, ['PLAN.md']);
    assert.deepEqual(plan.coreArtifacts.consumes, ['CONTEXT.md']);
  });

  test('execute step has executor/verifier/code-reviewer roles and 4 points', () => {
    const contract = buildContract();
    const execute = contract.find((e) => e.step === 'execute');
    assert.ok(execute, 'execute step must be present');
    assert.deepEqual(execute.agentRoles, ['executor', 'verifier', 'code-reviewer']);
    assert.deepEqual(execute.points, ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post']);
    assert.deepEqual(execute.coreArtifacts.produces, ['SUMMARY.md']);
    assert.deepEqual(execute.coreArtifacts.consumes, ['PLAN.md']);
  });

  test('verify step has orchestrator role and produces UAT.md', () => {
    const contract = buildContract();
    const verify = contract.find((e) => e.step === 'verify');
    assert.ok(verify, 'verify step must be present');
    assert.deepEqual(verify.agentRoles, ['orchestrator']);
    assert.deepEqual(verify.coreArtifacts.produces, ['UAT.md']);
    assert.deepEqual(verify.coreArtifacts.consumes, ['SUMMARY.md']);
  });

  test('ship step has orchestrator role and empty produces', () => {
    const contract = buildContract();
    const ship = contract.find((e) => e.step === 'ship');
    assert.ok(ship, 'ship step must be present');
    assert.deepEqual(ship.agentRoles, ['orchestrator']);
    assert.deepEqual(ship.coreArtifacts.produces, []);
    assert.deepEqual(ship.coreArtifacts.consumes, ['UAT.md']);
  });

  test('the shipped workflows declare no cross-family role (#4740)', () => {
    // Pins something real about THIS change, distinct from the per-step field
    // assertions above: running crossCheckRoleFamilies directly against every
    // entry of the REAL contract returns zero errors for every step, not merely
    // that buildContract() didn't throw (which every other test in this describe
    // block already exercises incidentally).
    const contract = buildContract();
    for (const entry of contract) {
      const errors = crossCheckRoleFamilies(entry.step, entry.agentRoles, entry.step + '.md');
      assert.deepEqual(errors, [], 'step "' + entry.step + '" must declare no cross-family role');
    }
  });
});

// ─── 5. cross-check rejects nonexistent agent-role ───────────────────────────

describe('buildContract cross-check drift guard', () => {
  test('rejects a block declaring a nonexistent agent-role', () => {
    // Build a temporary workflows dir where plan-phase.md declares a role
    // that has no corresponding agent reference in the file content.
    const files = makeValidWorkflowFiles();
    // Override plan-phase.md to declare a "phantom" role with no agent reference
    files['plan-phase.md'] =
      '<!-- gsd:loop-host\n' +
      'step: plan\n' +
      'points: plan:pre, plan:post\n' +
      'agent-roles: researcher, planner, checker, phantom\n' +
      'produces: PLAN.md\n' +
      'consumes: CONTEXT.md\n' +
      '-->\n' +
      // Include real agents but NOT the phantom role's agent (phantom is not in ROLE_TO_AGENT)
      'gsd-phase-researcher gsd-planner gsd-plan-checker\n';

    const tmpDir = makeTempWorkflowsDir(files);
    try {
      assert.throws(
        () => buildContract(tmpDir),
        /ROLE_TO_AGENT|no entry/,
      );
    } finally {
      cleanup(tmpDir);
    }
  });

  test('rejects a block declaring a role whose agent is absent from the workflow', () => {
    // plan-phase.md declares 'researcher' but does NOT mention gsd-phase-researcher
    const files = makeValidWorkflowFiles();
    files['plan-phase.md'] =
      '<!-- gsd:loop-host\n' +
      'step: plan\n' +
      'points: plan:pre, plan:post\n' +
      'agent-roles: researcher, planner, checker\n' +
      'produces: PLAN.md\n' +
      'consumes: CONTEXT.md\n' +
      '-->\n' +
      // Only planner and checker present, researcher's agent is absent
      'gsd-planner gsd-plan-checker\n';

    const tmpDir = makeTempWorkflowsDir(files);
    try {
      assert.throws(
        () => buildContract(tmpDir),
        /gsd-phase-researcher.*not referenced|researcher.*gsd-phase-researcher/,
      );
    } finally {
      cleanup(tmpDir);
    }
  });
});

// ─── 6. --check: CRLF-agnostic + committed-file staleness guard ──────────────

describe('normalizeLineEndings', () => {
  test('normalizeLineEndings strips CR characters', () => {
    const crlf = 'line1\r\nline2\r\nline3';
    const lf = 'line1\nline2\nline3';
    assert.strictEqual(normalizeLineEndings(crlf), lf);
    assert.strictEqual(normalizeLineEndings(lf), lf);
  });
  // The committed-loop-host-contract.cjs freshness guard moved to
  // `npm run lint:generated-sync` (gen-loop-host-contract.cjs --check), where it
  // runs against the committed file in both local and CI lint lanes — instead of
  // being masked by gsd-test's `npm run build` leg regenerating the artifact.
});

// ─── 7. STEP_WORKFLOWS and CANONICAL_POINTS exported constants ────────────────

describe('module exports', () => {
  test('STEP_WORKFLOWS has 6 entries in pipeline order (the review step last, #3997)', () => {
    assert.strictEqual(STEP_WORKFLOWS.length, 6);
    assert.strictEqual(STEP_WORKFLOWS[0].step, 'discuss');
    assert.strictEqual(STEP_WORKFLOWS[1].step, 'plan');
    assert.strictEqual(STEP_WORKFLOWS[2].step, 'execute');
    assert.strictEqual(STEP_WORKFLOWS[3].step, 'verify');
    assert.strictEqual(STEP_WORKFLOWS[4].step, 'ship');
    assert.strictEqual(STEP_WORKFLOWS[5].step, 'review');
  });

  test('CANONICAL_POINTS has exactly 13 entries', () => {
    assert.strictEqual(CANONICAL_POINTS.length, 13);
  });

  test('ROLE_TO_AGENT covers all non-orchestrator roles', () => {
    // All non-orchestrator roles from the real contract
    const allRoles = new Set(
      LOOP_HOST_CONTRACT.flatMap((e) => e.agentRoles).filter((r) => !ROLES_WITHOUT_AGENT_FILE.has(r)),
    );
    for (const role of allRoles) {
      assert.ok(
        ROLE_TO_AGENT[role] !== undefined,
        'ROLE_TO_AGENT must cover non-orchestrator role "' + role + '"',
      );
    }
  });

  test('EXPECTED_POINTS_BY_STEP covers all 6 steps', () => {
    assert.ok(EXPECTED_POINTS_BY_STEP, 'EXPECTED_POINTS_BY_STEP must be exported');
    assert.strictEqual(Object.keys(EXPECTED_POINTS_BY_STEP).length, 6);
    assert.ok(Array.isArray(EXPECTED_POINTS_BY_STEP.execute));
    assert.strictEqual(EXPECTED_POINTS_BY_STEP.execute.length, 4);
  });
});

// ─── #7143 — the executor landing site is asserted ──────────────────────────

describe('executor landing site (#7143)', () => {
  const routing = 'execute-phase/steps/per-plan-executor-routing.md';
  const templates = ['execute-phase.md', 'execute-phase/steps/executor-isolation-dispatch.md'];
  const site = (flag) => `X=$(gsd_run loop render-hooks execute:wave:pre ${flag})\n`;
  const fixtureDir = (t, files) => {
    const dir = makeTempWorkflowsDir(files);
    t.after(() => cleanup(dir));
    return dir;
  };

  test('buildContract needs a `--into executor` call site', (t) => {
    assert.doesNotThrow(() => buildContract(fixtureDir(t, makeValidWorkflowFiles())));
    for (const [line, message] of [
      ['', /auxiliary host missing expected point "execute:wave:pre"/],
      [site('--into verifier'), /auxiliary host point "execute:wave:pre" missing expected kind "contribution"/],
    ]) {
      const dir = fixtureDir(t, { ...makeValidWorkflowFiles(), [routing]: line });
      assert.throws(() => buildContract(dir), message);
    }
  });

  test('only the complete `--into` token earns credit, and a generic host earns none', () => {
    const { scanWiredKinds } = require('../scripts/gen-loop-host-contract.cjs');
    const kinds = (flag, into) => [...scanWiredKinds(site(flag), into).get('execute:wave:pre')];
    for (const flag of ['--into executor', '--into=executor']) assert.deepEqual(kinds(flag, 'executor'), ['contribution'], flag);
    for (const flag of ['--into executor.foo', '--no--into executor', '--into executor-x']) {
      assert.deepEqual(kinds(flag, 'executor'), [], flag);
    }
    assert.deepEqual(kinds('--into executor'), []);
  });

  test('each template holds the placeholder exactly once, inside the executor prompt', (t) => {
    const line = '${EXECUTOR_CONTRIBUTIONS}\n';
    const mutations = {
      lost: (text) => text.replace(line, 'Keep `${EXECUTOR_CONTRIBUTIONS}`.\n'),
      twice: (text) => text.replace(line, line + line),
      'another fence': (text) => `${text.replace(line, '')}\n\`\`\`\n${line}\`\`\`\n`,
    };
    for (const file of templates) {
      for (const [name, mutate] of Object.entries(mutations)) {
        const files = makeValidWorkflowFiles();
        files[file] = mutate(files[file]);
        const dir = fixtureDir(t, files);
        assert.throws(() => buildContract(dir), /expected one `\$\{EXECUTOR_CONTRIBUTIONS\}` line in the executor prompt/, `${file}: ${name}`);
      }
    }
  });

  // execute-phase.md is the host itself, so only the second template can be missing on its own.
  test('a missing template is named, not skipped', (t) => {
    const files = makeValidWorkflowFiles();
    delete files[templates[1]];
    assert.throws(() => buildContract(fixtureDir(t, files)), /Could not read template execute-phase\/steps\/executor-isolation-dispatch\.md:/);
  });
});

// ─── #3778 — quick.md is auxiliary without becoming a 6th serialized step ────

describe('Quick auxiliary loop-host contract (#3778)', () => {
  function makeQuickWorkflow({ includePoint = true, includeKind = true, into = 'planner' } = {}) {
    const target = into === null ? '' : ` and \`into == "${into}"\``;
    return [
      includePoint ? 'PLAN_PRE_HOOKS_JSON=$(gsd_run loop render-hooks plan:pre --raw)' : '',
      includeKind ? `For each active entry where \`kind == "contribution"\`${target}: inject.` : '',
      '',
    ].join('\n');
  }

  test('Quick is a generator-owned plan auxiliary host with its own contribution expectation', () => {
    const plan = STEP_WORKFLOWS.find((workflow) => workflow.step === 'plan');
    assert.deepEqual(plan.auxiliaryHosts, [
      { file: 'quick.md', point: 'plan:pre', kinds: ['contribution'], into: 'planner' },
    ]);

    const files = makeValidWorkflowFiles();
    files['quick.md'] = makeQuickWorkflow();
    const tmpDir = makeTempWorkflowsDir(files);
    try {
      const contract = buildContract(tmpDir);
      assert.strictEqual(contract.length, 6, 'auxiliary hosts must not create a seventh serialized step');
      assert.strictEqual(
        new Set(contract.flatMap((entry) => entry.points)).size,
        13,
        'auxiliary hosts must not create a duplicate lifecycle point',
      );
    } finally {
      cleanup(tmpDir);
    }
  });

  test('buildContract rejects Quick without its plan:pre render seam', () => {
    const files = makeValidWorkflowFiles();
    files['quick.md'] = makeQuickWorkflow({ includePoint: false });
    const tmpDir = makeTempWorkflowsDir(files);
    try {
      assert.throws(
        () => buildContract(tmpDir),
        /quick\.md: auxiliary host missing expected point "plan:pre"/,
      );
    } finally {
      cleanup(tmpDir);
    }
  });

  test('buildContract rejects Quick without its contribution dispatch', () => {
    const files = makeValidWorkflowFiles();
    files['quick.md'] = makeQuickWorkflow({ includeKind: false });
    const tmpDir = makeTempWorkflowsDir(files);
    try {
      assert.throws(
        () => buildContract(tmpDir),
        /quick\.md: auxiliary host point "plan:pre" missing expected kind "contribution"/,
      );
    } finally {
      cleanup(tmpDir);
    }
  });

  test('buildContract rejects a Quick contribution dispatch targeting the wrong role', () => {
    const files = makeValidWorkflowFiles();
    files['quick.md'] = makeQuickWorkflow({ into: 'orchestrator' });
    const tmpDir = makeTempWorkflowsDir(files);
    try {
      assert.throws(
        () => buildContract(tmpDir),
        /quick\.md: auxiliary host point "plan:pre" missing expected kind "contribution"/,
      );
    } finally {
      cleanup(tmpDir);
    }
  });

  test('buildContract rejects a Quick contribution dispatch without its planner target', () => {
    const files = makeValidWorkflowFiles();
    files['quick.md'] = makeQuickWorkflow({ into: null });
    const tmpDir = makeTempWorkflowsDir(files);
    try {
      assert.throws(
        () => buildContract(tmpDir),
        /quick\.md: auxiliary host point "plan:pre" missing expected kind "contribution"/,
      );
    } finally {
      cleanup(tmpDir);
    }
  });
});

// ─── 8. Regression: FIX 1 — per-step point ownership ────────────────────────

describe('assertPointsCoverage per-step ownership (FIX 1)', () => {
  test('fails when two steps swap a point (discuss declares plan:pre, plan declares discuss:pre)', () => {
    const entries = [
      { step: 'discuss', points: ['discuss:post', 'plan:pre'] },       // wrong: has plan:pre instead of discuss:pre
      { step: 'plan', points: ['discuss:pre', 'plan:post'] },          // wrong: has discuss:pre instead of plan:pre
      { step: 'execute', points: ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'] },
      { step: 'verify', points: ['verify:pre', 'verify:post'] },
      { step: 'ship', points: ['ship:pre', 'ship:post'] },
    ];
    const errors = assertPointsCoverage(entries);
    assert.ok(errors.length > 0, 'expected per-step ownership errors');
    const combined = errors.join('\n');
    // Both steps should be named in the errors
    assert.ok(combined.includes('discuss'), 'error must mention discuss step');
    assert.ok(combined.includes('plan'), 'error must mention plan step');
  });

  test('fails when a step is missing one of its own points', () => {
    const entries = [
      { step: 'discuss', points: ['discuss:pre'] }, // missing discuss:post
      { step: 'plan', points: ['plan:pre', 'plan:post'] },
      { step: 'execute', points: ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'] },
      { step: 'verify', points: ['verify:pre', 'verify:post'] },
      { step: 'ship', points: ['ship:pre', 'ship:post'] },
    ];
    const errors = assertPointsCoverage(entries);
    assert.ok(errors.length > 0, 'expected ownership error for missing point');
    assert.ok(
      errors.some((e) => e.includes('discuss') && e.includes('expected')),
      'error must name the step and expected points',
    );
  });

  test('fails when a step has an extra point beyond its own', () => {
    const entries = [
      { step: 'discuss', points: ['discuss:pre', 'discuss:post', 'plan:pre'] }, // extra: plan:pre
      { step: 'plan', points: ['plan:post'] }, // missing: plan:pre
      { step: 'execute', points: ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'] },
      { step: 'verify', points: ['verify:pre', 'verify:post'] },
      { step: 'ship', points: ['ship:pre', 'ship:post'] },
    ];
    const errors = assertPointsCoverage(entries);
    assert.ok(errors.length > 0, 'expected ownership errors for extra and missing points');
  });

  test('buildContract with swapped points across steps throws a per-step ownership error', () => {
    const files = makeValidWorkflowFiles();
    // discuss declares plan:pre instead of discuss:pre, plan declares discuss:pre instead of plan:pre
    files['discuss-phase.md'] = makeWorkflow('discuss', ['discuss:post', 'plan:pre'], ['orchestrator'], ['CONTEXT.md'], []);
    files['plan-phase.md'] = makeWorkflow(
      'plan', ['discuss:pre', 'plan:post'],
      ['researcher', 'planner', 'checker'],
      ['PLAN.md'], ['CONTEXT.md'],
      'gsd-phase-researcher gsd-planner gsd-plan-checker',
    );
    const tmpDir = makeTempWorkflowsDir(files);
    let cleaned = false;
    try {
      assert.throws(
        () => buildContract(tmpDir),
        /step.*discuss.*expected|step.*plan.*expected/,
      );
    } finally {
      if (!cleaned) {
        cleanup(tmpDir);
        cleaned = true;
      }
    }
  });
});

// ─── 9. Regression: FIX 2 — multiple blocks + duplicate keys ─────────────────

describe('parseLoopHostBlock multiple-block and duplicate-key detection (FIX 2)', () => {
  test('throws when a file has two gsd:loop-host marker blocks', () => {
    const block =
      '<!-- gsd:loop-host\n' +
      'step: discuss\n' +
      'points: discuss:pre, discuss:post\n' +
      'agent-roles: orchestrator\n' +
      'produces: CONTEXT.md\n' +
      'consumes:\n' +
      '-->\n';
    const content = block + '\nSome prose.\n\n' + block;
    assert.throws(
      () => parseLoopHostBlock(content, 'discuss-phase.md'),
      /expected exactly one gsd:loop-host marker block, found 2/,
    );
  });

  test('throws when a block has a duplicate "points" key', () => {
    const content =
      '<!-- gsd:loop-host\n' +
      'step: discuss\n' +
      'points: discuss:pre, discuss:post\n' +
      'points: discuss:pre\n' +        // duplicate
      'agent-roles: orchestrator\n' +
      'produces: CONTEXT.md\n' +
      'consumes:\n' +
      '-->\n';
    assert.throws(
      () => parseLoopHostBlock(content, 'discuss-phase.md'),
      /duplicate key 'points' in gsd:loop-host marker/,
    );
  });

  test('throws when a block has a duplicate "step" key', () => {
    const content =
      '<!-- gsd:loop-host\n' +
      'step: discuss\n' +
      'step: plan\n' +                  // duplicate
      'points: discuss:pre, discuss:post\n' +
      'agent-roles: orchestrator\n' +
      'produces: CONTEXT.md\n' +
      'consumes:\n' +
      '-->\n';
    assert.throws(
      () => parseLoopHostBlock(content, 'discuss-phase.md'),
      /duplicate key 'step' in gsd:loop-host marker/,
    );
  });

  test('buildContract with a two-block file throws with "found 2" error', () => {
    const files = makeValidWorkflowFiles();
    const singleBlock =
      '<!-- gsd:loop-host\n' +
      'step: discuss\n' +
      'points: discuss:pre, discuss:post\n' +
      'agent-roles: orchestrator\n' +
      'produces: CONTEXT.md\n' +
      'consumes:\n' +
      '-->\n';
    files['discuss-phase.md'] = singleBlock + '\nDoc example:\n\n' + singleBlock;
    const tmpDir = makeTempWorkflowsDir(files);
    try {
      assert.throws(
        () => buildContract(tmpDir),
        /found 2/,
      );
    } finally {
      cleanup(tmpDir);
    }
  });
});

// ─── 10. Regression: FIX 3 — word-boundary agent cross-check ─────────────────

describe('crossCheckRoles word-boundary match (FIX 3)', () => {
  test('gsd-plan-checker-v2 does NOT satisfy required gsd-plan-checker reference', () => {
    // Content has gsd-plan-checker-v2 but NOT bare gsd-plan-checker
    const content = 'Agent("gsd-phase-researcher") Agent("gsd-planner") gsd-plan-checker-v2';
    const errors = crossCheckRoles(content, ['researcher', 'planner', 'checker'], 'plan-phase.md');
    assert.strictEqual(errors.length, 1, 'expected exactly 1 error for checker missing bare reference');
    assert.match(errors[0], /gsd-plan-checker/);
  });

  test('gsd-plan-checker (bare) still satisfies the checker role', () => {
    const content = 'Agent("gsd-phase-researcher") Agent("gsd-planner") gsd-plan-checker something-else';
    const errors = crossCheckRoles(content, ['researcher', 'planner', 'checker'], 'plan-phase.md');
    assert.deepEqual(errors, []);
  });

  test('gsd-plan-checker immediately followed by newline satisfies the checker role', () => {
    const content = 'gsd-phase-researcher\ngsd-planner\ngsd-plan-checker\n';
    const errors = crossCheckRoles(content, ['researcher', 'planner', 'checker'], 'plan-phase.md');
    assert.deepEqual(errors, []);
  });

  test('buildContract rejects workflow referencing only -v2 agent variant', () => {
    const files = makeValidWorkflowFiles();
    // plan-phase.md refers to gsd-plan-checker-v2 but not gsd-plan-checker
    files['plan-phase.md'] =
      '<!-- gsd:loop-host\n' +
      'step: plan\n' +
      'points: plan:pre, plan:post\n' +
      'agent-roles: researcher, planner, checker\n' +
      'produces: PLAN.md\n' +
      'consumes: CONTEXT.md\n' +
      '-->\n' +
      'gsd-phase-researcher gsd-planner gsd-plan-checker-v2\n';
    const tmpDir = makeTempWorkflowsDir(files);
    try {
      assert.throws(
        () => buildContract(tmpDir),
        /gsd-plan-checker.*not referenced|checker.*gsd-plan-checker/,
      );
    } finally {
      cleanup(tmpDir);
    }
  });
});

// ─── 11. Regression: FIX 4 — --check detects header/body tampering ───────────

describe('--check full-content comparison (FIX 4)', () => {
  test('committed file with tampered header is detected as stale', () => {
    const contract = buildContract();
    const live = serializeContract(contract);
    // Tamper: replace the DO-NOT-EDIT line with something else
    const tampered = live.replace(
      ' * DO NOT EDIT BY HAND. Run: node scripts/gen-loop-host-contract.cjs --write',
      ' * TAMPERED HEADER LINE',
    );
    assert.notStrictEqual(
      normalizeLineEndings(tampered),
      normalizeLineEndings(live),
      'tampered content must differ from live content (staleness detected)',
    );
  });

  test('committed file with tampered body JSON is detected as stale', () => {
    const contract = buildContract();
    const live = serializeContract(contract);
    // Tamper: add a phantom step name
    const tampered = live.replace('"step": "discuss"', '"step": "discuss-tampered"');
    assert.notStrictEqual(
      normalizeLineEndings(tampered),
      normalizeLineEndings(live),
      'tampered body must differ from live content (staleness detected)',
    );
  });

  test('un-tampered committed file passes full-content comparison', () => {
    const contract = buildContract();
    const live = serializeContract(contract);
    const committed = fs.readFileSync(CONTRACT_PATH, 'utf8');
    assert.strictEqual(
      normalizeLineEndings(committed),
      normalizeLineEndings(live),
      'committed file must match live serialization exactly (full-content comparison)',
    );
  });
});

// ─── 12. Regression: FIX 5 — temp-dir cleanup in existing cross-check tests ──
//  (cleanup is handled via try/finally in each test above that creates temp dirs;
//   this suite documents and verifies the makeTempWorkflowsDir helper itself)

// ─── #5848 — a declared point must be dispatched ─────────────────────────────

const WORKFLOWS_ROOT = path.join(ROOT, 'gsd-core', 'workflows');
const { resolveLoopHooks } = require('../gsd-core/bin/lib/loop-resolver.cjs');
const { scanWiredPoints, scanWiredKinds, findUndispatchedPoints } = require('../scripts/gen-loop-host-contract.cjs');

describe('declared loop points are dispatched (#5848)', () => {
  // Acceptance criterion (#5848): every declared point of a workflow has a dispatch site. The
  // enforcement lives in buildContract; its rejection is covered below ('buildContract rejects a host
  // that declares a point with no call site'), and this runs it over the real workflows.
  test('every declared point of every real workflow has a dispatch site (#5848 acceptance criterion)', () => {
    assert.doesNotThrow(() => buildContract(WORKFLOWS_ROOT));
  });

  test('execute:pre is handed off before the first wave and before STATE.md records the phase start', () => {
    const text = fs.readFileSync(path.join(WORKFLOWS_ROOT, 'execute-phase.md'), 'utf8');
    const handoffIdx = text.indexOf('execute-phase/steps/pre-execute-gate-hooks.md');
    const wavePreIdx = text.indexOf('WAVE_PRE_HOOKS_JSON=$(gsd_run loop render-hooks execute:wave:pre');
    assert.ok(handoffIdx !== -1, 'execute:pre hand-off to its step file must exist');
    assert.equal(text.split('execute-phase/steps/pre-execute-gate-hooks.md').length, 2, 'the hand-off is the only mention');
    assert.ok(handoffIdx < wavePreIdx, 'execute:pre must be handed off before the first wave dispatch site');
    const stateBeginIdx = text.indexOf('gsd_run query state.begin-phase ${GSD_WS:+--ws=${GSD_WS##* }} --phase "${PHASE_NUMBER}" --name');
    assert.ok(handoffIdx < stateBeginIdx, 'a blocking execute:pre gate must run before STATE.md marks the phase started');
  });

  test('the execute:pre auxiliary host renders the point and dispatches contribution, step and gate', () => {
    const aux = STEP_WORKFLOWS.find((w) => w.step === 'execute').auxiliaryHosts.find((h) => h.point === 'execute:pre');
    assert.deepEqual(aux, { file: 'execute-phase/steps/pre-execute-gate-hooks.md', point: 'execute:pre', kinds: ['contribution', 'step', 'gate'] });
    const text = fs.readFileSync(path.join(WORKFLOWS_ROOT, aux.file), 'utf8');
    assert.ok(scanWiredPoints(text).has('execute:pre'), 'step file must render execute:pre');
    const kinds = scanWiredKinds(text).get('execute:pre') || new Set();
    assert.deepEqual([...kinds].sort(), ['contribution', 'gate', 'step']);
  });

  // The halt itself is an instruction an agent follows when it reads the step file, so there is no
  // code seam to execute it; the blocking decision's code seams (resolveLoopHooks delivering the gate
  // with blocking:true, the check/predicate evaluators' block verdict) are covered by their own tests.
  // What the host owns, and what this asserts, is that its hand-off resolves to a real step file.
  test('the execute:pre gate step file the host hands off to exists', () => {
    const text = fs.readFileSync(path.join(WORKFLOWS_ROOT, 'execute-phase.md'), 'utf8');
    const m = /execute-phase\/steps\/(pre-execute-gate-hooks\.md)/.exec(text);
    assert.ok(m, 'execute-phase.md must hand execute:pre gate evaluation to its step file');
    const stepPath = path.join(WORKFLOWS_ROOT, 'execute-phase', 'steps', m[1]);
    assert.ok(fs.existsSync(stepPath), 'referenced step file must exist');
  });

  test('resolveLoopHooks delivers a blocking gate and a step registered at execute:pre', () => {
    const registry = {
      byLoopPoint: {
        'execute:pre': {
          steps: [{ capId: 'approval', ref: { skill: 'approve-plan' } }],
          contributions: [],
          gates: [{ capId: 'approval', blocking: true, onError: 'halt', check: { query: 'ui.plan-gate' } }],
        },
      },
      configSchema: {},
    };
    const { activeHooks } = resolveLoopHooks({ point: 'execute:pre', registry, config: {} });
    assert.deepEqual(activeHooks.map((h) => h.kind), ['step', 'gate']);
    assert.equal(activeHooks[1].blocking, true);
  });

  test('buildContract rejects a host that declares a point with no call site', () => {
    const files = makeValidWorkflowFiles();
    files['execute-phase.md'] = makeWorkflow(
      'execute', ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'],
      ['executor', 'verifier'], ['SUMMARY.md'], ['PLAN.md'], 'gsd-executor gsd-verifier',
      ['execute:wave:pre', 'execute:wave:post', 'execute:post'],
    );
    delete files['execute-phase/steps/pre-execute-gate-hooks.md'];
    const tmpDir = makeTempWorkflowsDir(files);
    try {
      assert.throws(
        () => buildContract(tmpDir),
        /execute-phase\.md: declared point "execute:pre" has no `loop render-hooks execute:pre` call site/,
      );
    } finally {
      cleanup(tmpDir);
    }
  });

  test('buildContract accepts a declared point wired only in an auxiliary host', () => {
    const files = makeValidWorkflowFiles();
    files['execute-phase.md'] = makeWorkflow(
      'execute', ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'],
      ['executor', 'verifier'], ['SUMMARY.md'], ['PLAN.md'], `gsd-executor gsd-verifier\n${EXECUTOR_PROMPT}`,
      ['execute:pre', 'execute:wave:pre', 'execute:wave:post'],
    );
    const tmpDir = makeTempWorkflowsDir(files);
    try {
      assert.doesNotThrow(() => buildContract(tmpDir));
    } finally {
      cleanup(tmpDir);
    }
  });

  test('findUndispatchedPoints boundary: 0, 1 and 2 declared points (limit-1, limit, limit+1)', () => {
    const site = (p) => 'HOOKS_JSON=$(gsd_run loop render-hooks ' + p + ' --raw)\n';
    assert.deepEqual(findUndispatchedPoints([], []), []);
    assert.deepEqual(findUndispatchedPoints(['a:pre'], [site('a:pre')]), []);
    assert.deepEqual(findUndispatchedPoints(['a:pre'], ['no call site here']), ['a:pre']);
    assert.deepEqual(findUndispatchedPoints(['a:pre', 'a:post'], [site('a:post')]), ['a:pre']);
    assert.deepEqual(findUndispatchedPoints(['a:pre', 'a:post'], []), ['a:pre', 'a:post']);
  });

  test('findUndispatchedPoints ignores a prose mention of a point', () => {
    assert.deepEqual(
      findUndispatchedPoints(['execute:pre'], ['The execute:pre point is declared but never rendered.']),
      ['execute:pre'],
    );
  });

  test('findUndispatchedPoints tolerates CRLF', () => {
    const text = 'step one\r\nHOOKS_JSON=$(gsd_run loop render-hooks execute:pre --raw)\r\nstep two\r\n';
    assert.deepEqual(findUndispatchedPoints(['execute:pre', 'execute:post'], [text]), ['execute:post']);
  });

  test('property: findUndispatchedPoints == declared minus the union of wired points', () => {
    const point = fc.constantFrom(...CANONICAL_POINTS);
    fc.assert(
      fc.property(
        fc.uniqueArray(point),
        fc.array(fc.array(point), { maxLength: 4 }),
        (declared, wiredPerText) => {
          const texts = wiredPerText.map((ps) => ps.map((p) => 'gsd_run loop render-hooks ' + p + ' --raw\n').join(''));
          const wired = new Set(wiredPerText.flat());
          assert.deepEqual(findUndispatchedPoints(declared, texts), declared.filter((p) => !wired.has(p)));
        },
      ),
    );
  });
});

describe('temp-dir lifecycle', () => {
  test('makeTempWorkflowsDir creates a directory that can be cleaned up', () => {
    const files = { 'dummy.md': '<!-- gsd:loop-host\nstep: discuss\n-->' };
    const tmpDir = makeTempWorkflowsDir(files);
    assert.ok(fs.existsSync(tmpDir), 'temp dir must exist after creation');
    cleanup(tmpDir);
    assert.ok(!fs.existsSync(tmpDir), 'temp dir must not exist after cleanup');
  });
});
