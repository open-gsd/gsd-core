---
type: Fixed
pr: 7914
---
**A review lane on macOS no longer waits for its full time limit** — the reviewer CLI sometimes did not see the end of its prompt, so it waited for more. The lane now gives the CLI the prompt file itself as input. The removal of a git worktree used the same kind of input, without a time limit, and does not depend on that end any more.
