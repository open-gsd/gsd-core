// docs-guard-exempt: docs/... substrings are external URL citations (qwenlm/code.claude.com) in comments, not repo paths.
/**
 * Installer Module — Sections 9–11 + 13.
 *
 * Covers: install-profiles unit tests (MINIMAL_SKILL_ALLOWLIST, isMinimalMode,
 * shouldInstallSkill, stageSkillsForMode, cleanupStagedSkills),
 * --minimal per-runtime E2E (spawned), --minimal manifest mode + downgrade,
 * and hooks copy / manifest / uninstall settings cleanup.
 *
 * Consolidates (original sources from #3758):
 *   install-minimal.test.cjs
 *   install-minimal-all-runtimes.test.cjs
 *   install-minimal-backcompat.test.cjs
 *   install-hooks-copy.test.cjs
 *
 * Closes #3758
 */

'use strict';

process.env.GSD_TEST_MODE = '1';

const { test, describe, beforeEach, afterEach, before, after } = require('node:test');

// #5017: pinned GSD_HOME (next to HOME) is put back after each test so it never leaks into the next one.
const __ORIG_GSD_HOME = process.env.GSD_HOME;
require('node:test').afterEach(() => {
  if (__ORIG_GSD_HOME === undefined) delete process.env.GSD_HOME;
  else process.env.GSD_HOME = __ORIG_GSD_HOME;
});
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { runNode } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');

const {
  INSTALL_TIMEOUT_MS,
  FIXTURE_HOOK_TIMEOUT_SECONDS,
} = require('./helpers/timeouts.cjs');

/**
 * Bounds executing a single already-staged hook script directly (not the
 * installer itself, just the emitted script under a real node process).
 * 30000ms digits coincide with the shared BUILD_TIMEOUT_MS, but this is a
 * different operation class (running staged output vs. bundling it), so it
 * is kept as its own local constant rather than aliased onto that norm.
 */
const INSTALLED_HOOK_EXEC_TIMEOUT_MS = 30000;

const { createTempDir, cleanup } = require('./helpers.cjs');

const {
  writeManifest,
  GSD_UNINSTALL_HOOKS,
  resolveSharedHooksDirName,
  stripStaleGsdHookBlocks,
} = require('../bin/install.js');

const {
  MINIMAL_SKILL_ALLOWLIST,
  PROFILES,
  loadSkillsManifest,
  resolveProfile,
  isMinimalMode,
  shouldInstallSkill,
  stageSkillsForMode,
  cleanupStagedSkills,
} = require('../gsd-core/bin/lib/install-profiles.cjs');

const {
  INSTALL_SCRIPT,
  MANIFEST_NAME,
  BUILD_SCRIPT,
  HOOKS_DIST,
  EXPECTED_SH_HOOKS,
  EXPECTED_ALL_HOOKS,
  SKILL_RUNTIMES,
  walk,
  simulateHookCopy,
  installerEnv,
  runMinimalInstall, copyRuntimeFixture,
  manifestSkillSet,
  manifestAgentCount,
  collectSkillBasenamesOnDisk,
} = require('./helpers/install-shared.cjs');

/**
 * collectSkillBasenamesOnDisk(configDir, runtime, scope) re-resolves the
 * runtime's skills-kind layout via os.homedir(). runMinimalInstall() (and so the
 * tree a copy is made from) already
 * sandboxes HOME/USERPROFILE to `root` for the spawned install subprocess,
 * but that sandboxing does not persist into this (parent) process — without
 * re-sandboxing here, Codex's skills-kind `home: ".agents"` override
 * (ADR-1239 upgrade 3, #2088) would resolve against the developer's REAL
 * $HOME/.agents/skills instead of the sandboxed install root. Sandbox
 * HOME/USERPROFILE to `root` for the synchronous duration of the on-disk scan.
 */
function collectSkillBasenamesOnDiskSandboxed(configDir, runtime, scope, root) {
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  process.env.HOME = root;
  process.env.GSD_HOME = root; // #5017: the defaults store root follows HOME
  process.env.USERPROFILE = root;
  try {
    return collectSkillBasenamesOnDisk(configDir, runtime, scope);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
  }
}

// #5503: the agents the eight core skills spawn, from the real manifest. The manifest also
// carries non-agent `gsd-*` tokens (skill and file names mentioned in the workflows), so keep
// only names that are real agent files.
const REAL_SKILLS_MANIFEST = loadSkillsManifest();
const ALL_AGENT_STEMS = fs.readdirSync(path.join(__dirname, '..', 'agents'))
  .filter((f) => f.startsWith('gsd-') && f.endsWith('.md') && !f.endsWith('.compact.md'))
  .map((f) => f.slice(0, -3));
const CORE_SPAWNED_AGENTS = (() => {
  const out = new Set();
  for (const stem of PROFILES.core) {
    for (const a of REAL_SKILLS_MANIFEST.get(`_calls_agents_${stem}`) || []) {
      if (ALL_AGENT_STEMS.includes(a)) out.add(a);
    }
  }
  return out;
})();
const NON_CORE_AGENT_STEMS = ALL_AGENT_STEMS.filter((a) => !CORE_SPAWNED_AGENTS.has(a));

// ─── Section 9: install-profiles — MINIMAL_SKILL_ALLOWLIST ───────────────────

describe('install-profiles: MINIMAL_SKILL_ALLOWLIST', () => {
  test('contains exactly the main-loop core (frozen)', () => {
    assert.deepStrictEqual(
      [...MINIMAL_SKILL_ALLOWLIST].sort(),
      ['discuss-phase', 'execute-phase', 'help', 'new-project', 'phase', 'plan-phase', 'surface', 'update'],
    );
    assert.ok(Object.isFrozen(MINIMAL_SKILL_ALLOWLIST));
  });

  test('every allowlisted skill exists in commands/gsd/', () => {
    const commandsDir = path.join(__dirname, '..', 'commands', 'gsd');
    for (const name of MINIMAL_SKILL_ALLOWLIST) {
      assert.ok(
        fs.existsSync(path.join(commandsDir, `${name}.md`)),
        `${name} is allowlisted but commands/gsd/${name}.md does not exist`,
      );
    }
  });
});

// ─── #834: --help profile skill counts must track PROFILES ───────────────────

describe('install: --help profile counts match PROFILES (#834)', () => {
  function helpText() {
    const r = runNode([INSTALL_SCRIPT, '--help'], { env: installerEnv() });
    throwIfFailed(r, `node ${INSTALL_SCRIPT} --help`);
    return r.stdout;
  }

  test('core/standard/full lines advertise correct, drift-tracked skill counts', () => {
    const out = helpText();

    const mCore = out.match(/core\s+—\s+~?(\d+)\s+main-loop skills/);
    assert.ok(mCore, `--help must advertise a core profile skill count; got:\n${out}`);
    assert.strictEqual(
      Number(mCore[1]),
      PROFILES.core.length,
      `--help core count (${mCore[1]}) must equal PROFILES.core.length (${PROFILES.core.length})`,
    );

    const mStandard = out.match(/standard\s+—\s+~?(\d+)\s+skills/);
    assert.ok(mStandard, `--help must advertise a standard profile skill count; got:\n${out}`);
    assert.strictEqual(
      Number(mStandard[1]),
      PROFILES.standard.length,
      `--help standard count (${mStandard[1]}) must equal PROFILES.standard.length (${PROFILES.standard.length})`,
    );

    const mFull = out.match(/full\s+—\s+([^\n]*?)\s+\(default\)/);
    assert.ok(mFull, `--help must advertise a full profile line; got:\n${out}`);
    assert.doesNotMatch(
      mFull[1],
      /\d/,
      `--help full line must not hardcode a numeric skill count (drifts); got: "${mFull[1]}"`,
    );
  });
});

describe('install-profiles: isMinimalMode', () => {
  test('returns true only for "minimal"', () => {
    assert.strictEqual(isMinimalMode('minimal'), true);
    assert.strictEqual(isMinimalMode('full'), false);
    assert.strictEqual(isMinimalMode(''), false);
    assert.strictEqual(isMinimalMode(undefined), false);
    assert.strictEqual(isMinimalMode(null), false);
    assert.strictEqual(isMinimalMode('MINIMAL'), false);
  });
});

describe('install-profiles: shouldInstallSkill', () => {
  test('full mode admits every skill', () => {
    assert.strictEqual(shouldInstallSkill('plan-phase', 'full'), true);
    assert.strictEqual(shouldInstallSkill('autonomous', 'full'), true);
    assert.strictEqual(shouldInstallSkill('arbitrary-future-name', 'full'), true);
  });

  test('minimal mode admits only allowlisted skills', () => {
    for (const name of MINIMAL_SKILL_ALLOWLIST) {
      assert.strictEqual(shouldInstallSkill(name, 'minimal'), true, name);
    }
    for (const denied of ['autonomous', 'do', 'progress', 'next', 'fast', 'quick']) {
      assert.strictEqual(shouldInstallSkill(denied, 'minimal'), false, denied);
    }
  });

  test('minimal mode rejects .md-suffixed names (callers must strip)', () => {
    assert.strictEqual(shouldInstallSkill('plan-phase.md', 'minimal'), false);
  });

  test('unknown mode falls through to full behavior', () => {
    for (const unknownMode of ['compact', 'tier2', 'CORE', 'Minimal', 'mini']) {
      assert.ok(shouldInstallSkill('autonomous', unknownMode),
        `unknown mode "${unknownMode}" should admit all skills`);
    }
  });
});

describe('install-profiles: stageSkillsForMode', () => {
  function createFixtureSkillsDir() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-stage-fixture-'));
    for (const name of ['plan-phase', 'execute-phase', 'autonomous', 'do', 'help',
      'new-project', 'phase', 'discuss-phase', 'update', 'progress', 'surface']) {
      fs.writeFileSync(path.join(tmp, `${name}.md`), `# ${name}\n`);
    }
    return tmp;
  }

  test('full mode returns original src dir unchanged', () => {
    const src = createFixtureSkillsDir();
    try {
      assert.strictEqual(stageSkillsForMode(src, 'full'), src);
    } finally {
      cleanup(src);
    }
  });

  test('minimal mode returns new dir with only allowlisted skills', () => {
    const src = createFixtureSkillsDir();
    let staged;
    try {
      staged = stageSkillsForMode(src, 'minimal');
      assert.notStrictEqual(staged, src);
      assert.deepStrictEqual(
        fs.readdirSync(staged).sort(),
        ['discuss-phase.md', 'execute-phase.md', 'help.md', 'new-project.md',
          'phase.md', 'plan-phase.md', 'surface.md', 'update.md'],
      );
    } finally {
      cleanup(src);
      cleanup(staged);
    }
  });

  test('minimal mode preserves file content byte-for-byte', () => {
    const src = createFixtureSkillsDir();
    let staged;
    try {
      staged = stageSkillsForMode(src, 'minimal');
      const original = fs.readFileSync(path.join(src, 'plan-phase.md'), 'utf8');
      const copied = fs.readFileSync(path.join(staged, 'plan-phase.md'), 'utf8');
      assert.strictEqual(copied, original);
    } finally {
      cleanup(src);
      cleanup(staged);
    }
  });

  test('minimal mode against non-existent source returns source path', () => {
    const ghost = path.join(os.tmpdir(), 'gsd-stage-does-not-exist-' + Date.now());
    assert.strictEqual(stageSkillsForMode(ghost, 'minimal'), ghost);
  });

  test('minimal mode skips non-md files and subdirectories', () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-stage-mixed-'));
    let staged;
    try {
      fs.writeFileSync(path.join(src, 'plan-phase.md'), '# plan\n');
      fs.writeFileSync(path.join(src, 'README.txt'), 'not a skill\n');
      fs.mkdirSync(path.join(src, 'nested-dir'));
      fs.writeFileSync(path.join(src, 'nested-dir', 'plan-phase.md'), '# nested\n');
      staged = stageSkillsForMode(src, 'minimal');
      assert.deepStrictEqual(fs.readdirSync(staged), ['plan-phase.md']);
    } finally {
      cleanup(src);
      cleanup(staged);
    }
  });
});

describe('install-profiles: cleanupStagedSkills', () => {
  test('removes staged dirs created during process', () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-stage-cleanup-'));
    fs.writeFileSync(path.join(src, 'plan-phase.md'), '# plan\n');
    try {
      const a = stageSkillsForMode(src, 'minimal');
      const b = stageSkillsForMode(src, 'minimal');
      assert.notStrictEqual(a, b);
      assert.ok(fs.existsSync(a));
      assert.ok(fs.existsSync(b));
      cleanupStagedSkills();
      assert.ok(!fs.existsSync(a));
      assert.ok(!fs.existsSync(b));
    } finally {
      cleanup(src);
    }
  });

  test('is idempotent', () => {
    cleanupStagedSkills();
    cleanupStagedSkills();
  });

  test('exit handler registers at most once across many calls', () => {
    cleanupStagedSkills();
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-stage-exit-handler-'));
    fs.writeFileSync(path.join(src, 'plan-phase.md'), '# plan\n');
    try {
      const before = process.listenerCount('exit');
      for (let i = 0; i < 5; i++) stageSkillsForMode(src, 'minimal');
      const after = process.listenerCount('exit');
      assert.ok(after - before <= 1, `expected <=1 new exit listener, got ${after - before}`);
    } finally {
      cleanup(src);
      cleanupStagedSkills();
    }
  });

  test('mid-copy failure removes partial staged dir and re-throws', () => {
    cleanupStagedSkills();
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-stage-fail-'));
    fs.writeFileSync(path.join(src, 'plan-phase.md'), '# plan\n');
    fs.writeFileSync(path.join(src, 'execute-phase.md'), '# x\n');
    const realCopy = fs.copyFileSync;
    const realMkdtemp = fs.mkdtempSync;
    let stagedDir = null;
    fs.mkdtempSync = (prefix, ...rest) => {
      const out = realMkdtemp(prefix, ...rest);
      if (typeof prefix === 'string' && prefix.endsWith('gsd-minimal-skills-')) stagedDir = out;
      return out;
    };
    let copyCount = 0;
    fs.copyFileSync = (s, d) => {
      copyCount++;
      if (copyCount === 2) throw new Error('synthetic disk full');
      return realCopy(s, d);
    };
    try {
      assert.throws(() => stageSkillsForMode(src, 'minimal'), /synthetic disk full/);
      assert.notStrictEqual(stagedDir, null);
      assert.equal(fs.existsSync(stagedDir), false);
    } finally {
      fs.copyFileSync = realCopy;
      fs.mkdtempSync = realMkdtemp;
      cleanup(src);
      cleanupStagedSkills();
    }
  });
});

describe('install-profiles: allowlist scope guards', () => {
  test('every main-loop command is in the allowlist', () => {
    for (const required of ['new-project', 'discuss-phase', 'plan-phase', 'execute-phase']) {
      assert.ok(shouldInstallSkill(required, 'minimal'), `"${required}" must be in allowlist`);
    }
  });

  test('off-loop commands are NOT in the allowlist', () => {
    for (const offLoop of ['autonomous', 'ship', 'do', 'progress', 'next', 'fast', 'quick', 'debug', 'code-review', 'verify-work']) {
      assert.ok(!shouldInstallSkill(offLoop, 'minimal'), `"${offLoop}" must NOT be in allowlist`);
    }
  });
});

// ─── Section 10: --minimal install — per-runtime E2E (spawned) ───────────────

describe('install: --minimal honoured for every runtime, on-disk matches manifest', () => {
  for (const runtime of SKILL_RUNTIMES) {
    for (const scope of ['global', 'local']) {
      test(`${runtime} --${scope} --minimal: mode, skills, only core-spawned agents, on-disk matches manifest`, () => {
        const { manifest, configDir, root } = runMinimalInstall({ runtime, scope, extraArgs: ['--minimal'] });
        try {
          assert.ok(manifest, `${runtime} ${scope} must produce manifest`);
          assert.strictEqual(manifest.mode, 'minimal');
          assert.deepStrictEqual(
            [...manifestSkillSet(manifest)].sort(),
            [...MINIMAL_SKILL_ALLOWLIST].sort(),
          );
          const onDisk = collectSkillBasenamesOnDiskSandboxed(configDir, runtime, scope, root);
          const inManifest = manifestSkillSet(manifest);
          assert.deepStrictEqual([...onDisk].sort(), [...inManifest].sort());
          // Not the shared listAgentFiles() helper: asserts on the INSTALLED
          // dest dir (only agents the core skills spawn in --minimal mode), not the source roster.
          const agentsDir = path.join(configDir, 'agents');
          if (fs.existsSync(agentsDir)) {
            const gsdAgents = fs.readdirSync(agentsDir)
              .filter(f => f.startsWith('gsd-') && f.endsWith('.md'))
              // Copilot names its agent files gsd-<name>.agent.md.
              .map(f => f.replace(/(\.agent)?\.md$/, ''));
            // #5503: a runtime that stages agents at all stages exactly the ones the eight core
            // skills spawn: not none (the bug), not the full roster.
            if (gsdAgents.length > 0) {
              assert.deepStrictEqual([...gsdAgents].sort(), [...CORE_SPAWNED_AGENTS].sort(),
                `${runtime} ${scope}: staged agents must be exactly the core-spawned set`);
            }
          }
        } finally {
          cleanup(root);
        }
      });
    }
  }
});

describe('install: Cline --minimal (rules-based, no skills/ dir)', () => {
  for (const scope of ['global', 'local']) {
    test(`cline --${scope} --minimal: mode=minimal, only core-spawned agents, .clinerules present`, () => {
      const { manifest, configDir, root } = runMinimalInstall({
        runtime: 'cline', scope, extraArgs: ['--minimal'],
      });
      try {
        assert.ok(manifest, 'cline must produce manifest');
        assert.strictEqual(manifest.mode, 'minimal');
        assert.strictEqual(manifestAgentCount(manifest), CORE_SPAWNED_AGENTS.size);
        assert.ok(fs.existsSync(path.join(configDir, '.clinerules')));
      } finally {
        cleanup(root);
      }
    });
  }
});

// ─── Section 11: --minimal manifest mode + downgrade ─────────────────────────

// Shared across "manifest records mode" and "install-minimal-backcompat": both
// describe blocks below independently re-installed the IDENTICAL
// `--claude --global --minimal` configuration just to check different fields
// of the same manifest/profile-marker output. Install it once and derive
// everything both sets of tests need.
let _sharedMinimalManifestInstall;
function sharedMinimalManifestInstall() {
  if (_sharedMinimalManifestInstall) return _sharedMinimalManifestInstall;
  const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-minimal-shared-'));
  runNode(
    [INSTALL_SCRIPT, '--claude', '--global', '--config-dir', targetDir, '--minimal'],
    { env: installerEnv(), timeoutMs: INSTALL_TIMEOUT_MS },
  );
  const manifestPath = path.join(targetDir, MANIFEST_NAME);
  const m = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : {};
  const skillCount = Object.keys(m.files || {}).filter(
    k => k.startsWith('skills/') && k.endsWith('/SKILL.md'),
  ).length;
  const markerPath = path.join(targetDir, '.gsd-profile');
  const profileMarker = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8').trim() : null;
  const agentCount = Object.keys(m.files || {}).filter(k => k.startsWith('agents/')).length;
  _sharedMinimalManifestInstall = { targetDir, mode: m.mode, skillCount, agentCount, profileMarker };
  return _sharedMinimalManifestInstall;
}
after(() => {
  if (_sharedMinimalManifestInstall) cleanup(_sharedMinimalManifestInstall.targetDir);
});

