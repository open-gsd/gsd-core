# How to handle quick and fast tasks

Not every piece of work fits inside a phase. GSD provides two lightweight commands for work that does not need the full discuss → plan → execute → verify loop.

For context on when the full phase pipeline is worth its overhead, see [Context engineering](../explanation/context-engineering.md).

---

## Deciding which command to use

| Situation | Command |
|-----------|---------|
| Fixing a bug, adding a small feature, or any task you cannot summarise as a single trivial edit | `/gsd-quick` |
| Fixing a typo, updating a config value, adding a `.gitignore` entry, or any change that touches ≤ 3 files and takes under a minute | `/gsd-fast` |
| The task has unknowns, needs research, or will touch more than a handful of files | `/gsd-quick` with `--research` |

**The rule of thumb:** if you hesitate for even a moment about whether the task is trivial, use `/gsd-quick`. `/gsd-fast` redirects you to `/gsd-quick` automatically if the scope looks non-trivial.

---

## `/gsd-quick` — ad-hoc tasks with GSD guarantees

`/gsd-quick` runs a planner and executor with the same atomic-commit and STATE.md tracking guarantees as a full phase, but without the phase overhead (no ROADMAP entry, no discuss-phase, no wave coordination across multiple plans).

### Basic use

```bash
/gsd-quick
```

GSD prompts you for a task description, then plans and executes it. Artifacts land in `.planning/quick/`.

You can also pass the description directly:

```bash
/gsd-quick "Fix the login button not responding on mobile Safari"
```

### Flags

Add flags to bring in more of the quality pipeline when the task warrants it.

| Flag | What it adds |
|------|-------------|
| `--discuss` | A lightweight pre-planning discussion that surfaces grey areas and captures your decisions in a `CONTEXT.md` before the planner runs |
| `--research` | A focused research agent investigates approaches, libraries, and pitfalls before planning |
| `--validate` | Plan-checking (up to 2 iterations) plus post-execution verification |
| `--full` | All of the above — equivalent to `--discuss --research --validate` |

Flags compose freely:

```bash
/gsd-quick --research --validate   # research + plan-checking + verification, no discuss
/gsd-quick --discuss               # just surface grey areas before planning
/gsd-quick --full                  # the complete quality pipeline
```

### When to add flags

- Add `--research` when you are unsure how to approach a task or which library to use.
- Add `--validate` when the task touches critical code paths and you want a verifier agent to confirm the must-haves were met.
- Add `--discuss` when the task has design choices you want to lock in before the planner runs — for example, when the right error-handling behaviour is not obvious.
- Use `--full` when a task is genuinely significant and you would normally plan it as a phase but it does not belong in the ROADMAP.

### Listing and resuming quick tasks

```bash
/gsd-quick list                    # show all quick tasks with status
/gsd-quick status my-task-slug     # show status of a specific task
/gsd-quick resume my-task-slug     # resume an interrupted task
```

`resume` continues the task you name, under its own quick id, directory and branch. It never starts a new id.
The slug must match a directory name exactly: `260101-abc-fix-login/` is found by `resume fix-login`, never by
`resume login`; `status` uses the same lookup. If one slug names more than one task directory, `resume` stops and
lists them instead of picking one; rename or archive all but one, then resume again. A task in an older
`YYYYMMDD-{slug}/` or three-digit `NNN-{slug}/` directory can still be resumed.

`resume` never re-plans or re-runs work over the task's files. A task with no summary executes its own
`{quick_id}-PLAN.md`. A plan task already committed on the branch is not redone. If that plan is missing, empty
or holds no task (an interrupted plan write), `resume` stops and says so. A task with a summary but no row
in `STATE.md` or `STATE-ARCHIVE.md` only gets its row, on the task's branch. A task with both is reported
complete, also after `state prune` moved its row to the archive. A task with no plan yet is not resumed. Start it
again.
`--discuss` and `--research` do nothing on resume, since their stages come before the plan; `--validate` and
`--full` verify and review the task the resumed run executes: `/gsd-quick resume my-task-slug --validate`.

### Capability hooks in quick tasks

