'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runHook } = require('./helpers/process-seam.cjs');

const WORKFLOWS = path.join(__dirname, '..', 'gsd-core', 'workflows');

function extractInitPrelude(workflowFile) {
  const content = fs.readFileSync(path.join(WORKFLOWS, workflowFile), 'utf8');
  const start = content.indexOf('GSD_ARGS=${GSD_ARGS%$\'\\n\'}');
  assert.notEqual(start, -1, `${workflowFile}: missing GSD_ARGS trim line`);
  const end = content.indexOf('INIT=$(gsd_run query init.phase-op', start);
  assert.notEqual(end, -1, `${workflowFile}: missing INIT= line`);
  const block = content.slice(start, end);
  // Strip the runtime-resolution line and RESPONSE_LANGUAGE call so bash can evaluate pure arg parsing.
  return block
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('_GSD_SHIM_NAME=') && !line.startsWith('RESPONSE_LANGUAGE='))
    .join('\n');
}

function runArgParse(workflowFile, gsdArgs, extraVar) {
  const prelude = extractInitPrelude(workflowFile);
  const script = `${prelude}\nprintf '%s|%s' "$PHASE_ARG" "$${extraVar}"`;
  const res = runHook('-c', [script], {
    interpreter: 'bash',
    env: { ...process.env, GSD_ARGS: gsdArgs },
  });
  assert.equal(res.exitCode, 0, res.stderr);
  return { stdout: res.stdout, stderr: res.stderr };
}

describe('#7230 ship.md --draft and secure-phase.md --text flag stripping', () => {
  test('ship.md resolves phase with 13 --draft and --draft 13 without extra-text warning', () => {
    for (const args of ['13 --draft', '--draft 13', '--ws feat 13 --draft']) {
      const { stdout } = runArgParse('ship.md', args, 'SHIP_DRAFT');
      assert.equal(stdout, '13|true', `failed for "${args}"`);
    }
    const plain = runArgParse('ship.md', '13', 'SHIP_DRAFT');
    assert.equal(plain.stdout, '13|false');
  });

  test('secure-phase.md resolves phase with 13 --text and --text 13 without extra-text warning', () => {
    for (const args of ['13 --text', '--text 13', '--ws sec 13 --text']) {
      const { stdout } = runArgParse('secure-phase.md', args, 'SECURE_TEXT');
      assert.equal(stdout, '13|true', `failed for "${args}"`);
    }
    const plain = runArgParse('secure-phase.md', '13', 'SECURE_TEXT');
    assert.equal(plain.stdout, '13|false');
  });
});
