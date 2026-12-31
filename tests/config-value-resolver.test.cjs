'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { cleanup } = require('./helpers.cjs');
const { resolveConfigValue } = require('../gsd-core/bin/lib/config-value-resolver.cjs');
const { loadConfigResolved, BLOCKED_SECTION_PROJECTIONS, BARRIER_FAIL_SAFE_PROJECTIONS, CONFIG_KEY_ALIASES, readResolvedAlias } = require('../gsd-core/bin/lib/config-loader.cjs');
const { _unusableInputEmissionCountForTests } = require('../gsd-core/bin/lib/unusable-input.cjs');
const { parseJsonc } = require('../gsd-core/bin/lib/settings-jsonc.cjs');
const { isDeepStrictEqual } = require('node:util');
const declaredDefaults = require('../gsd-core/bin/shared/config-defaults.manifest.json');
const { VALID_CONFIG_KEYS, getCapabilityConfigSchema } = require('../gsd-core/bin/lib/config-schema.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

function withLayers(run) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-config-value-'));
  const old = Object.fromEntries(['HOME', 'USERPROFILE', 'GSD_HOME', 'GSD_WORKSTREAM', 'GSD_PROJECT', 'CLAUDE_CONFIG_DIR']
    .map((key) => [key, process.env[key]]));
  process.env.HOME = path.join(cwd, 'home');
  process.env.USERPROFILE = process.env.HOME;
  delete process.env.GSD_HOME;
  process.env.GSD_WORKSTREAM = 'test';
  delete process.env.GSD_PROJECT;
  process.env.CLAUDE_CONFIG_DIR = path.join(cwd, 'home', '.claude');
  try {
    return run(cwd);
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanup(cwd);
  }
}

function writeLayer(cwd, layer, value) {
  const paths = {
    workstream: path.join(cwd, '.planning', 'workstreams', 'test', 'config.json'),
    root: path.join(cwd, '.planning', 'config.json'),
    'global-defaults': path.join(process.env.HOME, '.gsd', 'defaults.json'),
    'runtime-local': path.join(cwd, '.claude', 'settings.local.json'),
    'runtime-shared': path.join(cwd, '.claude', 'settings.json'),
    'runtime-user': path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'),
  };
  if (!Object.hasOwn(paths, layer)) throw new RangeError(`unknown test layer: ${layer}`);
  const file = paths[layer];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
  return file;
}

function setPath(key, value) {
  return key.split('.').reverse().reduce((nested, segment) => ({ [segment]: nested }), value);
}

function corruptLayer(cwd, layer) {
  const file = writeLayer(cwd, layer, {});
  fs.writeFileSync(file, '{not json', 'utf8');
  return file;
}

/** Mute stderr while returning the typed unusable-config diagnostic count. */
function captureConfigDiagnostics(fn) {
  const before = _unusableInputEmissionCountForTests();
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    fn();
  } finally {
    process.stderr.write = originalWrite;
  }
  return _unusableInputEmissionCountForTests() - before;
}

const LADDERS = {
  A: ['workstream', 'root', 'global-defaults'],
  B: ['runtime-local', 'runtime-shared', 'runtime-user'],
};
const SAMPLES = [false, 0, '', [], {}, null, true, 7, 'head', [1], { note: 'value' }];

function writeState(cwd, layer, key, state) {
  if (state.kind === 'absent') return;
  if (state.kind === 'corrupt') corruptLayer(cwd, layer);
  else if (state.kind === 'empty') writeLayer(cwd, layer, {});
  else if (state.kind === 'nullParent') writeLayer(cwd, layer, { [key.split('.')[0]]: null });
  else writeLayer(cwd, layer, setPath(key, state.value));
}

/**
 * The ADR-1411 ladder walk for a replacing key, written apart from the module: the
 * first layer holding the key wins; a non-object parent stops every lower layer; an unusable layer counts only
 * above the winner.
 */
function expectedLadder(family, states, fallback) {
  let fault = null;
  let faults = 0;
  let empty = false;
  let workstreamMissing = false;
  const ladder = LADDERS[family];
  if (!Array.isArray(ladder)) throw new RangeError(`unknown test family: ${family}`);
  for (const [index, state] of states.entries()) {
    const layer = ladder[index];
    if (typeof layer !== 'string') throw new RangeError(`missing layer ${index} for ${family}`);
    if (state.kind === 'absent' || state.kind === 'corrupt') {
      if (layer === 'workstream') workstreamMissing = true;
      if (state.kind === 'corrupt') {
        fault ??= 'config_unparseable';
        faults += 1;
      }
      continue;
    }
    if (state.kind === 'empty') {
      empty = true;
      continue;
    }
    if (state.kind === 'nullParent') {
      return { resolution: { found: false, value: undefined, layer: null,
        reason: fault ?? (empty ? 'configured_empty' : 'not_configured') }, faults };
    }
    return {
      resolution: { found: true, value: state.value, layer,
        reason: fault ?? (layer === 'root' && workstreamMissing ? 'workstream_fallback' : 'resolved') },
      faults,
    };
  }
  if (fallback.found) return { resolution: { ...fallback, reason: fault ?? 'resolved' }, faults };
  return {
    resolution: { found: false, value: undefined, layer: null,
      reason: fault ?? (empty ? 'configured_empty' : 'not_configured') },
    faults,
  };
}

