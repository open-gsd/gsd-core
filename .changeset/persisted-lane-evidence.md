---
type: Fixed
pr: 5456
---
**Carry external lane evidence into `--fix --auto` re-reviews** — re-reviews now receive the external reviewer lane evidence the first review saw, instead of silently dropping it after iteration 1. Evidence left idle for 6 hours is not read. A `--fix` review, or a reviewer failure under `--auto`, clears the evidence an earlier run left for the same review path; a failed reviewer also clears it when its step cannot tell whether `--auto` was set. Nothing is written into the project or its git metadata. (#5019)
