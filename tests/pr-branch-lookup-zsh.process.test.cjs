'use strict';

/**
 * #5469: the `/gsd-pr-branch` workflow text runs in the user's shell, which may be zsh. The lookup helpers
 * `_to`, `_lk` and `_lkv` are the shipped lines of `pr-branch.md`, so this runs them under a real zsh
 * (skipped where zsh is not installed). The bash behaviour is covered in
 * `pr-branch-published-marker-failures.test.cjs`.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { runHook } = require('./helpers/process-seam.cjs');
const { readWorkflowText, extractDeclarationLines, PRECONDITIONS_MARKER } = require('./helpers/pr-branch-filter.cjs');

const zsh = (script) => runHook('-c', [script], { interpreter: 'zsh' });

describe('#5469 pr-branch lookup helpers under zsh', () => {
  const missing = zsh('exit 0').code === 'ENOENT';

  test('_lkv keeps its output and sets LOOKUP_FAILED for a status outside LK_OK', { skip: missing ? 'zsh is not installed' : false }, () => {
    const helpers = extractDeclarationLines(readWorkflowText(), PRECONDITIONS_MARKER, ['_to() {', '_lk() {', '_lkv() {']).join('\n');
    const script = `${helpers}\ngsd_run() { shift 3; echo out; return 1; }\nLOOKUP_FAILED=\nLK_OK=1 _lkv V git x; echo "rc=$? V=$V \${LOOKUP_FAILED:+FAILED}"\n_lkv W git x; echo "rc=$? \${LOOKUP_FAILED:+FAILED}"`;
    assert.equal(zsh(script).stdout.trim(), 'rc=1 V=out \nrc=1 FAILED');
  });
});
