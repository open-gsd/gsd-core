---
type: Added
pr: 6923
---
**On Claude Code, you now see when an agent runs on a model other than the one GSD chose** — an orchestrator could pass `gsd-executor`, `gsd-verifier`, `gsd-plan-checker` or `gsd-planner` another model, and the agent ran on the wrong tier without a word. The isolation hook now warns about it. With `hooks.agent_model_guard: "deny"` it blocks a wrong or omitted model. (#5328)
