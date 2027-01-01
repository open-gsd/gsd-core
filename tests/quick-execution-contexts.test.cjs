'use strict';

/**
 * #6533 (ADR-6178 increment 1): hooks that list `"quick"` in `executionContexts` (annotated) run in `/gsd-quick`
 * at `plan:pre` and `execute:post` with the quick context; `["phase"]` hooks never run on a quick path; the render,
 * the `quick-tasks-task-json` verb and the validator refuse what the ADR refuses.
 *
 * The capabilities are installed overlays under a temporary GSD_HOME and every check drives the real CLI or the
 * exported seam. The `#6534` tests cover the `discuss:*` and `verify:*` points, which a flag enables. The quick cells ship in a release after this
 * branch's base, so an overlay that declares their floor loads only on a host at it: `withHost` passes loadRegistry's
 * own `hostVersion` option.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, createTempDir, cleanup, runGsdToolsCaptured, TOOLS_PATH, TEST_ENV_BASE } = require('./helpers.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { quickHookCallLines, recordInvocations, evalAssignments, fenceLines, fenceShell, quote } = require('./helpers/quick-render-calls.cjs');
const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { resolveAtFileOutput, captureStdoutMaybeSync } = require('../gsd-core/bin/lib/io.cjs');
const loader = require('../gsd-core/bin/lib/capability-loader.cjs');
const validator = require('../gsd-core/bin/lib/capability-validator.cjs');
const registryGenerator = require('../scripts/gen-capability-registry.cjs');
const contractGenerator = require('../scripts/gen-loop-host-contract.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { QUICK_CELL_VERSIONS } = require('../gsd-core/bin/lib/quick-cell-versions.cjs');
const loopResolver = require('../gsd-core/bin/lib/loop-resolver.cjs');
const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

/** The first version of the shipped quick cells, from their table. */
const HOST_VERSION = QUICK_CELL_VERSIONS[0].since;
const FLOOR = `>=${HOST_VERSION}`;
/** Two minor versions after HOST_VERSION: the first version of a second host in the tests that pass their own cells in. */
const LATER_VERSION = HOST_VERSION.replace(/^(\d+)\.(\d+)\..*$/, (_, major, minor) => `${major}.${Number(minor) + 2}.0`);
const QUICK_ID = '260101-abc';
const SLUG = 'demo-task';
const BOTH = ['phase', 'quick'];

function withHost(fn) {
  const original = loader.loadRegistry;
  loader.loadRegistry = (options = {}) => original({ ...options, hostVersion: HOST_VERSION });
  try {
    return fn();
  } finally {
    loader.loadRegistry = original;
  }
}

/** The `commands` entries of the families that the command steps name: a step runs only a declared one (#7971). */
const commandFamilies = (steps = []) => [...new Set(steps.map((s) => s.ref.command.split(' ')[0]))]
  .map((family) => ({ family, module: 'router.cjs', router: 'run' }));
const manifest = (id, extra) => ({
  id,
  role: 'feature',
  version: '1.0.0',
  title: id,
  description: 'ADR-6178 fixture',
  tier: 'standard',
  requires: [],
  runtimeCompat: { supported: ['*'], unsupported: [] },
  skills: [],
  agents: [],
  hooks: [],
  config: {},
  steps: [],
  contributions: [],
  gates: [],
  commands: commandFamilies(extra.steps),
  ...extra,
});
const step = (point, command, executionContexts, more = {}) => ({
  point, ref: { command }, produces: [], consumes: [], onError: 'skip', ...(executionContexts ? { executionContexts } : {}), ...more,
});
const contribution = (point, into, inline, executionContexts) => ({
  point, into, produces: [], consumes: [], fragment: { inline }, ...(executionContexts ? { executionContexts } : {}),
});
const gate = (point, query, executionContexts, more = {}) => ({
  point, check: { query }, blocking: false, onError: 'skip', ...(executionContexts ? { executionContexts } : {}), ...more,
});

const ANNOTATED = manifest('quick-demo', {
  engines: { gsd: FLOOR },
  steps: [step('plan:pre', 'demo plan-pre', BOTH), step('execute:post', 'demo execute-post', BOTH)],
  contributions: [contribution('plan:pre', 'planner', 'ANNOTATED PLANNER FRAGMENT', BOTH)],
  gates: [gate('plan:pre', 'demo-plan-gate', BOTH), gate('execute:post', 'demo-post-gate', BOTH, { blocking: true, onError: 'halt' })],
});
const QUICK_ONLY = manifest('quick-only', {
  engines: { gsd: FLOOR },
  steps: [step('execute:post', 'only execute-post', ['quick'])],
});
const PHASE_ONLY = manifest('phase-only', {
  steps: [step('execute:post', 'phase execute-post', ['phase'])],
  contributions: [contribution('plan:pre', 'planner', 'PHASE-ONLY FRAGMENT', ['phase'])],
});
/** One capability per `executionContexts` value, each with a step that takes reviewer lanes. */
const LANE_STEPS = [['lanes-none', undefined], ['lanes-both', BOTH], ['lanes-quick', ['quick']], ['lanes-phase', ['phase']]].map(([id, contexts]) => manifest(id, {
  engines: { gsd: FLOOR },
  steps: [step('execute:post', `${id} execute-post`, contexts, { supportsReviewerLanes: true })],
}));
const LEGACY = manifest('legacy-demo', {
  steps: [step('execute:post', 'legacy execute-post')],
  contributions: [contribution('plan:pre', 'planner', 'LEGACY FRAGMENT')],
});
const FIXTURE_IDS = new Set([ANNOTATED.id, QUICK_ONLY.id, PHASE_ONLY.id, LEGACY.id]);

let project;
let taskDir;
let homeAll;
let homeUnannotated;
let homeLanes;

function installHome(prefix, manifests) {
  const home = createTempDir(prefix);
  for (const m of manifests) {
    const dir = path.join(home, '.gsd', 'capabilities', m.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'capability.json'), JSON.stringify(m));
  }
  return home;
}

function cli(argv, { home = homeAll, stdin, cwd = project } = {}) {
  return withHost(() => require(TOOLS_PATH).runCliSync({ argv, cwd, env: { ...process.env, ...TEST_ENV_BASE, GSD_HOME: home }, stdin }));
}

/** The typed error payload of a call that must fail with nothing on stdout. */
function refusal(argv, options = { stdin: 'demo task' }) {
  const label = argv.join(' ');
  const r = cli([...argv.filter((a) => a !== '--json-errors'), '--json-errors'], options);
  assert.notEqual(r.exitCode, 0, label);
  assert.equal(r.stdout, '', label);
  return JSON.parse(r.stderr.trim().split('\n').pop());
}

function json(r, label) {
  assert.equal(r.exitCode, 0, `${label}: ${r.stderr}`);
  return JSON.parse(resolveAtFileOutput(r.stdout.trim()));
}

const ours = (hooks) => hooks.filter((h) => FIXTURE_IDS.has(h.capId));
const names = (hooks) => ours(hooks).map((h) => `${h.capId}:${h.kind}`).sort();
const listing = (dir) => fs.readdirSync(dir).sort();
const posix = (p) => p.split(path.sep).join('/');

