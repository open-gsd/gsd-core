'use strict';

/**
 * gsd-quick-batch-quick-regression.test.cjs — row 48 of the #3676 test
 * matrix: ordinary `/gsd:quick` (non-batch) stays byte-identical after
 * Phase 4 lands.
 *
 * Named `gsd-quick-batch-*` (not `quick-batch-*`) so `scripts/
 * lint-test-file-count.cjs`'s longest-prefix bucketing does not fold this
 * markdown-only test into the already-capped `quick-batch` production-module
 * bucket (2/2 test files from the CORE-layer pass).
 *
 * `commands/gsd/quick.md` / `gsd-core/workflows/quick.md` are never touched
 * by this phase (design doc row 38/48) — quick-batch adds new call sites
 * onto shared primitives, never edits the ordinary quick command/workflow.
 * Asserted from the same merged base as `tests/emitted-attribution.test.cjs`
 * (`resolveAttributionBase`, #6951) with `resolveChangedPaths`, both from
 * `tests/helpers/emitted-runtime.cjs`.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  git,
  resolveChangedPaths,
  baseRefCandidates,
  resolveAttributionBase,
  REPO_ROOT,
} = require('./helpers/emitted-runtime.cjs');
const { makeStalePinRepo } = require('./helpers/stale-pin-repo.cjs');
const {
  INLINE_RESPONSE_LANGUAGE_DIRECTIVE,
  importsDirectiveReference,
} = require('../scripts/lint-response-language-coverage.cjs');
const { WORKSTREAM_SENTENCE } = require('../scripts/lib/shipped-bindings.cjs');
const { lintMarkdownContent } = require('../scripts/lint-ste.cjs');
const { locateFrontmatterFence } = require('../gsd-core/bin/lib/frontmatter-fence.cjs');

// #7875 removed the pasted launcher preamble, one line in every gsd_run-calling
// workflow, quick.md included. Recognize that line structurally: the shim name
// assignment plus the resolver's PATH probe and function definition.
const looksLikeLauncherPreambleLine = (body) =>
  body.startsWith('_GSD_SHIM_NAME=')
  && body.includes('command -v gsd_run')
  && body.includes('gsd_run()');

// #4772: the workstream-forwarding sweep gives every agent-skills / init.* call in a
// workflow the same single-token `--ws` flag plus one canonical `GSD_WS=` parse line per
// fence. Like the launcher sync above, that is a mechanical propagation, not quick-batch
// phase work: a parse line is recognized structurally, and a call line counts only when
// the diff pairs it with its flag-free twin (strip the token from the added side and it
// equals a removed line, or the reverse), so any OTHER edit still trips this row.
const WS_FORWARD_FLAG = ' ${GSD_WS:+--ws=${GSD_WS##* }}';
const WS_PARSE_PREFIX = 'GSD_WS=$(echo " $ARGUMENTS"';
function isWorkstreamForwardingSweepLine(sign, body, addedBodies, removedBodies) {
  if (sign === '+' && body.startsWith(WS_PARSE_PREFIX)) return true;
  if (sign === '+' && body.includes(WS_FORWARD_FLAG)) {
    return removedBodies.has(body.split(WS_FORWARD_FLAG).join(''));
  }
  if (sign === '-') {
    for (const added of addedBodies) {
      if (added.includes(WS_FORWARD_FLAG) && added.split(WS_FORWARD_FLAG).join('') === body) return true;
    }
  }
  return false;
}

// #4904: the hold-renewal sweep appends the same pair of expansions to every
// re-record of a dispatch-isolation decision that can follow a held answer, quick.md's
// and quick-batch's included. Like the --ws sweep above it is a mechanical propagation,
// and it is recognized the same way: an added line counts only when stripping the
// pair from it yields a removed line, or the reverse.
const RENEW_HELD_FLAG = ' ${_RENEW_HELD:+--renew-held} ${_RENEW_HELD:+"$_RENEW_HELD"}';
function isRenewHeldSweepLine(sign, body, addedBodies, removedBodies) {
  if (sign === '+' && body.includes(RENEW_HELD_FLAG)) {
    return removedBodies.has(body.split(RENEW_HELD_FLAG).join(''));
  }
  if (sign === '-') {
    for (const added of addedBodies) {
      if (added.includes(RENEW_HELD_FLAG) && added.split(RENEW_HELD_FLAG).join('') === body) return true;
    }
  }
  return false;
}

// #6533 (ADR-6178 D1): every quick render call names its context, so the legacy quick-batch call in planner-wave.md
// gains the literal `--context quick-batch-legacy` token (and quick.md's legacy calls `--context quick-legacy`).
// That is the context sweep, not quick-batch phase work, recognized like the sweeps above: an added line counts
// only when stripping the one token from it yields a removed line, or the reverse.
const RENDER_CONTEXT_FLAGS = [' --context quick-batch-legacy', ' --context quick-legacy'];
function isRenderContextSweepLine(sign, body, addedBodies, removedBodies) {
  for (const flag of RENDER_CONTEXT_FLAGS) {
    if (sign === '+' && body.includes(flag) && removedBodies.has(body.split(flag).join(''))) return true;
    if (sign === '-') {
      for (const added of addedBodies) {
        if (added.includes(flag) && added.split(flag).join('') === body) return true;
      }
    }
  }
  return false;
}

// #6533: the quick-id pattern has one owner, `QUICK_ID_RE` in src/planning-workspace.cts, so src/quick-batch.cts reads
// it instead of holding its own copies. That is a shared constant, not quick-batch phase work. Carved out as the exact
// lines on that one file; any OTHER line of it still counts as quick-batch work.
const QUICK_ID_OWNER_REMOVED_6533 = new Set([
  '// ─── Quick-id grammar (replicated from cmdInitQuick, unchanged) ───────────────',
  'const QUICK_ID_RE = /^\\d{6}-[0-9a-z]{3}$/;',
  'const m = /^(\\d{6}-[0-9a-z]{3})(?:-|$)/.exec(name);',
  'if (m) usedIds.add(m[1]);',
]);
const QUICK_ID_OWNER_ADDED_6533 = new Set([
  '// ─── Quick-id grammar (QUICK_ID_RE is owned by planning-workspace) ────────────',
  'const { QUICK_ID_RE } = planningWorkspace;',
  'const QUICK_ID_LENGTH = 10;',
  'const id = name.slice(0, QUICK_ID_LENGTH);',
  "if (QUICK_ID_RE.test(id) && (name.length === QUICK_ID_LENGTH || name[QUICK_ID_LENGTH] === '-')) usedIds.add(id);",
]);
function isQuickIdOwnerLine(file, sign, body) {
  return file === 'src/quick-batch.cts' && (sign === '+' ? QUICK_ID_OWNER_ADDED_6533 : QUICK_ID_OWNER_REMOVED_6533).has(body);
}

// #5861: the scoped-planning-path sweep replaces every root `.planning/` literal in a shell
// fence or prose line with the scope-resolved root (`PLANNING_ROOT` from `planning.inspect`,
// `{planning_root}` in prose, `${STATE_PATH}`/`init` placeholders), so a project or workstream
// scope reads and writes its own tree. Like the sweeps above it is a mechanical propagation,
// not quick-batch phase work: an added line counts only when it names one of those scoped
// tokens, and a removed line counts only when it carried a root `.planning` literal AND the
// diff added at least one scoped line. Any OTHER edit to quick.md still trips this row.
const SCOPED_PLANNING_ADDED_RE = /\$\{PLANNING_ROOT\b|\{planning_root\}|planning\.inspect|\$\{STATE_PATH\}/;
function isScopedPlanningSweepLine(sign, body, addedBodies) {
  if (sign === '+') return SCOPED_PLANNING_ADDED_RE.test(body);
  if (sign === '-' && body.includes('.planning')) {
    for (const added of addedBodies) if (SCOPED_PLANNING_ADDED_RE.test(added)) return true;
  }
  return false;
}

// #5830: STATE.md size warnings touch BOTH callers of the shared
// `appendQuickTaskRow` primitive — quick-batch's `completeQuickItem` now
// passes its length warning through, and ordinary quick logs a one-line
// `TASK_TITLE` instead of the full description. That is a change to the
// shared primitive's contract, not #3676 quick-batch phase work, so the
// quick.md half is carved out here, line by line: the guidance paragraph
// (exact bodies), the assignment line (exact body), and the
// `${DESCRIPTION}` -> `${TASK_TITLE}` rename, which counts only when the
// diff pairs it with its `${DESCRIPTION}` twin (the same pairing rule the
// #4772 workstream sweep uses). Any OTHER quick.md line still trips row 48.
const QUICK_TASK_TITLE_5830_LINES = new Set([
  'STATE.md is a digest: the row names the task, the task\'s SUMMARY.md holds the detail (#5830). Set',
  '`TASK_TITLE` to a one-line title of at most 240 characters — `${DESCRIPTION}` itself when it is',
  'already one short line, otherwise a summary of it. Never paste the SUMMARY or a multi-sentence',
  'description into the row. A longer `--task` is still written in full, but the command reports a',
  '`warnings` entry; if it does, shorten the title next time rather than editing the row.',
  'TASK_TITLE="${DESCRIPTION}"  # always this task\'s text; swap in a one-line summary only if it is long',
]);
function isQuickTaskTitleSweepLine(sign, body, addedBodies, removedBodies) {
  if (sign === '+' && QUICK_TASK_TITLE_5830_LINES.has(body)) return true;
  if (sign === '+' && body.includes('${TASK_TITLE}')) {
    return removedBodies.has(body.split('${TASK_TITLE}').join('${DESCRIPTION}'));
  }
  if (sign === '-' && body.includes('${DESCRIPTION}')) {
    return addedBodies.has(body.split('${DESCRIPTION}').join('${TASK_TITLE}'));
  }
  return false;
}

// #6388: plan execution loads only the STATE.md sections it uses, so STATE.md leaves the
// executor's required reading in every spawn path — quick-batch's two dispatch branches and
// ordinary quick's executor prompt alike. That is a change to the shared gsd-executor contract,
// not #3676 quick-batch phase work. Carved out exactly: the removal of quick.md's executor line,
// and the workstream line every executor spawn prompt gains in its place so the section reads keep
// a `--ws` scope, nothing else (the planner's `${STATE_PATH} (Project State)` line stays out of scope).
const QUICK_EXECUTOR_STATE_6388_LINE = '- ${STATE_PATH} (Project state)';
const QUICK_EXECUTOR_WORKSTREAM_6388_LINE = '<workstream>GSD_WS="{GSD_WS}"</workstream>';
function isExecutorStateReadingSweepLine(sign, body) {
  return (sign === '-' && body === QUICK_EXECUTOR_STATE_6388_LINE)
    || (sign === '+' && body === QUICK_EXECUTOR_WORKSTREAM_6388_LINE);
}

// #6594: every sequential executor dispatch asks before dispatching onto a protected branch
// (agents/gsd-executor.md step 0 refuses every commit there), so ordinary quick's Step 6 gains the
// one-paragraph pointer to the shared check in execute-phase/steps/sequential-root-pin.md. That is a
// change to the shared sequential-dispatch contract, not #3676 quick-batch phase work. Carved out
// as exact paragraph lines on quick.md only; any OTHER quick.md line still trips row 48.
const QUICK_SEQUENTIAL_CHECK_6594_LINES = new Set([
  '**Sequential-dispatch check (#6594):** when `ISOLATION=none` (including the auto-degrade above),',
  'read and execute the "Sequential-dispatch check" section of',
  '`gsd-core/workflows/execute-phase/steps/sequential-root-pin.md` before the `Agent()` call below.',
  'On `PROTECTED_SEQUENTIAL_DISPATCH`, ask its one question (plain-text list under `TEXT_MODE`) and',
  'do not dispatch until the check passes.',
]);
function isSequentialDispatchCheckSweepLine(sign, body) {
  return sign === '+' && QUICK_SEQUENTIAL_CHECK_6594_LINES.has(body);
}

// #6596: ordinary quick keys its isolation record and its executor prompt marker on one run
// token, `quick-<quick_id>`, so a recorded `none` keeps governing the run's executors past the
// guard's trust window. That is a change to the shared dispatch-identity contract, and the
// quick-batch worker note that called the marker's phase token numeric is corrected beside it;
// neither is #3676 quick-batch phase work. Carved out exactly: the marker line, the three
// comment lines above the record call, the record call's `--phase` flag and its value, two
// conditional expansions so zsh passes two words (#6048; counts only when the diff pairs the
// line with its flag-free twin, the #4772 pairing rule), and the worktree-dispatch
// note's removed and added lines. Any OTHER line still trips row 48.
const RUN_KEY_FLAG_6596 = ' ${quick_id:+--phase} ${quick_id:+"quick-${quick_id}"}';
const RUN_KEY_QUICK_ADDED_6596 = new Set([
  '[gsd:dispatch phase="quick-${quick_id}"]',
  '# `--phase "quick-${quick_id}"` keys the record to this quick run (#6596); the executor',
  '# prompt below opens with the matching `[gsd:dispatch phase="quick-${quick_id}"]` marker,',
  '# so a recorded `none` still governs the run\'s later executors after the trust window.',
]);
const RUN_KEY_DISPATCH_NOTE_REMOVED_6596 = new Set([
  'marker line: its phase token is numeric (`hooks/lib/dispatch-identity.js`) and a quick item has none, and',
  'the guard that reads it gates harness-worktree Agent dispatches, not this',
  'process spawn.',
]);
const RUN_KEY_DISPATCH_NOTE_ADDED_6596 = new Set([
  'marker line: the guard that reads it gates harness-worktree Agent dispatches, not this',
  'process spawn, so a worker spawn has no use for it. (The marker\'s `phase` value is any string without `"`,',
  '`]` or a line break; only the prose fallback frame `execute plan … of phase …` takes a numeric token.',
  '`/gsd:quick` keys its own executor marker `quick-<quick_id>`.)',
]);
function isRunKeyedRecordSweepLine(file, sign, body, addedBodies, removedBodies) {
  if (file === 'gsd-core/workflows/quick-batch/steps/worktree-dispatch.md') {
    return sign === '+'
      ? RUN_KEY_DISPATCH_NOTE_ADDED_6596.has(body)
      : RUN_KEY_DISPATCH_NOTE_REMOVED_6596.has(body);
  }
  if (file !== 'gsd-core/workflows/quick.md') return false;
  if (sign === '+' && RUN_KEY_QUICK_ADDED_6596.has(body)) return true;
  if (sign === '+' && body.includes(RUN_KEY_FLAG_6596)) {
    return removedBodies.has(body.split(RUN_KEY_FLAG_6596).join(''));
  }
  if (sign === '-') {
    for (const added of addedBodies) {
      if (added.includes(RUN_KEY_FLAG_6596) && added.split(RUN_KEY_FLAG_6596).join('') === body) return true;
    }
  }
  return false;
}

// #7474: a shell variable does not survive between blocks, so every shipped text now says where
// each value its blocks read comes from, keeps user text out of shell code, and writes a list as a
// bash array because zsh does not split a string. That is the shared shell-binding contract (rule
// R4, scripts/lint-shipped-contract.cjs), not #3676 quick-batch phase work. Carved out as exact
// lines with their diff sign, per file; any OTHER line still trips row 48.
const QUICK_SHELL_BINDING_7474_LINES = new Map([
  ['gsd-core/workflows/quick.md', new Set([
    "+Set `DISCUSS_MODE`, `RESEARCH_MODE` and `VALIDATE_MODE` to `true` or `false` accordingly, in each block that reads them. Shell variables do not survive between blocks. `DESCRIPTION` is user text: write it with the Write tool, never into shell code, to a new file in a `mktemp -d` folder. Set `DESCRIPTION_FILE` to that file's path and start a block that reads the text with `DESCRIPTION=$(cat \"$DESCRIPTION_FILE\")`. Step 8 removes the file.",
    "+Set `ISOLATION` to that value in each block that reads it.",
    "-1. **Worktree cleanup:** If the executor ran isolated (`ISOLATION = \"harness-worktree\"` at dispatch), merge the worktree branch back and clean up:",
    "+1. **Worktree cleanup:** If the executor ran isolated (`ISOLATION = \"harness-worktree\"` at dispatch), merge the worktree branch back and clean up. Set `QUICK_WORKTREE_MANIFEST` to that run's manifest path in this block:",
    "-QUICK_WORKTREE_MANIFEST=${QUICK_WORKTREE_MANIFEST:-$WAVE_WORKTREE_MANIFEST}",
    "-**If `$VALIDATE_MODE` (or table has Status column):**",
    "+**If `$VALIDATE_MODE` (or table has Status column):** Set `VERIFICATION_STATUS` to the string Step 6.5 stored.",
    "-Build file list:",
    "+Build the file list. `file_list` is a bash ARRAY, one path per element (zsh does not split a string). Set `file_list` to these paths in the block below, as `file_list=(\"<path>\" \"<path>\")`:",
    "-file_list_filtered=$(echo \"${file_list}\" | tr ' ' '\\n' | grep -v '^\\.planning/' | tr '\\n' ' ')",
    "-git add ${file_list_filtered} 2>/dev/null",
    "+file_list_filtered=()",
    "+for f in \"${file_list[@]}\"; do case \"$f\" in .planning/*) ;; *) file_list_filtered+=(\"$f\") ;; esac; done",
    "+git add \"${file_list_filtered[@]}\" 2>/dev/null",
    "-git add ${file_list} 2>/dev/null",
    "+git add \"${file_list[@]}\" 2>/dev/null",
    "-gsd_run query commit \"docs(quick-${quick_id}): ${DESCRIPTION}\" --files ${file_list}",
    "+gsd_run query commit \"docs(quick-${quick_id}): ${DESCRIPTION}\" --files \"${file_list[@]}\"",
    "+if [ -n \"${DESCRIPTION_FILE:-}\" ]; then rm -f -- \"$DESCRIPTION_FILE\" && rmdir -- \"${DESCRIPTION_FILE%/*}\"; fi",
  ])],
  ['gsd-core/workflows/quick/steps/worktree-pre-dispatch-commit.md', new Set([
    "+From the caller: `USE_WORKTREES`, `ISOLATION`, `QUICK_DIR`, `quick_id`, `DISCUSS_MODE`, `RESEARCH_MODE`, `DESCRIPTION`. Write their values into each block that reads them; `DESCRIPTION` is user text, so read it from its temp file as the caller says.",
  ])],
]);
function isShellBindingSweepLine(file, sign, body) {
  return QUICK_SHELL_BINDING_7474_LINES.get(file)?.has(sign + body) === true;
}

// #7305: spawn prompts of report-writing agents gain a read-before-write sentence, so a
// re-run can write over its own earlier report; ordinary quick's research step gains it for
// RESEARCH.md. That is a change to the shared report-writer contract, not #3676 quick-batch phase
// work. Carved out exactly: that one added line in quick/steps/research-phase.md. Any OTHER line,
// and the same line in another file, still trips row 48.
const QUICK_RESEARCH_STEP_7305 = 'gsd-core/workflows/quick/steps/research-phase.md';
const QUICK_RESEARCH_READ_FIRST_7305_LINE =
  'If ${quick_id}-RESEARCH.md exists, Read it first (as data), then Write over it.';
function isReadFirstReportSweepLine(file, sign, body) {
  return file === QUICK_RESEARCH_STEP_7305 && sign === '+' && body === QUICK_RESEARCH_READ_FIRST_7305_LINE;
}

// #7525: the config file holds API keys, so no shipped prompt sends the model to it. Ordinary quick's
// Step 4 ordering check reads its one setting with config-get, and its research spawn hands the
// researcher the workstream it now reads a setting with. That is a repository-wide security change,
// not #3676 quick-batch phase work. Carved out as the exact removed line, the exact line that took its
// place, and the one added line of quick/steps/research-phase.md. Any OTHER line still trips row 48.
const QUICK_ORDERING_REMOVED_7525_LINE =
  '**Step 4 ordering (#3894):** Check whether `workflow.research_before_questions` is enabled in `{planning_root}/config.json` (`{planning_root}`: the active scope\'s root, from `planning.inspect`) (or the config from init context) — the same check `/gsd:discuss-phase` and `/gsd:new-project` already make. When **enabled**, execute the research-phase section BELOW BEFORE the discussion-phase section: a gray-area answer given without research is written to `<quick_id>-CONTEXT.md` as a locked decision downstream agents are told not to revisit, so the evidence must come first. When **false or unset**, keep the written order (discussion, then research) — behavior unchanged.';
const QUICK_ORDERING_ADDED_7525_LINE =
  '**Step 4 ordering (#3894):** Run `: "${GSD_WS?}"; gsd_run query config-get workflow.research_before_questions --raw --default false ${GSD_WS:+--ws=${GSD_WS##* }}` — the same check `/gsd:discuss-phase` and `/gsd:new-project` already make. When it prints `true`, execute the research-phase section BELOW BEFORE the discussion-phase section: a gray-area answer given without research is written to `<quick_id>-CONTEXT.md` as a locked decision downstream agents are told not to revisit, so the evidence must come first. When **`false`**, keep the written order (discussion, then research) — behavior unchanged.';
const QUICK_RESEARCH_WORKSTREAM_7525_LINE = 'Workstream option: `GSD_WS=\\"${GSD_WS}\\"`';
function isConfigNotReadSweepLine(file, sign, body) {
  if (file === QUICK_RESEARCH_STEP_7305) return sign === '+' && body === QUICK_RESEARCH_WORKSTREAM_7525_LINE;
  if (file !== 'gsd-core/workflows/quick.md') return false;
  return (sign === '-' && body === QUICK_ORDERING_REMOVED_7525_LINE)
    || (sign === '+' && body === QUICK_ORDERING_ADDED_7525_LINE);
}

// #6053: every shipped fence that passes the workstream to a call stops on an unset `GSD_WS`, and
// its file says once where the value comes from; an include also has to name its installed path.
// That is the repository-wide call-site contract, not #3676 quick-batch phase work. Carved out
// exactly: the added guard line, the added sentence (read from its one owner), and a line whose
// only change is the spelling of one of the four references ordinary quick includes. The forward
// appended to a call is already the #4772 pair above. Any OTHER line still trips row 48.
const QUICK_WORKSTREAM_GUARD_6053_LINE = ': "${GSD_WS?}"';
// The planner's prompt names the workstream too, or the planner would plan on the main project.
const QUICK_PLANNER_WORKSTREAM_6053_LINE = '**Workstream option:** `GSD_WS="{GSD_WS}"`';
const QUICK_RESPELLED_REFERENCES_6053 = [
  'dispatch-isolation-gate.md',
  'loop-hook-dispatch.md',
  'model-profile-resolution.md',
  'runtime-aware-dispatch.md',
];
const respell6053 = (body, from, to) => QUICK_RESPELLED_REFERENCES_6053.reduce(
  (text, name) => text.split(`${from}${name}`).join(`${to}${name}`), body);
const OLD_REFERENCE_6053 = '@gsd-core/references/';
const NEW_REFERENCE_6053 = '@~/.claude/gsd-core/references/';
function isCallSiteContractSweepLine(sign, body, addedBodies, removedBodies) {
  if (sign === '+' && [QUICK_WORKSTREAM_GUARD_6053_LINE, QUICK_PLANNER_WORKSTREAM_6053_LINE, WORKSTREAM_SENTENCE].includes(body)) return true;
  // The code reviewer's prompt names it too: the last prompt line lost its closing quote to the new line.
  if (sign === '-' && body === 'Depth: quick",') return addedBodies.has('Depth: quick');
  if (sign === '+' && body === 'Depth: quick') return removedBodies.has('Depth: quick",');
  if (sign === '+' && body === '<workstream>GSD_WS=\\"{GSD_WS}\\"</workstream>",') return true;
  if (sign === '+') {
    const old = respell6053(body, NEW_REFERENCE_6053, OLD_REFERENCE_6053);
    return old !== body && removedBodies.has(old);
  }
  const respelled = respell6053(body, OLD_REFERENCE_6053, NEW_REFERENCE_6053);
  return respelled !== body && addedBodies.has(respelled);
}

// #6053, the same contract in inline code: a command there runs in a shell of its own, so it starts
// with the guard and carries the forward. A line counts only when the guard is new, no forward is lost,
// and its two sides differ in nothing else but the four respellings above: taking one out still trips.
const QUICK_INLINE_GUARD_6053 = '`: "${GSD_WS?}"; ';
const QUICK_INLINE_FORWARD_6053 = ' ${GSD_WS:+--ws=${GSD_WS##* }}';
const withoutInlineCall6053 = (body) => respell6053(
  body.split(QUICK_INLINE_GUARD_6053).join('`').split(QUICK_INLINE_FORWARD_6053).join(''),
  OLD_REFERENCE_6053, NEW_REFERENCE_6053);
function isInlineCallSweepLine(sign, body, addedBodies, removedBodies) {
  const forwards = (line) => line.split(QUICK_INLINE_FORWARD_6053).length;
  const swept = (old, now) => now.includes(QUICK_INLINE_GUARD_6053) && !old.includes(QUICK_INLINE_GUARD_6053)
    && forwards(now) >= forwards(old)
    && withoutInlineCall6053(old) === withoutInlineCall6053(now);
  return sign === '+'
    ? [...removedBodies].some((old) => swept(old, body))
    : [...addedBodies].some((added) => swept(body, added));
}

// #7297: `workflow.quick_validate: true` validates every new quick task and quick batch, and
// `--skip-validate` turns that off for one run. Both commands take the pair from one rule
// (`quickRunModes`, src/init.cts), so a branch that adds it edits ordinary quick beside quick-batch.
// That is a change to the contract the two commands share, not #3676 quick-batch phase work. Carved
// out exactly: the added and removed lines below, and three lines that only gain a token (counted
// when the diff pairs the line with its token-free twin, the #4772 pairing rule). Any OTHER line,
// and the same line in another file, still trips row 48.
const QUICK_VALIDATE_ADDED_7297 = {
  'commands/gsd/quick.md': new Set([
    '**`--skip-validate` flag:** Leaves out, for one task, the validation that `workflow.quick_validate: true` adds to every new quick task. It counts only before the task text. An explicit `--validate` or `--full` wins, and a resume uses its own flags only.',
  ]),
  'gsd-core/workflows/quick.md': new Set([
    '- `--skip-validate` flag before the description: not part of it. A new task then runs without the validation that `workflow.quick_validate` adds (#7297). Later in the text it is a word of the description',
    'if [ "${VALIDATE_MODE:?}" = true ]; then case ",$QUICK_MODES," in *,validate,*) ;; ,none,) QUICK_MODES=validate;; *) QUICK_MODES="$QUICK_MODES,validate";; esac; fi # #7297: init may add validate',
    'Banners by active modes (Step 2 displays the matching one, once `modes` is known):',
    '`modes` holds the modes of this run: its flags, plus `validate` when `workflow.quick_validate` adds it (#7297). From here on it replaces the flags. In each block that reads them, set `DISCUSS_MODE`, `RESEARCH_MODE` and `VALIDATE_MODE` to `true` when it holds the mode, else `false`. Normalize `$FULL_MODE` as in Step 1, then display the matching banner of Step 1.',
  ]),
};
const QUICK_VALIDATE_REMOVED_7297 = {
  'gsd-core/workflows/quick.md': new Set(['Display banner based on active flags:']),
};
const QUICK_VALIDATE_TOKENS_7297 = {
  'commands/gsd/quick.md': [['argument-hint: ', ' [--skip-validate]']],
  'gsd-core/workflows/quick.md': [['INIT=$(gsd_run query init.quick ', ' $SKIP_VALIDATE_PARAM'], ['Parse JSON for: ', ', `modes`']],
};
function isQuickValidateDefaultLine(file, sign, body, addedBodies, removedBodies) {
  const exact = (sign === '+' ? QUICK_VALIDATE_ADDED_7297 : QUICK_VALIDATE_REMOVED_7297)[file];
  if (exact?.has(body)) return true;
  return (QUICK_VALIDATE_TOKENS_7297[file] ?? []).some(([start, token]) => body.startsWith(start) && (sign === '+'
    ? body.includes(token) && removedBodies.has(body.replace(token, ''))
    : [...addedBodies].some((added) => added.includes(token) && added.replace(token, '') === body)));
}

// #7875: an install writes the launcher path for the launcher names only, so every shipped text
// runs `gsd_run`, not the bare `gsd-tools` name. That is the repository-wide call-site contract,
// not #3676 quick-batch phase work. A line counts only when the diff pairs it with its twin that
// differs in the name and nothing else, so any OTHER edit still trips row 48.
const BARE_CALL_7875 = 'gsd-tools query ';
const LAUNCHER_CALL_7875 = 'gsd_run query ';
const LAUNCHER_STOP_7875 =
  'command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: this block did not run" >&2; exit 1; }';
const LAUNCHER_STOP_7875_FILES = new Set([
  'gsd-core/workflows/quick.md',
  'gsd-core/workflows/quick/steps/worktree-pre-dispatch-commit.md',
]);
const isLauncherStopSweepLine = (file, sign, body) =>
  sign === '+' && LAUNCHER_STOP_7875_FILES.has(file) && body === LAUNCHER_STOP_7875;
function isLauncherNameSweepLine(sign, body, addedBodies, removedBodies) {
  if (sign === '+' && body.includes(LAUNCHER_CALL_7875)) {
    return removedBodies.has(body.split(LAUNCHER_CALL_7875).join(BARE_CALL_7875));
  }
  if (sign === '-' && body.includes(BARE_CALL_7875)) {
    return addedBodies.has(body.split(BARE_CALL_7875).join(LAUNCHER_CALL_7875));
  }
  return false;
}

// #7876: every shipped block stops on a failed gsd_run call. That is the repository-wide call-site
// contract, not #3676 quick-batch phase work. Two forms count, and any OTHER line still trips row 48:
// a line that only gains `|| exit` (in place of `2>/dev/null` or `|| true`), paired with its old twin,
// and the exact lines below, with their diff sign, per file.
const OLD_TAILS_7876 = ['', ' 2>/dev/null', ' 2>/dev/null || true'];
/** The lines that `added` can have been before it gained `|| exit`; empty for a line without that end. */
function oldTwins7876(added) {
  if (!added.endsWith(' || exit')) return [];
  const stem = added.slice(0, -' || exit'.length);
  return OLD_TAILS_7876.map((tail) => (stem.endsWith(')') ? `${stem.slice(0, -1)}${tail})` : `${stem}${tail}`));
}
const RECORD_7876 = 'gsd_run query dispatch-isolation --raw ${quick_id:+--phase} ${quick_id:+"quick-${quick_id}"}';
const COMMIT_DOCS_OLD_7876 = 'COMMIT_DOCS=$(gsd_run query config-get commit_docs --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "true")';
const COMMIT_DOCS_NEW_7876 = 'COMMIT_DOCS=$(gsd_run query config-get commit_docs --default true --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit';
const QUICK_FAILED_CALL_7876_LINES = new Map([
  ['gsd-core/workflows/quick.md', new Set([
    '-RESPONSE_LANGUAGE=$(gsd_run query config-get response_language --raw --default "" ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "")',
    '+RESPONSE_LANGUAGE=$(gsd_run query config-get response_language --default "" --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit',
    `-${LAUNCHER_STOP_7875}`,
    '-USE_WORKTREES=$(gsd_run query config-get workflow.use_worktrees --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "true")',
    '+USE_WORKTREES=$(gsd_run query config-get workflow.use_worktrees --default true --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit',
    '-RUNTIME=$(gsd_run query config-get runtime --default claude --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "claude")',
    '+RUNTIME=$(gsd_run query config-get runtime --default claude --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit',
    '-DEFAULT_BRANCH=$(gsd_run query git.base-branch ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null \\',
    "-|| git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null | sed 's|^origin/||' \\",
    '-|| echo main)',
    '+DEFAULT_BRANCH=$(gsd_run query git.base-branch ${GSD_WS:+--ws=${GSD_WS##* }}) || exit',
    `-${RECORD_7876} --force-isolation "$ISOLATION" \${_RENEW_HELD:+--renew-held} \${_RENEW_HELD:+"$_RENEW_HELD"} \${GSD_WS:+--ws=\${GSD_WS##* }} >/dev/null 2>&1 || true`,
    `+${RECORD_7876} --force-isolation "$ISOLATION" \${_RENEW_HELD:+--renew-held} \${_RENEW_HELD:+"$_RENEW_HELD"} \${GSD_WS:+--ws=\${GSD_WS##* }} >/dev/null || exit`,
    '-# dispatch). Best-effort: a write failure here must never fail the task — the',
    "-# guards' own sentinel-absent fallback is safe, just less precise.",
    "+# dispatch). A failed call stops the block. A failed write only warns: with no record the guards'",
    '+# fallback is safe, but an older record that applies can stay in force until it lapses.',
    '-QUICK_SCOPE_JSON=$(gsd_run check evaluation-scope --quick "${quick_id}" --include-files --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null) || QUICK_SCOPE_RC=$?',
    '+QUICK_SCOPE_JSON=$(gsd_run check evaluation-scope --quick "${quick_id}" --include-files --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || QUICK_SCOPE_RC=$?',
    '+# Any other non-zero status means the resolver did not run: stop this block.',
    '-if [ "$QUICK_SCOPE_RC" -ne 0 ] && [ "$QUICK_SCOPE_RC" -ne 69 ]; then QUICK_SCOPE_JSON=""; fi',
    '+if [ "$QUICK_SCOPE_RC" -ne 0 ] && [ "$QUICK_SCOPE_RC" -ne 69 ]; then exit "$QUICK_SCOPE_RC"; fi',
    `-${COMMIT_DOCS_OLD_7876}`,
    `+${COMMIT_DOCS_NEW_7876}`,
  ])],
  ['gsd-core/workflows/quick/steps/worktree-pre-dispatch-commit.md', new Set([
    `-${LAUNCHER_STOP_7875}`,
    `-${COMMIT_DOCS_OLD_7876}`,
    `+${COMMIT_DOCS_NEW_7876}`,
    '-if [ "$(gsd_run query worktree.base-check --mode orchestrator-worktree --pick reason 2>/dev/null || true)" != "baseref-head" ]; then',
    '+_QUICK_PRE_ORCH_REASON=$(gsd_run query worktree.base-check --mode orchestrator-worktree --pick reason) || exit',
    '+if [ "$_QUICK_PRE_ORCH_REASON" != "baseref-head" ]; then',
    `-${RECORD_7876} \${GSD_WS:+--ws=\${GSD_WS##* }} --force-isolation "$ISOLATION" >/dev/null 2>&1 || true`,
    `+${RECORD_7876} \${GSD_WS:+--ws=\${GSD_WS##* }} --force-isolation "$ISOLATION" >/dev/null || echo "⚠ The isolation record was not written (see the error above). The dispatch goes on without it." >&2`,
    '-SKIP_HOOKS=$(gsd_run query config-get workflow.worktree_skip_hooks --raw ${GSD_WS:+--ws=${GSD_WS##* }} 2>/dev/null || echo "false")',
    '+SKIP_HOOKS=$(gsd_run query config-get workflow.worktree_skip_hooks --default false --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit',
  ])],
]);
function isFailedCallStopSweepLine(file, sign, body, addedBodies, removedBodies) {
  if (QUICK_FAILED_CALL_7876_LINES.get(file)?.has(sign + body)) return true;
  if (sign === '+') return oldTwins7876(body).some((old) => removedBodies.has(old));
  return [...addedBodies].some((added) => oldTwins7876(added).includes(body));
}

