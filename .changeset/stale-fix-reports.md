---
type: Fixed
pr: 0
---
**`/gsd-code-review --fix` no longer takes an earlier pass's `REVIEW-FIX.md` for the current one** — when the fixer wrote no new report (for example a refused Write), the `--auto` loop went on with the old one and could print "All issues resolved"; the old report is now moved aside before each pass, the run stops with a warning, and the fixer reads an existing report before writing and returns a refused Write as its result. The `--auto` stop for "nothing left in fix scope" also works after a later fixer pass now. (#7304)
