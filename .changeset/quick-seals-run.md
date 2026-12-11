---
type: Fixed
pr: 7165
---
**Autopause no longer asks a resumed session to pause again, and no longer records a commit it never made** — a `/gsd-autopause request` armed while the context reading was missing survived the clear it caused, so the resumed session was asked to pause at low context; the resume record said `commit: requested` when `commit_docs` was off, and also when git refused the commit, without telling the session; `/gsd-pause-work` asked questions during an unattended pause; and a session without a role was told it would be cleared. (#7164)
