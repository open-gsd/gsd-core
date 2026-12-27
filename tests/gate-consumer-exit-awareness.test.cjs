'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

/**
 * #5170 (Phase 8 of epic #5056): every shell consumer of a gate verb is exit-status aware.
 *
 * The verbs now report what they could not do through the exit status — `69` (UNAVAILABLE) when a gate
 * could not look, `66` (NO_INPUT) for a genuinely empty scope, `1` for a negative verdict — and a
 * consumer that ignores the status reads "could not look" as "nothing there". Each documented capture
 * is extracted from its workflow / reference / agent file and run under bash (under `set -e`, which is
 * how an agent shell may run it) with a stub `gsd_run` returning each status:
 *
 *   - a verdict (`0`, `1`, and for the empty-scope verbs `66`) is captured and the script continues;
 *   - a gate that could not look (`69`, and any other non-zero) is NEVER read as an empty or clean
 *     answer: the fail-closed consumers stop, the advisory ones say so on stderr.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { span, runBash } = require('./helpers/doc-bash-span.cjs');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');

const SKIP = skipUnless('bash', 'node');
const UNRESOLVABLE = '{"status":"unresolvable","reason":"git-unavailable","commits":[],"files":[]}';
const ONE_COMMIT = '{"status":"resolved","commits":[{"sha":"abc1234567890","subject":"feat(3-1): panel"}]}';
const NO_COMMITS = '{"status":"resolved","commits":[]}';

const EXECUTE_PHASE = 'gsd-core/workflows/execute-phase.md';
const RECONCILE = 'gsd-core/workflows/execute-phase/steps/completion-reconciliation.md';
const EXECUTE_PLAN = 'gsd-core/workflows/execute-plan.md';

describe('safe_resume_gate: an unresolvable plan scope fails closed instead of reading as "no commits" (execute-phase.md)', { skip: SKIP }, () => {
  const lines = () => span(EXECUTE_PHASE, 'PLAN_COMMITS=$(gsd_run check evaluation-scope', 'PLAN_COMMITS=$(printf');
  const probe = 'printf "COMMITS=[%s]\\n" "$PLAN_COMMITS"';
  const preamble = ['PHASE_NUMBER=3'];

  test('exit 0 with commits: they are listed, newest first', () => {
    const r = runBash(lines(), { stdout: ONE_COMMIT, rc: 0 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^COMMITS=\[abc1234567 feat\(3-1\): panel\]$/m);
  });

  test('exit 0 with none: the empty list is a real answer and the gate continues', () => {
    const r = runBash(lines(), { stdout: NO_COMMITS, rc: 0 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^COMMITS=\[\]$/m);
  });

  test('exit 69 (could not look) stops the gate before any executor is dispatched, and says why', () => {
    const r = runBash(lines(), { stdout: UNRESOLVABLE, rc: 69 }, { preamble, probe });
    assert.equal(r.status, 1, 'the gate halts');
    assert.match(r.stderr, /SAFE-RESUME GATE: could not resolve the plan's commits \(evaluation-scope exit 69\)/);
    assert.ok(!/^COMMITS=/m.test(r.stdout), 'an empty list must never be read after the halt');
  });

  test('exit 68 and 70 (limit-1 / limit+1 of UNAVAILABLE) are command failures too', () => {
    for (const rc of [68, 70]) {
      const r = runBash(lines(), { stdout: NO_COMMITS, rc }, { preamble, probe });
      assert.equal(r.status, 1, `exit ${rc}`);
      assert.ok(!/^COMMITS=/m.test(r.stdout), `exit ${rc}: nothing read`);
    }
  });
});

describe('TDD gate: an unresolvable plan scope is "unavailable", not "missing RED commit" (execute-phase.md)', { skip: SKIP }, () => {
  const lines = () => span(EXECUTE_PHASE, 'RED_COMMIT=$(gsd_run check evaluation-scope', 'RED_COMMIT=$(printf');
  const probe = 'printf "RED=[%s]\\n" "$RED_COMMIT"';
  const preamble = ['PHASE_NUMBER=3; PLAN_ID=01; TASK_ID=2'];

  test('exit 0 with a test-file commit: it is the RED commit', () => {
    const r = runBash(lines(), { stdout: ONE_COMMIT, rc: 0 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^RED=\[abc1234567 feat\(3-1\): panel\]$/m);
  });

  test('exit 0 with none: RED is empty (the caller trips with its own "missing RED commit" message)', () => {
    const r = runBash(lines(), { stdout: NO_COMMITS, rc: 0 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^RED=\[\]$/m);
  });

  test('exit 69 halts with the UNAVAILABLE message, which is not the missing-RED message', () => {
    const r = runBash(lines(), { stdout: UNRESOLVABLE, rc: 69 }, { preamble, probe });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /TDD GATE UNAVAILABLE: could not resolve the plan's commits for 01\/2 \(evaluation-scope exit 69\)/);
    assert.ok(!/missing RED commit/.test(r.stdout + r.stderr));
    assert.ok(!/^RED=/m.test(r.stdout));
  });
});

describe('completion reconciliation probe: exit 69 is visible, never an empty COMMITS_FOUND (completion-reconciliation.md)', { skip: SKIP }, () => {
  const lines = () => span(RECONCILE, 'COMMITS_SCOPE=$(gsd_run check evaluation-scope', 'if [ "$COMMITS_SCOPE_RC" -eq 0 ]');
  const probe = 'printf "FOUND=[%s] RC=%s\\n" "$COMMITS_FOUND" "$COMMITS_SCOPE_RC"';
  const preamble = ['EXPECTED_BRANCH=main'];

  test('exit 0: the matching commit is found', () => {
    const r = runBash(lines(), { stdout: ONE_COMMIT, rc: 0 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^FOUND=\[abc1234567890\] RC=0$/m);
  });

  test('exit 69: the script survives set -e, COMMITS_FOUND is empty and COMMITS_SCOPE_RC says why it is empty', () => {
    const r = runBash(lines(), { stdout: UNRESOLVABLE, rc: 69 }, { preamble, probe });
    assert.equal(r.status, 0, `the capture must not abort: ${r.stderr}`);
    assert.match(r.stdout, /^FOUND=\[\] RC=69$/m);
  });

  test('exit 1 (a command failure) is distinguishable from "no commits" the same way', () => {
    const r = runBash(lines(), { stdout: '', rc: 1 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^FOUND=\[\] RC=1$/m);
  });

  test('exit 0 with an empty list: no commits, RC 0 (the two empties are told apart)', () => {
    const r = runBash(lines(), { stdout: NO_COMMITS, rc: 0 }, { preamble, probe });
    assert.match(r.stdout, /^FOUND=\[\] RC=0$/m);
  });
});

describe('execute-plan codebase-map file list: an unavailable scope is a warning, not "nothing changed" (execute-plan.md)', { skip: SKIP }, () => {
  const lines = () => span(EXECUTE_PLAN, 'SCOPE_JSON=$(gsd_run check evaluation-scope --phase-dir', 'if [ "$SCOPE_RC" -ne 0 ]');

  test('exit 0: the changed files are printed one per line', () => {
    const r = runBash(lines(), { stdout: '{"status":"resolved","changedFiles":["src/a.ts","src/b.ts"]}', rc: 0 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'src/a.ts\nsrc/b.ts');
    assert.equal(r.stderr, '');
  });

  test('exit 69: nothing on stdout, a warning on stderr naming the status, and the script goes on', () => {
    const r = runBash(lines(), { stdout: UNRESOLVABLE, rc: 69 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /Warning: evaluation scope unavailable \(exit 69\)/);
  });
});

describe('plan-phase drift pre-checks: a check that could not look warns instead of silently reading "nothing to compare"', { skip: SKIP }, () => {
  for (const [name, marker] of [
    ['context-drift', 'DRIFT=$(gsd_run verify context-drift'],
    ['codebase-drift', 'DRIFT=$(gsd_run verify codebase-drift'],
  ]) {
    test(`${name}: exit 0 keeps the verdict JSON`, () => {
      const lines = span('gsd-core/workflows/plan-phase.md', marker, marker);
      const r = runBash(lines, { stdout: '{"block":false,"skipped":false}', rc: 0 }, { preamble: ['PHASE=3'], probe: 'printf "%s" "$DRIFT"' });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '{"block":false,"skipped":false}');
    });

    test(`${name}: exit 69 survives set -e, yields the skipped fallback ONCE (no concatenated JSON) and warns`, () => {
      const lines = span('gsd-core/workflows/plan-phase.md', marker, marker);
      const r = runBash(lines, { stdout: '{"block":false,"skipped":true,"reason":"phase-not-found"}', rc: 69 }, { preamble: ['PHASE=3'], probe: 'printf "%s" "$DRIFT"' });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '{"skipped":true}');
      assert.match(r.stderr, new RegExp(`Warning: ${name} check could not look \\(exit 69\\)`));
    });
  }
});

describe('execute-phase codebase-drift gate: exit 69 keeps its payload, a verb that printed nothing falls back ONCE (codebase-drift-gate.md)', { skip: SKIP }, () => {
  const lines = () => span('gsd-core/workflows/execute-phase/steps/codebase-drift-gate.md', 'DRIFT=$(gsd_run verify codebase-drift', 'if [ "$DRIFT_EXIT"');
  const probe = 'printf "%s|%s" "$DRIFT" "$DRIFT_EXIT"';
  const FALLBACK = '{"skipped":true,"reason":"sdk-failed"}';
  const UNAVAILABLE = '{"block":false,"skipped":true,"reason":"unresolvable-mapped-commit","action_required":false}';

  test('exit 0: the verdict JSON is kept and nothing is warned', () => {
    const r = runBash(lines(), { stdout: '{"block":false,"skipped":false}', rc: 0 }, { probe });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '{"block":false,"skipped":false}|0');
    assert.equal(r.stderr, '');
  });

  test('exit 69 with its payload on stdout: the payload is the verdict — one JSON document, never concatenated with the fallback', () => {
    const r = runBash(lines(), { stdout: UNAVAILABLE, rc: 69 }, { probe });
    assert.equal(r.status, 0, `the capture must survive set -e: ${r.stderr}`);
    assert.equal(r.stdout, `${UNAVAILABLE}|69`);
    assert.doesNotThrow(() => JSON.parse(r.stdout.split('|')[0]), 'stdout of the capture is ONE JSON document');
    assert.match(r.stderr, /Warning: codebase-drift check could not look \(exit 69\)/);
  });

  test('a verb that printed nothing (exit 1, 2, 127): the skip fallback is the verdict, once', () => {
    for (const rc of [1, 2, 127]) {
      const r = runBash(lines(), { stdout: '', rc }, { probe });
      assert.equal(r.status, 0, `exit ${rc}: ${r.stderr}`);
      assert.equal(r.stdout, `${FALLBACK}|${rc}`, `exit ${rc}`);
      assert.match(r.stderr, new RegExp(`could not look \\(exit ${rc}\\)`));
    }
  });
});

describe('code-review structural pre-pass: the fallow base is read from a captured status, and a widening is visible (structural-pre-pass.md)', { skip: SKIP }, () => {
  const FILE = 'gsd-core/workflows/code-review/steps/structural-pre-pass.md';
  const lines = () => [...span(FILE, 'FALLOW_SCOPE_JSON=$(gsd_run check evaluation-scope', 'echo "NOTE: no phase base commit found'), 'fi'];
  const probe = 'printf "ARGS=%s\\n" "${FALLOW_SCOPE_ARGS[*]}"; printf "RC=%s\\n" "$FALLOW_SCOPE_RC"';
  const preamble = ['PADDED_PHASE=01; FALLOW_SCOPE_ARGS=()'];
  const WITH_BASE = '{\n  "status": "resolved",\n  "rangeBase": "abc1234",\n  "commits": []\n}';

  test('exit 0 with a rangeBase: fallow is scoped with --changed-since, no warning', () => {
    const r = runBash(lines(), { stdout: WITH_BASE, rc: 0 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^ARGS=--changed-since abc1234$/m);
    assert.match(r.stdout, /^RC=0$/m);
    assert.equal(r.stderr, '');
  });

  test('exit 0 without a rangeBase: the whole-repository audit is stated, not silent', () => {
    const r = runBash(lines(), { stdout: '{\n  "status": "resolved",\n  "rangeBase": null\n}', rc: 0 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^ARGS=$/m);
    assert.match(r.stderr, /NOTE: no phase base commit found; fallow audits the whole repository/);
  });

  test('exit 69 (could not look): the widening to repo scope is kept AND named with the status; a base in the payload is never used', () => {
    const r = runBash(lines(), { stdout: WITH_BASE, rc: 69 }, { preamble, probe });
    assert.equal(r.status, 0, `the capture must survive set -e: ${r.stderr}`);
    assert.match(r.stdout, /^ARGS=$/m, 'an unavailable resolver never scopes the audit');
    assert.match(r.stdout, /^RC=69$/m);
    assert.match(r.stderr, /WARNING: evaluation-scope could not resolve the phase base \(exit 69\); fallow audits the whole repository/);
  });

  test('any other non-zero status (limit+1 of the verdict range) is also named, never silent', () => {
    for (const rc of [1, 2, 70]) {
      const r = runBash(lines(), { stdout: '', rc }, { preamble, probe });
      assert.equal(r.status, 0, `exit ${rc}: ${r.stderr}`);
      assert.match(r.stderr, new RegExp(`could not resolve the phase base \\(exit ${rc}\\)`));
    }
  });
});

describe('plan-phase decision-coverage-plan gate: a gate that could not run stops instead of passing (plan-phase.md)', { skip: SKIP }, () => {
  // Through the end of the block's own verdict guard (the `jq` blocking arm closes with a lone `}`).
  const lines = () => span('gsd-core/workflows/plan-phase.md', 'GATE_RESULT=$(gsd_run query check.decision-coverage-plan', '}');
  const probe = 'printf "REACHED\\n"';
  const preamble = ['PHASE_DIR=p; CONTEXT_PATH=c'];

  test('exit 0: the gate falls through to its own verdict handling', () => {
    const r = runBash(lines(), { stdout: '{"passed":true}', rc: 0 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /REACHED/);
  });

  test('exit 0 with passed:false: the block\'s own blocking arm stops (exit 1, the handler\'s message)', () => {
    const r = runBash(lines(), { stdout: '{"passed":false,"message":"D-01 is not covered"}', rc: 0 }, { preamble, probe });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /D-01 is not covered/);
    assert.ok(!/REACHED/.test(r.stdout));
  });

  test('exit 69 (could not read its evidence) stops with the gate\'s output surfaced', () => {
    const r = runBash(lines(), { stdout: '{"passed":false,"reason":"unreadable evidence"}', rc: 69 }, { preamble, probe });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /Decision coverage gate could not run \(exit 69\)/);
    assert.ok(!/REACHED/.test(r.stdout));
  });
});

// The Tester Image has no `jq`, so the extracted blocks run against tests/helpers/jq-subset-stub.cjs. It must
// agree with jq on the filters the blocks use (pinned below: 13 documents x 2 filters over the gate handler's JSON,
// 5 for `.reason//""`, 5 for `.phase_number // empty`, and one each for `.status`, `.route`, `.next_action` and
// `.next_command`; expected values measured from real jq, which also runs the `.phase_number // empty` rows
// where installed), refuse any other filter, and keep its known divergences explicit.
describe('jq-subset-stub: jq semantics for the filters the extracted blocks use', () => {
  const { runHook } = require('./helpers/process-seam.cjs');
  const path = require('node:path');
  const os = require('node:os');
  const { isolatedEnv } = require('./helpers/isolated-env.cjs');
  const STUB = path.join(__dirname, 'helpers', 'jq-subset-stub.cjs');
  const PASSED = '(.passed // .data.passed) == true';
  const MESSAGE = '(.message // .data.message // "Decision coverage gate failed.")';
  const env = () => isolatedEnv({ home: os.tmpdir() });
  const jq = (args, input) => requireExited(runNode([STUB, ...args], { input, env: env() }), 'jq-subset-stub');
  // A real jq runs through the same seam: `runHook` takes the binary as its interpreter and the first flag as its target.
  const realJqRun = (args, input) => requireExited(runHook(args[0], args.slice(1), { interpreter: 'jq', input, env: env() }), 'jq');

  // The pinned matrix: every pair was measured against real jq (1.x) when this was written, so the expected
  // values below ARE jq's. Columns: document, `-e` exit status of PASSED, its stdout, `-r` stdout of MESSAGE.
  for (const [doc, exit, printed, message] of [
    ['{"passed":true}', 0, 'true', 'Decision coverage gate failed.'],
    ['{"passed":false}', 1, 'false', 'Decision coverage gate failed.'],
    ['{"data":{"passed":true}}', 0, 'true', 'Decision coverage gate failed.'],
    ['{"passed":false,"data":{"passed":true}}', 0, 'true', 'Decision coverage gate failed.'],
    ['{"passed":"true"}', 1, 'false', 'Decision coverage gate failed.'],
    ['{}', 1, 'false', 'Decision coverage gate failed.'],
    ['{"data":null}', 1, 'false', 'Decision coverage gate failed.'],
    ['{"message":"m"}', 1, 'false', 'm'],
    ['{"data":{"message":"d"}}', 1, 'false', 'd'],
    ['{"message":null,"data":{"message":"d"}}', 1, 'false', 'd'],
    ['{"message":""}', 1, 'false', ''],
    ['{"message":false}', 1, 'false', 'Decision coverage gate failed.'],
    ['{"message":0}', 1, 'false', '0'],
  ]) {
    test(`${doc}: -e PASSED prints ${printed} and exits ${exit}; -r MESSAGE prints ${JSON.stringify(message)}`, () => {
      const r = jq(['-e', PASSED], doc);
      assert.equal(r.exitCode, exit);
      assert.equal(r.stdout.trim(), printed);
      const m = jq(['-r', MESSAGE], doc);
      assert.equal(m.exitCode, 0);
      assert.equal(m.stdout, `${message}\n`);
    });
  }

  // #5221: the update-plan-progress completion step reads `.reason//""` under -er (measured from real jq 1.8).
  const REASON = '.reason//""';
  for (const [doc, printed] of [
    ['{"updated":true}', ''],
    ['{"updated":false,"reason":"missing_phase_details"}', 'missing_phase_details'],
    ['{"reason":null}', ''],
    ['{"reason":false}', ''],
    ['{"reason":0}', '0'],
  ]) {
    test(`${doc}: -er REASON prints ${JSON.stringify(printed)} and exits 0`, () => {
      const r = jq(['-er', REASON], doc);
      assert.equal(r.exitCode, 0);
      assert.equal(r.stdout, `${printed}\n`);
    });
  }

  // #4030: the call sites bind PHASE_NUMBER with `jq -r '.phase_number // empty'`; `// empty` prints nothing
  // for a null or false field, and the value (a number included) otherwise. Under -e, no output exits 4.
  const PHASE_NUMBER = '.phase_number // empty';
  const noJq = skipUnless('jq');
  for (const [doc, printed, exitE] of [
    ['{"phase_number":"05"}', '05\n', 0],
    ['{"phase_number":0}', '0\n', 0],
    ['{"phase_number":null}', '', 4],
    ['{"phase_number":false}', '', 4],
    ['{}', '', 4],
  ]) {
    test(`${doc}: -r PHASE_NUMBER prints ${JSON.stringify(printed)} and exits 0; -er exits ${exitE}`, () => {
      const r = jq(['-r', PHASE_NUMBER], doc);
      assert.equal(r.exitCode, 0);
      assert.equal(r.stdout, printed);
      assert.equal(jq(['-er', PHASE_NUMBER], doc).exitCode, exitE);
    });

    // Where a real jq is installed the stub answers to it, not to the values above.
    test(`${doc}: the stub agrees with real jq on -r and -er PHASE_NUMBER`, { skip: noJq }, () => {
      for (const flags of [['-r'], ['-er']]) {
        const stub = jq([...flags, PHASE_NUMBER], doc);
        const real = realJqRun([...flags, PHASE_NUMBER], doc);
        assert.deepEqual({ exitCode: stub.exitCode, stdout: stub.stdout }, { exitCode: real.exitCode, stdout: real.stdout }, flags.join(''));
      }
    });
  }

  // #7233: the verify-phase-goal status-read fence reads four fields under -r (measured from real jq 1.7.1).
  for (const [filter, doc, printed] of [
    ['.status', '{"status":"gaps_found"}', 'gaps_found'],
    ['.route', '{"route":""}', ''],
    ['.next_action', '{"next_action":null}', 'null'],
    ['.next_command', '{}', 'null'],
  ]) {
    test(`${doc}: -r ${filter} prints ${JSON.stringify(printed)}`, () => {
      const r = jq(['-r', filter], doc);
      assert.equal(r.exitCode, 0);
      assert.equal(r.stdout, `${printed}\n`);
    });
  }

  // KNOWN DIVERGENCES from real jq, pinned so they stay deliberate (see the stub's header): none of them is
  // reachable from the gate handler's JSON, and a block that starts to depend on one needs the real jq.
  test('known divergences: empty stdin, a non-object .data and a top-level array', () => {
    assert.equal(jq(['-er', REASON], '[]').exitCode, 0, '[]: jq errors (exit 5); the stub reads the missing .reason as null');
    assert.equal(jq(['-e', PASSED], '').exitCode, 2, 'jq exits 4 (-e over no output); the stub treats it as invalid JSON');
    for (const doc of ['{"data":"x"}', '{"data":[1]}', '[]']) {
      assert.equal(jq(['-e', PASSED], doc).exitCode, 1, `${doc}: jq errors (exit 5); the stub reads the missing field as null`);
      assert.equal(jq(['-r', MESSAGE], doc).stdout, 'Decision coverage gate failed.\n', `${doc}: jq errors (exit 5)`);
    }
    assert.equal(jq(['-r', MESSAGE], '{"message":{"a":1}}').stdout, '{"a":1}\n', 'jq pretty-prints an object; the stub prints it compact');
  });

  test('invalid JSON and several documents exit 2, and an unsupported filter is refused (exit 3), never passed through (control)', () => {
    assert.equal(jq(['-e', PASSED], 'not json').exitCode, 2, 'the stub must exit 2 on invalid JSON (jq 1.8.1 exits 5 there: a known divergence, see the stub\'s header)');
    assert.equal(jq(['-e', PASSED], '{"passed":true}\n{"passed":true}').exitCode, 2, 'the stub must exit 2 on several documents for a single-value filter (jq runs the filter on each document: a known divergence, see the stub\'s header)');
    const unsupported = jq(['-e', '.passed'], '{"passed":true}');
    assert.equal(unsupported.exitCode, 3);
    assert.match(unsupported.stderr, /unsupported filter/);
  });
});

describe('capture-and-continue consumers: a verdict is read under set -e, the status is kept (agents and references)', { skip: SKIP }, () => {
  const CAPTURES = [
    ['gsd-verifier verify.artifacts', 'agents/gsd-verifier.md', 'ARTIFACT_RESULT=$(gsd_run query verify.artifacts', 'ARTIFACT_RESULT', 'ARTIFACT_EXIT'],
    ['gsd-verifier verify.key-links', 'agents/gsd-verifier.md', 'LINKS_RESULT=$(gsd_run query verify.key-links', 'LINKS_RESULT', 'LINKS_EXIT'],
    ['gsd-verifier verify.commits', 'agents/gsd-verifier.md', 'COMMITS_VALID=$(gsd_run query verify.commits', 'COMMITS_VALID', 'COMMITS_EXIT'],
    ['gsd-plan-checker verify.plan-structure (loop)', 'agents/gsd-plan-checker.md', 'PLAN_STRUCTURE=$(gsd_run query verify.plan-structure "$plan")', 'PLAN_STRUCTURE', 'STRUCTURE_EXIT'],
    ['gsd-plan-checker verify.plan-structure (step 5)', 'agents/gsd-plan-checker.md', 'PLAN_STRUCTURE=$(gsd_run query verify.plan-structure "$PLAN_PATH")', 'PLAN_STRUCTURE', 'STRUCTURE_EXIT'],
    ['gsd-planner verify.plan-structure', 'agents/gsd-planner.md', 'STRUCTURE=$(gsd_run query verify.plan-structure', 'STRUCTURE', 'STRUCTURE_EXIT'],
    ['verifier-phase-gates decision-coverage-verify', 'gsd-core/references/verifier-phase-gates.md', 'DECISION_RESULT=$(gsd_run query check.decision-coverage-verify', 'DECISION_RESULT', 'DECISION_EXIT'],
  ];

  // Template placeholders a workflow writes for the agent to fill in are made concrete before the block runs.
  const concrete = (lines) => lines.map((l) => l.replace('${hook.check.query}', 'x'));
  const UI_PREAMBLE = ['PHASE_NUM=3; PHASE=3; PHASE_NUMBER=3; QUICK_DIR=q; hook_check_query=x; PHASE_REQ_IDS=r'];

  CAPTURES.push(
    // The status variable is `GATE_RC`: the §3a.5 step is pinned to carry no exit/halt vocabulary (autonomous-ui-steps).
    ['autonomous UI gate (ui-plan-gate)', 'gsd-core/references/autonomous-ui-design-contract.md', 'GATE=$(gsd_run check ui-plan-gate', 'GATE', 'GATE_RC'],
    ['plan-phase UI gate (ui-plan-gate)', 'gsd-core/workflows/plan-phase.md', 'GATE=$(gsd_run check ui-plan-gate', 'GATE', 'GATE_EXIT'],
    ['plan-phase verify-command-paths', 'gsd-core/workflows/plan-phase/steps/verify-command-probes.md', 'VERIFY_PATHS=$(gsd_run check verify-command-paths', 'VERIFY_PATHS', 'VERIFY_PATHS_EXIT'],
    ['plan-phase verify-failure-directions', 'gsd-core/workflows/plan-phase/steps/verify-command-probes.md','FAILING_DIRECTIONS=$(gsd_run check verify-failure-directions', 'FAILING_DIRECTIONS', 'FAILING_DIRECTIONS_EXIT'],
    ['quick plan-checker-loop verify-command-paths', 'gsd-core/workflows/quick/steps/plan-checker-loop.md', 'VERIFY_PATHS=$(gsd_run check verify-command-paths', 'VERIFY_PATHS', 'VERIFY_PATHS_EXIT'],
    ['verify-work gate dispatch', 'gsd-core/workflows/verify-work.md', 'GATE_RESULT=$(gsd_run check "${hook_check_query}"', 'GATE_RESULT', 'CHECK_EXIT'],
    ['execute-phase wave-post gate dispatch', 'gsd-core/workflows/execute-phase/steps/wave-post-gate-hooks.md', 'GATE_RESULT=$(gsd_run check ${hook.check.query}', 'GATE_RESULT', 'CHECK_EXIT'],
    ['execute-phase verify-phase-goal gate dispatch', 'gsd-core/workflows/execute-phase/steps/verify-phase-goal.md', 'GATE_RESULT=$(gsd_run check ${hook.check.query}', 'GATE_RESULT', 'CHECK_EXIT'],
    ['ship gate dispatch (named query)', 'gsd-core/workflows/ship.md', 'GATE_RESULT=$(gsd_run check ${hook.check.query}', 'GATE_RESULT', 'CHECK_EXIT'],
    ['ship gate dispatch (predicate)', 'gsd-core/workflows/ship.md', 'GATE_RESULT=$(gsd_run check predicate', 'GATE_RESULT', 'CHECK_EXIT'],
    ['plan-phase gate dispatch (named query)', 'gsd-core/workflows/plan-phase/steps/plan-post-gates.md', 'GATE_RESULT=$(gsd_run check ${hook.check.query}', 'GATE_RESULT', 'CHECK_EXIT'],
    ['plan-phase gate dispatch (predicate)', 'gsd-core/workflows/plan-phase/steps/plan-post-gates.md', 'GATE_RESULT=$(gsd_run check predicate', 'GATE_RESULT', 'CHECK_EXIT'],
    ['discuss-phase decision format check', 'gsd-core/references/decision-format-check.md', 'CHECK_RESULT=$(gsd_run query check.decision-format', 'CHECK_RESULT', 'CHECK_EXIT'],
  );

  for (const [name, file, marker, resultVar, exitVar] of CAPTURES) {
    // Always under a real `set -e` (no escape hatch): the capture itself must survive every status.
    const run = (stdout, rc) => runBash(concrete(span(file, marker, marker)), { stdout, rc }, {
      preamble: ['PLAN_PATH=p; plan=p; PHASE_DIR=d; CONTEXT_PATH=c; COMMIT_HASHES=abc1234', ...UI_PREAMBLE],
      probe: `printf "%s|%s" "$${resultVar}" "$${exitVar}"`,
    });

    test(`${name}: exit 0, 1, 66 and 69 are all captured and the script continues`, () => {
      for (const rc of [0, 1, 66, 69]) {
        const r = run('{"v":1}', rc);
        assert.equal(r.status, 0, `exit ${rc} must not abort a capture: ${r.stderr}`);
        assert.equal(r.stdout, `{"v":1}|${rc}`, `exit ${rc}: the JSON and the status are both kept`);
      }
    });

    test(`${name}: exit 2 with nothing on stdout is captured as an empty result and a status of 2`, () => {
      const r = run('', 2);
      assert.equal(r.status, 0, `the capture must not abort: ${r.stderr}`);
      assert.equal(r.stdout, '|2');
    });
  }
});

describe('decision format check: a large payload is read and the workstream is passed on (decision-format-check.md)', { skip: SKIP }, () => {
  const lines = () => span('gsd-core/references/decision-format-check.md', 'CHECK_RESULT=$(gsd_run query check.decision-format', 'if [[ "$CHECK_RESULT" == @file:* ]]');
  const probe = 'printf "%s|%s" "$CHECK_RESULT" "$CHECK_EXIT"';
  const preamble = ['CONTEXT_FILE=c; GSD_WS='];

  test('an @file: output is unwrapped to the payload it points at', (t) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gsd-decision-format-'));
    t.after(() => require('./helpers.cjs').cleanup(dir));
    const file = path.join(dir, 'result.json');
    fs.writeFileSync(file, '{"passed":false}');
    const r = runBash(lines(), { stdout: `@file:${file}`, rc: 0 }, { preamble, probe });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '{"passed":false}|0');
  });

  test('GSD_WS reaches the call as --ws=<name>', () => {
    const r = runBash(lines(), { stdout: '', rc: 0 }, {
      preamble: ["CONTEXT_FILE=c; GSD_WS='--ws foo'", 'gsd_run() { printf "%s\\n" "$*"; }'],
      probe,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'query check.decision-format --ws=foo c|0');
  });

  /** The body of the first bash fence in `relFile` that holds `needle`. */
  function bashFence(relFile, needle) {
    const text = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', relFile), 'utf8').replace(/\r\n/g, '\n');
    const body = text.split('```bash\n').slice(1).map((part) => part.split('\n```')[0]).find((b) => b.includes(needle));
    assert.ok(body, `${relFile} must carry a bash fence with ${needle}`);
    return require('../gsd-core/bin/lib/text-lines.cjs').splitLines(body);
  }

  function draftProject(t) {
    const fs = require('node:fs');
    const path = require('node:path');
    const { createTempProject, cleanup } = require('./helpers.cjs');
    const dir = createTempProject('gsd-decision-draft-');
    t.after(() => cleanup(dir));
    const phaseDir = path.join(dir, '.planning', 'phases', '01-x');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: X\n');
    const context = path.join(phaseDir, '01-CONTEXT.md');
    const draft = path.join(phaseDir, '01-CONTEXT-DRAFT.md');
    fs.writeFileSync(context, '<decisions>\n- use a queue\n</decisions>\n');
    return { dir, phaseDir, context, draft };
  }

  /** The reference's whole stop fence, run with the phase variables set. */
  function stopFence(phaseDir) {
    const lines = bashFence('gsd-core/references/decision-format-check.md', 'mv -f');
    assert.ok(lines.some((l) => l.startsWith('DRAFT_FILE=')), 'the stop fence names the draft in DRAFT_FILE');
    return runBash(lines, { stdout: '', rc: 0 }, { preamble: [`phase_dir='${phaseDir}'; padded_phase=01`] });
  }

  test('R42: the stop command leaves a draft that init does not count as context', (t) => {
    const fs = require('node:fs');
    const { runGsdTools } = require('./helpers.cjs');
    const { dir, phaseDir, context, draft } = draftProject(t);
    const hasContext = () => {
      const run = runGsdTools(['init', 'phase-op', '1'], dir);
      assert.equal(run.exitCode, 0, run.error);
      return JSON.parse(run.output).has_context;
    };
    assert.equal(hasContext(), true);

    const r = stopFence(phaseDir);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(context), false);
    assert.equal(fs.existsSync(draft), true);
    assert.equal(hasContext(), false);
  });

  test('R43: a stop that cannot rename fails and leaves CONTEXT.md where it is', (t) => {
    const fs = require('node:fs');
    const { phaseDir, context, draft } = draftProject(t);
    fs.mkdirSync(draft);
    const r = stopFence(phaseDir);
    assert.notEqual(r.status, 0);
    assert.equal(fs.existsSync(context), true);
    assert.deepStrictEqual(fs.readdirSync(draft), []);
  });

  test('R44: the autonomous draft check lists a draft and nothing without one', (t) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const { dir, context, draft } = draftProject(t);
    const tools = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
    const run = () => {
      const r = runBash(bashFence('gsd-core/workflows/autonomous.md', '-CONTEXT-DRAFT.md'), { stdout: '', rc: 0 }, {
        preamble: [`cd '${dir}'`, 'PHASE_NUM=1', `gsd_run() { '${process.execPath}' '${tools}' "$@"; }`],
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    fs.unlinkSync(context);
    assert.equal(run(), '');
    fs.writeFileSync(draft, 'draft\n');
    assert.match(run(), /01-CONTEXT-DRAFT\.md$/);
  });
});

