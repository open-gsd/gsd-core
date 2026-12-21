# GSD Core documentation

Documentation is organised into four quadrants: **tutorials** help you learn by doing, **how-to guides** solve specific tasks, **reference** states authoritative facts, and **explanation** explores concepts and design decisions.

Language versions: [English](README.md) · [Português (pt-BR)](pt-BR/README.md) · [日本語](ja-JP/README.md) · [简体中文](zh-CN/README.md)

---

## Tutorials

- [Your first project](tutorials/your-first-project.md) — install to first shipped phase, one guaranteed path
- [Onboarding an existing codebase](tutorials/onboarding-an-existing-codebase.md) — bring GSD Core to a brownfield repo
- [Build your first capability](tutorials/build-your-first-capability.md) — author a tiny declarative capability and watch it act in the loop
- [Install your first capability](tutorials/install-your-first-capability.md) — install a third-party capability end-to-end: consent, verify, check for updates, remove
- [Embed GSD in a new host](tutorials/embed-gsd-in-a-new-host.md) — embed the orchestration loop into a brand-new host, step by step

---

## How-to guides

- [Install on your runtime](how-to/install-on-your-runtime.md) — runtime-specific install steps for all 18 supported runtimes
- [Start a GSD workflow from Pi](how-to/start-a-gsd-workflow-from-pi.md) — run `/skill:gsd-<command>` (or `/gsd <command>`) in Pi instead of getting a JSON dump from `/gsd`
- [Run two sessions with roles](how-to/run-two-sessions-with-roles.md) — pause under `--role`, resume it in another session, and have a second session find no handoff to take
- [Check that GSD's guards run on Pi](how-to/check-gsd-guards-on-pi.md) — confirm the secret-read guard blocks a `.env` read in Pi and turn on the opt-in hooks
- [Let agents read a committed env template](how-to/let-agents-read-a-committed-env-template.md) — exempt one committed file, such as a placeholder `.env.production`, from the secret-read guard while every other secret file stays blocked
- [Install GSD as a Pi package](how-to/install-gsd-as-a-pi-package.md) — `pi install npm:@opengsd/gsd-core` instead of the gsd-core installer, with the same commands and extension
- [Enable Serply for web research](how-to/enable-serply-web-research.md) — set the key, register the Serply MCP server, and confirm the researcher agents pick it over the built-in `websearch`
- [Enable Keenable for web research](how-to/enable-keenable-web-research.md) — set the key, register the Keenable MCP server, and confirm the researcher agents pick it over the built-in `websearch`
- [Enable WebRouter for web research](how-to/enable-webrouter-web-research.md) — turn on the opt-in flag, register the WebRouter MCP server, and confirm the researcher agents pick it over the built-in `websearch`
- [Enable TinyFish for web research](how-to/enable-tinyfish-web-research.md) — turn on the opt-in flag, register the TinyFish MCP server, and confirm the researcher agents pick it over the built-in `websearch`
- [Install a minimal GSD and add skills later](how-to/install-minimal-and-add-skills.md) — install only the core skills, then grow the surface with profiles and `/gsd-surface`
- [Attach a plugin-provided skill to a GSD agent](how-to/attach-a-plugin-skill-to-a-gsd-agent.md) — use the `global:plugin:skill` entry form to load Claude Code plugin skills into agent prompts
- [Run a plan on another runtime](how-to/run-a-plan-on-another-runtime.md) — declare `executor_runtime` on a plan so a different runtime's CLI executes it, with the gate, the model source and every fallback reason
- [Enable the Claude orchestration Workflow backend (BETA)](how-to/enable-claude-orchestration-workflow-backend.md) — turn the capability on, check whether workflows are available in your Claude Code setup, and emit a Workflow script for a phase
- [Review reapplied patches hunk by hunk](how-to/review-reapplied-patches.md) — after `/gsd-update`, keep, retire, or rewrite each of your edits that upstream adopted, reworded around, or orphaned
- [Discuss a phase](how-to/discuss-a-phase.md) — capture implementation decisions before planning begins
- [Resolve the project root in a worktree](how-to/resolve-the-project-root-in-a-worktree.md) — see which checkout GSD acts in, read the resolution provenance, and fix an `outside_worktree` or `not_git_repo` commit refusal
- [Tag a multi-repository milestone](how-to/tag-a-multi-repo-milestone.md) — record each repository's own release against a milestone, create per-repository tags, and decide repository by repository what to push
- [Replay recorded baselines](how-to/replay-recorded-baselines.md) — run each criterion's command with `verify plan-structure --replay` and compare what it prints with the recorded `HEAD`
- [Resolve baseline-notation findings](how-to/resolve-baseline-notation-findings.md) — fix plan criteria that `verify plan-structure` flags as already true at HEAD (B1), legacy `# baseline at HEAD:` comments (B2), and unreadable notations
- [Resolve edge-coverage findings](how-to/resolve-edge-coverage-findings.md) — turn the spec phase's surfaced domain-boundary edges into covered, dismissed, or backstopped spec decisions
- [Probe edges in a non-English project](how-to/probe-edges-in-a-non-english-project.md) — get real edge coverage on a spec written in another language, and tell "no edges here" apart from "the probe could not read it"
- [Guide external reviewers with a capability](how-to/guide-external-reviewers-with-a-capability.md) — add `review:pre` reviewer guidance so `/gsd-review` and convergence cycles judge plans under your capability's constraints
- [Resolve prohibition findings](how-to/resolve-prohibition-findings.md) — turn the spec phase's surfaced must-NOT constraints into resolved, dismissed, or deferred spec decisions
- [Tune the context monitor's fire-points](how-to/tune-the-context-monitor.md) — move the WARNING and CRITICAL context-remaining thresholds per project in the root `.planning/config.json`
- [Migrate to bracket phase IDs](how-to/migrate-to-bracket-phase-ids.md) — preview and apply `roadmap upgrade --convention bracket`, read the `STATE.md` and `PROJECT.md` label edits, and resolve each reference the migration skipped
- [Resolve an ambiguous phase number](how-to/resolve-an-ambiguous-phase-number.md) — find the directories that share a phase number with an `init` phase verb, keep one per number, and read archived matches by path
- [Resolve CI/CD pipeline findings](how-to/resolve-cicd-pipeline-findings.md) — act on what `/gsd-code-review` reports for workflow files, Dockerfiles and deploy scripts, and tell a real finding from a false one
- [Resolve necessity findings](how-to/resolve-necessity-findings.md) — decide whether to keep, simplify, or delete code that `/gsd-code-review` flags as guarding a problem that cannot occur
- [Resolve an unreachable-workflow finding](how-to/resolve-unreachable-workflow-findings.md) — wire or fully sweep a shipped workflow that no command, agent, or skill references
- [Acknowledge emitted-artifact drift](how-to/acknowledge-emitted-drift.md) — declare a deliberate emitted-byte ripple or workflow/agent growth in a commit trailer, and migrate an older ack fragment
- [Change the STATE.md schema](how-to/change-the-state-md-schema.md) — add, change or remove a STATE.md frontmatter key and keep the template and all five reference documents in step
- [Resolve verify-command path findings](how-to/resolve-verify-command-path-findings.md) — fix an `<automated>` verify command whose target directory does not resolve from the executor's cwd
- [State a failing direction](how-to/state-a-failing-direction.md) — say what output constitutes failure for an `<automated>` verify command, and migrate a phase planned before the rule
- [Validate an automated command](how-to/validate-an-automated-command.md) — run a validate-only mode against an `<automated>` verify command at plan time, record the result, and read check 8g's verdicts
- [Resolve a contract-drift finding](how-to/resolve-contract-drift-findings.md) — bring an agent's completion contract, read-tag gate, or deleted-file test reference back into agreement with the registry
- [Resolve unreachable-guard findings](how-to/resolve-unreachable-guard-findings.md) — fix shell guards whose fallback arm cannot run, and tell "nothing to report" apart from "could not look"
- [Declare a hook's crash policy](how-to/declare-a-hook-crash-policy.md) — terminate a GSD hook with `allow`/`deny`/`crash`, declare its `ON_CRASH` policy, and tell a hook's own crash apart from a check that could not run at all
- [Make the secret-read guard fail closed](how-to/make-the-secret-read-guard-fail-closed.md) — have `gsd-secret-read-guard.js` block, instead of allow, when it fails on its own, on a `settings.json` install
- [Declare a flag on a gsd-tools command](how-to/declare-a-gsd-tools-flag.md) — add a flag or a command through the CLI surface registry, regenerate the manifest, and let the parity test check dispatch against it
- [Handle gate verb exit statuses](how-to/handle-gate-verb-exit-statuses.md) — capture a gate verb's status safely under `set -e` and tell a failing verdict from a gate that could not look
- [Resolve a skipped capability probe](how-to/resolve-a-skipped-capability-probe.md) — act on a coverage gate that held your phase for an unestablished scope, or a planning checkpoint that reported `skipped` instead of a verdict
- [Diagnose which gsd-tools is running](how-to/diagnose-a-foreign-gsd-tools.md) — tell this package's tool apart from the predecessor's colliding binary and from a gsd-core too old to identify itself
- [Resolve an ESLint glob-coverage finding](how-to/resolve-eslint-coverage-findings.md) — bring a source file that matches no lint rule under coverage, or record a reasoned exemption
- [Replace a hand-written env-isolation copy](how-to/replace-a-hand-written-env-isolation-copy.md) — turn a `local/no-adhoc-env-isolation` lint error into `isolatedEnv`, `isolatedPath`, `homePair` or `setEnvForTest`; there is no allowlist
- [Make a missing test tool fail instead of skip](how-to/make-a-missing-test-tool-fail.md) — set `GSD_REQUIRE_BASH_TOOLS` so a host without `curl` or `jq` fails the bash-block tests it would otherwise skip without a trace
- [Resolve a raw-terminator finding](how-to/resolve-a-raw-terminator-finding.md) — pick `runMain`/`ExitError`, `terminateNow`, or `process.exitCode` for a `local/require-registered-exit` finding, and know the two allowlist entries and the rule's documented evasions
- [Adopt the v2 exit contract](how-to/adopt-the-v2-exit-contract.md) — turn on `gsd-tools`'s versioned exit-code projection, read the code table including what `80` (`DEGRADED`) means, and migrate a CI gate that treats any non-zero exit as fatal
- [Read the statusline freshness marker](how-to/read-the-statusline-freshness-marker.md) — turn on `state ~N commits back`, and tell "STATE.md is fresh" apart from "freshness could not be established"
- [Consume the planning snapshot](how-to/consume-the-planning-snapshot.md) — read `planning inspect` from a dashboard or harness, and tell "nothing to report" apart from "could not look"
- [Read CI timeout budget signals](how-to/read-ci-timeout-signals.md) — find the near-cap warning on a run, read the accumulated `tests/ci-timeout-budget-history.jsonl` trend, and know which lever (cap, shard balance, shard-1 contents) a repeatedly-near-cap lane calls for
- [Regenerate the timing table](how-to/regenerate-the-timing-table.md) — rebuild the per-file duration table the chunk packer reads, from a `gsd-test` event stream
- [Regenerate the win32 timing table](how-to/regenerate-the-win32-timing-table.md) — rebuild `tests/test-timings.win32.json` from the Windows conformance shards' duration artifacts so the win32 shards stay balanced
- [Split platform-sensitive tests out of a heavy test file](how-to/split-platform-sensitive-tests.md) — move the few tests that need a real OS into a `.platform.test.cjs` sibling so the rest of the file stops running on Windows, and fix the generator's split errors
- [Consume the state contract](how-to/consume-the-state-contract.md) — read `.planning/state.json` from a workbench or editor extension, gate on the contract version, and tell "nothing to show" apart from "could not look"
- [Keep planning docs out of a shared repo](how-to/keep-planning-docs-private.md) — make `.planning/` local-only, including untracking files git already tracks (the step `.gitignore` alone cannot do)
- [Publish PRs without planning artifacts](how-to/publish-prs-without-planning-artifacts.md) — keep `.planning/` committed locally, so worktrees and `/gsd-undo` keep working, while `planning.pr_strict` keeps every planning path out of the branch you push
- [Plan a phase](how-to/plan-a-phase.md) — run research, decompose work, and verify plan quality
- [Verify a dependency-compatibility claim](how-to/verify-a-dependency-compatibility-claim.md) — act on a compatibility claim the researcher left `[ASSUMED]`, and tell "nothing declared" apart from "a constraint is declared" and "the lookup failed"
- [Execute a phase](how-to/execute-a-phase.md) — run plans in parallel waves with fresh-context subagents
- [Fix a reviewer lane that refused an oversized prompt](how-to/fix-a-refused-reviewer-lane.md) — read a `prompt_exceeds_context` refusal, find where the lane's cap came from, and get the review to run
- [Enable parallel reviewer lanes](how-to/enable-parallel-reviewer-lanes.md) — cut a multi-reviewer `/gsd-review` pass toward its slowest lane, and tell a rate-limited lane apart from one that was never selected
- [Enable concurrent per-plan planners in chunked mode](how-to/enable-concurrent-chunked-planning.md) — dispatch chunked `/gsd-plan-phase`'s per-plan Tasks together within one outline Wave instead of one at a time, and know when the setting has no effect
- [Verify and ship](how-to/verify-and-ship.md) — walk through completed work, diagnose failures, and create the PR
- [Enable the advisor pre-filter](how-to/enable-the-advisor-prefilter.md) — have the session advisor check the output is final and consistent before the next review gate; opt-in, advisory, cost stated
- [Catch complexity before it compounds](how-to/act-on-a-refactor-proposal.md) — enable the post-execute refactor hook, read a proposal's score vs. anchor delta, and accept or decline it
- [Run phases autonomously](how-to/run-phases-autonomously.md) — use autonomous mode for unattended phase execution
- [Handle quick and fast tasks](how-to/handle-quick-and-fast-tasks.md) — use `/gsd-quick` and `/gsd-fast` for ad-hoc work outside the phase loop
- [Pause and resume unattended](how-to/pause-and-resume-unattended.md) — turn on autopause so a long Claude Code run pauses before context runs out, clears, and resumes from its own handoff; request, keep or inspect a pause
- [Batch quick tasks](how-to/batch-quick-tasks.md) — run several `/gsd-quick`-shaped tasks together with `/gsd-quick-batch`, understand capacity/isolation, and recover a failed or interrupted batch
- [Configure model profiles](how-to/configure-model-profiles.md) — switch between quality, balanced, and budget model tiers
- [Run the TDD RED gate on a stronger model](how-to/run-the-tdd-red-gate-on-a-stronger-model.md) — give the failing-test step its own model inside a `type: tdd` plan
- [Choose which executors run your plans](how-to/choose-the-executor-policy.md) — answer the Executor question at new-project or in `/gsd-settings`: `gsd-executor` only, or allow installed executors named by `agent_hint:`
- [Route a plan to a specialist executor](how-to/route-a-plan-to-a-specialist-executor.md) — send one plan to your own executor agent with `agent_hint:`, pick its model, and read the routing output
- [Control which host runtime GSD reports](how-to/control-the-reported-host-runtime.md) — read the `agent_runtime` ladder, understand what host detection looks at, and pin the runtime when detection is not what you want
- [Set up cross-AI review](how-to/set-up-cross-ai-review.md) — have external AI CLIs review a phase's plans, all of them or only the gap plans
- [Run plan-review convergence unattended](how-to/run-plan-review-convergence-unattended.md) — end a non-converged loop with a status instead of a question, and read the CYCLE_SUMMARY counters from `/gsd-review`
- [Scope code review depth by path](how-to/scope-code-review-depth-by-path.md) — escalate `/gsd-code-review` to `deep` for sensitive directories while the rest of the repo stays at the default depth
- [Work in parallel with workstreams](how-to/work-in-parallel-with-workstreams.md) — run independent lines of work simultaneously using workstreams
- [Isolate work with workspaces](how-to/isolate-work-with-workspaces.md) — use workspaces to sandbox experimental or risky changes
- [Raise the commit timeout for slow pre-commit hooks](how-to/raise-the-commit-timeout-for-slow-hooks.md) — set `git.commit_timeout_ms` when a hook outlasts the 30 s SDK commit timeout
- [Debug a failed execution](how-to/debug-a-failed-execution.md) — diagnose and recover from broken or incomplete phase execution
- [Recover from an invalid verification status](how-to/recover-from-an-invalid-verification-status.md) — get a phase passing again after `verification_status_invalid`, a `W030` health warning, or `phase_dir_not_found`
- [Interpret scope-conformance warnings](how-to/interpret-scope-conformance-warnings.md) — read the advisory the worktree-wave merge emits when a plan branch commits outside its declared scope
- [Interpret install-shadow warnings](how-to/interpret-install-shadow-warnings.md) — read the advisory GSD Core emits when a `/gsd-*` trigger is installed at both scopes and one silently wins, and tell "nothing to report" apart from "could not look"
- [Interpret `state validate` results](how-to/interpret-state-validate-results.md) — read the `scope` reason codes and tell "nothing to report" apart from "could not look"
- [Park an idea for later](how-to/park-an-idea-for-later.md) — choose between the backlog, a seed and a thread, then park, review, promote or close the idea
- [Fix a workflow or agent size failure](how-to/fix-a-workflow-or-agent-size-failure.md) — resolve a red size-budget check by justifying the growth with an acknowledgment trailer or shrinking the file
- [Fix a regression-test-name or duplicate-fold lint failure](how-to/fix-a-regression-test-lint-failure.md) — fold a one-off regression file into its module's test file, prune the allowlist, or delete a duplicate fold block
- [Respond to a new QA smell](how-to/respond-to-a-new-qa-smell.md) — decide whether a smell is a real defect or a false positive, then fix the oracle or acknowledge it with an issue
- [Add a positive control for a new gate](how-to/add-a-gate-positive-control.md) — resolve a `no-control` report from `lint:ci` by adding a `gateControl` call with a red and a green scenario
- [Spike and sketch](how-to/spike-and-sketch.md) — use `/gsd-spike` and `/gsd-sketch` for exploratory work before committing to a plan
- [Design a UI phase](how-to/design-a-ui-phase.md) — use the UI phase loop for frontend and visual work
- [Enable live-DOM verification](how-to/enable-live-dom-verification.md) — opt a project into browser-backed UI acceptance checks during execution, handle the browser-profile lock, and tell "nothing to report" apart from "could not look"
- [Enable deep verification](how-to/enable-deep-verification.md) — opt a project into agent-driven behavior enumeration and browser execution before UAT, widen it beyond UI phases, and read what is left for you to confirm
- [Enable UI interaction capture](how-to/enable-ui-interaction-capture.md) — let `/gsd-ui-review`'s auditor capture hover, focus, open-menu and filled-form states through the `chrome-devtools` CLI from Bash, with no MCP server
- [Develop a Capability for GSD 1.5+](how-to/develop-a-capability.md) — add feature Capabilities, hook fragments, and registry entries
- [Develop a task-content resolver capability](how-to/develop-a-task-content-resolver-capability.md) — declare a `taskContentResolver` so `execute-plan.md` resolves per-task content from your external issue tracker instead of `PLAN.md`
- [Ship a reviewer lane in your capability](how-to/ship-a-reviewer-lane.md) — declare a `reviewer` body so GSD can invoke your external review CLI or model endpoint (an installed lane runs through `/gsd-code-review <phase> --<flag>`)
- [List your reviewer lane in the registry](how-to/list-your-reviewer-lane.md) — publish a lane you have built to the Reviewer Lane Registry so other people can find and install it
- [Take over a capability or EoS integration](how-to/take-over-a-capability-or-eos.md) — assume maintainership of an existing third-party capability, reviewer lane, or EoS host integration through a handoff, an adoption fork, first-party absorption, or a de-listing
- [Add or update a host's integration](how-to/add-or-update-a-host-integration.md) — set a host's documentation-sourced `runtime.hostIntegration` axes (ADR-1239 Phase A), with the `undocumented` sentinel rule
- [Migrate an install test to the executed plan](how-to/migrate-an-install-test-to-the-executed-plan.md) — convert an `fs.existsSync`-probing install test group to a value assertion against `installRuntimeArtifacts`'s executed-plan return, and test against a fake fs adapter
- [Vendor a dependency](how-to/vendor-a-dependency.md) — add a third-party package `gsd-core/bin/**` needs at runtime as a verbatim vendored artifact, keep it out of `dependencies`, and pick the right upstream bundle
- [Turn a capability off (and keep it off)](how-to/turn-a-capability-off.md) — disable a capability via the surface, or gate individual hooks off without removing the capability
- [Drive GSD from a tracker issue](how-to/drive-gsd-from-a-tracker-issue.md) — start a phase from a GitHub, Linear, or Jira issue
- [Migrate from GSD 2](how-to/migrate-from-gsd-2.md) — upgrade an existing GSD 2 project to GSD Core
- [Update GSD](how-to/update-gsd.md) — re-run the installer to pick up the latest release
- [Move GSD from OpenCode 1.x to OpenCode 2.x](how-to/upgrade-opencode-1-to-2.md) — upgrade the binary and the install before the 1.x window ends on 2026-12-31
- [Clean up get-shit-done-cc](cleanup-get-shit-done-cc.md) — remove leftover old-package artifacts that cause a spurious `⬆ /gsd-update` indicator after migrating to `@opengsd/gsd-core`
- [Fix the worktree base-mismatch (exit 42) error](how-to/fix-worktree-base-mismatch.md) — resolve the branch-divergence condition that halts parallel phase execution
- [Recover and troubleshoot](how-to/recover-and-troubleshoot.md) — fix common problems, rebuild context, and uninstall
- [Run a long-running job asynchronously](how-to/async-external-jobs.md) — run a legitimately long execute task through the SLURM adapter
- [Author a host plugin](how-to/author-a-host-plugin.md) — for external tool authors who want to embed GSD's orchestration
- [Add a `command-exit-zero` gate to a capability](how-to/command-exit-zero-gate.md) — a recipe for capability authors
- [Connect a host to the GSD companion MCP server](how-to/connect-gsd-mcp-server.md) — make an MCP-capable host talk to GSD
- [Enable cross-session memory with MemPalace](how-to/enable-cross-session-memory-with-mempalace.md) — durable memory across sessions and projects: recall before planning, capture at each phase boundary
- [Import a capability from a URL](how-to/import-a-capability-from-a-url.md) — install a published capability from a git repository, an npm package, a tarball or a local path
- [Publish a capability](how-to/publish-a-capability.md) — prepare the manifest, validate locally and release it so others can `gsd capability install` it
- [Remove or disable a capability](how-to/remove-a-capability.md) — delete a capability and its shared configuration, or toggle it off without touching files
- [Version and upgrade a capability](how-to/version-a-capability.md) — keep a manifest correctly versioned as an author, or apply updates safely as a consumer
- [Update manually (non-npm install)](manual-update.md) — update when `npx @opengsd/gsd-core@latest` is unavailable
- [Add custom PR body sections](ship-pr-body-sections.md) — make `/gsd-ship` carry user stories, acceptance criteria, risks or approval notes

---

## Reference

- [Commands](COMMANDS.md) — every command with flags and examples
- [Configuration](CONFIGURATION.md) — full config schema, model profiles, git branching strategies
- [CLI tools](CLI-TOOLS.md) — `gsd-tools.cjs` programmatic API for workflows and agents
- [JSON error mode](json-errors.md) — `gsd-tools` failure channels: faults (stderr, exit 1) vs degraded results (stdout, exit 0), and the reason-code taxonomy
- [Features](FEATURES.md) — complete feature index
- [Inventory](INVENTORY.md) — installed skills and surface map
- [Autopause contract](reference/autopause-contract.md) — the records under `.planning/autopause/`, the environment each `*_command` receives, process identity and the operator entry
- [Pi hook and lifecycle parity](reference/pi-hook-parity.md) — which GSD hooks run on Pi, the verified Pi event contract, and why each other hook is not bridged
- [Pi parity matrix](reference/pi-parity-matrix.md) — what each command, workflow, agent role and hook becomes on Pi, and the test-enforced list of what Pi does not support
- [STATE.md schema](reference/state-md.md) — field-by-field reference for `.planning/STATE.md`
- [CONTEXT.md schema](reference/context-md.md) — field-by-field reference for `.planning/phases/<N>/CONTEXT.md`
- [PLAN.md schema](reference/plan-md.md) — field-by-field reference for `.planning/phases/<N>/PLAN.md`
- [ROADMAP phase-list entry grammar](reference/roadmap-phase-entry.md) — the one accepted form of a `- [ ] **Phase N: Name**` checklist entry, shared by every reader
- [Custom phase IDs](reference/custom-phase-ids.md) — which custom phase IDs are accepted or refused, the `.phase-id` marker and how readers resolve a directory to its owner
- [Planning artifacts](reference/planning-artifacts.md) — all `.planning/` files and their roles
- [Security hooks](reference/security-hooks.md) — the exact rules, limits, bypasses and known gaps of the prompt, workflow, write and secret-read guards
- [Config section null semantics](reference/config-null-semantics.md) — how an explicit non-object section such as `"workflow": null` blocks defaults in the config merge
- [Agent tool grants](reference/agent-tool-grants.md) — `agent_tools` selectors, validation, precedence and per-runtime output
- [Bracket phase IDs](reference/bracket-phase-ids.md) — what `phase_id_convention: "bracket"` changes across read, display, migration and write paths
- [Compact content mode](reference/compact-content-mode.md) — the spine-and-detail, variant-swap and agent-payload mechanisms behind `workflow.compact_content`
- [Project-root resolution](reference/project-root-resolution.md) — the ordered rules that walk a child repo up to the workspace that owns `.planning/`
- [Decision-coverage plan gate](reference/check-decision-coverage-plan.md) — invoking `check decision-coverage-plan` directly, with its fail-closed reasons
- [Check gate modules](reference/check-gate-modules.md) — support modules, ESLint boundaries and behavior differences for the `check <gate>` router
- [Evaluation scope resolver](reference/evaluation-scope.md) — the fields, design rules and flags of `check evaluation-scope`
- [Runtime install contracts](reference/runtime-install-contracts.md) — the installed file layout, the per-runtime install contract matrix, and the upstream docs each row was checked against
- [Review and verification capabilities](reference/review-verification-capabilities.md) — code review, security, and Nyquist capability ownership and hook contracts
- [Templates](reference/templates.md) — every file under `gsd-core/templates/`, the artifact it produces, and what references it
- [Environment variables and file formats](reference/environment-variables.md) — every variable the installer, `gsd-tools`, hooks and plugins read, and the state files GSD writes outside `.planning/`
- [Installer flags](reference/installer-flags.md) — every option of `npx @opengsd/gsd-core`: runtime flags, location, skill profiles, cleanup and hook-path behavior
- [Agent reference](reference/agents.md) — role cards, tools and constraints for every shipped GSD agent
- [Gate predicates](reference/gate-predicates.md) — canonical specification of the phase-gate predicate vocabulary
- [Documentation coverage matrix](reference/coverage-matrix.md) — generated: every command, verb, config key, agent, hook, template and installer flag, where it is documented, and which options are not; `npm run lint:generated-sync` fails when the page is stale or any item or option is undocumented
- [Capability matrix](reference/capability-matrix.md) — generated catalogue of every capability's role, tier, extension points, hook kinds, and `engines.gsd`
- [Exit code reference](reference/exit-codes.md) — generated catalogue of every registered process exit code, its name, meaning, and owning module, plus the reserved bands and the v1/v2 exit contract
- [Capability manifest](reference/capability-manifest.md) — the full `capability.json` schema and validation rules
- [`gsd capability` command](reference/gsd-capability-command.md) — install / update / remove / list reference for third-party capabilities
- [Workflow fragments](reference/workflow-fragments.md) — in-file `<!-- gsd:section -->` marker grammar for fragmentizing workflow markdown at emission time
- [Partition rules for compact-content splits](PARTITION-RULES.md) — the protected-content list, sentinel syntax, and the five CI checks a `workflow.compact_content` spine/detail split must obey
- [Reviewer Lane Registry](registries/reviewer-registry.md) — generated catalogue of third-party reviewer lanes, with their flags, transport, and install commands
- [Host Integration capability matrix](reference/host-integration-capability-matrix.md) — maintainer-facing source of truth for the `hostIntegration` block of every runtime
- [Host-Integration Interface](reference/host-integration-interface.md) — the normative reference for the interface (ADR-1239)
- [Long-running operations](reference/long-running-operations.md) — the operation-classification policy and the async external-job contract
- [OpenCode 2.x verification matrix](reference/opencode-v2-verification-matrix.md) — every GSD feature that reaches OpenCode, exercised on a real OpenCode 2.x
- [Per-runtime skill mapping matrix](reference/skill-mapping-matrix.md) — where each runtime places skills, commands and agents
- [Testing suites](TESTING-SUITES.md) — the filename-suffix markers that group `tests/` into named suites, and where a new test goes
- [Installer migration architecture](installer-migrations.md) — the migration layer for GSD installs and upgrades
- [Beta features](BETA.md) — opt-in features that may change or be removed without notice
- [Canary stream](CANARY.md) — the earliest preview channel, built from the `dev` integration branch

---

## Explanation

- [Context engineering](explanation/context-engineering.md) — how context rot forms and how GSD Core prevents it
- [The phase loop](explanation/the-phase-loop.md) — design rationale for the Discuss → Plan → Execute → Verify → Ship cycle
- [Nyquist validation explained](explanation/nyquist-validation.md) — how test coverage is mapped to requirements before code is written, and how `/gsd-validate-phase` fills the gaps afterwards
- [Quick-task archival explained](explanation/archive-quick-tasks.md) — why archiving `.planning/quick/` is opt-in, bucketed into one milestone and indexed from disk
- [Why the planning read surfaces have separate schemas](explanation/planning-surface-schemas.md) — why `planning inspect` and the `.planning/state.json` contract each declare their own schema
- [Why plan verify commands are checked the way they are](explanation/plan-verify-command-checks.md) — why path grounding is a recognizer and why a plan must state its failing direction
- [Cross-AI review design decisions](explanation/cross-ai-review-decisions.md) — why a reviewer lane refuses an over-window prompt instead of trimming it, and why each review records its model
- [Effort and fast_mode test strategy](explanation/effort-fast-mode-test-strategy.md) — why the effort and fast_mode engine's tests are shaped as they are: layers, invariants, targets and known gaps
- [Multi-agent orchestration](explanation/multi-agent-orchestration.md) — how subagents are spawned, scoped, and coordinated
- [Executor identity](explanation/executor-identity.md) — why a plan's routed executor is recorded with its dispatch identity and checked by the isolation guards
- [Security model](explanation/security-model.md) — trust boundaries, permissions, and safe automation
- [How GSD runs on Pi](explanation/how-gsd-runs-on-pi.md) — how commands, agent roles and guards map onto Pi's skills, tools and events, and the limits that leaves
- [The capability trust model](explanation/capability-trust-model.md) — why third-party capabilities are gated by consent + integrity + reversibility, not a sandbox
- [Agent skills dual injection](explanation/agent-skills-dual-injection.md) — why configured skills reach agents through two seams and how the dedup guard keeps one copy
- [Decision coverage gates explained](explanation/decision-coverage-gates.md) — how the plan-phase and verify-phase decision gates work, and when a decision is exempt
- [About the code-review pipeline design](explanation/review-pipeline-design.md) — why depth escalation, prefix matching, ledger replacement and the sibling record are shaped as they are
- [Why failures are surfaced, not absorbed](explanation/why-failures-are-surfaced-not-absorbed.md) — the ADR-3473 and ADR-3889 hardening: dropped data, unreadable directories, the raw terminator and short-form dependencies
- [Runtime identity design](explanation/runtime-identity-design.md) — why the launcher's PATH branch and anchored probe defend against a foreign `gsd-tools`
- [Spec-phase probe design](explanation/spec-phase-probe-design.md) — why the edge and prohibition probes classify, tier and abstain the way they do
- [Deep verify capability](explanation/deep-verify-capability.md) — why interaction-level behaviors are enumerated during UAT and how the capability is shaped
- [Why planners query graphify first](explanation/graphify-query-path.md) — why the single graph query per phase goes to the CLI, with the built-in reader as fallback
- [Codebase drift gate design](explanation/codebase-drift-gate-design.md) — why the rule is inverted, the baseline stamp is a shell step and an absent baseline is skipped
- [Why PR-branch filtering has a strict mode](explanation/pr-branch-filtering-design.md) — why keeping planning out of git costs worktrees and strict mode does not
- [Why the test suites are guarded the way they are](explanation/testing-suites-design.md) — the reasoning behind the regression-fold, size, QA, live-config, mergeability and timeout guards
- [Installer permissions](explanation/installer-permissions.md) — what the installer pre-populates in `settings.json` and why two earlier rules were retired
- [How GSD runs on OpenCode](explanation/how-gsd-runs-on-opencode.md) — how one `opencode` runtime serves OpenCode 1.x and 2.x
- [About autonomous decision classification](explanation/autonomous-decision-classification.md) — why /gsd-autonomous decides some discuss questions and asks about others
- [How overlay capabilities compose](explanation/capability-overlay-model.md) — why first-party always wins and how the loader resolves precedence, conflicts, and fail-open load-failure warnings
- [Architecture](ARCHITECTURE.md) — system architecture, agent model, and data flow
- [The Embeddable Orchestration System](explanation/embeddable-orchestration-system.md) — one public, versioned contract for embedding GSD across many hosts
- [Discuss modes](workflow-discuss-mode.md) — assumptions mode vs interview mode for `/gsd-discuss-phase`
- [Context monitoring](context-monitor.md) — context window monitoring hook architecture and why the fire-points are defaults
- [Issue-driven orchestration explained](issue-driven-orchestration.md) — how GSD's primitives map onto a tracker-issue loop, why that loop is safe, and what it deliberately does not do; the steps are in the [how-to](how-to/drive-gsd-from-a-tracker-issue.md)
- [Claude orchestration capability (BETA)](explanation/claude-orchestration-capability.md) — why the capability exists and how it fits the loop
- [Interface versioning and deprecation policy](explanation/interface-versioning-policy.md) — how the Host-Integration Interface (ADR-1239) evolves
- [The live-DOM UAT capability](explanation/live-dom-uat-capability.md) — why GSD can drive a browser during execution, and why from a purpose-built agent
- [Branching model](branching.md) — a plain-English guide to where work happens, where it merges, and why

---

## Related

- [What's new in 1.7.0](whats-new-1.7.0.md) — curated highlights of the 1.7.0 release
- [User guide](USER-GUIDE.md) — a narrative companion that orients you, then links into the dedicated docs
- [Branch protection rollout](branch-protection.md) — the four ruleset specs under `.github/rulesets/`
- [Contributor standards](contributor-standards.md) — standards for `CONTEXT.md`, `docs/adr/` and AI-agent-assisted contributions
- [Legacy release notes](RELEASE-NOTES-LEGACY.md) — frozen history of the earlier package names, `1.0.0` to `1.42.x`
- [Root README](../README.md) — landing page, quickstart, and documentation overview
- [Changelog](../CHANGELOG.md) — release history
