'use strict';

/**
 * Equivalence proof for ADR-857 phase 5d: descriptor-driven resolveRuntimeArtifactLayout.
 *
 * For every runtime in the 15-entry capability registry × {global, local} scopes,
 * this test asserts that:
 *   1. kind.kind, kind.destSubpath, kind.prefix are byte-identical to the STEP-0
 *      golden captured from the old switch() before any edits.
 *   2. typeof kind.stage === 'function' for every kind.
 *   3. layout.runtime === runtime, layout.configDir === configDir, layout.scope === scope.
 *
 * SCOPE-FALL-THROUGH NOTE:
 *   The old switch() had no scope branches for 12 runtimes (cursor, codex,
 *   copilot, antigravity, windsurf, augment, trae, qwen, hermes, codebuddy, opencode,
 *   kilo), meaning scope='local' returned the same kinds as scope='global'. The 5a
 *   descriptors incorrectly set local:[] for those runtimes, causing 31 local-install
 *   test regressions. The 5b backfill sets local == global for these 12, restoring
 *   the old switch's scope-agnostic behaviour.
 *
 *   For runtimes that had explicit scope branches in the old switch
 *   (claude: distinct local=commands+agents; cline: local=[]; kimi: local=[]),
 *   the STEP-0 golden matches the descriptor exactly and is left unchanged.
 *
 * Unknown runtime case:
 *   Missing runtime descriptors throw the same TypeError as the old table:
 *     TypeError: Unknown runtime: 'grok' — add to runtime-artifact-layout.cjs table
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup, sandboxHome } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..');
const {
  resolveRuntimeArtifactLayout,
  resolveRuntimeArtifactLayoutFromRegistry,
  _agentExcludeSuffixes,
} = require(
  path.join(ROOT, 'gsd-core', 'bin', 'lib', 'runtime-artifact-layout.cjs'),
);
const { loadSkillsManifest, resolveProfile } = require(
  path.join(ROOT, 'gsd-core', 'bin', 'lib', 'install-profiles.cjs'),
);

const capabilityRegistry = require(path.join(ROOT, 'gsd-core', 'bin', 'lib', 'capability-registry.cjs'));

const FAKE_DIR = '/tmp/fake-config-dir-dd';

// ── STEP-0 golden (captured from switch BEFORE edits) ────────────────────────
// Format: { kind, destSubpath, prefix } for each entry in kinds[].
// 'function' means we assert typeof kind.stage === 'function'.
// ADR-1235 step 1 (#1763): cursor, windsurf, augment, trae, codebuddy each gained
// an `agents` kind (appended last). Goldens consciously updated post-cutover.

const GOLDEN = {
  // ── claude ──────────────────────────────────────────────────────────────────
  // #2875 Part 2 (the agents-descriptor migration): claude/global gains an
  // `agents` kind. This is NOT new on-disk behavior — a `claude --global`
  // install always wrote `<configDir>/agents/gsd-*.md` via the now-deleted
  // inline agent-staging loop in bin/install.js (claude was never in
  // `_DESCRIPTOR_AGENTS_RUNTIMES`, and that loop ran unconditionally,
  // independent of `_isSkillsRuntime`/scope). The descriptor previously never
  // modeled that write; it now does, matching what was always materialized.
  'claude/global': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],
  'claude/local': [
    { kind: 'commands', destSubpath: 'commands', prefix: 'gsd-' }, // #1367: flat gsd-<cmd>.md
    { kind: 'agents',   destSubpath: 'agents',   prefix: 'gsd-' },
  ],

  // ── cursor ───────────────────────────────────────────────────────────────────
  // Old switch: BOTH scopes returned [skills, commands] (no scope branch).
  // 5b backfill: local == global.
  // ADR-1235 step 1 (#1763): agents kind added.
  // #2644: commands are deliberately retired so Cursor exposes a single skills surface.
  'cursor/global': [
    { kind: 'skills',   destSubpath: 'skills',   prefix: 'gsd-' },
    { kind: 'agents',   destSubpath: 'agents',   prefix: 'gsd-' },
  ],
  'cursor/local': [
    { kind: 'skills',   destSubpath: 'skills',   prefix: 'gsd-' },
    { kind: 'agents',   destSubpath: 'agents',   prefix: 'gsd-' },
  ],

  // ── codex ────────────────────────────────────────────────────────────────────
  // Old switch: no scope branch → local == global. 5b backfill restores this.
  // #2875 Part 2: agents kind added (the inline loop wrote codex agents too —
  // codex was never in `_DESCRIPTOR_AGENTS_RUNTIMES`; the config.toml
  // [agents.gsd-*] strip on a full→minimal downgrade is a SEPARATE, still
  // hand-rolled write this migration deliberately does not touch).
  'codex/global': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],
  'codex/local': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],

  // ── copilot ──────────────────────────────────────────────────────────────────
  // Old switch: no scope branch → local == global. 5b backfill restores this.
  // #1575: agents kind added (copilot cutover — .agent.md rename handled by _copyStaged).
  'copilot/global': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],
  'copilot/local': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],

  // ── antigravity ──────────────────────────────────────────────────────────────
  // Old switch: no scope branch → local == global. 5b backfill restores this.
  // #1575: agents kind added (antigravity cutover — scope-aware converter).
  'antigravity/global': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],
  'antigravity/local': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],

  // ── windsurf ─────────────────────────────────────────────────────────────────
  // ADR-1235 step 1 (#1763): agents kind added to both scopes.
  'windsurf/global': [
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],
  'windsurf/local': [
    { kind: 'commands', destSubpath: 'workflows', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],

  // ── augment ──────────────────────────────────────────────────────────────────
  // Old switch: no scope branch → local == global. 5b backfill restores this.
  // ADR-1235 step 1 (#1763): agents kind added.
  'augment/global': [
    { kind: 'commands', destSubpath: 'commands', prefix: 'gsd-' },
    { kind: 'skills',   destSubpath: 'skills',   prefix: 'gsd-' },
    { kind: 'agents',   destSubpath: 'agents',   prefix: 'gsd-' },
  ],
  'augment/local': [
    { kind: 'commands', destSubpath: 'commands', prefix: 'gsd-' },
    { kind: 'skills',   destSubpath: 'skills',   prefix: 'gsd-' },
    { kind: 'agents',   destSubpath: 'agents',   prefix: 'gsd-' },
  ],

  // ── trae ─────────────────────────────────────────────────────────────────────
  // Old switch: no scope branch → local == global. 5b backfill restores this.
  // ADR-1235 step 1 (#1763): agents kind added.
  'trae/global': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],
  'trae/local': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],

  // ── qwen ─────────────────────────────────────────────────────────────────────
  // Old switch: no scope branch → local == global. 5b backfill restores this.
  // ADR-1239 / #2092 Phase B Upgrade 1: agents kind added (native
  // .qwen/agents/*.md subagent projection).
  'qwen/global': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],
  'qwen/local': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],

  // ── hermes ───────────────────────────────────────────────────────────────────
  // Old switch: no scope branch → local == global. 5b backfill restores this.
  // #2875 Part 2: agents kind added (the inline loop wrote hermes agents too,
  // via a new named branding converter — convertClaudeAgentToHermesAgent).
  'hermes/global': [
    { kind: 'skills', destSubpath: 'skills/gsd', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],
  'hermes/local': [
    { kind: 'skills', destSubpath: 'skills/gsd', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],

  // ── codebuddy ────────────────────────────────────────────────────────────────
  // Old switch: no scope branch → local == global. 5b backfill restores this.
  // ADR-1235 step 1 (#1763): agents kind added.
  'codebuddy/global': [
    { kind: 'commands', destSubpath: 'commands', prefix: 'gsd-' },
    { kind: 'skills',   destSubpath: 'skills',   prefix: 'gsd-' },
    { kind: 'agents',   destSubpath: 'agents',   prefix: 'gsd-' },
  ],
  'codebuddy/local': [
    { kind: 'commands', destSubpath: 'commands', prefix: 'gsd-' },
    { kind: 'skills',   destSubpath: 'skills',   prefix: 'gsd-' },
    { kind: 'agents',   destSubpath: 'agents',   prefix: 'gsd-' },
  ],

  // ── cline ────────────────────────────────────────────────────────────────────
  // Old switch: scope='global' → [skills]; scope='local' → []. Matches descriptor.
  // #2875 Part 2: agents kind added to global (the inline loop wrote cline
  // agents too, via convertClaudeAgentToClineAgent).
  // #2875 Part 2 defect fix (cline-local agents-drop regression, closed):
  // cline was never scope-gated in the deleted inline loop either, so a real
  // `cline --local` install ALSO wrote agent files pre-migration (to the
  // project root, per hostBehaviors.localTargetIsProjectRoot). `local` now
  // ALSO declares the agents kind (capabilities/cline/capability.json),
  // restoring that behavior — see tests/agent-descriptor-parity.test.cjs's
  // cline (local) H row and tests/cline-install.test.cjs's local-install
  // regression test for the byte-parity / end-to-end proofs. `local` still
  // declares no `skills` kind: cline-local commands are embedded in
  // .clinerules, never materialized as skill files
  // (hostBehaviors.localCommandsViaRules).
  'cline/global': [
    { kind: 'skills', destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],
  'cline/local': [
    { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-' },
  ],

  // ── kimi ─────────────────────────────────────────────────────────────────────
  // Old switch: scope='global' → [skills, kimi-agents]; scope='local' → []. Matches descriptor.
  'kimi/global': [
    { kind: 'skills',      destSubpath: 'skills', prefix: 'gsd-' },
    { kind: 'kimi-agents', destSubpath: 'agents', prefix: 'gsd'  },
  ],
  'kimi/local': [],

  // ── opencode ─────────────────────────────────────────────────────────────────
  // Old switch: no scope branch → local == global. 5b backfill restores this.
  // #2329: destSubpath corrected from singular 'command' to plural 'commands' —
  // OpenCode discovers slash commands from commands/ (plural); the singular
  // command/ dir GSD previously wrote to is not scanned by OpenCode 1.17.13,
  // so none of the ~71 /gsd-* commands ever appeared in the OpenCode TUI.
  // #2875 Part 2: agents kind added (the inline loop wrote opencode agents
  // too — opencode's agents materialization previously went through the
  // separate installOpencodeFamilySkills-adjacent inline loop, not through
  // this layout at all; installAgentsKindStandalone now covers it).
  'opencode/global': [
    { kind: 'commands', destSubpath: 'commands', prefix: 'gsd-' },
    { kind: 'skills',   destSubpath: 'skills',   prefix: 'gsd-' },
    { kind: 'agents',   destSubpath: 'agents',   prefix: 'gsd-' },
  ],
  'opencode/local': [
    { kind: 'commands', destSubpath: 'commands', prefix: 'gsd-' },
    { kind: 'skills',   destSubpath: 'skills',   prefix: 'gsd-' },
    { kind: 'agents',   destSubpath: 'agents',   prefix: 'gsd-' },
  ],

  // ── kilo ─────────────────────────────────────────────────────────────────────
  // Old switch: no scope branch → local == global. 5b backfill restores this.
  // #2875 Part 2: agents kind added (mirrors opencode — same combined-family
  // install shape, same install-engine.cts installOpencodeFamilyArtifacts /
  // installAgentsKindStandalone coverage).
  'kilo/global': [
    { kind: 'commands', destSubpath: 'command', prefix: 'gsd-' },
    { kind: 'skills',   destSubpath: 'skills',  prefix: 'gsd-' },
    { kind: 'agents',   destSubpath: 'agents',  prefix: 'gsd-' },
  ],
  'kilo/local': [
    { kind: 'commands', destSubpath: 'command', prefix: 'gsd-' },
    { kind: 'skills',   destSubpath: 'skills',  prefix: 'gsd-' },
    { kind: 'agents',   destSubpath: 'agents',  prefix: 'gsd-' },
  ],
};

// ── Parametrized tests ────────────────────────────────────────────────────────

const RUNTIMES = [
  'claude', 'cursor', 'codex', 'copilot',
  'antigravity', 'windsurf', 'augment', 'trae', 'qwen',
  'hermes', 'codebuddy', 'cline', 'kimi', 'opencode', 'kilo',
];

for (const runtime of RUNTIMES) {
  for (const scope of ['global', 'local']) {
    const key = `${runtime}/${scope}`;
    const expected = GOLDEN[key];
    assert.ok(
      expected !== undefined,
      `GOLDEN missing entry for ${key} — update the golden table`,
    );

    describe(`resolveRuntimeArtifactLayout — ${runtime} ${scope} (descriptor-driven)`, () => {
      test(`kinds array matches STEP-0 golden for ${runtime}/${scope}`, () => {
        const layout = resolveRuntimeArtifactLayout(runtime, FAKE_DIR, /** @type {'local'|'global'} */ (scope));

        // Structural fields
        assert.strictEqual(layout.runtime,   runtime,   'layout.runtime');
        assert.strictEqual(layout.configDir, FAKE_DIR,  'layout.configDir');
        assert.strictEqual(layout.scope,     scope,     'layout.scope');

        // kinds length matches golden
        assert.strictEqual(
          layout.kinds.length,
          expected.length,
          `kinds.length for ${key}: expected ${expected.length}, got ${layout.kinds.length}`,
        );

        // Per-kind field checks
        for (let i = 0; i < expected.length; i++) {
          const actual = layout.kinds[i];
          const exp    = expected[i];

          assert.strictEqual(
            actual.kind,
            exp.kind,
            `kinds[${i}].kind for ${key}`,
          );
          assert.strictEqual(
            actual.destSubpath,
            exp.destSubpath,
            `kinds[${i}].destSubpath for ${key}`,
          );
          assert.strictEqual(
            actual.prefix,
            exp.prefix,
            `kinds[${i}].prefix for ${key}`,
          );
          assert.strictEqual(
            typeof actual.stage,
            'function',
            `kinds[${i}].stage must be a function for ${key}`,
          );
        }
      });
    });
  }
}