describe('install: manifest records mode for both profiles', () => {
  function manifestModeAfterInstall(extraArgs) {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-manifest-mode-'));
    try {
      runNode(
        [INSTALL_SCRIPT, '--claude', '--global', '--config-dir', targetDir, ...extraArgs],
        { env: installerEnv(), timeoutMs: INSTALL_TIMEOUT_MS },
      );
      const manifestPath = path.join(targetDir, MANIFEST_NAME);
      if (!fs.existsSync(manifestPath)) return { mode: '<no manifest>', skillCount: 0, agentCount: 0 };
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      // Count SKILL.md files under skills/ (works for both flat and ns-nested layouts).
      const skillCount = Object.keys(m.files || {}).filter(
        k => k.startsWith('skills/') && k.endsWith('/SKILL.md'),
      ).length;
      const agentCount = Object.keys(m.files || {}).filter(k => k.startsWith('agents/')).length;
      return { mode: m.mode, skillCount, agentCount };
    } finally {
      cleanup(targetDir);
    }
  }

  test('default install records mode: "full" with full skill+agent count', () => {
    const r = manifestModeAfterInstall([]);
    assert.strictEqual(r.mode, 'full');
    assert.ok(r.skillCount > 7);
    assert.ok(r.agentCount > 0);
  });

  test('--minimal records mode: "minimal" with exactly 8 skills and only the core-spawned agents', () => {
    const r = sharedMinimalManifestInstall();
    assert.strictEqual(r.mode, 'minimal');
    assert.strictEqual(r.skillCount, 8);
    assert.strictEqual(r.agentCount, CORE_SPAWNED_AGENTS.size);
  });

  test('--core-only is an alias for --minimal', () => {
    const r = manifestModeAfterInstall(['--core-only']);
    assert.strictEqual(r.mode, 'minimal');
    assert.strictEqual(r.skillCount, 8);
    assert.strictEqual(r.agentCount, CORE_SPAWNED_AGENTS.size);
  });
});

describe('install-minimal-backcompat: PROFILES.core matches MINIMAL_SKILL_ALLOWLIST', () => {
  test('PROFILES.core contains the same 8 skills as MINIMAL_SKILL_ALLOWLIST', () => {
    assert.deepStrictEqual(
      [...PROFILES.core].sort(),
      [...MINIMAL_SKILL_ALLOWLIST].sort(),
    );
  });
});

describe('install-minimal-backcompat: --minimal and --profile=core produce same manifest', () => {
  function installAndGetManifest(extraArgs) {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-backcompat-'));
    try {
      runNode(
        [INSTALL_SCRIPT, '--claude', '--global', '--config-dir', targetDir, ...extraArgs],
        { env: installerEnv(), timeoutMs: INSTALL_TIMEOUT_MS },
      );
      const manifestPath = path.join(targetDir, MANIFEST_NAME);
      if (!fs.existsSync(manifestPath)) return { mode: null, skillCount: 0, profileMarker: null };
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      // Count SKILL.md files under skills/ (works for both flat and ns-nested layouts).
      const skillCount = Object.keys(m.files || {}).filter(
        k => k.startsWith('skills/') && k.endsWith('/SKILL.md'),
      ).length;
      const markerPath = path.join(targetDir, '.gsd-profile');
      const profileMarker = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8').trim() : null;
      return { mode: m.mode, skillCount, profileMarker };
    } finally {
      cleanup(targetDir);
    }
  }

  test('--minimal produces mode "minimal" with exactly 8 skills', () => {
    const r = sharedMinimalManifestInstall();
    assert.strictEqual(r.mode, 'minimal');
    assert.strictEqual(r.skillCount, 8);
  });

  test('--minimal writes .gsd-profile marker "core"', () => {
    const r = sharedMinimalManifestInstall();
    assert.strictEqual(r.profileMarker, 'core');
  });

  test('default install writes .gsd-profile marker "full"', () => {
    const r = installAndGetManifest([]);
    assert.strictEqual(r.profileMarker, 'full');
  });

  test('--profile=core writes .gsd-profile marker "core"', () => {
    const r = installAndGetManifest(['--profile=core']);
    assert.strictEqual(r.profileMarker, 'core');
  });

  test('--profile=standard writes .gsd-profile marker "standard"', () => {
    const r = installAndGetManifest(['--profile=standard']);
    assert.strictEqual(r.profileMarker, 'standard');
  });
});

describe('install: Codex full → minimal downgrade cleans stale agent state', () => {
  test('--minimal removes stale non-core .toml agents and strips [agents.gsd-*] from config.toml, keeping the core agents', () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-codex-downgrade-'));
    try {
      const [staleA, staleB] = NON_CORE_AGENT_STEMS;
      assert.ok(staleA && staleB, 'precondition: at least two agents are not spawned by a core skill');
      const agentsDir = path.join(targetDir, 'agents');
      fs.mkdirSync(agentsDir, { recursive: true });
      fs.writeFileSync(path.join(agentsDir, `${staleA}.md`), 'stale\n');
      fs.writeFileSync(path.join(agentsDir, `${staleB}.md`), 'stale\n');
      fs.writeFileSync(path.join(agentsDir, `${staleA}.toml`), `name = "${staleA}"\n`);
      fs.writeFileSync(path.join(agentsDir, `${staleB}.toml`), `name = "${staleB}"\n`);
      fs.writeFileSync(path.join(agentsDir, 'my-custom-agent.md'), 'user owns this\n');
      const codexConfig = [
        '# user-owned setting',
        'model = "gpt-5"',
        '',
        '# GSD Agent Configuration — managed by gsd-core installer',
        `[agents.${staleA}]`,
        'cmd = "stale"',
        '',
        `[agents.${staleB}]`,
        'cmd = "stale"',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(targetDir, 'config.toml'), codexConfig);

      // Sandbox HOME/USERPROFILE to targetDir: Codex's skills-kind `home: ".agents"`
      // override (ADR-1239 upgrade 3, #2088) resolves via os.homedir(), so an
      // unsandboxed spawn here would write gsd-* skill dirs into the developer's
      // real $HOME/.agents/skills. This test only asserts on agents/ and
      // config.toml (both under targetDir), so the sandbox has no effect on intent.
      const result = runNode(
        [INSTALL_SCRIPT, '--codex', '--global', '--config-dir', targetDir, '--minimal'],
        { env: installerEnv(isolatedEnv({ home: targetDir })), timeoutMs: INSTALL_TIMEOUT_MS },
      );
      assert.ok(result.stdout || result.stderr);

      const remaining = fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : [];
      for (const stale of [staleA, staleB]) {
        assert.ok(!remaining.includes(`${stale}.md`), `${stale}.md is not spawned by a core skill and must be pruned`);
        assert.ok(!remaining.includes(`${stale}.toml`), `${stale}.toml is not spawned by a core skill and must be pruned`);
      }
      assert.ok(remaining.includes('my-custom-agent.md'));
      // #5503: the agents the core skills spawn are (re)installed.
      for (const agent of CORE_SPAWNED_AGENTS) {
        assert.ok(remaining.includes(`${agent}.toml`), `${agent}.toml must be installed for core`);
      }

      const configPath = path.join(targetDir, 'config.toml');
      assert.ok(fs.existsSync(configPath));
      const config = fs.readFileSync(configPath, 'utf8');
      assert.ok(!config.includes(`[agents.${staleA}]`));
      assert.ok(!config.includes(`[agents.${staleB}]`));
      assert.ok(config.includes('model = "gpt-5"'));
    } finally {
      cleanup(targetDir);
    }
  });
});

describe('install: Claude full → minimal downgrade removes stale agents', () => {
  test('--minimal removes stale non-core gsd-*.md agents but preserves user-owned agents and the core agents', () => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-claude-downgrade-'));
    try {
      const [staleA, staleB] = NON_CORE_AGENT_STEMS;
      assert.ok(staleA && staleB, 'precondition: at least two agents are not spawned by a core skill');
      const agentsDir = path.join(targetDir, 'agents');
      fs.mkdirSync(agentsDir, { recursive: true });
      fs.writeFileSync(path.join(agentsDir, `${staleA}.md`), 'stale\n');
      fs.writeFileSync(path.join(agentsDir, `${staleB}.md`), 'stale\n');
      fs.writeFileSync(path.join(agentsDir, 'my-custom-agent.md'), 'user owns this\n');

      runNode(
        [INSTALL_SCRIPT, '--claude', '--global', '--config-dir', targetDir, '--minimal'],
        { env: installerEnv(), timeoutMs: INSTALL_TIMEOUT_MS },
      );

      const remaining = fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : [];
      assert.ok(!remaining.includes(`${staleA}.md`));
      assert.ok(!remaining.includes(`${staleB}.md`));
      assert.ok(remaining.includes('my-custom-agent.md'));
      assert.deepStrictEqual(
        remaining.filter((f) => f.startsWith('gsd-')).sort(),
        [...CORE_SPAWNED_AGENTS].map((a) => `${a}.md`).sort(),
        'only the agents the core skills spawn remain',
      );
    } finally {
      cleanup(targetDir);
    }
  });
});

// ─── Section 13: Hooks copy, manifest, uninstall settings cleanup ─────────────

// #3145: class-norm timeout, not a per-suite value — see helpers/timeouts.cjs.
const { BUILD_TIMEOUT_MS: SECTION13_BUILD_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

before(() => {
  throwIfFailed(runNode([BUILD_SCRIPT], { timeoutMs: SECTION13_BUILD_TIMEOUT_MS }), `node ${BUILD_SCRIPT}`);
});

const isWindows = process.platform === 'win32';

describe('#1755: .sh hooks are copied and executable after install', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempDir('gsd-hook-copy-'); });
  afterEach(() => { cleanup(tmpDir); });

  test('all expected hooks are copied from hooks/dist/ to target', () => {
    const hooksDest = path.join(tmpDir, 'hooks');
    simulateHookCopy(HOOKS_DIST, hooksDest);
    for (const hook of EXPECTED_ALL_HOOKS) {
      assert.ok(fs.existsSync(path.join(hooksDest, hook)), `${hook} should exist`);
    }
  });

  test('.sh hooks are executable after copy', {
    skip: isWindows ? 'Windows has no POSIX file permissions' : false,
  }, () => {
    const hooksDest = path.join(tmpDir, 'hooks');
    simulateHookCopy(HOOKS_DIST, hooksDest);
    for (const sh of EXPECTED_SH_HOOKS) {
      const stat = fs.statSync(path.join(hooksDest, sh));
      assert.ok((stat.mode & 0o111) !== 0, `${sh} should be executable`);
    }
  });

  test('.js hooks are executable after copy', {
    skip: isWindows ? 'Windows has no POSIX file permissions' : false,
  }, () => {
    const hooksDest = path.join(tmpDir, 'hooks');
    simulateHookCopy(HOOKS_DIST, hooksDest);
    for (const js of EXPECTED_ALL_HOOKS.filter(h => h.endsWith('.js'))) {
      const stat = fs.statSync(path.join(hooksDest, js));
      assert.ok((stat.mode & 0o111) !== 0, `${js} should be executable`);
    }
  });
});

// ─── #1821/#2305: hooks staged iff a surface consumes them ─────────────────────
//
// #1821 reported dead hook scripts staged for runtimes with hooksSurface:'none'.
// OpenCode, pi — and, corrected by #2305, Kilo — ALSO declare
// hooksSurface:'none', but each has a native plugin adapter that spawns the
// staged hooks/*.js scripts as subprocesses (OpenCode's #1914
// plugins/gsd-core.js via OpenCode's event bus; pi's #2102 Stage 2 pi/gsd.cjs
// → extensions/gsd.js via pi.on(...) bridges; Kilo's plugins/gsd-core.js,
// byte-identical to OpenCode's) — so for all three, the hooks are LIVE and
// must keep being copied. ZCode has no plugin surface at all, so its staged
// hooks are genuinely dead: that is the case #1821's fix removes. (#1821
// originally excluded Kilo too, on the false premise that it had no plugin
// surface — #2305 reversed that: the skip flag silently no-opped every guard
// hook Kilo's plugin spawns.) These tests assert the split: ZCode gets no
// hooks; Kilo/OpenCode/pi (and Claude) do.

describe('#1821/#2305: ZCode receives no dead hook files; Kilo/OpenCode/Claude keep their hooks', () => {
  function gsdHookFilesUnder(configDir, hooksDirName) {
    const hooksDir = path.join(configDir, hooksDirName);
    if (!fs.existsSync(hooksDir)) return [];
    return walk(hooksDir).filter((f) => {
      const base = path.basename(f);
      return /^gsd-.*\.(js|sh)$/.test(base);
    });
  }

  function installAndCollect(runtime, opts = {}) {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), `gsd-1821-${runtime}-`));
    try {
      const result = runNode(
        [INSTALL_SCRIPT, `--${runtime}`, '--global', '--config-dir', targetDir],
        { env: installerEnv(), timeoutMs: INSTALL_TIMEOUT_MS },
      );
      assert.strictEqual(result.exitCode, 0,
        `installer exited with status ${result.exitCode} for --${runtime} --global\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
      // Collect results while targetDir still exists — cleanup() below removes it.
      const pluginRelPath = opts.pluginRelPath || path.join('plugins', 'gsd-core.js');
      // #3023: the shared hooks bundle's staged directory name is per-runtime
      // (hostBehaviors.sharedHooksDirName; pi renames it to `gsd-hooks/`) —
      // resolve it the same way the installer does rather than hardcoding
      // 'hooks', or every non-default runtime would look hookless.
      const hooksDirName = resolveSharedHooksDirName(runtime);
      return {
        hookFiles: gsdHookFilesUnder(targetDir, hooksDirName),
        hooksLibExists: fs.existsSync(path.join(targetDir, hooksDirName, 'lib')),
        gitCmdExists: fs.existsSync(path.join(targetDir, hooksDirName, 'lib', 'git-cmd.js')),
        pluginExists: fs.existsSync(path.join(targetDir, pluginRelPath)),
      };
    } finally {
      cleanup(targetDir);
    }
  }

  // ZCode declares hooksSurface:'none' with no plugin surface, so its staged
  // hooks are genuinely dead weight (#1821) — this is the case the fix
  // removes. (Kilo was originally in this loop; #2305 moved it to the
  // OpenCode group below — its native plugin spawns the staged guard hooks.)
  for (const runtime of ['zcode']) {
    test(`${runtime} --global install creates no gsd-*.js/.sh hook files or hooks/lib`, () => {
      const { hookFiles, hooksLibExists } = installAndCollect(runtime);
      assert.deepStrictEqual(hookFiles, [], `${runtime} install must not copy any gsd-*.js/.sh hook files, found: ${hookFiles.join(', ')}`);
      assert.ok(!hooksLibExists, `${runtime} install must not create hooks/lib/`);
    });
  }

  // #2305: Kilo's native plugin (plugins/gsd-core.js, byte-identical to
  // OpenCode's) spawns the staged PreToolUse guard hooks as subprocesses, so
  // Kilo must receive the shared hooks bundle as a sibling of gsd-core/ —
  // the shape the plugin's resolveRepoRoot walk requires. #1821 excluded
  // Kilo on the false premise that it had no plugin surface; with the skip
  // flag set, every guard silently no-opped on every Kilo install.
  test('kilo --global install stages the guard hooks its plugin spawns, hooks/lib, and the plugin', () => {
    const { hookFiles, hooksLibExists, gitCmdExists, pluginExists } = installAndCollect('kilo');
    const basenames = hookFiles.map((f) => path.basename(f));
    for (const expected of ['gsd-prompt-guard.js', 'gsd-read-guard.js', 'gsd-worktree-path-guard.js']) {
      assert.ok(
        basenames.includes(expected),
        `kilo install must copy ${expected} (spawned by the plugin's runHook), found: ${basenames.join(', ')}`,
      );
    }
    assert.ok(hooksLibExists, 'kilo install must create hooks/lib/');
    assert.ok(gitCmdExists, 'kilo install must copy hooks/lib/git-cmd.js (required by the shared hooks)');
    assert.ok(pluginExists, 'kilo install must install plugins/gsd-core.js (the hook-spawning plugin)');
  });

  // Regression guard for #1914: OpenCode's plugin adapter spawns the staged
  // hooks, so excluding OpenCode from the hook copy would break it. OpenCode
  // must KEEP its hooks and receive the plugin.
  test('opencode --global install still copies hooks and installs the #1914 plugin', () => {
    const { hookFiles, pluginExists } = installAndCollect('opencode');
    const basenames = hookFiles.map((f) => path.basename(f));
    assert.ok(
      basenames.includes('gsd-context-monitor.js'),
      `opencode install must still copy gsd-*.js hooks (spawned by the #1914 plugin), found: ${basenames.join(', ')}`,
    );
    assert.ok(pluginExists, 'opencode install must install plugins/gsd-core.js (#1914 hook bridge)');
  });

  // pi ALSO declares hooksSurface:'none', but — like OpenCode — it is NOT a
  // dead-weight case: pi's native extension (pi/gsd.cjs → extensions/gsd.js)
  // spawns the staged gsd-hooks/*.js scripts as bounded subprocesses (session_start
  // → gsd-ensure-canonical-path.js, before_agent_start → gsd-workflow-guard.js,
  // session_before_compact → gsd-context-monitor.js — #2102 Stage 2), and its
  // /gsd command handler tokenizes raw args via the shared gsd-hooks/lib/git-cmd.js
  // tokenizer. hostBehaviors.skipSharedHooksInstall is therefore NOT set for
  // pi (unlike Kilo/ZCode/Cursor/Cline/Trae/Copilot/Windsurf/Kimi) — pi is in
  // the OpenCode group, not the Kilo/ZCode group. #3023: pi's bundle is staged
  // under `gsd-hooks/` (hostBehaviors.sharedHooksDirName), not the default
  // `hooks/` every other runtime in this describe block uses.
  test('pi --global install still copies gsd-hooks/ (spawned by the native extension) + gsd-hooks/lib/git-cmd.js + the extension itself', () => {
    // #2470: derive the extension filename from pi's own descriptor rather than
    // hardcoding it, and assert it satisfies pi's isExtensionFile() discovery
    // filter (.ts/.js only) — a dest pi cannot discover installs "successfully"
    // while /gsd never registers, which is exactly how this shipped broken.
    const piNativePlugin = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'capabilities', 'pi', 'capability.json'), 'utf8'),
    ).runtime.hostBehaviors.nativePlugin;
    assert.ok(
      piNativePlugin.file.endsWith('.ts') || piNativePlugin.file.endsWith('.js'),
      `pi's installed extension "${piNativePlugin.file}" must end in .ts or .js — pi silently ` +
        'skips any other suffix during extensions/ auto-discovery (#2470)',
    );
    const { hookFiles, hooksLibExists, gitCmdExists, pluginExists } = installAndCollect('pi', {
      pluginRelPath: path.join(piNativePlugin.dir, piNativePlugin.file),
    });
    const basenames = hookFiles.map((f) => path.basename(f));
    for (const expected of ['gsd-ensure-canonical-path.js', 'gsd-workflow-guard.js', 'gsd-context-monitor.js']) {
      assert.ok(
        basenames.includes(expected),
        `pi install must copy ${expected} (spawned by pi/gsd.cjs's event bridges), found: ${basenames.join(', ')}`,
      );
    }
    assert.ok(hooksLibExists, 'pi install must create gsd-hooks/lib/');
    assert.ok(gitCmdExists, 'pi install must copy gsd-hooks/lib/git-cmd.js (the /gsd command tokenizer)');
    assert.ok(
      pluginExists,
      `pi install must install ${piNativePlugin.dir}/${piNativePlugin.file} (the native-extension hook bridge)`,
    );
  });

  // Positive control: guards against over-exclusion breaking runtimes that
  // legitimately need hooks (hooksSurface !== 'none').
  test('claude --global install still copies gsd-*.js hooks', () => {
    const { hookFiles } = installAndCollect('claude');
    const basenames = hookFiles.map((f) => path.basename(f));
    assert.ok(
      basenames.includes('gsd-context-monitor.js'),
      `claude install must still copy gsd-context-monitor.js, found: ${basenames.join(', ')}`,
    );
  });
});

