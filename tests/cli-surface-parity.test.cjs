'use strict';

/**
 * CLI surface parity (#6087, P1a of #6051). Matrix rows T-C1, T-D1..T-D6, T-G1..T-G5.
 *
 * Registry contract (T-G1..T-G5): GLOBAL_FLAGS / CLI_SURFACE / specFor are well-formed.
 * Coverage: every dispatchable verb is declared in CLI_SURFACE.
 * Dispatch: the manifest and real gsd-tools dispatch agree, in both directions (undeclared flag
 * rejected, declared flag accepted, required flag enforced). The `parityProblems` helper is pure so
 * the positive controls T-D5/T-D6 can prove it reports a disagreement.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  CLI_SURFACE,
  GLOBAL_FLAGS,
  specFor,
  verbUniverse,
  isCovered,
} = require('../gsd-core/bin/lib/cli-surface.cjs');
const { parseNamedArgs } = require('../gsd-core/bin/lib/command-arg-projection.cjs');
const { hostCommandNames } = require('../gsd-core/bin/gsd-tools.cjs');
const { ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');
const { buildManifest } = require('../scripts/gen-cli-surface-manifest.cjs');
const { runTools } = require('./helpers/gsd-tools-cli.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { withHome } = require('./helpers/isolated-env.cjs');
const { shippedVerbCalls, registryKey } = require('./helpers/shipped-verb-calls.cjs');

const SENTINEL = '--zz-undeclared-6051';
const USAGE = ERROR_REASON.USAGE; // src/io.cts:401 -> 'usage'
// Verbs whose flag is refused anywhere but directly after the verb (#6090).
const FIRST_AND_ALONE = { 'task.is-behavior-adding': 'task-content' };

// ─── pure parity logic ─────────────────────────────────────────────────────

/**
 * Argv for a manifest verb: verb tokens, then 'x' fillers up to `positionals` (which counts the verb
 * tokens too, e.g. `frontmatter get <file>` is 3), every required flag = 'v'.
 */
function baseArgv(mv) {
  const argv = mv.verb.split('.');
  if (typeof mv.positionals === 'number') {
    while (argv.length < mv.positionals) argv.push('x');
  }
  return argv;
}

function requiredArgv(mv) {
  const argv = baseArgv(mv);
  for (const f of mv.required) argv.push(`--${f}`, 'v');
  return argv;
}

/**
 * Compare a manifest verb with observed dispatch behavior.
 * @param {object} mv manifest verb entry
 * @param {(argv: string[]) => {usage: boolean, names: string|null, message?: string}} observe
 * @returns {string[]} problems (empty when dispatch and manifest agree)
 */
function parityProblems(mv, observe) {
  const problems = [];
  const argv = requiredArgv(mv);
  const rest = mv.positionals === 'rest';

  if (!rest) {
    // T-D1: an undeclared flag is rejected as usage and the rejection names it.
    const d1 = observe([...argv, SENTINEL]);
    if (!d1.usage || d1.names !== SENTINEL) {
      problems.push(`${mv.verb}: undeclared ${SENTINEL} not rejected as usage naming it (got usage=${d1.usage} names=${d1.names})`);
    }
    // T-D2: each declared flag is accepted (the sentinel after it is what gets named).
    // A verbatim flag takes the next token whatever it looks like, so it gets a value here even when
    // it may also stand bare: without one it would take the sentinel. A flag that must come first and
    // alone (`--task-content`) is placed right after the verb, with no filler word.
    // For `git.base-branch` and `task.is-behavior-adding` this proves that the flag and its value are
    // read, and that an undeclared flag after them is still refused by name.
    for (const [flag, kind] of Object.entries(mv.flags)) {
      if (mv.required.includes(flag)) continue;
      const takesValue = kind === 'value' || (mv.verbatim ?? []).includes(flag);
      const tokens = takesValue ? [`--${flag}`, 'v'] : [`--${flag}`];
      const lead = FIRST_AND_ALONE[mv.verb] === flag ? mv.verb.split('.') : argv;
      const d2 = observe([...lead, ...tokens, SENTINEL]);
      if (!d2.usage || d2.names !== SENTINEL) {
        problems.push(`${mv.verb}: declared --${flag} not accepted (rejection named ${d2.names})`);
      }
    }
  }

  // T-D3 / T-D4: each required flag omitted, or given an empty value, is a usage rejection naming it.
  for (const f of mv.required) {
    const others = [];
    for (const g of mv.required) if (g !== f) others.push(`--${g}`, 'v');
    const omitted = observe([...baseArgv(mv), ...others]);
    const empty = observe([...baseArgv(mv), ...others, `--${f}`, '']);
    for (const [label, got] of [['omitted', omitted], ['empty', empty]]) {
      if (!got.usage || got.names !== `--${f}`) {
        problems.push(`${mv.verb}: required --${f} ${label} not rejected naming it (got usage=${got.usage} names=${got.names})`);
      }
    }
  }
  return problems;
}

// ─── real dispatch observer ────────────────────────────────────────────────

function lastJsonLine(text) {
  const lines = text.split('\n').filter((l) => l.trim().startsWith('{'));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // keep scanning
    }
  }
  return null;
}

function makeObserver(cwd) {
  return (argv) => {
    const r = runTools(['--json-errors', ...argv], cwd);
    const body = lastJsonLine(r.stderr) ?? lastJsonLine(r.stdout);
    if (!body || body.ok !== false) return { usage: false, names: null, message: '' };
    const message = String(body.message ?? '');
    const m = /--[A-Za-z0-9][A-Za-z0-9-]*/.exec(message);
    // A `windows` usage refusal has a reason of its own (#6090).
    return { usage: body.reason === USAGE || body.reason === 'windows_usage', names: m ? m[0] : null, message };
  };
}

// ─── T-C: coverage ─────────────────────────────────────────────────────────

describe('verb universe coverage', () => {
  // Design refinement (40-design.md, coverage rule): a host key whose router switches on a subcommand
  // (e.g. 'milestone') is in the universe, but the registry declares its sub-verbs ('milestone.complete').
  // A universe verb is covered when it is declared itself or is the `<host>.` prefix of such a key.
  test('T-C1: every dispatchable verb is declared', () => {
    const universe = new Set(verbUniverse());
    const missing = [...universe].filter((v) => !isCovered(v)).sort();
    const keys = Object.keys(CLI_SURFACE);
    const stale = keys.filter((k) => !universe.has(k) && !universe.has(k.split('.')[0])).sort();
    assert.deepEqual(
      { missingFromRegistry: missing, notDispatchable: stale },
      { missingFromRegistry: [], notDispatchable: [] },
      `universe verbs not declared: ${missing.join(', ')}; registry verbs not in universe: ${stale.join(', ')}`,
    );
  });

  test('T-C1: every HOST_COMMAND_ROUTERS key is in the verb universe', () => {
    const universe = new Set(verbUniverse());
    const absent = hostCommandNames().filter((n) => !universe.has(n));
    assert.deepEqual(absent, [], `host commands missing from verbUniverse(): ${absent.join(', ')}`);
  });
});

// ─── T-D5 / T-D6: positive controls ────────────────────────────────────────

describe('parityProblems positive controls', () => {
  const mv = {
    verb: 'fake.verb',
    aliases: [],
    positionals: 0,
    flags: { alpha: 'value', beta: 'boolean', need: 'value' },
    required: ['need'],
    workstreamScoped: false,
  };

  // Faithful fake: rejects exactly the sentinel and enforces `need`.
  function faithful(argv) {
    if (argv.includes(SENTINEL)) return { usage: true, names: SENTINEL };
    const i = argv.indexOf('--need');
    if (i === -1 || argv[i + 1] === undefined || argv[i + 1] === '') return { usage: true, names: '--need' };
    return { usage: false, names: null };
  }

  test('faithful dispatch yields no problems', () => {
    assert.deepEqual(parityProblems(mv, faithful), []);
  });

  test('T-D5: dispatch that rejects a manifest-declared flag is reported', () => {
    const rejectsAlpha = (argv) => (argv.includes('--alpha') ? { usage: true, names: '--alpha' } : faithful(argv));
    const problems = parityProblems(mv, rejectsAlpha);
    assert.ok(problems.some((p) => p.includes('--alpha')), problems.join('\n'));
  });

  test('T-D6: dispatch that accepts an undeclared flag is reported', () => {
    const acceptsAnything = (argv) => (argv.includes(SENTINEL) ? { usage: false, names: null } : faithful(argv));
    const problems = parityProblems(mv, acceptsAnything);
    assert.ok(problems.some((p) => p.includes(SENTINEL)), problems.join('\n'));
  });

  test('dispatch that does not enforce a required flag is reported', () => {
    const lax = (argv) => (argv.includes(SENTINEL) ? { usage: true, names: SENTINEL } : { usage: false, names: null });
    const problems = parityProblems(mv, lax);
    assert.ok(problems.some((p) => p.includes('--need')), problems.join('\n'));
  });
});

// ─── T-D1..T-D4: real dispatch ─────────────────────────────────────────────

