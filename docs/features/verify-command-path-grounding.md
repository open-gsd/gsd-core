---
id: 161
title: Verify-Command Path Grounding
group: v1.7.0 Features
---

**Command:** `/gsd-plan-phase` (automatic), `gsd-tools check verify-command-paths <N>` (#2401)

**Behavior:** A planner authoring a per-task `<automated>` verify command has no line of sight to whether the path it just wrote actually resolves, and `gsd-plan-checker` had no deterministic way to check — so it hand-reasoned the filesystem and, in the motivating case, prescribed two successively-wrong replacement paths (the second citing a `package.json` that did not exist). Two changes close that:

1. **Prior-command inheritance.** The nearest prior phase's `<automated>` commands are surfaced to the planner as `prior_verify_commands`, **at every context window**. Each entry carries `ran`. It is true only when the command's plan completed (a readable, non-empty SUMMARY that is not `blocked`, `halted` or failed). A true value does not say that the command passed. A command of a `tracker-id` task is always `ran: false`. `--skip-prior-verify-commands` on `init plan-phase` leaves this list out. Each entry also carries `prompt_row`, its one-line row in the planner prompt, with the task name and the command as JSON strings. The `command` field stays as read. Cross-phase enrichment was previously gated on `context_window >= 500000`. At 200k the planner re-invented the command and got it wrong. This payload is a handful of one-liners, so it is never gated.
2. **A deterministic probe.** `gsd-tools check verify-command-paths <N>` resolves each `<automated>` command's target directory and reports whether it exists and holds the manifest the command needs. `/gsd-plan-phase` runs it before the plan-check pass and hands the JSON to the checker, which acts on `severity` instead of guessing. `/gsd-quick --validate` runs the same probe over its own plan directory via `--dir` (#4767).

**What it reads (#7291).** The plans `phase-plan-index` schedules, including `PLAN.md` and `plans/PLAN-NN.md`; superseded plans are not checked (`--dir` reads them). A task with a `tracker-id` is checked from the `verify` its tracker returns; a non-blank `verify` without an `<automated>` block, and a tracker task in a code fence that is not an example (never closed, or its `<task>` tags do not balance), count as not read. An HTML comment may hide a tracker task only when both its ends lie outside every code fence or inside the same one and its `<task>` tags balance. A tracker task here is one whose `tracker-id` reads `<prefix>:<id>`; any other id leaves a plain task, checked from the plan text. When a plan or a tracker task cannot be read, `readError` says why, the check exits 69 unless a command is already `broken`, and `init plan-phase` reports it in `prior_verify_commands_read_error`.

**It never executes command text.** PLAN.md is model-authored, so running it from the checker would be arbitrary code execution — and would trigger the real lint/build as a side effect. The probe only resolves paths and stats directories; a `package.json` it finds is read for script names only.

The reason this is a recognizer and not a shell parser is in [Why plan verify commands are checked the way they are](explanation/plan-verify-command-checks.md).

**It reports, it never prescribes.** The payload carries the target that failed and what was missing; there is deliberately no `suggestion` field. Choosing the replacement is the planner's job — and the planner now has the prior phase's commands to reach for.

**Not findings:** a target an earlier task in this phase creates (`pending_creation`), a command with no `cd`/`--prefix` at all, and the Nyquist `MISSING — Wave 0 …` sentinel, which Dimension 8 owns.

**Known limits:**
- Only `cd <literal>` and `npm --prefix <literal>` are recognized. `pushd`, `make -C`, `yarn --cwd`, `pnpm -C`, and `cargo --manifest-path` report `unresolvable`.
- Verdicts are relative to the *checker's* project root. Under parallel worktree execution the executor's root differs, so a bare ancestor climb (`cd ../..`) and an absolute target outside that root (#4767) are both reported `outside_root` as a warning rather than asserted about — an absolute target is pinned to one checkout, so its existence proves nothing. An absolute path *inside* the checker's root still passes the probe and still misfires under isolation; the planner's root-relative authoring rule and the executor's pre-`<automated>` containment guard cover that case.
- `script_missing` is advisory only — this phase may be adding the script — so a genuinely mistyped npm script still reaches the executor.

See [Resolve verify-command path findings](how-to/resolve-verify-command-path-findings.md) and [`gsd-tools check verify-command-paths`](COMMANDS.md#gsd-tools-check-verify-command-paths).
