<purpose>
Guide the user through MVP-mode planning for a phase. Prompts for an "As a / I want to / So that" user story, runs SPIDR splitting check on the story, writes the result to ROADMAP.md, and delegates to `/gsd:plan-phase` (which auto-detects MVP via the roadmap mode field shipped in PRD Phase 1).
</purpose>

<required_reading>
@~/.claude/gsd-core/references/run-context.md
@~/.claude/gsd-core/references/user-story-template.md
@~/.claude/gsd-core/references/spidr-splitting.md
@~/.claude/gsd-core/references/planner-mvp-mode.md
</required_reading>

<runtime_note>
**Copilot (VS Code):** Use `vscode_askquestions` wherever this workflow calls `AskUserQuestion`. They are equivalent.

**TEXT_MODE fallback:** Set TEXT_MODE=true if `values.text` of the run is true (the `--text` flag) OR `text_mode` from init JSON is true. When TEXT_MODE is active, replace every AskUserQuestion call with a plain-text numbered list and ask the user to type their choice number.
</runtime_note>

<process>

## 1. Start the run

Start the run as `run-context.md` says:

```bash
gsd_run run start mvp-phase --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

The arguments hold one phase number (integer or decimal like `2.1`). Optional flags: `--force` (allow operating on `in_progress` / `completed` phases) and `--text`.

If no argument, the verb refuses the call:
```
ERROR: Phase number required
Usage: /gsd:mvp-phase <phase-number>
Example: /gsd:mvp-phase 1
Example: /gsd:mvp-phase 2.1
```

`values.phase` holds the typed number. `derived.phase_padded` holds it zero-padded, as `{phase}`.

## 2. Validate phase exists and check status

```bash
gsd_run query config-get response_language --default "" --raw --run {run}
```

**If `response_language` is set:** All user-facing output of this workflow — narration between tool calls, status updates, progress notes, findings, questions, prompts, and explanations — MUST be presented in `{response_language}`. Technical terms, code, file paths, and subagent prompts stay in English — only user-facing output is translated.

```bash
gsd_run query roadmap.get-phase @run:phase_padded --run {run}
```

Keep `found`, `phase_name`, `goal` and `mode`. If `found` is `false`: run step 9 and exit with an error. Suggest `/gsd:phase "<description>"` or `/gsd:phase --insert <after-phase> "<description>"` to create the phase first.

```bash
gsd_run check phase-not-started @run:phase --run {run}
```

**Status guard.** The answer holds `block`, `status` (`not_started`, `in_progress` or `completed`), `disk_status` and `message`. Disk status alone decides: a ROADMAP checkbox has no authority (ADR-3180 §7.4). If `block` is true, refuse: show `message` and this text, then run step 9 and exit.

```text
ERROR: Phase {phase} is currently {status}.
Converting an active or completed phase to MVP mode mid-flight will
invalidate any existing plans and summaries.

