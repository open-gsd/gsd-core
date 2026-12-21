'use strict';

// #6916: REVIEW.md may already exist when gsd-code-reviewer runs (the --auto re-review loop). The host refuses a Write over
// a file the agent has not Read, so every copy of the reviewer tells it to Read first and to report a refused Write.

const COPIES = ['agents/gsd-code-reviewer.md', 'agents/gsd-code-reviewer.compact.md', 'pi/package-agents/gsd-code-reviewer.md'];

module.exports = {
  id: 'reviewer-read-before-write',
  issue: '#6916',
  check(ctx) {
    for (const rel of COPIES) {
      ctx.doc(rel)
        .has('Read it first, then Write over it', `${rel} must tell the reviewer to Read an existing REVIEW.md before it writes`)
        .has('return its error as your result', `${rel} must tell the reviewer to report a refused Write`);
    }
  },
};
