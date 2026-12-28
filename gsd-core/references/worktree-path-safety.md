# Worktree Path Safety

Guards for executor agents running inside Claude Code worktrees. The
supplied-root pin (step 0p) runs in EVERY mode; the remaining checks run before
any staging, Edit, or Write operation in worktree mode.

---

## Supplied-root pin — step 0p (#4254, EVERY mode)

Sequential-mode dispatch (no `isolation="worktree"`) gives the executor no
spawn-time cwd guarantee, and the worktree-only guards below do not apply — so
a sequential executor whose process cwd resolved to a different checkout of
the same repo would self-derive that checkout as its root and commit there,
silently. Step 0p closes that hole by comparing the executor's actual root
against a root the ORCHESTRATOR already validated — never against anything the
executor derives itself.

**Runtime contract (executor):** if your prompt contains a `<project_root_pin>`
block, run its guard script verbatim before your first Edit/Write and again
before every commit, in the same cwd as that write or commit. On FATAL, halt
and report — recovery (moving commits between checkouts) is an
orchestrator/human decision, never agent self-repair. If your prompt contains
NO `<project_root_pin>` block (worktree/isolated dispatch, or a legacy
orchestrator), emit one warning line and continue with steps 0a/0b below — do
not fail closed on dispatches that never carried a pin. **Never bind
`{PINNED_ROOT}` yourself**: if this template reaches you unbound it is
reference prose, not your pin — only the orchestrator's build-time
substitution produces a valid guard.

**Composition contract (orchestrator — build time, NOT a sub-agent runtime
step):** copy the guard below into the dispatched prompt inside a
`<project_root_pin>` block, substituting `{PINNED_ROOT}` with the literal value
of `$ORCHESTRATOR_WT` captured at execute_waves entry, shell-single-quoted:
wrap the path in `'…'` and escape any embedded `'` as `'\''`. The template has
no quotes of its own, so the substituted value must carry them (`/tmp/my repo`
goes in as `'/tmp/my repo'`); never insert the raw path. A path that
cannot be quoted this way must halt the phase (surface a blocker) rather than
ship a pin that could mis-parse. The comparison is git-vs-git on BOTH sides —
`git -C` resolves the pinned path to its repo's canonical toplevel in git's
own path representation, so symlink aliases, trailing slashes, `/var` vs
`/private/var` spellings, and Windows drive-letter forms — forward- or
backslash-separated, `RUNNER~1`-style short names included — compare equal by
construction (shell `pwd -P` normalization does NOT match git's emission on
Windows — do not re-introduce it).

Two portability rules baked into the guard below, learned from the #4254 CI
Windows legs: (1) a backslash comparator must be GENERATED at runtime
(`printf '\134'`), because a backslash written twice in the script text does
not survive the Windows command-line round-trip into bash — the doubled form
arrives halved, which silently rewrites any escape pattern that relies on it;
(2) every FATAL names its `Guard stage` and, where a git capture failed,
git's own stderr in a `Diagnostic` line, so a platform failure self-describes
instead of surfacing as a bare `Actual root: <none>`.

