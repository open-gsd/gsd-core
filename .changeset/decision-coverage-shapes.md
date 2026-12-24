---
type: Fixed
pr: 7364
---
**The decision-coverage gate now reports numbered decisions written in unrecognized shapes** — examples are `- D-03: x`, `* **D-03:** x`, `1. **D-03:** x`, `#### D-03: x`, `- **⚑ D-03:** x` and a bare `**D-03:** x`. The plan check could pass without them; it now returns `could-not-parse` and names the id, also under `### Claude's Discretion`. Well-formed `- **D-NN:** text` bullets and prose mentions such as `- D-02 is related to caching.` are unaffected. A second id in `- **D-03, D-04:** x` is now reported; struck or commented lines are not. A new shape repeating a read id is not reported; an unreadable `- **D-NN` bullet still is. (#6710)
