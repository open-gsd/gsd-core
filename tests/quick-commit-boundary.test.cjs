/**
 * GSD Quick Workflow — Commit Boundary Tests (#1503)
 *
 * Validates that the quick workflow correctly separates executor
 * responsibilities (code commits) from orchestrator responsibilities
 * (docs artifact commit), preventing PLAN.md from being left untracked
 * when the executor runs without worktree isolation.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const WORKFLOWS_DIR = path.join(__dirname, '..', 'gsd-core', 'workflows');

describe('quick workflow commit boundary (#1503)', () => {
  const quickPath = path.join(WORKFLOWS_DIR, 'quick.md');
  let content;

  test('quick.md exists', () => {
    assert.ok(fs.existsSync(quickPath), 'workflows/quick.md should exist');
    content = fs.readFileSync(quickPath, 'utf-8');
  });

  test('executor constraints prohibit committing docs artifacts', () => {
    assert.ok(
      content.includes('Do NOT commit docs artifacts'),
      'executor constraints should prohibit committing SUMMARY.md, STATE.md, PLAN.md'
    );
  });

  // #7888: the file list reaches the commit verb as arguments (quick-run-verbs.process.test.cjs).
  test('Step 8 includes PLAN.md in file list', () => {
    const step8 = content.slice(content.indexOf('Step 8: Final commit'));
    assert.match(step8, /gsd_run query commit [^\n]* --files [^\n]*"@run:task_dir\/\{quick_id\}-PLAN\.md"/, 'Step 8 file list must include PLAN.md');
  });

  test('Step 8 runs unconditionally', () => {
    assert.ok(
      content.includes('MUST always run'),
      'Step 8 should state it must always run regardless of executor commits'
    );
  });

  test('a host without an isolation primitive is asked for in Step 2, before the run makes anything (#7888)', () => {
    for (const [file, firstWrite] of [['quick.md', 'gsd_run query init.quick '], ['quick-batch.md', 'steps/batch-init.md']]) {
      const text = fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf-8');
      const step2 = text.slice(text.indexOf('**Step 2: '));
      const asked = step2.search(/gsd_run check dispatch-gate --host-only [^\n]*--run \{run\}/);
      assert.ok(asked >= 0 && asked < step2.indexOf(firstWrite), `${file}: ${asked}`);
    }
  });

  test('quick.md defines TASK_TITLE, which its completion texts name (#7888)', () => {
    const text = fs.readFileSync(path.join(WORKFLOWS_DIR, 'quick.md'), 'utf-8');
    assert.match(text, /\$\{TASK_TITLE\}/);
    assert.match(text, /^\| `TASK_TITLE` \|/m);
  });

  // A resumed task that runs no executor must not stop on such a host.
  test('a quick run that goes on is asked only when an executor runs (#7888)', () => {
    const text = fs.readFileSync(path.join(WORKFLOWS_DIR, 'quick.md'), 'utf-8');
    const step2 = text.slice(text.indexOf('**Step 2: '), text.indexOf('**Step 2.5: '));
    assert.match(step2, /`resumed` is false and `values\.resume` is `null`/);
    const route = (stage) => step2.split(/\r?\n/).find((line) => line.startsWith(`- \`${stage}\``)) ?? '';
    assert.match(route('execute'), /--host-only/);
    for (const stage of ['unplanned', 'unrunnable', 'record', 'done']) assert.doesNotMatch(route(stage), /--host-only/, stage);
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2432-quick-plan-predispatch-commit.test.cjs — consolidation epic #1969 (B4 #1973)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2432-quick-plan-predispatch-commit (consolidation epic #1969 B4 #1973)", () => {
/**
 * Bug #2432: quick.md PLAN.md timing — worktree executor can't read PLAN.md
 *
 * The orchestrator must commit PLAN.md to the base branch BEFORE spawning the
 * worktree-isolated executor. Without this, the executor's first Read resolves
 * to a main-repo absolute path (not a worktree path), which primes CC's path
 * cache and causes subsequent Edit/Write calls to silently target the main repo
 * instead of the worktree (CC issue #36182 amplifier).
 *
 * Fix: Step 5.6 commits PLAN.md pre-dispatch when USE_WORKTREES is active.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const QUICK_MD = path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick.md');
const REPO_ROOT_FOR_SECTIONS = path.join(__dirname, '..');

/**
 * #2994 fragmentization moved Steps 4.5/4.75/5.5/5.6/6.5 out of quick.md into
 * gsd-core/workflows/quick/steps/*.md behind section markers. A plain
 * `content.indexOf('Step 5.6')` against the host now matches an unrelated
 * later CROSS-REFERENCE to "Step 5.6" (a mention inside the worktree-branch
 * guard prose), not the real heading — silently vacuous, since that
 * mis-anchored slice still happens to contain USE_WORKTREES/commit_docs/
 * PLAN.md/git add/git commit substrings from unrelated surrounding text.
 * Expand each `<!-- gsd:section id="X" ... -->...<!-- /gsd:section -->`
 * marker IN PLACE with its step file's content so Step 5.5/5.6/6/6.5 land
 * back at their original logical positions and ordering/slicing assertions
 * see the real step bodies again.
 */
