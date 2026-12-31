'use strict';

/**
 * Behavior locks of the last verbs to move onto the flag-declaration seam (#6090): the single-word
 * commands, the profile and capability routers, and the worktree, windows, intel, eval, agent, task,
 * requirements, git, planning and gap-analysis families. The fixture and the rule for which rows
 * share a project are in tests/helpers/router-locks.cjs.
 *
 * Each row pins the result on the code as it stood BEFORE the migration (ADR-4909 D1, P1d of #6051),
 * except a row under a `#6090:` comment: it pins behavior that #6090 changed (the two `from-gsd2 --path`
 * rows, `skill-manifest --skills-dir bare`, `extract-messages with a flag for the project` and
 * `is-behavior-adding --task-content`).
 * A call that needs the network or a remote source is pinned only up to its first refusal.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { runTools } = require('./helpers/gsd-tools-cli.cjs');
const { cleanup } = require('./helpers.cjs');
const {
  PLAN, UNTOUCHED, fail, lock, makeLockProject, ok, run,
  setUpSuite, sharedProject, sharedUntouched, suite, tearDownSuite,
} = require('./helpers/router-locks.cjs');

const GAMMA_DIR = '.planning/phases/03-gamma';
const usage = (message, more = {}) => fail(message, { reason: 'usage', ...more });
const unknownSub = (message) => fail(message, { reason: 'sdk_unknown_command' });
/** The worktree verbs exit 2 on a usage error. */
const wtUsage = (message) => ({ exit: 2, reason: 'usage', message, after: UNTOUCHED });
const windowsFail = (reason, message) => fail(message, { reason });
const writes = { writes: true };

const PROFILE_ANALYSIS = {
  'a.json': JSON.stringify({
    profile_version: '1.0', analyzed_at: '2026-01-01T00:00:00Z', data_source: 'questionnaire',
    projects_analyzed: [], messages_analyzed: 0, message_threshold: 'low', sensitive_excluded: [], dimensions: {},
  }),
};
const SESSION = '11111111-1111-1111-1111-111111111111';
const SESSIONS = {
  [`sess/proj1/${SESSION}.jsonl`]: `${JSON.stringify({
    type: 'user', userType: 'external', message: { role: 'user', content: 'please fix the bug in the parser now' },
    timestamp: '2026-01-01T00:00:00Z', cwd: '/x', sessionId: SESSION,
  })}\n`,
};
const INTEL = { '.planning/config.json': '{"intel":{"enabled":true}}\n' };
const GSD2 = { 'sub/.gsd/PROJECT.md': '# P\n' };
const MANIFEST = { 'm.json': '{"orchestrator_root":".","worktrees":[]}\n' };
const ANSWERS = 'a,a,a,a,a,a,a,a';

// ─── single-word commands ──────────────────────────────────────────────────