/** Point this process's GSD_HOME at `home` until the test ends. */
function useGsdHome(t, home) {
  const saved = process.env.GSD_HOME;
  t.after(() => {
    if (saved === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = saved;
  });
  process.env.GSD_HOME = home;
}

function inProcess(point, options, home = homeAll) {
  const saved = process.env.GSD_HOME;
  process.env.GSD_HOME = home;
  try {
    return withHost(() => loopResolver.resolveActiveHooksForPoint(resolveProjectContext(project), point, options));
  } finally {
    if (saved === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = saved;
  }
}

before(() => {
  project = createTempProject('gsd-6533-ctx-');
  fs.writeFileSync(path.join(project, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  taskDir = path.join(project, '.planning', 'quick', `${QUICK_ID}-${SLUG}`);
  fs.mkdirSync(taskDir, { recursive: true });
  homeAll = installHome('gsd-6533-home-all-', [ANNOTATED, QUICK_ONLY, PHASE_ONLY, LEGACY]);
  homeUnannotated = installHome('gsd-6533-home-plain-', [PHASE_ONLY, LEGACY]);
  homeLanes = installHome('gsd-6533-home-lanes-', LANE_STEPS);
});

after(() => {
  cleanup(project);
  cleanup(homeAll);
  cleanup(homeUnannotated);
  cleanup(homeLanes);
});

describe('#6533 the context filter of resolveActiveHooksForPoint (ADR-6178 D1)', () => {
  test('control: every fixture capability loads, so the unqualified phase render sees the hooks that run in the phase loop', () => {
    assert.ok(names(inProcess('execute:post', {}).activeHooks).includes('quick-demo:step'));
  });

  test('the default (phase) result holds unannotated, ["phase"] and ["phase","quick"] hooks and never a ["quick"] hook', () => {
    assert.deepEqual(names(inProcess('execute:post', {}).activeHooks),
      ['legacy-demo:step', 'phase-only:step', 'quick-demo:gate', 'quick-demo:step']);
  });

  test('context quick holds only the hooks that list "quick"', () => {
    assert.deepEqual(names(inProcess('execute:post', { context: 'quick' }).activeHooks),
      ['quick-demo:gate', 'quick-demo:step', 'quick-only:step']);
  });

  test('context quick-legacy holds only unannotated hooks', () => {
    assert.deepEqual(names(inProcess('execute:post', { context: 'quick-legacy' }).activeHooks), ['legacy-demo:step']);
    assert.deepEqual(names(inProcess('plan:pre', { context: 'quick-legacy' }).activeHooks), ['legacy-demo:contribution']);
  });

  test('context quick-batch-legacy holds unannotated and annotated hooks, never a ["phase"] one', () => {
    assert.deepEqual(names(inProcess('plan:pre', { context: 'quick-batch-legacy' }).activeHooks),
      ['legacy-demo:contribution', 'quick-demo:contribution', 'quick-demo:gate', 'quick-demo:step']);
  });

  test('an unknown context is refused', () => {
    assert.throws(() => inProcess('plan:pre', { context: 'quick-batch' }));
  });

  test('annotating a hook adds no key to its activeHooks entry', () => {
    const keys = (context, capId) => Object.keys(inProcess('execute:post', { context }).activeHooks
      .find((h) => h.capId === capId && h.kind === 'step')).sort();
    assert.deepEqual(keys('quick', 'quick-demo'), keys('quick-legacy', 'legacy-demo'));
  });

  test('parity: the generator accepts exactly the --context values the render does', () => {
    assert.deepEqual([...contractGenerator.QUICK_CONTEXTS].sort(), [...loopResolver.RENDER_CONTEXT_VALUES].sort());
  });
});

describe('#6533 loop render-hooks --context (ADR-6178 D1, D3)', () => {
  const quickArgs = (point, id = QUICK_ID, modes = 'none') => ['loop', 'render-hooks', point, '--context', 'quick', '--quick', id, '--quick-modes', modes, '--raw'];

  test('with no annotated hook at the point it returns the empty envelope with quickContext null, also for a task with no directory', () => {
    for (const id of [QUICK_ID, '260101-zzz']) {
      const envelope = json(cli(quickArgs('execute:post', id), { home: homeUnannotated }), `no annotated hook, ${id}`);
      assert.deepEqual(envelope.activeHooks, []);
      assert.equal(envelope.rendered, '_No active hooks at execute:post._');
      assert.equal(envelope.quickContext, null);
    }
  });

  test('with an annotated hook it returns the hooks listing "quick" and the quick context object', () => {
    const envelope = json(cli(quickArgs('execute:post', QUICK_ID, 'discuss,validate')), 'annotated');
    assert.deepEqual(names(envelope.activeHooks), ['quick-demo:gate', 'quick-demo:step', 'quick-only:step']);
    assert.deepEqual(envelope.quickContext, {
      quick_id: QUICK_ID,
      task_dir: posix(fs.realpathSync(taskDir)),
      task_file: null,
      cwd: posix(fs.realpathSync(project)),
      modes: ['discuss', 'validate'],
      batch_id: null,
      planning: null,
      items: null,
    });
  });

  test('task_file names <quick_id>-TASK.json when it exists, and the render never reads it', (t) => {
    const file = path.join(taskDir, `${QUICK_ID}-TASK.json`);
    t.after(() => cleanup(file));
    fs.writeFileSync(file, 'not json: the render must not read it');
    const envelope = json(cli(quickArgs('plan:pre')), 'with TASK.json');
    assert.equal(envelope.quickContext.task_file, posix(fs.realpathSync(file)));
    assert.deepEqual(envelope.quickContext.modes, []);
  });

  test('refuses an unknown context, quick flags without --context quick, and --context quick without them', () => {
    const refused = [
      ['loop', 'render-hooks', 'plan:pre', '--context', 'phase', '--raw'],
      ['loop', 'render-hooks', 'plan:pre', '--context', '$LEGACY_CONTEXT', '--raw'],
      ['loop', 'render-hooks', 'plan:pre', '--quick', QUICK_ID, '--quick-modes', 'none', '--raw'],
      ['loop', 'render-hooks', 'plan:pre', '--context', 'quick-legacy', '--quick', QUICK_ID, '--raw'],
      ['loop', 'render-hooks', 'plan:pre', '--context', 'quick-batch-legacy', '--quick-modes', 'none', '--raw'],
      ['loop', 'render-hooks', 'plan:pre', '--context', 'quick', '--quick-modes', 'none', '--raw'],
      ['loop', 'render-hooks', 'plan:pre', '--context', 'quick', '--quick', QUICK_ID, '--raw'],
    ];
    for (const argv of refused) assert.equal(refusal(argv).reason, 'usage', argv.join(' '));
  });

  test('refuses a malformed quick id or mode set, with or without annotated hooks', () => {
    for (const id of ['26011-abc', '-260101-abc', '260101-ABC', '260101-abcd', '../260101-abc']) {
      assert.equal(refusal(quickArgs('plan:pre', id)).reason, 'usage', id);
      assert.equal(refusal(quickArgs('plan:pre', id), { home: homeUnannotated }).reason, 'usage', `${id} without annotated hooks`);
    }
    for (const modes of ['', 'full', 'validate,discuss', 'discuss,discuss', 'discuss, research', 'none,discuss']) {
      assert.equal(refusal(quickArgs('plan:pre', QUICK_ID, modes)).reason, 'usage', JSON.stringify(modes));
    }
  });

  test('with an annotated hook, a task with no directory or with two is a render error', (t) => {
    assert.equal(refusal(quickArgs('plan:pre', '260101-zzz')).reason, 'quick_task_dir_not_found');
    const twin = path.join(project, '.planning', 'quick', `${QUICK_ID}-twin`);
    t.after(() => cleanup(twin));
    fs.mkdirSync(twin);
    assert.equal(refusal(quickArgs('plan:pre')).reason, 'quick_task_dir_ambiguous');
  });
});

describe('#6533 a quick task directory that cannot be read is an error with its code, never a missing task (ADR-6178 D3)', () => {
  const RENDER = ['loop', 'render-hooks', 'plan:pre', '--context', 'quick', '--quick', QUICK_ID, '--quick-modes', 'none', '--raw'];
  const VERB = ['quick-tasks-task-json', '--quick-id', QUICK_ID, '--quick-modes', 'none', '--raw'];
  // The path the commands read: they resolve the project root, and macOS's temp directory is a link.
  const quickRoot = () => fs.realpathSync(path.dirname(taskDir));
  /** Make `method` fail with `code` for the one path `target()`. */
  const failOn = (t, method, target, code) => {
    const real = fs[method];
    const same = path.resolve(target);
    t.mock.method(fs, method, function (p, ...rest) {
      if (path.resolve(String(p)) === same) throw Object.assign(new Error(`${code}: ${method}`), { code });
      return real.call(fs, p, ...rest);
    });
  };

  for (const [name, argv] of [['the render', RENDER], ['quick-tasks-task-json', VERB]]) {
    for (const code of ['EACCES', 'EIO', 'ENOTDIR']) {
      test(`${name}: ${code} on the quick directory is reported with that code, and nothing is written`, (t) => {
        failOn(t, 'readdirSync', quickRoot(), code);
        const { reason, code: reported } = refusal(argv);
        assert.deepEqual({ reason, reported }, { reason: 'quick_task_unreadable', reported: code });
        t.mock.restoreAll();
        assert.deepEqual(listing(taskDir), []);
      });
    }

    test(`${name}: control: a quick directory that does not exist is a missing task, with no error code`, (t) => {
      failOn(t, 'readdirSync', quickRoot(), 'ENOENT');
      const payload = refusal(argv);
      assert.equal(payload.reason, 'quick_task_dir_not_found');
      assert.equal('code' in payload, false);
    });
  }

  test('the render: a TASK.json that cannot be examined is reported with its code, not as a task with no file', (t) => {
    const real = fs.realpathSync(taskDir);
    failOn(t, 'statSync', path.join(real, `${QUICK_ID}-TASK.json`), 'EACCES');
    const { reason, code } = refusal(RENDER);
    assert.deepEqual({ reason, code }, { reason: 'quick_task_unreadable', code: 'EACCES' });
  });

  test('a quick directory without read permission is reported with EACCES', {
    skip: process.platform === 'win32' ? 'Windows has no POSIX directory permissions'
      : process.getuid() === 0 ? 'root reads every directory' : false,
  }, (t) => {
    const mode = fs.statSync(quickRoot()).mode;
    t.after(() => fs.chmodSync(quickRoot(), mode));
    fs.chmodSync(quickRoot(), 0o000);
    for (const argv of [RENDER, VERB]) assert.equal(refusal(argv).code, 'EACCES', argv[0]);
  });

  // A line break and ESC, in a folder name.
  const ODD = 'a\n\u001b[31m';
  const oddName = process.platform === 'win32' ? 'a Windows folder name cannot hold these characters' : false;
  /** A project of its own, removed after the test. */
  const oddProject = (t, prefix = 'gsd-7976-quick-') => {
    const odd = createTempProject(prefix);
    t.after(() => cleanup(odd));
    fs.writeFileSync(path.join(odd, '.planning', 'ROADMAP.md'), '# Roadmap\n');
    return odd;
  };
  /** `argv` in `cwd` fails with `reason`, and its message shows ODD escaped. Returns the payload. */
  const escapedIn = (cwd, argv, reason) => {
    const payload = refusal(argv, { stdin: 'demo task', cwd });
    assert.equal(payload.reason, reason);
    assert.ok(!payload.message.includes('\n') && !payload.message.includes('\u001b'), JSON.stringify(payload.message));
    assert.ok(payload.message.includes('\\n') && payload.message.includes('\\u001b'), payload.message);
    return payload;
  };

  test('a project folder name with a line break and ESC is shown escaped when no task folder matches (#7976)', { skip: oddName }, (t) => {
    const odd = oddProject(t, `gsd-7976-${ODD}-`);
    for (const argv of [RENDER, VERB]) {
      assert.match(escapedIn(odd, argv, 'quick_task_dir_not_found').message, /expected exactly one directory/, argv[0]);
    }
  });

  test('a task folder that can be listed but not entered is unreadable, with its name escaped (#7976)', {
    skip: oddName || (process.getuid() === 0 ? 'root enters every directory' : false),
  }, (t) => {
    const odd = oddProject(t);
    const root = path.join(odd, '.planning', 'quick');
    fs.mkdirSync(path.join(root, `${QUICK_ID}-${ODD}`), { recursive: true });
    const mode = fs.statSync(root).mode;
    fs.chmodSync(root, 0o400);
    // Restore here, not in t.after: those hooks run in the order of registration, so the removal of the
    // project by oddProject would run first and fail on this folder.
    try {
      for (const argv of [RENDER, VERB]) assert.equal(escapedIn(odd, argv, 'quick_task_unreadable').code, 'EACCES', argv[0]);
    } finally {
      fs.chmodSync(root, mode);
    }
  });

  test('a task folder name with a line break and ESC is shown escaped in each message with its path (#7976)', { skip: oddName }, (t) => {
    const odd = oddProject(t);
    const dir = path.join(odd, '.planning', 'quick', `${QUICK_ID}-${ODD}`);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(fs.realpathSync(dir), `${QUICK_ID}-TASK.json`);
    const escaped = (argv, reason) => escapedIn(odd, argv, reason);
    t.mock.method(fs, 'renameSync', (from, to) => {
      throw Object.assign(new Error(`EXDEV: rename '${from}' -> '${to}'`), { code: 'EXDEV' });
    });
    escaped(VERB, 'quick_task_write_failed');
    t.mock.restoreAll();
    fs.writeFileSync(file, 'an earlier write');
    escaped(VERB, 'quick_task_file_exists');
    failOn(t, 'statSync', file, 'EACCES');
    escaped(RENDER, 'quick_task_unreadable');
  });
});

describe('#6533 a gate\'s check in a quick task (ADR-6178 D3)', () => {
  const QUICK_FLAGS = ['--quick', QUICK_ID, '--quick-modes', 'none'];
  // The launcher that owns the verb (ADR-7874 D7): the other one refuses it before it reads a flag.
  const check = (query, ...rest) => withHost(() => runGsdToolsCaptured(['check', query, ...rest, '--raw'], project, { GSD_HOME: homeUnannotated }));
  // Every core check verb of the registry but `evaluation-scope`, which resolves --quick itself, and `predicate`, below.
  // The router also reads a dot in a check name as a hyphen, so two dotted spellings stand beside them.
  const QUERIES = Object.keys(CLI_SURFACE)
    .filter((verb) => verb.startsWith('check.') && !['check.evaluation-scope', 'check.predicate'].includes(verb))
    .map((verb) => verb.slice('check.'.length))
    .concat('tdd.review-checkpoint', 'verify.schema-drift');

  test('a core check query refuses the quick flags and delivers no verdict: a quick id is never read as a phase', () => {
    assert.ok(QUERIES.includes('phase-not-started') && QUERIES.includes('decision-format'), 'the registry names the check verbs');
    for (const query of QUERIES) {
      for (const flags of [QUICK_FLAGS, [`--quick=${QUICK_ID}`], ['--quick-modes', 'none'], ['--quick-modes=none']]) {
        const r = check(query, ...flags);
        assert.notEqual(r.exitCode, 0, `${query} ${flags.join(' ')}`);
        assert.equal(r.stdout, '', `${query} ${flags.join(' ')} printed a verdict`);
        assert.match(r.stderr, /does not answer for a quick task/, `${query} ${flags.join(' ')}`);
      }
    }
  });

  test('control: without the quick flags a phase check answers as before', () => {
    assert.equal(json(check('tdd.review-checkpoint', '01'), 'tdd.review-checkpoint 01').block, false);
  });

  test('a predicate gate runs with no phase and no quick identity, and refuses the quick flags', () => {
    const predicate = JSON.stringify({ kind: 'command-exit-zero', command: 'test -z "$GSD_GATE_PHASE_NUMBER$GSD_GATE_PHASE_DIR$GSD_GATE_PHASE_REQ_IDS" && ! env | grep -q "^GSD_GATE_QUICK"' });
    assert.equal(json(check('predicate', '--predicate', predicate), 'predicate').block, false);
    const refused = check('predicate', '--predicate', predicate, ...QUICK_FLAGS);
    assert.notEqual(refused.exitCode, 0);
    assert.equal(refused.stdout, '');
  });

  test('the dispatch reference names the launcher that runs a predicate check', () => {
    const reference = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'references', 'loop-hook-dispatch.md'), 'utf8');
    const named = [...reference.split(/^## Quick tasks$/m)[1].matchAll(/`(\w+) check predicate`/g)].map((m) => m[1]);
    assert.deepEqual(named, [CLI_SURFACE['check.predicate'].launcher]);
  });
});

describe('#6533 quick-tasks-task-json (ADR-6178 D3)', () => {
  const taskJson = (modes = 'none', id = QUICK_ID) => ['quick-tasks-task-json', '--quick-id', id, '--quick-modes', modes, '--raw'];
  const taskFiles = () => listing(taskDir).filter((f) => f.startsWith(`${QUICK_ID}-`));
  const clear = () => { for (const f of taskFiles()) cleanup(path.join(taskDir, f)); };

  // A `.git` folder is a place that `gsd_run` never writes to, also below the temporary folder (#7875).
  for (const [name, folder, written] of [['refuses a quick directory linked into a .git folder', '.git', false], ['control: writes through a link to an ordinary folder', 'store', true]]) {
    test(`gsd_run ${name}`, (t) => {
      const linked = createTempProject('gsd-6533-linked-');
      t.after(() => cleanup(linked));
      const target = path.join(linked, folder, 'quick');
      const task = path.join(target, `${QUICK_ID}-demo`);
      fs.mkdirSync(task, { recursive: true });
      fs.symlinkSync(target, path.join(linked, '.planning', 'quick'), 'junction');
      for (const stdin of ['demo task', 'x'.repeat(17 * 1024)]) {
        const r = cli([...taskJson(), '--json-errors'], { stdin, cwd: linked });
        if (written) {
          assert.equal(json(r, name).task_file, posix(path.join(fs.realpathSync(task), `${QUICK_ID}-TASK.json`)));
          fs.unlinkSync(path.join(task, `${QUICK_ID}-TASK.json`));
        } else {
          assert.notEqual(r.exitCode, 0);
          const { reason, message } = JSON.parse(r.stderr);
          assert.equal(reason, 'quick_task_write_failed');
          // The refusal keeps its line break: the command stands on a line of its own (#7976).
          assert.match(message, /use:\n {2}gsd_exec /);
          assert.deepEqual(listing(task), []);
        }
      }
    });
  }

  test('writes nothing and returns written:false when no enabled quick cell has an active annotated hook', () => {
    clear();
    for (const modes of ['none', 'discuss,research,validate']) {
      const result = json(cli(taskJson(modes), { home: homeUnannotated, stdin: 'demo task' }), modes);
      assert.deepEqual(result, { written: false, task_file: null, scheduled: 0 });
      assert.deepEqual(taskFiles(), []);
    }
  });

  test('with no annotated hook, two directories for the id do not stop the task; with one, they do', (t) => {
    clear();
    const twin = path.join(project, '.planning', 'quick', `${QUICK_ID}-twin`);
    t.after(() => cleanup(twin));
    fs.mkdirSync(twin);
    const result = json(cli(taskJson(), { home: homeUnannotated, stdin: 'demo task' }), 'id collision, unannotated');
    assert.deepEqual(result, { written: false, task_file: null, scheduled: 0 });
    assert.equal(refusal(taskJson()).reason, 'quick_task_dir_ambiguous');
    assert.deepEqual([...taskFiles(), ...listing(twin)], []);
  });

  test('a TASK.json already in the directory does not stop a task with no annotated hook, and is left as it was', (t) => {
    clear();
    const file = path.join(taskDir, `${QUICK_ID}-TASK.json`);
    t.after(() => cleanup(file));
    fs.writeFileSync(file, 'an earlier write');
    assert.equal(json(cli(taskJson(), { home: homeUnannotated, stdin: 'demo task' }), 'replay').written, false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'an earlier write');
  });

  test('only the quick host\'s cells whose mode the set enables schedule a hook (cells passed in)', (t) => {
    t.after(clear);
    useGsdHome(t, homeAll);
    const cell = (host, kind, mode) => ({ host, point: 'execute:post', kind, into: null, mode });
    const run = (modes, cells) => {
      clear();
      return JSON.parse(captureStdoutMaybeSync(() => withHost(() => loopResolver.cmdQuickTasksTaskJson(
        resolveProjectContext(project), { quickId: QUICK_ID, quickModes: modes, readDescription: () => 'demo task' }, true, cells))));
    };
    const none = { written: false, task_file: null, scheduled: 0 };
    // execute:post holds two annotated steps (quick-demo, quick-only) and one annotated gate (quick-demo).
    const validateStep = [cell('quick', 'step', 'validate')];
    assert.deepEqual(run('none', validateStep), none);
    assert.deepEqual(run('discuss,research', validateStep), none);
    assert.equal(run('validate', validateStep).scheduled, 2);
    assert.equal(run('none', [cell('quick', 'gate', 'always'), ...validateStep]).scheduled, 1);
    assert.deepEqual(run('validate', [cell('quick-batch', 'step', 'always')]), none);
  });

  test('both files are renamed into place, DESCRIPTION.md first, and a failed rename is an error, never a direct write', (t) => {
    const names = [`${QUICK_ID}-DESCRIPTION.md`, `${QUICK_ID}-TASK.json`];
    const rename = fs.renameSync;
    const renamed = [];
    let failing = null;
    t.mock.method(fs, 'renameSync', (from, to) => {
      const name = path.basename(to);
      if (name === failing) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      if (names.includes(name)) renamed.push(name);
      return rename(from, to);
    });
    const long = { stdin: 'x'.repeat(16 * 1024 + 1) };
    clear();
    json(cli(taskJson(), long), 'long description');
    assert.deepEqual(renamed, names);
    for (const name of names) {
      failing = name;
      clear();
      assert.equal(refusal(taskJson(), long).reason, 'quick_task_write_failed', name);
      assert.ok(!taskFiles().includes(name), `${name} was written directly`);
    }
    clear();
  });

  test('writes <quick_id>-TASK.json schema 1 when one has, and counts the scheduled hooks', () => {
    clear();
    const result = json(cli(taskJson(), { stdin: 'demo task' }), 'annotated');
    const file = path.join(taskDir, `${QUICK_ID}-TASK.json`);
    // quick-demo: plan:pre step, gate and contribution into planner, execute:post step and gate; quick-only: one step.
    assert.deepEqual(result, { written: true, task_file: posix(fs.realpathSync(file)), scheduled: 6 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      schema_version: 1, quick_id: QUICK_ID, slug: SLUG, batch_id: null, description: 'demo task', description_truncated: false,
    });
    assert.deepEqual(taskFiles(), [`${QUICK_ID}-TASK.json`]);
  });

  test('a description over 16 KiB is cut at a character boundary and kept whole in DESCRIPTION.md', () => {
    clear();
    const full = `${'é'.repeat(8191)}€${'x'.repeat(100)}`; // 16382 bytes of é, then a 3-byte character across the limit
    json(cli(taskJson(), { stdin: full }), 'long description');
    const task = JSON.parse(fs.readFileSync(path.join(taskDir, `${QUICK_ID}-TASK.json`), 'utf8'));
    assert.equal(task.description_truncated, true);
    assert.equal(task.description, 'é'.repeat(8191));
    assert.ok(Buffer.byteLength(task.description, 'utf8') <= 16 * 1024);
    assert.equal(fs.readFileSync(path.join(taskDir, `${QUICK_ID}-DESCRIPTION.md`), 'utf8'), full);
  });

  test('the 16 KiB limit: a description at or under it is kept whole, one byte over is cut to it', () => {
    const LIMIT = 16 * 1024;
    const rows = [
      ['one byte under', 'x'.repeat(LIMIT - 1), LIMIT - 1, false],
      ['at the limit', 'x'.repeat(LIMIT), LIMIT, false],
      ['one byte over', 'x'.repeat(LIMIT + 1), LIMIT, true],
      ['at the limit, ending in a 2-byte character', 'é'.repeat(LIMIT / 2), LIMIT, false],
      ['one byte over, ending in a 2-byte character', `x${'é'.repeat(LIMIT / 2)}`, LIMIT - 1, true],
      ['a 4-byte character that ends at the limit, then one more byte', `${'x'.repeat(LIMIT - 4)}😀x`, LIMIT, true],
      ['a 4-byte character that ends one byte past the limit', `${'x'.repeat(LIMIT - 3)}😀`, LIMIT - 3, true],
    ];
    for (const [name, text, keptBytes, truncated] of rows) {
      clear();
      json(cli(taskJson(), { stdin: text }), name);
      const task = JSON.parse(fs.readFileSync(path.join(taskDir, `${QUICK_ID}-TASK.json`), 'utf8'));
      assert.equal(Buffer.byteLength(task.description, 'utf8'), keptBytes, name);
      assert.ok(text.startsWith(task.description), name);
      assert.equal(task.description_truncated, truncated, name);
      assert.equal(taskFiles().includes(`${QUICK_ID}-DESCRIPTION.md`), truncated, name);
    }
    clear();
  });

  test('property: truncateUtf8 keeps the longest whole-character prefix that fits', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 40 }), fc.integer({ min: 0, max: 60 }), (text, max) => {
      const kept = loopResolver.truncateUtf8(text, max);
      const bytes = Buffer.byteLength(kept, 'utf8');
      assert.ok(text.startsWith(kept));
      assert.ok(bytes <= max);
      const [next] = text.slice(kept.length);
      if (next !== undefined) assert.ok(bytes + Buffer.byteLength(next, 'utf8') > max, 'the next character would have fit');
      // Cut at a character boundary: the two parts hold the same characters as the whole.
      assert.deepEqual([...kept, ...text.slice(kept.length)], [...text]);
    }));
  });

  test('--ws selects the task of the named workstream, for the verb and for the render that hands its file on', (t) => {
    clear();
    const wsTask = path.join(project, '.planning', 'workstreams', 'alpha', 'quick', `${QUICK_ID}-ws-task`);
    t.after(() => cleanup(path.join(project, '.planning', 'workstreams')));
    fs.mkdirSync(wsTask, { recursive: true });
    const file = path.join(wsTask, `${QUICK_ID}-TASK.json`);
    const written = json(cli([...taskJson(), '--ws=alpha'], { stdin: 'demo task' }), 'workstream task');
    assert.equal(written.task_file, posix(path.join(fs.realpathSync(wsTask), path.basename(file))));
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).slug, 'ws-task');
    assert.deepEqual(taskFiles(), [], 'the root task that shares the id is not touched');
    const render = ['loop', 'render-hooks', 'plan:pre', '--context', 'quick', '--quick', QUICK_ID, '--quick-modes', 'none', '--raw'];
    assert.equal(json(cli([...render, '--ws=alpha']), 'workstream render').quickContext.task_file, written.task_file);
    assert.equal(json(cli(render), 'control: the root render').quickContext.task_file, null);
  });

  test('refuses a malformed id or mode set, a missing flag and a missing task directory, writing nothing', () => {
    clear();
    const refused = [
      taskJson('none', '26011-abc'),
      taskJson('full'),
      taskJson('validate,discuss'),
      ['quick-tasks-task-json', '--quick-id', QUICK_ID, '--raw'],
      ['quick-tasks-task-json', '--quick-modes', 'none', '--raw'],
    ];
    for (const argv of refused) assert.equal(refusal(argv).reason, 'usage', argv.join(' '));
    assert.equal(refusal(taskJson('none', '260101-zzz')).reason, 'quick_task_dir_not_found');
    assert.deepEqual(taskFiles(), []);
  });

  test('refuses an empty description and an unreadable stdin, writing nothing, and never rewrites a written task file', (t) => {
    clear();
    t.after(clear);
    for (const stdin of ['', ' \n\t']) assert.equal(refusal(taskJson(), { stdin }).reason, 'usage', JSON.stringify(stdin));
    assert.deepEqual(taskFiles(), []);
    const verb = loopResolver.cmdQuickTasksTaskJson;
    const unreadable = () => { throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }); };
    const mocked = t.mock.method(loopResolver, 'cmdQuickTasksTaskJson', (ctx, options, raw) => verb(ctx, { ...options, readDescription: unreadable }, raw));
    const { reason, code } = refusal(taskJson());
    mocked.mock.restore();
    assert.deepEqual({ reason, code }, { reason: 'quick_task_unreadable', code: 'EIO' });
    assert.deepEqual(taskFiles(), []);
    json(cli(taskJson(), { stdin: 'first description' }), 'first write');
    const file = path.join(taskDir, `${QUICK_ID}-TASK.json`);
    const first = fs.readFileSync(file, 'utf8');
    assert.equal(refusal(taskJson('discuss,research,validate'), { stdin: 'second description' }).reason, 'quick_task_file_exists');
    assert.equal(fs.readFileSync(file, 'utf8'), first);
  });
});