```bash
# gsd:guard=supplied-root-pin (#4254) — run before the first Edit/Write and before every commit.
PINNED_ROOT={PINNED_ROOT}  # orchestrator build-time substitution — the only valid source of this value
PIN_STAGE=''
PIN_DIAG=''
gsd_pin_fail() {
  echo "FATAL: executor root does not match the orchestrator-supplied PROJECT_ROOT pin (#4254)." >&2
  echo "  Pinned root: ${PINNED_ROOT:-<empty or unexpanded>}" >&2
  echo "  Actual root: ${ACTUAL_ROOT:-<none>}" >&2
  echo "  Guard stage: ${PIN_STAGE:-<unset>}" >&2
  if [ -n "$PIN_DIAG" ]; then echo "  Diagnostic: $PIN_DIAG" >&2; fi
  echo "  No writes or commits are permitted from this checkout. HALT and report; recovery is an" >&2
  echo "  orchestrator/human decision. Only the IMMEDIATE submodule of the pinned checkout is a" >&2
  echo "  legitimate other cwd — nested submodules must surface as a blocker, not self-route." >&2
  exit 1
}
# Backslash comparator, generated at runtime: a backslash written twice in this
# script does not survive the Windows spawn path into bash (the command-line
# round-trip halves the doubled form), which rejected every C:\ pin at the form
# gate on the #4254 CI Windows legs. printf's octal escape is a lone backslash,
# which does survive; the quoted expansion below is literal in a case pattern.
BS=$(printf '\134')
# Fail closed if the comparator could not be generated: an empty BS would widen
# the drive-form arm below to drive-RELATIVE pins (C:foo) — the one fail-open
# seam in this construction, closed loudly rather than trusted to the shell.
if [ -z "$BS" ]; then
  PIN_STAGE=form-gate
  PIN_DIAG='backslash comparator generation failed (printf octal escape returned empty)'
  gsd_pin_fail
fi
# The unbound sentinel is split into quoted pieces so a replace-all of the placeholder cannot rewrite it.
case "$PINNED_ROOT" in
  ''|'{'PINNED_ROOT'}') PIN_STAGE=pin-unbound; gsd_pin_fail ;;  # empty or unexpanded pin — fail closed, never warn-and-proceed
  /*) ;;                                                     # absolute POSIX form
  [A-Za-z]:/*|[A-Za-z]:"$BS"*) ;;                            # Windows drive form, forward- or backslash-separated
  *) PIN_STAGE=form-gate; gsd_pin_fail ;;                    # relative pin — never trustworthy across cwds
esac
ACTUAL_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -z "$ACTUAL_ROOT" ]; then
  PIN_STAGE=actual-capture
  PIN_DIAG="git rev-parse --show-toplevel from the cwd failed: $(git rev-parse --show-toplevel 2>&1 1>/dev/null)"
  gsd_pin_fail
fi
PINNED_TL=$(git -C "$PINNED_ROOT" rev-parse --show-toplevel 2>/dev/null)
if [ -z "$PINNED_TL" ]; then
  PIN_STAGE=pinned-capture
  PIN_DIAG="git -C <pinned root> rev-parse --show-toplevel failed: $(git -C "$PINNED_ROOT" rev-parse --show-toplevel 2>&1 1>/dev/null)"
  gsd_pin_fail
fi
if [ "$ACTUAL_ROOT" != "$PINNED_TL" ]; then
  # Registered-submodule allowance: sub_repos plans legitimately commit inside an
  # immediate submodule of the pinned checkout. The superproject working tree is
  # git-emitted in the same representation as PINNED_TL, so the equality is
  # representation-safe on every platform.
  SUPER_TL=$(git rev-parse --show-superproject-working-tree 2>/dev/null)
  if [ "$SUPER_TL" != "$PINNED_TL" ]; then
    PIN_STAGE=root-mismatch
    PIN_DIAG="actual=${ACTUAL_ROOT} pinned=${PINNED_TL} superproject=${SUPER_TL:-<none>}"
    gsd_pin_fail
  fi
fi
```

---

## Worktree branch check (run once at spawn-time)

The spawn-time HEAD/base guard now lives in the canonical fragment
`gsd-core/references/worktree-branch-check.md`, which the orchestrator embeds directly
into your prompt at dispatch. Run that block FIRST, before any reset/checkout or staging.
If your prompt contains a `<worktree_branch_check>` embed instruction rather than the block itself, complete that read-and-embed step before any reset/checkout or staging.

---

## cwd-drift check — step 0a (#3097, #6216)