suite('#6090 locks: single-word commands', [
  lock('docs-init', ['docs-init'], ok({ json: { commit_docs: true, existing_docs: [] } })),
  lock('estimate-calibrate', ['estimate-calibrate'], ok({ json: { sample_count: 0, written: true } }), writes),
  lock('estimate-calibration', ['estimate-calibration'], ok({ json: { sample_count: 0, confidence: 'low' } })),
  lock('estimate-check', ['estimate-check', '--tokens', '5000'], ok({ json: { raw_tokens: 5000, pre_calibrated: false } })),
  lock('estimate-check --calibrated, --tokens twice: the first', ['estimate-check', '--tokens', '5000', '--tokens', '7', '--calibrated'],
    ok({ json: { raw_tokens: 5000, pre_calibrated: true } })),
  lock('estimate-check without --tokens', ['estimate-check'], usage('Usage: estimate-check --tokens <positive integer> [--calibrated]')),
  lock('estimate-check --tokens empty', ['estimate-check', '--tokens', ''], usage('Invalid --tokens ""')),
  lock('estimate-check --tokens not a number', ['estimate-check', '--tokens', 'x'], usage('Invalid --tokens "x"')),
  lock('from-gsd2 without a .gsd directory', ['from-gsd2'], ok({ json: { success: false } })),
  lock('from-gsd2 --path, --dry-run', ['from-gsd2', '--path', 'sub', '--dry-run'], ok({ json: { success: true, dryRun: true } }), { files: GSD2 }),
  // #6090: --path without a directory is refused; it read the project root.
  lock('from-gsd2 --path bare', ['from-gsd2', '--path'], usage('Missing value for --path')),
  lock('from-gsd2 --path empty', ['from-gsd2', '--path', '', '--force'], usage('Missing value for --path')),
  lock('gap-analysis --phase-dir', ['gap-analysis', '--phase-dir', GAMMA_DIR], ok({ json: { rows: [] } })),
  lock('gap-analysis --phase-req-ids', ['gap-analysis', '--phase-dir', GAMMA_DIR, '--phase-req-ids', 'REQ-01'],
    ok({ json: { rows: [{ source: 'REQUIREMENTS.md', item: 'REQ-01', status: 'Missing from REQUIREMENTS.md' }] } })),
  lock('gap-analysis --phase-req-ids bare', ['gap-analysis', '--phase-dir', GAMMA_DIR, '--phase-req-ids'], ok({ json: { rows: [] } })),
  lock('gap-analysis without --phase-dir', ['gap-analysis'], fail('Usage: gap-analysis --phase-dir <path-to-phase-directory>', { reason: 'unknown' })),
  lock('gap-analysis --phase-dir empty', ['gap-analysis', '--phase-dir', ''], fail('Usage: gap-analysis', { reason: 'unknown' })),
  lock('generate-slug', ['generate-slug', 'My Feature'], ok({ json: { slug: 'my-feature' } })),
  lock('generate-slug of text that starts with --', ['generate-slug', '--foo bar'], ok({ json: { slug: 'foo-bar' } })),
  lock('generate-slug without a text', ['generate-slug'], fail('text required for slug generation', { reason: 'unknown' })),
  lock('generate-slug of an empty text', ['generate-slug', ''], fail('text required for slug generation', { reason: 'unknown' })),
  lock('skill-manifest', ['skill-manifest'], ok({ json: { skills: [] } })),
  // #6090: --skills-dir without a directory is refused; it read the default roots.
  lock('skill-manifest --skills-dir bare', ['skill-manifest', '--skills-dir'], usage('Missing value for --skills-dir')),
  lock('skill-manifest --skills-dir empty', ['skill-manifest', '--skills-dir', ''], ok({ json: { skills: [] } })),
  lock('skill-manifest --skills-dir, --write', ['skill-manifest', '--skills-dir', 'nope', '--write'], ok({ json: { skills: [] } }), writes),
  lock('smart-entry', ['smart-entry'], ok()),
  lock('smart-entry --json', ['smart-entry', '--json'], ok({ json: { situation: 'needs-first-phase', recommended: 'discuss-phase' } })),
]);

// ─── profile verbs ─────────────────────────────────────────────────────────

const noSessions = fail('No Claude Code sessions found at nope.', { reason: 'unknown' });

suite('#6090 locks: profile pipeline', [
  lock('scan-sessions --path', ['scan-sessions', '--path', 'sess'], ok(), { files: SESSIONS }),
  lock('scan-sessions --json --verbose', ['scan-sessions', '--path', 'sess', '--json', '--verbose'], ok(), { files: SESSIONS }),
  lock('scan-sessions, --path twice: the first', ['scan-sessions', '--path', 'nope', '--path', 'sess'], noSessions),
  lock('extract-messages with every flag', ['extract-messages', 'proj1', '--path', 'sess', '--limit', '5', '--session', SESSION],
    ok({ json: { project: 'proj1', sessions_processed: 1, messages_extracted: 1 } }), { files: SESSIONS }),
  lock('extract-messages without a project', ['extract-messages'], usage('Usage: gsd-tools extract-messages <project>')),
  // #6090: a value flag given bare is refused before the project is checked.
  lock('extract-messages with a flag for the project', ['extract-messages', '--session'], usage('Missing value for --session')),
  lock('profile-sample with every flag', ['profile-sample', '--path', 'sess', '--limit', '5', '--max-per-project', '2', '--max-chars', '50'],
    ok({ json: { projects_sampled: 1, messages_sampled: 1, per_project_cap: 2, message_char_limit: 50 } }), { files: SESSIONS }),
  lock('profile-sample --json is not read', ['profile-sample', '--path', 'sess', '--json'],
    ok({ json: { per_project_cap: 150, message_char_limit: 500 } }), { files: SESSIONS }),
  lock('profile-sample --limit empty', ['profile-sample', '--path', 'sess', '--limit', ''], ok({ json: { messages_sampled: 1 } }), { files: SESSIONS }),
  lock('profile-sample --limit not a number passes', ['profile-sample', '--path', 'nope', '--limit', 'x'], noSessions),
]);

