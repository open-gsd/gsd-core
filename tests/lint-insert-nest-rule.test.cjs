'use strict';

// #5583: the nest-rule lint flags a surface that lacks the rule, bounded at a 200-character gap.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');

// Loaded inside each test so a tree without the lint fails an assertion, not the file load.
const LINT = path.join(__dirname, '..', 'scripts', 'lint-insert-nest-rule.cjs');
const lint = () => {
  assert.ok(fs.existsSync(LINT), 'scripts/lint-insert-nest-rule.cjs exists');
  return require(LINT);
};

test('a surface without the rule, and a missing surface, are flagged', (t) => {
  const dir = createTempDir('nest-rule-');
  t.after(() => cleanup(dir));
  const [good, bad, gone] = lint().SURFACES;
  for (const rel of [good, bad]) fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, good), 'Bracket ids refuse; after a decimal phase use --sibling.\n');
  fs.writeFileSync(path.join(dir, bad), 'Insert a phase.\n');
  assert.deepEqual(lint().scan(dir, [good, bad, gone]), [bad, gone]);
});

test('the rule allows a 200-character gap and refuses 201', () => {
  const { NEST_RULE } = lint();
  const text = (n) => `bracket${'x'.repeat(n)}decimal phase${'x'.repeat(n)}--sibling`;
  assert.ok(NEST_RULE.test(text(200)));
  assert.ok(!NEST_RULE.test(text(201)));
});