// Migrated (#455): uses typed export GSD_UNINSTALL_HOOKS instead of
// source-grep assertions on bin/install.js for the uninstall hook list tests.
describe('install.js uninstall hooks registry (typed assertions)', () => {
  test('GSD_UNINSTALL_HOOKS is a non-empty array', () => {
    assert.ok(Array.isArray(GSD_UNINSTALL_HOOKS), 'GSD_UNINSTALL_HOOKS must be an array');
    assert.ok(GSD_UNINSTALL_HOOKS.length > 0, 'GSD_UNINSTALL_HOOKS must not be empty');
  });

  test('gsd-workflow-guard.js is in GSD_UNINSTALL_HOOKS', () => {
    assert.ok(
      GSD_UNINSTALL_HOOKS.includes('gsd-workflow-guard.js'),
      'GSD_UNINSTALL_HOOKS must include gsd-workflow-guard.js'
    );
  });

  test('phantom gsd-check-update.sh is NOT in GSD_UNINSTALL_HOOKS', () => {
    assert.ok(
      !GSD_UNINSTALL_HOOKS.includes('gsd-check-update.sh'),
      'GSD_UNINSTALL_HOOKS must not include the phantom gsd-check-update.sh entry'
    );
  });

  test('GSD_UNINSTALL_HOOKS covers all 3 opt-in bash hooks', () => {
    const required = ['gsd-session-state.sh', 'gsd-validate-commit.sh', 'gsd-phase-boundary.sh'];
    for (const hook of required) {
      assert.ok(
        GSD_UNINSTALL_HOOKS.includes(hook),
        `GSD_UNINSTALL_HOOKS must include ${hook}`
      );
    }
  });

  test('GSD_UNINSTALL_HOOKS covers core JS hooks', () => {
    const coreJsHooks = [
      'gsd-check-update.js', 'gsd-statusline.js', 'gsd-session-state.sh',
      'gsd-context-monitor.js', 'gsd-phase-boundary.sh', 'gsd-prompt-guard.js',
      'gsd-read-guard.js', 'gsd-validate-commit.sh', 'gsd-workflow-guard.js',
    ];
    for (const hook of coreJsHooks) {
      assert.ok(
        GSD_UNINSTALL_HOOKS.includes(hook),
        `GSD_UNINSTALL_HOOKS must include ${hook}`
      );
    }
  });
});

describe('writeManifest includes .sh hooks', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = createTempDir('gsd-manifest-');
    const hooksDir = path.join(tmpDir, 'hooks');
    simulateHookCopy(HOOKS_DIST, hooksDir);
  });
  afterEach(() => { cleanup(tmpDir); });

  test('manifest contains .sh hook entries', () => {
    writeManifest(tmpDir, 'claude');
    const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, 'gsd-file-manifest.json'), 'utf8'));
    for (const sh of EXPECTED_SH_HOOKS) {
      assert.ok(manifest.files['hooks/' + sh], `manifest should contain hash for ${sh}`);
    }
  });

  test('manifest contains .js hook entries', () => {
    writeManifest(tmpDir, 'claude');
    const manifest = JSON.parse(fs.readFileSync(path.join(tmpDir, 'gsd-file-manifest.json'), 'utf8'));
    for (const js of EXPECTED_ALL_HOOKS.filter(h => h.endsWith('.js'))) {
      assert.ok(manifest.files['hooks/' + js], `manifest should contain hash for ${js}`);
    }
  });
});

describe('uninstall settings cleanup preserves user hooks', () => {
  const isGsdHook = (cmd) =>
    cmd && (cmd.includes('gsd-check-update') || cmd.includes('gsd-statusline') ||
      cmd.includes('gsd-session-state') || cmd.includes('gsd-context-monitor') ||
      cmd.includes('gsd-phase-boundary') || cmd.includes('gsd-prompt-guard') ||
      cmd.includes('gsd-read-guard') || cmd.includes('gsd-validate-commit') ||
      cmd.includes('gsd-workflow-guard'));

  function filterGsdHooks(entries) {
    return entries
      .map(e => {
        if (!e.hooks || !Array.isArray(e.hooks)) return e;
        e.hooks = e.hooks.filter(h => !isGsdHook(h.command));
        return e.hooks.length > 0 ? e : null;
      })
      .filter(Boolean);
  }

  test('mixed entry preserves user hooks', () => {
    const entries = [{
      matcher: 'Bash',
      hooks: [
        { type: 'command', command: 'node /path/gsd-prompt-guard.js' },
        { type: 'command', command: 'bash /my/custom-lint.sh' },
      ],
    }];
    const result = filterGsdHooks(entries);
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].hooks.length, 1);
    assert.ok(result[0].hooks[0].command.includes('custom-lint'));
  });

  test('entry with only GSD hooks is fully removed', () => {
    const entries = [{
      hooks: [
        { type: 'command', command: 'node /path/gsd-check-update.js' },
        { type: 'command', command: 'node /path/gsd-statusline.js' },
      ],
    }];
    assert.strictEqual(filterGsdHooks(entries).length, 0);
  });

  test('entry with only user hooks is untouched', () => {
    const entries = [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'bash /my/pre-check.sh' }] }];
    const result = filterGsdHooks(entries);
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].hooks.length, 1);
  });

  test('non-array hook entries are preserved (#1825)', () => {
    const entries = [
      { type: 'custom', command: 'echo hello' },
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'node /path/gsd-prompt-guard.js' }] },
      { url: 'https://example.com/webhook' },
    ];
    const result = filterGsdHooks(JSON.parse(JSON.stringify(entries)));
    assert.strictEqual(result.length, 2);
    assert.deepStrictEqual(result[0], { type: 'custom', command: 'echo hello' });
    assert.deepStrictEqual(result[1], { url: 'https://example.com/webhook' });
  });

  test('all GSD hook names are recognised', () => {
    const cmds = [
      'node /path/gsd-check-update.js', 'node /path/gsd-statusline.js',
      'bash /path/gsd-session-state.sh', 'node /path/gsd-context-monitor.js',
      'bash /path/gsd-phase-boundary.sh', 'node /path/gsd-prompt-guard.js',
      'node /path/gsd-read-guard.js', 'bash /path/gsd-validate-commit.sh',
      'node /path/gsd-workflow-guard.js',
    ];
    for (const cmd of cmds) {
      assert.ok(isGsdHook(cmd), `should recognise: ${cmd}`);
    }
  });
});