describe('#6533 review-lane dispatch-step resolves supportsReviewerLanes in the caller\'s context (ADR-6178 D1)', () => {
  const dispatch = (capId, ...context) => ['review-lane', 'dispatch-step', '--cap-id', capId, '--point', 'execute:post',
    '--repo-root', project, '--run-dir', project, ...context, '--raw'];

  /** Whether the step's trait was found: with no lane asked for, an enabled trait stops one check later. */
  async function traitFound(t, capId, ...context) {
    const original = loader.loadRegistry;
    t.mock.method(loader, 'loadRegistry', (options = {}) => original({ ...options, hostVersion: HOST_VERSION }));
    const r = await require(TOOLS_PATH).runCli({ argv: dispatch(capId, ...context), cwd: project, env: { ...process.env, ...TEST_ENV_BASE, GSD_HOME: homeLanes }, stdin: '' });
    t.mock.restoreAll();
    const { reason } = json(r, `${capId} ${context.join(' ')}`);
    assert.ok(['trait_not_enabled', 'no_lanes_selected'].includes(reason), reason);
    return reason === 'no_lanes_selected';
  }

  for (const [context, expected] of [
    [[], { 'lanes-none': true, 'lanes-both': true, 'lanes-quick': false, 'lanes-phase': true }],
    [['--context', 'quick'], { 'lanes-none': false, 'lanes-both': true, 'lanes-quick': true, 'lanes-phase': false }],
    [['--context', 'quick-legacy'], { 'lanes-none': true, 'lanes-both': false, 'lanes-quick': false, 'lanes-phase': false }],
  ]) {
    test(`${context.join(' ') || 'no --context (the phase loop)'}`, async (t) => {
      const found = {};
      for (const { id } of LANE_STEPS) found[id] = await traitFound(t, id, ...context);
      assert.deepEqual(found, expected);
    });
  }

  test('an unknown or empty --context is refused, never read as a step without the trait', async () => {
    for (const context of [['--context', 'phase'], ['--context', 'quick-batch'], ['--context', ''], ['--context=']]) {
      const r = await require(TOOLS_PATH).runCli({ argv: [...dispatch('lanes-quick', ...context), '--json-errors'], cwd: project, env: { ...process.env, ...TEST_ENV_BASE, GSD_HOME: homeLanes }, stdin: '' });
      assert.notEqual(r.exitCode, 0, context.join(' '));
      assert.equal(JSON.parse(r.stderr.trim().split('\n').pop()).reason, 'usage', context.join(' '));
    }
  });
});

