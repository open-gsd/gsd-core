'use strict';

/**
 * Shared git and file helpers of the tdd review checkpoint test files
 * (gate-tdd-review-checkpoint-hardening.test.cjs and its .process.test.cjs sibling).
 */

const fs = require('node:fs');
const path = require('node:path');
const { gitOrThrow } = require('./git-fixture.cjs');
const { isolatedEnv } = require('./isolated-env.cjs');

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

module.exports = { git, w };
