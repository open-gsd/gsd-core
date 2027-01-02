#!/usr/bin/env node
'use strict';

/**
 * gen-loop-host-contract.cjs — generates gsd-core/bin/lib/loop-host-contract.cjs
 * from the <!-- gsd:loop-host ... --> blocks in the five step workflows.
 *
 * Usage:
 *   node scripts/gen-loop-host-contract.cjs              # print to stdout
 *   node scripts/gen-loop-host-contract.cjs --write      # write loop-host-contract.cjs
 *   node scripts/gen-loop-host-contract.cjs --check      # exit 1 if committed file is stale
 *
 * ADR-894 phase 3a-impl-2. Parses structured markers from workflow files,
 * cross-checks declared agent-roles against actual agent references in each
 * workflow, asserts that the union of all points equals the 12 canonical points,
 * and emits a committed CommonJS module exporting the contract array.
 */

const fs = require('node:fs');
const path = require('node:path');

const { ExitError, runMain } = require('./lib/cli-exit.cjs');
const { escapeRegex: escapeRegExp } = require('../gsd-core/bin/lib/pattern.cjs');
const { normalizeEol } = require('../gsd-core/bin/lib/text-lines.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { QUICK_CELL_VERSIONS } = require('../gsd-core/bin/lib/quick-cell-versions.cjs');

const ROOT = path.resolve(__dirname, '..');
const WORKFLOWS_DIR = path.join(ROOT, 'gsd-core', 'workflows');
const CONTRACT_PATH = path.join(ROOT, 'gsd-core', 'bin', 'lib', 'loop-host-contract.cjs');
const REFERENCE_PATH = path.join(ROOT, 'gsd-core', 'references', 'loop-hook-dispatch.md');

// The five step workflows in pipeline order
const STEP_WORKFLOWS = [
  { file: 'discuss-phase.md', step: 'discuss' },
  {
    file: 'plan-phase.md',
    step: 'plan',
    auxiliaryHosts: [
      // #6533 (ADR-6178 D5): the legacy seam. Scanned with every gsd:quick-cell region removed, counting only
      // `--context quick-legacy` calls, so the annotated `--context quick` dispatch cannot stand in for it.
      { file: 'quick.md', point: 'plan:pre', kinds: ['contribution'], into: 'planner', context: 'quick-legacy' },
    ],
  },
  {
    file: 'execute-phase.md',
    step: 'execute',
    // #5118: execute:post's step AND gate dispatch (code_review_gate with
    // its TDD escalation) lives in the ONE shared verification step that
    // execute-phase includes (and verify-work includes too) — no per-caller copy.
    // #5848: execute:pre's whole dispatch lives in its step file (host byte ceiling, #1168).
    auxiliaryHosts: [
      { file: 'execute-phase/steps/pre-execute-gate-hooks.md', point: 'execute:pre', kinds: ['contribution', 'step', 'gate'] },
      { file: 'execute-phase/steps/verify-phase-goal.md', point: 'execute:post', kinds: ['step', 'gate'] },
      // #5984: the verifier's landing site — `verifier_dispatch` hands `into: verifier` contributions to gsd-verifier.
      { file: 'execute-phase/steps/verify-phase-goal.md', point: 'execute:post', kinds: ['contribution'], into: 'verifier' },
    ],
  },
  { file: 'verify-work.md',   step: 'verify' },
  { file: 'ship.md',          step: 'ship' },
  // #3997: the cross-AI review step. Its one point publishes the `reviewer` role; the landing
  // site is the shared prompt every external lane reads. `requiredDispatch` makes the generator
  // prove the call site delivers `contribution` hooks targeted `into: reviewer` (the host is its
  // own landing site, so there is no auxiliary file to name).
  {
    file: 'review.md',
    step: 'review',
    requiredDispatch: [{ point: 'review:pre', kinds: ['contribution'], into: 'reviewer' }],
  },
];

// Canonical 13 loop points in pipeline order (#3997 added review:pre; additive-only vocabulary)
const CANONICAL_POINTS = [
  'discuss:pre',
  'discuss:post',
  'plan:pre',
  'plan:post',
  'execute:pre',
  'execute:wave:pre',
  'execute:wave:post',
  'execute:post',
  'verify:pre',
  'verify:post',
  'ship:pre',
  'ship:post',
  'review:pre',
];

// FIX 1: Per-step canonical point ownership. Each step must declare exactly these points.
const EXPECTED_POINTS_BY_STEP = {
  discuss: ['discuss:pre', 'discuss:post'],
  plan:    ['plan:pre', 'plan:post'],
  execute: ['execute:pre', 'execute:wave:pre', 'execute:wave:post', 'execute:post'],
  verify:  ['verify:pre', 'verify:post'],
  ship:    ['ship:pre', 'ship:post'],
  review:  ['review:pre'],
};

// #3997 — roles with no gsd agent file to find in the workflow. `orchestrator` is the host itself;
// `reviewer` is the set of EXTERNAL review lanes (ADR-2782), which are declared data, not agents.
// A named set rather than a skip for unknown roles: every other role must still map to an agent
// in ROLE_TO_AGENT, so an unmapped role fails closed.
const ROLES_WITHOUT_AGENT_FILE = new Set(['orchestrator', 'reviewer']);

// Role → agent-name mapping used for cross-check.
// Each non-orchestrator role must correspond to an actual agent reference in
// the workflow file (e.g. gsd-planner, gsd-executor, gsd-verifier, etc.).
const ROLE_TO_AGENT = {
  researcher: 'gsd-phase-researcher',
  planner:    'gsd-planner',
  checker:    'gsd-plan-checker',
  executor:   'gsd-executor',
  verifier:   'gsd-verifier',
  // #4790 — the built-in source-code reviewer the code-review skill dispatches one hop below
  // `execute:post`. Admitting the role is what lets a capability contribution name it.
  'code-reviewer': 'gsd-code-reviewer',
};

// #4740 — Role → family mapping. Three families: orchestration, planning,
// execution. This constrains what a workflow may DECLARE in agent-roles for
// a given step (admissibility), a separate concern from ROLE_TO_AGENT's
// agent-file presence check above.
const ROLE_FAMILY = {
  orchestrator: 'orchestration',
  researcher: 'planning', planner: 'planning', checker: 'planning',
  executor: 'execution', verifier: 'execution', 'code-reviewer': 'execution',
  // #3997 — external review lanes: a family of their own, so only the `review` step publishes
  // `reviewer` and the other steps' partitions stay exactly as they were.
  reviewer: 'review',
};
const EXPECTED_FAMILY_BY_STEP = {
  discuss: 'orchestration',
  plan: 'planning',
  execute: 'execution',
  verify: 'orchestration',
  ship: 'orchestration',
  review: 'review',
};

// ─── Parser ───────────────────────────────────────────────────────────────────

/**
 * Parse a single <!-- gsd:loop-host ... --> block from file content.
 * Returns a plain object with keys: step, points[], agentRoles[], produces[], consumes[].
 * Throws a descriptive error if the block is malformed or missing.
 *
 * Block format (one key: value per line, comma-separated list values):
 *   <!-- gsd:loop-host
 *   step: plan
 *   points: plan:pre, plan:post
 *   agent-roles: researcher, planner, checker
 *   produces: PLAN.md
 *   consumes: CONTEXT.md
 *   -->
 *
 * For empty list values (e.g. "consumes:") the field is an empty array.
 *
 * @param {string} content   File content
 * @param {string} fileName  For error messages
 * @returns {{ step: string, points: string[], agentRoles: string[], coreArtifacts: { produces: string[], consumes: string[] } }}
 */
function parseLoopHostBlock(content, fileName) {
  // FIX 2: Detect ALL marker blocks — more than one is a hard error.
  const blockRe = /<!--\s*gsd:loop-host\s*([\s\S]*?)-->/g;
  const allMatches = Array.from(content.matchAll(blockRe));
  if (allMatches.length === 0) {
    throw new Error(fileName + ': missing <!-- gsd:loop-host ... --> block');
  }
  if (allMatches.length > 1) {
    throw new Error(
      fileName + ': expected exactly one gsd:loop-host marker block, found ' + allMatches.length,
    );
  }

  const blockBody = allMatches[0][1];

  // FIX 2: Detect duplicate keys within the block.
  const RECOGNIZED_KEYS = ['step', 'points', 'agent-roles', 'produces', 'consumes'];
  const keyCounts = {};
  for (const line of blockBody.split('\n')) {
    const trimmed = line.trim();
    for (const key of RECOGNIZED_KEYS) {
      if (trimmed === key + ':' || trimmed.startsWith(key + ': ') || trimmed.startsWith(key + ':')) {
        keyCounts[key] = (keyCounts[key] || 0) + 1;
        break;
      }
    }
  }
  for (const key of RECOGNIZED_KEYS) {
    if (keyCounts[key] > 1) {
      throw new Error(fileName + ': duplicate key \'' + key + '\' in gsd:loop-host marker');
    }
  }

  /**
   * Parse a field line: "key: value1, value2" → [value1, value2] (trimmed, empty strings removed)
   */
  function parseField(key) {
    // Split on newlines and find the line starting with "key:"
    const lines = blockBody.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === key + ':' || trimmed.startsWith(key + ': ') || trimmed.startsWith(key + ':')) {
        const colonIdx = trimmed.indexOf(':');
        const raw = trimmed.slice(colonIdx + 1).trim();
        if (raw === '') return [];
        return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
      }
    }
    throw new Error(fileName + ': gsd:loop-host block missing required field "' + key + '"');
  }

  function parseScalar(key) {
    const lines = blockBody.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === key + ':' || trimmed.startsWith(key + ': ') || trimmed.startsWith(key + ':')) {
        const colonIdx = trimmed.indexOf(':');
        const val = trimmed.slice(colonIdx + 1).trim();
        if (val === '') {
          throw new Error(fileName + ': gsd:loop-host block field "' + key + '" must be a non-empty string');
        }
        return val;
      }
    }
    throw new Error(fileName + ': gsd:loop-host block missing required field "' + key + '"');
  }

  const step       = parseScalar('step');
  const points     = parseField('points');
  const agentRoles = parseField('agent-roles');
  const produces   = parseField('produces');
  const consumes   = parseField('consumes');

  if (points.length === 0) {
    throw new Error(fileName + ': gsd:loop-host block "points" must have at least one value');
  }
  if (agentRoles.length === 0) {
    throw new Error(fileName + ': gsd:loop-host block "agent-roles" must have at least one value');
  }

  return {
    step,
    points,
    agentRoles,
    coreArtifacts: { produces, consumes },
  };
}