describe('manifest agrees with real dispatch', () => {
  let tmpProject;
  let observe;
  before(() => {
    tmpProject = createTempProject();
    // #6089: `refactor` answers "disabled" for any argv while its capability is off.
    fs.mkdirSync(path.join(tmpProject, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(tmpProject, '.planning', 'config.json'), JSON.stringify({ refactor: { trigger_enabled: true } }));
    observe = makeObserver(tmpProject);
  });
  after(() => {
    if (tmpProject) cleanup(tmpProject);
  });

  const verbs = buildManifest().verbs.filter((v) => !v.thirdParty);
  assert.ok(verbs.length > 0, 'manifest must declare at least one verb');

  for (const mv of verbs) {
    test(`T-D1..T-D4: ${mv.verb}`, () => {
      const problems = parityProblems(mv, observe);
      assert.deepEqual(problems, [], problems.join('\n'));
    });
  }
});

// ─── #6088: the ten core command families ──────────────────────────────────

// Every verb of init, state, phase, phases, roadmap, verify, validate, verification, milestone and
// audit, CJS-only ones included, with a call as shipped callers write it. Listed by hand so that a verb
// left out of the registry fails instead of dropping out of the generated cases above. `null` marks a
// verb that keeps free text (an unknown flag is part of it), so it takes no undeclared-flag case.
const CORE_VERBS = {
  'audit-open': ['audit-open'],
  'audit-open.acknowledge': ['audit-open', 'acknowledge', '--category', 'uat_gaps', '--milestone', 'v1.0'],
  'audit-uat': ['audit-uat'],
  'init.autonomous': ['init', 'autonomous'],
  'init.code-review': ['init', 'code-review', '1'],
  'init.complete-milestone': ['init', 'complete-milestone'],
  'init.debug': ['init', 'debug'],
  'init.discuss-phase-assumptions': ['init', 'discuss-phase-assumptions', '1'],
  'init.docs-update': ['init', 'docs-update'],
  'init.execute-phase': ['init', 'execute-phase', '1'],
  'init.ingest-docs': ['init', 'ingest-docs'],
  'init.list-workspaces': ['init', 'list-workspaces'],
  'init.manager': ['init', 'manager'],
  'init.map-codebase': ['init', 'map-codebase'],
  'init.milestone-op': ['init', 'milestone-op'],
  'init.new-milestone': ['init', 'new-milestone'],
  'init.new-project': ['init', 'new-project'],
  'init.new-workspace': ['init', 'new-workspace'],
  'init.onboard': ['init', 'onboard'],
  'init.phase-op': ['init', 'phase-op', '1'],
  'init.plan-phase': ['init', 'plan-phase', '1'],
  'init.progress': ['init', 'progress'],
  'init.quick': null,
  'init.quick-batch': ['init', 'quick-batch'],
  'init.remove-workspace': ['init', 'remove-workspace', 'w'],
  'init.resume': ['init', 'resume'],
  'init.review': ['init', 'review', '1'],
  'init.todos': ['init', 'todos'],
  'init.transition': ['init', 'transition'],
  'init.update': ['init', 'update'],
  'init.verify-work': ['init', 'verify-work', '1'],
  'milestone.archive-quick': ['milestone', 'archive-quick', 'v1.0'],
  'milestone.complete': ['milestone', 'complete', 'v1.0'],
  'milestone.next-step': ['milestone', 'next-step'],
  'milestone.release-tags': ['milestone', 'release-tags', '--map', 'map.json'],
  'phase.add': ['phase', 'add', 'x'],
  'phase.add-batch': ['phase', 'add-batch', 'x'],
  'phase.complete': ['phase', 'complete', '1'],
  'phase.insert': ['phase', 'insert', '1', 'x'],
  'phase.list-plans': ['phase', 'list-plans', '1'],
  'phase.mvp-mode': ['phase', 'mvp-mode', '1'],
  'phase.next-decimal': ['phase', 'next-decimal', '1'],
  'phase.remove': ['phase', 'remove', '1'],
  'phase.tdd-applicable': ['phase', 'tdd-applicable', 'x'],
  'phase.uat-passed': ['phase', 'uat-passed', '1'],
  'phases.clear': ['phases', 'clear', '--confirm'],
  'phases.list': ['phases', 'list'],
  'roadmap.analyze': ['roadmap', 'analyze'],
  'roadmap.annotate-dependencies': ['roadmap', 'annotate-dependencies', '1'],
  'roadmap.get-phase': ['roadmap', 'get-phase', '1'],
  'roadmap.milestone-scope': ['roadmap', 'milestone-scope'],
  'roadmap.update-plan-progress': ['roadmap', 'update-plan-progress', '1'],
  'roadmap.upgrade': ['roadmap', 'upgrade'],
  'roadmap.validate': ['roadmap', 'validate'],
  'state.add-blocker': ['state', 'add-blocker', '--text', 't'],
  'state.add-decision': ['state', 'add-decision', '--summary', 's'],
  'state.add-roadmap-evolution': ['state', 'add-roadmap-evolution', '--phase', '1', '--action', 'inserted'],
  'state.advance-plan': ['state', 'advance-plan'],
  'state.begin-phase': ['state', 'begin-phase', '--phase', '1'],
  'state.complete-phase': ['state', 'complete-phase', '1'],
  'state.get': ['state', 'get', 'Status'],
  'state.json': ['state', 'json'],
  'state.load': ['state', 'load'],
  'state.milestone-switch': ['state', 'milestone-switch', '--milestone', 'v1.1'],
  'state.patch': null,
  'state.planned-phase': ['state', 'planned-phase', '--phase', '1'],
  'state.prune': ['state', 'prune'],
  'state.rebuild': ['state', 'rebuild'],
  'state.record-metric': ['state', 'record-metric', '--phase', '1'],
  'state.record-session': ['state', 'record-session'],
  'state.resolve-blocker': ['state', 'resolve-blocker', '--text', 't'],
  'state.session-resume': ['state', 'session-resume'],
  'state.sessions': ['state', 'sessions'],
  'state.signal-resume': ['state', 'signal-resume'],
  'state.signal-waiting': ['state', 'signal-waiting'],
  'state.sync': ['state', 'sync'],
  'state.update': ['state', 'update', 'Status', 'v'],
  'state.update-progress': ['state', 'update-progress'],
  'state.validate': ['state', 'validate'],
  'validate.agents': ['validate', 'agents'],
  'validate.consistency': ['validate', 'consistency'],
  'validate.context': ['validate', 'context', '--tokens-used', '1', '--context-window', '10'],
  'validate.health': ['validate', 'health'],
  'verification.all-summarized': ['verification', 'all-summarized', 'd', '--filter-active'],
  'verification.append-audit': ['verification', 'append-audit', 'f.md', '--heading', 'H', '--rows', '{}'],
  'verification.fingerprint': ['verification', 'fingerprint', 'd', 'f'],
  'verification.resolve-file': ['verification', 'resolve-file', 'd'],
  'verification.status': ['verification', 'status', 'd'],
  'verify.artifacts': ['verify', 'artifacts', 'f.md'],
  'verify.codebase-drift': ['verify', 'codebase-drift'],
  'verify.commits': ['verify', 'commits', 'deadbeef'],
  'verify.context-drift': ['verify', 'context-drift', '1'],
  'verify.key-links': ['verify', 'key-links', 'f.md'],
  'verify.phase-completeness': ['verify', 'phase-completeness', '1'],
  'verify.plan-structure': ['verify', 'plan-structure', 'f.md'],
  'verify.references': ['verify', 'references', 'f.md'],
  'verify.schema-drift': ['verify', 'schema-drift', '1'],
};
const CORE_FAMILY = /^(audit-open|audit-uat|init|milestone|phase|phases|roadmap|state|validate|verification|verify)(\.|$)/;
// A host key whose router switches on a subcommand; its sub-verbs are what the registry declares.
const CORE_HEADS = ['init', 'milestone', 'phase', 'phases', 'roadmap', 'state', 'validate', 'verification', 'verify'];
const CORE_REFUSED = ['phase.scaffold', 'phases.archive'];

describe('#6088 core command families are declared', () => {
  test('every dispatchable verb of the families is in the hand-written list', () => {
    const unlisted = verbUniverse().filter((v) => CORE_FAMILY.test(v) && !CORE_HEADS.includes(v)
      && !CORE_REFUSED.includes(v) && !Object.prototype.hasOwnProperty.call(CORE_VERBS, v));
    assert.deepEqual(unlisted, []);
  });

  test('every listed verb is declared in CLI_SURFACE', () => {
    const missing = Object.keys(CORE_VERBS).filter((v) => !Object.prototype.hasOwnProperty.call(CLI_SURFACE, v));
    assert.deepEqual(missing, [], `not declared: ${missing.join(', ')}`);
  });
});

describe('#6088 an undeclared flag on a core verb is a usage rejection naming it', () => {
  const projects = [];
  after(() => {
    for (const dir of projects) cleanup(dir);
  });

  for (const [verb, argv] of Object.entries(CORE_VERBS).filter(([, call]) => call !== null)) {
    test(verb, () => {
      // Today several of these calls still run the verb, so each gets its own project.
      const dir = createTempProject();
      projects.push(dir);
      const got = makeObserver(dir)([...argv, SENTINEL]);
      assert.deepEqual({ usage: got.usage, names: got.names }, { usage: true, names: SENTINEL }, `${verb}: ${got.message}`);
    });
  }
});

describe('#6088 a flag a core verb cannot work without is declared required', () => {
  let dir;
  before(() => {
    dir = createTempProject();
  });
  after(() => {
    if (dir) cleanup(dir);
  });

  const REQUIRED = [
    { verb: 'audit-open.acknowledge', flags: { category: 'uat_gaps', milestone: 'v1.0' } },
    { verb: 'milestone.release-tags', flags: { map: 'map.json' } },
    { verb: 'validate.context', flags: { 'tokens-used': '1', 'context-window': '10' } },
    { verb: 'verification.append-audit', words: ['f.md'], flags: { heading: 'H', rows: '{}' } },
  ];

  for (const { verb, words = [], flags } of REQUIRED) {
    for (const flag of Object.keys(flags)) {
      test(`${verb} without --${flag}`, () => {
        const argv = [...verb.split('.'), ...words];
        for (const [other, value] of Object.entries(flags)) if (other !== flag) argv.push(`--${other}`, value);
        assert.ok(CLI_SURFACE[verb]?.requiredFlags?.includes(flag), `${verb} does not declare --${flag} required`);
        const got = makeObserver(dir)(argv);
        assert.equal(got.usage, true, got.message);
        assert.ok(got.message.includes(`missing required flag --${flag} <value>`), got.message);
      });
    }
  }
});

describe('#6088 verbs a router refuses on purpose', () => {
  // Read inside each test: the export does not exist before the migration.
  const refused = () => require('../gsd-core/bin/lib/cli-surface.cjs').REFUSED_VERBS;

  test('REFUSED_VERBS lists them, sorted and frozen', () => {
    assert.deepEqual(refused(), CORE_REFUSED);
    assert.ok(Object.isFrozen(refused()));
  });

  test('each is refused by real dispatch as an unknown subcommand, and is not in verbUniverse()', () => {
    const list = refused();
    assert.ok(Array.isArray(list) && list.length > 0, 'REFUSED_VERBS is not exported');
    const dir = createTempProject();
    try {
      for (const verb of list) {
        const r = runTools(['--json-errors', ...verb.split('.')], dir);
        assert.equal(r.exitCode, 1, verb);
        assert.equal(lastJsonLine(r.stderr)?.reason, ERROR_REASON.SDK_UNKNOWN_COMMAND, `${verb}: ${r.stderr}`);
        assert.equal(verbUniverse().includes(verb), false, `${verb} is in verbUniverse()`);
      }
    } finally {
      cleanup(dir);
    }
  });
});

// ─── #6089: the orchestration and gate families ────────────────────────────

const HOLDS = JSON.stringify({ kind: 'command-exit-zero', command: 'true' });
const REFACTOR_PHASE = ['--phase', '3'];

// Every verb of quick-batch, claude-orchestration, refactor, graphify and check, listed by hand with a
// call and the same call plus one word too many. A `check` gate takes up to two words, because the
// generic dispatch passes two to any gate a hook can name; evaluation-scope and predicate take none.
const gate = (name) => [['check', name, '3'], ['check', name, '3', '', 'zzword']];
const ORCH_VERBS = {
  'check.api-coverage-verify-pre': gate('api-coverage-verify-pre'),
  'check.auto-mode': gate('auto-mode'),
  'check.decision-coverage-plan': gate('decision-coverage-plan'),
  'check.decision-coverage-verify': gate('decision-coverage-verify'),
  'check.decision-format': gate('decision-format'),
  'check.evaluation-scope': [['check', 'evaluation-scope', '--phase', '3'], ['check', 'evaluation-scope', '--phase', '3', 'zzword']],
  'check.gap-analysis-plan-post': gate('gap-analysis-plan-post'),
  'check.phase-not-started': gate('phase-not-started'),
  'check.predicate': [['check', 'predicate', '--predicate', HOLDS], ['check', 'predicate', '--predicate', HOLDS, 'zzword']],
  'check.prohibition-enforcement': gate('prohibition-enforcement'),
  'check.regression-gate': [['check', 'regression-gate', '--run', 'r'], ['check', 'regression-gate', '--run', 'r', 'zzword']],
  'check.tdd-red-evidence': gate('tdd-red-evidence'),
  'check.tdd-review-checkpoint': gate('tdd-review-checkpoint'),
  'check.ui-plan-gate': gate('ui-plan-gate'),
  'check.ui-safety-gate': gate('ui-safety-gate'),
  'check.verify-codebase-drift': gate('verify-codebase-drift'),
  'check.verify-command-paths': gate('verify-command-paths'),
  'check.verify-context-drift': gate('verify-context-drift'),
  'check.verify-failure-directions': gate('verify-failure-directions'),
  'check.verify-schema-drift': gate('verify-schema-drift'),
};
const plain = (family, verb, ...call) => [[family, verb, ...call], [family, verb, ...call, 'zzword']];
for (const [verb, call] of Object.entries({
  create: ['--file', 'tasks.md'],
  update: ['--batch', 'b', '--updates', '[]'],
  resume: ['--batch', 'b'],
  complete: ['--batch', 'b', '--quick-id', 'q', '--description', 'd', '--date', 'd', '--commit', 'c'],
  'effective-concurrency': ['--jobs', '2', '--task-count', '2', '--capacity', '2'],
  'merge-eligible': ['--wave-order', '[]', '--ready', '[]'],
  'spawn-plan': ['--eligible', '[]', '--capacity', '1', '--in-flight', '0'],
  'filter-executed': ['--eligible', '[]', '--executed', '[]'],
  'verification-routing': ['--status', 'passed'],
  'merge-routing': ['--kind', 'merged'],
  'cleanup-entry': ['--worktree-path', 'w', '--branch', 'b', '--expected-base', 'e', '--plan-content', ''],
  'parse-args': [],
})) ORCH_VERBS[`quick-batch.${verb}`] = plain('quick-batch', verb, ...call);
for (const [verb, call] of Object.entries({
  'detect-backend': [],
  'emit-workflow': ['--waves', 'waves.json', '--run-id', 'r'],
  'resolve-wave-dispatch': ['--waves', 'waves.json', '--run-id', 'r'],
})) ORCH_VERBS[`claude-orchestration.${verb}`] = plain('claude-orchestration', verb, ...call);
for (const [verb, call] of Object.entries({
  accept: REFACTOR_PHASE,
  decline: [...REFACTOR_PHASE, '--reason', 'r'],
  evaluate: REFACTOR_PHASE,
  status: [],
})) ORCH_VERBS[`refactor.${verb}`] = plain('refactor', verb, ...call);
Object.assign(ORCH_VERBS, {
  'graphify.build': plain('graphify', 'build', 'snapshot'),
  'graphify.diff': plain('graphify', 'diff'),
  'graphify.query': plain('graphify', 'query', 'two'),
  'graphify.status': plain('graphify', 'status'),
});
// #7879: the gates and probes of an execute-phase run take no word.
for (const [verb, call] of Object.entries({
  'executor-prompt': ['--plan', '1'],
  'hook-gate': ['--point', 'execute:post', '--cap', 'x'],
  'orchestrator-root': [],
  'plan-completion': ['--plan', '1'],
  'plan-isolation': ['--plan', '1'],
  'plan-progress': ['--plan', '1'],
  'prior-verifications': [],
  'safe-resume': ['--plan', '1'],
  'sequential-dispatch': [],
})) ORCH_VERBS[`check.${verb}`] = plain('check', verb, ...call);
const ORCH_FAMILY = /^(check|claude-orchestration|graphify|quick-batch|refactor)(\.|$)/;
const ORCH_HEADS = ['check', 'claude-orchestration', 'graphify', 'quick-batch', 'refactor'];
const VERBATIM = {
  'quick-batch.cleanup-entry': ['plan-content'],
  'quick-batch.complete': ['description'],
  'quick-batch.merge-routing': ['detail'],
  'quick-batch.parse-args': ['text'],
  // #7879: the values of --with and --without are flags of the run's grammar.
  'run.resume-command': ['with', 'without'],
  // #7877: the value that a step stores in a run is the user's own text.
  'run.set': ['value'],
  // #6090: values that are the caller's own text, or (`worktree`) take the next token whatever it looks like.
  'git.base-branch': ['is-protected'],
  'task.is-behavior-adding': ['task-content'],
  'worktree.create': ['deletions', 'files'],
  'worktree.record-agent': ['deletions', 'files'],
  'worktree.worker-complete': ['note'],
  'worktree.worker-record': ['executor-runtime', 'log-file'],
};

describe('#6089 orchestration and gate families are declared', () => {
  test('every dispatchable verb of the families is in the hand-written list', () => {
    const unlisted = verbUniverse().filter((v) => ORCH_FAMILY.test(v) && !ORCH_HEADS.includes(v)
      && !Object.prototype.hasOwnProperty.call(ORCH_VERBS, v));
    assert.deepEqual(unlisted, []);
  });

  test('every listed verb is declared in CLI_SURFACE, and no other verb of the families is', () => {
    assert.deepEqual(Object.keys(CLI_SURFACE).filter((v) => ORCH_FAMILY.test(v)).sort(), Object.keys(ORCH_VERBS).sort());
  });

  test('the manifest has them, and marks the verbatim flags', () => {
    const manifest = new Map(buildManifest().verbs.map((v) => [v.verb, v]));
    assert.deepEqual(Object.keys(ORCH_VERBS).filter((v) => !manifest.has(v)), []);
    const marked = [...manifest.values()].filter((v) => v.verbatim).map((v) => [v.verb, v.verbatim]);
    assert.deepEqual(Object.fromEntries(marked), VERBATIM);
  });
});

describe('#6089 rows 1, 2: an undeclared flag or a word too many is refused, and nothing is written', () => {
  let dir;
  before(() => {
    dir = createTempProject();
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    // Every capability on: refactor answers "disabled" for any argv while it is off (row 21).
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({
      refactor: { trigger_enabled: true },
      graphify: { enabled: true },
      claude_orchestration: { enabled: true },
    }));
    fs.writeFileSync(path.join(dir, 'tasks.md'), '- a\n- b\n');
    fs.writeFileSync(path.join(dir, 'waves.json'), '{"waves":[]}');
  });
  after(() => cleanup(dir));

  /** Run a call that must be refused: reason `usage`, and every file as it was. */
  function refused(argv) {
    const start = filesOf(dir);
    const r = runTools(['--json-errors', ...argv], dir);
    assert.equal(r.exitCode, 1, `${argv.join(' ')}: ${r.stdout}`);
    const body = lastJsonLine(r.stderr);
    assert.equal(body?.reason, USAGE, `${argv.join(' ')}: ${r.stderr}`);
    assert.deepEqual(filesOf(dir), start, `${argv.join(' ')} wrote`);
    return String(body.message);
  }

  for (const [verb, [call, over]] of Object.entries(ORCH_VERBS)) {
    test(`${verb}: an undeclared flag`, () => {
      const message = refused([...call, SENTINEL]);
      assert.ok(message.includes(SENTINEL), message);
    });
    test(`${verb}: a word too many`, () => {
      const message = refused(over);
      assert.ok(message.includes('unexpected positional argument "zzword"') || message.includes('unexpected positional argument "words"'), message);
    });
  }

  test('quick-batch parse-args: a word without --, --text or --stdin (row 12)', () => {
    assert.ok(refused(['quick-batch', 'parse-args', 'foo']).includes('unexpected positional argument "foo"'));
  });

  test('graphify query: two unquoted words (row 27)', () => {
    assert.ok(refused(['graphify', 'query', 'two', 'words']).includes('unexpected positional argument "words"'));
  });
});

