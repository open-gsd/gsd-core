// #6054: what gsd-tools prints and writes names commands in the runtime's registered form.
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runGsdTools, createTempDir, cleanup } = require('./helpers.cjs');

const FORMS = [['claude', '/gsd-'], ['codex', '$gsd-'], ['pi', '/skill:gsd-'], ['kimi', '/skill:gsd-']];

/** Run `fn` with GSD_RUNTIME set, for the in-process surfaces below. */
function asRuntime(runtime, fn) {
  const saved = process.env.GSD_RUNTIME;
  process.env.GSD_RUNTIME = runtime;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.GSD_RUNTIME;
    else process.env.GSD_RUNTIME = saved;
  }
}

function project(t, files = {}) {
  const dir = createTempDir('gsd-6054-output-');
  t.after(() => cleanup(dir));
  fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), content);
  return dir;
}

/** Every command form spelled anywhere in `text`. */
const commandsIn = (text) => text.match(/(?:\/skill:|\/gsd-core:|(?<![\w.])[/$])gsd[-:][a-z][a-z-]*(?![\w/.-])/g) ?? [];

function assertAllIn(text, prefix) {
  const found = commandsIn(text);
  assert.ok(found.length > 0, `no command named in: ${text}`);
  for (const command of found) assert.ok(command.startsWith(prefix), `${command} is not ${prefix}<cmd>`);
}

function renderHooks(dir, args, runtime) {
  const result = runGsdTools(['loop', 'render-hooks', ...args], dir, { GSD_RUNTIME: runtime });
  assert.ok(result.success, result.error);
  return JSON.parse(result.output);
}

// The behavior rows of #4859, kept when its source scan was replaced by the D5 check.
describe('#4859: runtime messages name a registered command', () => {
  test('a menu command with arguments keeps its argument tail', () => {
    const { actionsFor } = require('../gsd-core/bin/lib/smart-entry.cjs');
    const action = asRuntime('claude', () => actionsFor('planning', { current_phase: '3' }).find((a) => a.id === 'progress-next'));
    assert.equal(action.command, '/gsd-progress --next');
  });

  test('quick-batch --discuss rejection points at /gsd-quick', () => {
    const { parseQuickBatchArgs } = require('../gsd-core/bin/lib/quick-batch-dispatch.cjs');
    const result = asRuntime('claude', () => parseQuickBatchArgs(['--discuss']));
    assert.equal(result.ok, false);
    assert.match(result.reason, /\/gsd-quick --discuss/);
  });
});

// The skill profile-user generates has no command file and is a registered name all the same.
describe('#6054 a command written at run time', () => {
  for (const [runtime, prefix] of FORMS) {
    test(`${runtime}: an installed text names dev-preferences in the registered form`, () => {
      const { rewriteCommandForms } = require('../gsd-core/bin/lib/runtime-slash.cjs');
      const { readGsdCommandNames } = require('../gsd-core/bin/lib/command-roster.cjs');
      assert.equal(
        rewriteCommandForms('run /gsd:dev-preferences now', runtime, readGsdCommandNames()),
        `run ${prefix}dev-preferences now`,
      );
    });
  }
});