To proceed anyway: /gsd:mvp-phase {phase} --force{workstream_args}
```

**Already-MVP guard.** If `mode` is already `mvp`, surface this and ask whether to re-prompt the user story or abort:

> "Phase {phase} is already in MVP mode with goal: «{goal}». Re-run user-story prompts and SPIDR check?"

Use `AskUserQuestion` with options [Re-prompt / Abort]. On Abort, run step 9 and exit cleanly. On Re-prompt, proceed.

## 3. User story prompts

Run three sequential `AskUserQuestion` calls. Each is free-text. After all three, assemble into the canonical sentence per `@~/.claude/gsd-core/references/user-story-template.md`:

**Prompt 1 — As a:**
> "As a [user role]?"
> (Examples: "new user", "admin", "signed-in customer", "API consumer")

**Prompt 2 — I want to:**
> "I want to [capability]?"
> (Examples: "register and log in", "upload a CSV", "see my dashboard")

**Prompt 3 — So that:**
> "So that [outcome]?"
> (Examples: "I can access my account", "I can bulk-import contacts", "I can see at a glance what needs attention")

Assemble:

```
As a {role}, I want to {capability}, so that {outcome}.
```

If any of the three answers is empty or whitespace-only, error and re-prompt that single field. Do NOT proceed with a partial story.

**Validate via the centralized User Story validator.** The verb owns the canonical regex `/^As a .+, I want to .+, so that .+\.$/` and surfaces per-error guidance.

First store the assembled sentence. The answers are data, never shell code: put the sentence only inside the quoted heredoc.

```bash
gsd_run run set --run {run} --key user_story --stdin <<'GSD_STORY_{random}'
{assembled-user-story}
GSD_STORY_{random}
```

Then validate the stored story:

```bash
gsd_run query user-story.validate --story @run:user_story --run {run}
```

If `valid` is not true, show the `errors`, re-run only the offending prompt field(s), rebuild the sentence, store it again and validate again. Do not abort the workflow on a first invalid draft.

This guarantees the goal stored in ROADMAP.md will satisfy the same guard the verifier applies later.

## 4. SPIDR splitting check

Run the SPIDR rules from `@~/.claude/gsd-core/references/spidr-splitting.md`. Briefly:

**Trigger evaluation.** Check the assembled user story against the four size signals from the reference (compound capabilities, multi-actor, length > 120 chars, vague capability). If none fire, **skip SPIDR** entirely — go to step 5.

**If SPIDR triggers.**

a) Restate the story to the user:

> "Your story: «{user_story}»
>
> This story has [signal description, e.g., 'two compound capabilities joined by and']. Splitting it into multiple phases will produce a cleaner Walking Skeleton and reduce the risk of mid-phase scope creep.
>
> Want to walk through SPIDR splitting?"

Use `AskUserQuestion` with options [Yes, walk through SPIDR / No, proceed with the story as-is].

If "No": skip SPIDR, go to step 5.

If "Yes": continue to (b).

b) Ask which SPIDR axis fits best:

> "Which axis best fits how to split this story?"

Use `AskUserQuestion` with the five options from `spidr-splitting.md` (Spike / Paths / Interfaces / Data / Rules). Each option includes its targeted question as the description so the user can pick by understanding what each axis means.

c) Walk through the chosen axis with **one** targeted question (not all five). For example, if the user picked "Paths":

> "Does this feature have a happy path and one or more error/edge paths?"

Free-text response. Workflow parses to identify the split.

d) Produce a split proposal. Example:

> "Proposed split (Paths axis):
> - **Phase {phase} (this one):** Happy path — {happy_story}
> - **Phase {next_phase} (new):** Edge case — {edge_story}
>
> Accept this split?"

Use `AskUserQuestion` [Accept / Modify / Reject].

- **Accept**: The user story becomes the first split's story (`{happy_story}` in the example). Store it again as in step 3. Surface the remaining splits as a list of `/gsd:phase` invocations the user can run after this command completes — do NOT auto-create the new phases (preserve user control over numbering).
- **Modify**: re-prompt the splits one more time, then accept or reject.
- **Reject**: revert to the original story, proceed without splitting.

## 5. Update ROADMAP.md

Read `ROADMAP.md`. Find the section for `Phase {phase}`. Apply two edits:

**Edit 1 — Update Goal line.**

Find: `**Goal:** {old_goal}`
Replace with: `**Goal:** {user_story}`

**Edit 2 — Insert Mode line.**

If `**Mode:**` already exists in the section (replacing or re-running), update it to `**Mode:** mvp`.
If `**Mode:**` does not exist, insert `**Mode:** mvp` on the line immediately after `**Goal:**`.

Show the user a unified diff (lines being changed) and ask:

> "Apply these changes to ROADMAP.md?"

Use `AskUserQuestion` [Apply / Cancel]. On Cancel, exit without writing: run step 9.

On Apply, write the updated `ROADMAP.md` atomically (read-edit-write).

## 6. Verify the write

```bash
gsd_run query roadmap.get-phase @run:phase_padded --run {run}
```

Assert:
- `mode` equals `mvp`
- `goal` equals the stored user story

If either assertion fails, surface the discrepancy to the user, run step 9 and exit. Do not proceed to plan-phase delegation with a half-applied write.

## 7. Delegate to /gsd:plan-phase

Invoke `/gsd:plan-phase {phase}{workstream_args}` (no other flags). Phase 1's MVP_MODE resolution chain (CLI flag, then roadmap mode, then config, then false) will detect the new `**Mode:** mvp` line and run plan-phase in vertical-slice mode automatically.

The Walking Skeleton gate (also from Phase 1) will fire automatically if `{phase} == "01"` and there are zero prior phase summaries.

## 8. Surface deferred phase splits (if any)

If SPIDR produced a split in step 4, append a final user-facing message:

> "**SPIDR split deferred phases.**
>
> Your original story was split. The first slice is now planned via plan-phase.
> To create the remaining slice(s) as new phases, run:
>
> - `/gsd:phase {split_2_story}{workstream_args}`
> - `/gsd:phase {split_3_story}{workstream_args}`
>
> Each will be added to the end of the current milestone. You can then run
> `/gsd:mvp-phase <new-phase-number>` on each to plan them as MVP slices."

## 9. Exit

Run this step last, also when the workflow itself stops: a refusal in its text, or a question that the user declines. Do not run it after a failed call.

```bash
gsd_run run end --run {run}
```

Workflow ends. The phase is now in MVP mode with a planned PLAN.md, optionally with deferred follow-up phases surfaced for the user.

</process>
