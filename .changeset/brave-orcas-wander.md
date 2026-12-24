---
type: Added
pr: 6923
---
**On Claude Code, GSD now tells the orchestrator when it passes a guarded agent the wrong model or none** — that agent ran on the wrong tier without a word, and `hooks.agent_model_guard: "deny"` now blocks the call; the record files this writes are described in `docs/features/agent-model-guard.md`. The planner prompt template and the segmented-plan executor spawn now pass the resolved model. (#5328)
