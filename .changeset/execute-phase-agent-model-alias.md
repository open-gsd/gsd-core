---
type: Fixed
pr: 7328
---
**The execute-phase workflow no longer tells the orchestrator to pass a full model ID to the Agent tool** — its model-resolution rule gave `"claude-sonnet-5"` as the example `model=` value, and an orchestrator that followed it could spawn executors with a value that a setup accepting only aliases rejects. The rule now gives the alias `"sonnet"` as the example, says to pass the resolved value unchanged, and still says to omit `model=` when the model is `"inherit"` or empty. (#6206)
