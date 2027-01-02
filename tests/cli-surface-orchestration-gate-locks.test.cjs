'use strict';

/**
 * Behavior locks of the orchestration and gate families (#6089): quick-batch, claude-orchestration,
 * refactor, graphify and check. The fixture and the rule for which rows share a project are in
 * tests/helpers/router-locks.cjs; the locks of the other host routers are in
 * tests/cli-surface-host-router-locks.test.cjs.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runHook, runNode } = require('./helpers/process-seam.cjs');
const { TOOLS_PATH } = require('./helpers/gsd-tools-cli.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { cleanup } = require('./helpers.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { runMinimalInstall } = require('./helpers/install-shared.cjs');
const {
  CUSTOM_IDS, GAMMA, UNTOUCHED, lock, makeLockProject, ok, pick, read, run,
  setUpSuite, sharedProject, sharedUntouched, suite, tearDownSuite,
} = require('./helpers/router-locks.cjs');

// ─── the orchestration and gate families (#6089) ───────────────────────────
//
// Behavior locks for quick-batch, claude-orchestration, refactor, graphify and check, which move
// onto the flag-declaration seam in #6089 (ADR-4909 D1, P1c of #6051). Each case pins the result on
// the code as it stood BEFORE the migration. Rows name the behavior table of the phase design.

const PHASE_CONTEXT = `${GAMMA}/03-CONTEXT.md`;
const CONTEXT_FILES = {
  [PHASE_CONTEXT]: '# C\n\n<decisions>\n## Implementation Decisions\n\n- **D-01:** use a thing\n</decisions>\n',
};
const BATCH_FILES = { '.planning/tasks.md': '- first task\n- second task\n' };
const ORCH_FILES = {
  '.planning/config.json': JSON.stringify({ claude_orchestration: { enabled: true, workflow_backend: true } }),
  'waves.json': JSON.stringify({ waves: [{ id: 'w1', plans: [{ id: 'p1', brief: 'do', files_modified: ['a.js'] }] }] }),
};
const REFACTOR_FILES = {
  '.planning/config.json': JSON.stringify({ refactor: { trigger_enabled: true, complexity_threshold: 1, threshold: 1 } }),
  'src/big.js': 'function big(a){ if(a){ if(a>1){ for(;;){ if(a&&a||a){ break; } } } } return a?1:2; }\n',
};
const EVALUATED = [['refactor', 'evaluate', '--phase', '3', '--since', 'HEAD~1']];
const GRAPH_FILES = {
  '.planning/config.json': JSON.stringify({ graphify: { enabled: true } }),
  '.planning/graphs/graph.json': JSON.stringify({ nodes: [{ id: 'a', label: 'auth term', type: 'x' }], edges: [], links: [] }),
};
const HOLDS = JSON.stringify({ kind: 'command-exit-zero', command: 'true' });

const qb = (id, argv, expect, more) => lock(`quick-batch ${id}`, ['quick-batch', ...argv], expect, more);
const ck = (id, argv, expect, more) => lock(`check ${id}`, ['check', ...argv], expect, more);
const usageText = (message, more = {}) => ({ exit: 1, reason: 'usage', message, after: UNTOUCHED, ...more });

const CLEANUP = ['cleanup-entry', '--worktree-path', '/tmp/w', '--branch', 'b', '--expected-base', 'abc'];
const cleanupEntry = (files_modified) => ok({
  json: { agent_id: null, worktree_path: '/tmp/w', branch: 'b', expected_base: 'abc', files_modified },
});

suite('#6089 row 3: quick-batch verbs give their results', [
  qb('create', ['create', '--file', 'tasks.md', '--base-revision', 'abc', '--options', '{"a":1}'],
    ok({ after: { clean: false } }), { files: BATCH_FILES }),
  qb('create --options that is an array', ['create', '--file', 'tasks.md', '--options', '[1]'],
    usageText('--options must be a JSON object, got an array'), { files: BATCH_FILES }),
  qb('effective-concurrency', ['effective-concurrency', '--jobs', 'auto', '--task-count', '4', '--capacity', '8', '--isolation', 'harness-worktree', '--mutating'],
    ok({ json: { concurrency: 8 } })),
  qb('effective-concurrency without --mutating', ['effective-concurrency', '--jobs', '2', '--task-count', '4', '--capacity', '8', '--isolation', 'none'],
    ok({ json: { concurrency: 2 } })),
  qb('effective-concurrency --capacity empty reads 0 (row 18)', ['effective-concurrency', '--jobs', '2', '--task-count', '4', '--capacity', ''],
    ok({ json: { concurrency: 0 } })),
  qb('merge-eligible', ['merge-eligible', '--wave-order', '["a","b"]', '--ready', '["b","a"]'], ok({ json: { mergeable: ['a', 'b'] } })),
  qb('spawn-plan', ['spawn-plan', '--eligible', '["a","b","c"]', '--capacity', '3', '--in-flight', '1', '--refused', '["c"]'],
    ok({ json: { spawn: ['a', 'b'], pending: ['c'] } })),
  qb('filter-executed', ['filter-executed', '--eligible', '["a","b"]', '--executed', '["a"]'],
    ok({ json: { spawnEligible: ['b'], alreadyExecuted: ['a'] } })),
  qb('verification-routing', ['verification-routing', '--status', 'gaps_found'], ok({ json: { action: 'fail' } })),
  qb('merge-routing', ['merge-routing', '--kind', 'merge_failed', '--detail', 'conflict'],
    ok({ json: { action: 'fail', failureReason: 'merge_failed: conflict', preserveWorktree: true } })),
  qb('cleanup-entry with every flag', ['cleanup-entry', '--agent-id', 'a1', '--worktree-path', '/tmp/w', '--branch', 'b', '--expected-base', 'abc',
    '--allowed-bases', '["abc"]', '--plan-content', '---\nfiles_modified: [a]\n---\nbody'],
    ok({ json: { agent_id: 'a1', files_modified: ['a'], declared_deletions: [], allowed_bases: ['abc'] } })),
]);

suite('#6089 rows 4, 5, 8: a plan text is taken whatever it looks like', [
  qb('--plan-content starting ---', [...CLEANUP, '--plan-content', '---\nfiles_modified: [a]\n---\nbody'], cleanupEntry(['a'])),
  qb('--plan-content that is --', [...CLEANUP, '--plan-content', '--'], cleanupEntry([])),
  qb('--plan-content that is a flag name of the verb', [...CLEANUP, '--plan-content', '--branch'], cleanupEntry([])),
  qb('--plan-content with = in a flag form', [...CLEANUP, '--plan-content', '--phase=1'], cleanupEntry([])),
  qb('--plan-content with newlines', [...CLEANUP, '--plan-content', 'a\nb\n'], cleanupEntry([])),
  qb('--plan-content empty', [...CLEANUP, '--plan-content', ''], cleanupEntry([])),
  qb('--detail that is a flag name', ['merge-routing', '--kind', 'merge_failed', '--detail', '--kind'],
    ok({ json: { failureReason: 'merge_failed: --kind' } })),
]);

suite('#6089 rows 6, 16, 41: quick-batch keeps its own refusals', [
  qb('--plan-content last', [...CLEANUP, '--plan-content'], usageText('Usage: gsd-tools quick-batch cleanup-entry')),
  qb('create without --file', ['create'], usageText('Usage: gsd-tools quick-batch create')),
  qb('update without --batch', ['update'], usageText('Usage: gsd-tools quick-batch update')),
  qb('update without --updates', ['update', '--batch', 'x'], usageText('--updates requires a JSON value')),
  qb('update with a bare --updates', ['update', '--batch', 'x', '--updates'], usageText('--updates requires a JSON value')),
  qb('update with an empty --updates', ['update', '--batch', 'x', '--updates', ''], usageText('--updates is not valid JSON')),
  qb('update with a bare --head-revision', ['update', '--batch', 'x', '--head-revision'], usageText('Usage: gsd-tools quick-batch update')),
  qb('update with --head-revision before a flag', ['update', '--batch', 'x', '--head-revision', '--updates', '[]'], usageText('Usage: gsd-tools quick-batch update')),
  qb('update of a missing batch', ['update', '--batch', 'zz', '--updates', '[]'], usageText('no BATCH.json found for batch zz')),
  qb('resume without --batch', ['resume'], usageText('Usage: gsd-tools quick-batch resume')),
  qb('resume of a missing batch', ['resume', '--batch', 'zz', '--current-base-revision', 'abc'], usageText('no BATCH.json found for batch zz')),
  qb('complete with nothing', ['complete'], usageText('Usage: gsd-tools quick-batch complete')),
  qb('complete of a missing batch', ['complete', '--batch', 'zz', '--quick-id', 'q', '--description', 'd', '--date', '2026-01-01', '--commit', 'abc', '--directory', 'dd'],
    usageText('no BATCH.json found for batch zz')),
  qb('effective-concurrency with nothing', ['effective-concurrency'], usageText('Usage: gsd-tools quick-batch effective-concurrency')),
  qb('merge-eligible with nothing', ['merge-eligible'], usageText('--wave-order requires a JSON value')),
  qb('spawn-plan with nothing', ['spawn-plan'], usageText('--eligible requires a JSON value')),
  qb('filter-executed with nothing', ['filter-executed'], usageText('--eligible requires a JSON value')),
  qb('verification-routing with nothing', ['verification-routing'], usageText('Usage: gsd-tools quick-batch verification-routing')),
  qb('merge-routing with nothing', ['merge-routing'], usageText('Usage: gsd-tools quick-batch merge-routing')),
  qb('unknown subcommand', ['bogus'], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown quick-batch subcommand' }),
  qb('no subcommand', [], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown quick-batch subcommand' }),
]);

const parsed = (jobs, validate, research) => ({ jobs, validate, research, resume: null });
const parseArgs = (id, argv, result) => qb(`parse-args ${id}`, ['parse-args', ...argv], ok({ json: result }));

suite('#6089 rows 9, 10, 13, 14: quick-batch parse-args', [
  parseArgs('--text', ['--text', '--jobs 2 --validate'], parsed(2, true, false)),
  parseArgs('-- tokens', ['--', '--jobs', '4', '--research'], parsed(4, false, true)),
  parseArgs('nothing', [], parsed('auto', false, false)),
  parseArgs('--text empty', ['--text', ''], parsed('auto', false, false)),
  parseArgs('--text --', ['--text', '--'], parsed('auto', false, false)),
]);

describe('#6089 row 9: parse-args --stdin reads stdin, and wins over --text', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const [name, argv] of [['--stdin', ['--stdin']], ['--stdin --text', ['--stdin', '--text', '--jobs 9']]]) {
    test(name, () => {
      const root = sharedProject();
      const r = runNode([TOOLS_PATH, 'quick-batch', 'parse-args', ...argv], { cwd: root, input: '--jobs 3 --research', timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
      assert.equal(r.exitCode, 0, r.summary);
      assert.deepEqual(JSON.parse(r.stdout), parsed(3, false, true));
    });
  }

  sharedUntouched('#6089 row 9: parse-args --stdin reads stdin, and wins over --text');
});

describe('#6089 row 3: a batch goes through create, update, resume and complete', () => {
  before(setUpSuite);
  after(tearDownSuite);

  test('the four writing verbs', () => {
    const state = [
      '---', 'gsd_state_version: 1.0', 'milestone: v1.0', 'status: executing', '---', '# Project State', '',
      '### Quick Tasks Completed', '', '| # | Description | Date | Commit | Directory |', '|---|---|---|---|---|', '',
    ].join('\n');
    const root = makeLockProject({ ...BATCH_FILES, '.planning/STATE.md': state });
    try {
      const step = (argv) => {
        const r = run(root, ['quick-batch', ...argv]);
        assert.equal(r.exitCode, 0, `${argv[0]}: ${r.stderr}`);
        return JSON.parse(r.stdout);
      };
      const made = step(['create', '--file', 'tasks.md', '--base-revision', 'abc', '--options', '{"a":1}']);
      assert.deepEqual(pick(made.manifest, ['options', 'base_revision']), { options: { a: 1 }, base_revision: 'abc' });
      const batch = made.batchId;
      const [quickId] = made.manifest.items.map((i) => i.quick_id);
      const manifest = () => JSON.parse(read(root, `.planning/quick-batches/${batch}/BATCH.json`));
      step(['update', '--batch', batch, '--updates', JSON.stringify([{ quickId, dispatchedWorktree: 'w', dispatchedBranch: 'b', dispatchedBase: 'abc' }])]);
      assert.equal(manifest().items[0].dispatched_branch, 'b');
      step(['update', '--batch', batch, '--head-revision', 'def']);
      assert.equal(manifest().head_revision, 'def');
      step(['resume', '--batch', batch, '--current-base-revision', 'def']);
      step(['complete', '--batch', batch, '--quick-id', quickId, '--description', 'did it', '--date', '2026-01-01', '--commit', 'abc1234', '--directory', 'dd']);
      assert.equal(manifest().items[0].commit, 'abc1234');
    } finally {
      cleanup(root);
    }
  });
});

const co = (id, argv, expect, more) => lock(`claude-orchestration ${id}`, ['claude-orchestration', ...argv], expect, more);
const EMIT = ['emit-workflow', '--waves', 'waves.json', '--run-id', 'r1'];
const RESOLVE = ['resolve-wave-dispatch', '--waves', 'waves.json', '--run-id', 'r1', '--runtime', 'claude'];

suite('#6089 rows 3, 19, 20, 41: claude-orchestration', [
  co('detect-backend --no-nested-dispatch', ['detect-backend', '--runtime', 'claude', '--no-nested-dispatch'],
    ok({ json: { available: false, backend: 'inline', reason: 'workflow_tool_unavailable' } }), { files: ORCH_FILES }),
  co('detect-backend --agent-sdk-version is accepted and unused', ['detect-backend', '--runtime', 'claude', '--agent-sdk-version', '0.0.1'],
    ok({ json: { available: true, backend: 'workflow', reason: 'workflow_backend_active' } }), { files: ORCH_FILES }),
  co('emit-workflow with every flag', [...EMIT, '--phase-dir', GAMMA, '--budget', '500', '--executor-model', 'opus'],
    ok(), { files: ORCH_FILES }),
  co('resolve-wave-dispatch', [...RESOLVE, '--phase-dir', 'p', '--budget', '9', '--executor-model', 'opus'],
    ok({ json: { backend: 'workflow', reason: 'workflow_backend_active' } }), { files: ORCH_FILES }),
  co('emit-workflow without --waves', ['emit-workflow', '--run-id', 'r1'], { exit: 1, reason: 'unknown', message: 'emit-workflow requires --waves <path>' }),
  co('emit-workflow without --run-id', ['emit-workflow', '--waves', 'w'], { exit: 1, reason: 'unknown', message: 'emit-workflow requires --run-id <id>' }),
  co('resolve-wave-dispatch without --waves', ['resolve-wave-dispatch'], { exit: 1, reason: 'unknown', message: 'resolve-wave-dispatch requires --waves <path>' }),
  co('resolve-wave-dispatch without --run-id', ['resolve-wave-dispatch', '--waves', 'w'],
    { exit: 1, reason: 'unknown', message: 'resolve-wave-dispatch requires --run-id <id>' }),
  co('emit-workflow with a missing waves file', ['emit-workflow', '--waves', 'nope', '--run-id', 'r'],
    { exit: 1, reason: 'unknown', message: 'could not read/parse --waves file "nope"' }),
  co('no subcommand', [], { exit: 1, reason: 'usage', message: 'Usage: gsd-tools claude-orchestration' }),
  co('unknown subcommand', ['bogus'], { exit: 1, reason: 'sdk_unknown_command', message: 'Usage: gsd-tools claude-orchestration' }),
]);

const rf = (id, argv, expect, more = {}) => lock(`refactor ${id}`, ['refactor', ...argv], expect, { files: REFACTOR_FILES, ...more });
const REFACTOR_DOC = `${GAMMA}/03-REFACTOR.md`;
const TRIGGERED = ok({ json: { verdict: 'triggered', phase: '03' } });
const BELOW = ok({ json: { verdict: 'below_threshold', phase: '03' } });
const badPhase = (value) => ({ exit: 1, reason: 'refactor_invalid_phase', message: `Invalid --phase value: "${value}". Usage: gsd-tools refactor` });

suite('#6089 rows 3, 24, 25: refactor on', [
  rf('evaluate', ['evaluate', '--phase', '3', '--since', 'HEAD~1'], TRIGGERED),
  rf('evaluate with = forms', ['evaluate', '--phase=3', '--since=HEAD~1'], TRIGGERED),
  rf('evaluate without --since', ['evaluate', '--phase', '3'], TRIGGERED),
  rf('evaluate, the last --since wins (found)', ['evaluate', '--phase', '3', '--since', 'HEAD', '--since', 'HEAD~1'], TRIGGERED),
  rf('evaluate, the last --since wins (nothing)', ['evaluate', '--phase', '3', '--since', 'HEAD~1', '--since', 'HEAD'], BELOW),
  rf('status', ['status'], ok(), { pre: EVALUATED }),
  rf('status --phase', ['status', '--phase', '3'], ok({ json: { found: true, phase: '03' } }), { pre: EVALUATED }),
  rf('status --phase=', ['status', '--phase=3'], ok({ json: { found: true, phase: '03' } }), { pre: EVALUATED }),
  rf('accept', ['accept', '--phase', '3'], ok({ json: { status: 'accepted', phase: '03' } }), { pre: EVALUATED }),
  rf('decline, the last --reason wins', ['decline', '--phase', '3', '--reason', 'first-zz', '--reason', 'last-yy'],
    ok({ json: { status: 'declined' }, file: { [REFACTOR_DOC]: ['reason: "last-yy"'] } }), { pre: EVALUATED }),
  rf('decline with = forms', ['decline', '--phase=3', '--reason=ok'],
    ok({ json: { status: 'declined' }, file: { [REFACTOR_DOC]: ['reason: "ok"'] } }), { pre: EVALUATED }),
]);

suite('#6089 rows 22, 23, 41: refactor keeps its reason codes', [
  rf('evaluate without --phase', ['evaluate'], { exit: 1, reason: 'refactor_usage', message: 'Usage: gsd-tools refactor evaluate' }),
  rf('accept without --phase', ['accept'], { exit: 1, reason: 'refactor_usage', message: 'Usage: gsd-tools refactor accept' }),
  rf('evaluate with a bare --phase', ['evaluate', '--phase'], badPhase('')),
  rf('evaluate with --phase before a flag', ['evaluate', '--phase', '--since', 'x'], badPhase('')),
  rf('status with an empty --phase', ['status', '--phase', ''], badPhase('')),
  rf('evaluate with a bad --phase', ['evaluate', '--phase', 'abc'], badPhase('abc')),
  rf('evaluate with --phase twice', ['evaluate', '--phase', '3', '--phase', '4'], badPhase('4')),
  rf('evaluate with --phase= twice', ['evaluate', '--phase=3', '--phase=4'], badPhase('4')),
  rf('decline without --reason', ['decline', '--phase', '3'], { exit: 1, reason: 'refactor_decline_reason_empty', message: '--reason "<text>"' }),
  rf('decline with a blank --reason', ['decline', '--phase', '3', '--reason', '  '], { exit: 1, reason: 'refactor_decline_reason_empty', message: '--reason "<text>"' }),
  lock('refactor unknown subcommand', ['refactor', 'bogus'], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown refactor subcommand' }),
]);

const DISABLED = ok({ json: { disabled: true }, after: UNTOUCHED });
suite('#6089 row 21: refactor off answers disabled for any argv', [
  ['evaluate', '--phase', '3'], ['status'], ['accept', '--phase', '3'], ['decline', '--phase', '3', '--reason', 'r'],
  ['evaluate', '--zz'], ['status', 'word'], ['decline', '--zz', 'word'],
].map((argv) => lock(`refactor ${argv.join(' ')} (off)`, ['refactor', ...argv], DISABLED)));

const gf = (id, argv, expect, more = {}) => lock(`graphify ${id}`, ['graphify', ...argv], expect, { files: GRAPH_FILES, ...more });
const QUERY_USAGE = 'Usage: gsd-tools graphify query <term>';
const BUDGET_USAGE = 'Usage: gsd-tools graphify query <term> [--budget <N>]';

suite('#6089 rows 3, 26, 29, 41: graphify', [
  gf('query', ['query', 'term'], ok({ json: { term: 'term', total_nodes: 1 } })),
  gf('query --budget after the term', ['query', 'term', '--budget', '5'], ok({ json: { term: 'term', total_nodes: 1, budget_met: false } })),
  gf('query with a single-dash budget', ['query', 'term', '--budget', '-1'], ok({ json: { term: 'term' } })),
  gf('status', ['status'], ok({ json: { exists: true, node_count: 1 } })),
  gf('diff', ['diff'], ok({ json: { no_baseline: true } })),
  gf('build', ['build'], ok()),
  gf('build snapshot', ['build', 'snapshot'], ok({ json: { saved: true, node_count: 1 } })),
  lock('graphify unknown subcommand', ['graphify', 'bogus'], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown graphify subcommand' }),
]);

suite('#6089 row 28: graphify query without a term or a usable budget, on and off', [
  ...[['on', GRAPH_FILES], ['off', undefined]].flatMap(([state, files]) => [
    lock(`graphify query (${state})`, ['graphify', 'query'], usageText(QUERY_USAGE), { files }),
    lock(`graphify query t --budget (${state})`, ['graphify', 'query', 't', '--budget'], usageText(BUDGET_USAGE), { files }),
    lock(`graphify query t --budget x (${state})`, ['graphify', 'query', 't', '--budget', 'x'], usageText(BUDGET_USAGE), { files }),
  ]),
  lock('graphify query (off)', ['graphify', 'query', 't'], ok({ json: { disabled: true } })),
]);

const BLOCKS_NOTHING = { block: false };

suite('#6089 row 3: check verbs give their results', [
  ck('auto-mode', ['auto-mode'], ok({ json: { active: false, source: 'none' } })),
  ck('decision-coverage-plan', ['decision-coverage-plan', GAMMA, PHASE_CONTEXT], ok({ json: { passed: false, total: 1, covered: 0 } }), { files: CONTEXT_FILES }),
  ck('decision-coverage-verify', ['decision-coverage-verify', GAMMA, PHASE_CONTEXT], ok({ json: { skipped: false, total: 1, honored: 0 } }), { files: CONTEXT_FILES }),
  ck('decision-format', ['decision-format', PHASE_CONTEXT], ok({ json: { passed: true, reason: 'format ok' } }), { files: CONTEXT_FILES }),
  ck('evaluation-scope', ['evaluation-scope', '--phase', '3'], ok({ json: { status: 'degraded', reason: 'no-task-commit-rows' } })),
  ck('evaluation-scope with every flag', ['evaluation-scope', '--plan', '03-01', '--commits-only', '--include-body', '--include-files', '--all-branches',
    '--max-commits', '5', '--ref', 'HEAD', '--since', 'HEAD', '--pathspec', 'src', '--pathspec', 'a', '--committed-since', '2020-01-01'],
    ok({ json: { status: 'resolved', reason: 'no-matching-commits' } })),
  ck('evaluation-scope --quick', ['evaluation-scope', '--quick', 'abc', '--milestone-bound'], ok({ json: { status: 'resolved' } })),
  ck('predicate holds', ['predicate', '--predicate', HOLDS, '--phase-dir', GAMMA, '--phase-number', '3', '--phase-req-ids', ''],
    ok({ json: BLOCKS_NOTHING })),
  ck('predicate blocks', ['predicate', '--predicate', JSON.stringify({ kind: 'command-exit-zero', command: 'false' })], ok({ json: { block: true } })),
  ck('prohibition-enforcement --json', ['prohibition-enforcement', '--json', JSON.stringify({ prohibition: { id: 'p' } })], ok({ json: { status: 'unverified' } })),
  ck('prohibition-enforcement file', ['prohibition-enforcement', 'req.json'], ok({ json: { status: 'unverified' } }),
    { files: { 'req.json': JSON.stringify({ prohibition: { id: 'p' } }) } }),
  ck('tdd-red-evidence', ['tdd-red-evidence', 'rec.json'], ok({ json: { block: true, verdict: 'INVALID_RED' } }), { files: { 'rec.json': '{}' } }),
  ck('tdd-review-checkpoint', ['tdd-review-checkpoint', '3'], ok({ json: { passed: true, tddPlans: 0 } })),
  ck('ui-plan-gate', ['ui-plan-gate', '3'], ok({ json: BLOCKS_NOTHING })),
  ck('ui-safety-gate', ['ui-safety-gate', '3'], ok({ json: BLOCKS_NOTHING })),
  ck('verify-command-paths', ['verify-command-paths', '3'], ok({ json: { status: 'ok' } })),
  ck('verify-command-paths --dir', ['verify-command-paths', '--dir', GAMMA], ok({ json: { status: 'ok' } })),
  ck('verify-failure-directions', ['verify-failure-directions', '3'], ok({ json: { status: 'ok' } })),
  ck('gap-analysis-plan-post', ['gap-analysis-plan-post', GAMMA, 'R1'], ok({ json: { passed: true } })),
  ck('api-coverage-verify-pre', ['api-coverage-verify-pre', '3'], ok({ json: { passed: true } })),
  ck('verify-schema-drift', ['verify-schema-drift', '3'], ok({ json: { drift_detected: false } })),
  ck('verify-codebase-drift', ['verify-codebase-drift'], ok({ json: { skipped: true, reason: 'no-structure-md' } })),
  ck('verify-context-drift', ['verify-context-drift', '3'], ok({ json: { skipped: true, reason: 'no-context-md' } })),
]);

suite('#6089 rows 6, 41: check keeps its own refusals', [
  ck('ui-plan-gate with no phase', ['ui-plan-gate'], { exit: 1, reason: 'sdk_missing_arg', message: 'ui-plan-gate requires a phase argument' }),
  ck('ui-safety-gate with no phase', ['ui-safety-gate'], { exit: 1, reason: 'sdk_missing_arg', message: 'ui-safety-gate requires a phase argument' }),
  ck('tdd-review-checkpoint with no phase', ['tdd-review-checkpoint'], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a phase argument' }),
  ck('tdd-red-evidence with no path', ['tdd-red-evidence'], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a record path' }),
  ck('gap-analysis-plan-post with no dir', ['gap-analysis-plan-post'], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a phase-dir argument' }),
  ck('api-coverage-verify-pre with no phase', ['api-coverage-verify-pre'], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a phase argument' }),
  ck('predicate with nothing', ['predicate'], { exit: 1, reason: 'sdk_missing_arg', message: 'predicate requires --predicate <json>' }),
  ck('predicate with bad JSON', ['predicate', '--predicate', 'bad'], { exit: 1, reason: 'usage', message: 'predicate --predicate value must be valid JSON' }),
  ck('prohibition-enforcement with nothing', ['prohibition-enforcement'], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a JSON request' }),
  ck('verify-schema-drift with no phase', ['verify-schema-drift'], { exit: 1, reason: 'unknown', message: 'Usage: verify schema-drift <phase> [--skip]' }),
  ck('verify-context-drift with no phase', ['verify-context-drift'], { exit: 1, reason: 'unknown', message: 'Usage: verify context-drift <phase>' }),
  ck('decision-coverage-plan with nothing', ['decision-coverage-plan'], ok({ json: { reason: 'missing context path argument' } })),
  ck('decision-coverage-verify with nothing', ['decision-coverage-verify'], ok({ json: { reason: 'CONTEXT.md missing' } })),
  ck('decision-format with nothing', ['decision-format'], ok({ json: { reason: 'missing context path argument' } })),
  ck('verify-command-paths with nothing', ['verify-command-paths'], { exit: 69, text: undefined }),
  ck('verify-failure-directions with nothing', ['verify-failure-directions'], { exit: 69 }),
  ck('unknown subcommand', ['bogus'], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown check subcommand' }),
  lock('check with no subcommand', ['check'], { exit: 1, reason: 'sdk_unknown_command', message: 'Unknown check subcommand' }),
]);

const contextIs = (argv, reason) => ck(argv.join(' '), ['decision-coverage-plan', ...argv],
  ok({ json: reason ? { reason } : { total: 1 } }), { files: CONTEXT_FILES });
const formatOk = (argv) => ck(argv.join(' '), ['decision-format', ...argv], ok({ json: { passed: true } }), { files: CONTEXT_FILES });

suite('#6089 rows 35, 36: --context and predicate flags, where they stand and how often', [
  contextIs([GAMMA, '--context', PHASE_CONTEXT]),
  contextIs(['--context', PHASE_CONTEXT, GAMMA]),
  contextIs([GAMMA, '--context', 'nope', '--context', PHASE_CONTEXT]),
  contextIs([GAMMA, PHASE_CONTEXT, '--context']),
  contextIs([GAMMA, PHASE_CONTEXT, '--context', ''], 'missing context path argument'),
  formatOk(['--context', PHASE_CONTEXT]),
  formatOk(['nope', '--context', 'nope', '--context', PHASE_CONTEXT]),
  formatOk([PHASE_CONTEXT, '--context']),
  ck('predicate, the last --predicate wins', ['predicate', '--predicate', 'bad', '--predicate', HOLDS], ok({ json: BLOCKS_NOTHING })),
  ck('predicate ignores a bare --phase-number', ['predicate', '--predicate', HOLDS, '--phase-number'], ok({ json: BLOCKS_NOTHING })),
  ck('predicate keeps an empty --phase-dir', ['predicate', '--predicate', HOLDS, '--phase-dir', ''], ok({ json: BLOCKS_NOTHING })),
]);

suite('#6089 row 37: verify-command-paths --dir forms', [
  ['--dir', 'nope', '--dir', GAMMA],
  ['3', '--dir', ''],
  ['3', '--dir'],
].map((argv) => ck(`verify-command-paths ${argv.join(' ')}`, ['verify-command-paths', ...argv], ok({ json: { status: 'ok' } }))));

suite('#6089 row 38: evaluation-scope keeps its prefix and texts', [
  ck('evaluation-scope unknown flag', ['evaluation-scope', '--zz'], usageText('check evaluation-scope: unknown argument: --zz')),
  ck('evaluation-scope missing value', ['evaluation-scope', '--phase'], usageText('check evaluation-scope: --phase requires a value')),
  ck('evaluation-scope stray word', ['evaluation-scope', '--phase', '3', 'x'], usageText('check evaluation-scope: ')),
  ck('evaluation-scope, the first --phase wins', ['evaluation-scope', '--phase', '1', '--phase', '3'], ok({ json: { unit: { kind: 'phase', phase: '1' } } })),
  ck('evaluation-scope empty --phase', ['evaluation-scope', '--phase', ''], { exit: 69, json: { reason: 'phase-dir-not-found' } }),
]);

suite('#6089 row 40: the drift verbs verify forwards', [
  lock('verify schema-drift --skip', ['verify', 'schema-drift', '3', '--skip'], ok({ json: { block: false } })),
  lock('verify schema-drift --skip --json', ['verify', 'schema-drift', '3', '--skip', '--json'], ok({ json: { block: false } })),
  lock('verify codebase-drift', ['verify', 'codebase-drift'], ok({ json: { skipped: true } })),
  lock('verify context-drift', ['verify', 'context-drift', '3'], ok({ json: { skipped: true } })),
]);

describe('#6089 row 34: dotted and hyphenated gate names give one result', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const [dotted, hyphenated, argv] of [
    ['ui.plan-gate', 'ui-plan-gate', ['3']],
    ['tdd.review-checkpoint', 'tdd-review-checkpoint', ['3']],
    ['gap-analysis.plan-post', 'gap-analysis-plan-post', [GAMMA, 'R1']],
    ['api-coverage.verify-pre', 'api-coverage-verify-pre', ['3']],
    ['verify.schema-drift', 'verify-schema-drift', ['3']],
  ]) {
    test(dotted, () => {
      const root = sharedProject();
      const results = [['check', dotted], ['check', hyphenated], [`check.${hyphenated}`]].map((verb) => {
        const r = run(root, [...verb, ...argv]);
        assert.equal(r.exitCode, 0, `${verb.join(' ')}: ${r.stderr}`);
        return r.stdout;
      });
      assert.equal(results[1], results[0]);
      assert.equal(results[2], results[0]);
    });
  }

  sharedUntouched('#6089 row 34: dotted and hyphenated gate names give one result');
});

// Rows 14 (matrix), 32, 33: the generic dispatch `check ${hook.check.query} <words>` names no
// verb, so the verbs come from the capability registry's gate hooks and the words from each
// workflow line that dispatches one. A line reaches the gates of its loop point only.
const LOOP_GATES = Object.entries(require('../gsd-core/bin/lib/capability-registry.cjs').byLoopPoint)
  .flatMap(([point, hooks]) => [...JSON.stringify(hooks).matchAll(/"check":\{"query":"([^"]+)"/g)].map((m) => [m[1], point]));
const HOOK_GATES = [...new Set(LOOP_GATES.map(([gate]) => gate))].sort();

const DISPATCH_POINTS = {
  'plan-pre-dispatch.md': 'plan:pre',
  'plan-post-gates.md': 'plan:post',
  'pre-execute-gate-hooks.md': 'execute:wave:pre',
  'wave-post-gate-hooks.md': 'execute:wave:post',
  'verify-phase-goal.md': 'execute:post',
  'verify-work.md': 'verify:pre',
  'ship.md': 'ship:pre',
};

/** Every dispatch line: the workflow file and the variable names of its words. */
function dispatchLines() {
  const root = path.join(__dirname, '..', 'gsd-core', 'workflows');
  const lines = [];
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const text = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
    for (const [, words] of text.matchAll(/GATE_RESULT=\$\(gsd_run check "?\$\{hook(?:\.check\.|_check_)query\}"?((?: "\$\{\w+\}")+) --raw/g)) {
      lines.push({ file: entry.name, names: words.match(/\w+/g) });
    }
  }
  return lines;
}