// ─── Cross-check: declared roles vs. actual agent references ─────────────────

/**
 * For each non-orchestrator role in agentRoles, verify the workflow content
 * contains a reference to the corresponding agent name.
 *
 * @param {string}   content     Full workflow file content
 * @param {string[]} agentRoles  Roles declared in the block
 * @param {string}   fileName    For error messages
 * @returns {string[]}           Array of error strings; empty = OK
 */
function crossCheckRoles(content, agentRoles, fileName) {
  const errors = [];
  for (const role of agentRoles) {
    if (ROLES_WITHOUT_AGENT_FILE.has(role)) continue; // host itself / external lanes: no agent file
    const agentName = ROLE_TO_AGENT[role];
    if (!agentName) {
      errors.push(
        fileName + ': declared agent-role "' + role + '" has no entry in ROLE_TO_AGENT mapping',
      );
      continue;
    }
    // FIX 3: Use word-boundary match so "gsd-plan-checker-v2" does NOT satisfy a required
    // "gsd-plan-checker". Treat '-' as part of the token: boundary = start/end of string or
    // a character that is neither \w nor '-'.
    // Note: this is a presence check (any reference in the file), not a spawn-site check —
    // a known limitation; spawn-site checks would require AST-level analysis.
    const agentRe = new RegExp(
      '(^|[^\\w-])' + escapeRegExp(agentName) + '($|[^\\w-])',
    );
    if (!agentRe.test(content)) {
      errors.push(
        fileName + ': declared agent-role "' + role + '" maps to agent "' + agentName +
        '" but "' + agentName + '" is not referenced anywhere in the workflow file',
      );
    }
  }
  return errors;
}

// ─── Cross-check: declared roles vs. their permitted family (#4740) ──────────

/**
 * For a step, verify every role declared in agentRoles belongs to that step's
 * expected family (orchestration / planning / execution).
 *
 * Unlike `assertPointsCoverage`'s `if (!expected) continue // caught
 * elsewhere` guard, an unknown step here fails CLOSED: for points
 * there is a second net (the canonical-set and duplicate checks), but nothing
 * else in the repo validates role families, so failing open on an unknown
 * step would make it the one input that silently bypasses this gate — the
 * "unknown resolving to a safe known" failure mode this check exists to close.
 *
 * Pure: never sorts, de-dupes, or otherwise mutates `agentRoles` — the same
 * array `buildContract` puts into the generated contract.
 *
 * @param {string}   step        The step named in the marker block.
 * @param {string[]} agentRoles  Roles declared in the block.
 * @param {string}   fileName    For error messages.
 * @returns {string[]}           Array of error strings; empty = OK.
 */