// ─── T-G1..T-G5: registry contract ─────────────────────────────────────────

function declaredFlags(spec) {
  return [
    ...(spec.valueFlags ?? []),
    ...(spec.booleanFlags ?? []),
    ...(spec.optionalValueFlags ?? []),
  ];
}

describe('GLOBAL_FLAGS', () => {
  test('declares the value flags main() strips', () => {
    for (const f of ['cwd', 'project-dir', 'ws', 'pick', 'default']) {
      assert.ok(GLOBAL_FLAGS.valueFlags.includes(f), `valueFlags missing ${f}`);
    }
  });

  test('declares the boolean flags main() strips', () => {
    for (const f of ['raw', 'json-errors']) {
      assert.ok(GLOBAL_FLAGS.booleanFlags.includes(f), `booleanFlags missing ${f}`);
    }
  });

  test('declares the =-form-only flags', () => {
    for (const f of ['exit-contract', 'cwd', 'project-dir']) {
      assert.ok(GLOBAL_FLAGS.eqFlags.includes(f), `eqFlags missing ${f}`);
    }
  });

  // #6053: main() reads `--ws <name>` and `--ws=<name>`, so both spellings are declared.
  test('declares --ws=, which main() accepts before any verb', () => {
    const { parseCliWorkstream } = require('../gsd-core/bin/lib/active-workstream-store.cjs');
    const { callViolations } = require('../scripts/static-checks/text-contracts/review-lane-declared-flags.cjs');
    assert.equal(parseCliWorkstream(['--ws=a']).value, 'a');
    for (const sub of ['explicit-from-argv', 'dispatch-step']) {
      assert.deepEqual(callViolations({ sub, tokens: ['--ws=a'] }, { CLI_SURFACE, GLOBAL_FLAGS }), [], sub);
    }
  });
});