const DISPATCH_VALUES = { PHASE_DIR: [GAMMA], PHASE_NUMBER: ['3'], PHASE_REQ_IDS: ['R1', ''] };
const GATE_RESULTS = {
  'api-coverage.verify-pre': { passed: true },
  'gap-analysis.plan-post': { passed: true },
  'tdd.review-checkpoint': { passed: true },
  'ui.plan-gate': { block: false },
  'ui.safety-gate': { block: false },
  'verify.codebase-drift': { skipped: true },
  'verify.context-drift': { skipped: true },
  'verify.schema-drift': { drift_detected: false },
};

describe('#6089 rows 32, 33: every registry gate takes the words of every dispatch line', () => {
  before(setUpSuite);
  after(tearDownSuite);

  test('the gates and the line shapes are known', () => {
    assert.deepEqual(HOOK_GATES, Object.keys(GATE_RESULTS).sort());
    assert.deepEqual(dispatchLines().map((l) => l.file).sort(), Object.keys(DISPATCH_POINTS).sort());
    for (const { names } of dispatchLines()) for (const name of names) assert.ok(name in DISPATCH_VALUES, name);
  });

  for (const gate of HOOK_GATES) {
    test(gate, () => {
      const root = sharedProject();
      const points = LOOP_GATES.filter(([g]) => g === gate).map(([, point]) => point);
      const reaching = dispatchLines().filter((l) => points.includes(DISPATCH_POINTS[l.file]));
      assert.equal(new Set(reaching.map((l) => DISPATCH_POINTS[l.file])).size, new Set(points).size, `${gate}: ${points}`);
      for (const { names } of reaching) {
        let forms = [[]];
        for (const name of names) forms = forms.flatMap((form) => DISPATCH_VALUES[name].map((value) => [...form, value]));
        for (const words of forms) {
          const r = run(root, ['check', gate, ...words, '--raw']);
          const context = `check ${gate} ${JSON.stringify(words)}: ${r.stderr}`;
          // context-drift does not resolve a phase DIRECTORY today: exit 69, "unresolvable".
          const unresolvable = gate === 'verify.context-drift' && words[0] === GAMMA;
          assert.equal(r.exitCode, unresolvable ? 69 : 0, context);
          if (!unresolvable) {
            assert.deepEqual(pick(JSON.parse(r.stdout), Object.keys(GATE_RESULTS[gate])), GATE_RESULTS[gate], context);
          }
          // Only gap-analysis reads the second word; every other gate answers as for one word.
          if (words.length > 1 && gate !== 'gap-analysis.plan-post') {
            const one = run(root, ['check', gate, words[0], '--raw']);
            assert.deepEqual([r.exitCode, r.stdout], [one.exitCode, one.stdout], context);
          }
        }
      }
    });
  }

  sharedUntouched('#6089 rows 32, 33: every registry gate takes the words of every dispatch line');
});