describe('Codex legacy gsd-update-check migration', () => {
  // #3508: behavioral replacement for a source-grep that used to check
  // install.js's own text for the literal strings 'gsd-update-check' and
  // 'replace(' -- i.e. it asserted characteristics of the SOURCE CODE, not
  // an observable effect. `stripStaleGsdHookBlocks` (bin/install.js) is the
  // REAL exported function that performs this migration; drive it directly
  // with a legacy Shape-1 config.toml block (same shape the two tests below
  // already exercise) and assert the stale hook block is actually removed.
  test('install.js strips legacy gsd-update-check hook blocks', () => {
    const legacyToml = ['[features]', 'codex_hooks = true', '',
      '# GSD Hooks', '[[hooks]]', 'event = "SessionStart"',
      'command = "node /old/path/gsd-update-check.js"', ''].join('\n');
    const stripped = stripStaleGsdHookBlocks(legacyToml);
    assert.ok(!stripped.includes('gsd-update-check'), 'legacy gsd-update-check hook block must be stripped');
    assert.ok(stripped.includes('[features]'), 'unrelated config content must survive stripping');
  });

  test('migration regex removes LF legacy hook block', () => {
    const legacyBlock = ['[features]', 'codex_hooks = true', '',
      '# GSD Hooks', '[[hooks]]', 'event = "SessionStart"',
      'command = "node /old/path/gsd-update-check.js"', ''].join('\n');
    let content = legacyBlock.replace(
      /\n# GSD Hooks\n\[\[hooks\]\]\nevent = "SessionStart"\ncommand = "node [^\n]*gsd-update-check\.js"\n/g, '\n',
    );
    assert.ok(!content.includes('gsd-update-check'));
    assert.ok(content.includes('[features]'));
  });

  test('migration regex removes CRLF legacy hook block', () => {
    const legacyBlock = ['[features]', 'codex_hooks = true', '',
      '# GSD Hooks', '[[hooks]]', 'event = "SessionStart"',
      'command = "node /old/path/gsd-update-check.js"', ''].join('\r\n');
    let content = legacyBlock.replace(
      /\r\n# GSD Hooks\r\n\[\[hooks\]\]\r\nevent = "SessionStart"\r\ncommand = "node [^\r\n]*gsd-update-check\.js"\r\n/g, '\r\n',
    );
    assert.ok(!content.includes('gsd-update-check'));
    assert.ok(content.includes('[features]'));
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-1754-js-hook-guard.test.cjs — consolidation epic #1969 (B1 #1970)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-1754-js-hook-guard (consolidation epic #1969 B1 #1970)", () => {
/**
 * Regression tests for bug #1754
 *
 * The installer must NOT register .js hook entries in settings.json when the
 * corresponding .js file does not exist at the target path. The original bug:
 * on fresh installs where hooks/dist/ was missing from the npm package (as in
 * v1.32.0), the hook copy step produced no files, yet the registration step
 * ran unconditionally for .js hooks — leaving users with "PreToolUse:Bash
 * hook error" on every tool invocation.
 *
 * The .sh hooks already had fs.existsSync() guards (added in #1817). This
 * test verifies the same defensive pattern exists for all .js hooks.
 *
 * Behavioral (#3466): drives the real `applySettingsJsonHooks` (the exported
 * function `bin/install.js` calls at finishInstall time) against a temp
 * target dir, rather than grepping install.js's source text for
 * `fs.existsSync`. A missing hook file must produce NO settings.json entry
 * plus a skip warning; a present hook file (positive control) must be
 * registered — proving the guard discriminates per-file, not wholesale.
 */

'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createTempDir, cleanup, captureConsole } = require('./helpers.cjs');
const { applySettingsJsonHooks } = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

const JS_HOOKS = [
  'gsd-check-update.js',
  'gsd-context-monitor.js',
  'gsd-prompt-guard.js',
  'gsd-read-guard.js',
  'gsd-workflow-guard.js',
  'gsd-worktree-path-guard.js',
  'gsd-write-guard.js',
  'gsd-secret-read-guard.js',
];

// Drives the real guarded registration function directly (local-install
// shape: isGlobal=false routes every *Command through the supplied
// localCmd/localShellCmd, so no real node/bash-path resolution is needed).
// `presentHooks` controls which hook basenames actually exist on disk under
// targetDir/hooks/ before the call — every other referenced hook file is
// left absent, exercising the fs.existsSync guard for that hook.
function runApplySettingsJsonHooks(targetDir, presentHooks) {
  fs.mkdirSync(path.join(targetDir, 'hooks'), { recursive: true });
  for (const hook of presentHooks) {
    fs.writeFileSync(path.join(targetDir, 'hooks', hook), '// stub\n');
  }
  const settings = {};
  const localCmd = (hookFile) => `node ${path.join(targetDir, 'hooks', hookFile)}`;
  const localShellCmd = (hookFile) => `bash ${path.join(targetDir, 'hooks', hookFile)}`;
  const { stdout, stderr } = captureConsole(() => {
    applySettingsJsonHooks(settings, {
      runtime: 'claude',
      isGlobal: false,
      targetDir,
      postToolEvent: 'PostToolUse',
      hookEvents: 'claude',
      extendedHookEvents: [],
      hooksSurface: 'settings-json',
      updateCheckCommand: localCmd('gsd-check-update.js'),
      contextMonitorCommand: localCmd('gsd-context-monitor.js'),
      promptGuardCommand: localCmd('gsd-prompt-guard.js'),
      readGuardCommand: localCmd('gsd-read-guard.js'),
      readInjectionScannerCommand: localCmd('gsd-read-injection-scanner.js'),
      configReloadCommand: null,
      hookOpts: { portableHooks: false, runtime: 'claude' },
      localCmd,
      localShellCmd,
    });
  });
  return { settings, stdout, stderr };
}

function settingsReferencesHook(settings, hookBaseName) {
  const events = Object.values(settings.hooks || {});
  return events.some((entries) =>
    Array.isArray(entries) && entries.some((entry) =>
      Array.isArray(entry.hooks) && entry.hooks.some((h) => h.command && h.command.includes(hookBaseName))
    )
  );
}

describe('bug #1754: .js hook registration guards', () => {
  let targetDir;
  beforeEach(() => { targetDir = createTempDir('gsd-hook-guard-js-'); });
  afterEach(() => { cleanup(targetDir); });

  for (const hookName of JS_HOOKS) {
    test(`${hookName} is NOT registered in settings.json when its file is missing at the target path`, () => {
      // Every OTHER JS hook is present (positive control keeps the guard
      // honest — a wholesale skip of all hooks would falsely satisfy the
      // negative assertion below).
      const present = JS_HOOKS.filter((h) => h !== hookName);
      const { settings, stderr } = runApplySettingsJsonHooks(targetDir, present);

      assert.equal(
        settingsReferencesHook(settings, hookName), false,
        `settings.json must NOT register ${hookName} when its file was never copied (root cause of #1754)`,
      );
      assert.ok(
        stderr.includes(hookName.replace('.js', '')),
        `install must emit a skip warning naming ${hookName} when it is missing (stderr: ${stderr})`,
      );

      for (const otherHook of present) {
        assert.equal(
          settingsReferencesHook(settings, otherHook), true,
          `${otherHook} (present on disk) must still be registered — the guard must be per-file, not wholesale`,
        );
      }
    });
  }
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-1817-sh-hook-guard.test.cjs — consolidation epic #1969 (B1 #1970)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-1817-sh-hook-guard (consolidation epic #1969 B1 #1970)", () => {
/**
 * Regression tests for bug #1817
 *
 * The installer must NOT register .sh hook entries in settings.json when the
 * corresponding .sh file does not exist at the target path. The original bug:
 * v1.32.0's npm package omitted the .sh files from hooks/dist/, so the copy
 * step produced no files, yet the registration step ran unconditionally —
 * leaving users with hook errors on every tool invocation.
 *
 * Defensive guard: before registering each .sh hook in settings.json,
 * install.js must verify the target file exists. If it doesn't, skip
 * registration and emit a warning.
 *
 * Behavioral (#3466): see the bug-1754 block above — same
 * `applySettingsJsonHooks` seam, applied to the three opt-in `.sh` hooks.
 */

'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createTempDir, cleanup, captureConsole } = require('./helpers.cjs');
const { applySettingsJsonHooks } = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

const SH_HOOKS = [
  'gsd-validate-commit.sh',
  'gsd-session-state.sh',
  'gsd-phase-boundary.sh',
];

// Same seam as the bug-1754 block above, duplicated locally rather than
// imported across the fold boundary — each folded block is a standalone
// module scope (see the __foldDescribe wrapper), matching this file's
// existing folding convention.
function runApplySettingsJsonHooksForSh(targetDir, presentHooks) {
  fs.mkdirSync(path.join(targetDir, 'hooks'), { recursive: true });
  for (const hook of presentHooks) {
    fs.writeFileSync(path.join(targetDir, 'hooks', hook), '#!/bin/sh\n');
  }
  const settings = {};
  const localCmd = (hookFile) => `node ${path.join(targetDir, 'hooks', hookFile)}`;
  const localShellCmd = (hookFile) => `bash ${path.join(targetDir, 'hooks', hookFile)}`;
  const { stdout, stderr } = captureConsole(() => {
    applySettingsJsonHooks(settings, {
      runtime: 'claude',
      isGlobal: false,
      targetDir,
      postToolEvent: 'PostToolUse',
      hookEvents: 'claude',
      extendedHookEvents: [],
      hooksSurface: 'settings-json',
      updateCheckCommand: localCmd('gsd-check-update.js'),
      contextMonitorCommand: localCmd('gsd-context-monitor.js'),
      promptGuardCommand: localCmd('gsd-prompt-guard.js'),
      readGuardCommand: localCmd('gsd-read-guard.js'),
      readInjectionScannerCommand: localCmd('gsd-read-injection-scanner.js'),
      configReloadCommand: null,
      hookOpts: { portableHooks: false, runtime: 'claude' },
      localCmd,
      localShellCmd,
    });
  });
  return { settings, stdout, stderr };
}

function shSettingsReferencesHook(settings, hookBaseName) {
  const events = Object.values(settings.hooks || {});
  return events.some((entries) =>
    Array.isArray(entries) && entries.some((entry) =>
      Array.isArray(entry.hooks) && entry.hooks.some((h) => h.command && h.command.includes(hookBaseName))
    )
  );
}

describe('bug #1817: .sh hook registration guards', () => {
  let targetDir;
  beforeEach(() => { targetDir = createTempDir('gsd-hook-guard-sh-'); });
  afterEach(() => { cleanup(targetDir); });

  for (const hookName of SH_HOOKS) {
    test(`${hookName} is NOT registered in settings.json when its file is missing at the target path`, () => {
      const present = SH_HOOKS.filter((h) => h !== hookName);
      const { settings, stderr } = runApplySettingsJsonHooksForSh(targetDir, present);

      assert.equal(
        shSettingsReferencesHook(settings, hookName), false,
        `settings.json must NOT register ${hookName} when its file was never copied (root cause of #1817)`,
      );
      assert.ok(
        stderr.includes(hookName.replace('.sh', '')),
        `install must emit a skip warning naming ${hookName} when it is missing (stderr: ${stderr})`,
      );

      for (const otherHook of present) {
        assert.equal(
          shSettingsReferencesHook(settings, otherHook), true,
          `${otherHook} (present on disk) must still be registered — the guard must be per-file, not wholesale`,
        );
      }
    });
  }
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/enh-1076-extended-hook-events-drive.test.cjs — consolidation epic #1969 (B1 #1970)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:enh-1076-extended-hook-events-drive (consolidation epic #1969 B1 #1970)", () => {
'use strict';

process.env.GSD_TEST_MODE = '1';

/**
 * ADR-857 phase 5f-3: extended hook event guards are driven by the
 * extendedHookEvents descriptor field, not hardcoded runtime-name checks.
 *
 * Before this change:
 *   - SubagentStop/Stop/PreCompact were wired only when (isQwen || runtime==='claude')
 *   - FileChanged was wired only when (runtime === 'claude')
 *   - BeforeAgent/AfterAgent/BeforeModel were wired only when (isGemini)
 *
 * After this change:
 *   - All three guard blocks are driven purely by extendedEvents.includes(eventName)
 *   - Any runtime (or arbitrary string) that passes the right extendedHookEvents
 *     array gets exactly those events registered, regardless of its runtime name.
 *
 * This suite proves descriptor-drive by calling applySettingsJsonHooks directly
 * with a controlled extendedHookEvents array and asserting on settings.hooks.
 * No source-grep; purely behavioral.
 */

const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ensureHooksDist } = require('./helpers/hooks-dist.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');

before(() => {
  ensureHooksDist();
});

const { applySettingsJsonHooks } = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
const { cleanup } = require('./helpers.cjs');

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Return all hook commands registered under an event key. */
function hooksForEvent(settings, eventName) {
  if (!settings || !settings.hooks || !Array.isArray(settings.hooks[eventName])) return [];
  return settings.hooks[eventName].flatMap(entry =>
    (entry && Array.isArray(entry.hooks) ? entry.hooks : [])
      .map(h => h && h.command)
      .filter(Boolean)
  );
}

/** True if any hook is registered under eventName. */
function hasHooksFor(settings, eventName) {
  return hooksForEvent(settings, eventName).length > 0;
}

/**
 * Create a temporary directory with stub hook files so fs.existsSync guards pass.
 * Returns the targetDir path.
 */
function createStubTargetDir() {
  const tmpDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gsd-1076-'));
  const hooksDir = path.join(tmpDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  // Stubs for the hooks applySettingsJsonHooks existsSync-checks
  const stubs = [
    'gsd-check-update.js',
    'gsd-context-monitor.js',
    'gsd-prompt-guard.js',
    'gsd-read-guard.js',
    'gsd-read-injection-scanner.js',
    'gsd-config-reload.js',
    'gsd-workflow-guard.js',
    'gsd-worktree-path-guard.js',
    'gsd-validate-commit.sh',
    'gsd-session-state.sh',
    'gsd-phase-boundary.sh',
    'gsd-graphify-update.sh',
  ];
  const hooksDistDir = path.join(REPO_ROOT, 'hooks', 'dist');
  for (const stub of stubs) {
    const dest = path.join(hooksDir, stub);
    const distSrc = path.join(hooksDistDir, stub);
    if (fs.existsSync(distSrc)) {
      fs.copyFileSync(distSrc, dest);
    } else {
      // Minimal stub so existsSync passes
      const ext = path.extname(stub);
      fs.writeFileSync(dest, ext === '.sh' ? '#!/bin/bash\n# stub\n' : '#!/usr/bin/env node\n// stub\n');
    }
    try { fs.chmodSync(dest, 0o755); } catch { /* Windows */ }
  }
  return tmpDir;
}

function cleanupDir(dir) {
  cleanup(dir);
}

/**
 * Build the minimal opts bag for applySettingsJsonHooks.
 * postToolEvent: 'PostToolUse' (default dialect).
 * All commands: non-null strings so the "command truthy" guard passes.
 */
function buildOpts(targetDir, { runtime, extendedHookEvents }) {
  const hookOpts = { platform: process.platform, runtime };
  const node = process.execPath;
  return {
    runtime,
    isGlobal: true,
    targetDir,
    postToolEvent: 'PostToolUse',
    hookEvents: undefined,         // not the hookEvents dialect — we're testing extendedHookEvents
    extendedHookEvents,
    updateCheckCommand: `${node} "${path.join(targetDir, 'hooks', 'gsd-check-update.js')}"`,
    contextMonitorCommand: `${node} "${path.join(targetDir, 'hooks', 'gsd-context-monitor.js')}"`,
    promptGuardCommand: `${node} "${path.join(targetDir, 'hooks', 'gsd-prompt-guard.js')}"`,
    readGuardCommand: `${node} "${path.join(targetDir, 'hooks', 'gsd-read-guard.js')}"`,
    readInjectionScannerCommand: `${node} "${path.join(targetDir, 'hooks', 'gsd-read-injection-scanner.js')}"`,
    configReloadCommand: `${node} "${path.join(targetDir, 'hooks', 'gsd-config-reload.js')}"`,
    hookOpts,
    localCmd: () => null,
    localShellCmd: () => null,
  };
}

// ─── Suite 1: claude shape (SubagentStop+Stop+PreCompact+FileChanged) ─────────

describe('enh-1076 phase 5f-3: claude extendedHookEvents → SubagentStop/Stop/PreCompact/FileChanged', () => {
  let targetDir;
  let settings;

  before(() => {
    targetDir = createStubTargetDir();
    settings = { hooks: {} };
    const opts = buildOpts(targetDir, {
      runtime: 'claude',
      extendedHookEvents: ['SubagentStop', 'Stop', 'PreCompact', 'FileChanged'],
    });
    applySettingsJsonHooks(settings, opts);
  });

  test('SubagentStop is wired (descriptor-driven)', () => {
    assert.ok(
      hasHooksFor(settings, 'SubagentStop'),
      `Expected SubagentStop hooks; hooks keys: ${JSON.stringify(Object.keys(settings.hooks || {}))}`
    );
  });

  test('Stop is wired (descriptor-driven)', () => {
    assert.ok(
      hasHooksFor(settings, 'Stop'),
      `Expected Stop hooks; hooks keys: ${JSON.stringify(Object.keys(settings.hooks || {}))}`
    );
  });

  test('PreCompact is wired (descriptor-driven)', () => {
    assert.ok(
      hasHooksFor(settings, 'PreCompact'),
      `Expected PreCompact hooks; hooks keys: ${JSON.stringify(Object.keys(settings.hooks || {}))}`
    );
  });

  test('FileChanged is wired (descriptor-driven)', () => {
    assert.ok(
      hasHooksFor(settings, 'FileChanged'),
      `Expected FileChanged hooks; hooks keys: ${JSON.stringify(Object.keys(settings.hooks || {}))}`
    );
  });

  test('cleanup', () => {
    cleanupDir(targetDir);
  });
});

// ─── Suite 2: qwen shape (SubagentStop+Stop+PreCompact, no FileChanged) ───────

describe('enh-1076 phase 5f-3: qwen extendedHookEvents → SubagentStop/Stop/PreCompact only', () => {
  let targetDir;
  let settings;

  before(() => {
    targetDir = createStubTargetDir();
    settings = { hooks: {} };
    const opts = buildOpts(targetDir, {
      runtime: 'qwen',
      extendedHookEvents: ['SubagentStop', 'Stop', 'PreCompact'],
    });
    applySettingsJsonHooks(settings, opts);
  });

  test('SubagentStop is wired', () => {
    assert.ok(hasHooksFor(settings, 'SubagentStop'));
  });

  test('Stop is wired', () => {
    assert.ok(hasHooksFor(settings, 'Stop'));
  });

  test('PreCompact is wired', () => {
    assert.ok(hasHooksFor(settings, 'PreCompact'));
  });

  test('FileChanged is NOT wired (not in extendedHookEvents)', () => {
    assert.strictEqual(
      hasHooksFor(settings, 'FileChanged'),
      false,
      `FileChanged must NOT be wired for qwen shape; hooks keys: ${JSON.stringify(Object.keys(settings.hooks || {}))}`
    );
  });

  test('cleanup', () => {
    cleanupDir(targetDir);
  });
});

// ─── Suite 3: gemini shape (BeforeAgent+AfterAgent+BeforeModel) ───────────────

describe('enh-1076 phase 5f-3: extendedHookEvents → BeforeAgent/AfterAgent/BeforeModel (Gemini-3 backend dialect)', () => {
  let targetDir;
  let settings;

  before(() => {
    targetDir = createStubTargetDir();
    settings = { hooks: {} };
    const opts = buildOpts(targetDir, {
      runtime: 'antigravity',
      extendedHookEvents: ['BeforeAgent', 'AfterAgent', 'BeforeModel'],
    });
    applySettingsJsonHooks(settings, opts);
  });

  test('BeforeAgent is wired', () => {
    assert.ok(
      hasHooksFor(settings, 'BeforeAgent'),
      `Expected BeforeAgent hooks; hooks keys: ${JSON.stringify(Object.keys(settings.hooks || {}))}`
    );
  });

  test('AfterAgent is wired', () => {
    assert.ok(hasHooksFor(settings, 'AfterAgent'));
  });

  test('BeforeModel is wired', () => {
    assert.ok(hasHooksFor(settings, 'BeforeModel'));
  });

  test('SubagentStop is NOT wired (not in extendedHookEvents)', () => {
    assert.strictEqual(
      hasHooksFor(settings, 'SubagentStop'),
      false,
      'SubagentStop must NOT be wired for gemini shape'
    );
  });

  test('FileChanged is NOT wired (not in extendedHookEvents)', () => {
    assert.strictEqual(
      hasHooksFor(settings, 'FileChanged'),
      false,
      'FileChanged must NOT be wired for gemini shape'
    );
  });

  test('cleanup', () => {
    cleanupDir(targetDir);
  });
});

// ─── Suite 4: empty extendedHookEvents → none of the extended events ──────────

describe('enh-1076 phase 5f-3: empty extendedHookEvents → no extended events wired', () => {
  let targetDir;
  let settings;

  before(() => {
    targetDir = createStubTargetDir();
    settings = { hooks: {} };
    // Use runtime='someruntime' to prove it's the descriptor, not the name, that matters
    const opts = buildOpts(targetDir, {
      runtime: 'someruntime',
      extendedHookEvents: [],
    });
    applySettingsJsonHooks(settings, opts);
  });

  const EXTENDED_EVENTS = [
    'SubagentStop', 'Stop', 'PreCompact', 'FileChanged',
    'BeforeAgent', 'AfterAgent', 'BeforeModel',
  ];

  for (const event of EXTENDED_EVENTS) {
    test(`${event} is NOT wired when extendedHookEvents is empty`, () => {
      assert.strictEqual(
        hasHooksFor(settings, event),
        false,
        `${event} must not be wired when extendedHookEvents=[] (runtime=someruntime); hooks keys: ${JSON.stringify(Object.keys(settings.hooks || {}))}`
      );
    });
  }

  test('cleanup', () => {
    cleanupDir(targetDir);
  });
});

// ─── Suite 5: descriptor-drive is runtime-name-agnostic ───────────────────────
// Pass an arbitrary runtime name ('hypothetical') with SubagentStop in its
// extendedHookEvents. This could NEVER have worked under the old hardcoded check.
// Under the new descriptor-driven guard it MUST work.

describe('enh-1076 phase 5f-3: arbitrary runtime with SubagentStop in descriptor gets it wired', () => {
  let targetDir;
  let settings;

  before(() => {
    targetDir = createStubTargetDir();
    settings = { hooks: {} };
    const opts = buildOpts(targetDir, {
      runtime: 'hypothetical',   // NOT 'claude' or 'qwen' — would have been skipped before
      extendedHookEvents: ['SubagentStop'],
    });
    applySettingsJsonHooks(settings, opts);
  });

  test('SubagentStop IS wired for a hypothetical runtime when descriptor includes it', () => {
    assert.ok(
      hasHooksFor(settings, 'SubagentStop'),
      `SubagentStop must be wired via descriptor even for unknown runtime names; hooks keys: ${JSON.stringify(Object.keys(settings.hooks || {}))}`
    );
  });

  test('Stop is NOT wired (not in extendedHookEvents)', () => {
    assert.strictEqual(hasHooksFor(settings, 'Stop'), false);
  });

  test('cleanup', () => {
    cleanupDir(targetDir);
  });
});

// ─── Suite 6: hooksSurface drive (ADR-857 phase 5g drive 3) ──────────────────
//
// applySettingsJsonHooks is gated by opts.hooksSurface !== 'none'.
// - hooksSurface:'none'         → entire body is skipped; no hooks written
// - hooksSurface:'settings-json'→ hooks are written (even for a runtime whose
//   name was previously hardcoded to skip, e.g. 'opencode')
//
// This proves the skip is driven by the descriptor field, not the runtime name.

describe('enh-1076 phase 5g drive 3: hooksSurface:none skips all hooks regardless of runtime', () => {
  let targetDir;
  let settings;

  before(() => {
    targetDir = createStubTargetDir();
    settings = { hooks: {} };
    // 'claude' would normally write hooks, but hooksSurface:'none' must skip entirely.
    const opts = {
      ...buildOpts(targetDir, { runtime: 'claude', extendedHookEvents: ['SubagentStop'] }),
      hooksSurface: 'none',
    };
    applySettingsJsonHooks(settings, opts);
  });

  test('SessionStart is NOT written when hooksSurface is "none"', () => {
    assert.strictEqual(
      hasHooksFor(settings, 'SessionStart'),
      false,
      `SessionStart must not be written when hooksSurface="none"; hooks keys: ${JSON.stringify(Object.keys(settings.hooks || {}))}`
    );
  });

  test('PostToolUse is NOT written when hooksSurface is "none"', () => {
    assert.strictEqual(hasHooksFor(settings, 'PostToolUse'), false);
  });

  test('PreToolUse is NOT written when hooksSurface is "none"', () => {
    assert.strictEqual(hasHooksFor(settings, 'PreToolUse'), false);
  });

  test('cleanup', () => {
    cleanupDir(targetDir);
  });
});

describe('enh-1076 phase 5g drive 3: hooksSurface:settings-json writes hooks even for previously-skipped runtime name', () => {
  let targetDir;
  let settings;

  before(() => {
    targetDir = createStubTargetDir();
    settings = { hooks: {} };
    // 'opencode' previously was hardcoded to skip hooks; with descriptor drive it
    // should write hooks whenever hooksSurface !== 'none'.
    const opts = {
      ...buildOpts(targetDir, { runtime: 'opencode', extendedHookEvents: [] }),
      hooksSurface: 'settings-json',
    };
    applySettingsJsonHooks(settings, opts);
  });

  test('SessionStart IS written with at least one command when hooksSurface is "settings-json" (even for opencode name)', () => {
    // ensureHooksDist() in before() guarantees hooks/dist is built, so the
    // existsSync guards inside applySettingsJsonHooks pass and commands are registered.
    assert.ok(
      settings.hooks && typeof settings.hooks === 'object',
      `settings.hooks must be initialized when hooksSurface="settings-json"`,
    );
    assert.ok(
      hasHooksFor(settings, 'SessionStart'),
      `settings.hooks.SessionStart must contain at least one registered command when hooksSurface="settings-json"; ` +
      `keys: ${JSON.stringify(Object.keys(settings.hooks))}`,
    );
  });

  test('cleanup', () => {
    cleanupDir(targetDir);
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/enh-1077-install-hook-events-dialect-drive.test.cjs — consolidation epic #1969 (B1 #1970)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:enh-1077-install-hook-events-dialect-drive (consolidation epic #1969 B1 #1970)", () => {
'use strict';

process.env.GSD_TEST_MODE = '1';

/**
 * ADR-857 phase 5f-2: hook-events dialect is driven from the registry descriptor.
 *
 * Before this change, postToolEvent and preToolEvent were hardcoded strings
 * derived from runtime-name checks:
 *
 *   (runtime === 'gemini' || runtime === 'antigravity') ? 'AfterTool'  : 'PostToolUse'
 *   (runtime === 'gemini' || runtime === 'antigravity') ? 'BeforeTool' : 'PreToolUse'
 *
 * After phase 5f-2, both are driven by the registry descriptor's
 * `hookEvents` field: hookEvents === 'gemini' → AfterTool/BeforeTool;
 * any other value (or missing) → PostToolUse/PreToolUse.
 *
 * Equivalence (i.e. identical observable behaviour for all runtimes):
 *   hookEvents === 'gemini'  iff  runtime ∈ {gemini, antigravity}
 *
 * This suite asserts the equivalence and the registry-parity invariant:
 * a settings.json runtime gets the dialect its hookEvents declares. #6648:
 * Antigravity registers in its own hooks.json, under that file's native
 * PreToolUse/PostToolUse names, and writes no settings.json hooks.
 */

const { test, describe, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ensureHooksDist } = require('./helpers/hooks-dist.cjs');

const { install } = require('../bin/install.js');
const { createTempDir, cleanup } = require('./helpers.cjs');

// ─── hooks/dist build guard ───────────────────────────────────────────────────
//
// hooks/dist/ is gitignored and only produced by `npm run build:hooks`.
// In CI the scoped/windows test jobs do NOT run build:hooks before running
// tests, so install() finds no hook files → event arrays come back empty →
// every "expected AfterTool/PostToolUse/BeforeTool/PreToolUse hooks" assertion
// fails. This mirrors the pattern in bug-376-claude-js-hook-gsd-rewriter.test.cjs.

before(() => {
  ensureHooksDist();
});

// ─── Registry lookup ──────────────────────────────────────────────────────────

const REGISTRY_PATH = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'capability-registry.cjs');
const registry = (() => {
  try { return require(REGISTRY_PATH); } catch { return undefined; }
})();

/**
 * Return the hookEvents dialect for a runtime ID from the live registry.
 * Returns undefined when the registry is absent or the runtime has no descriptor.
 */
function registryHookEvents(runtimeId) {
  return registry?.runtimes?.[runtimeId]?.runtime?.hookEvents;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Collect all hook commands registered under a settings event key. */
function hooksForEvent(settings, eventName) {
  if (!settings || !settings.hooks || !Array.isArray(settings.hooks[eventName])) return [];
  return settings.hooks[eventName].flatMap(entry =>
    (entry && Array.isArray(entry.hooks) ? entry.hooks : [])
      .map(h => h && h.command)
      .filter(Boolean)
  );
}

/** True if at least one hook is registered under eventName. */
function hasHooksFor(settings, eventName) {
  return hooksForEvent(settings, eventName).length > 0;
}

/** A local Antigravity install's named-hook hooks.json, folded into the settings shape the helpers read. */
function antigravityHooks(projectDir) {
  const hooks = {};
  const file = path.join(projectDir, '.agents', 'hooks.json');
  for (const named of Object.values(JSON.parse(fs.readFileSync(file, 'utf8')))) {
    for (const [event, entries] of Object.entries(named)) {
      (hooks[event] ||= []).push(...entries.map((e) => (e.hooks ? e : { hooks: [e] })));
    }
  }
  return { hooks };
}

// ─── Suite 1: Antigravity registers in its native hooks.json (#6648) ─────────

describe('enh-1077 phase 5f-2: antigravity → native hooks.json events', () => {
  // #1928: the gemini runtime was removed (Google sunset Gemini CLI
  // 2026-06-18). antigravity — the Gemini-backend successor — is the only
  // remaining runtime whose descriptor carries hookEvents='gemini'.

  describe('antigravity install registers PreToolUse/PostToolUse in hooks.json', () => {
    let tmpDir;
    let previousCwd;
    let settings;
    let native;

    beforeEach(() => {
      tmpDir = createTempDir('gsd-1077-antigrav-');
      previousCwd = process.cwd();
      process.chdir(tmpDir);

      const result = install(false, 'antigravity');
      settings = result && result.settings;
      native = antigravityHooks(tmpDir);
    });

    afterEach(() => {
      process.chdir(previousCwd);
      cleanup(tmpDir);
    });

    test('registry confirms antigravity hookEvents is "gemini"', () => {
      const he = registryHookEvents('antigravity');
      if (he !== undefined) {
        assert.strictEqual(he, 'gemini',
          'Registry descriptor for antigravity must declare hookEvents="gemini"');
      }
    });

    test('antigravity install returns a settings object', () => {
      assert.ok(settings !== null && typeof settings === 'object',
        'antigravity install must return a non-null settings object');
    });

    test('antigravity install registers the read-injection scanner under PostToolUse', () => {
      const cmds = hooksForEvent(native, 'PostToolUse');
      assert.ok(cmds.some(c => c.includes('gsd-read-injection-scanner')),
        `got PostToolUse commands: ${JSON.stringify(cmds)}`);
    });

    // #4840: antigravity has no context metrics writer, so the monitor is not registered at all.
    test('antigravity install registers no context-monitor', () => {
      const cmds = Object.keys(native.hooks).flatMap((event) => hooksForEvent(native, event));
      assert.deepEqual(cmds.filter(c => c.includes('gsd-context-monitor')), []);
    });

    test('antigravity install registers prompt-guard under PreToolUse', () => {
      const cmds = hooksForEvent(native, 'PreToolUse');
      assert.ok(cmds.some(c => c.includes('gsd-prompt-guard')),
        `got PreToolUse commands: ${JSON.stringify(cmds)}`);
    });

    test('antigravity install writes no settings.json hooks and no gemini-dialect events', () => {
      assert.deepEqual(Object.keys((settings && settings.hooks) || {}), []);
      assert.deepEqual(Object.keys(native.hooks).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart']);
    });
  });
});

// ─── Suite 2: Claude-dialect runtimes use PostToolUse/PreToolUse ──────────────
//
// Registry runtimes with hookEvents='claude': claude, augment

describe('enh-1077 phase 5f-2: claude hookEvents dialect → PostToolUse/PreToolUse', () => {
  // ── claude ──

  describe('claude install uses PostToolUse for post-tool hooks', () => {
    let tmpDir;
    let previousCwd;
    let settings;

    beforeEach(() => {
      tmpDir = createTempDir('gsd-1077-claude-');
      previousCwd = process.cwd();
      process.chdir(tmpDir);

      const claudeDir = path.join(tmpDir, '.claude');
      fs.mkdirSync(claudeDir, { recursive: true });
      const result = install(false, 'claude');
      settings = result && result.settings;
    });

    afterEach(() => {
      process.chdir(previousCwd);
      cleanup(tmpDir);
    });

    test('registry confirms claude hookEvents is "claude"', () => {
      const he = registryHookEvents('claude');
      if (he !== undefined) {
        assert.strictEqual(he, 'claude',
          'Registry descriptor for claude must declare hookEvents="claude"');
      }
    });

    test('claude install returns a settings object', () => {
      assert.ok(settings !== null && typeof settings === 'object',
        'claude install must return a non-null settings object');
    });

    test('claude install registers at least one hook under PostToolUse', () => {
      assert.ok(hasHooksFor(settings, 'PostToolUse'),
        `Expected PostToolUse hooks on claude; got hooks keys: ${JSON.stringify(Object.keys((settings && settings.hooks) || {}))}`);
    });

    test('claude install does NOT register context-monitor under AfterTool (wrong dialect)', () => {
      const cmds = hooksForEvent(settings, 'AfterTool');
      const hasMonitor = cmds.some(c => c && c.includes('gsd-context-monitor'));
      assert.strictEqual(hasMonitor, false,
        `claude must NOT use AfterTool for context-monitor; got AfterTool commands: ${JSON.stringify(cmds)}`);
    });

    test('claude install registers at least one pre-tool hook (prompt-guard) under PreToolUse', () => {
      const cmds = hooksForEvent(settings, 'PreToolUse');
      const hasPromptGuard = cmds.some(c => c && c.includes('gsd-prompt-guard'));
      assert.ok(hasPromptGuard,
        `Expected prompt-guard hook under PreToolUse on claude; PreToolUse commands: ${JSON.stringify(cmds)}; hooks keys: ${JSON.stringify(Object.keys((settings && settings.hooks) || {}))}`);
    });

    test('claude install does NOT register prompt-guard under BeforeTool (wrong pre-tool dialect)', () => {
      const cmds = hooksForEvent(settings, 'BeforeTool');
      const hasPromptGuard = cmds.some(c => c && c.includes('gsd-prompt-guard'));
      assert.strictEqual(hasPromptGuard, false,
        `claude must NOT use BeforeTool for prompt-guard; got BeforeTool commands: ${JSON.stringify(cmds)}`);
    });
  });

  // ── augment ──

  describe('augment install uses PostToolUse/PreToolUse (claude dialect)', () => {
    let tmpDir;
    let previousCwd;
    let settings;

    beforeEach(() => {
      tmpDir = createTempDir('gsd-1077-augment-');
      previousCwd = process.cwd();
      process.chdir(tmpDir);

      const augDir = path.join(tmpDir, '.augment');
      fs.mkdirSync(augDir, { recursive: true });
      const result = install(false, 'augment');
      settings = result && result.settings;
    });

    afterEach(() => {
      process.chdir(previousCwd);
      cleanup(tmpDir);
    });

    test('registry confirms augment hookEvents is "claude"', () => {
      const he = registryHookEvents('augment');
      if (he !== undefined) {
        assert.strictEqual(he, 'claude',
          'Registry descriptor for augment must declare hookEvents="claude"');
      }
    });

    test('augment install returns a settings object', () => {
      assert.ok(settings !== null && typeof settings === 'object',
        'augment install must return a non-null settings object');
    });

    test('augment install registers at least one hook under PostToolUse', () => {
      assert.ok(hasHooksFor(settings, 'PostToolUse'),
        `Expected PostToolUse hooks on augment; got hooks keys: ${JSON.stringify(Object.keys((settings && settings.hooks) || {}))}`);
    });

    test('augment install does NOT register context-monitor under AfterTool', () => {
      const cmds = hooksForEvent(settings, 'AfterTool');
      const hasMonitor = cmds.some(c => c && c.includes('gsd-context-monitor'));
      assert.strictEqual(hasMonitor, false,
        `augment must NOT use AfterTool for context-monitor; got: ${JSON.stringify(cmds)}`);
    });

    test('augment install registers at least one pre-tool hook (prompt-guard) under PreToolUse', () => {
      const cmds = hooksForEvent(settings, 'PreToolUse');
      const hasPromptGuard = cmds.some(c => c && c.includes('gsd-prompt-guard'));
      assert.ok(hasPromptGuard,
        `Expected prompt-guard hook under PreToolUse on augment; PreToolUse commands: ${JSON.stringify(cmds)}; hooks keys: ${JSON.stringify(Object.keys((settings && settings.hooks) || {}))}`);
    });

    test('augment install does NOT register prompt-guard under BeforeTool (wrong pre-tool dialect)', () => {
      const cmds = hooksForEvent(settings, 'BeforeTool');
      const hasPromptGuard = cmds.some(c => c && c.includes('gsd-prompt-guard'));
      assert.strictEqual(hasPromptGuard, false,
        `augment must NOT use BeforeTool for prompt-guard; got BeforeTool commands: ${JSON.stringify(cmds)}`);
    });
  });
});

// ─── Suite 3: Registry-parity invariant ──────────────────────────────────────
//
// For every runtime in the registry with hookEvents on the settings.json or
// antigravity hooks.json surface, assert that the installed event names match.
// This is the generative-fix parity assertion (DEFECT.GENERATIVE-FIX): adding
// such a runtime to the registry automatically requires a passing install.
// The other surfaces (codex, cursor, kimi) have their own suites.

describe('enh-1077 phase 5f-2: registry-parity — hookEvents descriptor drives install dialect', () => {
  test('all registry runtimes with hookEvents use the matching install dialect', () => {
    if (!registry || !registry.runtimes) {
      // Registry absent — skip parity check (equivalence still verified above)
      return;
    }

    const surfaceOf = (id) => registry.runtimes[id].runtime.hooksSurface;
    const runtimeIds = Object.keys(registry.runtimes).filter((id) =>
      registryHookEvents(id) !== undefined && ['settings-json', 'antigravity-hooks-json'].includes(surfaceOf(id)));
    assert.ok(runtimeIds.includes('antigravity') && runtimeIds.includes('claude'), runtimeIds.join(', '));

    const failures = [];

    for (const runtimeId of runtimeIds) {
      const he = registryHookEvents(runtimeId);
      const native = surfaceOf(runtimeId) === 'antigravity-hooks-json';
      const gemini = he === 'gemini' && !native;

      const expectedPostEvent = gemini ? 'AfterTool' : 'PostToolUse';
      const unexpectedPostEvent = gemini ? 'PostToolUse' : 'AfterTool';
      const expectedPreEvent = gemini ? 'BeforeTool' : 'PreToolUse';
      const unexpectedPreEvent = gemini ? 'PreToolUse' : 'BeforeTool';

      const previousCwd = process.cwd();
      const tmpDir = createTempDir(`gsd-1077-parity-${runtimeId}-`);
      try {
        process.chdir(tmpDir);
        const result = install(false, runtimeId);
        const settings = native ? antigravityHooks(tmpDir) : result && result.settings;
        assert.ok(settings, `${runtimeId}: install returned no settings`);

        // Post-tool event assertions
        const hasExpected = hasHooksFor(settings, expectedPostEvent);
        const hasUnexpected = hooksForEvent(settings, unexpectedPostEvent)
          .some(c => c && c.includes('gsd-context-monitor'));

        if (!hasExpected) {
          failures.push(`${runtimeId}: expected a post-tool hook under ${expectedPostEvent} (hookEvents=${he}), but none found`);
        }
        if (hasUnexpected) {
          failures.push(`${runtimeId}: must NOT register context-monitor under ${unexpectedPostEvent}, but it was found`);
        }

        // Pre-tool event assertions: prompt-guard must land under the dialect-correct key.
        const preToolCmdsExpected = hooksForEvent(settings, expectedPreEvent);
        const hasPromptGuardExpected = preToolCmdsExpected.some(c => c && c.includes('gsd-prompt-guard'));
        const preToolCmdsUnexpected = hooksForEvent(settings, unexpectedPreEvent);
        const hasPromptGuardUnexpected = preToolCmdsUnexpected.some(c => c && c.includes('gsd-prompt-guard'));

        if (!hasPromptGuardExpected) {
          failures.push(`${runtimeId}: expected prompt-guard hook under ${expectedPreEvent} (hookEvents=${he}), but none found; ${expectedPreEvent} cmds: ${JSON.stringify(preToolCmdsExpected)}`);
        }
        if (hasPromptGuardUnexpected) {
          failures.push(`${runtimeId}: must NOT register prompt-guard under ${unexpectedPreEvent} (hookEvents=${he}), but it was found`);
        }
      } finally {
        process.chdir(previousCwd);
        cleanup(tmpDir);
      }
    }

    assert.deepEqual(failures, [],
      'Registry-parity failures (hookEvents descriptor must drive install dialect):\n' +
      failures.join('\n'));
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/enh-788-qwen-hook-events.test.cjs — consolidation epic #1969 (B1 #1970)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:enh-788-qwen-hook-events (consolidation epic #1969 B1 #1970)", () => {
'use strict';

process.env.GSD_TEST_MODE = '1';

/**
 * Enhancement #788: Expand Qwen Code hook-event coverage.
 *
 * Qwen Code supports 15 hook events; gsd previously registered only
 * SessionStart and PostToolUse.  This suite asserts that a Qwen install
 * registers the 3 new high-value events:
 *   - SubagentStop  — subagent lifecycle finalisation (context tracking)
 *   - Stop          — model stop / final-response hook (context tracking)
 *   - PreCompact    — pre-compaction awareness (context tracking)
 *
 * All three are wired to gsd-context-monitor.js — the same hook used for
 * PostToolUse — so context headroom warnings surface at these moments too.
 *
 * Note: UserPromptSubmit is NOT wired — gsd-prompt-guard exits unless
 * tool_name is Write|Edit (PreToolUse shape), so it would be a no-op for
 * the UserPromptSubmit payload.  Deferred to a follow-on issue.
 *
 * Also asserts the inverse: Claude Code installs do NOT gain these events
 * (strict isQwen scope guard).
 *
 * Source: https://qwenlm.github.io/qwen-code-docs/en/users/features/hooks/
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { install, uninstall, validateHookFields } = require('../bin/install.js');
const { createTempDir, cleanup } = require('./helpers.cjs');

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Extract all hook commands registered under `eventName` from settings. */
function hooksForEvent(settings, eventName) {
  if (!settings || !settings.hooks || !Array.isArray(settings.hooks[eventName])) return [];
  return settings.hooks[eventName].flatMap(entry =>
    (entry && Array.isArray(entry.hooks) ? entry.hooks : [])
      .map(h => h && h.command)
      .filter(Boolean)
  );
}

// Stub JS hook files that the installer checks with fs.existsSync() so hook
// registration guards pass even when hooks/dist/ isn't built.
const HOOKS_SRC = path.join(__dirname, '..', 'hooks');
const STUB_HOOKS = [
  'gsd-context-monitor.js',
  'gsd-prompt-guard.js',
  'gsd-check-update.js',
  'gsd-config-reload.js', // Added in #770
];

function stubHooksIntoTarget(targetDir) {
  const hooksDest = path.join(targetDir, 'hooks');
  fs.mkdirSync(hooksDest, { recursive: true });
  for (const hookFile of STUB_HOOKS) {
    const src = path.join(HOOKS_SRC, hookFile);
    const dest = path.join(hooksDest, hookFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dest);
    } else {
      // Minimal stub so existsSync passes
      fs.writeFileSync(dest, '#!/usr/bin/env node\n// stub\n');
    }
    try { fs.chmodSync(dest, 0o755); } catch { /* Windows */ }
  }
}

/**
 * Persist in-memory settings to disk, simulating what finishInstall() does
 * (finishInstall is not exported).  Required for tests that call install()
 * twice and need the second call to read the first call's hook registrations.
 */
function persistSettings(settingsPath, settings) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(validateHookFields(settings), null, 2) + '\n', 'utf8');
}

// ─── Suite 1: Qwen — new events are registered ───────────────────────────────

describe('enh-788: Qwen install registers 3 new hook events', () => {
  let tmpDir;
  let previousCwd;
  let settings;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-788-qwen-');
    previousCwd = process.cwd();
    process.chdir(tmpDir);

    const targetDir = path.join(tmpDir, '.qwen');
    fs.mkdirSync(targetDir, { recursive: true });
    // Pre-populate hook files so installer registration guards (fs.existsSync)
    // pass and hooks are actually registered in settings.json.
    stubHooksIntoTarget(targetDir);

    const result = install(false, 'qwen');
    settings = result.settings;
  });

  afterEach(() => {
    process.chdir(previousCwd);
    cleanup(tmpDir);
  });

  test('install returns a settings object (not null)', () => {
    assert.ok(settings !== null && typeof settings === 'object',
      'Qwen install must return a non-null settings object');
  });

  test('SubagentStop event is registered with at least one hook', () => {
    const cmds = hooksForEvent(settings, 'SubagentStop');
    assert.ok(cmds.length > 0,
      `Expected SubagentStop hooks; got hooks: ${JSON.stringify(settings && settings.hooks)}`);
  });

  test('Stop event is registered with at least one hook', () => {
    const cmds = hooksForEvent(settings, 'Stop');
    assert.ok(cmds.length > 0,
      `Expected Stop hooks; got hooks: ${JSON.stringify(settings && settings.hooks)}`);
  });

  test('PreCompact event is registered with at least one hook', () => {
    const cmds = hooksForEvent(settings, 'PreCompact');
    assert.ok(cmds.length > 0,
      `Expected PreCompact hooks; got hooks: ${JSON.stringify(settings && settings.hooks)}`);
  });

  test('UserPromptSubmit is NOT registered (handler not yet implemented for that payload shape)', () => {
    // gsd-prompt-guard exits unless tool_name is Write|Edit — it is a no-op
    // for UserPromptSubmit payloads.  Registration is deferred until a
    // dedicated hook can process the user-prompt payload shape.
    const cmds = hooksForEvent(settings, 'UserPromptSubmit');
    assert.strictEqual(cmds.length, 0,
      `UserPromptSubmit should NOT be registered yet; got: ${JSON.stringify(cmds)}`);
  });

  test('SubagentStop / Stop / PreCompact all use gsd-context-monitor', () => {
    for (const event of ['SubagentStop', 'Stop', 'PreCompact']) {
      const cmds = hooksForEvent(settings, event);
      assert.ok(
        cmds.some(c => c.includes('gsd-context-monitor')),
        `Event ${event} should use gsd-context-monitor; got commands: ${JSON.stringify(cmds)}`
      );
    }
  });

  test('FileChanged is NOT registered for Qwen (Claude-only event)', () => {
    // gsd-config-reload / FileChanged is a Claude Code-only registration.
    // Qwen does not support the FileChanged hook event at all.
    const cmds = hooksForEvent(settings, 'FileChanged');
    assert.strictEqual(cmds.length, 0,
      `FileChanged should NOT be registered for Qwen; got: ${JSON.stringify(cmds)}`);
  });
});

// ─── Suite 2: Claude install DOES get the context events (since #770) ───────
// Note: Prior to #770, these were Qwen-only events.  #770 extended them to
// Claude Code.  This suite is updated to match the new expected behavior.

describe('enh-788 (updated by #770): Claude install registers context lifecycle events', () => {
  let tmpDir;
  let previousCwd;
  let settings;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-788-claude-');
    previousCwd = process.cwd();
    process.chdir(tmpDir);
    stubHooksIntoTarget(path.join(tmpDir, '.claude'));

    const result = install(false, 'claude', { installerMigrations: [] });
    settings = result && result.settings;
  });

  afterEach(() => {
    process.chdir(previousCwd);
    cleanup(tmpDir);
  });

  test('Claude install registers SubagentStop (since #770)', () => {
    const cmds = hooksForEvent(settings, 'SubagentStop');
    assert.ok(cmds.length > 0,
      `Claude should have SubagentStop since #770; got: ${JSON.stringify(cmds)}`);
  });

  test('Claude install registers Stop (since #770)', () => {
    const cmds = hooksForEvent(settings, 'Stop');
    assert.ok(cmds.length > 0,
      `Claude should have Stop since #770; got: ${JSON.stringify(cmds)}`);
  });

  test('Claude install registers PreCompact (since #770)', () => {
    const cmds = hooksForEvent(settings, 'PreCompact');
    assert.ok(cmds.length > 0,
      `Claude should have PreCompact since #770; got: ${JSON.stringify(cmds)}`);
  });
});

// ─── Suite 3: Idempotency — persisted reinstall does not duplicate hooks ──────

describe('enh-788: Qwen install is idempotent across persisted reinstalls', () => {
  let tmpDir;
  let previousCwd;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-788-idem-');
    previousCwd = process.cwd();
    process.chdir(tmpDir);

    const targetDir = path.join(tmpDir, '.qwen');
    fs.mkdirSync(targetDir, { recursive: true });
    stubHooksIntoTarget(targetDir);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    cleanup(tmpDir);
  });

  test('re-running after persisted first install does not duplicate hook entries', () => {
    // First install: get settings and persist to disk (simulating finishInstall)
    const result1 = install(false, 'qwen');
    persistSettings(result1.settingsPath, result1.settings);

    // Second install: reads the persisted settings.json — dedup guards apply
    process.chdir(tmpDir);
    const result2 = install(false, 'qwen');
    const s2 = result2.settings;

    for (const event of ['SubagentStop', 'Stop', 'PreCompact']) {
      const cmds = hooksForEvent(s2, event);
      assert.strictEqual(cmds.length, 1,
        `Event ${event} should have exactly 1 hook command after idempotent reinstall; got ${cmds.length}: ${JSON.stringify(cmds)}`);
    }
  });
});

// ─── Suite 4: Uninstall removes the new event registrations ──────────────────

describe('enh-788: Qwen uninstall removes new hook event entries', () => {
  let tmpDir;
  let previousCwd;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-788-uninstall-');
    previousCwd = process.cwd();
    process.chdir(tmpDir);

    const targetDir = path.join(tmpDir, '.qwen');
    fs.mkdirSync(targetDir, { recursive: true });
    stubHooksIntoTarget(targetDir);

    // Install and persist to disk so uninstall has a settings.json to clean
    const result = install(false, 'qwen');
    persistSettings(result.settingsPath, result.settings);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    cleanup(tmpDir);
  });

  test('settings.json hook entries are removed on uninstall', () => {
    uninstall(false, 'qwen');
    const settingsPath = path.join(tmpDir, '.qwen', 'settings.json');
    if (!fs.existsSync(settingsPath)) return; // file removed entirely is fine
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    for (const event of ['SubagentStop', 'Stop', 'PreCompact']) {
      const cmds = hooksForEvent(settings, event);
      assert.strictEqual(cmds.length, 0,
        `After uninstall, ${event} should have 0 hooks; got: ${JSON.stringify(cmds)}`);
    }
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3735-profiles-core-includes-surface.test.cjs — consolidation epic #1969 (B5 #1974)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3735-profiles-core-includes-surface (consolidation epic #1969 B5 #1974)", () => {
'use strict';
/**
 * Regression test for #3735: PROFILES.core must include 'surface' in its
 * resolved closure so that --profile=core users can expand via
 * /gsd:surface enable <cluster> — the advertised use-case from ADR-0011.
 *
 * Stage 2 (RED): This test must fail before the fix is applied.
 * Stage 3 (GREEN): This test must pass after 'surface' is added to PROFILES.core.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const {
  resolveProfile,
  loadSkillsManifest,
} = require('../gsd-core/bin/lib/install-profiles.cjs');

const REAL_COMMANDS_DIR = path.join(__dirname, '..', 'commands', 'gsd');

describe('PROFILES.core — ADR-0011 expand contract', () => {
  test("PROFILES.core includes 'surface' so users can expand via /gsd:surface enable", () => {
    const manifest = loadSkillsManifest(REAL_COMMANDS_DIR);
    const result = resolveProfile({ modes: ['core'], manifest });

    assert.ok(result.skills instanceof Set,
      'resolveProfile must return a skills Set for core profile');

    // The primary assertion: surface must be in the resolved closure.
    // ADR-0011 documents that --profile=core users expand via /gsd:surface enable <cluster>.
    // That sub-command is only available if surface.md is staged — which requires it to be
    // in the resolved set for the core profile.
    assert.ok(result.skills.has('surface'),
      `PROFILES.core resolved closure must include 'surface'; got: [${[...result.skills].sort().join(', ')}]`);
  });

  // Counter-test: 'forensics' is NOT in core — proves the assertion above is selective,
  // not vacuously true for all skills.
  test("PROFILES.core does NOT include 'forensics' (selective assertion counter-check)", () => {
    const manifest = loadSkillsManifest(REAL_COMMANDS_DIR);
    const result = resolveProfile({ modes: ['core'], manifest });

    assert.ok(result.skills instanceof Set);
    assert.ok(!result.skills.has('forensics'),
      `'forensics' should NOT be in core closure — it is a specialist skill, not a core loop skill`);
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/enh-770-claude-hook-events.test.cjs — consolidation epic #1969 (B5 #1974)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:enh-770-claude-hook-events (consolidation epic #1969 B5 #1974)", () => {
'use strict';

process.env.GSD_TEST_MODE = '1';

/**
 * Enhancement #770: Register Claude Code lifecycle hooks (SubagentStop / Stop /
 * PreCompact / FileChanged).
 *
 * Claude Code now supports the same SubagentStop, Stop, and PreCompact events
 * that were wired for Qwen Code in #788.  This suite asserts:
 *
 *   1. Claude Code installs register SubagentStop, Stop, and PreCompact, each
 *      wired to gsd-context-monitor.js (same as Qwen).
 *   2. Claude Code installs register a FileChanged hook for .planning/config.json
 *      wired to gsd-config-reload.js (new hook; hot-reloads gsd config).
 *   3. All four registrations are idempotent (reinstall does not duplicate).
 *   4. Uninstall removes all four event registrations.
 *   5. The gsd-config-reload.js hook script exists in hooks/ and has the
 *      expected structure (reads on stdin, emits additionalContext or exits 0).
 *   6. The hooks/hooks.json plugin manifest includes the new events.
 *
 * Source: https://code.claude.com/docs/en/hooks
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { install, uninstall, validateHookFields } = require('../bin/install.js');
const { createTempDir, cleanup } = require('./helpers.cjs');

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Extract all hook commands registered under `eventName` from settings. */
function hooksForEvent(settings, eventName) {
  if (!settings || !settings.hooks || !Array.isArray(settings.hooks[eventName])) return [];
  return settings.hooks[eventName].flatMap(entry =>
    (entry && Array.isArray(entry.hooks) ? entry.hooks : [])
      .map(h => h && h.command)
      .filter(Boolean)
  );
}

/** Extract all matchers registered under `eventName` from settings. */
function matchersForEvent(settings, eventName) {
  if (!settings || !settings.hooks || !Array.isArray(settings.hooks[eventName])) return [];
  return settings.hooks[eventName]
    .map(entry => entry && entry.matcher)
    .filter(Boolean);
}

const HOOKS_SRC = path.join(__dirname, '..', 'hooks');
// Hooks the installer existsSync-checks before registering; must be present
// in targetDir/hooks/ so the registration guards pass.
const STUB_HOOKS = [
  'gsd-context-monitor.js',
  'gsd-prompt-guard.js',
  'gsd-check-update.js',
  'gsd-config-reload.js',
];

/**
 * Pre-populate targetDir/hooks/ with stub hook files so the installer's
 * fs.existsSync guards pass even when hooks/dist/ is absent (e.g. CI without
 * a build step).  Each test suite passes its own per-test tmpDir/.claude path
 * so stubs are isolated to that test's temp directory — no shared filesystem
 * state, no cross-test races.
 *
 * When hooks/dist/ DOES exist (local dev with npm run build:hooks), the
 * installer copies real files over these stubs during install() — that is
 * fine and correct.
 */
function stubHooksIntoTarget(targetDir) {
  const hooksDest = path.join(targetDir, 'hooks');
  fs.mkdirSync(hooksDest, { recursive: true });
  for (const hookFile of STUB_HOOKS) {
    const src = path.join(HOOKS_SRC, hookFile);
    const dest = path.join(hooksDest, hookFile);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dest);
    } else {
      // Minimal stub so existsSync passes
      fs.writeFileSync(dest, '#!/usr/bin/env node\n// stub\n');
    }
    try { fs.chmodSync(dest, 0o755); } catch { /* Windows */ }
  }
}

function persistSettings(settingsPath, settings) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(validateHookFields(settings), null, 2) + '\n', 'utf8');
}

// ─── Suite 1: Claude — new context monitor events are registered ──────────────

describe('enh-770: Claude install registers SubagentStop / Stop / PreCompact context hooks', () => {
  let tmpDir;
  let previousCwd;
  let settings;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-770-claude-ctx-');
    previousCwd = process.cwd();
    process.chdir(tmpDir);
    stubHooksIntoTarget(path.join(tmpDir, '.claude'));

    const result = install(false, 'claude', { installerMigrations: [] });
    settings = result && result.settings;
  });

  afterEach(() => {
    process.chdir(previousCwd);
    cleanup(tmpDir);
  });

  test('install returns a settings object (not null)', () => {
    assert.ok(settings !== null && typeof settings === 'object',
      'Claude install must return a non-null settings object');
  });

  test('SubagentStop event is registered with at least one hook', () => {
    const cmds = hooksForEvent(settings, 'SubagentStop');
    assert.ok(cmds.length > 0,
      `Expected SubagentStop hooks; got hooks: ${JSON.stringify(settings && settings.hooks)}`);
  });

  test('Stop event is registered with at least one hook', () => {
    const cmds = hooksForEvent(settings, 'Stop');
    assert.ok(cmds.length > 0,
      `Expected Stop hooks; got hooks: ${JSON.stringify(settings && settings.hooks)}`);
  });

  test('PreCompact event is registered with at least one hook', () => {
    const cmds = hooksForEvent(settings, 'PreCompact');
    assert.ok(cmds.length > 0,
      `Expected PreCompact hooks; got hooks: ${JSON.stringify(settings && settings.hooks)}`);
  });

  test('SubagentStop / Stop / PreCompact all use gsd-context-monitor', () => {
    for (const event of ['SubagentStop', 'Stop', 'PreCompact']) {
      const cmds = hooksForEvent(settings, event);
      assert.ok(
        cmds.some(c => c.includes('gsd-context-monitor')),
        `Event ${event} should use gsd-context-monitor; got commands: ${JSON.stringify(cmds)}`
      );
    }
  });
});

// ─── Suite 2: Claude — FileChanged hook for config hot-reload ─────────────────

describe('enh-770: Claude install registers FileChanged hook for .planning/config.json', () => {
  let tmpDir;
  let previousCwd;
  let settings;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-770-filechanged-');
    previousCwd = process.cwd();
    process.chdir(tmpDir);
    stubHooksIntoTarget(path.join(tmpDir, '.claude'));

    const result = install(false, 'claude', { installerMigrations: [] });
    settings = result && result.settings;
  });

  afterEach(() => {
    process.chdir(previousCwd);
    cleanup(tmpDir);
  });

  test('FileChanged event is registered with at least one hook', () => {
    const cmds = hooksForEvent(settings, 'FileChanged');
    assert.ok(cmds.length > 0,
      `Expected FileChanged hooks; got hooks: ${JSON.stringify(settings && settings.hooks)}`);
  });

  test('FileChanged hook uses gsd-config-reload', () => {
    const cmds = hooksForEvent(settings, 'FileChanged');
    assert.ok(
      cmds.some(c => c.includes('gsd-config-reload')),
      `FileChanged should use gsd-config-reload; got commands: ${JSON.stringify(cmds)}`
    );
  });

  test('FileChanged hook has a matcher targeting .planning/config.json', () => {
    const matchers = matchersForEvent(settings, 'FileChanged');
    assert.ok(
      matchers.some(m => m && m.includes('config.json')),
      `FileChanged matcher should target config.json; got matchers: ${JSON.stringify(matchers)}`
    );
  });
});

// ─── Suite 3: Idempotency ─────────────────────────────────────────────────────

describe('enh-770: Claude install is idempotent for the new hook events', () => {
  let tmpDir;
  let previousCwd;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-770-idem-');
    previousCwd = process.cwd();
    process.chdir(tmpDir);
    stubHooksIntoTarget(path.join(tmpDir, '.claude'));
  });

  afterEach(() => {
    process.chdir(previousCwd);
    cleanup(tmpDir);
  });

  test('re-running after persisted first install does not duplicate context monitor hooks', () => {
    const result1 = install(false, 'claude', { installerMigrations: [] });
    persistSettings(result1.settingsPath, result1.settings);

    process.chdir(tmpDir);
    const result2 = install(false, 'claude', { installerMigrations: [] });
    const s2 = result2.settings;

    // Stop carries two managed hooks since #7027 (the context monitor and the autopause hook); the count must not grow.
    for (const [event, expected] of [['SubagentStop', 1], ['Stop', 2], ['PreCompact', 1]]) {
      const cmds = hooksForEvent(s2, event);
      assert.strictEqual(cmds.length, expected,
        `Event ${event} should have exactly ${expected} hook(s) after idempotent reinstall; got ${cmds.length}: ${JSON.stringify(cmds)}`);
    }
  });

  test('re-running after persisted first install does not duplicate FileChanged hook', () => {
    const result1 = install(false, 'claude', { installerMigrations: [] });
    persistSettings(result1.settingsPath, result1.settings);

    process.chdir(tmpDir);
    const result2 = install(false, 'claude', { installerMigrations: [] });
    const s2 = result2.settings;

    const cmds = hooksForEvent(s2, 'FileChanged');
    assert.strictEqual(cmds.length, 1,
      `FileChanged should have exactly 1 hook after idempotent reinstall; got ${cmds.length}: ${JSON.stringify(cmds)}`);
  });
});

