# Executor isolation dispatch (ADR-1239 / #2584 Phase 3)

Read and follow this fragment from `execute-phase.md` step 3 when dispatching a wave.
It owns the per-host dispatch detail so the host workflow stays inside its
ADR-857 Phase 6 byte budget (#1168) — the host step keeps only the `ISOLATION`
resolution and its fail-closed guard.

## Resolve ISOLATION

The resolution rule is shared with every other dispatch site — see
@gsd-core/references/dispatch-isolation-gate.md, the canonical statement of the
`ISOLATION`-not-`RUNTIME` contract (#2652). This fragment keeps the wave-specific
extras (`worktree.reap-orphans`, the `worktree.base-check` auto-degrade) inline below.

Run this in the config-gate step, right after `RUNTIME`/`USE_WORKTREES` are read.

```bash
_GSD_SHIM_NAME="gsd-tools.cjs"; _GSD_RUNTIME_ROOT="${RUNTIME_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"; GSD_TOOLS="${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}"; _gsd_at() { for _p; do if [ -f "$_p" ]; then GSD_TOOLS="$_p"; return 0; fi; done; return 1; }; _gsd_main() { _G="$(git -C "$_GSD_RUNTIME_ROOT" worktree list --porcelain 2>/dev/null | LC_ALL=C sed -n '1s/^worktree //p')"; [ -n "$_G" ] || return 1; for _h in "" /.claude /.codex; do _gsd_at "$_G$_h/gsd-core/bin/$_GSD_SHIM_NAME" && return 0; done; return 1; }; _gsd_id_ok() { case "$("$1" runtime-identity --raw 2>/dev/null || true)" in '{"packageName":"@opengsd/gsd-core"'*'}') return 0;; *) return 1;; esac; }; _gsd_homes() { set -- "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" "${ANTIGRAVITY_CONFIG_DIR:-$HOME/.gemini/antigravity}" "$HOME/.gemini/antigravity-ide" "$HOME/.gemini/antigravity-cli" "${AUGMENT_CONFIG_DIR:-$HOME/.augment}" "${CLINE_CONFIG_DIR:-$HOME/.cline}" "${CODEBUDDY_CONFIG_DIR:-$HOME/.codebuddy}" "${CODEX_HOME:-$HOME/.codex}" "${COPILOT_CONFIG_DIR:-${COPILOT_HOME:-$HOME/.copilot}}" "${CURSOR_CONFIG_DIR:-$HOME/.cursor}" "${HERMES_HOME:-$HOME/.hermes}" "${KILO_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/kilo}" "${KIMI_CONFIG_DIR:-$HOME/.config/agents}" "$HOME/.agents" "${KIMI_CODE_HOME:-$HOME/.kimi-code}" "${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}" "${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}" "${QWEN_CONFIG_DIR:-$HOME/.qwen}" "${TRAE_CONFIG_DIR:-$HOME/.trae}" "${WINDSURF_CONFIG_DIR:-$HOME/.codeium/windsurf}" "${ZCODE_CONFIG_DIR:-$HOME/.zcode}" "${GROK_AGENTS_HOME:-$HOME/.agents}"; for _h; do _gsd_at "$_h/gsd-core/bin/${_GSD_SHIM_NAME}" && return 0; done; return 1; }; if _gsd_at "${_GSD_RUNTIME_ROOT}/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.claude/gsd-core/bin/${_GSD_SHIM_NAME}" "${_GSD_RUNTIME_ROOT}/.codex/gsd-core/bin/${_GSD_SHIM_NAME}" || _gsd_main; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif _gsd_homes; then gsd_run() { node "$GSD_TOOLS" "$@"; }; elif unset -f gsd_run; _G="$(command -v gsd_run)"; [ -n "$_G" ] && _gsd_id_ok "$_G"; then GSD_TOOLS="$_G"; gsd_run() { "$GSD_TOOLS" "$@"; }; else echo "ERROR: gsd-tools.cjs not found at $GSD_TOOLS and no identity-proving gsd_run is on PATH. Run: npx -y @opengsd/gsd-core@latest --claude --local" >&2; exit 1; fi; GSD_IDENTITY_STATUS=unverified; _gsd_id_ok gsd_run && GSD_IDENTITY_STATUS=ok; export GSD_IDENTITY_STATUS; [ "$GSD_IDENTITY_STATUS" = ok ] || echo "WARNING: \"$GSD_TOOLS\" did not prove it is @opengsd/gsd-core - it is either a different package or an @opengsd/gsd-core older than the runtime-identity verb. See docs/how-to/diagnose-a-foreign-gsd-tools.md" >&2; if [ -n "${CLAUDE_ENV_FILE:-}" ] && [ -n "${GSD_TOOLS:-}" ]; then printf "export PATH='%s':\"\$PATH\"\n" "${GSD_TOOLS%/*}" >> "$CLAUDE_ENV_FILE" 2>/dev/null || true; fi
# Isolation is a NEGOTIATED CAPABILITY, not a runtime id (#2584). Fail-closed to none.
# #3045 CORE REDESIGN: `dispatch-isolation` PERSISTS this resolution to the
# run-scoped sentinel the isolation guard hooks read, as an unconditional
# side effect of resolving it — this call is the ONLY way the workflow learns
# ISOLATION at all, so the recording cannot be skipped the way a separate
# "and now also run this to record it" prose instruction could be. `--phase`
# threads the phase identifier into that same atomic write (mode + harnessFlag
# + phase together — see hooks/lib/isolation-sentinel.js for how the guards
# consume it).
# Keep the resolver's own failure DISTINGUISHABLE from a genuine `none`, exactly
# as references/dispatch-isolation-gate.md does — this site declares that gate
# canonical, so it must not carry the older collapsing shape. Both outcomes fail
# closed, which is right, but only one of them may claim the host declared no
# primitive (#2652 review). The decision and whether it is HELD (a degrade an
# earlier step recorded, reported as `none` with `held: true`) come from ONE call,
# exactly as in the gate's own block.
_ISOLATION_JSON=$(gsd_run query dispatch-isolation --json --phase "${PHASE_NUMBER:-}")
_ISOLATION_RC=$?
_ISOLATION_FIELDS=$(printf '%s' "$_ISOLATION_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write((j&&typeof j.isolation==="string"&&/^[a-z-]+$/.test(j.isolation)?j.isolation:"")+" "+(j&&j.held===true?"held:"+(Number.isSafeInteger(j.decidedAt)&&j.decidedAt>=0?j.decidedAt:""):"live"))}catch{process.stdout.write(" live")}})')
_ISOLATION_RAW=${_ISOLATION_FIELDS% *}
_ISOLATION_HELD=${_ISOLATION_FIELDS##* }
if [ $_ISOLATION_RC -ne 0 ] || [ -z "$_ISOLATION_RAW" ]; then
  ISOLATION=none
  ISOLATION_RESOLVED=false      # fail closed, but we did NOT learn a verdict
else
  ISOLATION="$_ISOLATION_RAW"
  ISOLATION_RESOLVED=true
fi
case "$ISOLATION" in
  harness-worktree|orchestrator-worktree|none) ;;
  *) ISOLATION=none; ISOLATION_RESOLVED=false ;;   # out of vocabulary is not a verdict either
esac

# A HELD `none` is a degrade an earlier step of this run recorded for this phase,
# not a capability verdict: run the wave sequentially instead of failing closed.
_RENEW_HELD=""
if [ "$ISOLATION" = "none" ] && [ "$ISOLATION_RESOLVED" = "true" ] && [ "${_ISOLATION_HELD%%:*}" = "held" ]; then
  USE_WORKTREES=false
  _RENEW_HELD="${_ISOLATION_HELD#held:}"
  echo "⚠ Dispatch isolation is held at none: an earlier step of this run degraded phase ${PHASE_NUMBER:-} to sequential dispatch within the last 10 minutes. Running its plans sequentially. _RENEW_HELD=$_RENEW_HELD" >&2
fi

# Project-level opt-out wins on every host; a host with no primitive fails closed.
[ "$USE_WORKTREES" = "false" ] && ISOLATION=none
if [ "$ISOLATION" = "none" ] && [ "$USE_WORKTREES" != "false" ]; then
  if [ "$ISOLATION_RESOLVED" = "true" ]; then
    echo "FATAL: runtime '$RUNTIME' declares no executor-isolation primitive (dispatch.isolation=none) — executors would run unisolated against the main checkout. Set workflow.use_worktrees=false." >&2
  else
    echo "FATAL: could not resolve this runtime's executor-isolation capability — 'gsd_run query dispatch-isolation' failed or returned nothing, so GSD cannot tell whether isolation is available. Refusing to dispatch rather than guess (a guard that cannot verify must not answer 'safe'). Re-run once the gsd-tools shim resolves, or set workflow.use_worktrees=false to run sequentially on purpose." >&2
  fi
  exit 1
fi

# Sweep orphaned locked worktrees from prior crashed sessions (#3707).
[ "$ISOLATION" != "none" ] && gsd_run query worktree.reap-orphans 2>/dev/null || true
# Auto-degrade if HEAD diverged from the fork base (#683) — both isolation models.
if [ "$ISOLATION" != "none" ]; then
  _SHOULD_DEGRADE=$(gsd_run query worktree.base-check --mode "$ISOLATION" --pick shouldDegrade 2>/dev/null || true)
  if [ "$_SHOULD_DEGRADE" = "true" ]; then
    _DEGRADE_MSG=$(gsd_run query worktree.base-check --mode "$ISOLATION" --pick message 2>/dev/null || true)
    [ -n "$_DEGRADE_MSG" ] && printf '%s\n' "$_DEGRADE_MSG" >&2
    USE_WORKTREES=false
    ISOLATION=none
  fi
fi

# Re-resolve (and, as a side effect, re-persist) now that the base-check
# auto-degrade above may have changed $ISOLATION since the first
# `dispatch-isolation` call. `--force-isolation` pushes the FINAL,
# shell-computed value through the SAME single write path
# (`--force-isolation none` also clears the stored harnessFlag, since none
# applies to sequential dispatch). Since #4222 the resolver re-derives the
# #683 base-check degrade itself for the RECORDED decision (as it already
# did the project opt-out, #3737), so a later plain re-query no longer
# overwrites this record with the host capability; this re-record stays
# because it is the one write that carries the shell's FINAL value for every
# degrade, including the ones the resolver cannot see. The isolation
# guard hooks (hooks/gsd-agent-isolation-guard.js,
# hooks/gsd-cursor-subagent-start.js) read this sentinel instead of
# re-deriving a host CAPABILITY from the registry — the registry's
# harness-worktree entry means "this host CAN isolate", not "this dispatch
# SHOULD be isolated", and every degrade above (project opt-out, the #683
# base-check auto-degrade) is a legitimate ISOLATION=none outcome the guards
# must not treat as a bypass. Best-effort: a write failure here must never
# fail the wave — the guards' own sentinel-absent fallback is safe, just less
# precise. A HELD `none` is re-recorded too, for the reason the gate's own
# block gives: the guard reads the record at dispatch time, and the held one
# can name another plan or expire before this wave dispatches. `--renew-held`
# passes the held answer's `decidedAt`, so this re-record does not restart
# the hold (dispatch-isolation-gate.md, "A plain re-query reports the held
# decision").
gsd_run query dispatch-isolation --raw --phase "${PHASE_NUMBER:-}" --force-isolation "$ISOLATION" ${_RENEW_HELD:+--renew-held} ${_RENEW_HELD:+"$_RENEW_HELD"} >/dev/null 2>&1 || true
```

`ISOLATION` — not `RUNTIME` — selects how the wave fans out. These three values are the only
branch points; **never add a `RUNTIME = "codex"` test to the scheduler.** The per-host
invocation detail is descriptor data, surfaced by `inspect-dispatch-isolation --json` as
`harnessFlag` / `exec`.

| `ISOLATION` | Fan-out | What the scheduler does |
|---|---|---|
| `harness-worktree` | host-driven | Pass the host's own declared isolation flag (`harnessFlag`) on each executor dispatch and let the harness create + bind the worktree. GSD runs no git. |
| `orchestrator-worktree` | GSD-driven | GSD creates the worktree (`worktree create`), then process-spawns the executor bound to it via the resolved `exec` argv/cwd. GSD performs all git operations. |
| `none` | none | Plans run inline, sequentially (unchanged). |

Fail-closed is the invariant: an undeclared, unknown, or unresolvable isolation declaration
degrades to `none`, never to an unsafe parallel path. A `harness-worktree` host with no
declared flag, and an `orchestrator-worktree` host whose exec descriptor does not resolve,
both degrade to `none` rather than dispatching executors that only believe they are isolated.

## harness-worktree — pass the host flag

Read the flag once before dispatching; it is descriptor data, never hardcoded per runtime:

```bash
# The flag is the host's DESCRIPTOR, so it is read from the sentinel-free
# `inspect-dispatch-isolation`. The re-record above already wrote it into the
# sentinel with the mode (#3045: a forced `harness-worktree` keeps the host's
# flag), so this read records nothing. A plain `query dispatch-isolation`
# here would hold a per-plan degrade already recorded for another plan of
# this run and answer `none` with no flag (#4904), stopping the whole wave.
HARNESS_FLAG=$(gsd_run query inspect-dispatch-isolation --json 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j&&j.harnessFlag?j.harnessFlag:"")}catch{process.stdout.write("")}})')
[ -n "$HARNESS_FLAG" ] || { echo "FATAL: runtime declares dispatch.isolation=harness-worktree but no harnessIsolationFlag — refusing to dispatch executors that would believe they are isolated." >&2; exit 1; }
```

Substitute `$HARNESS_FLAG`'s value for the `{harnessFlag}` placeholder in the `Agent()` dispatch
in `execute-phase.md` step 3 (on Claude Code it is literally `isolation="worktree"`).

## orchestrator-worktree — GSD creates the worktree and spawns the executor

The host has no harness-native isolation primitive, so **GSD** creates each worktree and process-spawns the executor into it. Fan-out is OS-level (N processes), not the host's subagent tool. Per the Codex `workspace-write` sandbox constraint, **the orchestrator performs every git operation** — create, merge, cleanup; the spawned executor only edits files and commits inside its own worktree.

**Resume-first guard (#4624).** The launching turn may end while external workers are still live — that is expected here, not an error. So before the durable manifest creation block or dispatching ANY plan in this section, sweep for workers a previous session left behind:

```bash
ORCH_ROOT=$(gsd_run query project-context --raw) && [ -n "$ORCH_ROOT" ] || {
  echo "FATAL: cannot resolve orchestrator root" >&2
  exit 1
}
export ORCH_ROOT
gsd_run query worktree.worker-status --root "${ORCH_ROOT}/.claude/worktrees" 2>/dev/null || true
```

(An older installed shim without these verbs reports nothing here — its waves stay owned by the #3707 orphan sweep, as before.)

Every entry with `needsReconciliation: true` (recorded running, process gone) is reconciled from its persisted record — SUMMARY + plan-scoped commits + branch state per `execute-phase/steps/completion-reconciliation.md`, merge if artifact-complete, preserve with recovery information otherwise — then marked with `worker-complete`. An entry that is still `running` with `pidAlive: true` is a live worker — wait on it or leave it running; its terminal state surfaces on the next sweep. One caution: pid reuse on a long-lived host can keep a dead worker reading as alive — when a running entry's `startedAt` is older than the executor timeout budget, inspect its log and worktree before trusting liveness. **Never re-dispatch a recorded plan, and never reconcile on narration alone.**

If the sweep finds the current live wave, re-export its existing manifest after confirming ownership; do not treat a missing shell variable as an abandoned wave.

Run the loop below once per runnable plan in the wave, **one plan at a time** (`git worktree add` races on `.git/config.lock`).

**Before running each bash block below, substitute the plan's identifiers into it** exactly as you do for the `Agent()` prompt on the harness path: replace `{phase_dir}`, `{plan_file}`, `{plan_number}`, `{phase_number}`, `{plan_padded}`, `{plan_id}`, `{phase_name}`, `{project_rel}`, `{config_rel}`, `{prior_wave_summaries}`, `{worker_note}` and `{GSD_WS}` (your own `GSD_WS`: `--ws <name>`, or empty) wherever a bash block or the prompt template uses them with this plan's values. They are template placeholders, not shell variables. `$ORCH_ROOT` and `$EXPECTED_BASE` are real shell variables, already assigned earlier in this step; `$WAVE_WORKTREE_MANIFEST` was initialized above.

First build the executor prompt. It is the **same prompt text the harness path's `Agent()` call uses** — same executor identity, same execution context, same required-reading contract — with only the harness-only framing removed: drop the `<worktree_branch_check>` build-time embed note (this backend pins the base itself via `worktree create --base` and verifies it at merge) and the `<parallel_execution>` harness block (its SUMMARY-commit semantics ride inside the embedded `execute-plan.md` worktree mode). Keep `<objective>`, `<execution_context>`, `<required_reading>`, `${AGENT_SKILLS}`, and `<success_criteria>` from the harness prompt — substituting the worktree-specific `<execution_context>` framing below. The checkpoint gate rule (#3370, in `per-plan-executor-routing.md`) applies here too: add no prompt text refusing or overriding auto-approval for the default `gate="blocking"` — only `blocking-human` always surfaces.

#3637: the process-spawned child has NO host subagent machinery — nothing loads the `gsd-executor` agent definition or the execute-plan workflow unless THIS prompt carries them. A short objective-only prompt forces the child to reconstruct its role from the repository (skill discovery, inference) and leaves it unaware of the gitignored-planning skip semantics, which is how executors ended up force-staging gitignored `SUMMARY.md` files to satisfy an unconditional commit criterion. Build-time embeds below are therefore MANDATORY, and the empty-prompt and placeholder checks after the read fail closed: if any embed source cannot be read, do NOT spawn a generic process and hope — halt the wave (the fail-closed check after `dispatch-isolation` handles the worktree teardown).

Create the prompt file for THIS plan; the block prints its path as `PROMPT_FILE=<path>`:

```bash
# Compose the executor prompt for THIS plan (#5531). The prompt text below the
# block is written to PROMPT_FILE with your file-writing tool, never through
# the shell, so every substituted or inlined text (the ${AGENT_SKILLS} value,
# the role definition, the execute-plan/summary/checkpoints files) reaches the
# prompt unchanged whatever quote characters it holds — apostrophes in a
# persona must NEVER be escaped or stripped.
#
# ORCHESTRATOR BUILD-TIME EMBEDS (do these BEFORE the spawn, in order):
#   1. Inline each file listed in <execution_context> verbatim, in order.
#      An unreadable source file is a halt condition (#3637 fail-closed),
#      never a skip — a child without these texts is not a gsd-executor.
#   2. Substitute this plan's {plan_number}, {phase_number}, {phase_name},
#      {phase_dir}, {plan_file}, {plan_id}, {plan_padded}, {project_rel},
#      {config_rel} and {GSD_WS} placeholders (same values the
#      harness path substitutes into its Agent() prompt). {config_rel} and
#      {project_rel} are the scope-resolved (flat root, GSD_PROJECT, or workstream) repo-relative
#      paths: `${config_path#"${project_root}"/}` from
#      init.execute-phase, and `${project_path#"${project_root}"/}` with `init.resume --pick
#      project_path`, so `${PROJECT_ROOT}/` never doubles an absolute path. {plan_id} is this
#      plan's `id` field from the phase-plan-index JSON — the guard hooks
#      compare it verbatim against the sentinel the per-plan gate wrote, so a
#      paraphrase or omission costs the dispatch its recorded isolation
#      decision.
#   3. Inline the gsd-executor ROLE DEFINITION: read `agents/gsd-executor.md`
#      (resolved against the install root the same way the harness runtime
#      resolves subagent types) and inline it verbatim at the provenance
#      marker below. The agent-skills query alone is NOT sufficient — its
#      block is the skills include list whenever the project configures
#      agent_skills for gsd-executor, and only an UNCONFIGURED non-Claude
#      project gets the full agent file via the #2454 fallback. The child has
#      no host subagent machinery, so the role definition must ride the prompt
#      (#3637 acceptance: resolved agent instructions as launch-level
#      instructions + provenance of which role definition was used).
# Resolve TDD-applicability for THIS plan (#4266/#4272) — fail closed on
# command failure, mirroring the ISOLATION resolution above: an absent
# verdict must never silently resolve to "not TDD" (ADR-3473 §8.4), since
# that would silently drop a real TDD plan's RED/GREEN/REFACTOR procedure.
_TDD_APPLICABLE_RAW=$(gsd_run query phase.tdd-applicable "{phase_dir}/{plan_file}" --pick applicable 2>/dev/null)
_TDD_APPLICABLE_RC=$?
if [ $_TDD_APPLICABLE_RC -ne 0 ]; then
  echo "FATAL: could not resolve TDD-applicability for plan {plan_number} — 'gsd_run query phase.tdd-applicable' failed. Refusing to guess whether this dispatch needs the TDD procedure. Halting." >&2
  exit 1
fi
TDD_APPLICABLE="$_TDD_APPLICABLE_RAW"

# The prompt file lives under ORCH_ROOT/.claude, inside every host's writable
# root (the worktrees live there too). Its name is keyed by plan so the
# read-and-check block finds it by name pattern; leftover files of this plan are removed first.
# The name carries a digest of this wave's full manifest path, so two orchestrators in one checkout never touch
# each other's file for the same phase and plan numbers. A prompt file a crashed wave left
# behind is swept once it is a day old.
# The halts that #5531 adds exit with codes of the exit-code registry (docs/reference/exit-codes.md),
# chosen by meaning: every one is 69 UNAVAILABLE (a prerequisite is absent or the input is
# unreadable): the directory, the file or a leftover cannot be created or removed, the read-and-check
# block finds no prompt file or more than one, or the file holds a NUL byte or cannot be read.
# The guards that were already here keep exit 1.
_PROMPT_PREFIX='gsd-executor-prompt'
_PROMPT_WAVE=$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$WAVE_WORKTREE_MANIFEST") || exit 69
[ -n "$_PROMPT_WAVE" ] || exit 69
_PROMPT_STEM="${_PROMPT_PREFIX}-${_PROMPT_WAVE}-{phase_number}-{plan_number}"
mkdir -p "${ORCH_ROOT}/.claude" || { echo "FATAL: could not create ${ORCH_ROOT}/.claude for the executor prompt file of plan {plan_number}. Halting." >&2; exit 69; }
find -H "${ORCH_ROOT}/.claude" -maxdepth 1 -name "${_PROMPT_PREFIX}-*" -mmin +1440 -exec rm -rf -- {} + 2>/dev/null || :
find -H "${ORCH_ROOT}/.claude" -maxdepth 1 -type f -name "${_PROMPT_STEM}-??????" -exec rm -rf -- {} + || { echo "FATAL: could not remove a leftover executor prompt file of plan {plan_number} under ${ORCH_ROOT}/.claude. Halting." >&2; exit 69; }
PROMPT_FILE=$(mktemp "${ORCH_ROOT}/.claude/${_PROMPT_STEM}-XXXXXX") || { echo "FATAL: could not create executor prompt file for plan {plan_number} (is ${ORCH_ROOT}/.claude writable?). Halting." >&2; exit 69; } # XXXXXX path-final on BSD/macOS (#1520)
echo "PROMPT_FILE=$PROMPT_FILE"
echo "TDD_APPLICABLE=$TDD_APPLICABLE"
```

Write the template below to the `PROMPT_FILE` path block 1 printed, with your file-writing tool and never through the shell, every build-time embed and placeholder substituted. Resolve the conditional embed line of the template from the verdict line block 1 printed after `PROMPT_FILE=`: replace the whole line, its trailing `#` comment included, with `- tdd.md` when the verdict is `true` and with nothing otherwise, and never guess it. `mktemp` created that file empty, so a file tool that refuses to overwrite a file it has not read must read it first:

```text
<objective>
Execute plan {plan_number} of phase {phase_number}-{phase_name}.
[gsd:dispatch phase="{phase_number}" plan="{plan_id}"]
Commit each task atomically. Create SUMMARY.md.
Do NOT update STATE.md or ROADMAP.md — the orchestrator owns those writes after all worktree agents in the wave complete.
</objective>
<workstream>GSD_WS="{GSD_WS}"</workstream>

<execution_context>
You are the gsd-executor agent running in a git worktree GSD created for you.
Your working directory IS that worktree. Do not cd elsewhere, and do not run
any git command that targets the main checkout. Use normal git commits WITH
hooks. Do NOT use --no-verify.

ORCHESTRATOR build-time embed (NOT a child-process runtime step): the files
below were inlined verbatim into this prompt before you were spawned. If any
section below is missing or truncated, stop and report it — do not improvise
the executor workflow from repository search.
- execute-plan.md (the executor workflow you run, including its worktree-mode
  SUMMARY commit semantics and the gitignored-planning skip contract)
- summary.md template
- checkpoints.md
${TDD_APPLICABLE ? "- tdd.md" : ""}  # #3990/#4265: only when this dispatch is TDD (plan type: tdd, a tdd="true" task, or workflow.tdd_mode config)
- worktree-path-safety.md
- agents/gsd-executor.md (the ROLE DEFINITION you are executing — its steps
  0/0a/0b per-commit HEAD/cwd-drift/path-guard discipline applies to every
  commit you make in this worktree, and its final_commit contract is the
  authority for the skip semantics in <success_criteria>)

(Inline the actual contents of each file above at compose time — this block
is the provenance record of what was embedded and where it came from.)

REQUIRED ORDER: Write SUMMARY.md, commit, then any narration.
</execution_context>

<required_reading>
Read these files at execution start using the Read tool.
First resolve repo root so every path is anchored:
PROJECT_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
- ${PROJECT_ROOT}/{phase_dir}/{plan_file} (Plan — THE plan you are executing)
- ${PROJECT_ROOT}/{project_rel} (Project context — core value, requirements, evolution rules)
- ${PROJECT_ROOT}/{config_rel} (Config, if exists)
- ${PROJECT_ROOT}/CLAUDE.md (Project instructions, if exists — follow project-specific guidelines and coding conventions)
- ${PROJECT_ROOT}/.claude/skills/ or ${PROJECT_ROOT}/.agents/skills/ (Project skills, if either exists — read SKILL.md frontmatter; full file only if description fits or is missing; follow its rules)
- ${PROJECT_ROOT}/{phase_dir}/*-CONTEXT.md (User decisions from discuss-phase — honors locked choices; skip silently when none exist)
- ${PROJECT_ROOT}/{phase_dir}/*-RESEARCH.md (Technical research — pitfalls and patterns to follow; skip silently when none exist)
- ${PROJECT_ROOT}/{prior_wave_summaries} (SUMMARY.md files from earlier waves in this phase — what was already built; PARALLEL WAVES especially must not duplicate or clobber sibling work; substitute the empty string when this is wave 1)
</required_reading>

<mcp_tools>
If CLAUDE.md or project instructions reference MCP tools, prefer those tools
over Grep/Glob for code navigation when available. Check tool availability
first — fall back to Grep/Glob if not accessible.
</mcp_tools>

${AGENT_SKILLS}

<success_criteria>
- [ ] All tasks executed
- [ ] Each task committed individually
- [ ] SUMMARY.md created in the plan directory and committed — OR an
      intentional skip recorded (skipped_gitignored when .planning is
      gitignored, skipped_commit_docs_false when commit_docs is disabled).
      Never force-stage gitignored planning artifacts: git add -f on
      .planning paths is forbidden. An intentional skip is a success path.
- [ ] No modifications to shared orchestrator artifacts (the orchestrator handles all post-wave shared-file writes)
</success_criteria>
```

Then read it back and check it:

```bash
# This block runs as its own command: it finds the file block 1 created by the
# same plan-keyed name pattern, so no path text is spliced into shell source.
# `find` takes the pattern as an argument: an unmatched pattern is not a shell
# glob error under bash or zsh. No match, or more than one, halts. The exit codes of
# these halts are listed in block 1.
_PROMPT_PREFIX='gsd-executor-prompt'
_PROMPT_WAVE=$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$WAVE_WORKTREE_MANIFEST") || exit 69
[ -n "$_PROMPT_WAVE" ] || exit 69
_PROMPT_NAME="${_PROMPT_PREFIX}-${_PROMPT_WAVE}-{phase_number}-{plan_number}-??????"
# Count the matches, not the lines of the output, so a newline in a path cannot read as two files.
_PROMPT_HITS=$(find -H "${ORCH_ROOT}/.claude" -maxdepth 1 -type f -name "$_PROMPT_NAME" -exec printf x \; 2>/dev/null || :)
if [ "${#_PROMPT_HITS}" -ne 1 ]; then
  find -H "${ORCH_ROOT}/.claude" -maxdepth 1 -name "$_PROMPT_NAME" -exec rm -rf -- {} + 2>/dev/null || :
  echo "FATAL: found no executor prompt file, or more than one, for plan {plan_number}. Halting." >&2
  exit 69
fi
PROMPT_FILE=$(find -H "${ORCH_ROOT}/.claude" -maxdepth 1 -type f -name "$_PROMPT_NAME" 2>/dev/null)
# Count bytes in the C locale: BSD tr stops at the first byte that is not valid in the user's locale.
_PROMPT_BYTES=$(LC_ALL=C wc -c 2>/dev/null < "$PROMPT_FILE" || :)
_PROMPT_NONNUL=$(LC_ALL=C tr -d '\000' 2>/dev/null < "$PROMPT_FILE" | LC_ALL=C wc -c || :)
if [ -z "$_PROMPT_BYTES" ] || [ -z "$_PROMPT_NONNUL" ]; then
  rm -rf -- "$PROMPT_FILE" || :
  echo "FATAL: could not count the bytes of the executor prompt file for plan {plan_number}. Halting." >&2
  exit 69
fi
if [ "$_PROMPT_BYTES" -ne "$_PROMPT_NONNUL" ]; then
  rm -rf -- "$PROMPT_FILE" || :
  echo "FATAL: executor prompt file for plan {plan_number} holds a NUL byte, which a shell variable cannot carry. Halting." >&2
  exit 69
fi
if EXECUTOR_PROMPT=$(cat -- "$PROMPT_FILE" 2>/dev/null && printf x); then _PROMPT_RC=0; else _PROMPT_RC=$?; fi
EXECUTOR_PROMPT=${EXECUTOR_PROMPT%x}
rm -rf -- "$PROMPT_FILE" || { echo "FATAL: could not remove the executor prompt file for plan {plan_number}. Halting." >&2; exit 69; }
[ "$_PROMPT_RC" -eq 0 ] || { echo "FATAL: executor prompt file for plan {plan_number} is missing or unreadable. Halting." >&2; exit 69; }
[ -n "$EXECUTOR_PROMPT" ] || { echo "FATAL: executor prompt is empty for plan {plan_number}." >&2; exit 1; }
# #3637 fail-closed verification. Two classes of check:
#   (a) template completeness — the prompt must carry the required-reading
#       contract and the skip semantics at all (catches wholesale truncation
#       back to the objective-only prompt);
#   (b) embed PERFORMANCE — the compose-time placeholders must actually be
#       gone. A raw, un-embedded template still contains its own
#       instructions-about-instructions (the provenance parenthetical and the
#       un-substituted persona marker); those strings surviving to spawn time
#       mean the embeds were skipped and the child would hold instructions
#       about files it never received — the milder recurrence of #3637.
# These run BEFORE worktree creation, so a gate exit leaves nothing to tear
# down; the post-dispatch-isolation fail-closed check governs the worktree
# itself once one exists.
grep -q '<required_reading>' <<<"$EXECUTOR_PROMPT" || {
  echo "FATAL: executor prompt for plan {plan_number} is missing the required-reading contract — the template is truncated. Halting rather than spawning a generic process." >&2
  exit 1
}
grep -q 'skipped_gitignored' <<<"$EXECUTOR_PROMPT" || {
  echo "FATAL: executor prompt for plan {plan_number} is missing the gitignored-planning skip semantics — executors without them force-stage planning artifacts (#3637). Halting." >&2
  exit 1
}
grep -q 'Inline the actual contents' <<<"$EXECUTOR_PROMPT" && {
  echo "FATAL: executor prompt for plan {plan_number} still contains its compose-time placeholder — the build-time embeds were not performed. Halting rather than dispatching instructions-about-instructions (#3637)." >&2
  exit 1
}
grep -q '\${AGENT_SKILLS}' <<<"$EXECUTOR_PROMPT" && {
  echo "FATAL: executor prompt for plan {plan_number} still contains the un-substituted \${AGENT_SKILLS} marker — the role definition was not spliced in (#3637). Halting." >&2
  exit 1
}
if grep -q '\${TDD_APPLICABLE' <<<"$EXECUTOR_PROMPT"; then
  echo "FATAL: executor prompt for plan {plan_number} still contains the un-substituted \${TDD_APPLICABLE marker — the TDD-applicability decision was not resolved into the prompt (#4266). Halting." >&2
  exit 1
fi
```

The prompt reaches the shell only as file contents read by `cat`, so apostrophes, `$(...)`, backticks and quotes in the template or in any spliced embed are never parsed or run; do not escape them. The read-back appends a sentinel `x` inside the command substitution and strips it, which keeps the trailing newlines `$(...)` would drop, so a CRLF, a BOM or trailing newlines the file tool writes reach the executor as written. A prompt file that holds a NUL byte halts instead, because a shell variable cannot carry one.

Run the blocks in one shell, each as its own command: `$ORCH_ROOT`, `$EXPECTED_BASE` and `$WAVE_WORKTREE_MANIFEST` stay set, and `$EXECUTOR_PROMPT` from the read-and-check block reaches the spawn block. No path text is handed from block 1 to the read-and-check block: it finds the file by the same plan-keyed name pattern block 1 created it with.

The read-and-check block halts, after removing every match, when the name pattern matches no file or more than one. It reads the file without letting an unreadable file stop it before the FATAL message, and removes the file on every halt, the NUL halt included. On any other halt before the read-and-check block (an unreadable embed source, a failed write of `PROMPT_FILE`, a wave halt), run `rm -rf --` on the path block 1 printed before halting.

Then create the worktree and resolve the spawn:

```bash
# 1. Create the worktree. Bounded, manifest-recorded, fail-closed, and
#    root-confined by the verb itself — never hand-roll `git worktree add`.
AGENT_ID="agent-p{plan_number}-$(date -u +%s)"
WT_BRANCH="worktree-${AGENT_ID}"
WT_PATH="${ORCH_ROOT}/.claude/worktrees/${AGENT_ID}"
CREATE_JSON=$(gsd_run query worktree.create \
  --manifest "$WAVE_WORKTREE_MANIFEST" \
  --agent-id "$AGENT_ID" \
  --path "$WT_PATH" \
  --branch "$WT_BRANCH" \
  --base "$EXPECTED_BASE" \
  --root "$ORCH_ROOT" \
  --files "$PLAN_FILES" \
  --deletions "$PLAN_DELETIONS" 2>&1) || {
    echo "FATAL: worktree create failed for plan {plan_number}: $CREATE_JSON" >&2
    exit 1
  }

# 2. Resolve the host's headless-exec argv for that worktree. Descriptor
#    data — command, args, cwd flag and prompt flag all come from the
#    capability descriptor, so no host is named here. Scoped to this plan
#    (#6303), so a hold reaches it only through a `none` this plan's own
#    caller recorded, which per-plan-worktree-gate.md replaces for a plan
#    decided `true` (#4904); a held host answer is exec:null and halts below.
#    The prompt goes as a file: Linux caps one argument at 131071 bytes (#7147),
#    and `printf` is a builtin, so writing the file has no such cap.
WORKER_PROMPT="${WT_PATH}.worker.prompt"
(umask 077; printf '%s' "$EXECUTOR_PROMPT" > "$WORKER_PROMPT") || { rm -f -- "$WORKER_PROMPT"; echo "FATAL: could not write the worker prompt file $WORKER_PROMPT for plan {plan_number}. Halting." >&2; exit 69; }
EXEC_JSON=$(gsd_run query dispatch-isolation --json \
  --phase "${PHASE_NUMBER:-}" --plan "{plan_id}" \
  --cwd-target "$WT_PATH" \
  --prompt-file "$WORKER_PROMPT") || EXEC_JSON=''
# A non-null executorRuntime with a null fallback means the plan declared executor_runtime and the
# route resolved the TARGET runtime's exec: follow execute-phase/steps/cross-runtime-executor-dispatch.md
# for the launch record (--executor-runtime) and reconciliation. The prompt above is reused unchanged.
# That plan may reach this block on a phase whose ISOLATION is harness-worktree: the per-plan answer
# from per-plan-worktree-gate.md Part 2 overrides the phase-level value for that plan only.

# 3. MANDATORY fail-closed check. `dispatch-isolation` degrades to
#    isolation:"none" / exec:null rather than exiting non-zero, so the
#    command substitution above ALWAYS "succeeds" — the exit code proves
#    nothing. A worktree already exists at this point (step 1 is a real side
#    effect), so an unusable exec must NOT be spawned and must NOT be left
#    behind as an orphan: tear it down through the manifest-scoped cleanup
#    and halt rather than silently running the wave unisolated.
EXEC_OK=$(printf '%s' "$EXEC_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j&&j.isolation==="orchestrator-worktree"&&j.exec&&j.exec.command?"true":"false")}catch{process.stdout.write("false")}})')
if [ "$EXEC_OK" != "true" ]; then
  rm -f -- "$WORKER_PROMPT"
  echo "FATAL: could not resolve an orchestrator-exec invocation for plan {plan_number} after its worktree was created. The wave is halted rather than run unisolated. Retained for inspection: $WT_PATH (branch $WT_BRANCH, recorded in $WAVE_WORKTREE_MANIFEST) — run 'gsd_run query worktree.cleanup-wave --manifest \"$WAVE_WORKTREE_MANIFEST\"' to merge/clean it." >&2
  exit 1
fi
# A host that takes the prompt in `args` has no further use for the file.
case "$EXEC_JSON" in *'"stdinFile"'*) ;; *) rm -f -- "$WORKER_PROMPT" ;; esac
```

`--files` carries the plan's declared `files_modified` (the same `PLAN_FILES` the per-plan worktree gate extracts) so this backend routes through the SAME advisory scope-conformance check the Claude worktree path uses at merge (#2596) — one validation, both backends. It is advisory and never blocks; omitting it just skips the check.

`--deletions` carries the plan's declared `files_deleted` (`PLAN_DELETIONS`, extracted alongside `PLAN_FILES`) so this backend also routes through the deletions guard's opt-in (#3003). Unlike `--files` this one is **not** advisory: omitting it leaves the guard blocking on any deletion at all, which would make a plan that declares a removal merge on the harness path and fail here. Every dispatch surface that records a worktree must pass it.

`worktree create` records the entry in `$WAVE_WORKTREE_MANIFEST` itself, so **do not** call `worktree.record-agent` for these plans — that verb is the harness-path counterpart, used because the harness creates the worktree behind GSD's back. Double-recording is deduped by path+branch, but the create verb is the single writer here.

Spawn `EXEC_JSON.exec`'s `command` + `args` as a background process with its working directory set to `EXEC_JSON.exec.cwd`, capturing the PID (`WORKER_PID=$!`) and redirecting stdout+stderr into a per-worker log placed BESIDE the worktree — `${WT_PATH}.worker.log`, not inside it: cleanup removes the worktree, and the log plus the lifecycle record must survive it. The `cwd` is returned for **every** host, including those whose descriptor has no cwd flag (`cwdFlag: null`) and therefore bind through the process's own working directory — always set it, never assume the flag did the job. Launch from a shell that has `cd`'d into it (`cd "$cwd" && command args &`), not from a process API that only sets the child's working directory: OpenCode 2.x resolves its directory from `$PWD` and ignores a bare cwd change, so a stale inherited `$PWD` would bind the worker to the main checkout. When `EXEC_JSON.exec.stdinFile` is set, the host reads the prompt from stdin: add `< "<that path>"` to the launch (`cd "$cwd" && command args < "<stdinFile>" &`). Without the redirect the worker has no prompt. Keep that file until the worker is terminal: its shell opens it asynchronously.

**Record the launch before any wait (#4624).** A bare background `wait` left the wave with no durable lifecycle: when the orchestrator's turn ended first, a finished worker sat undiscovered and a blocked one sat unreported, and a resumed session had nothing to recover from. Immediately after the spawn — before waiting on anything — persist the launch identity and result location:

```bash
WORKER_LOG="${WT_PATH}.worker.log"
gsd_run query worktree.worker-record \
  --path "$WT_PATH" \
  --pid "$WORKER_PID" \
  --plan "{plan_number}" \
  --summary-path "{phase_dir}/{plan_padded}-SUMMARY.md" \
  --log-file "$WORKER_LOG" || {
    echo "FATAL: worker launch not recorded for plan {plan_number} — either a running record already exists for this worktree (a resumed session dispatched it: reconcile that worker per completion-reconciliation.md, never spawn a second one) or the record write failed (surface the error output)." >&2
    exit 1
  }
```

**Wait until terminal, reconcile BEFORE recording the outcome (#4217/#4624).** Wait for the wave's executors to reach a terminal process state (`wait` on the captured PIDs, or poll `worktree.worker-status --root "${ORCH_ROOT}/.claude/worktrees"` and read `pidAlive`). While a worker's record is `running`, it is a reconciliation candidate the moment its process dies — a crash between classification and recording can never strand it. So the ordering is: run the **existing** artifact reconciliation (`execute-phase/steps/completion-reconciliation.md`) FIRST — SUMMARY + plan-scoped commits + branch state decide the outcome: a worker that exits 0 with no artifacts is not done, and one that exits non-zero with artifacts complete may still merge. Merge artifact-complete workers through the manifest-only gauntlet below; preserve a blocked/failed worktree untouched. Only then record the terminal outcome, carrying the recovery information:

```bash
rm -f -- "${WT_PATH}.worker.prompt" # the worker is terminal
gsd_run query worktree.worker-complete --path "$WT_PATH" --exit-code "$WORKER_EXIT" \
  --note "{worker_note}"
```

`{worker_note}` carries the blocker description and the log path for a preserved worktree (`$WT_PATH.worker.log`), or is empty for a clean finish.

The executor never touches `STATE.md`/`ROADMAP.md`, and that guard needs no new code — `execute-plan` auto-detects worktree mode via the `IS_WORKTREE` (`.git`-is-a-file) primitive, which a GSD-created worktree trips identically to a harness-created one.

Merge-back, validation, and cleanup are the **existing** gauntlet, unchanged: the serialized `worktree.cleanup-wave` merge loop that stops the wave and retains the worktree on conflict, and manifest-only cleanup (never glob-inferred). Because the manifest shape is identical, the orchestrator path reuses it verbatim.

> **Declared-scope conformance (#2596):** ADR-1239 specifies that *both* isolation adapters route their merge through a check that each plan branch's committed diff stayed inside its declared `files_modified` scope. That check now exists, advisory-first, and is wired into **both** paths: this one passes `--files "$PLAN_FILES"` to `worktree create` above, the harness path passes it to `worktree record-agent`, and `cleanup-wave` runs the one comparison for both. A path outside the declared scope is reported in the result's `warnings` array; it does not block the merge. Promotion to a hard gate is a separate, disclosed change.

## Orchestrator worktree resolution & cleanup guards (#630)

When running wave execution and cleanup guards (both templated cleanup and cleanup-tail), `PRIMARY_WT` must be resolved from `orchestrator_root` persisted in the manifest (`WAVE_WORKTREE_MANIFEST`), not from `git worktree list`'s first entry.

The first entry of `git worktree list` is always the main/primary repository checkout. In parallel workstreams, per-phase lanes, or secondary worktrees, the orchestrator's own worktree is NOT the first entry. Resolving from the first entry would pin a non-primary orchestrator off its own branch, tripping the `#3174` drift assertion. Resolving from `orchestrator_root` recorded at dispatch time ensures cleanup pins back to the orchestrator's own working tree. First-entry resolution survives only as a guarded fallback for legacy pre-#630 manifests.

## Durable wave manifest (#4853)

Keep this section after the isolation preamble. That preamble is the file's
first bash fence, and readers treat it as the `gsd_run` definition.

Run this block from `execute-phase.md` step 3 (inline dispatch) and from
`capabilities/claude-orchestration/docs/workflow-backend-dispatch.md` (Workflow-tool
path) **before** any executor is spawned, once per wave, when worktrees are in use and
`WAVE_WORKTREE_MANIFEST` is unset. The inline caller runs the resume-first guard
before this block on the orchestrator-worktree path. If the variable was lost,
re-export the known owned wave path using `worktree.manifest-path --phase-dir <dir> --wave N --raw`;
do not recreate a live wave. It is the only copy of the creation script:
both callers point here so the host file stays under the byte ceiling and the
two paths cannot drift.

The manifest is `{phase_dir}/wave-{N}-manifest.json` for wave `N` in `1..999`.
Creation is exclusive (`wx`). A tracked manifest is fatal. A pre-existing
manifest, including a directory or symlink at that path, blocks until
ownership and worker liveness are established. Never clean up a live wave;
only reconcile a confirmed stopped wave with `worktree.cleanup-wave`. The cleanup tail keeps the manifest
when a listed worktree remains (a detached one is never removed). An empty
manifest needs `cleanup-wave --allow-empty`. `orchestrator_root`
is the dispatch-time `gsd_run query project-context --raw` root, so later cleanup pins to
this orchestrator's worktree rather than `git worktree list`'s first entry (#630).

```bash
if [ "${USE_WORKTREES:-true}" != "false" ] && [ "${USE_WORKTREES_FOR_PLAN:-true}" != "false" ] && [ -z "${WAVE_WORKTREE_MANIFEST:-}" ]; then
  _PA="${PHASE_NUMBER:-}"; [ -z "$_PA" ] && [ -n "${PHASE_DIR:-}" ] && { _PD="${PHASE_DIR//\\//}"; _PD="${_PD%/}"; _PA="${_PD##*/}"; }
  _INDEX=""; [ -n "$_PA" ] && _INDEX=$(gsd_run query phase-plan-index "$_PA" 2>/dev/null || true)
  WAVE_NUM=$(CURRENT_WAVE="${CURRENT_WAVE:-}" INDEX="$_INDEX" node -e '
const cw=(process.env.CURRENT_WAVE||"").trim();let wave=cw&&!/^\{N\}$/.test(cw)?cw:"",pw="";
try{const idx=JSON.parse(process.env.INDEX||"{}");const pl=idx.plans||[];
if(wave&&pl.some(p=>String(p.wave)===wave&&!p.has_summary))pw=wave;
else{const inc=pl.find(p=>!p.has_summary);if(inc?.wave!=null)pw=String(inc.wave);}
}catch{}
if(!wave)wave=pw;else if(pw&&wave!==pw){console.error("FATAL: CURRENT_WAVE ("+wave+") disagrees with phase plan wave ("+pw+")");process.exit(1);}
if(!wave||!/^[1-9][0-9]{0,2}$/.test(wave)){console.error("FATAL: cannot resolve wave number before worktree dispatch");process.exit(1);}
process.stdout.write(wave);
') || { printf '%s\n' '{"ok":false,"reason":"unresolved_wave"}'; exit 1; }
  _MP_FLAG="--phase"; _MP_VAL="${PHASE_NUMBER:-}"; [ -n "${PHASE_DIR:-}" ] && { _MP_FLAG="--phase-dir"; _MP_VAL="$PHASE_DIR"; }
  [ -z "$_MP_VAL" ] && { echo "FATAL: neither PHASE_DIR nor PHASE_NUMBER is set before worktree dispatch" >&2; exit 1; }
  WAVE_WORKTREE_MANIFEST=$(gsd_run query worktree.manifest-path "$_MP_FLAG" "$_MP_VAL" --wave "$WAVE_NUM" --raw) || exit 1
  case "$WAVE_WORKTREE_MANIFEST" in /*|[A-Za-z]:[/\\]*) ;; *)
    echo "FATAL: worktree.manifest-path returned non-absolute or empty path: '$WAVE_WORKTREE_MANIFEST'" >&2
    exit 1 ;; esac
  EXISTING_MANIFESTS=$(gsd_run query worktree.manifest-path "$_MP_FLAG" "$_MP_VAL" --raw) || exit 1
  _RECOVERY_HINT="If cleanup reports empty_manifest, inspect the wave worktrees before retrying with --allow-empty. If it reports invalid_manifest_json, preserve the file and reconcile the worktrees manually."
  if [ -n "$EXISTING_MANIFESTS" ]; then
    while IFS= read -r m; do
      [ -z "$m" ] && continue
      if ! _TRACKED=$(git -C "$(dirname "$m")" --literal-pathspecs ls-files -- "${m##*/}"); then
        echo "FATAL: cannot verify tracked status of wave manifest at $m" >&2
        exit 1
      fi
      if [ -n "$_TRACKED" ]; then
        printf '%s\n' '{"ok":false,"reason":"manifest_tracked_in_git"}'
        echo "FATAL: wave manifest at $m is tracked by git. Untrack: git rm --cached \"$m\"; commit the index deletion before retrying" >&2
        exit 1
      fi
      if [ -f "$m" ]; then
        echo "BLOCKED: pre-existing wave manifest found at $m from an earlier/interrupted run. Confirm no worker or other session owns this wave before reconciling with: gsd_run query worktree.cleanup-wave --manifest \"$m\". $_RECOVERY_HINT" >&2
        exit 1
      fi
    done <<< "$EXISTING_MANIFESTS"
  fi
  # A directory or symlink is not a manifest the finder lists (`lstat` isFile is
  # false), so the loop above does not see it. Refuse before the exclusive create.
  if [ -e "$WAVE_WORKTREE_MANIFEST" ] || [ -L "$WAVE_WORKTREE_MANIFEST" ]; then
    echo "BLOCKED: pre-existing wave manifest found at $WAVE_WORKTREE_MANIFEST from an earlier/interrupted run. Confirm no worker or other session owns this wave before reconciling with: gsd_run query worktree.cleanup-wave --manifest \"$WAVE_WORKTREE_MANIFEST\". $_RECOVERY_HINT" >&2
    exit 1
  fi
  # Persist dispatch-time orchestrator root to manifest so wave-cleanup pins to orchestrator's OWN worktree (#630).
  ORCH_ROOT=$(gsd_run query project-context --raw) && [ -n "$ORCH_ROOT" ] || {
    echo "FATAL: cannot resolve orchestrator root" >&2
    exit 1
  }
  ORCH_ROOT="$ORCH_ROOT" MANIFEST="$WAVE_WORKTREE_MANIFEST" node -e 'const fs=require("fs");fs.writeFileSync(process.env.MANIFEST,JSON.stringify({orchestrator_root:process.env.ORCH_ROOT,worktrees:[]})+"\n",{flag:"wx"})' || exit 1
  export WAVE_WORKTREE_MANIFEST
fi
```

## Empty wave retirement (#4853)

Invoke only at execute-phase step 5.5, when this wave has no recorded worktrees.
First inspect worker status, `git worktree list`, and all agent branch refs.
Confirm no worker or other session owns the wave and no unrecorded work
needs reconciliation. If any ownership is uncertain, stop; never clean by
discovery. This block removes only the current, positively empty manifest.

```bash
if [ -n "${WAVE_WORKTREE_MANIFEST:-}" ]; then
  if ! git worktree list --porcelain >/dev/null; then exit 1; fi
  _WAVE_BRANCHES=$(git branch --list 'worktree-agent-*' 'agent-*' 'worktree-wf_*') || exit 1
  if [ -n "$_WAVE_BRANCHES" ]; then
    echo "BLOCKED: found agent-style branches:" >&2
    printf '%s\n' "$_WAVE_BRANCHES" >&2
    echo "Inspect these branches; once none belongs to this wave, retire the empty manifest with: gsd_run query worktree.cleanup-wave --manifest \"$WAVE_WORKTREE_MANIFEST\" --allow-empty" >&2
    exit 1
  fi
  node -e 'const fs=require("fs");const p=process.argv[1];const j=JSON.parse(fs.readFileSync(p,"utf8"));if(!Array.isArray(j.worktrees)||j.worktrees.length!==0)process.exit(1)' "$WAVE_WORKTREE_MANIFEST" || exit 1
  gsd_run query worktree.cleanup-wave --manifest "$WAVE_WORKTREE_MANIFEST" --allow-empty || exit 1
  [ ! -e "$WAVE_WORKTREE_MANIFEST" ] && [ ! -L "$WAVE_WORKTREE_MANIFEST" ] || exit 1
  unset WAVE_WORKTREE_MANIFEST
fi
```