Installed capabilities can run inside a quick task. A hook whose manifest lists `"quick"` in
`executionContexts` runs at the point it declares, whatever flags you passed. At `plan:pre`, steps and gates run
before the planner, and planner contributions go into its prompt. At `execute:post`, steps and gates
run after every successful executor run, and after the merge-back when the task runs in a worktree. Hooks without the field
behave as before. When such a hook is scheduled, GSD writes `{quick_id}-TASK.json` in the task
directory so the hook can read the task description. A blocking gate that fails stops the task
before the next step and reports why. It does not offer `resume`, so fix the cause and start the
task again. `resume` itself runs no annotated hook. For a task with a `{quick_id}-TASK.json`, `status` and the
resumed run both say that its annotated hooks and gates are not evaluated again.

With or without hooks, the executor names every commit of a quick task
`<type>(quick-<quick_id>): <description>`, which is how a hook finds the task's commits.

---

## `/gsd-fast` — inline trivial edits

`/gsd-fast` does the work directly in the current context. There are no subagents, no `PLAN.md`, and no research. It is suitable only for changes you could make yourself in under a minute.

```bash
/gsd-fast "fix typo in README"
/gsd-fast "add .env to .gitignore"
```

If you omit the description, GSD prompts you for it.

`/gsd-fast` checks whether the task is actually trivial before proceeding. If it judges the scope too large it stops and redirects you:

```text
This looks like it needs planning. Use /gsd-quick instead:
  /gsd-quick "your task description"
```

After making the change, `/gsd-fast` commits atomically and, if a `Quick Tasks Completed` table exists in `.planning/STATE.md`, appends a row to it.

---

## What `/gsd-quick` does that `/gsd-fast` does not

| Capability | `/gsd-fast` | `/gsd-quick` |
|------------|------------|--------------|
| Subagent planner | No | Yes |
| Subagent executor | No | Yes |
| Research agent | No | Optional (`--research`) |
| Plan-checking | No | Optional (`--validate`) |
| Post-execution verification | No | Optional (`--validate`) |
| Discussion phase | No | Optional (`--discuss`) |
| Worktree isolation | No | Yes (default) |
| Atomic commits per task | Single commit | One per plan task |
| STATE.md tracking | Row appended if table exists | Always updated |
| `.planning/quick/` artifacts | No | Yes |

The key distinction is subagent isolation. `/gsd-quick` spawns a fresh planner and executor in separate context windows, which means the work is planned properly, commits are atomic per task, and the orchestrator can verify results. `/gsd-fast` uses only the current context window and is intentionally limited to changes trivial enough not to need any of that.

---

## Archiving quick tasks

