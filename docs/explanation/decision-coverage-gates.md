# Decision coverage gates explained

When `discuss-phase` writes implementation decisions into CONTEXT.md `<decisions>`, two gates ensure those decisions survive the trip into plans and shipped code (issue #2492). The toggle key is `workflow.context_coverage_gate` in [Configuration — Decision Coverage Gates](../CONFIGURATION.md#decision-coverage-gates-workflowcontext_coverage_gate); the standalone invocation of the plan gate is documented there too.

## What the gates do

**Plan-phase translation gate (BLOCKING).** Runs immediately after the
existing requirements coverage gate, before plans are committed. For each
trackable decision in `<decisions>`, it checks that the decision id
(`D-NN`) or its text appears in at least one plan's `must_haves`,
`truths`, or `objective` (front-matter), a `## must_haves`/`truths`/`tasks`/`objective`
heading, or an `<objective>`/`<tasks>`/`<task>`/`<action>`/`<read_first>`/`<behavior>`/`<verify>`/`<acceptance_criteria>`/`<done>`
tag body. A miss surfaces the missing decision by id and refuses
to mark the phase planned.

**Verify-phase validation gate (NON-BLOCKING).** Runs alongside the other
verify steps. Searches every shipped artifact (PLAN.md, SUMMARY.md, files
modified, recent commit subjects) for each trackable decision. Misses are
written to VERIFICATION.md as a warning section but do **not** flip the
overall verification status. The asymmetry is deliberate — by verify time
the work is done, and a fuzzy substring miss should not fail an otherwise
green phase.

## Writing decisions the gates accept

The discuss-phase template already produces `D-NN`-numbered decisions.
The gate is happiest when:

1. Every plan that implements a decision **cites the id** somewhere —
   `must_haves.truths: ["D-12: bit offsets exposed"]` or a `D-12:` mention
   in the plan body. Strict id match is the cheapest, deterministic path.
   A decision with several rules can be cited by sub-rule: `D-08a` and
   `D-08b` both count as citations of `D-08`, one lowercase letter at most
   (`D-08ab` does not). The exception is a decision you declare yourself:
   when CONTEXT.md declares both `D-08` and `D-08a`, citing `D-08a` covers
   `D-08a` only, so cite `D-08` by its own id too.
2. Soft phrase matching is a fallback for paraphrases — if a 6+-word slice
   of the decision text appears verbatim in a plan/summary, it counts.

## Opt-outs

A decision is **not** subject to the gates when any of the following
apply:

- It lives under the `### Claude's Discretion` heading inside `<decisions>`.
- It is tagged `[informational]`, `[folded]`, or `[deferred]` in its
  bullet (e.g., `- **D-08 [informational]:** Naming style for internal
  helpers`).

Use these escape hatches when a decision genuinely doesn't need plan
coverage — implementation discretion, future ideas captured for the
record, or items already deferred to a later phase.

## The write-time format check

The two gates read only decisions written with a `D-NN` id. A section of decisions without ids has no
trackable decision, so the plan gate skips it and nothing checks those decisions. To catch this where it is
cheap to fix, discuss-phase (interactive, assumptions mode and power mode) runs
[`check decision-format`](../reference/check-decision-format.md) right after it writes CONTEXT.md. When the
check fails, the workflow rewrites the form of the listed lines, at most twice. If it still fails, the
workflow stops before the commit and names the lines.

A stop renames the file to `NN-CONTEXT-DRAFT.md`. A draft without a CONTEXT.md is an unfinished discussion,
and only discuss-phase finishes it: autonomous, manager and `/gsd-progress --next` go to discuss-phase, and plan-phase
names the draft when it asks about the missing context. No command counts a draft as context. (A phase
whose plans are not all executed yet still resumes execution first, as it does without a draft.) There are two
ways on: run discuss-phase again, which offers to continue from the draft (with `--auto` it continues) or to
start over; or fix the listed lines and rename the file back to `NN-CONTEXT.md`. Hooks at `discuss:post` run
when discuss-phase runs again, not when you rename the draft by hand. A draft is deleted when the check
passes in a run that continued from it or started over, and a new stop replaces it; a draft that the run neither
continued nor started over from is first renamed with a timestamp, and the stop names it. If the stop followed
"Update it", the earlier committed CONTEXT.md is still in git. If the file cannot be renamed, the stop says
that it must not be planned from.

In power mode, "Continue from the draft" keeps an existing QUESTIONS.json with its answers and waits for
"finalize"; without that file it loads the draft as prior answers. Only "Start over" writes new questions over
old ones.

A check that did not run (a nonzero exit status, or output without `passed`) stops the workflow the same
way: the file is set aside as a draft, so an unchecked file is not taken for a finished one. Only the
first line of the stop differs, and the way on is to fix what the output names and run discuss-phase again.

The check is stricter than the plan gate on purpose: the plan gate accepts a section of prose or id-less
bullets, while this check fails one, because the writer is still there to fix it. The plan gate is not made
stricter, since a CONTEXT.md written by smart discuss (in `/gsd-autonomous`) records decisions without ids
by design. Smart discuss is not checked, and neither are the express paths of plan-phase.

---

## Related

- [Decision Coverage Gates (Configuration)](../CONFIGURATION.md#decision-coverage-gates-workflowcontext_coverage_gate) — the key and the standalone gate invocation
- [The phase loop](the-phase-loop.md) — where discuss, plan and verify sit in the lifecycle