suite('#6090 locks: profile output', [
  lock('write-profile --profile-path', ['write-profile', '--input', 'a.json', '--profile-path', 'UP.md'], ok({ json: { dimensions_scored: 0 } }), { files: PROFILE_ANALYSIS }),
  lock('write-profile --output, --json', ['write-profile', '--input', 'a.json', '--output', 'out.md', '--json'], ok({ json: { dimensions_scored: 0 } }), { files: PROFILE_ANALYSIS }),
  lock('write-profile without --input', ['write-profile'], usage('--input <analysis-json-path> is required')),
  lock('write-profile --input empty', ['write-profile', '--input', ''], usage('--input <analysis-json-path> is required')),
  lock('write-profile --input of no file', ['write-profile', '--input', 'nope.json'], fail('Analysis file not found', { reason: 'unknown' })),
  lock('write-profile --profile-path bare', ['write-profile', '--input', 'a.json', '--profile-path'], usage('--profile-path requires a path')),
  lock('profile-questionnaire', ['profile-questionnaire'], ok({ json: { mode: 'interactive' } })),
  lock('profile-questionnaire --answers empty', ['profile-questionnaire', '--answers', ''], ok({ json: { mode: 'interactive' } })),
  lock('profile-questionnaire --json is not read', ['profile-questionnaire', '--answers', ANSWERS, '--json'], ok({ json: { data_source: 'questionnaire' } })),
  lock('profile-questionnaire bad answer', ['profile-questionnaire', '--answers', 'a,b,c,d,e,f,g,h'], fail('Invalid answer "e"', { reason: 'unknown' })),
  lock('generate-dev-preferences with every flag', ['generate-dev-preferences', '--analysis', 'a.json', '--output', 'p.md', '--stack', 'node', '--json'],
    ok({ json: { command_name: '/gsd-dev-preferences' } }), { files: PROFILE_ANALYSIS }),
  lock('generate-dev-preferences without --analysis, --json', ['generate-dev-preferences', '--json'], fail('--analysis <path> is required')),
  lock('generate-claude-profile --output, --json', ['generate-claude-profile', '--analysis', 'a.json', '--output', 'C.md', '--json'],
    ok({ json: { action: 'created', is_global: false } }), { files: PROFILE_ANALYSIS }),
  lock('generate-claude-profile --global', ['generate-claude-profile', '--analysis', 'a.json', '--global'],
    ok({ json: { is_global: true } }), { files: PROFILE_ANALYSIS }),
  lock('generate-claude-profile without --analysis', ['generate-claude-profile'], fail('--analysis <path> is required')),
  lock('generate-claude-md', ['generate-claude-md'], ok({ json: { action: 'created' } }), writes),
  lock('generate-claude-md --output empty writes the default', ['generate-claude-md', '--output', ''], ok({ json: { action: 'created' } }), writes),
  lock('generate-claude-md --output --auto --force, --json is not read', ['generate-claude-md', '--output', 'X.md', '--auto', '--force', '--json'],
    ok({ json: { action: 'created' } }), writes),
]);

// ─── capability ────────────────────────────────────────────────────────────

const cap = (id, argv, expect, more) => lock(`capability ${id}`, ['capability', ...argv], expect, more);
const CFG = ['--config-dir', '$ROOT/c'];

