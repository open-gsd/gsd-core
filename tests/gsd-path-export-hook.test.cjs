'use strict';

/**
 * #5465 — `gsd_run` was not resolvable from a later Claude Code Bash call.
 *
 * The resolver snippet persists its PATH export through `$CLAUDE_ENV_FILE`, but Claude
 * Code provides that variable only to SessionStart / Setup / CwdChanged / FileChanged
 * hooks, never to a workflow Bash block, so the write never fired. The managed
 * `gsd-path-export.js` SessionStart hook writes the same line from the one place the
 * variable exists.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { runHook, assertSeamExit } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');

const HOOK_SOURCE = path.join(__dirname, '..', 'hooks', 'gsd-path-export.js');
const { MANAGED_HOOKS } = require('../hooks/managed-hooks-registry.cjs');
const { HOOKS_TO_COPY } = require('../scripts/build-hooks.js');

describe('gsd-path-export SessionStart hook (#5465)', () => {
  let root;
  let envFile;

  /** An installed layout: <root>/hooks/<hook>, <root>/gsd-core/bin/gsd_run. */
  const install = ({ withGsdRun = true, dirName = 'cfg' } = {}) => {
    const configDir = path.join(root, dirName);
    fs.mkdirSync(path.join(configDir, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(configDir, 'gsd-core', 'bin'), { recursive: true });
    fs.copyFileSync(HOOK_SOURCE, path.join(configDir, 'hooks', 'gsd-path-export.js'));
    // The hook requires ./lib/hook-exit.js; the installer ships hooks/lib/ beside the hooks.
    fs.cpSync(path.join(__dirname, '..', 'hooks', 'lib'), path.join(configDir, 'hooks', 'lib'), { recursive: true });
    if (withGsdRun) fs.writeFileSync(path.join(configDir, 'gsd-core', 'bin', 'gsd_run'), '#!/bin/sh\n', { mode: 0o755 });
    return configDir;
  };

  const run = (configDir, env = {}) => runHook(
    path.join(configDir, 'hooks', 'gsd-path-export.js'),
    [],
    // Home and the session folder are the fixture: the hook also looks there for an install (#7875).
    { input: '{}', cwd: root, env: isolatedEnv({ home: root, override: { CLAUDE_PROJECT_DIR: root, ...env } }) },
  );

  beforeEach(() => {
    root = createTempDir('gsd-path-export-');
    envFile = path.join(root, 'claude-env.sh');
  });
  afterEach(() => { cleanup(root); });

  test('appends the bin directory to CLAUDE_ENV_FILE in the form the resolver snippet writes', () => {
    const configDir = install();
    const r = run(configDir, { CLAUDE_ENV_FILE: envFile });
    assertSeamExit(assert, r, 0);
    // The hook writes the directory as the shell that sources the file spells it (`/c/...` on Windows).
    const bin = require('../hooks/gsd-path-export.js').shellPath(fs.realpathSync.native(path.join(configDir, 'gsd-core', 'bin')));
    assert.strictEqual(fs.readFileSync(envFile, 'utf8'), `export PATH='${bin}':"$PATH"\n`);
  });

  test('is idempotent: a second session start does not duplicate the line', () => {
    const configDir = install();
    run(configDir, { CLAUDE_ENV_FILE: envFile });
    run(configDir, { CLAUDE_ENV_FILE: envFile });
    const lines = splitLines(fs.readFileSync(envFile, 'utf8')).filter(Boolean);
    assert.strictEqual(lines.length, 1);
  });

  test('preserves what the env file already holds', () => {
    const configDir = install();
    fs.writeFileSync(envFile, 'export FOO=bar\n');
    run(configDir, { CLAUDE_ENV_FILE: envFile });
    const content = fs.readFileSync(envFile, 'utf8');
    assert.ok(content.startsWith('export FOO=bar\n'), content);
    assert.match(content, /export PATH='.*gsd-core[\\/]bin':"\$PATH"\n$/);
  });

  test('an env file that lacks a final newline still gets the export on its own line', () => {
    const configDir = install();
    fs.writeFileSync(envFile, 'export FOO=bar');
    run(configDir, { CLAUDE_ENV_FILE: envFile });
    const lines = splitLines(fs.readFileSync(envFile, 'utf8')).filter(Boolean);
    assert.strictEqual(lines[0], 'export FOO=bar');
    assert.match(lines[1], /^export PATH='.*':"\$PATH"$/);
  });

  test('writes nothing and exits 0 when CLAUDE_ENV_FILE is unset or empty', () => {
    const configDir = install();
    for (const env of [{}, { CLAUDE_ENV_FILE: '' }]) {
      const r = run(configDir, env);
      assertSeamExit(assert, r, 0);
    }
    assert.ok(!fs.existsSync(envFile));
  });

  test('exports nothing when gsd_run is not in the bin directory', () => {
    const configDir = install({ withGsdRun: false });
    const r = run(configDir, { CLAUDE_ENV_FILE: envFile });
    assertSeamExit(assert, r, 0);
    assert.ok(!fs.existsSync(envFile), 'only an installed gsd_run directory may be put on PATH');
  });

  test('a single quote in the path is escaped so the line stays one quoted word', () => {
    const configDir = install({ dirName: "it's cfg" });
    const r = run(configDir, { CLAUDE_ENV_FILE: envFile });
    assertSeamExit(assert, r, 0);
    const line = fs.readFileSync(envFile, 'utf8').trimEnd();
    const bin = require('../hooks/gsd-path-export.js').shellPath(fs.realpathSync.native(path.join(configDir, 'gsd-core', 'bin')));
    if (process.platform === 'win32') {
      // No POSIX sh on the runner's PATH to execute the line; pin the escaped one-word form instead.
      assert.strictEqual(line, `export PATH='${bin.replace(/'/g, "'\\''")}':"$PATH"`);
      return;
    }
    // Executing the line in a shell must put exactly the bin directory on PATH.
    const shell = runHook('-c', [`${line}; printf %s "$PATH"`], { interpreter: 'sh', env: { PATH: '/usr/bin:/bin' } });
    assertSeamExit(assert, shell, 0);
    assert.strictEqual(shell.stdout, `${bin}:/usr/bin:/bin`);
  });

  test('an unwritable env file never fails session start', () => {
    const configDir = install();
    fs.mkdirSync(envFile); // a directory where the file should be
    const r = run(configDir, { CLAUDE_ENV_FILE: envFile });
    assertSeamExit(assert, r, 0);
  });

  test('is a managed hook shipped to dist, so installs and staleness checks see it', () => {
    assert.ok(MANAGED_HOOKS.includes('gsd-path-export.js'));
    assert.ok(HOOKS_TO_COPY.includes('gsd-path-export.js'));
  });

  test('the plugin hooks.json runs it on SessionStart', () => {
    const hooks = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'hooks', 'hooks.json'), 'utf8'));
    const commands = hooks.hooks.SessionStart.flatMap((group) => group.hooks.map((h) => h.command));
    assert.ok(commands.some((c) => c.includes('gsd-path-export.js')), commands.join('\n'));
  });

  test('on Windows the line uses the /c/... form Git Bash sources, never a native drive path', () => {
    const { shellPath, exportLine } = require('../hooks/gsd-path-export.js');
    assert.strictEqual(shellPath('C:\\Users\\x\\.claude\\gsd-core\\bin', 'win32'), '/c/Users/x/.claude/gsd-core/bin');
    assert.strictEqual(shellPath('d:/work/gsd-core/bin', 'win32'), '/d/work/gsd-core/bin');
    assert.strictEqual(shellPath('/home/x/.claude/gsd-core/bin', 'linux'), '/home/x/.claude/gsd-core/bin');
    assert.strictEqual(exportLine('C:\\Users\\x\\bin', 'win32'), `export PATH='/c/Users/x/bin':"$PATH"`);
  });

  test('uninstall and the settings.json migration filter recognize the registered hook as GSD-managed', () => {
    const { isManagedHookCommand, isManagedHookBasename } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
    assert.ok(isManagedHookBasename('gsd-path-export.js'));
    assert.ok(isManagedHookCommand('node "/h/.claude/hooks/gsd-path-export.js"'));
  });
});