// ── Unknown runtime ───────────────────────────────────────────────────────────
// Missing descriptors reproduce the old loud-fail behaviour.

describe('resolveRuntimeArtifactLayout — unknown runtime (descriptor-driven)', () => {
  test('throws TypeError for grok (no artifact layout descriptor)', () => {
    assert.throws(
      () => resolveRuntimeArtifactLayout('grok', FAKE_DIR, 'global'),
      (err) => {
        assert.ok(err instanceof TypeError, 'must be TypeError');
        assert.ok(
          err.message.includes("Unknown runtime: 'grok'"),
          `message must include "Unknown runtime: 'grok'" — got: ${err.message}`,
        );
        return true;
      },
    );
  });

  test('throws TypeError for an arbitrary unknown string', () => {
    assert.throws(
      () => resolveRuntimeArtifactLayout('notaruntime', FAKE_DIR, 'global'),
      (err) => {
        assert.ok(err instanceof TypeError);
        assert.ok(err.message.includes("Unknown runtime: 'notaruntime'"));
        return true;
      },
    );
  });
});

describe('resolveRuntimeArtifactLayout — descriptor-only future runtime', () => {
  test('accepts a synthetic descriptor-backed runtime without a parallel allowlist update', () => {
    const registry = {
      runtimes: {
        futurecli: {
          runtime: {
            artifactLayout: {
              global: [
                {
                  kind: 'commands',
                  destSubpath: 'commands',
                  prefix: 'gsd-',
                  nesting: 'flat',
                  recursive: false,
                  converter: null,
                },
              ],
              local: [],
            },
          },
        },
      },
    };

    const layout = resolveRuntimeArtifactLayoutFromRegistry(
      registry,
      'futurecli',
      FAKE_DIR,
      'global',
    );

    assert.strictEqual(layout.runtime, 'futurecli');
    assert.strictEqual(layout.configDir, FAKE_DIR);
    assert.strictEqual(layout.scope, 'global');
    assert.strictEqual(layout.kinds.length, 1);
    assert.strictEqual(layout.kinds[0].kind, 'commands');
    assert.strictEqual(layout.kinds[0].destSubpath, 'commands');
    assert.strictEqual(layout.kinds[0].prefix, 'gsd-');
    assert.strictEqual(typeof layout.kinds[0].stage, 'function');
  });
});

