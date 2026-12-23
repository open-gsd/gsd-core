'use strict';

/**
 * #6390: the `uat.record-result` cases that need a real process: a read that would block on a named
 * pipe would hang the test's own process, and a time zone is fixed when a process starts. Every
 * other case runs in-process in tests/uat-complete-session.test.cjs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdToolsProcess, createTempProject, cleanup } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const REL = '.planning/phases/05-auth/05-UAT.md';
const UAT = ['---', 'status: testing', 'phase: 05-auth', 'updated: 2026-11-01T10:00:00Z', '---', '',
  '## Tests', '', '### 1. Login form', 'expected: The form shows', 'result: [pending]', ''].join('\n');

function setup(t) {
  const dir = createTempProject('gsd-uat-record-proc-');
  t.after(() => cleanup(dir));
  const file = path.join(dir, REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, UAT);
  return { dir, read: () => fs.readFileSync(file, 'utf-8') };
}
function record(dir, args, env) {
  return runGsdToolsProcess(['query', 'uat.record-result', REL, '1', ...args, '--json-errors'], dir, env);
}

describe('#6390 uat.record-result in a process of its own', () => {
  test('a process given a FIFO with no writer as --reason-file refuses it without blocking', { skip: process.platform === 'win32' && 'no mkfifo on Windows' }, (t) => {
    const s = setup(t);
    const fifo = path.join(s.dir, 'reply.fifo');
    throwIfFailed(runHook(fifo, [], { interpreter: 'mkfifo' }), `mkfifo ${fifo}`);
    const r = record(s.dir, ['--result', 'issue', '--reason-file', fifo]);
    assert.equal(r.exitCode, 1);
    const payload = JSON.parse(splitLines(r.error.trim()).pop());
    assert.deepEqual([payload.refusal, payload.cause], ['invalid_flags', 'reason_file_not_regular']);
    assert.equal(s.read(), UAT);
  });

  for (const [zone, instant, local] of [
    ['Pacific/Kiritimati', '2026-11-20T12:30:00.000Z', '2026-11-21'], // UTC+14: already the next day
    ['America/Los_Angeles', '2026-11-21T07:30:00.000Z', '2026-11-20'], // UTC-8: 23:30 the day before
  ]) {
    test(`a process started in ${zone} at ${instant} writes deferred_at ${local} and updated in UTC`, (t) => {
      const s = setup(t);
      const env = { TZ: zone, GSD_TEST_MODE: '1', GSD_NOW_MS: String(Date.parse(instant)) };
      const r = record(s.dir, ['--result', 'skipped', '--deferred', '--reason', 'later'], env);
      assert.equal(r.exitCode, 0, r.error);
      assert.equal(s.read(), [
        ...splitLines(UAT.replace('updated: 2026-11-01T10:00:00Z', `updated: ${instant}`)
          .replace('result: [pending]', 'result: skipped\nreason: "Deferred follow-up: later"')),
        '## Deferred Follow-Ups', '', '- test: 1', '  idea: "later"', `  deferred_at: ${local}`, '',
        '## Summary', '', 'total: 1', 'passed: 0', 'issues: 0', 'pending: 0', 'skipped: 1', 'blocked: 0', '',
      ].join('\n'));
    });
  }
});
