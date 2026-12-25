'use strict';

// #7304: REVIEW-FIX.md may already exist when gsd-code-fixer writes it. The host refuses a Write over a file the agent has
// not Read, so every copy of the fixer tells it to Read first and to report a refused Write.

const COPIES = ['agents/gsd-code-fixer.md', 'agents/gsd-code-fixer.compact.md', 'pi/package-agents/gsd-code-fixer.md'];
const READ_FIRST = 'If REVIEW-FIX.md exists, Read it first, then Write over it.';
const REPORT_REFUSAL = 'If the Write is refused or fails, return its error as your result, never success.';

module.exports = {
  id: 'fixer-read-before-write',
  issue: '#7304',
  copies: COPIES,
  guarded: [READ_FIRST, REPORT_REFUSAL],
  check(ctx) {
    for (const rel of COPIES) {
      ctx.doc(rel)
        .has(READ_FIRST, `${rel} must tell the fixer to Read an existing REVIEW-FIX.md before it writes`)
        .has(REPORT_REFUSAL, `${rel} must tell the fixer to report a refused Write`);
    }
  },
};
