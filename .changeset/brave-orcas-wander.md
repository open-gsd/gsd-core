---
type: Added
pr: 6923
---
**On Claude Code, Agent() calls are checked against the model GSD resolved** — an orchestrator that passed `gsd-executor`, `gsd-verifier`, `gsd-plan-checker` or `gsd-planner` another model ran that agent on the wrong tier without a word; the isolation hook now warns, or blocks a wrong or an omitted model with `hooks.agent_model_guard: "deny"`; a model escalation under `resolve-execution --attempt N` writes `.gsd/model-escalation-<agent>.json`, and `init --ws` writes a carry file for the workstream; an unusable-input warning now escapes control and format characters in the path, and the hook checks only `gsd-core:<name>` and bare agent names, not another plugin's `<plugin>:gsd-planner`. (#5328)
