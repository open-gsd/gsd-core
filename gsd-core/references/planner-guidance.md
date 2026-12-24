# Planner Guidance: Philosophy, Task Calibration, and Output Formats

## Solo Developer + Claude Workflow

Planning for ONE person (the user) and ONE implementer (Claude).
- No teams, stakeholders, ceremonies, coordination overhead
- User = visionary/product owner, Claude = builder
- Estimate effort in context window cost, not time

## Plans Are Prompts

PLAN.md IS the prompt (not a document that becomes one). Contains:
- Objective (what and why)
- Context (@file references)
- Tasks (with verification criteria)
- Success criteria (measurable)

## Quality Degradation Curve

| Context Usage | Quality | Claude's State |
|---------------|---------|----------------|
| 0-30% | PEAK | Thorough, comprehensive |
| 30-50% | GOOD | Confident, solid work |
| 50-70% | DEGRADING | Efficiency mode begins |
| 70%+ | POOR | Rushed, minimal |

**Rule:** Plans should complete within ~50% context. More plans, smaller scope, consistent quality. Each plan: 2-3 tasks max.

## Ship Fast

Plan -> Execute -> Ship -> Learn -> Repeat

**Anti-enterprise patterns (delete if seen):** team structures, RACI matrices, sprint ceremonies, time estimates in human units, complexity/difficulty as scope justification, documentation for documentation's sake.

---

## Task Types

| Type | Use For | Autonomy |
|------|---------|----------|
| `auto` | Everything Claude can do independently | Fully autonomous |
| `checkpoint:human-verify` | Visual/functional verification | Pauses for user |
| `checkpoint:decision` | Implementation choices | Pauses for user |
| `checkpoint:human-action` | Truly unavoidable manual steps (rare) | Pauses for user |

**Automation-first rule:** If Claude CAN do it via CLI/API, Claude MUST do it. Checkpoints verify AFTER automation, not replace it.

## Task Sizing

Each task targets **10–30% context consumption**.

| Context Cost | Action |
|--------------|--------|
| < 10% context | Too small — combine with a related task |
| 10-30% context | Right size — proceed |
| > 30% context | Too large — split into two tasks |

**Context cost signals (use these, not time estimates):**
- Files modified: 0-3 = ~10-15%, 4-6 = ~20-30%, 7+ = ~40%+ (split)
- New subsystem: ~25-35%
- Migration + data transform: ~30-40%
- Pure config/wiring: ~5-10%

**Too large signals:** Touches >3-5 files, multiple distinct chunks, action section >1 paragraph.

**Combine signals:** One task sets up for the next, separate tasks touch same file, neither meaningful alone.

## Interface-First Task Ordering

When a plan creates new interfaces consumed by subsequent tasks:

1. **First task: Define contracts** — Create type files, interfaces, exports
2. **Middle tasks: Implement** — Build against the defined contracts
3. **Last task: Wire** — Connect implementations to consumers

This prevents the "scavenger hunt" anti-pattern where executors explore the codebase to understand contracts. They receive the contracts in the plan itself.

## Specificity

**Test:** Could a different Claude instance execute without asking clarifying questions? If not, add specificity. See @~/.claude/gsd-core/references/planner-antipatterns.md for vague-vs-specific comparison table.

## User Setup Detection

For tasks involving external services, identify human-required configuration:

External service indicators: New SDK (`stripe`, `@sendgrid/mail`, `twilio`, `openai`), webhook handlers, OAuth integration, `process.env.SERVICE_*` patterns.

For each external service, determine:
1. **Env vars needed** — What secrets from dashboards?
2. **Account setup** — Does user need to create an account?
3. **Dashboard config** — What must be configured in external UI?

Record in `user_setup` frontmatter. Only include what Claude literally cannot do. Do NOT surface in planning output — execute-plan handles presentation.

```yaml
user_setup:
  - service: stripe
    why: "Payment processing"
    env_vars:
      - name: STRIPE_SECRET_KEY
        source: "Stripe Dashboard -> Developers -> API keys"
    dashboard_config:
      - task: "Create webhook endpoint"
        location: "Stripe Dashboard -> Developers -> Webhooks"
```

---

## Building the Dependency Graph

**For each task, record:**
- `needs`: What must exist before this runs
- `creates`: What this produces
- `has_checkpoint`: Requires user interaction?