describe('CLI_SURFACE registry', () => {
  test('T-G1: global flags are disjoint from every verb declared flag set', () => {
    const globals = new Set([...GLOBAL_FLAGS.valueFlags, ...GLOBAL_FLAGS.booleanFlags]);
    const clashes = [];
    for (const [verb, spec] of Object.entries(CLI_SURFACE)) {
      for (const f of declaredFlags(spec)) {
        if (globals.has(f)) clashes.push(`${verb}: --${f}`);
      }
    }
    assert.deepEqual(clashes, [], `verbs redeclare global flags: ${clashes.join(', ')}`);
  });

  test('T-G2: every spec is accepted by parseNamedArgs (no TypeError)', () => {
    const verbs = Object.keys(CLI_SURFACE);
    assert.ok(verbs.length > 0, 'CLI_SURFACE must not be empty');
    for (const verb of verbs) {
      try {
        parseNamedArgs([], CLI_SURFACE[verb]);
      } catch (err) {
        assert.fail(`spec for ${verb} rejected by assertValidSpec: ${err && err.message}`);
      }
    }
  });

  test('T-G3: specFor throws naming an undeclared verb', () => {
    assert.throws(() => specFor('zz-not-a-verb'), (err) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('zz-not-a-verb'), err.message);
      return true;
    });
  });

  test('T-G4: specFor returns the registry reference and specs are frozen', () => {
    for (const verb of Object.keys(CLI_SURFACE)) {
      assert.equal(specFor(verb), CLI_SURFACE[verb], `${verb}: specFor must not copy`);
      assert.ok(Object.isFrozen(CLI_SURFACE[verb]), `${verb}: spec must be frozen`);
    }
    assert.ok(Object.isFrozen(CLI_SURFACE), 'CLI_SURFACE must be frozen');
  });

  test('T-G5: agent-skills is workstream scoped', () => {
    assert.equal(CLI_SURFACE['agent-skills'].workstreamScoped, true);
  });
});

// ─── no verb of the #6088 families drops a second phase ────────────────────

// The flags whose value names a phase.
const PHASE_FLAGS = ['phase', 'after'];

/** Every [verb, flag] of the families whose spec takes a phase flag with a value. */
function phaseFlagVerbs() {
  return Object.entries(CLI_SURFACE)
    .filter(([verb]) => CORE_FAMILY.test(verb))
    .flatMap(([verb, spec]) => PHASE_FLAGS
      .filter((flag) => [spec.valueFlags, spec.optionalValueFlags, spec.eqFlags].some((list) => list?.includes(flag)))
      .map((flag) => ({ verb, flag, spec })));
}

/** Each file below `dir` with its content. */
function filesOf(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [path.relative(dir, file), fs.readFileSync(file, 'utf-8')]);
}

describe('#6088 two different values of a phase flag are refused', () => {
  let dir;
  before(() => { dir = createTempProject(); });
  after(() => cleanup(dir));

  test('the registry walk reaches the verbs that take such a flag', () => {
    const walked = phaseFlagVerbs().map((c) => `${c.verb} --${c.flag}`);
    for (const known of ['audit-open.acknowledge --phase', 'phases.list --phase', 'state.add-roadmap-evolution --after']) {
      assert.ok(walked.includes(known), `${known} is not walked`);
    }
  });

  // The verbs that take the phase as a word or as `--phase`: an empty one beside the word is unfilled.
  const wordOrFlag = phaseFlagVerbs().filter(({ flag, spec }) => flag === 'phase' && spec.interleavedPositionals && spec.positionals >= 3);

  test('the walk for an empty flag beside a phase word reaches the verbs that take both', () => {
    const walked = wordOrFlag.map((c) => c.verb);
    for (const known of ['init.execute-phase', 'phase.complete', 'state.complete-phase']) {
      assert.ok(walked.includes(known), `${known} is not walked`);
    }
  });

  for (const { verb } of wordOrFlag) {
    for (const empty of [['--phase='], ['--phase', '']]) {
      test(`${verb} 3 ${empty.join(' ') || "--phase ''"} says --phase requires a value`, () => {
        const start = filesOf(dir);
        const r = runTools(['--json-errors', ...verb.split('.'), '3', ...empty], dir);
        const body = lastJsonLine(r.stderr);
        assert.equal(body?.reason, USAGE, r.stderr);
        assert.ok(String(body.message).includes('--phase requires a value'), r.stderr);
        assert.deepEqual(filesOf(dir), start);
      });
    }
  }

  // Through real dispatch, so a verb that reads the flag past phaseArg turns its row red.
  for (const { verb, flag, spec } of phaseFlagVerbs()) {
    const required = (spec.requiredFlags ?? []).filter((f) => f !== flag).flatMap((f) => [`--${f}`, 'v']);
    const forms = [['the two-token form', [`--${flag}`, '3', `--${flag}`, '4']]];
    if (spec.eqFlags?.includes(flag)) forms.push(['the eq form', [`--${flag}=3`, `--${flag}=4`]]);
    for (const [form, values] of forms) {
      test(`${verb} --${flag}, ${form}`, () => {
        const start = filesOf(dir);
        const argv = ['--json-errors', ...verb.split('.'), ...required, ...values];
        const r = runTools(argv, dir);
        assert.equal(r.exitCode, 1, `${argv.join(' ')}: ${r.stdout}`);
        const body = lastJsonLine(r.stderr);
        assert.equal(body?.reason, USAGE, r.stderr);
        assert.ok(String(body.message).includes('two different '), r.stderr);
        assert.deepEqual(filesOf(dir), start, `${argv.join(' ')} wrote`);
      });
    }
  }
});

// ─── `--json` stays accepted where a verb ignored it ───────────────────────

// The verbs of the families that refuse `--json`. All but two refused it, or read it as part of
// their input, in the build of aa6e745aba. The two that ignored it there and are refused by ruling:
// `phase add-batch --descriptions … --json` (a writing verb that reads `--json` as a title in its
// word form) and `audit-uat run --json` (`audit-uat --json` was refused there).
// `init quick` and `state patch` still read it as input, below. Every other verb ignored it, and
// still accepts it after the subcommand.
const REFUSES_JSON = [
  'audit-uat',
  'init.autonomous', 'init.code-review', 'init.debug', 'init.discuss-phase-assumptions', 'init.execute-phase',
  'init.new-milestone', 'init.new-project', 'init.onboard', 'init.phase-op', 'init.plan-phase', 'init.progress',
  'init.quick-batch', 'init.remove-workspace','init.review', 'init.update', 'init.verify-work',
  'milestone.archive-quick', 'milestone.complete', 'milestone.next-step', 'milestone.release-tags',
  'phase.add', 'phase.add-batch', 'phase.complete', 'phase.insert', 'phase.list-plans', 'phase.remove', 'phase.uat-passed',
  'state.add-blocker', 'state.add-decision', 'state.add-roadmap-evolution', 'state.begin-phase', 'state.complete-phase',
  'state.get', 'state.milestone-switch', 'state.planned-phase', 'state.prune', 'state.rebuild', 'state.record-metric',
  'state.record-session', 'state.resolve-blocker', 'state.session-resume', 'state.sessions', 'state.signal-waiting',
  'state.sync', 'state.update', 'state.validate',
  'verification.all-summarized', 'verification.append-audit', 'verification.fingerprint',
  'verify.commits',
];
// These two have a `--json` of their own that changes the output.
const OWN_JSON = ['audit-open', 'validate.context'];

