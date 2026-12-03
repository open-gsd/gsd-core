'use strict';

/**
 * #4782 — compact agent variants must not stage into Claude's agents directory.
 *
 * The compact/canonical choice is made in code at init.cts's agent-skills
 * persona fallback, gated `runtime !== 'claude'` (claude's contract is a
 * skills-injection path, not a persona fallback). Staging the 29
 * `agents/*.compact.md` files into `.claude/agents/` therefore shipped dead
 * files whose `name:` frontmatter is byte-identical to their canonical
 * sibling's — the harness has to pick one and nothing states which (#4553
 * family). Claude is the one runtime whose agents kind skips them; every
 * other runtime's emission is byte-identical, and the existing
 * `_removeGsdEntries` prune (every `gsd-*` entry) cleans previously staged
 * compact copies on upgrade.
 */

/**
 * #6887 — the same holds on the surface path (capability set/enable,
 * `/gsd-surface reset`): the exclusion lives at staging, so applySurface
 * copies the same set install does and prunes twins an earlier apply left.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createTempDir,
  cleanup,
  runGsdToolsAsync,
  sandboxHome,
  scrubConfigLocationEnv,
} = require('./helpers.cjs');
const { runMinimalInstall } = require('./helpers/install-shared.cjs');

const SOURCE_AGENTS_DIR = path.join(__dirname, '..', 'agents');
const LIB_DIR = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib');
const listAgents = (agentsDir) => (fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : []);
const isCompact = (f) => f.endsWith('.compact.md');
const isCanonicalAgent = (f) => f.startsWith('gsd-') && f.endsWith('.md') && !isCompact(f);
const sourceCanonical = () => fs.readdirSync(SOURCE_AGENTS_DIR).filter(isCanonicalAgent).sort();
const sourceCompact = () => fs.readdirSync(SOURCE_AGENTS_DIR).filter(isCompact).sort();

/**
 * Approximate `/gsd-surface reset` (commands/gsd/surface.md): the same call,
 * with the static capability registry, CLUSTERS, `surfaceState: null` and the
 * installed file manifest, but the repo's engine modules rather than the
 * installed copies. (`capability set` passes the composed registry
 * capability-writer builds instead; that only changes third-party skills.)
 */
function surfaceReset(runtime, configDir, scope = 'global') {
  const { applySurface } = require(path.join(LIB_DIR, 'surface.cjs'));
  const { resolveRuntimeArtifactLayout } = require(path.join(LIB_DIR, 'runtime-artifact-layout.cjs'));
  const { CLUSTERS } = require(path.join(LIB_DIR, 'clusters.cjs'));
  const registry = require(path.join(LIB_DIR, 'capability-registry.cjs'));
  const manifest = JSON.parse(fs.readFileSync(path.join(configDir, 'gsd-file-manifest.json'), 'utf8'));
  const layout = resolveRuntimeArtifactLayout(runtime, configDir, scope);
  applySurface(configDir, layout, manifest, CLUSTERS, registry, { surfaceState: null });
}

