// allow-test-rule: source-text-is-the-product /gsd-surface command doc and its generated skill copies are the runtime instructions (#6689)
'use strict';

// #6689: applySurface rewrote the whole skill surface from an empty or unusable manifest, and the
// /gsd-surface command doc passed `manifest`, `runtime`, `scope` and `CLUSTERS` it never defined.
// applySurface now refuses such a manifest before it stages, copies, prunes or writes state, and the
// doc carries one runnable setup snippet that defines every value later snippets use.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fc = require('fast-check');

const { applySurface, listSurface, writeSurface, readSurface } = require('../gsd-core/bin/lib/surface.cjs');
const { loadSkillsManifest } = require('../gsd-core/bin/lib/install-profiles.cjs');
const { resolveRuntimeArtifactLayout } = require('../gsd-core/bin/lib/runtime-artifact-layout.cjs');
const { CLUSTERS } = require('../gsd-core/bin/lib/clusters.cjs');
const { cleanup } = require('./helpers.cjs');
const { copyRuntimeFixture } = require('./helpers/install-shared.cjs');

const ROOT = path.join(__dirname, '..');
const REAL_COMMANDS_DIR = path.join(ROOT, 'commands', 'gsd');
const REFUSAL = /skill manifest is empty or unusable/;
const FULL_STATE = { baseProfile: 'full', disabledClusters: [], explicitAdds: [], explicitRemoves: [] };