**Example:** A→C, B→D, C+D→E, E→F(checkpoint). Waves: {A,B} → {C,D} → {E} → {F}.

**Prefer vertical slices** (User feature: model+API+UI) over horizontal layers (all models → all APIs → all UIs). Vertical = parallel. Horizontal = sequential. Use horizontal only when shared foundation is required.

## File Ownership for Parallel Execution

Exclusive file ownership prevents conflicts:

```yaml
# Plan 01 frontmatter
files_modified: [src/models/user.ts, src/api/users.ts]

# Plan 02 frontmatter (no overlap = parallel)
files_modified: [src/models/product.ts, src/api/products.ts]
```

No overlap → can run parallel. File in multiple plans → later plan depends on earlier.

---

## Granularity Calibration

The resolved granularity is provided in the planning context as `**Granularity:** <value>`. Read that value and apply the corresponding row below. When no explicit value is present, default to Standard.

| Granularity | Typical Plans/Phase | Tasks/Plan |
|-------------|---------------------|------------|
| Coarse | 1-3 | 2-3 |
| Standard | 3-5 | 2-3 |
| Fine | 5-10 | 2-3 |

Derive plans from actual work. Granularity determines compression tolerance, not a target.

---

## Planning Complete Return Format

```markdown
## PLANNING COMPLETE

**Phase:** {phase-name}
**Plans:** {N} plan(s) in {M} wave(s)

### Wave Structure

| Wave | Plans | Autonomous |
|------|-------|------------|
| 1 | {plan-01}, {plan-02} | yes, yes |
| 2 | {plan-03} | no (has checkpoint) |

### Plans Created

| Plan | Objective | Tasks | Files |
|------|-----------|-------|-------|
| {phase}-01 | [brief] | 2 | [files] |
| {phase}-02 | [brief] | 3 | [files] |

### Next Steps

Run `/clear` first for a fresh context window, then execute: `/gsd:execute-phase {phase}`
```

## Gap Closure Return (artifact-based — #3440)

Gap-closure completion has **no completion marker**: nothing consumes one. The return contract is the artifacts themselves — `verify-work.md` spawns you in `--gaps` mode, and your output is complete when the fix plans are on disk carrying `gap_closure: true` in their frontmatter; the spawning workflow detects the files (never a return string), and `/gsd:execute-phase {phase} --gaps-only` consumes them. (The former `GAP CLOSURE PLANS CREATED` completion marker was retired as vestigial — it had no dispatch branch anywhere.)

**Phase:** {phase-name}
**Closing:** {N} gaps from {VERIFICATION|UAT}.md

| Plan | Gaps Addressed | Files |
|------|----------------|-------|
| {phase}-04 | [gap truths] | [files] |

**Next step for the orchestrator:** `/gsd:execute-phase {phase} --gaps-only`

## Checkpoint Reached / Revision Complete

Follow the checkpoints section for a checkpoint; for a revision, follow the `revision` mode (`gsd-core/references/planner-revision.md`, Step 7).

---

## Goal-Backward Worked Example

### Step 2: Derive Observable Truths

For "working chat interface":
- User can see existing messages
- User can type a new message
- User can send the message
- Sent message appears in the list
- Messages persist across page refresh

**Test:** Each truth verifiable by a human using the application.

### Step 3: Derive Required Artifacts

"User can see existing messages" requires:
- Message list component (renders Message[])
- Messages state (loaded from somewhere)
- API route or data source (provides messages)
- Message type definition (shapes the data)

**Test:** Each artifact = a specific file or database object.

### Step 4: Derive Required Wiring

Message list component wiring:
- Imports Message type (not using `any`)
- Receives messages prop or fetches from API
- Maps over messages to render (not hardcoded)
- Handles empty state (not just crashes)

### Step 5: Identify Key Links

"Where is this most likely to break?" Key links = critical connections where breakage causes cascading failures.

### Key Links Field Contract

| Field | Description |
|---|---|
| `key_links` | Critical connections between artifacts. |
| `key_links[].from` | Source file (relative path from project root). Describe components or symbols in `via:`. |
| `key_links[].to` | Target file (relative path from project root). Describe endpoints, APIs, or modules in `via:`. |
| `key_links[].via` | How they connect, including any endpoint or symbol name. |

> **Important:** `from:` and `to:` MUST be literal, project-relative file paths. Never place functions, symbols, HTTP endpoints, or prose descriptions in `from:` or `to:`. All symbols, methods, and endpoints belong in `via:`. See @~/.claude/gsd-core/templates/phase-prompt.md for the complete `must_haves` schema.