The `quick/` folder of the active scope accumulates one directory per `/gsd-quick` task forever unless you archive it. That scope is `.planning/`, or `.planning/workstreams/<name>/` under a workstream; every `quick/` and `milestones/` path below is inside it. Archival is **opt-in** (#2142) — it deliberately does not mirror phase-directory archival, which is default-ON. Do nothing and `quick/` stays exactly as it is.

There are two paths in, depending on when you archive:

### Forward path — archive at milestone close-out

When you run `/gsd-complete-milestone` and `quick/` has at least one directory, you are asked:

```text
Archive completed quick tasks into this milestone too?
  Yes — archive quick tasks into v[X.Y]
  Skip
```

Choosing "Yes" folds `--archive-quick` into the same `gsd-tools milestone complete` call that archives `ROADMAP.md`/`REQUIREMENTS.md` and phase directories — one command, one `STATE.md` write. "Skip" (or an empty `quick/`) leaves everything untouched.

### Retroactive path — archive an already-completed milestone

`/gsd-complete-milestone` only runs once per milestone, so if quick tasks piled up after you already closed one out, use `/gsd-cleanup` instead. When it finds `quick/` non-empty, it offers to sweep it into the most recent completed milestone that doesn't yet have a `-quick` archive:

```text
Archive ALL {N} quick-task directories into v{X.Y} — {Milestone Name}?
This buckets every remaining quick task into this ONE milestone;
there is no way to split them per-milestone.
  Yes — archive quick tasks into v{X.Y}
  Skip
```

Under the hood this calls the narrower `gsd-tools milestone archive-quick <version>` command — the same move/index/reset logic as `--archive-quick`, but without touching `ROADMAP.md`, `REQUIREMENTS.md`, `MILESTONES.md`, or milestone-completion guards, so it is safe to run against a milestone that's already closed.

### What both paths do

1. Move every directory under `quick/` into `milestones/<version>-quick/`.
2. (Re)write that archive directory's `README.md` — a plain list, one entry per archived task directory, linking to its `<dir>-SUMMARY.md` (or legacy bare `SUMMARY.md`) when one exists, listed unlinked when it doesn't. The index is built by scanning the archive directory itself, never from `STATE.md`'s table — the table is known to drift from disk, so the filesystem is the only source of truth here.
3. Clear the data rows of `STATE.md`'s `### Quick Tasks Completed` table, preserving its header row and whichever column variant (with or without a Status column) was detected.

Step 3 deletes every row down to the first blank line or other text that splits the table. That includes rows `/gsd-fast` logged without a task directory, whose text is archived nowhere. To keep them, run `gsd-tools state prune --keep-recent-quick 0` first: it moves every row, unchanged, into `STATE-ARCHIVE.md` beside `STATE.md`. It refuses a table that a blank line or other text splits, so remove the gap first. It also refuses when a table with a known Quick Tasks header stands above the first readable one and cannot be read. A ragged row is one cause. Repair that table first. Step 3 refuses the same layout and keeps every row.

**Bucket-all, not per-milestone.** Quick tasks carry no on-disk record of which milestone they belong to, so every remaining `quick/*` directory lands in the ONE milestone you're archiving into — including tasks that predate an earlier, unarchived milestone. There's no way to split them after the fact; this is a known limit, not a bug.

### Keeping only the newest rows in `STATE.md`

The `### Quick Tasks Completed` table grows by one row per task, and agents read all of `STATE.md`. To cap it without losing history, keep the newest N rows and move the older ones into `STATE-ARCHIVE.md`:

```bash
gsd-tools state prune --keep-recent-quick 20 --dry-run   # what would move
gsd-tools state prune --keep-recent-quick 20
```

The rows move verbatim, under a copy of the table header. Nothing about the task directories changes: `/gsd-quick resume <slug>` still finds a moved row and reports the task as complete. It is opt-in and never runs on its own, and it refuses while a `/gsd-quick-batch` run still has a pending item. See [`state prune`](../CLI-TOOLS.md#state-prune) for the options, the archive format and retries.

### Telling "nothing to archive" from "refused to touch it"

Four cases look similar from the outside but mean different things:

| What you see | Meaning |
|---|---|
| No archive prompt at all | `quick/` is absent or holds no directory — nothing to archive, nothing reported |
| Archive prompt appears, directories move, but `STATE.md` doesn't change | Your `STATE.md` has no `### Quick Tasks Completed` section yet — normal, since `/gsd-quick` creates that section lazily on first completion, not the project template. This is a silent no-op, not a failure |
| Directories move, but you see a `warnings` entry naming `quick_tasks_table` | The reset is **refused** and every row stays. Your `### Quick Tasks Completed` table has a column set that matches neither registered variant, or it cannot be read. The same holds when a table with a known header above the first readable one cannot be read. The `reason` of the entry says which. After the repair, `gsd-tools state prune --keep-recent-quick 0` moves the rows of the first readable table to `STATE-ARCHIVE.md`. It refuses while a `/gsd-quick-batch` run has a pending item |
| Fewer directories moved than existed in `quick/` | A rename failed partway through. The result's `archived` count reflects exactly what succeeded — never a false full count — and the directories that didn't move are still in `quick/` for a retry |

---

## Related

- [Batch quick tasks](batch-quick-tasks.md) — run several `/gsd-quick`-shaped tasks together with `/gsd-quick-batch`
- [The phase loop](../explanation/the-phase-loop.md)
- [Context engineering](../explanation/context-engineering.md)
- [Commands](../COMMANDS.md)
- [Docs index](../README.md)
