'use strict';

/**
 * bug-4834 (Phase 4 of #4908, ADR-4908 section 5): inside a linked worktree with no
 * `gsd-core/` of its own, `gsd_run` resolves the MAIN checkout's install before the
 * runtime config homes and before PATH, so a foreign global binary cannot shadow the
 * install a worktree belongs to.
 *
 * Every test sources the real launcher snippet in real bash against a real git
 * fixture (main checkout + linked worktree), from the directory production runs it in
 * (worktree root or a subdirectory), with RUNTIME_DIR unset. The parity tests derive
 * the expected install from the real `resolveProjectContext` on the same layout.
 * Each test builds its own fixture: no layout inherits another's planted installs.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const { runHook } = require('./helpers/process-seam.cjs');
const { gitOrThrow, GIT_FIXTURE_TIMEOUT_MS } = require('./helpers/git-fixture.cjs');
const { isolatedEnv, isolatedPath } = require('./helpers/isolated-env.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

const SNIPPET_FILE = path.join(__dirname, '..', 'gsd-core', 'workflows', '_runtime-launcher.snippet.sh');
const SHIM = 'gsd-tools.cjs';
// The probe order within one root, as an independent statement of ADR-4908 section 5.
const INSTALL_DIRS = ['gsd-core/bin', '.claude/gsd-core/bin', '.codex/gsd-core/bin'];
// Seeded: the property below must replay the same cases on every run.
const PROPERTY_SEED = 4908;

const roots = [];
after(() => { for (const r of roots) cleanup(r); });

function tmp(prefix) {
  // realpath: macOS tmpdir is a symlink and git prints the resolved form.
  const dir = fs.realpathSync(createTempDir(prefix));
  roots.push(dir);
  return dir;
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

/** A directory holding a foreign `gsd_run` that prints `foreign` and never proves identity. */
function foreignBin(parent) {
  const dir = path.join(parent, 'foreign-bin');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'gsd_run'), '#!/bin/sh\necho foreign\n', { mode: 0o755 });
  return dir;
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
 * `errexit` lists the shell options a caller may have set before sourcing it.
 */
function runLauncher({ cwd, home, foreignDir, env = {}, shellOptions = [], interpreter = 'bash' }) {
  const script = [
    'set -e',
    ...shellOptions,
    fs.readFileSync(SNIPPET_FILE, 'utf8').trim(),
    'printf "GSD_TOOLS=%s\\n" "$GSD_TOOLS"',
    'gsd_run query state.json',
  ].join('\n');
  const { path: cleanPath } = isolatedPath({ without: ['gsd_run'] });
  const pathValue = foreignDir ? `${foreignDir}${path.delimiter}${cleanPath}` : cleanPath;
  return runHook('-c', [script], {
    interpreter,
    cwd,
    env: isolatedEnv({ home, path: pathValue, override: env }),
  });
}

function resolvedTools(r) {
  const m = /^GSD_TOOLS=(.*)$/m.exec(r.stdout);
  return m ? fs.realpathSync(m[1]) : null;
}

function assertExitedZero(r) {
  assert.equal(r.exitCode, 0, `launcher exited ${r.exitCode}: ${r.stderr}`);
}

// Windows Git Bash ignores the exec bit on the extension-less stubs these fixtures use; the sibling
// resolver suite (tests/runtime-launcher-parity.test.cjs) skips its bash-snippet tests the same way.
const POSIX_ONLY = { skip: process.platform === 'win32' };

// zsh is macOS's default login shell, so it is the shell a macOS user's Bash tool pastes the
// snippet into; its word splitting and `for` semantics differ from bash.
const ZSH_AVAILABLE = process.platform !== 'win32' && runHook('-c', ['exit 0'], { interpreter: 'zsh' }).exitCode === 0;
// dash is /bin/sh on Debian and Ubuntu, the shell the snippet meets there.
const DASH_AVAILABLE = process.platform !== 'win32' && runHook('-c', ['exit 0'], { interpreter: 'dash' }).exitCode === 0;

/**
 * A `git` that appends its argv to a log and then runs the real one. The directory is put first
 * on PATH (as `foreignDir`), and the stub drops it from PATH before it execs, so the real git runs.
 */
function recordingGit(parent) {
  const dir = path.join(parent, 'recording-bin');
  const log = path.join(parent, 'git-calls.log');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(log, '');
  const stub = `#!/bin/sh\necho "$@" >> '${log}'\nPATH="\${PATH#'${dir}':}"\nexec git "$@"\n`;
  fs.writeFileSync(path.join(dir, 'git'), stub, { mode: 0o755 });
  return { dir, log };
}

function readLog(log) {
  return fs.readFileSync(log, 'utf8');
}

