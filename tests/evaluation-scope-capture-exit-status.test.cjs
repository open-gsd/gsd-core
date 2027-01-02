'use strict';

/**
 * #5170 (Phase 8 of epic #5056): `check evaluation-scope` exits UNAVAILABLE (69) with its JSON on
 * stdout when the scope is `unresolvable`. A workflow must not hide that status or the JSON (#7876).
 *
 * #7878 moved the capture of code-review into `review.scope`, and #7888 removed that of quick: the scope call of
 * quick is the only command of its block, so the status and the JSON that the orchestrator reads are those of the call.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { shellFences } = require('../scripts/lib/shipped-markdown.cjs');

describe('quick-task review scope call', () => {
  test('nothing in the block of the call can hide its status', () => {
    const fences = shellFences(fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick.md'), 'utf8'))
      .filter((fence) => fence.body.includes('check evaluation-scope'));
    assert.deepEqual(fences.map((fence) => fence.body.trim()), [
      'gsd_run check evaluation-scope --quick "{quick_id}" --include-files --raw --run {run}',
    ]);
  });
});
