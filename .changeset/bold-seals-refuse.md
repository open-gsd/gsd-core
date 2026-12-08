---
type: Fixed
pr: 7088
---
**code-review refuses when its flag parse fails instead of turning every flag off** — the workflow discarded the parse stage's stderr and never checked the capture, so a failed parse left `--fix --all` on the review-only path and the run reported success; an empty capture or a non-zero parse exit now stops the run with the parser's own error. (#6237)
