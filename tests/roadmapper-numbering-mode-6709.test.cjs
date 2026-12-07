// allow-test-rule: source-text-is-the-product agent .md instruction surface see #1205
// The roadmapper agent definition and the new-milestone spawn prompt ARE the deployed behavior: when the
// agent's standing "Starting number" rule contradicts the numbering mode the spawn prompt hands it, which
// one the model follows is left to chance (#6709). These tests pin that the rule defers to the mode, in
// every variant of the agent, and that it agrees with the new-milestone default.
'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const VARIANTS = {
  full: path.join(ROOT, 'agents', 'gsd-roadmapper.md'),
  compact: path.join(ROOT, 'agents', 'gsd-roadmapper.compact.md'),
  pi: path.join(ROOT, 'pi', 'package-agents', 'gsd-roadmapper.md'),
};
const NEW_MILESTONE = path.join(ROOT, 'gsd-core', 'workflows', 'new-milestone.md');

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

/** The starting-number rule: from its `Starting number` label to the end of its paragraph or list. */
function startingNumberRule(text) {
  const at = text.indexOf('Starting number');
  assert.notEqual(at, -1, 'the agent must state a Starting number rule');
  const rest = text.slice(at);
  const end = rest.search(/\n\n|\n#/);
  return (end === -1 ? rest : rest.slice(0, end)).replace(/\s+/g, ' ').trim();
}

describe('#6709 the roadmapper starting-number rule defers to the spawn prompt numbering mode', () => {
  for (const [name, file] of Object.entries(VARIANTS)) {
    const rule = () => startingNumberRule(read(file));

    test(`${name}: does not state an unconditional "new milestone starts at 1"`, () => {
      // Sentences that name --reset-phase-numbers are the conditional exception; everything else must not say it.
      const unconditional = rule().replace(/[^.;]*--reset-phase-numbers[^.;]*/g, '');
      assert.doesNotMatch(unconditional, /new milestone[^.;]*\b(?:re)?(?:start|begin)s? (?:at|from|with) (?:phase )?(?:1|one)\b/i);
    });

    test(`${name}: defers to the numbering mode in the spawn prompt`, () => {
      assert.match(rule(), /numbering mode in (?:your|the) spawn prompt|numbering mode in it/i);
      assert.match(rule(), /--reset-phase-numbers/);
    });

    test(`${name}: states the defaults (new project -> 1, new milestone -> last + 1, continuing -> last + 1)`, () => {
      const r = rule();
      assert.match(r, /new project[^.;]*\bPhase 1\b/i);
      assert.match(r, /new milestone[^.;]*last[^.;]*(?:\+ ?1|plus one|next)/i);
      assert.match(r, /continuing milestone[^.;]*last ?\+ ?1/i);
    });
  }

  test('the three variants state the same rule once whitespace and list markers are normalized', () => {
    const norm = (s) => s.replace(/^[-*]\s+/gm, '').replace(/[`*_]/g, '').replace(/[^a-z0-9+]+/gi, ' ').trim().toLowerCase();
    const [full, compact, pi] = Object.values(VARIANTS).map((f) => norm(startingNumberRule(read(f))));
    assert.equal(pi, full, 'the pi package copy must match the full agent');
    // The compact variant is a condensed rewrite; it must carry the same three decisions.
    for (const needle of ['spawn prompt', 'reset phase numbers', 'new project', 'new milestone', 'continuing milestone']) {
      assert.ok(compact.includes(needle), `compact rule is missing "${needle}"`);
      assert.ok(full.includes(needle), `full rule is missing "${needle}"`);
    }
  });

  test('the new-milestone spawn prompt agrees: --reset-phase-numbers starts at Phase 1, default continues', () => {
    const text = read(NEW_MILESTONE);
    assert.match(text, /`--reset-phase-numbers` → start at Phase 1/);
    assert.match(text, /default behavior → continue from the previous milestone's last phase number/);
    for (const file of Object.values(VARIANTS)) {
      const r = startingNumberRule(read(file));
      assert.match(r, /--reset-phase-numbers[^.;]*then (?:start at )?Phase 1/i);
    }
  });
});
