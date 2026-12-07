'use strict';

/**
 * Git, file and evidence helpers of the tdd review checkpoint and evaluation-scope tests.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { subjectsOccurOnHead: subjectsOccurEvidence } = require('../../gsd-core/bin/lib/gate-evaluation-scope.cjs');
const { gitOrThrow, GIT_FIXTURE_TIMEOUT_MS } = require('./git-fixture.cjs');
const { isolatedEnv } = require('./isolated-env.cjs');
const { createTempGitProject } = require('../helpers.cjs');

const PHASE = '.planning/phases/01-x';
const SUMMARY = `${PHASE}/01-01-SUMMARY.md`;

function git(dir, ...args) {
  return gitOrThrow(
    ['-c', 'user.name=gate-test', '-c', 'user.email=gate-test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
    { cwd: dir, env: isolatedEnv({ home: dir }), timeoutMs: GIT_FIXTURE_TIMEOUT_MS },
  ).trim();
}

function w(dir, rel, content) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), content);
}

function commit(dir, file, msg, content = msg) {
  w(dir, file, content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
}

const plan = (typeLines) => `---\nphase: 1\nplan: 1\n${typeLines}\n---\n# Plan\n`;

const writeTddPlan = (dir) => w(dir, `${PHASE}/01-01-PLAN.md`, plan('type: tdd'));

// The branch the squash tests merge. Returns the commit it starts from.
function startFeature(dir) {
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'feature');
  return base;
}

// The plan files on the default branch, then one commit per subject on `feature`. The caller removes `dir`.
function tddProject(subjects, { summary = true } = {}) {
  const dir = createTempGitProject('gate-5354-');
  writeTddPlan(dir);
  if (summary) w(dir, SUMMARY, '# done\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'docs: plans');
  const base = startFeature(dir);
  subjects.forEach((s, i) => commit(dir, `f${i}.txt`, s));
  return { dir, base };
}

/** The boolean of `subjectsOccurOnHead`'s `found` evidence, `null` for `unreadable` (git could not answer). */
function subjectsOccurOnHead(...args) {
  const evidence = subjectsOccurEvidence(...args);
  assert.notEqual(evidence.kind, 'none');
  return evidence.kind === 'found' ? evidence.value : null;
}

module.exports = { git, w, commit, plan, tddProject, subjectsOccurOnHead, PHASE, SUMMARY, writeTddPlan, startFeature };