function crossCheckRoleFamilies(step, agentRoles, fileName) {
  const expectedFamily = EXPECTED_FAMILY_BY_STEP[step];
  if (!expectedFamily) {
    return [fileName + ': step "' + step + '" has no entry in EXPECTED_FAMILY_BY_STEP'];
  }

  const errors = [];
  for (const role of agentRoles) {
    const family = ROLE_FAMILY[role];
    if (!family) {
      errors.push(
        fileName + ': declared agent-role "' + role + '" has no entry in ROLE_FAMILY mapping',
      );
      continue;
    }
    if (family !== expectedFamily) {
      errors.push(
        fileName + ': declared agent-role "' + role + '" (family "' + family +
        '") is not permitted at step "' + step + '" (expected family "' + expectedFamily + '")',
      );
    }
  }
  return errors;
}

// ─── 12-points coverage assertion ────────────────────────────────────────────

/**
 * Assert that the union of all points across all contract entries equals
 * exactly the 12 canonical points (no more, no fewer), AND that each step
 * declares exactly its own canonical points (FIX 1: per-step ownership).
 *
 * @param {{ step: string, points: string[] }[]} entries
 * @returns {string[]}  Error strings; empty = OK
 */
function assertPointsCoverage(entries) {
  const errors = [];

  // FIX 1: Per-step ownership check — each step must declare exactly its own canonical points.
  for (const entry of entries) {
    const expected = EXPECTED_POINTS_BY_STEP[entry.step];
    if (!expected) continue; // unknown step — caught elsewhere
    const expectedSet = new Set(expected);
    const actualSet = new Set(entry.points);
    let mismatch = false;
    for (const p of expectedSet) {
      if (!actualSet.has(p)) mismatch = true;
    }
    for (const p of actualSet) {
      if (!expectedSet.has(p)) mismatch = true;
    }
    if (mismatch) {
      errors.push(
        'step "' + entry.step + '" declares points [' + entry.points.join(', ') +
        '] but expected [' + expected.join(', ') + ']',
      );
    }
  }

  // Global union + duplicate check (belt and suspenders alongside per-step check).
  const allPoints = new Set();
  for (const entry of entries) {
    for (const p of entry.points) {
      if (allPoints.has(p)) {
        errors.push('point "' + p + '" declared more than once across all step workflows');
      }
      allPoints.add(p);
    }
  }

  const canonical = new Set(CANONICAL_POINTS);
  for (const p of allPoints) {
    if (!canonical.has(p)) {
      errors.push('declared point "' + p + '" is not in the canonical 13-point set');
    }
  }
  for (const p of canonical) {
    if (!allPoints.has(p)) {
      errors.push('canonical point "' + p + '" is not declared in any step workflow');
    }
  }
  return errors;
}

// ─── Contract builder ─────────────────────────────────────────────────────────

/**
 * Read and parse all five step workflows. Returns the contract array.
 * Throws on any parse or cross-check error.
 *
 * @param {string} [workflowsDir]  Override for testing
 * @returns {{ step: string, points: string[], agentRoles: string[], coreArtifacts: { produces: string[], consumes: string[] } }[]}
 */
function buildContract(workflowsDir) {
  const resolvedDir = workflowsDir !== undefined ? workflowsDir : WORKFLOWS_DIR;
  const contract = [];
  const allErrors = [];

  for (const { file, step, auxiliaryHosts = [], requiredDispatch = [] } of STEP_WORKFLOWS) {
    const filePath = path.join(resolvedDir, file);
    let content;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      allErrors.push('Could not read ' + file + ': ' + String(err.message));
      continue;
    }

    let entry;
    try {
      entry = parseLoopHostBlock(content, file);
    } catch (err) {
      allErrors.push(String(err.message));
      continue;
    }

    // Validate the declared step matches the expected step for this file
    if (entry.step !== step) {
      allErrors.push(
        file + ': gsd:loop-host block declares step "' + entry.step +
        '" but expected "' + step + '"',
      );
    }

    // Cross-check roles
    const roleErrors = crossCheckRoles(content, entry.agentRoles, file);
    allErrors.push(...roleErrors);

    // Cross-check role families (#4740)
    const roleFamilyErrors = crossCheckRoleFamilies(entry.step, entry.agentRoles, file);
    allErrors.push(...roleFamilyErrors);

    // A host that is its own landing site proves its dispatch here (#3997).
    for (const required of requiredDispatch) {
      const covered = scanWiredKinds(content, required.into).get(required.point) || new Set();
      for (const kind of required.kinds) {
        if (!covered.has(kind)) {
          allErrors.push(
            file + ': host point "' + required.point + '" does not dispatch `kind == "' + kind +
            '"` hooks targeted `into == "' + required.into + '"`',
          );
        }
      }
    }

    const dispatchTexts = [content];
    for (const auxiliary of auxiliaryHosts) {
      let auxiliaryContent;
      try {
        auxiliaryContent = fs.readFileSync(path.join(resolvedDir, auxiliary.file), 'utf8');
      } catch (err) {
        allErrors.push('Could not read auxiliary host ' + auxiliary.file + ': ' + String(err.message));
        continue;
      }
      dispatchTexts.push(auxiliaryContent);

      // Without the name, the legacy scan cannot tell the annotated dispatch text from its own (#7888).
      for (const point of auxiliary.context ? annotatedAnswers(auxiliaryContent).unnamed : []) {
        allErrors.push(
          auxiliary.file + ': the `--context quick` call at point "' + point + '" names no answer: follow its shell ' +
          'block with the sentence "The answer is `NAME`", or assign NAME=$(...) on the call',
        );
      }

      const scanned = auxiliary.context ? scanContextKinds(auxiliaryContent, auxiliary.into, auxiliary.context) : null;
      const wiredPoints = scanned ? new Set(scanned.keys()) : scanWiredPoints(auxiliaryContent);
      if (!wiredPoints.has(auxiliary.point)) {
        allErrors.push(
          auxiliary.file + ': auxiliary host missing expected point "' + auxiliary.point + '"' +
          (auxiliary.context ? ' (a `--context ' + auxiliary.context + '` call outside every gsd:quick-cell region)' : ''),
        );
        continue;
      }

      const wiredKinds = (scanned || scanWiredKinds(auxiliaryContent, auxiliary.into)).get(auxiliary.point) || new Set();
      for (const kind of auxiliary.kinds) {
        if (!wiredKinds.has(kind)) {
          allErrors.push(
            auxiliary.file + ': auxiliary host point "' + auxiliary.point +
            '" missing expected kind "' + kind + '"',
          );
        }
      }
    }

    // A point the header promises must be rendered somewhere (#5848)
    for (const point of findUndispatchedPoints(entry.points, dispatchTexts)) {
      allErrors.push(
        file + ': declared point "' + point + '" has no `loop render-hooks ' + point + '` call site',
      );
    }

    contract.push(entry);
  }

  if (allErrors.length > 0) {
    throw new Error('Loop host contract generation failed:\n' + allErrors.map((e) => '  ' + e).join('\n'));
  }

  // Assert 12-points coverage
  const pointErrors = assertPointsCoverage(contract);
  if (pointErrors.length > 0) {
    throw new Error('Loop host contract points coverage failed:\n' + pointErrors.map((e) => '  ' + e).join('\n'));
  }

  return contract;
}

