# ADR-6016: Three-layer phase agents and the question checkpoint protocol

- **Status:** Proposed. It stays `Proposed` until every item in [Ratification](#ratification) holds. The maintainer's conditions on [#6016](https://github.com/open-gsd/gsd-core/issues/6016) (2026-11-08) are: §7 cites #6007's spike record, dated, for every host fact, including whether an interactive layer-1 agent outlives a background child; the ADR is accepted before [#6013](https://github.com/open-gsd/gsd-core/issues/6013)'s code merges, and before [#6019](https://github.com/open-gsd/gsd-core/issues/6019) at the latest. The interactive layer-1 fact is still unmeasured (§7, F6).
- **Date:** 2026-12-21
- **Issue:** [#6016](https://github.com/open-gsd/gsd-core/issues/6016) (`approved-feature`, go-with-conditions), child of epic [#5969](https://github.com/open-gsd/gsd-core/issues/5969)
- **Supersedes:** nothing.
- **Amends:** [ADR-4630](4630-dispatch-identity-and-isolation-decision-seam.md) (the dispatch marker gains a `worktree` key and a sibling `[gsd:interaction …]` marker; for an `orchestrator-worktree` record with the `subagent` launch, the guard checks the wave manifest and reads the record from the marker's root, see §3.4) · [ADR-1239](1239-gsd-embeddable-orchestration-engine.md) (its *Dispatch isolation* section defines `orchestrator-worktree` as a process spawn that does not use the host's subagent tool; this ADR adds a `subagent` launch beside it, see §3.2). Both amendments take effect when this ADR is ratified, and both ADRs carry the reciprocal pointer.
- **Constrained by, not amended:** [ADR-4908](4908-project-context.md) (which checkout a process acts in, see §3.5) · [ADR-3408](3408-state-write-path-preservation.md) (how STATE.md is written; this ADR only says who writes it) · [ADR-3711](3711-cross-runtime-plan-execution.md) (a per-plan `executor_runtime` keeps the process launch) · [ADR-5182](5182-stall-watch-return-receipt.md) (the plan-phase return receipt, which layer 1 reads like any orchestrator).
- **Not amended:** [ADR-1143](1143-claude-orchestration-capability.md). Its stale sentence about background agents is corrected by #6007's own dated amendment.
- **Host-fact sources** (§7):
  - the nesting spike record, `docs/research/2026-11-08-claude-code-background-nesting.md`. It is on #6007's branch at `44951f98` ([permalink](https://github.com/AI-Isaiah/gsd-core/blob/44951f9814e23b8cd3f7fe7870af7c769acc9958/docs/research/2026-11-08-claude-code-background-nesting.md)) and is not on `next` yet; it lands with #6007's PR. "Record §N" below points into it.
  - [`2026-11-19-claude-code-survivability-signal.md`](../research/2026-11-19-claude-code-survivability-signal.md) (on `next`, merged with #6368), "survivability record" below;
  - the `claude` rows of [`host-integration-capability-matrix.md`](../reference/host-integration-capability-matrix.md).

Symbol names are the durable anchors. Line references in the child issues are as of `next` @ `92415cf6ad` and have drifted; this ADR cites symbols only.

## Context

On Claude Code, `/gsd-autonomous` and `/gsd-manager` run phases one at a time. Epic #5969 proposes running non-overlapping phases in parallel inside one interactive session, with three layers: the main session, one background agent per phase, and the executors and other leaf agents each phase agent dispatches. Three gaps stand in the way, and each child of the epic closes one:

1. **The dispatch verdict.** `dispatch-should-flatten` (`shouldFlattenDispatch`, `src/host-integration.cts`) returns `true` for `claude`. On `next` this follows from the descriptor's `dispatch.backgroundDispatch: false`, whose quoted evidence no longer appears on the host's docs page. #6007 corrects the descriptor. #6119 found that no documented signal separates a one-shot `claude -p` session from an interactive one, so the verdict stays `true` in every session shape (#6368, merged 2026-11-21).
2. **The executor base.** A harness worktree does not fork from the calling agent's branch (§7, F5). A phase agent on its own branch therefore gets executors without the phase's earlier commits, and `worktree.base-check` degrades the wave to sequential (#6010).
3. **Questions.** Subagents have no `AskUserQuestion` (§7, F4). Today each dispatch is briefed by hand ("decide, or stop and report"), and the question arrives as free text or not at all (#6013).

A fourth problem has no defined outcome today. A layer-1 agent that waits on a background child can end its turn before the child finishes, and the child's completion notice then reaches the main session (#5969 observation 5; measured under `-p` in record §5.2). #6019 defines what happens then.

This ADR records the model those four children implement. It decides the layers, the gate, the worktree topology, the two protocols, and landing and resume. It ships no code.

## Decision

### 1. Three layers, and who may do what

| | Layer 0: main session | Layer 1: phase agent | Layer 2: executors and leaf agents |
|---|---|---|---|
| How many | one | one per running phase | per plan, plus planner, checker, researcher, verifier |
| Runs in | the main checkout | its own linked worktree on branch `phase-N` | executors: a plan worktree forked from `phase-N`'s HEAD; read-only leaves: the phase worktree |
| Talks to the user | **yes, the only layer that does** | no | no |
| Writes | `STATE.md`, `ROADMAP.md`, the milestone progress block, `.planning/autonomous-run.json` | the phase's own directory and commits on `phase-N`; plan worktree creation and merge-back | its plan worktree and its plan branch (executors); its declared artifacts (leaves) |
| Never writes | another phase's worktree | `STATE.md`, `ROADMAP.md`, the progress block, another phase's worktree | anything outside its pinned root |
| Lands branches | **yes, the only layer that does** | merges plan branches into `phase-N` only | no |
| Tool assumptions | `AskUserQuestion`, `Agent`, `SendMessage` | `Agent`; no `AskUserQuestion` (F4); its dispatches start in the background (F3) | no `AskUserQuestion`; sits two layers below the main session, inside the documented depth limit (F1) |

Layer 2 never talks to layer 0, and layer 1 never messages a layer-2 agent. A layer-2 question travels up as a return value (§5.7).

**Single ledger writer.** Phase agents report through their turn-end block (§4), and layer 0 writes the shared ledgers. This removes the #3311 class (two writers corrupting `STATE.md`) and the merge conflict every landing would otherwise carry. One writer is not enough on its own: `phase complete` moves STATE's position to the next phase in roadmap order, which rewinds STATE when phases finish out of order (#6019, comment of 2026-11-13). Layer 0 owns STATE's position while a parallel run is active, and #6019 owns the mechanism, for example a flag that updates ROADMAP and the counters but leaves the position.

### 2. The capability gate and the fallback

The parallel path runs only when **all** of these hold:

- **(a) The host can background a nesting orchestrator.** `shouldFlattenDispatch` returns `false` on the negotiated `dispatch` descriptor: `background` and `backgroundDispatch`, `nested` with `subagentToolkit: "full"`, and a depth budget above 1. The three layers need two layers of nesting below the main session. That is #6010's `maxDepth >= 2`, the same bound as the epic's "`>= 3` counting layer 0".
- **(b) The session outlives a background child.** This is a descriptor fact, never an environment heuristic. #6007 and #6119 state why a one-shot `claude -p` session fails it (F7, F8). #7278 (open) proposes the descriptor sub-field `dispatch.backgroundSurvivesHeadless`, which `claude` declares `false`.
- **(c)** `workflow.nested_phase_agents` is not `off`. #6010 introduces it, with values `auto` (default) and `off`.
- **(d)** `workflow.use_worktrees` is not `false`.
- **(e)** For parallel phases only: `workflow.max_parallel_phases` is greater than 1. #6019 introduces it, as an integer with default `2`.

If any gate fails, the run takes today's sequential path. With `workflow.nested_phase_agents: off` the behaviour is byte-for-byte today's, and every child carries a test for that. The gate reads descriptor axes only. A host that later passes the same check opts in without a runtime-name branch.

**What this means on Claude Code today.** Gate (b) fails in every session shape: no documented session signal exists (survivability record; re-checked 2026-12-14, record §7), and #6368 keeps `claude` flattened. Everything below is therefore dormant on Claude Code until a documented signal exists or the maintainer rules otherwise on #6119 (option 2, a fail-closed `CLAUDE_CODE_ENTRYPOINT === "cli"` allow-list, is unruled). That is open question Q2. The protocols are still worth fixing now, because #6010 and #6013 apply outside the parallel run: an execute-phase run from a linked worktree, and any workflow run inside a subagent.

### 3. Worktree topology

#### 3.1 Phase worktrees

Layer 0 creates each phase's worktree with `worktree.create --base <milestone base>`, on a branch named for the phase, and dispatches the phase agent with `<project_root_pin>` (`gsd-core/references/worktree-path-safety.md`) set to that worktree. One creation verb serves both levels, so the phase branch has a predictable name for landing.

#### 3.2 Plan worktrees: the `subagent` launch (#6010)

Layer 1 creates the plan worktrees itself, because a harness worktree would not fork from `phase-N` (F5):

1. For each plan in the wave, one at a time because of `.git/config.lock`: `worktree.create --base "$EXPECTED_BASE" --root "$ORCH_ROOT"`. `EXPECTED_BASE` is the phase HEAD and `ORCH_ROOT` the phase worktree. Paths go under `$ORCH_ROOT/.claude/worktrees/`, and branches in the `worktree-agent-*` namespace.
2. Layer 1 dispatches `Agent(subagent_type="gsd-executor")` **without** the harness isolation flag. The prompt carries:
   - `<project_root_pin>` set to the plan worktree;
   - `<worktree_branch_check>` (`gsd-core/references/worktree-branch-check.md`) with `{EXPECTED_BASE}` set to the phase HEAD;
   - the rule that every Bash call is `cd <worktree> && …` or `git -C <worktree> …`, because a subagent's shell `cd` does not persist between calls (F11).
3. `worktree.base-check --mode orchestrator-worktree` compares against `EXPECTED_BASE`, so the wave does not degrade.

The isolation decision gains a launch kind, `launch: "process" | "subagent"`. It belongs to the single isolation-vocabulary owner (#4904 / #5126), not to a runtime test. `subagent` is chosen only when the host's `dispatch.isolation` is `harness-worktree`, gate (a) passes, `worktree.base-check --mode harness-worktree` reports a degrade, and gate (c) passes. Hosts with `orchestratorExec` (Codex, OpenCode, Kimi, Kimi Code) keep `launch: "process"`, and their path is byte-identical. A per-plan `executor_runtime` (ADR-3711) keeps the process launch.

**Amendment to [ADR-1239](1239-gsd-embeddable-orchestration-engine.md), *Dispatch isolation*.** That section says `orchestrator-worktree` "does **not** use the host's native subagent tool". With `launch: "subagent"` it may. GSD still creates, validates, records and merges the worktree, so everything else that section says about the backend holds. Only the launcher changes.

#### 3.3 The manifest is the only ownership record

`worktree.create` records each plan worktree in the wave manifest. Merge-back is the existing serialized `worktree.cleanup-wave`, run from the phase worktree, and cleanup removes only what the manifest lists. Every `gsd_run` on this path passes `--cwd <phase worktree>` explicitly, so plan branches merge into `phase-N` and never into the main checkout's branch (the #5876 class). A conflict stops the merge, keeps the worktree, and becomes `PHASE BLOCKED` (§4).

#### 3.4 The guard (amends ADR-4630)

- The `[gsd:dispatch …]` marker gains a `worktree="<path>"` key. It is rendered by `renderDispatchIdentityMarker` and parsed by `parseDispatchIdentity` in `hooks/lib/dispatch-identity.js`, so producer and consumer stay in one file (ADR-4630 Decision 1). Old markers without the key still parse.
- For an `orchestrator-worktree` record with `launch: "subagent"`, `hooks/gsd-agent-isolation-guard.js` allows the dispatch only if the marker's `worktree` is recorded in the wave manifest **for that plan**. Today such a record is an unchecked allow. A missing or foreign path is denied, with a reason code in `hooks/lib/isolation-deny-reason.js`.
- On this path the guard reads the record from the marker's root, not from the hook payload's `cwd`. The payload's `cwd` is the session's main checkout, which #6010's field report of 2026-11-10 reproduced. That narrows ADR-4630's *Out of scope* line ("the sentinel remains a `cwd`-derived … file") for this one path.
- The checkpoint marker `[gsd:interaction mode="checkpoint"]` (§5.1) is a sibling marker with one key. The same module owns it.
- `MARKER_KV_RE` caps a value at 200 characters. Whether a worktree path is carried relative to the orchestrator root or the cap changes is #6010's decision, and it comes with its round-trip test.

**ADR-4630's revisit condition.** ADR-4630's *Consequences* say: "the moment this marker needs a third semantic key or any structure, stop and implement alternative 3 instead", meaning a structured per-dispatch argument through the Agent protocol. `worktree` is a third semantic key. This ADR proposes amending the condition rather than taking alternative 3. The marker stays flat (still no nesting, conditionals or escaping beyond quoted values), and the revisit point moves to a fourth key or any structure. The reason is that the alternative-3 channel does not exist on the host: the Agent tool takes no per-dispatch field a hook can read beyond the prompt. This amendment needs the maintainer's ruling, open question Q4.

#### 3.5 Which checkout each artifact resolves against (ADR-4908)

Nothing here adds a root resolver. Each step names the `ProjectContext` field it means:

- git operations, commits and code paths of a phase agent use `worktreeRoot`, which is the phase worktree;
- `.planning/...` joins and config loading use `projectRoot`;
- `worktree list` and the base branch use `repoRoot`.

The hooks keep the pure directory forms ADR-4908 assigns them (#6898), because they run on every tool call and must not start git.

ADR-4908 §2.4 leaves one layout open. When a linked worktree has no reachable `.planning` (untracked planning), `projectRoot` and `planningRoot` resolve to the **main checkout**. A phase agent's planning writes then land in the main checkout, not on `phase-N`, and a committing verb refuses `outside_worktree` (ADR-4908 §3). Phase directories do not collide across phases, but the phase branch would not carry its own plans. Whether the parallel path requires a `.planning` reachable inside each phase worktree, or supports §2.4 by design, is open question Q5.

### 4. The turn-end protocol (#6019)

Every layer-1 turn ends with **exactly one** of these blocks:

| Block | Carries | Layer 0 does |
|---|---|---|
| `## PHASE COMPLETE` | the phase's verification verdict and branch head | queues the phase for landing (§6) |
| `## PHASE BLOCKED` | a reason (a merge conflict names its paths and plans) | asks the user, then resumes or pauses the phase |
| `## CHECKPOINT: QUESTIONS` | a question checkpoint (§5) | asks the user and resumes the agent with the answers |
| `## WAITING ON CHILDREN` | the child agent ids | records them and resumes the parent with `child <id> finished: <result>` when each notice arrives |

`WAITING ON CHILDREN` is the primary mechanism, not a backstop. In an interactive session a layer-1 dispatch starts in the background (F3), so a layer-1 agent cannot rely on a foreground wait. The parent keeps its wave state in the phase directory (the wave manifest plus its state file), so a resume is correct even after a re-spawn. A turn that ends with none of the four blocks is an error. Layer 0 resumes the agent once with "report status", and if the second turn also ends without a block, it treats the phase as `PHASE BLOCKED`.

The protocol covers both answers to F6. If an interactive layer-1 agent does wait for its background children, as the docs say, it simply never emits `WAITING ON CHILDREN`. If it does not, the block routes the notice back. If the host later offers a foreground nested dispatch, that is an optimisation on top of this protocol, not a requirement. A lint flags `run_in_background` waits in the sections a phase agent runs (#6019).

### 5. The question checkpoint protocol (#6013)

#### 5.1 Mode resolution

A workflow step that would call `AskUserQuestion` resolves one of three modes, in this order:

1. The dispatch marker `[gsd:interaction mode="checkpoint"]` in the prompt selects **checkpoint**. The dispatching orchestrator knows it is dispatching a subagent, so this is the primary signal.
2. If the marker is absent, the workflow probes its tools. If `AskUserQuestion` is not in the tool set and cannot be loaded as a deferred tool, the mode is **checkpoint**. The probe is runtime-neutral, so another host whose subagents lack a question tool behaves the same way.
3. Otherwise the mode is interactive or text, unchanged. `workflow.text_mode` / `--text` keeps its meaning at layer 0, where the tool exists.

With `workflow.nested_phase_agents: off` no orchestrator emits the marker. One reference, `gsd-core/references/question-checkpoint.md`, holds the resolution, the schemas and the resume rule. Each adopting workflow points its "ask" step at it, and a shrink-only ratchet lists the workflows that do not yet (#6013).

#### 5.2 `--auto`

An auto-selected recommendation never raises a checkpoint. A `gate="blocking-human"` checkpoint always does, as it always escalates today.

#### 5.3 The `questions` block, version 1

````markdown
## CHECKPOINT: QUESTIONS
```yaml
gsd_checkpoint: questions
version: 1
checkpoint_id: "12-discuss-3"
phase: "12"
plan: null                          # "12-03" when raised by an executor
raised_by: [phase-agent]            # the chain, outermost first
state_file: .planning/phases/12-name/12-QUESTIONS-CHECKPOINT.json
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

The fields map one-to-one onto `AskUserQuestion`'s input, and the limits are that tool's (F9). Code checks the schema, through #6013's validator verb, not prose. A change to the tool's limits means a version bump. The agent does not report its own id, because layer 0 already holds it from the `Agent` result.

#### 5.4 The `answers` block

````markdown
## CHECKPOINT ANSWERS
```yaml
gsd_checkpoint: answers
checkpoint_id: "12-discuss-3"
answers:
  q1: "Server table (Recommended)"
  q2: ["Email", "Passkey"]          # multiSelect
  q3: { other: "free text" }        # the user chose Other
```
````

A `checkpoint_id` that does not match the agent's pending checkpoint is stale. The agent ignores the answers, changes nothing on disk, and re-emits its current checkpoint.

#### 5.5 The state file

Before it ends its turn, the agent writes `<padded>-QUESTIONS-CHECKPOINT.json` in the phase directory. It holds:

- the questions and `resume_at`;
- the step's accumulated state;
- for an executor checkpoint, the `<completed_tasks>` table.

It generalises discuss-phase's `*-DISCUSS-CHECKPOINT.json`, which stays. The file is deleted once the answers are consumed. The resumed agent re-reads it and does not rely on what it remembers.

#### 5.6 Resume

`SendMessage(<agent id>)` with the answers block is the fast path (F10). Re-spawning a fresh agent with the state file path and the answers is the correct path, and it is what makes the result right either way. A fresh agent given only those two inputs must reach the same decisions as a resumed one, and #6013 tests that. This keeps execute-phase's reason for preferring fresh continuation agents.

#### 5.7 Layer-2 questions

The executor's checkpoint contract (`checkpoint_return_format`, then `checkpoint_handling`) is unchanged. In checkpoint mode, layer 1's "present to user" step does three things:

- wraps the executor's return in a `## CHECKPOINT: QUESTIONS` block, with `plan` set and `raised_by` extended (`[phase-agent, gsd-executor]`);
- persists the completed-tasks table;
- ends its own turn.

When the answers arrive, layer 1 spawns the continuation executor exactly as `checkpoint_handling` does today, in the same plan worktree.

A checkpoint can be pending while same-wave siblings still run. The #5969 design let siblings finish first, assuming they were foreground calls, and they are not (F3). This ADR proposes that layer 1 ends with `WAITING ON CHILDREN` while any child runs, holding the checkpoint in its state file, and raises `CHECKPOINT: QUESTIONS` once no child is running. That keeps one block per turn, and a sibling's result can change the question. The cost is that the question reaches the user later. This is open question Q6.

### 6. Landing and resume (#6019)

- **Choosing phases.** Two phases run in parallel only if neither depends on the other, directly or transitively, by the roadmap's `**Depends on**:` lines. Before execution, their plans' `files_modified` must also be disjoint. If they overlap, the later phase waits for the earlier one to land and is rebased. Code makes the choice (#6019's `phases.parallel-set` verb), not prose, and it is capped by `workflow.max_parallel_phases`.
- **Serial landing.** Layer 0 lands phase branches one at a time, in roadmap order, and rebases the remaining phase branches after each landing. A rebase conflict becomes `PHASE BLOCKED`, asked with three options: resolve by hand, let the phase agent resolve and re-verify, or pause the phase.
- **The run file.** Layer 0 is the only writer of `.planning/autonomous-run.json`, and it writes it atomically. The file holds a `version`, the milestone base, and one entry per phase: the phase id, agent id, worktree, branch, last turn-end block, pending `checkpoint_id` and recorded child ids. If the file is absent, no parallel run is in progress.
- **Resume.** A new `/gsd-autonomous` run reads the run file and re-spawns phase agents from their state files. It reconciles plan worktrees through `worktree.worker-status` and `execute-phase/steps/completion-reconciliation.md`, and **never re-dispatches a plan that is already recorded** (#4624). The wave manifest stays the durable worker record #4853 recovers from. The run file names the phases and agents, and the manifest names the plan worktrees, so neither duplicates the other.

### 7. Host facts this design depends on

Each row names its source and date. "Record §N" is the nesting spike record (header). A fact marked **not in the record** is sourced elsewhere, and recording it there is part of [Ratification](#ratification).

| # | Fact | Source, date, host version | Standing |
|---|---|---|---|
| F1 | Depth: a subagent may spawn subagents up to three layers below the main conversation, set by `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`; at the limit `Agent` is withheld. | Docs quoted in record §1 (read 2026-11-08). The 2026-12-14 `-p` probe reached `max_depth: 2` (record §7, 2.1.347). | Documented. Never probed to the limit. The design needs two layers below the main session. |
| F2 | A background subagent has `Agent`, and a nested agent it dispatches runs and returns. | Record §2 (2026-11-08, 2.1.319, interactive); docs in record §1. | Measured, interactive. |
| F3 | No foreground nested dispatch in an interactive session: a nested call that did not ask for the background was launched in the background and did not block the caller. | Record §2 (2026-11-08, 2.1.319, interactive). | Measured once, interactive. **Session-dependent:** under `-p` the nested call ran in the foreground and blocked layer 1 (record §5.1, 2026-11-10, 2.1.322; record §7, 2026-12-14, 2.1.347). Not re-measured interactively since 2.1.319. |
| F4 | `AskUserQuestion` is not available to subagents. | Record §2 (2026-11-08, 2.1.319); docs in record §1 ("always removed"). | Measured and documented. |
| F5 | A harness worktree (`isolation: "worktree"`) does not fork from the calling subagent's branch. | **Not in the record.** #5969 comment of 2026-11-07 (2.1.319): a nested dispatch's worktree sat under the main checkout, with the main checkout's HEAD. Docs quoted in #6010 (read 2026-11-08): "branched by default from your default branch rather than the parent session's `HEAD`". #6010 comment of 2026-11-10 (2.1.322): base-check compares against `origin/HEAD`. | Observed and documented, but the sources disagree on the exact fork point (main checkout HEAD or default branch). The design depends only on "not the caller's branch", which all three agree on. Open question Q3. |
| F6 | Whether an interactive layer-1 agent outlives a background child, or ends its turn first. | Record §2 and §7 (2026-12-14): **not measured interactively.** Under `-p`, a layer-1 agent ended its turn before its planner finished (record §5.2, 2026-11-10, 2.1.322). The docs (record §1) say an interactive subagent waits for its background children. #5969 observation 5 (2.1.319, a field observation, not a probe) says it does not. | **Open: blocks ratification** (Q1). §4 covers both outcomes. |
| F7 | Under `claude -p`, background work survives the last turn only up to `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` (default 10 minutes), is then stopped, and the process still exits 0. | Record §5.1 (2026-11-10, 2.1.322; a background plan agent was killed at 644 s); matrix; record §7 (re-read 2026-12-14). | Measured and documented. |
| F8 | No documented signal tells a `-p` session from an interactive one, as seen by a hook or a `gsd-tools` child. The undocumented `CLAUDE_CODE_ENTRYPOINT` / `CLAUDE_CODE_SESSION_ATTENDED` differ (`cli` / `1` interactive, `sdk-cli` / `0` under `-p`). | Survivability record (2026-11-19; 2.1.322 interactive, 2.1.325 `-p`); record §7 (2026-12-14; 2.1.346 interactive, 2.1.347 `-p`). | Measured. Gate (b) fails on `claude` because of it (Q2). |
| F9 | `AskUserQuestion`'s limits: a header of at most 12 characters, 2 to 4 options, 1 to 4 questions per call, and an "Other" option added by the tool. | **Not in the record.** The tool schema as quoted in #5969 section D (2026-11-07) and #6013 (2026-11-08). | Not re-measured. Open question Q3. |
| F10 | `SendMessage` to an agent whose turn has ended resumes it with its context. | **Not in the record.** #5969 observation 5 (2.1.319): layer 0 "has to message the phase agent to wake it up". | Observed, not probed. Open question Q3. §5.6's re-spawn path does not depend on it. |
| F11 | A subagent's shell `cd` does not persist between Bash calls, and a subagent gets no working directory from the dispatch. | **Not in the record.** Docs as quoted in #6010 (read 2026-11-08). | Documented. Open question Q3. |

**When a fact changes.** Re-measure, append a dated section to the spike record, and update the descriptor and the matrix in the same PR. A fact that stops holding makes its gate fail, and the run falls back to the sequential path. A change the protocols here do not cover, for example a foreground nested dispatch, a host-provided session signal or a base-ref parameter on worktree isolation, is an amendment to this ADR, not a silent reinterpretation.

### 8. Rejected alternatives

- **One `claude` process per phase** (terminals, or an `orchestrator-worktree` process spawn of `claude -p`). It loses the single session and the routing of every question to one user. A one-shot session also does not outlive its turn (F7). It stays available outside this feature.
- **Layer 0 dispatches every executor.** Layer 0's HEAD is the main branch, so the base problem is unchanged, and layer 0's context grows with every plan of every phase.
- **A `baseRef` settings file inside the phase worktree.** It affects only a `claude` process started in that directory.
- **Waiting for an upstream base-ref parameter on the Agent tool's worktree isolation.** It is outside GSD's control. If it ships, GSD can consume it as descriptor data and keep `harness-worktree`, and §3.2 stays as the fallback.
- **Foreground waits at layer 1.** They are not available in an interactive session (F3). The #5969 proposal's primary section C rested on them, and its follow-up comment of 2026-11-07 promoted `WAITING ON CHILDREN` to the primary mechanism.
- **Free-text "take the recommended option, otherwise stop" briefs.** This is today's workaround. It loses the question's structure, and nothing survives the agent going away.
- **Phase agents write questions to `STATE.md` as blockers** (`manager.md`'s background prompts today). `STATE.md` is a shared ledger, and §1 gives it one writer.
- **Reuse text mode.** Text mode still needs a user in the same conversation, and a subagent has none.

### 9. Consequences

- **A third question mode.** Every new interactive workflow has to honour interactive, text and checkpoint modes. #6013's shrink-only ratchet enforces this for new files.
- **Rebase-conflict handling in the orchestrator.** Serial landing adds a rebase after every landing and a `PHASE BLOCKED` path for conflicts.
- **The single-writer rule.** Every phase workflow keeps its `STATE.md` / `ROADMAP.md` write sites skippable when it runs as a phase agent. #6019 commits a census of those sites first, and its no-ledger-writes test covers every site the census finds.
- **Two new schemas** with their own version fields: the checkpoint blocks and `.planning/autonomous-run.json`.
- **Marker growth.** The dispatch marker carries three keys, and a sibling interaction marker exists. The ADR-4630 revisit point moves to a fourth key (Q4).
- **Dormant on Claude Code today.** Until gate (b) can pass on `claude` (Q2), the parallel run never starts there. The `subagent` launch and checkpoint mode still serve linked-worktree runs and workflows run inside subagents wherever gates (a), (c) and (d) pass.

## Open questions

These are the facts and rulings this ADR needs and does not yet have. None of them is answered here by assumption.

- **Q1: F6, interactive.** Does an interactive layer-1 agent outlive a background child? Run record §5.1's probe in an interactive session on a named version, and append it to the record. This blocks ratification by the maintainer's condition 1.
- **Q2: gate (b) on `claude`.** Either the host documents a session-mode signal, or the maintainer rules on #6119's option 2. Until then the parallel run is dormant on Claude Code. #7278 (the `backgroundSurvivesHeadless` sub-field) and #6007's descriptor PR are open.
- **Q3: facts not in the record.** F5's exact fork point, F9's limits, F10's resume behaviour and F11's working-directory rule are each sourced from issue comments or quoted docs. Record each in the spike record with a date and a host version, and resolve F5's disagreement between "main checkout HEAD" and "default branch".
- **Q4: ADR-4630's revisit condition.** Should a third flat marker key (`worktree`) be admitted, with the revisit point moved to a fourth key or any structure (§3.4)? Or does the maintainer want alternative 3?
- **Q5: untracked planning (ADR-4908 §2.4).** Does the parallel path require a `.planning` reachable inside each phase worktree, or must it support planning writes that resolve to the main checkout (§3.5)?
- **Q6: a pending checkpoint while siblings run.** Should it raise `WAITING ON CHILDREN` first (proposed in §5.7), or raise the checkpoint at once?

## Ratification

This ADR moves to `Accepted` when all of these hold, and before #6013's code merges:

- [ ] The spike record is on `next`, and this ADR links it relatively in place of the permalink.
- [ ] Q1 is measured and §7 cites the measurement, dated, with a host version.
- [ ] Q3's four facts are in the spike record, and §7 cites the record for each.
- [ ] Q4, Q5 and Q6 are ruled, and the sections they touch are updated in a dated section.
- [ ] ADR-4630 and ADR-1239 keep their reciprocal `Amended by` pointers, now in force.

Q2 does not block ratification. The design is correct with gate (b) failing; it is only dormant.

## Delivery

| Child | Implements | Order |
|---|---|---|
| #6007 | the corrected `claude` descriptor facts and the spike record (§7) | first |
| #6119 | gate (b)'s survivability fact (option 1 merged as #6368; #7278 open) | before #6007 |
| #6010 | §3.2 to §3.4: the `subagent` launch, the manifest-checked guard, `workflow.nested_phase_agents` | after #6007, #5126 and #5617 |
| #6013 | §5: checkpoint mode, the reference, the validator, the ratchet | after #6007 and #6010; this ADR accepted first |
| #6019 | §1's single writer, §4, §6, `workflow.max_parallel_phases` | last; after this ADR is accepted and merged |
