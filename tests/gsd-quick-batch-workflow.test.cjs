'use strict';

/**
 * gsd-quick-batch-workflow.test.cjs — structural + byte-budget tests for the
 * `/gsd:quick-batch` command and workflow markdown (#3676, Phase 4 of epic
 * #3344, ADR-1239 "Quick-batch binding").
 *
 * Named `gsd-quick-batch-*` (not `quick-batch-*`) deliberately:
 * `scripts/lint-test-file-count.cjs` buckets any `quick-batch-*.test.cjs`
 * file under the `quick-batch`/`quick-batch-dispatch`/
 * `quick-batch-command-router` production-module buckets by longest-prefix
 * match, and all three are already at their 2-file cap from the CORE-layer
 * pass. This file tests MARKDOWN (no corresponding compiled `.cjs` module),
 * so a `gsd-` prefix keeps it out of every existing bucket.
 *
 * Follows the SAME established testing convention this repo already uses
 * for large workflow files — structural assertions on parsed sections/
 * fenced blocks (e.g. `tests/quick-research.test.cjs`, `tests/
 * quick-branching.test.cjs`) — not `.includes()` on production `.cjs`
 * SOURCE (the `local/no-source-grep` rule targets `.cjs`/`.js`/`.ts`
 * source files, not workflow/command markdown, which is data/prose).
 *
 * Design doc: `.gsd/phase/feat-3676-quick-batch-command-workflow/40-design.md`
 * Test matrix: `.gsd/phase/feat-3676-quick-batch-command-workflow/50-test-matrix.md`
 * Rows covered here: 13-21, 25, 29, 30, 31, 36, 38, 39 (byte cap), 44.
 * Rows 46/47 (CLI routing) are already covered end-to-end by
 * tests/quick-batch-command-router.test.cjs.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { lfByteCount } = require('../scripts/workflow-size.cjs');
const { NEW_FILE_CAP } = require('./helpers/emitted-diff.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { createSkipUnless, platformSkip } = require('./helpers/bash-probe.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');

/**
 * Extract the text strictly between an opening and closing tag, by line
 * index rather than a `[\s\S]*?` regex over readFileSync content (CWE-1333
 * catastrophic-backtracking class; `local/no-unbounded-quantifier`).
 */
function extractTagBody(content, openTag, closeTag) {
  const lines = splitLines(content);
  const startIdx = lines.findIndex((l) => l.includes(openTag));
  if (startIdx === -1) return null;
  const endIdx = lines.findIndex((l, i) => i > startIdx && l.includes(closeTag));
  if (endIdx === -1) return null;
  return lines.slice(startIdx + 1, endIdx).join('\n');
}

const COMMAND_PATH = path.join(__dirname, '..', 'commands', 'gsd', 'quick-batch.md');
const WORKFLOW_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick-batch.md');
const STEPS_DIR = path.join(__dirname, '..', 'gsd-core', 'workflows', 'quick-batch', 'steps');

function readStep(name) {
  return fs.readFileSync(path.join(STEPS_DIR, name), 'utf-8');
}

// ─── Command frontmatter (rows 5,7,8,9,10,13-15) ────────────────────────────