describe('#4782 compact agent staging', () => {
  test('claude install stages no *.compact.md and leaves canonical agents intact', (t) => {
    const root = createTempDir('gsd-4782-clean-');
    t.after(() => cleanup(root));

    const { configDir } = runMinimalInstall({ runtime: 'claude', scope: 'global', root });
    assert.strictEqual(configDir, path.join(root, '.claude'));

    const staged = listAgents(path.join(configDir, 'agents'));
    const compact = staged.filter(isCompact);

    assert.deepStrictEqual(
      compact,
      [],
      `claude agents dir must not contain compact variants; got: ${compact.join(', ')}`,
    );
    assert.deepStrictEqual(
      staged.filter(isCanonicalAgent).sort(),
      sourceCanonical(),
      'every canonical agent must still be staged',
    );
  });

  test('claude install removes previously staged compact variants (upgrade over 1.14.0)', (t) => {
    const root = createTempDir('gsd-4782-upgrade-');
    t.after(() => cleanup(root));
    // Plant what a 1.14.0 install left behind: GSD-owned compact copies (one
    // real, one synthetic) next to the canonical agent.
    const agentsDir = path.join(root, '.claude', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'gsd-doc-writer.compact.md'), '---\nname: gsd-doc-writer\n---\ncompact');
    fs.writeFileSync(path.join(agentsDir, 'gsd-zombie.compact.md'), '---\nname: gsd-zombie\n---\ncompact');

    const { configDir } = runMinimalInstall({
      runtime: 'claude',
      scope: 'global',
      root,
      // The planted copies are not manifest-managed, so the first-time
      // baseline-scan migration demands an explicit operator choice for them
      // (fail-closed by design). Resolving "remove" IS the upgrade semantics
      // under test: the operator retires the stale compact copies.
      extraEnv: { GSD_INSTALLER_MIGRATION_RESOLVE: 'remove' },
    });

    const staged = listAgents(path.join(configDir, 'agents'));
    assert.deepStrictEqual(
      staged.filter(isCompact),
      [],
      'the stale-agent prune must remove previously staged compact variants',
    );
    assert.ok(
      staged.includes('gsd-doc-writer.md'),
      'the canonical agent must still be staged',
    );
  });

  test('non-claude agents kinds still stage compact variants (opencode parity)', (t) => {
    const root = createTempDir('gsd-4782-opencode-');
    t.after(() => cleanup(root));

    const { configDir } = runMinimalInstall({ runtime: 'opencode', scope: 'global', root });

    assert.deepStrictEqual(
      listAgents(path.join(configDir, 'agents')).filter(isCompact).sort(),
      sourceCompact(),
      'opencode must still stage every compact variant',
    );
  });

  // #6887: the skip above lived only in the install copy loop. Every surface
  // apply that ends on the unmodified `full` surface (capability set/enable,
  // `/gsd-surface reset`) staged the agents kind with no exclusion and copied
  // every staged file, so the twins came back on the first surface apply.
  test('#6887: claude install then capability set --on leaves no compact variants', async (t) => {
    const root = createTempDir('gsd-6887-capset-');
    t.after(() => cleanup(root));

    const { configDir } = runMinimalInstall({ runtime: 'claude', scope: 'global', root });
    const agentsDir = path.join(configDir, 'agents');
    assert.deepStrictEqual(listAgents(agentsDir).filter(isCompact), [], 'precondition: install stages no compact variants');

    sandboxHome(t, root);
    t.after(scrubConfigLocationEnv());
    const cwd = path.join(root, 'project');
    fs.mkdirSync(path.join(cwd, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.planning', 'config.json'), '{}');

    const r = await runGsdToolsAsync(
      ['capability', 'set', 'code-review', '--on', '--runtime', 'claude', '--scope', 'global', '--config-dir', configDir, '--raw'],
      cwd,
      { GSD_HOME: path.join(root, '.gsd') },
    );
    assert.equal(r.success, true, `capability set failed: ${r.error || r.output}`);
    assert.deepStrictEqual(JSON.parse(r.output).errors, [], 'capability set must materialize without errors');

    const after = listAgents(agentsDir);
    assert.deepStrictEqual(after.filter(isCompact), [], 'a surface apply must not stage compact variants for claude');
    assert.deepStrictEqual(after.filter(isCanonicalAgent).sort(), sourceCanonical(), 'every canonical agent stays staged');
  });

  test('#6887: a claude surface apply removes a compact variant planted beside its canonical agent', (t) => {
    const root = createTempDir('gsd-6887-plant-');
    t.after(() => cleanup(root));

    const { configDir } = runMinimalInstall({ runtime: 'claude', scope: 'global', root });
    const agentsDir = path.join(configDir, 'agents');
    // What an earlier surface apply left behind: a GSD-owned compact twin.
    fs.copyFileSync(
      path.join(SOURCE_AGENTS_DIR, 'gsd-doc-writer.compact.md'),
      path.join(agentsDir, 'gsd-doc-writer.compact.md'),
    );
    const canonicalBefore = fs.readFileSync(path.join(agentsDir, 'gsd-doc-writer.md'));

    sandboxHome(t, root);
    t.after(scrubConfigLocationEnv());
    surfaceReset('claude', configDir);

    const after = listAgents(agentsDir);
    assert.deepStrictEqual(after.filter(isCompact), [], 'the planted compact twin must be pruned');
    assert.deepStrictEqual(
      fs.readFileSync(path.join(agentsDir, 'gsd-doc-writer.md')),
      canonicalBefore,
      'the canonical agent stays, byte-identical to what install wrote',
    );
    assert.deepStrictEqual(after.filter(isCanonicalAgent).sort(), sourceCanonical(), 'every canonical agent stays staged');
  });

  test('#6887: a claude local surface apply removes a planted compact variant', (t) => {
    const root = createTempDir('gsd-6887-local-');
    t.after(() => cleanup(root));

    const { configDir } = runMinimalInstall({ runtime: 'claude', scope: 'local', root });
    const agentsDir = path.join(configDir, 'agents');
    assert.deepStrictEqual(listAgents(agentsDir).filter(isCompact), [], 'precondition: local install stages no compact variants');
    fs.copyFileSync(
      path.join(SOURCE_AGENTS_DIR, 'gsd-doc-writer.compact.md'),
      path.join(agentsDir, 'gsd-doc-writer.compact.md'),
    );

    sandboxHome(t, root);
    t.after(scrubConfigLocationEnv());
    surfaceReset('claude', configDir, 'local');

    const after = listAgents(agentsDir);
    assert.deepStrictEqual(after.filter(isCompact), [], 'the planted compact twin must be pruned');
    assert.deepStrictEqual(after.filter(isCanonicalAgent).sort(), sourceCanonical(), 'every canonical agent stays staged');
  });

  test('#6887: a surface apply for a runtime that keeps compact variants still stages them (opencode) (control)', (t) => {
    const root = createTempDir('gsd-6887-opencode-');
    t.after(() => cleanup(root));

    const { configDir } = runMinimalInstall({ runtime: 'opencode', scope: 'global', root });
    const agentsDir = path.join(configDir, 'agents');
    fs.unlinkSync(path.join(agentsDir, 'gsd-doc-writer.compact.md'));

    sandboxHome(t, root);
    t.after(scrubConfigLocationEnv());
    surfaceReset('opencode', configDir);

    assert.deepStrictEqual(
      listAgents(agentsDir).filter(isCompact).sort(),
      sourceCompact(),
      'opencode surface apply must stage every compact variant, including one missing before it ran',
    );
  });
});
