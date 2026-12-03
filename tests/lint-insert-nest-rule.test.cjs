'use strict';

// #5583: the nest-rule lint flags a surface that lacks the rule and passes the live tree.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { scan, SURFACES } = require('../scripts/lint-insert-nest-rule.cjs');

test('the live tree states the nest rule on every surface', () => {
  assert.deepEqual(scan(), []);
});

test('a surface without the rule, and a missing surface, are flagged', (t) => {
  const dir = createTempDir('nest-rule-');
  t.after(() => cleanup(dir));
  const [good, bad, gone] = SURFACES;
  for (const rel of [good, bad]) fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, good), 'Bracket ids refuse; after a decimal phase use --sibling.\n');
  fs.writeFileSync(path.join(dir, bad), 'Insert a phase.\n');
  assert.deepEqual(scan(dir, [good, bad, gone]), [bad, gone]);
});
