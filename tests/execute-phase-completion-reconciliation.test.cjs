/**
 * Regression tests for #4217 (split A of #3754): artifact-complete executor
 * not reconciled — SUMMARY + matching commits present yet closed as turn_aborted.
 *
 * The supervision contract lives in shipped workflow text
 * (gsd-core/workflows/execute-phase.md + its completion-reconciliation step
 * fragment), which is the instruction the orchestrator executes at runtime.
 * Reading the .md and asserting on its clauses tests the deployed contract
 * (the source-text-is-the-product category; .md reads are outside
 * no-source-grep's .cjs-only scope).
 *
 * Red on `next` before the fix: rows 1-7 of
 * .gsd/bug/fix-4217-codex-artifact-complete-reconcile/50-test-matrix.md.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { cleanup, createTempDir, createTempGitProject, readFileNormalized, TOOLS_PATH } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook, OUTCOME } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { extractFencedBashBlockContaining } = require('./qa/tdd-walk.cjs');
const { ok, runIn } = require('./helpers/execute-run.cjs');

const WORKFLOW_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase.md');
const FRAGMENT_PATH = path.join(
  __dirname, '..', 'gsd-core', 'workflows', 'execute-phase', 'steps', 'completion-reconciliation.md'
);

function readWorkflow() {
  return fs.readFileSync(WORKFLOW_PATH, 'utf-8');
}

function readFragment() {
  return fs.readFileSync(FRAGMENT_PATH, 'utf-8');
}

/**
 * Slice the step-4 "Wait for all agents in wave to complete" region — the
 * supervision surface that governs executor outcomes while/after waiting.
 */
function waitStepRegion(content) {
  const from = content.indexOf('4. **Wait for all agents in wave to complete.**');
  assert.ok(from !== -1, 'execute-phase.md must contain the step-4 wait region');
  const to = content.indexOf('5. **Post-wave hook validation', from);
  assert.ok(to !== -1, 'execute-phase.md step 4 must be followed by step 5');
  return content.slice(from, to);
}

/** The abnormal-termination shapes the contract must name (#3754 / #4217). */
const ABNORMAL_SHAPES = ['interrupted', 'aborted', 'closed', 'killed', 'timed out', 'turn_aborted'];

