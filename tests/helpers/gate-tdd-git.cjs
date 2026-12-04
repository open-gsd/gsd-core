'use strict';

/**
 * Shared git and file helpers of the tdd review checkpoint test files
 * (gate-tdd-review-checkpoint-hardening.test.cjs and its .process.test.cjs sibling).
 */

const fs = require('node:fs');
const path = require('node:path');
const { gitOrThrow } = require('./git-fixture.cjs');
const { isolatedEnv } = require('./isolated-env.cjs');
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

module.exports = { git, w, PHASE, SEAL, sha, sealOf };
