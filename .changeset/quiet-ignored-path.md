---
type: Fixed
pr: 5550
---
**`commit --files` skips an ignored, untracked `state.json` or its `.gitignore` rule file instead of failing** — naming the derived file made the whole commit abort with `staging_failed`; it now lands in `skipped_files` and the other files still commit. (#5505)
