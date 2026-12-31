'use strict';

/**
 * #8113: the kinds of folder that `planning.sub_repos` can list, built with real git.
 *
 * `makeRepo`, `makePlainFolder` and `makeLooseRepositoryFolder` each leave a tracked,
 * modified file `a.txt` in the folder, so that a verb which does run git there has
 * something to act on.
 */

const fs = require('node:fs');
const path = require('node:path');
const { gitOrThrow } = require('./git-fixture.cjs');

function configure(dir) {
  for (const [key, value] of [['user.name', 't'], ['user.email', 't@t'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) {
    gitOrThrow(['config', key, value], { cwd: dir });
  }
}

/** Commit the index of `dir`. The `-c` settings keep the machine and repository configuration out. */
function commit(dir, message) {
  gitOrThrow(['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message], { cwd: dir });
}

function modify(dir) {
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
}

function commitFile(dir) {
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  gitOrThrow(['add', 'a.txt'], { cwd: dir });
  commit(dir, 'first');
}

/** A repository of its own at `dir` (a `.git` folder), on branch `main`. */
function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  gitOrThrow(['init', '-q', '--initial-branch=main'], { cwd: dir });
  configure(dir);
  commitFile(dir);
  modify(dir);
  return dir;
}

/** A folder that the repository at `rootDir` tracks. */
function makePlainFolder(rootDir, name) {
  const dir = path.join(rootDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  gitOrThrow(['add', `${name}/a.txt`], { cwd: rootDir });
  commit(rootDir, `add ${name}`);
  modify(dir);
  return dir;
}

/** A folder with the repository files (HEAD, config, objects, refs) directly in it and no `.git` entry. */
function makeLooseRepositoryFolder(dir) {
  makeRepo(dir);
  const dotGit = path.join(dir, '.git');
  for (const name of fs.readdirSync(dotGit)) fs.renameSync(path.join(dotGit, name), path.join(dir, name));
  fs.rmdirSync(dotGit);
  gitOrThrow(['config', '--file', 'config', 'core.bare', 'false'], { cwd: dir });
  gitOrThrow(['config', '--file', 'config', 'core.worktree', '.'], { cwd: dir });
  return dir;
}

/** `<rootDir>/<name>` as a submodule of the repository at `rootDir` (a `.git` file). */
function makeSubmodule(rootDir, name, sourceDir) {
  makeRepo(sourceDir);
  gitOrThrow(['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', sourceDir, name], { cwd: rootDir });
  commit(rootDir, `add ${name}`);
  const dir = path.join(rootDir, name);
  configure(dir);
  modify(dir);
  return dir;
}

/** `dir` as a linked worktree (a `.git` file) of a new repository at `mainDir`. */
function makeLinkedWorktree(dir, mainDir) {
  makeRepo(mainDir);
  gitOrThrow(['worktree', 'add', '-q', '-b', 'linked', dir], { cwd: mainDir });
  modify(dir);
  return dir;
}

/** Every file below `dir` with its content: equal snapshots mean that nothing wrote there. */
function snapshotTree(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = fs.readFileSync(full).toString('base64');
    }
  };
  walk(dir);
  return out;
}

module.exports = {
  makeRepo,
  makePlainFolder,
  makeLooseRepositoryFolder,
  makeSubmodule,
  makeLinkedWorktree,
  snapshotTree,
};