// ── Scope default ─────────────────────────────────────────────────────────────
// resolveRuntimeArtifactLayout(runtime, configDir) with no scope arg → 'global'.

describe('resolveRuntimeArtifactLayout — scope defaults to global (descriptor-driven)', () => {
  test('omitting scope yields global layout for claude', () => {
    const withDefault  = resolveRuntimeArtifactLayout('claude', FAKE_DIR);
    const withExplicit = resolveRuntimeArtifactLayout('claude', FAKE_DIR, 'global');
    assert.strictEqual(withDefault.scope, 'global', 'default scope must be "global"');
    assert.strictEqual(withDefault.kinds.length, withExplicit.kinds.length);
    for (let i = 0; i < withDefault.kinds.length; i++) {
      assert.strictEqual(withDefault.kinds[i].kind,        withExplicit.kinds[i].kind);
      assert.strictEqual(withDefault.kinds[i].destSubpath, withExplicit.kinds[i].destSubpath);
      assert.strictEqual(withDefault.kinds[i].prefix,      withExplicit.kinds[i].prefix);
    }
  });

  test('omitting scope yields global layout for kimi (2 kinds)', () => {
    const layout = resolveRuntimeArtifactLayout('kimi', FAKE_DIR);
    assert.strictEqual(layout.scope, 'global');
    assert.strictEqual(layout.kinds.length, 2);
    assert.strictEqual(layout.kinds[0].kind, 'skills');
    assert.strictEqual(layout.kinds[1].kind, 'kimi-agents');
  });
});