describe('#6054 command forms in output', () => {
  for (const [runtime, prefix] of FORMS) {
    test(`${runtime}: smart-entry menu, text and JSON`, (t) => {
      const dir = createTempDir('gsd-6054-bare-');
      t.after(() => cleanup(dir));
      for (const args of [['smart-entry', '--json'], ['smart-entry']]) {
        const result = runGsdTools(args, dir, { GSD_RUNTIME: runtime });
        assert.ok(result.success, result.error);
        assertAllIn(result.output, prefix);
      }
    });

    test(`${runtime}: health advice`, (t) => {
      const dir = project(t, { '.planning/STATE.md': '# State\n' });
      const result = runGsdTools(['validate', 'health'], dir, { GSD_RUNTIME: runtime });
      assert.ok(result.success, result.error);
      assert.match(result.output, /new-project/);
      assertAllIn(result.output, prefix);
    });

    test(`${runtime}: the review carry-forward paragraph`, () => {
      const { buildPriorReviewBlock } = require('../gsd-core/bin/lib/review-scope.cjs');
      const previous = '---\nphase: 1\nplans_reviewed: ["01-01"]\n---\n\n# Reviews\n\n## Codex Review\n\nfinding\n';
      const block = asRuntime(runtime, () => buildPriorReviewBlock(previous));
      assertAllIn(block, prefix);
    });

    test(`${runtime}: the state transaction error`, () => {
      const { openStateTransaction } = require('../gsd-core/bin/lib/state-transition.cjs');
      asRuntime(runtime, () => {
        assert.throws(() => openStateTransaction({ snapshot: null }), (err) => {
          assertAllIn(err.message, prefix);
          return true;
        });
      });
    });
  }

  for (const [runtime, prefix] of [['codex', '$gsd-'], ['pi', '/skill:gsd-']]) {
    test(`${runtime}: loop render-hooks names the registered form in its fragments`, (t) => {
      const dir = project(t, {
        '.planning/STATE.md': '# State\n',
        '.planning/config.json': JSON.stringify({ claude_orchestration: { enabled: true } }),
      });
      for (const point of ['plan:pre', 'plan:post']) {
        const envelope = renderHooks(dir, [point], runtime);
        assertAllIn(envelope.rendered, prefix);
        assertAllIn(envelope.activeHooks.map((hook) => hook.fragment?.inline ?? '').join('\n'), prefix);
      }
    });

    test(`${runtime}: every health rule that names a command renders the registered form`, async () => {
      const { compiledSurfaces } = require('../scripts/lint-install-rewrite.cjs');
      const health = compiledSurfaces().find((surface) => surface.label === 'health advice');
      const text = (await health.render(runtime)).join('\n');
      assert.ok(!text.includes('{cmd:'), `a token is left in: ${text}`);
      // W002, W009, W011 and W031.
      for (const name of ['health', 'plan-phase', 'progress', 'fast']) assert.ok(text.includes(`${prefix}${name}`), name);
      assertAllIn(text, prefix);
    });
  }

  for (const [runtime, prefix] of FORMS) {
    test(`${runtime}: the capability validator names the review command`, () => {
      const { validateCapability } = require('../gsd-core/bin/lib/capability-validator.cjs');
      const capability = structuredClone(require('../capabilities/kimi-code/capability.json'));
      delete capability.reviewer.probe.timeoutMs;
      const errors = asRuntime(runtime, () => validateCapability(capability, 'kimi-code'));
      assertAllIn(errors.join('\n'), prefix);
    });
  }

  // The ledger is one file of the project, and two runtimes may share the project.
  test('the broken windows header is the same under every runtime', () => {
    const { renderLedger, emptyLedger } = require('../gsd-core/bin/lib/broken-windows.cjs');
    const headers = FORMS.map(([runtime]) => asRuntime(runtime, () => renderLedger(emptyLedger())
      .split('\n').find((line) => line.startsWith('> Cross-phase defect register.'))));
    assert.deepEqual([...new Set(headers)], [headers[0]]);
    assert.deepEqual(commandsIn(headers[0]), []);
  });

  test('the refused state transaction names the repair command of the project runtime', (t) => {
    const { openStateTransaction } = require('../gsd-core/bin/lib/state-transition.cjs');
    const dir = project(t, { '.planning/config.json': '{"runtime":"codex"}' });
    const saved = { cwd: process.cwd(), runtime: process.env.GSD_RUNTIME };
    t.after(() => {
      process.chdir(saved.cwd);
      if (saved.runtime !== undefined) process.env.GSD_RUNTIME = saved.runtime;
    });
    delete process.env.GSD_RUNTIME;
    process.chdir(dir);
    assert.throws(() => openStateTransaction({}), (err) => err.code === 'STATE_TRANSACTION_SNAPSHOT_REQUIRED'
      && err.message.includes('$gsd-health --repair'));
  });

  /** The kimi-code capability with the probe bound removed, so validation must name the review command. */
  function unboundedProbe() {
    const capability = structuredClone(require('../capabilities/kimi-code/capability.json'));
    delete capability.reviewer.probe.timeoutMs;
    return capability;
  }

  test('the capability validator names the review command of the project runtime', (t) => {
    const { validateCapability } = require('../gsd-core/bin/lib/capability-validator.cjs');
    const dir = project(t, { '.planning/config.json': '{"runtime":"codex"}' });
    const saved = { cwd: process.cwd(), runtime: process.env.GSD_RUNTIME };
    t.after(() => {
      process.chdir(saved.cwd);
      if (saved.runtime !== undefined) process.env.GSD_RUNTIME = saved.runtime;
    });
    delete process.env.GSD_RUNTIME;
    process.chdir(dir);
    assert.match(validateCapability(unboundedProbe(), 'kimi-code').join('\n'), /\$gsd-review /);
  });

  test('a tree without the compiled runtime-slash still reports the validation error', (t) => {
    const lib = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
    const dir = project(t, {});
    fs.cpSync(lib, dir, { recursive: true, filter: (from) => path.basename(from) !== 'runtime-slash.cjs' });
    const { validateCapability } = require(path.join(dir, 'capability-validator.cjs'));
    assert.match(validateCapability(unboundedProbe(), 'kimi-code').join('\n'), /an unbounded probe hangs every review invocation/);
  });

  test('loop render-hooks honors --runtime over the project runtime', (t) => {
    const dir = project(t, { '.planning/STATE.md': '# State\n' });
    const envelope = renderHooks(dir, ['plan:pre', '--runtime', 'codex'], 'claude');
    assertAllIn(envelope.rendered, '$gsd-');
  });
});
