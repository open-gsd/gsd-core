'use strict';

/**
 * #6388: the STATE.md section-read block plan execution ships once, in
 * gsd-core/references/executor-state-sections.md, as the real-bash integration test reads it.
 * What the Markdown must say around it (the include sites, the rules, the spawn prompts) is the
 * `executor-state-sections` text contract in scripts/static-checks/text-contracts/.
 */

/** The reference that holds the block. */
const REFERENCE_PATH = 'gsd-core/references/executor-state-sections.md';

/** The block's first line: its opening comment. */
const BLOCK_START = '# #6388: load only the STATE.md sections execution uses (Current Position, Decisions, Blockers), never the whole file.';
/** The block's last line: the continuation of its printf. */
const BLOCK_END_PREFIX = '  "$STATE_STATUS" ';

/**
 * The read block as shipped: from its opening comment through the line that ends its printf.
 * Returns null when the file does not carry exactly one such block.
 */
function stateSectionBlock(content) {
  const lines = content.split('\n');
  const starts = lines.flatMap((l, i) => (l === BLOCK_START ? [i] : []));
  if (starts.length !== 1) return null;
  const end = lines.findIndex((l, i) => i > starts[0] && l.startsWith(BLOCK_END_PREFIX));
  if (end === -1) return null;
  return lines.slice(starts[0], end + 1).join('\n');
}

module.exports = { REFERENCE_PATH, stateSectionBlock };
