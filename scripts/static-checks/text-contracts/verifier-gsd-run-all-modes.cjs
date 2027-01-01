'use strict';

// gsd-verifier forbids a disk-wide search for the CLI in every mode (#5004): re-verification mode skips Step 1, so the
// instruction sits in one mode-independent section that precedes Step 0, not in Step 1. The shell takes `gsd_run` from
// PATH (ADR-7874 D7), so a missing `gsd_run` is a stop, never a `find /`. Was tests/verifier-gsd-run-all-modes.test.cjs.

const SECTION = '## The GSD CLI';

module.exports = {
  id: 'verifier-gsd-run-all-modes',
  issue: '#5004',
  check(ctx) {
    const agent = ctx.doc('agents/gsd-verifier.md')
      .has(SECTION, 'the agent must carry the mode-independent CLI section')
      .has('## Step 0:', 'the Step 0 heading must exist')
      .before(SECTION, '## Step 0:', 'the CLI section must precede Step 0 (re-verification skips Step 1)');

    agent.slice(SECTION, '\n## ')
      .has('gsd_run', 'the section must name the command that the steps call')
      .has('find /', 'the section must name the disk-wide find it forbids');
  },
};
