'use strict';

/**
 * insert-nest-rule: every surface that documents `/gsd-phase --insert` must state
 * the nest rule (#5583): after a decimal phase the insert nests, `--sibling` joins
 * the parent level, and bracket phase ids refuse the nested form.
 *
 * A static check of repo content (ADR-6315 item 19), run by scripts/run-static-checks.cjs.
 * Detection only: it never edits a surface.
 */

const fs = require('node:fs');
const path = require('node:path');

const NEST_RULE = /bracket[^\n]{0,200}decimal phase[^\n]{0,200}--sibling/i;
const CLAUSES = [NEST_RULE, /nest(?:s|ed) by default|default nests/i, /parent level|peer 15\.3/i];
// Hand-written, not generated (ADR-6315 AC4 asks for a gen-*.cjs --check where one is possible): the ten surfaces are
// prose in three formats (a workflow, command and skill text, docs pages) that each word the one rule in their own
// sentence, so no single generated sentence fits them all; this check pins that each one states it.
const SURFACES = [
  'gsd-core/workflows/insert-phase.md',
  'commands/gsd/phase.md',
  'skills/gsd-phase/SKILL.md',
  'pi/package-skills/gsd-phase/SKILL.md',
  'gsd-core/workflows/help/modes/full.md',
  'gsd-core/workflows/help/modes/full.compact.md',
  'docs/COMMANDS.md',
  'docs/USER-GUIDE.md',
  'docs/FEATURES.md',
  'docs/features/phase-management.md',
];

/** Surfaces under `root` whose text lacks the nest rule (a missing file counts as lacking it). */
function scan(root, surfaces = SURFACES) {
  return surfaces.filter((rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return true;
    const text = fs.readFileSync(abs, 'utf8');
    return !CLAUSES.every((clause) => clause.test(text));
  });
}

module.exports = {
  name: 'insert-nest-rule',
  NEST_RULE,
  SURFACES,
  scan,
  run: ({ root }) => scan(root).map((file) => ({
    file,
    line: 0,
    message: 'does not state the nest rule (#5583): after a decimal phase the insert nests, `--sibling` joins the parent level, and bracket phase ids refuse the nested form',
  })),
};
