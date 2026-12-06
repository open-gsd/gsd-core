'use strict';

/**
 * #6230: verify-work's commit-claim extraction must read the `commits:` field
 * where the four shipped SUMMARY templates write it — indented under
 * `actuals:` — and still yield exactly one number or `absent`.
 *
 * The shell line under test is extracted verbatim from the workflow fence and
 * executed against fixture SUMMARY files; nothing is mirrored here.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { extractBashBlockContaining } = require('./helpers/pr-branch-filter.cjs');

const WORKFLOW = path.join(__dirname, '..', 'gsd-core', 'workflows', 'verify-work.md');

function claimLine() {
  const fence = extractBashBlockContaining(
    fs.readFileSync(WORKFLOW, 'utf-8').replace(/\r\n/g, '\n'),
    'CLAIMED=$(',
  );
  const line = fence.split('\n').find((l) => l.startsWith('CLAIMED='));
  assert.ok(line, 'the commit-claim fence must define CLAIMED=');
  return line;
}

function readClaim(summaryText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-claim-'));
  try {
    const file = path.join(dir, '01-01-SUMMARY.md');
    fs.writeFileSync(file, summaryText);
    return execFileSync('sh', ['-c', `SUMMARY_FILE="$1"\n${claimLine()}\nprintf '%s' "$CLAIMED"`, 'sh', file], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('verify-work commit-claim extraction (#6230)', () => {
  test('reads the claim from the indented template field', () => {
    assert.equal(readClaim('---\nactuals:\n  tokens: 10\n  tasks: 2\n  commits: 3\n---\n'), '3');
  });

  test('still reads a top-level claim', () => {
    assert.equal(readClaim('---\ncommits: 4\n---\n'), '4');
  });

  test('a SUMMARY with no commits field stays absent (legacy path)', () => {
    assert.equal(readClaim('---\nactuals:\n  tokens: 10\n---\n'), 'absent');
  });

  test('indented and top-level copies yield one number: the first', () => {
    assert.equal(readClaim('---\nactuals:\n  commits: 3\ncommits: 7\n---\n'), '3');
  });

  test('a mid-line mention in prose is not a claim', () => {
    assert.equal(readClaim('# Summary\n- total commits: 9\n'), 'absent');
  });

  test('CRLF line endings still read', () => {
    assert.equal(readClaim('---\r\nactuals:\r\n  commits: 3\r\n---\r\n'), '3');
  });

  test('tab indentation still reads', () => {
    assert.equal(readClaim('---\nactuals:\n\tcommits: 3\n---\n'), '3');
  });
});
