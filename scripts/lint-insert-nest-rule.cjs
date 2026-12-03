#!/usr/bin/env node
'use strict';

/**
 * lint-insert-nest-rule.cjs — every surface that documents `/gsd-phase --insert`
 * must state the nest rule (#5583): after a decimal phase the insert nests,
 * `--sibling` joins the parent level, and bracket phase ids refuse the nested form.
 *
 * Detection only: this lint never edits a surface.
 */

const fs = require('fs');
const path = require('path');
const { ExitError, runMain } = require('./lib/cli-exit.cjs');

const ROOT = path.resolve(__dirname, '..');
const NEST_RULE = /bracket[^\n]{0,200}decimal phase[^\n]{0,200}--sibling/i;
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
function scan(root = ROOT, surfaces = SURFACES) {
  return surfaces.filter((rel) => {
    const abs = path.join(root, rel);
    return !fs.existsSync(abs) || !NEST_RULE.test(fs.readFileSync(abs, 'utf8'));
  });
}

function main() {
  const missing = scan();
  if (missing.length > 0) {
    throw new ExitError(
      1,
      'lint-insert-nest-rule: these surfaces do not state the nest rule (#5583): after a decimal phase\n' +
        'the insert nests, `--sibling` joins the parent level, and bracket phase ids refuse the nested form:\n' +
        missing.map((m) => `  ${m}`).join('\n'),
    );
  }
  console.log(`ok lint-insert-nest-rule: ${SURFACES.length} surface(s) state the nest rule`);
}

module.exports = { NEST_RULE, SURFACES, scan };

if (require.main === module) runMain(main);
