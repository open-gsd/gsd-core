'use strict';

// Scratch merge-ref repository with a stale pull_request base pin (#6951).

const fs = require('node:fs');
const path = require('node:path');

const { cleanup, createTempDir } = require('../helpers.cjs');
const { gitOrThrow, GIT_FIXTURE_TIMEOUT_MS } = require('./git-fixture.cjs');

/**
 * B0 (`seed`, the pin) -> B1 (`baseOnly`, landed on next) and a PR (`pr`) forked at B0;
 * HEAD is the detached merge of the PR onto B1, and next exists only as origin/next.
 * File maps are `{ repoRelativePath: content }`.
 * `branch` is the base branch name (default `next`); it exists only as origin/<branch>.
 * `baseOnlyTrailer`, when set, is added to B1's commit message as its own paragraph.
 */
function makeStalePinRepo(t, { seed, baseOnly, pr, baseOnlyTrailer, branch = 'next' }) {
  const root = createTempDir('gsd-stale-pin-');
  t.after(() => cleanup(root));
  const git = (...args) => gitOrThrow(
    ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.autocrlf=false', ...args],
    { cwd: root, timeoutMs: GIT_FIXTURE_TIMEOUT_MS },
  ).trim();
  const commit = (files, ...messages) => {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    git('add', '-A');
    git('commit', '-q', '--allow-empty', ...messages.flatMap((m) => ['-m', m]));
    return git('rev-parse', 'HEAD');
  };

  git('init', '-q', '-b', branch);
  const b0 = commit(seed, 'B0: the pin');
  git('checkout', '-q', '-b', 'pr');
  commit(pr, 'the PR');
  git('checkout', '-q', branch);
  const b1 = commit(baseOnly, 'B1: base-only', ...(baseOnlyTrailer ? [baseOnlyTrailer] : []));
  git('checkout', '-q', '--detach', b1);
  git('merge', '-q', '--no-ff', '--no-edit', 'pr');
  git('update-ref', `refs/remotes/origin/${branch}`, b1);
  git('branch', '-q', '-D', branch, 'pr');
  return { root, b1, env: { GSD_EMITTED_BASE: b0, GITHUB_BASE_REF: branch } };
}

module.exports = { makeStalePinRepo };
