'use strict';

/**
 * #7875 (ADR-7874 D7 point 3): each GSD PATH hook of a Claude Code session chooses the same install, so the
 * `gsd_run` that a later Bash call resolves does not depend on the order in which the hooks ran.
 *
 * Every row starts a real process on purpose: it runs the hook as Claude Code does (JSON on stdin,
 * `CLAUDE_ENV_FILE`), then lets bash source the env file and resolve `gsd_run` with `command -v`.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { runHook, runGit, assertSeamExit, requireExited } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { shellPath } = require('../hooks/gsd-path-export.js');

const HOOKS = path.join(__dirname, '..', 'hooks');

describe('#7875 process rows: the gsd_run that bash resolves after the PATH hooks of a session', () => {
  let root;
  let home;
  let envFile;

  beforeEach(() => {
    root = fs.realpathSync.native(createTempDir('gsd-7875-path-'));
    home = path.join(root, 'home');
    fs.mkdirSync(home);
    envFile = path.join(root, 'claude-env.sh');
  });
  afterEach(() => { cleanup(root); });

  /** Puts `gsd_run` in `<folder>/gsd-core/bin` and returns that bin folder. */
  const launcher = (folder) => {
    const bin = path.join(folder, 'gsd-core', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'gsd_run'), '#!/bin/sh\n', { mode: 0o755 });
    return bin;
  };

  /** A full install in `folder`: the hook, its lib folder and the launcher. */
  const install = (folder) => {
    fs.mkdirSync(path.join(folder, 'hooks'), { recursive: true });
    fs.copyFileSync(path.join(HOOKS, 'gsd-path-export.js'), path.join(folder, 'hooks', 'gsd-path-export.js'));
    fs.cpSync(path.join(HOOKS, 'lib'), path.join(folder, 'hooks', 'lib'), { recursive: true });
    return { dir: folder, bin: launcher(folder) };
  };

  const userInstall = () => install(path.join(home, '.claude'));
  const projectInstall = (project) => install(path.join(project, '.claude'));
  const pluginInstall = () => install(path.join(root, 'plugin'));

  const folder = (...parts) => {
    const dir = path.join(root, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  const env = (override = {}) => isolatedEnv({ home, override: { CLAUDE_ENV_FILE: envFile, ...override } });

  /** Runs the hook of `installed` for a session that started in `project`. */
  const runPathHook = (installed, project, { override = {}, projectVariable = true } = {}) => {
    const r = runHook(path.join(installed.dir, 'hooks', 'gsd-path-export.js'), [], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: project }),
      // Claude Code runs a command hook in the current directory of the session, the `cwd` of the input.
      cwd: projectVariable ? root : project,
      env: env(projectVariable ? { CLAUDE_PROJECT_DIR: project, ...override } : override),
    });
    assertSeamExit(assert, r, 0);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, '');
  };

  /** The `gsd_run` that bash resolves after it sources the env file; '' when there is none. */
  const resolved = () => {
    const script = '. "$1"; command -v gsd_run || true';
    const r = requireExited(runHook('-c', [script, 'bash', shellPath(envFile)], {
      interpreter: 'bash',
      env: { PATH: process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin' },
    }), 'source the env file');
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout.trim();
  };

  const launcherIn = (bin) => `${shellPath(bin)}/gsd_run`;
  const envText = () => fs.readFileSync(envFile, 'utf8');
  const exportLines = () => splitLines(envText()).filter((l) => l.startsWith('export PATH='));

  const git = (cwd, ...args) => {
    const r = requireExited(runGit(['-c', 'user.name=Test', '-c', 'user.email=test@test.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env: env() }), `git ${args[0]}`);
    assert.equal(r.exitCode, 0, r.stderr);
  };

  /** A main checkout with one commit and one linked worktree of it. */
  const checkoutWithWorktree = () => {
    const main = folder('main');
    git(main, 'init', '--quiet');
    git(main, 'commit', '--quiet', '--allow-empty', '-m', 'first');
    const worktree = path.join(root, 'linked');
    git(main, 'worktree', 'add', '--quiet', worktree);
    return { main, worktree };
  };

  /** Runs the hooks in both orders; each order must resolve `expected` and leave one line. */
  const bothOrders = (first, second, project, expected) => {
    for (const order of [[first, second], [second, first]]) {
      cleanup(envFile);
      for (const installed of order) runPathHook(installed, project);
      assert.equal(resolved(), launcherIn(expected));
      assert.equal(exportLines().length, 1, envText());
    }
  };

  // Row 1: regression (A2, A4, A5).
  test('A2: a user install and a project install resolve the project install in both orders', () => {
    const project = folder('project');
    const inProject = projectInstall(project);
    bothOrders(userInstall(), inProject, project, inProject.bin);
  });

  test('A4: a linked worktree with its own install resolves it in both orders', () => {
    const { main, worktree } = checkoutWithWorktree();
    projectInstall(main);
    const own = projectInstall(worktree);
    bothOrders(userInstall(), own, worktree, own.bin);
  });

  test('A5: a plugin and a user install resolve the user install in both orders', () => {
    const project = folder('project');
    const inHome = userInstall();
    bothOrders(pluginInstall(), inHome, project, inHome.bin);
  });

  // Row 2: regression (A3, A9).
  test('A3: a linked worktree without an install resolves the install of the main checkout', () => {
    const { main, worktree } = checkoutWithWorktree();
    const inMain = projectInstall(main);
    runPathHook(userInstall(), worktree);
    assert.equal(resolved(), launcherIn(inMain.bin));
  });

  test('A9: a session in a subfolder resolves the install of the folder with the nearest .git above it', () => {
    const project = folder('project');
    git(project, 'init', '--quiet');
    const inProject = projectInstall(project);
    runPathHook(userInstall(), folder('project', 'packages', 'app'));
    assert.equal(resolved(), launcherIn(inProject.bin));
  });

  test('without CLAUDE_PROJECT_DIR the folder of the session is the directory that the hook runs in', () => {
    const project = folder('project');
    const inProject = projectInstall(project);
    runPathHook(userInstall(), project, { projectVariable: false });
    assert.equal(resolved(), launcherIn(inProject.bin));
  });

  // Row 3: negative (A7, A8).
  test('A7: the install of another runtime and the source folder of the project are not chosen', () => {
    const project = folder('project');
    launcher(path.join(project, '.codex'));
    launcher(project);
    const inHome = userInstall();
    runPathHook(inHome, project);
    assert.equal(resolved(), launcherIn(inHome.bin));
  });

  test('A8: a planted .git file that names a foreign repository is ignored', () => {
    const { main } = checkoutWithWorktree();
    projectInstall(main);
    const planted = folder('planted');
    fs.writeFileSync(path.join(planted, '.git'), `gitdir: ${path.join(main, '.git', 'worktrees', 'linked')}\n`);
    const inHome = userInstall();
    runPathHook(inHome, planted);
    assert.equal(resolved(), launcherIn(inHome.bin));
  });

  // Row 4: boundary (A10, A11, A12).
  test('A10: CLAUDE_CONFIG_DIR is the configuration folder of the user', () => {
    const project = folder('project');
    userInstall();
    const configured = install(path.join(root, 'configured'));
    runPathHook(pluginInstall(), project, { override: { CLAUDE_CONFIG_DIR: configured.dir } });
    assert.equal(resolved(), launcherIn(configured.bin));
  });

  test('A11: the chosen line that is already last is not written again', () => {
    const project = folder('project');
    const inHome = userInstall();
    runPathHook(inHome, project);
    const once = envText();
    fs.appendFileSync(envFile, 'export FOO=bar\n');
    runPathHook(inHome, project);
    assert.equal(envText(), `${once}export FOO=bar\n`);
  });

  test('A12: the chosen line is written again when another GSD line follows it, and then the file stops growing', () => {
    const project = folder('project');
    const inHome = userInstall();
    runPathHook(inHome, project);
    const chosen = exportLines()[0];
    const other = launcher(path.join(root, 'older'));
    fs.appendFileSync(envFile, `export PATH='${shellPath(other)}':"$PATH"\n`);
    assert.equal(resolved(), launcherIn(other), 'the other line wins before the hook runs again');
    runPathHook(inHome, project);
    assert.equal(resolved(), launcherIn(inHome.bin));
    assert.equal(exportLines().at(-1), chosen);
    const grown = envText();
    runPathHook(inHome, project);
    assert.equal(envText(), grown);
  });

  // Row 5: protects (A1, A6, A13, A14).
  test('A1: a user install alone is chosen', () => {
    const inHome = userInstall();
    runPathHook(inHome, folder('project'));
    assert.equal(resolved(), launcherIn(inHome.bin));
  });

  test('A6: a plugin alone is chosen', () => {
    const plugin = pluginInstall();
    runPathHook(plugin, folder('project'));
    assert.equal(resolved(), launcherIn(plugin.bin));
  });

  test('A13: no env file, an env file that cannot be written and no install all end silently', () => {
    const project = folder('project');
    const inHome = userInstall();
    runPathHook(inHome, project, { override: { CLAUDE_ENV_FILE: '' } });
    assert.ok(!fs.existsSync(envFile));

    fs.mkdirSync(envFile);
    runPathHook(inHome, project);
    fs.rmdirSync(envFile);

    fs.unlinkSync(path.join(inHome.bin, 'gsd_run'));
    runPathHook(inHome, project);
    assert.ok(!fs.existsSync(envFile));
  });

  test('A14: a path with a space and an apostrophe resolves', () => {
    const project = folder("it's a project");
    const inProject = projectInstall(project);
    runPathHook(userInstall(), project);
    assert.equal(resolved(), launcherIn(inProject.bin));
  });
});
