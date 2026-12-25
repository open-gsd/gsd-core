---
type: Fixed
pr: 7495
---
**Autopause keeps working after a session `cd`s out of its project** — a session that stopped above the threshold from another directory or a subdirectory was not asked to pause, or kept its records there, and `/clear` did not load the handoff. The hooks and the context monitor now act on the project the session started in, and the pause request names it (#7314).
