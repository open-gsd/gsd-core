---
type: Changed
pr: 7481
---
**STATE.md writes that skipped the STATE.md lock now take it** (#5120, epic #4629). This covers `gsd-tools workstream create`, `migrate` and `complete`, `frontmatter set` and `merge` on a `STATE.md`, `quick-batch complete`, `from-gsd2`, the `roadmap upgrade --apply` rollback and MCP `gsd_write_state`. These can now wait for another writer. `gsd_write_state` stores a `STATE.md` with normalized line endings and spacing, and refuses one that is a link or not a regular file. `quick-batch complete` adds a frontmatter block to a `STATE.md` without one. `frontmatter set` and `merge` refuse a `STATE.md` that is a link or not a regular file. A failed `roadmap upgrade` names every file not restored and every rename not reversed. `workstream complete` reports `workstream_dir_left` when the workstream directory remains. `npm test` now fails when product code writes a `STATE.md` without the lock.