describe('quick-batch command: frontmatter and objective', () => {
  test('commands/gsd/quick-batch.md exists', () => {
    assert.ok(fs.existsSync(COMMAND_PATH));
  });

  test('argument-hint advertises --jobs/--validate/--research/--resume/--file', () => {
    const content = fs.readFileSync(COMMAND_PATH, 'utf-8');
    const hintLine = splitLines(content).find((l) => l.includes('argument-hint'));
    assert.ok(hintLine, 'should have argument-hint line');
    for (const flag of ['--file', '--jobs', '--validate', '--research', '--resume']) {
      assert.ok(hintLine.includes(flag), `argument-hint should mention ${flag}`);
    }
  });

  test('objective documents --discuss/--full as rejected in v1', () => {
    const content = fs.readFileSync(COMMAND_PATH, 'utf-8');
    const objectiveBody = extractTagBody(content, '<objective>', '</objective>');
    assert.ok(objectiveBody, 'should have <objective> section');
    assert.match(objectiveBody, /--discuss/);
    assert.match(objectiveBody, /--full/);
    assert.match(objectiveBody, /rejected/i);
  });

  test('process routes argument validation through the quick-batch CLI verb, not inline re-derivation', () => {
    const content = fs.readFileSync(COMMAND_PATH, 'utf-8');
    const processBody = extractTagBody(content, '<process>', '</process>');
    assert.ok(processBody, 'should have <process> section');
    assert.match(processBody, /quick-batch parse-args/);
  });

  // #3676 review pass 3 (Security finding 1): commands/gsd/quick.md carries a
  // <security_notes> block naming the DATA_START/DATA_END boundary
  // convention for content reaching agent prompts (line 176) — quick-batch.md
  // had no equivalent section at all.
  test('security_notes documents the $ARGUMENTS quoting fix and the DATA_START/DATA_END prompt boundary', () => {
    const content = fs.readFileSync(COMMAND_PATH, 'utf-8');
    const securityBody = extractTagBody(content, '<security_notes>', '</security_notes>');
    assert.ok(securityBody, 'should have <security_notes> section');
    assert.match(securityBody, /--stdin/);
    assert.match(securityBody, /heredoc/);
    assert.match(securityBody, /DATA_START/);
    assert.match(securityBody, /DATA_END/);
  });

  test('the typed text is passed to quick-batch parse-args on stdin via a quoted heredoc, never as a shell argument (#4780)', () => {
    const content = fs.readFileSync(COMMAND_PATH, 'utf-8');
    const processBody = extractTagBody(content, '<process>', '</process>');
    assert.ok(processBody, 'should have <process> section');
    assert.match(processBody, /parse-args --raw --stdin/);
    assert.match(processBody, /<<'GSD_QUICK_BATCH_ARGS_END'/);
    assert.doesNotMatch(processBody, /--text\s+"/, 'the typed text must never sit inside a double-quoted shell argument');
  });
});

// ─── Workflow byte-size boundary (row 49, ADR 1610 NEW_FILE_CAP) ────────────

describe('quick-batch workflow: byte-size boundary (row 49)', () => {
  test('gsd-core/workflows/quick-batch.md exists', () => {
    assert.ok(fs.existsSync(WORKFLOW_PATH));
  });

  test(`main workflow file is under the ${NEW_FILE_CAP}-byte NEW_FILE_CAP (ADR 1610) — a brand-new workflow file gets the tighter cap, not the grandfathered DEFAULT_CAP`, () => {
    const bytes = lfByteCount(WORKFLOW_PATH);
    assert.ok(
      bytes <= NEW_FILE_CAP,
      `gsd-core/workflows/quick-batch.md is ${bytes} bytes, exceeding NEW_FILE_CAP (${NEW_FILE_CAP}) — extract more content into gsd-core/workflows/quick-batch/steps/*.md fragments`,
    );
  });

  test('quick-batch has at least 5 lazy-loaded step fragments (design doc requirement)', () => {
    const files = fs.readdirSync(STEPS_DIR).filter((f) => f.endsWith('.md'));
    assert.ok(files.length >= 5, `expected >= 5 step fragments, found ${files.length}: ${files.join(', ')}`);
  });

  // #3676 review pass 3 (Security finding 2): the workflow's own runtime
  // invocation must use quoted --text "$ARGUMENTS", not unquoted -- $ARGUMENTS
  // (shell word-splitting/pathname expansion before the parser sees raw,
  // attacker-influenced task text).
  test('main workflow passes the typed text to quick-batch parse-args on stdin via a quoted heredoc (#4780)', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.match(content, /quick-batch parse-args --raw --stdin/);
    assert.match(content, /<<'GSD_QUICK_BATCH_ARGS_END'/);
    assert.doesNotMatch(content, /quick-batch parse-args --raw --text\s+"/, 'the typed text must never sit inside a double-quoted shell argument');
    assert.doesNotMatch(content, /quick-batch parse-args --raw -- \$ARGUMENTS(?!")/, 'must never pass raw, unquoted $ARGUMENTS to the parser');
  });
});

// ─── Prompt-injection boundaries on raw task text (Security finding 1) ──────

describe('quick-batch leaf prompts: DATA_START/DATA_END boundary on every raw task description (Security finding 1)', () => {
  for (const [file, label] of [
    ['research-phase.md', 'researcher'],
    ['planner-wave.md', 'planner'],
    ['plan-checker-loop.md', 'plan-checker'],
    ['verification-wave.md', 'verifier'],
  ]) {
    test(`${file} (${label}) wraps \${description} in a DATA_START/DATA_END security_context boundary`, () => {
      const content = readStep(file);
      assert.match(content, /<security_context>/, `${file} must declare a <security_context> block`);
      assert.match(content, /SECURITY:.*DATA_START.*DATA_END/s, `${file}'s security_context must name the DATA_START/DATA_END boundary`);
      assert.match(content, /DATA_START\s*\n\s*\$\{description\}\s*\n\s*DATA_END/, `${file} must wrap \${description} itself between DATA_START/DATA_END, not just mention the convention`);
    });
  }

  test('planner-wave.md ALSO wraps the shared ${TASK_CATALOG_TABLE} (every item\'s raw description) in its own DATA_START/DATA_END boundary', () => {
    const content = readStep('planner-wave.md');
    assert.match(content, /DATA_START\s*\n\s*\$\{TASK_CATALOG_TABLE\}\s*\n\s*DATA_END/);
  });
});

// ─── Isolation model coverage (rows 20-22) ──────────────────────────────────

describe('quick-batch workflow: isolation model coverage (rows 20-22)', () => {
  test('worktree-dispatch.md covers harness-worktree, orchestrator-worktree, and none', () => {
    const content = readStep('worktree-dispatch.md');
    assert.match(content, /isolation == "harness-worktree"/);
    assert.match(content, /isolation == "orchestrator-worktree"/);
    assert.match(content, /isolation == "none"/);
  });

  test('worktree create/executor dispatch is serialized (one Agent() per message, run_in_background)', () => {
    const content = readStep('worktree-dispatch.md');
    assert.match(content, /ONE AT A TIME/);
    assert.match(content, /run_in_background: true/);
  });

  test('row 38: auto-degrades to sequential on stale worktree fork base', () => {
    const content = readStep('worktree-dispatch.md');
    assert.match(content, /worktree\.base-check/);
    assert.match(content, /shouldDegrade/);
  });
});

// ─── Single-writer invariant (row 18) ───────────────────────────────────────

describe('quick-batch workflow: single-writer invariant on the executor (row 18)', () => {
  test('executor prompt forbids invoking /gsd:quick and forbids writing BATCH.json/STATE/ROADMAP', () => {
    const content = readStep('worktree-dispatch.md');
    assert.match(content, /NEVER invoke \/gsd:quick/);
    assert.match(content, /NEVER write .*BATCH\.json/);
    assert.match(content, /Do NOT update STATE\.md or ROADMAP\.md/);
  });
});

// ─── Merge validation reuses the bounded primitive (row 25) ─────────────────

describe('quick-batch workflow: merge validated via the existing bounded primitive (row 25)', () => {
  test('merge-wave.md calls worktree.cleanup-wave, never hand-rolled git merge', () => {
    const content = readStep('merge-wave.md');
    assert.match(content, /worktree\.cleanup-wave/);
    assert.match(content, /never hand-roll `git merge`/);
  });

  test('merge-wave.md routes non-merged outcomes via quick-batch merge-routing and preserves the worktree', () => {
    const content = readStep('merge-wave.md');
    assert.match(content, /quick-batch merge-routing/);
    assert.match(content, /preserveWorktree/);
  });
});

// ─── Research / plan-checker / verification leaves (rows 16,17,19) ─────────

describe('quick-batch workflow: optional per-item leaves (rows 16,17,19)', () => {
  test('row 16: research-phase.md dispatches gsd-phase-researcher before planning', () => {
    const content = readStep('research-phase.md');
    assert.match(content, /subagent_type="gsd-phase-researcher"/);
  });

  test('row 17: plan-checker-loop.md caps revision at 2 iterations', () => {
    const content = readStep('plan-checker-loop.md');
    assert.match(content, /max 2 iterations/i);
    assert.match(content, /iteration >= 2/);
  });

  test('row 19: verification-wave.md routes status via the canonical verification.status query', () => {
    const content = readStep('verification-wave.md');
    assert.match(content, /query verification\.status/);
  });

  test('row 30: verification-wave.md never calls quick-batch complete for a human_needed item', () => {
    const content = readStep('verification-wave.md');
    assert.match(content, /human_needed/);
    assert.match(content, /Do NOT call `quick-batch complete`/);
  });

  test('row 31: verification-wave.md fails a gaps_found item without rollback or retry', () => {
    const content = readStep('verification-wave.md');
    assert.match(content, /gaps_found/);
    assert.match(content, /NO automatic gap-fix retry/);
    assert.match(content, /NO rollback/);
  });
});

// ─── Planning/checking failure blocks execution (row 29) ────────────────────

describe('quick-batch workflow: a plan/check failure blocks that item\'s execution (row 29)', () => {
  test('planner-wave.md marks a missing PLAN.md item failed rather than dispatching an executor for it', () => {
    const content = readStep('planner-wave.md');
    assert.match(content, /mark[\s\S]{0,10}that item `failed`/);
  });
});

// ─── Submodule guard (rows 36,44) ────────────────────────────────────────────

describe('quick-batch workflow: submodule fail-loud commit-time guard (rows 36,44)', () => {
  test('main workflow parses SUBMODULE_PATHS from .gitmodules', () => {
    const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
    assert.match(content, /SUBMODULE_PATHS/);
    assert.match(content, /\.gitmodules/);
  });

  test('worktree-dispatch.md embeds the submodule_commit_guard per executor prompt', () => {
    const content = readStep('worktree-dispatch.md');
    assert.match(content, /submodule_commit_guard/);
  });
});

// ─── Crash-window duplicate-dispatch guard (#3677, epic #3344 Phase 5) ──────

describe('quick-batch workflow: worktree-dispatch.md never re-dispatches an item that already finished executing (crash-window guard)', () => {
  test('Step 6 drops any quick_id whose SUMMARY.md already exists before computing spawn-plan, mirroring planner-wave.md\'s PLAN.md-existence check', () => {
    const content = readStep('worktree-dispatch.md');
    assert.match(content, /Crash-window guard/i, 'worktree-dispatch.md must document the crash-window duplicate-dispatch guard');
    assert.match(content, /NEVER re-dispatch it into a second worktree/, 'the guard must explicitly forbid re-dispatch');
    assert.match(content, /\$\{item_dir\}\/\$\{quick_id\}-SUMMARY\.md/, 'the guard must check the same on-disk SUMMARY.md path merge-wave.md already uses');
  });

  test('the guard is positioned before spawn-plan is computed, not after (a post-hoc check cannot prevent the duplicate dispatch)', () => {
    const content = readStep('worktree-dispatch.md');
    const lines = splitLines(content);
    const guardIdx = lines.findIndex((l) => /Crash-window guard/i.test(l));
    const spawnPlanIdx = lines.findIndex((l) => l.includes('quick-batch spawn-plan'));
    assert.ok(guardIdx !== -1, 'crash-window guard section must exist');
    assert.ok(spawnPlanIdx !== -1, 'spawn-plan call must exist');
    assert.ok(guardIdx < spawnPlanIdx, 'the crash-window guard must appear BEFORE the spawn-plan call, or it cannot prevent this round\'s duplicate dispatch');
  });

  test('the guard explains the item is not lost — merge-wave.md\'s own SUMMARY.md-on-disk criterion still picks it up', () => {
    const content = readStep('worktree-dispatch.md');
    assert.match(content, /merge-wave\.md/, 'the guard must point at merge-wave.md as the item\'s recovery path');
    assert.match(content, /not remove it from the batch/i);
  });
});

// ─── Durable worktree-recovery persistence (#3677) ──────────────────────────
//
// The ephemeral $QUICK_BATCH_WORKTREE_MANIFEST does not survive a
// coordinator crash/restart (fresh mktemp file every process) — Step 6 must
// durably persist worktree_path/branch/expected_base onto BATCH.json so a
// RESUMED process's Step 7 can recover them for an item the crash-window
// guard correctly did not re-dispatch.

describe('quick-batch workflow: durable worktree-recovery persistence (#3677)', () => {
  test('worktree-dispatch.md persists dispatchedWorktree/dispatchedBranch/dispatchedBase via quick-batch update right after recording the ephemeral manifest entry', () => {
    const content = readStep('worktree-dispatch.md');
    assert.match(content, /Durable worktree-recovery persistence/i);
    assert.match(content, /dispatchedWorktree/);
    assert.match(content, /dispatchedBranch/);
    assert.match(content, /dispatchedBase/);
    assert.match(content, /quick-batch update --batch/);
  });

  test('merge-wave.md falls back to the durable triple when the ephemeral manifest has no entry for a crash-recovered item', () => {
    const content = readStep('merge-wave.md');
    assert.match(content, /Durable fallback/i);
    assert.match(content, /dispatched_worktree/);
    assert.match(content, /dispatched_branch/);
    assert.match(content, /dispatched_base/);
  });

  test('merge-wave.md clears the durable triple back to null after a successful merge_removed (the worktree no longer exists on disk)', () => {
    const content = readStep('merge-wave.md');
    assert.match(content, /Clear the\s*\n?\s*durable worktree-recovery fields now/i);
    assert.match(content, /"dispatchedWorktree":null,"dispatchedBranch":null,"dispatchedBase":null/);
  });

  test('merge-wave.md fails closed (never guesses) when an item has no worktree record anywhere', () => {
    const content = readStep('merge-wave.md');
    assert.match(content, /NO_WORKTREE_RECORD/);
    assert.match(content, /fail closed, never guess/);
    assert.match(content, /missing durable worktree/);
  });
});

// ─── #7474: merge-wave.md's blocks run ──────────────────────────────────────
//
// The manifest append was a comment, so cleanup-wave got an empty list and no item was merged. Steps 3 and 4 run
// here as shipped, with the built CLI, on two items that each have their own worktree, branch and base.

const posixSh = (interpreter) => posixBashSkip() || (interpreter === 'zsh'
  ? (process.platform !== 'darwin' ? platformSkip('zsh behavior tests run on the macOS lane') : createSkipUnless()('zsh'))
  : false);

function mergeWaveFence(marker) {
  const lines = splitLines(readStep('merge-wave.md'));
  const hit = scanFencedBlocks(lines).filter((b) => b.closeLineIdx !== -1)
    .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n'))
    .filter((body) => body.includes(marker));
  assert.equal(hit.length, 1, `one merge-wave fence holds ${marker}`);
  return hit[0];
}

/** Build a two-item batch, let `drop` blank durable fields, and run the build and cleanup fences. */
function runMergeWave(interpreter, drop = () => ({})) {
  const dir = fs.realpathSync(createTempDir('gsd-7474-qb-'));
  try {
    const tools = path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs');
    const env = isolatedEnv({ home: dir, override: {
      TOOLS: tools, TMPDIR: dir, GSD_WS: '',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test',
    } });
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, '.planning'), { recursive: true });
    const sh = (source) => {
      const res = runHook('-c', [source], { interpreter, cwd: repo, env });
      assert.equal(res.exitCode, 0, `${source.slice(0, 200)}\n${res.stdout}\n${res.stderr}`);
      return res.stdout.trim();
    };
    const cli = (args) => sh(`node "$TOOLS" ${args}`);
    fs.writeFileSync(path.join(repo, '.planning', 'STATE.md'), '# State\n');
    fs.writeFileSync(path.join(repo, '.planning', 'ROADMAP.md'), '# Roadmap\n');
    // The first description is longer than the slug limit, so the folder name is a cut one.
    fs.writeFileSync(path.join(repo, '.planning', 'tasks.md'),
      '- add the first file with a description that is much longer than the sixty character slug limit\n'
      + '- add the second file $(touch pwned)\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.planning/\n');
    sh('git init -q && git add .gitignore && git commit -qm base');
    const created = JSON.parse(cli('quick-batch create --file tasks.md --raw'));
    const { batchId } = created;
    const items = created.manifest.items.map((item, i) => ({ ...item, file: `file-${i}.txt` }));
    for (const [i, item] of items.entries()) {
      item.base = sh('git rev-parse HEAD');
      item.branch = `worktree-agent-${item.quick_id}`;
      item.worktree = path.join(dir, `wt-${i}`);
      sh(`git worktree add -q -b ${item.branch} "${item.worktree}" ${item.base}`);
      sh(`cd "${item.worktree}" && echo x > ${item.file} && git add ${item.file} && git commit -qm ${item.file}`);
      // The next item forks from a later commit, so the two bases differ.
      sh('git commit -q --allow-empty -m next');
      // The folder the planner and executor steps make: the same slug verb on the same description, with the leading
      // space the workflow blocks pass so that a description starting with `-` is not read as a flag. The space counts
      // towards the length limit.
      fs.writeFileSync(path.join(dir, 'description'), item.description);
      const slug = sh(`node "$TOOLS" query generate-slug " $(cat "${path.join(dir, 'description')}")" --raw`);
      assert.ok(slug.length <= 60, slug);
      const itemDir = path.join(repo, '.planning', 'quick', `${item.quick_id}-${slug}`);
      fs.mkdirSync(itemDir, { recursive: true });
      fs.writeFileSync(path.join(itemDir, `${item.quick_id}-PLAN.md`), `---\nfiles_modified:\n  - ${item.file}\n---\n`);
    }
    const updates = items.map((item, i) => ({
      quickId: item.quick_id, dispatchedWorktree: item.worktree, dispatchedBranch: item.branch, dispatchedBase: item.base,
      ...drop(i),
    }));
    fs.writeFileSync(path.join(dir, 'updates.json'), JSON.stringify(updates));
    cli(`quick-batch update --batch ${batchId} --updates "$(cat "${path.join(dir, 'updates.json')}")"`);
    const out = sh([
      'gsd_run() { node "$TOOLS" "$@"; }',
      `quick_dir=.planning/quick quick_batches_dir=.planning/quick-batches BATCH_ID=${batchId}`,
      `mergeable=(${items.map((item) => item.quick_id).join(' ')})`,
      mergeWaveFence('quick-batch cleanup-entry'),
      'cp "$MERGE_MANIFEST_PATH" ../manifest.json',
      mergeWaveFence('worktree.cleanup-wave --manifest'),
      '[ ! -e "$MERGE_MANIFEST_PATH" ] && echo MANIFEST_REMOVED',
    ].join('\n'));
    return {
      out, items,
      entries: JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf-8')).worktrees,
      merged: items.filter((item) => fs.existsSync(path.join(repo, item.file))).map((item) => item.file),
      pwned: fs.existsSync(path.join(repo, 'pwned')),
    };
  } finally {
    cleanup(dir);
  }
}

describe('quick-batch workflow: merge-wave.md builds the manifest and merges (#7474)', () => {
  for (const interpreter of ['bash', 'zsh']) {
    const skip = posixSh(interpreter);
    test(`two items are merged, each with its own path, branch and base (${interpreter})`, { skip }, () => {
      const { out, items, entries, merged, pwned } = runMergeWave(interpreter);
      assert.deepEqual(entries.map((e) => [e.worktree_path, e.branch, e.expected_base]),
        items.map((item) => [item.worktree, item.branch, item.base]), out);
      assert.notEqual(items[0].base, items[1].base);
      assert.match(out, /^QB_CLEANUP_RC=0$/m);
      assert.match(out, /^MANIFEST_REMOVED$/m);
      assert.deepEqual(merged, ['file-0.txt', 'file-1.txt'], out);
      assert.equal(pwned, false, 'the description is data');
    });

    for (const field of ['dispatchedWorktree', 'dispatchedBranch', 'dispatchedBase']) {
      test(`an item with no ${field} is refused and the other still merges (${interpreter})`, { skip }, () => {
        const { out, items, entries, merged } = runMergeWave(interpreter, (i) => (i === 1 ? { [field]: null } : {}));
        assert.match(out, new RegExp(`^NO_WORKTREE_RECORD quick_id=${items[1].quick_id}$`, 'm'));
        assert.deepEqual(entries.map((e) => e.branch), [items[0].branch], out);
        assert.deepEqual(merged, ['file-0.txt'], out);
      });
    }

    test(`an empty manifest is reported, not hidden (${interpreter})`, { skip }, () => {
      const { out, entries, merged } = runMergeWave(interpreter, () => ({ dispatchedBase: null }));
      assert.deepEqual(entries, []);
      assert.match(out, /empty_manifest/);
      assert.match(out, /^QB_CLEANUP_RC=[1-9]\d*$/m);
      assert.deepEqual(merged, []);
    });
  }
});

// #7474: the CLI reads a relative --file from .planning/, and the documented form is the path from the project root.
/** The batch-init.md fence that holds `marker`. */
function batchInitFence(marker) {
  const lines = splitLines(readStep('batch-init.md'));
  const hit = scanFencedBlocks(lines).filter((b) => b.closeLineIdx !== -1)
    .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx))
    .filter((body) => body.some((line) => line.includes(marker)));
  assert.equal(hit.length, 1, `one batch-init fence holds ${marker}`);
  return hit[0].join('\n');
}

