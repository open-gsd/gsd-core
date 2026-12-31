'use strict';

/**
 * The version check asks npm from a new folder, not from the current folder (#7875): npm reads the configuration of
 * the project that it starts in. The check for the GSD package counts only the configuration of the user.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { checkLatestVersion, PACKAGE_NAME } = require('../gsd-core/bin/check-latest-version.cjs');

for (const [tag, spec] of [['latest', PACKAGE_NAME], ['next', `${PACKAGE_NAME}@next`]]) {
  test(`the ${tag} check runs npm view in a new folder and removes it`, (t) => {
    const calls = [];
    t.mock.method(childProcess, 'spawnSync', (program, args, options) => {
      const manifest = options.cwd && fs.readFileSync(path.join(options.cwd, 'package.json'), 'utf8');
      calls.push({ program, args, cwd: options.cwd, manifest });
      return { status: 0, stdout: '1.2.3\n', stderr: '' };
    });

    assert.deepEqual(checkLatestVersion({ tag }), { ok: true, version: '1.2.3', reason: 'ok' });

    const [{ program, args, cwd, manifest }, ...more] = calls;
    assert.deepEqual(more, []);
    assert.equal(program, 'npm');
    assert.deepEqual(args, ['view', '--workspaces=false', spec, 'version']);
    assert.equal(path.dirname(cwd), os.tmpdir());
    assert.equal(manifest, '{}\n');
    assert.equal(fs.existsSync(cwd), false, 'the folder is removed');
  });
}

test('when no new folder can be made, the check reports that npm failed and starts no npm', (t) => {
  const started = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: '1.2.3\n', stderr: '' }));
  t.mock.method(fs, 'mkdtempSync', () => {
    throw new Error('ENOSPC: no space left on device, mkdtemp');
  });

  assert.deepEqual(checkLatestVersion({ tag: 'latest' }), {
    ok: false,
    reason: 'fail_npm_failed',
    detail: 'ENOSPC: no space left on device, mkdtemp',
  });
  assert.equal(started.mock.callCount(), 0);
});