// Matrix row 2: one argv per shipped call the scan of tests/helpers/shipped-verb-calls.cjs finds
// for the five families, with fixture values, and the exit status it has today.
const SHIPPED_FILES = {
  ...REFACTOR_FILES,
  '.planning/config.json': JSON.stringify({
    refactor: { trigger_enabled: true, complexity_threshold: 1, threshold: 1 },
    graphify: { enabled: true },
    claude_orchestration: { enabled: true, workflow_backend: true },
  }),
  '.planning/graphs/graph.json': GRAPH_FILES['.planning/graphs/graph.json'],
  ...BATCH_FILES,
  ...CONTEXT_FILES,
  'waves.json': ORCH_FILES['waves.json'],
  'rec.json': '{}',
};
const EXCLUDES = [':(icase)*.test.*', ':(glob,icase)**/test_*.py'].flatMap((p) => ['--pathspec', p]);
const UNIT = ['check', 'evaluation-scope', '--plan', '03-01'];
const SHIPPED_GATES_AND_FAMILIES = [
  [0, 'check evaluation-scope --phase 3'],
  [1, 'check tdd-red-evidence', 'sdk_missing_arg', 'requires a record path'],
  [0, 'check tdd-red-evidence rec.json'],
  [69, 'check verify-command-paths'],
  [0, 'check verify-command-paths 3'],
  [0, `check verify-command-paths --dir ${GAMMA}`],
  [69, 'check verify-failure-directions'],
  [0, 'check verify-failure-directions 3'],
  [0, 'check decision-coverage-plan 3 3'],
  [0, `check decision-coverage-plan 3 --context ${PHASE_CONTEXT}`],
  [0, `check decision-coverage-plan --context ${PHASE_CONTEXT} 3`],
  [0, `check decision-coverage-verify 3 ${PHASE_CONTEXT}`],
  [0, `check decision-format ${PHASE_CONTEXT}`],
  [0, `check decision-format --context ${PHASE_CONTEXT}`],
  [1, 'check prohibition-enforcement 3', 'sdk_missing_arg', 'requires a JSON request'],
  [69, 'check ui-safety-gate 99'],
  [0, 'check ui-plan-gate 3'],
  [0, 'check auto-mode'],
  [1, 'check predicate', 'sdk_missing_arg', 'predicate requires --predicate <json>'],
  [0, ['check', 'predicate', '--predicate', HOLDS, '--phase-dir', GAMMA, '--phase-number', '03']],
  [0, ['check', 'predicate', '--predicate', HOLDS, '--phase-dir', GAMMA, '--phase-number', '3', '--phase-req-ids', 'R1']],
  [0, ['check', 'predicate', '--predicate', HOLDS, '--phase-dir', '--phase-number', '--phase-req-ids']],
  [1, 'check evaluation-scope', 'usage', 'exactly one of --phase <phase>'],
  [0, 'check evaluation-scope --phase 3 --since HEAD'],
  [1, 'check evaluation-scope --phase 3 --since', 'usage', '--since requires a value'],
  [0, 'check evaluation-scope --plan 03-01'],
  [0, 'check evaluation-scope --quick abc --include-files'],
  [0, `check evaluation-scope --phase-dir ${GAMMA}`],
  [0, [...UNIT, '--commits-only', '--milestone-bound', '--max-commits', '30']],
  [0, [...UNIT, '--commits-only', '--milestone-bound', '--max-commits', '1', ...EXCLUDES]],
  [0, [...UNIT, '--commits-only']],
  [0, [...UNIT, '--ref', 'HEAD', '--commits-only', '--committed-since', '1 hour ago']],
  [0, [...UNIT, '--all-branches', '--commits-only', '--committed-since', '2020-01-01']],
  [0, 'graphify status'],
  [0, 'graphify query auth'],
  [1, 'graphify query', 'usage', 'Usage: gsd-tools graphify query <term>'],
  [0, 'graphify query auth --budget 1500'],
  [0, 'graphify query auth --budget 2000'],
  [0, 'graphify diff'],
  [0, 'graphify build'],
  [0, 'graphify build snapshot'],
  [0, `claude-orchestration resolve-wave-dispatch --waves waves.json --run-id r --runtime claude --phase-dir ${GAMMA}`],
  [0, 'claude-orchestration detect-backend'],
  [0, `claude-orchestration emit-workflow --waves waves.json --run-id phase-01-foo --phase-dir ${GAMMA}`],
  [1, 'claude-orchestration emit-workflow', 'unknown', 'emit-workflow requires --waves <path>'],
  [1, 'claude-orchestration resolve-wave-dispatch', 'unknown', 'resolve-wave-dispatch requires --waves <path>'],
  [0, 'refactor evaluate --phase 3'],
  [0, 'refactor evaluate --phase 3 --since HEAD'],
  [1, 'refactor evaluate', 'refactor_usage', 'Usage: gsd-tools refactor evaluate'],
  [0, 'refactor status'],
  [0, 'refactor status --phase 3'],
  [0, 'refactor accept --phase 3'],
  [0, ['refactor', 'decline', '--phase', '3', '--reason', 'flat dispatch table, not a real hotspot']],
  [0, 'quick-batch parse-args --stdin'],
  [0, 'quick-batch create --file tasks.md --base-revision abc'],
  [1, 'quick-batch complete --batch x --quick-id q --description d --date 2026-01-01 --commit abc --directory dd', 'usage', 'no BATCH.json found for batch x'],
  [1, 'quick-batch update --batch x --head-revision abc', 'usage', 'no BATCH.json found for batch x'],
  [1, ['quick-batch', 'update', '--batch', 'x', '--updates', '[{"quickId":"x","dispatchedWorktree":null}]'], 'usage', 'no BATCH.json found for batch x'],
  [1, 'quick-batch resume --batch', 'usage', 'Usage: gsd-tools quick-batch resume'],
  [1, 'quick-batch resume --batch x', 'usage', 'no BATCH.json found for batch x'],
  [1, 'quick-batch resume --batch x --current-base-revision abc', 'usage', 'no BATCH.json found for batch x'],
  [0, ['quick-batch', 'merge-eligible', '--wave-order', '["a"]', '--ready', '["a"]']],
  [0, ['quick-batch', 'cleanup-entry', '--agent-id', 'agent-3', '--worktree-path', '/tmp/w', '--branch', 'b', '--expected-base', 'abc',
    '--allowed-bases', '["abc"]', '--plan-content', '---\nfiles_modified: [a]\n---\n']],
  [0, 'quick-batch merge-routing --kind merge_failed --detail conflict'],
  [0, 'quick-batch effective-concurrency --jobs auto --task-count 4 --capacity 8 --isolation harness-worktree'],
  [0, 'quick-batch effective-concurrency --jobs 2 --task-count 4 --capacity 8 --isolation harness-worktree --mutating'],
  [0, 'quick-batch verification-routing --status passed'],
  [0, ['quick-batch', 'filter-executed', '--eligible', '["a"]', '--executed', '[]']],
  [0, ['quick-batch', 'spawn-plan', '--eligible', '["a"]', '--capacity', '2', '--in-flight', '0']],
];
// `accept` and `decline` need a proposal to act on.
const needsProposal = (argv) => argv[0] === 'refactor' && ['accept', 'decline'].includes(argv[1]);

