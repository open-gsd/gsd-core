'use strict';

/**
 * Git and file helpers of the tdd review checkpoint hardening test.
 */

const fs = require('node:fs');
const path = require('node:path');
const { gitOrThrow, GIT_FIXTURE_TIMEOUT_MS } = require('./git-fixture.cjs');
const { isolatedEnv } = require('./isolated-env.cjs');
const { createTempGitProject, createTempDir, cleanup } = require('../helpers.cjs');
const { platformSkip } = require('./bash-probe.cjs');

const PHASE = '.planning/phases/01-x';
const SUMMARY = `${PHASE}/01-01-SUMMARY.md`;

function gitWithEnv(dir, override, ...args) {
  return gitOrThrow(
    ['-c', 'user.name=gate-test', '-c', 'user.email=gate-test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
    { cwd: dir, env: isolatedEnv({ home: dir, override }), timeoutMs: GIT_FIXTURE_TIMEOUT_MS },
  ).trim();
}

const git = (dir, ...args) => gitWithEnv(dir, {}, ...args);

// A commit at a set committer date, with the message stored verbatim.
const commitDated = (dir, date, message, ...flags) => gitWithEnv(dir, { GIT_COMMITTER_DATE: date }, 'commit', '-q', ...flags, '--cleanup=verbatim', '-m', message);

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
function tddProject(subjects) {
  const dir = createTempGitProject('gate-5354-');
  writeTddPlan(dir);
  w(dir, SUMMARY, '# done\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'docs: plans');
  const base = startFeature(dir);
  subjects.forEach((s, i) => commit(dir, `f${i}.txt`, s));
  return { dir, base };
}

// A `skip` value: false when the temp file system records creation times, else the announced reason.
function skipWithoutBirthTime() {
  const dir = createTempDir('gate-5354-birth-');
  const born = fs.statSync(dir).birthtimeMs;
  cleanup(dir);
  // Announced under its own title: the default one names bash-block tests.
  return born > 0 ? false : platformSkip('no file creation time on this file system', (reason) =>
    require('node:test').test(`TDD Audit creation-time tests skipped on this host: ${reason}`, { skip: reason }, () => {}));
}

module.exports = { skipWithoutBirthTime, git, commitDated, w, commit, plan, tddProject, writeTddPlan, PHASE, SUMMARY };
