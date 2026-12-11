---
type: Fixed
pr: 7109
---
**Lifecycle hooks now render from the workstream named with `--ws`** — workflows derived the workstream but their `loop render-hooks` calls omitted it, so hooks came from the active workstream's configuration instead. (#6925)
