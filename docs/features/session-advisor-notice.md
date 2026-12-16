---
id: 6208
title: Session Advisor Notice
group: v1.23.0 Features
---

**Config:** none. GSD reads Claude Code's own `advisorModel` setting and `CLAUDE_CODE_DISABLE_ADVISOR_TOOL`. It never writes either.

**Purpose:** A Claude Code session advisor is inherited by every agent a GSD run spawns. Each advisor call re-sends the calling agent's full transcript to the advisor model, uncached. Nothing in a run said so, so a user could pay for an advisor on every subagent without knowing one was set (#6208). The reverse case is a long `budget` or `balanced` run with no advisor, where the model-profiles guidance recommends one (#4796). Both now get one line at the start of the run.

**Seam:** The Session Advisor Module (`src/session-advisor.cts`) reads `advisorModel` through the Claude Settings Sources Module (`src/claude-settings-sources.cts`). That module is the settings reader the #4747 workflow kill switches already used, moved out of the orchestration router so both consumers share it. `init.plan-phase`, `init.execute-phase` and `init.debug` carry the line as `advisor_notice`, and each workflow prints it verbatim. `resolve-model` carries an active advisor as `host_modifiers.advisor`.

**Requirements:**
- REQ-ADVNOTE-01: On Claude Code with an advisor set, plan-phase, execute-phase and debug print one line. It names the advisor model, says every spawned agent inherits it (subject to the pairing check), says each call re-sends the agent's full transcript uncached, and names `/advisor off` and `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`.
- REQ-ADVNOTE-02: On Claude Code with no advisor set, execute-phase and debug print one line under the `budget` or `balanced` profile. It points to "When it's worth enabling" in model-profiles.md, states the same per-call cost, and makes no cache-amortization claim. Plan-phase and other profiles print nothing.
- REQ-ADVNOTE-03: `advisorModel` is read in Claude Code's precedence order: managed (including `managed-settings.d/*.json`), project-local, project, user. `CLAUDE_CODE_DISABLE_ADVISOR_TOOL` (anything but empty, `0` or `false`) counts as no advisor and prints nothing.
- REQ-ADVNOTE-04: The line is suppressed in three cases: a settings file at or above the winning scope cannot be parsed, the winning value is not a 1–200 character model id (the same id rule `gsd-tools` applies to model pins) in `A-Za-z0-9._:/@-`, or the runtime is not Claude Code. The value is never echoed.
- REQ-ADVNOTE-05: `resolve-model` adds `host_modifiers: {advisor}` only when an advisor is active. `--raw` output and every payload without an advisor are unchanged.
- REQ-ADVNOTE-06: The line never blocks a run and never sets anything.

**Limits:** These cannot be seen from files, so GSD does not see them: an advisor set for one session with `--advisor`, a `--settings` file, and managed settings delivered by MDM or the Windows registry. Claude Code's pairing check, which skips an advisor ranked below a subagent's model, is not evaluated.

See [Configuration: Claude Code session advisor](CONFIGURATION.md#claude-code-session-advisor-6208-4796) and the [advisor caveats](../../gsd-core/references/model-profiles.md).