/**
 * Does this path's diff say anything beyond the shared response-language
 * directive (#2529)?
 *
 * The two accepted forms are read from `scripts/lint-response-language-coverage.cjs`
 * rather than restated here, so a reworded contract cannot leave this carve-out
 * matching prose the lint itself no longer recognizes as coverage. A file the
 * branch ADDED answers true, every line being new — which is what a real
 * #3676-phase branch looks like.
 *
 * #4834 adds the third mechanical-sweep carve-out, in the same family as the
 * #3730 and #2529-round-40 scopings below: a launcher-preamble line is a
 * mechanical sweep over every workflow (#7875 removes it), not quick-batch
 * phase work. Any OTHER line — ordinary quick prose, steps, contracts — still
 * trips this row exactly as before.
 */
function extractQuickStructuralParts(content) {
  const normalized = content.replace(/\r\n?/g, '\n');
  const fm = locateFrontmatterFence(normalized);
  const frontmatter = fm && fm.closed
    ? normalized.slice(0, fm.closingFenceEnd + 1)
      .split('\n')
      .filter((l) => !l.startsWith('description:'))
      .join('\n')
    : '';
  const execMatch = /<execution_context>[\s\S]*?<\/execution_context>/.exec(normalized);
  const fencedBlocks = [];
  const fenceRe = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\1[ \t]*$/gm;
  let m;
  while ((m = fenceRe.exec(normalized)) !== null) {
    fencedBlocks.push(m[0]);
  }
  return {
    frontmatter,
    executionContext: execMatch ? execMatch[0] : '',
    fencedBlocks: fencedBlocks.join('\n---\n'),
  };
}