// ─── #6107: two letter-case spellings of one folder resolve to one path ───────────────────────────────────
//
// On a case-insensitive volume `fs.realpathSync` keeps the caller's letter case while `realpathSync.native`
// (realpath(3)) returns the spelling stored on disk. The suite also runs on case-sensitive hosts, so the volume is
// simulated: `realpathSync` follows Node's documented behaviour (a followed symlink resolves in the target's
// on-disk spelling, otherwise the caller's spelling is kept) and `.native` always answers the on-disk spelling.

function simulateCaseInsensitiveVolume(t) {
  const original = fs.realpathSync;
  const native = original.native;
  const fold = (p) => String(p).replace(/([\\/])root(?=[\\/]|$)/i, '$1Root');
  const nativeVariant = (p, o) => native(fold(p), o);
  const jsVariant = (p, o) => {
    const onDisk = native(fold(p), o);
    return onDisk === fold(p) ? String(p) : onDisk;
  };
  jsVariant.native = nativeVariant;
  // plain assignment, not mock.method: the mock wrapper forwards `.native` to the ORIGINAL function, and the
  // simulation must answer `.native` itself
  fs.realpathSync = jsVariant;
  t.after(() => { fs.realpathSync = original; });
}
const flipCase = (p) => p.replace(/([\\/])Root(?=[\\/]|$)/, '$1root');