describe('roadmap.update-plan-progress: a missing_phase_details decline or a failed query stops the plan\'s completion step (#5221)', { skip: SKIP }, () => {
  const marker = 'PROGRESS=$(gsd_run query roadmap.update-plan-progress';
  for (const [name, file] of [
    ['gsd-executor', 'agents/gsd-executor.md'],
    ['gsd-executor (pi copy)', 'pi/package-agents/gsd-executor.md'],
    ['execute-plan', EXECUTE_PLAN],
    ['execute-phase wave tracking', EXECUTE_PHASE],
  ]) {
    const run = (stdout, rc) => runBash(span(file, marker, marker), { stdout, rc }, {
      preamble: ['PHASE=3; PHASE_NUMBER=3; PLAN=01; plan_id=01'],
      probe: 'echo CONTINUED',
    });

    test(`${name}: updated true continues`, () => {
      const r = run('{"updated":true}', 0);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /CONTINUED/);
    });

    test(`${name}: an idempotent no-op (updated false, "no changes were needed") continues`, () => {
      const r = run('{"updated":false,"reason":"no changes were needed"}', 0);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /CONTINUED/);
    });

    test(`${name}: missing_phase_details prints an ERROR naming the phase-plan and stops`, () => {
      const r = run('{"updated":false,"reason":"missing_phase_details"}', 0);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /ERROR: .*3-01/);
      assert.ok(!/CONTINUED/.test(r.stdout));
    });

    test(`${name}: a failed query (exit 69) stops too`, () => {
      const r = run('', 69);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /ERROR/);
      assert.ok(!/CONTINUED/.test(r.stdout));
    });

    test(`${name}: exit 69 with a plan_scan_incomplete decline on stdout stops (#7392)`, () => {
      const r = run('{"updated":false,"plan_count":null,"summary_count":null,"reason":"plan_scan_incomplete"}', 69);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /ERROR/);
      assert.ok(!/CONTINUED/.test(r.stdout));
    });

    test(`${name}: output jq cannot parse (garbage or empty, exit 0) stops`, () => {
      for (const out of ['not json', '']) {
        const r = run(out, 0);
        assert.equal(r.status, 1, `stdout=${JSON.stringify(out)}`);
        assert.match(r.stderr, /ERROR/);
        assert.ok(!/CONTINUED/.test(r.stdout));
      }
    });
  }

  test('gsd-executor: the ROADMAP write comes before every STATE.md write, so a decline halts before STATE moves', () => {
    const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
    const lines = splitLines(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'agents/gsd-executor.md'), 'utf8')).map((l) => l.trim());
    const roadmap = lines.findIndex((l) => l.startsWith(marker));
    assert.notEqual(roadmap, -1);
    for (const verb of ['advance-plan', 'update-progress', 'record-metric', 'add-decision', 'record-session']) {
      const state = lines.findIndex((l) => l.startsWith(`gsd_run query state.${verb}`) || l.startsWith(`gsd_run query state.${verb} `));
      assert.notEqual(state, -1, `state.${verb} write present`);
      assert.ok(roadmap < state, `state.${verb} (line ${state}) must follow the ROADMAP write (line ${roadmap})`);
    }
  });

  test('a decline names the three causes, so a missing jq is not reported as a missing ROADMAP entry', () => {
    for (const file of ['agents/gsd-executor.md', EXECUTE_PLAN, EXECUTE_PHASE]) {
      const [line] = span(file, marker, marker);
      assert.match(line, /missing_phase_details decline, failed query, or jq not installed/);
    }
  });
});