// ─── Serialization ────────────────────────────────────────────────────────────

/**
 * Serialize the contract array to a CommonJS module string.
 *
 * @param {object[]} contract
 * @param {object[]} quickContract  buildQuickHostContract()'s result.
 * @returns {string}
 */
function serializeContract(contract, quickContract) {
  const lines = [];

  lines.push("'use strict';");
  lines.push('');
  lines.push('/**');
  lines.push(' * loop-host-contract.cjs — generated by scripts/gen-loop-host-contract.cjs');
  lines.push(' * DO NOT EDIT BY HAND. Run: node scripts/gen-loop-host-contract.cjs --write');
  lines.push(' * ADR-894 §3 — Loop Host Contract, generated from workflow markers.');
  lines.push(' * 13 points: discuss:pre/post, plan:pre/post, execute:pre/wave:pre/wave:post/post,');
  lines.push(' * verify:pre/post, ship:pre/post, review:pre. Per-step agentRoles and coreArtifacts.');
  lines.push(' * QUICK_HOST_CONTRACT (ADR-6178 D5): the logical quick hosts\' cells, from gsd:quick-cell markers.');
  lines.push(' */');
  lines.push('');
  lines.push('const LOOP_HOST_CONTRACT = ' + JSON.stringify(contract, null, 2) + ';');
  lines.push('');
  lines.push('const QUICK_HOST_CONTRACT = ' + JSON.stringify(quickContract, null, 2) + ';');
  lines.push('');
  lines.push('module.exports = { LOOP_HOST_CONTRACT, QUICK_HOST_CONTRACT };');
  lines.push('');

  return lines.join('\n');
}


// ─── Logical quick hosts (#6533, ADR-6178 D5) ────────────────────────────────

/**
 * The logical quick hosts: a workflow plus its step files. Each `gsd:quick-cell` marker in them declares cells of the
 * host, and the generator proves each against the call that follows it. Increment 1 declares the `quick` host only;
 * the `quick-batch` host arrives with its first cell (increment 3).
 */
const QUICK_HOSTS = [
  {
    host: 'quick',
    main: 'quick.md',
    stepsDir: 'quick',
    // The file a cell's gating mode places it in (D5 "The gating mode is declared and checked").
    modeFiles: { always: 'quick.md', discuss: 'quick/steps/discussion-phase.md', validate: 'quick/steps/quick-verification.md' },
  },
];
const QUICK_KINDS = ['step', 'gate', 'contribution'];
const QUICK_TARGETS = ['planner', 'orchestrator'];
const QUICK_CELL_MODES = ['always', 'discuss', 'validate'];
const QUICK_CONTEXTS = ['quick', 'quick-legacy', 'quick-batch-legacy'];
const QUICK_MARKER_RE = /<!--\s*gsd:quick-cell\b(.*?)-->/;
const CONTEXT_FLAG_RE = /--context(?:=|\s+)(\S+)/;
// A section end, counted only outside code fences: an ATX heading, a `<step`/`</step>` tag, a gsd:section marker.
const SECTION_END_RE = /^\s{0,3}#{1,6}(?:\s|$)|^\s*<\/?step\b|<!--\s*\/?gsd:section\b/;

/** What is wrong with a quick host file, one code per rule; each entry of `QuickHostContractError.problems` carries one. */
const QUICK_HOST_PROBLEM = Object.freeze({
  UNREADABLE: 'unreadable_file',
  CONTEXT: 'context_not_literal',
  NO_CALL: 'region_without_call',
  CALL_CONTEXT: 'call_not_quick',
  ATTRIBUTE: 'malformed_attribute',
  HOST: 'unknown_host',
  POINT: 'unknown_point',
  KINDS: 'invalid_kinds',
  CONTRIBUTION_MIXED: 'contribution_beside_kind',
  INTO_MISSING: 'contribution_without_target',
  INTO_UNEXPECTED: 'target_without_contribution',
  MODE: 'unknown_mode',
  CALL_POINT: 'call_renders_other_point',
  NOT_DISPATCHED: 'kind_not_dispatched',
  NO_VERSION: 'cell_without_version',
  MODE_MISMATCH: 'mode_differs_from_table',
  WRONG_FILE: 'cell_in_wrong_file',
  DUPLICATE: 'cell_declared_twice',
  OUTSIDE_REGION: 'quick_call_outside_region',
});

/** A quick host tree that breaks the marker rules: every problem found, as `{ code, message }`. */
class QuickHostContractError extends Error {
  constructor(problems) {
    super('Quick host contract generation failed:\n' + problems.map((p) => '  ' + p.message).join('\n'));
    this.name = 'QuickHostContractError';
    this.problems = problems;
  }
}

/** Parse one marker's attributes; throws on an unknown key, a repeated key or a malformed pair. */
function parseQuickMarker(attrs, where) {
  const out = {};
  for (const pair of attrs.trim().split(/\s+/).filter(Boolean)) {
    const m = /^([a-z]+)=([^\s=]+)$/.exec(pair);
    if (!m) throw new QuickHostContractError([{ code: QUICK_HOST_PROBLEM.ATTRIBUTE, message: where + ': malformed gsd:quick-cell attribute "' + pair + '"' }]);
    if (!['host', 'point', 'kinds', 'into', 'mode'].includes(m[1])) throw new QuickHostContractError([{ code: QUICK_HOST_PROBLEM.ATTRIBUTE, message: where + ': unknown gsd:quick-cell key "' + m[1] + '"' }]);
    if (Object.prototype.hasOwnProperty.call(out, m[1])) throw new QuickHostContractError([{ code: QUICK_HOST_PROBLEM.ATTRIBUTE, message: where + ': gsd:quick-cell key "' + m[1] + '" given twice' }]);
    out[m[1]] = m[2];
  }
  return out;
}

/**
 * Scan one quick host file: its markers (outside fences), its render calls (anywhere: the calls sit in bash fences)
 * and its section ends (outside fences). Lines are 0-based.
 */