/**
 * Run one batch-init fence in a throwaway project. `file` is what was typed after --file, or null for the inline list;
 * `workstream` scopes quick_dir, and `relative` gives it as a path from the project root.
 * `text` is the whole argument text instead; `preset` is a TASK_FILE already set, relative to .planning/.
 */
function runBatchInit(interpreter, { file = null, workstream = '', relative = false, text = null, preset = null }) {
  const dir = fs.realpathSync(createTempDir('gsd-7474-qbi-'));
  try {
    const repo = path.join(dir, 'repo');
    const planning = path.join(repo, '.planning');
    const scoped = workstream ? path.join(planning, 'workstreams', workstream) : planning;
    fs.mkdirSync(path.join(planning, 'my lists'), { recursive: true });
    fs.mkdirSync(scoped, { recursive: true });
    const list = '- add the first file\n- add the second file\n';
    for (const file_ of [path.join(planning, 'my-tasks.md'), path.join(planning, 'my lists', 'two words.md'),
      path.join(scoped, 'scoped.md'), path.join(repo, 'README.md'), path.join(planning, 'same.md'),
      // The same name in the project root: the one in .planning/ is the one read.
      path.join(repo, 'same.md')]) fs.writeFileSync(file_, list);
    fs.symlinkSync(path.join(repo, 'README.md'), path.join(planning, 'link.md'));
    fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n');
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n');
    const quickDir = path.join(scoped, 'quick');
    const typed = text ?? (file === null ? '' : `--file ${file.replace('<planning>', planning)}`);
    fs.writeFileSync(path.join(dir, 'list'), list);
    const presetPath = preset === null ? null : path.join(planning, preset);
    if (presetPath) fs.writeFileSync(presetPath, list);
    const source = [
      'gsd_run() { node "$TOOLS" "$@"; }',
      // The inline list: the mktemp block makes the file, the copy stands for the Write tool.
      ...(file === null && text === null && preset === null ? [batchInitFence('$(mktemp'), 'cat "$LIST" > "$TASK_FILE"'] : []),
      batchInitFence('quick-batch create --file').replace('$ARGUMENTS', () => typed),
      `printf 'QB_CREATE_RC=%s\\n' "$QB_CREATE_RC"`,
    ].join('\n');
    const env = isolatedEnv({ home: dir, override: {
      TOOLS: path.join(__dirname, '..', 'gsd-core', 'bin', 'gsd-tools.cjs'),
      quick_dir: relative ? path.relative(repo, quickDir) : quickDir,
      LIST: path.join(dir, 'list'), GSD_WS: workstream ? `--ws ${workstream}` : '',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test',
      ...(presetPath ? { TASK_FILE: presetPath } : {}),
    } });
    const init = runHook('-c', ['git init -q && git commit -q --allow-empty -m base'],
      { interpreter: 'bash', cwd: repo, env });
    assert.equal(init.exitCode, 0, init.stderr);
    const res = runHook('-c', [source], { interpreter, cwd: repo, env });
    return {
      res,
      tmpLeft: fs.readdirSync(scoped).some((name) => name.startsWith('.quick-batch-task-list')),
      presetKept: presetPath !== null && fs.existsSync(presetPath),
    };
  } finally {
    cleanup(dir);
  }
}