suite('#6090 locks: capability', [
  cap('state', ['state'], ok()),
  cap('state --runtime= trimmed, --config-dir', ['state', '--runtime= claude ', ...CFG], ok()),
  cap('state --config-dir bare', ['state', '--config-dir'], usage('Missing value for --config-dir')),
  cap('set --gate', ['set', 'ui', '--gate', 'workflow.ui_safety_gate=false', ...CFG], ok({ json: { id: 'ui', enabled: true } }), writes),
  cap('set unknown gate key', ['set', 'ui', '--gate', 'nokey=false', ...CFG], { exit: 1 }, writes),
  cap('set unknown id', ['set', 'nope', '--on'], { exit: 1 }, writes),
  cap('set without an id', ['set'], usage('Missing capability id for: capability set <id>')),
  cap('set --on --off', ['set', 'x', '--on', '--off'], usage('Conflicting flags')),
  cap('set --enable --disable', ['set', 'x', '--enable', '--disable'], usage('Conflicting flags')),
  cap('set malformed --gate', ['set', 'x', '--gate', 'bad'], usage('Malformed --gate value "bad"')),
  cap('set --scope bare', ['set', 'x', '--scope'], usage('Missing value for --scope')),
  cap('install without a spec', ['install'], usage('Missing <spec> for: gsd_exec capability install <spec>')),
  cap('install bad scope', ['install', 'x', '--scope', 'bogus'], usage('Invalid --scope "bogus": expected global or project')),
  cap('install --integrity bare', ['install', 'x', '--integrity'], usage('Missing value for --integrity')),
  cap('update without id or --all', ['update'], usage('gsd_exec capability update requires <id> or --all')),
  cap('update id and --all', ['update', 'x', '--all'], usage('pass either <id> or --all, not both')),
  cap('update --all of an empty ledger', ['update', '--all', '--yes', '--shared-file', 'a', '--shared-file', 'b'], ok({ json: { updated: [] } }), writes),
  cap('update not installed', ['update', 'nope', '--scope', 'project'], usage('is not installed in project scope')),
  cap('remove without an id', ['remove'], usage('Missing <id> for: capability remove <id>')),
  cap('remove not installed, --purge-data', ['remove', 'nope', '--purge-data', '--scope', 'project'], usage('is not installed in project scope')),
  cap('list --scope --json', ['list', '--scope', 'project', '--json'], ok()),
  cap('list bad scope', ['list', '--scope', 'bogus'], usage('Invalid --scope "bogus": must be "global" or "project"')),
  cap('disable without an id', ['disable'], usage('Missing <id> for: capability disable <id>')),
  cap('enable without an id', ['enable'], usage('Missing <id> for: capability enable <id>')),
  cap('disable unknown id', ['disable', 'nope'], { exit: 1 }, writes),
  cap('enable with every flag, unknown id', ['enable', 'nope', '--runtime', 'claude', '--scope', 'global', ...CFG], { exit: 1 }, writes),
  cap('outdated of an empty ledger', ['outdated', '--scope', 'project', '--json'], ok({ text: '[]' })),
  cap('outdated bad scope', ['outdated', '--scope', 'bogus'], usage('Invalid --scope "bogus": must be "global" or "project"')),
  cap('trust list --json', ['trust', 'list', '--scope', 'project', '--json'], ok({ text: '[]' })),
  cap('trust list bad scope', ['trust', 'list', '--scope', 'global'], usage('only "project" consent records exist')),
  cap('trust revoke without an id', ['trust', 'revoke'], usage('Missing <id> for: capability trust revoke <id>')),
  cap('trust revoke --project', ['trust', 'revoke', 'x', '--project', '$ROOT'], ok({ json: { status: 'revoked', id: 'x' } }), writes),
  cap('unknown sub-command', ['zzz'], unknownSub('Unknown capability subcommand: zzz. Available: install')),
  cap('unknown trust sub-command', ['trust', 'zzz'], unknownSub('Unknown capability trust subcommand: zzz. Available: list, revoke')),
]);

// ─── worktree ──────────────────────────────────────────────────────────────

const wt = (id, argv, expect, more) => lock(`worktree ${id}`, ['worktree', ...argv], expect, more);
const ENTRY = ['--manifest', 'm.json', '--agent-id', 'a1', '--path', '$ROOT/wt', '--branch', 'agent-a1', '--base', 'abc'];
const CREATE = ['--manifest', 'm.json', '--agent-id', 'a1', '--path', '$ROOT/.w/wt', '--branch', 'agent-a1', '--base', 'HEAD', '--root', '$ROOT/.w'];
const EMPTY_LISTS = ['--files', '', '--deletions', ''];
const WORKER = ['worktree', 'worker-record', '--path', '.', '--pid', '1', '--plan', 'p', '--summary-path', 's'];