// ── Non-vacuous check: verify at least one multi-kind runtime ─────────────────

describe('resolveRuntimeArtifactLayout — multi-kind runtimes non-vacuous (descriptor-driven)', () => {
  test('augment global returns 3 kinds (commands + skills + agents)', () => {
    const layout = resolveRuntimeArtifactLayout('augment', FAKE_DIR, 'global');
    assert.strictEqual(layout.kinds.length, 3);
    assert.strictEqual(layout.kinds[0].kind, 'commands');
    assert.strictEqual(layout.kinds[1].kind, 'skills');
    assert.strictEqual(layout.kinds[2].kind, 'agents');
    assert.strictEqual(typeof layout.kinds[0].stage, 'function');
    assert.strictEqual(typeof layout.kinds[1].stage, 'function');
    assert.strictEqual(typeof layout.kinds[2].stage, 'function');
  });

  test('kimi global returns skills then kimi-agents', () => {
    const layout = resolveRuntimeArtifactLayout('kimi', FAKE_DIR, 'global');
    assert.strictEqual(layout.kinds.length, 2);
    assert.strictEqual(layout.kinds[0].kind, 'skills');
    assert.strictEqual(layout.kinds[1].kind, 'kimi-agents');
    assert.strictEqual(layout.kinds[1].destSubpath, 'agents');
    assert.strictEqual(layout.kinds[1].prefix, 'gsd');
  });

  test('codebuddy global returns commands then skills then agents', () => {
    const layout = resolveRuntimeArtifactLayout('codebuddy', FAKE_DIR, 'global');
    assert.strictEqual(layout.kinds.length, 3);
    assert.strictEqual(layout.kinds[0].kind, 'commands');
    assert.strictEqual(layout.kinds[1].kind, 'skills');
    assert.strictEqual(layout.kinds[2].kind, 'agents');
  });
});