const PLAN_FILE = '.planning/phases/03-gamma/03-01-PLAN.md';
// Words and flags that carry a verb as far as it goes; a verb not listed takes none.
const ARGV = {
  'state.update': ['Status', 'x'],
  'phase.mvp-mode': ['3'], 'phase.tdd-applicable': [PLAN_FILE], 'phase.next-decimal': ['3'], 'phases.clear': ['--confirm'],
  'roadmap.get-phase': ['3'], 'roadmap.update-plan-progress': ['3'], 'roadmap.annotate-dependencies': ['3'],
  'roadmap.upgrade': ['--convention', 'milestone-prefixed', '--apply'],
  'verify.plan-structure': [PLAN_FILE], 'verify.phase-completeness': ['3'], 'verify.references': [PLAN_FILE],
  'verify.artifacts': [PLAN_FILE], 'verify.key-links': [PLAN_FILE], 'verify.schema-drift': ['3'], 'verify.context-drift': ['3'],
  'verification.status': ['3'], 'verification.resolve-file': ['3'],
  'validate.context': ['--tokens-used', '1', '--context-window', '10'],
  'audit-open.acknowledge': ['--category', 'uat_gaps', '--milestone', 'v1.0', '--phase', '3', '--file', 'x.md'],
};

function writeJsonFixture(dir) {
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  put('.planning/config.json', '{}');
  put('.planning/ROADMAP.md', [
    '# Roadmap', '', '## v1.0: Core', '', '- [ ] Phase 3: Gamma', '', '### Phase 3: Gamma', '', '**Goal:** c',
    '**Plans:** 0 plans', '', 'Plans:', '- [ ] 03-01-PLAN.md', '- [ ] 03-02-PLAN.md', '', '## Progress', '',
    '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 3. Gamma | 0/2 | Not started | - |', '',
  ].join('\n'));
  put('.planning/STATE.md', '---\ngsd_state_version: 1.0\nmilestone: v1.0\nstatus: executing\n---\n# Project State\n\n## Current Position\n\nPhase: 3\nCurrent Plan: 1\nTotal Plans in Phase: 2\nStatus: executing\nProgress: [----------] 0%\n');
  put('.planning/WAITING.json', '{"type":"decision"}');
  put(PLAN_FILE, '---\nphase: 03-gamma\nplan: 01\nwave: 1\n---\n# Plan\n');
  put('.planning/phases/03-gamma/03-01-SUMMARY.md', '# Summary\n');
  put('.planning/phases/03-gamma/03-02-PLAN.md', '---\nphase: 03-gamma\nplan: 02\nwave: 2\ndepends_on: ["03-01"]\n---\n# Plan\n');
  // `roadmap upgrade --apply` wants a committed repository.
  const git = (argv) => gitOrThrow(argv, { cwd: dir });
  git(['init']);
  // A commit starts a detached `git maintenance` run; its lock file vanishes under the copy of this template.
  git(['config', 'maintenance.auto', 'false']);
  git(['config', 'gc.auto', '0']);
  git(['config', 'user.email', 't@t.t']);
  git(['config', 'user.name', 't']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['add', '-A']);
  git(['commit', '-m', 'initial']);
}

const maskDates = (text) => text.replace(/\d{4}-\d\d-\d\d(T[\d:.]+Z?)?/g, 'DATE');

/** Every file under `dir` but git's own, by relative path, with dates masked. */
function maskedTree(dir, sub = '') {
  const found = {};
  for (const entry of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
    const rel = sub ? `${sub}/${entry.name}` : entry.name;
    if (entry.name === '.git') continue;
    if (entry.isDirectory()) Object.assign(found, { [`${rel}/`]: '' }, maskedTree(dir, rel));
    else found[rel] = maskDates(fs.readFileSync(path.join(dir, rel), 'utf8')).split(dir).join('$ROOT');
  }
  return found;
}

// The verbs that write in this fixture, so that comparing their files is not comparing nothing.
const WRITERS = [
  'phases.clear', 'roadmap.annotate-dependencies', 'roadmap.update-plan-progress', 'roadmap.upgrade',
  'state.advance-plan', 'state.signal-resume', 'state.update-progress',
];

describe('#6088 --json on the verbs of the families', () => {
  const verbs = Object.keys(CLI_SURFACE).filter((verb) => CORE_FAMILY.test(verb));
  let root;
  let calls = 0;
  before(() => {
    root = fs.realpathSync(createTempProject());
    writeJsonFixture(path.join(root, 'template'));
  });
  after(() => cleanup(root));

  /** One call in a fresh copy of the fixture, with what differs between two runs masked. */
  function call(argv) {
    const dir = path.join(root, `p${calls += 1}`);
    fs.cpSync(path.join(root, 'template'), dir, { recursive: true });
    const r = runTools(['--json-errors', ...argv], dir);
    const text = maskDates(`${r.stdout}|${r.stderr}`.split(dir).join('$ROOT'))
      .replace(/"(\w*(?:timestamp|_at|_time|_id|cwd_repo_name|project_folder_name))":\s*("[^"]*"|\d+)/g, '"$1":0');
    return { exitCode: r.exitCode, text, stderr: r.stderr, stdout: r.stdout, files: maskedTree(dir) };
  }

  const untouched = () => maskedTree(path.join(root, 'template'));

  test('the refusing list names declared verbs only', () => {
    assert.deepEqual([...REFUSES_JSON, ...OWN_JSON].filter((v) => !verbs.includes(v)), []);
  });

  test('init quick keeps reading it as description text (#3180)', () => {
    const got = call(['init', 'quick', 'do a thing', '--json']);
    assert.equal(got.exitCode, 0, got.stderr);
    assert.ok(got.text.includes('"description": "do a thing --json"'), got.text);
  });

  // `state patch` reads bare `field value` pairs, so dropping a token would shift them. Each row is
  // what the build of aa6e745aba wrote.
  for (const [args, status, phase, failed] of [
    [['--Status', '--json', '--Phase', '7'], '--json', '7', []],
    [['--json', 'v', '--Status', 'done'], 'done', '3', ['json']],
    [['--Status', 'done', '--json'], 'done', '3', []],
    [['--Status', '--json'], '--json', '3', []],
  ]) {
    test(`state patch ${args.join(' ')} keeps reading --json as a field name or value`, () => {
      const got = call(['state', 'patch', ...args]);
      assert.equal(got.exitCode, 0, got.stderr);
      assert.deepEqual(JSON.parse(got.stdout).failed, failed);
      const body = got.files['.planning/STATE.md'].split('\n');
      assert.ok(body.includes(`Status: ${status}`) && body.includes(`Phase: ${phase}`), got.files['.planning/STATE.md']);
    });
  }

  // A `--json` in the value slot of a flag, or before the subcommand, is not dropped.
  const refused = (argv, reason, named) => {
    test(`${argv.join(' ')} is refused and writes nothing`, () => {
      const got = call(argv);
      assert.notEqual(got.exitCode, 0, got.text);
      const body = lastJsonLine(got.stderr);
      assert.equal(body?.reason, reason, got.stderr);
      assert.ok(String(body.message).includes(named), got.stderr);
      assert.deepEqual(got.files, untouched());
    });
  };
  for (const [argv, reason, named] of [
    [['phases', 'clear', '--archive-version', '--json', 'v1.0', '--confirm'], USAGE, '"v1.0"'],
    [['roadmap', 'upgrade', '--convention', '--json', 'milestone-prefixed', '--apply'], USAGE, '"milestone-prefixed"'],
    [['phases', '--json', 'clear', '--confirm'], 'sdk_unknown_command', 'Unknown phases subcommand'],
    [['roadmap', '--json', 'upgrade', '--convention', 'milestone-prefixed', '--apply'], 'sdk_unknown_command', 'Unknown roadmap subcommand'],
    [['phase', 'add-batch', '--descriptions', '["x"]', '--json'], USAGE, '--json'],
    [['audit-uat', 'run', '--json'], USAGE, '--json'],
    // A `phases list` filter with no value used to read as "no filter" once the `--json` was dropped.
    [['phases', 'list', '--phase'], USAGE, '--phase'],
    [['phases', 'list', '--type'], USAGE, '--type'],
    [['phases', 'list', '--phase', '--json'], USAGE, '--phase'],
    [['phases', 'list', '--type', '--json'], USAGE, '--type'],
    [['phases', 'list', '--phase', '--include-archived'], USAGE, '--phase'],
  ]) refused(argv, reason, named);

  // An empty filter value is what a caller may pass for an unset shell variable: no filter.
  for (const empty of [['--phase', ''], ['--phase='], ['--type', ''], ['--type=']]) {
    test(`phases list ${empty.join(' ') || "''"} (empty) lists as phases list does`, () => {
      const got = call(['phases', 'list', ...empty]);
      assert.equal(got.exitCode, 0, got.stderr);
      assert.equal(got.text, call(['phases', 'list']).text);
    });
  }

  for (const [flag, value] of [['--phase', '3'], ['--type', 'plans']]) {
    test(`phases list ${flag}=${value} filters as ${flag} ${value} does`, () => {
      const got = call(['phases', 'list', `${flag}=${value}`]);
      assert.equal(got.exitCode, 0, got.stderr);
      assert.equal(got.text, call(['phases', 'list', flag, value]).text);
    });
  }

  for (const verb of verbs) {
    if (OWN_JSON.includes(verb) || verb === 'init.quick' || verb === 'state.patch') continue;
    const head = verb.split('.');
    const rest = ARGV[verb] ?? [];
    if (REFUSES_JSON.includes(verb)) {
      test(`${verb} refuses --json, naming it`, () => {
        const got = call([...head, ...rest, '--json']);
        assert.notEqual(got.exitCode, 0, got.text);
        assert.ok(String(lastJsonLine(got.stderr)?.message).includes('--json'), got.stderr);
      });
      continue;
    }
    test(`${verb} answers --json after the subcommand as it answers without it`, () => {
      const plain = call([...head, ...rest]);
      if (WRITERS.includes(verb)) assert.notDeepEqual(plain.files, untouched(), 'the fixture no longer makes it write');
      for (const argv of [[...head, ...rest, '--json'], [...head, '--json', ...rest]]) {
        const got = call(argv);
        assert.deepEqual([got.exitCode, got.text, got.files], [plain.exitCode, plain.text, plain.files], argv.join(' '));
      }
    });
  }
});

// ─── every call that docs/ and capabilities/ write parses ──────────────────

/**
 * A scan that finds fewer calls under docs/ than this has gone blind. It sits below the 895 found
 * when it was set, so that removing a documented call or two does not turn the test red.
 * lint-shipped-contract holds its own floors for the other shipped files.
 */
const DOCS_CALL_FLOOR = 840;
// `file variable` pairs whose flags the scan cannot know: a flag bundle the document never
// assigns a literal value. A new pair fails the test, so its flags get checked by hand.
const UNRESOLVED_BUNDLES = [];
// The calls that code makes (hooks/), in the form they pass.
const CODE_CALLS = [
  ['state', 'record-session', '--stopped-at', 'here', '--session', 's', '--role', 'r', '--role-id', 'r1'],
  ['state', 'session-resume', '--handoff', 'h.md', '--session', 's', '--role-id', 'r1', '--action', 'resume'],
];
// `intel bogus-sub` is the unknown-subcommand example of docs/json-errors.md.
const NAMED_NOT_CALLED = ['intel bogus-sub'];

function refusal(argv) {
  const verb = registryKey(argv);
  if (verb === undefined) return 'no declared verb';
  const result = parseNamedArgs(argv, CLI_SURFACE[verb]);
  return result.ok ? null : result.reason;
}

/** The flags of `argv` that its verb does not declare. A verb whose words are free (`rest`) takes any. */
function unknownFlags(argv) {
  const spec = CLI_SURFACE[registryKey(argv)];
  if (spec.positionals === 'rest') return [];
  const declared = ['valueFlags', 'booleanFlags', 'optionalValueFlags', 'listFlags', 'multiwordFlags', 'ignoredFlags']
    .flatMap((kind) => spec[kind] ?? []);
  return argv.filter((t) => t.startsWith('--') && !declared.includes(t.slice(2).split('=')[0]));
}

describe('#6088 the calls of docs/ and capabilities/', () => {
  const { calls, unresolved } = shippedVerbCalls(path.join(__dirname, '..'));

  test(`the scan finds at least ${DOCS_CALL_FLOOR} calls under docs/`, () => {
    const written = calls.filter((c) => !c.variant && !c.mention && c.file.startsWith('docs/')).length;
    assert.ok(written >= DOCS_CALL_FLOOR, `found ${written}`);
  });

  test('every flag the docs name on a verb without the binary is one the verb takes', () => {
    const mentions = calls.filter((c) => c.mention);
    assert.ok(mentions.some((c) => c.argv.join(' ') === 'roadmap analyze --json'), 'the scan lost the mentions');
    assert.deepEqual(mentions.flatMap((c) => unknownFlags(c.argv).map((flag) => `${c.file}:${c.line} ${flag}`)), []);
  });

  test('every flag bundle has a literal value to check', () => {
    assert.deepEqual(unresolved, UNRESOLVED_BUNDLES);
  });

  test('none is refused by the declared spec, with each optional flag left off or written out', () => {
    const refused = calls
      .filter((c) => !c.mention && !NAMED_NOT_CALLED.includes(c.argv.join(' ')))
      .map((c) => ({ at: `${c.file}:${c.line}`, argv: c.argv.join(' '), why: refusal(c.argv) }))
      .filter((c) => c.why !== null);
    assert.deepEqual(refused, []);
  });

  test('the calls made from code are not refused', () => {
    assert.deepEqual(CODE_CALLS.map(refusal), CODE_CALLS.map(() => null));
  });
});

// ─── the scan writes out every optional flag (helpers/shipped-verb-calls) ───

/** The scan of one document: the argv of each optional-flag variant, and the unresolved bundles. */
function scanOf(lines) {
  const root = createTempProject();
  try {
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'a.md'), ['```bash', ...lines, '```', ''].join('\n'));
    const { calls, unresolved } = shippedVerbCalls(root);
    return { variants: calls.filter((c) => c.variant).map((c) => c.argv.join(' ')), unresolved };
  } finally {
    cleanup(root);
  }
}