suite('#6090 locks: worktree', [
  wt('cleanup-wave of an empty manifest', ['cleanup-wave', '--manifest', 'm.json'], { exit: 1, json: { ok: false } }, { files: MANIFEST }),
  wt('cleanup-wave of no file', ['cleanup-wave', '--manifest', 'nope.json'], { exit: 1, json: { reason: 'manifest_read_failed' } }),
  wt('cleanup-wave without --manifest', ['cleanup-wave'], wtUsage('Usage: worktree cleanup-wave --manifest <path>')),
  wt('cleanup-wave --manifest empty', ['cleanup-wave', '--manifest', ''], wtUsage('Usage: worktree cleanup-wave --manifest <path>')),
  wt('record-agent', ['record-agent', ...ENTRY], ok({ json: { ok: true } }), { files: MANIFEST }),
  wt('record-agent with empty --files and --deletions', ['record-agent', ...ENTRY, ...EMPTY_LISTS], ok({ json: { ok: true } }), { files: MANIFEST }),
  wt('record-agent with --files and --deletions', ['record-agent', ...ENTRY, '--files', 'a.js b.js', '--deletions', 'c.js'],
    ok({ json: { ok: true } }), { files: MANIFEST }),
  wt('record-agent without any flag', ['record-agent'], wtUsage('Usage: worktree record-agent --manifest <path>')),
  wt('record-agent without an entry', ['record-agent', '--manifest', 'm.json'], { exit: 1, json: { reason: 'missing_field' } }, { files: MANIFEST }),
  wt('create', ['create', ...CREATE], ok({ json: { ok: true, reason: 'created' } }), { files: MANIFEST }),
  wt('create with empty --files and --deletions', ['create', ...CREATE, ...EMPTY_LISTS], ok({ json: { ok: true, reason: 'created' } }), { files: MANIFEST }),
  wt('create without any flag', ['create'], wtUsage('Usage: worktree create --manifest <path>')),
  wt('create of no manifest', ['create', '--manifest', 'm.json', '--agent-id', 'a1', '--path', '$ROOT/wt', '--branch', 'agent-a1', '--base', 'abc'],
    { exit: 1, json: { reason: 'manifest_read_failed' } }),
  wt('worker-record with empty --log-file and --executor-runtime', [...WORKER.slice(1), '--log-file', '', '--executor-runtime', ''], ok({ json: { ok: true } }), writes),
  wt('worker-record without any flag', ['worker-record'], wtUsage('Usage: worktree worker-record --path <worktree>')),
  wt('worker-record bad --pid', ['worker-record', '--path', '$ROOT', '--pid', 'x', '--plan', 'p', '--summary-path', 's'], { exit: 2 }),
  wt('worker-status --path', ['worker-status', '--path', '$ROOT'], ok({ json: { ok: true, found: false, workers: [] } })),
  wt('worker-status --root', ['worker-status', '--root', '$ROOT'], ok({ json: { ok: true, found: true, workers: [] } })),
  wt('worker-status --path and --root', ['worker-status', '--path', '$ROOT', '--root', '$ROOT'], wtUsage('Usage: worktree worker-status')),
  wt('worker-status without either', ['worker-status'], wtUsage('Usage: worktree worker-status')),
  wt('worker-complete --note empty', ['worker-complete', '--path', '.', '--exit-code', '0', '--note', ''], ok(), { pre: [WORKER], writes: true }),
  wt('worker-complete --note that starts with --', ['worker-complete', '--path', '.', '--exit-code', '0', '--note', '--text'], ok(), { pre: [WORKER], writes: true }),
  wt('worker-complete without a record', ['worker-complete', '--path', '$ROOT', '--exit-code', '0'], { exit: 1, json: { reason: 'no_record' } }),
  wt('worker-complete without any flag', ['worker-complete'], wtUsage('Usage: worktree worker-complete --path <worktree>')),
  wt('worker-complete bad --exit-code', ['worker-complete', '--path', '$ROOT', '--exit-code', 'x'], { exit: 2 }),
  wt('base-check', ['base-check'], ok({ json: { shouldDegrade: true, reason: 'fork-ref-unknown' } })),
  wt('set-baseref', ['set-baseref'], ok({ json: { changed: true, baseRef: 'head' } }), writes),
  wt('reap-orphans', ['reap-orphans'], ok({ json: { ok: true, reaped: 0 } })),
  wt('unknown sub-command', ['zzz'], unknownSub('Unknown worktree subcommand.')),
]);

// ─── windows ───────────────────────────────────────────────────────────────

const win = (id, argv, expect, more) => lock(`windows ${id}`, ['windows', ...argv], expect, more);
const APPEND = ['append', '--kind', 'todo', '--phase', '3', '--description', 'd'];
const ONE_WINDOW = { pre: [['windows', ...APPEND]], writes: true };