// ── #6887: agent exclude suffixes applied at staging ─────────────────────────
// The agents kind's stage() excludes the entry's own `excludeSuffixes` plus
// `.compact.md` when the runtime's hostBehaviors (read from the SAME registry
// the layout is built from) declare the deprecated `skipCompactAgents` alias
// (#6973), for both the converter-less and the converter-backed builder. Each
// case stages the real source agents through an injected registry and lists
// the staged dir.

describe('#6887 — agents kind stages with descriptor exclude suffixes', () => {
  const fullProfile = resolveProfile({
    modes: ['full'],
    manifest: loadSkillsManifest(path.join(ROOT, 'commands', 'gsd')),
  });
  const sourceAgents = fs.readdirSync(path.join(ROOT, 'agents'));
  const isCompact = (f) => f.endsWith('.compact.md');
  const isCanonical = (f) => f.startsWith('gsd-') && f.endsWith('.md') && !isCompact(f);
  const sourceCompact = sourceAgents.filter(isCompact).sort();
  const sourceCanonical = sourceAgents.filter(isCanonical).sort();

  function agentsEntry(overrides) {
    return { kind: 'agents', destSubpath: 'agents', prefix: 'gsd-', nesting: 'flat', recursive: false, converter: null, ...overrides };
  }

  /**
   * Stage the agents kind of `runtime` from an injected one-runtime registry.
   * Local scope resolves the package's own agents/ source, so no install is
   * needed; `plant` instead copies that source into a temp tree, adds the named
   * files, and points the config dir's `.gsd-source` marker at it.
   */
  function stageAgents(t, runtime, entry, hostBehaviors, plant) {
    const root = createTempDir('gsd-6887-stage-');
    t.after(() => cleanup(root));
    sandboxHome(t, root);
    const registry = {
      runtimes: { [runtime]: { runtime: { hostBehaviors, artifactLayout: { global: [], local: [entry] } } } },
    };
    const configDir = path.join(root, '.cfg');
    if (plant) {
      const srcAgents = path.join(root, 'src', 'agents');
      fs.cpSync(path.join(ROOT, 'agents'), srcAgents, { recursive: true });
      for (const [name, from] of Object.entries(plant)) fs.copyFileSync(path.join(srcAgents, from), path.join(srcAgents, name));
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(path.join(configDir, '.gsd-source'), path.join(root, 'src', 'commands', 'gsd'));
    }
    const layout = resolveRuntimeArtifactLayoutFromRegistry(registry, runtime, configDir, 'local');
    const kind = layout.kinds.find((k) => k.kind === 'agents');
    const staged = kind.stage(fullProfile);
    t.after(() => cleanup(staged));
    return fs.readdirSync(staged);
  }

  test('precondition: the source corpus ships compact variants', () => {
    assert.ok(sourceCompact.length > 0, 'agents/ must contain *.compact.md for these cases to mean anything');
  });

  test('converter-less entry honors its own excludeSuffixes without the host flag', (t) => {
    const staged = stageAgents(t, 'futurecli', agentsEntry({ excludeSuffixes: ['.compact.md'] }), {});
    assert.deepStrictEqual(staged.filter(isCompact), []);
    assert.deepStrictEqual(staged.filter(isCanonical).sort(), sourceCanonical, 'every canonical agent still stages');
  });

  test('converter-backed entry honors the deprecated skipCompactAgents host flag (#6973 alias)', (t) => {
    const staged = stageAgents(
      t,
      'futurecli',
      agentsEntry({ converter: 'convertClaudeAgentToCursorAgent' }),
      { skipCompactAgents: true },
    );
    assert.deepStrictEqual(staged.filter(isCompact), []);
    assert.deepStrictEqual(staged.filter(isCanonical).sort(), sourceCanonical, 'every canonical agent still stages');
  });

  test('the host flag is read from the injected registry, not the global one (claude without the flag stages compact) (control)', (t) => {
    const staged = stageAgents(t, 'claude', agentsEntry(), {});
    assert.deepStrictEqual(staged.filter(isCompact).sort(), sourceCompact);
  });

  // The two sources are a union: an entry's own suffix and the host flag's
  // `.compact.md` both apply. Dropping either source stages its files.
  for (const converter of [null, 'convertClaudeAgentToCursorAgent']) {
    test(`entry excludeSuffixes and the deprecated host flag both apply (converter: ${converter})`, (t) => {
      const planted = 'gsd-planner.extra.md';
      // The probe proves the planted source is the one staged, so the
      // exclusion assertion below cannot pass vacuously.
      const probe = 'gsd-probe.md';
      const staged = stageAgents(
        t,
        'futurecli',
        agentsEntry({ converter, excludeSuffixes: ['.extra.md'] }),
        { skipCompactAgents: true },
        { [planted]: 'gsd-planner.md', [probe]: 'gsd-planner.md' },
      );
      assert.ok(!staged.includes(planted), `the entry's own suffix must exclude ${planted}`);
      assert.deepStrictEqual(staged.filter(isCompact), [], 'the host flag must exclude every compact variant');
      assert.deepStrictEqual(
        staged.filter(isCanonical).sort(),
        [...sourceCanonical, probe].sort(),
        'every canonical agent, and the planted probe, still stages',
      );
    });
  }

  // #6973: claude declares the skip on its agents entries, so the agent set no
  // longer depends on the deprecated host flag. Stage claude's REAL agents
  // entries with every real host behavior except the alias.
  for (const scope of ['global', 'local']) {
    test(`claude's own ${scope} agents entry excludes compact variants without the host flag (#6973)`, (t) => {
      const claude = capabilityRegistry.runtimes.claude.runtime;
      const entry = claude.artifactLayout[scope].find((e) => e.kind === 'agents');
      assert.ok(entry, `claude declares a ${scope} agents entry`);
      const { skipCompactAgents: _alias, ...hostBehaviors } = claude.hostBehaviors;
      const staged = stageAgents(t, 'claude', entry, hostBehaviors);
      assert.deepStrictEqual(staged.filter(isCompact), [], 'no compact variant stages for claude');
      assert.deepStrictEqual(staged.filter(isCanonical).sort(), sourceCanonical, 'every canonical agent still stages');
    });
  }
});

