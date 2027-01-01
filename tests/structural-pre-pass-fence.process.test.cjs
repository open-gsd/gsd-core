// #7473 (#7878): the shipped pre-pass block of code-review/steps/structural-pre-pass.md runs as written. It is run in
// real bash with the run id only, against a fake fallow that records its arguments. The step used to hold shell that
// did all this itself; the cases now go through the review.structural-findings verb of that block.
'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const h = require('./helpers/code-review-run-cli.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const configOf = (scope) => ({ code_quality: { fallow: { enabled: true, scope } } });

/** Runs the shipped block against a fallow that records its arguments and then runs `fallowBody`. */
function runPass(t, fallowBody, scope = 'phase') {
  const { root, phase } = h.project(t, { config: configOf(scope) });
  const bin = path.join(root, 'node_modules', '.bin', 'fallow');
  h.write(root, 'node_modules/.bin/.keep', '');
  fs.writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "\${0%/*}/args"\n${fallowBody}\n`, { mode: 0o755 });
  const { run } = h.start(root, '2');
  const source = h.block('code-review/steps/structural-pre-pass.md', ['review.structural-findings'], { run });
  const result = h.shell(source, root);
  // printf ends every argument with a newline, so the split leaves one empty string after the last.
  const args = splitLines(h.read(root, 'node_modules/.bin/args')).slice(0, -1);
  return { root, phase, result, args, json: `${phase}/FALLOW.json`, all: `${result.stdout}\n${result.stderr}` };
}

const BASE_ARGS = ['audit', '--format', 'json', '--quiet', '--max-crap', '30'];

/** The temporary files beside `file`: the writer adds a suffix after `.tmp`, so no one name can be asked for. */
const temporaryIn = (root, file) => fs.readdirSync(path.dirname(path.join(root, file))).filter((name) => name.includes('.tmp'));

describe('#7473 the structural pre-pass block runs as written in a real shell',{ skip: h.BASH_SKIP }, () => {
  test('a report that parses is kept, also when fallow exits 1, and the phase base scopes the audit', (t) => {
    const report = '{"verdict":"fail"}';
    const { root, result, args, json } = runPass(t, `echo '${report}'\nexit 1`);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(h.read(root, json), `${report}\n`);
    assert.deepEqual(temporaryIn(root, json), [], 'the temporary report is moved');
    // The phase base is the parent of the first commit that added the phase folder.
    const planned = h.git(root, 'log', '--format=%H', '--grep=plan phase').trim();
    const base = h.git(root, 'rev-parse', `${planned}^`).trim();
    assert.deepEqual(args, [...BASE_ARGS, '--changed-since', base]);
  });

  test('at repository scope no argument is added, not even an empty one', (t) => {
    const { result, args } = runPass(t, `echo '{"verdict":"pass"}'`, 'repo');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(args, BASE_ARGS);
  });

  test('a failing run gives the warning and no file', (t) => {
    const { root, result, json, all } = runPass(t, 'echo "bad flag" >&2\nexit 2');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(all, /WARNING: fallow structural pre-pass failed \(usage error, exit 2\): bad flag/);
    assert.equal(h.exists(root, json), false);
    assert.deepEqual(temporaryIn(root, json), [], 'no report file is left');
  });

  test('a binary that is there gives no missing-binary message', (t) => {
    const { result, all } = runPass(t, `echo '{"verdict":"pass"}'`, 'repo');
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(!all.includes('fallow is enabled but no binary was found'), all);
  });
});