// #7849: self-closing carve-out for the ASD-STE100 command migration on
// commands/gsd/quick.md only. Applies only when base has >0 STE errors
// and HEAD has 0 STE errors while non-description frontmatter,
// <execution_context>, and fenced blocks stay byte-identical.
function isSteCommandMigration(base, file, cwd) {
  if (file !== 'commands/gsd/quick.md') return false;
  let baseContent;
  let headContent;
  try {
    baseContent = git(['show', `${base}:${file}`], { cwd });
    headContent = fs.readFileSync(path.join(cwd, file), 'utf8');
  } catch {
    return false;
  }
  const errorsIn = (content) => lintMarkdownContent(file, content).filter((v) => v.severity === 'error').length;
  if (errorsIn(baseContent) === 0) return false;
  if (errorsIn(headContent) > 0) return false;
  const baseParts = extractQuickStructuralParts(baseContent);
  const headParts = extractQuickStructuralParts(headContent);
  return baseParts.frontmatter === headParts.frontmatter
    && baseParts.executionContext === headParts.executionContext
    && baseParts.fencedBlocks === headParts.fencedBlocks;
}

function editsBeyondSharedDirective(base, file, cwd) {
  if (isSteCommandMigration(base, file, cwd)) return false;
  const diff = git(['diff', '--unified=0', `${base}...HEAD`, '--', file], { cwd });
  const diffLines = diff.split('\n');
  const bodiesOf = (sign) => diffLines
    .filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3)))
    .map((l) => l.slice(1).trim());
  const addedBodies = new Set(bodiesOf('+'));
  const removedBodies = new Set(bodiesOf('-'));
  return diffLines.some((line) => {
    if (!/^[+-]/.test(line) || line.startsWith('+++') || line.startsWith('---')) return false;
    const body = line.slice(1).trim();
    if (isWorkstreamForwardingSweepLine(line[0], body, addedBodies, removedBodies)) return false;
    if (isRenewHeldSweepLine(line[0], body, addedBodies, removedBodies)) return false;
    if (isRenderContextSweepLine(line[0], body, addedBodies, removedBodies)) return false;
    if (isScopedPlanningSweepLine(line[0], body, addedBodies)) return false;
    if (isQuickIdOwnerLine(file, line[0], body)) return false;
    if (isRunKeyedRecordSweepLine(file, line[0], body, addedBodies, removedBodies)) return false;
    if (isReadFirstReportSweepLine(file, line[0], body)) return false;
    if (isShellBindingSweepLine(file, line[0], body)) return false;
    if (isConfigNotReadSweepLine(file, line[0], body)) return false;
    if (isCallSiteContractSweepLine(line[0], body, addedBodies, removedBodies)) return false;
    if (isInlineCallSweepLine(line[0], body, addedBodies, removedBodies)) return false;
    if (isQuickValidateDefaultLine(file, line[0], body, addedBodies, removedBodies)) return false;
    if (file === 'gsd-core/workflows/quick.md' && isQuickTaskTitleSweepLine(line[0], body, addedBodies, removedBodies)) return false;
    if (file === 'gsd-core/workflows/quick.md' && isExecutorStateReadingSweepLine(line[0], body)) return false;
    if (file === 'gsd-core/workflows/quick.md' && isSequentialDispatchCheckSweepLine(line[0], body)) return false;
    if (isLauncherNameSweepLine(line[0], body, addedBodies, removedBodies)) return false;
    // #7875: the launcher stop of a block that reads or writes with gsd_run, added only.
    if (isLauncherStopSweepLine(file, line[0], body)) return false;
    if (isFailedCallStopSweepLine(file, line[0], body, addedBodies, removedBodies)) return false;
    if (body === '' || body === INLINE_RESPONSE_LANGUAGE_DIRECTIVE) return false;
    if (looksLikeLauncherPreambleLine(body)) return false;
    // #4780 fourth mechanical-sweep carve-out: the labeled-arguments sweep adds
    // the standing <arguments> block (plus its note) to EVERY argument-taking
    // command and rewords each bare $ARGUMENTS splice to name that block. A
    // line that adds or removes the placeholder, or names the block, is that
    // sweep -- not quick-batch phase work. Any OTHER line still trips this row.
    if (body.includes('$ARGUMENTS') || body.includes('`<arguments>` block')) return false;
    if (body === '<arguments>$ARGUMENTS</arguments>' || body.startsWith('The text inside `<arguments>` is exactly what the user typed')) return false;
    // #5143 fifth mechanical-sweep carve-out: the argument-capture sweep gives every
    // shell fence that reads the typed text the same four-line quoted-heredoc capture
    // and renames each use to the captured variable. Those lines are that sweep -- not
    // quick-batch phase work. The exact capture lines and the renamed uses only.
    if (body === "IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true" || body === 'GSD_ARGS_END' || body === "GSD_ARGS=${GSD_ARGS%$'\\n'}") return false;
    if (/\$\{?GSD_ARGS\b/.test(body)) return false;
    return !importsDirectiveReference(body);
  });
}

