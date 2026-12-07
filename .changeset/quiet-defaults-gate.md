---
type: Fixed
pr: 7083
---
**new-project no longer offers "Use as-is" for a saved defaults file that holds no workflow preferences** — a `defaults.json` with only the installer-written `runtime` and `resolve_model_ids` showed every value empty; the step now asks the fresh questions with a one-line reason, and the prompt lists only the keys the file holds. (#6683)
