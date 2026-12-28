# ADR-6216: Executor worktree guards and the plan commit ledger as single commands [Proposed]

- **Status:** Proposed. Implemented in `src/executor-guard.cts` and `src/executor-automated.cts`, and routed as `query executor.guard`, `query executor.automated` and `query executor.ledger`; the maintainer's approval of #6216 made the ledger's storage location a condition, recorded here.
- **Date:** 2026-11-24
- **Issue:** [#6216](https://github.com/open-gsd/gsd-core/issues/6216). Approved as a feature with three conditions: the guards stay verify-only and fail closed (#48); the ledger's storage outside the shared `.git/worktrees/` path is specified in an ADR; the reporter supplies the refused commands.
- **Relationship to prior work:** [ADR-4908](4908-project-context.md) gives every router the resolved `ProjectContext`; these verbs take its `projectRoot` for configuration and read the worktree from the directory the command ran in. [ADR-4630](4630-dispatch-identity-and-isolation-decision-seam.md) moved the dispatch-side isolation decision into `query dispatch-isolation`; this ADR does the same for the executor side and changes neither.
- **Scope:** the executor's spawn-time `worktree_branch_check`, its pre-commit checks (steps 0a, 0b and 0), its plan commit ledger (the executor's step 0c and the SUMMARY's `commits:` measurement), `<worktree_metadata_capture>` in `agents/gsd-executor.md`, and the `<automated>` command guard (step 0c of `gsd-core/references/worktree-path-safety.md`, #4767). The last two were added at the maintainer's request in review of #6656. Multi-repo `commit-to-subrepo` hashes are unchanged.

## Context

Under Claude Code's worktree isolation, the permission layer refuses some Bash commands that name `git` as too complex to verify. The reporter's transcripts on #6216 show it refusing the `worktree_branch_check` block, the step 0c ledger write, and a verify loop over `git diff`. The Write tool also refuses the ledger file, because `.git/worktrees/<name>/` is outside the worktree. Which shapes are refused has changed between releases.

When those blocks are refused, an executor splits them up by hand or skips them. A guard that runs only when its exact shell text runs is then no guard, and a skipped ledger turns the SUMMARY's measured `commits:` back into a narrated one (#3968).

## Decision

### 1. Each guard is one command that verifies and fails closed

`gsd_run query executor.guard [--expected-base <sha>] [--expected-base-alternate <sha>] [--toplevel <path>] [--path <path>] [--sequential]` runs, in one process, the checks the shell blocks ran:

| Check | Fails when | Replaces |
|---|---|---|
| `head-attached` | HEAD is detached or does not resolve | `worktree_branch_check`, step 0 |
| `not-protected` | with `--expected-base`: the branch is `main`, `master`, `develop`, `trunk` or `release/*`, as in the spawn-time block. Otherwise: the branch is protected, or is the default branch and `git.allow_default_branch_commits` is not enabled, or the base branch cannot be verified (`resolveProtectedBranchStatus`, the `git.base-branch --is-protected` rule) | `worktree_branch_check`, step 0 |
| `agent-namespace` | the branch is outside `agent-*` / `worktree-agent-*` / `worktree-wf_*`; checked whenever `--expected-base` is given, and otherwise unless `--sequential` in a worktree whose `.git` is a file or whose git dir is not the common dir (a linked worktree, a submodule, a separate git dir; `.git` is followed when it is a link), or whose layout cannot be read | `worktree_branch_check`, step 0 |
| `base` | HEAD is neither `--expected-base` nor a non-empty `--expected-base-alternate`, or `--expected-base-alternate` is given without `--expected-base` | `worktree_branch_check` |
| `toplevel` | the worktree root of the current directory is not `--toplevel`, both resolved | step 0a |
| `path` | `--path` (absolute, or relative to the current directory), resolved one segment at a time with each link followed, lands outside the worktree root; or it cannot be resolved (a link that does not resolve, a segment, `.` or trailing separator below a file, `..` below a missing segment). On POSIX only `/` separates segments | step 0b |

Given `--path` with none of `--toplevel`, `--expected-base` and `--expected-base-alternate`, the verb runs the `path` check alone, as the step 0b block did: `head-attached`, `not-protected` and `agent-namespace` are run by the spawn-time and pre-commit calls. `--sequential` on such a call changes nothing, so it is refused as a usage error, and `--expected-base-alternate` (empty or not) makes the call a branch-checking one.

Without `--expected-base`, `not-protected` reads the branch settings of the workstream that `--ws` names, as `git.base-branch --is-protected` does, so the step texts pass it (`${GSD_WS:+--ws=${GSD_WS##* }}`, #6053). `executor.automated` and `executor.ledger` give the same answer with and without one.

The verb reads the worktree of the directory it runs in, its HEAD and branch, and writes nothing. It prints its checks as JSON, prints a `FATAL:` line on stderr for each failed check, and exits 42, the `worktree_branch_check` contract's code; when the seam stops the guard's read of the worktree root, its git layout, the branch or HEAD (its timeout or a signal), the failed checks that use that read name it. An argument the parser refuses exits with its usage code, so the step texts halt on any non-zero exit, with three exceptions: a pre-commit call whose only failed check is `toplevel` is re-run from the kept worktree root, a step 0b call means that path is not written to, and §3's fallback starts when `gsd_run` cannot run. Recovery stays with the orchestrator that owns the worktree (#48).

### 2. The ledger lives in the worktree's `.gsd/executor-ledger/` directory

`gsd_run query executor.ledger record --phase <phase> --plan <plan>` writes `<worktree root>/.gsd/executor-ledger/<phase>+<plan>.json`:

```json
{ "schema": 1, "phase": "02", "plan": "04", "plan_head_before": "<sha>", "branch": "agent-…", "recorded_at": "<ISO time>" }
```

- **Root.** The worktree root is the top level of the checkout the command runs in. It is not taken from the project root: a linked worktree whose `.planning/` is untracked has the main checkout as its project root, and the ledger must not land there.
- **Directory.** `.gsd/` and `.gsd/executor-ledger/` must be real directories at exactly those paths, not links. `executor-ledger/` carries its own `.gitignore` (`*`), and `record` refuses one with no `*` line or with a `!` line, so its files stay out of `git status` whatever `.gsd/.gitignore` says, and `.gsd/.gitignore` is never edited. The record itself must be a regular file.
- **Once.** The record is written whole to a temporary name and hard-linked into place, which fails when it already exists; the directory's `.gitignore`, when absent, is written the same way, so a killed process never leaves it empty. A later `record` for the same plan keeps the first base. The executor may run `record` before every commit. The temporary file is removed afterwards; a process killed before that removal leaves it in the directory, where no action reads it and git ignores it once `.gitignore` is in place. Where the filesystem refuses the hard link, `record` refuses with `ledger_io_failed` and the executor takes the base named in §3.
- **Names.** `--phase` and `--plan` must be plain ids (a letter or digit, then letters, digits, `.`, `_`, `-`; at most 64 characters, so the file name stays well inside a 255-byte limit). A record larger than 4096 bytes is refused unread, and `record` refuses with `ledger_io_failed` rather than write one. `+` joins them in the file name and is outside that alphabet, so two pairs never share a record, and the record's own `phase` and `plan` must match. Its `branch` must be a string (empty when HEAD was detached) and its `recorded_at` a UTC time in the form `record` writes (`2026-12-18T09:13:31.000Z`).
- **Lifetime.** A record lasts from the plan's first `record` until the plan is closed: once the SUMMARY is committed, or its commit intentionally skipped, the executor (and `execute-plan.md`, where the main context writes the SUMMARY) runs `executor.ledger clear`. After a commit that failed, timed out or left the SUMMARY out (`skipped_files`) it does not. So a later run of the same phase and plan id, such as after `new-milestone --reset-phase-numbers`, records its own base, while a repeated `record` inside one run, or in a continuation of an interrupted one in the same worktree, keeps the first; a continuation in a new worktree finds no record and records the HEAD it starts from. A run that stops before `clear` leaves its record, and the next run of those ids in that worktree counts from that base, or `read` refuses it when HEAD no longer descends from it. A quick task's orchestrator commits the SUMMARY and does not run `clear`, so re-running that task's executor in the same worktree counts from the task's first base. In a linked worktree, whatever is left is removed with the worktree. `clear` leaves the directory and its `.gitignore`, so the two cleanup paths that compare a folder with its branch (`worktree cleanup-wave` on a half-removed worktree, and `worktree.reap-orphans`) do not count that file as work ([ADR-5812](5812-worktree-residue-removal-guards.md) decision 2). They still keep the folder when the file's content differs or the directory holds anything else but ledger records and the temporary file of one or of that `.gitignore`.
- **Workstreams.** The ids name no workstream, as in the `.git/` file this replaces (#3968): two workstreams that run the same ids at the same time in one checkout share one record, and the first to finish removes it.

`gsd_run query executor.ledger read --phase <phase> --plan <plan>` prints `plan_head_before`, `plan_head_after` and `commits` (`git rev-list --count <base>..HEAD`). It exits non-zero (1 under the default v1 exit contract) when the record is missing, unreadable or not this plan's, or its base is not a commit or not an ancestor of HEAD. Its refusals go through `error()` with a typed reason a `--json-errors` caller reads: `ledger_no_record`, `ledger_record_invalid`, `ledger_path_unsafe` (the directory checks above; `read` does not create the ledger, so it does not check the ignore file), `ledger_io_failed` (a read or write that failed, or a git read that gave no answer), `not_git_repo` outside a git worktree, and `usage` for an unknown action or a malformed id.

`gsd_run query executor.ledger clear --phase <phase> --plan <plan>` removes that plan's record and prints `cleared`, which is `false`, with exit 0, when there is none. It checks the directory as `read` does and refuses, removing nothing, with `ledger_record_invalid` when the file at that name is not this plan's record.

### 3. A named fallback when a verb cannot run

`gsd_run` cannot run in three cases: the shell reports command not found, the resolver prints `ERROR: gsd-tools.cjs not found`, or gsd-tools prints `Error: Unknown command: executor` (an older install without the verb). Any other non-zero exit is the guard's answer, handled as §1 says.

When `gsd_run` cannot run, the executor checks the root and the branch with single commands (`git rev-parse --show-toplevel`, `git symbolic-ref --quiet --short HEAD`, and for the base branch `git symbolic-ref --quiet --short refs/remotes/origin/HEAD` or `git remote show origin`), each in its own Bash call. It also halts when the project's config file (the main checkout's when a linked worktree has none), or a workstream's own copy, holds the branch's name in double quotes, or when it cannot search the file. A `Grep` that prints file names only answers that without showing the file, since it holds API keys (#7525). That covers `git.protected_branches` and `git.base_branch` where the file spells the name as git does: a name with spaces inside the quotes, or with a JSON escape, is found by the guard and not by this search. When gsd-tools runs and only knows no `executor` verb, `git.base-branch --is-protected` answers for those settings, as it does in the shell block the guard replaces, and the branch passes only on `false`. The search does not read `git.allow_default_branch_commits`, so the fallback also refuses a default branch the guard would allow, and a branch named like some other quoted value in the file. The root it compares against is the plan's first `git rev-parse --show-toplevel` output, from step 0 or step 0b, whichever runs first, kept as a literal. For step 0b it uses a relative path, and an absolute one only when it begins with that root followed by a path separator and has no `.` or `..` segment; otherwise it halts. When `executor.ledger record` fails, it takes the base from the `head` its first `executor.guard` run printed before the first commit (or a `git rev-parse HEAD` run then) and keeps it as a literal; the SUMMARY records that base as `plan_head_before:` and counts `commits:` from it. When `record` succeeded and `read` then fails, the executor surfaces the error and writes no count: a base the verb refused is not counted from by hand.

### 4. One git command per Bash call

The executor runs each git command it composes on its own, and the planner writes `<automated>` verify steps as single commands: one `git diff --quiet HEAD -- <paths…>` in place of a loop of `git diff --quiet -- <path>`. With `HEAD` it sees a staged change as well as an unstaged one; it does not see a change an earlier task already committed. This also stands in for the issue's `git diff --name-only <base>` wording.

### 5. The `<automated>` commands are checked by one command

`gsd_run query executor.automated --plan-file <PLAN.md>` replaces the shell block of step 0c in `worktree-path-safety.md`. It reads the plan, checks every `<automated>` command in it and runs none of them. The plan's path is the argument, not a command's text, so no planner-written shell is quoted into a Bash call.

A command is refused when it:

- moves to a directory outside the worktree: `cd`, `pushd`, `popd`, or the directory flag of `npm`, `npx`, `pnpm`, `yarn`, `make`, `git` or `env`, relative or absolute, each resolved from the directory the command has reached;
- names an absolute path that resolves inside the main checkout and outside the worktree;
- cannot be read as shell (an unclosed quote or group, a redirect with no target, or nesting past a fixed depth).

The payload of a shell interpreter or `eval`, a command substitution, and a heredoc or `echo` a shell reads are read the same way; the words given to `python3`, `node`, `perl` and `ruby` are searched for absolute paths. Paths are followed through links. The verb prints each command with its verdict as JSON and a `FATAL:` line for each refused one, and exits 42, also when the plan, the worktree or its git layout cannot be read, or the plan holds an `<automated>` tag it cannot read a command from. A refused command is a plan defect: the executor halts and reports it, and never rewrites the command (#3050).

The shell block matched the raw text with regular expressions. The verb reads the text as the shell splits it, so quoted prose is no longer taken for a command, and a `cd` after a control keyword or in a pipeline is followed as the shell would. What it does not see is listed in step 0c. When `gsd_run` cannot run, the executor runs only an `<automated>` command with no `..` path segment and no absolute path outside the worktree, `/dev/`, `/usr/` and `/tmp/`, and otherwise halts.

### 6. The worktree metadata comes from the guard's output

`<worktree_metadata_capture>` is no longer a shell block. The executor takes `worktree_path`, `branch` and `expected_base` from the `worktree_root`, `branch` and `head` its first `executor.guard` run prints, before the first commit. The guard also prints `isolated_layout`, `true` when `.git` is a file or the git dir is not the common dir; when it is `false` the fields stay empty, as they did when `.git` was not a file.

## Alternatives considered

- **Keep the ledger in `.git/worktrees/<name>/`, written by the verb.** A process can write there, but the maintainer asked for storage outside that shared path, and the Write tool fallback still cannot reach it.
- **A per-worktree git ref (`refs/worktree/…`).** Git stores those under `.git/worktrees/<name>/` too, and writing refs is the kind of primitive #48 keeps away from a sub-agent.
- **A store under the user's home, keyed by worktree path.** It outlives the worktree and needs its own cleanup, and a later worktree at the same path would read a stale base.

## Consequences

- The shell blocks in `agents/gsd-executor.md` and `gsd-core/references/worktree-branch-check.md`, and step 0c's in `gsd-core/references/worktree-path-safety.md`, become single `gsd_run` commands; those that pass the workstream stand behind the `: "${GSD_WS?}"` line shipped blocks start with (#6053). Step 0p (the supplied-root pin, #4254) is unchanged.
- `executor.ledger clear` removes one file, the named plan's record; the guards still write nothing.
- `.gsd/` in a worktree now holds an `executor-ledger/` directory beside any dispatch records.