describe('#6088 the shipped-call scan', () => {
  const CALL = 'gsd_run query init.execute-phase 1';
  const specimens = [
    ['a bundle that closes a substitution', ['X_PARAM="--wave 2"', `INIT=$(${CALL} $X_PARAM)`], ['init execute-phase 1 --wave 2'], []],
    ['a bundle in a quoted substitution', ['X_FLAG="--tdd"', `INIT="$(${CALL} $X_FLAG)"`], ['init execute-phase 1 --tdd'], []],
    ['a bundle built with +=', ['X_FLAGS=""', 'X_FLAGS+=" --tdd"', `${CALL} $X_FLAGS`], ['init execute-phase 1 --tdd'], []],
    ['a computed value beside a literal', ['X_FLAG="--tdd"', 'X_FLAG=$(pick)', `${CALL} $X_FLAG`], ['init execute-phase 1 --tdd'], ['docs/a.md X_FLAG']],
    ['a bundle never assigned', [`${CALL} $Y_FLAG`], [], ['docs/a.md Y_FLAG']],
    ['a quoted ${X:+"--flag"}', [`${CALL} \${X:+"--tdd"}`], ['init execute-phase 1 --tdd'], []],
    ['two echoes in one substitution', [`${CALL} $([ a ] && echo --tdd || echo --validate)`], ['init execute-phase 1 --tdd', 'init execute-phase 1 --validate'], []],
    ['a flag that only begins like a global one', [`${CALL} \${X:+--raw-x}`], ['init execute-phase 1 --raw-x'], []],
    ['a global flag', [`${CALL} \${X:+--raw}`], [], []],
    ['a flag and its value as two guarded expansions', [`${CALL} \${X:+--wave} \${X:+"$X"}`], ['init execute-phase 1 --wave 3'], []],
    // Only `:+` on both sides with a quoted value adds both together for every X; otherwise the flag can stand alone.
    ['a guarded flag beside an unquoted value', [`${CALL} \${X:+--wave} \${X:+$X}`], ['init execute-phase 1 --wave'], []],
    ['a flag guarded by + beside a value guarded by :+', [`${CALL} \${X+--wave} \${X:+"$X"}`], ['init execute-phase 1 --wave'], []],
    ['a value guarded by + beside a flag guarded by :+', [`${CALL} \${X:+--wave} \${X+"$X"}`], ['init execute-phase 1 --wave'], []],
  ];
  test('reads the docs and their translations, but not the records under them', () => {
    const root = createTempProject();
    const put = (file, verb) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), `Run \`gsd-tools ${verb} [--json]\`.\n`);
    };
    try {
      put('docs/a.md', 'roadmap analyze');
      put('docs/ja-JP/how-to/b.md', 'roadmap validate');
      put('docs/adr/c.md', 'state load');
      put('docs/research/d.md', 'state json');
      put('docs/CHANGELOG.md', 'state sync');
      const calls = shippedVerbCalls(root).calls.map((c) => c.argv.join(' ')).sort();
      assert.deepEqual(calls, ['roadmap analyze --json', 'roadmap validate --json']);
    } finally {
      cleanup(root);
    }
  });

  /** The scan of one fenced document at `file`. */
  function scanAt(file, ...lines) {
    const root = createTempProject();
    try {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), ['```bash', ...lines, '```', ''].join('\n'));
      return shippedVerbCalls(root).calls;
    } finally {
      cleanup(root);
    }
  }
  const argvOf = (calls) => calls.map((c) => c.argv.join(' '));

  test('reads capabilities/, and no file that lint-shipped-contract reads', () => {
    const line = 'gsd_run query roadmap.analyze --nope # gsd-scan-ignore: #7854';
    for (const root of ['gsd-core', 'agents', 'commands', 'skills']) assert.deepEqual(argvOf(scanAt(`${root}/a.md`, line)), [], root);
    assert.deepEqual(argvOf(scanAt('capabilities/a.md', line)), ['roadmap analyze --nope']);
  });

  test('reads every verb of the registry', () => {
    const verbs = Object.keys(CLI_SURFACE).map((verb) => `${verb.replaceAll('.', ' ')} --zz`);
    assert.deepEqual(argvOf(scanAt('docs/a.md', ...verbs.map((verb) => `gsd-tools ${verb}`))), verbs);
  });

  test('progress is read with the spec of progress bar, in each form', () => {
    const calls = scanAt('docs/a.md', 'gsd-tools progress json', 'gsd-tools progress --json');
    assert.deepEqual(calls.map((c) => [registryKey(c.argv), c.mention]), [['progress.bar', false], ['progress.bar', false]]);
  });

  test('a verb with nothing after it is a mention, also in a diagram', () => {
    const calls = scanAt('docs/a.md', 'gsd-tools query research-plan   ← the plan', 'gsd-tools query research-store (put)');
    assert.deepEqual(calls.map((c) => c.mention), [true, true]);
  });

  test('a flag that no verb has, such as commit --respect-staged, is refused', () => {
    const [call] = scanAt('docs/a.md', 'gsd-tools commit <message> [--amend] [--respect-staged]');
    assert.match(refusal(call.argv), /--respect-staged/);
  });

  test('a usage form passes both of two bracketed flags, and every flag after a choice of values', () => {
    const lines = ['gsd-tools milestone complete <v> (--confirm | --dry-run) [--force]', 'gsd-tools phases list --type a|b [--phase <N>]', 'gsd-tools phases list [--type a|b] [--include-archived]'];
    const root = createTempProject();
    try {
      fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs', 'a.md'), ['```bash', ...lines, '```', ''].join('\n'));
      assert.deepEqual(shippedVerbCalls(root).calls.map((c) => c.argv.join(' ')), [
        'milestone complete 3 --confirm --dry-run --force',
        'phases list --type a --phase 3',
        'phases list --type a --include-archived',
      ]);
    } finally {
      cleanup(root);
    }
  });

  // A table cell writes a pipe as `\|`; it renders as `|`, so a usage form there is read as anywhere else.
  test('a usage form in a table cell passes both flags of an escaped choice', () => {
    const root = createTempProject();
    try {
      fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs', 'a.md'), '| x | `gsd-tools capability set <id> [--on\\|--off]` |\n');
      assert.deepEqual(shippedVerbCalls(root).calls.map((c) => c.argv.join(' ')), ['capability set 3 --on --off']);
    } finally {
      cleanup(root);
    }
  });

  test('a family named without a verb, or with a placeholder for it, is not a call', () => {
    const lines = ['gsd-tools init', 'gsd-tools init <workflow> <phase>', 'gsd-tools state <update|patch>'];
    const root = createTempProject();
    try {
      fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs', 'a.md'), ['```bash', ...lines, 'gsd-tools audit-uat', '```', ''].join('\n'));
      assert.deepEqual(shippedVerbCalls(root).calls.map((c) => c.argv.join(' ')), ['audit-uat']);
    } finally {
      cleanup(root);
    }
  });

  for (const [form, lines, variants, unresolved] of specimens) {
    test(form, () => {
      assert.deepEqual(scanOf(lines), { variants, unresolved });
    });
  }
});

