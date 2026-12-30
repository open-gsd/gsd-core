# ADR-7874: Workflow run context — one owner for the arguments, the state and the gates of a workflow run

- **Status:** Proposed
- **Date:** 2026-12-30
- **Issue:** [#7874](https://github.com/open-gsd/gsd-core/issues/7874), part 1 of epic [#7855](https://github.com/open-gsd/gsd-core/issues/7855)
- **Supersedes:** nothing.
- **Amends:** [ADR-4909](4909-shipped-surface-contract-seam.md) — the shell that ADR-4909 checks moves into verbs, and rule R4 then reads each block on its own
- **Constrained by:** [ADR-3473](3473-enforcement-by-construction.md) (one owner, failure is a value), [ADR-5057](5057-one-owner-per-workflow-verdict.md) (gate verdicts), [ADR-4908](4908-project-context.md) (roots), [ADR-7241](7241-phase-resolution-owner.md) (phase resolution)

A workflow starts a run with one verb. The verb reads the arguments, checks them, and writes a run record to disk. Each later step passes only the run id. Gates and scans are verbs that return a typed verdict. A shipped shell block calls one verb and reads its output.

## Context

A shipped workflow is a program whose variables live nowhere. Each shell block runs in its own shell, so the model copies each value from one block to the next. The interface of a step is therefore every variable name, quoting rule and exit code of every earlier block.

At `a6553810a5` the shipped texts hold 1,274 shell blocks. Of these, 862 blocks in 206 files have control flow, read arguments, or read a variable that the block does not set. The count comes from the fence reader of ADR-4909 and from ShellCheck rule SC2154. It is a count of blocks to change, not a count of defects.

The epic lists the defects that this shape makes: flags that are lost in zsh, values that are computed and not printed, gates that pass when `jq` is absent, and guards that Claude Code refuses to run.

[ADR-4909](4909-shipped-surface-contract-seam.md) checks this shell. Its epic named "moving logic out of markdown" as a non-goal. Epic #7855 is later and makes it the goal. The checks of ADR-4909 stay in force while the migration runs.

## Decision

### D1. One owner

`src/run-context.cts` owns the argument grammar of each workflow, the defaults, the conflicts between flags, the run record, the derived values and the resume command. No other module and no shipped text does any of these.

It uses the owners that exist:

| Question | Owner |
|---|---|
| Which roots apply? | `ProjectContext` (ADR-4908) |
| Which phase does this reference name? | `src/phase-locator.cts` (ADR-7241) |
| How does this runtime write a command? | `runtimeCommand` in `src/runtime-slash.cts` |
| What are the result and exit status of a gate? | `GateVerdict` and `src/cli-exit.cts` (ADR-5057) |
| How is a planning file locked and written? | `withPlanningLock`, `platformWriteSync` |

### D2. The verbs

| Verb | Effect |
|---|---|
| `run start <workflow> --stdin` | Reads the arguments from standard input, checks them, writes the record, and prints the run id and the values. |
| `run get --run <id> [<key>]` | Prints one value, or all values. |
| `run set --run <id> --key <key> --value <value>` | Stores a value that a step decided. The grammar declares the key and its permitted values. |
| `run resume-command --run <id>` | Prints the command that continues this run, in the form of the runtime. |
| `run list` | Prints the open runs. |
| `run end --run <id>` | Ends the run and removes its files (D5). |

1. **Arguments are data.** A workflow passes them in a quoted heredoc, as `quick-batch parse-args --stdin` does today. The module splits them itself. No shell expands them.
2. **The grammar is a typed table with one entry for each workflow.** Each flag declares its type, its default, its conflicts, and `onResume: 'keep' | 'drop'`. The type makes `onResume` mandatory, so a new flag without it does not compile.
3. **A wrong argument stops the run before a record exists.** This applies to an unknown flag, a flag without a value, and a conflict. A workflow that takes free text declares it, and the text is kept as it is.
4. **A failure is a value with a reason.** The reasons are a closed list, for example `unknown_flag`, `run_not_found` and `phase_moved`.
5. **The id is explicit.** It is `<workflow>-<random>`. No runtime-independent session id exists that a shell block can read, so no verb guesses the current run.

### D3. The record

1. A record is one JSON file, `runs/<id>.json`, in the planning folder of the project, or of the workstream when the run has one. `run start` writes `runs/.gitignore` with the pattern `*`, so git ignores the folder in each layout, a symlinked planning store included.
2. The record holds a schema number, the workflow, the checked arguments, the workstream, and the values that steps stored. A reader refuses a schema that it does not know. A model can edit files in `.planning/`, so each read checks the values against the grammar again.
3. **The record stores inputs and decisions. It does not store derived values.** A path is computed when a step reads it, so a file that appears during the run is found (#7704). The record keeps the name of the phase folder. If the phase later resolves to a different folder, the read stops with `phase_moved`.
4. An update takes the planning lock and replaces the file in one step.
5. `run start` never creates `.planning/`, because that folder makes a directory a GSD project. A workflow that runs without a project gets its record in `~/.gsd/runs/`.
6. A phase folder name with a backtick, a quote, a line break or `$(` is refused with the name in the message (#7563).

### D4. How a step finds the record

The id is unique, so a lookup finds one record or none. The verb looks in this order:

1. the planning folder that `ProjectContext` gives, and its workstreams;
2. the planning folders of the other checkouts of the same repository;
3. `~/.gsd/runs/`.

Step 2 is necessary. An executor in a linked worktree with a committed `.planning/` resolves to its own copy, and git does not put an ignored record there. This is a named exception to the root rules of ADR-4908. It applies only to files in `runs/`.

### D5. The files beside the record

| File | Holds | Written by |
|---|---|---|
| `runs/<id>.wave-<n>.json` | The worktree manifest of one wave (#4853) | the orchestrator |
| `runs/<id>.plan-<plan>.json` | The ledger of one plan: the commit before it started and its start time (#6216, #5212) | the executor of that plan |

1. Each file has one writer, so parallel executors do not wait for each other.
2. The ledger moves out of `.git/worktrees/`. It is written once. A continuation reads it and does not reset it.
3. The guards of the executor only check, and they fail closed. They repair nothing.
4. If the ledger cannot be written, the verb gives the reason `ledger_unwritable`. The executor contract then takes the base commit from the dispatch prompt, and says so in the summary.
5. `worktree record-agent` and `worktree cleanup-wave` keep `--manifest <path>`. They also take `--run <id> --wave <n>`.
6. **Retention.** `run end` removes the record and its files. It refuses while a wave manifest names a worktree that still exists. An interrupted run keeps its files until it is resumed or ended. `run start` names the open runs of the same workflow and phase. The completion of a milestone removes the runs that own no worktree.

### D6. Gates and scans

A gate or a scan is a `check` verb. It returns a `GateVerdict` with an outcome from the closed list of ADR-5057. A gate that cannot read its evidence returns `unreadable` and does not pass. It does not need `jq`. The exit status follows the verdict through the existing module.

### D7. The launcher

1. `gsd_run` is one plain command in a shipped block. No block contains the resolver.
2. On Claude Code, the PATH hook supplies `gsd_run`. On a runtime without such a hook, the installer writes the full path of the launcher into the installed text.
3. The launcher checks the identity of the runtime, reports a verb that the installed version does not have, keeps the exit status, and runs a verb once.
4. **A second launcher, `gsd_exec`, runs commands of the caller.** `gsd_run run-with-timeout 5 -- <command>` runs any command today, so an allow rule for `gsd_run` would allow every command. `gsd_run` and `gsd-tools` refuse such a verb and name `gsd_exec`.
5. A verb belongs to `gsd_exec` when it runs a command that comes from its arguments, from standard input, or from a file that a model can edit without a prompt.
6. The installer adds `Bash(gsd_run *)` and `Bash(gsd-tools *)` for Claude Code. It adds no rule for `gsd_exec`.

Points 2 and 3 change two recorded decisions, with the approval of the maintainer on 2026-12-30: #5323 kept the old resolver on runtimes without `gsd_run`, and #5853 put the check for a missing verb into the pasted snippet.

### D8. The rule for a shipped block

A shipped shell block calls at most one GSD verb. The extractor of ADR-4909 gets rule R10 with these findings:

| Finding | Meaning |
|---|---|
| `argument_parse` | The block reads `$1`, `$@`, `$ARGUMENTS` or a similar value. |
| `unset_variable` | The block reads a variable that it does not set. |
| `computed_verdict` | The block has a test, a loop, `case`, `&&` or `\|\|`. |
| `second_verb` | The block calls more than one GSD verb. |

1. A plain command without `gsd_run`, for example `git status`, stays allowed.
2. There is no baseline and no allowlist. R10 lands after the last block has moved, because ADR-4909 fixes each finding in the change that adds the rule.
3. Each finding has a control fixture that makes the check fail.
4. With R10 in force, R4 reads each block on its own. The canonical `PHASE_ARG` forms, the launcher sync and the ShellCheck baseline are deleted. The forms for `$GSD_WS` go too, because the record holds the workstream.

## Migration order

| Step | Issue | Delivers |
|---|---|---|
| 1 | [#7874](https://github.com/open-gsd/gsd-core/issues/7874) | this ADR |
| 2 | [#7875](https://github.com/open-gsd/gsd-core/issues/7875) | the launcher (D7) |
| 3 | [#7876](https://github.com/open-gsd/gsd-core/issues/7876) | a failed call never reads as a setting |
| 4 | [#7877](https://github.com/open-gsd/gsd-core/issues/7877) | the owner and its verbs (D1 to D4), with the first six workflows |
| 5 | [#7879](https://github.com/open-gsd/gsd-core/issues/7879), then [#7880](https://github.com/open-gsd/gsd-core/issues/7880), then [#7881](https://github.com/open-gsd/gsd-core/issues/7881) | execute-phase, its wave manifest, its gates |
| 5 | [#7882](https://github.com/open-gsd/gsd-core/issues/7882) | the executor guards and the plan ledger |
| 5 | [#7878](https://github.com/open-gsd/gsd-core/issues/7878), [#7883](https://github.com/open-gsd/gsd-core/issues/7883), [#7885](https://github.com/open-gsd/gsd-core/issues/7885), [#7886](https://github.com/open-gsd/gsd-core/issues/7886), [#7887](https://github.com/open-gsd/gsd-core/issues/7887), [#7888](https://github.com/open-gsd/gsd-core/issues/7888), [#7889](https://github.com/open-gsd/gsd-core/issues/7889) | the other groups of workflows, agents and commands |
| 5 | [#7884](https://github.com/open-gsd/gsd-core/issues/7884), after #7879 | the planning workflows |
| 6 | [#7890](https://github.com/open-gsd/gsd-core/issues/7890) | the shared references; the last copies are deleted |
| 7 | [#7893](https://github.com/open-gsd/gsd-core/issues/7893) | ShellCheck on each block |
| 8 | [#7894](https://github.com/open-gsd/gsd-core/issues/7894) | R10 (D8), and the ratification of this ADR |

[#7891](https://github.com/open-gsd/gsd-core/issues/7891) and [#7892](https://github.com/open-gsd/gsd-core/issues/7892) need only this ADR. The parts of step 5 run side by side where the table gives no order.

1. A block that has not moved continues to work, because step 2 keeps the name `gsd_run`.
2. A part deletes the shell that it replaces in the same change.
3. A part gives each issue that it absorbs a regression test that fails before the change, or a written reason.

## Consequences

- A value has one source with unit tests. A model copies only a run id.
- A user can find and continue an interrupted run.
- An argument that was ignored before can now stop a command with a message.
- A project gets the folder `.planning/runs/`. It is local to the machine and never committed.
- A user who copied `gsd_run run-with-timeout` must use `gsd_exec`. The message says so.

## Known limits

- The model must still copy the run id. A wrong id stops the step with `run_not_found`.
- The Claude Code documentation does not say if an allow rule matches a command with a heredoc. #7877 measures it. If it does not match, `run start` causes one prompt for each run.
- It is not proven that a full launcher path works on each runtime and on Windows. #7875 proves it for each runtime before it deletes the resolver.
- R10 reads shell. It does not judge instructions in prose.

## Alternatives considered

1. **Correct each block where it fails.** The cause stays, and new blocks repeat it. This is what happened before the epic.
2. **A shared shell file that each block sources.** It has one owner, but it stays shell. Permission rules cannot match it, and zsh and bash still differ.
3. **Environment variables.** They do not survive between two shell calls.
4. **The record in the git folder.** It fails in a project without git, and the Write tool of Claude Code refuses that path in an isolated worktree.
5. **A committed record.** Each run adds files to commits, and the record names local paths.
6. **The ledger inside the record.** Parallel executors would then wait for one lock.
7. **R10 from the start, limited to files that have moved.** The limit is a second rule that must be removed later. The tests of each part protect its files until then.
