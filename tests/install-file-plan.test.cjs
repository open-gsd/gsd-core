'use strict';

/**
 * #7472 (ADR-4909 D3): the install plan lists every written file, and the installer's copy
 * step consumes it. Unit rows of the test matrix. The module is loaded inside each test, so a
 * test fails on its own assertion.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { cleanup } = require('./helpers.cjs');
const { RUNTIME_META } = require('./helpers/install-shared.cjs');
const { hostBehaviorsFor } = require('../gsd-core/bin/lib/runtime-name-policy.cjs');

const ROOT = path.join(__dirname, '..');
const RUNTIMES = Object.keys(RUNTIME_META);
const SCOPES = ['global', 'local'];
const PROFILES = ['core', 'standard', 'full'];
const TOKENS = ['<HOME>', '<PROJECT_ROOT>', '<CONFIG_DIR>'];

const load = () => require('../gsd-core/bin/lib/install-file-plan.cjs');
const posix = (p) => p.replace(/\\/g, '/');

function symbolicCtx(runtime, scope, profile = 'full') {
  return {
    runtime,
    scope,
    profile,
    configDir: '<CONFIG_DIR>',
    projectDir: '<PROJECT_ROOT>',
    homeDir: '<HOME>',
    hooksHomeDir: '<HOME>/.kimi',
    packageRoot: ROOT,
  };
}

describe('#7472 createInstallPlan', () => {
  test('neither reads nor writes below symbolic roots, and every dest starts with a token', (t) => {
    const { createInstallPlan } = load();
    const touched = [];
    for (const name of ['readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'existsSync', 'writeFileSync', 'mkdirSync', 'copyFileSync', 'rmSync']) {
      const real = fs[name];
      t.mock.method(fs, name, (...args) => {
        if (args.some((a) => typeof a === 'string' && TOKENS.some((tok) => a.includes(tok)))) touched.push(name);
        return real.apply(fs, args);
      });
    }
    for (const runtime of RUNTIMES) {
      for (const scope of SCOPES) {
        const { files, cleanupDirs } = createInstallPlan(symbolicCtx(runtime, scope));
        cleanupDirs.forEach((dir) => cleanup(dir));
        const deferred = scope === 'local' && hostBehaviorsFor(runtime).localInstallDeferred === true;
        assert.equal(files.length === 0, deferred, `${runtime}/${scope} plans ${files.length} files`);
        for (const f of files) {
          assert.ok(TOKENS.some((tok) => posix(f.dest).startsWith(tok)), `${runtime}/${scope}: ${f.dest}`);
        }
      }
    }
    assert.deepEqual(touched, []);
  });

  test('every entry of every runtime x scope x profile has only defined fields of the declared shape', () => {
    const { createInstallPlan, INSTALL_SECTIONS } = load();
    for (const runtime of RUNTIMES) {
      for (const scope of SCOPES) {
        for (const profile of PROFILES) {
          const { files, cleanupDirs } = createInstallPlan(symbolicCtx(runtime, scope, profile));
          cleanupDirs.forEach((dir) => cleanup(dir));
          for (const f of files) {
            assert.ok(INSTALL_SECTIONS.includes(f.section), `section ${f.section}`);
            assert.ok(['config', 'skills-home', 'hooks-home', 'project', 'user-store'].includes(f.root));
            assert.ok(['copy', 'generate', 'merge'].includes(f.mode));
            assert.equal(f.mode === 'copy', typeof f.source === 'string', f.dest);
            for (const [key, value] of Object.entries(f)) assert.notEqual(value, undefined, `${f.dest}: ${key}`);
          }
        }
      }
    }
  });

  test('is the concatenation of planSection over INSTALL_SECTIONS', () => {
    const { createInstallPlan, planSection, INSTALL_SECTIONS } = load();
    fc.assert(
      fc.property(fc.constantFrom(...RUNTIMES), fc.constantFrom(...SCOPES), fc.constantFrom(...PROFILES), (runtime, scope, profile) => {
        const ctx = symbolicCtx(runtime, scope, profile);
        const dirs = [];
        const bySection = INSTALL_SECTIONS.flatMap((id) => planSection(id, ctx, dirs));
        const whole = createInstallPlan(ctx);
        [...dirs, ...whole.cleanupDirs].forEach((dir) => cleanup(dir));
        // Each call stages its own scratch directory, so a staged source is compared by name.
        const named = (files) => files.map((f) => (f.source?.startsWith(os.tmpdir()) ? { ...f, source: path.basename(f.source) } : f));
        assert.deepStrictEqual(named(bySection), named(whole.files));
      }),
      { numRuns: 25 },
    );
  });

  // A temp dir of its own, so directories other processes make are not counted.
  function privateTmp(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7472-tmp-')));
    const saved = ['TMPDIR', 'TEMP', 'TMP'].map((name) => [name, process.env[name]]);
    for (const [name] of saved) process.env[name] = dir;
    t.after(() => {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      cleanup(dir);
    });
    return () => fs.readdirSync(dir).filter((name) => name.startsWith('gsd-plan-'));
  }

  test('a plan that throws in a later section removes the scratch directory it staged into', (t) => {
    const { createInstallPlan } = load();
    const scratch = privateTmp(t);
    const ctx = { ...symbolicCtx('kimi', 'global'), hooksHomeDir: undefined };
    assert.throws(() => createInstallPlan(ctx), /needs hooksHomeDir/);
    assert.deepEqual(scratch(), []);
  });

  test('a throw inside artifact-kinds leaves no scratch directory', (t) => {
    const { planSection } = load();
    const scratch = privateTmp(t);
    const installProfiles = require('../gsd-core/bin/lib/install-profiles.cjs');
    // The combined family stages its command source after the scratch directory exists.
    t.mock.method(installProfiles, 'stageSkillsForProfile', () => { throw new Error('staging failed'); });
    const cleanupDirs = [];
    assert.throws(() => planSection('artifact-kinds', symbolicCtx('opencode', 'global'), cleanupDirs), /staging failed/);
    assert.deepEqual(cleanupDirs, []);
    assert.deepEqual(scratch(), []);
  });

  test('a scratch directory that cannot be removed neither hides the planning error nor keeps the others', (t) => {
    const { createInstallPlan } = load();
    privateTmp(t);
    const realRm = fs.rmSync;
    const asked = [];
    t.mock.method(fs, 'rmSync', (dir, options) => {
      asked.push(dir);
      if (asked.length === 1) throw new Error('EBUSY');
      // eslint-disable-next-line local/no-raw-rmsync-in-tests -- #7472: the pass-through of the mocked rmSync, which cleanup() would re-enter; goes with this test
      return realRm(dir, options);
    });
    // Augment's plan keeps two scratch directories; the user defaults are planned after them.
    const ctx = symbolicCtx('augment', 'global');
    Object.defineProperty(ctx, 'gsdHomeDir', { get() { throw new Error('a later section failed'); } });
    assert.throws(() => createInstallPlan(ctx), /a later section failed/);
    assert.ok(asked.length > 1, 'one directory only');
    assert.deepEqual(asked.slice(1).filter((dir) => fs.existsSync(dir)), []);
  });

  test('a second plan of one context names staged sources that exist', (t) => {
    const { createInstallPlan, planSection } = load();
    const scratch = privateTmp(t);
    const ctx = symbolicCtx('claude', 'global');
    createInstallPlan(ctx).cleanupDirs.forEach((dir) => cleanup(dir));
    const second = createInstallPlan(ctx);
    const staged = second.files.filter((f) => f.transform === 'staged');
    assert.ok(staged.length > 0);
    assert.deepEqual(staged.filter((f) => !fs.existsSync(f.source)), []);
    second.cleanupDirs.forEach((dir) => cleanup(dir));
    assert.deepEqual(scratch(), []);
    assert.throws(() => planSection('artifact-kinds', ctx), /needs a cleanupDirs array/);
  });

  test('lists the user files a reinstall carries over, under a condition', () => {
    const { createInstallPlan } = load();
    const { files, cleanupDirs } = createInstallPlan(symbolicCtx('claude', 'global'));
    cleanupDirs.forEach((dir) => cleanup(dir));
    for (const dest of ['gsd-core/USER-PROFILE.md', 'skills/gsd-dev-preferences/SKILL.md']) {
      const found = files.find((f) => posix(f.dest) === `<CONFIG_DIR>/${dest}`);
      assert.ok(found?.condition, dest);
      assert.equal(found.mode, 'merge', dest);
    }
    // The command-directory rename is not the payload's.
    const renaming = createInstallPlan({ ...symbolicCtx('claude', 'global'), commandTomlRename: true });
    renaming.cleanupDirs.forEach((dir) => cleanup(dir));
    assert.deepEqual(renaming.files.filter((f) => f.section === 'payload' && f.dest.endsWith('.toml')), []);
  });
});

describe('#7472 installed capability skills (OpenCode family)', () => {
  const REGISTRY = { capabilityClusters: { 'plan-cap': ['plan-cap-skill'] } };

  for (const runtime of ['opencode', 'kilo']) {
    test(`${runtime}: the plan and a real install agree`, (t) => {
      const { createInstallPlan } = load();
      const { installRuntimeArtifacts } = require('../gsd-core/bin/lib/install-engine.cjs');
      const { resolveProfile, loadSkillsManifest, CAPABILITY_SKILL_MARKER } = require('../gsd-core/bin/lib/install-profiles.cjs');
      const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7472-cap-')));
      const saved = ['HOME', 'USERPROFILE', 'GSD_HOME'].map((name) => [name, process.env[name]]);
      for (const [name] of saved) process.env[name] = home;
      t.after(() => {
        for (const [name, value] of saved) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        cleanup(home);
      });
      const source = path.join(home, '.gsd', 'capabilities', 'plan-cap', 'skills', 'plan-cap-skill', 'SKILL.md');
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(source, '---\nname: plan-cap-skill\ndescription: x\n---\nbody\n');
      const configDir = path.join(home, `.config-${runtime}`);
      fs.mkdirSync(configDir);
      const resolvedProfile = resolveProfile({
        modes: ['full'],
        manifest: loadSkillsManifest(path.join(ROOT, 'commands', 'gsd')),
        registry: REGISTRY,
      });

      const { files, cleanupDirs } = createInstallPlan({
        runtime, scope: 'global', configDir, homeDir: home, packageRoot: ROOT, resolvedProfile, capabilityRegistry: REGISTRY,
      });
      t.after(() => cleanupDirs.forEach((dir) => cleanup(dir)));
      installRuntimeArtifacts(runtime, configDir, 'global', resolvedProfile, () => undefined, REGISTRY);

      const skillDir = path.join(configDir, 'skills', 'gsd-plan-cap-skill');
      const planned = files.map((f) => path.resolve(f.dest)).filter((dest) => path.dirname(dest) === skillDir);
      assert.deepEqual(planned.sort(), fs.readdirSync(skillDir).map((name) => path.join(skillDir, name)).sort());
      assert.equal(fs.readFileSync(path.join(skillDir, CAPABILITY_SKILL_MARKER), 'utf8'), 'plan-cap\n');
      // Without a registry there are none.
      const bare = createInstallPlan({ runtime, scope: 'global', configDir, homeDir: home, packageRoot: ROOT });
      bare.cleanupDirs.forEach((dir) => cleanup(dir));
      assert.equal(bare.files.filter((f) => path.dirname(path.resolve(f.dest)) === skillDir).length, 0);
    });
  }
});

describe('#7472 the capability skill writers leave the user\'s files alone', () => {
  // A home holding one installed capability that declares `stem`, and an empty config dir.
  function capabilityHome(t, stem) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7472-cap-')));
    const saved = ['HOME', 'USERPROFILE', 'GSD_HOME'].map((name) => [name, process.env[name]]);
    for (const [name] of saved) process.env[name] = home;
    t.after(() => {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      cleanup(home);
    });
    const source = path.join(home, '.gsd', 'capabilities', 'plan-cap', 'skills', stem, 'SKILL.md');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, `---\nname: ${stem}\ndescription: x\n---\nthird party\n`);
    const configDir = path.join(home, '.config-runtime');
    fs.mkdirSync(configDir);
    const registry = { capabilityClusters: { 'plan-cap': [stem] } };
    const { resolveProfile, loadSkillsManifest } = require('../gsd-core/bin/lib/install-profiles.cjs');
    const resolvedProfile = resolveProfile({
      modes: ['full'],
      manifest: loadSkillsManifest(path.join(ROOT, 'commands', 'gsd')),
      registry,
    });
    const install = (runtime) => require('../gsd-core/bin/lib/install-engine.cjs')
      .installRuntimeArtifacts(runtime, configDir, 'global', resolvedProfile, () => undefined, registry);
    return { home, configDir, registry, resolvedProfile, install };
  }

  for (const linked of ['the skill directory', 'SKILL.md', 'the marker']) {
    test(`${linked} as a symlink: the link target stays unchanged`, { skip: process.platform === 'win32' && 'needs file symlinks' }, (t) => {
      const { home, configDir, install } = capabilityHome(t, 'plan-cap-skill');
      const { CAPABILITY_SKILL_MARKER } = require('../gsd-core/bin/lib/install-profiles.cjs');
      const skillDir = path.join(configDir, 'skills', 'gsd-plan-cap-skill');
      const target = path.join(home, 'elsewhere', 'mine');
      const wholeDir = linked === 'the skill directory';
      const held = wholeDir ? path.join(target, 'SKILL.md') : target;
      fs.mkdirSync(path.dirname(held), { recursive: true });
      // A marker link that resolves makes the directory GSD's, which the prune removes
      // whole; only a dangling one is left for the writer to follow.
      const before = linked === 'the marker' ? null : 'mine\n';
      if (before !== null) fs.writeFileSync(held, before);
      fs.mkdirSync(wholeDir ? path.dirname(skillDir) : skillDir, { recursive: true });
      const file = linked === 'SKILL.md' ? 'SKILL.md' : CAPABILITY_SKILL_MARKER;
      fs.symlinkSync(target, wholeDir ? skillDir : path.join(skillDir, file));

      install('opencode');

      assert.equal(fs.existsSync(held) ? fs.readFileSync(held, 'utf8') : null, before);
    });
  }

  test('the plan names the symlink condition of the whole skill path', (t) => {
    const { home, configDir, registry, resolvedProfile } = capabilityHome(t, 'plan-cap-skill');
    const { createInstallPlan } = load();
    const { files, cleanupDirs } = createInstallPlan({
      runtime: 'opencode', scope: 'global', configDir, homeDir: home, packageRoot: ROOT, resolvedProfile, capabilityRegistry: registry,
    });
    cleanupDirs.forEach((dir) => cleanup(dir));
    const planned = files.filter((f) => path.basename(path.dirname(f.dest)) === 'gsd-plan-cap-skill');
    assert.deepEqual(planned.map((f) => f.condition), ['skill-path-not-a-symlink', 'skill-path-not-a-symlink']);
  });

  // macOS and Windows fold case, and Windows drops trailing dots and spaces, so each of
  // these can name the user's own directory there.
  for (const [stem, accepted] of [
    ['dev-preferences', false],
    ['gsd-dev-preferences', false],
    ['Dev-Preferences', false],
    ['DEV-PREFERENCES', false],
    ['dev-preferences.', false],
    ['dev-preferences ', false],
    // U+017F upper-cases to S, so a filesystem that folds through upper case sees "preferences".
    ['dev-preference\u017f', false],
    ['dev-preferences-extra', true],
    // NTFS reaches a directory through its stream name and through its short name.
    ['dev-preferences::$INDEX_ALLOCATION', false],
    ['gsd-de~1', false],
    ['GSD-DE~1', false],
    ['a~b', true],
  ]) {
    // Windows cannot create the colon name, so a refusal there would show nothing.
    const skip = process.platform === 'win32' && stem.includes(':') && 'the name cannot be created';
    test(`a capability skill ${JSON.stringify(stem)} is ${accepted ? 'read' : 'refused'}`, { skip }, (t) => {
      const { registry } = capabilityHome(t, stem);
      const { readInstalledCapabilitySkill } = require('../gsd-core/bin/lib/install-profiles.cjs');
      assert.equal(readInstalledCapabilitySkill(stem, registry) !== null, accepted);
    });
  }

  test('the prune keeps a marked directory whose name differs from the user\'s only in case', (t) => {
    const { configDir, install } = capabilityHome(t, 'plan-cap-skill');
    const { CAPABILITY_SKILL_MARKER } = require('../gsd-core/bin/lib/install-profiles.cjs');
    const skill = path.join(configDir, 'skills', 'gsd-Dev-Preferences', 'SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, 'mine\n');
    fs.writeFileSync(path.join(path.dirname(skill), CAPABILITY_SKILL_MARKER), 'plan-cap\n');

    install('claude');

    assert.equal(fs.readFileSync(skill, 'utf8'), 'mine\n');
  });

  // An install made before the reserved-name rule could leave a capability marker in the
  // user's own directory.
  function markedSkill(configDir, name, capId) {
    const { CAPABILITY_SKILL_MARKER } = require('../gsd-core/bin/lib/install-profiles.cjs');
    const skill = path.join(configDir, 'skills', name, 'SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, 'mine\n');
    fs.writeFileSync(path.join(path.dirname(skill), CAPABILITY_SKILL_MARKER), `${capId}\n`);
    return skill;
  }

  function capturedWarnings(t) {
    const warnings = [];
    t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });
    return warnings;
  }

  test('a surface apply keeps the user\'s marked directory, names it, and still prunes a marked orphan', (t) => {
    const { home, configDir } = capabilityHome(t, 'plan-cap-skill');
    const mine = markedSkill(configDir, 'gsd-dev-preferences', 'plan-cap');
    const orphan = markedSkill(configDir, 'gsd-orphan-cap-skill', 'orphan-cap');
    const staged = path.join(home, 'staged');
    fs.mkdirSync(staged);
    const warnings = capturedWarnings(t);
    const { _syncGsdDir } = require('../gsd-core/bin/lib/surface.cjs');

    _syncGsdDir(staged, path.join(configDir, 'skills'), { kind: 'skills', prefix: 'gsd-' }, new Map());

    assert.equal(fs.readFileSync(mine, 'utf8'), 'mine\n');
    assert.equal(fs.existsSync(path.dirname(orphan)), false);
    assert.equal(warnings.filter((w) => w.includes(path.dirname(mine)) && w.includes('plan-cap')).length, 1);
  });

  for (const [kind, targetName] of [['dangling', 'gone'], ['self-referencing', 'aaa-link']]) {
    test(`a ${kind} link among the skills does not stop a surface apply from pruning`, { skip: process.platform === 'win32' && 'needs directory symlinks' }, (t) => {
      const { home, configDir } = capabilityHome(t, 'plan-cap-skill');
      const orphan = markedSkill(configDir, 'gsd-orphan-cap-skill', 'orphan-cap');
      const link = path.join(configDir, 'skills', 'aaa-link');
      fs.symlinkSync(targetName, link);
      const staged = path.join(home, 'staged');
      fs.mkdirSync(staged);
      const { _syncGsdDir } = require('../gsd-core/bin/lib/surface.cjs');

      _syncGsdDir(staged, path.join(configDir, 'skills'), { kind: 'skills', prefix: 'gsd-' }, new Map());

      assert.equal(fs.existsSync(path.dirname(orphan)), false);
      assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    });
  }

  test('a surface apply names an entry it cannot stat and still prunes the marked orphan beside it', (t) => {
    const { home, configDir } = capabilityHome(t, 'plan-cap-skill');
    const orphan = markedSkill(configDir, 'gsd-orphan-cap-skill', 'orphan-cap');
    const unreadable = path.join(configDir, 'skills', 'aaa-unreadable');
    fs.mkdirSync(unreadable);
    const staged = path.join(home, 'staged');
    fs.mkdirSync(staged);
    const { _syncGsdDir } = require('../gsd-core/bin/lib/surface.cjs');
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (file, options) => {
      if (file !== unreadable) return stat(file, options);
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    const written = [];
    const stderr = t.mock.method(process.stderr, 'write', (chunk) => { written.push(String(chunk)); return true; });

    _syncGsdDir(staged, path.join(configDir, 'skills'), { kind: 'skills', prefix: 'gsd-' }, new Map());
    stderr.mock.restore();

    assert.equal(fs.existsSync(path.dirname(orphan)), false);
    const named = written.filter((line) => line.includes(unreadable));
    assert.equal(named.length, 1, written.join(''));
    assert.match(named[0], /EACCES/);
  });

  // A mock, not chmod: root in the test container reads a mode-000 file.
  function unreadableMarker(t) {
    const ledger = require('../gsd-core/bin/lib/capability-ledger.cjs');
    const { CAPABILITY_SKILL_MARKER } = require('../gsd-core/bin/lib/install-profiles.cjs');
    const read = ledger.readSkillFile;
    t.mock.method(ledger, 'readSkillFile', (file) => {
      if (path.basename(file) !== CAPABILITY_SKILL_MARKER) return read(file);
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
  }

  for (const runtime of ['opencode', 'claude']) {
    test(`${runtime}: an unreadable marker does not stop the install between its prune and its copy`, (t) => {
      const { configDir, install } = capabilityHome(t, 'plan-cap-skill');
      const mine = markedSkill(configDir, 'gsd-dev-preferences', 'plan-cap');
      const warnings = capturedWarnings(t);
      unreadableMarker(t);

      install(runtime);

      for (const name of ['gsd-help', 'gsd-plan-cap-skill']) {
        assert.equal(fs.existsSync(path.join(configDir, 'skills', name, 'SKILL.md')), true, name);
      }
      assert.equal(warnings.filter((w) => w.includes(path.dirname(mine)) && w.includes('capability: unknown')).length, 1);
    });
  }

  test('an unreadable marker does not stop a surface apply from pruning', (t) => {
    const { home, configDir } = capabilityHome(t, 'plan-cap-skill');
    markedSkill(configDir, 'gsd-dev-preferences', 'plan-cap');
    const orphan = markedSkill(configDir, 'gsd-orphan-cap-skill', 'orphan-cap');
    const staged = path.join(home, 'staged');
    fs.mkdirSync(staged);
    const warnings = capturedWarnings(t);
    unreadableMarker(t);
    const { _syncGsdDir } = require('../gsd-core/bin/lib/surface.cjs');

    _syncGsdDir(staged, path.join(configDir, 'skills'), { kind: 'skills', prefix: 'gsd-' }, new Map());

    assert.equal(fs.existsSync(path.dirname(orphan)), false);
    assert.equal(warnings.filter((w) => w.includes('capability: unknown')).length, 1);
  });

  // hermes reaches it through the cleanup of its old flat skills/ layout.
  for (const runtime of ['opencode', 'claude', 'hermes']) {
    test(`${runtime}: the install names the user's marked directory`, (t) => {
      const { configDir, install } = capabilityHome(t, 'plan-cap-skill');
      const mine = markedSkill(configDir, 'gsd-dev-preferences', 'plan-cap');
      const warnings = capturedWarnings(t);

      install(runtime);

      assert.equal(fs.readFileSync(mine, 'utf8'), 'mine\n');
      assert.equal(warnings.filter((w) => w.includes(path.dirname(mine)) && w.includes('plan-cap')).length, 1);
    });
  }

  test('the capability id from the marker is printed without control characters and cut', (t) => {
    const { configDir, install } = capabilityHome(t, 'plan-cap-skill');
    const mine = markedSkill(configDir, 'gsd-dev-preferences', `bad\u001b[2J\ncap${'x'.repeat(500)}`);
    const warnings = capturedWarnings(t);

    install('claude');

    const [warning, ...rest] = warnings.filter((w) => w.includes(path.dirname(mine)));
    assert.equal(rest.length, 0);
    assert.doesNotMatch(warning, /\p{Cc}/u);
    assert.ok(warning.includes('bad?[2J?cap'), warning);
    assert.ok(!warning.includes('x'.repeat(100)), warning);
  });

  // opencode writes the skill itself; claude goes through stageSkillsForRuntimeAsSkills.
  for (const runtime of ['opencode', 'claude']) {
    test(`${runtime}: a capability skill named dev-preferences does not replace the user's`, (t) => {
      const { configDir, install } = capabilityHome(t, 'dev-preferences');
      const skill = path.join(configDir, 'skills', 'gsd-dev-preferences', 'SKILL.md');
      fs.mkdirSync(path.dirname(skill), { recursive: true });
      fs.writeFileSync(skill, 'mine\n');

      install(runtime);

      assert.equal(fs.readFileSync(skill, 'utf8'), 'mine\n');
    });
  }
});

describe('#7472 the dev-preferences skill a migration writes is planned', () => {
  for (const runtime of ['claude', 'qwen', 'hermes']) {
    test(runtime, (t) => {
      const { createInstallPlan } = load();
      const { migrateLegacyDevPreferencesToSkill } = require('../gsd-core/bin/lib/install-engine.cjs');
      const configDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7472-prefs-')));
      t.after(() => cleanup(configDir));
      const { files, cleanupDirs } = createInstallPlan({ runtime, scope: 'global', configDir, packageRoot: ROOT });
      cleanupDirs.forEach((dir) => cleanup(dir));
      assert.equal(migrateLegacyDevPreferencesToSkill(configDir, new Map([['dev-preferences.md', 'mine\n']]), runtime, 'global'), true);
      const written = fs.readdirSync(configDir, { recursive: true }).map(String).filter((name) => name.endsWith('SKILL.md'));
      assert.equal(written.length, 1);
      assert.ok(files.some((f) => path.resolve(f.dest) === path.join(configDir, written[0])), written[0]);
    });
  }
});

describe('#7472 the plan says which scripts are rewritten', () => {
  for (const [runtime, expected] of [['claude', 'none'], ['copilot', 'spec-tree']]) {
    test(`${runtime}: a .cjs file is planned as ${expected}, a .md file as spec-tree`, (t) => {
      const { planSpecTree } = load();
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7472-'));
      t.after(() => cleanup(dir));
      fs.writeFileSync(path.join(dir, 'a.cjs'), 'x\n');
      fs.writeFileSync(path.join(dir, 'b.md'), 'x\n');
      const { files } = planSpecTree(dir, path.join(dir, 'out'), 'payload', { runtime });
      assert.deepEqual(
        Object.fromEntries(files.map((f) => [path.basename(f.source), f.transform])),
        { 'a.cjs': expected, 'b.md': 'spec-tree' },
      );
    });
  }

  // #6905: agents source this file, so a verbatim copy points them at the wrong install.
  test('the launcher snippet is planned as spec-tree for every runtime, other shell files are not', (t) => {
    const { planSpecTree } = load();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6905-'));
    t.after(() => cleanup(dir));
    fs.writeFileSync(path.join(dir, '_runtime-launcher.snippet.sh'), 'x\n');
    fs.writeFileSync(path.join(dir, 'other.sh'), 'x\n');
    for (const runtime of ['claude', 'copilot', 'codex']) {
      const { files } = planSpecTree(dir, path.join(dir, 'out'), 'payload', { runtime });
      assert.deepEqual(
        Object.fromEntries(files.map((f) => [path.basename(f.source), f.transform])),
        { '_runtime-launcher.snippet.sh': 'spec-tree', 'other.sh': 'none' },
        runtime,
      );
    }
  });

  test('the runtimes the plan names are the ones the installer has a script converter for', (t) => {
    const { SCRIPT_CONVERTING_RUNTIMES } = load();
    const saved = process.env.GSD_TEST_MODE;
    process.env.GSD_TEST_MODE = '1';
    t.after(() => {
      if (saved === undefined) delete process.env.GSD_TEST_MODE;
      else process.env.GSD_TEST_MODE = saved;
    });
    const { RUNTIME_CONTENT_DISPATCH } = require('../bin/install.js');
    const converting = Object.keys(RUNTIME_CONTENT_DISPATCH).filter((r) => RUNTIME_CONTENT_DISPATCH[r].js);
    assert.deepEqual([...SCRIPT_CONVERTING_RUNTIMES].sort(), converting.sort());
  });
});

describe('#7472 applyPlannedFiles', () => {
  function sandbox(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-7472-')));
    t.after(() => cleanup(dir));
    const root = path.join(dir, 'root');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    const source = path.join(dir, 'source.txt');
    fs.writeFileSync(source, 'x\n');
    return { root, outside, source };
  }
  const entry = (source, dest) => ({ section: 'payload', root: 'config', mode: 'copy', source, dest, transform: 'none' });

  test('sets the mode of an executable through the injected filesystem when it can', (t) => {
    const { applyPlannedFiles } = load();
    const { root, source } = sandbox(t);
    const modes = [];
    const adapter = Object.fromEntries(['existsSync', 'mkdirSync', 'readFileSync', 'writeFileSync', 'copyFileSync', 'cpSync']
      .map((name) => [name, fs[name]]));
    adapter.chmodSync = (dest, mode) => modes.push([dest, mode]);
    const dest = path.join(root, 'run.sh');
    applyPlannedFiles([{ ...entry(source, dest), executable: true }], { rootDir: root, fs: adapter });
    assert.deepEqual(modes, [[dest, 0o755]]);
  });

  test('writes a destination inside its root', (t) => {
    const { applyPlannedFiles } = load();
    const { root, source } = sandbox(t);
    applyPlannedFiles([entry(source, path.join(root, 'a', 'b.txt'))], { rootDir: root });
    assert.equal(fs.readFileSync(path.join(root, 'a', 'b.txt'), 'utf8'), 'x\n');
  });

  test('refuses a destination outside its root, the root itself, and a NUL byte', (t) => {
    const { applyPlannedFiles } = load();
    const { root, outside, source } = sandbox(t);
    for (const [dest, message] of [
      [path.join(outside, 'f'), /escapes configHome/],
      [root, /escapes configHome/],
      [path.join(root, 'a\0b'), /NUL byte/],
    ]) {
      assert.throws(() => applyPlannedFiles([entry(source, dest)], { rootDir: root }), message);
    }
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test('refuses an untrusted symlink in the path of a checked section, with the section message', (t) => {
    const { applyPlannedFiles } = load();
    const { copyWithPathReplacementSymlinkRefusalMessage } = require('../gsd-core/bin/lib/runtime-artifact-install-plan.cjs');
    const { root, outside, source } = sandbox(t);
    fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => applyPlannedFiles([entry(source, path.join(root, 'linked', 'f'))], {
        rootDir: root,
        symlinkRefusal: copyWithPathReplacementSymlinkRefusalMessage,
      }),
      (err) => err.message === copyWithPathReplacementSymlinkRefusalMessage(path.join(root, 'linked'), root),
    );
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test('refuses a linked file in a directory an earlier entry of the same copy already passed', { skip: process.platform === 'win32' && 'needs file symlinks' }, (t) => {
    const { applyPlannedFiles } = load();
    const { copyWithPathReplacementSymlinkRefusalMessage } = require('../gsd-core/bin/lib/runtime-artifact-install-plan.cjs');
    const { root, outside, source } = sandbox(t);
    fs.symlinkSync(path.join(outside, 'target'), path.join(root, 'linked'));
    assert.throws(
      () => applyPlannedFiles([entry(source, path.join(root, 'first')), entry(source, path.join(root, 'linked'))], {
        rootDir: root,
        symlinkRefusal: copyWithPathReplacementSymlinkRefusalMessage,
      }),
      (err) => err.message === copyWithPathReplacementSymlinkRefusalMessage(root, root),
    );
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  test('skips a source that vanished between plan and copy when the section says so (#3333)', (t) => {
    const { applyPlannedFiles } = load();
    const { root, source } = sandbox(t);
    cleanup(source);
    applyPlannedFiles([entry(source, path.join(root, 'f'))], { rootDir: root, skipVanishedSource: true });
    assert.deepEqual(fs.readdirSync(root), []);
    assert.throws(() => applyPlannedFiles([entry(source, path.join(root, 'f'))], { rootDir: root }), { code: 'ENOENT' });
  });
});

describe('#7472 computePathPrefix', () => {
  test('is a public export and the underscore name is gone', () => {
    const conversion = require('../gsd-core/bin/lib/runtime-artifact-conversion.cjs');
    assert.equal(typeof conversion.computePathPrefix, 'function');
    assert.equal(conversion._computePathPrefix, undefined);
  });
});
