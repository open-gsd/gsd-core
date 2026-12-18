'use strict';

/**
 * #7259 / #6498: listPackedFiles computes the npm tarball's file list by reading the tree, so
 * tests need no `npm pack` spawn. This pins that the in-process list and npm's own agree.
 * npm runs through runSeamAsync: no wall-clock kill bound, stdin closed, scripts and
 * network-side extras off.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { runSeamAsync, requireExited } = require('./helpers/process-seam.cjs');
const { listPackedFiles } = require('./helpers/pack-file-list.cjs');

const REPO = path.resolve(__dirname, '..');

describe('listPackedFiles matches `npm pack --dry-run --json`', () => {
  test('the same set of files', async (t) => {
    if (process.platform === 'win32') {
      t.skip('npm is npm.cmd on win32, which the seam spawns without a shell');
      return;
    }
    const r = requireExited(await runSeamAsync('npm', [
      'pack', '--dry-run', '--json', '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--no-progress',
    ], { cwd: REPO, env: { ...process.env, npm_config_loglevel: 'error' } }), 'npm pack --dry-run');
    assert.equal(r.exitCode, 0, r.summary + '\n' + r.stderr);
    const npmFiles = new Set(JSON.parse(r.stdout)[0].files.map((f) => f.path.replace(/\\/g, '/')));
    const ours = listPackedFiles(REPO);
    const onlyNpm = [...npmFiles].filter((f) => !ours.has(f)).sort();
    const onlyOurs = [...ours].filter((f) => !npmFiles.has(f)).sort();
    assert.deepEqual({ onlyNpm, onlyOurs }, { onlyNpm: [], onlyOurs: [] });
  });
});