// ─── #6090: the last undeclared commands ───────────────────────────────────

// One call of every verb #6090 declares: the call, and whether a word too many is refused (a verb
// whose words are free text takes any number).
const FREE = true;
const LAST_VERBS = {
  'agent.classify-failure': null, // every token is the text
  'run-with-timeout': null, // every token belongs to the command it runs
  'capability.disable': [['capability', 'disable', 'zz-cap']],
  'capability.enable': [['capability', 'enable', 'zz-cap']],
  'capability.install': [['capability', 'install', './zz-no-such-capability']],
  'capability.list': [['capability', 'list']],
  'capability.outdated': [['capability', 'outdated']],
  'capability.remove': [['capability', 'remove', 'zz-cap']],
  'capability.set': [['capability', 'set', 'ui', '--gate', 'workflow.ui_safety_gate=false']],
  'capability.state': [['capability', 'state']],
  'capability.trust.list': [['capability', 'trust', 'list']],
  'capability.trust.revoke': [['capability', 'trust', 'revoke', 'zz-cap']],
  'capability.update': [['capability', 'update', 'zz-cap']],
  'docs-init': [['docs-init']],
  'estimate-calibrate': [['estimate-calibrate']],
  'estimate-calibration': [['estimate-calibration']],
  'estimate-check': [['estimate-check', '--tokens', '5']],
  'eval.score': [['eval', 'score', '--covered', '1', '--total', '2', '--infra', 'ok,ok,ok,ok,ok']],
  'extract-messages': [['extract-messages', 'zz-project']],
  'from-gsd2': [['from-gsd2', '--dry-run']],
  'gap-analysis': [['gap-analysis', '--phase-dir', '.planning/phases/03-gamma']],
  'generate-claude-md': [['generate-claude-md']],
  'generate-claude-profile': [['generate-claude-profile', '--analysis', 'analysis.json']],
  'generate-dev-preferences': [['generate-dev-preferences', '--analysis', 'analysis.json']],
  'generate-slug': [['generate-slug', 'one']],
  'git.base-branch': [['git', 'base-branch']],
  'intel.api-surface': [['intel', 'api-surface']],
  'intel.diff': [['intel', 'diff']],
  'intel.extract-exports': [['intel', 'extract-exports', 'a.js']],
  'intel.patch-meta': [['intel', 'patch-meta', 'a.json']],
  'intel.query': [['intel', 'query', 'term']],
  'intel.snapshot': [['intel', 'snapshot']],
  'intel.status': [['intel', 'status']],
  'intel.update': [['intel', 'update']],
  'intel.validate': [['intel', 'validate']],
  'planning.inspect': [['planning', 'inspect']],
  'profile-questionnaire': [['profile-questionnaire']],
  'profile-sample': [['profile-sample']],
  'requirements.mark-complete': [['requirements', 'mark-complete', 'REQ-01'], FREE],
  'requirements.ready-ids': [['requirements', 'ready-ids', PLAN_FILE, 'REQ-01'], FREE],
  'requirements.revert-phase': [['requirements', 'revert-phase', 'REQ-01'], FREE],
  'scan-sessions': [['scan-sessions']],
  'skill-manifest': [['skill-manifest', '--write']],
  'smart-entry': [['smart-entry']],
  'task.is-behavior-adding': [['task', 'is-behavior-adding', PLAN_FILE]],
  'task.resolve-content': [['task', 'resolve-content', '--plan', PLAN_FILE, '--task-id', 't1']],
  'windows.append': [['windows', 'append', '--kind', 'stub', '--phase', '3', '--description', 'd']],
  'windows.fixed': [['windows', 'fixed', '1']],
  'windows.status': [['windows', 'status']],
  'windows.waive': [['windows', 'waive', '1', 'reason']],
  'worktree.base-check': [['worktree', 'base-check']],
  'worktree.cleanup-wave': [['worktree', 'cleanup-wave', '--manifest', 'wave.json']],
  'worktree.create': [['worktree', 'create', '--manifest', 'wave.json', '--agent-id', 'a1', '--path', 'wt/a1',
    '--branch', 'zz-a1', '--base', 'HEAD', '--root', 'wt']],
  'worktree.reap-orphans': [['worktree', 'reap-orphans']],
  'worktree.record-agent': [['worktree', 'record-agent', '--manifest', 'wave.json', '--agent-id', 'a1', '--path', 'wt/a1',
    '--branch', 'zz-a1', '--base', 'HEAD']],
  'worktree.set-baseref': [['worktree', 'set-baseref']],
  'worktree.worker-complete': [['worktree', 'worker-complete', '--path', 'wt/a1', '--exit-code', '0']],
  'worktree.worker-record': [['worktree', 'worker-record', '--path', 'wt/a1', '--pid', '1', '--plan', '01',
    '--summary-path', 's.md']],
  'worktree.worker-status': [['worktree', 'worker-status', '--path', 'wt/a1']],
  'write-profile': [['write-profile', '--input', 'analysis.json']],
};

/** How a family refuses: a `windows` refusal has its own reason, a `worktree` one exits 2. */
function refusalOf(argv) {
  return {
    reason: argv[0] === 'windows' ? 'windows_usage' : USAGE,
    exitCode: argv[0] === 'worktree' ? 2 : 1,
  };
}

/**
 * A committed project with a home directory inside it, so that what a verb writes to either shows up
 * in `tree()`. Calls through `run` see that home.
 */
function lastVerbProject() {
  let root;
  let restoreHome;
  before(() => {
    root = fs.realpathSync(createTempProject());
    writeJsonFixture(root);
    fs.mkdirSync(path.join(root, 'home'));
    fs.writeFileSync(path.join(root, 'analysis.json'), '{"dimensions":{}}');
    fs.writeFileSync(path.join(root, 'wave.json'), '{"orchestrator_root":".","worktrees":[]}');
    withHome({ after: (restore) => { restoreHome = restore; } }, path.join(root, 'home'));
  });
  after(() => {
    restoreHome();
    cleanup(root);
  });
  const run = (argv) => runTools(['--json-errors', ...argv], root);
  return {
    run,
    tree: () => maskedTree(root),
    /** `argv` is refused in the family's way, the message holds `named`, and nothing is written. */
    refused(argv, named, expected = refusalOf(argv)) {
      const start = maskedTree(root);
      const r = run(argv);
      const body = lastJsonLine(r.stderr);
      assert.deepEqual(
        { exitCode: r.exitCode, reason: body?.reason },
        expected,
        `${argv.join(' ')}: ${r.stderr || r.stdout}`,
      );
      assert.ok(String(body.message).includes(named), `${argv.join(' ')}: ${body.message}`);
      assert.deepEqual(maskedTree(root), start, `${argv.join(' ')} wrote`);
    },
  };
}

// Heads that list their sub-verbs in a usage line instead of an "Available:" text.
const PIPE_LIST = /<([a-z]+(?:[-|][a-z]+)+)>/g;
const USAGE_LISTS = {
  'claude-orchestration': PIPE_LIST,
  review: PIPE_LIST,
  'review-lane': PIPE_LIST,
  'review-scope': /(?:review-scope <| \| )([a-z]+) --/g,
};
// The word after these heads is an output format, not a sub-verb.
const FORMAT_HEADS = new Set(['progress', 'stats']);

/**
 * The sub-verbs real dispatch names when it refuses an unknown one, as dotted names. A head with
 * declared sub-verbs that names none fails here, so the check cannot pass on an empty list.
 */