describe('#6533 manifest validation (ADR-6178 D1, D2, D5)', () => {
  const errorsOf = (cap) => [...validator.validateCapability(cap, cap.id), ...validator.validateAgainstContract(cap, cap.id)];

  test('control: the annotated fixture is valid', () => {
    assert.deepEqual(errorsOf(ANNOTATED), []);
  });

  test('an empty, duplicate, unknown or non-array executionContexts is an error, and so is the field on a lifecycle hook', () => {
    const bad = [[], ['quick', 'quick'], ['quick', 'batch'], 'quick', { quick: true }];
    const byKind = {
      steps: (value) => step('execute:post', 'demo execute-post', value),
      contributions: (value) => contribution('plan:pre', 'planner', 'X', value),
      gates: (value) => gate('execute:post', 'demo-post-gate', value),
    };
    for (const [list, hook] of Object.entries(byKind)) {
      assert.deepEqual(errorsOf({ ...ANNOTATED, [list]: [hook(['quick'])] }), [], `${list}: control`);
      for (const value of bad) {
        assert.notDeepEqual(errorsOf({ ...ANNOTATED, [list]: [hook(value)] }), [], `${list}: ${JSON.stringify(value)}`);
      }
    }
    const valid = manifest('lifecycle-demo', { hooks: [{ event: 'SessionStart', script: 'hooks/start.js' }] });
    const baseline = validator.validateCapability(valid, valid.id).length;
    const withField = { ...valid, hooks: [{ ...valid.hooks[0], executionContexts: ['phase'] }] };
    assert.ok(validator.validateCapability(withField, withField.id).length > baseline);
  });

  test('an annotated hook with a shape no quick host supports is an error; without "quick" it is valid for the phase loop', () => {
    const unsupported = [
      { contributions: [contribution('execute:post', 'verifier', 'X', BOTH)] },
      { contributions: [contribution('execute:post', 'executor', 'X', BOTH)] },
      { contributions: [contribution('plan:pre', 'checker', 'X', BOTH)] },
      { contributions: [contribution('verify:post', 'orchestrator', 'X', BOTH)] },
      { contributions: [contribution('discuss:post', 'orchestrator', 'X', BOTH)] },
      { steps: [step('plan:post', 'demo plan-post', BOTH)] },
      { gates: [gate('ship:pre', 'demo-ship-gate', BOTH)] },
    ];
    for (const shape of unsupported) {
      const annotated = manifest('shape-demo', { engines: { gsd: FLOOR }, ...shape });
      assert.notDeepEqual(errorsOf(annotated), [], JSON.stringify(shape));
      const phaseOnly = JSON.parse(JSON.stringify(annotated).replace(/"executionContexts":\["phase","quick"\]/g, '"executionContexts":["phase"]'));
      assert.deepEqual(errorsOf(phaseOnly), [], `["phase"] ${JSON.stringify(shape)}`);
    }
  });

  test('an annotated hook needs an engines.gsd floor at the first version any quick host supports its shape', () => {
    for (const engines of [undefined, { gsd: '>=1.0.0' }, { gsd: '>=1.25.0' }, { gsd: '^1.25.0' }]) {
      const cap = { ...ANNOTATED, engines };
      if (engines === undefined) delete cap.engines;
      assert.notDeepEqual(errorsOf(cap), [], JSON.stringify(engines));
    }
    assert.deepEqual(errorsOf({ ...ANNOTATED, engines: { gsd: `${FLOOR} <2.0.0` } }), []);
  });

  test('the floor is the earliest host\'s version of a shape, and the latest such version over the hooks (cells passed in)', () => {
    const cell = (host, point, since) => ({ host, point, kind: 'step', into: null, mode: 'always', since });
    const cap = (gsd) => manifest('floor-demo', {
      engines: { gsd },
      steps: [step('plan:pre', 'demo plan-pre', ['quick']), step('execute:post', 'demo execute-post', ['quick'])],
    });
    const errors = (gsd, cells) => validator.validateQuickShapes(cap(gsd), 'floor-demo', cells);
    const twoHosts = [cell('quick', 'plan:pre', '1.26.0'), cell('quick', 'execute:post', '1.26.0'), cell('quick-batch', 'execute:post', '1.28.0')];
    assert.deepEqual(errors('>=1.26.0', twoHosts), []);
    for (const [planPre, executePost] of [['1.26.0', '1.28.0'], ['1.28.0', '1.26.0']]) {
      const twoFloors = [cell('quick', 'plan:pre', planPre), cell('quick', 'execute:post', executePost)];
      assert.equal(errors('>=1.26.0', twoFloors).length, 1, `${planPre}, ${executePost}`);
      assert.deepEqual(errors('>=1.28.0', twoFloors), [], `${planPre}, ${executePost}`);
    }
  });

  test('a floor below one host\'s cell, at or above another host\'s, is a warning (cells passed in)', () => {
    const cells = [
      { host: 'quick', point: 'execute:post', kind: 'step', into: null, mode: 'always', since: HOST_VERSION },
      { host: 'quick-batch', point: 'execute:post', kind: 'step', into: null, mode: 'always', since: LATER_VERSION },
    ];
    const cap = { ...QUICK_ONLY };
    assert.equal(validator.collectQuickCellWarnings(cap, cells).length, 1);
    assert.deepEqual(validator.collectQuickCellWarnings({ ...cap, engines: { gsd: `>=${LATER_VERSION}` } }, cells), []);
    assert.deepEqual(validator.collectQuickCellWarnings(LEGACY, cells), []);
    // A floor below every host's cell is validateQuickShapes's error; the warning does not repeat it.
    assert.deepEqual(validator.collectQuickCellWarnings({ ...cap, engines: { gsd: '>=0.1.0' } }, cells), []);
    assert.notDeepEqual(validator.validateQuickShapes({ ...cap, engines: { gsd: '>=0.1.0' } }, cap.id, cells), []);
  });

  test('the loader and the registry build surface the per-host floor warning', (t) => {
    const cells = [
      { host: 'quick', point: 'execute:post', kind: 'step', into: null, mode: 'always', since: HOST_VERSION },
      { host: 'quick-batch', point: 'execute:post', kind: 'step', into: null, mode: 'always', since: LATER_VERSION },
    ];
    const original = validator.collectQuickCellWarnings;
    const withCells = (cap) => original(cap, cells);
    loader._setValidatorForTest({ ...validator, collectQuickCellWarnings: withCells });
    t.after(() => loader._setValidatorForTest(null));
    const home = installHome('gsd-6533-warn-', [QUICK_ONLY]);
    t.after(() => cleanup(home));
    const reg = loader.loadRegistry({ includeInstalled: true, gsdHome: home, cwd: home, hostVersion: HOST_VERSION });
    assert.ok(reg.capabilities[QUICK_ONLY.id], 'the overlay is accepted');
    assert.equal(reg._overlay.diagnostics.filter((d) => d.includes(QUICK_ONLY.id) && d.includes('quick-batch')).length, 1);

    const capDir = createTempDir('gsd-6533-caps-');
    t.after(() => cleanup(capDir));
    fs.mkdirSync(path.join(capDir, QUICK_ONLY.id));
    fs.writeFileSync(path.join(capDir, QUICK_ONLY.id, 'capability.json'), JSON.stringify(QUICK_ONLY));
    t.after(() => { validator.collectQuickCellWarnings = original; });
    validator.collectQuickCellWarnings = withCells;
    const { warnings } = registryGenerator.loadAndValidate(new Set(), capDir, []);
    assert.equal(warnings.filter((w) => w.startsWith(`${QUICK_ONLY.id}/capability.json: `) && w.includes('quick-batch')).length, 1);
  });

  const CHECKS = {
    query: { query: 'demo-gate' },
    predicate: { predicate: { kind: 'command-exit-zero', command: 'true' } },
    agentVerdict: { agentVerdict: { ref: { agent: 'demo' }, prompt: 'judge it' } },
  };
  const gateCap = (form, contexts, more = {}) => manifest('gate-demo', {
    engines: { gsd: FLOOR },
    gates: [{ ...gate('execute:post', 'x', contexts, more), check: CHECKS[form] }],
  });

  test('check form query: an annotated query gate is valid, and is a warning, since no core check can answer it in a quick task', () => {
    for (const more of [{ blocking: true, onError: 'halt' }, { blocking: true, onError: 'skip' }, { blocking: false, onError: 'halt' }, { blocking: false, onError: 'skip' }]) {
      for (const contexts of [BOTH, ['quick']]) {
        const cap = gateCap('query', contexts, more);
        assert.deepEqual(errorsOf(cap), [], JSON.stringify(more));
        assert.equal(validator.collectQuickCellWarnings(cap).length, 1, `${contexts} ${JSON.stringify(more)}`);
      }
    }
    // Two such gates are two warnings; a gate the quick host never runs is none.
    const two = { ...gateCap('query', BOTH), gates: [gate('plan:pre', 'a', BOTH), gate('execute:post', 'b', ['quick'])] };
    assert.equal(validator.collectQuickCellWarnings(two).length, 2);
    for (const contexts of [undefined, ['phase']]) assert.deepEqual(validator.collectQuickCellWarnings(gateCap('query', contexts)), []);
    // A mode-gated point stops or passes only the tasks that run it.
    for (const [point, reached] of [['execute:post', 'execute:post'], ['discuss:pre', 'discuss:pre (with --discuss)'], ['verify:post', 'verify:post (with --validate)']]) {
      for (const [onError, effect] of [['halt', `stops every quick task that reaches ${reached};`], ['skip', `lets every quick task that reaches ${reached} pass;`]]) {
        const [warning] = validator.collectQuickCellWarnings({ ...gateCap('query', BOTH), gates: [gate(point, 'x', BOTH, { onError })] });
        assert.ok(warning.includes(`onError "${onError}" ${effect}`), warning);
      }
    }
    // A range the validator refuses does not hide the warning.
    assert.equal(validator.collectQuickCellWarnings({ ...gateCap('query', BOTH), engines: undefined }).length, 1);
  });

  test('check form predicate: no warning, since the gate runs and may block', () => {
    const cap = gateCap('predicate', BOTH, { blocking: true, onError: 'halt' });
    assert.deepEqual(errorsOf(cap), []);
    assert.deepEqual(validator.collectQuickCellWarnings(cap), []);
  });

  test('check form agentVerdict: no warning, since the gate gets the quick context', () => {
    const cap = gateCap('agentVerdict', BOTH);
    assert.deepEqual(errorsOf(cap), []);
    assert.deepEqual(validator.collectQuickCellWarnings(cap), []);
  });

  test('the loader and the registry build surface the query-gate warning, and accept the capability', (t) => {
    for (const [form, count] of [['query', 1], ['predicate', 0], ['agentVerdict', 0]]) {
      const cap = gateCap(form, BOTH);
      const home = installHome('gsd-6533-gate-', [cap]);
      t.after(() => cleanup(home));
      const reg = loader.loadRegistry({ includeInstalled: true, gsdHome: home, cwd: home, hostVersion: HOST_VERSION });
      assert.ok(reg.capabilities[cap.id], `${form}: the overlay is accepted`);
      assert.equal(reg._overlay.diagnostics.filter((d) => d.includes(cap.id)).length, count, form);
      const { warnings } = registryGenerator.loadAndValidate(new Set(), path.join(home, '.gsd', 'capabilities'), []);
      assert.equal(warnings.filter((w) => w.startsWith(`${cap.id}/capability.json: `)).length, count, form);
    }
  });

  test('a quick step may consume only what the quick host has written whenever the step runs', () => {
    const consumer = (point, contexts, artifact) => manifest('host-consumer', {
      engines: { gsd: FLOOR },
      steps: [step(point, 'consume', contexts, { consumes: [artifact] })],
    });
    const errors = (cap, ...others) => validator.validateConsumesGlobal(new Map([cap, ...others].map((c) => [c.id, c])));
    // [point, artifact, in a quick task, in the phase loop]: the quick host writes CONTEXT.md only under --discuss and
    // RESEARCH.md only under --research, always writes the plan and the summary, writes VERIFICATION.md only under
    // --validate, and never writes UAT.md.
    const rows = [
      ['plan:pre', 'CONTEXT.md', false, true],
      ['plan:pre', 'RESEARCH.md', false, false],
      ['plan:pre', 'PLAN.md', false, false],
      ['plan:pre', 'SUMMARY.md', false, false],
      ['execute:post', 'CONTEXT.md', false, true],
      ['execute:post', 'RESEARCH.md', false, false],
      ['execute:post', 'PLAN.md', true, true],
      ['execute:post', 'SUMMARY.md', true, true],
      ['execute:post', 'UAT.md', false, false],
      ['plan:pre', 'VERIFICATION.md', false, false],
      ['execute:post', 'VERIFICATION.md', false, false],
      ['discuss:pre', 'CONTEXT.md', false, false],
      ['discuss:post', 'CONTEXT.md', true, true],
      ['discuss:post', 'RESEARCH.md', false, false],
      ['verify:pre', 'CONTEXT.md', false, true],
      ['verify:pre', 'SUMMARY.md', true, true],
      ['verify:pre', 'VERIFICATION.md', false, false],
      ['verify:post', 'VERIFICATION.md', true, false],
    ];
    for (const [point, artifact, quick, phase] of rows) {
      assert.equal(errors(consumer(point, ['quick'], artifact)).length === 0, quick, `quick ${point} ${artifact}`);
      assert.equal(errors(consumer(point, ['phase'], artifact)).length === 0, phase, `phase ${point} ${artifact}`);
      assert.equal(errors(consumer(point, BOTH, artifact)).length === 0, quick && phase, `both ${point} ${artifact}`);
    }
    // An annotated capability that always writes it satisfies the consumer.
    const producer = manifest('host-producer', {
      engines: { gsd: FLOOR },
      steps: [step('plan:pre', 'produce', ['quick'], { produces: ['CONTEXT.md'] })],
    });
    assert.deepEqual(errors(consumer('execute:post', ['quick'], 'CONTEXT.md'), producer), []);
  });

  test('a host artifact one mode writes satisfies a consumer gated on that mode only, from its point on (cells passed in)', () => {
    const errors = (artifact, point, mode) => {
      const cap = manifest('mode-consumer', { steps: [step(point, 'consume', ['quick'], { consumes: [artifact] })] });
      return validator.validateConsumesGlobal(new Map([[cap.id, cap]]), [{ host: 'quick', point, kind: 'step', into: null, mode, since: HOST_VERSION }]);
    };
    for (const [artifact, point, mode, satisfied] of [
      ['CONTEXT.md', 'discuss:post', 'discuss', true],
      ['CONTEXT.md', 'verify:pre', 'validate', false],
      ['VERIFICATION.md', 'verify:post', 'validate', true],
      ['VERIFICATION.md', 'verify:pre', 'validate', false],
      ['VERIFICATION.md', 'verify:post', 'always', false],
    ]) assert.equal(errors(artifact, point, mode).length, satisfied ? 0 : 1, `${artifact} at ${point} under ${mode}`);
  });

  test('parity: every host of the generated quick contract declares the artifacts it writes', () => {
    const hosts = require('../gsd-core/bin/lib/loop-host-contract.cjs').QUICK_HOST_CONTRACT.map((h) => h.host);
    assert.deepEqual(Object.keys(validator.QUICK_HOST_ARTIFACTS).sort(), hosts.sort());
  });

  test('a ["quick"] producer never satisfies a phase consumer; an unannotated one does', () => {
    const consumer = manifest('consumer-demo', { steps: [step('execute:post', 'consume', undefined, { consumes: ['DEMO-ARTIFACT.md'] })] });
    const producer = (contexts) => manifest('producer-demo', {
      engines: { gsd: FLOOR },
      steps: [step('plan:pre', 'produce', contexts, { produces: ['DEMO-ARTIFACT.md'] })],
    });
    const consumesErrors = (prod) => validator.validateConsumesGlobal(new Map([[prod.id, prod], [consumer.id, consumer]]));
    assert.deepEqual(consumesErrors(producer(undefined)), []);
    assert.notDeepEqual(consumesErrors(producer(['quick'])), []);
    assert.deepEqual(consumesErrors(producer(BOTH)), []);
  });

  test('each quick host checks produces/consumes in its own pool, a producer counting when its cell runs whenever the consumer\'s does', () => {
    const cells = [
      { host: 'quick', point: 'plan:pre', kind: 'step', into: null, mode: 'always', since: '1.26.0' },
      { host: 'quick', point: 'verify:pre', kind: 'step', into: null, mode: 'validate', since: '1.26.0' },
      { host: 'quick', point: 'discuss:post', kind: 'step', into: null, mode: 'discuss', since: '1.26.0' },
      { host: 'quick', point: 'execute:post', kind: 'step', into: null, mode: 'always', since: '1.26.0' },
    ];
    const ARTIFACT = 'DEMO-QUICK-ARTIFACT.md';
    const consumerAt = (point) => manifest('quick-consumer', {
      engines: { gsd: FLOOR },
      steps: [step(point, 'consume', ['quick'], { consumes: [ARTIFACT] })],
    });
    const producerAt = (point, contexts) => manifest('quick-producer', {
      engines: { gsd: FLOOR },
      steps: [step(point, 'produce', contexts, { produces: [ARTIFACT] })],
    });
    const poolErrors = (prod, cons, list = cells) => validator.validateConsumesGlobal(new Map([[prod.id, prod], [cons.id, cons]]), list)
      .filter((e) => e.includes('in the quick host'));
    // A phase-only or unannotated producer is not in the quick pool.
    assert.notDeepEqual(poolErrors(producerAt('plan:pre', ['phase']), consumerAt('execute:post')), []);
    assert.notDeepEqual(poolErrors(producerAt('plan:pre', undefined), consumerAt('execute:post')), []);
    // An annotated producer at an earlier always cell satisfies it.
    assert.deepEqual(poolErrors(producerAt('plan:pre', ['quick']), consumerAt('execute:post')), []);
    // A producer gated on discuss does not run whenever a validate-gated consumer does; one gated on always does.
    assert.notDeepEqual(poolErrors(producerAt('discuss:post', ['quick']), consumerAt('verify:pre')), []);
    assert.deepEqual(poolErrors(producerAt('plan:pre', ['quick']), consumerAt('verify:pre')), []);
    // Only a step cell puts a step in the pool: with no step cell at the consumer's point the host never runs it.
    const gateOnly = cells.map((c) => (c.point === 'execute:post' ? { ...c, kind: 'gate' } : c));
    assert.deepEqual(poolErrors(producerAt('plan:pre', undefined), consumerAt('execute:post'), gateOnly), []);
  });

  test('installed-overlay composition: an overlay is accepted exactly when the base-manifest validation passes', (t) => {
    const candidates = [
      ANNOTATED,
      manifest('overlay-bad-shape', { engines: { gsd: FLOOR }, contributions: [contribution('execute:post', 'verifier', 'X', ['quick'])] }),
      manifest('overlay-bad-field', { engines: { gsd: FLOOR }, steps: [step('execute:post', 'bad', []), step('execute:post', 'good sibling', ['quick'])] }),
      manifest('overlay-no-floor', { steps: [step('execute:post', 'no floor', ['quick'])] }),
    ];
    for (const cap of candidates) {
      const home = installHome('gsd-6533-overlay-', [cap]);
      t.after(() => cleanup(home));
      const rendered = json(cli(['loop', 'render-hooks', 'execute:post', '--context', 'quick', '--quick', QUICK_ID, '--quick-modes', 'none', '--raw'], { home }), cap.id);
      const accepted = rendered.activeHooks.some((h) => h.capId === cap.id);
      assert.equal(accepted, errorsOf(cap).length === 0, cap.id);
    }
  });
});