function scanQuickHostFile(text) {
  const lines = text.split(/\r?\n/);
  const fenced = new Array(lines.length).fill(false);
  for (const block of scanFencedBlocks(lines)) {
    for (let i = block.openLineIdx; i <= Math.min(block.closeLineIdx, lines.length - 1); i++) fenced[i] = true;
  }
  const markers = [];
  const calls = [];
  const sectionEnds = [];
  lines.forEach((line, i) => {
    const marker = !fenced[i] && QUICK_MARKER_RE.exec(line);
    if (marker) markers.push({ line: i, attrs: marker[1] });
    const call = /loop render-hooks\s+([a-z:]+)/.exec(line);
    if (call) {
      const ctx = CONTEXT_FLAG_RE.exec(line);
      calls.push({ line: i, point: call[1], context: ctx ? ctx[1] : null });
    }
    if (!fenced[i] && !marker && SECTION_END_RE.test(line)) sectionEnds.push(i);
  });
  // Consecutive marker lines form one group, which governs the next dispatch call.
  const groups = [];
  for (const m of markers) {
    const last = groups[groups.length - 1];
    if (last && last.markers[last.markers.length - 1].line === m.line - 1) last.markers.push(m);
    else groups.push({ start: m.line, markers: [m] });
  }
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    const lastMarker = group.markers[group.markers.length - 1].line;
    const nextGroup = g + 1 < groups.length ? groups[g + 1].start : lines.length;
    const sectionEnd = sectionEnds.find((i) => i > lastMarker);
    const limit = Math.min(nextGroup, sectionEnd === undefined ? lines.length : sectionEnd);
    const own = calls.find((c) => c.line > lastMarker);
    group.own = own && own.line < limit ? own : null;
    const after = group.own ? calls.find((c) => c.line > group.own.line) : undefined;
    group.end = Math.min(limit, after ? after.line : lines.length);
  }
  return { lines, calls, groups };
}

/** The text with every gsd:quick-cell region blanked out (line count kept), for the legacy auxiliary scan. */
function stripQuickCellRegions(text) {
  const { lines, groups } = scanQuickHostFile(text);
  const out = lines.slice();
  for (const group of groups) for (let i = group.start; i < group.end; i++) out[i] = '';
  return out.join('\n');
}

/**
 * The names of the answers of the `--context quick` render calls in `text`, and the points of the calls that name
 * none. A name is a shell assignment on the call, or (ADR-7874 D8: one verb per shell block) the sentence
 * "The answer is `NAME`" after the call's block (#7888).
 */
