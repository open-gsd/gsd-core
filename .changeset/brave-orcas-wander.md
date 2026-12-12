---
type: Added
pr: 6923
---
**On Claude Code, GSD now tells the orchestrator when it passes a guarded agent the wrong model or none** — that agent ran on the wrong tier without a word, and `hooks.agent_model_guard: "deny"` now blocks the call. (#5328)
