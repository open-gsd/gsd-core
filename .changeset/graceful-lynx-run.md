---
type: Fixed
pr: 7484
---
**Shipped agents and workflows list files again in agent shells** — they no longer call `find`, which agent shells refuse, so those steps came back empty or failed; code review's structural pre-pass ran with literal backslashes and now runs as written. File listings now leave out empty files and files that match an ignore rule, tracked ones included; the mapper's directory tree, the evaluation config search, document ingestion and the verifier's probe search still list ignored files. Document ingestion also finds `NNNN-*.md` ADR files on Linux, where the old pattern matched none (dated names such as `2026-01-02-notes.md` included). `/gsd-health --repair` now counts a task directory as stale after 24 hours, names each stale one, and no longer suggests removing all task directories. (#7473)
