# Loop Hook Dispatch Contract

Generic reference for consuming the `--raw` JSON output of `: "${GSD_WS?}"; gsd_run loop render-hooks <point> ${GSD_WS:+--ws=${GSD_WS##* }}`
in any host-loop workflow. This document is point-agnostic — it applies to every loop
extension point (discuss:pre, discuss:post, plan:pre, plan:post, execute:pre, execute:wave:pre,
execute:wave:post, execute:post, verify:pre, verify:post, ship:pre, ship:post).

## Envelope shape

```json
{
  "point": "plan:pre",
  "activeHooks": [
    { "kind": "contribution", "into": "orchestrator", "fragment": { "inline": "..." } },
    { "kind": "step", "ref": { "skill": "my-skill" } },
    { "kind": "gate", "check": { "query": "..." }, "blocking": true, "onError": "skip" }
  ],
  "rendered": "...",
  "context": { "phase": "05", "phaseDir": ".planning/phases/05-widgets" }
}
```

`activeHooks` is an array of enabled hook entries for the named point. It is empty (or absent)
when no capability has registered an active hook at this point — treat that as a no-op.

`context` is additive and optional (#4030): present only when the caller passed `--phase
<token>` and it resolved to exactly one on-disk phase directory. It is the task-local phase
the render-hooks invocation was scoped to — **authoritative over recovery artifacts,
`STATE.current_phase` and artifact-order/mtime inference** for any dispatch below that needs
a phase, since `STATE.current_phase` is project lifecycle status, not a claim about this
invocation's scope, and the two diverge whenever one phase is being planned or verified
while another still executes. Absent `context` means `--phase` was omitted or dropped. A
drop appends a warning to `warnings` and sets the envelope's `phaseDrop` code; the
phase-argument table under `ref.command` maps each code to the phase argument. A dropped
token is never passed on.

## Dispatch rules by `kind`

### `contribution`

Inject `fragment.inline` verbatim into the context for the role named in `into`
(e.g. `orchestrator`, `planner`). Do not paraphrase — the text is the product.
`context` does not apply to a `contribution`: its fragment is injected as written, no handler is invoked, and nothing carries the phase.

**Where `into: code-reviewer` and `into: verifier` are delivered (#4790, #5984).** `into` is validated per
step, not per point, so a contribution is admitted at every point its step publishes but is delivered
only where a landing site reads it:

| `into` | Delivered at | Landing site | Not delivered at |
|---|---|---|---|
| `code-reviewer` | the review step's loop point (`execute:post`, or `execute:wave:post` per `workflow.code_review_point`) | `code-review.md`, and the `--auto` re-review in `code-review-fix.md` (#6915), appended to each `gsd-code-reviewer` prompt; both gather it with `code-review/steps/reviewer-rules.md` | `execute:pre`, `execute:wave:pre` |
| `verifier` | `execute:post` | `execute-phase/steps/verify-phase-goal.md` `verifier_dispatch`, appended to the `gsd-verifier` prompt after `${VERIFIER_SKILLS}` inside `<capability_verifier_rules>` | `execute:pre`, `execute:wave:pre`, `execute:wave:post` |
| `reviewer` | `review:pre` | `review.md` `build_prompt`, appended once to the shared prompt file every external reviewer lane reads, inside `<capability_reviewer_rules>` (#3997) | (the point is wired for contributions only; a `step` or `gate` there fails the registry build) |


A `verifier` contribution declared at a point not listed as delivered installs and renders in
`activeHooks` but is never inlined into a prompt; declare it at `execute:post`. Delivery is advisory: a failure
to render the point or parse the envelope leaves the prompt without the fragments and never blocks verification,
and a literal closing tag inside a fragment is escaped so it cannot end the block early. The verify step
(`verify:pre` / `verify:post`) stays orchestrator-only.

### `step`

Dispatch the referenced unit. Exactly one of `ref.skill`, `ref.agent`, or `ref.command` is set.

- `ref.skill` present → keep `activeHooks[].ref.skill` bare and dispatch it as
  `Skill(skill="gsd-${ref.skill}", args="<phase argument>${GSD_WS:+ ${GSD_WS}}")`: when the
  phase-argument table below gives a phase argument, `args` carries it and then the workstream
  (e.g. `args="${context.phase}${GSD_WS:+ ${GSD_WS}}"`). Otherwise `args` carries only the
  workstream (`args="${GSD_WS}"`, empty without `--ws`). Add whatever else that host's own
  dispatch already appends. The rendered `### Step N: skill:gsd-<name>` heading already
  displays that prefixed id. For example, in `### Step N: skill:gsd-<name> (<capId>)`, the
  invocable id is `gsd-<name>`; the `skill:` label and capability id are not part of it. Never
  apply another prefix to the rendered heading text.
- `ref.agent` present → dispatch via the Agent tool with `subagent_type` = `ref.agent`. If
  `context` is present, include `context.phase` / `context.phaseDir` in the agent's prompt so
  it operates on the task-local phase rather than inferring one. When it is absent, the
  phase-argument table below says which phase, if any, the prompt names.
  Its prompt carries `<workstream>GSD_WS="{GSD_WS}"</workstream>`.
  Before dispatching an agent, print the canonical liveness banner so users know silence
  is expected and do not kill a healthy agent:

  ```
  ◆ Spawning <agent>... (runs in a subagent — no output until it returns; expected, not a freeze)
  ```

- `ref.command` present → **validate it IN-CONTEXT first, before any shell use.** It comes
  from a capability manifest, which may be third-party. Check the value you read from
  `activeHooks` against `^[a-z][a-z0-9-]*( [a-z][a-z0-9-]*)*$` yourself — **never** by pasting
  it into a shell command to be tested there, because a value carrying a quote, `;`,
  `` ` ``, `$(`, or a newline would terminate the assignment and run as its own statement
  before any shell-side check could execute. A value that fails is a malformed manifest:
  record a warning, skip that hook, continue to the next entry. Only a value that has passed
  is run. The phase argument comes from the envelope, by this table (the same table
  serves `ref.skill` and `ref.agent`):

  | Envelope | Phase argument | Template under the comment |
  | --- | --- | --- |
  | `context` present | `context.phase` | `context present` |
  | no `context`, no `phaseDrop` | the host's `${PHASE_NUMBER}` if it binds one, else none | `context absent, host binds PHASE_NUMBER` |
  | `phaseDrop` is `UNRESOLVED`, `ARCHIVED`, `AMBIGUOUS` or `CONFIG_FAULT` | the host's `${PHASE_NUMBER}` | `context absent, host binds PHASE_NUMBER` |
  | `phaseDrop` is `ESCAPES_ROOT`, `DIR_MISMATCH`, `PHASE_DIR_ALONE` or `INVALID_TOKEN` | none | `context absent, no PHASE_NUMBER` |

  Before splicing any phase value into a command, check it in-context against
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; on a miss pass none. Never substitute an empty string
  for a missing token. Set `PHASE_NUMBER` in the command block to the value the table names:

  Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

  ```bash
  # you fill the placeholders from the envelope; give GSD_WS the value your render call used
  : "${GSD_WS?}"
  # context present
  gsd_run ${ref.command} --phase "${context.phase}" ${GSD_WS:+--ws=${GSD_WS##* }} --raw
  # context absent, host binds PHASE_NUMBER
  gsd_run ${ref.command} --phase "${PHASE_NUMBER}" ${GSD_WS:+--ws=${GSD_WS##* }} --raw
  # context absent, no PHASE_NUMBER
  gsd_run ${ref.command} ${GSD_WS:+--ws=${GSD_WS##* }} --raw
  ```

  Call sites that take the phase from an `init.*` query get no phase number for an ambiguous
  phase, so they pass no `--phase` and cannot report `AMBIGUOUS`. An `UNRESOLVED` warning at the
  first `discuss:pre` of a new phase is expected: its directory does not exist yet.

  `context.phaseDir` is not passed here — a capability that needs the directory, not just
  the token, resolves it itself from `--phase` the same way `init.*` does.

Wait for the result before continuing to the next hook or the next step.

**`supportsReviewerLanes` (optional, boolean).** A `step` entry may carry
`supportsReviewerLanes: true` alongside `ref` (#4209). A workflow opts a step into external
reviewer-lane dispatch by calling `: "${GSD_WS?}"; gsd_run review-lane dispatch-step --cap-id <capId> --point
<point> --explicit <slugs> ... ${GSD_WS:+--ws=${GSD_WS##* }}` — `dispatch-step` resolves its OWN active hook for `<point>` (via
`resolveActiveHooksForPoint`, the same in-process resolver `loop render-hooks` itself calls) and
checks whether `<capId>`'s hook carries this field before proceeding; the workflow does not
resolve or gate on the trait itself, only passes the two flags naming which step it is. When the
trait reads exactly `true`, `dispatch-step` routes through `dispatchReviewerLanes`, the one
interpreter in `src/reviewer-step-dispatch.cts` that reuses the existing reviewer-lane selection,
planning, and invocation machinery, so any explicitly selected reviewer lane also reviews the
same scope. Absent or `false` is inert: `dispatch-step` itself is a no-op (a non-boolean value is
rejected by `capability-validator.cjs` at load time, so it never reaches `dispatch-step` at all).
This is the only place a step opts into reviewer-lane support: a capability beyond `code-review`
reuses it by declaring the same trait on its own step and calling `dispatch-step` with
`--cap-id`/`--point`, with zero bespoke TRAIT-RESOLUTION code of its own. The workflow still owns
matching its own CLI flags against the reviewer-lane roster and assembling the evidence block
handed to its consolidator — those are NOT part of what this trait makes reusable.

A `step` is **advisory by construction**: it never blocks or redirects the host workflow —
that is what a `gate` is for. Each dispatch is best-effort; on error record a warning and
continue, honoring `onError`.

**Advisor pre-filter contribution (#4795).** The optional `advisor-prefilter` capability registers a `contribution` `into: orchestrator` at `verify:post` and `ship:pre`, gated by `workflow.advisor_prefilter` (default off). `verify-work.md` and `ship.md` inject it like any orchestrator contribution: the fragment tells the orchestrator to consult the session advisor tool once and to skip silently when the session has none. It never blocks and does not replace the reviewer subagents. `execute:*` publishes no `orchestrator` role, so the capability declares nothing there. See [ADR-4795](../../docs/adr/4795-advisor-prefilter-in-review-pipeline.md).

**A point whose workflow hand-rolls one `kind` does not implement this contract.** Several
host workflows historically matched a single hook (e.g. `execute:post` matched only
`ref.skill == "code-review"`), so any other step registered there was declared and silently
never run. When a workflow defers to this file, it dispatches **every** active `step` entry,
not one shape of one.

### `gate`

**Validate `check` before any shell use.** `check.query` and `check.predicate` come from a
capability manifest, which may be third-party — and `gates[].check` is **not** one of the
executable surfaces the install consent prompt discloses (`hooks`, command modules,
`mcpServers`, reviewer lanes), so a capability can be consented to as declarative-only and
still reach a shell through a gate. Normalize first, then validate: the registry declares query
ids in dotted form (`ui.plan-gate`, `verify.codebase-drift`) and `gsd_run check` accepts them by
turning each `.` into `-`, so replace every `.` with `-` in the query value you read from
`activeHooks`, then check that normalized value against
`^[a-z][a-z0-9]*(-[a-z0-9]+)*( [a-z][a-z0-9]*(-[a-z0-9]+)*)*$` yourself, IN-CONTEXT — **never** by
pasting it into a shell command to be tested there, because a value carrying a quote, `;`, a
`` ` ``, `$(`, or a newline would terminate the assignment and run as its own statement before
any shell-side check could execute. The normalized value is the one value you validate and the
one value you pass: wherever a workflow shows `${hook.check.query}`, write the normalized value.
A leading dot, a trailing dot or consecutive dots become a leading, trailing or doubled hyphen,
which the pattern rejects. A value that fails — or that passes but names no known check, which
`gsd_run check` rejects as an unknown check subcommand — is a malformed manifest: record a
warning, route it per the gate's `onError`, and do not run it. Pass `check.predicate` as a **single argv
element** for the same reason — never re-quote it into a shell string, where an apostrophe
would close the literal. This is the identical requirement `step` → `ref.command` carries
above; it was stated there and omitted here, which is the gap #3559 closed.

Evaluate `check` (one of `query`, `predicate`, or `agentVerdict`). Then honor `blocking`:

- `blocking: true` → if the check returns `block: true`, surface `check.message` to the user
  and stop the current step. Do not continue.
- `blocking: false` → advisory only; surface the message but continue regardless of outcome.

Honor `onError` if the check itself errors: `skip` means treat as non-blocking and continue;
`halt` means surface the error and stop. "Errors" means a non-zero exit from `gsd_run check ...`,
and that includes `69` (`UNAVAILABLE`, #5170): a gate verb exits `69` when it **could not look** at
its evidence, still printing the gate's usual JSON (its own fields name what could not be read, such
as `status: "unresolvable"`, `readError`, or `unreadable`). That JSON is not a verdict — do not act
on its `block`; route it by `onError` as a step-1 command failure. Exit `0` always means a
delivered verdict, a blocking one included (`block: true`): a gate verb never exits non-zero to say
"blocked".

## Empty / absent `activeHooks`

If `activeHooks` is absent, null, or an empty array, skip silently and continue to the next
step in the workflow. No output to the user is needed.

## The `execute:task` point (a different shape)

`execute:task` exists below wave granularity — it is evaluated once per task, inside the
`execute:wave:pre` / `execute:wave:post` bracket, immediately before that task's `read_first`
gate. It is **not** one of the 12 points documented above, does not appear in `steps` /
`contributions` / `gates`, and is never dispatched through `: "${GSD_WS?}"; gsd_run loop render-hooks <point> ${GSD_WS:+--ws=${GSD_WS##* }}` or
this file's `activeHooks` envelope.

Instead, a capability declares task-content resolution directly in its manifest body via
`taskContentResolver` (`trackerPrefix` + a bounded `invoke`) — see
[Capability manifest reference](../../docs/reference/capability-manifest.md). `execute-plan.md`'s
per-task loop calls `gsd_run task resolve-content --plan <path> --task-id <tracker-id> --raw`
directly, an unconditional, required subprocess invocation with a real, binding exit code —
never a prose-dispatched `step`/`gate` entry chosen from an `activeHooks` array.

This point always runs — there is no `when` config gate and no autonomous-mode elision. That is
deliberate, not an oversight: the twelve points above are best-effort prose dispatch, which
`execute:task`'s hard-halt safety property cannot be built on top of (a missed dispatch is
indistinguishable from a legitimate resolver-empty fallback). See
[ADR-3646](../../docs/adr/3646-per-task-content-resolution-seam.md) for the full rationale,
including why a `kind: "gate"` shape was rejected outright.