// ─── Suite 4: Uninstall removes registrations ─────────────────────────────────

describe('enh-770: Uninstall removes new hook event entries', () => {
  let tmpDir;
  let previousCwd;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-770-uninstall-');
    previousCwd = process.cwd();
    process.chdir(tmpDir);
    stubHooksIntoTarget(path.join(tmpDir, '.claude'));

    const result = install(false, 'claude', { installerMigrations: [] });
    persistSettings(result.settingsPath, result.settings);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    cleanup(tmpDir);
  });

  test('settings.json hook entries are removed on uninstall', () => {
    uninstall(false, 'claude', { installerMigrations: [] });
    const settingsPath = path.join(tmpDir, '.claude', 'settings.json');
    if (!fs.existsSync(settingsPath)) return; // file removed entirely is fine
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    for (const event of ['SubagentStop', 'Stop', 'PreCompact', 'FileChanged']) {
      const cmds = hooksForEvent(settings, event);
      assert.strictEqual(cmds.length, 0,
        `After uninstall, ${event} should have 0 hooks; got: ${JSON.stringify(cmds)}`);
    }
  });
});

// ─── Suite 5: gsd-config-reload.js hook script exists and has correct shape ───

describe('enh-770: gsd-config-reload.js hook script', () => {
  const reloadScript = path.join(__dirname, '..', 'hooks', 'gsd-config-reload.js');

  test('gsd-config-reload.js exists in hooks/', () => {
    assert.ok(fs.existsSync(reloadScript),
      `gsd-config-reload.js must exist at ${reloadScript}`);
  });

  test('gsd-config-reload.js contains the gsd-hook-version stamp', () => {
    // allow-test-rule: source-text-is-the-product — the stamp template token (see #770)
    // IS the product surface that the installer must find and replace with the
    // real version at copy time; asserting its presence is required.
    const content = fs.readFileSync(reloadScript, 'utf8');
    assert.ok(
      content.includes('gsd-hook-version'),
      'gsd-config-reload.js must contain the gsd-hook-version stamp for installer stamping'
    );
  });

  test('gsd-config-reload.js reads from stdin and emits JSON output', () => {
    // allow-test-rule: source-text-is-the-product — the stdin-read and (see #770)
    // JSON-emit pattern IS the hook contract; asserting its presence is required.
    const content = fs.readFileSync(reloadScript, 'utf8');
    assert.ok(
      content.includes('process.stdin') && content.includes('JSON.stringify'),
      'gsd-config-reload.js must read stdin and emit JSON output per hook protocol'
    );
  });

  test('gsd-config-reload.js targets the FileChanged hook event', () => {
    // allow-test-rule: source-text-is-the-product — the hookEventName is (see #770)
    // the protocol surface; asserting its presence verifies the contract.
    const content = fs.readFileSync(reloadScript, 'utf8');
    assert.ok(
      content.includes('FileChanged'),
      'gsd-config-reload.js must reference FileChanged in its hookSpecificOutput'
    );
  });
});

