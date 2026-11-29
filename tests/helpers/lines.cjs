'use strict';
const assert = require('node:assert/strict');
const { scanFencedBlocks } = require('../../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
// Lines [from, to] of a workflow region, inclusive: first line containing `from`, first later
// line trimmed === `to`.
// Used by tests/code-review-fix-pipeline-regression.test.cjs; throws on a missing marker.
function lines(src, from, to) {
  const l = splitLines(src);
  const a = l.findIndex((x) => x.includes(from));
  if (a < 0) throw new Error(`marker "${from}" not found`);
  const b = l.findIndex((x, k) => k >= a && x.trim() === to);
  if (b < 0) throw new Error(`end "${to}" not found`);
  return l.slice(a, b + 1).join('\n');
}

/** Slice the workflow text of a single <step name="...">…</step> region. */
function stepRegion(src, name) {
  const open = src.indexOf(`<step name="${name}">`);
  assert.notStrictEqual(open, -1, `step "${name}" not found in workflow`);
  const close = src.indexOf('</step>', open);
  assert.notStrictEqual(close, -1, `step "${name}" has no closing </step>`);
  return src.slice(open, close + '</step>'.length);
}

// Extract the bash fence out of a named <step>, so a test can RUN it rather than grep it.
// The fence scan is scanFencedBlocks, the one owner of the fence grammar.
function stepFence(src, name) {
  const open = src.indexOf(`<step name="${name}">`);
  assert.notStrictEqual(open, -1, `step "${name}" not found`);
  const close = src.indexOf('</step>', open);
  assert.notStrictEqual(close, -1, `step "${name}" has no closing </step>`);
  const stepLines = splitLines(src.slice(open, close));
  const block = scanFencedBlocks(stepLines).find((b) => b.closeLineIdx !== -1 && b.infoString === 'bash');
  assert.ok(block, `step "${name}" carries no bash fence`);
  return stepLines.slice(block.openLineIdx + 1, block.closeLineIdx).join('\n');
}

module.exports = Object.assign(lines, { stepRegion, stepFence });
