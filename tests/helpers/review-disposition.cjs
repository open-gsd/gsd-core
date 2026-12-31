'use strict';

// #7879: the code review report and the disposition ledger are one verb, `review disposition`. It prints the report
// lines first and the lines about the ledger after them; `report` and `record` are those two parts of its output.

const assert = require('node:assert/strict');
const { TOOLS_PATH } = require('../helpers.cjs');
const { runNode, OUTCOME } = require('./process-seam.cjs');

const REPORT_LINE = /^(Code review: |Code review found issues\.|Code review status unparsed: |Code review reporting skipped|Consider running)/;

/** One call of the verb on a phase folder. The verdict never blocks, so the caller decides about the exit code. */
function runDisposition(phaseDir, phaseNumber, { env = {} } = {}) {
  const result = runNode([TOOLS_PATH, 'review', 'disposition', '--phase-dir', phaseDir, '--phase-number', String(phaseNumber)], {
    cwd: phaseDir,
    env: { ...process.env, GSD_WORKSTREAM: '', GSD_PROJECT: '', GIT_TERMINAL_PROMPT: '0', ...env },
  });
  assert.equal(result.outcome, OUTCOME.EXITED, 'the verb must run to completion');
  const lines = result.stdout.split('\n');
  const part = (report) => lines.filter((line) => line !== '' && REPORT_LINE.test(line) === report).map((line) => `${line}\n`).join('');
  return { ...result, report: part(true), record: part(false) };
}

module.exports = { runDisposition };