describe('#6533 the /gsd-quick call sites, run from the shipped fences (ADR-6178 D2)', { skip: skipUnless('bash') }, () => {
  const FLAG_SETS = [
    { name: '/gsd-quick', modes: 'none' },
    { name: '/gsd-quick --discuss', modes: 'discuss' },
    { name: '/gsd-quick --research', modes: 'research' },
    { name: '/gsd-quick --validate', modes: 'validate' },
    { name: '/gsd-quick --full', modes: 'discuss,research,validate' },
  ];
  const calls = quickHookCallLines();

  function run(flagSet) {
    const recorded = recordInvocations(calls, { quickId: QUICK_ID, modes: flagSet.modes, resumed: flagSet.resumed, description: 'demo task' });
    const renders = [];
    const others = [];
    for (const call of calls) {
      for (const argv of recorded.get(`${call.file}:${call.line}`) || []) {
        if (argv[0] === 'loop') renders.push({ call, argv, envelope: json(cli(argv), `${call.file}:${call.line}`) });
        else others.push({ call, argv });
      }
    }
    return { renders, others };
  }

  const returning = (renders, capId, kind) => renders.filter((r) => r.envelope.activeHooks.some((h) => h.capId === capId && h.kind === kind));

  for (const flagSet of FLAG_SETS) {
    test(`${flagSet.name}: the annotated execute:post step is rendered exactly once, with --quick and the modes, never --phase`, () => {
      const { renders } = run(flagSet);
      const hits = returning(renders, 'quick-demo', 'step').filter((r) => r.argv[2] === 'execute:post');
      assert.equal(hits.length, 1);
      assert.equal(hits[0].call.host, 'quick');
      const argv = hits[0].argv;
      assert.deepEqual(argv.slice(argv.indexOf('--context'), argv.indexOf('--context') + 2), ['--context', 'quick']);
      assert.equal(argv[argv.indexOf('--quick') + 1], QUICK_ID);
      assert.equal(argv[argv.indexOf('--quick-modes') + 1], flagSet.modes);
      assert.deepEqual(hits[0].envelope.quickContext.modes, flagSet.modes === 'none' ? [] : flagSet.modes.split(','));
    });

    test(`${flagSet.name}: a ["phase"] hook is rendered by no quick or quick-batch call`, () => {
      const { renders } = run(flagSet);
      assert.deepEqual(renders.filter((r) => r.envelope.activeHooks.some((h) => h.capId === 'phase-only')).map((r) => r.argv.join(' ')), []);
    });
  }

  test('a fresh run calls quick-tasks-task-json once, before the first annotated render, and it writes TASK.json', () => {
    const { renders, others } = run(FLAG_SETS[0]);
    const taskCalls = others.filter((o) => o.argv[0] === 'quick-tasks-task-json');
    assert.equal(taskCalls.length, 1);
    const firstAnnotated = renders.findIndex((r) => r.argv.includes('--context') && r.argv[r.argv.indexOf('--context') + 1] === 'quick');
    assert.ok(firstAnnotated !== -1);
    assert.ok(calls.indexOf(taskCalls[0].call) < calls.indexOf(renders[firstAnnotated].call));
    const file = path.join(taskDir, `${QUICK_ID}-TASK.json`);
    if (fs.existsSync(file)) cleanup(file);
    assert.equal(json(cli(taskCalls[0].argv, { stdin: 'demo task' }), 'task json').written, true);
    assert.ok(fs.existsSync(file));
    cleanup(file);
  });

  test('a resumed run renders no annotated hook and makes no quick-tasks-task-json call', () => {
    for (const modes of ['none', 'discuss,research,validate']) {
      const { renders, others } = run({ modes, resumed: true });
      // /gsd-quick resume <slug> runs the quick host only; the quick-batch call is another command's.
      const quick = renders.filter((r) => r.call.host === 'quick');
      assert.ok(quick.length > 0);
      assert.deepEqual(quick.filter((r) => r.envelope.activeHooks.some((h) => h.capId === 'quick-demo' || h.capId === 'quick-only')).map((r) => r.argv.join(' ')), []);
      assert.deepEqual(others.filter((o) => o.argv[0] === 'quick-tasks-task-json'), []);
    }
  });

  test('an annotated plan:pre contribution into planner still reaches the quick-batch planner render; a ["phase"] one does not', () => {
    const { renders } = run({ modes: 'research,validate' });
    const batch = renders.filter((r) => r.call.host === 'quick-batch' && r.argv[2] === 'plan:pre');
    assert.equal(batch.length, 1);
    const contributions = batch[0].envelope.activeHooks.filter((h) => h.kind === 'contribution' && h.into === 'planner').map((h) => h.capId);
    assert.ok(contributions.includes('quick-demo'));
    assert.ok(contributions.includes('legacy-demo'));
    assert.ok(!contributions.includes('phase-only'));
  });

  const annotatedCalls = calls.filter((c) => /quick-tasks-task-json|--context quick(?=\s)/.test(c.text));
  const annotatedArgv = (args) => [...recordInvocations(annotatedCalls, { quickId: QUICK_ID, args }).values()].flat();

  test('each annotated call gets the mode set its own fence reads from the typed arguments', () => {
    assert.equal(annotatedCalls.length, 7, 'the task file and the six points');
    for (const [args, modes] of [
      ['demo task', 'none'],
      ['--validate demo --discuss task', 'discuss,validate'],
      ['demo task --research', 'research'],
      ['--full demo task', 'discuss,research,validate'],
      ['demo task --full --research', 'discuss,research,validate'],
      ['demo\t--validate\ttask', 'validate'],
      ['demo --validated --fuller x--discuss task', 'none'],
    ]) {
      const argv = annotatedArgv(args);
      assert.deepEqual(argv.map((a) => a[a.indexOf('--quick-modes') + 1]), annotatedCalls.map(() => modes), JSON.stringify(args));
      // The real CLI takes what the fence passed: an empty mode set is a usage error.
      for (const a of argv.filter((v) => v[0] === 'loop')) assert.notEqual(json(cli(a), args).quickContext, undefined, args);
    }
  });

  test('each fence reads the resume state itself: resume <slug> makes no annotated call, other text does', () => {
    for (const args of ['resume demo-task', 'resume demo-task --validate', 'resume\tdemo-task --full']) {
      assert.deepEqual(annotatedArgv(args), [], JSON.stringify(args));
    }
    for (const args of ['resumed work on the parser', 'fix resume demo-task', 'resume']) {
      assert.equal(annotatedArgv(args).length, annotatedCalls.length, JSON.stringify(args));
    }
  });

  test('the fences and Step 2 read the typed arguments alike', () => {
    const PARAMS = { discuss: 'DISCUSS_PARAM', research: 'RESEARCH_PARAM', validate: 'VALIDATE_PARAM' };
    for (const args of ['demo', '--discuss demo', 'demo --research --validate', '--full demo', 'demo --fuller', 'resume demo-task --validate', 'resume', 'resumed demo', 'demo\n--discuss']) {
      const v = evalAssignments([...Object.values(PARAMS), 'FULL_PARAM', 'RESUME_SLUG', 'QUICK_RESUMED', 'QUICK_MODES'], { GSD_ARGS: args });
      const modes = Object.keys(PARAMS).filter((m) => v[PARAMS[m]] !== '' || v.FULL_PARAM !== '').join(',') || 'none';
      assert.equal(v.QUICK_MODES, modes, JSON.stringify(args));
      assert.equal(v.QUICK_RESUMED, v.RESUME_SLUG === '' ? '' : 'true', JSON.stringify(args));
    }
  });

  /** Run the whole fence of an annotated call in its own shell, in `dir`; `gsdRun` is the stub's body. */
  const runWholeFence = (call, args, dir, gsdRun = ':') => {
    const script = path.join(dir, 'fence.sh');
    fs.writeFileSync(script, [`gsd_run() { ${gsdRun}; }`, ...fenceShell({ quickId: QUICK_ID, taskDir: '.', descriptionFile: 'd.txt' }), ...fenceLines(call, args, { whole: true }), ''].join('\n'));
    return runHook(script.split(path.sep).join('/'), [], { interpreter: 'bash', cwd: dir, env: { ...process.env, ...TEST_ENV_BASE } });
  };

  test('the task file fence pipes the text of DESCRIPTION_FILE', (t) => {
    const dir = createTempDir('gsd-6533-description-');
    t.after(() => cleanup(dir));
    const text = 'Fix "a" $(touch pwned) `b`\nsecond line';
    fs.writeFileSync(path.join(dir, 'd.txt'), `${text}\n`);
    const r = runWholeFence(calls.find((c) => c.text.includes('quick-tasks-task-json')), 'demo task', dir, 'cat > seen.txt');
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(dir, 'seen.txt'), 'utf8'), text);
    assert.equal(fs.existsSync(path.join(dir, 'pwned')), false);
  });

  test('each whole fence reads no value that only an earlier fence sets, fresh or resumed', (t) => {
    const dir = createTempDir('gsd-6533-fence-');
    t.after(() => cleanup(dir));
    fs.writeFileSync(path.join(dir, 'd.txt'), 'demo task\n');
    for (const call of annotatedCalls) {
      for (const args of ['demo task', 'demo --full', 'resume demo-task', 'demo --ws=alpha']) {
        const r = runWholeFence(call, args, dir);
        assert.equal(r.exitCode, 0, `${call.file}:${call.line} ${args}: ${r.stderr}`);
        assert.equal(r.stderr, '', `${call.file}:${call.line} ${args}`);
      }
    }
  });
});

