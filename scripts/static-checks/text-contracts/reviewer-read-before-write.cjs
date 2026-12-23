'use strict';

// #6916: REVIEW.md may already exist when gsd-code-reviewer runs (the --auto re-review loop). The host refuses a Write over
// a file the agent has not Read, so every copy of the reviewer tells it to Read first and to report a refused Write.

const { REVIEWER_COPIES: COPIES, REVIEWER_GUARDED: GUARDED, FIX_WORKFLOW, UNVERIFIED_LINE } = require('../../reviewer-copies-helpers.cjs');

module.exports = {
  id: 'reviewer-read-before-write',
  issue: '#6916',
  check(ctx) {
    // The --auto summary must name an unverified re-review; a test may not match the printed line.
    ctx.doc(FIX_WORKFLOW)
      .has(UNVERIFIED_LINE, 'present_results must print an Unverified line after a failed re-review');
    for (const rel of COPIES) {
      const [readFirst, reportRefusal] = GUARDED;
      ctx.doc(rel)
        .has(readFirst, `${rel} must tell the reviewer to Read an existing REVIEW.md before it writes`)
        .has(reportRefusal, `${rel} must tell the reviewer to report a refused Write`);
    }
  },
};
