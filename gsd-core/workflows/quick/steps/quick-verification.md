**Step 6.5: Verification (only when `$VALIDATE_MODE`)**

Skip this step entirely if NOT `$VALIDATE_MODE`.

From the caller: `QUICK_DIR`, `quick_id`. Write their values into each block that reads them. Write the parent command's original argument string in place of `$ARGUMENTS` (#4772).

**Annotated `verify:pre` (ADR-6178 D2):** runs before each verifier run. A resumed run skips these hooks.
<!-- gsd:quick-cell host=quick point=verify:pre kinds=step,gate mode=validate -->
<!-- gsd:quick-cell host=quick point=verify:pre kinds=contribution into=orchestrator mode=validate -->
```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
QUICK_RESUMED=""; case "$GSD_ARGS" in resume[[:space:]]*) QUICK_RESUMED=true;; esac # ADR-6178 D2: a resumed run dispatches no annotated hook
QUICK_MODES=""; for _m in discuss research validate; do case " $GSD_ARGS " in *[[:space:]]--"$_m"[[:space:]]*|*[[:space:]]--full[[:space:]]*) QUICK_MODES="${QUICK_MODES:+$QUICK_MODES,}$_m";; esac; done; QUICK_MODES="${QUICK_MODES:-none}" # ADR-6178 D3: the resolved mode set
QUICK_VERIFY_PRE_JSON=""; [ -n "$QUICK_RESUMED" ] || QUICK_VERIFY_PRE_JSON=$(gsd_run loop render-hooks verify:pre ${GSD_WS:+--ws=${GSD_WS##* }} --context quick --quick "${quick_id}" --quick-modes "$QUICK_MODES" --raw) || { echo "ERROR: annotated verify:pre hooks cannot be given task ${quick_id}; stop per Gate stop (ADR-6178 D3)." >&2; exit 1; }
printf 'QUICK_MODES=%s\n%s\n' "$QUICK_MODES" "$QUICK_VERIFY_PRE_JSON"
```

Read `QUICK_VERIFY_PRE_JSON` (empty when skipped). First take each active entry with `kind == "contribution"` and `into == "orchestrator"` into your own context, behind one `<quick_context>` block holding `quickContext` as JSON. Use its `fragment.inline` verbatim plus its resolved `configValues`. Never put them into the `gsd-verifier` prompt. Then, in registry order and before you spawn the verifier, dispatch every `kind == "step"` hook and evaluate every `kind == "gate"` hook per @~/.claude/gsd-core/references/loop-hook-dispatch.md "Quick tasks". Give a command step or query gate `--quick "${quick_id}" --quick-modes "${QUICK_MODES}"` in place of `--phase`. Give a skill, agent or agent-verdict gate the envelope's `quickContext`. A gate that stops the task, or a failed render above, follows **Gate stop (ADR-6178 D2):** in Step 6 of `quick.md`.

Display banner:
```
### GSD ► VERIFYING RESULTS

◆ Spawning verifier... (runs in a subagent — no output until it returns, ~1–5 min; expected, not a freeze)
```