suite('#6089 row 3: shipped calls of the five families exit as before', SHIPPED_GATES_AND_FAMILIES.map(([exit, form, reason, message]) => {
  const argv = typeof form === 'string' ? form.split(' ') : form;
  return lock(argv.join(' '), argv, exit === 1 ? { exit, reason, message } : { exit }, { files: SHIPPED_FILES, pre: needsProposal(argv) ? EVALUATED : [] });
}));

// ─── #6089: the behavior the migration changes ─────────────────────────────
// These cases fail until the five families read their flags from the registry. An unknown flag and
// a word too many, verb by verb, are in tests/cli-surface-parity.test.cjs.

describe('#6089 rows 7, 11: a user text that names --stdin does not read stdin', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const [name, argv] of [['--text "--stdin"', ['--text', '--stdin']], ['-- --stdin', ['--', '--stdin']]]) {
    test(name, () => {
      const root = sharedProject();
      // stdin would parse to jobs 9: a result of "auto" shows it was not read.
      const r = runNode([TOOLS_PATH, 'quick-batch', 'parse-args', ...argv], { cwd: root, input: '--jobs 9', timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
      assert.equal(r.exitCode, 0, r.summary);
      assert.deepEqual(JSON.parse(r.stdout), parsed('auto', false, false));
    });
  }

  sharedUntouched('#6089 rows 7, 11: a user text that names --stdin does not read stdin');
});