describe('#6534 the discuss:* and verify:* hooks of /gsd-quick (ADR-6178 D2)', { skip: skipUnless('bash') }, () => {
  const POINTS = { 'discuss:pre': 'discuss', 'discuss:post': 'discuss', 'verify:pre': 'validate', 'verify:post': 'validate' };
  const PRE = ['discuss:pre', 'verify:pre'];
  const slug = (point) => point.replace(':', '-');
  /** A capability with every kind of hook that /gsd-quick supports at the four points, all in `contexts`. */
  const modeGated = (id, contexts) => manifest(id, {
    engines: { gsd: FLOOR },
    steps: Object.keys(POINTS).map((point) => step(point, `${id} ${slug(point)}`, contexts)),
    contributions: PRE.map((point) => contribution(point, 'orchestrator', `${id} ${point} FRAGMENT`, contexts)),
    gates: Object.keys(POINTS).map((point) => gate(point, `${id}-${slug(point)}`, contexts)),
  });
  const CAPS = [modeGated('gated-quick', ['quick']), modeGated('gated-both', BOTH), modeGated('gated-phase', ['phase']), modeGated('gated-plain', undefined)];
  const calls = quickHookCallLines().filter((c) => c.host === 'quick');
  const pointOf = (argv) => argv[2];
  let home;
  before(() => { home = installHome('gsd-6534-home-', CAPS); });
  after(() => cleanup(home));

  /**
   * The recorded gsd_run calls at the four points, for the flags `modes` and the verdict `status`. The harness runs the
   * calls of every step file: which file a mode loads is tested in tests/section-manifest-init-facts.test.cjs.
   */
  const callsAt = (vars) => [...recordInvocations(calls, { quickId: QUICK_ID, ...vars }).entries()]
    .flatMap(([where, argvs]) => argvs.filter((argv) => argv[0] === 'loop' && pointOf(argv) in POINTS).map((argv) => ({ where, argv })));
  const gatedHooks = (argv) => json(cli(argv, { home }), argv.join(' ')).activeHooks.filter((h) => h.capId.startsWith('gated-'));

  test('every shape the four points support is valid, and the capability loads', () => {
    for (const cap of CAPS) {
      assert.deepEqual([...validator.validateCapability(cap, cap.id), ...validator.validateAgainstContract(cap, cap.id)], [], cap.id);
    }
    assert.deepEqual([...new Set(inProcess('verify:pre', {}, home).activeHooks.map((h) => h.capId).filter((id) => id.startsWith('gated-')))].sort(),
      ['gated-both', 'gated-phase', 'gated-plain'], 'control: the phase loop sees all but the ["quick"] one');
  });

  for (const modes of ['discuss', 'validate', 'discuss,research,validate']) {
    test(`with the modes ${modes}, each point's call is made once and returns its annotated hooks and no other`, () => {
      const made = callsAt({ modes });
      assert.deepEqual(made.map(({ argv }) => pointOf(argv)), Object.keys(POINTS));
      for (const { argv } of made) {
        const point = pointOf(argv);
        assert.deepEqual(gatedHooks(argv).map((h) => `${h.capId}:${h.kind}`).sort(),
          ['gated-both', 'gated-quick'].flatMap((id) => [...(PRE.includes(point) ? [`${id}:contribution`] : []), `${id}:gate`, `${id}:step`]), point);
        assert.deepEqual(json(cli(argv, { home }), point).quickContext.modes, modes.split(','), point);
      }
    });
  }

  test('each call stands in the step file that its mode loads', () => {
    for (const { where, argv } of callsAt({ modes: 'discuss,research,validate' })) {
      const file = POINTS[pointOf(argv)] === 'discuss' ? 'discussion-phase.md' : 'quick-verification.md';
      assert.equal(path.posix.basename(where.replace(/:\d+$/, '')), file, where);
    }
  });

  test('a contribution at verify:pre and discuss:pre is for the orchestrator and holds its fragment', () => {
    for (const { argv } of callsAt({ modes: 'discuss,research,validate' }).filter((c) => PRE.includes(pointOf(c.argv)))) {
      const contributions = gatedHooks(argv).filter((h) => h.kind === 'contribution');
      assert.deepEqual(contributions.map((h) => `${h.into}: ${h.fragment.inline}`).sort(),
        ['gated-both', 'gated-quick'].map((id) => `orchestrator: ${id} ${pointOf(argv)} FRAGMENT`));
    }
  });

  test('verify:post is rendered after `passed` and after no other verdict', () => {
    const pointsAfter = (status) => callsAt({ modes: 'validate', status }).map(({ argv }) => pointOf(argv));
    assert.ok(pointsAfter('passed').includes('verify:post'));
    for (const status of ['gaps_found', 'human_needed', 'missing', 'stale', 'unparseable', 'phase_dir_not_found', '', 'not passed']) {
      const points = pointsAfter(status);
      assert.ok(points.includes('verify:pre'), 'control: the calls ran');
      assert.equal(points.includes('verify:post'), false, JSON.stringify(status));
    }
  });

  /** Run the whole verify:post fence on `quickDir` with `gsdRun` as the stub's body, and return its result and the calls it made. */
  function runVerifyPost(t, gsdRun, quickDir = '.') {
    const dir = createTempDir('gsd-6534-verify-post-');
    t.after(() => cleanup(dir));
    const script = path.join(dir, 'fence.sh');
    const call = calls.find((c) => c.text.includes('render-hooks verify:post'));
    assert.ok(call, 'the verify:post call exists');
    fs.writeFileSync(script, [`gsd_run() { echo "$1 $2" >> calls.txt; ${gsdRun}; }`,
      ...fenceShell({ quickId: QUICK_ID, taskDir: quickDir, descriptionFile: 'd.txt' }), ...fenceLines(call, 'demo --validate', { whole: true }), ''].join('\n'));
    const r = runHook(posix(script), [], { interpreter: 'bash', cwd: dir, env: { ...process.env, ...TEST_ENV_BASE } });
    return { r, made: splitLines(fs.readFileSync(path.join(dir, 'calls.txt'), 'utf8').trim()) };
  }

  test('the verify:post block takes the verdict of the report in the task directory from the real CLI, and a covered edit ends `passed`', (t) => {
    const report = path.join(taskDir, `${QUICK_ID}-VERIFICATION.md`);
    const covered = path.join(project, 'covered.js');
    t.after(() => { cleanup(report); cleanup(covered); });
    const realCli = `if [ "$1" = query ]; then (cd ${quote(posix(project))} && ${quote(posix(process.execPath))} ${quote(posix(TOOLS_PATH))} "$@"); fi`;
    const rendersAfter = () => {
      const { r, made } = runVerifyPost(t, realCli, posix(taskDir));
      assertSeamExit(assert, r);
      return made.includes('loop render-hooks');
    };
    assert.equal(rendersAfter(), false, 'missing');
    for (const verdict of ['gaps_found', 'human_needed', 'passed']) {
      fs.writeFileSync(report, `---\nstatus: ${verdict}\n---\n# Verification\n`);
      assert.equal(rendersAfter(), verdict === 'passed', verdict);
    }
    fs.writeFileSync(covered, 'a=1\n');
    const print = json(cli(['query', 'verification.fingerprint', taskDir, 'covered.js'], { home }), 'fingerprint');
    fs.writeFileSync(report, ['---', 'status: passed', 'covered_files:', ...print.covered_files.map((f) => `  - ${f}`), `covered_digest: "${print.covered_digest}"`, '---', ''].join('\n'));
    assert.equal(rendersAfter(), true, 'control: the report is fresh');
    fs.writeFileSync(covered, 'a = 1\n');
    assert.equal(rendersAfter(), false, 'stale');
  });

  test('a verdict that cannot be read stops the verify:post block with its error, and nothing is rendered', (t) => {
    const { r, made } = runVerifyPost(t, 'echo "bad report" >&2; return 1');
    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr, /bad report/);
    assert.deepEqual(made, ['query verification.status']);
  });

  test('a failed verify:post render stops the block and names the gate stop', (t) => {
    const { r, made } = runVerifyPost(t, 'case "$1" in query) echo passed;; *) return 1;; esac');
    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr, /annotated verify:post hooks cannot be given task .* stop per Gate stop/);
    assert.deepEqual(made, ['query verification.status', 'loop render-hooks']);
  });

  test('a resumed run renders none of them', () => {
    assert.deepEqual(callsAt({ modes: 'discuss,research,validate', resumed: true }), []);
  });

  test('quick-tasks-task-json schedules them under their own mode only', (t) => {
    const clear = () => { for (const f of listing(taskDir)) cleanup(path.join(taskDir, f)); };
    t.after(clear);
    // Two capabilities list "quick", and each has five hooks per mode.
    for (const [modes, scheduled] of [['none', 0], ['research', 0], ['discuss', 10], ['validate', 10], ['discuss,research,validate', 20]]) {
      clear();
      const result = json(cli(['quick-tasks-task-json', '--quick-id', QUICK_ID, '--quick-modes', modes, '--raw'], { home, stdin: 'demo task' }), modes);
      assert.deepEqual([result.scheduled, result.written], [scheduled, scheduled > 0], modes);
    }
  });
});