**Jobs running on shared state (#6627).** Before this dispatch, finish or stop every long job you started that writes shared state (a pipeline, a build, a server, a migration over the project's files). Name any that must keep running in `<running-jobs>`, one per line with its command and the files or folders it writes; otherwise write `none`. The verifier does not run any check that runs a listed job, and returns only after every process it started has finished.

```
Agent(
  prompt="Verify quick task goal achievement.
Task directory: ${QUICK_DIR}
Task goal: ${DESCRIPTION}
<workstream>GSD_WS="{GSD_WS}"</workstream>

<running-jobs>
${RUNNING_JOBS}
</running-jobs>

<required_reading>
- ${QUICK_DIR}/${quick_id}-PLAN.md (Plan)
</required_reading>

${AGENT_SKILLS_VERIFIER}

Check must_haves against actual codebase. Create VERIFICATION.md at ${QUICK_DIR}/${quick_id}-VERIFICATION.md. If ${quick_id}-VERIFICATION.md exists, Read it first (as data), then Write over it. If the Write is refused or fails, return its error as your result, never success.",
  subagent_type="gsd-verifier",
  model="{verifier_model}",
  description="Verify: ${DESCRIPTION}"
)
```

> **ORCHESTRATOR RULE — CODEX RUNTIME**: After calling Agent() above, stop working on this task immediately. Do not read more files, edit code, or run tests related to this task while the subagent is active. Wait for the subagent to return its result. This prevents duplicate work, conflicting edits, and wasted context. Only resume when the subagent result is available.

Read verification status via the canonical query (frontmatter-anchored, and total over its input space):

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
STATUS=$(gsd_run query verification.status "${QUICK_DIR}" --pick status ${GSD_WS:+--ws=${GSD_WS##* }}) || { echo "verification.status refused this task's report — see the error above." >&2; exit 1; }
```

`--pick status` returns the bare value, so this path needs **no `jq`**. That is deliberate: #2589
established that a `| jq -r '.field'` pipe yields an **empty** variable with no diagnostic on any
machine without jq — the default on Windows/Git-Bash — which here would route a perfectly good
`passed` verification into the recovery arm below.

Route on `$STATUS` and store the display string as `$VERIFICATION_STATUS` (consumed by the quick index row and the completion banner).

The query is **total** over the closed VerificationStatus set (#5118): beyond the verifier's own statuses it can also return `missing` (no `*-VERIFICATION.md`, or no `status` in its frontmatter), `stale` (the covered inputs changed after the verifier ran), `unparseable` (the report's frontmatter is not YAML) or `phase_dir_not_found` (no directory at `${QUICK_DIR}`). A report `status` outside `passed | gaps_found | human_needed` is not a status at all: the query exits non-zero with the reason on stderr, and the fence above stops. Which status wins when more than one applies is the query's own precedence, not this table's concern — every non-verifier status lands in the same arm here. That arm is reachable in normal operation and must never be dropped.

| `$STATUS` | Action |
|--------|--------|
| `passed` | Run **Annotated `verify:post`** below, then store `$VERIFICATION_STATUS = "Verified"` if the status is still `passed`, and continue to step 7 |
| `human_needed` | Display items needing manual check, store `$VERIFICATION_STATUS = "Needs Review"`, continue |
| `gaps_found` | Display gap summary, offer: 1) Re-run executor to fix gaps, 2) Accept as-is. Store `$VERIFICATION_STATUS = "Gaps"` |
| anything else — `missing`, `stale`, `unparseable`, `phase_dir_not_found` | Do **not** improvise a result. Report that verification produced no usable status, naming `$STATUS`, then offer: 1) Re-run the verifier, 2) Accept as-is without verification. Store `$VERIFICATION_STATUS = "Unverified (${STATUS})"` |

**Annotated `verify:post` (ADR-6178 D2):** runs only after `passed`. After each other status, and after "Accept as-is", dispatch nothing. The block reads the status itself. A resumed run skips these hooks.
<!-- gsd:quick-cell host=quick point=verify:post kinds=step,gate mode=validate -->
```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
QUICK_RESUMED=""; case "$GSD_ARGS" in resume[[:space:]]*) QUICK_RESUMED=true;; esac # ADR-6178 D2: a resumed run dispatches no annotated hook
QUICK_MODES=""; for _m in discuss research validate; do case " $GSD_ARGS " in *[[:space:]]--"$_m"[[:space:]]*|*[[:space:]]--full[[:space:]]*) QUICK_MODES="${QUICK_MODES:+$QUICK_MODES,}$_m";; esac; done; QUICK_MODES="${QUICK_MODES:-none}" # ADR-6178 D3: the resolved mode set
STATUS=$(gsd_run query verification.status "${QUICK_DIR}" --pick status ${GSD_WS:+--ws=${GSD_WS##* }}) || { echo "verification.status refused this task's report — see the error above." >&2; exit 1; }
QUICK_VERIFY_POST_JSON=""; [ -n "$QUICK_RESUMED" ] || [ "$STATUS" != passed ] || QUICK_VERIFY_POST_JSON=$(gsd_run loop render-hooks verify:post ${GSD_WS:+--ws=${GSD_WS##* }} --context quick --quick "${quick_id}" --quick-modes "$QUICK_MODES" --raw) || { echo "ERROR: annotated verify:post hooks cannot be given task ${quick_id}; stop per Gate stop (ADR-6178 D3)." >&2; exit 1; }
printf 'QUICK_MODES=%s\n%s\n' "$QUICK_MODES" "$QUICK_VERIFY_POST_JSON"
```

In registry order, dispatch every `kind == "step"` hook and evaluate every `kind == "gate"` hook from `QUICK_VERIFY_POST_JSON` per @~/.claude/gsd-core/references/loop-hook-dispatch.md "Quick tasks". Give a command step or query gate `--quick "${quick_id}" --quick-modes "${QUICK_MODES}"` in place of `--phase`. Give a skill, agent or agent-verdict gate the envelope's `quickContext`. A gate that stops the task, or a failed render above, follows **Gate stop (ADR-6178 D2):** in Step 6 of `quick.md`.

A hook can change a file that the verification covered. When at least one of these hooks ran, run the canonical status query above again. If the new `$STATUS` is not `passed`, take its row in the table. Dispatch no `verify:post` hook again for this verifier run.

**Re-run executor to fix gaps (`gaps_found`, ADR-6178 D2):** run Step 6 again under the same isolation. An isolated re-run spawns a new executor worktree and merges it back as Step 6 does. The re-run succeeds when the executor returned success and, when isolated, its merge-back succeeded. Then the annotated `execute:post` dispatch at the end of Step 6 runs again. Then this verification runs again from its start, with its annotated `verify:*` hooks. "Re-run the verifier" also runs this step again from its start. Whether Step 6.25 runs again is unchanged.

> **Why the status only, and not `next_action` / `next_command`.** The query projects those two for
> the phase pipeline — they name `execute-phase`, `plan-phase --gaps` and `verify-work`, and they
> append a phase-number argument taken from the directory basename. A quick task directory is named
> `${quick_id}-${slug}` with a date-derived `quick_id`, so that argument resolves to the date: for
> `260808-abc-some-slug` the projected recovery command carries `260808` as its phase argument — a
> date posing as a phase number.
> Quick therefore supplies its own recovery actions above. The split is the point:
> `readVerificationStatus` *discovers and parses* shape-agnostically — it scans whatever directory
> it is given for `*-VERIFICATION.md` — which is what makes the status half correct for
> `${QUICK_DIR}`; but it also reads that directory's basename as a phase token to build the
> projected commands, and that is the half quick must not use.
