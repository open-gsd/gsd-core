'use strict';

/**
 * Regression coverage for #4466 (carried through #5164, epic #5056 Phase 7):
 * quick.md's post-execute review scoping step must not fold commits that
 * landed on the shared tree (a worktree merge-back, another session) into
 * the quick task's own review scope. The step used to diff a range
 * (`DIFF_BASE..HEAD`, then `DIFF_BASE..QUICK_TIP`); #5164 replaces the range
 * with the evaluation-scope resolver's UNION of the commits naming the task,
 * which also excludes an unrelated commit interleaved INSIDE the task's window
 * — something no bounded range can do.
 *
 * #7888: the step is one call of the resolver with no shell around it, so the
 * reproduction of the issue runs the verb on the same git history.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { createTempDir, cleanup, runGsdTools } = require('./helpers.cjs');

const WORKFLOW_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick.md');

function seedFixtureRepo(dir) {
  gitOrThrow(['init', '-q'], { cwd: dir });
  gitOrThrow(['config', 'user.email', 't@example.com'], { cwd: dir });
  gitOrThrow(['config', 'user.name', 'T'], { cwd: dir });
  gitOrThrow(['config', 'commit.gpgsign', 'false'], { cwd: dir });
}

function writeAndCommit(dir, relPath, content, message) {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  gitOrThrow(['add', '-A'], { cwd: dir });
  gitOrThrow(['commit', '-q', '-m', message], { cwd: dir });
}

// Matches the issue's own fixture exactly: init, then the quick task's own
// commit (referencing quick_id in its message), then an unrelated later
// commit landing on the same tree before the review step runs.
const QUICK_ID = '260906-abc';

function buildFixture(tmpDir) {
  seedFixtureRepo(tmpDir);
  writeAndCommit(tmpDir, 'README.md', '# init\n', 'chore: init');
  writeAndCommit(tmpDir, 'src/quick-a.js', 'quick-a\n', `feat(quick-${QUICK_ID}): the quick task's own work`);
  writeAndCommit(tmpDir, 'src/interleaved.js', 'interleaved\n', 'fix: an unrelated commit interleaved inside the task window');
  writeAndCommit(tmpDir, 'src/quick-b.js', 'quick-b\n', `feat(quick-${QUICK_ID}): the quick task's second commit`);
  writeAndCommit(tmpDir, 'src/unrelated.js', 'unrelated\n', 'fix: an unrelated commit from another session on the shared tree');
}

/** The review step: from its heading to the review call. */
function scopingStep() {
  const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
  const start = content.indexOf("**Scope files from executor's commits:**");
  const stop = content.indexOf('**Invoke review:**', start);
  assert.ok(start !== -1 && stop > start, `${start} ${stop}`);
  return content.slice(start, stop);
}

describe('#4466 / #5164: quick.md review scoping is the union of the quick task\'s own commits', () => {
  test('the step asks the evaluation-scope resolver and derives no commit range of its own', () => {
    const step = scopingStep();
    assert.match(step, /check evaluation-scope --quick "?\$?\{quick_id\}"?/, 'the step must call the resolver for the quick task');
    assert.doesNotMatch(step, /\.\.\s*(?:HEAD|\$\{)/, 'the step must not diff a base..tip range');
    assert.doesNotMatch(step, /git (?:diff|log)/, 'the step must not run its own git diff / git log');
  });

  test('unrelated commits — interleaved inside the window or landed later — are excluded from scope (issue #4466 repro)', (t) => {
    const tmpDir = fs.realpathSync.native(createTempDir('gsd-4466-'));
    t.after(() => cleanup(tmpDir));
    buildFixture(tmpDir);
    const result = runGsdTools(['check', 'evaluation-scope', '--quick', QUICK_ID, '--include-files', '--raw'], tmpDir);
    assert.ok(result.success, result.error);
    assert.deepEqual([...JSON.parse(result.output).files].sort(), ['src/quick-a.js', 'src/quick-b.js'], result.output);
  });
});