suite('#6089 row 15: an ordinary value flag followed by a flag has no value', [
  qb('create --file --options', ['create', '--file', '--options', '{}'], usageText('Usage: gsd-tools quick-batch create')),
  qb('resume --batch --current-base-revision', ['resume', '--batch', '--current-base-revision', 'abc'],
    usageText('Usage: gsd-tools quick-batch resume')),
]);

suite('#6089 row 26: graphify query reads --budget on either side of the term', [
  gf('query --budget before the term', ['query', '--budget', '5', 'term'], ok({ json: { term: 'term', budget_met: false } })),
]);

suite('#6089 row 30: graphify build takes no word but "snapshot"', [
  gf('build snapshto', ['build', 'snapshto'], usageText('graphify build takes no word but "snapshot"')),
  gf('build with an empty word builds', ['build', ''], ok()),
]);

suite('#6089 row 37: verify-command-paths refuses --dir=', [
  ck('verify-command-paths --dir=x', ['verify-command-paths', `--dir=${GAMMA}`], usageText(`unknown flag "--dir=${GAMMA}"`)),
]);

suite('#6089 rows 38, 39: evaluation-scope words and a flag-shaped value', [
  ck('evaluation-scope stray word takes the seam\'s text', ['evaluation-scope', '--phase', '3', 'x'],
    usageText('check evaluation-scope: unexpected positional argument "x"')),
  ck('evaluation-scope --since before a flag', ['evaluation-scope', '--plan', '03-01', '--since', '--plan'],
    usageText('check evaluation-scope: --since requires a value')),
]);

