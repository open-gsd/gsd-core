---
type: Changed
pr: 7302
---
**`/gsd-new-milestone` research step now covers the existing codebase** — the Step 8 prompt includes integration points and pitfalls in the existing code, `(Recommended)` is bound to `research_enabled`, and a research dimension may be skipped only with a visible `Skipping:` notice (the synthesizer reads only the research files written in that run; earlier research files for kept dimensions and `SUMMARY.md` are cleared before the researchers run, and only when the spawn actually goes ahead, while a skipped dimension's existing file stays on disk). The `gsd-research-synthesizer` agent now reads the files its prompt's `<required_reading>` block lists instead of always demanding all four, so a skipped dimension is expected rather than an error.