describe('bug-4834: gsd_run resolves the main checkout install before config homes and PATH', POSIX_ONLY, () => {
  test('linked worktree resolves the main checkout install ahead of a foreign global gsd_run', () => {
    const parent = tmp('gsd-launcher-main-');
    const { main, wt } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main);

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-'), foreignDir: foreignBin(parent) });

    assertExitedZero(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
    assert.doesNotMatch(r.stdout, /foreign/);
  });

  test('the same holds from a depth-3 subdirectory of the linked worktree', () => {
    const parent = tmp('gsd-launcher-deep-');
    const { main, deep } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main);

    const r = runLauncher({ cwd: deep, home: tmp('gsd-launcher-home-'), foreignDir: foreignBin(parent) });

    assertExitedZero(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
    assert.doesNotMatch(r.stdout, /foreign/);
  });

  test('a main checkout .claude install is found from a worktree', () => {
    const parent = tmp('gsd-launcher-claude-');
    const { main, wt } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main, '.claude/gsd-core/bin');

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-') });

    assertExitedZero(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
  });

  test('zsh resolves the main checkout install from a worktree subdirectory', { skip: !ZSH_AVAILABLE }, () => {
    const parent = tmp('gsd-launcher-zsh-');
    const { main, deep } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main, '.claude/gsd-core/bin');

    const r = runLauncher({
      cwd: deep, home: tmp('gsd-launcher-home-'), foreignDir: foreignBin(parent), interpreter: 'zsh',
    });

    assertExitedZero(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
    assert.doesNotMatch(r.stdout, /foreign/);
  });

  test('a worktree install outranks the main checkout install', () => {
    const parent = tmp('gsd-launcher-order-');
    const { main, wt } = makeRepoWithWorktree(parent);
    plantInstall(main);
    const wtShim = plantInstall(wt);

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-') });

    assertExitedZero(r);
    assert.equal(resolvedTools(r), fs.realpathSync(wtShim));
  });

  test('a main checkout install outranks a runtime config home', () => {
    const parent = tmp('gsd-launcher-vs-home-');
    const { main, wt } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main);
    const home = tmp('gsd-launcher-home-');
    plantInstall(path.join(home, '.claude'));

    const r = runLauncher({ cwd: wt, home });

    assertExitedZero(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
  });

  test('a config home still wins when no checkout holds an install', () => {
    const parent = tmp('gsd-launcher-homeonly-');
    const { wt } = makeRepoWithWorktree(parent);
    const home = tmp('gsd-launcher-home-');
    const homeShim = plantInstall(path.join(home, '.claude'));

    const r = runLauncher({ cwd: wt, home, foreignDir: foreignBin(parent) });

    assertExitedZero(r);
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

    assertExitedZero(r);
    assert.equal(resolvedTools(r), fs.realpathSync(rdShim));
  });

  test('a non-git directory contributes no repo-root candidate', () => {
    const r = runLauncher({ cwd: tmp('gsd-launcher-nogit-'), home: tmp('gsd-launcher-home-') });

    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr, /gsd-tools\.cjs not found/);
    assert.doesNotMatch(r.stderr, /not found at \/gsd-core/);
  });

  test('a non-git directory still reaches the not-found error under an errexit-inheriting shell', () => {
    // POSIX mode makes bash inherit `set -e` into command substitutions, as dash does: the
    // failing `git worktree list` inside the main-root derivation must not abort the caller silently.
    const r = runLauncher({
      cwd: tmp('gsd-launcher-nogit-posix-'),
      home: tmp('gsd-launcher-home-'),
      shellOptions: ['set -o posix'],
    });

    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr, /gsd-tools\.cjs not found/);
  });

  test('a separate-git-dir main checkout resolves through the entry git lists first, as the resolver does', () => {
    const parent = tmp('gsd-launcher-sepgit-');
    const main = path.join(parent, 'main');
    fs.mkdirSync(main);
    git(main, ['init', '-q', `--separate-git-dir=${path.join(parent, 'sep.git')}`]);
    git(main, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const wt = path.join(parent, 'wt');
    git(main, ['worktree', 'add', '-q', wt, '-b', 'wt-branch']);
    const mainShim = plantInstall(main);
    // Which path git prints first for this layout depends on the git version: the working tree
    // on some, the git directory on others. Both sides must follow that same entry.
    const first = /^worktree (.*)$/m.exec(git(wt, ['worktree', 'list', '--porcelain']))[1];
    assert.equal(resolveProjectContext(wt).repoRoot, first);

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-') });

    if (first === main) {
      assertExitedZero(r);
      assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
    } else {
      assert.notEqual(r.exitCode, 0, 'a git directory holds no install, so nothing resolves');
      assert.match(r.stderr, /gsd-tools\.cjs not found/);
    }
  });

  test('a nonexistent RUNTIME_DIR reaches the not-found error', () => {
    const r = runLauncher({
      cwd: tmp('gsd-launcher-badrd-'), home: tmp('gsd-launcher-home-'), env: { RUNTIME_DIR: '/nonexistent/gsd-launcher-rd' },
    });

    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr, /gsd-tools\.cjs not found/);
  });

  test('a non-git directory still reaches the not-found error under set -o pipefail', () => {
    const r = runLauncher({
      cwd: tmp('gsd-launcher-nogit-pipefail-'), home: tmp('gsd-launcher-home-'), shellOptions: ['set -o pipefail'],
    });

    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr, /gsd-tools\.cjs not found/);
  });

  test('git is not asked for the worktree list when the worktree root already holds an install', () => {
    const parent = tmp('gsd-launcher-lazy-');
    const { main, wt } = makeRepoWithWorktree(parent);
    plantInstall(main);
    const wtShim = plantInstall(wt);
    const { dir, log } = recordingGit(parent);

    const hit = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-'), foreignDir: dir });
    assertExitedZero(hit);
    assert.equal(resolvedTools(hit), fs.realpathSync(wtShim));
    assert.doesNotMatch(readLog(log), /worktree list/);

    cleanup(path.join(wt, 'gsd-core'));
    const miss = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-'), foreignDir: dir });
    assertExitedZero(miss);
    assert.match(readLog(log), /worktree list/);
  });

  test('dash resolves the main checkout install from a worktree subdirectory', { skip: !DASH_AVAILABLE }, () => {
    const parent = tmp('gsd-launcher-dash-');
    const { main, deep } = makeRepoWithWorktree(parent);
    const mainShim = plantInstall(main);

    const r = runLauncher({
      cwd: deep, home: tmp('gsd-launcher-home-'), foreignDir: foreignBin(parent), interpreter: 'dash',
    });

    assertExitedZero(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
    assert.doesNotMatch(r.stdout, /foreign/);
  });

  test('a main checkout path with spaces resolves', () => {
    const spaced = path.join(tmp('gsd-launcher-space-'), 'Mini Me');
    fs.mkdirSync(spaced);
    const { main, wt } = makeRepoWithWorktree(spaced);
    const mainShim = plantInstall(main);

    const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-') });

    assertExitedZero(r);
    assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
  });

  test('a main checkout resolves its own install from its root and a subdirectory', () => {
    const { main, mainSub } = makeRepoWithWorktree(tmp('gsd-launcher-self-'));
    const mainShim = plantInstall(main);

    for (const cwd of [main, mainSub]) {
      const r = runLauncher({ cwd, home: tmp('gsd-launcher-home-') });
      assertExitedZero(r);
      assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
    }
  });

  test('a main checkout whose directory name holds shell metacharacters resolves from a worktree', () => {
    // Property: for any directory name drawn from characters a shell treats specially, the
    // `git worktree list` derivation keeps the path intact (quoting, no word splitting, no expansion).
    const NAME_CHARS = [...'abz09 _.-$\'&;()`"*?~!#%é', '\\'];
    const nameArb = fc
      .array(fc.constantFrom(...NAME_CHARS), { minLength: 1, maxLength: 8 })
      .map((chars) => `d${chars.join('')}`);
    fc.assert(
      fc.property(nameArb, (name) => {
        const parent = path.join(tmp('gsd-launcher-prop-'), name);
        fs.mkdirSync(parent);
        const { main, wt } = makeRepoWithWorktree(parent);
        const mainShim = plantInstall(main);

        const r = runLauncher({ cwd: wt, home: tmp('gsd-launcher-home-') });

        assertExitedZero(r);
        assert.equal(resolvedTools(r), fs.realpathSync(mainShim));
      }),
      { seed: PROPERTY_SEED, numRuns: 12 },
    );
  });
});