// ─── #6089 after review ────────────────────────────────────────────────────

// `--json` was ignored by these verbs before they declared their flags, so it stays accepted.
suite('#6089 amendment 1: a trailing --json stays accepted', [
  qb('verification-routing --json', ['verification-routing', '--status', 'gaps_found', '--json'], ok({ json: { action: 'fail' } })),
  qb('parse-args --text --json is the text', ['parse-args', '--text', '--json'], ok()),
  co('detect-backend --json', ['detect-backend', '--runtime', 'claude', '--json'], ok(), { files: ORCH_FILES }),
  rf('status --json', ['status', '--json'], ok()),
  rf('evaluate --since HEAD~1 --json', ['evaluate', '--phase', '3', '--since', 'HEAD~1', '--json'], TRIGGERED),
  gf('query term --json', ['query', 'term', '--json'], ok({ json: { term: 'term' } })),
  ck('ui-plan-gate --json', ['ui-plan-gate', '3', '--json'], ok({ json: BLOCKS_NOTHING })),
  ck('ui.plan-gate --json', ['ui.plan-gate', '3', '--json'], ok({ json: BLOCKS_NOTHING })),
  lock('check.ui-plan-gate --json', ['check.ui-plan-gate', '3', '--json'], ok({ json: BLOCKS_NOTHING })),
  ck('gap-analysis-plan-post --json', ['gap-analysis-plan-post', GAMMA, '--json'], ok()),
  ck('evaluation-scope --json was refused and still is', ['evaluation-scope', '--phase', '3', '--json'],
    usageText('check evaluation-scope: unknown argument: --json')),
  qb('cleanup-entry --plan-content --json keeps the text', [...CLEANUP, '--plan-content', '--json'], cleanupEntry([])),
  qb('--detail --json keeps the text', ['merge-routing', '--kind', 'merge_failed', '--detail', '--json'],
    ok({ json: { failureReason: 'merge_failed: --json' } })),
  qb('a verbatim value that names a value flag opens no value slot', ['merge-routing', '--kind', 'merge_failed', '--detail', '--kind', '--json'],
    ok({ json: { failureReason: 'merge_failed: --kind' } })),
]);

describe('#6089 amendment 1: the words after -- are left alone', () => {
  const { withoutIgnoredFlags } = require('../gsd-core/bin/lib/cli-surface.cjs');
  test('--json after -- stays, before it goes', () => {
    assert.deepEqual(withoutIgnoredFlags(['quick-batch', 'parse-args', '--json', '--', '--json']),
      ['quick-batch', 'parse-args', '--', '--json']);
  });
  test('the value slot of a repeatable flag is left alone', () => {
    const argv = ['check', 'decision-coverage-plan', '3', '--context', '--json'];
    assert.deepEqual(withoutIgnoredFlags(argv), argv);
  });
});

// An optional value flag given without a value is refused; `''` (an unset variable) is read as before.
const missing = (flag) => usageText(`Missing value for --${flag}`);
const bareAndBeforeFlag = (make, id, argv, flag, next) => [
  make(`${id} --${flag} last`, [...argv, `--${flag}`], missing(flag)),
  make(`${id} --${flag} before a flag`, [...argv, `--${flag}`, ...next], missing(flag)),
];
const RESUME = ['resume', '--batch', 'zz'];
const COMPLETE = ['complete', '--batch', 'zz', '--quick-id', 'q', '--description', 'd', '--date', '2026-01-01', '--commit', 'abc'];
const CREATE = ['create', '--file', 'tasks.md'];
const SPAWN = ['spawn-plan', '--eligible', '["a"]', '--capacity', '2', '--in-flight', '0'];
const CONCURRENCY = ['effective-concurrency', '--jobs', '2', '--task-count', '4', '--capacity', '8'];

suite('#6089 row 15a: an optional quick-batch value flag without a value is refused', [
  ...bareAndBeforeFlag(qb, 'create', CREATE, 'base-revision', ['--options', '{}']),
  ...bareAndBeforeFlag(qb, 'create', CREATE, 'options', ['--base-revision', 'abc']),
  ...bareAndBeforeFlag(qb, 'resume', RESUME, 'current-base-revision', ['--batch', 'zz']),
  ...bareAndBeforeFlag(qb, 'complete', COMPLETE, 'directory', ['--batch', 'zz']),
  ...bareAndBeforeFlag(qb, 'spawn-plan', SPAWN, 'refused', ['--capacity', '2']),
  ...bareAndBeforeFlag(qb, 'cleanup-entry', [...CLEANUP, '--plan-content', 'p'], 'allowed-bases', ['--branch', 'b']),
  ...bareAndBeforeFlag(qb, 'cleanup-entry', [...CLEANUP, '--plan-content', 'p'], 'agent-id', ['--branch', 'b']),
  ...bareAndBeforeFlag(qb, 'effective-concurrency', CONCURRENCY, 'isolation', ['--mutating']),
  qb('merge-routing --detail last', ['merge-routing', '--kind', 'merged', '--detail'], missing('detail')),
  qb('parse-args --text last', ['parse-args', '--text'], missing('text')),
]);

suite('#6089 row 15a: an empty quick-batch value is read as before', [
  qb('create --base-revision empty', [...CREATE, '--base-revision', ''], ok({ after: { clean: false } }), { files: BATCH_FILES }),
  qb('create --options empty', [...CREATE, '--options', ''], usageText('--options is not valid JSON'), { files: BATCH_FILES }),
  qb('resume --current-base-revision empty', [...RESUME, '--current-base-revision', ''], usageText('no BATCH.json found for batch zz')),
  qb('complete --directory empty', [...COMPLETE, '--directory', ''], usageText('no BATCH.json found for batch zz')),
  qb('spawn-plan --refused empty', [...SPAWN, '--refused', ''], usageText('--refused is not valid JSON')),
  qb('cleanup-entry --allowed-bases empty', [...CLEANUP, '--plan-content', 'p', '--allowed-bases', ''], usageText('--allowed-bases is not valid JSON')),
  qb('cleanup-entry --agent-id empty', [...CLEANUP, '--plan-content', 'p', '--agent-id', ''], ok({ json: { agent_id: '' } })),
  qb('merge-routing --detail empty', ['merge-routing', '--kind', 'merged', '--detail', ''], ok()),
]);

const ORCH_OPTIONAL = [
  ['detect-backend', ['detect-backend'], ['runtime', 'agent-sdk-version']],
  ['emit-workflow', EMIT, ['phase-dir', 'budget', 'executor-model']],
  ['resolve-wave-dispatch', ['resolve-wave-dispatch', '--waves', 'waves.json', '--run-id', 'r1'],
    ['runtime', 'agent-sdk-version', 'phase-dir', 'budget', 'executor-model']],
];
const coFiles = (id, argv, expect) => co(id, argv, expect, { files: ORCH_FILES });

suite('#6089 row 15a: claude-orchestration optional value flags', ORCH_OPTIONAL.flatMap(([verb, argv, flags]) =>
  flags.flatMap((flag) => [
    ...bareAndBeforeFlag(coFiles, verb, argv, flag, [`--${flags.find((f) => f !== flag)}`, 'x']),
    coFiles(`${verb} --${flag} empty`, [...argv, `--${flag}`, ''], ok()),
  ])));

