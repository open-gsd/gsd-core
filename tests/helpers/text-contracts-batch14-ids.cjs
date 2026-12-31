'use strict';

// The ids of the text contracts that #6814 and #7976 added after batch 13; tests/text-contracts.test.cjs pins the
// directory to its earlier list plus these, and tests/text-contracts.batch14.test.cjs exercises them.
module.exports = [
  'complete-milestone-acknowledge-read',
  'plan-phase-coverage-gate',
];
