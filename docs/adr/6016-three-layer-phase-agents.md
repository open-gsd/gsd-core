# ADR-6016: Three-layer phase agents and the question checkpoint protocol

- **Status:** Proposed. It moves to `Accepted` when every item in [Ratification](#ratification) holds. That must occur before the code of [#6013](https://github.com/open-gsd/gsd-core/issues/6013) merges, and before [#6019](https://github.com/open-gsd/gsd-core/issues/6019) at the latest (maintainer, [#6016](https://github.com/open-gsd/gsd-core/issues/6016), 2026-11-08).
- **Date:** 2026-12-21, revised 2026-12-31
- **Issue:** [#6016](https://github.com/open-gsd/gsd-core/issues/6016), child of epic [#5969](https://github.com/open-gsd/gsd-core/issues/5969)
- **Supersedes:** nothing.
- **Amends:** [ADR-4630](4630-dispatch-identity-and-isolation-decision-seam.md) (the dispatch marker gets a `worktree` key and a sibling `[gsd:interaction …]` marker, and the guard checks a `subagent` launch against the wave manifest, §3.4) · [ADR-1239](1239-gsd-embeddable-orchestration-engine.md) (its *Dispatch isolation* section gets a `subagent` launch beside the process spawn, §3.2). Both amendments take effect when this ADR is ratified. Both ADRs carry the reciprocal pointer.
- **Constrained by, not amended:** [ADR-4908](4908-project-context.md) (which checkout a process acts in, §3.5) · [ADR-7874](7874-workflow-run-context.md) (the wave manifest and its place, §3.3, also `Proposed`) · [ADR-3408](3408-state-write-path-preservation.md) (how `STATE.md` is written) · [ADR-3711](3711-cross-runtime-plan-execution.md) (a per-plan `executor_runtime` keeps the process launch) · [ADR-5182](5182-stall-watch-return-receipt.md) (the plan-phase return receipt).
- **Not amended:** [ADR-1143](1143-claude-orchestration-capability.md). The dated amendment of #6007 corrects its old sentence about background agents.
- **Host-fact sources** (§7):
  - "Record §N" is the nesting spike record, `docs/research/2026-11-08-claude-code-background-nesting.md`. It is on the branch of [#6007](https://github.com/open-gsd/gsd-core/issues/6007) at `44951f98` ([permalink](https://github.com/AI-Isaiah/gsd-core/blob/44951f9814e23b8cd3f7fe7870af7c769acc9958/docs/research/2026-11-08-claude-code-background-nesting.md)). It is not on `next` yet.
  - "Survivability record" is [`2026-11-19-claude-code-survivability-signal.md`](../research/2026-11-19-claude-code-survivability-signal.md).
  - "Matrix" is the `claude` section of [`host-integration-capability-matrix.md`](../reference/host-integration-capability-matrix.md#claude).

This ADR cites code by file and symbol, as of `next` @ `5f9931ea`.

## Context

On Claude Code, `/gsd-autonomous` and `/gsd-manager` run phases one at a time. Epic #5969 proposes to run independent phases in parallel in one interactive session. The design has three layers: the main session, one background agent for each phase, and the executors and other agents that each phase agent dispatches. Four gaps prevent this today:

1. **The dispatch verdict.** `shouldFlattenDispatch` (`src/host-integration.cts`) returns `true` for `claude`. GSD reads no signal that separates a one-shot `claude -p` session from an interactive one. Thus the `claude` descriptor declares `dispatch.backgroundSurvivesHeadless: false` ([#7278](https://github.com/open-gsd/gsd-core/pull/7278), merged 2026-12-30), and the verdict is `true` in every session.
2. **The executor base.** A harness worktree does not fork from the branch of the agent that dispatches it (F5). An executor of a phase agent would not have the earlier commits of the phase (#6010).
3. **Questions.** A subagent has no `AskUserQuestion` (F4). A question comes back as free text, or not at all (#6013).
4. **Turn ends.** A phase agent can end its turn before its background child completes. The completion notice then goes to the main session, and no rule says what to do with it (#6019). Record §5.2 measured this under `-p`.

This ADR decides the layers, the gate, the worktrees, the two protocols, landing and resume. It ships no code.

## Decision

### 1. Three layers, and who may do what

| | Layer 0: main session | Layer 1: phase agent | Layer 2: executors and other agents |
|---|---|---|---|
| How many | one | one for each running phase | one executor for each plan, plus planner, checker, researcher, verifier |
| Runs in | the main checkout | its own linked worktree, the *phase worktree*, on branch `phase-N` | executors: a plan worktree that forks from the HEAD of `phase-N`. Non-executor agents: the phase worktree |
| Talks to the user | **yes, the only layer that does** | no | no |
| Writes | `STATE.md`, `ROADMAP.md`, the progress block, the run file (§6). It creates and removes phase worktrees | the directory of its phase, `phase-N` (commits, plan merges and the rebase of §6), and its plan worktrees | executors: their plan worktree and its branch. Non-executor agents: their declared artifacts |
| Never writes | files or commits in a phase worktree | `STATE.md`, `ROADMAP.md`, the progress block, another phase worktree | anything outside its pinned root |
| Lands branches | **yes, the only layer that does** | merges plan branches into `phase-N` only | no |
| Tools | `AskUserQuestion`, `Agent`, `SendMessage` | `Agent`, but no `AskUserQuestion` (F4). Its dispatches start in the background (F3) | no `AskUserQuestion`. It is two layers below the main session, inside the depth limit (F1) |

A layer-2 question goes up as a return value (§5.7). Layer 2 never talks to layer 0.

**Single ledger writer.** Phase agents report through their turn-end block (§4), and layer 0 writes the shared ledgers. This removes the class of #3311, where two writers corrupted `STATE.md`. One writer is not sufficient: `phase complete` also moves the position in `STATE.md` to the next phase in roadmap order. That is wrong when phases complete out of order (#6019, comment of 2026-11-13). Layer 0 owns that position during a parallel run, and #6019 supplies the mechanism.

### 2. The capability gate and the fallback

The parallel run starts only when **all** of these are true:

- **(a)** `shouldFlattenDispatch` returns `false`. The host can then run a nesting orchestrator in the background, its `maxDepth` is 2 or more (or unbounded), and `backgroundSurvivesHeadless` does not forbid it.
- **(b)** Conditions 1, 2 and 6 of the `subagent` launch (§3.2) are true. Gates (c), (d) and (f) and the phase worktree itself then supply the other conditions.
- **(c)** `workflow.nested_phase_agents` is not `off`. #6010 adds this key, with the values `auto` (default) and `off`.
- **(d)** `workflow.use_worktrees` is not `false`.
- **(e)** `workflow.max_parallel_phases` is more than 1. #6019 adds this key, an integer with default `2`.
- **(f)** Each phase worktree has its own `.planning` (§3.5).

If one gate fails, the run takes the sequential path of today. For the host, the gate reads descriptor fields. It never tests a runtime name, and never guesses the kind of session from an environment variable.

**`off` is today's behaviour, byte for byte.** With `off`, GSD does not choose the `subagent` launch, does not emit the interaction marker, and does not probe for the question tool (§5.1). Each child has a test for this.

**On Claude Code today, gate (a) fails in every session.** The parallel run and the turn-end protocol are thus dormant there. They start when the host documents a session signal, or when a separate enhancement issue for an allow-list is approved ([ruling on #6119](https://github.com/open-gsd/gsd-core/issues/6119#issuecomment-8041567768), 2026-12-24). The `subagent` launch and checkpoint mode do not use gate (a), so they work there.

### 3. Worktree topology

#### 3.1 Phase worktrees

Two terms apply in this ADR:

- The **landing branch** is the branch that the main checkout has checked out when the run starts. It does not change during the run.
- The **milestone base** of a phase is the HEAD commit of the landing branch when layer 0 creates the phase worktree. After a rebase (§6), it is the commit that the rebase used.

Layer 0 creates the phase worktree at `<main checkout>/.claude/worktrees/phase-N`, on a new branch `phase-N`. Then it dispatches the phase agent with `<project_root_pin>` (`gsd-core/references/worktree-path-safety.md`) set to that worktree.

`worktree.create` cannot do this today. It requires a manifest, and it accepts only agent branches (`WORKTREE_AGENT_BRANCH_RE`, `src/worktree-safety.cts`). #6019 adds `--kind phase` to the verb:

- It accepts only a branch of the form `phase-<phase number>`.
- It takes no `--manifest`. The ownership record is the entry of the phase in the run file (§6), which layer 0 writes before it creates the worktree.
- All other checks stay, `--root` included.

A phase worktree never goes into a wave manifest. `normalizeCleanupManifestEntry` also drops an entry with such a branch, so wave cleanup cannot remove a phase worktree. Layer 0 removes it after the branch has landed, and #6019 adds that removal with the run file as its only scope.

A phase agent does not run the `handle_branching` step of execute-phase, because it is already on the branch of its phase.

#### 3.2 Plan worktrees: the `subagent` launch (#6010)

The orchestrator of a wave creates the plan worktrees itself when a harness worktree would not fork from its HEAD (F5). This orchestrator is a phase agent, or the main session when it runs execute-phase.

**When it is chosen.** The isolation decision gets a field `launch: "process" | "subagent"`. Its owner is the vocabulary module `src/dispatch-isolation.cts` ([#6494](https://github.com/open-gsd/gsd-core/pull/6494)). An absent field means `process`. The launch is `subagent` when all of these are true:

1. The host declares `dispatch.isolation: harness-worktree`, and its `harnessIsolationFlag` is an argument of one dispatch (`key="value"`, the form that `parseHarnessFlag` reads).
2. The host declares `nested: true`, `subagentToolkit: "full"`, and a `maxDepth` that is 2 or more, or unbounded.
3. The checkout of the orchestrator is a linked worktree, or `worktree.base-check --mode harness-worktree` reports a degrade. The reasons `no-head` and `head-unresolvable` do not count, because no worktree can be created then.
4. Gates (c) and (d) pass.
5. `projectRoot` equals `worktreeRoot` in the checkout of the orchestrator (§3.5).
6. The marker can hold the path of the plan worktree (§3.4).

If one is false, the decision is the decision of today.

- **Conditions 1 and 2 are a new predicate** beside `shouldFlattenDispatch`, not a call of it. The launch uses the same `Agent` dispatch as the harness path of today, only without the isolation flag. It thus needs neither `backgroundDispatch` nor `backgroundSurvivesHeadless`. `claude` passes. `cursor` fails condition 1, because `--worktree` is a flag of the whole session. Cursor and its guard (`hooks/gsd-cursor-subagent-start.js`) do not change.
- **Condition 3 does not trust the base check in a linked worktree.** With `worktree.baseRef: "head"`, `evaluateWorktreeBaseDegrade` (`src/worktree-base-ref.cts`) reports `baseref-head` and compares no commits. A GSD install writes that setting by default. The harness then forks from the HEAD of the session's checkout, which can be a different checkout. A `gsd-tools` process cannot see which checkout the session uses, so each linked worktree gets the `subagent` launch.
- **In the main checkout, the base check needs one correction.** `observeHarnessForkFromHead` reads any clean worktree at `.claude/worktrees/agent-*` as proof that the harness forks from HEAD. The plan worktrees of GSD match that path. #6010 must exclude them.

Hosts with `orchestratorExec` (Codex, OpenCode, Kimi, Kimi Code) and plans with an `executor_runtime` ([ADR-3711](3711-cross-runtime-plan-execution.md)) keep `launch: "process"`, and their path does not change.

**What the orchestrator does.** `EXPECTED_BASE` is its HEAD, and `ORCH_ROOT` is its checkout. For each plan, one at a time because of `.git/config.lock`:

1. It runs `worktree.create --base "$EXPECTED_BASE" --root "$ORCH_ROOT" --phase <N> --plan <plan id>`. The path is `$ORCH_ROOT/.claude/worktrees/<agent id>`, and the branch is `worktree-<agent id>`.
2. It writes the isolation record of the plan, with `launch: "subagent"` and the absolute path of the wave manifest (§3.4).
3. It writes the worker record of the plan (§3.3).
4. It dispatches the executor with `Agent` and **without** the isolation flag. The prompt carries the dispatch marker (§3.4), `<project_root_pin>` set to the plan worktree, and `<worktree_branch_check>` with `EXPECTED_BASE`. It also says that each Bash call starts with `cd <worktree> &&` or uses `git -C <worktree>` (F11).

This launch does not run `worktree.base-check --mode orchestrator-worktree`. That check compares HEAD with `origin/HEAD` unless `baseRef` is `head`, so it would stop a correct wave. The base is correct because `worktree.create` forks from `EXPECTED_BASE`, and `<worktree_branch_check>` proves it again in the executor (exit 42).

**Amendment to [ADR-1239](1239-gsd-embeddable-orchestration-engine.md), *Dispatch isolation*.** That section says that `orchestrator-worktree` "does **not** use the host's native subagent tool". With `launch: "subagent"` it does. GSD still creates, records, checks and merges the worktree.

#### 3.3 The wave manifest and the worker record

**The manifest is the only ownership record of plan worktrees.** `worktree.create` writes each entry, and the entry gets two new fields, `phase` and `plan`. Merges use the serialized `worktree.cleanup-wave`, which removes only what the manifest lists. Each `gsd_run` on this path passes `--cwd "$ORCH_ROOT"`, so plan branches merge into `phase-N` and never into the branch of the main checkout (the class of #5876). A conflict stops the merge, keeps the worktree, and becomes `PHASE BLOCKED` (§4).

**The manifest must be durable before phases run in parallel.** Today it is a `mktemp` file, and only a shell variable holds its path. [ADR-7874](7874-workflow-run-context.md) decides the durable place, `.planning/runs/<run id>.wave-<n>.json`, and `run list` finds an open run. [#7880](https://github.com/open-gsd/gsd-core/issues/7880) ships it, in place of the closed #4853. It is a prerequisite of #6019. #6010 can ship before it, because the isolation record holds the path (§3.4).

**The worker record.** `worktree.worker-record` requires a PID today, and a subagent has none. #6010 adds `--launch subagent`, which replaces `--pid`. The record then holds `launch: "subagent"` and `pid: null`, with the plan, the worktree, the SUMMARY path and the start time as today. `worktree.worker-status` lists it with `pidAlive: null` and `needsReconciliation: null`, because no process can answer. The reader decides:

- The orchestrator still waits for the completion notice of this worker: the worker runs.
- It does not wait, or it is a new agent (§6): the worker has ended. The orchestrator reconciles it from its SUMMARY and commits, with the recorded-worker block of `executor-isolation-dispatch.md`.

#### 3.4 The guard

This section amends [ADR-4630](4630-dispatch-identity-and-isolation-decision-seam.md).

**The marker.** `[gsd:dispatch …]` gets a third flat key, `worktree`, with the absolute path of the plan worktree. `hooks/lib/dispatch-identity.js` renders and parses it, so producer and consumer stay in one file. The limit for a value in `MARKER_RE` and `MARKER_KV_RE` changes from 200 to 1024 characters. A path that is longer, or that has a forbidden character, fails condition 6 of §3.2. A marker without the key still parses.

**The isolation record.** The keyed record of the plan (`.gsd/dispatch-isolation/<phase>--<plan>.json`) gets two fields, `launch` and `manifest`. `dispatch-isolation` writes them in the checkout of the orchestrator.

**The check.** For an executor dispatch with a `worktree` key, `hooks/gsd-agent-isolation-guard.js` does these steps in order. If one step fails, it denies the dispatch, with a reason code in `hooks/lib/isolation-deny-reason.js`:

1. The marker has `phase`, `plan` and `worktree`, and the dispatch has no isolation flag.
2. The guard derives the root. The `worktree` path must have the form `<root>/.claude/worktrees/<name>`. `git worktree list`, run from the `cwd` of the hook payload, must list both `<root>` and the worktree. Paths are compared as real paths.
3. The keyed record of this plan under `<root>/.gsd/` is fresh, and says `orchestrator-worktree` with `launch: "subagent"`.
4. The manifest that this record names has an entry with the same `worktree`, `phase` and `plan`.

The payload supplies the repository, and the prompt can only point at a worktree of that repository. The guard never accepts a `none` record on this path. A wrong or injected marker thus gets a denial, unless GSD recorded that same plan in that same worktree. The guard finds the manifest from the record, never from the prompt.

A dispatch without a `worktree` key takes the path of today, with the record from the payload's `cwd`. If that record says `launch: "subagent"`, the guard denies the dispatch, because the marker is incomplete. The guard reaches git through the compiled seam of [ADR-4908](4908-project-context.md), and only for a marker with this key. [ADR-4630](4630-dispatch-identity-and-isolation-decision-seam.md) accepts the risk that a local agent forges a record, and this ADR does not change that.

**The interaction marker.** `[gsd:interaction mode="checkpoint"]` (§5.1) is a sibling marker with one key. The same module owns it.

**The revisit condition.** [ADR-4630](4630-dispatch-identity-and-isolation-decision-seam.md) says to stop at "a third semantic key or any structure" and to use a structured argument of the Agent protocol instead. The maintainer allowed `worktree` as a third flat key ([ruling](https://github.com/open-gsd/gsd-core/pull/7309#issuecomment-8232541872), 2026-12-30). The revisit point moves to a fourth key or any structure. The reason is narrow. A hook can read each argument of a dispatch, and the guard already reads `isolation`, `subagent_type` and `description`. But the host fixes the set of arguments, and none of them is free for data of GSD (F12). `description` is free text, as the prompt is, so it gives no structure.

#### 3.5 Which checkout each artifact resolves against

This ADR amends nothing in [ADR-4908](4908-project-context.md) and adds no root resolver. Each step names the `ProjectContext` field that it uses:

- Git operations, commits and code paths of a phase agent use `worktreeRoot`, the phase worktree.
- `.planning/...` paths and the configuration use `projectRoot`.
- The worktree list and the landing branch use `repoRoot`.

**Each phase worktree must have its own `.planning`** ([ruling](https://github.com/open-gsd/gsd-core/pull/7309#issuecomment-8232541872), 2026-12-30). In the `ProjectContext` of the phase worktree, `projectRoot` must equal `worktreeRoot`, and `planningRoot` must be inside it. Layer 0 checks this after it creates the first phase worktree and before it dispatches an agent. If the check fails, layer 0 removes that worktree and the run file, and uses the sequential run. These layouts of [ADR-4908](4908-project-context.md) thus run sequentially:

- untracked planning that is only in the main checkout (its §2.4)
- a symlinked planning store (its §2.2)
- a workspace with `planning.sub_repos` (its §2.3)

A project in a subfolder of its repository also runs sequentially, because the root that the guard derives (§3.4) is the top of a checkout.

### 4. The turn-end protocol (#6019)

Every layer-1 turn ends with **exactly one** of these blocks:

| Block | Carries | Layer 0 does |
|---|---|---|
| `## PHASE COMPLETE` | the verification verdict and the HEAD of `phase-N` | queues the phase for landing (§6) |
| `## PHASE BLOCKED` | a `reason`: `plans_ready`, `merge_conflict`, `rebase_conflict` or `failed`. A conflict names its paths and plans | `plans_ready`: resumes the phase when §6 permits it to execute. Other reasons: asks the user, then resumes or pauses the phase |
| `## CHECKPOINT: QUESTIONS` | one question checkpoint (§5) | asks the user, and resumes the agent with the answers |
| `## WAITING ON CHILDREN` | the ids of the child agents that still run | records the ids, and resumes the parent with `child <id> finished: <result>` for each notice |

- **The block decides, not the host.** `WAITING ON CHILDREN` is the primary mechanism, because a phase agent has no foreground dispatch in an interactive session (F3). If the host keeps an agent alive until its children complete, the agent never emits this block. The protocol thus covers both answers to F6.
- **Early notices.** A child can complete before layer 0 has the block of its parent. Layer 0 keeps each notice that matches no recorded child, and each notice for a parent that runs. It delivers them after the next block of that parent.
- **No block.** A turn without a block is an error. Layer 0 resumes the agent once with "report status". If the second turn also has no block, the phase is `PHASE BLOCKED` with `reason: failed`.

The agent keeps no state only in its context. §6 lists what a new agent reads. A lint finds `run_in_background` waits in the sections that a phase agent runs (#6019).

### 5. The question checkpoint protocol (#6013)

#### 5.1 Mode resolution

With `workflow.nested_phase_agents: off`, a workflow step asks its question as it does today, and the steps below do not run. Otherwise, a step that would call `AskUserQuestion` resolves its mode in this order:

1. The marker `[gsd:interaction mode="checkpoint"]` in the prompt selects **checkpoint**. The orchestrator that dispatches a subagent emits it.
2. Without a marker, the step looks for the tool. If `AskUserQuestion` is not in the tool set and cannot be loaded as a deferred tool, the mode is **checkpoint**.
3. Otherwise the mode is interactive or text, as today. `workflow.text_mode` and `--text` keep their meaning at layer 0.

One reference, `gsd-core/references/question-checkpoint.md`, holds this resolution, the schemas and the resume rule. A shrink-only ratchet lists the workflows that do not use it yet (#6013).

#### 5.2 `--auto`

A recommendation that `--auto` selects never raises a checkpoint. A `gate="blocking-human"` checkpoint always does.

#### 5.3 The `questions` block, version 1

````markdown
## CHECKPOINT: QUESTIONS
```yaml
gsd_checkpoint: questions
version: 1
checkpoint_id: "12-discuss-7f3a"
phase: "12"
plan: null                          # the plan id when an executor raised it
raised_by: [phase-agent]            # the chain, outermost first
state_file: .planning/phases/12-name/12-discuss-7f3a-QUESTIONS-CHECKPOINT.json
resume_at: "discuss-phase/discuss_areas"
questions:                          # 1 to 4
  - id: q1
    header: "Session"               # at most 12 characters
    question: "How should sessions be stored?"
    multiSelect: false
    options:                        # 2 to 4; the tool adds "Other"
      - { label: "Server table (Recommended)", description: "One row per session; revocable." }
      - { label: "Signed cookie", description: "Stateless; no revocation." }
```
````

- The question fields are the fields of `AskUserQuestion`, and the limits are the limits of that tool (F9). A change to those limits needs a new version.
- `checkpoint_id` is `<padded phase>-<step>-<random>`, with only letters, digits, `.`, `_` and `-`. It is unique for each checkpoint, and is never used again.
- Code checks both blocks, through the validator verb of #6013. The verb refuses an unknown version, and a `state_file` that is not the name in §5.5.

#### 5.4 The `answers` block, version 1

````markdown
## CHECKPOINT ANSWERS
```yaml
gsd_checkpoint: answers
version: 1
checkpoint_id: "12-discuss-7f3a"
answers:                            # one entry for each question id
  q1: "Server table (Recommended)"
  q2: ["Email", "Passkey"]          # multiSelect
  q3: { other: "free text" }        # the user chose Other
```
````

If no pending checkpoint of the agent has this `checkpoint_id`, the answers are stale. The agent then ignores them, changes nothing on disk, and emits its current block again.

#### 5.5 The state file

Each checkpoint has its own file, `<checkpoint_id>-QUESTIONS-CHECKPOINT.json`, in the directory of the phase. The agent writes it before it emits the block. The file holds:

- the fields of the `questions` block
- `state`: the data that the step at `resume_at` needs
- `completed_tasks`: the `<completed_tasks>` table of the executor, or `null`

Two executors of one wave can each raise a checkpoint, so more than one file can be pending. The agent raises one checkpoint for each turn, the oldest first. The agent that resumes reads the file again and does not use its memory. It deletes the file after it has used the answers. The `*-DISCUSS-CHECKPOINT.json` file of discuss-phase stays.

#### 5.6 Resume

`SendMessage(<agent id>)` with the answers block is the fast path (F10). The correct path is a new agent with the path of the state file and the answers. Both must reach the same decisions, and #6013 tests this.

#### 5.7 Layer-2 questions

The checkpoint contract of the executor does not change (`checkpoint_return_format`, then `checkpoint_handling`). In checkpoint mode, layer 1 does this in place of "present to user":

1. It writes the state file of the checkpoint, with `plan` set and `raised_by: [phase-agent, gsd-executor]`. Then it closes the worker record of that executor.
2. If another child still runs, it ends its turn with `WAITING ON CHILDREN`. The checkpoint stays in its state file.
3. When no child runs, it raises `CHECKPOINT: QUESTIONS`.

The maintainer accepted this order ([ruling](https://github.com/open-gsd/gsd-core/pull/7309#issuecomment-8232541872), 2026-12-30). Each turn has one block, and the result of a sibling can still change the question. The cost is that the user sees the question later.

When the answers arrive, layer 1 starts the continuation executor as `checkpoint_handling` does today, in the same plan worktree. This is not a second dispatch of the plan, because the checkpoint file shows that the plan waits for an answer. The continuation gets its own worker record.

### 6. Landing and resume (#6019)

**Choosing phases.** Code makes the choice (`phases.parallel-set`), and `workflow.max_parallel_phases` is the limit.

- Two phases can run in parallel only if neither depends on the other, directly or transitively, by the `**Depends on**:` lines of the roadmap.
- After planning, gap-closure plans included, each phase agent ends its turn with `PHASE BLOCKED`, `reason: plans_ready`. Layer 0 lets a phase execute when two conditions are true. Each earlier phase of the set has its plans, and no `files_modified` overlaps with an earlier phase that has not landed. Only the later phase waits, so two phases never wait for each other.
- A phase that the user pauses leaves the set, so it holds no other phase.

**Serial landing.** Layer 0 merges phase branches into the landing branch one at a time, in roadmap order.

**Rebase.** The phase agent rebases its own branch. Layer 0 resumes it with `rebase onto <commit>`, and never does this itself. There are two occasions, both only when the landing branch has commits that `phase-N` does not have:

- before a phase that waited for an earlier phase starts to execute
- before a phase lands

Layer 0 asks for a rebase only after a block other than `WAITING ON CHILDREN`, when the phase has no plan worktree left. Thus no executor holds an old `expected_base`. This is later than "after each landing" in #6016, because the other phases can still run at that moment.

A conflict becomes `PHASE BLOCKED` with `reason: rebase_conflict`. The user has three options: resolve it by hand, let the phase agent resolve it and verify again, or pause the phase. After a rebase without a conflict, the verdict of the phase stays.

**The run file.** `.planning/autonomous-run.json` has one writer, layer 0, which replaces it in one step. It holds local paths, so git must ignore it. If the file is absent, no parallel run is in progress. Layer 0 deletes it when the run ends.

| Key | Type | Meaning |
|---|---|---|
| `version` | `1` | A reader refuses a version that it does not know |
| `landing_branch` | string | §3.1 |
| `phases` | array | One object for each phase of the run, in roadmap order, with the keys below |
| `phase` | string | The phase number, for example `"12"` |
| `branch`, `worktree` | string | `phase-12`, and the absolute path of the phase worktree |
| `base` | string | The milestone base, a full commit id (§3.1) |
| `agent_id` | string or null | The current phase agent. `null` before the dispatch |
| `last_block` | `"complete"`, `"blocked"`, `"questions"`, `"waiting"` or null | The last turn-end block. `null` before the first one |
| `reason` | string or null | The reason of a `blocked` block |
| `checkpoint_id` | string or null | The checkpoint that layer 0 must answer |
| `children` | array of strings | The child ids of a `waiting` block that have no notice yet |
| `landed` | string or null | The commit on the landing branch that landed the phase |

**What a new phase agent reads.** There is no other phase state file. Layer 0 gives the agent its phase, its worktree and, if there are any, the answers. The agent reads, in the phase worktree:

1. the artifacts of the phase (CONTEXT, RESEARCH, PLAN, SUMMARY, VERIFICATION) and the commits on `phase-N`, which show the completed steps and plans
2. the open run and its wave manifests in `.planning/runs/` ([ADR-7874](7874-workflow-run-context.md)), and the worker records beside the plan worktrees
3. the pending `*-QUESTIONS-CHECKPOINT.json` files

**Resume.** Layer 0 starts a new phase agent in two cases:

- **The agent is lost, and the session continues.** Layer 0 first waits for the notice of each id in `children`.
- **A new `/gsd-autonomous` run finds a run file.** GSD cannot see if the agents of the earlier run have stopped, because they have no PID. Layer 0 asks the user to confirm it, also with `--auto`, and starts no agent before the answer.

In both cases no old child runs. A plan with a pending checkpoint file waits for its answers (§5.7). The new agent reconciles every other open worker record (§3.3) and **never dispatches a recorded plan again** (#4624). A worker with a complete SUMMARY and commits is merged. Another worker keeps its worktree, and the phase agent reports it with `PHASE BLOCKED`, `reason: failed`.

### 7. Host facts this design depends on

Each row names its source and date. A fact marked **not in the record** has a different source, and [Ratification](#ratification) requires its entry in the record.

| # | Fact | Source, date, host version | Standing |
|---|---|---|---|
| F1 | A subagent can start subagents up to three layers below the main session. `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` sets the limit. At the limit, `Agent` is withheld. | Docs in record §1 (read 2026-11-08). The `-p` probe of 2026-12-14 reached `max_depth: 2` (record §7, 2.1.347). | Documented. Not probed to the limit. The design needs two layers. |
| F2 | A background subagent has `Agent`. A nested agent that it dispatches runs and returns. | Record §2 (2026-11-08, 2.1.319, interactive). Docs in record §1. | Measured, interactive. |
| F3 | An interactive session has no foreground nested dispatch. A nested call without a background request started in the background and did not block its caller. | Record §2 (2026-11-08, 2.1.319, interactive). The description of the `Agent` tool (2026-12-31, 2.1.354, interactive): "Subagents run in the background". | Measured once, interactive. **It depends on the session:** under `-p` the nested call ran in the foreground (record §5.1, 2026-11-10, 2.1.322; record §7, 2026-12-14, 2.1.347). |
| F4 | A subagent has no `AskUserQuestion`. | Record §2 (2026-11-08, 2.1.319). Docs in record §1. | Measured and documented. |
| F5 | A harness worktree (`isolation: "worktree"`) does not fork from the branch of the subagent that asks for it. The setting `worktree.baseRef` decides the base: the default branch without it, and the HEAD of the session's checkout with `"head"`. | **Not in the record.** #5969, comment of 2026-11-07 (2.1.319): a nested worktree had the HEAD of the main checkout. Docs in #6010 (read 2026-11-08): "branched by default from your default branch rather than the parent session's `HEAD`". #4588, cited in `src/worktree-base-ref.cts`: the harness obeys `"head"` from each settings layer. | Observed and documented. The first source did not record the setting. `"head"` would explain why it differs from the docs, but no run has recorded both. The design uses only "not the branch of the caller" (Q3). |
| F6 | Does an interactive layer-1 agent stay alive until its background child completes? | **Not measured interactively** (record §2 and §7, 2026-12-14). Under `-p`, a layer-1 agent ended its turn first (record §5.2, 2026-11-10, 2.1.322). The docs (record §1) say that an interactive subagent waits. Observation 5 of #5969 (2.1.319) says that it does not. | **Open: blocks ratification** (Q1). §4 covers both answers. |
| F7 | Under `claude -p`, background work gets at most `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` (default 10 minutes) after the last turn. Then the host stops it, and the process exits 0. | Record §5.2 (2026-11-10, 2.1.322): a plan agent was stopped at 644 s. Matrix. Docs read again 2026-12-14 (record §7). | Measured and documented. |
| F8 | No documented signal tells a hook or a `gsd-tools` process if the session is `-p` or interactive. The undocumented `CLAUDE_CODE_ENTRYPOINT` and `CLAUDE_CODE_SESSION_ATTENDED` differ. | Survivability record (2026-11-19; 2.1.322 interactive, 2.1.325 `-p`). Record §7 (2026-12-14; 2.1.346 interactive, 2.1.347 `-p`). | Measured. Gate (a) fails on `claude` because of it. |
| F9 | `AskUserQuestion` has these limits: a header of at most 12 characters, 2 to 4 options, and 1 to 4 questions. The tool adds "Other". | **Not in the record.** The tool schema as quoted in #5969 section D (2026-11-07) and #6013 (2026-11-08). | Not measured again (Q3). |
| F10 | `SendMessage` to an agent whose turn has ended resumes it with its context. | **Not in the record.** #5969 observation 5 (2.1.319): layer 0 "has to message the phase agent to wake it up". The description of the `Agent` tool (2026-12-31, 2.1.354): "Use SendMessage with the agent's ID or name to continue a previously spawned agent with its context intact". | Observed, not probed (Q3). The correct path of §5.6 does not need it. |
| F11 | In a subagent, `cd` does not persist between Bash calls. | **Not in the record.** Docs as quoted in #6010 (read 2026-11-08). The description of the `Bash` tool (2026-12-31, 2.1.354): "`cd` carries to the next call only in the main session". | Documented (Q3). |
| F12 | The host fixes the arguments of the `Agent` tool: `description`, `prompt`, `subagent_type`, `model`, `effort` and `isolation`. The schema permits no other argument, and `isolation` accepts only values of the host. | **Not in the record.** The tool schema that a subagent of an interactive session received (2026-12-31, 2.1.354). | Read once, from a subagent (Q3). |

**When a fact changes.** Measure it again, add a dated section to the spike record, and update the descriptor and the matrix in the same PR. If a fact is no longer true, its gate fails and the run is sequential. A change that the protocols here do not cover needs an amendment of this ADR. An example is a base-ref parameter for worktree isolation.

### 8. Rejected alternatives

- **One `claude` process for each phase.** It loses the single session and its one place for questions. A one-shot session also stops its background work (F7).
- **Layer 0 dispatches every executor.** The HEAD of layer 0 is the landing branch, so the base problem stays. Its context also grows with every plan of every phase.
- **A `baseRef` settings file in the phase worktree.** It affects only a `claude` process that starts in that directory.
- **Waiting for a base-ref parameter of the host.** GSD does not control it. If it ships, GSD can read it as descriptor data.
- **Foreground waits at layer 1.** An interactive session does not have them (F3).
- **Free-text briefs such as "take the recommended option, otherwise stop".** They lose the structure of the question, and nothing survives the agent.
- **Questions in `STATE.md` as blockers** (`manager.md` today). `STATE.md` has one writer (§1).
- **Text mode.** It needs a user in the same conversation, and a subagent has none.
- **A record root from the prompt, without a check.** Prompt text could then select a permissive record. §3.4 derives the root and checks it.

### 9. Consequences

- **A third question mode.** Every new interactive workflow must support interactive, text and checkpoint modes. The ratchet of #6013 enforces it.
- **Rebase conflicts.** Landing can need a rebase, and a conflict needs a decision of the user.
- **One ledger writer.** Every phase workflow must be able to skip its `STATE.md` and `ROADMAP.md` writes. #6019 first commits a census of those writes, and its test covers each one.
- **New formats:** the two checkpoint blocks and the run file, each with a version.
- **More turn ends.** Each phase agent stops after planning, and a resume costs one more turn.
- **Dormant on Claude Code.** The parallel run does not start there while gate (a) fails. The `subagent` launch and checkpoint mode work there.
- **A known limit.** A plan that touches a submodule gets its own `none` decision. From a linked worktree, the guard reads the record of the session's checkout and denies that dispatch, as today (#6010, comment of 2026-11-10). In a phase agent this gives `PHASE BLOCKED`.

## Open questions

- **Q1: F6, interactive.** Does an interactive layer-1 agent stay alive until its background child completes? Run the probe of record §5.1 in an interactive session, and add the result to the record.
- **Q3: facts that are not in the record.** Record F5 (with the value of `worktree.baseRef`), F9, F10, F11 and F12, each with a date and a host version.
- **Q7: the place of the run file (maintainer).** #6016 names `.planning/autonomous-run.json`. [ADR-7874](7874-workflow-run-context.md) came later, and gives `.planning/runs/` its rules for git-ignore, trust, locks and retention. Should the run file be `.planning/runs/<run id>.phases.json`, beside the run record of `/gsd-autonomous`? **Proposal: yes.** The schema of §6 does not change, and the file needs no rules of its own.

Answered: **Q2** by the ruling on #6119 of 2026-12-24 (§2). **Q4**, **Q5** and **Q6** by the [rulings of 2026-12-30](https://github.com/open-gsd/gsd-core/pull/7309#issuecomment-8232541872) (§3.4, §3.5, §5.7).

## Ratification

This ADR can merge as `Proposed` while the facts below are open (ruling of 2026-12-30). It moves to `Accepted` when all of these are true, and before the code of #6013 merges:

- [ ] The spike record is on `next`, and this ADR links it relatively in place of the permalink.
- [ ] Q1 is measured, and §7 cites the measurement with its date and host version.
- [ ] The facts of Q3 are in the spike record, and §7 cites the record for each.
- [ ] Q7 is ruled, and §6 names the place of the run file.
- [ ] [ADR-4630](4630-dispatch-identity-and-isolation-decision-seam.md) and [ADR-1239](1239-gsd-embeddable-orchestration-engine.md) have their reciprocal `Amended by` pointers, now in force.

## Delivery

#7278 (gate (a)), #6494 (the owner of the isolation vocabulary) and #5617 (the executor prompt file) have merged. The remaining order is:

| Order | Child | Implements |
|---|---|---|
| 1 | #6007 | the corrected `claude` descriptor facts and the spike record (§7) |
| 2 | #6010 | §3.2 to §3.4: the predicate, the `launch` field, the manifest fields, the guard, the worker record without a PID, `workflow.nested_phase_agents` |
| 3 | #6013 | §5: checkpoint mode, the reference, the validator, the ratchet. This ADR is accepted first |
| 4 | #7880 | the durable wave manifest of [ADR-7874](7874-workflow-run-context.md). It follows the order of that ADR, not orders 1 to 3 |
| 5 | #6019 | §1, §3.1 (`--kind phase`), §3.5, §4, §6, `workflow.max_parallel_phases` |

The marker and the checkpoint blocks are parsers, so #6010 and #6013 each add a property test. Where this ADR differs from the text of a child issue, this ADR applies. For #6010, the choice of the launch and its base check differ. For #6013, the names of the checkpoint files and the version of the `answers` block differ. For #6019, the time of the rebase differs.
