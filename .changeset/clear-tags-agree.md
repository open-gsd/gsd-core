---
type: Fixed
pr: 7082
---
**The decision-coverage failure message now shows the `[informational]` tag form that parses, and the gap analysis agrees with the gate** — a tag written after the bold id was silently ignored (the decision stayed trackable) and the advisory gap table listed correctly tagged decisions as uncovered. The message, plan-phase text and CONTEXT.md template show `**D-NN [informational]:**`, a body-leading non-trackable tag is honored, and the gap table skips non-trackable decisions. (#6701)
