// allow-test-rule: source-text-is-the-product /gsd-surface command doc and its generated skill copies are the runtime instructions (#6689)
'use strict';

// Regression guard for #2018 — applySurface over an empty/unresolvable manifest
// silently deleted every gsd-* agent because the agent-prune loop in _syncGsdDir
// didn't check manifest membership (unlike pruneSkillDirs which conservatively
// preserves everything when the manifest is empty). The fix skips the agent-prune
// loop when the manifest is empty/absent so agents are never bulk-deleted.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { _syncGsdDir } = require('../gsd-core/bin/lib/surface.cjs');
const { cleanup } = require('./helpers.cjs');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-surface-empty-')); }

describe('#2018 — empty manifest must not delete gsd-* agents', () => {
  let dest, staged;
  beforeEach(() => {
    dest = tmp(); staged = tmp();
    // Simulate existing agents in dest (what a real install has)
    for (const name of ['gsd-executor.md', 'gsd-planner.md', 'gsd-verifier.md']) {
      fs.writeFileSync(path.join(dest, name), `# ${name}\n`);
    }
    // Staged dir is EMPTY (unresolvable manifest → nothing staged)
  });
  afterEach(() => { cleanup(dest); cleanup(staged); });

  test('empty manifest → agents preserved (not deleted)', () => {
    _syncGsdDir(staged, dest, 'agents', new Map());
    const remaining = fs.readdirSync(dest).filter((f) => f.startsWith('gsd-'));
    assert.deepEqual(remaining.sort(), ['gsd-executor.md', 'gsd-planner.md', 'gsd-verifier.md'],
      'all gsd-* agents must survive an empty manifest');
  });

  test('undefined manifest → agents preserved', () => {
    _syncGsdDir(staged, dest, 'agents', undefined);
    const remaining = fs.readdirSync(dest).filter((f) => f.startsWith('gsd-'));
    assert.ok(remaining.length === 3, 'all agents preserved with undefined manifest');
  });

  test('non-empty manifest + empty staged → agents still preserved (staged set empty but manifest exists)', () => {
    // A populated manifest (even with a different set) is trusted; but staged is empty.
    // The manifest gate only fires on EMPTY manifest. With a non-empty manifest but
    // empty staged, the prune loop SHOULD run (agents not in staged get pruned).
    // This test documents the boundary: non-empty manifest → prune happens.
    const manifest = new Map([['gsd-old-agent', []]]);
    _syncGsdDir(staged, dest, 'agents', manifest);
    const remaining = fs.readdirSync(dest).filter((f) => f.startsWith('gsd-'));
    // With a non-empty manifest, staged is empty → all agents pruned (this is the
    // existing behavior for a genuine "all agents were un-surfaced" scenario, NOT
    // the empty-manifest bug).
    assert.deepEqual(remaining, [], 'non-empty manifest + empty staged → agents pruned (expected behavior)');
  });

  test('empty manifest but new agents staged → new agents added, existing preserved', () => {
    // Stage a new agent
    fs.writeFileSync(path.join(staged, 'gsd-new-agent.md'), '# New\n');
    _syncGsdDir(staged, dest, 'agents', new Map());
    const remaining = fs.readdirSync(dest).filter((f) => f.startsWith('gsd-'));
    assert.ok(remaining.includes('gsd-new-agent.md'), 'new staged agent must be copied');
    assert.ok(remaining.includes('gsd-executor.md'), 'existing agent must be preserved');
    assert.ok(remaining.length === 4, '3 existing + 1 new = 4 agents');
  });
});

// ── #6689: applySurface refuses an empty or unusable manifest (consolidated into this file: lint-test-file-count caps the surface module at two) ──
{
// #6689: applySurface rewrote the whole skill surface from an empty or unusable manifest, and the
// /gsd-surface command doc passed `manifest`, `runtime`, `scope` and `CLUSTERS` it never defined.
// applySurface now refuses such a manifest before it stages, copies, prunes or writes state, and the
// doc carries one runnable setup snippet that defines every value later snippets use.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { applySurface, listSurface, writeSurface, readSurface } = require('../gsd-core/bin/lib/surface.cjs');
const { loadSkillsManifest } = require('../gsd-core/bin/lib/install-profiles.cjs');
const { resolveRuntimeArtifactLayout } = require('../gsd-core/bin/lib/runtime-artifact-layout.cjs');
const { CLUSTERS } = require('../gsd-core/bin/lib/clusters.cjs');
const { cleanup } = require('./helpers.cjs');
const { copyRuntimeFixture } = require('./helpers/install-shared.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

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
    ['a Map with a non-string key', () => new Map([[1, []]])],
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
  const lines = text.split(/\r?\n/);
  const out = [];
  for (const rec of scanFencedBlocks(lines)) {
    if (!/^(?:js|javascript)$/.test(rec.infoString) || rec.closeLineIdx < 0) continue;
    const open = lines[rec.openLineIdx];
    const indent = open.slice(0, open.length - open.trimStart().length);
    out.push(lines.slice(rec.openLineIdx + 1, rec.closeLineIdx)
      .map((l) => (indent && l.startsWith(indent) ? l.slice(indent.length) : l)).join('\n'));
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
    const r = runHook('-e', [code], {
      timeoutMs: PROBE_TIMEOUT_MS,
      env: { ...process.env, CLAUDE_CONFIG_DIR: fx.configDir },
    });
    assert.equal(r.exitCode, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.ok(out.stems > 0, 'the manifest must hold skill stems');
    assert.ok(out.kinds > 0, 'the layout must have artifact kinds');
    assert.equal(out.dir, fx.configDir);
  });

  for (const [name, text] of Object.entries(COPIES)) {
    test(`the ${name} copy carries the same snippets as the command source`, () => {
      assert.deepEqual(jsFences(text), fences);
    });
  }
});
}