function expandWorkflowSections(workflowPath) {
  const raw = fs.readFileSync(workflowPath, 'utf8');
  const markerRe = /<!-- gsd:section id="[\w-]+" when="[^"]*" -->[\s\S]*?<!-- \/gsd:section -->/g;
  return raw.replace(markerRe, (block) => {
    const pathMatch = block.match(/`([^`]+\.md)`/);
    if (!pathMatch) return block;
    const stepPath = path.join(REPO_ROOT_FOR_SECTIONS, pathMatch[1]);
    if (!fs.existsSync(stepPath)) return block;
    return fs.readFileSync(stepPath, 'utf8');
  });
}

describe('quick.md pre-dispatch PLAN.md commit (#2432)', () => {
  let content;

  test('quick.md exists', () => {
    assert.ok(fs.existsSync(QUICK_MD), 'gsd-core/workflows/quick.md must exist');
    content = expandWorkflowSections(QUICK_MD);
  });

  test('Step 5.6 exists between Step 5.5 and Step 6', () => {
    const step55 = content.indexOf('Step 5.5');
    const step56 = content.indexOf('Step 5.6');
    const step6  = content.indexOf('Step 6:');
    assert.ok(step55 !== -1, 'Step 5.5 must exist');
    assert.ok(step56 !== -1, 'Step 5.6 must exist');
    assert.ok(step6  !== -1, 'Step 6 must exist');
    assert.ok(step56 > step55, 'Step 5.6 must appear after Step 5.5');
    assert.ok(step56 < step6,  'Step 5.6 must appear before Step 6');
  });

  test('Step 5.6 is gated on the use_worktrees answer', () => {
    const step56Start = content.indexOf('Step 5.6');
    const step56Block = content.slice(step56Start, content.indexOf('Step 6:', step56Start));
    assert.match(step56Block, /use_worktrees/i);
  });

  // #7888: commit_docs and workflow.worktree_skip_hooks are read by git.commit-plan
  // (quick-run-verbs.process.test.cjs).
  test('Step 5.6 commits PLAN.md with the git.commit-plan verb', () => {
    const step56Start = content.indexOf('Step 5.6');
    const step56Block = content.slice(step56Start, content.indexOf('Step 6:', step56Start));
    assert.match(step56Block, /git\.commit-plan/);
    assert.match(step56Block, /PLAN\.md/);
  });

  test('executor prompt references PLAN.md via relative (worktree-rooted) path', () => {
    // QUICK_DIR is always set to ".planning/quick/..." (relative) so ${QUICK_DIR}/...PLAN.md
    // resolves relative to the worktree root, not the main repo absolute path.
    // Verify the executor prompt uses QUICK_DIR variable (not a hardcoded absolute path).
    const executorTask = content.indexOf('subagent_type="gsd-executor"');
    assert.ok(executorTask !== -1, 'executor Task() spawn must exist');
    // Find the files_to_read block near the executor spawn
    const filesBlock = content.lastIndexOf('<required_reading>', executorTask);
    const filesBlockEnd = content.indexOf('</required_reading>', filesBlock);
    const filesContent = content.slice(filesBlock, filesBlockEnd);
    assert.ok(
      /quick_dir|task_dir|\.planning\/quick/i.test(filesContent),
      'executor files_to_read must reference PLAN.md via relative QUICK_DIR path'
    );
    assert.ok(
      !filesContent.match(/\/home\/|\/Users\/|\/root\//),
      'executor files_to_read must NOT contain hardcoded absolute paths'
    );
  });

  test('#1265 records both parent base and plan commit for worktree dispatch', () => {
    const step56Start = content.indexOf('Step 5.6');
    const step6Start = content.indexOf('Step 6:', step56Start);
    const step56Block = content.slice(step56Start, step6Start);
    const step6Block = content.slice(step6Start, content.indexOf('After executor returns:', step6Start));

    assert.ok(
      /plan_parent/i.test(step56Block),
      'quick worktree mode must record the pre-dispatch parent SHA before committing PLAN.md (#1265)'
    );
    assert.ok(
      /plan_commit/i.test(step56Block),
      'quick worktree mode must record the PLAN.md commit SHA after the pre-dispatch commit (#1265)'
    );
    assert.ok(
      step6Block.includes('EXPECTED_BASE_ALTERNATE'),
      'executor guard embed must carry the alternate accepted base for parent-vs-plan worktree forks (#1265)'
    );
  });

  test('#1265 executor materializes PLAN.md from the plan commit when worktree starts at parent', () => {
    const executorTask = content.indexOf('subagent_type="gsd-executor"');
    assert.ok(executorTask !== -1, 'executor Task() spawn must exist');
    const promptStart = content.lastIndexOf('prompt="', executorTask);
    const promptEnd = content.indexOf('subagent_type="gsd-executor"', promptStart);
    const executorPrompt = content.slice(promptStart, promptEnd);

    assert.ok(
      executorPrompt.includes('git show') && /plan_commit/i.test(executorPrompt),
      'executor prompt must materialize PLAN.md from git show <plan-commit>:<plan-path> when absent (#1265)'
    );
    assert.ok(
      executorPrompt.indexOf('git show') < executorPrompt.indexOf('<required_reading>'),
      'PLAN.md materialization must be a first action before files_to_read can prime paths (#1265)'
    );
  });

  // The merge of the first run moved HEAD, so the base and the plan commit of that run are of no use.
  test('#7888: a gap-fix run of the executor asks the gate and the plan commit again', () => {
    const paragraph = content.split('\n').find((line) => line.startsWith('**Re-run executor to fix gaps'));
    assert.ok(paragraph, 'the gap-fix paragraph must exist');
    for (const step of ['Step 5.55', 'Step 5.6', 'Step 6']) assert.ok(paragraph.includes(step), `${step} is not run again`);
  });

  // A plan that no commit holds cannot be materialized: the executor then reads it at its own path.
  test('#7888: the materialize block is in the prompt only when a commit holds the plan', () => {
    const step56Start = content.indexOf('Step 5.6');
    assert.match(content.slice(step56Start, content.indexOf('Step 6:', step56Start)), /plan_in_commit/);
    const executorTask = content.indexOf('subagent_type="gsd-executor"');
    const prompt = content.slice(content.lastIndexOf('prompt="', executorTask), executorTask);
    const condition = prompt.indexOf('${plan_in_commit ?');
    assert.ok(condition !== -1 && condition < prompt.indexOf('git show'), 'git show must be under the plan_in_commit condition');
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2523-quick-deferred-items.test.cjs — consolidation epic #1969 (B4 #1973)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2523-quick-deferred-items (consolidation epic #1969 B4 #1973)", () => {
/**
 * Regression test for bug #2523
 *
 * workflows/quick.md Step 8 ("Build file list") listed PLAN.md, SUMMARY.md,
 * STATE.md, and mode-conditional CONTEXT.md / RESEARCH.md / VERIFICATION.md —
 * but omitted deferred-items.md. When an executor logs out-of-scope findings
 * to ${QUICK_DIR}/${quick_id}-deferred-items.md during task execution, that
 * file was left untracked after the final commit even with commit_docs: true.
 *
 * Fix: add a file-existence-gated entry for deferred-items.md to Step 8.
 */

'use strict';

// #6053: the fences run below guard GSD_WS; a user's shell has it set (empty without a workstream).
process.env.GSD_WS = '';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const WORKFLOW_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick.md');

describe('bug #2523: quick-task final commit includes deferred-items.md', () => {
  const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');

  test('workflow file exists', () => {
    assert.ok(fs.existsSync(WORKFLOW_PATH), 'gsd-core/workflows/quick.md must exist');
  });

  test('Step 8 file list references deferred-items.md', () => {
    const step8Idx = content.indexOf('Step 8: Final commit');
    assert.notEqual(step8Idx, -1, 'Step 8 section must exist in quick.md');

    const step8Section = content.slice(step8Idx, step8Idx + 2000);
    assert.ok(
      step8Section.includes('deferred-items.md'),
      'Step 8 file list must include deferred-items.md. ' +
      'Without this, any out-of-scope findings logged by the executor to ' +
      '${QUICK_DIR}/${quick_id}-deferred-items.md are left untracked after commit (bug #2523).'
    );
  });

  test('deferred-items.md entry is conditional on file existence', () => {
    // A bullet of the list whose heading sentence takes only the files that exist, and the bullet names no mode.
    assert.match(
      content,
      /those of these files that exist, or with nothing\.[^\r\n]*:\r?\n(?:- [^\r\n]*\r?\n)*- `\$\{QUICK_DIR\}\/\$\{quick_id\}-deferred-items\.md`\r?\n/,
      'The deferred-items.md entry must be gated on file existence (not a mode flag). ' +
      'deferred-items.md can be created in any quick-task run, regardless of mode.'
    );
  });
});
  });
}

// ─── #5085: an isolated executor is handed a worktree-relative SUMMARY path ───
//
// `init.quick` reports `quick_dir` as an ABSOLUTE path in the primary checkout.
// Under `isolation="worktree"` the executor was told to write its SUMMARY there,
// which `gsd-worktree-path-guard` blocks (it is outside the worktree root), and
// the guard does not cover Bash, so the denied write got copied around the
// block. The isolated executor now writes a worktree-relative path (the guard
// ignores relative paths); `worktree.cleanup-wave` already rescues an
// uncommitted `*SUMMARY.md` from the worktree into the same relative path in
// the primary checkout, so the orchestrator's later `${QUICK_DIR}` check holds.
{
  const quickMd = fs.readFileSync(path.join(WORKFLOWS_DIR, 'quick.md'), 'utf-8');

  // #7888: init.quick prints quick_dir_rel (quick-run-verbs.process.test.cjs covers it); the workflow uses the field.
  describe('#5085: quick executor SUMMARY path under worktree isolation', () => {
    test('the executor SUMMARY target is the relative path when isolated, the absolute one otherwise', () => {
      const m = quickMd.match(/- Create summary at: (.+?)\/\$?\{quick_id\}-SUMMARY\.md/);
      assert.ok(m, 'executor constraints must name the SUMMARY target');
      assert.match(m[1], /harness-worktree[^?]*\?\s*\{?quick_dir_rel\}?\s*:\s*\{?quick_dir\b|harness-worktree[^?]*\?\s*QUICK_DIR_REL\s*:\s*QUICK_DIR/i);
    });

    test('a denied write is reported and stops the run — never copied around with Bash', () => {
      assert.match(quickMd, /denied by gsd-worktree-path-guard[\s\S]{0,300}stop and report/i);
      assert.match(quickMd, /not (?:to )?(?:route|work) around[\s\S]{0,120}(?:cp|mv)/i);
    });
  });
}

// The Glob tool returns files, so a pattern that ends with a folder finds no task.
describe('#7888: quick list searches for the files of the tasks', () => {
  const command = fs.readFileSync(path.join(__dirname, '..', 'commands', 'gsd', 'quick.md'), 'utf8');
  const list = command.slice(command.indexOf('## LIST subcommand'), command.indexOf('## STATUS subcommand'));

  test('one search for the files, and the prefixed artifact names before the bare ones', () => {
    assert.ok(list.includes('{planning_root}/quick/*/*`'), 'the pattern must match files');
    assert.ok(!list.includes('{planning_root}/quick/*/`'), 'a folder pattern matches nothing');
    for (const name of ['-PLAN.md', '-SUMMARY.md']) assert.ok(list.includes(name), `${name} is not looked for`);
  });
});
