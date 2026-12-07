'use strict';

// #5583: the nest-rule static check flags a surface that lacks the rule, bounded at a 200-character gap.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup } = require('./helpers.cjs');

// Loaded inside each test so a tree without the lint fails an assertion, not the file load.
const LINT = path.join(__dirname, '..', 'scripts', 'static-checks', 'insert-nest-rule.cjs');
const lint = () => {
  assert.ok(fs.existsSync(LINT), 'scripts/static-checks/insert-nest-rule.cjs exists');
  return require(LINT);
};

test('a surface without the rule, and a missing surface, are flagged', (t) => {
  const dir = createTempDir('nest-rule-');
  t.after(() => cleanup(dir));
  const [good, bad, gone] = lint().SURFACES;
  for (const rel of [good, bad]) fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  // Fixtures are line 32 of commands/gsd/phase.md: the table row at this head (good) and on origin/next before #5583 (bad).
  fs.writeFileSync(path.join(dir, good), '| --insert | Insert decimal phase (e.g., 72.1) after specified phase; after a decimal phase it nests by default (15.2 -> 15.2.1), `--sibling` joins the parent level (15.3); bracket phase ids refuse a nested insert after a decimal phase (use `--sibling`) | insert-phase |\n');
  fs.writeFileSync(path.join(dir, bad), '| --insert | Insert decimal phase (e.g., 72.1) after specified phase | insert-phase |\n');
  assert.deepEqual(lint().scan(dir, [good, bad, gone]), [bad, gone]);
  assert.deepEqual(lint().run({ root: dir }).map((f) => f.file), lint().SURFACES.filter((rel) => rel !== good));
});

test('a surface with only the bracket clause is flagged', (t) => {
  const dir = createTempDir('nest-rule-');
  t.after(() => cleanup(dir));
  fs.writeFileSync(path.join(dir, 'only-bracket.md'), 'bracket phase ids refuse a nested insert after a decimal phase (use `--sibling`)\n');
  fs.writeFileSync(path.join(dir, 'no-join.md'), 'it nests by default; bracket phase ids refuse a nested insert after a decimal phase (use `--sibling`)\n');
  assert.deepEqual(lint().scan(dir, ['only-bracket.md', 'no-join.md']), ['only-bracket.md', 'no-join.md']);
});

test('each 200-character gap allows 199 and 200 and refuses 201', () => {
  const { NEST_RULE } = lint();
  const text = (a, b) => `bracket${'x'.repeat(a)}decimal phase${'x'.repeat(b)}--sibling`;
  for (const n of [199, 200]) {
    assert.ok(NEST_RULE.test(text(n, 0)));
    assert.ok(NEST_RULE.test(text(0, n)));
  }
  assert.ok(!NEST_RULE.test(text(201, 0)));
  assert.ok(!NEST_RULE.test(text(0, 201)));
});
