---
type: Fixed
pr: 7438
---
**Automatic re-reviews now follow the same capability review rules as the first review** — `/gsd:code-review --fix --auto` gave a capability's `code-reviewer` rules to the first review only, so each re-review after a fix pass checked the code without them. With no such rules active, the re-review prompt is unchanged. (#6915)
