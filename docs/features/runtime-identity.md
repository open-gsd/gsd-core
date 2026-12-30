---
id: 168
title: Runtime Identity
group: v1.7.0 Features
---

**Purpose:** The predecessor package `get-shit-done-cc` publishes a binary named `gsd-tools`, and so does this one. They answer some of the same verb names with **different semantics** ([#3129](https://github.com/open-gsd/gsd-core/issues/3129)). `phases.clear` archives here and deletes there, with no error and nothing recoverable from git. The workflow could not tell it had reached the wrong handler. The handler could not tell that a workflow for a different contract had called it (#3146). The reasoning behind the design is in [Runtime identity: why workflows call `gsd_run`](../explanation/runtime-identity-design.md).

**Behavior:**

- **The name.** Workflow shell blocks call `gsd_run`. Only this package publishes `gsd_run`, and it runs the `gsd-tools.cjs` beside it. A block never calls `gsd-tools` by name. One lookup is different: `/gsd-update` can find no `gsd-tools.cjs` in the install folders. It then uses the path of the `gsd-tools` on `PATH` to read the installed version.
- **The supply.** On Claude Code, the `SessionStart` PATH hook puts the `gsd-core/bin` of the install on `PATH`. No workflow defines the launcher (#7875).
- **The diagnostic.** `gsd-tools runtime-identity` reports which package a binary belongs to.

**Known limits:**
- A shell block that cannot find `gsd_run` gets a "command not found" error. A block that would then write, or run a command of the project, with a default value stops first, with an `ERROR` line. Other blocks can continue with a default value.
- An installation that predates `bin/gsd_run` ([#381](https://github.com/open-gsd/gsd-core/issues/381)) must be upgraded.

**Reference:** [`runtime-identity`](COMMANDS.md#runtime-identity) · [Diagnose which gsd-tools is running](how-to/diagnose-a-foreign-gsd-tools.md)
