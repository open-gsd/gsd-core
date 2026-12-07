'use strict';

/**
 * Shared git and file helpers of the tdd review checkpoint test files
 * (gate-tdd-review-checkpoint-hardening.test.cjs and its .process.test.cjs sibling).
 */

const fs = require('node:fs');
const path = require('node:path');
const { gitOrThrow } = require('./git-fixture.cjs');
const { isolatedEnv } = require('./isolated-env.cjs');
const { createTempGitProject } = require('../helpers.cjs');
const { SEAL_FILE } = require('../../gsd-core/bin/lib/gate-tdd-review-seal.cjs');

const PHASE = '.planning/phases/01-x';
const SEAL = path.join(PHASE, SEAL_FILE);
const sha = (c) => c.repeat(40);
const sealOf = (red, green) => JSON.stringify({ plans: { '01-01': { red, green } } });

function git(dir, ...args) {
  return gitOrThrow(
    ['-c', 'user.name=gate-test', '-c', 'user.email=gate-test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, env: isolatedEnv({ home: dir }) },
  ).trim();
}

function w(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

function commit(dir, file, msg) {
  w(dir, file, msg);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
}

// The plan files on the default branch, then one commit per subject on `feature`. The caller removes `dir`.
function tddProject(subjects, { summary = true, plan = true } = {}) {
  const dir = createTempGitProject('gate-5354-');
  if (!plan) w(dir, `${PHASE}/.keep`, '');
  if (plan) w(dir, `${PHASE}/01-01-PLAN.md`, '---\nphase: 1\nplan: 1\ntype: tdd\n---\n# Plan\n');
  if (summary) w(dir, `${PHASE}/01-01-SUMMARY.md`, '# done\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'docs: plans');
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-b', 'feature');
  subjects.forEach((s, i) => commit(dir, `f${i}.txt`, s));
  return { dir, base };
}

module.exports = { git, w, commit, tddProject, PHASE, SEAL, sha, sealOf };
