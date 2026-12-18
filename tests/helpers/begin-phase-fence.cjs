'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { scanFencedBlocks } = require('../../gsd-core/bin/lib/markdown-sectionizer.cjs');

const EXECUTE_PHASE = path.join(__dirname, '..', '..', 'gsd-core', 'workflows', 'execute-phase.md');

/** The bash of execute-phase.md's `state.begin-phase` fence, with `{phase_number}` set to 01. */
function beginPhaseFence() {
  const lines = splitLines(fs.readFileSync(EXECUTE_PHASE, 'utf8'));
  const hit = scanFencedBlocks(lines).find((b) => b.closeLineIdx !== -1
    && lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n').includes('state.begin-phase'));
  assert.ok(hit, 'the begin-phase block must still call state.begin-phase in a fence');
  return lines.slice(hit.openLineIdx + 1, hit.closeLineIdx).join('\n').replaceAll('{phase_number}', '01');
}

module.exports = { beginPhaseFence };
