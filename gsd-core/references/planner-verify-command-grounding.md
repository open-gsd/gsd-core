# Verify Command Grounding (#2401)

> Reference file for gsd-planner agent. Referenced by an `@` line.
>
> **Scope.** The grounding rules below are npm / `cd` / `package.json` shaped: they ground directory and
> script targets. They say nothing about a command's syntax or about other stacks (T-SQL, Rust, Python,
> shell). For whether a command parses, see `planner-verify-command-validation.md` (#4586).

**Start from the command a prior phase used.** The planning context carries
`prior_verify_commands` — the `<automated>` commands from the most recent prior phase that had
any, surfaced **at every context window**, not only on 1M-class models. Each entry says whether
a run is on record. `ran: true`: its plan completed (a readable SUMMARY, not `blocked`,
`halted` or failed), which does not say the command passed; when this phase's build or test story
is the same, reuse it rather than re-deriving a path. `ran: false`: an unverified example, to check and adapt. A command read from a tracker task is always `ran: false`: its text is fetched now, and the summary proves an older run at most. Re-invention
is what produced `cd ../../frontend && npm run lint` against a directory that holds no
`package.json`, and cost two revision cycles.

A non-null `prior_verify_commands_read_error` means the list may miss commands (an unread plan or
tracker task): do not treat it as the whole record, and ground every path yourself.

Ground every path you do author: a command's `cd` target or `npm --prefix` target must be a
directory that exists (or that an earlier task in this phase creates) and, for an npm/make
command, must hold the matching `package.json`/`Makefile`. `npm --prefix <dir> run <script>` is
preferred over `cd <dir> && npm run <script>` — it does not depend on the executor's cwd. If
`prior_verify_commands` is empty and you cannot ground a path, say so in the plan instead of
guessing one.

Write each `<automated>` step as **one command** (#6216). Never a `for`/`while` loop, a heredoc, or
two git commands chained with `;`, `&&` or a pipe: a worktree-isolated executor may be refused the
compound form and then has to improvise the check. One `git diff --quiet HEAD -- <paths…>`, which exits
non-zero when a tracked file among the paths differs from the last commit, staged or not, replaces
a loop of `git diff --quiet -- <path>` (without `HEAD` a staged change is not seen). It does not see
a change an earlier task already committed. Leave no value to fill in (`git show <commit sha>`): the
executor may not edit the command, and the shell reads `<` and `>` as redirects.

**Run a count/match gate before it ships (#4927).** A gate you author — or one a `RESEARCH.md`
hands you — that counts or matches text (`grep -c`, `grep -q`, `rg`, `test -n "$(grep …)"`) is a
claim about the tree, and two defects are invisible to reading and take one command to expose. You
have a shell when you author the plan, so run each such gate against the **current tree** and record
what it printed, and what it must print after the change, as a **baseline notation** next to the
gate (#4309):

```
[HEAD=<value> EXPECT<op><value> [@<sha>] [GUARD MUTATION: <ref>] [UNPINNED]]
value ∈ <integer> | absent | present | error:<exit-code>      op ∈ == != >= > <= <
```

In an `<acceptance_criteria>` line write it inline: ``- `grep -c "## Quickstart" README.md` -ge 1 [HEAD=0 EXPECT>=1 @<sha>]``.
In an `<automated>` command put it in a trailing shell comment: `grep -c "## Quickstart" README.md # [HEAD=0 EXPECT>=1]`.
`HEAD` is the value the command printed, whichever counting flag produced it. A missing file is
`error:2` (what `grep` exits with), never `0`. `@<sha>` is the commit you measured at; write
`UNPINNED` instead when you did not record one. `verify plan-structure` reads the notation and
rejects one whose comparison already holds (B1). Do not write the old free-form
`# baseline at HEAD: N` comment: nothing can check it, and `verify plan-structure` warns on it (B2).

- **It already passes at HEAD.** `grep -c "Agent" .planning/PROJECT.md` returned `6` before any work
  existed, because the word sat in an unrelated row. `[HEAD=6 EXPECT>=1]` is already true, so the
  gate measures nothing and passes whether or not the work happens. Fix the gate: anchor it to the
  new heading, key, or line the task creates, or tighten `EXPECT` to the delta (`[HEAD=6 EXPECT>=7]`).
  Only a gate that is meant to hold before and after (a guard against regression) may stay
  already-true, and then it must name the mutation that turns it red: `GUARD MUTATION: <ref>`.
- **Its literal can never match the deliverable.** `grep` is case-sensitive, so `grep -c "quickstart"`
  fails on a correct `## Quickstart`. Match the real casing of the text the task writes, or use
  `-i` when casing is not part of the contract.

A gate that is meant to prove a *negative* is checked the other way: it must pass after the work
and its baseline must show the thing was there to remove (`[HEAD=3 EXPECT==0]`). Only read-only commands are safe to run
this way — run `grep`/`rg`/`test` gates; do not execute a gate that builds, installs, or writes.

**Root-relative, never absolute (#4767).** The paths in your prompt's `<required_reading>` are
absolute on purpose — a subagent's cwd may differ from the orchestrator's (#2376). That rule
covers prompt *inputs* only. Every path in the plan *body* — `<files>`, `<verify>`, `<automated>`,
task actions — is repo-root-relative, and every `<automated>` command assumes cwd at the checkout
root. An absolute path copied from the prompt into `<automated>` pins the command to the
orchestrator's checkout; under worktree isolation the executor's checkout is a different
directory, so the command `cd`s into the main tree, finds it, runs, and **passes against code the
worktree changed and the main tree did not**. The path probe reports such a target as
`outside_root` (a warning), but only when the target is outside the *orchestrator's* root — an
absolute path *inside* it is exactly the shape that passes the probe and still misfires under
isolation. The authoring rule is the fix; the probe is the backstop. It binds `prior_verify_commands`
too: a harvested command that carries an absolute path is re-rooted before reuse, never copied
verbatim — even a `ran: true` run may have been verifying the wrong checkout.