describe('#6533 the commit-subject rule resolves through the evaluation-scope resolver (ADR-6178 D3)', () => {
  test('commits whose subject is <type>(quick-<quick_id>): … are the task\'s scope; another task\'s are not', (t) => {
    const repo = createTempDir('gsd-6533-scope-');
    t.after(() => cleanup(repo));
    const git = (...args) => gitOrThrow(args, { cwd: repo });
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    git('config', 'commit.gpgsign', 'false');
    const commit = (file, subject) => {
      fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      fs.writeFileSync(path.join(repo, file), `${subject}\n`);
      git('add', '--', file);
      git('commit', '-q', '-m', subject);
    };
    commit('README.md', 'chore: init');
    commit('src/a.js', `feat(quick-${QUICK_ID}): add a`);
    commit('src/other.js', 'feat(quick-260101-xyz): another task');
    commit('tests/a.test.js', `test(quick-${QUICK_ID}): cover a`);
    const scope = json(cli(['check', 'evaluation-scope', '--quick', QUICK_ID, '--include-files', '--raw'], { cwd: repo }), 'scope');
    assert.equal(scope.status, 'resolved');
    assert.equal(scope.commits.length, 2);
    assert.deepEqual([...scope.files].sort(), ['src/a.js', 'tests/a.test.js']);
  });
});