describe('#7419: a failed audit-uat is not read as "no findings"', { skip: SKIP }, () => {
  const AUDITED = '{"results":[]}';
  const debtLines = () => span('gsd-core/workflows/progress.md', 'DEBT_ERR=$(mktemp', 'rm -f "$DEBT_ERR"');

  test('audit-fix.md stops and says the query failed', () => {
    const lines = span('gsd-core/workflows/audit-fix.md', 'INIT=$(gsd_run query audit-uat', 'if [[ "$INIT" == @file:*');
    const probe = 'printf "INIT=[%s]\\n" "$INIT"';

    const failed = runBash(lines, { stdout: '', rc: 1 }, { probe });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /audit-uat failed/);
    assert.ok(!/^INIT=/m.test(failed.stdout), 'nothing is classified after the halt');

    const ok = runBash(lines, { stdout: AUDITED, rc: 0 }, { probe });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^INIT=\[\{"results":\[\]\}\]$/m);
  });

  test('progress.md goes on and says the debt was not checked', () => {
    const probe = 'echo CONTINUED';

    const failed = runBash(debtLines(), { stdout: '', rc: 1 }, { probe });
    assert.equal(failed.status, 0, failed.stderr);
    assert.match(failed.stderr, /Verification debt: not checked/);
    assert.match(failed.stdout, /^CONTINUED$/m);

    const ok = runBash(debtLines(), { stdout: AUDITED, rc: 0 }, { probe });
    assert.equal(ok.status, 0, ok.stderr);
    assert.doesNotMatch(ok.stderr, /not checked/);
  });

  test('progress.md says nothing about debt on a project with no phases folder yet', (t) => {
    // The real CLI, so the block and the message it looks for cannot drift apart.
    const bare = createTempDir('gsd-7419-nophases-');
    t.after(() => cleanup(bare));
    fs.mkdirSync(path.join(bare, '.planning'));

    for (const jsonErrors of ['0', '1']) {
      const r = runBash(debtLines(), { stdout: '', rc: 0 }, {
        preamble: ['cd "$BARE_DIR"', 'gsd_run() { "$STUB_NODE" "$GSD_BIN" "$@"; }'],
        probe: 'echo CONTINUED',
        env: isolatedEnv({ home: bare, override: { BARE_DIR: bare, GSD_JSON_ERRORS: jsonErrors, GSD_BIN: path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs') } }),
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^CONTINUED$/m);
      assert.doesNotMatch(r.stderr, /not checked|No phases directory/, `GSD_JSON_ERRORS=${jsonErrors}`);
    }
  });

  test('progress.md still says a failure whose text holds the no-phases message', (t) => {
    const project = createTempDir('gsd-7419-forged-');
    t.after(() => cleanup(project));
    const phase = path.join(project, '.planning', 'phases', '01-a');
    fs.mkdirSync(phase, { recursive: true });
    fs.writeFileSync(path.join(phase, '01-VERIFICATION.md'),
      '---\nstatus: |\n  x\n  Error: No phases directory found in planning directory\n---\n');

    for (const jsonErrors of ['0', '1']) {
      const r = runBash(debtLines(), { stdout: '', rc: 0 }, {
        preamble: ['cd "$BARE_DIR"', 'gsd_run() { "$STUB_NODE" "$GSD_BIN" "$@"; }'],
        probe: 'echo CONTINUED',
        env: isolatedEnv({ home: project, override: { BARE_DIR: project, GSD_JSON_ERRORS: jsonErrors, GSD_BIN: path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs') } }),
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, /Verification debt: not checked/, `GSD_JSON_ERRORS=${jsonErrors}: ${r.stderr}`);
      assert.match(r.stdout, /^CONTINUED$/m);
    }
  });

  test('the milestone close stops when audit-open fails', () => {
    const lines = span('gsd-core/workflows/complete-milestone/detail/elaboration.md',
      'AUDIT_JSON=$(gsd_run query audit-open --json ', 'if [[ "$AUDIT_JSON" == @file:*');

    const failed = runBash(lines, { stdout: '', rc: 1 }, { probe: 'echo CONTINUED' });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /audit-open failed/);
    assert.doesNotMatch(failed.stdout, /CONTINUED/);

    const ok = runBash(lines, { stdout: '{}', rc: 0 }, { probe: 'echo CONTINUED' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^CONTINUED$/m);
  });
});