describe('#6107: gsd-path-export resolves two spellings of one install to one PATH line', () => {
  const hook = require('../hooks/gsd-path-export.js');

  function installUnder(t) {
    // the on-disk spelling of the temp dir (macOS tmpdir is a /var -> /private/var symlink), so only `Root` differs by case
    const base = fs.realpathSync.native(createTempDir('gsd-6107-'));
    t.after(() => cleanup(base));
    fs.mkdirSync(path.join(base, 'Root', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(base, 'Root', 'gsd-core', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(base, 'Root', 'gsd-core', 'bin', 'gsd_run'), '#!/bin/sh\n', { mode: 0o755 });
    return base;
  }

  test('the typed and the case-flipped spelling resolve to the same bin directory and persist one export line', (t) => {
    simulateCaseInsensitiveVolume(t);
    const base = installUnder(t);
    const typed = hook.resolveBinDir(path.join(base, 'Root', 'hooks'));
    const flipped = hook.resolveBinDir(flipCase(path.join(base, 'Root', 'hooks')));
    assert.ok(typed, 'the typed spelling resolves');
    assert.equal(flipped, typed, 'the flipped spelling resolves to the same path');
    const envFile = path.join(base, 'env');
    assert.equal(hook.persistPath(envFile, typed), true);
    assert.equal(hook.persistPath(envFile, flipped), false, 'the second spelling finds the line already there');
    assert.equal(splitLines(fs.readFileSync(envFile, 'utf8')).filter((l) => l.startsWith('export PATH=')).length, 1);
  });

  test('on a case-sensitive volume two folders that differ only by case stay distinct', (t) => {
    const base = createTempDir('gsd-6107-cs-');
    t.after(() => cleanup(base));
    fs.mkdirSync(path.join(base, 'Probe'));
    if (fs.existsSync(path.join(base, 'probe'))) {
      t.skip('this volume is case-insensitive');
      return;
    }
    for (const dir of ['Root', 'root']) {
      fs.mkdirSync(path.join(base, dir, 'hooks'), { recursive: true });
      fs.mkdirSync(path.join(base, dir, 'gsd-core', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(base, dir, 'gsd-core', 'bin', 'gsd_run'), '#!/bin/sh\n', { mode: 0o755 });
    }
    const upper = hook.resolveBinDir(path.join(base, 'Root', 'hooks'));
    const lower = hook.resolveBinDir(path.join(base, 'root', 'hooks'));
    assert.ok(upper && lower);
    assert.notEqual(upper, lower, 'paths that differ only by case are still distinct');
  });
});

// ─── #7875: which installs below a project count ──────────────────────────────────────────────────────────

/** `<folder>/gsd-core/bin/gsd_run`; returns the `bin/` directory. */
function plant(folder) {
  const bin = path.join(folder, 'gsd-core', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'gsd_run'), '#!/bin/sh\n', { mode: 0o755 });
  return bin;
}

describe('#7875: an install below a project counts only when the current user owns it', () => {
  const { chooseInstall } = require('../hooks/gsd-path-export.js');
  const posixOwners = { skip: process.platform === 'win32' || typeof process.getuid !== 'function' };

  /** A home, and a repository `main` with a linked worktree `linked`. Each test plants its installs. */
  function layout(t) {
    const base = fs.realpathSync.native(createTempDir('gsd-7875-own-'));
    t.after(() => cleanup(base));
    const main = path.join(base, 'main');
    const linked = path.join(base, 'linked');
    fs.mkdirSync(path.join(main, 'sub'), { recursive: true });
    gitOrThrow(['init', '-q'], { cwd: main });
    gitOrThrow(['config', 'user.email', 'test@example.com'], { cwd: main });
    gitOrThrow(['config', 'user.name', 'Test'], { cwd: main });
    gitOrThrow(['commit', '-q', '--allow-empty', '-m', 'base'], { cwd: main });
    gitOrThrow(['worktree', 'add', '-q', linked], { cwd: main });
    const configDir = path.join(base, 'home', '.claude');
    const user = plant(configDir);
    return { base, main, linked, configDir, user, hookDir: path.join(base, 'nohook') };
  }

  const PLACES = [
    ['the project folder', (l) => l.main, (l) => l.main],
    ['the parent repository folder', (l) => l.main, (l) => path.join(l.main, 'sub')],
    ['the main checkout', (l) => l.main, (l) => l.linked],
  ];

  for (const [name, owned, session] of PLACES) {
    test(`${name}: the owner's install counts, another owner's does not`, posixOwners, (t) => {
      const l = layout(t);
      const bin = plant(path.join(owned(l), '.claude'));
      const args = { projectDir: session(l), configDir: l.configDir, hookDir: l.hookDir };
      assert.equal(chooseInstall({ ...args, uid: process.getuid() }), bin);
      assert.equal(chooseInstall({ ...args, uid: process.getuid() + 1 }), l.user);
    });
  }

  for (const [name, target] of [
    ['the folder', (l) => l.main],
    ['gsd_run', (l) => path.join(l.main, '.claude', 'gsd-core', 'bin', 'gsd_run')],
  ]) {
    test(`another owner of ${name} alone is enough to skip the install`, posixOwners, (t) => {
      const l = layout(t);
      plant(path.join(l.main, '.claude'));
      const foreign = target(l);
      const statSync = fs.statSync;
      t.mock.method(fs, 'statSync', (file, options) => {
        const stat = statSync(file, options);
        if (file === foreign) stat.uid = process.getuid() + 1;
        return stat;
      });
      assert.equal(chooseInstall({ projectDir: l.main, configDir: l.configDir, hookDir: l.hookDir }), l.user);
    });
  }

  test("the user's configuration folder and the hook's own install are not checked", posixOwners, (t) => {
    const l = layout(t);
    const uid = process.getuid() + 1;
    assert.equal(chooseInstall({ configDir: l.configDir, hookDir: l.hookDir, uid }), l.user);
    const own = plant(path.join(l.base, 'plugin'));
    assert.equal(chooseInstall({ hookDir: path.join(l.base, 'plugin', 'hooks'), uid }), own);
  });

  test('a POSIX folder with ":" in its path is passed over', { skip: process.platform === 'win32' }, (t) => {
    const l = layout(t);
    const project = path.join(l.base, 'a:b');
    plant(path.join(project, '.claude'));
    assert.equal(chooseInstall({ projectDir: project, configDir: l.configDir, hookDir: l.hookDir }), l.user);
    assert.equal(chooseInstall({ projectDir: project, hookDir: l.hookDir }), null);
  });

  test('a folder whose .git git passes over does not hide the install of the repository above it', posixOwners, (t) => {
    const l = layout(t);
    const bin = plant(path.join(l.main, '.claude'));
    const api = path.join(l.main, 'api');
    fs.mkdirSync(path.join(api, '.git'), { recursive: true });
    assert.equal(chooseInstall({ projectDir: api, configDir: l.configDir, hookDir: l.hookDir }), bin);
  });
});

// The hooks cannot load the library, so they hold a copy of the rule for what a `.git` entry is (#7888).
describe('#7888: the hooks take a .git entry as the library does', () => {
  const hooks = require('../hooks/lib/git-head-tree.js');
  const library = require('../gsd-core/bin/lib/project-context.cjs');
  const STATES = {
    'no entry': () => {},
    'an empty folder': (entry) => fs.mkdirSync(entry),
    'a folder without HEAD': (entry) => fs.mkdirSync(path.join(entry, 'info'), { recursive: true }),
    'a folder with HEAD': (entry) => {
      fs.mkdirSync(entry);
      fs.writeFileSync(path.join(entry, 'HEAD'), 'junk\n');
    },
    'a file': (entry) => fs.writeFileSync(entry, 'gitdir: ../nowhere\n'),
    'a link to a folder without HEAD': (entry) => {
      fs.mkdirSync(`${entry}-target`);
      fs.symlinkSync(`${entry}-target`, entry, 'junction');
    },
    ...(process.platform === 'win32' ? {} : {
      'a link that loops': (entry) => fs.symlinkSync('.git', entry),
      'a link that leads nowhere': (entry) => fs.symlinkSync('nowhere', entry),
    }),
  };

  for (const [state, make] of Object.entries(STATES)) {
    test(`.git as ${state}`, (t) => {
      const dir = createTempDir('gsd-7888-entry-');
      t.after(() => cleanup(dir));
      make(path.join(dir, '.git'));
      assert.equal(hooks.hasGitEntry(dir), library.hasGitEntry(dir));
    });
  }
});

