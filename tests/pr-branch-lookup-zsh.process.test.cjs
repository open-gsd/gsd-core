'use strict';

/**
 * #5469: the `/gsd-pr-branch` workflow text runs in the user's shell, which may be zsh. The lookup helpers
 * `_to` is the shipped line of `pr-branch.md`, and `_lk` and `_lkv` are those of `published-state.md`, so this runs them under a real zsh
 * (skipped where zsh is not installed, see #7012); `pr_merged` runs there too, for its `read -r -d ''` path loop. The bash behaviour is covered in
 * `pr-branch-published-marker-failures.process.test.cjs`.
 */

const { after, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { cleanup } = require('./helpers.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { createHermeticRoot } = require('./helpers/isolated-env.cjs');
const { gitChildEnv, extractDeclarationLines, readWorkflowText, PRECONDITIONS_MARKER } = require('./helpers/pr-branch-filter.cjs');
const { lookupHelperLines, prMergedFns, useRepos, commitRound, publish, squashMerge } = require('./helpers/pr-branch-published-fixture.cjs');

// Every zsh run, the probe included, gets a fixture home: the developer's .zshenv never loads.
const home = createHermeticRoot('gsd-prb-zsh-home-');
const runZsh = (script, options) => runHook('-c', [script], { interpreter: 'zsh', env: gitChildEnv(home), ...options });
const zsh = (script, options) => requireExited(runZsh(script, options), 'zsh');

describe('#5469 pr-branch lookup helpers under zsh', () => {
  after(() => cleanup(home));
  // The ubuntu and windows CI images have no zsh; the skip is dropped in the PR that closes open-gsd/gsd-core#7012, which installs zsh in those images.
  const skip = runZsh('exit 0').code === 'ENOENT' ? 'zsh is not installed (tracked in #7012)' : false;
  const repo = useRepos();

  test('_lkv keeps its output and sets LOOKUP_FAILED for a status outside LK_OK', { skip }, () => {
    const helpers = lookupHelperLines().join('\n');
    const script = `${helpers}\ngsd_run() { shift 3; echo out; return 1; }\nLOOKUP_FAILED=\nLK_OK=1 _lkv V git x; printf '{"okRc":%s,"v":"%s","okFailed":"%s",' $? "$V" "\${LOOKUP_FAILED:+FAILED}"\n_lkv W git x; printf '"badRc":%s,"badFailed":"%s"}' $? "\${LOOKUP_FAILED:+FAILED}"`;
    assert.deepEqual(JSON.parse(zsh(script).stdout), { okRc: 1, v: 'out', okFailed: '', badRc: 1, badFailed: 'FAILED' });
  });

  test('the unknown-target refusal prints a backslash target as one line', { skip }, () => {
    const lines = extractDeclarationLines(readWorkflowText(), PRECONDITIONS_MARKER, ['_T=$(', 'TARGET_SHA=']).join('\n');
    // The refusal's stderr goes to a file inside the run, so the test reads its line count as a typed value.
    const script = `E=$(mktemp)\n( CURRENT_BRANCH=feature\nTARGET='no\\nsuch'\n${lines}\n) 2>"$E"\nrc=$?\nprintf '{"rc":%s,"lines":%s}' "$rc" "$(grep -c . "$E")"\nrm -f "$E"`;
    assert.deepEqual(JSON.parse(zsh(script, { cwd: repo() }).stdout), { rc: 1, lines: 1 });
  });

  // The later edit makes one path differ on main, so only a loop that really reads the NUL path list answers UNMERGED.
  for (const [later, verdict] of [[false, 'MERGED'], [true, 'UNMERGED']]) {
    test(`pr_merged by content under zsh, reading its NUL path list with read -r -d: ${verdict}`, { skip }, () => {
      const dir = repo();
      commitRound(dir, 1);
      assert.equal(publish(dir).status, 0);
      squashMerge(dir, { later });
      const script = `TARGET=main TARGET_SHA=main PR_BRANCH=feature-pr PR_BASE=main\ngsd_run() { shift 3; "$@"; }\ngh() { return 1; }\n${prMergedFns()}\npr_merged feature-pr`;
      assert.equal(zsh(script, { cwd: dir, env: gitChildEnv(dir) }).exitCode, verdict === 'MERGED' ? 0 : 1);
    });
  }
});