describe('quick-batch workflow: batch-init.md takes a task file from the project root or from .planning/ (#7474)', () => {
  for (const interpreter of ['bash', 'zsh']) {
    const skip = posixSh(interpreter);
    const created = (options) => {
      const { res, tmpLeft } = runBatchInit(interpreter, options);
      assert.match(res.stdout, /^QB_CREATE_RC=0$/m, `${JSON.stringify(options)}\n${res.stdout}\n${res.stderr}`);
      return tmpLeft;
    };

    test(`a task file in .planning/ is read, however it is spelled (${interpreter})`, { skip }, () => {
      for (const file of ['.planning/my-tasks.md', 'my-tasks.md', '".planning/my lists/two words.md"',
        "'my lists/two words.md'", '"<planning>/my-tasks.md"']) created({ file });
      created({ file: '.planning/workstreams/foo/scoped.md', workstream: 'foo' });
      created({ file: '.planning/my-tasks.md', workstream: 'foo' });
      created({ file: '.planning/my-tasks.md', relative: true });
      created({ file: 'same.md' });
    });

    test(`--file is read with a space, with = and quoted (${interpreter})`, { skip }, () => {
      for (const text of ['--file my-tasks.md', '--file=my-tasks.md', '--file="my-tasks.md"']) created({ text });
    });

    test(`a TASK_FILE that is set wins over --file, and a file of the user's stays (${interpreter})`, { skip }, () => {
      for (const preset of ['my-tasks.md', 'my lists/.quick-batch-task-list-abcdef']) {
        const { res, presetKept } = runBatchInit(interpreter, { preset, text: '--file no-such-list.md' });
        assert.match(res.stdout, /^QB_CREATE_RC=0$/m, `${preset}\n${res.stdout}\n${res.stderr}`);
        assert.equal(presetKept, true, preset);
      }
    });

    test(`a file outside .planning/ is refused by the CLI (${interpreter})`, { skip }, () => {
      for (const file of ['README.md', '.planning/link.md', 'link.md']) {
        const { res } = runBatchInit(interpreter, { file });
        assert.match(res.stdout, /^QB_CREATE_RC=[1-9]\d*$/m, file);
        assert.match(res.stderr + res.stdout, /Path escapes allowed directory/, file);
      }
    });

    // A fixed name lets two runs in one folder read or remove each other's list.
    test(`the inline list gets a file of its own on every run (${interpreter})`, { skip }, () => {
      const dir = createTempDir('gsd-7474-qbl-');
      try {
        const source = batchInitFence('$(mktemp');
        const made = [1, 2].map(() => {
          const res = runHook('-c', [source], {
            interpreter, cwd: dir, env: isolatedEnv({ home: dir, override: { quick_dir: path.join(dir, 'quick'), GSD_WS: '' } }),
          });
          assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
          const printed = /^\w+=(.+)$/m.exec(res.stdout);
          assert.ok(printed, `the block prints the path: ${res.stdout}`);
          assert.equal(fs.existsSync(printed[1]), true, printed[1]);
          return printed[1];
        });
        assert.notEqual(made[0], made[1]);
      } finally {
        cleanup(dir);
      }
    });

    test(`the inline list file is read and removed (${interpreter})`, { skip }, () => {
      for (const workstream of ['', 'foo']) {
        for (const relative of [false, true]) assert.equal(created({ workstream, relative }), false);
      }
    });
  }
});

