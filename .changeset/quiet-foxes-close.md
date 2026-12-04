---
type: Changed
pr: 0
---
**Every project root a library function takes is now the resolved project context, and `research-store`, `research-plan` and the workstream pointer read the project's own `.planning` from a subdirectory** — the transitional string form of the root (`RootInput`, `contextForRoot`, `legacyDispatchCwd` and the dispatcher's `cwd` remap) is deleted, so a library function can no longer be handed a hand-resolved directory (ADR-4908). Run from a subdirectory, `research-store put` wrote `<subdir>/.planning/research/` and the active workstream was ignored because the pointer was read from `<subdir>/.planning`; both now use the project root, and `template`, `frontmatter` and `verify-path-exists` resolve a relative file against the directory they are invoked from in every layout. (#6898)
