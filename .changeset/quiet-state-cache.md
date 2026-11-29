---
type: Fixed
pr: 5550
---
**`.planning/state.json` no longer leaves the tree dirty, so `/gsd-ship` stops refusing on it** — the derived cache was rewritten at every boundary command but never ignored, so each run left a modified or untracked file behind; new projects now commit an ignore rule for it, a project that already tracks it is migrated at the next boundary command (with `commit_docs` on) and the migration rides along in the next `commit`, even a scoped `--files` one when nothing else is staged, and `/gsd-health` warns (`W034`) about a copy GSD could not untrack; GSD never writes through a symlinked or non-regular `.gitignore` and never stages your own edits of it; the milestone claim and the session record likewise edit `.git/info/exclude` only when the enclosing repo tracks a file under the project, and never through a symlinked `.git/info/exclude`. (#5505)
