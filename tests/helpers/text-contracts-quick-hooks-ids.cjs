'use strict';

// The ids of the text contracts that #6533 added for the quick hook call sites; tests/text-contracts.test.cjs pins the
// directory to its earlier list plus these, and tests/text-contracts.quick-hooks.test.cjs exercises them.
module.exports = [
  'quick-legacy-hook-dispatch',
];
