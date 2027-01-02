'use strict';

/**
 * #7888: the built CLI writes all of its answer when standard output and standard error are one pipe. Such a
 * pipe does not block once the CLI touches `process.stderr` (each `init` command does), so one `write` can
 * accept only part of the answer. The answer through the pipe is compared with the answer of the same call
 * whose output goes to a file.
 * Matrix: .gsd/phase/feat-7888-quick-batch-modes/50-test-matrix.md, "writes to a shared pipe".
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createCanonicalTempDir, cleanup, homeSandboxEnv, TOOLS_PATH } = require('./helpers.cjs');
const { runNode, runHook } = require('./helpers/process-seam.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');

const WRITE_FAULT = path.join(__dirname, 'helpers', 'write-fault.cjs');

/**
 * `$1` receives the answer, `$2` says where it goes, the rest is the command. `slow` reads the pipe in blocks of
 * 256 bytes, so the writer finds it full many times. With `pipefail` the status is that of the command.
 */
const SCRIPT = `set -o pipefail
out=$1; sink=$2; shift 2
case $sink in
  file) "$@" > "$out" ;;
  pipe) "$@" 2>&1 | cat > "$out" ;;
  slow) "$@" 2>&1 | dd bs=256 of="$out" 2>/dev/null ;;
esac`;

function makeProject(t) {
  const root = createCanonicalTempDir('gsd-7888-pipe-');
  const home = createCanonicalTempDir('gsd-7888-pipe-home-');
  t.after(() => { cleanup(root); cleanup(home); });
  const planning = path.join(root, '.planning');
  fs.mkdirSync(planning);
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n');
  fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n');
  const env = {
    ...process.env,
    ...homeSandboxEnv(home),
    GSD_WORKSTREAM: '',
    GSD_PROJECT: '',
    GSD_RUNTIME: '',
    GSD_NOW_MS: String(Date.parse('2026-03-01T12:00:00.000Z')),
  };
  return { root, home, env };
}

/** The bytes that `sink` receives from one call of the built CLI. */
function answer(project, sink, args) {
  const out = path.join(project.home, `${sink}.out`);
  const result = runHook('-c', [SCRIPT, 'sh', out, sink, process.execPath, TOOLS_PATH, ...args], {
    interpreter: 'bash', cwd: project.root, env: project.env,
  });
  assert.equal(result.exitCode, 0, `${sink}: ${result.stderr}`);
  // `init.quick` takes two values from the time of the call, which GSD_NOW_MS does not set: the timestamp, and the
  // quick id, which changes every 2 seconds and is also part of `task_dir`. Two calls differ in these alone.
  let text = fs.readFileSync(out, 'utf8').replace(/("timestamp": ")[^"]{0,40}(")/, '$1-$2');
  const id = /"quick_id": "([^"]{1,40})"/.exec(text)?.[1];
  if (id) text = text.replaceAll(id, '-'.repeat(id.length));
  return Buffer.from(text, 'utf8');
}

/** Lengths first: a failure then names the two sizes and does not print a large answer. */
function assertSameBytes(actual, expected) {
  assert.equal(actual.length, expected.length, `the reader got ${actual.length} of ${expected.length} bytes`);
  assert.ok(actual.equals(expected), 'the reader got other bytes than the file');
}

/** A description of `length` characters that the answer of `init.quick` repeats. */
const description = (length) => 'ab '.repeat(Math.ceil(length / 3)).slice(0, length - 1) + 'z';

describe('#7888: the built CLI with one pipe for standard output and standard error', { skip: posixBashSkip() }, () => {
  const rows = [
    { name: 'an answer longer than 512 bytes', args: ['init.resume'], sink: 'pipe', above: 512 },
    { name: 'an answer near 49 KB and a slow reader', args: ['init.quick', description(47_000)], sink: 'slow', above: 47_000 },
    // Over the pipe buffer of each system, and over the @file: limit of output().
    { name: 'an answer over 64 KB', args: ['init.quick', description(100_000)], sink: 'pipe', above: 65_536 },
    { name: '--raw', args: ['init.quick', description(100_000), '--raw'], sink: 'pipe', above: 65_536 },
    { name: '--pick', args: ['init.quick', description(100_000), '--pick', 'description'], sink: 'pipe', above: 65_536 },
    { name: '--pick above the short count', args: ['init.quick', description(600), '--pick', 'description'], sink: 'pipe', above: 512 },
  ];
  for (const { name, args, sink, above } of rows) {
    test(`${name}: the reader gets the same bytes as a file`, (t) => {
      const project = makeProject(t);
      const expected = answer(project, 'file', args);
      assert.ok(expected.length > above, `the answer must be over ${above} bytes, it is ${expected.length}`);
      assertSameBytes(answer(project, sink, args), expected);
    });
  }
});

describe('#7888: the last write of the built CLI, first write faulted', () => {
  const run = (project, env) => runNode(['-r', WRITE_FAULT, TOOLS_PATH, 'init.resume'], {
    cwd: project.root, env: { ...project.env, ...env },
  });
  const clean = (project) => {
    const result = run(project, {});
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(result.stdout.length > 512, result.stdout);
    return result.stdout;
  };

  for (const fault of ['short', 'EAGAIN']) {
    test(`${fault}: the full answer one time`, (t) => {
      const project = makeProject(t);
      const expected = clean(project);
      const result = run(project, { TEST_WRITE_FAULT: fault });
      assert.equal(result.exitCode, 0, result.stderr);
      assert.equal(result.stdout, expected);
    });
  }

  test('EPIPE: the command ends quietly with exit code 0', (t) => {
    const project = makeProject(t);
    const result = run(project, { TEST_WRITE_FAULT: 'EPIPE' });
    assert.deepEqual([result.exitCode, result.stdout, result.stderr], [0, '', '']);
  });
});