function dispatchedSubVerbs(run, keys = Object.keys(CLI_SURFACE)) {
  const heads = [...new Set(verbUniverse().map((v) => v.split('.')[0]))].map((h) => [h]);
  return [...heads, ['capability', 'trust']].flatMap((head) => {
    const name = head.join('.');
    if (FORMAT_HEADS.has(name)) return [];
    const { stderr } = run([...head, 'zz-nope']);
    const available = /Available:([^"\\]*)/.exec(stderr);
    const listed = available
      // `run (default, …)` is the head itself, called without a sub-verb.
      ? available[1].replace(/\w+ \(default[^)]*\)/g, '').split(',')
      : [...stderr.matchAll(USAGE_LISTS[name] ?? /(?!)/g)].flatMap((m) => m[1].split('|'));
    const subs = listed.map((sub) => sub.trim().split(/[\s.]/)[0]).filter(Boolean);
    assert.ok(
      subs.length > 0 || !keys.some((k) => k.startsWith(`${name}.`)),
      `${name} has declared sub-verbs and names none when it refuses an unknown one: ${stderr}`,
    );
    return subs.map((sub) => `${name}.${sub}`);
  });
}

/**
 * The sub-verbs that neither have a key of their own nor belong to a verb declared as one word. A
 * declared verb that has declared sub-verbs covers only those.
 */
function uncovered(subVerbs, keys) {
  const declared = new Set(keys);
  const oneWord = (verb) => declared.has(verb) && !keys.some((k) => k.startsWith(`${verb}.`));
  return subVerbs.filter((sub) => !declared.has(sub) && !oneWord(sub.slice(0, sub.lastIndexOf('.'))));
}

describe('#6090 every dispatched sub-verb is declared', () => {
  const project = lastVerbProject();
  let dispatched;
  before(() => {
    dispatched = dispatchedSubVerbs(project.run);
  });

  test('the registry has a key for every sub-verb real dispatch names', () => {
    assert.ok(dispatched.includes('capability.trust.revoke') && dispatched.includes('intel.query'), dispatched.join(' '));
    assert.deepEqual(uncovered(dispatched, Object.keys(CLI_SURFACE)), []);
  });

  test('a sub-verb taken out of the registry is reported by name', () => {
    const without = [...Object.keys(CLI_SURFACE), ...dispatched].filter((k) => k !== 'intel.query' && k !== 'intel');
    assert.deepEqual(uncovered(dispatched, without), ['intel.query']);
  });

  test('a declared parent does not cover a sub-verb beside its declared ones', () => {
    assert.deepEqual(uncovered(['capability.trust.zz'], Object.keys(CLI_SURFACE)), ['capability.trust.zz']);
  });

  test('a family whose refusal names no sub-verb fails the check', () => {
    assert.throws(() => dispatchedSubVerbs(() => ({ stderr: 'Unknown subcommand' })), /names none/);
  });

  test('every verb listed for #6090 is declared, and is in the verb universe', () => {
    assert.deepEqual(Object.keys(LAST_VERBS).filter((v) => !Object.hasOwn(CLI_SURFACE, v)), []);
    assert.ok(verbUniverse().includes('run-with-timeout'), 'run-with-timeout is not in verbUniverse()');
  });

  test('the list of undeclared verbs is gone, from the registry and from the manifest', () => {
    assert.equal(require('../gsd-core/bin/lib/cli-surface.cjs').UNDECLARED_VERBS, undefined);
    assert.equal(Object.hasOwn(buildManifest(), 'undeclared'), false);
  });
});

describe('#6090 a flag or a word a verb does not take is refused before it does anything', () => {
  const project = lastVerbProject();
  for (const [verb, row] of Object.entries(LAST_VERBS)) {
    if (row === null) continue;
    const [argv, free] = row;
    test(`${verb} with an undeclared flag`, () => project.refused([...argv, SENTINEL], SENTINEL));
    if (!free) test(`${verb} with one word too many`, () => project.refused([...argv, 'zzword'], 'zzword'));
  }

  test('--task-content anywhere but first', () => {
    project.refused(['task', 'is-behavior-adding', PLAN_FILE, '--task-content', '<task/>'], '--task-content');
  });

  for (const [argv, exitCode] of [[['estimate-calibrate'], 64], [['worktree', 'set-baseref'], 2]]) {
    test(`--exit-contract=v2: ${argv.join(' ')} with an undeclared flag exits ${exitCode}`, () => {
      project.refused(['--exit-contract=v2', ...argv, SENTINEL], SENTINEL, { exitCode, reason: USAGE });
    });
  }
});

describe('#6090 a value flag given without its value is refused', () => {
  const project = lastVerbProject();
  // [verb, flag, a flag that follows it]
  for (const [verb, flag, next] of [
    ['scan-sessions', 'path', '--verbose'],
    ['extract-messages', 'limit', '--session'],
    ['profile-sample', 'limit', '--path'],
    ['write-profile', 'output', '--json'],
    ['profile-questionnaire', 'answers', '--json'],
    ['generate-dev-preferences', 'stack', '--json'],
    ['generate-claude-profile', 'output', '--global'],
    ['generate-claude-md', 'output', '--force'],
    ['windows.append', 'file', '--line'],
  ]) {
    const argv = [...LAST_VERBS[verb][0], `--${flag}`];
    test(`${verb} --${flag} last`, () => project.refused(argv, `Missing value for --${flag}`));
    test(`${verb} --${flag} ${next}`, () => project.refused([...argv, next], `Missing value for --${flag}`));
  }
});

describe('#6090 the forms of the verbs that read are refused', () => {
  const project = lastVerbProject();
  for (const flag of ['config-dir', 'runtime']) {
    test(`capability state --${flag} ""`, () => {
      project.refused(['capability', 'state', `--${flag}`, ''], `Missing value for --${flag}`);
    });
  }
  for (const flag of ['path', 'root']) {
    test(`worker-status --${flag} without a value, beside the other flag`, () => {
      const other = flag === 'path' ? 'root' : 'path';
      project.refused(['worktree', 'worker-status', `--${flag}`, `--${other}`, 'wt'], `Missing value for --${flag}`);
    });
  }
  test('task is-behavior-adding --task-content alone prints the usage', () => {
    project.refused(['task', 'is-behavior-adding', '--task-content'], 'Usage: task.is-behavior-adding');
  });
  test('workstream set <name> --clear says that --clear takes no name', () => {
    project.refused(['workstream', 'set', 'foo', '--clear'], '--clear takes no name');
  });
  test('windows append --zz=1 names --zz', () => {
    project.refused(['windows', 'append', '--zz=1'], 'Unknown flag: --zz');
    assert.doesNotMatch(project.run(['windows', 'append', '--zz=1']).stderr, /--zz=1/);
  });
  test('a control character from argv is shown escaped', () => {
    project.refused(['git', 'base-branch', 'a\u001b[2Jb'], 'a\\u001b[2Jb');
  });
});

describe('#6090 printableArg shows a value from argv', () => {
  // Read inside each test: the export does not exist before #6090.
  const shown = (value) => require('../gsd-core/bin/lib/io.cjs').printableArg(value);
  for (const [name, value, expected] of [
    ['a Windows path as it is', 'C:\\x', 'C:\\x'],
    ['a quote as it is', 'a"b', 'a"b'],
    ['a bidi character escaped', 'a\u202eb', 'a\\u202eb'],
    ['a backslash beside a control character, both escaped', 'C:\\x\u001b', 'C:\\\\x\\u001b'],
  ]) {
    test(name, () => assert.equal(shown(value), expected));
  }
});

describe('#6090 worktree base-check answers a bad value as a usage refusal', () => {
  const project = lastVerbProject();
  for (const [args, message] of [
    [['--mode', 'bogus'], '--mode must be harness-worktree or orchestrator-worktree, got "bogus"'],
    [['--mode'], '--mode must be harness-worktree or orchestrator-worktree, got null'],
    [['--observed-fork-base', 'abc'], '--observed-fork-base: '],
  ]) {
    test(`base-check ${args.join(' ')}: the message alone, exit 2`, () => {
      project.refused(['worktree', 'base-check', ...args], `worktree base-check: ${message}`);
      const r = project.run(['worktree', 'base-check', ...args]);
      assert.equal(/\n\s+at |worktree-base-ref/.test(r.stderr), false, r.stderr);
    });
  }
});

describe('#6090 state patch reads field and value pairs through the seam', () => {
  // Read inside each test: the export does not exist before #6090.
  const pairs = (args, from) => require('../gsd-core/bin/lib/command-arg-projection.cjs').fieldPairs(args, from);
  for (const [args, expected] of [
    [['state', 'patch'], {}],
    [['state', 'patch', '--Status'], {}],
    [['state', 'patch', '--Status', 'done', '--Phase'], { Status: 'done' }],
    [['state', 'patch', 'Status', 'done'], { Status: 'done' }],
    [['state', 'patch', '--Status', '--json', '--Phase', '7'], { Status: '--json', Phase: '7' }],
    [['state', 'patch', '--', 'v', '--Current Plan', ''], { 'Current Plan': '' }],
  ]) {
    test(args.slice(2).join(' ') || '(no tokens)', () => assert.deepEqual({ ...pairs(args, 2) }, expected));
  }
});

describe('#6090 shipped calls of the last declared commands', () => {
  // Whether a command is called at all: this asks the shipped texts too, and judges no call.
  const { calls } = shippedVerbCalls(path.join(__dirname, '..'),
    ['gsd-core', 'agents', 'commands', 'skills', 'capabilities', 'docs']);
  // No shipped file or doc calls these.
  const UNCALLED = ['estimate-calibration', 'extract-messages'];

  test('the scan finds a call of each command', () => {
    // A call of a verb with no argument is marked as a mention for the judging tests; it is still a
    // call of the command. A mention without the binary carries a flag, so it is not one of these.
    const made = calls.filter((c) => !c.mention || registryKey(c.argv) === c.argv.join('.'));
    const heads = new Set(made.map((c) => c.argv[0]));
    const expected = [...new Set(Object.keys(LAST_VERBS).map((v) => v.split('.')[0]))];
    assert.deepEqual(expected.filter((h) => !heads.has(h) && !UNCALLED.includes(h)), []);
  });
});
