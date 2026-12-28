'use strict';

// The ids of the text contracts added after batch 12 (#6797, #6812, #6811, #7417, #7525); tests/text-contracts.test.cjs
// pins the directory to its earlier list plus these. tests/text-contracts.batch13.test.cjs exercises them, except
// config-file-not-read, which tests/text-contracts.config-file-not-read.test.cjs exercises.
module.exports = [
  'handoff-grammar-readers-registered',
  'audit-milestone-verification-owner',
  'verifier-fingerprint-version',
  'config-printout-masked',
  'config-file-not-read',
];