suite('#6089 row 15a: prohibition-enforcement --json and refactor evaluate --since', [
  ck('prohibition-enforcement --json last', ['prohibition-enforcement', '--json'], missing('json')),
  ck('prohibition-enforcement --json before a flag', ['prohibition-enforcement', '--json', '--json', '{}'], missing('json')),
  ck('prohibition-enforcement --json empty', ['prohibition-enforcement', '--json', ''], { exit: 1, reason: 'sdk_missing_arg', message: 'requires a JSON request' }),
  rf('evaluate --since last', ['evaluate', '--phase', '3', '--since'], { exit: 1, reason: 'refactor_usage', message: 'Missing value for --since' }),
  rf('evaluate --since before a flag', ['evaluate', '--since', '--phase', '3'], { exit: 1, reason: 'refactor_usage', message: 'Missing value for --since' }),
  rf('evaluate --since empty', ['evaluate', '--phase', '3', '--since', ''], TRIGGERED),
  rf('evaluate --since= empty', ['evaluate', '--phase', '3', '--since='], TRIGGERED),
]);

// The entry point takes every --raw before a bare `--`, so no verb declares it; the tail is passed on as written.
suite('#6089: --raw stays accepted by the five families, wherever it stands', [
  ...[
    [['quick-batch', 'verification-routing', '--status', 'passed'], { action: 'complete' }],
    [['claude-orchestration', 'detect-backend', '--runtime', 'claude'], { backend: 'workflow' }, ORCH_FILES],
    [['refactor', 'evaluate', '--phase', '3', '--since', 'HEAD~1'], TRIGGERED.json, REFACTOR_FILES],
    [['graphify', 'status'], { exists: true, node_count: 1 }, GRAPH_FILES],
    [['check', 'decision-format', PHASE_CONTEXT], { passed: true }, CONTEXT_FILES],
  ].flatMap(([argv, json, files]) => [
    ['after', [...argv, '--raw']],
    ['before', ['--raw', ...argv]],
    ['through query', ['query', ...argv, '--raw']],
    ['twice', [...argv, '--raw', '--raw']],
  ].map(([where, spelled]) => lock(`${argv[0]} --raw ${where}`, spelled, ok({ json }), { files }))),
  lock('roadmap analyze --raw twice', ['roadmap', 'analyze', '--raw', '--raw'],
    ok({ json: { milestones: [{ heading: 'Roadmap v1.0: Core', version: 'v1.0' }] } })),
  lock('--raw after -- reaches the wrapped command',
    ['run-with-timeout', '30', '--', process.execPath, '-e', 'process.stdout.write(process.argv.slice(1).join(" "))', '--', '--raw', '--raw'],
    ok({ text: '--raw --raw' })),
]);

// An unset shell variable must not lift the cap of one for a mutating round without isolation.
suite('#6089 amendment 3: --mutating with no isolation is capped at one', [
  qb('--isolation empty', [...CONCURRENCY, '--isolation', '', '--mutating'], ok({ json: { concurrency: 1 } })),
  qb('no --isolation', [...CONCURRENCY, '--mutating'], ok({ json: { concurrency: 1 } })),
  qb('no --isolation, not mutating', CONCURRENCY, ok({ json: { concurrency: 2 } })),
]);

describe('#6089 amendment 3: computeEffectiveConcurrency', () => {
  const { computeEffectiveConcurrency } = require('../gsd-core/bin/lib/quick-batch-dispatch.cjs');
  const input = { jobs: 'auto', taskCount: 4, capacity: 8, mutating: true };
  test('only a mode that isolates lifts the cap of one', () => {
    for (const isolation of ['', ' ', undefined, 'none', 'NONE', 'null', 'worktree', 'bogus']) {
      assert.equal(computeEffectiveConcurrency({ ...input, isolation }), 1, JSON.stringify(isolation));
    }
    for (const isolation of ['harness-worktree', 'orchestrator-worktree']) {
      assert.equal(computeEffectiveConcurrency({ ...input, isolation }), 8, isolation);
    }
  });
});

suite('#6089 amendment 1: --json before the word', [
  ck('verify-command-paths --json before the word', ['verify-command-paths', '--json', '3'], ok({ json: { status: 'ok' } })),
]);

describe('#6089: a gate refuses --__proto__ like any other unknown flag', () => {
  const { readGateArgs } = require('../gsd-core/bin/lib/gate-args.cjs');
  test('readGateArgs', () => {
    const read = readGateArgs('ui-plan-gate', ['3', '--__proto__', 'x']);
    assert.match(read.failure.message, /unknown flag "--__proto__"/);
  });
});