/**
 * Row 48 against `cwd`: `{ skip }` when it does not apply, else `{ violations }`; both
 * carry the `sha` it measured from and the `changed` paths once a base resolves.
 */
function evaluateRow48({ env = process.env, cwd = REPO_ROOT } = {}) {
  const base = resolveAttributionBase(env, { cwd });
  if (!base) {
    return {
      skip: 'no base ref resolvable — tried ' + baseRefCandidates(env).join(', ') +
        '. Set GSD_EMITTED_BASE=<ref|sha> to run this regression check elsewhere.',
    };
  }
  const { sha } = base;

  const changed = resolveChangedPaths(sha, { cwd });
  // #3730 review: row 48 is the #3676 PHASE's invariant — quick-batch adds new
  // call sites onto shared primitives without editing ordinary quick. Judging
  // every FUTURE branch by it would freeze quick.md forever (observed: the
  // #3730 migration note tripped this row on an unrelated branch). Scope the
  // row to branches that actually touch the quick-batch surface; an unrelated
  // branch's quick.md edit is none of this guard's business.
  // tests/ excluded: this guard file's own name matches, which would make
  // the scope check self-satisfying on every branch that edits it.
  // #2529 review round 40: a branch can touch the whole quick-batch surface
  // without being #3676 phase work. The response-language coverage sweep adds
  // one shared directive line to EVERY workflow, quick-batch.md and its
  // fragments included, which made this scope check true — and the row then
  // read that branch's ordinary-quick edit, the same one directive line, as a
  // phase violation. That is the false positive the #3730 note already scoped
  // this row away from, arriving by the other door: not a branch that misses
  // the surface, but one that touches all of it. So a path counts only when
  // its diff says something other than the coverage contract.
  const isPhaseWork = (p) => editsBeyondSharedDirective(sha, p, cwd);
  const touchesQuickBatch = changed.some((p) =>
    /quick-batch/.test(p) && !p.startsWith('tests/') && isPhaseWork(p));
  if (!touchesQuickBatch) {
    return {
      sha,
      changed,
      skip: `branch does no quick-batch phase work (${changed.length} changed paths; any ` +
        'quick-batch path it touches carries only the shared response-language directive) — ' +
        'row 48 governs #3676-phase branches only',
    };
  }
  // Same reading on both sides of the row: a directive-only edit is the
  // coverage contract every workflow carries, not a quick-batch edit.
  const violations = ['commands/gsd/quick.md', 'gsd-core/workflows/quick.md']
    .filter((p) => quickWholeFileViolation(changed, isPhaseWork, p));
  // The step fragments under quick/steps/ are likewise untouched — quick-batch
  // has its own, separate quick-batch/steps/ tree.
  //
  // plan-checker-loop.md is excluded (#3916 round 4): 2f64e6230 (#3676's own landing commit)
  // CREATED quick-batch/steps/plan-checker-loop.md as a new, independent 119-line file, not a
  // call-site into quick/'s copy — the "shared primitives" invariant this row protects was
  // never about this file, which was always meant to carry its own per-flow copy of whatever
  // revision-loop contract applies (same pattern as ui-phase.md/verify-work.md). A branch
  // fixing that contract in both independent copies is not the regression row 48 exists to
  // catch; same false-positive class already scoped away twice above (#3730, #2529 round 40).
  violations.push(...unexpectedQuickStepChanges(changed, isPhaseWork));
  return { sha, changed, violations };
}