describe('bug-4834: the snippet and resolveProjectContext agree on the install location per layout', POSIX_ONLY, () => {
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

  // Each layout builds its own fixture, so no layout inherits another's planted installs.
  const LAYOUTS = [
    {
      name: 'main root, install in main',
      build: (p) => { const f = makeRepoWithWorktree(p); plantInstall(f.main); return f.main; },
    },
    {
      name: 'main subdirectory, install in main .claude',
      build: (p) => { const f = makeRepoWithWorktree(p); plantInstall(f.main, '.claude/gsd-core/bin'); return f.mainSub; },
    },
    {
      name: 'linked root, install only in main',
      build: (p) => { const f = makeRepoWithWorktree(p); plantInstall(f.main); return f.wt; },
    },
    {
      name: 'linked subdirectory, install only in main .codex',
      build: (p) => { const f = makeRepoWithWorktree(p); plantInstall(f.main, '.codex/gsd-core/bin'); return f.deep; },
    },
    {
      name: 'linked root, install in both (worktree .claude beats main gsd-core)',
      build: (p) => {
        const f = makeRepoWithWorktree(p);
        plantInstall(f.main);
        plantInstall(f.wt, '.claude/gsd-core/bin');
        return f.wt;
      },
    },
    {
      name: 'non-git directory, nothing installed',
      build: (p) => p,
    },
  ];

  for (const layout of LAYOUTS) {
    test(`layout: ${layout.name}`, () => {
      const cwd = layout.build(tmp('gsd-launcher-parity-'));
      const expected = expectedFromResolver(cwd);

      const r = runLauncher({ cwd, home: tmp('gsd-launcher-home-') });

      if (expected === null) {
        assert.notEqual(r.exitCode, 0);
      } else {
        assertExitedZero(r);
        assert.equal(resolvedTools(r), expected);
      }
    });
  }
});