describe('execute-phase completion reconciliation (#4217 — split A of #3754)', () => {
  test('workflow file exists', () => {
    assert.ok(fs.existsSync(WORKFLOW_PATH), 'workflows/execute-phase.md should exist');
  });

  // ── Row 1: the #4217 lifecycle regression ────────────────────────────────
  describe('row 1 — artifact-complete executor with an abnormal end is reconciled, not failed', () => {
    test('step 4 carries an abnormal-end clause covering every termination shape', () => {
      const region = waitStepRegion(readWorkflow());
      for (const shape of ABNORMAL_SHAPES) {
        assert.ok(
          region.includes(shape),
          `step 4 must name the abnormal-termination shape "${shape}" so no runtime reads its own case as unlisted (#4217)`
        );
      }
    });

    test('step 4 requires reconciliation BEFORE classifying an abnormally-ended executor', () => {
      const region = waitStepRegion(readWorkflow());
      assert.match(
        region,
        /reconcil[\s\S]{0,400}FIRST[\s\S]{0,200}classify[\s\S]{0,20}SECOND/i,
        'step 4 must state the order outright: reconcile the artifacts FIRST, classify SECOND (#4217)'
      );
    });

    test('step 4 covers ends the orchestrator itself initiated (interrupt/close)', () => {
      const region = waitStepRegion(readWorkflow());
      assert.match(
        region,
        /orchestrator itself (interrupted|closed|initiated)/i,
        'the abnormal-end clause must survive an orchestrator-initiated close — the exact reported case (#4217)'
      );
    });

    test('step 7 requires reconciliation before classifying an abnormal end as failure', () => {
      const content = readWorkflow();
      const from = content.indexOf('7. **Handle failures:**');
      assert.ok(from !== -1, 'execute-phase.md must contain the step-7 failure handler');
      const step7 = content.slice(from, content.indexOf('@~/.claude/gsd-core/references/execute-phase-quota-recovery.md', from));
      assert.match(
        step7,
        /reconcil[\s\S]{0,200}BEFORE classifying|BEFORE classifying[\s\S]{0,200}reconcil/i,
        'step 7 must route abnormal session ends through artifact reconciliation BEFORE classifying the failure (#4217 D4 gap)'
      );
    });

    test('fragment verdict: SUMMARY AND matching commits resolve complete without another terminal response', () => {
      const fragment = readFragment();
      assert.match(
        fragment,
        /SUMMARY[\s\S]{0,200}(AND|and)[\s\S]{0,200}matching[\s\S]{0,300}complete/i,
        'the fragment must spell out the complete verdict: SUMMARY present AND matching commits present => complete (#4217)'
      );
      assert.match(
        fragment,
        /(without requiring|no) another terminal|terminal child response/i,
        'the complete verdict must not require another terminal child response (#4217)'
      );
    });

    test('fragment verdict forbids re-dispatch on the reconciled-complete path', () => {
      const fragment = readFragment();
      assert.match(
        fragment,
        /do NOT re-?dispatch/i,
        'a reconciled-complete plan must not be re-dispatched — a second executor would redo committed work on top of itself (#4217)'
      );
    });
  });

  // ── Row 2: runtime-neutral fallback scope ────────────────────────────────
  describe('row 2 — the fallback is scoped to EVERY runtime, not Copilot', () => {
    test('step-4 fallback heading is runtime-neutral', () => {
      const region = waitStepRegion(readWorkflow());
      assert.match(
        region,
        /Completion reconciliation \(EVERY runtime/i,
        'the fallback heading must not scope to Copilot or to runtimes where Agent() may not return (#4217)'
      );
      assert.doesNotMatch(
        region,
        /Completion signal fallback \(Copilot and runtimes where Agent\(\) may not return\)/,
        'the Copilot-scoped heading was the scope gap that kept Codex out (#4217)'
      );
    });

    test('step 4 names the completion-reconciliation fragment by exact path', () => {
      const region = waitStepRegion(readWorkflow());
      assert.ok(
        region.includes('gsd-core/workflows/execute-phase/steps/completion-reconciliation.md'),
        'step 4 must direct the orchestrator to the reconciliation fragment by exact path (also proves response-language inheritance)'
      );
    });
  });

  // ── Rows 3-5: negative space — the reconciliation must NOT over-complete ──
  describe('rows 3-5 — evidence-less or partial-evidence ends are never auto-completed', () => {
    test('fragment: SUMMARY alone is not sufficient evidence', () => {
      const fragment = readFragment();
      assert.match(
        fragment,
        /BOTH probes or neither/i,
        'the reconciliation must take BOTH probes together — never one alone (#4217 negative space)'
      );
      assert.match(
        fragment,
        /SUMMARY without matching commits[\s\S]{0,160}commits without a SUMMARY[\s\S]{0,160}incomplete evidence/i,
        'SUMMARY-without-commits and commits-without-SUMMARY must each be named as incomplete evidence'
      );
    });

    test('fragment: commits without SUMMARY keep the wait-longer arm', () => {
      const fragment = readFragment();
      assert.match(
        fragment,
        /commits are still appearing, wait longer|wait longer/i,
        'commits-without-SUMMARY must keep the existing wait-longer arm (still working / closeout incomplete)'
      );
      assert.match(
        fragment,
        /If SUMMARY\.md does NOT exist/i,
        'the incomplete arm must remain: SUMMARY missing after a reasonable wait routes to activity check / failure handler'
      );
    });

    test('fragment: the abnormal-end clause never converts an evidence-less abnormal end into success', () => {
      const fragment = readFragment();
      assert.match(
        fragment,
        /not evidence of failure/i,
        'the clause must say an abnormally-ended child is not evidence of failure — and the converse holds: no evidence, no completion (#4217)'
      );
      assert.match(
        fragment,
        /route to the failure handler/i,
        'when reconciliation finds no completion evidence, the abnormal end still routes to the failure handler (stays failed)'
      );
    });
  });

  // ── Row 6: the Codex wait rule is bounded and linked ─────────────────────
  describe('row 6 — the Codex orchestrator wait rule is bound to the reconciliation', () => {
    test('every CODEX RUNTIME wait rule references the reconciliation/surveillance surface', () => {
      // #5118: the verify-dispatch wait rule moved, with the verifier dispatch,
      // into the shared step execute-phase includes
      // (execute-phase/steps/verify-phase-goal.md). The #4217 contract binds
      // every wait rule the orchestrator follows — read the host workflow plus
      // that step.
      const content = readWorkflow() + '\n' + fs.readFileSync(
        path.join(path.dirname(FRAGMENT_PATH), 'verify-phase-goal.md'), 'utf-8',
      );
      const blocks = [...content.matchAll(/ORCHESTRATOR RULE — CODEX RUNTIME([\s\S]{0,700}?)(?=\n\s*\n)/g)];
      assert.ok(blocks.length >= 2, 'both CODEX RUNTIME wait rules must exist (dispatch + verify dispatch)');
      for (const [, body] of blocks) {
        assert.match(
          body,
          /completion reconciliation|reconcil|spot-check|surveillance/i,
          'a CODEX RUNTIME wait rule must bind the wait to the step-4 reconciliation — an unbounded wait is the #4217 deadlock'
        );
      }
    });
  });

  // ── Row 7: runtime_compatibility names Codex ─────────────────────────────
  describe('row 7 — runtime_compatibility declares Codex covered', () => {
    test('runtime_compatibility names Codex and defers completion to artifact reconciliation', () => {
      const content = readWorkflow();
      const from = content.indexOf('<runtime_compatibility>');
      const to = content.indexOf('</runtime_compatibility>', from);
      assert.ok(from !== -1 && to !== -1, 'runtime_compatibility block must exist');
      const rtc = content.slice(from, to);
      assert.match(rtc, /\*\*Codex:/, 'runtime_compatibility must name Codex (#4217)');
      assert.match(
        rtc,
        /SUMMARY[\s\S]{0,160}(and|\+)[\s\S]{0,160}commits|spot-check/i,
        'the Codex entry must point completion decisions at the artifact reconciliation (SUMMARY + matching commits)'
      );
    });
  });

  // ── Rows 8-10: preserved-behavior guards ─────────────────────────────────
  describe('rows 8-10 — preserved behavior and seam boundaries', () => {
    test('host still carries the spot-check vocabulary (agent-frontmatter contract)', () => {
      const content = readWorkflow();
      assert.ok(content.includes('spot-check'), 'execute-phase must keep spot-check fallback vocabulary');
      assert.ok(
        content.includes('sequential inline execution'),
        'execute-phase must keep the Copilot sequential inline fallback wording'
      );
    });

    test('stall surveillance block is untouched (#4218 seam)', () => {
      const content = readWorkflow();
      const from = content.indexOf('**Configurable stall surveillance (#3212):**');
      assert.ok(from !== -1, 'the #3212 stall surveillance block must remain in step 4');
      const block = content.slice(from, content.indexOf('If the stalled executor', from));
      assert.match(block, /EXECUTOR_STALL_INTERVAL_MINUTES/, 'stall interval config unchanged');
      assert.match(block, /EXECUTOR_STALL_THRESHOLD_MINUTES/, 'stall threshold config unchanged');
    });

    test('host stays under the frozen ADR-857 Phase 6 ceiling (#1168)', () => {
      const { lfByteCount } = require('../scripts/workflow-size.cjs');
      const bytes = lfByteCount(WORKFLOW_PATH);
      // #6451: raised from 93600 to accommodate the --force-mvp-gate parse_args entry — same rationale as #1298/#3771.
      assert.ok(bytes < 93700, `execute-phase.md must stay below the frozen pre-phase-6 ceiling (93700); got ${bytes}`);
    });

    // #7879: the probe is one verb; what it computes (commit scope, dispatch bound, SUMMARY) is asserted on the
    // verb in tests/execute-run-probes.process.test.cjs.
    test('fragment asks the run for the completion of a plan (#4003, #5164)', () => {
      const fragment = readFragment();
      assert.match(fragment, /gsd_run check plan-completion --run \{run\} --plan /);
    });
  });

});

// #7474: the deletions a plan declared are written down before the dispatch, because the executor can
// edit its plan later. These cases run the two blocks of execute-phase.md, each in a shell of its own.
describe('#7474: the recorded deletion list is the one from before the dispatch', {
  skip: (process.platform === 'win32' && 'bash-fence harness runs on POSIX hosts') || skipUnless('bash', 'jq'),
}, () => {
  /** Run the block holding `marker` with a plan index that declares `deleted`. */
  function run(dir, marker, deleted) {
    const block = extractFencedBashBlockContaining(readFileNormalized(WORKFLOW_PATH), marker)
      .replaceAll('{phase_number}', '05').replace(/(?<!\$)\{plan_id\}/g, '05-02').replaceAll('{GSD_WS}', '')
      .replaceAll('{wave_plan_ids}', "'05-02'");
    const stub = [
      'gsd_run() { case "$2" in',
      '  phase-plan-index) printf \'%s\' "$PLANS" ;;',
      '  worktree.record-agent) while [ $# -gt 0 ]; do [ "$1" = --deletions ] && printf \'DELETIONS=%s\\n\' "$2"; shift; done ;;',
      'esac; }',
    ].join('\n');
    const env = isolatedEnv({ home: dir, override: {
      GSD_WS: '', // the assignment the blocks' guard asks for; no workstream here
      WAVE_WORKTREE_MANIFEST: path.join(dir, 'wave.json'),
      PLANS: JSON.stringify([{ id: '05-02', files_modified: [], files_deleted: deleted }]),
    } });
    const r = runHook('-c', [`${stub}\n${block}`], { interpreter: 'bash', cwd: dir, env, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    assert.equal(r.outcome, OUTCOME.EXITED, r.stderr);
    return r;
  }
  const DISPATCH = 'set -- {wave_plan_ids}';
  const RECORD = 'worktree.record-agent --manifest';

  function dispatched(t, deleted) {
    const dir = createTempDir('gsd-7474-deletions-');
    t.after(() => cleanup(dir));
    if (deleted) {
      const r = run(dir, DISPATCH, deleted);
      assert.equal(r.exitCode, 0, r.stderr);
    }
    return dir;
  }

  test('an unchanged list is recorded', (t) => {
    const r = run(dispatched(t, ['a.js', 'b.js']), RECORD, ['a.js', 'b.js']);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /^DELETIONS=a\.js b\.js$/m);
  });

  test('a list that shrank since the dispatch records what was declared then', (t) => {
    const r = run(dispatched(t, ['a.js', 'b.js']), RECORD, ['a.js']);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(r.stdout, /^DELETIONS=a\.js b\.js$/m);
  });

  test('a second recording does not overwrite the list of the first', (t) => {
    const dir = dispatched(t, ['a.js']);
    assert.equal(run(dir, DISPATCH, ['a.js', 'b.js']).exitCode, 0);
    const r = run(dir, RECORD, ['a.js', 'b.js']);
    assert.equal(r.exitCode, 1, r.stdout);
    assert.match(r.stderr, /FATAL: plan 05-02/);
  });

  test('a plan that is not in the index stops and leaves no list', (t) => {
    const dir = createTempDir('gsd-7474-deletions-');
    t.after(() => cleanup(dir));
    const block = extractFencedBashBlockContaining(readFileNormalized(WORKFLOW_PATH), DISPATCH)
      .replaceAll('{phase_number}', '05').replaceAll('{GSD_WS}', '').replaceAll('{wave_plan_ids}', "'05-09'");
    const env = isolatedEnv({ home: dir, override: { GSD_WS: '', WAVE_WORKTREE_MANIFEST: path.join(dir, 'wave.json') } });
    const r = runHook('-c', [`gsd_run() { echo '[]'; }\n${block}`], { interpreter: 'bash', cwd: dir, env, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    assert.equal(r.exitCode, 1, r.stdout);
    assert.ok(!fs.existsSync(path.join(dir, 'wave.json.05-09.deletions')));
  });

  for (const [name, before, after] of [
    ['a list that grew since the dispatch', ['a.js'], ['a.js', 'b.js']],
    ['a list that was never written', null, ['a.js']],
  ]) {
    test(`${name} stops with FATAL and records nothing`, (t) => {
      const r = run(dispatched(t, before), RECORD, after);
      assert.equal(r.exitCode, 1, r.stdout);
      assert.match(r.stderr, /FATAL: plan 05-02/);
      assert.doesNotMatch(r.stdout, /DELETIONS=/);
    });
  }

  // The orchestrator-worktree path has its own two blocks: the whole wave is recorded before the first
  // worktree, and the create block takes each plan's list from that record.
  const ISOLATION = path.join(path.dirname(WORKFLOW_PATH), 'execute-phase', 'steps', 'executor-isolation-dispatch.md');

  function isolation(dir, marker, plans, planId = '05-02') {
    const block = extractFencedBashBlockContaining(readFileNormalized(ISOLATION), marker)
      .replaceAll('{phase_number}', '05').replaceAll('{plan_number}', '02').replace(/(?<!\$)\{plan_id\}/g, planId)
      .replaceAll('{GSD_WS}', '').replaceAll('{wave_plan_ids}', "'05-01' '05-02'");
    const stub = [
      'gsd_run() { case "$2" in',
      '  phase-plan-index) printf \'%s\' "$PLANS" ;;',
      '  worktree.create) while [ $# -gt 0 ]; do [ "$1" = --deletions ] && printf \'%s\' "$2" > created-deletions; shift; done ;;',
      '  dispatch-isolation) printf \'{"isolation":"orchestrator-worktree","exec":{"command":"x","stdinFile":"p"}}\' ;;',
      'esac; }',
    ].join('\n');
    fs.mkdirSync(path.join(dir, '.claude', 'worktrees'), { recursive: true });
    const env = isolatedEnv({ home: dir, override: {
      GSD_WS: '', WAVE_WORKTREE_MANIFEST: path.join(dir, 'wave.json'), ORCH_ROOT: dir, EXPECTED_BASE: 'base', EXECUTOR_PROMPT: 'go',
      PLANS: JSON.stringify(plans),
    } });
    const r = runHook('-c', [`${stub}\n${block}`], { interpreter: 'bash', cwd: dir, env, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    assert.equal(r.outcome, OUTCOME.EXITED, r.stderr);
    return r;
  }
  const waveOf = (second) => [
    { id: '05-01', files_modified: [], files_deleted: [] },
    { id: '05-02', files_modified: [], files_deleted: second },
  ];
  const created = (dir) => (fs.existsSync(path.join(dir, 'created-deletions')) ? fs.readFileSync(path.join(dir, 'created-deletions'), 'utf8') : null);

  test('orchestrator-worktree: the wave is recorded, and a plan that grew stops before its worktree', (t) => {
    const dir = dispatched(t);
    const recorded = isolation(dir, DISPATCH, waveOf(['a.js']));
    assert.equal(recorded.exitCode, 0, recorded.stderr);
    for (const id of ['05-01', '05-02']) assert.ok(fs.existsSync(path.join(dir, `wave.json.${id}.deletions`)), id);
    const r = isolation(dir, 'worktree.create', waveOf(['a.js', 'b.js']));
    assert.equal(r.exitCode, 1, r.stdout);
    assert.match(r.stderr, /FATAL: plan 05-02/);
    assert.equal(created(dir), null);
  });

  test('orchestrator-worktree: the worktree gets the recorded list, not the list of the plan now', (t) => {
    const dir = dispatched(t);
    assert.equal(isolation(dir, DISPATCH, waveOf(['a.js', 'b.js'])).exitCode, 0);
    const r = isolation(dir, 'worktree.create', waveOf(['a.js']));
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(created(dir), 'a.js b.js');
  });

  test('orchestrator-worktree: a plan with no record gets no worktree', (t) => {
    const dir = dispatched(t);
    const r = isolation(dir, 'worktree.create', waveOf(['a.js']));
    assert.equal(r.exitCode, 1, r.stdout);
    assert.equal(created(dir), null);
  });
});

// #7474: a dead worker committed on the branch of its own worktree. These cases run the verdict
// block of the resume-first guard against a real repository and the real CLI.
describe('#7474: the verdict on a dead worker is read from its own worktree', {
  skip: (process.platform === 'win32' && 'bash-fence harness runs on POSIX hosts') || skipUnless('bash', 'jq', 'node'),
}, () => {
  const HOUR = 3600 * 1000;
  const ago = (hours) => new Date(Date.now() - hours * HOUR).toISOString().replace(/\.\d+Z$/, 'Z');
  const SUMMARY = '---\nstatus: complete\n---\n# Done\n';

  function bash(cwd, script, env) {
    const r = runHook('-c', [script], { interpreter: 'bash', cwd, env, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
    assert.equal(r.outcome, OUTCOME.EXITED, r.stderr);
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  }

  /**
   * A repository with one dead worker on record, then the block run in it.
   * `after` is bash run in the worktree after its commit; `summary: null` and `commit: false` leave them out.
   */
  function verdict(t, { startedAt = ago(1), committedAt, summary = SUMMARY, commit = true, after = '', agentId = 'agent-x', outside = false, recordUnit = true } = {}) {
    const root = createTempGitProject('gsd-7474-verdict-');
    t.after(() => cleanup(root));
    const phase = path.join(root, '.planning', 'phases', '05-x');
    fs.mkdirSync(phase, { recursive: true });
    fs.writeFileSync(path.join(phase, '05-02-PLAN.md'), '---\nphase: 05-x\nplan: 02\n---\n');
    const env = isolatedEnv({ home: root, override: { AGENT_ID: agentId, GSD_WS: '' } });
    bash(root, 'git add -A && git commit -qm "docs: plan" && git worktree add -q .claude/worktrees/agent-x -b worktree-agent-x', env);
    const worktree = path.join(root, '.claude', 'worktrees', 'agent-x');
    if (summary !== null) {
      fs.mkdirSync(path.join(worktree, '.planning', 'phases', '05-x'), { recursive: true });
      fs.writeFileSync(path.join(worktree, '.planning', 'phases', '05-x', '05-02-SUMMARY.md'), summary);
    }
    if (commit) {
      const date = committedAt ? `GIT_COMMITTER_DATE=${committedAt} GIT_AUTHOR_DATE=${committedAt} ` : '';
      bash(worktree, `${date}git commit -qm "feat(05-02): work" --allow-empty`, env);
    }
    if (after) bash(worktree, after, env);
    let recorded = worktree;
    if (outside) {
      recorded = path.join(root, 'elsewhere');
      bash(root, 'git worktree add -q elsewhere -b elsewhere', env);
    }
    const dead = runHook('-c', ['echo $$'], { interpreter: 'bash', timeoutMs: HOOK_FANOUT_TIMEOUT_MS }).stdout.trim();
    // The workflow records the `unit` that `run dispatch` prints; the block reads it back from the record.
    const run = runIn(root, '05');
    const unit = recordUnit ? ok(root, ['run', 'dispatch', '--run', run, '--plan', '05-02']).unit : undefined;
    fs.writeFileSync(`${worktree}.worker.json`, JSON.stringify({
      agentId: 'agent-x', pid: Number(dead), plan: '02', worktreePath: recorded,
      summaryPath: path.join(phase, '02-SUMMARY.md'), logFile: '', startedAt, state: 'running',
      exitCode: null, note: '', completedAt: null, unit,
    }));
    // The orchestrator fills the phase number and the padded plan number of an earlier session's worker, no unit.
    const block = extractFencedBashBlockContaining(
      readFileNormalized(path.join(path.dirname(FRAGMENT_PATH), 'executor-isolation-dispatch.md')), 'VERDICT="preserve"',
    ).replaceAll('{phase_number}', '05').replaceAll('{plan_padded}', '02').replaceAll('{run}', run);
    // In a session gsd_run is on PATH; here it is bound to this checkout's CLI.
    const out = bash(root, `gsd_run() { "${process.execPath}" "${TOOLS_PATH}" "$@"; }\n${block}`, env);
    return Object.fromEntries(out.split('\n').filter((l) => /^[A-Z_]+=/.test(l))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  }

  test('a SUMMARY and a commit on the worktree branch are merged', (t) => {
    const out = verdict(t);
    assert.equal(out.VERDICT, 'merge', JSON.stringify(out));
    assert.equal(out.EXPECTED_BRANCH, 'worktree-agent-x');
  });

  test('a record without a unit, as an older version wrote it, is read with the phase and plan numbers', (t) => {
    const out = verdict(t, { recordUnit: false });
    assert.equal(out.VERDICT, 'merge', JSON.stringify(out));
  });

  test('a commit made hours after the start and hours ago still counts', (t) => {
    const out = verdict(t, { startedAt: ago(4), committedAt: ago(2) });
    assert.equal(out.VERDICT, 'merge', JSON.stringify(out));
  });

  for (const [name, options] of [
    ['no SUMMARY', { summary: null }],
    ['no commit since the start', { commit: false }],
    ['a SUMMARY with status blocked', { summary: '---\nstatus: blocked\n---\n' }],
    ['a failed self-check', { summary: `${SUMMARY}\n## Self-Check: FAILED\n` }],
  ]) {
    test(`${name} preserves the worktree`, (t) => {
      const out = verdict(t, options);
      assert.equal(out.VERDICT, 'preserve', JSON.stringify(out));
    });
  }

  for (const [name, options] of [
    ['an id that no record carries', { agentId: 'agent-nope' }],
    ['a worktree that lost its .git entry', { after: 'rm .git' }],
    ['a worktree outside .claude/worktrees', { outside: true }],
    ['a branch name with a shell character', { after: "git branch -m 'a$b'" }],
  ]) {
    test(`${name} preserves, with no expected branch`, (t) => {
      const out = verdict(t, options);
      assert.equal(out.VERDICT, 'preserve', JSON.stringify(out));
      assert.equal(out.EXPECTED_BRANCH, '', JSON.stringify(out));
    });
  }

  test('a start time that is not an ISO time preserves, with no dispatch time', (t) => {
    const out = verdict(t, { startedAt: 'yesterday' });
    assert.equal(out.VERDICT, 'preserve', JSON.stringify(out));
    assert.equal(out.DISPATCH_TS, '');
  });
});
