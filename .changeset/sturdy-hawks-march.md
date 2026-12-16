---
type: Added
pr: 7225
---
**`/gsd-review` notes citations whose line number does not exist in the cited file** — a reviewer that gets several plans in one prompt could cite `02-32-PLAN.md:2489` for a 386-line plan, and nothing said the location was wrong. Each source-grounded lane's review now gets a trailing `[unresolved-citations]` note listing every citation past the end of its file, or to a file the repo does not have, with the file's real line count; the verdict keeps full weight, and the review prompt now says line numbers count within the named file. (#4811)