/** Every file path and its bytes' digest under `root`, plus every directory: a change anywhere shows up. */
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(full)}`;
      else if (entry.isDirectory()) { out[`${rel}/`] = 'dir'; walk(full); }
      else out[rel] = crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(root);
  return out;
}

function installed(t) {
  const fx = copyRuntimeFixture({ runtime: 'claude', scope: 'global' });
  t.after(() => cleanup(fx.root));
  const layout = resolveRuntimeArtifactLayout('claude', fx.configDir, 'global');
  return { configDir: fx.configDir, root: fx.root, layout };
}

describe('#6689 applySurface refuses an empty or unusable skill manifest', () => {
  const unusable = [
    ['an empty Map', () => new Map()],
    ['undefined', () => undefined],
    ['null', () => null],
    ['a string', () => 'manifest'],
    ['an empty object', () => ({})],
    ['an object with no array value', () => ({ name: 'x', count: 3 })],
    ['a Map holding only agent-reference keys', () => new Map([['_calls_agents_help', ['gsd-planner']]])],
  ];

  test('control: the same installed tree with the real manifest is accepted', (t) => {
    const { configDir, layout } = installed(t);
    assert.doesNotThrow(() => applySurface(configDir, layout, loadSkillsManifest(REAL_COMMANDS_DIR), CLUSTERS, undefined, { surfaceState: FULL_STATE }));
    assert.deepEqual(readSurface(configDir), FULL_STATE);
  });

  for (const [label, make] of unusable) {
    test(`${label}: refused with a descriptive error and nothing on disk changes`, (t) => {
      const { configDir, root, layout } = installed(t);
      writeSurface(configDir, { ...FULL_STATE, disabledClusters: ['docs'] });
      const before = snapshot(root);
      assert.throws(
        () => applySurface(configDir, layout, make(), CLUSTERS, undefined, { surfaceState: FULL_STATE }),
        REFUSAL,
      );
      assert.deepEqual(snapshot(root), before, 'skills, agents, commands and surface state must be byte-identical');
    });
  }

  test('a reset candidate (surfaceState: null) on an empty manifest keeps the state file', (t) => {
    const { configDir, root, layout } = installed(t);
    writeSurface(configDir, { ...FULL_STATE, disabledClusters: ['ui'] });
    const before = snapshot(root);
    assert.throws(() => applySurface(configDir, layout, new Map(), CLUSTERS, undefined, { surfaceState: null }), REFUSAL);
    assert.deepEqual(snapshot(root), before);
    assert.deepEqual(readSurface(configDir).disabledClusters, ['ui']);
  });

  test('an apply with no candidate state is refused too', (t) => {
    const { configDir, root, layout } = installed(t);
    const before = snapshot(root);
    assert.throws(() => applySurface(configDir, layout, new Map(), CLUSTERS), REFUSAL);
    assert.deepEqual(snapshot(root), before);
  });

  test('boundary: 0 skill stems refused, 1 and 2 proceed', (t) => {
    const { configDir, layout } = installed(t);
    assert.throws(() => applySurface(configDir, layout, new Map(), CLUSTERS, undefined, { surfaceState: FULL_STATE }), REFUSAL);
    assert.doesNotThrow(() => applySurface(configDir, layout, new Map([['help', []]]), CLUSTERS, undefined, { surfaceState: FULL_STATE }));
    assert.doesNotThrow(() => applySurface(configDir, layout, new Map([['help', []], ['next', []]]), CLUSTERS, undefined, { surfaceState: FULL_STATE }));
  });

  test('a legacy plain-object manifest with one array value still proceeds', (t) => {
    const { configDir, layout } = installed(t);
    assert.doesNotThrow(() => applySurface(configDir, layout, { help: [] }, CLUSTERS, undefined, { surfaceState: FULL_STATE }));
  });

  test('property: any manifest whose keys are all agent-reference keys is refused and the tree is unchanged', (t) => {
    const { configDir, root, layout } = installed(t);
    const before = snapshot(root);
    fc.assert(
      fc.property(fc.array(fc.string({ maxLength: 12 }), { maxLength: 4 }), (names) => {
        const manifest = new Map(names.map((n) => [`_calls_agents_${n}`, []]));
        let refused = false;
        try {
          applySurface(configDir, layout, manifest, CLUSTERS, undefined, { surfaceState: FULL_STATE });
        } catch (err) {
          refused = REFUSAL.test(String(err && err.message));
        }
        assert.deepEqual(snapshot(root), before);
        return refused;
      }),
      { numRuns: 12 },
    );
  });
});

describe('#6689 read-only surface operations keep their manifest handling', () => {
  test('listSurface takes a Map, a plain object and a parsed install manifest', (t) => {
    const { configDir } = installed(t);
    const fromMap = listSurface(configDir, loadSkillsManifest(REAL_COMMANDS_DIR), CLUSTERS);
    assert.ok(fromMap.enabled.length > 0);
    const plain = Object.fromEntries([...loadSkillsManifest(REAL_COMMANDS_DIR)]);
    assert.deepEqual(listSurface(configDir, plain, CLUSTERS).enabled, fromMap.enabled);
    const parsed = JSON.parse(fs.readFileSync(path.join(configDir, 'gsd-file-manifest.json'), 'utf8'));
    assert.ok(listSurface(configDir, parsed, CLUSTERS).enabled.length > 0);
  });

  test('listSurface over an empty Map still answers (empty lists) instead of throwing', (t) => {
    const { configDir } = installed(t);
    assert.deepEqual(listSurface(configDir, new Map(), CLUSTERS).enabled, []);
  });
});

// ── the command doc and its generated skill copies ──────────────────────────────────────────

const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

/** The JavaScript fences of a Markdown document, dedented, in order. */
function jsFences(text) {
  const out = [];
  const re = /^([ \t]*)```(?:js|javascript)\n([\s\S]*?)^[ \t]*```/gm;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const indent = m[1];
    out.push(m[2].split('\n').map((l) => (indent && l.startsWith(indent) ? l.slice(indent.length) : l)).join('\n'));
  }
  return out;
}

const COMMAND = read('commands', 'gsd', 'surface.md');
const COPIES = {
  skill: read('skills', 'gsd-surface', 'SKILL.md'),
  pi: read('pi', 'package-skills', 'gsd-surface', 'SKILL.md'),
};

describe('#6689 the /gsd-surface command doc defines everything its snippets use', () => {
  const fences = jsFences(COMMAND);
  const setupAt = fences.findIndex((f) => f.includes('// surface-setup'));

  test('one setup snippet comes before every other snippet', () => {
    assert.ok(setupAt >= 0, 'a js fence marked "// surface-setup" must exist');
    assert.equal(setupAt, 0, 'the setup snippet must be the first js fence');
  });

  test('the setup snippet defines runtime, scope, runtimeConfigDir, layout, manifest, CLUSTERS and registry', () => {
    const setup = fences[setupAt];
    for (const name of ['runtime', 'scope', 'runtimeConfigDir', 'layout', 'manifest', 'CLUSTERS', 'registry']) {
      assert.match(setup, new RegExp(`(?:const|let)\\s+(?:\\{[^}]*\\b${name}\\b[^}]*\\}|${name})\\s*=`), `${name} must be defined by the setup snippet`);
    }
  });

  test('every value passed to applySurface or listSurface is defined before it is used', () => {
    const defined = new Set();
    fences.forEach((fence) => {
      for (const m of fence.matchAll(/(?:const|let)\s+(?:\{([^}]*)\}|(\w+))\s*=/g)) {
        for (const n of (m[1] ?? m[2]).split(',')) defined.add(n.trim().split(':').pop().trim());
      }
      for (const call of fence.matchAll(/\b(?:applySurface|listSurface)\(([^)]*)\)/g)) {
        const args = call[1].replace(/\{[^}]*\}/g, '').split(',').map((a) => a.trim()).filter((a) => /^[A-Za-z_]\w*$/.test(a));
        for (const a of args) assert.ok(defined.has(a), `${a} is passed to ${call[0].split('(')[0]} but no earlier snippet defines it`);
      }
    });
  });

  test('the setup snippet runs against an installed tree and yields a usable manifest and layout', (t) => {
    const fx = copyRuntimeFixture({ runtime: 'claude', scope: 'global' });
    t.after(() => cleanup(fx.root));
    const code = `${fences[setupAt]}\nprocess.stdout.write(JSON.stringify({ stems: [...manifest.keys()].filter((k) => !k.startsWith('_calls_agents_')).length, kinds: layout.kinds.length, dir: runtimeConfigDir }));`;
    const r = spawnSync(process.execPath, ['-e', code], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CONFIG_DIR: fx.configDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(out.stems > 0, 'the manifest must hold skill stems');
    assert.ok(out.kinds > 0, 'the layout must have artifact kinds');
    assert.equal(out.dir, fx.configDir);
  });

  test('the doc tells the agent not to apply when the manifest is empty', () => {
    assert.match(COMMAND, /manifest\.size/);
  });

  for (const [name, text] of Object.entries(COPIES)) {
    test(`the ${name} copy carries the same snippets as the command source`, () => {
      assert.deepEqual(jsFences(text), fences);
    });
  }
});