// ─── Suite 6: hooks.json plugin manifest includes new events ──────────────────

describe('enh-770: hooks/hooks.json plugin manifest includes new hook events', () => {
  const hooksJsonPath = path.join(__dirname, '..', 'hooks', 'hooks.json');

  test('hooks.json exists', () => {
    assert.ok(fs.existsSync(hooksJsonPath), `hooks.json must exist at ${hooksJsonPath}`);
  });

  test('hooks.json contains SubagentStop event', () => {
    // allow-test-rule: source-text-is-the-product — hooks.json IS the (see #770)
    // plugin manifest surface that Claude Code reads at plugin load time.
    const content = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    assert.ok(
      content.hooks && content.hooks.SubagentStop,
      'hooks.json must contain SubagentStop'
    );
  });

  test('hooks.json contains Stop event', () => {
    // allow-test-rule: source-text-is-the-product — hooks.json IS the (see #770)
    // plugin manifest surface that Claude Code reads at plugin load time.
    const content = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    assert.ok(
      content.hooks && content.hooks.Stop,
      'hooks.json must contain Stop'
    );
  });

  test('hooks.json contains PreCompact event', () => {
    // allow-test-rule: source-text-is-the-product — hooks.json IS the (see #770)
    // plugin manifest surface that Claude Code reads at plugin load time.
    const content = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    assert.ok(
      content.hooks && content.hooks.PreCompact,
      'hooks.json must contain PreCompact'
    );
  });

  test('hooks.json contains FileChanged event', () => {
    // allow-test-rule: source-text-is-the-product — hooks.json IS the (see #770)
    // plugin manifest surface that Claude Code reads at plugin load time.
    const content = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    assert.ok(
      content.hooks && content.hooks.FileChanged,
      'hooks.json must contain FileChanged'
    );
  });
});

// ─── Suite 7: managed-hooks-registry includes gsd-config-reload.js ───────────