suite('#6090 locks: windows', [
  win('status', ['status'], ok()),
  win('append', APPEND, ok({ json: { ok: true } }), writes),
  win('append --file empty', [...APPEND, '--file', ''], ok({ json: { ok: true } }), writes),
  win('append --file=, --line=', [...APPEND, '--file=f.js', '--line=3'], ok({ json: { ok: true } }), writes),
  win('append without a flag', ['append'], windowsFail('windows_usage', 'Missing required flag: --kind')),
  win('append bad kind', ['append', '--kind', 'bug', '--phase', '3', '--description', 'd'], windowsFail('windows_invalid_kind', 'Invalid window kind: "bug"')),
  win('append --line empty', [...APPEND, '--line', ''], windowsFail('windows_append_missing_field', 'got: 0')),
  win('append unknown flag', [...APPEND, '--zz'], windowsFail('windows_usage', 'Unknown flag: --zz')),
  win('waive', ['waive', '1', 'why'], ok({ json: { ok: true } }), ONE_WINDOW),
  win('fixed', ['fixed', '1'], ok({ json: { ok: true } }), ONE_WINDOW),
  win('waive without words', ['waive'], windowsFail('windows_usage', 'Expected 2 positional argument(s); got 0.')),
  win('fixed without a word', ['fixed'], windowsFail('windows_usage', 'Expected 1 positional argument(s); got 0.')),
  win('fixed unknown flag', ['fixed', '--x'], windowsFail('windows_usage', 'Unknown flag: --x')),
  win('fixed unknown id', ['fixed', '1'], windowsFail('windows_id_not_found', 'No window with id 1.'), writes),
  win('unknown sub-command', ['zzz'], unknownSub('Unknown windows subcommand: zzz.')),
]);

// ─── intel, eval, agent, git, planning ─────────────────────────────────────

const intel = (id, argv, expect, more) => lock(`intel ${id}`, ['intel', ...argv], expect, more);
const on = { files: INTEL };

suite('#6090 locks: intel', [
  intel('status', ['status'], ok(), on),
  intel('query', ['query', 'term'], ok({ json: { term: 'term', total: 0 } }), on),
  intel('query of text that starts with --', ['query', '--exit-contract'], ok({ json: { term: '--exit-contract' } }), on),
  intel('diff', ['diff'], ok({ json: { no_baseline: true } }), on),
  intel('snapshot', ['snapshot'], ok({ json: { saved: true } }), on),
  intel('validate', ['validate'], ok({ json: { valid: false } }), on),
  intel('update', ['update'], ok({ json: { action: 'spawn_agent' } }), on),
  intel('api-surface', ['api-surface'], ok({ json: { symbolCount: 0 } }), on),
  intel('patch-meta', ['patch-meta', 'nope.json'], ok({ json: { patched: false } })),
  intel('extract-exports', ['extract-exports', 'src/a1.js'], ok({ json: { exports: [] } })),
  intel('query without a term', ['query'], usage('Usage: gsd-tools intel query <term>')),
  intel('patch-meta without a path', ['patch-meta'], usage('Usage: gsd-tools intel patch-meta <file-path>')),
  intel('extract-exports without a path', ['extract-exports'], usage('Usage: gsd-tools intel extract-exports <file-path>')),
  intel('unknown sub-command', ['zzz'], unknownSub('Unknown intel subcommand.')),
]);

const SCORE = 'Usage: gsd-tools query eval.score --covered N --total N --infra';
const BASE = ['git', 'base-branch'];

suite('#6090 locks: eval, agent, git and planning', [
  lock('eval score without --infra', ['eval', 'score', '--covered', '1', '--total', '2'], usage(SCORE)),
  lock('eval score covered above total', ['eval', 'score', '--covered', '5', '--total', '2', '--infra', 'ok,ok,ok,ok,ok'], usage('Invalid eval.score domain')),
  lock('eval score', ['eval', 'score', '--covered', '1', '--total', '2', '--infra', 'ok,ok,ok,ok,ok'], ok()),
  lock('eval unknown sub-command', ['eval', 'zzz'], unknownSub('Unknown eval subcommand. Available: score')),
  lock('agent classify-failure', ['agent', 'classify-failure', 'boom happened'], ok({ json: { class: 'unknown-failure' } })),
  lock('agent classify-failure of nothing', ['agent', 'classify-failure'], ok({ json: { class: 'unknown-failure' } })),
  lock('agent classify-failure after --', ['agent', 'classify-failure', '--', '--rate limit', 'x'], ok({ json: { class: 'quota-exceeded' } })),
  lock('agent classify-failure of text that starts with --', ['agent', 'classify-failure', '--rate limit exceeded'], ok({ json: { class: 'quota-exceeded' } })),
  lock('agent unknown sub-command', ['agent', 'zzz'], unknownSub('Unknown agent subcommand. Available: classify-failure')),
  lock('git base-branch', BASE, ok()),
  // A configured name, so the row does not depend on the default branch name of the machine's git.
  lock('git base-branch --is-protected', [...BASE, '--is-protected', 'zz-kept'], ok({ text: 'true' }),
    { files: { '.planning/config.json': '{"git":{"protected_branches":["zz-kept"]}}\n' } }),
  lock('git base-branch --is-protected empty', [...BASE, '--is-protected', ''], ok({ text: 'false' })),
  lock('git base-branch --is-protected bare', [...BASE, '--is-protected'], ok({ text: 'false' })),
  lock('git base-branch stray word', [...BASE, 'zz'], usage('Unknown flag for git.base-branch: zz')),
  lock('git base-branch unknown flag', [...BASE, '--zz'], usage('Unknown flag for git.base-branch: --zz')),
  lock('git base-branch two branches', [...BASE, '--is-protected', 'a', 'b'], usage('Usage: git base-branch --is-protected [<branch>]')),
  lock('git unknown sub-command', ['git', 'zzz'], unknownSub('Unknown git subcommand: zzz. Available: base-branch')),
  lock('planning inspect', ['planning', 'inspect'], ok({ json: { schema_version: 1 } })),
  lock('planning inspect with a word', ['planning', 'inspect', 'x'], usage('planning inspect takes no arguments; got positional argument: x.')),
  lock('planning inspect with a flag', ['planning', 'inspect', '--x'], usage('planning inspect takes no arguments; got flag: --x.')),
  lock('planning unknown sub-command', ['planning', 'zzz'], unknownSub('Unknown planning subcommand. Available: inspect')),
]);