describe('#6089 amendment 4: the graphify command reads the term as data', () => {
  before(setUpSuite);
  after(tearDownSuite);

  test('a term with $(…) reaches gsd-tools as typed and runs nothing', { skip: process.platform === 'win32' }, () => {
    const command = fs.readFileSync(path.join(__dirname, '..', 'commands', 'gsd', 'graphify.md'), 'utf8');
    const lines = splitLines(command.split('### Step 2a -- Query')[1]);
    const block = lines.slice(lines.indexOf('```bash') + 1);
    const script = block.slice(0, block.indexOf('```')).join('\n');
    const root = makeLockProject();
    try {
      const term = 'a "b" $(touch pwned) `touch pwned`';
      const r = runHook('-c', [`gsd_run() { printf '%s\\n' "$@"; }\n${script.replace('<term>', () => term)}`], { interpreter: 'bash', cwd: root, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
      assert.equal(r.exitCode, 0, r.summary);
      assert.deepEqual(r.stdout.split('\n').slice(0, 3), ['graphify', 'query', term]);
      assert.equal(fs.existsSync(path.join(root, 'pwned')), false);
    } finally {
      cleanup(root);
    }
  });

  /** The Step 2a block of the graphify file an install writes, whose heredoc marker carries a nonce. */
  function installedQueryBlock(configDir) {
    for (const entry of fs.readdirSync(configDir, { recursive: true })) {
      const file = path.join(configDir, String(entry));
      // The corpus under gsd-core/commands stays canonical; only what a runtime loads is stamped.
      if (!file.endsWith('.md') || String(entry).startsWith('gsd-core')) continue;
      // Other installed files use the same end word, so the file is selected by its name.
      if (!String(entry).includes('graphify')) continue;
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes("<<'GSD_TERM_END")) continue;
      const lines = splitLines(text.split('### Step 2a -- Query')[1]);
      const block = lines.slice(lines.indexOf('```bash') + 1);
      return block.slice(0, block.indexOf('```')).join('\n');
    }
    return assert.fail('the install wrote no graphify query block');
  }

  test('in an installed copy a term line that is the marker stays data', { skip: process.platform === 'win32' }, () => {
    const { root, configDir } = runMinimalInstall({ runtime: 'claude', scope: 'global' });
    try {
      const block = installedQueryBlock(configDir);
      const term = 'foo\nGSD_TERM_END\ntouch pwned';
      const script = `gsd_run() { printf '%s\\n' "$@"; }\n${block.replace('<term>', () => term)}`;
      const shells = ['bash', 'zsh'].filter((sh) => sh === 'bash' || runHook('-c', ['true'], { interpreter: sh }).exitCode === 0);
      for (const shell of shells) {
        const r = runHook('-c', [script], { interpreter: shell, cwd: root, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
        assert.equal(r.exitCode, 0, `${shell}: ${r.summary}`);
        assert.equal(fs.existsSync(path.join(root, 'pwned')), false, `${shell}: a term line ran`);
        assert.deepEqual(r.stdout.split('\n').slice(0, 5), ['graphify', 'query', ...term.split('\n')], shell);
      }
    } finally {
      cleanup(root);
    }
  });
});

// ─── #6089 amendment 8: what a repeated flag does ──────────────────────────

/** The repeatable flags that are collected as a list: every value is used, so they carry neither key. */
const COLLECTED_LISTS = [
  'capability.install shared-file', 'capability.set gate', 'capability.update shared-file',
  'check.evaluation-scope pathspec', 'prompt-budget plan-file', 'run.resume-command with', 'run.resume-command without',
  'verification.fingerprint files',
];

const envIs = (test) => JSON.stringify({ kind: 'command-exit-zero', command: test });
const EMPTY_INDEX = '{"phase":"3","plans":[]}';
const withFlag = (argv, flag, ...values) => [...argv, ...values.flatMap((v) => [`--${flag}`, v])];
const row = (verb, flag, argv, a, b, more = {}) => ({ verb, flag, argv, a, b, ...more });
const contextRow = (verb, argv) => row(`check.${verb}`, 'context', ['check', verb, ...argv], 'nope', PHASE_CONTEXT, { files: CONTEXT_FILES });
const predicateRow = (flag, command, a, b) => row('check.predicate', flag, ['check', 'predicate', '--predicate', envIs(command)], a, b, { posix: true });
const reasonLine = (root) => /^\s*reason: .*$/m.exec(read(root, REFACTOR_DOC))?.[0];

const TASK_PLAN = `${GAMMA}/03-09-PLAN.md`;
const TASK_FILES = { [TASK_PLAN]: '# P\n\n<task id="t1">\n<name>one</name>\n</task>\n' };
// #6090: `windows append` with every flag but the one the row repeats.
const APPEND = { kind: 'stub', phase: '3', description: 'd' };
const appendRow = (flag, a, b) => row('windows.append', flag, ['windows', 'append',
  ...Object.entries(APPEND).filter(([name]) => name !== flag).flatMap(([name, v]) => [`--${name}`, v])], a, b);

// #7879: the code review report of a phase folder that holds one review.
const REVIEW_FILES = { [`${GAMMA}/03-REVIEW.md`]: '---\nstatus: issues_found\nfindings:\n  critical: 1\n  total: 1\n---\n\n### CR-01: a thing\n' };

const LAST_WINS = [
  row('review.disposition', 'phase-dir', ['review', 'disposition', '--phase-number', '3'], 'nope', GAMMA, { files: REVIEW_FILES }),
  row('review.disposition', 'phase-number', ['review', 'disposition', '--phase-dir', GAMMA], '4', '3', { files: REVIEW_FILES }),
  row('review.disposition', 'phase', ['review', 'disposition', '--phase-number', '3', '--phase-dir', GAMMA], 'AA-01', 'BB-02', { files: REVIEW_FILES }),
  row('task.resolve-content', 'plan', ['task', 'resolve-content', '--task-id', 't1'], 'nope.md', TASK_PLAN, { files: TASK_FILES }),
  row('task.resolve-content', 'task-id', ['task', 'resolve-content', '--plan', TASK_PLAN], 'zz', 't1', { files: TASK_FILES }),
  appendRow('kind', 'stub', 'todo'),
  appendRow('phase', '3', '4'),
  appendRow('description', 'first-zz', 'last-yy'),
  appendRow('file', 'a.js', 'b.js'),
  appendRow('line', '1', '2'),
  row('restore-custom-files', 'config-dir', ['restore-custom-files'], 'nope', 'cfg', { files: { 'cfg/keep.txt': 'x\n' } }),
  row('phase.add', 'id', ['phase', 'add', 'new', 'thing'], 'AA-01', 'BB-02', { files: CUSTOM_IDS }),
  row('verification.all-summarized', 'plan-index', ['verification', 'all-summarized', GAMMA], 'bad', EMPTY_INDEX),
  row('verification.all-summarized', 'phase-marked', ['verification', 'all-summarized', GAMMA, '--plan-index', EMPTY_INDEX], 'true', 'false'),
  row('refactor.evaluate', 'since', ['refactor', 'evaluate', '--phase', '3'], 'HEAD', 'HEAD~1', { files: REFACTOR_FILES }),
  row('refactor.decline', 'reason', ['refactor', 'decline', '--phase', '3'], 'first-zz', 'last-yy', { files: REFACTOR_FILES, pre: EVALUATED, see: reasonLine }),
  contextRow('decision-coverage-plan', [GAMMA]),
  contextRow('decision-format', []),
  row('check.predicate', 'predicate', ['check', 'predicate'], 'bad', HOLDS),
  predicateRow('phase-number', 'test "$GSD_GATE_PHASE_NUMBER" = 2', '1', '2'),
  predicateRow('phase-req-ids', 'test "$GSD_GATE_PHASE_REQ_IDS" = B', 'A', 'B'),
  predicateRow('phase-dir', 'test "${GSD_GATE_PHASE_DIR##*/}" = 03-gamma', '.planning/phases/01-alpha', GAMMA),
  row('check.verify-command-paths', 'dir', ['check', 'verify-command-paths', '3'], 'nope', GAMMA),
];

const REFUSED_IF_REPEATED = [
  ...['execute-phase', 'plan-phase', 'verify-work', 'phase-op', 'code-review', 'review', 'discuss-phase-assumptions']
    .map((sub) => row(`init.${sub}`, 'phase', ['init', sub], '1', '3')),
  row('init.todos', 'phase', ['init', 'todos'], 'ui', 'api'),
  row('phase.complete', 'phase', ['phase', 'complete'], '1', '3'),
  row('phase.list-plans', 'phase', ['phase', 'list-plans'], '1', '3'),
  row('state.prune', 'keep-recent', ['state', 'prune', '--dry-run'], '1', '2'),
  ...['evaluate', 'status', 'accept', 'decline']
    .map((sub) => row(`refactor.${sub}`, 'phase', ['refactor', sub], '3', '4', { files: REFACTOR_FILES })),
];

const REPEAT_REFUSAL = /given more than once|two different|Invalid --phase value/;

/** Run one row in a fresh project with these values of the flag, and return what can be told apart. */
function repeated(c, ...values) {
  const root = makeLockProject(c.files);
  try {
    for (const step of c.pre ?? []) assert.equal(run(root, step).exitCode, 0, `${c.verb}: setup`);
    const r = run(root, withFlag(c.argv, c.flag, ...values));
    // Stdout is JSON, where the backslashes of a Windows path are doubled; some verbs print it with slashes.
    const spellings = [JSON.stringify(root).slice(1, -1), root, root.split(path.sep).join('/')];
    const stable = (text) => spellings.reduce((out, spelled) => out.split(spelled).join('<root>'), String(text))
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z?/g, '<time>');
    const seen = c.see ? c.see(root) : { out: stable(r.stdout), message: stable(r.body?.message) };
    return { exit: r.exitCode, message: String(r.body?.message), seen: { exit: r.exitCode, seen } };
  } finally {
    cleanup(root);
  }
}

describe('#6089 amendment 8: every repeatable flag says what a repeat does, and does it', () => {
  const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');
  before(setUpSuite);
  after(tearDownSuite);

  const listed = (key) => Object.entries(CLI_SURFACE).flatMap(([verb, spec]) => (spec[key] ?? []).map((flag) => `${verb} ${flag}`)).sort();
  const named = (rows) => rows.map((c) => `${c.verb} ${c.flag}`).sort();

  test('the two lists are disjoint, repeatable, and with the collected lists cover every repeatable flag', () => {
    const lastWins = listed('lastWinsFlags');
    const refused = listed('refusedIfRepeatedFlags');
    assert.deepEqual(lastWins.filter((k) => refused.includes(k)), []);
    assert.deepEqual([...lastWins, ...refused, ...COLLECTED_LISTS].sort(), listed('repeatableFlags'));
  });

  test('every listed flag has a behavior row below', () => {
    assert.deepEqual(named(LAST_WINS), listed('lastWinsFlags'));
    assert.deepEqual(named(REFUSED_IF_REPEATED), listed('refusedIfRepeatedFlags'));
  });

  for (const c of LAST_WINS) {
    test(`${c.verb} --${c.flag}: the last value wins`, { skip: c.posix && process.platform === 'win32' }, () => {
      const both = repeated(c, c.a, c.b).seen;
      assert.deepEqual(both, repeated(c, c.b).seen);
      assert.notDeepEqual(both, repeated(c, c.a).seen, 'the two values must give different results');
    });
  }

  for (const c of REFUSED_IF_REPEATED) {
    test(`${c.verb} --${c.flag}: a second value is refused`, () => {
      const both = repeated(c, c.a, c.b);
      assert.notEqual(both.exit, 0, both.message);
      assert.match(both.message, REPEAT_REFUSAL);
      assert.doesNotMatch(repeated(c, c.a).message, REPEAT_REFUSAL);
    });
  }
});

// ─── #6089 amendment 9: a refused create stops quick-batch ─────────────────

describe('#6089 amendment 9: batch-init reads the exit code of create', () => {
  before(setUpSuite);
  after(tearDownSuite);

  const step = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick-batch', 'steps', 'batch-init.md'), 'utf8');
  const fences = [];
  let open = null;
  for (const line of splitLines(step)) {
    if (open === null && line === '```bash') open = [];
    else if (open !== null && line === '```') {
      fences.push(open.join('\n'));
      open = null;
    } else if (open !== null) open.push(line);
  }
  // One block calls `create`, for a list file the step wrote and for one named with --file; the next reads the result.
  const creates = fences.filter((fence) => fence.includes('quick-batch create '));
  assert.equal(creates.length, 1, 'one block creates the batch');
  const readResult = fences[fences.indexOf(creates[0]) + 1];

  for (const [name, create] of [['--file', creates[0].replace('\n$ARGUMENTS\n', '\n--file tasks.md\n')], ['inline', creates[0]]]) {
    for (const code of [0, 1]) {
      test(`the ${name} block leaves QB_CREATE_RC=${code} when create exits ${code}`, { skip: process.platform === 'win32' }, () => {
        const root = makeLockProject();
        try {
          const script = [
            `gsd_run() { echo '{}'; return ${code}; }`,
            'quick_dir="$PWD/.planning/quick"',
            "TASK_FILE=tasks.md",
            "GSD_WS=''", // the assignment the blocks' guard asks for; no workstream here
            "INLINE_TASK_LIST='- a'",
            create,
            readResult,
            'echo "rc=$QB_CREATE_RC"',
          ].join('\n');
          const r = runHook('-c', [script], { interpreter: 'bash', cwd: root, timeoutMs: HOOK_FANOUT_TIMEOUT_MS });
          assert.equal(r.exitCode, 0, r.summary);
          assert.equal(r.stdout.trim().split('\n').pop(), `rc=${code}`);
        } finally {
          cleanup(root);
        }
      });
    }
  }
});
