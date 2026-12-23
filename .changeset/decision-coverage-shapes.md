---
type: Fixed
pr: 0
---
**The decision-coverage gate now reports numbered decisions written in unrecognized shapes** — examples are `- D-03: x`, `* **D-03:** x`, `1. **D-03:** x`, `#### D-03: x`, `- **⚑ D-03:** x` and a bare `**D-03:** x`. Such lines were silently dropped, so the plan check could pass without them. It now returns `could-not-parse` and names the id, also under `### Claude's Discretion`. Well-formed `- **D-NN:** text` bullets and prose mentions such as `- D-02 is related to caching.` are unaffected. A newly recognized shape repeating a read id is not reported; a `- **D-NN` bullet the gate cannot read still is. (#6710)
