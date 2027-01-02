'use strict';

// #7879: the code review report and the disposition ledger are one verb, `review disposition`. It prints the report
// lines first and the lines about the ledger after them; `report` and `record` are those two parts of its output.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after } = require('node:test');
const { TOOLS_PATH, createTempDir, cleanup } = require('../helpers.cjs');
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

const projects = [];
after(() => projects.forEach((root) => cleanup(root)));

/**
 * The verb refuses a folder that is no phase folder of a project, so each case gets one below `.planning/phases` of a
 * project of its own. The projects are removed after the last test of the file.
 */
function makePhaseDir(prefix = 'gsd-disposition-') {
  const root = createTempDir(prefix);
  projects.push(root);
  const dir = path.join(root, '.planning', 'phases', '01-x');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

module.exports = { runDisposition, makePhaseDir };