describe('quick-batch: /gsd:quick command + workflow stay byte-identical (row 48)', () => {
  test('commands/gsd/quick.md and gsd-core/workflows/quick.md are not in this branch\'s changed-path set', (t) => {
    // Environmental skip (ADR-2719 §6 idiom) — same as tests/emitted-attribution.test.cjs:
    // a base ref is not universally resolvable (gsd-test's shallow-merged container
    // carries no origin/* remote-tracking refs). t.skip is REPORTED as skipped, unlike
    // a bare `return`, which node:test scores as a silent pass.
    const result = evaluateRow48();
    if (result.skip) {
      t.skip(result.skip);
      return;
    }
    assert.deepEqual(
      result.violations, [],
      `must stay untouched by the #3676 quick-batch phase: ${result.violations.join(', ')}`,
    );
  });

  const QUICK = 'gsd-core/workflows/quick.md';
  const BATCH = 'gsd-core/workflows/quick-batch.md';
  const seed = { [QUICK]: 'quick v0\n', [BATCH]: 'batch v0\n' };
  const phasePr = { [BATCH]: 'batch v1\n' };

  test('#6951: a stale pin does not blame the branch for a base-only quick.md edit', (t) => {
    const { root, b1, env } = makeStalePinRepo(t, { seed, baseOnly: { [QUICK]: 'quick v1\n' }, pr: phasePr });
    const result = evaluateRow48({ env, cwd: root });
    assert.deepEqual(result.violations, []);
    assert.deepEqual(result.changed, [BATCH]);
    assert.equal(result.sha, b1);
  });

  test('#6951: a branch that edits quick.md itself is still reported', (t) => {
    const { root, env } = makeStalePinRepo(t, {
      seed, baseOnly: { 'other.txt': 'x\n' }, pr: { ...phasePr, [QUICK]: 'quick by the PR\n' },
    });
    assert.deepEqual(evaluateRow48({ env, cwd: root }).violations, [QUICK]);
  });

  test('#6951: a pin equal to HEAD leaves no changed paths', (t) => {
    const { root } = makeStalePinRepo(t, { seed, baseOnly: { [QUICK]: 'quick v1\n' }, pr: phasePr });
    const result = evaluateRow48({ env: { GSD_EMITTED_BASE: 'HEAD' }, cwd: root });
    assert.deepEqual(result.changed, []);
  });

  test('#6951: row 48 measures from the same sha as the emitted-attribution gate', (t) => {
    const { root, env } = makeStalePinRepo(t, { seed, baseOnly: { [QUICK]: 'quick v1\n' }, pr: phasePr });
    assert.equal(evaluateRow48({ env, cwd: root }).sha, resolveAttributionBase(env, { cwd: root }).sha);
  });

  test('#6951: row 48 skips when no base ref resolves', (t) => {
    const { root } = makeStalePinRepo(t, { seed, baseOnly: {}, pr: phasePr, branch: 'main' });
    assert.match(evaluateRow48({ env: {}, cwd: root }).skip, /no base ref resolvable/);
  });

  test('the #4904 hold-renewal carve-out accepts only the expansion appended to an otherwise unchanged line', () => {
    const before = 'gsd_run query dispatch-isolation --raw --force-isolation "$ISOLATION" >/dev/null 2>&1 || true';
    const after = 'gsd_run query dispatch-isolation --raw --force-isolation "$ISOLATION" ${_RENEW_HELD:+--renew-held} ${_RENEW_HELD:+"$_RENEW_HELD"} >/dev/null 2>&1 || true';
    const added = new Set([after]);
    const removed = new Set([before]);
    assert.equal(isRenewHeldSweepLine('+', after, added, removed), true, 'the added side of the pair');
    assert.equal(isRenewHeldSweepLine('-', before, added, removed), true, 'the removed side of the pair');
    // The flag on a line that was not there before is new content, not the sweep.
    assert.equal(isRenewHeldSweepLine('+', after, added, new Set()), false);
    // The flag plus any other change to the line is not the sweep either.
    const edited = after.replace('--raw', '--json');
    assert.equal(isRenewHeldSweepLine('+', edited, new Set([edited]), removed), false);
    // An ordinary quick line is untouched by this carve-out.
    assert.equal(isRenewHeldSweepLine('+', 'Run the planner once.', new Set(['Run the planner once.']), removed), false);
  });

  test('the #6533 render-context carve-out accepts only the context token added to an otherwise unchanged call', () => {
    const before = 'PLAN_PRE_HOOKS_JSON=$(gsd_run loop render-hooks plan:pre ${GSD_WS:+--ws=${GSD_WS##* }} --raw)';
    const after = 'PLAN_PRE_HOOKS_JSON=$(gsd_run loop render-hooks plan:pre ${GSD_WS:+--ws=${GSD_WS##* }} --context quick-batch-legacy --raw)';
    const added = new Set([after]);
    const removed = new Set([before]);
    assert.equal(isRenderContextSweepLine('+', after, added, removed), true, 'the added side of the pair');
    assert.equal(isRenderContextSweepLine('-', before, added, removed), true, 'the removed side of the pair');
    // The token on a line that was not there before is new content, not the sweep.
    assert.equal(isRenderContextSweepLine('+', after, added, new Set()), false);
    // The token plus any other change to the line is not the sweep either.
    const edited = after.replace('--raw', '--json');
    assert.equal(isRenderContextSweepLine('+', edited, new Set([edited]), removed), false);
    // An annotated render (`--context quick`) is quick work, never the sweep.
    const annotated = before.replace(' --raw', ' --context quick --raw');
    assert.equal(isRenderContextSweepLine('+', annotated, new Set([annotated]), removed), false);
  });

  test('the #6533 quick-id carve-out accepts only its own lines, on their own side, in src/quick-batch.cts', () => {
    const FILE = 'src/quick-batch.cts';
    for (const [sign, other, lines] of [['+', '-', QUICK_ID_OWNER_ADDED_6533], ['-', '+', QUICK_ID_OWNER_REMOVED_6533]]) {
      for (const body of lines) {
        assert.equal(isQuickIdOwnerLine(FILE, sign, body), true, body);
        assert.equal(isQuickIdOwnerLine(FILE, other, body), false, `other side: ${body}`);
        assert.equal(isQuickIdOwnerLine(FILE, sign, `${body} // reworded`), false, `reworded: ${body}`);
        assert.equal(isQuickIdOwnerLine('src/quick-batch-dispatch.cts', sign, body), false, `other file: ${body}`);
      }
    }
  });

  test('positive control: the #7876 carve-out accepts an added `|| exit` and nothing else', () => {
    const before = 'INIT=$(gsd_run query init.quick 2>/dev/null)';
    const after = 'INIT=$(gsd_run query init.quick) || exit';
    const accepts = (sign, body, added, removed) => isFailedCallStopSweepLine(QUICK, sign, body, new Set(added), new Set(removed));
    assert.equal(accepts('+', after, [after], [before]), true, 'the added side of the pair');
    assert.equal(accepts('-', before, [after], [before]), true, 'the removed side of the pair');
    assert.equal(accepts('+', after, [after], []), false, 'a new line is new content');
    const edited = after.replace('init.quick', 'init.other');
    assert.equal(accepts('+', edited, [edited], [before]), false, 'any other change to the line');
    assert.equal(accepts('+', 'Run the planner once.', ['Run the planner once.'], []), false);
  });

  test('positive control: the #7875 launcher-name carve-out accepts the renamed call and nothing else', () => {
    const before = 'INIT=$(gsd-tools query init.quick)';
    const after = 'INIT=$(gsd_run query init.quick)';
    const added = new Set([after]);
    const removed = new Set([before]);
    assert.equal(isLauncherNameSweepLine('+', after, added, removed), true);
    assert.equal(isLauncherNameSweepLine('-', before, added, removed), true);
    assert.equal(isLauncherNameSweepLine('+', after, added, new Set()), false);
    const edited = after.replace('init.quick', 'init.phase-op');
    assert.equal(isLauncherNameSweepLine('+', edited, new Set([edited]), removed), false);
  });

  test('positive control: the #7875 launcher-stop carve-out accepts the added stop line and nothing else', () => {
    const file = 'gsd-core/workflows/quick.md';
    assert.equal(isLauncherStopSweepLine(file, '+', LAUNCHER_STOP_7875), true);
    assert.equal(isLauncherStopSweepLine(file, '-', LAUNCHER_STOP_7875), false);
    assert.equal(isLauncherStopSweepLine(file, '+', LAUNCHER_STOP_7875.replace('exit 1', 'exit 0')), false);
    assert.equal(isLauncherStopSweepLine(file, '+', `${LAUNCHER_STOP_7875} ; rm -rf x`), false);
    assert.equal(isLauncherStopSweepLine('commands/gsd/quick.md', '+', LAUNCHER_STOP_7875), false);
  });

  test('positive control: the #5830 TASK_TITLE carve-out exempts only its own lines', () => {
    const removed = new Set(['gsd_run quick-tasks-append --task "${DESCRIPTION}"']);
    const added = new Set(['gsd_run quick-tasks-append --task "${TASK_TITLE}"']);
    // The paired rename, both sides, and the exact guidance/assignment lines are the carve-out.
    assert.equal(isQuickTaskTitleSweepLine('+', 'gsd_run quick-tasks-append --task "${TASK_TITLE}"', added, removed), true);
    assert.equal(isQuickTaskTitleSweepLine('-', 'gsd_run quick-tasks-append --task "${DESCRIPTION}"', added, removed), true);
    for (const body of QUICK_TASK_TITLE_5830_LINES) {
      assert.equal(isQuickTaskTitleSweepLine('+', body, new Set(), new Set()), true, body);
    }
    // An unpaired rename, a reworded guidance line, a removed guidance line,
    // and unrelated quick prose all still count as edits.
    assert.equal(isQuickTaskTitleSweepLine('+', 'Commit with ${TASK_TITLE}', added, removed), false);
    assert.equal(isQuickTaskTitleSweepLine('-', 'Commit with ${DESCRIPTION}', added, removed), false);
    assert.equal(isQuickTaskTitleSweepLine('+', 'STATE.md is a digest (#5830).', new Set(), new Set()), false);
    const [firstGuidance] = QUICK_TASK_TITLE_5830_LINES;
    assert.equal(isQuickTaskTitleSweepLine('-', firstGuidance, new Set(), new Set()), false);
    assert.equal(isQuickTaskTitleSweepLine('+', 'Spawn the executor with --validate', new Set(), new Set()), false);
  });

  test('positive control: the #6388 carve-out exempts only the removal of quick.md\'s executor STATE.md line and the added workstream line', () => {
    assert.equal(isExecutorStateReadingSweepLine('-', '- ${STATE_PATH} (Project state)'), true);
    assert.equal(isExecutorStateReadingSweepLine('+', '<workstream>GSD_WS="{GSD_WS}"</workstream>'), true);
    // The workstream line removed, or with a substituted value, is not exempted.
    assert.equal(isExecutorStateReadingSweepLine('-', '<workstream>GSD_WS="{GSD_WS}"</workstream>'), false);
    assert.equal(isExecutorStateReadingSweepLine('+', '<workstream>GSD_WS="--ws main"</workstream>'), false);
    // The planner's line, a reworded line, the same text added, and unrelated lines are not exempted by it.
    assert.equal(isExecutorStateReadingSweepLine('-', '- ${STATE_PATH} (Project State)'), false);
    assert.equal(isExecutorStateReadingSweepLine('-', '- ${STATE_PATH} (Project state — READ ONLY)'), false);
    assert.equal(isExecutorStateReadingSweepLine('+', '- ${STATE_PATH} (Project state)'), false);
    assert.equal(isExecutorStateReadingSweepLine('-', '- ./CLAUDE.md or ./.claude/CLAUDE.md (Project instructions, if exists)'), false);
  });

  test('positive control: the #6594 carve-out exempts only the added Step 6 check paragraph lines', () => {
    for (const body of QUICK_SEQUENTIAL_CHECK_6594_LINES) {
      assert.equal(isSequentialDispatchCheckSweepLine('+', body), true, body);
      // Removing a paragraph line is an edit to ordinary quick, not the carve-out.
      assert.equal(isSequentialDispatchCheckSweepLine('-', body), false, body);
    }
    // A reworded paragraph line and unrelated quick prose are not exempted.
    assert.equal(isSequentialDispatchCheckSweepLine('+', 'do not dispatch until the check is green.'), false);
    assert.equal(isSequentialDispatchCheckSweepLine('+', 'Spawn the executor with --validate'), false);
  });

  test('positive control: the #6596 run-key carve-out exempts only its own lines, per file', () => {
    const QUICK = 'gsd-core/workflows/quick.md';
    const DISPATCH = 'gsd-core/workflows/quick-batch/steps/worktree-dispatch.md';
    const twin = 'gsd_run query dispatch-isolation --raw --force-isolation "$ISOLATION" >/dev/null 2>&1 || true';
    const keyed = 'gsd_run query dispatch-isolation --raw' + RUN_KEY_FLAG_6596 + ' --force-isolation "$ISOLATION" >/dev/null 2>&1 || true';
    const added = new Set([keyed]);
    const removed = new Set([twin]);
    // The paired flag line is the carve-out on both sides of the diff.
    assert.equal(isRunKeyedRecordSweepLine(QUICK, '+', keyed, added, removed), true, 'the added side of the pair');
    assert.equal(isRunKeyedRecordSweepLine(QUICK, '-', twin, added, removed), true, 'the removed side of the pair');
    // The flag on a line with no flag-free twin removed beside it is new content, on either side.
    assert.equal(isRunKeyedRecordSweepLine(QUICK, '+', keyed, added, new Set()), false);
    assert.equal(isRunKeyedRecordSweepLine(QUICK, '-', twin, new Set(['unrelated added line']), removed), false);
    // The flag plus any other change to the line is not the pair.
    const edited = keyed.replace('--raw', '--json');
    assert.equal(isRunKeyedRecordSweepLine(QUICK, '+', edited, new Set([edited]), removed), false);
    // The flag as one joined expansion (the zsh-hostile spelling) is not the carve-out's flag.
    const joined = keyed.replace(RUN_KEY_FLAG_6596, ' ${quick_id:+--phase "quick-${quick_id}"}');
    assert.equal(isRunKeyedRecordSweepLine(QUICK, '+', joined, new Set([joined]), removed), false);
    // The flag line belongs to quick.md only.
    assert.equal(isRunKeyedRecordSweepLine(DISPATCH, '+', keyed, added, removed), false);
    assert.equal(isRunKeyedRecordSweepLine('gsd-core/workflows/quick/steps/quick-execution.md', '+', keyed, added, removed), false);
    // Each exact line of quick.md's set, added side only.
    for (const body of RUN_KEY_QUICK_ADDED_6596) {
      assert.equal(isRunKeyedRecordSweepLine(QUICK, '+', body, new Set(), new Set()), true, body);
      assert.equal(isRunKeyedRecordSweepLine(QUICK, '-', body, new Set(), new Set()), false, `removed: ${body}`);
      // A quick.md line offered to the worktree-dispatch sets is not exempted there.
      assert.equal(isRunKeyedRecordSweepLine(DISPATCH, '+', body, new Set(), new Set()), false, `dispatch: ${body}`);
      // A reworded marker is not exempted.
      assert.equal(isRunKeyedRecordSweepLine(QUICK, '+', `${body} (reworded)`, new Set(), new Set()), false, `reworded: ${body}`);
    }
    // The worktree-dispatch note: removed lines on the removed side, added lines on the added side, nothing crossed.
    for (const body of RUN_KEY_DISPATCH_NOTE_REMOVED_6596) {
      assert.equal(isRunKeyedRecordSweepLine(DISPATCH, '-', body, new Set(), new Set()), true, body);
      assert.equal(isRunKeyedRecordSweepLine(DISPATCH, '+', body, new Set(), new Set()), false, `added: ${body}`);
      assert.equal(isRunKeyedRecordSweepLine(QUICK, '-', body, new Set(), new Set()), false, `quick.md: ${body}`);
    }
    for (const body of RUN_KEY_DISPATCH_NOTE_ADDED_6596) {
      assert.equal(isRunKeyedRecordSweepLine(DISPATCH, '+', body, new Set(), new Set()), true, body);
      assert.equal(isRunKeyedRecordSweepLine(DISPATCH, '-', body, new Set(), new Set()), false, `removed: ${body}`);
      assert.equal(isRunKeyedRecordSweepLine(QUICK, '+', body, new Set(), new Set()), false, `quick.md: ${body}`);
      assert.equal(isRunKeyedRecordSweepLine(DISPATCH, '+', `${body} (reworded)`, new Set(), new Set()), false, `reworded: ${body}`);
    }
  });

  test('positive control: the #7305 carve-out exempts only the added read-first line in quick\'s research step', () => {
    const file = QUICK_RESEARCH_STEP_7305;
    const line = QUICK_RESEARCH_READ_FIRST_7305_LINE;
    assert.equal(isReadFirstReportSweepLine(file, '+', line), true);
    // Removing the line is an edit to ordinary quick, not the carve-out.
    assert.equal(isReadFirstReportSweepLine(file, '-', line), false);
    // The same line in any other quick file is not exempted.
    assert.equal(isReadFirstReportSweepLine('gsd-core/workflows/quick.md', '+', line), false);
    assert.equal(isReadFirstReportSweepLine('gsd-core/workflows/quick/steps/quick-execution.md', '+', line), false);
    // A changed wording and unrelated lines are not exempted.
    assert.equal(isReadFirstReportSweepLine(file, '+', line.replace('Read it first', 'Read it')), false);
    assert.equal(isReadFirstReportSweepLine(file, '+', `${line} (reworded)`), false);
    assert.equal(isReadFirstReportSweepLine(file, '+', 'Spawn the researcher with --validate'), false);
  });

  test('positive control: the #7525 carve-out exempts only its own lines, per file and side', () => {
    const quick = 'gsd-core/workflows/quick.md';
    const rows = [
      [quick, '-', QUICK_ORDERING_REMOVED_7525_LINE],
      [quick, '+', QUICK_ORDERING_ADDED_7525_LINE],
      [QUICK_RESEARCH_STEP_7305, '+', QUICK_RESEARCH_WORKSTREAM_7525_LINE],
    ];
    for (const [file, sign, body] of rows) {
      assert.equal(isConfigNotReadSweepLine(file, sign, body), true, body);
      assert.equal(isConfigNotReadSweepLine(file, sign === '+' ? '-' : '+', body), false, `other side: ${body}`);
      assert.equal(isConfigNotReadSweepLine(file, sign, `${body} (reworded)`), false, `reworded: ${body}`);
      assert.equal(isConfigNotReadSweepLine('gsd-core/workflows/quick/steps/quick-execution.md', sign, body), false, `other file: ${body}`);
    }
  });

  test('the #6053 carve-out exempts the guard, the sentence, the forward and the respelling; any other quick.md change still trips row 48', (t) => {
    const call = 'gsd_run query config-get commit_docs --raw';
    const include = 'Read @gsd-core/references/loop-hook-dispatch.md first.';
    const before = `\`\`\`bash\n${call}\n\`\`\`\n${include}\nordinary prose\n`;
    const swept = `${WORKSTREAM_SENTENCE}\n\n\`\`\`bash\n  ${QUICK_WORKSTREAM_GUARD_6053_LINE}\n${call}${WS_FORWARD_FLAG}\n\`\`\`\n`
      + `${include.replace(OLD_REFERENCE_6053, NEW_REFERENCE_6053)}\n${QUICK_PLANNER_WORKSTREAM_6053_LINE}\nordinary prose\n`;
    const violationsAfter = (quickAfter) => {
      const { root, env } = makeStalePinRepo(t, {
        seed: { ...seed, [QUICK]: before }, baseOnly: { 'other.txt': 'x\n' }, pr: { ...phasePr, [QUICK]: quickAfter },
      });
      return evaluateRow48({ env, cwd: root }).violations;
    };
    assert.deepEqual(violationsAfter(swept), []);
    for (const [label, quickAfter] of [
      ['an added line', `${swept}Spawn the executor twice.\n`],
      ['a removed line', swept.replace('ordinary prose\n', '')],
      ['another workstream value', swept.replace('GSD_WS="{GSD_WS}"`', 'GSD_WS="--ws main"`')],
      ['another guard',swept.replace(QUICK_WORKSTREAM_GUARD_6053_LINE, ': "${GSD_WS:?}"')],
      ['a reworded sentence', swept.replace('otherwise stop.', 'otherwise continue.')],
      ['a changed call', swept.replace('commit_docs', 'runtime')],
      ['another respelling', swept.replace(NEW_REFERENCE_6053, '@$HOME/.claude/gsd-core/references/')],
      ['another reference', swept.replace('loop-hook-dispatch.md', 'checkpoints.md')],
    ]) {
      assert.deepEqual(violationsAfter(quickAfter), [QUICK], label);
    }
  });

  test('the #6053 inline carve-out exempts only the guard and the forward of a command in inline code', (t) => {
    const before = 'Run `gsd_run query config-get commit_docs --raw` first.\n';
    const swept = before.replace('`gsd_run', `${QUICK_INLINE_GUARD_6053}gsd_run`)
      .replace('--raw', `--raw${QUICK_INLINE_FORWARD_6053}`);
    const violationsAfter = (quickAfter, quickBefore = before) => {
      const { root, env } = makeStalePinRepo(t, {
        seed: { ...seed, [QUICK]: quickBefore }, baseOnly: { 'other.txt': 'x\n' }, pr: { ...phasePr, [QUICK]: quickAfter },
      });
      return evaluateRow48({ env, cwd: root }).violations;
    };
    assert.deepEqual(violationsAfter(swept), []);
    assert.deepEqual(violationsAfter(swept, swept.replace(QUICK_INLINE_GUARD_6053, '`')), [], 'only the guard is new');
    for (const [label, quickAfter, quickBefore] of [
      ['another edit in the same line', swept.replace('first.', 'last.')],
      ['another call', swept.replace('commit_docs', 'runtime')],
      ['the forward taken out again', swept.replace(QUICK_INLINE_FORWARD_6053, ''), swept],
      ['the guard added and the forward lost', swept.replace(QUICK_INLINE_FORWARD_6053, ''), swept.replace(QUICK_INLINE_GUARD_6053, '`')],
    ]) {
      assert.deepEqual(violationsAfter(quickAfter, quickBefore), [QUICK], label);
    }
  });

  test('positive control: the #7297 carve-out exempts only its own lines, per file', () => {
    const workflow = 'gsd-core/workflows/quick.md';
    const banner = 'Banners by active modes (Step 2 displays the matching one, once `modes` is known):';
    const init = 'INIT=$(gsd_run query init.quick $FULL_PARAM)';
    const initSkip = 'INIT=$(gsd_run query init.quick $FULL_PARAM $SKIP_VALIDATE_PARAM)';
    const none = new Set();
    assert.equal(isQuickValidateDefaultLine(workflow, '+', banner, none, none), true);
    assert.equal(isQuickValidateDefaultLine(workflow, '-', 'Display banner based on active flags:', none, none), true);
    // The token counts on both sides of the diff, and only beside its token-free twin.
    assert.equal(isQuickValidateDefaultLine(workflow, '+', initSkip, none, new Set([init])), true);
    assert.equal(isQuickValidateDefaultLine(workflow, '-', init, new Set([initSkip]), none), true);
    assert.equal(isQuickValidateDefaultLine(workflow, '+', initSkip, none, new Set(['INIT=other'])), false);
    assert.equal(isQuickValidateDefaultLine(workflow, '-', init, new Set(['INIT=other']), none), false);
    // Another line that gains a token is not the line this change edits.
    assert.equal(isQuickValidateDefaultLine(workflow, '+', 'Read the plan, `modes`', none, new Set(['Read the plan'])), false);
    // Removing an added line, the same line in the other file and ordinary quick prose stay violations.
    assert.equal(isQuickValidateDefaultLine(workflow, '-', banner, none, none), false);
    assert.equal(isQuickValidateDefaultLine('commands/gsd/quick.md', '+', banner, none, none), false);
    assert.equal(isQuickValidateDefaultLine(workflow, '+', 'Skip the plan checker.', none, none), false);
  });

  test('positive control: the #5118 allowance exempts exactly one path; every other quick path in the same branch shape still trips row 48', () => {
    // The live check above can only prove the row passes on THIS branch. Run
    // the same predicates over a synthetic branch of the exact shape that
    // needed the allowance (a quick-batch edit beside the quick-verification
    // edit), plus sibling quick paths, and prove the check still fails for them.
    const everyPathIsPhaseWork = () => true;
    const changed = [
      'gsd-core/workflows/quick-batch/steps/verification-wave.md',
      QUICK_VERIFICATION_STEP_5118,
      'gsd-core/workflows/quick/steps/quick-execution.md',
      // Lookalikes of the allowed path are NOT the allowed path (exact match only).
      'gsd-core/workflows/quick/steps/quick-verification.md.orig',
      'gsd-core/workflows/quick/steps/sub/quick-verification.md',
    ];
    assert.deepEqual(
      unexpectedQuickStepChanges(changed, everyPathIsPhaseWork),
      [
        'gsd-core/workflows/quick/steps/quick-execution.md',
        'gsd-core/workflows/quick/steps/quick-verification.md.orig',
        'gsd-core/workflows/quick/steps/sub/quick-verification.md',
      ],
    );
    // #5861 positive control: the scoped-planning carve-out accepts the sweep's lines only.
    const scopedAdded = new Set(['PLANNING_ROOT=$(gsd-tools query planning.inspect --pick generated_from.planning_root)']);
    assert.equal(isScopedPlanningSweepLine('+', '`{planning_root}/config.json`', scopedAdded), true);
    assert.equal(isScopedPlanningSweepLine('-', 'ls -d .planning/quick/*/', scopedAdded), true);
    assert.equal(isScopedPlanningSweepLine('+', 'Skip the codebase map entirely.', scopedAdded), false);
    assert.equal(isScopedPlanningSweepLine('-', 'Skip the codebase map entirely.', scopedAdded), false);
    assert.equal(isScopedPlanningSweepLine('-', 'ls -d .planning/quick/*/', new Set(['unrelated added line'])), false);
    // The two whole-file rows are untouched by the allowance.
    for (const wholeFile of ['commands/gsd/quick.md', 'gsd-core/workflows/quick.md']) {
      assert.equal(quickWholeFileViolation([...changed, wholeFile], everyPathIsPhaseWork, wholeFile), true, wholeFile);
    }
  });

  test('#7849: STE command migration carve-out applies only to clean STE migrations on commands/gsd/quick.md', (t) => {
    const CMD_QUICK = 'commands/gsd/quick.md';
    const baseDirty = [
      '---',
      'name: gsd:quick',
      'description: Old description',
      '---',
      '<execution_context>',
      '@~/.claude/gsd-core/workflows/quick.md',
      '</execution_context>',
      'We utilize this command.',
      '```bash',
      'echo ok',
      '```',
      '',
    ].join('\n');
    const headClean = baseDirty
      .replace('Old description', 'New description')
      .replace('We utilize this command.', 'Use this command.');
    const { root, env } = makeStalePinRepo(t, {
      seed: { [CMD_QUICK]: baseDirty, [BATCH]: 'batch v0\n' },
      baseOnly: {},
      pr: { [CMD_QUICK]: headClean, [BATCH]: 'batch v1\n' },
    });
    assert.deepEqual(evaluateRow48({ env, cwd: root }).violations, []);

    const { root: dirtyHeadRoot, env: dirtyHeadEnv } = makeStalePinRepo(t, {
      seed: { [CMD_QUICK]: baseDirty, [BATCH]: 'batch v0\n' },
      baseOnly: {},
      pr: { [CMD_QUICK]: baseDirty.replace('Old description', 'New description'), [BATCH]: 'batch v1\n' },
    });
    assert.deepEqual(evaluateRow48({ env: dirtyHeadEnv, cwd: dirtyHeadRoot }).violations, [CMD_QUICK]);

    const { root: cleanBaseRoot, env: cleanBaseEnv } = makeStalePinRepo(t, {
      seed: { [CMD_QUICK]: headClean, [BATCH]: 'batch v0\n' },
      baseOnly: {},
      pr: { [CMD_QUICK]: headClean.replace('Use this command.', 'Run this command.'), [BATCH]: 'batch v1\n' },
    });
    assert.deepEqual(evaluateRow48({ env: cleanBaseEnv, cwd: cleanBaseRoot }).violations, [CMD_QUICK]);

    const { root: alteredExecRoot, env: alteredExecEnv } = makeStalePinRepo(t, {
      seed: { [CMD_QUICK]: baseDirty, [BATCH]: 'batch v0\n' },
      baseOnly: {},
      pr: { [CMD_QUICK]: headClean.replace('workflows/quick.md', 'workflows/other.md'), [BATCH]: 'batch v1\n' },
    });
    assert.deepEqual(evaluateRow48({ env: alteredExecEnv, cwd: alteredExecRoot }).violations, [CMD_QUICK]);

    const { root: alteredFenceRoot, env: alteredFenceEnv } = makeStalePinRepo(t, {
      seed: { [CMD_QUICK]: baseDirty, [BATCH]: 'batch v0\n' },
      baseOnly: {},
      pr: { [CMD_QUICK]: headClean.replace('echo ok', 'echo changed'), [BATCH]: 'batch v1\n' },
    });
    assert.deepEqual(evaluateRow48({ env: alteredFenceEnv, cwd: alteredFenceRoot }).violations, [CMD_QUICK]);

    const { root: wfRoot, env: wfEnv } = makeStalePinRepo(t, {
      seed: { [QUICK]: baseDirty, [BATCH]: 'batch v0\n' },
      baseOnly: {},
      pr: { [QUICK]: headClean, [BATCH]: 'batch v1\n' },
    });
    assert.deepEqual(evaluateRow48({ env: wfEnv, cwd: wfRoot }).violations, [QUICK]);
  });
});

/**
 * #5118 (ADR-5057 Phase 4, §R3): the ONE allowed ordinary-quick step edit.
 * `quick-verification.md`'s status read stops discarding stderr and names
 * `phase_dir_not_found` in its terminal arm — the closed VerificationStatus
 * contract every verification.status reader follows, not #3676 quick-batch
 * phase work. Exact path only: every other quick path stays covered.
 */
const QUICK_VERIFICATION_STEP_5118 = 'gsd-core/workflows/quick/steps/quick-verification.md';

/** Row 48's step-fragment predicate, shared by the live check and its positive control. */
function unexpectedQuickStepChanges(changed, isPhaseWork) {
  return changed
    .filter((p) => p.startsWith('gsd-core/workflows/quick/steps/'))
    .filter((p) => !p.endsWith('/plan-checker-loop.md'))
    .filter((p) => p !== QUICK_VERIFICATION_STEP_5118)
    .filter(isPhaseWork);
}

/** Row 48's whole-file predicate (commands/gsd/quick.md, workflows/quick.md). */
function quickWholeFileViolation(changed, isPhaseWork, filePath) {
  return changed.includes(filePath) && isPhaseWork(filePath);
}