A prior Bash call may have `cd`'d out of the worktree into the main repo. Keep the
`worktree_root` that the executor's first `executor.guard` run printed as a literal
path, and pass it on every later step 0 run, before every commit (when `gsd_run` cannot
run, the plan's first `git rev-parse --show-toplevel` output, here or in step 0b, is kept
as the root, and each later output is compared with it). Single-quote the path, here and in the
steps below; stop if it holds a single quote. The guard reads the branch settings of the workstream.
Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
gsd_run query executor.guard --toplevel '<worktree_root from its first run>' ${GSD_WS:+--ws=${GSD_WS##* }}
```

When its only `FATAL:` line is `toplevel`, `cd` back to the kept worktree root and run
it again. On any other non-zero exit, HALT and do not commit (unless `gsd_run` cannot run).

"Cannot run", here and in step 0b, means one of three things: the shell reports command not
found, the resolver prints `ERROR: gsd-tools.cjs not found`, or gsd-tools prints
`Error: Unknown command: executor`. Any other non-zero exit is the guard's answer, handled as
that step says.

This is step 0's pre-commit command, so its branch checks run too: add `--sequential`
only when the executor's prompt has a `<sequential_execution>` block (#4799). Without it
the guard requires the agent branch namespace in a linked worktree.

---

## Absolute-path guard — step 0b (#3099)

Edit/Write calls using absolute paths constructed from the **orchestrator's** `pwd`
(main repo root) will resolve to the main repo, not the worktree. Writes land in
the wrong directory; `git commit` from the worktree sees a clean tree and the work
is silently lost.

Before any Edit or Write using an absolute path:

```bash
: "${GSD_WS?}"
gsd_run query executor.guard --path '<absolute path>' ${GSD_WS:+--ws=${GSD_WS##* }}
```

It exits 42 when the path lands outside the worktree root, or cannot be resolved,
judging a file not yet created by where it would land. On any non-zero exit (unless
`gsd_run` cannot run), do not write to that path.

Given alone, `--path` runs only this check: the branch checks of step 0 are not run,
so the command is the same in a sequential dispatch. `--sequential` beside it is
refused, since it would change nothing.

If `gsd_run` cannot run, use a relative path. An absolute path is used only when it
begins with the worktree root followed by a path separator and has no `.` or `..`
segment; otherwise HALT. That root is the plan's first `git rev-parse --show-toplevel`
output, here or in step 0a, kept as a literal; run it now if it has not run.

**Prefer relative paths** for all Edit/Write operations. When an absolute path is
unavoidable, always derive it from `git rev-parse --show-toplevel` run inside the
worktree — never from `pwd` captured in the orchestrator context.

---

## `<automated>` command guard — step 0c (#4767)

The plan's `<automated>` text is where an orchestrator-cwd absolute path most often
arrives: the planner saw absolute paths in its own context and wrote one into the
command. Run as written, `cd /abs/main-checkout/… && <test>` leaves the worktree, runs
against the main tree, and **passes on code this worktree changed and the main tree did
not** — a green verify that verified nothing. So in worktree mode, before your first
`<automated>` command, check them all with one command (#6216); a continuation agent runs it again:

```bash
gsd_run query executor.automated --plan-file '<path of the PLAN.md being executed>'
```

It is verify-only: it reads the plan and runs none of its commands. It prints each
`<automated>` command with its verdict, and exits 42 when one moves to a directory outside
the worktree, names an absolute path inside the main checkout, or cannot be read as shell,
and when the plan or the worktree cannot be read. Commands are judged from the worktree root.
A one-line `MISSING …` note is listed and not judged: it is prose, so do not run it. The printed
`worktree_root` must be the one step 0a kept; if it is not, `cd` back and run the check again.

On any non-zero exit (unless `gsd_run` cannot run), run no `<automated>` command of the plan
and halt. A refused command is a plan defect, not an executor deviation: report it via the checkpoint
return format, naming the task and the command verbatim from its `FATAL:` line. When no command is
named, the check did not cover the plan: report that line instead. Fail loud; never
rewrite the prefix silently (#3050) — a rewritten command hides the defective plan, and the
next executor meets it again. A command whose text is not in the printed list was not checked: do
not run it, and run the check again if the plan file changed.

If `gsd_run` cannot run (as step 0a defines), run an `<automated>` command only when it has no `..`
path segment (`./...` and `a..b` are not one) and no absolute path outside the worktree, `/dev/`,
`/usr/` and `/tmp/`; otherwise halt as above.

The plan-checker's path probe (`check verify-command-paths`) warns on the
*outside-orchestrator-root* case before execution; this guard is the one that sees the
executor's actual root.

### What this guard does NOT see — step 0c's stated boundary

The guard reads shell as the shell would split it: quotes, lists, pipelines, groups, control
keywords, substitutions and heredocs. It then recognizes **fixed sets** of verbs, directory flags,
launchers and interpreters. What is outside them passes:

- **A relative path argument to a command that does not relocate.** `python3 -m pytest ../main/tests`,
  `make -f ../main/Makefile` and a redirect from `../main/file` all pass. Only a word that is an
  absolute path (or whose value after `=`, `:` or a short option is one) is looked up, because a
  relative word cannot be told from an ordinary string without halting on correct commands. This is
  the widest gap.
- **Anything the shell builds at run time.** `cd "$VAR"`, `cd "$(…)"`, `~` and `bash -c "$CMD"` name no
  directory in their text. `check verify-command-paths` reports them as `dynamic_path` before
  execution, and `$(git rev-parse --show-toplevel)` is the form step 0b recommends.
- **A builtin outside the set.** `trap 'cd ../main' EXIT` is not read, and `CDPATH=.. cd main` is judged
  as a directory of the worktree.
- **Which branch runs.** Commands are followed in the order they are written, so after `cd a || cd b`
  the guard has followed both. A function's body is judged where it is defined, not where it is called,
  and a loop's body as if it ran once: `cd a/b; for i in 1 2 3; do cd ..; done` passes. A directory that
  does not exist counts as one a task makes, so `cd nope; cd ../main` passes when there is no `nope`.
- **Text a shell reads from another program.** A heredoc, `echo` or `printf` piped to a shell is read;
  `bash script.sh` and `curl … | bash` are not. `printf` is read as `bash` prints it, with each operand
  whole: a precision, `%c` and a number conversion change nothing.
- **A launcher outside the set** `env` `timeout` `nohup` `stdbuf` `nice` `ionice` `setsid`, and whatever
  stands behind it. The builtins `builtin`, `command` and `exec` are followed too, and `command -v` is a
  lookup that runs nothing. `env -S` is not unpacked.
- **An interpreter outside the set.** Recognized interpreters: `sh` `bash` `zsh` `dash` `ksh`
  `python3` `python` `node` `perl` `ruby`, each by bare word or absolute path, and `eval` by bare word.
  Not recognized: `awk` `php`
- **A path a program computes.** The payload of `python3 -c` or `node -e` is searched for absolute
  paths written in it (`os.chdir('/main')`), not run, so `os.path.join(root, '..')` and
  `os.chdir('../main')` pass. A shell's payload is read as shell.
- **A directory flag on a tool outside the set**: `--prefix`/`--cwd`/`--dir`/`-C` on `npm` `npx` `pnpm`
  `yarn`, `-C`/`--directory` on `make`, `-C` before the subcommand on `git`, and `--chdir`/`-C` on `env`.
  The absolute form of any other tool's flag is still caught when it names the main checkout.
- **A main checkout that is not the parent of the common git directory**, as with
  `git init --separate-git-dir` or a submodule: an absolute path into it passes. A directory change is
  still judged, because it is judged against the worktree.
- **A Windows network share under a second name.** A share is looked up only under the name a checkout's
  path has, so a main checkout on `//wsl.localhost/…` that a command names as `//wsl$/…` passes.

It also refuses some harmless commands. A directory only the shell knows counts as one level
down, so `cd "$d" && cd ../..` is refused even when `$d` is `a/b`. A value left to fill in, as in
`git show <commit sha>`, is a pair of redirects to the shell, and is refused where they have no target; a
plan writes the value or the command that finds it. An absolute path after a `:` is taken for one of this
machine, so `docker run -v "$PWD":<path>` is refused where `<path>` is also the main checkout's.

The sets mirror a toolchain this file does not own. A new member is one entry in
`src/executor-automated.cts` and a row in `tests/executor-automated.test.cjs`, and the interpreter
lists above are read by that test. The guard is the executor's last containment check, not its only
one: a command it misses still has to get past `check verify-command-paths` at plan time.
