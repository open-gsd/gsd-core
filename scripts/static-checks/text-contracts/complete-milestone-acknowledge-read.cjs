'use strict';

// Answer [A] of the milestone close reads the acknowledge block of the detail file in each mode (#7976). The
// compact content gate tells the model not to read a detail file; without this Read the model wrote the
// acknowledge commands itself and typed folder names from the audit output into them.

const DETAIL = 'gsd-core/workflows/complete-milestone/detail/elaboration.md';

module.exports = {
  id: 'complete-milestone-acknowledge-read',
  issue: '#7976',
  check(ctx) {
    ctx.doc('gsd-core/workflows/complete-milestone.md')
      .has(`**Before answer [A] (Acknowledge):** Read \`${DETAIL}\` and run the block of its § 1.`, 'answer [A] must read the detail file and run its block')
      .has('This Read is necessary in each mode, also when `COMPACT_CONTENT` is `"true"`.', 'the Read must not depend on the compact content gate')
      .has('Never type a value from the audit output into a command.', 'no audit value may be typed into a command')
      .has('If the Read fails, acknowledge nothing and report the failure.', 'a failed Read must acknowledge nothing');
    ctx.doc(DETAIL).has('## § 1 — pre_close_artifact_audit: the [A] Acknowledge branch', 'the section that answer [A] reads must remain');
  },
};