function annotatedAnswers(text) {
  const names = [];
  const unnamed = [];
  // A call inside backticks in prose is not a call line.
  for (const call of text.matchAll(/^[^\n`]*\bgsd_run loop render-hooks ([a-z:]+)[^\n]*--context[ =]quick(?=\s|$)[^\n]*/gm)) {
    const assigned = /\b([A-Z][A-Z0-9_]*)=\$\(gsd_run /.exec(call[0]);
    const told = /^\n[ \t]*```[ \t]*\r?\n\s*The answer is `([A-Z][A-Z0-9_]*)`/.exec(text.slice(call.index + call[0].length));
    const name = assigned || told;
    if (name) names.push(name[1]);
    else unnamed.push(call[1]);
  }
  return { names, unnamed };
}

/**
 * Per point, the kinds the `--context <context>` calls of `text` dispatch, with every gsd:quick-cell region removed
 * first (ADR-6178 D5, the legacy seam). Each call's dispatch text runs to the next render call of any context.
 */
function scanContextKinds(text, expectedInto, context) {
  // A line naming the result of a `--context quick` render (`QUICK_PLAN_PRE_JSON`) is annotated dispatch text even
  // outside a quick-cell region (the planner prompt), so it never credits a legacy call.
  const annotatedVars = annotatedAnswers(text).names;
  const namesAnnotated = (line) => annotatedVars.some((v) => new RegExp(`\\b${v}\\b`).test(line));
  const stripped = stripQuickCellRegions(text).split('\n').map((line) => (namesAnnotated(line) ? '' : line)).join('\n');
  const sites = [];
  const re = new RegExp(CALL_SITE_RE.source, 'g');
  let m;
  while ((m = re.exec(stripped)) !== null) {
    const lineEnd = stripped.indexOf('\n', m.index);
    const line = stripped.slice(m.index, lineEnd === -1 ? stripped.length : lineEnd);
    const ctx = CONTEXT_FLAG_RE.exec(line);
    sites.push({ point: m[1], start: m.index, context: ctx ? ctx[1] : null });
  }
  const result = new Map();
  sites.forEach((site, i) => {
    if (site.context !== context) return;
    const end = i + 1 < sites.length ? sites[i + 1].start : Math.min(stripped.length, site.start + REGION_CAP);
    if (!result.has(site.point)) result.set(site.point, new Set());
    for (const kind of coveredKindsInRegion(stripped.slice(site.start, end), expectedInto)) result.get(site.point).add(kind);
  });
  return result;
}

const walkMarkdown = (dir) => (fs.existsSync(dir)
  ? fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .flatMap((e) => (e.isDirectory() ? walkMarkdown(path.join(dir, e.name)) : e.name.endsWith('.md') ? [path.join(dir, e.name)] : []))
  : []);

/**
 * Build QUICK_HOST_CONTRACT from the quick hosts' markers: `[{ host, cells: [{ point, kind, into, mode, file }] }]`.
 * Throws a QuickHostContractError with every problem found: a malformed marker, a region that does not hold its `--context quick` call and the
 * dispatch text for each listed kind, a quick call outside every region, a `--context` that is not a literal quick
 * context, a cell the version table lacks or gates on another mode, a marker outside the file its mode names, or a
 * cell declared twice.
 *
 * @param {string} [workflowsDir]
 * @param {{ versions?: ReadonlyArray<object> }} [options]  The version table (defaults to quick-cell-versions.cjs).
 */
function buildQuickHostContract(workflowsDir, options = {}) {
  const resolvedDir = workflowsDir !== undefined ? workflowsDir : WORKFLOWS_DIR;
  const versions = options.versions || QUICK_CELL_VERSIONS;
  const errors = [];
  const report = (code, message) => errors.push({ code, message });
  const contract = [];
  for (const hostDef of QUICK_HOSTS) {
    const cells = [];
    const seen = new Set();
    const files = [path.join(resolvedDir, hostDef.main), ...walkMarkdown(path.join(resolvedDir, hostDef.stepsDir))];
    for (const abs of files) {
      const rel = path.relative(resolvedDir, abs).split(path.sep).join('/');
      let text;
      try {
        text = fs.readFileSync(abs, 'utf8');
      } catch (err) {
        report(QUICK_HOST_PROBLEM.UNREADABLE, 'Could not read quick host file ' + rel + ': ' + String(err.message));
        continue;
      }
      const { lines, calls, groups } = scanQuickHostFile(text);
      for (const call of calls) {
        if (!QUICK_CONTEXTS.includes(call.context)) {
          report(QUICK_HOST_PROBLEM.CONTEXT, rel + ':' + (call.line + 1) + ': a quick host render call must pass a literal --context ' +
            QUICK_CONTEXTS.join(', ') + ' (got ' + (call.context === null ? 'none' : JSON.stringify(call.context)) + ')');
        }
      }
      const owned = new Set();
      for (const group of groups) {
        const where = rel + ':' + (group.start + 1);
        if (!group.own) {
          report(QUICK_HOST_PROBLEM.NO_CALL, where + ': gsd:quick-cell region ends before any dispatch call');
          continue;
        }
        owned.add(group.own.line);
        if (group.own.context !== 'quick') {
          report(QUICK_HOST_PROBLEM.CALL_CONTEXT, where + ': the call a gsd:quick-cell region governs must be a `--context quick` call (got ' +
            JSON.stringify(group.own.context) + ' at line ' + (group.own.line + 1) + ')');
          continue;
        }
        const dispatch = lines.slice(group.own.line, group.end).join('\n');
        for (const m of group.markers) {
          const mWhere = rel + ':' + (m.line + 1);
          let attrs;
          try {
            attrs = parseQuickMarker(m.attrs, mWhere);
          } catch (err) {
            errors.push(...err.problems);
            continue;
          }
          const kinds = (attrs.kinds || '').split(',').filter(Boolean);
          let valid = true;
          const problem = (code, message) => {
            valid = false;
            report(code, mWhere + ': invalid gsd:quick-cell marker: ' + message);
          };
          if (attrs.host !== hostDef.host) problem(QUICK_HOST_PROBLEM.HOST, 'host must be "' + hostDef.host + '" (got ' + JSON.stringify(attrs.host) + ')');
          if (!CANONICAL_POINTS.includes(attrs.point)) problem(QUICK_HOST_PROBLEM.POINT, 'unknown point ' + JSON.stringify(attrs.point));
          if (kinds.length === 0 || kinds.some((k) => !QUICK_KINDS.includes(k)) || new Set(kinds).size !== kinds.length) problem(QUICK_HOST_PROBLEM.KINDS, 'kinds must be distinct values of ' + QUICK_KINDS.join(', '));
          if (kinds.includes('contribution') && kinds.length > 1) problem(QUICK_HOST_PROBLEM.CONTRIBUTION_MIXED, 'contribution is listed beside another kind');
          if (kinds.includes('contribution') && !QUICK_TARGETS.includes(attrs.into)) problem(QUICK_HOST_PROBLEM.INTO_MISSING, 'a contribution marker needs into= one of ' + QUICK_TARGETS.join(', '));
          if (!kinds.includes('contribution') && attrs.into !== undefined) problem(QUICK_HOST_PROBLEM.INTO_UNEXPECTED, 'a step/gate marker takes no into=');
          if (!QUICK_CELL_MODES.includes(attrs.mode)) problem(QUICK_HOST_PROBLEM.MODE, 'mode must be one of ' + QUICK_CELL_MODES.join(', '));
          if (!valid) continue;
          if (group.own.point !== attrs.point) {
            report(QUICK_HOST_PROBLEM.CALL_POINT, mWhere + ': the region\'s `--context quick` call renders ' + group.own.point + ', not ' + attrs.point);
            continue;
          }
          const into = kinds[0] === 'contribution' ? attrs.into : null;
          const covered = coveredKindsInRegion(dispatch, into || undefined);
          for (const kind of kinds) {
            if (!covered.has(kind)) {
              report(QUICK_HOST_PROBLEM.NOT_DISPATCHED, mWhere + ': the region dispatches no `kind == "' + kind + '"` hooks' + (into ? ' targeted `into == "' + into + '"`' : '') + ' after its call');
              continue;
            }
            const row = versions.find((v) => v.host === hostDef.host && v.point === attrs.point && v.kind === kind && (v.into || null) === into);
            if (!row) {
              report(QUICK_HOST_PROBLEM.NO_VERSION, mWhere + ': cell ' + attrs.point + ' ' + kind + (into ? ' into ' + into : '') + ' has no row in gsd-core/bin/lib/quick-cell-versions.cjs');
              continue;
            }
            if (row.mode !== attrs.mode) {
              report(QUICK_HOST_PROBLEM.MODE_MISMATCH, mWhere + ': cell ' + attrs.point + ' ' + kind + ' is gated on mode=' + row.mode + ' in the version table, not mode=' + attrs.mode);
              continue;
            }
            if (hostDef.modeFiles[attrs.mode] !== rel) {
              report(QUICK_HOST_PROBLEM.WRONG_FILE, mWhere + ': a mode=' + attrs.mode + ' cell belongs in ' + hostDef.modeFiles[attrs.mode] + ', not ' + rel);
              continue;
            }
            const key = [attrs.point, kind, into || ''].join(' ');
            if (seen.has(key)) {
              report(QUICK_HOST_PROBLEM.DUPLICATE, mWhere + ': cell ' + attrs.point + ' ' + kind + (into ? ' into ' + into : '') + ' is declared twice');
              continue;
            }
            seen.add(key);
            cells.push({ point: attrs.point, kind, into, mode: attrs.mode, file: rel });
          }
        }
      }
      for (const call of calls) {
        if (call.context === 'quick' && !owned.has(call.line)) {
          report(QUICK_HOST_PROBLEM.OUTSIDE_REGION, rel + ':' + (call.line + 1) + ': a `--context quick` call outside every gsd:quick-cell region');
        }
      }
    }
    contract.push({ host: hostDef.host, cells });
  }
  if (errors.length > 0) {
    throw new QuickHostContractError(errors);
  }
  return contract;
}

const QUICK_MATRIX_START = '<!-- QUICK-HOST-MATRIX:START (generated by scripts/gen-loop-host-contract.cjs from the quick-cell markers and gsd-core/bin/lib/quick-cell-versions.cjs; do not edit) -->';
const QUICK_MATRIX_END = '<!-- QUICK-HOST-MATRIX:END -->';

/** The quick matrix table: one row per cell, with its call-site file and first version. */
function renderQuickMatrix(quickContract, versions) {
  const rows = ['| Host | Point | Kind | Target | Gated on | Call site | Since |', '|---|---|---|---|---|---|---|'];
  for (const { host, cells } of quickContract) {
    for (const c of cells) {
      const row = versions.find((v) => v.host === host && v.point === c.point && v.kind === c.kind && (v.into || null) === (c.into || null));
      rows.push('| `' + host + '` | `' + c.point + '` | ' + c.kind + ' | ' + (c.into ? '`' + c.into + '`' : '—') + ' | ' + c.mode +
        ' | `' + c.file + '` | ' + (row ? row.since : '?') + ' |');
    }
  }
  return rows.join('\n');
}

/** `text` with the region between QUICK_MATRIX_START and QUICK_MATRIX_END regenerated; throws when a marker is missing. */
function syncQuickMatrixRegion(text, quickContract, versions) {
  const start = text.indexOf(QUICK_MATRIX_START);
  const end = text.indexOf(QUICK_MATRIX_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error('gsd-core/references/loop-hook-dispatch.md: missing the quick matrix region markers (' + QUICK_MATRIX_START + ' … ' + QUICK_MATRIX_END + ')');
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const body = renderQuickMatrix(quickContract, versions).split('\n').join(eol);
  return text.slice(0, start + QUICK_MATRIX_START.length) + eol + body + eol + text.slice(end);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

/** Everything the command generates, built before anything is written; a failure is reported, not thrown raw. */
function buildOutputs() {
  try {
    const quickContract = buildQuickHostContract();
    const committedReference = fs.readFileSync(REFERENCE_PATH, 'utf8');
    return {
      contract: serializeContract(buildContract(), quickContract),
      reference: syncQuickMatrixRegion(committedReference, quickContract, QUICK_CELL_VERSIONS),
      committedReference,
    };
  } catch (err) {
    process.stderr.write(String(err.message) + '\n');
    throw new ExitError(1, 'loop-host contract generation failed; no file written');
  }
}

function main() {
  const flag = process.argv[2];
  const { contract, reference, committedReference } = buildOutputs();

  if (flag === '--check') {
    if (!fs.existsSync(CONTRACT_PATH)) {
      process.stderr.write(
        'gsd-core/bin/lib/loop-host-contract.cjs does not exist. Run:\n' +
        '  node scripts/gen-loop-host-contract.cjs --write\n',
      );
      throw new ExitError(1);
    }

    const committed = fs.readFileSync(CONTRACT_PATH, 'utf8');
    // FIX 4: Compare full content (no generated-by stripping) so header drift is caught.
    if (normalizeEol(committed) !== normalizeEol(contract)) {
      process.stderr.write(
        'gsd-core/bin/lib/loop-host-contract.cjs is stale. Run:\n' +
        '  node scripts/gen-loop-host-contract.cjs --write\n',
      );
      throw new ExitError(1);
    }

    if (normalizeEol(reference) !== normalizeEol(committedReference)) {
      process.stderr.write(
        'gsd-core/references/loop-hook-dispatch.md has a stale quick matrix region. Run:\n' +
        '  node scripts/gen-loop-host-contract.cjs --write\n',
      );
      throw new ExitError(1);
    }

    process.stdout.write('gsd-core/bin/lib/loop-host-contract.cjs is up to date.\n');
  } else if (flag === '--write') {
    fs.mkdirSync(path.dirname(CONTRACT_PATH), { recursive: true });
    fs.writeFileSync(CONTRACT_PATH, contract, 'utf8');
    process.stdout.write('Wrote ' + CONTRACT_PATH + '\n');
    if (reference !== committedReference) {
      fs.writeFileSync(REFERENCE_PATH, reference, 'utf8');
      process.stdout.write('Wrote ' + REFERENCE_PATH + '\n');
    }
  } else {
    // Default: print to stdout
    process.stdout.write(contract + '\n');
  }
}

// ─── Derived single-source-of-truth exports ───────────────────────────────────

/**
 * Repo-relative paths to every host-loop workflow file, derived from STEP_WORKFLOWS.
 * This is the ONLY canonical enumeration of host-loop files — all consumers (tests,
 * registry generator, conformance gate) must derive from this rather than maintaining
 * a separate hardcoded list.
 */
const HOST_LOOP_FILES = STEP_WORKFLOWS.flatMap(({ file, auxiliaryHosts = [] }) => [
  'gsd-core/workflows/' + file,
  ...auxiliaryHosts.map((host) => 'gsd-core/workflows/' + host.file),
]);

/**
 * The declared points that no text renders (#5848): a `gsd:loop-host` header
 * promises a point, the workflow body must deliver it. A hook registered at an
 * undispatched point installs and then never runs, silently.
 *
 * @param {string[]} declaredPoints  Points the host's header declares.
 * @param {string[]} texts  The host file plus its auxiliary hosts.
 * @returns {string[]}  The unwired points, in declared order.
 */
function findUndispatchedPoints(declaredPoints, texts) {
  const wired = new Set();
  for (const text of texts) {
    for (const point of scanWiredPoints(text)) wired.add(point);
  }
  return declaredPoints.filter((point) => !wired.has(point));
}

/**
 * Pure function: scan a text string for `loop render-hooks <point>` call sites.
 * Returns a Set of matched point strings.
 *
 * @param {string} text  Content of a workflow file (or any text).
 * @returns {Set<string>}
 */
/** The call-site shape both scanners key on — one regex, two consumers (#3606). */
const CALL_SITE_RE = /loop render-hooks\s+([a-z:]+)/g;
/** The most text after a call that counts as its dispatch text when no later call ends it. */
const REGION_CAP = 6000;

function scanWiredPoints(text) {
  const re = CALL_SITE_RE;
  const result = new Set();
  let m;
  while ((m = re.exec(text)) !== null) {
    result.add(m[1]);
  }
  return result;
}

// ─── Hook-kind coverage (#3606) ──────────────────────────────────────────────

const HOOK_KINDS = ['contribution', 'step', 'gate'];

/**
 * The kinds one call site's dispatch text actually covers (#3606).
 *
 * A point having a `loop render-hooks <point>` call site proves the hooks are
 * RENDERED, not that they are DISPATCHED — a consumer that iterates only
 * `kind == "gate"` (or narrows `kind == "step"` to one `ref.skill`) silently
 * drops every other registered kind. Coverage rules for the text following a
 * call site, up to the next call site or the region cap, judged LINE by line:
 *
 * - A deferral line (one carrying an `@`-included path to the generic
 *   contract, e.g. `@gsd-core/references/loop-hook-dispatch.md`) that names a
 *   kind (`kind == "step"`) covers that kind; a deferral line with no kind
 *   discriminator ("apply each entry") covers every kind only when no role
 *   target is required. With `expectedInto`, the same segment must explicitly
 *   name both the kind and that exact `into` target. A bare §-citation of the
 *   reference (validation guidance only, no `@`) covers nothing — plan-phase
 *   cites the gate-validation section while dispatching only gates.
 * - Otherwise a kind is covered when some LINE dispatches it unconditionally:
 *   a `kind == "<kind>"` discriminator with NO same-line narrowing to one
 *   hook (`ref.skill ==`, `ref.agent ==`, `ref.command ==`). A narrowed line
 *   special-cases ONE hook and proves nothing about the kind generally — the
 *   exact hand-rolled-consumer shape the reference warns about.
 *
 * Quote style and spacing vary across the corpus (`kind == "step"`,
 * `kind === 'gate'`), so the matcher is tolerant of both quote characters and
 * of `==`/`===`.
 *
 * Pure: same input, same output; CRLF-safe (line splitting tolerates \r).
 *
 * @param {string} region  Dispatch text following one call site.
 * @param {string} [expectedInto]  Optional role target required in the same segment.
 * @returns {Set<string>}
 */
function coveredKindsInRegion(region, expectedInto) {
  const covered = new Set();
  // Same-SEGMENT narrowing to ONE hook voids credit: `ref.skill ==`, `capId ==`,
  // and `into ==` each special-case a subset, not the kind generally. An
  // auxiliary host may name the one role it actually hosts via `expectedInto`;
  // any other role target still voids credit.
  // (plan-phase's `kind == "contribution" and capId == "security"` is the
  // hand-rolled shape; `into == "planner"` covers only planner-targeted
  // contributions). Segments, not lines: execute-phase legitimately writes
  // "dispatch `kind == "step"` hooks per … . `ref.skill == "code-review"`:" —
  // the deferral is one sentence, the specialization the next; narrowing in a
  // DIFFERENT segment must not void the deferral's credit.
  const identityNarrowingRe = /(?:ref\.(?:skill|agent|command)|capId)\s*={2,3}/;
  const intoNarrowingRe = /into\s*={2,3}/;
  const expectedIntoRe = expectedInto
    ? new RegExp(`into\\s*={2,3}\\s*["']${escapeRegExp(expectedInto)}["']`)
    : null;
  // Negated mentions describe an absence, not a dispatch ("Branch 1 — no active
  // step hooks (`activeHooks` has no entry with `kind == "step"`)" — ship.md).
  const negationRe = /\b(?:no|without|absent|lacks?|missing)\b[^.|]*kind\s*={2,3}/;
  const deferralRe = /@\S*loop-hook-dispatch\.md/;
  for (const line of region.split(/\r?\n/)) {
    // Sentence segments: a `.`/`;` followed by whitespace ends a segment. A
    // period NOT followed by whitespace (the `.md` inside a deferral path,
    // `ref.skill`) is not a boundary.
    for (const segment of line.split(/(?<=[.;])\s+/)) {
      const kindDiscriminators = [];
      for (const kind of HOOK_KINDS) {
        if (new RegExp(`kind\\s*={2,3}\\s*["']${kind}["']`).test(segment)) kindDiscriminators.push(kind);
      }
      if (kindDiscriminators.length === 0) {
        // A deferral with no kind discriminator ("apply each entry per …")
        // still covers every kind for generic hosts. An auxiliary host with a
        // required role target must state both its kind and target explicitly.
        if (!expectedInto && deferralRe.test(segment)) for (const kind of HOOK_KINDS) covered.add(kind);
        continue;
      }
      if (negationRe.test(segment)) continue;
      const narrowed = identityNarrowingRe.test(segment) ||
        (expectedInto
          ? !expectedIntoRe.test(segment)
          : intoNarrowingRe.test(segment));
      if (deferralRe.test(segment)) {
        // Deferral naming kinds ("dispatch `kind == "step"` hooks per …").
        if (!narrowed) for (const kind of kindDiscriminators) covered.add(kind);
        continue;
      }
      if (!narrowed) for (const kind of kindDiscriminators) covered.add(kind);
    }
  }
  return covered;
}

/**
 * Scan every `loop render-hooks <point>` call site in `text` and accumulate,
 * per point, the union of hook kinds its dispatch regions cover (#3606).
 *
 * @param {string} text  Content of a workflow file (or any text).
 * @param {string} [expectedInto]  Optional role target an auxiliary host must dispatch.
 * @returns {Map<string, Set<string>>}  point → covered kinds.
 */
function scanWiredKinds(text, expectedInto) {
  const result = new Map();
  const siteRe = CALL_SITE_RE;
  const sites = [];
  let m;
  while ((m = siteRe.exec(text)) !== null) sites.push({ point: m[1], start: m.index });
  for (let i = 0; i < sites.length; i++) {
    const regionEnd = i + 1 < sites.length ? sites[i + 1].start : Math.min(text.length, sites[i].start + REGION_CAP);
    const region = text.slice(sites[i].start, regionEnd);
    const covered = coveredKindsInRegion(region, expectedInto);
    if (!result.has(sites[i].point)) result.set(sites[i].point, new Set());
    for (const kind of covered) result.get(sites[i].point).add(kind);
  }
  return result;
}

/**
 * Read every host-loop workflow file and return, per point, the union of hook
 * kinds its call sites' dispatch text covers (#3606).
 *
 * @param {string} [repoRoot]  Path to the repository root. Defaults to ROOT.
 * @returns {Map<string, Set<string>>}
 */
function getWiredKinds(repoRoot) {
  const resolvedRoot = repoRoot !== undefined ? repoRoot : ROOT;
  const result = new Map();
  for (const relPath of HOST_LOOP_FILES) {
    const absPath = path.join(resolvedRoot, relPath);
    let content;
    try {
      content = fs.readFileSync(absPath, 'utf8');
    } catch (err) {
      throw new Error('getWiredKinds: cannot read host-loop file ' + absPath + ': ' + err.message);
    }
    for (const [point, kinds] of scanWiredKinds(content)) {
      if (!result.has(point)) result.set(point, new Set());
      for (const kind of kinds) result.get(point).add(kind);
    }
  }
  return result;
}

/**
 * Read every host-loop workflow file and return the union of all wired loop points
 * (i.e. points that have a `loop render-hooks <point>` call site).
 *
 * @param {string} [repoRoot]  Path to the repository root. Defaults to ROOT.
 * @returns {Set<string>}
 */
function getWiredLoopPoints(repoRoot) {
  const resolvedRoot = repoRoot !== undefined ? repoRoot : ROOT;
  const result = new Set();
  for (const relPath of HOST_LOOP_FILES) {
    const absPath = path.join(resolvedRoot, relPath);
    let content;
    try {
      content = fs.readFileSync(absPath, 'utf8');
    } catch (err) {
      throw new Error('getWiredLoopPoints: cannot read host-loop file ' + absPath + ': ' + err.message);
    }
    for (const point of scanWiredPoints(content)) {
      result.add(point);
    }
  }
  return result;
}

// ─── Exports (for tests) ─────────────────────────────────────────────────────

module.exports = {
  QUICK_HOST_PROBLEM,
  parseLoopHostBlock,
  crossCheckRoles,
  crossCheckRoleFamilies,
  assertPointsCoverage,
  buildContract,
  serializeContract,
  normalizeLineEndings: normalizeEol,
  STEP_WORKFLOWS,
  HOST_LOOP_FILES,
  CANONICAL_POINTS,
  EXPECTED_POINTS_BY_STEP,
  ROLE_TO_AGENT,
  ROLE_FAMILY,
  ROLES_WITHOUT_AGENT_FILE,
  scanWiredPoints,
  findUndispatchedPoints,
  getWiredLoopPoints,
  coveredKindsInRegion,
  scanWiredKinds,
  getWiredKinds,
  HOOK_KINDS,
  QUICK_HOSTS,
  QUICK_CONTEXTS,
  buildQuickHostContract,
  scanContextKinds,
  stripQuickCellRegions,
  renderQuickMatrix,
  syncQuickMatrixRegion,
  QUICK_MATRIX_START,
  QUICK_MATRIX_END,
};

// ─── CLI entry point ──────────────────────────────────────────────────────────

if (require.main === module) {
  runMain(main);
}