// ── #6973: the exclude list each agents entry stages with ────────────────────
// `_agentExcludeSuffixes` is the one place both mechanisms feed. The staging
// boundary cannot show a duplicate (the stager tests suffixes with `some()`),
// so the list itself is asserted: a suffix appears once however many sources
// declare it.

describe('#6973 — agent exclude list: excludeSuffixes plus the deprecated alias', () => {
  function registryFor(runtime, hostBehaviors) {
    return { runtimes: { [runtime]: { runtime: { hostBehaviors } } } };
  }
  const entry = (excludeSuffixes) => ({ kind: 'agents', destSubpath: 'agents', prefix: 'gsd-', converter: null, ...(excludeSuffixes ? { excludeSuffixes } : {}) });

  for (const runtime of ['claude', 'pi']) {
    test(`${runtime}'s real agents entries exclude exactly .compact.md (control)`, () => {
      const layout = capabilityRegistry.runtimes[runtime].runtime.artifactLayout;
      for (const scope of ['global', 'local']) {
        for (const e of layout[scope].filter((k) => k.kind === 'agents')) {
          assert.deepStrictEqual(_agentExcludeSuffixes(e, runtime, capabilityRegistry), ['.compact.md'], `${runtime} ${scope}`);
        }
      }
    });
  }

  test('an entry declaring .compact.md and setting the alias lists the suffix once', () => {
    assert.deepStrictEqual(
      _agentExcludeSuffixes(entry(['.compact.md']), 'futurecli', registryFor('futurecli', { skipCompactAgents: true })),
      ['.compact.md'],
    );
  });

  test('the alias adds .compact.md to an entry\'s other suffixes (control)', () => {
    assert.deepStrictEqual(
      _agentExcludeSuffixes(entry(['.extra.md']), 'futurecli', registryFor('futurecli', { skipCompactAgents: true })),
      ['.extra.md', '.compact.md'],
    );
  });

  test('neither source excludes nothing (control)', () => {
    assert.strictEqual(_agentExcludeSuffixes(entry(), 'futurecli', registryFor('futurecli', {})), undefined);
  });
});