// ─── requirements, task, and the two hand reads of declared verbs ──────────

const req = (id, argv, expect, more) => lock(`requirements ${id}`, ['requirements', ...argv], expect, more);
const task = (id, argv, expect, more) => lock(`task ${id}`, ['task', ...argv], expect, more);
const IDS = Array.from({ length: 12 }, (_, i) => `REQ-${String(i + 1).padStart(2, '0')}`);

suite('#6090 locks: requirements, task, state patch, workstream set', [
  req('mark-complete without ids', ['mark-complete'], fail('requirement IDs required', { reason: 'unknown' })),
  req('mark-complete one id', ['mark-complete', 'REQ-01'], ok({ json: { ids: ['REQ-01'] } })),
  req('mark-complete comma and space', ['mark-complete', 'REQ-01,REQ-02', 'REQ-03 REQ-04'], ok({ json: { ids: IDS.slice(0, 4) } })),
  req('ready-ids without a path', ['ready-ids'], fail('plan path required', { reason: 'unknown' })),
  req('ready-ids without ids', ['ready-ids', PLAN], ok({ json: { ready: [], total: 0 } })),
  req('ready-ids', ['ready-ids', PLAN, 'REQ-01,REQ-02'], ok({ json: { ready: ['REQ-01', 'REQ-02'], total: 2 } })),
  req('revert-phase without ids', ['revert-phase'], ok({ json: { total: 0 } })),
  req('revert-phase twelve ids', ['revert-phase', ...IDS], ok({ json: { unchanged: IDS, total: 12 } })),
  req('unknown sub-command', ['zzz'], unknownSub('Unknown requirements subcommand. Available: mark-complete, ready-ids, revert-phase')),
  task('is-behavior-adding', ['is-behavior-adding', PLAN], ok({ json: { is_behavior_adding: false } })),
  task('is-behavior-adding without a file', ['is-behavior-adding'], usage('Usage: task.is-behavior-adding <plan-file-path>')),
  // #6090: --task-content beside a path was ignored; it is refused now.
  task('is-behavior-adding --task-content', ['is-behavior-adding', 'x.xml', '--task-content', '<task></task>'], usage('Usage: task.is-behavior-adding <plan-file-path>')),
  task('resolve-content without flags', ['resolve-content'], usage('Usage: task resolve-content --plan <path> --task-id <tracker-id> --raw')),
  task('resolve-content, --plan and --task-id twice: the last', ['resolve-content', '--plan', 'a', '--plan', PLAN, '--task-id', 't', '--task-id', 'u'],
    usage("No task with tracker-id 'u' found in plan")),
  task('unknown sub-command', ['zzz'], unknownSub('Unknown task subcommand. Available: is-behavior-adding, resolve-content')),
  lock('state patch --field value', ['state', 'patch', '--Status', 'Planning'], ok({ json: { updated: ['Status', 'state_head'], failed: [] } }), writes),
  lock('state patch bare pair', ['state', 'patch', 'Status', 'Ready'], ok({ json: { updated: ['Status', 'state_head'], failed: [] } }), writes),
  lock('state patch field with -', ['state', 'patch', '--Last-activity', 'x'], ok({ json: { updated: [], failed: ['Last-activity'] } }), writes),
  lock('state patch without fields', ['state', 'patch'], ok({ json: { updated: [], failed: [] } }), writes),
  lock('workstream set --clear', ['workstream', 'set', '--clear'], ok({ json: { cleared: true } }), writes),
  lock('workstream set without a name', ['workstream', 'set'], fail('Workstream name required', { reason: 'unknown' })),
]);

