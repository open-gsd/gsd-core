'use strict';

/**
 * worktree-subdir-controls.cjs (#6047, Phase 5 of #4908, ADR-4908 §6): positive controls for
 * the verb universe. The lint rule reads source; these measure behavior. Every verb that
 * `verbUniverse()` names is run from `<linked-worktree>/src/deep` and must leave the main
 * checkout byte-identical: it acts in the worktree it was started in, or it refuses.
 *
 * CONTROLS: verbs with a fixture and an expectation that the worktree changed (`acts`) or that
 * a typed refusal came back (`refuses`). EXEMPT: verbs not run, each with the reason.
 * Every other verb runs with no arguments and is held to the main-checkout invariant alone.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runGsdToolsAsync, cleanup } = require('../helpers.cjs');
const { isolatedEnv } = require('./isolated-env.cjs');
const { gitOrThrow } = require('./git-fixture.cjs');

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'gsd-test',
  GIT_AUTHOR_EMAIL: 'gsd-test@example.invalid',
  GIT_COMMITTER_NAME: 'gsd-test',
  GIT_COMMITTER_EMAIL: 'gsd-test@example.invalid',
};

/** Verbs that are not run, with the reason. A verb listed here must still be in the universe. */
const EXEMPT = Object.freeze({
  loop: 'long-running orchestration loop; it never returns to the harness',
  websearch: 'network call to a search provider',
  'init.update': 'queries the package registry',
  'from-gsd2': 'imports a foreign project tree named by an argument; no default behavior to run',
});

/**
 * Verbs run with arguments against a fixture. `seed(wt)` prepares the worktree; `expect` is
 * `acts` (the worktree changed) or `refuses` (non-zero exit, main untouched).
 */
const CONTROLS = Object.freeze({
  commit: {
    args: ['docs: control', '--files', '.planning/STATE.md'],
    seed: (wt) => write(path.join(wt, '.planning', 'STATE.md'), '# changed in the worktree\n'),
    expect: 'acts',
  },
  'config-ensure-section': {
    args: [],
    seed: (wt) => fs.rmSync(path.join(wt, '.planning', 'config.json'), { force: true }),
    expect: 'acts',
  },
  // Verbs found by the sweep to write with no arguments: each must write in the worktree.
  'dispatch-isolation': { args: [], expect: 'acts' },
  'estimate-calibrate': { args: [], expect: 'acts' },
  'generate-claude-md': { args: [], expect: 'acts' },
  'state.signal-waiting': { args: [], expect: 'acts' },
});

function write(file, body = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

/** No `timeoutMs`: with several full runs on one machine `git status` took more than 15 s, so only the seam's backstop bounds it. */
function git(args, cwd) {
  return gitOrThrow(args, { cwd, env: { ...process.env, ...GIT_ENV } }).trim();
}

/** Main checkout with tracked `.planning`, a linked worktree of it, and a sub directory in that worktree. */
function mkFixture() {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6047-controls-')));
  const gitconfig = path.join(tmp, 'gitconfig');
  fs.writeFileSync(gitconfig, '');
  GIT_ENV.GIT_CONFIG_GLOBAL = gitconfig;
  const main = path.join(tmp, 'main');
  fs.mkdirSync(main, { recursive: true });
  git(['init', '-q', '-b', 'main'], main);
  write(path.join(main, 'README.md'), '# fixture\n');
  write(path.join(main, '.planning', 'config.json'), JSON.stringify({ commit_docs: true }));
  git(['add', '-A'], main);
  git(['commit', '-q', '-m', 'init'], main);
  const wtDir = path.join(tmp, 'wt');
  git(['worktree', 'add', '-q', '-b', 'feat-a', wtDir], main);
  const wt = fs.realpathSync.native(wtDir);
  const sub = path.join(wt, 'src', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  return { tmp, main: fs.realpathSync.native(main), wt, sub, dispose: () => cleanup(tmp) };
}

/** Digest of every file under `dir` outside `.git`, as path and bytes. */
function treeDigest(dir) {
  const hash = crypto.createHash('sha256');
  (function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === '.git') continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        hash.update(`dir:${path.relative(dir, full)}\n`);
        walk(full);
      } else {
        hash.update(`file:${path.relative(dir, full)}\n`);
        hash.update(fs.readFileSync(full));
      }
    }
  })(dir);
  return hash.digest('hex');
}

/** HEAD, porcelain status and file digest of a checkout. */
function snapshot(dir) {
  return {
    head: git(['rev-parse', 'HEAD'], dir),
    status: git(['status', '--porcelain'], dir),
    files: treeDigest(dir),
  };
}

/** The argv a canonical verb name runs as: `state.update` is `state update`. */
function argvFor(verb) {
  return verb.split('.');
}

/** Run one verb from the worktree sub directory; returns the result and both snapshots. */
async function runFromSubdir(fx, verb, args = []) {
  const before = { main: snapshot(fx.main), wt: snapshot(fx.wt) };
  let result;
  try {
    result = await runGsdToolsAsync([...argvFor(verb), ...args, '--json-errors'], fx.sub, isolatedEnv({ home: fx.tmp, override: GIT_ENV }));
  } catch (err) {
    result = { success: false, exitCode: null, error: String((err && err.message) || err), thrown: true };
  }
  return { result, before, after: { main: snapshot(fx.main), wt: snapshot(fx.wt) } };
}

module.exports = { EXEMPT, CONTROLS, mkFixture, snapshot, treeDigest, runFromSubdir, argvFor };
