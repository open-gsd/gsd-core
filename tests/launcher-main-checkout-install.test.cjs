'use strict';

/**
 * bug-4834 (Phase 4 of #4908, ADR-4908 section 5): inside a linked worktree with no
 * `gsd-core/` of its own, `gsd_run` resolves the MAIN checkout's install before the
 * runtime config homes and before PATH, so a foreign global binary cannot shadow the
 * install the worktree belongs to.
 *
 * Every test sources the real launcher snippet in real bash against a real git
 * fixture (main checkout + linked worktree), from the directory production runs it in
 * (worktree root or a subdirectory), with RUNTIME_DIR unset. The parity test derives
 * the expected install from the real `resolveProjectContext` on the same layout.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runHook } = require('./helpers/process-seam.cjs');
const { gitOrThrow, GIT_FIXTURE_TIMEOUT_MS } = require('./helpers/git-fixture.cjs');
const { isolatedEnv, isolatedPath } = require('./helpers/isolated-env.cjs');
const { cleanup } = require('./helpers.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const SNIPPET_FILE = path.join(__dirname, '..', 'gsd-core', 'workflows', '_runtime-launcher.snippet.sh');
const SHIM = 'gsd-tools.cjs';
// The probe order within one root, mirroring the snippet's local-install arm.
const INSTALL_DIRS = ['gsd-core/bin', '.claude/gsd-core/bin', '.codex/gsd-core/bin'];

const roots = [];
after(() => { for (const r of roots) cleanup(r); });

function tmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  // realpath: macOS tmpdir is a symlink and git prints the resolved form.
  return fs.realpathSync(dir);
}

function git(cwd, args) {
  return gitOrThrow(['-c', 'user.email=t@example.test', '-c', 'user.name=t', ...args], {
    cwd, timeoutMs: GIT_FIXTURE_TIMEOUT_MS,
  });
}

/** An install whose shim prints which install answered. */
function plantInstall(root, rel = 'gsd-core/bin') {
  const file = path.join(root, rel, SHIM);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'console.log("install:" + __dirname);\n');
  return file;
}

function plantForeignGsdRun(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'gsd_run'), '#!/bin/sh\necho foreign\n', { mode: 0o755 });
}

/** main checkout (committed) + a linked worktree of it, with a nested directory in each. */
function makeRepoWithWorktree(parent) {
  const main = path.join(parent, 'main');
  fs.mkdirSync(main, { recursive: true });
  git(main, ['init', '-q']);
  git(main, ['commit', '-q', '--allow-empty', '-m', 'init']);
  const wt = path.join(parent, 'wt');
  git(main, ['worktree', 'add', '-q', wt, '-b', 'wt-branch']);
  const deep = path.join(wt, 'a', 'b', 'c');
  fs.mkdirSync(deep, { recursive: true });
  fs.mkdirSync(path.join(main, 'sub'), { recursive: true });
  return { main, wt, deep, mainSub: path.join(main, 'sub') };
}

/**
 * Source the real snippet from `cwd` and report GSD_TOOLS plus what `gsd_run` printed.
 * RUNTIME_DIR is left unset on purpose: that is the shape production uses.
 */
function runLauncher({ cwd, home, foreignDir, env = {} }) {
  const script = [
    'set -e',
    fs.readFileSync(SNIPPET_FILE, 'utf8').trim(),
    'printf "GSD_TOOLS=%s\\n" "$GSD_TOOLS"',
    'gsd_run query state.json',
  ].join('\n');
  const { path: cleanPath } = isolatedPath({ without: ['gsd_run'] });
  const pathValue = foreignDir ? `${foreignDir}${path.delimiter}${cleanPath}` : cleanPath;
  return runHook('-c', [script], {
    interpreter: 'bash',
    cwd,
    env: isolatedEnv({ home, path: pathValue, override: env }),
  });
}

function resolvedTools(r) {
  const m = /^GSD_TOOLS=(.*)$/m.exec(r.stdout);
  return m ? fs.realpathSync(m[1]) : null;
}

function ok(r) {
  assert.equal(r.exitCode, 0, `launcher exited ${r.exitCode}: ${r.stderr}`);
}