// ─── planner-quick-batch mode (rows 13-15) ──────────────────────────────────

describe('quick-batch planner mode: agents/gsd-planner.md extension (rows 13-15)', () => {
  const plannerPath = path.join(__dirname, '..', 'agents', 'gsd-planner.md');
  const refPath = path.join(__dirname, '..', 'gsd-core', 'references', 'planner-quick-batch.md');

  test('agents/gsd-planner.md additively wires the quick-batch mode reference', () => {
    const content = fs.readFileSync(plannerPath, 'utf-8');
    assert.match(content, /quick-batch.*planner-quick-batch\.md|planner-quick-batch\.md/);
  });

  test('gsd-core/references/planner-quick-batch.md exists and requires depends_on/files_modified ALWAYS', () => {
    assert.ok(fs.existsSync(refPath));
    const content = fs.readFileSync(refPath, 'utf-8');
    assert.match(content, /ALWAYS required, regardless of whether/);
    assert.match(content, /depends_on/);
    assert.match(content, /files_modified/);
  });

  test('planner-wave.md always requests depends_on/files_modified regardless of --validate (row 14)', () => {
    const content = readStep('planner-wave.md');
    assert.match(content, /ALWAYS emit `depends_on`/);
    assert.match(content, /ALWAYS emit `files_modified`/);
    assert.match(content, /required regardless of\s*\n?\s*`--validate`/);
  });

  test('planner-wave.md includes the full batch task catalog in every planner prompt (row 13)', () => {
    const content = readStep('planner-wave.md');
    assert.match(content, /Full batch task catalog/);
  });
});

