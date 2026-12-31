# Capability Manifest Reference (`capability.json`)

> **Canonical ADRs:** [ADR-1244](../adr/1244-capability-ecosystem.md) · [ADR-894](../adr/894-capability-declaration-format.md) · [ADR-1016](../adr/1016-runtime-capability-descriptor.md)
> **See also:** [How to develop a capability](../how-to/develop-a-capability.md) · [Capability Command Reference](gsd-capability-command.md)

Each capability is a folder `capabilities/<id>/` (or an overlay root `~/.gsd/capabilities/<id>/` / `.gsd/capabilities/<id>/`) containing one `capability.json` declaration.
The file is schema-validated JSON with a common **envelope** plus a **role-typed body** (`role: "feature"`, `role: "runtime"`, or `role: "reviewer"`).

---

## Envelope fields

These fields are present for `role: "feature"`, `role: "runtime"`, and `role: "reviewer"` capabilities.

| Field | Type | Required | Description |
|---|---|---|---|
| `id` | string (kebab-case) | Yes | Unique identifier; **must equal the folder name**. The prefix `gsd-`, `gsd-core-`, and `anthropic-` are reserved for first-party use. |
| `role` | `"feature"` \| `"runtime"` \| `"reviewer"` | Yes | Discriminator that selects the body schema. `"reviewer"` is for lane-only capabilities that ship a `reviewer` body and nothing else — see [Reviewer body](#reviewer-body-role-reviewer-or-on-any-role) below. |
| `version` | semver string | Yes (1.6.0+) | Semantic version of this capability. The registry rejects a manifest without one. |
| `title` | string | Yes | Short human-readable label. Must be a non-empty string. |
| `description` | string | Yes | Longer summary sentence. Must be a non-empty string. |
| `tier` | `"core"` \| `"standard"` \| `"full"` | Yes | **Source of truth** for install-profile membership and surface cluster assignment. `tier` propagates via the `requires`-closure; install profiles are generated from it. |
| `requires` | string[] | Yes | Capability `id` values this capability depends on. Must be present as an array (use `[]` when there are no dependencies). Each entry must exist in the registry, be acyclic, and be tier-monotone (a `core` capability may not require a `standard` or `full` capability; a `standard` capability may not require a `full` capability). |
| `engines` | object | No | Host-compatibility constraint. Sub-field: `gsd` — semver range string (e.g. `">=1.6.0 <3.0.0"`). Acts as a hard gate at install **and** at load; a mismatch blocks installation and causes the overlay to be skipped with a warning at load time. |
| `runtimeCompat` | object | Yes (`role: "feature"`) | Declares which host runtimes this capability can surface through. Validated for every `role: "feature"` capability (a feature manifest without it fails validation). Sub-fields: `supported` — a **non-empty** array of kebab-case runtime ids, or the single wildcard `["*"]` for a runtime-agnostic capability; `unsupported` — an array of kebab-case runtime ids (the wildcard is **not** permitted here); `notes` — optional object mapping a runtime id (or `"*"`) to a non-empty explanatory string. The wildcard `"*"` may not be mixed with concrete ids in the same array, and the reserved names `__proto__`/`constructor`/`prototype` are rejected. |
| `compatVersions` | object | No | Graceful-downgrade table mapping `"<capVersion>"` to `"<min gsd version>"`. Only meaningful for sources that enumerate versions (git tags, registry, npm); a bare tarball URL carries one version and simply blocks on incompatibility. |
| `integrity` | string | No | `sha512-<base64>` hash of the capability bundle. Verified before extraction when present; mismatch aborts install. |
| `provenance` | object | No | `{ sourceRepo: string, commit: string }`. Emitted in CI for first-party and curated capabilities. |
| `author` | object | No | `{ name: string, email?: string, url?: string }`. |
| `homepage` | string | No | URL. |
| `repository` | string | No | URL. |
| `license` | string | No | SPDX licence identifier (e.g. `"MIT"`). |
| `keywords` | string[] | No | Arbitrary search tags. |

---

## Feature body (`role: "feature"`)

Feature capabilities declare owned artefacts, lifecycle hooks, a federated configuration slice, and loop extension registrations.

### `skills` and `agents`

| Sub-field | Type | Description |
|---|---|---|
| `skills` | string[] | Owned skill stems. Exactly one capability may own each stem across the entire merged registry (first-party ∪ overlay). A third-party skill is staged only if its stem is one directory name: no `/`, `\`, `<`, `>`, `:`, `"`, `\|`, `?`, `*`, control character or format character (such as a zero-width one), no `~` followed by a digit, and not `.`, `..` or a spelling of `dev-preferences`. |
| `agents` | string[] | Owned agent stems. Same uniqueness constraint as skills. |

The `skills` stems declared here are disclosed by name as **instruction surfaces** in the pre-install consent summary ([ADR-2363](../adr/2363-capability-instruction-surface-trust.md)). Bodies are installed verbatim and are not content-scanned — see [the capability trust model](../explanation/capability-trust-model.md).

`agents` are classified as an instruction surface too (ADR-2363 D3), but the stems declared here are **not** disclosed at the prompt: a third-party capability's `agents[]` are never staged into the agent's instruction context — the staging path that unions third-party skills into a runtime's skills directory has no equivalent for agents — so naming them would claim a surface that does not exist. This does not make agents safe or inert; it means the mechanism does not yet reach them.

### `hooks`

Non-loop lifecycle hooks. They run outside the loop, so `executionContexts` is refused on them.

| Sub-field | Type | Description |
|---|---|---|
| `event` | string | Hook event name (host-runtime specific). |
| `script` | string | Path to the hook script, **relative** to the capability root. The hook `command` written into the host settings is the realpath-confined **absolute** path to this script (so it always runs the bundle's own file regardless of the working directory) and is POSIX single-quoted (so an install prefix containing spaces cannot break it). For shell safety the path must contain only `[A-Za-z0-9._/-]` — no whitespace, no shell metacharacters (`; \| & $ ` `` ` `` `( ) < > * ? [ ] { } ! ~ # ' " \` newline), no leading `-`, no absolute path, and no `..` segment. A script outside this allowlist fails validation and the capability is rejected. |

### `config` — federated config-key schema slice

The `config` field is an object whose keys are federated configuration keys contributed by this capability. Each key must be absent from the central `config-schema` and absent from every other capability's `config` object (collision fails the build gate). Each entry has the following shape:

| Property | Type | Description |
|---|---|---|
| `type` | `"boolean"` \| `"string"` \| `"number"` \| `"enum"` | Value type. |
| `default` | (type-consistent) | Default value; must be consistent with `type`. |
| `description` | string | Human-readable explanation of the key's effect. |
| `values` | string[] | **`enum` only.** Exhaustive list of permitted string values. |

### `steps`

Steps run at a loop extension point as independent units. Ordering within a point is derived from `produces`/`consumes` (topological sort; capability-id is the tiebreak).

| Sub-field | Type | Required | Description |
|---|---|---|---|
| `point` | string | Yes | One of the 13 valid loop extension point identifiers (see table below). |
| `ref` | object | Yes | The dispatch target. Exactly one of `{ "skill": "<stem>" }`, `{ "agent": "<stem>" }`, or `{ "command": "<name>" }` (the three are mutually exclusive). A `skill`/`agent` stem must be declared in this capability's `skills`/`agents` array. A `command` must be lowercase words with one space between them, and the first word must be a `family` in this capability's `commands` array. A step with another command fails validation. An installed capability that has such a step is skipped with a warning. GSD does not enforce the gates of a capability that it skips at load. It prints a warning at each point where the capability has a gate, and the warning names `gsd capability remove <id>`. To correct this, declare the command in `commands`, or remove the step. |
| `produces` | string[] | Yes | Artefact names this step produces. Must be present as an array (use `[]` when it produces none); an omitted `produces` fails validation. No two capability steps may produce the same artefact at the same point. |
| `consumes` | string[] | Yes | Artefact names this step consumes. Must be present as an array (use `[]` when it consumes none); an omitted `consumes` fails validation. |
| `onError` | `"skip"` \| `"halt"` | Yes | Behaviour on failure; must be present and one of `"skip"` or `"halt"` (an omitted `onError` fails validation). Steps are purely additive — they never halt or redirect the host workflow on their own; a blocking precondition is expressed as a `gate`. |
| `when` | string | No | Dotted config key; the step is active only when the key is truthy. Evaluated deterministically at render time; phase-context applicability is the skill's own responsibility. |
| `fragment` | object | No | Optional inline-or-file prompt fragment attached to the step, with the **same** `{ "path": "<relative path>" }` or `{ "inline": "<string>" }` semantics as a contribution's `fragment`. A `path` is materialised (read and inlined) at load time, resolved against the capability directory and confined to it (`..` traversal is rejected). |
| `executionContexts` | string[] | No | Where the step may run: `"phase"`, `"quick"`, or both. See [`executionContexts`](#executioncontexts). |
| `supportsReviewerLanes` | boolean | No | Strict opt-in trait (#4209): declares that this step's dispatch target accepts external reviewer-lane evidence. Only a literal `true` opts in — every other type fails validation, and `false`/omitted are inert (no reviewer-lane behaviour, no key on the projected active hook). Step-scoped, not capability-wide. In a quick task the step's `review-lane dispatch-step` call needs `--context quick`. |

### `contributions`

Contributions inject a fragment into a named agent role's prompt at a loop extension point. Multiple contributions into the same agent role render as ordered labelled blocks (`<contribution from="<id>">…</contribution>`).

| Sub-field | Type | Required | Description |
|---|---|---|---|
| `point` | string | Yes | One of the 13 valid loop extension point identifiers. |
| `into` | string | Yes | Agent role name. Must be a role published by that loop extension point in the host contract. |
| `produces` | string[] | Yes | Artefact names this contribution produces. Use `[]` when it produces none. |
| `consumes` | string[] | Yes | Artefact names this contribution reads. Use `[]` when it reads none. |
| `fragment` | object | Yes | Either `{ "path": "<relative path>" }` (file content) or `{ "inline": "<string>" }` (literal text). |
| `when` | string | No | Dotted config key; activates the contribution conditionally. |
| `onError` | `"skip"` \| `"halt"` | No | Behaviour on failure. |
| `executionContexts` | string[] | No | Where the contribution may run. See [`executionContexts`](#executioncontexts). |

### `gates`

Gates check a condition at a loop extension point and optionally block progression.

| Sub-field | Type | Required | Description |
|---|---|---|---|
| `point` | string | Yes | One of the 13 valid loop extension point identifiers. |
| `check` | object | Yes | One of three forms (see table below). Must be present as an object; an omitted `check` fails validation. |
| `blocking` | boolean | Yes | Must be present and a boolean; an omitted `blocking` fails validation. When `true`, a failed check halts the loop at this point. |
| `onError` | `"skip"` \| `"halt"` | Yes | Behaviour when the check itself errors; must be present and one of `"skip"` or `"halt"` (an omitted `onError` fails validation). |
| `when` | string | No | Dotted config key; activates the gate conditionally. |
| `executionContexts` | string[] | No | Where the gate may run. See [`executionContexts`](#executioncontexts). |

**`check` forms:**

| Form | Shape | Blocking permitted | Notes |
|---|---|---|---|
| Query | `{ "query": "<gsd_run query>" }` | Yes | Deterministic first-party code. |
| Predicate | `{ "predicate": { "kind": "command-exit-zero" \| "artifact-frontmatter-equals", … } }` | Yes | See [Gate predicates](gate-predicates.md). `command-exit-zero` runs a shell command, and the install needs consent for it. The install shows `point`, `when`, the command, `blocking`, `onError`, `timeout` in seconds, each other declared field and the default of each config key that the gate names. `artifact-frontmatter-equals` only reads a file. |
| Agent verdict | `{ "agentVerdict": { "ref": …, "prompt": … } }` | No (forced advisory) | LLM evaluation; non-deterministic checks may not halt the loop. |

### `executionContexts`

Optional on any `steps`, `contributions` or `gates` entry ([ADR-6178](../adr/6178-quick-hook-execution-contexts.md) D1). It is a non-empty array of distinct values from `"phase"` and `"quick"`:

| Value | The hook runs |
|---|---|
| absent | In the phase loop and at the legacy `/gsd-quick` and `/gsd-quick-batch` call sites (the behavior before the field existed). |
| `["phase"]` | In the phase loop only; no `/gsd-quick` or quick-batch call site renders it. |
| `["quick"]` | At the logical `quick` host's cells only (an *annotated* hook), with `--quick <quick_id> --quick-modes <set>` in place of `--phase`. A `plan:pre` contribution into `planner` also reaches the `/gsd-quick-batch` planners, without the quick context. |
| `["phase", "quick"]` | In both. |

An empty array, a repeated value, any other value or a non-array fails validation, and so does the field on a lifecycle `hooks` entry. An annotated hook must use a point, kind and target the quick host publishes. The generated quick matrix in [`loop-hook-dispatch.md`](../../gsd-core/references/loop-hook-dispatch.md#quick-tasks) lists them. Any other shape is an error. The manifest's `engines.gsd` range must also exclude every version older than the first one in which any quick host supports that cell. A range that admits an older one is an error. A range that admits a version before one particular host's cell is a warning. The registry build reports it, and so does the load of an installed capability. Annotated hooks may run more than once for the same task (a re-run after `gaps_found`), so they must be idempotent. To add one, see [Run a hook in `/gsd-quick`](../how-to/develop-a-capability.md#run-a-hook-in-gsd-quick).

What an annotated gate receives in a quick task depends on the form of its `check`:

| Form | Receives | Result |
|---|---|---|
| `query` | `--quick <quick_id> --quick-modes <set>` | No core check answers a gate for a quick task yet. Each one exits with an error, so the gate follows its `onError`. Under `"halt"` it stops every quick task that reaches its point. Under `"skip"` it blocks none. The shape is valid, with a warning from the capability loader and the registry build. |
| `predicate` | Nothing about the task | Runs, and may block, but it cannot check the task. A command predicate sees the whole checkout. An artifact predicate searches only the project root and its `.planning/` directory, and it blocks when it finds no match. |
| `agentVerdict` | The `quickContext` object | Always advisory. |

A step's `consumes` is checked once per host that runs the step. In a quick task it can name only an artifact whose mode is on whenever the step runs:

| Artifact | Written by the `quick` host |
|---|---|
| `CONTEXT.md` | Only with `--discuss`, so the file of the host satisfies a `discuss:post` step and no other. After "All clear" the host writes none |
| `RESEARCH.md` | Only with `--research`, so the file of the host satisfies no step |
| `PLAN.md` | Always, after `plan:pre` |
| `SUMMARY.md` | Always, by `execute:post` |
| `VERIFICATION.md` | Only with `--validate`, after `verify:pre`, so the file of the host satisfies a `verify:post` step and no other |

An artifact that another annotated step `produces` counts too, from the same capability or a different one.

A valid `consumes` entry does not guarantee the file. A producing step leaves none when it is not active, when it finds nothing to do, or when it errors. The consumer must then degrade gracefully.

A step can need `CONTEXT.md` in the phase loop but do without it in a quick task. Declare such a step twice: once with `["phase"]` and the `consumes` entry, once with `["quick"]` and without it.

### `taskContentResolver`

Declares that this capability resolves per-task content (`<action>`/`<verify>`/
`<acceptance_criteria>`/`<read_first>`/`<done>`) from an external issue tracker instead of
`execute-plan.md`'s per-task loop reading it inline from a task's `PLAN.md` body. This is **not**
one of `steps` / `contributions` / `gates`, and it does not use a `point` value from the closed
loop-point vocabulary above — it is dispatched directly, once per task, by `execute-plan.md` before
that task's `read_first` gate, documented separately in
[`loop-hook-dispatch.md`](../../gsd-core/references/loop-hook-dispatch.md#the-executetask-point-a-different-shape).
See [ADR-3646](../adr/3646-per-task-content-resolution-seam.md) for the full design and
[Develop a task-content resolver capability](../how-to/develop-a-task-content-resolver-capability.md)
for the authoring walkthrough.

The resolved `verify` holds `<automated>` and, where the direction is checked, `<fails_when>`, as in a plan. A non-blank `verify` without an `<automated>` block leaves the verify-command checks incomplete.

A resolver is an executable surface. The install shows the tracker prefix, the binary, the arguments, `timeoutMs`, each other declared field and the `activationKey` with its default. It needs consent. An update that changes the resolver needs consent again.

| Sub-field | Type | Required | Description |
|---|---|---|---|
| `trackerPrefix` | string (kebab-case) | Yes | Matches the prefix of a task's `<task tracker-id="beads:GSD-42">` attribute — everything before the **first** `:`. Text after the first colon, including further colons, is passed through verbatim as the id. Must be unique across the merged first-party ∪ overlay capability set. |
| `invoke.binary` | string | Yes | Executable name or path for the resolver subprocess. |
| `invoke.args` | string[] | Yes | Argv passed to `invoke.binary`. Must contain the `{{id}}` placeholder at least once — GSD substitutes it with the task's tracker id (everything after the first `:`); an `args` array that never carries the placeholder fails validation, since the id could never reach the resolver. |
| `invoke.timeoutMs` | number | Yes | Bound on the subprocess invocation. Required — an unbounded resolver subprocess is this repo's named Unbounded Subprocesses defect class. A resolver exceeding this bound is killed and `task resolve-content` exits non-zero. |

`taskContentResolver` is feature-role only (`role: "feature"`); it is not admissible on `role: "runtime"` or `role: "reviewer"` bodies.

---

## Valid `point` values

The 13 loop extension points are a **closed, additive-only vocabulary**. The original twelve are the five lifecycle steps; `review:pre` (#3997) is the thirteenth. Every `steps`, `contributions`, and `gates` entry must use one of these identifiers exactly.

A valid point is necessary but not sufficient: each host workflow decides, per point, which hook **kinds** its dispatch text handles, and a point may dispatch a subset. The registry build derives the real answer from the host workflows (`getWiredKinds()` in `scripts/gen-loop-host-contract.cjs`) and rejects a manifest declaring a kind the point does not dispatch — so an unsupported combination is a build-time error naming the point, the kind, and the kinds that point does cover. It is never a hook that renders and is then silently dropped.

`execute:pre` dispatches all three kinds, once per `/gsd-execute-phase` run, after plan discovery and before STATE.md records the phase start; it is not reached when no plan will be dispatched. A step there is **advisory** and never blocks — a precondition that must stop execution before any plan runs is a `gate` with `blocking: true`.

`verify:pre` dispatches all three kinds. A step there is **advisory**: it runs before UAT begins and never blocks it — a precondition that must halt verification is a `gate`. Its `produces` artefact names are consumed **additively** by the verify workflow's `extract_tests` step, which can deepen what UAT covers but cannot suppress a checkpoint. See [Develop a capability](../how-to/develop-a-capability.md#check-the-point-dispatches-your-kind) for the authoring workflow.

| Point | Phase | Position |
|---|---|---|
| `discuss:pre` | Discuss | Before the discuss step executes |
| `discuss:post` | Discuss | After the discuss step completes |
| `plan:pre` | Plan | Before the plan step executes |
| `plan:post` | Plan | After the plan step completes |
| `execute:pre` | Execute | Before the execute phase begins |
| `execute:wave:pre` | Execute | Before each execution wave |
| `execute:wave:post` | Execute | After each execution wave |
| `execute:post` | Execute | After the execute phase completes |
| `verify:pre` | Verify | Before the verify step executes |
| `verify:post` | Verify | After the verify step completes |
| `ship:pre` | Ship | Before the ship step executes |
| `ship:post` | Ship | After the ship step completes |
| `review:pre` | Review | While `/gsd-review` assembles the one prompt every external reviewer lane reads |

### `review:pre` — reviewer contributions (#3997)

`review:pre` publishes exactly one role, **`reviewer`**: the external review lanes `/gsd-review` hands a plan to. It is wired for `contribution` hooks only; a `step` or `gate` declared there fails the registry build.

- **What is inserted.** Only `kind: "contribution"` entries with `into: "reviewer"` and an `inline` fragment. They are rendered once, inside one `<capability_reviewer_rules>` block appended to the shared review prompt, so every prompt-bearing lane receives the block exactly once. A lane whose `promptChannel` is `none` consumes no prompt and is unchanged. `/gsd-plan-review-convergence` calls `/gsd-review`, so every convergence cycle inherits the block with no second injection path.
- **Order.** The registry's existing order: topological by `requires`, capability id as the tie-break.
- **No-op.** With no active matching contribution nothing is appended and the prompt is byte-identical to a core-only run; the step prints nothing.
- **Cap accounting.** The block is part of the prompt each lane's cap is measured against. A lane pushed over its cap is refused with `prompt_exceeds_context` (carrying `estimatedTokens`, `cap` and `capSource`), never shortened.
- **Delivery is advisory.** A failure to render the point leaves the prompt without the block and never blocks the review. A literal `</capability_reviewer_rules>` inside a fragment is escaped so it cannot end the block early.
- **Engine range.** A capability declaring any hook at `review:pre` must declare an `engines.gsd` range that excludes every core older than the release that introduced the point (`>=1.23.0`); the registry build rejects an absent or too-loose range, because an older core rejects the point. The check probes the earlier release lines rather than proving range intersection, so a range that admits an old release only through an exotic `||` arm is the one shape it can miss.
- **Trust.** The text reaches external reviewers, a different boundary from the planner or executor. See [the trust model](../explanation/capability-trust-model.md#reviewer-contributions-cross-the-external-review-boundary).

---

## Runtime body (`role: "runtime"`)

Runtime capabilities describe how GSD projects its artefacts onto one host CLI. The body is a closed 8-axis (plus 4 install-surface) vocabulary; no feature-only fields (`skills`, `agents`, `steps`, `contributions`, `gates`, `hooks`) are permitted. Full semantic specifications, the closed enum values for each axis, and the 16-runtime worked examples are in [ADR-1016](../adr/1016-runtime-capability-descriptor.md).

| Axis | Field | Type summary |
|---|---|---|
| Config home | `runtime.configHome` | Structured object with `kind` (`dot-home` \| `dot-home-nested` \| `xdg` \| `generic-agents-root`), `name`, optional `parent`, `env[]`, `probe[]`, `probeExists`, `skillsHome`. `probeExists` is an optional sub-path applied to probe candidates: for `generic-agents-root` it is a hard filter (a candidate qualifies only if `<candidate>/<probeExists>` exists); for `dot-home-nested` it is a preference that makes probing pick the candidate GSD owns (e.g. `gsd-core/VERSION`) over a bare-existing sibling before falling back — see ADR-1016 and #213/#217. For `xdg`, a two-entry `env` list is the folder variable, then the XDG base variable. A three-entry list is the folder variable, the config-file variable (its folder is used), then the XDG base variable. The first one set wins; if none is set, the home is `~/.config/<name>`. |
| Local config dir | `runtime.localConfigDir` | Required dot-prefixed string. The runtime's **local** content-rewrite directory — the `./` target GSD stamps into rewritten artefact bodies (e.g. `./.claude/` → `./<localConfigDir>/`) and the local install dir basename. Backs `getDirName()` (registry-derived, #1679). Usually `.<runtime>` (the runtime's home dot-dir), but **three runtimes diverge** because they read GSD's content from a non-home directory: `copilot` → `.github` (GitHub Copilot reads custom instructions from `.github/copilot-instructions.md` / `.github/instructions/`; see `convertClaudeToCopilotContent` rewrites in `src/runtime-artifact-conversion.cts`), `antigravity` → `.agents` (local agent/workflow dir; see the antigravity rewrites in `src/runtime-artifact-conversion.cts`), `kimi` → `.kimi-code`. Distinct from `configHome.name` (the **global** install home, which for these three is `.copilot` / `antigravity` / `agents`). Byte-parity-proven against the prior hand-maintained mapping by the golden-install-parity harness. |
| Config format | `runtime.configFormat` | Closed enum: `settings-json` \| `toml` \| `markdown` \| `markdown-dir` \| `none`. |
| Artefact layout | `runtime.artifactLayout` | Object with `global` and `local` arrays of `ArtifactKind` (`kind`, `destSubpath`, `prefix`, `nesting`, `recursive`, `stage`). An `agents` entry may add `excludeSuffixes`, agent filename suffixes it skips at staging (claude and pi declare `[".compact.md"]`). |
| Command style | `runtime.commandStyle` | Closed enum: `slash-hyphen` (`/gsd-<cmd>`) \| `shell-var` (`$gsd-<cmd>`) \| `skill-slash` (`/skill:gsd-<cmd>`). |
| Hooks surface | `runtime.hooksSurface` | Closed enum: `settings-json` \| `codex-hooks-json` \| `cursor-hooks-json` \| `copilot-inline` \| `cline-rules` \| `kimi-hooks-toml` \| `none`. |
| Sandbox tier | `runtime.sandboxTier` | Closed enum: `none` \| `codex-agent-sandbox`. |
| Support tier | `runtime.supportTier` | Integer: `1` (fully tested first-party) \| `2` (shipped, lower coverage). |
| Install surface | `runtime.installSurface` | Closed enum: `settings-json` \| `codex-toml` \| `copilot-instructions` \| `cline-rules` \| `cursor-hooks-json` \| `profile-marker-only`. |
| Shared settings | `runtime.writesSharedSettings` | boolean. Whether the runtime writes a shared `settings.json`. |
| Permission writer | `runtime.permissionWriter` | `null` \| `"opencode"` \| `"kilo"` \| `"antigravity"`. The finish-time permissions-sidecar writer. |
| Extended hook events | `runtime.extendedHookEvents` | string[] over a closed vocabulary: `SubagentStop`, `Stop`, `PreCompact`, `FileChanged`, `BeforeAgent`, `AfterAgent`, `BeforeModel`, `SubagentStart`. |

### `hostBehaviors`

`runtime.hostBehaviors` is a **closed vocabulary** of per-host behavior switches consumed directly by installer and runtime-adaptation code. A key outside the vocabulary is **ignored, with a non-fatal warning** naming the capability and the key; it is never a validation error, so a manifest authored against a newer GSD degrades visibly instead of failing the build of a repo that merely reads it.

Adding a key is a reviewed first-party change, which is [ADR-1016](../adr/1016-runtime-capability-descriptor.md)'s intended friction rather than an obstacle: the runtime descriptor expresses every per-host difference as a value over a closed vocabulary, and a host needing a new shape gets a named primitive rather than an open escape hatch.

> **History.** `hostBehaviors` went unvalidated until [#2801](https://github.com/open-gsd/gsd-core/issues/2801), and this page previously described it as a deliberate open seam sanctioned by ADR-1016. That attribution was wrong — ADR-1016 does not mention `hostBehaviors` at all. See the [ADR-1016 amendment](../adr/1016-runtime-capability-descriptor.md#amendment-2026-08-09-hostbehaviors-is-closed-2801).

The vocabulary holds 80 keys: 80 are set by a shipped capability, 55 of them by exactly one. This table is not exhaustive — it lists the keys with the widest reuse so a reader can pattern-match new ones against the same shape:

| Key | Capabilities declaring it |
|---|---|
| `contentRewriteProfile` | 16 |
| `reapplyCommand` | 9 |
| `skipSharedHooksInstall` | 8 |
| `frontmatterDialect` | 5 |
| `legacyCommandsGsdInstallMigration` | 3 |
| `legacyCommandsGsdUninstall` | 3 |
| `nativePlugin` | 3 |
| `skipUpdateBannerCommand` | 3 |
| `verificationStyle` | 3 |

#### Host behaviors that replaced a runtime-name test ([#5169](https://github.com/open-gsd/gsd-core/issues/5169))

Install and hook code does not compare a runtime id to a literal; it reads one of these keys through `hostBehaviorsFor(runtime)` (`src/runtime-name-policy.cts`). `local/no-runtime-name-literal` fails the lint on a new comparison.

| Key | Type | Declared by | What it controls |
|---|---|---|---|
| `contentRewriteProfile` | string | Most runtimes | Which path-rewrite profile the content-rewrite engine applies: `slash-own-tilde`, `slash-bare-own-tilde`, `slash-lookahead-own-tilde`, `slash-lookahead-nested-own-devin`, `slash-lookahead-own-derived`, `slash-bare-own-derived`, `slash-bare-own-tilde-bare`, `attribution-only`, `slash-tilde-restore`, `slash-lookahead-tilde-restore`, `slash-lookahead-tilde-prose`, `branded-lookahead-own-derived`, `slash-bare`. Omitted: no path rewrites. Hosts that share a body share a profile. |
| `skipRuntimeDefaultsStamp` | boolean | `claude` | Skip the non-Claude runtime-identity stamp. |
| `omitBashRunnerOnWindows` | boolean | `claude` | Emit a shell hook as the bare script path on Windows. |
| `powershellHooksOnWindows` | boolean | `claude` | On Windows, emit managed JS hooks as PowerShell commands with an explicit `shell: "powershell"`, whether or not Git Bash is installed. |
| `specRootSkillPass` | boolean | `claude` | Run the global spec-root reference pass over staged skills. |
| `embedsAgentReferences` | boolean | `claude` | Copy the text of each standalone, unfenced `gsd-core/references/` `@` line into the installed agent, because the host leaves `@` lines in agent bodies unexpanded ([#6921](https://github.com/open-gsd/gsd-core/issues/6921)). |
| `restoreAtRefTildeInAgents` / `restoreAtRefTildeInSpecTree` | boolean | `claude` | Restore `@~/` include references in agent bodies / the spec tree. |
| `legacyFlatSkillsCleanup`, `bareStemSkillsCleanup`, `categoryContainerCleanup` | boolean | `hermes` | The Hermes pre-nesting cleanups on install and uninstall. |
| `opencodePathPrefix` | boolean | `opencode` | Use the OpenCode path-prefix form. |
| `requiresSubagentPair` | boolean | `kimi` | An agent counts as installed only when both its persona YAML and prompt file exist. |
| `reclaimsKimiLegacyHooksRoot` | boolean | `kimi-code` | Honor `--reclaim-kimi-legacy`. |
| `rewriteClaudeAtIncludes` | boolean | `codex` | Rewrite `@~/.claude/…` includes in installed files to the Codex root. |
| `rewritesClaudeOnlyForms` | boolean | `opencode` | The runtime's converter rewrites the Claude-only project-skills locator (`.claude/skills/`) and launcher reinstall hint (`--claude --local`) (`rewriteOpencodeClaudeOnlyForms`), the installed Runtime Surface corpus under `gsd-core/commands/gsd/` and `gsd-core/agents/` gets the same path-text rewrites with the install's own path prefix (`rewriteOpencodeCorpusText`; tool names and frontmatter stay in source form so a refresh still converts it), and the post-install leak scan reports the three Claude-only forms and includes that corpus. On other runtimes that text is correct and is never rewritten or scanned for (#4779). |
| `defaultHomeIncludeRoot` | string | `copilot`, `antigravity` | The default-home directory (relative to HOME) the converter writes into `@` includes; a global install into another directory retargets them to the real install root (#5123). |
| `retargetsGsdCoreProsePath` | boolean | `kimi` | Kimi has no `@` include, so its converter leaves the prose `GSD core/<path>`; a global install turns it into the real installed path (#5123). |
| `bakesStaticAgentModel`, `bakedAgentFileExtensions` | boolean, string[] | `codex`, `kilo`, `opencode` | The runtime bakes the resolved model into agent files at install time; the stale-bake guard watches the listed extensions. |

The path and label accessors (`getDirName`, `getRuntimeLabel`, `getGlobalConfigHomeFragment`, `getGlobalConfigDir`, `getGlobalSkillsBase`) **refuse** an id that is not registered (`UnknownRuntimeError`) instead of returning Claude Code's values; an empty id is the generic "no runtime" path and keeps its defaults. `hostBehaviorsFor` itself answers `{}` for an unregistered or retired label — no declared behaviors, the generic path — because guard and hook code read it on user-supplied labels.

**`skipCompactAgents` has been removed.** It was a boolean that told the stager to skip `*.compact.md` agent variants for one runtime. That skip is a property of the runtime's `artifactLayout` agents entries: claude declares `excludeSuffixes: [".compact.md"]` on them, as pi does ([#6973](https://github.com/open-gsd/gsd-core/issues/6973)). The flag survived one release (1.25.0) as a deprecated alias and was deleted by [#6997](https://github.com/open-gsd/gsd-core/issues/6997). No shipped capability declares it. A descriptor that still sets it draws the non-fatal unknown-key warning, and the key is ignored, so that runtime stages the compact variants next to the full agents. To migrate, add `".compact.md"` to `excludeSuffixes` on each agents entry and drop the flag.

**`reviewerCli` has been removed.** It was a boolean that marked a runtime capability as also being a reviewer lane. [ADR-2782](../adr/2782-reviewer-lane-capability-surface.md) replaced it with the [`reviewer` body](#reviewer-body-role-reviewer-or-on-any-role); it survived one release (1.9.0 → 1.10.0) as a derived legacy alias and was deleted in Phase 7 ([#2801](https://github.com/open-gsd/gsd-core/issues/2801)). No shipped capability declares it.

**If your out-of-tree manifest still sets it:** nothing crashes and nothing else about your capability changes — it simply contributes no reviewer lane, and the registry reports a non-fatal warning naming the capability. The warning reaches you at build time on stderr, and at install time through the overlay loader's diagnostics. To restore the lane, declare a `reviewer` body; [Ship a reviewer lane in your capability](../how-to/ship-a-reviewer-lane.md) is the migration path, and the field reference is below.

See [ADR-1016](../adr/1016-runtime-capability-descriptor.md) (the runtime descriptor is a closed vocabulary; its 2026-08-09 amendment closes `hostBehaviors` too) and [ADR-2782](../adr/2782-reviewer-lane-capability-surface.md) (introduces the `reviewer` body, and D9 retires the `reviewerCli` alias).

For a minimal `role: "runtime"` example, see [ADR-1016 §Decision 8](../adr/1016-runtime-capability-descriptor.md).

---

<a id="reviewer-body-role-reviewer-or-on-any-role"></a>

## Reviewer body (`role: "reviewer"` or `role: "runtime"`)

[ADR-2782](../adr/2782-reviewer-lane-capability-surface.md) introduces the *reviewer lane*: one external CLI or model endpoint that GSD sends a review request to. Which workflow runs which lane is described in [Where an installed lane runs](../how-to/ship-a-reviewer-lane.md#where-an-installed-lane-runs).

To declare one, follow [Ship a reviewer lane in your capability](../how-to/ship-a-reviewer-lane.md). This section is the field reference behind that guide.

A `reviewer` body is **optional** on `role: "runtime"`, **required** on `role: "reviewer"`, and **rejected** on `role: "feature"`. A capability without a `reviewer` body is not a lane.

The shape is **hybrid**:

- A `reviewer` body is admissible on `role: "runtime"`, so an existing runtime capability — `codex`, `antigravity` — keeps **one** manifest that is both an installable runtime and a reviewer lane.
- A third role, `role: "reviewer"`, exists for lane-only CLIs that GSD never installs into. There are currently 4: `coderabbit`, `llama-cpp`, `lm-studio`, `ollama`.

Current role counts across `capabilities/`: `feature` 25, `runtime` 19, `reviewer` 4.

All 11 shipped lane declarations carry all 18 fields below.

| Field | Type | Notes |
|---|---|---|
| `slug` | string | Lane identity; grammar `^[a-z0-9][a-z0-9_-]*$`. May use `_` (`lm_studio`, `llama_cpp`) even where the capability *folder id* is kebab-case (`lm-studio`). |
| `flags` | string[] | User-facing CLI flags that select this lane. A lane may declare more than one — `antigravity` declares `--antigravity` and `--agy`. 11 lanes declare 12 flags in total. |
| `transport` | closed enum | `spawn` \| `openai-http`. |
| `probe` | object | Availability check. `probe.kind` is a closed enum: `command-exists` \| `command-capability` \| `http-reachable`. `command-capability` additionally takes `binary`, `needle`, and a **required** `timeoutMs` — it exists because a bare binary name can be ambiguous (`kimi` is claimed by both the Kimi Code CLI and the legacy Python `kimi-cli`), and the timeout bound is mandatory because an unbounded `--help \| grep` probe is this repo's named Unbounded Subprocesses defect. |
| `invoke` | object | Shape is selected by `transport`. For `spawn`: `binary`, `args[]`, `promptChannel` (`stdin` \| `argv` \| `argv-file-ref` \| `none`), `outputChannel` (`stdout` \| `file-arg`), `outputArg` (required when `outputChannel` is `file-arg`), `modelArg` (string or `null`), `effortChannel` (`none` \| `argv` \| `env`), `env` (optional; an object of environment name/value pairs, string values only, merged over the inherited environment for that one spawn — keys must match the portable environment-name grammar `[A-Za-z_][A-Za-z0-9_]*`, which is a portability policy rather than an OS limit, and `__proto__` is refused because it would be dropped before reaching the child). For `openai-http`: `hostConfigKey`, `defaultHost`, `path`, `modelDiscovery` (`none` \| `first-from-models-endpoint`), `fallbackModel`, `effortChannel`. `args` supports the `{{model}}`, `{{prompt}}`, `{{effort}}`, and `{{output}}` placeholders. **Every field in this object is disclosed at install and bound to the consent signature** — `env` and `defaultHost` by name in the consent prompt, the rest through a residual, so any change to a declared `invoke` field forces re-consent. `env` additionally **refuses execution-primitive names** — `PATH`, `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `BASH_ENV`, `PYTHONPATH`, `PERL5OPT`, `RUBYOPT`, `GIT_SSH_COMMAND`, `JAVA_TOOL_OPTIONS` and siblings, matched case-insensitively (Windows environment lookup is). A lane needing a specific executable declares an absolute `binary` rather than reshaping the child's `PATH`. That denylist is defence in depth and not the boundary: it cannot be complete against an arbitrary child, and disclosure runs before validation, so install-time consent — which shows every declared pair and warns on execution-primitive names — is what actually gates them. |
| `timeoutFloorMs` | number | Measured per-lane floor. Lane divergence here is real and correct — the descriptor's job is to declare divergence in one place, not to promise uniformity. |
| `timeoutConfigKey` | string or `null` | Federated config key holding this lane's outer timeout override, in SECONDS, e.g. `review.timeouts.antigravity`. Falls back to `timeoutFloorMs` when unset or invalid (#3274). |
| `emptyOutput` | closed enum | `stub-with-stderr` \| `handler-owned`. |
| `reviewsSection` | string | The `REVIEWS.md` heading this lane renders under when `/gsd-review` runs it. Must be unique across the merged roster. |
| `evidenceClass` | closed enum | `source-grounded` \| `diff-only` (diff-only findings are down-weighted in consensus). |
| `requiresBinaries` | string[] | Extra binaries the lane needs beyond `invoke.binary`. |
| `promptBudgetKey` | string or `null` | Federated config key holding this lane's explicit prompt cap. A prompt over the resolved cap refuses the lane (`prompt_exceeds_context`); it is never trimmed. |
| `contextWindowTokens` | positive number or `null` | Optional. The context window of the lane's default model, in tokens. When no explicit cap applies, the lane's cap is 65% of this. Omit it, or set `null`, when the model is chosen outside GSD and so cannot be known. Any value that is not a positive finite number is treated as `null`. |
| `contextWindowConfigKey` | string or `null` | Optional. Federated config key, `review.context_window_tokens.<slug>`, that overrides `contextWindowTokens`: `-1` = use the declared window, `0` = no derived cap. `null` for a lane that is sent no prompt. |
| `modelConfigKey` | string or `null` | Federated config key naming the model, e.g. `review.models.kimi-code`. |
| `effortConfigKey` | string or `null` | Federated config key, `review.effort.<slug>`, for this lane's reasoning effort; `null` for a lane that takes none. See [Reviewer lane reasoning effort](../CONFIGURATION.md#reviewer-lane-reasoning-effort-revieweffort-4255). |
| `defaultEffort` | string or `null` | The lane's declared fallback effort; `null` declares none. See the same section. |
| `handler` | closed enum or `null` | `antigravity` \| `openai-compatible` \| `opencode` \| `null`. |

**`handler` is a closed enum of first-party handler names, not an open escape hatch.** [ADR-1016](../adr/1016-runtime-capability-descriptor.md) explicitly rejected "arbitrary code in the descriptor"; hard shapes are absorbed by adding a named primitive that is reviewed first-party. The consequence, stated plainly: **a third-party reviewer lane is strictly data-only.** A plugin can ship a lane, but not a quirky lane that needs imperative code — a lane requiring behavior beyond the closed `handler` set is not expressible and must be proposed and merged first-party.

Uniqueness is enforced across the merged first-party ∪ overlay set: duplicate `slug`, duplicate `flags` entry, and duplicate `reviewsSection` are each build-time violations. Two lanes sharing a `reviewsSection` heading would silently merge their output in `REVIEWS.md`, producing apparent consensus that does not exist.

An unknown field inside a `reviewer` body is a **non-fatal warning on stderr, never a build failure** ([ADR-2782](../adr/2782-reviewer-lane-capability-surface.md) D4), so a manifest built against a newer GSD degrades visibly rather than crashing.

### Example — lane-only `role: "reviewer"` capability

```json
{
  "id": "coderabbit",
  "role": "reviewer",
  "version": "1.8.0",
  "title": "CodeRabbit",
  "description": "CodeRabbit CLI — cross-AI /gsd-review reviewer lane only; not a GSD install target (no runtime body, no artifacts).",
  "tier": "full",
  "requires": [],
  "engines": { "gsd": ">=1.8.0" },
  "reviewer": {
    "slug": "coderabbit",
    "flags": ["--coderabbit"],
    "transport": "spawn",
    "probe": { "kind": "command-exists", "binary": "coderabbit" },
    "invoke": {
      "binary": "coderabbit",
      "args": ["review", "--prompt-only"],
      "promptChannel": "none",
      "outputChannel": "stdout",
      "modelArg": null,
      "effortChannel": "none"
    },
    "timeoutFloorMs": 360000,
    "timeoutConfigKey": null,
    "emptyOutput": "stub-with-stderr",
    "reviewsSection": "CodeRabbit",
    "evidenceClass": "diff-only",
    "requiresBinaries": [],
    "promptBudgetKey": null,
    "modelConfigKey": null,
    "handler": null
  }
}
```

---

## Conformance invariants

The following invariants are enforced at **build time** by `scripts/gen-capability-registry.cjs` and at **install time** by the runtime-callable `validateCapability()` / `validateCrossCapability()` over the merged first-party ∪ overlay set.

- **`version` is required.** The registry rejects any manifest without a semver `version` field.
- **`id` uniqueness.** No two capabilities may share an `id`. An overlay whose `id` collides with a first-party `id` is rejected; first-party always wins.
- **Skill and agent stem uniqueness.** Exactly one capability may own each skill or agent stem across the entire merged registry.
- **`requires` exist and are acyclic.** Every `id` listed in `requires` must exist in the registry; the dependency graph must be acyclic.
- **`requires` is tier-monotone.** A `core` capability may not require a `standard` or `full` capability. A `standard` capability may not require a `full` capability.
- **`point` values are from the closed set.** Every `point` in `steps`, `contributions`, and `gates` must be one of the 13 identifiers above.
- **`contribution.into` is a published agent role.** The `into` value must be an agent role declared by the host contract for that loop extension point. The published roles are **family-partitioned** (ADR-894 §3, Amendment 2026-09-14): every role belongs to exactly one of orchestration (`orchestrator`), planning (`researcher`, `planner`, `checker`) or execution (`executor`, `verifier`, `code-reviewer`), and each loop step publishes exactly one family. So `execute:*` publishes `executor`/`verifier`/`code-reviewer` and never `orchestrator`, and `discuss:*`/`verify:*`/`ship:*` publish `orchestrator` and never `executor`/`verifier`. The partition is enforced when the host contract is generated, so the role set a point publishes is stable rather than incidental. A `code-reviewer` contribution (#4790) is delivered to the built-in `gsd-code-reviewer` by `code-review.md` and by the `--auto` re-review in `code-review-fix.md` (#6915), exactly once per prompt, beside its `agent_skills.gsd-code-reviewer` guidance; it is read from the loop point the review step is registered at (`workflow.code_review_point`, default `execute:post`). The role is admitted by the `execute` step as a whole, so a `code-reviewer` contribution declared at another execute point installs but is not delivered. The external review lanes form a fourth family, **review** (`reviewer`), published only by the `review` step's `review:pre` (#3997); `reviewer` has no gsd agent file (the lanes are declared data, ADR-2782), so the generator's agent-presence check names it in an explicit exemption set alongside `orchestrator` instead of skipping unknown roles.
- **Config key exclusivity.** A federated config key must be owned by exactly one capability and absent from the central `config-schema`. Presence in both is a collision; a half-migrated key fails the build gate.
- **Config name length.** A config name in a manifest has at most 256 characters. The rule applies to a key of `config`, to `activationKey`, and to each `when` and `pointFrom`. It applies to each name in the `configValues` of a contribution. It also applies to each reviewer field with a name that ends in `Key`.
- **Artefact production uniqueness per point.** No two capability steps may `produces` the same artefact name at the same loop extension point.
- **`engines.gsd` is a hard gate.** A capability whose `engines.gsd` range does not satisfy the installed GSD version is blocked at install and skipped (with a warning) at load time.
- **Path confinement.** Declared module paths may not use parent-directory traversal (`../`); modules are `require()`'d only from the capability's own install root.
- **Reserved namespace.** Capability `id` values beginning with `gsd-`, `gsd-core-`, or `anthropic-` are reserved; third-party capabilities using these prefixes are rejected.
- **`taskContentResolver.trackerPrefix` uniqueness, feature-only.** `trackerPrefix` must be unique across the merged first-party ∪ overlay capability set (mirrors `reviewsSection` uniqueness on the reviewer body above); a collision is a build-time violation. `taskContentResolver` is admissible only on `role: "feature"` bodies.

---

## Example — complete `role: "feature"` capability

The following is the canonical UI design-contract capability from ADR-894. It illustrates all major body sections.

```json
{
  "id": "ui",
  "role": "feature",
  "version": "1.0.0",
  "title": "UI design contracts",
  "description": "UI-SPEC design contract and retrospective UI audit for frontend phases.",
  "tier": "standard",
  "requires": [],
  "engines": { "gsd": ">=1.6.0" },
  "runtimeCompat": { "supported": ["*"], "unsupported": [] },
  "skills": ["ui-phase", "ui-review"],
  "agents": ["gsd-ui-checker", "gsd-ui-auditor"],
  "hooks": [],
  "config": {
    "workflow.ui_phase": {
      "type": "boolean",
      "default": true,
      "description": "Enable the UI design-contract gate during planning."
    },
    "workflow.ui_review": {
      "type": "boolean",
      "default": true,
      "description": "Enable the retrospective UI audit."
    },
    "workflow.ui_safety_gate": {
      "type": "boolean",
      "default": true,
      "description": "Block execution on unmet UI-SPEC contracts."
    }
  },
  "steps": [
    {
      "point": "plan:pre",
      "ref": { "skill": "ui-phase" },
      "produces": ["UI-SPEC.md"],
      "consumes": ["CONTEXT.md"],
      "when": "workflow.ui_phase",
      "onError": "skip"
    },
    {
      "point": "verify:post",
      "ref": { "skill": "ui-review" },
      "produces": ["UI-REVIEW.md"],
      "consumes": ["UI-SPEC.md"],
      "when": "workflow.ui_review",
      "onError": "skip"
    }
  ],
  "contributions": [],
  "gates": [
    {
      "point": "execute:wave:post",
      "check": { "query": "ui.safety-gate" },
      "when": "workflow.ui_safety_gate",
      "blocking": true,
      "onError": "halt"
    }
  ]
}
```

Notes on this example:
- `when` on each hook references its own config key; whether the phase is actually a frontend phase is decided inside `ui-phase` (self-gate).
- The `plan:pre` step self-skips on non-frontend phases, producing no `UI-SPEC.md`; the `execute:wave:post` gate's `ui.safety-gate` query passes gracefully when no `UI-SPEC.md` exists.
- A `contribution` follows this shape: `{ "point": "plan:pre", "into": "planner", "produces": [], "consumes": [], "fragment": { "path": "loop/threat-model.md" }, "when": "workflow.security_enforcement" }` (`produces` and `consumes` are required arrays — use `[]` when empty).