describe('bug-4834: gsd_run resolves the main checkout install before config homes and PATH', { skip: process.platform === 'win32' }, () => {
  test('linked worktree resolves the main checkout install ahead of a foreign global gsd_run', () => {
    const parent = tmp('gsd-launcher-main-');
    const { main, wt } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main);
    const foreign = path.join(parent, 'foreign-bin');
    plantForeignGsdRun(foreign);

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-'), foreignDir: foreign });

    ok(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
    assert.doesNotMatch(r.stdout, /foreign/);
  });

  test('the same holds from a depth-3 subdirectory of the linked worktree', () => {
    const parent = tmp('gsd-launcher-deep-');
    const { main, deep } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main);
    const foreign = path.join(parent, 'foreign-bin');
    plantForeignGsdRun(foreign);

    const r = runLauncher({ cwd: deep, home: tmp('gsd-launcher-home-'), foreignDir: foreign });

    ok(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
    assert.doesNotMatch(r.stdout, /foreign/);
  });

  test('a main checkout .claude install is found from a worktree', () => {
    const parent = tmp('gsd-launcher-claude-');
    const { main, wt } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main, '.claude/gsd-core/bin');

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-') });

    ok(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
  });

  test('a worktree install outranks the main checkout install', () => {
    const parent = tmp('gsd-launcher-order-');
    const { main, wt } = makeRepoWithWorktree(parent);
    plantInstall(main);
    const wtShim = plantInstall(wt);

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-') });

    ok(r);
    assert.equal(resolvedTools(r), fs.realpathSync(wtShim));
  });

  test('a main checkout install outranks a runtime config home', () => {
    const parent = tmp('gsd-launcher-vs-home-');
    const { main, wt } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main);
    const home = tmp('gsd-launcher-home-');
    plantInstall(path.join(home, '.claude'));

    const r = runLauncher({ cwd: wt, home });

    ok(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
  });

  test('a config home still wins when no checkout holds an install', () => {
    const parent = tmp('gsd-launcher-homeonly-');
    const { wt } = makeRepoWithWorktree(parent);
    const home = tmp('gsd-launcher-home-');
    const homeShim = plantInstall(path.join(home, '.claude'));
    const foreign = path.join(parent, 'foreign-bin');
    plantForeignGsdRun(foreign);

    const r = runLauncher({ cwd: wt, home, foreignDir: foreign });

    ok(r);
    assert.equal(resolvedTools(r), fs.realpathSync(homeShim));
    assert.doesNotMatch(r.stdout, /foreign/);
  });

  test('RUNTIME_DIR outranks the main checkout install', () => {
    const parent = tmp('gsd-launcher-rd-');
    const { main, wt } = makeRepoWithWorktree(parent);
    plantInstall(main);
    const runtimeDir = tmp('gsd-launcher-runtime-');
    const rdShim = plantInstall(runtimeDir);

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-'), env: { RUNTIME_DIR: runtimeDir } });

    ok(r);
    assert.equal(resolvedTools(r), fs.realpathSync(rdShim));
  });

  test('a non-git directory contributes no repo-root candidate', () => {
    const dir = tmp('gsd-launcher-nogit-');

    const r = runLauncher({ cwd: dir, home: tmp('gsd-launcher-home-') });

    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr, /gsd-tools\.cjs not found/);
    assert.doesNotMatch(r.stderr, /not found at \/gsd-core/);
  });

  test('a separate-git-dir main checkout yields no repo-root candidate (documented limit)', () => {
    const parent = tmp('gsd-launcher-sepgit-');
    const main = path.join(parent, 'main');
    fs.mkdirSync(main);
    git(main, ['init', '-q', `--separate-git-dir=${path.join(parent, 'sep.git')}`]);
    git(main, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const wt = path.join(parent, 'wt');
    git(main, ['worktree', 'add', '-q', wt, '-b', 'wt-branch']);
    plantInstall(main);

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-') });

    assert.notEqual(r.exitCode, 0, 'the snippet must not invent a root it cannot derive');
    assert.match(r.stderr, /gsd-tools\.cjs not found/);
  });

  test('a main checkout path with spaces resolves', () => {
    const parent = tmp('gsd-launcher-space-');
    const spaced = path.join(parent, 'Mini Me');
    fs.mkdirSync(spaced);
    const { main, wt } = makeRepoWithWorktree(spaced);
    const mainShim = plantInstall(main);

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-') });

    ok(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
  });

  test('a main checkout resolves its own install from its root and a subdirectory', () => {
    const parent = tmp('gsd-launcher-self-');
    const { main, mainSub } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main);

    for (const cwd of [main, mainSub]) {
      const r = runLauncher({ cwd, home: tmp('gsd-launcher-home-') });
      ok(r);
      assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
    }
  });
});

describe('bug-4834: the snippet and resolveProjectContext agree on the install location per layout', { skip: process.platform === 'win32' }, () => {
  /** First install under worktreeRoot, then under repoRoot, the order ADR-4908 section 5 fixes. */
  function expectedFromResolver(cwd) {
    const ctx = resolveProjectContext(cwd);
    for (const root of [ctx.worktreeRoot, ctx.repoRoot]) {
      for (const rel of INSTALL_DIRS) {
        const file = path.join(root, rel, SHIM);
        if (fs.existsSync(file)) return fs.realpathSync(file);
      }
    }
    return null;
  }

  function layouts() {
    const parent = tmp('gsd-launcher-parity-');
    const { main, wt, deep, mainSub } = makeRepoWithWorktree(parent);
    const bare = tmp('gsd-launcher-parity-nogit-');
    return [
      { name: 'main root, install in main', cwd: main, plant: [[main, 'gsd-core/bin']] },
      { name: 'main subdirectory', cwd: mainSub, plant: [[main, '.claude/gsd-core/bin']] },
      { name: 'linked root, install only in main', cwd: wt, plant: [[main, 'gsd-core/bin']] },
      { name: 'linked subdirectory, install only in main .codex', cwd: deep, plant: [[main, '.codex/gsd-core/bin']] },
      { name: 'linked root, both installed', cwd: wt, plant: [[main, 'gsd-core/bin'], [wt, '.claude/gsd-core/bin']] },
      { name: 'non-git directory, nothing installed', cwd: bare, plant: [] },
    ];
  }

  for (const layout of layouts()) {
    test(`layout: ${layout.name}`, () => {
      for (const [root, rel] of layout.plant) plantInstall(root, rel);
      const expected = expectedFromResolver(layout.cwd);

      const r = runLauncher({ cwd: layout.cwd, home: tmp('gsd-launcher-home-') });

      if (expected === null) {
        assert.notEqual(r.exitCode, 0);
      } else {
        ok(r);
        assert.equal(resolvedTools(r), expected);
      }
    });
  }
});
