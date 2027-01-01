# ADR-7874: Workflow run context — one owner for the arguments, the state and the gates of a workflow run

- **Status:** Proposed
- **Date:** 2026-12-30
- **Issue:** [#7874](https://github.com/open-gsd/gsd-core/issues/7874), part 1 of epic [#7855](https://github.com/open-gsd/gsd-core/issues/7855)
- **Supersedes:** nothing.
- **Amends:** [ADR-4909](4909-shipped-surface-contract-seam.md) — the shell that ADR-4909 checks moves into verbs, and rule R4 then reads each block on its own; [ADR-4908](4908-project-context.md) — the PATH hook and the installer, and no longer the pasted snippet, decide which install runs (its section 5)
- **Constrained by:** [ADR-3473](3473-enforcement-by-construction.md) (one owner, failure is a value), [ADR-5057](5057-one-owner-per-workflow-verdict.md) (gate verdicts), [ADR-7241](7241-phase-resolution-owner.md) (phase resolution)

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
| How is a file locked and written? | the folder lock of `src/planning-workspace.cts`, `platformWriteSync` |

One store stays where it is: `src/quick-batch.cts` owns `BATCH.json` ([ADR-1239](1239-gsd-embeddable-orchestration-engine.md)), and the modes of a batch belong to the batch. The run record of quick-batch holds the batch id, not a copy of the modes.

### D2. The verbs

| Verb | Effect |
|---|---|
| `run start <workflow> -- <arguments>`, or `--stdin` | Reads the arguments, checks them, writes the record, and prints the run id and the values. |
| `run get --run <id> [<key>]` | Prints one value, or all values. |
| `run set --run <id> --key <key> --value <value>` | Stores a value that a step decided. The grammar declares the key and its permitted values. |
| `run resume-command --run <id>` | Prints the command that continues this run, in the form of the runtime. |
| `run list` | Prints the open runs. |
| `run end --run <id>` | Ends the run and removes its files (D5). |

1. **Arguments are data.** The module splits them itself, and no shell expands them. The characters of the text decide how a workflow passes it:
   - A text of only letters, digits, `.`, `_`, `-` and single spaces between words stands after `--`. `3 --wave 2` is an example. This is one plain command. The list is short on purpose: zsh changes a word that starts with `=`, and Git Bash on Windows changes a word with a path in it.
   - Each other text goes through a quoted heredoc. Its end line has a part that the model chooses new for each call and that does not occur in the text. A fixed end line, as `quick-batch parse-args --stdin` has today, lets a text that contains it run commands.
2. **The grammar is a typed table with one entry for each workflow.** Each flag declares its type, its default, its conflicts, and `onResume: 'keep' | 'drop'`. The type makes `onResume` mandatory, so a new flag without it does not compile.
3. **A wrong argument stops the run before a record exists.** This applies to an unknown flag, a flag without a value, and a conflict. A workflow that takes free text declares it, and the text is kept as it is.
4. **A failure is a value with a reason.** The reasons are a closed list, for example `unknown_flag`, `run_not_found` and `phase_moved`.
5. **The id is explicit.** It is `<workflow>-<random>`. No session id exists on every runtime that a shell block can read, so no verb guesses the current run.

**How a run continues.** `--run <id>` is an argument of every workflow. The command that `run resume-command` prints has the positional arguments, the flags with `onResume: 'keep'`, and `--run <id>`.

| `run start` gets | Result |
|---|---|
| `--run <id>`, and the record exists | The same run continues under the same id. Its wave manifests and ledgers stay valid. An argument that the command does not give keeps its stored value. |
| `--run <id>`, and the workflow, a positional argument, the free text or a kept flag is given and differs from the record | Refused with `resume_conflict`. Nothing changes. |
| `--run <id>`, and the record cannot be used (unknown schema, tracked by git, a link, a wrong value) | Refused with the reason. Nothing changes. |
| `--run <id>`, no record exists, and an open run of the same workflow and phase exists | Refused with `run_not_found`. The message names the open run. |
| `--run <id>`, and neither exists, for example on another machine | A new run starts from the arguments of the command. The output says that the old record was not found. |
| no `--run`, and an open run of the same workflow and phase exists | A new run starts. The output names the open run and its resume command. |

A flag with `onResume: 'drop'` applies to one start only. The stored value is removed first, so a new value in the command is accepted and is not a conflict.

**How other verbs use the id.** `--run <id>` is a global flag of the CLI, beside `--ws`. The dispatcher reads the workstream from the record, so a verb with `--run` acts on the workstream of the run. `--ws` with a different workstream is refused. R3b accepts `--run` as a forwarded workstream.

### D3. The record

1. A record is one JSON file, `runs/<id>.json`, in the planning folder of the project, or of the workstream when the run has one. `run start` writes `runs/.gitignore` with the pattern `*`, so git ignores the folder in each layout, a symlinked planning store included.
2. The record holds a schema number, the workflow, the checked arguments, the workstream, and the values that steps stored. A reader refuses a schema that it does not know.
3. **The record stores inputs and decisions. It does not store derived values.** A path is computed when a step reads it, so a file that appears during the run is found (#7704).
4. **Derived paths come from the `ProjectContext` of the process that reads.** The place of the record does not change them. An executor in a worktree with its own `.planning/` gets paths in that worktree.
5. The record keeps the name of the phase folder from the first time that the folder exists. If the phase later resolves to a different name, the read stops with `phase_moved`.
6. An update takes the lock of the folder that holds the record, not of the planning folder of the process. It then replaces the file in one step.
7. `run start` never creates `.planning/`, because that folder makes a directory a GSD project. A workflow that runs without a project gets its record in `~/.gsd/runs/`.
8. A phase folder name with a backtick, a quote, a line break or `$(` is refused with the name in the message (#7563).

   *Note:* #7976 puts this point in force without the record. The refused set also has the backslash, the NUL character and each `$`. The same rule applies to the base branch, the branch templates and `project_code`.

**Files in `runs/` are not trusted.** A model can edit `.planning/`, and a repository can bring files with it.

1. An id must match `<workflow>-<random>`, with a known workflow and a fixed set of characters, before it becomes part of a path.
2. A symbolic link is refused, for the folder and for each file. A file that git tracks is refused, because GSD never commits one. Git is asked in the real folder of the file, so a planning store in a repository of its own gives the right answer. `run list` and `run start` do not show its content.
3. Each read checks every value against the grammar again. The wave manifest and the ledger have a schema too.
4. A worktree path in a wave manifest must be a linked worktree of this repository, as git lists it, and its branch must be the branch of that worktree. If not, the cleanup leaves the entry alone and reports it.

### D4. How a step finds the record

The id is unique, so a lookup finds one record or none. The verb looks in this order:

1. the planning folder that `ProjectContext` gives, and its workstreams;
2. the planning folders of the other checkouts of the same repository;
3. `~/.gsd/runs/`.

Step 2 is necessary. An executor in a linked worktree with a committed `.planning/` resolves to its own copy, and git does not put an ignored record there. This is a named exception to the root rules of ADR-4908. It applies only to files in `runs/`.

In another worktree, a run is not found from here when its folder leads out of that worktree, or lies in a repository that is not a submodule of this one. The command in that worktree finds it.

### D5. The files beside the record

| File | Holds | Written by |
|---|---|---|
| `runs/<id>.wave-<n>.json` | The worktree manifest of one wave (#4853) | the orchestrator |
| `runs/<id>.plan-<plan>.<checkout>.json` | The ledger of one plan in one checkout: the commit before it started and its start time (#6216, #5212) | the executor of that plan |

1. Each file has one writer, so parallel executors do not wait for each other.
2. The ledger moves out of `.git/worktrees/`. `<checkout>` is a short hash of the worktree path. A continuation reads the ledger and does not reset it. If the continuation runs in a fresh worktree, the dispatch prompt says so, and the verb copies the ledger of the earlier checkout. A retry gets a new ledger, so the commits of other plans are not counted.
3. The guards of the executor only check, and they fail closed. They repair nothing.
4. If the ledger cannot be written, the verb gives the reason `ledger_unwritable`. The executor contract then takes the base commit from the dispatch prompt, and says so in the summary.
5. `worktree record-agent` and `worktree cleanup-wave` keep `--manifest <path>`. They also take `--run <id> --wave <n>`.
6. **Retention.** `run end` removes the record and its files. It refuses while a wave manifest names a worktree that still exists or a branch that is not merged. `run start` removes a run that did not change for 30 days, in the folder in which it writes, but keeps each run whose manifest names such a worktree or branch. No other event removes a run.

### D6. Gates and scans

A gate or a scan is a `check` verb. It returns a `GateVerdict` with an outcome from the closed list of ADR-5057. A gate that cannot read its evidence returns `unreadable` and does not pass. It does not need `jq`.

The exit status follows the verdict through `src/gate-exit.cts`. In the `check` family a blocking verdict is a delivered answer with exit status 0. The caller reads `.block`. A status that is not 0 means that the gate could not decide.

### D7. The launcher

1. `gsd_run` is one plain command in a shipped block. No block contains the resolver.
2. On Claude Code, the PATH hook supplies `gsd_run`. On a runtime without such a hook, the installer writes the full path of the launcher into the installed text.
3. **A launcher runs only the tools beside it**, as `gsd-core/bin/gsd_run` does today. It does not search from the current directory. If it did, the allow rule would run the tools of any repository that a session enters. The install is chosen once:
   - On Claude Code, at the start of the session. Each GSD PATH hook makes the same choice and writes the same line, so the order of the hooks has no effect and the session always has a `gsd_run`. The choice is the Claude Code install in the project folder of the session, then the one in the main checkout of that repository, then the one in the Claude Code configuration folder of the user, then the plugin. An install for another runtime and the source folder `gsd-core/bin` do not count.
   - On the other runtimes, by the installer, through the full path. The text and the tools then have the same version.
4. The launcher keeps the exit status and runs a verb once. It reports a verb that the installed version does not have.
5. **A second launcher, `gsd_exec`, runs commands of the caller.** `gsd_run run-with-timeout 5 -- <command>` runs any command today, so an allow rule for `gsd_run` would allow every command. `gsd_run` and `gsd-tools` refuse such a verb and name `gsd_exec`. `gsd_exec` has an entry file of its own. No flag and no environment variable makes `gsd_run` accept such a verb.
6. A verb belongs to `gsd_exec` when one of these is true:
   - It runs a command that comes from its arguments, from standard input, or from a file that a model can edit without a prompt.
   - It installs, updates or gives trust to executable code. Today these are `capability install` and `capability update`. There the flag `--yes` is the consent, and a model can write the flag. The other `capability` verbs stay with `gsd_run`: they read, remove, or act on code that the user has accepted.
   - It runs a program that it finds in the project. Today this is `review structural-findings` (#7878). It runs the `fallow` program of `node_modules/.bin` or of `PATH`, and a model can write that file without a prompt.
7. Each verb declares its launcher in the CLI surface registry. The type makes the field mandatory, so a new verb without it does not compile.
8. The installer adds `Bash(gsd_run *)` and `Bash(gsd-tools *)` for Claude Code. It adds no rule for `gsd_exec`.

Points 2 and 4 change two recorded decisions, with the approval of the maintainer on 2026-12-30:

- #5323 kept the old resolver on runtimes without `gsd_run`. The full path makes the resolver unnecessary there.
- #5853 put the check for a missing verb into the pasted snippet, with a message that survives `2>/dev/null`. The snippet is gone. A shipped block no longer discards the error output of a GSD call (R10, `discarded_error`), so the message of an old install is visible too.

### D8. The rule for a shipped block

A shipped shell block calls at most one GSD verb. The extractor of ADR-4909 gets rule R10 with these findings:

| Finding | Meaning |
|---|---|
| `argument_parse` | The shell reads `$1`, `$@`, `$ARGUMENTS` or a similar value. |
| `computed_verdict` | The block has a test, a loop, `case`, `&&` or `\|\|`. |
| `second_verb` | The block calls more than one GSD verb. |
| `discarded_error` | The block discards the error output or the exit status of a GSD call. |

1. **R4 owns the variable.** With R10 in force, R4 reads each block on its own, so a variable that the block does not set is `unassigned_variable`. The declared ambient set, for example `HOME`, stays. R10 has no second check for this.
2. The arguments of `run start` stand as the placeholder `{arguments}`, after `--` or in the body of the heredoc. The model writes the text of the `<arguments>` block there. The body of a quoted heredoc is data and not shell.
3. A plain command without `gsd_run`, for example `git status`, stays allowed.
4. There is no baseline and no allowlist. R10 lands after the last block has moved, because ADR-4909 fixes each finding in the change that adds the rule.
5. Each finding has a control fixture that makes the check fail.
6. The canonical `PHASE_ARG` forms, the launcher sync, the ShellCheck baseline and the `$GSD_WS` forms are deleted with R10. By then each call that needs a workstream passes `--run`.

## Migration order

| Step | Issue | Delivers |
|---|---|---|
| 1 | [#7874](https://github.com/open-gsd/gsd-core/issues/7874) | this ADR |
| 2 | [#7875](https://github.com/open-gsd/gsd-core/issues/7875) | the launcher (D7) |
| 3 | [#7876](https://github.com/open-gsd/gsd-core/issues/7876) | a failed call never reads as a setting |
| 4 | [#7877](https://github.com/open-gsd/gsd-core/issues/7877) | the owner and its verbs (D1 to D4), with the first six workflows |
| 5 | [#7879](https://github.com/open-gsd/gsd-core/issues/7879), then [#7880](https://github.com/open-gsd/gsd-core/issues/7880), then [#7881](https://github.com/open-gsd/gsd-core/issues/7881) | execute-phase, its wave manifest, its gates |
| 5 | [#7882](https://github.com/open-gsd/gsd-core/issues/7882), after #7879 | the executor guards and the plan ledger; the executor gets the run id from execute-phase |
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
- A continued run keeps its id, its manifests and its ledgers.
- An argument that was ignored before can now stop a command with a message.
- A project gets the folder `.planning/runs/`. It is local to the machine and never committed.
- A user who copied `gsd_run run-with-timeout` must use `gsd_exec`. The message says so. The same applies to `capability install` and `capability update`. The documentation changes with #7875.

## Known limits

- The model must still copy the run id. A wrong id stops the step with `run_not_found`.
- Measured for #7877 with Claude Code 2.1.358: the rule `Bash(gsd_run *)` also covers a command with a quoted heredoc. A second command after that command is still refused. `run start` causes no prompt.
- Claude Code refused some heredocs in isolated worktrees (#6216). Such a session can start a run only with a text that needs no heredoc. For each other text, the message of Claude Code stops the step.
- On Claude Code the plugin and an install in the project can both be present. The text of one can then call the tools of the other. The launcher reports a verb that its version does not have.
- An install in the project folder of the session runs without a prompt. Claude Code asks the user to trust that folder before it uses the folder's settings and hooks. The allow rule relies on that same decision.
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

## Amendment (2026-12-29): the choice of the install on Claude Code (D7 point 3)

The order is: the `.claude` folder of the project folder, then of the folder with the nearest `.git` above it, then of the main checkout; then the configuration folder of the user; then the plugin.

An install in the first three places counts only when the current user owns that folder and its `.claude/gsd-core/bin/gsd_run`. Another user of the computer can write a folder above the session. Windows has no user IDs, and no owner check.

On macOS and Linux, a folder with `:` in its path cannot stand in `PATH`. The PATH hook then uses the next install.

## Amendment (2026-12-29): where `gsd_run` writes, and one allow rule (D7 points 6 and 8)

The maintainer took two decisions on 2026-12-29.

**Point 6.** `gsd_run` and `gsd-tools` write only to the places that GSD needs: the planning folder of the project, the temporary folders, the project instruction file, each `.md` file in the project for `generate-claude-md` and `generate-claude-profile`, `.claude/worktrees` of the project, and the configuration folders that the installer computes. A place that the caller names is never a `.git` folder, a settings file of the runtime, or a `hooks`, `agents`, `commands` or `skills` folder of the runtime. A verb that writes a git hook or a settings file by design (`commit-docs-guard enable` and `disable`, `worktree set-baseref`) is refused. The refusal names `gsd_exec`, which accepts the same verb with each path. Point 5 stays: `gsd_exec` has no allow rule. The CLI surface registry declares each place, and one module (`src/write-target.cts`) makes the decision. Each git child of a `gsd_run` process runs with `safe.bareRepository=explicit` and `core.fsmonitor=false`. Git before 2.38 reads only the second one, so the hooks of a folder that looks like a bare repository can still run there.

**Point 8.** The installer adds `Bash(gsd_run *)` only. It adds no rule for `gsd-tools`, because no install puts a program with that name on `PATH`, and the rule would allow a different program.

Consequence: a user who gave a free path to `gsd_run`, for example to `write-profile --output`, must use `gsd_exec`.

Known limit: the write limit checks the places that a call names. It is not a sandbox for the programs that `gsd_run` starts: `git` with the hooks of the repository, the reviewer tools of the review lanes, `graphify`, `python3`, the resolver program of an installed capability, and `grep` and `git` for `--replay`.

## Amendment (2026-12-30): narrower places for `gsd_run` (D7 point 6)

A third review found places that the rule of 2026-12-29 left open. These limits apply to `gsd_run` only.

- A `.md` file is permitted only in a project with a `.planning` folder. A global runtime configuration folder is no such project. Inside a runtime configuration folder, only the instruction file is permitted.
- A configuration folder of a project must stay in the project. A link below a configuration folder must not lead out of it.
- A temporary folder does not cover the files of a home folder below it.
- A `.planning` link that git tracks is refused.
- `capability remove` deletes only below the folder of the capability. A removal that changes a settings file needs `gsd_exec`.

## Amendment (2026-12-30): the fourth review (D7 point 6)

The fourth review added these limits.

- A link below a configuration folder must not lead to a protected place or stand for a different file.
- A `.planning` link is also refused when git gives no answer and a `.git` entry is at or above the project. The name counts in each letter case.
- A home folder that is a temporary folder keeps only its runtime configuration folders out.

These two limits apply to both launchers.

- `capability remove` refuses a removal through a linked `.gsd`, `capabilities`, capability or data folder.
- The recovery step of `capability` commands does nothing when `.gsd`, `capabilities` or `.staging` is a link.

## Amendment (2026-12-30): the fifth review (D7 point 6)

The fifth review changed these limits.

- The link checks of the capability store apply to a project only. In the global scope, a link of the user works as before.
- In a project, `capability install`, `update` and `remove` refuse a link in the capability store. A removal also checks the folders of each recorded path.
- In a project, the recovery step applies the hooks and MCP servers of a bundle only with the consent of this machine.
- The recovery step under `gsd_run` changes no settings file of a runtime.
- A root in a configuration folder of its checkout is no project for free Markdown. A worktree below `.claude/worktrees` is an exception.

## Amendment (2026-12-30): the sixth review (D7 point 6)

The sixth review changed these limits.

- In a project, `capability update` asks for consent when this machine has no record of the installed bundle.
- Each `capability` operation reads all shared files that a ledger entry names, also those of an uncommitted operation.
- No operation writes a `.git` entry or a file below one. No operation replaces a shared file that holds no JSON object.
- `gsd_run` writes no shared file in a protected place.
- A root in a configuration folder is no project for free Markdown. Without a `.git` entry, the check reads the whole path.
- A `.claude/worktrees/<name>` part of a path does not count, at each depth.
- A removal in a project refuses a linked store, also for an unknown id.

## Amendment (2026-12-30): the seventh review (D7 point 6)

The seventh review changed these limits.

- `gsd_exec` runs each `gsd_run` verb, with any path.
- The settings files and MCP server files that `docs/explanation/security-model.md` lists are protected places. The `plugins` and `extensions` folders and each folder that the installer fills for a runtime are too.
- `uat complete-session` takes only a UAT file.
- Under `gsd_run`, `review-lane invoke` and `review-lane dispatch-step` need `--run-dir`.

## Amendment (2026-12-31): the run verbs as built (D2, D3, D7 point 6)

- The derived value `phase_file_prefix` is the phase part of a file name of the phase. It is the `padded_phase` of `init`. `phase_padded` names the phase in ROADMAP.md, and the two differ for a custom id.
- The module builds the path of `~/.gsd/runs/` itself. A caller does not name it, so the write places of D7 point 6 do not apply to it.
- `review-lane dispatch-step --run` needs no `--run-dir`, because the verb makes its own folder in the temporary folder. The verb checks that folder before it makes it, and `gsd_run` checks a `--run-dir` that the call names, as before.
- With `--run`, the dispatcher replaces `@run:<key>` in each argument with the value of the run. It does this one time, and an argument stays one argument. An unknown key stops the call. Without `--run`, nothing is replaced.