// ─── #6203: every step that moves HEAD records it, so --resume does not read the
// batch's own commits as base divergence ─────────────────────────────────────
describe('quick-batch workflow: the batch records the HEAD it leaves behind (#6203)', () => {
  const RECORD = /quick-batch update --batch "\$BATCH_ID" --head-revision "\$\(git rev-parse HEAD\)"/;

  for (const [file, moves] of [
    ['worktree-dispatch.md', 'an inline executor (isolation none) commits on the primary checkout'],
    ['merge-wave.md', 'worktree.cleanup-wave merges a wave into the primary checkout'],
    ['completion.md', 'the final docs commit'],
  ]) {
    test(`${file} records the head after ${moves}`, () => {
      assert.match(readStep(file), RECORD);
    });
  }

  test('resume-mode.md still passes the live HEAD as --current-base-revision', () => {
    assert.match(readStep('resume-mode.md'), /quick-batch resume --batch "\$RESUME_BATCH_ID" --current-base-revision "\$CURRENT_BASE"/);
  });
});

describe('quick-batch workflow: a failed isolation record stops the wave (#7876)', () => {
  test('the block ends with the status of the record call, and nothing after it runs', { skip: require('./helpers/bash-probe.cjs').skipUnless('bash') }, () => {
    const { span, runBash } = require('./helpers/doc-bash-span.cjs');
    const lines = span('gsd-core/workflows/quick-batch/steps/worktree-dispatch.md', 'if [ "$ISOLATION" = "harness-worktree" ]', 'gsd_run query dispatch-isolation');
    // No `set -e`: the shipped line alone has to end the block.
    const r = runBash(lines, { stdout: '', rc: 0 }, {
      setE: false,
      preamble: [
        'ISOLATION=harness-worktree; GSD_WS=""',
        'gsd_run() { case "$*" in *--force-isolation*) echo RECORD >&2; return 7 ;; *shouldDegrade*) echo false ;; *) echo "LATER $*" >&2 ;; esac; }',
      ],
      probe: 'echo AFTER >&2',
    });
    assert.equal(r.status, 7, r.stderr);
    assert.match(r.stderr, /^RECORD$/m, 'the forced record call ran');
    assert.doesNotMatch(r.stderr, /^(LATER|AFTER)/m, 'nothing after the failed call runs');
  });
});