describe('Config Value Resolution Module (#5096)', () => {
  test('fast-check JSONC comments and trailing commas preserve JSON-safe values', () => {
    fc.assert(fc.property(fc.jsonValue(), fc.string({ maxLength: 120 }), (value, comment) => {
      fc.pre(!comment.includes('*/'));
      const json = JSON.stringify(value);
      // JSON.stringify confines the value to its own string-safe token stream;
      // comments and a trailing comma are inserted only in the wrapper object.
      const lineComment = JSON.stringify(comment);
      const jsonc = `{ /* ${comment} */ "fixture": // ${lineComment}\n${json}, /* ${comment} */ }`;
      // The known string-comma bug is tracked separately; keep this generator
      // discriminating for comment handling without absorbing that follow-up.
      fc.pre(!/,\s{0,4096}[}\]]/.test(json));
      assert.deepEqual(parseJsonc(jsonc), { fixture: value });
    }));
  });

  test('fast-check ladder property: value, layer, reason and diagnostics across both families', () => {
    const specs = [
      { key: 'project_code', family: 'A', dotted: false },
      { key: 'git.create_tag', family: 'A', dotted: true },
      { key: 'worktree.baseRef', family: 'B', dotted: true },
    ];
    // Central keys, so every JSON type is eligible (a federated key's type check has its own test).
    // Below every file: the builtin default, the schema default, and none at all.
    const fallbacks = new Map(specs.map((spec) =>
      [spec.key, withLayers((cwd) => resolveConfigValue(spec.key, { cwd }))]));
    assert.deepEqual([...fallbacks.values()].map((fallback) => fallback.layer),
      ['builtin-default', 'schema-default', null]);
    const layerState = (dotted) => fc.oneof(
      fc.constant({ kind: 'absent' }),
      fc.constant({ kind: 'empty' }),
      fc.constant({ kind: 'corrupt' }),
      fc.constantFrom(...SAMPLES).map((value) => ({ kind: 'value', value })),
      ...(dotted ? [fc.constant({ kind: 'nullParent' })] : []),
    );
    fc.assert(fc.property(
      fc.constantFrom(...specs).chain((spec) => fc.tuple(
        fc.constant(spec),
        fc.tuple(layerState(spec.dotted), layerState(spec.dotted), layerState(spec.dotted)),
      )),
      ([spec, states]) => {
        withLayers((cwd) => {
          const ladder = LADDERS[spec.family];
          if (!Array.isArray(ladder)) throw new RangeError(`unknown test family: ${spec.family}`);
          ladder.forEach((layer, index) => {
            const state = states[index];
            if (!state) throw new RangeError(`missing state ${index} for ${spec.family}`);
            writeState(cwd, layer, spec.key, state);
          });
          let actual;
          const diagnostics = captureConfigDiagnostics(() => {
            actual = resolveConfigValue(spec.key, { cwd });
          });
          const expected = expectedLadder(spec.family, states, fallbacks.get(spec.key));
          assert.deepEqual(actual, expected.resolution);
          assert.equal(diagnostics, expected.faults);
        });
      },
    ));
  });

  test('fast-check merge property: per-leaf winners, producing layer and any-layer faults', () => {
    const layerState = fc.oneof(
      fc.constant({ kind: 'absent' }),
      fc.constant({ kind: 'corrupt' }),
      fc.subarray(['planner', 'executor', 'verifier'], { minLength: 1 }).map((leaves) => ({ kind: 'leaves', leaves })),
    );
    fc.assert(fc.property(fc.tuple(layerState, layerState, layerState), (states) => {
      withLayers((cwd) => {
        const value = {};
        const composite = {};
        let layer = null;
        let fault = null;
        let faults = 0;
        for (let index = LADDERS.A.length - 1; index >= 0; index--) {
          const name = LADDERS.A[index];
          const state = states[index];
          if (state.kind === 'corrupt') corruptLayer(cwd, name);
          if (state.kind !== 'leaves') continue;
          writeLayer(cwd, name, { model_overrides: Object.fromEntries(state.leaves.map((leaf) => [leaf, name])) });
          for (const leaf of state.leaves) {
            value[leaf] = name;
            composite[leaf] = name;
          }
          layer = name;
        }
        for (const state of states) {
          if (state.kind === 'corrupt') {
            fault ??= 'config_unparseable';
            faults += 1;
          }
        }
        let actual;
        const diagnostics = captureConfigDiagnostics(() => {
          actual = resolveConfigValue('model_overrides', { cwd });
        });
        // A merge key has no default, so a lower leaf joins the answer and its fault always counts.
        const expected = layer === null
          ? { found: false, value: undefined, layer: null, reason: fault ?? 'not_configured' }
          : { found: true, value, layer, composite,
            reason: fault ?? (layer === 'root' && states[0].kind !== 'leaves' ? 'workstream_fallback' : 'resolved') };
        assert.deepEqual(actual, expected);
        assert.equal(diagnostics, faults);
      });
    }));
  });

  test('every file layer resolves each JSON type and an absent higher layer', () => {
    const cases = [
      ['project_code', ['workstream', 'root', 'global-defaults']],
      ['worktree.baseRef', ['runtime-local', 'runtime-shared', 'runtime-user']],
    ];
    for (const [key, layers] of cases) {
      for (const layer of layers) {
        for (const value of [false, 0, '', [], {}, null]) {
          withLayers((cwd) => {
            writeLayer(cwd, layer, setPath(key, value));
            const actual = resolveConfigValue(key, { cwd });
            assert.equal(actual.found, true);
            assert.deepEqual(actual.value, value);
            assert.equal(actual.layer, layer);
          });
        }
      }
    }
  });

  test('schema and builtin defaults retain their own origin, never a file origin', () => {
    withLayers((cwd) => {
      assert.deepEqual(resolveConfigValue('git.create_tag', { cwd }), {
        found: true, value: true, layer: 'schema-default', reason: 'resolved',
      });
      assert.deepEqual(resolveConfigValue('project_code', { cwd }), {
        found: true, value: null, layer: 'builtin-default', reason: 'resolved',
      });
    });
  });

  test('empty configured files and genuinely absent keys have distinct reasons', () => {
    withLayers((cwd) => {
      const key = 'model_overrides.sample';
      assert.deepEqual(resolveConfigValue(key, { cwd }), {
        found: false, value: undefined, layer: null, reason: 'not_configured',
      });
      writeLayer(cwd, 'root', {});
      assert.deepEqual(resolveConfigValue(key, { cwd }), {
        found: false, value: undefined, layer: null, reason: 'configured_empty',
      });
      assert.deepEqual(resolveConfigValue('worktree.baseRef', { cwd }), {
        found: false, value: undefined, layer: null, reason: 'not_configured',
      });
      writeLayer(cwd, 'runtime-local', {});
      assert.deepEqual(resolveConfigValue('worktree.baseRef', { cwd }), {
        found: false, value: undefined, layer: null, reason: 'configured_empty',
      });
    });
  });

  test('malformed and unreadable inputs remain distinguishable from absence', () => {
    withLayers((cwd) => {
      const file = writeLayer(cwd, 'root', {});
      fs.writeFileSync(file, '{invalid', 'utf8');
      assert.equal(resolveConfigValue('model_overrides.sample', { cwd }).reason, 'config_unparseable');
      cleanup(file);
      fs.mkdirSync(file);
      assert.equal(resolveConfigValue('model_overrides.sample', { cwd }).reason, 'config_unreadable');
    });
  });

  test('top-level null, array and scalar layer documents are unusable, never absent', () => {
    for (const [layer, key] of [
      ['root', 'project_code'],
      ['runtime-shared', 'worktree.baseRef'],
    ]) {
      for (const value of [null, [], 0, 'text']) {
        withLayers((cwd) => {
          const file = writeLayer(cwd, layer, {});
          fs.writeFileSync(file, JSON.stringify(value), 'utf8');
          let result;
          const diagnostics = captureConfigDiagnostics(() => {
            result = resolveConfigValue(key, { cwd });
          });
          assert.equal(result.reason, 'config_unparseable');
          assert.equal(diagnostics, 1);
        });
      }
    }
  });

  test('a corrupt higher layer does not hide the lower value or its origin', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'root', { project_code: 'working' });
      corruptLayer(cwd, 'workstream');
      const diagnostics = captureConfigDiagnostics(() => {
        for (let i = 0; i < 2; i++) {
          const result = resolveConfigValue('project_code', { cwd });
          assert.equal(result.value, 'working');
          assert.equal(result.layer, 'root');
          assert.equal(result.reason, 'config_unparseable');
        }
      });
      assert.equal(diagnostics, 1);
    });
  });

  test('an unusable layer below a healthy winner neither degrades the key nor warns', () => {
    withLayers((cwd) => {
      delete process.env.GSD_WORKSTREAM;
      writeLayer(cwd, 'root', { project_code: 'ABC' });
      corruptLayer(cwd, 'global-defaults');
      writeLayer(cwd, 'runtime-local', { worktree: { baseRef: 'local' } });
      corruptLayer(cwd, 'runtime-user');
      const diagnostics = captureConfigDiagnostics(() => {
        assert.deepEqual(resolveConfigValue('project_code', { cwd }), {
          found: true, value: 'ABC', layer: 'root', reason: 'resolved',
        });
        assert.deepEqual(resolveConfigValue('worktree.baseRef', { cwd }), {
          found: true, value: 'local', layer: 'runtime-local', reason: 'resolved',
        });
      });
      assert.equal(diagnostics, 0);
    });
  });

  test('an unusable layer above the winner degrades the key without promising defaults', () => {
    withLayers((cwd) => {
      corruptLayer(cwd, 'runtime-shared');
      writeLayer(cwd, 'runtime-user', { worktree: { baseRef: 'user' } });
      const diagnostics = captureConfigDiagnostics(() => {
        assert.deepEqual(resolveConfigValue('worktree.baseRef', { cwd }), {
          found: true, value: 'user', layer: 'runtime-user', reason: 'config_unparseable',
        });
      });
      assert.equal(diagnostics, 1);
    });
  });

  test('a declared merge key is degraded by an unusable layer below its producing layer', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'workstream', { model_overrides: { planner: 'workstream' } });
      corruptLayer(cwd, 'global-defaults');
      let result;
      const diagnostics = captureConfigDiagnostics(() => {
        result = resolveConfigValue('model_overrides', { cwd });
      });
      assert.deepEqual(result, {
        found: true, value: { planner: 'workstream' }, layer: 'workstream',
        reason: 'config_unparseable', composite: { planner: 'workstream' },
      });
      assert.equal(diagnostics, 1);
    });
  });

  test('JSONC settings and an explicit null preserve runtime provenance', () => {
    withLayers((cwd) => {
      const file = writeLayer(cwd, 'runtime-shared', {});
      fs.writeFileSync(file, '{ // runtime setting\n "worktree": { "baseRef": null, },\n}', 'utf8');
      writeLayer(cwd, 'runtime-user', { worktree: { baseRef: 'head' } });
      assert.deepEqual(resolveConfigValue('worktree.baseRef', { cwd }), {
        found: true, value: null, layer: 'runtime-shared', reason: 'resolved',
      });
    });
  });

  test('declared merge keys retain per-leaf provenance and deep effort overrides', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'global-defaults', {
        effort: { agent_overrides: { planner: 'low', executor: 'high' } },
      });
      writeLayer(cwd, 'root', {
        effort: { agent_overrides: { planner: 'xhigh' } },
      });
      const result = resolveConfigValue('effort', { cwd });
      assert.equal(result.found, true);
      assert.equal(result.layer, 'root');
      assert.equal(result.value.agent_overrides.planner, 'xhigh');
      assert.equal(result.value.agent_overrides.executor, 'high');
      assert.equal(result.composite['agent_overrides.planner'], 'root');
      assert.equal(result.composite['agent_overrides.executor'], 'global-defaults');
    });
  });

  test('all declared object merges preserve sibling leaves and their origins', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'global-defaults', {
        model_overrides: { planner: 'global', executor: 'global' },
        agent_tools: { planner: ['Read'], executor: ['Bash'] },
        agent_skills: { planner: ['global'], executor: ['global'] },
      });
      writeLayer(cwd, 'root', {
        model_overrides: { planner: 'project' },
        agent_tools: { planner: [] },
        agent_skills: { planner: ['project'] },
      });
      for (const [key, expected] of [
        ['model_overrides', { planner: 'project', executor: 'global' }],
        ['agent_tools', { planner: [], executor: ['Bash'] }],
        ['agent_skills', { planner: ['project'], executor: ['global'] }],
      ]) {
        const result = resolveConfigValue(key, { cwd });
        assert.equal(result.layer, 'root');
        assert.deepEqual(result.value, expected);
        assert.equal(result.composite.planner, 'root');
        assert.equal(result.composite.executor, 'global-defaults');
      }
    });
  });

  test('a declared merge key with null replaces lower layers without object spreading', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'global-defaults', { agent_tools: { planner: ['Read'] } });
      writeLayer(cwd, 'root', { agent_tools: null });
      const result = resolveConfigValue('agent_tools', { cwd });
      assert.equal(result.found, true);
      assert.equal(result.value, null);
      assert.equal(result.layer, 'root');
      assert.equal(result.composite, undefined);
    });
  });

  test('empty nested merge adds no leaf and cannot claim a higher producing layer', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'global-defaults', { effort: { agent_overrides: { planner: 'low' } } });
      writeLayer(cwd, 'root', { effort: { agent_overrides: {} } });
      const result = resolveConfigValue('effort', { cwd });
      assert.equal(result.layer, 'global-defaults');
      assert.equal(result.composite['agent_overrides.planner'], 'global-defaults');
    });
  });

  test('an empty object replacing a lower null owns the composite container', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'global-defaults', { model_overrides: null });
      writeLayer(cwd, 'root', { model_overrides: {} });
      const result = resolveConfigValue('model_overrides', { cwd });
      assert.deepEqual(result.value, {});
      assert.equal(result.layer, 'root');
      assert.deepEqual(result.composite, {});
    });
  });

  test('an explicitly empty composite container owns its layer even above empty defaults', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'root', { agent_skills: {} });
      const result = resolveConfigValue('agent_skills', { cwd });
      assert.deepEqual(result.value, {});
      assert.equal(result.layer, 'root');
      assert.deepEqual(result.composite, {});
    });
  });

  test('a configured null container blocks inherited descendant values', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'global-defaults', { agent_skills: { planner: true } });
      writeLayer(cwd, 'root', { agent_skills: null });
      const result = resolveConfigValue('agent_skills.planner', { cwd });
      assert.equal(result.found, false);
      assert.equal(result.value, undefined);
      assert.equal(result.layer, null);
    });
  });

  test('a null parent blocks lower files, schema defaults and builtin defaults', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'root', { workflow: null, git: null });
      writeLayer(cwd, 'global-defaults', {
        workflow: { research: false },
        git: { branching_strategy: 'global' },
      });
      const schema = resolveConfigValue('workflow.research', { cwd });
      assert.deepEqual(schema, {
        found: false, value: undefined, layer: null, reason: 'not_configured',
      });
      const builtin = resolveConfigValue('git.branching_strategy', { cwd });
      assert.deepEqual(builtin, {
        found: false, value: undefined, layer: null, reason: 'not_configured',
      });
      let assembled;
      captureConfigDiagnostics(() => {
        assembled = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
      });
      assert.equal(assembled.workflow?.research, undefined);
      assert.equal(assembled.research, undefined);
      assert.equal(assembled.branching_strategy, undefined); // the loader flattens git.*
    });
  });

  test('section sentinels independently discover the assembled projections a null parent must remove', () => {
    const overrides = {
      'git.repo_tagging': 'per_repo',
      'git.protected_branches': ['sentinel-protected'],
      'git.allow_default_branch_commits': true,
      'git.base_branch': 'sentinel-base',
      'git.quick_branch_template': 'sentinel/{slug}',
      'review.max_prompt_tokens': 7319,
    };
    for (const section of ['workflow', 'git', 'planning', 'planner', 'review']) {
      const samples = ['root', 'global-defaults'].map((source) =>
        withLayers((cwd) => {
          const schema = getCapabilityConfigSchema(resolveProjectContext(cwd));
          const defaults = declaredDefaults[section];
          const fields = new Set(Object.keys(defaults));
          for (const key of [...VALID_CONFIG_KEYS, ...Object.keys(schema)]) {
            const segments = key.split('.');
            if (segments.length === 2 && segments[0] === section) fields.add(segments[1]);
          }
          const sentinels = {};
          for (const field of fields) {
            const key = `${section}.${field}`;
            const value = defaults[field];
            const alternatives = schema[key]?.enum;
            if (Object.hasOwn(overrides, key)) sentinels[field] = overrides[key];
            else if (Array.isArray(alternatives) && alternatives.some((candidate) => !isDeepStrictEqual(candidate, value))) {
              sentinels[field] = alternatives.find((candidate) => !isDeepStrictEqual(candidate, value));
            } else if (typeof value === 'boolean') sentinels[field] = !value;
            else if (typeof value === 'number') sentinels[field] = value + 7319;
            else if (Array.isArray(value)) sentinels[field] = [`sentinel-${field}`];
            else sentinels[field] = `sentinel-${section}-${field}`;
          }
          writeLayer(cwd, source, {});
          const empty = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
          writeLayer(cwd, source, { [section]: sentinels });
          const configured = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
          writeLayer(cwd, source, { [section]: null });
          const blocked = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
          return { source, empty, configured, blocked };
        }),
      );
      // Discover producer dependencies BEFORE consulting the policy or blocked
      // output. The two loaders expose different projections; use their union.
      // A key present on one side only reads as `undefined` on the other by design.
      const at = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);
      const dependentKeys = new Set(samples.flatMap(({ empty, configured }) =>
        [...new Set([...Object.keys(empty), ...Object.keys(configured)])]
          .filter((key) => !isDeepStrictEqual(at(empty, key), at(configured, key)))));
      assert.ok(dependentKeys.size > 0, `${section} sentinels must reach a loader`);
      for (const { source, empty, configured, blocked } of samples) {
        for (const key of dependentKeys) {
          if (!Object.hasOwn(empty, key) && !Object.hasOwn(configured, key)) continue;
          if (BARRIER_FAIL_SAFE_PROJECTIONS.has(key)) assert.deepEqual(blocked[key], empty[key]);
          else {
            assert.equal(Object.hasOwn(blocked, key), false, `${source} ${section}.${key} discovered by sentinel`);
            assert.ok(BLOCKED_SECTION_PROJECTIONS[section].includes(key), `${key} needs a barrier policy entry`);
          }
        }
      }
    }
  });

  test('an explicit flat value wins over its blocked nested alias in every blocked section', () => {
    // Derived from the loader's own alias table, so a section whose flat key is
    // published inside its container (`review.max_prompt_tokens`) is covered too.
    let defaults;
    withLayers((cwd) => {
      writeLayer(cwd, 'root', {});
      defaults = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
    });
    const sentinel = (alias) => {
      const current = readResolvedAlias(defaults, alias);
      if (typeof current === 'boolean') return !current;
      if (typeof current === 'number') return current + 7;
      if (Array.isArray(current)) return ['sentinel-repo'];
      if (alias.key === 'max_prompt_tokens') return 5000;
      return `${alias.key}-sentinel`;
    };
    const covered = new Set();
    for (const section of Object.keys(BLOCKED_SECTION_PROJECTIONS)) {
      const aliases = CONFIG_KEY_ALIASES.filter((alias) => alias.section === section);
      if (aliases.length === 0) continue;
      const values = Object.fromEntries(aliases.map((alias) => [alias.key, sentinel(alias)]));
      withLayers((cwd) => {
        writeLayer(cwd, 'root', { [section]: null, ...values });
        const assembled = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
        for (const alias of aliases) {
          assert.deepEqual(readResolvedAlias(assembled, alias), values[alias.key], `${section}: ${alias.key} at ${alias.resolvedAt}`);
          // C1's public per-key API accepts declared keys, not every legacy
          // flat loader alias (e.g. branching_strategy or text_mode).
          if (VALID_CONFIG_KEYS.has(alias.key)) assert.deepEqual(resolveConfigValue(alias.key, { cwd }).value, values[alias.key]);
        }
      });
      covered.add(section);
    }
    assert.deepEqual([...covered].sort(), ['git', 'planning', 'review', 'workflow']);
  });

  test('a blocked workflow section drops the flat security_audit_phase key (#6222)', () => {
    withLayers((cwd) => {
      // The global-defaults layer (no .planning/ in the cwd) is where the flat key
      // is visible: present while workflow is an object, gone once workflow is null.
      writeLayer(cwd, 'global-defaults', { workflow: {} });
      assert.equal(
        Object.hasOwn(loadConfigResolved(stubProjectContext(cwd), { persist: false }).config, 'security_audit_phase'),
        true
      );
      writeLayer(cwd, 'global-defaults', { workflow: null });
      assert.equal(
        Object.hasOwn(loadConfigResolved(stubProjectContext(cwd), { persist: false }).config, 'security_audit_phase'),
        false
      );
    });
  });

  test('a blocked review section keeps only its explicit flat field', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'root', { review: null, max_prompt_tokens: 5000 });
      assert.deepEqual(loadConfigResolved(stubProjectContext(cwd), { persist: false }).config.review, { max_prompt_tokens: 5000 });
      writeLayer(cwd, 'root', { review: null });
      assert.equal(Object.hasOwn(loadConfigResolved(stubProjectContext(cwd), { persist: false }).config, 'review'), false);
    });
  });

  test('declared projection table shape: empty/object controls on both loader paths', () => {
    // A table-shape check only: `expected` below derives from BLOCKED_SECTION_PROJECTIONS, so this
    // is circular by construction. The sentinel test above is the independent oracle.
    for (const source of ['root', 'global-defaults']) {
      for (const [section, keys] of Object.entries(BLOCKED_SECTION_PROJECTIONS)) {
        withLayers((cwd) => {
          writeLayer(cwd, source, {});
          const empty = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
          writeLayer(cwd, source, { [section]: {} });
          const object = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
          writeLayer(cwd, source, { [section]: null });
          const blocked = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
          // This secondary check pins the declared policy on both loader shapes;
          // the sentinel test above independently discovers its required keys.
          const disappeared = Object.keys(empty).filter((key) => !Object.hasOwn(blocked, key));
          const expected = keys.filter((key) => !BARRIER_FAIL_SAFE_PROJECTIONS.has(key));
          // Some section containers are materialized only when explicitly set.
          const materialized = Object.keys(object).filter((key) => !Object.hasOwn(blocked, key));
          assert.deepEqual(disappeared.sort(), expected.filter((key) => Object.hasOwn(empty, key)).sort(), `${source} ${section}: empty`);
          assert.deepEqual(materialized.sort(), expected.filter((key) => Object.hasOwn(object, key)).sort(), `${source} ${section}: object control`);
          for (const key of keys) {
            // This table spans both loader shapes; a flat global-defaults key
            // may be nested-only (or absent) on the project branch.
            if (Object.hasOwn(empty, key)) {
              assert.ok(Object.hasOwn(object, key), `${source} ${section}.${key} survives an object parent`);
              if (key !== section) assert.deepEqual(object[key], empty[key], `${source} ${section}.${key} preserves its default`);
            }
            if (BARRIER_FAIL_SAFE_PROJECTIONS.has(key)) {
              assert.equal(blocked[key], object[key], 'fail-safe survives in the same oracle');
            } else {
              assert.equal(Object.hasOwn(blocked, key), false, `${source} ${section}.${key}`);
            }
          }
        });
      }
    }
  });

  test('planner null keeps the assembled watchdog fail-safe while raw resolution stays absent', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'root', { planner: null });
      const assembled = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
      assert.equal(assembled.planner_stall_detection_enabled, true);
      assert.deepEqual(resolveConfigValue('planner.stall_detection_enabled', { cwd }), {
        found: false, value: undefined, layer: null, reason: 'not_configured',
      });
    });
  });

  test('any present non-object parent resolves what loadConfig assembles for the same files', () => {
    for (const parent of [null, 'text', [], 7, {}]) {
      withLayers((cwd) => {
        writeLayer(cwd, 'workstream', { workflow: parent });
        writeLayer(cwd, 'root', { workflow: { research: false } });
        let assembled;
        let resolution;
        captureConfigDiagnostics(() => {
          assembled = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config.workflow?.research;
          resolution = resolveConfigValue('workflow.research', { cwd });
        });
        // Only an object parent lets the root file's leaf through; every other parent blocks all defaults.
        const inherited = typeof parent === 'object' && parent !== null && !Array.isArray(parent);
        assert.equal(assembled, inherited ? false : undefined);
        assert.deepEqual(resolution, inherited
          ? { found: true, value: false, layer: 'root', reason: 'resolved' }
          : { found: false, value: undefined, layer: null, reason: 'not_configured' });
      });
    }
  });

  test('an object workstream parent overrides a lower non-object root parent as the loader merge does', () => {
    // `_deepMergeConfig` replaces a null/scalar/array base parent with the overlay's
    // object, so the assembled loader sees an object parent here. The resolver must agree.
    for (const parent of [null, 'text', [], 7]) {
      withLayers((cwd) => {
        writeLayer(cwd, 'root', { workflow: parent });
        writeLayer(cwd, 'workstream', { workflow: {} });
        let assembled;
        let resolution;
        captureConfigDiagnostics(() => {
          assembled = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config.research;
          resolution = resolveConfigValue('workflow.research', { cwd });
        });
        assert.equal(resolution.found, true, `root workflow=${JSON.stringify(parent)}`);
        assert.equal(resolution.value, assembled);
        assert.ok(['schema-default', 'builtin-default'].includes(resolution.layer), String(resolution.layer));
        const opposite = !assembled;
        writeLayer(cwd, 'workstream', { workflow: { research: opposite } });
        captureConfigDiagnostics(() => {
          assembled = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config.research;
          resolution = resolveConfigValue('workflow.research', { cwd });
        });
        assert.equal(assembled, opposite);
        assert.deepEqual(resolution, { found: true, value: opposite, layer: 'workstream', reason: 'resolved' });
      });
    }
  });

  test('parallelization stays outside the barrier: loader default, resolver found:false', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'root', {});
      const fallback = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config.parallelization;
      writeLayer(cwd, 'root', { parallelization: null });
      assert.equal(loadConfigResolved(stubProjectContext(cwd), { persist: false }).config.parallelization, fallback);
      assert.deepEqual(resolveConfigValue('parallelization.enabled', { cwd }), {
        found: false, value: undefined, layer: null, reason: 'not_configured',
      });
      // A boolean is the legitimate flat spelling, which is why the key cannot be a barrier section.
      for (const flag of [true, false]) {
        writeLayer(cwd, 'root', { parallelization: flag });
        assert.equal(loadConfigResolved(stubProjectContext(cwd), { persist: false }).config.parallelization, flag);
      }
      // `parallelization.enabled` is not an eligible resolver key, so it reads as not configured
      // in every state, even when the object spelling is set. Eligibility is not widened here.
      writeLayer(cwd, 'root', { parallelization: { enabled: false } });
      assert.equal(loadConfigResolved(stubProjectContext(cwd), { persist: false }).config.parallelization, false);
      assert.deepEqual(resolveConfigValue('parallelization.enabled', { cwd }), {
        found: false, value: undefined, layer: null, reason: 'not_configured',
      });
    });
  });

  test('a stray flat key without an alias entry does not survive a blocked section', () => {
    // `repo_tagging` and `tdd_mode` are read from their nested spelling only, so a top-level
    // key of the same name is not an explicit flat value and must not keep the projection.
    for (const [section, key, value] of [['git', 'repo_tagging', 'per_repo'], ['workflow', 'tdd_mode', true]]) {
      assert.equal(CONFIG_KEY_ALIASES.some((alias) => alias.key === key), false, `${key} must stay nested-only`);
      withLayers((cwd) => {
        writeLayer(cwd, 'root', { [section]: null, [key]: value });
        let assembled;
        captureConfigDiagnostics(() => {
          assembled = loadConfigResolved(stubProjectContext(cwd), { persist: false }).config;
        });
        assert.equal(Object.hasOwn(assembled, key), false, `${section}: ${key}`);
      });
    }
  });

  test('the global-defaults branch keeps the flat key it reads under a blocked section', () => {
    // With no project config the loader reads `research_before_questions` flat from
    // ~/.gsd/defaults.json (#3894). It has no alias entry, but it is an explicit flat value there.
    withLayers((cwd) => {
      writeLayer(cwd, 'global-defaults', { workflow: null, research_before_questions: true });
      let assembled;
      captureConfigDiagnostics(() => {
        assembled = loadConfigResolved(stubProjectContext(cwd), { persist: false });
      });
      assert.equal(assembled.source, 'global-defaults');
      assert.equal(assembled.config.research_before_questions, true);
      // A non-explicit sibling projection under the same null section is still removed.
      assert.equal(Object.hasOwn(assembled.config, 'research'), false);
    });
  });

  test('family B null parents block values from lower runtime layers', () => {
    for (const [higher, lower] of [
      ['runtime-local', 'runtime-shared'],
      ['runtime-local', 'runtime-user'],
      ['runtime-shared', 'runtime-user'],
    ]) {
      withLayers((cwd) => {
        writeLayer(cwd, lower, { worktree: { baseRef: 'lower' } });
        assert.deepEqual(resolveConfigValue('worktree.baseRef', { cwd }), {
          found: true, value: 'lower', layer: lower, reason: 'resolved',
        });
        writeLayer(cwd, higher, { worktree: null });
        assert.deepEqual(resolveConfigValue('worktree.baseRef', { cwd }), {
          found: false, value: undefined, layer: null, reason: 'not_configured',
        });
      });
    }
  });

  test('a composite inherited from root records workstream fallback reason', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'root', { agent_tools: { planner: [] } });
      const result = resolveConfigValue('agent_tools', { cwd });
      assert.equal(result.layer, 'root');
      assert.equal(result.reason, 'workstream_fallback');
    });
  });

  test('unknown and inherited dotted keys cannot become configured', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'root', { project_code: 'owned' });
      assert.equal(resolveConfigValue('arbitrary.key', { cwd }).found, false);
      assert.equal(resolveConfigValue('agent_skills.__proto__', { cwd }).found, false);
      assert.throws(() => resolveConfigValue('worktree.baseRef', { cwd, family: 'A' }), RangeError);
      assert.throws(() => resolveConfigValue('project_code', { cwd, family: 'B' }), RangeError);
    });
  });

  test('GSD_PROJECT-only scope reads its active config, not an unrelated project root', () => {
    withLayers((cwd) => {
      process.env.GSD_PROJECT = 'client';
      delete process.env.GSD_WORKSTREAM;
      writeLayer(cwd, 'root', { project_code: 'unrelated' });
      const scoped = path.join(cwd, '.planning', 'client', 'config.json');
      fs.mkdirSync(path.dirname(scoped), { recursive: true });
      fs.writeFileSync(scoped, JSON.stringify({ project_code: 'client' }));
      const result = resolveConfigValue('project_code', { cwd });
      assert.equal(result.value, 'client');
      // `root` names the active project's own config, as the loader's `source` does.
      assert.equal(result.layer, 'root');
      assert.equal(loadConfigResolved(stubProjectContext(cwd), { persist: false }).source, 'root');
    });
  });

  test('federated values with wrong type or invalid enum report the mismatch and fall through', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'root', { workflow: { ai_integration_phase: 'false', code_review_depth: 'invalid' } });
      for (const [key, expected] of [
        ['workflow.ai_integration_phase', true],
        ['workflow.code_review_depth', 'standard'],
      ]) {
        const result = resolveConfigValue(key, { cwd });
        assert.equal(result.value, expected);
        assert.equal(result.layer, 'schema-default');
        assert.equal(result.reason, 'config_type_mismatch');
      }
    });
  });

  test('legacy multiRepo detection is completed in memory without a config rewrite', () => {
    withLayers((cwd) => {
      const subrepo = path.join(cwd, 'api', '.git');
      fs.mkdirSync(subrepo, { recursive: true });
      const file = writeLayer(cwd, 'root', { multiRepo: true });
      const before = fs.readFileSync(file, 'utf8');
      const result = resolveConfigValue('planning.sub_repos', { cwd });
      assert.deepEqual(result.value, ['api']);
      assert.equal(result.layer, 'root');
      assert.equal(fs.readFileSync(file, 'utf8'), before);
    });
  });

  test('legacy multiRepo discovery is cached per resolution, including empty results', (t) => {
    withLayers((cwd) => {
      for (const layer of ['workstream', 'root', 'global-defaults']) {
        writeLayer(cwd, layer, { multiRepo: true });
      }
      const readdir = fs.readdirSync;
      let scans = 0;
      t.mock.method(fs, 'readdirSync', (dir, ...args) => {
        if (dir === cwd) scans += 1;
        return readdir.call(fs, dir, ...args);
      });
      resolveConfigValue('planning.sub_repos', { cwd });
      assert.equal(scans, 1, 'all legacy layers share one discovery, even when empty');
      fs.mkdirSync(path.join(cwd, 'api', '.git'), { recursive: true });
      const result = resolveConfigValue('planning.sub_repos', { cwd });
      assert.deepEqual(result.value, ['api']);
      assert.equal(result.layer, 'workstream');
      assert.equal(scans, 2, 'a new resolution must refresh filesystem discovery');
    });
  });

  test('normalizes legacy keys per layer without writing to either file', () => {
    withLayers((cwd) => {
      const global = writeLayer(cwd, 'global-defaults', { base_branch: 'global' });
      const root = writeLayer(cwd, 'root', { base_branch: 'project' });
      const before = [fs.readFileSync(root, 'utf8'), fs.readFileSync(global, 'utf8')];
      const result = resolveConfigValue('git.base_branch', { cwd });
      assert.equal(result.value, 'project');
      assert.equal(result.layer, 'root');
      assert.deepEqual([fs.readFileSync(root, 'utf8'), fs.readFileSync(global, 'utf8')], before);
    });
  });
});