describe('enh-770: managed-hooks-registry includes gsd-config-reload.js', () => {
  test('MANAGED_HOOKS array includes gsd-config-reload.js', () => {
    const { MANAGED_HOOKS } = require('../hooks/managed-hooks-registry.cjs');
    assert.ok(
      MANAGED_HOOKS.includes('gsd-config-reload.js'),
      `MANAGED_HOOKS must include gsd-config-reload.js; got: ${JSON.stringify(MANAGED_HOOKS)}`
    );
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-1834-sh-hooks-installed.test.cjs — consolidation epic #1969 (B6 #1975)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-1834-sh-hooks-installed (consolidation epic #1969 B6 #1975)", () => {
  // Consolidation #1969: this block spawns a REAL install and asserts side effects.
  // The host suite sets GSD_TEST_MODE=1 at collection time, which the install child
  // inherits via process.env and which suppresses hook/skill writes. Clear it for
  // this block's duration (standalone had it unset); restore after.
  const { before: __gtmBefore, after: __gtmAfter } = require('node:test');
  let __savedGsdTestMode;
  __gtmBefore(() => { __savedGsdTestMode = process.env.GSD_TEST_MODE; delete process.env.GSD_TEST_MODE; });
  __gtmAfter(() => { if (__savedGsdTestMode === undefined) delete process.env.GSD_TEST_MODE; else process.env.GSD_TEST_MODE = __savedGsdTestMode; });
/**
 * Regression tests for bug #1834
 *
 * The installer must copy all three .sh hook files to the target hooks/
 * directory during installation. In v1.32.0, only .js hooks were deployed
 * because the install loop did not handle non-.js files from hooks/dist/.
 *
 * This test runs the actual installer (not a simulation) and verifies that
 * gsd-session-state.sh, gsd-validate-commit.sh, and gsd-phase-boundary.sh
 * are present and executable in the target hooks directory.
 *
 * Distinct from:
 *   #1656 — .sh files missing from build-hooks.js HOOKS_TO_COPY
 *   #1817 — settings.json registration ran even when .sh files were absent
 */

'use strict';

const { describe, test, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { runNode } = require('./helpers/process-seam.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');

const INSTALL_SCRIPT = path.join(__dirname, '..', 'bin', 'install.js');
const BUILD_SCRIPT = path.join(__dirname, '..', 'scripts', 'build-hooks.js');
const isWindows = process.platform === 'win32';

// #3145: class-norm timeout, not a per-suite value — see helpers/timeouts.cjs.
const { BUILD_TIMEOUT_MS: BUILD_HOOKS_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const SH_HOOKS = [
  'gsd-session-state.sh',
  'gsd-validate-commit.sh',
  'gsd-phase-boundary.sh',
];

// ─── Ensure hooks/dist/ is populated before any install test ────────────────

before(() => {
  throwIfFailed(runNode([BUILD_SCRIPT], { timeoutMs: BUILD_HOOKS_TIMEOUT_MS }), `node ${BUILD_SCRIPT}`);
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dir) {
  // eslint-disable-next-line local/no-raw-rmsync-in-tests -- local cleanup wrapper; try/catch swallows ENOENT so runInstaller teardown never fails the test
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

/**
 * Run the installer targeting a temp directory.
 * Uses CLAUDE_CONFIG_DIR to redirect the global install target.
 * Returns the path to the installed hooks directory.
 */
function runInstaller(configDir) {
  // --no-sdk: this test covers hook deployment only; skip SDK build to avoid
  // flakiness and keep the test fast (SDK install path has dedicated coverage
  // in install-smoke.yml).
  throwIfFailed(
    runNode([INSTALL_SCRIPT, '--claude', '--global', '--yes', '--no-sdk'], {
      timeoutMs: INSTALL_TIMEOUT_MS,
      env: {
        ...process.env,
        CLAUDE_CONFIG_DIR: configDir,
      },
    }),
    `node ${INSTALL_SCRIPT} --claude --global --yes --no-sdk`,
  );
  return path.join(configDir, 'hooks');
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. End-to-end install: .sh hooks are deployed
// ─────────────────────────────────────────────────────────────────────────────

describe('#1834: installer deploys .sh hooks alongside .js hooks', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-install-1834-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('gsd-session-state.sh, gsd-validate-commit.sh, gsd-phase-boundary.sh, and all SH_HOOKS are present after install', () => {
    const hooksDir = runInstaller(tmpDir);

    const sessionStateTarget = path.join(hooksDir, 'gsd-session-state.sh');
    assert.ok(
      fs.existsSync(sessionStateTarget),
      'gsd-session-state.sh must be installed to hooks/ — missing file causes SessionStart hook errors'
    );

    const validateCommitTarget = path.join(hooksDir, 'gsd-validate-commit.sh');
    assert.ok(
      fs.existsSync(validateCommitTarget),
      'gsd-validate-commit.sh must be installed to hooks/ — missing file causes PreToolUse hook errors'
    );

    const phaseBoundaryTarget = path.join(hooksDir, 'gsd-phase-boundary.sh');
    assert.ok(
      fs.existsSync(phaseBoundaryTarget),
      'gsd-phase-boundary.sh must be installed to hooks/ — missing file causes PostToolUse hook errors'
    );

    for (const hook of SH_HOOKS) {
      assert.ok(
        fs.existsSync(path.join(hooksDir, hook)),
        `${hook} must be present in hooks/ after install`
      );
    }
  });

  test('.sh hooks are executable after install', {
    skip: isWindows ? 'Windows does not support POSIX file permissions' : false,
  }, () => {
    const hooksDir = runInstaller(tmpDir);
    for (const hook of SH_HOOKS) {
      const stat = fs.statSync(path.join(hooksDir, hook));
      assert.ok(
        (stat.mode & 0o111) !== 0,
        `${hook} must be executable (chmod +x) after install — missing +x causes hook invocation failures`
      );
    }
  });
});
  });
}

// ─── #4087 / #4098: the Codex hook bundle must ship the helpers it requires ───
//
// CODEX_HOOKS_TO_COPY is a flat, hand-maintained filename allowlist that never
// recursed, and Codex is excluded from installSharedHooksBundle (the path that
// stages hooks/lib/ for full-bundle runtimes). Excluding hooks/lib/ was a
// correct, scoped decision for #3579 — until #3911 (2ea5efc15) gave
// gsd-context-monitor.js a real `require('./lib/hook-exit.js')`. From then on a
// fresh --codex install staged the hook without its helper, and the hook died
// with MODULE_NOT_FOUND at module load — before its own try/catch — on every
// event Codex registers it for. The install still exited 0, so nothing surfaced
// it but the user's own broken session.
//
// These rows drive the REAL installer into a sandboxed config dir and then
// EXECUTE the installed hook. Asserting the files exist is not enough: the
// failure is at load, and a require chain one level deeper than the assertion
// looks identical to success on a file listing.
describe('#4087 regression: Codex install stages the hook helpers its hooks require', () => {
  // These rows spawn a REAL install. The host suite sets GSD_TEST_MODE=1 at
  // collection time, which the child inherits and which gates bin/install.js's
  // whole main() block — the install then writes nothing at all and every
  // assertion below fails on an absent hooks/ dir rather than on the defect.
  // Same clear-and-restore the folded #1834 block uses for the same reason.
  const { before: __gtmBefore, after: __gtmAfter } = require('node:test');
  let __savedGsdTestMode;
  __gtmBefore(() => { __savedGsdTestMode = process.env.GSD_TEST_MODE; delete process.env.GSD_TEST_MODE; });
  __gtmAfter(() => { if (__savedGsdTestMode === undefined) delete process.env.GSD_TEST_MODE; else process.env.GSD_TEST_MODE = __savedGsdTestMode; });

  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempDir('gsd-install-4087-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function installCodex(configDir) {
    // HOME/USERPROFILE must be sandboxed for the CHILD, not just --config-dir.
    // Codex's "skills" kind declares a global `home` override, so it resolves
    // from os.homedir() rather than the configDir — and install/uninstall PRUNE
    // GSD entries there. Without this the #3712 real-home guard refuses the call
    // outright (correctly: it would otherwise write into and prune the
    // developer's real ~/.agents/skills). sandboxHome() from helpers covers
    // IN-PROCESS calls; this install is spawned, so the sandbox goes in the
    // child's env.
    throwIfFailed(
      runNode([INSTALL_SCRIPT, '--codex', '--global', '--yes', '--no-sdk', '--config-dir', configDir], {
        timeoutMs: INSTALL_TIMEOUT_MS,
        env: isolatedEnv({ home: configDir, override: { GSD_HOME: configDir } }),
      }),
      `node ${INSTALL_SCRIPT} --codex --global --config-dir ${configDir}`,
    );
    return path.join(configDir, 'hooks');
  }

  test('#2586: no longer staged, dependency closure empty, staged set equals closure', () => {
    // Was: "the installed context-monitor hook LOADS AND RUNS, not merely
    // exists" — that row's premise (Codex ships this hook) is exactly what
    // #2586 removes: its only documented metrics source is Claude's own
    // statusline hook, which Codex never installs, so every registered Codex
    // event was a guaranteed silent no-op. The #4087 bug class this describe
    // block guards (a staged hook requiring an unshipped hooks/lib/ helper)
    // remains covered live via Windsurf's own guards — see the
    // "#4087 review: Windsurf install..." describe block below, unaffected
    // by this change.
    const hooksDir = installCodex(tmpDir);
    const libDir = path.join(hooksDir, 'lib');

    assert.strictEqual(fs.existsSync(path.join(hooksDir, 'gsd-context-monitor.js')), false,
      'gsd-context-monitor.js must not be staged for Codex post-#2586');
    assert.strictEqual(fs.existsSync(libDir), false,
      'hooks/lib/ must not exist at all — nothing else Codex stages requires a lib/ helper');

    // AC4: this proves the requirement graph derived from the SHIPPED files
    // rather than restating today's helpers, so a Codex-bundled hook that
    // grows a new lib dependency fails here instead of in a user's session.
    //
    // Seed from hook scripts: only the explicit './lib/X' spelling is a lib
    // requirement. A bare './X' from a hook script is a sibling in hooks/
    // (gsd-check-update-worker.js requires './managed-hooks-registry.cjs'),
    // which is NOT under lib/ — conflating the two demands the wrong file.
    const seedRe = /require\(\s*['"]\.\/lib\/([A-Za-z0-9._-]+)['"]\s*\)/g;
    // From inside lib/, a sibling is already local, so './X' IS a lib require.
    const libRe = /require\(\s*['"]\.\/(?:lib\/)?([A-Za-z0-9._-]+)['"]\s*\)/g;

    const required = new Set();
    const scan = (source, re) => {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(source)) !== null) required.add(m[1]);
    };

    for (const entry of fs.readdirSync(hooksDir)) {
      const full = path.join(hooksDir, entry);
      if (!fs.statSync(full).isFile()) continue;
      if (!/\.(js|cjs)$/.test(entry)) continue;
      scan(fs.readFileSync(full, 'utf8'), seedRe);
    }
    // #2586: gsd-context-monitor.js was the only staged Codex hook requiring
    // a ./lib/ helper; it is no longer staged for Codex at all, so the
    // dependency closure is correctly empty. This row still proves the
    // GRAMMAR holds (whatever IS required must be staged) — it is just that
    // "whatever is required" is now the empty set for Codex specifically.
    // The non-trivial case (closure size > 0) is covered live by the
    // "#4087 review: Windsurf install..." describe block below.
    assert.strictEqual(required.size, 0,
      'no staged Codex hook should require a ./lib/ helper post-#2586 — if this becomes non-zero, '
      + 'extend this row (do not just raise the bar back to ">0") so the new dependency stays proven');
    assert.strictEqual(fs.existsSync(libDir), false, 'hooks/lib/ must not exist when nothing requires it');

    // Walk to a fixed point, exactly as the installer must.
    const checked = new Set();
    let next = [...required].find((f) => !checked.has(f));
    while (next !== undefined) {
      checked.add(next);
      const staged = path.join(libDir, next);
      assert.ok(
        fs.existsSync(staged),
        `hooks/lib/${next} is required (directly or transitively) by a staged Codex hook but was `
        + 'not installed. A Codex-bundled hook gained a helper the installer does not stage — the '
        + 'hook will throw MODULE_NOT_FOUND at load on every event (#4087, #4098).',
      );
      scan(fs.readFileSync(staged, 'utf8'), libRe);
      next = [...required].find((f) => !checked.has(f));
    }

    // Was: "fewer staged than available, and graphify absent". That passes while
    // over-staging (an extra git-cmd.js keeps the count below the total and
    // leaves graphify absent), so it did not prove its own title — the #3579
    // boundary is that helpers nothing requires must NOT ship (review of #4087).
    // Now compared as SETS, with the difference asserted in both directions.
    const stagedLibs = fs.existsSync(libDir) ? fs.readdirSync(libDir).sort() : [];
    // #2586: Codex's closure is now legitimately empty (gsd-context-monitor.js,
    // the only staged Codex hook that ever required a helper, is no longer
    // staged) — the deepStrictEqual below is still the real assertion and
    // holds for the empty case too; the non-empty case remains covered live
    // by the "#4087 review: Windsurf install..." describe block below.
    assert.strictEqual(stagedLibs.length, 0, 'no helpers should be staged for Codex post-#2586');

    // Derive the closure independently of the installer.
    const seedRe3 = /require\(\s*['"]\.\/lib\/([A-Za-z0-9._-]+)['"]\s*\)/g;
    const libRe3 = /require\(\s*['"]\.\/(?:lib\/)?([A-Za-z0-9._-]+)['"]\s*\)/g;
    const srcLibDir = path.join(__dirname, '..', 'hooks', 'lib');
    const required3 = new Set();
    const scan3 = (source, re) => {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(source)) !== null) {
        if (/[A-Za-z0-9]/.test(m[1])) required3.add(m[1]);
      }
    };
    const resolveName = (name) => [name, `${name}.js`, `${name}.cjs`]
      .find((c) => fs.existsSync(path.join(srcLibDir, c)));

    for (const entry of fs.readdirSync(hooksDir)) {
      const full = path.join(hooksDir, entry);
      if (!fs.statSync(full).isFile() || !/\.(js|cjs)$/.test(entry)) continue;
      scan3(fs.readFileSync(full, 'utf8'), seedRe3);
    }
    const closure3 = new Set();
    let next3 = [...required3].find((f) => !closure3.has(resolveName(f) || f));
    while (next3 !== undefined) {
      const resolved = resolveName(next3);
      assert.ok(resolved, `hooks/lib/${next3} is required but absent from source — packaging bug`);
      closure3.add(resolved);
      scan3(fs.readFileSync(path.join(srcLibDir, resolved), 'utf8'), libRe3);
      next3 = [...required3].find((f) => !closure3.has(resolveName(f) || f));
    }

    const expected3 = [...closure3].sort();
    assert.deepStrictEqual(
      stagedLibs, expected3,
      'the staged helper set must equal the dependency closure exactly. Extra files violate the '
      + '#3579 boundary (helpers no Codex hook requires must not ship); missing files mean a hook '
      + `throws MODULE_NOT_FOUND at load. staged=${JSON.stringify(stagedLibs)} `
      + `expected=${JSON.stringify(expected3)}`,
    );
    // Non-vacuity: the source dir must hold MORE than the closure, or an
    // over-staging bug would be undetectable by this comparison.
    const available3 = fs.readdirSync(srcLibDir);
    assert.ok(
      available3.length > expected3.length,
      `precondition: source must offer more helpers than the closure needs (available=${available3.length}, closure=${expected3.length})`,
    );
  });

  // The #3579 boundary this fix must preserve: derive what is needed, do not
  // dump the whole helper directory into the reduced bundle.
  // ─── the grammar itself, unit-level (review of #4087) ───
  //
  // The install rows above prove today's three-helper chain. These pin the
  // DISCOVERY GRAMMAR directly, which is what has to hold for the
  // "future dependencies cannot silently regress" claim to mean anything.
  describe('stageTransitiveHookLibs discovery grammar', () => {
    const { stageTransitiveHookLibs } = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
    let dir;

    beforeEach(() => { dir = createTempDir('gsd-stage-libs-'); });
    afterEach(() => { cleanup(dir); });

    function fixture(libFiles) {
      const srcLibDir = path.join(dir, 'src', 'lib');
      const destLibDir = path.join(dir, 'dest', 'lib');
      fs.mkdirSync(srcLibDir, { recursive: true });
      for (const [name, content] of Object.entries(libFiles)) {
        fs.writeFileSync(path.join(srcLibDir, name), content);
      }
      return { srcLibDir, destLibDir };
    }

    test('an EXTENSIONLESS require resolves — valid CommonJS, was failing the install', () => {
      const { srcLibDir, destLibDir } = fixture({ 'helper.js': '// no requires\n' });
      const staged = stageTransitiveHookLibs({
        seedSources: ["require('./lib/helper')"],
        srcLibDir, destLibDir, runtimeLabel: 'Test',
      });
      assert.deepStrictEqual(staged, ['helper.js'],
        "require('./lib/helper') must resolve to helper.js — matching only the extension-bearing "
        + 'spelling resolved "helper" literally and failed the install on a legitimate require');
      assert.ok(fs.existsSync(path.join(destLibDir, 'helper.js')),
        'and it must land under its RESOLVED name, or Node cannot resolve it at the destination');
    });

    test('a NESTED lib require is refused LOUDLY, never silently skipped', () => {
      const { srcLibDir, destLibDir } = fixture({ 'helper.js': '' });
      assert.throws(
        () => stageTransitiveHookLibs({
          seedSources: ["require('./lib/sub/helper.js')"],
          srcLibDir, destLibDir, runtimeLabel: 'Test',
        }),
        /NESTED hooks\/lib path/,
        'hooks/lib/ is flat and the scan cannot express a nested path, so a nested require would '
        + 'stage nothing and ship a hook that dies at load — it must fail the install instead',
      );
    });

    test('prose that merely LOOKS like a require does not become a dependency', () => {
      // hooks/lib/injection-patterns.js's own header documents this mechanism
      // with the literal string require('./lib/...'), which captured `...` and
      // sent the resolver hunting for hooks/lib/... — failing the install on a
      // comment. Measured before the fix.
      const { srcLibDir, destLibDir } = fixture({ 'helper.js': '' });
      const staged = stageTransitiveHookLibs({
        seedSources: ["/* the stager auto-discovers require('./lib/...') in staged scripts */"],
        srcLibDir, destLibDir, runtimeLabel: 'Test',
      });
      assert.deepStrictEqual(staged, [],
        'a capture with no alphanumeric character is prose, not a module name');
    });

    test('a genuinely missing helper still fails loudly (the guard must not be softened)', () => {
      const { srcLibDir, destLibDir } = fixture({ 'other.js': '' });
      assert.throws(
        () => stageTransitiveHookLibs({
          seedSources: ["require('./lib/absent.js')"],
          srcLibDir, destLibDir, runtimeLabel: 'Test',
        }),
        /absent\.js is required by a staged Test hook/,
        'the extension-fallback must not turn a real missing helper into a silent skip',
      );
    });
  });
});

// ─── #3023: pi must not stage its shared-hooks bundle in pi's reserved hooks/ ──
//
// pi (pi.dev) renamed its `hooks/` directory to `extensions/` and now prints a
// deprecation warning on every startup when a `hooks/` directory exists in its
// agent dir. GSD's installer stages the shared hook bundle at
// `<destRootDir>/hooks` for every runtime that does not set
// hostBehaviors.skipSharedHooksInstall — which since #2102 Stage 2 includes pi.
// The bundle must live under a name pi does not reserve.
//
// The expected directory name is asserted as a LITERAL on purpose: importing the
// production constant would make the assertion re-derive the very value under
// test, and it could then never catch that value changing.
describe('#4087 review: Windsurf install stages the hook helpers its hooks require', () => {
  // Same defect class as the Codex rows above, one runtime over. Windsurf sets
  // skipSharedHooksInstall, so it never reaches installSharedHooksBundle, and
  // writeWindsurfHooksJson staged the two Cascade guards without the hooks/lib
  // helpers both require at module load. Measured before the fix against a real
  // `--windsurf --global` install: installer exit 0, hooks/ holding only the two
  // scripts, and each one exiting 1 with "Cannot find module './lib/hook-exit.js'".
  //
  // tests/windsurf-hooks-bridge.test.cjs runs these guards from the SOURCE tree,
  // where hooks/lib/ is a sibling and require() trivially resolves — the same
  // "assert existence, never execute the installed copy" blind spot that let
  // #4087 ship. These rows execute the INSTALLED copy.
  const { before: __gtmBefore, after: __gtmAfter } = require('node:test');
  let __savedGsdTestMode;
  __gtmBefore(() => { __savedGsdTestMode = process.env.GSD_TEST_MODE; delete process.env.GSD_TEST_MODE; });
  __gtmAfter(() => { if (__savedGsdTestMode === undefined) delete process.env.GSD_TEST_MODE; else process.env.GSD_TEST_MODE = __savedGsdTestMode; });

  let tmpDir;
  beforeEach(() => { tmpDir = createTempDir('gsd-install-4087-windsurf-'); });
  afterEach(() => { cleanup(tmpDir); });

  function installWindsurf(configDir) {
    // HOME/USERPROFILE sandboxed for the CHILD, for the same reason as installCodex.
    throwIfFailed(
      runNode([INSTALL_SCRIPT, '--windsurf', '--global', '--yes', '--config-dir', configDir], {
        timeoutMs: INSTALL_TIMEOUT_MS,
        env: isolatedEnv({ home: configDir, override: { GSD_HOME: configDir } }),
      }),
      `node ${INSTALL_SCRIPT} --windsurf --global --config-dir ${configDir}`,
    );
    return path.join(configDir, 'hooks');
  }

  test('both installed Windsurf guards LOAD AND RUN, and their transitive helpers are staged', () => {
    const hooksDir = installWindsurf(tmpDir);

    for (const script of ['gsd-windsurf-pre-write.js', 'gsd-windsurf-pre-command.js']) {
      const hook = path.join(hooksDir, script);
      assert.ok(fs.existsSync(hook), `precondition: ${script} must be staged`);
      const result = runNode([hook], { timeoutMs: INSTALLED_HOOK_EXEC_TIMEOUT_MS, input: '{}', env: { ...process.env } });
      assert.strictEqual(result.outcome, 'exited',
        `${script} must run to completion, not time out or be killed. outcome=${result.outcome}`);
      assert.strictEqual(result.exitCode, 0,
        `the installed ${script} must load and exit 0 — a MODULE_NOT_FOUND at load fires on every `
        + `pre_write_code / pre_run_command event and is invisible to the installer's exit code. stderr: ${result.stderr}`);
      assert.doesNotMatch(String(result.stderr || ''), /MODULE_NOT_FOUND|Cannot find module/,
        `no missing-module error may reach stderr for ${script}`);
    }

    const libDir = path.join(hooksDir, 'lib');
    assert.ok(fs.existsSync(libDir), 'hooks/lib/ must be staged for Windsurf');
    // Direct requires of the two guards, plus what hook-exit.js itself requires
    // (cli-exit.js → exit-code-registry.js). The exact set is also pinned by
    // tests/fixtures/install-tree/windsurf.json via the golden-install-tree test;
    // this row states the reason each file must be present.
    for (const helper of ['hook-exit.js', 'git-probe.js', 'cli-exit.js', 'exit-code-registry.js']) {
      assert.ok(fs.existsSync(path.join(libDir, helper)),
        `${helper} is on the require path of a staged Windsurf guard and must be staged`);
    }
  });
});

describe('#3023 pi shared-hooks bundle avoids the host-reserved hooks/ directory', () => {
  const PI_RESERVED_DIR = 'hooks';
  const PI_BUNDLE_DIR = 'gsd-hooks';

  for (const scope of ['local', 'global']) {
    test(`pi ${scope} install: no host-reserved hooks/ dir, bundle staged under ${PI_BUNDLE_DIR}/, manifested`, (t) => {
      const { manifest, configDir, root } = copyRuntimeFixture({ runtime: 'pi', scope });
      t.after(() => cleanup(root));

      const reserved = path.join(configDir, PI_RESERVED_DIR);
      assert.equal(
        fs.existsSync(reserved),
        false,
        `pi reserves <configDir>/${PI_RESERVED_DIR} as its deprecated extension location; ` +
        `GSD must not create it (found ${reserved})`
      );

      const bundle = path.join(configDir, PI_BUNDLE_DIR);
      assert.equal(
        fs.existsSync(bundle) && fs.statSync(bundle).isDirectory(),
        true,
        `pi's shared hook bundle must be staged at ${bundle}`
      );

      // The adapter's live require target (pi/gsd.cjs parseGsdCommandArgs).
      const gitCmd = path.join(bundle, 'lib', 'git-cmd.js');
      assert.equal(
        fs.existsSync(gitCmd) && fs.statSync(gitCmd).isFile(),
        true,
        `pi adapter requires ${gitCmd}; the hooks/lib helpers must move with the bundle`
      );

      // #2544 CommonJS marker follows the bundle, and is NOT dropped at the
      // shared config root (user-owned territory).
      assert.equal(
        fs.existsSync(path.join(bundle, 'package.json')),
        true,
        'the CommonJS marker must live inside the bundle directory'
      );

      assert.ok(manifest && manifest.files, 'pi install must write a file manifest');
      const keys = Object.keys(manifest.files);

      const stale = keys.filter((k) => k.startsWith(`${PI_RESERVED_DIR}/`));
      assert.deepEqual(
        stale,
        [],
        'no manifest key may reference the host-reserved hooks/ directory'
      );

      const staged = keys.filter((k) => k.startsWith(`${PI_BUNDLE_DIR}/`));
      assert.ok(
        staged.length > 0,
        `manifest must track the staged bundle under ${PI_BUNDLE_DIR}/ so uninstall can remove it`
      );
    });
  }
});

// ─── #3981: blocking PreToolUse guards must not fail open on a host stall ────

describe('bug #3981: blocking-guard timeout budget + migration', () => {
  let targetDir;
  beforeEach(() => { targetDir = createTempDir('gsd-3981-'); });
  afterEach(() => { cleanup(targetDir); });

  // Local to this describe: the #1754 helpers above are scoped to their own
  // describe, so re-require the seam and rebuild the runner here.
  const { applySettingsJsonHooks } = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');
  const { captureConsole } = require('./helpers.cjs');
  function runApplySettingsJsonHooks(dir, presentHooks) {
    fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
    for (const hook of presentHooks) {
      fs.writeFileSync(path.join(dir, 'hooks', hook), '// stub\n');
    }
    const settings = {};
    const localCmd = (hookFile) => `node ${path.join(dir, 'hooks', hookFile)}`;
    const localShellCmd = (hookFile) => `bash ${path.join(dir, 'hooks', hookFile)}`;
    captureConsole(() => {
      applySettingsJsonHooks(settings, {
        runtime: 'claude',
        isGlobal: false,
        targetDir: dir,
        postToolEvent: 'PostToolUse',
        hookEvents: 'claude',
        extendedHookEvents: [],
        hooksSurface: 'settings-json',
        updateCheckCommand: localCmd('gsd-check-update.js'),
        contextMonitorCommand: localCmd('gsd-context-monitor.js'),
        promptGuardCommand: localCmd('gsd-prompt-guard.js'),
        readGuardCommand: localCmd('gsd-read-guard.js'),
        readInjectionScannerCommand: localCmd('gsd-read-injection-scanner.js'),
        configReloadCommand: null,
        hookOpts: { portableHooks: false, runtime: 'claude' },
        localCmd,
        localShellCmd,
      });
    });
    return { settings };
  }

  const BLOCKING_GUARDS = [
    'gsd-prompt-guard.js',
    'gsd-workflow-guard.js',
    'gsd-worktree-path-guard.js',
    'gsd-agent-isolation-guard.js',
    'gsd-write-guard.js',
    'gsd-secret-read-guard.js',
    'gsd-validate-commit.sh',
  ];

  test('blocking PreToolUse guards register with a host-stall-proof timeout (#3981)', () => {
    const { settings } = runApplySettingsJsonHooks(targetDir, ['gsd-prompt-guard.js']);
    const entry = (settings.hooks.PreToolUse || []).find((e) =>
      (e.hooks || []).some((h) => h.command && h.command.includes('gsd-prompt-guard.js')));
    assert.ok(entry, 'prompt guard should be registered on a fresh install');
    const h = entry.hooks.find((x) => x.command.includes('gsd-prompt-guard.js'));
    assert.equal(h.timeout, 120,
      `Claude Code treats a timed-out hook as non-blocking, so a 5 s budget silently disables the gate under host stalls; expected 120, got ${h.timeout}`);
  });

  test('managed timeout:5 blocking-guard entries are migrated to 120 (#3981)', () => {
    // Same shape as the context-monitor backfill: raising the source constant
    // alone never reaches an existing settings.json, because registration
    // skips entries whose command is already referenced.
    fs.mkdirSync(path.join(targetDir, 'hooks'), { recursive: true });
    for (const guard of BLOCKING_GUARDS) {
      // The install stages the scripts first; a call with no file stays as written (#7539).
      fs.writeFileSync(path.join(targetDir, 'hooks', guard), '// stub\n');
      const settings = {
        hooks: {
          PreToolUse: [{
            matcher: 'Write|Edit',
            hooks: [{ type: 'command', command: `node ${path.join(targetDir, 'hooks', guard)}`, timeout: FIXTURE_HOOK_TIMEOUT_SECONDS }],
          }],
        },
      };
      const localCmd = (hookFile) => `node ${path.join(targetDir, 'hooks', hookFile)}`;
      captureConsole(() => {
        applySettingsJsonHooks(settings, {
          runtime: 'claude',
          isGlobal: false,
          targetDir,
          postToolEvent: 'PostToolUse',
          hookEvents: 'claude',
          extendedHookEvents: [],
          hooksSurface: 'settings-json',
          updateCheckCommand: null,
          contextMonitorCommand: null,
          promptGuardCommand: null,
          readGuardCommand: null,
          readInjectionScannerCommand: null,
          configReloadCommand: null,
          hookOpts: { portableHooks: false, runtime: 'claude' },
          localCmd,
          localShellCmd: localCmd,
        });
      });
      const h = settings.hooks.PreToolUse[0].hooks[0];
      assert.equal(h.timeout, 120,
        `existing managed ${guard} entry at timeout:5 must be migrated to 120, got ${h.timeout}`);
    }
  });

  test('non-managed timeout:5 entries are left alone (#3981)', () => {
    const mine = { type: 'command', command: 'node /usr/local/bin/my-own-hook.js', timeout: FIXTURE_HOOK_TIMEOUT_SECONDS };
    const settings = { hooks: { PreToolUse: [{ matcher: 'Write', hooks: [mine] }] } };
    const localCmd = (hookFile) => `node ${path.join(targetDir, 'hooks', hookFile)}`;
    captureConsole(() => {
      applySettingsJsonHooks(settings, {
        runtime: 'claude', isGlobal: false, targetDir,
        postToolEvent: 'PostToolUse', hookEvents: 'claude', extendedHookEvents: [],
        hooksSurface: 'settings-json', updateCheckCommand: null, contextMonitorCommand: null,
        promptGuardCommand: null, readGuardCommand: null, readInjectionScannerCommand: null,
        configReloadCommand: null, hookOpts: { portableHooks: false, runtime: 'claude' },
        localCmd, localShellCmd: localCmd,
      });
    });
    assert.equal(mine.timeout, 5, 'the migration must only touch entries referencing managed GSD guards');
  });

  test('advisory hook budgets are unchanged (#3981)', () => {
    const { settings } = runApplySettingsJsonHooks(targetDir, ['gsd-read-guard.js', 'gsd-context-monitor.js']);
    const events = Object.values(settings.hooks).flat();
    const findTimeout = (basename) => {
      for (const entry of events) {
        if (!Array.isArray(entry.hooks)) continue;
        for (const h of entry.hooks) {
          if (h.command && h.command.includes(basename)) return h.timeout;
        }
      }
      return undefined;
    };
    assert.equal(findTimeout('gsd-read-guard.js'), 5, 'advisory read guard keeps its 5 s budget');
    assert.equal(findTimeout('gsd-context-monitor.js'), 10, 'context monitor keeps its 10 s budget');
  });
});

// ─── #5503: a core install stages the agents its skills spawn ────────────────

describe('#5503 core profile stages the agents its skills spawn', () => {
  // Agents the issue names, spawned by name from the core skills' workflows.
  const REQUIRED_CORE_AGENTS = [
    'gsd-roadmapper', 'gsd-planner', 'gsd-plan-checker', 'gsd-phase-researcher', 'gsd-executor', 'gsd-verifier',
  ];
  const expected = [...CORE_SPAWNED_AGENTS].sort();
  const AGENTS_SRC_DIR = path.join(__dirname, '..', 'agents');

  const allAgentStems = () => fs.readdirSync(AGENTS_SRC_DIR)
    .filter((f) => f.startsWith('gsd-') && f.endsWith('.md') && !f.endsWith('.compact.md'))
    .map((f) => f.slice(0, -3));

  const installedAgentStems = (configDir) => {
    const dir = path.join(configDir, 'agents');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.startsWith('gsd-') && f.endsWith('.md'))
      .map((f) => f.slice(0, -3))
      .sort();
  };

  test('precondition: the real manifest says the core skills spawn the six named agents', () => {
    for (const agent of REQUIRED_CORE_AGENTS) {
      assert.ok(expected.includes(agent), `${agent} must be referenced by a core skill, got ${JSON.stringify(expected)}`);
    }
  });

  for (const [label, extraArgs] of [['--profile=core', ['--profile=core']], ['--minimal', ['--minimal']]]) {
    test(`${label} stages the agents the core skills spawn`, () => {
      const { manifest: installManifest, configDir, root } = runMinimalInstall({ runtime: 'claude', scope: 'global', extraArgs });
      try {
        const installed = installedAgentStems(configDir);
        for (const agent of REQUIRED_CORE_AGENTS) {
          assert.ok(installed.includes(agent), `${label}: ${agent} must be installed, got ${JSON.stringify(installed)}`);
        }
        assert.deepStrictEqual(installed, expected, `${label}: installed agents must be exactly the agents the core skills reference`);
        // Independence: closing over the real manifest must not widen the skill set.
        assert.deepStrictEqual([...manifestSkillSet(installManifest)].sort(), [...PROFILES.core].sort(),
          `${label}: the core skill set must stay exactly the eight core skills`);
      } finally {
        cleanup(root);
      }
    });

    test(`${label} stages only the agents its skills reference, not the full roster`, () => {
      const { configDir, root } = runMinimalInstall({ runtime: 'claude', scope: 'global', extraArgs });
      try {
        const installed = new Set(installedAgentStems(configDir));
        const notReferenced = allAgentStems().filter((a) => !expected.includes(a));
        for (const agent of notReferenced) {
          assert.ok(!installed.has(agent), `${label}: ${agent} is not spawned by a core skill and must not be staged`);
        }
      } finally {
        cleanup(root);
      }
    });
  }

  test('a full -> core downgrade prunes the non-core agents and keeps the core ones', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5503-downgrade-'));
    try {
      const full = runMinimalInstall({ runtime: 'claude', scope: 'global', extraArgs: ['--profile=full'], root });
      const fullAgents = installedAgentStems(full.configDir);
      assert.ok(fullAgents.length > expected.length, 'precondition: a full install stages more agents than core');
      const core = runMinimalInstall({ runtime: 'claude', scope: 'global', extraArgs: ['--profile=core'], root });
      assert.deepStrictEqual(installedAgentStems(core.configDir), expected, 'the downgrade must leave exactly the core agent set');
    } finally {
      cleanup(root);
    }
  });

  test('codex core agent source matches the profile, not the whole roster', () => {
    const { configDir, root } = runMinimalInstall({ runtime: 'codex', scope: 'global', extraArgs: ['--profile=core'] });
    try {
      assert.ok(fs.existsSync(path.join(configDir, 'config.toml')), 'codex install must write config.toml');
      // Codex agent roles are the per-agent agents/gsd-*.toml files.
      const agentsToml = path.join(configDir, 'agents');
      const registered = (fs.existsSync(agentsToml) ? fs.readdirSync(agentsToml) : [])
        .filter((f) => f.startsWith('gsd-') && f.endsWith('.toml'))
        .map((f) => f.slice(0, -5))
        .sort();
      for (const agent of REQUIRED_CORE_AGENTS) {
        assert.ok(registered.includes(agent), `codex core: ${agent} must have a role file, got ${JSON.stringify(registered)}`);
      }
      assert.deepStrictEqual(registered, expected, 'codex core installs exactly the agent roles the core skills reference');
    } finally {
      cleanup(root);
    }
  });

  test('resolveProfile derives agents from agentManifest without widening the skill set', () => {
    const resolved = resolveProfile({ modes: ['core'], manifest: new Map(), agentManifest: REAL_SKILLS_MANIFEST });
    assert.deepStrictEqual([...resolved.skills].sort(), [...PROFILES.core].sort());
    // resolveProfile reports every gsd-* token the core workflows mention; staging keeps only real agent files.
    assert.deepStrictEqual([...resolved.agents].filter((a) => ALL_AGENT_STEMS.includes(a)).sort(), expected);
    for (const agent of expected) assert.ok(resolved.agents.has(agent), `${agent} must be derived from agentManifest`);
  });

  test('resolveProfile without agentManifest derives agents from the closure manifest exactly as before', () => {
    assert.equal(resolveProfile({ modes: ['core'], manifest: new Map() }).agents.size, 0, 'the empty-manifest default is unchanged');
    assert.ok(resolveProfile({ modes: ['standard'], manifest: REAL_SKILLS_MANIFEST }).agents.size > 0,
      'a tiered profile still derives agents from its own closure');
  });
});

// ─── #5954: the manifest an install leaves describes the final bytes it wrote ──
// The first writeManifest hashes gsd-core/** before the Codex `@~/.claude/gsd-core/` include rewrite
// (and, for Copilot/Antigravity/Kimi, the include retarget) changes those files. Only the Codex
// agent-roles branch re-hashed afterwards, so any other install left a stale manifest and the next
// reinstall reported every rewritten file as a local patch.
describe('#5954: a reinstall with no edits reports no local patches', () => {
  const crypto = require('node:crypto');
  const { writeActiveProfile } = require('../gsd-core/bin/lib/install-profiles.cjs');
  const { writeSurface } = require('../gsd-core/bin/lib/surface.cjs');

  function installInto(runtime, configDir, extraArgs = []) {
    const r = runNode([INSTALL_SCRIPT, `--${runtime}`, '--global', '--config-dir', configDir, ...extraArgs], { env: installerEnv(), timeoutMs: INSTALL_TIMEOUT_MS });
    assert.equal(r.exitCode, 0, `${runtime} install failed: ${r.stderr}${r.stdout}`);
    return r.stdout + r.stderr;
  }

  /** Manifest entries whose file exists on disk but whose hash is not the file's current hash. */
  function staleEntries(configDir) {
    const manifest = JSON.parse(fs.readFileSync(path.join(configDir, MANIFEST_NAME), 'utf8'));
    return Object.entries(manifest.files || {}).filter(([rel, hash]) => {
      const file = path.join(configDir, rel);
      return fs.existsSync(file) && crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== hash;
    }).map(([rel]) => rel);
  }

  function agentFreeSurface(configDir) {
    const skills = [...REAL_SKILLS_MANIFEST.keys()].filter((k) => !k.startsWith('_calls_agents_'));
    const keep = skills.filter((s) => !(REAL_SKILLS_MANIFEST.get(`_calls_agents_${s}`) || []).length).slice(0, 1);
    writeActiveProfile(configDir, 'core');
    writeSurface(configDir, { baseProfile: 'core', disabledClusters: [], explicitAdds: keep, explicitRemoves: skills.filter((s) => !keep.includes(s)) });
  }

  for (const scenario of [
    { runtime: 'codex', label: 'codex, agentless surface (no agent roles registered)', prepare: agentFreeSurface, expectSkipLine: true },
    { runtime: 'codex', label: 'codex, default profile', prepare: () => {}, expectSkipLine: false },
    { runtime: 'codex', label: 'codex --minimal', prepare: () => {}, expectSkipLine: false, extraArgs: ['--minimal'] },
    { runtime: 'kimi', label: 'kimi (include retarget)', prepare: () => {}, expectSkipLine: false },
    { runtime: 'copilot', label: 'copilot (include retarget)', prepare: () => {}, expectSkipLine: false },
    { runtime: 'antigravity', label: 'antigravity (include retarget)', prepare: () => {}, expectSkipLine: false },
    { runtime: 'claude', label: 'claude global (no rewrite: unchanged)', prepare: () => {}, expectSkipLine: false },
  ]) {
    test(`${scenario.label}: the manifest matches the disk and reinstalls write no gsd-local-patches/`, () => {
      const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5954-'));
      try {
        const extra = scenario.extraArgs || [];
        installInto(scenario.runtime, configDir, extra);
        scenario.prepare(configDir);
        installInto(scenario.runtime, configDir, extra);
        const third = installInto(scenario.runtime, configDir, extra);
        if (scenario.expectSkipLine) assert.match(third, /Skipping Codex agent config generation/, 'the profile registers no agent roles');
        assert.deepEqual(staleEntries(configDir), [], 'every manifest hash equals the on-disk hash of that file');
        assert.doesNotMatch(third, /Local patches detected|locally modified/, 'no phantom local patches');
        assert.equal(fs.existsSync(path.join(configDir, 'gsd-local-patches')), false, 'no gsd-local-patches/ backup');
      } finally {
        cleanup(configDir);
      }
    });
  }

  for (const runtime of ['codex', 'kimi', 'copilot']) {
    test(`${runtime}: an edited file the include rewrite changed keeps its gsd-pristine/ baseline`, () => {
      const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5954-pristine-'));
      try {
        installInto(runtime, configDir);
        installInto(runtime, configDir);
        const edited = 'gsd-core/workflows/add-backlog.md';
        fs.appendFileSync(path.join(configDir, edited), '\nlocal edit by the user\n');
        const out = installInto(runtime, configDir);
        assert.match(out, /gsd-pristine\/.{0,12}\(1 file\(s\)\) via hash-validated new-release source/, 'the baseline is regenerated and hash-validated');
        assert.ok(fs.existsSync(path.join(configDir, 'gsd-pristine', edited)), 'the baseline file exists');
      } finally {
        cleanup(configDir);
      }
    });
  }

  test('a real user edit to an installed GSD file is still detected and backed up', () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5954-edit-'));
    try {
      installInto('codex', configDir);
      agentFreeSurface(configDir);
      installInto('codex', configDir);
      const manifest = JSON.parse(fs.readFileSync(path.join(configDir, MANIFEST_NAME), 'utf8'));
      const edited = Object.keys(manifest.files).find((rel) => rel.startsWith('gsd-core/workflows/') && rel.endsWith('.md'));
      assert.ok(edited, 'the install carries a workflow file to edit');
      fs.appendFileSync(path.join(configDir, edited), '\nlocal edit by the user\n');
      const out = installInto('codex', configDir);
      assert.match(out, /Local patches detected|locally modified/, 'the edit is reported');
      assert.ok(fs.existsSync(path.join(configDir, 'gsd-local-patches')), 'and backed up');
      const backedUp = JSON.parse(fs.readFileSync(path.join(configDir, 'gsd-local-patches', 'backup-meta.json'), 'utf8'));
      assert.deepEqual(backedUp.files, [edited], 'only the edited file, not the rewritten include files');
    } finally {
      cleanup(configDir);
    }
  });
});