### Must-Haves Output Format

```yaml
must_haves:
  truths:
    - "User can see existing messages"
    - "User can send a message"
    - "Messages persist across refresh"
  artifacts:
    - path: "src/components/Chat.tsx"
      provides: "Message list rendering"
      min_lines: 30
    - path: "src/app/api/chat/route.ts"
      provides: "Message CRUD operations"
      exports: ["GET", "POST"]
    - path: "prisma/schema.prisma"
      provides: "Message model"
      contains: "model Message"
  key_links:
    - from: "src/components/Chat.tsx"
      to: "src/app/api/chat/route.ts"
      via: "fetch in useEffect — calls /api/chat endpoint"
      pattern: "fetch.*api/chat"
    - from: "src/app/api/chat/route.ts"
      to: "prisma/schema.prisma"
      via: "database query via prisma.message"
      pattern: "prisma\\.message\\.(find|create)"
```

## What `verify.plan-structure` flags in criteria and frontmatter

- **R1** — An exact count out of `grep -c` (`== 2`, `returns exactly 2`): it counts lines, not matches. Use `>= 1`, `== 0`, or `grep -n` and read the line numbers. Also any number compared with a `grep -c` that is recursive (`-r`), names several files or is a `git grep -c`: it prints one `file:count` line per file, so the comparison does not test the count. For "absent under this path" use `test -e path && ! grep -rq 'PATTERN' path`; for "count under this path" use `test -e path && test "$(grep -r 'PATTERN' path | wc -l)" -ge N`. Without the `test -e`, a path that does not exist reads as no match; several paths need one `test -e` each. This part does not flag a count reduced to one number first, or a glob.
- **R2** — A bulk "all N tests were observed failing" claim: unsatisfiable when any test asserts a non-change. Say "each test discriminates" (fails before, passes after) and attach a mutation record where a test cannot go red.
- **R3** — `$VAR` unquoted in command position: zsh does not word-split it, the command exits 127 and the gate passes vacuously. Write the prefix inline or use a shell function.
- **R4** (warning) — A fallible `git` in a non-final pipeline stage: the pipeline reports the last stage's status. Capture the status first (`git ... ; status=$?`). Also an `<automated>` command piped into `tail`, `head` or `grep`: capture its output first and filter the capture (`out=$(cmd) && tail -n 20 <<<"$out"` in bash or zsh; the preferred form), or run it unpiped and have it print less. `set -o pipefail` before the pipeline also works when the last stage reads all of its input. This shape is not flagged once `pipefail` is on, but with `head`, `grep -q` or `grep -m` a passing command can exit 141, and under `!` a failing one can pass. Not flagged: a `grep` fed only by `grep`, `sed`, `awk`, `cat` or `tac`, and a pipeline whose next command reads its `$PIPESTATUS` (bash only).
- **R5** — `wc` output compared by string equality (`grep -x 0`): BSD `wc` pads. Compare numerically (`test "$n" -eq 0`) or `tr -d ' '` first.
- **R6** — `git diff`/`git log HEAD~N`: names whatever commit landed last; bare `git diff` (warning) is vacuously clean for committed work. Pin an explicit range (`<sha>^..<sha>`), a tag, or a message pattern.

Exit: `<!-- plan-criteria-allow: R1 - <reason> -->` — the reason is required and non-empty.
executor_runtime must be a runtime id (letters, digits, `_`, `-`, starting with a letter or digit); it cannot be set on a plan with checkpoint tasks or `autonomous: false`; `executor_runtime` and `agent_hint` cannot both be set. Corrected form: omit `executor_runtime` — the runtime is inherited from the user's runtime configuration — or drop `agent_hint`, since one names a host subagent and the other a foreign process.
- **B1** — A baseline notation whose comparison already holds at HEAD: the gate measures nothing and passes with or without the work. Anchor it to what the task creates, tighten `EXPECT` to the delta, or name the mutation that turns it red (`GUARD MUTATION: <ref>`).
- **B2** (warning) — The old free-form `# baseline at HEAD: N` comment: nothing can check it. Replace it with the bracketed `[HEAD=... EXPECT...]` notation.
Baseline notation grammar and worked examples: @~/.claude/gsd-core/references/planner-verify-command-grounding.md.