describe('family B per-call options (#6031)', () => {
  test('valueType "string" skips a layer whose value is not a string and lets a lower layer win', () => {
    withLayers((cwd) => {
      for (const bad of [null, 7, true, {}, []]) {
        writeLayer(cwd, 'runtime-local', { worktree: { baseRef: bad } });
        writeLayer(cwd, 'runtime-user', { worktree: { baseRef: 'head' } });
        const plain = resolveConfigValue('worktree.baseRef', { cwd, family: 'B' });
        assert.deepEqual([plain.found, plain.layer], [true, 'runtime-local'], `default ladder keeps ${JSON.stringify(bad)}`);
        const typed = resolveConfigValue('worktree.baseRef', { cwd, family: 'B', valueType: 'string' });
        assert.deepEqual([typed.found, typed.value, typed.layer], [true, 'head', 'runtime-user'], JSON.stringify(bad));
      }
    });
  });

  test('valueType "string" with no string anywhere reports config_type_mismatch', () => {
    withLayers((cwd) => {
      writeLayer(cwd, 'runtime-local', { worktree: { baseRef: 7 } });
      const typed = resolveConfigValue('worktree.baseRef', { cwd, family: 'B', valueType: 'string' });
      assert.deepEqual([typed.found, typed.layer, typed.reason], [false, null, 'config_type_mismatch']);
    });
  });

  test('io.readFile and io.userDir replace the filesystem reads of the family B ladder', () => {
    const user = path.join(path.sep, 'nowhere', 'user-claude');
    const reads = [];
    const files = { [path.join(user, 'settings.json')]: JSON.stringify({ worktree: { baseRef: 'head' } }) };
    const io = { userDir: user, readFile: (file) => { reads.push(file); return Object.hasOwn(files, file) ? files[file] : null; } };
    const found = resolveConfigValue('worktree.baseRef', { cwd: path.join(path.sep, 'nowhere', 'repo'), family: 'B', io });
    assert.deepEqual([found.found, found.value, found.layer], [true, 'head', 'runtime-user']);
    assert.equal(reads.length, 3);
    const skipped = resolveConfigValue('worktree.baseRef', { cwd: path.join(path.sep, 'nowhere', 'repo'), family: 'B', io: { ...io, userDir: null } });
    assert.equal(skipped.found, false);
  });
});