// ─── values a row's subset check cannot reach ──────────────────────────────

describe('#6090 locks: a repeated windows flag, and an observed state', () => {
  before(setUpSuite);
  after(tearDownSuite);

  test('windows append keeps the last value of a repeated flag, in both forms', () => {
    const root = makeLockProject();
    try {
      const r = run(root, ['windows', ...APPEND, '--phase', '4', '--file', 'a.js', '--file=b.js']);
      assert.equal(r.exitCode, 0, r.stderr);
      const [entry] = JSON.parse(r.stdout).ledger.entries;
      assert.equal(entry.phase, '4', r.stdout);
      assert.equal(entry.file, 'b.js', r.stdout);
    } finally {
      cleanup(root);
    }
  });

  test('worktree worker-complete stores a note that starts with --', () => {
    const root = makeLockProject();
    try {
      assert.equal(run(root, WORKER).exitCode, 0);
      const r = run(root, ['worktree', 'worker-complete', '--path', '.', '--exit-code', '0', '--note', '--text']);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).record.note, '--text', r.stdout);
    } finally {
      cleanup(`${root}.worker.json`);
      cleanup(root);
    }
  });
});

// ─── run-with-timeout: what reaches the child ──────────────────────────────

// `run` adds --json-errors in front, which main() would take; these rows pass argv exactly.
const passes = (id, argv, stdout) => ({ id, argv, exit: 0, stdout });
const RWT = ['run-with-timeout', '5'];
const RWT_ROWS = [
  passes('a flag after --', [...RWT, '--', 'echo', 'cmd', '--json'], 'cmd --json'),
  passes('a flag without --', [...RWT, 'echo', 'cmd', '--json'], 'cmd --json'),
  passes('--json-errors after -- is taken by main()', [...RWT, '--', 'echo', '--json-errors', 'x'], 'x'),
  passes('--exit-contract= after -- is taken by main()', [...RWT, '--', 'echo', '--exit-contract=v2', 'x'], 'x'),
  passes('global flag names reach the child', [...RWT, '--', 'echo', '--raw', '--cwd', 'x', '--pick', 'y'], '--raw --cwd x --pick y'),
  // Not `echo`: GNU echo answers a lone --help with its own help.
  passes('--help after -- reaches the child', [...RWT, '--', 'node', '-e', 'console.log(process.argv[1])', '--', '--help'], '--help'),
  passes('query in front', ['query', ...RWT, '--', 'echo', 'q'], 'q'),
  { id: "the child's exit code", argv: [...RWT, '--', 'node', '-e', 'process.exit(3)'], exit: 3 },
  { id: 'without <seconds>', argv: ['run-with-timeout'], exit: 2, stderr: 'run-with-timeout: missing <seconds>' },
  { id: 'without <command>', argv: [...RWT], exit: 2, stderr: 'run-with-timeout: missing <command>' },
  { id: 'bad <seconds>', argv: ['run-with-timeout', '--raw', '5'], exit: 2, stderr: 'invalid <seconds>: --raw' },
  { id: 'a bad --exit-contract after --', argv: [...RWT, '--', 'echo', '--exit-contract=v9'], exit: 1, stderr: 'unrecognized exit-contract version' },
  { id: 'a global flag in front', argv: ['--raw', ...RWT, '--', 'echo'], exit: 1, stderr: 'Unknown command: run-with-timeout' },
];

describe('#6090 locks: run-with-timeout', () => {
  before(setUpSuite);
  after(tearDownSuite);
  for (const row of RWT_ROWS) {
    test(row.id, { skip: process.platform === 'win32' && row.argv.includes('echo') ? 'echo is not a program on Windows' : false }, () => {
      const r = runTools(row.argv, sharedProject());
      const context = `${row.id}: stdout=${r.stdout} stderr=${r.stderr}`;
      assert.equal(r.exitCode, row.exit, context);
      if (row.stdout !== undefined) assert.equal(r.stdout.trimEnd(), row.stdout, context);
      if (row.stderr !== undefined) assert.ok(r.stderr.includes(row.stderr), context);
    });
  }
  sharedUntouched('run-with-timeout');
});
