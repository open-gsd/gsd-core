'use strict';

/**
 * runBash (tests/helpers/doc-bash-span.cjs) runs through the process seam (#7179): a child that exits
 * reports its status, and a child that does not run to completion throws naming its outcome rather than
 * returning a null status.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { runBash } = require('./helpers/doc-bash-span.cjs');
const { skipUnless, platformSkip } = require('./helpers/bash-probe.cjs');

describe('runBash through the process seam (#7179)', { skip: skipUnless('bash') }, () => {
  test('a block that exits normally reports status 0 with its stdout', () => {
    const r = runBash(['echo "$STUB_OUT"'], { stdout: 'hello', rc: 0 });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), 'hello');
  });

  test('a set -e block that runs a failing gsd_run reports that status', () => {
    const r = runBash(['gsd_run', 'echo not-reached'], { stdout: '', rc: 66 }, { setE: true });
    assert.equal(r.status, 66);
    assert.ok(!r.stdout.includes('not-reached'));
  });

  test('without set -e the block continues past the failing gsd_run', () => {
    const r = runBash(['gsd_run || true', 'echo reached'], { stdout: '', rc: 69 }, { setE: false });
    assert.equal(r.status, 0);
    assert.ok(r.stdout.includes('reached'));
  });

  // MSYS bash reports a self-signal to a Win32 parent as an exit code, so there is no killed outcome there.
  const SELF_SIGNAL_SKIP = process.platform === 'win32'
    ? platformSkip('MSYS bash reports a self-signal to a Win32 parent as an exit code, not a signal')
    : false;

  test('a block killed by a signal throws naming the outcome, never a null status', { skip: SELF_SIGNAL_SKIP }, () => {
    assert.throws(
      () => runBash(['kill -TERM $$'], { stdout: '', rc: 0 }),
      (err) => {
        assert.match(err.message, /did not run to completion/);
        assert.match(err.message, /outcome=killed/);
        assert.match(err.message, /signal=SIGTERM/);
        return true;
      },
    );
  });
});
