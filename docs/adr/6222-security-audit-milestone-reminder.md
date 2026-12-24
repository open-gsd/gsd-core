# ADR-6222: Security-audit milestone-close reminder — opt-in workflow key with a tool-agnostic advisory banner

- **Status:** Accepted — design owner-approved 2026-11-16 on [#6222](https://github.com/open-gsd/gsd-core/issues/6222) (go-with-conditions); recorded here per the owner ruling of 2026-12-21 requiring a dedicated ADR for the slice. Implementation ships in PR #6246 (first slice); the slice tracker is [#7196](https://github.com/open-gsd/gsd-core/issues/7196).
- **Date:** 2026-12-21
- **Issue:** [#6222](https://github.com/open-gsd/gsd-core/issues/6222) (first-slice tracker: [#7196](https://github.com/open-gsd/gsd-core/issues/7196))
- **Supersedes:** no ADR.
- **Related:** [ADR-4139](4139-compact-content-seam.md) (the step lives in `complete-milestone.md`'s eager spine; the +535 proxy-token growth is acknowledged via the `Emitted-Drift-Ack-Growth` trailer per ADR-3942 and the regenerated compact-content benchmark baseline).
- **Owner rulings (2026-11-16, 2026-12-06, 2026-12-21, 2026-12-23):**
  - Ship the `workflow.security_audit_phase` key and the `/gsd-complete-milestone` reminder first, as the entire scope of the first slice.
  - The audit stays tool-agnostic: report "no audit tooling available" instead of fabricating results.
  - Roadmapper injection of a "Security Audit" roadmap phase is deferred until the reminder proves insufficient.
  - The deferred criteria stay tracked on #6222: the closing reference is `Closes #7196` (the first-slice tracker), while `Refs #6222` carries no closing keyword so #6222 stays open after the slice merges.

## Context

Nothing in the phase loop prompts a whole-codebase security audit before a milestone is closed. `/gsd-secure-phase` verifies *planned* threat mitigations per phase, and code review covers changed files — neither is an exploratory audit of what the milestone actually ships. Because the workflow drives the solo developer, anything the workflow does not surface is forgotten, and shipping an unaudited codebase is the default outcome.

Issue #6222 asked for a final "Security Audit" roadmap phase gated by a `workflow.security_audit_phase` question at project/milestone creation. The owner approved it as a feature on 2026-11-16 with go-with-conditions: the key and a milestone-close reminder ship first; the roadmapper-injected phase ships only if the reminder proves insufficient.

## Decision

### 1. One central workflow key, registered at the seams the central workflow keys use

`workflow.security_audit_phase` (boolean, default `false`, absent = disabled) is a central-schema workflow key — deliberately **not** a capability: this slice creates no capability. Like `workflow.plan_bounce`, `workflow.skip_discuss` and `workflow.compact_content`, it is declared in the schema and defaults manifests (the `security_*` sibling keys live in `capabilities/security/capability.json` instead). The key is registered at every seam those central workflow keys use — schema and defaults manifests, the new-project template, `SCHEMA_DEFAULTS`, the flat `CONFIG_DEFAULTS` projection, `BLOCKED_SECTION_PROJECTIONS.workflow`, and the new-project seeding. A boolean-only validator refuses non-boolean values and leaves the previous value intact.

### 2. An advisory reminder at milestone close

`/gsd-complete-milestone` gains a `security_audit_reminder` step before `verify_readiness`. When the key is not `"true"`, the step skips silently and the close is byte-for-byte unchanged. When the key is on and the milestone shows no evidence that a whole-codebase security audit of its shipped code ran during it, the step prints one reminder — advisory only, and it NEVER blocks, gates, or delays the close. Per-phase `secure-phase` and code review do not count as audit evidence.

### 3. Tool-agnostic by construction

When no audit evidence exists, the step instructs the agent to look for an installed audit skill or tool and to print "no audit tooling available" when there is none (owner ruling 2026-12-23), then shows an advisory warning that suggests using whatever audit skill or tooling is installed and NEVER fabricating audit results. The evidence check is model judgment by design: a scripted evidence detector would overfit the step to tooling this decision deliberately leaves agnostic.

### 4. Fails open to silence

The key read keeps the sibling `|| echo "false"` fallback, so a broken `gsd-tools` cannot turn the reminder on. The step's gate wording and evidence condition are pinned by tests.

## Consequences

- With the key `false` (default) or absent, nothing changes — zero behavior change for every existing project.
- With the key on, the close gains one advisory banner; the close proceeds either way.
- The step adds 535 proxy tokens to `complete-milestone.md`'s eager spine (15040 → 15575 off / 9965 → 10500 on; ADR-4139 boundary; baseline regenerated).
- Audit evidence is the executing model's judgment; the reminder is advisory by design (see Decision 3).
- Deferred until the reminder proves insufficient: the `/gsd-new-project` / `/gsd-new-milestone` question and the roadmapper-injected final "Security Audit" phase (tracked on #6222, per the owner ruling).

## Out of scope unless the owner extends it

- Roadmapper phase injection and the new-project/new-milestone question (deferred above).
- A scripted audit-evidence detector.
- Any opinion about which audit tooling to use, or audit output handling beyond the never-fabricate rule.
