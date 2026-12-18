/**
 * Process-contract cases of the quick-batch suite (#6389, TESTING-STANDARDS "A test that needs a real process").
 *
 * The subject of these cases is a reader meeting a named pipe: a BATCH.json that is a FIFO (or a link to one) with
 * no writer blocks a plain read forever. Each case runs the reader in a child under the process seam's hang
 * backstop (its kill timer), so a regression shows as a `timed_out` outcome instead of a hung suite, and plants the
 * FIFO with `mkfifo` through the seam. No call sets its own bound (#7148: spawn-timeout-below-backstop). Everything else about
 * quick batches is tested in-process in tests/quick-batch.test.cjs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { runNode, runHook, assertSeamExit, requireExited, OUTCOME } = require('./helpers/process-seam.cjs');

const QUICK_BATCH_LIB = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'quick-batch.cjs');
const PROJECT_CONTEXT_LIB = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'project-context.cjs');
// The child resolves the project context for `dir` itself: the library functions take a ProjectContext.
const READ_SCRIPT = 'const [lib, ctxLib, fn, dir, ...a] = process.argv.slice(1);'
  + 'process.stdout.write(JSON.stringify(require(lib)[fn](require(ctxLib).resolveProjectContext(dir), ...a)))';

function mkTmpProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quick-batch-process-'));
  fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
  t.after(() => cleanup(dir));
  return dir;
}

/**
 * A FIFO at `p`, or false (and the case skipped) where the platform cannot make one: no `mkfifo` binary
 * (SPAWN_FAILED), one that exits non-zero, or one that exits 0 and creates nothing. A `mkfifo` that did not run to
 * completion (killed, timed out) is not
 * "unavailable": requireExited fails the case and names its outcome (TESTING-STANDARDS.md, a helper that spawns).
 */
function plantFifo(t, p) {
  const r = runHook(p, [], { interpreter: 'mkfifo' });
  if (r.outcome === OUTCOME.SPAWN_FAILED) {
    t.skip(`mkfifo unavailable: outcome ${r.outcome}: ${String(r.stderr).trim()}`);
    return false;
  }
  if (requireExited(r, 'mkfifo').exitCode !== 0) {
    t.skip(`mkfifo cannot make a FIFO here: exit ${r.exitCode}: ${String(r.stderr).trim()}`);
    return false;
  }
  // Some Windows runners resolve `mkfifo` to a binary that exits 0 and creates nothing.
  if (!fs.existsSync(p)) { t.skip('mkfifo exited successfully but created no file on this platform'); return false; }
  return true;
}

function readInChild(fn, dir) {
  const r = runNode(['-e', READ_SCRIPT, QUICK_BATCH_LIB, PROJECT_CONTEXT_LIB, fn, dir, ''], {});
  assertSeamExit(assert, r, 0, `${fn} must return on its own`);
  return JSON.parse(r.stdout);
}

describe('a FIFO BATCH.json never blocks the quick prune (#6389)', () => {
  for (const viaLink of [false, true]) {
    test(`findUnprunableBatchItems: a BATCH.json that is ${viaLink ? 'a symlink to ' : ''}a FIFO fails closed without blocking (child process under a kill timer: a regression blocks the read)`, (t) => {
      const dir = mkTmpProject(t);
      const batchDir = path.join(dir, '.planning', 'quick-batches', 'b1');
      fs.mkdirSync(batchDir, { recursive: true });
      const manifestPath = path.join(batchDir, 'BATCH.json');
      const fifo = viaLink ? path.join(dir, 'elsewhere.fifo') : manifestPath;
      if (!plantFifo(t, fifo)) return;
      if (viaLink) fs.symlinkSync(fifo, manifestPath);
      assert.deepEqual(readInChild('findUnprunableBatchItems', dir),
        { ok: false, reason: `unable to read ${manifestPath}: ENXIO: ${manifestPath} is not a regular file — refusing to read it` });
    });
  }

  test('state prune --keep-recent-quick with a FIFO BATCH.json is refused without blocking, nothing written (real CLI process under a kill timer: a regression blocks the read)', (t) => {
    const dir = mkTmpProject(t);
    const statePath = path.join(dir, '.planning', 'STATE.md');
    fs.writeFileSync(statePath, [
      '# STATE', '', '## Quick Tasks Completed', '',
      '| # | Description | Date | Commit | Status | Directory |',
      '| --- | --- | --- | --- | --- | --- |', '',
    ].join('\n'));
    const before = fs.readFileSync(statePath);
    const batchDir = path.join(dir, '.planning', 'quick-batches', 'b1');
    fs.mkdirSync(batchDir, { recursive: true });
    if (!plantFifo(t, path.join(batchDir, 'BATCH.json'))) return;
    const r = runNode([TOOLS_PATH, '--json-errors', 'state', 'prune', '--keep-recent-quick', '1'], { cwd: dir });
    assertSeamExit(assert, r, 1, 'the prune must refuse on its own');
    assert.equal(JSON.parse(r.stderr).reason, 'quick_batch_unfinished');
    assert.deepEqual(fs.readFileSync(statePath), before);
    assert.equal(fs.existsSync(path.join(dir, '.planning', 'STATE-ARCHIVE.md')), false);
  });
});
