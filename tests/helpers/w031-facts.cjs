'use strict';

/**
 * #6389: what the W031 remedy (tests/health-diagnostic-rules/state-consistency.test.cjs) and the W031 paragraph of
 * docs/COMMANDS.md (tests/health-diagnostic.test.cjs) must both state. Commands are written without backticks.
 */
const W031_FACTS = Object.freeze([
  'gsd-tools state prune to archive old Decisions and Recently Completed entries',
  'gsd-tools state prune --keep-recent 3 --keep-recent-quick N',
  '--keep-recent-quick without --keep-recent leaves those entries alone',
  'STATE-ARCHIVE.md',
  'rows without a task directory included',
  'gsd-tools milestone archive-quick <version>',
  'every directory under .planning/quick/',
  'The reset runs whenever at least one directory exists under .planning/quick/, whether or not a table row links to it',
  'it deletes every row',
  'gsd-tools state prune --keep-recent-quick 0',
  'When .planning/quick/ holds no directory, archive-quick leaves the table alone',
]);

module.exports = { W031_FACTS };
