---
type: Added
pr: 8151
---
**`/gsd:quick-batch` keeps the modes of a batch. `quick`, `quick-batch` and `fast` run on the run context** — a resume of a batch dropped its `--validate` and `--research` choice unless you typed it again. The batch now stores the choice when it is created, each resume uses it, and a different choice is refused. A new batch of a `--ws` run is stored in that workstream. A wrong argument is refused before a file changes. `/gsd:quick resume` with no slug is refused. `/gsd:quick list` says when its search result can be incomplete. (#7888)
