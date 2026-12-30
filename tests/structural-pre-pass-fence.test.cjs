// #7473: the fences of code-review/steps/structural-pre-pass.md held a literal \" around
// every expansion, so they did not run as written. They are taken out of the shipped file
// and run in real bash with a fake fallow binary.
'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { shellFences } = require('../scripts/lib/shipped-markdown.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const STEP = path.join(__dirname, '..', 'gsd-core', 'workflows', 'code-review', 'steps', 'structural-pre-pass.md');

/** The shipped fence holding `marker`, without the launcher line: the test supplies gsd_run itself. */
function fence(marker) {
  const found = shellFences(fs.readFileSync(STEP, 'utf8')).find((f) => f.body.includes(marker));
  assert.ok(found, `structural-pre-pass.md must have a shell fence holding ${marker}`);
  return found.body.split('\n').filter((line) => !line.startsWith('_GSD_SHIM_NAME=')).join('\n');
}

const GSD_RUN = [
  'gsd_run() {',
  '  case "$1" in',
  '    check) printf \'{\\n  "rangeBase": "abc123"\\n}\\n\' ;;',
  '  esac',
  '}',
  'gsd_exec() {',
  '  case "$1" in',
  '    run-with-timeout) shift 3; "$@" ;;',
  '  esac',
  '}',
].join('\n');

/** Runs the structural pass in a phase directory with a space, against a fallow that runs `fallowBody`. */
function runPass(t, fallowBody, scope = 'phase') {
  const dir = createTempDir('gsd-7473-fallow-');
  t.after(() => cleanup(dir));
  const phase = path.join(dir, 'phase dir');
  fs.mkdirSync(phase);
  const bin = path.join(dir, 'fake fallow');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${path.join(dir, 'args')}"\n${fallowBody}\n`, { mode: 0o755 });
  const script = [
    GSD_RUN,
    `PHASE_DIR='${phase}'; FALLOW_BIN='${bin}'; FALLOW_SCOPE=${scope}; FALLOW_MAX_CRAP=30; PADDED_PHASE=03`,
    fence('FALLOW_JSON_PATH='),
    'printf \'JSON_PATH=%s\\n\' "$FALLOW_JSON_PATH"',
  ].join('\n');
  const result = runHook('-c', [script], { interpreter: 'bash', cwd: dir, env: { ...process.env, GSD_WS: '' } });
  requireExited(result, 'structural pre-pass');
  // Empty lines stay but the last: an empty argument must show.
  // printf ends every argument with a newline, so the split leaves one empty string after the last.
  const args = splitLines(fs.readFileSync(path.join(dir, 'args'), 'utf8')).slice(0, -1);
  return { result, args, json: path.join(phase, 'FALLOW.json') };
}

describe('#7473 structural pre-pass fences run as written', { skip: process.platform === 'win32' && 'the fake fallow is a shell script' }, () => {
  test('a report that parses gives the JSON file, also when fallow exits 1', (t) => {
    const report = '{"verdict":"fail"}';
    const { result, args, json } = runPass(t, `echo '${report}'\nexit 1`);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(fs.readFileSync(json, 'utf8'), `${report}\n`);
    assert.ok(result.stdout.includes(`JSON_PATH=${json}`), result.stdout);
    assert.ok(!fs.existsSync(`${json}.tmp`), 'the temporary report is moved');
    assert.deepEqual(args, ['audit', '--format', 'json', '--quiet', '--max-crap', '30', '--changed-since', 'abc123']);
  });

  test('at repository scope no argument is added, not even an empty one', (t) => {
    const { result, args } = runPass(t, `echo '{"verdict":"pass"}'`, 'repo');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(args, ['audit', '--format', 'json', '--quiet', '--max-crap', '30']);
  });

  test('a failing run gives the warning and no file', (t) => {
    const { result, json } = runPass(t, 'echo "bad flag" >&2\nexit 2');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /WARNING: fallow structural pre-pass failed \(usage error, exit 2\): bad flag/);
    assert.match(result.stdout, /^JSON_PATH=$/m);
    assert.ok(!fs.existsSync(json) && !fs.existsSync(`${json}.tmp`), 'no report file is left');
  });

  test('the missing-binary message names the binary only when there is none', () => {
    // Named by its variable: the launcher fence before it has an `if [ -z` of its own.
    const body = fence('if [ -z "$FALLOW_BIN" ]');
    for (const [bin, printed] of [['', true], ['/x/fallow', false]]) {
      const result = runHook('-c', [`FALLOW_BIN='${bin}'\n${body}`], { interpreter: 'bash', env: { ...process.env, GSD_WS: '' } });
      requireExited(result, 'missing-binary check');
      assert.equal(result.stdout.includes('fallow is enabled but no binary was found'), printed, result.stderr);
      assert.ok(!result.stdout.includes('"'), `no literal quote reaches the message: ${result.stdout}`);
    }
  });
});
