---
type: Fixed
pr: 7086
---
**A gap-closure plan no longer marks the requirements a failed verification reverted as Complete again** — `requirements.ready-ids` now withholds every ID of a plan whose frontmatter says `gap_closure: true`, so execute-plan, the executor agent and the post-wave pass leave `Gaps Found` rows and unchecked boxes for the verifier to restore at phase completion. (#6698)
