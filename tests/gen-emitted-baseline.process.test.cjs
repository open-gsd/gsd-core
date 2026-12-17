'use strict';

/**
 * Real-process tests for scripts/gen-emitted-baseline.cjs's worker pool (#7252).
 *
 * Each test here starts real `gen-emitted-baseline --family` worker processes, because
 * its subject is the process boundary: the exit code a worker reports to the pool, and
 * the manifests that cross that boundary compared with the in-process measurement.
 * Everything in the pool that needs no process (argument parsing, the pool itself,
 * signal handling, failure messages, the worker's output writer) is tested with fakes in
 * tests/emitted-attribution.test.cjs. The one signal case that needs a real process is a
 * SIGTERM pending when the worker starts: it must end the worker by that signal.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { cleanup, createTempDir } = require('./helpers.cjs');
const { ExitError } = require('../scripts/lib/cli-exit.cjs');
const genBaseline = require('../scripts/gen-emitted-baseline.cjs');
const { currentManifests, MANIFEST_FAMILIES, REPO_ROOT } = require('./helpers/emitted-runtime.cjs');

test('real worker process: an unknown family makes the worker exit 2 and the pool reports it', async () => {
  const tmp = createTempDir('gsd-test-7252-unknown-family-');
  try {
    await assert.rejects(
      genBaseline.measureFamilyInWorker(REPO_ROOT, 'no-such-family', path.join(tmp, 'w.json')),
      (err) => err instanceof ExitError && err.code === 1 && /\(exit 2\)/.test(err.message) && /unknown family/.test(err.message),
    );
  } finally {
    cleanup(tmp);
  }
});

// The worker runs currentManifests itself with a one-name families filter, so every family
// takes the same code path as the in-process measurement. Locally on darwin (2026-12-17) all
// 19 families measured by 4 worker processes were deep-equal to the in-process
// currentManifests() of the same checkout; this test samples two
// families because 19 extra real installs would dominate this file's run time.
test('real worker processes: two families fanned out equal the in-process measurement', async (t) => {
  if (process.platform === 'win32') {
    t.skip('emitted parity is asserted on macOS + Linux; Windows install output is platform-specific');
    return;
  }
  const families = ['claude-local', 'codex'];
  const fanned = await genBaseline.measureFamiliesParallel(REPO_ROOT, 2, { families });
  assert.deepStrictEqual(fanned, currentManifests({ repoRoot: REPO_ROOT, families }));
  const order = MANIFEST_FAMILIES.map((f) => f.name).filter((name) => families.includes(name));
  assert.deepEqual(Object.keys(fanned), order);
});

// The preload queues a SIGTERM to the worker as soon as the worker registers its first
// SIGTERM listener (the signal is dispatched at the next event-loop turn, which is main's
// first yieldToSignals), so the worker must end by that signal and write no output. The
// preload also wraps child_process.spawnSync (the seam in tests/helpers/process-seam.cjs takes
// its reference after the preload) and writes a marker file when the installer
// (an argv element ending in install.js) is spawned, so a signal dispatched only at the second
// yield, after a full install, leaves the marker and fails the test.
test('real worker process: a SIGTERM pending when the worker starts ends it by that signal before it writes output', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX signals: a self-sent SIGTERM is not delivered as a signal on win32');
    return;
  }
  const tmp = createTempDir('gsd-test-7252-early-signal-');
  try {
    const preload = path.join(tmp, 'preload.cjs');
    const marker = path.join(tmp, 'installed');
    fs.writeFileSync(
      preload,
      [
        "process.on('newListener', function once(name) { if (name === 'SIGTERM') { process.removeListener('newListener', once); process.kill(process.pid, 'SIGTERM'); } });",
        "const cp = require('node:child_process');",
        'const realSpawnSync = cp.spawnSync;',
        'cp.spawnSync = function (command, args) {',
        "  if (Array.isArray(args) && args.some((a) => typeof a === 'string' && a.endsWith('install.js'))) {",
        "    require('node:fs').writeFileSync(process.env.GSD_7252_INSTALL_MARKER, 'installed');",
        '  }',
        '  return realSpawnSync.apply(this, arguments);',
        '};',
        '',
      ].join('\n'),
    );
    const outFile = path.join(tmp, 'w.json');
    const script = path.join(REPO_ROOT, 'scripts', 'gen-emitted-baseline.cjs');
    const { error } = await new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        ['--require', preload, script, '--dir', REPO_ROOT, '--family', 'codex', '--out', outFile],
        { env: { ...process.env, GSD_7252_INSTALL_MARKER: marker } },
        (err) => resolve({ error: err }),
      );
      if (child.stdin) child.stdin.end();
    });
    assert.equal(error && error.signal, 'SIGTERM');
    assert.equal(fs.existsSync(outFile), false);
    assert.equal(fs.existsSync(marker), false);
  } finally {
    cleanup(tmp);
  }
});
