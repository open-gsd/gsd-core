---
type: Fixed
pr: 0
---
**Shipped agents and workflows list files again in agent shells** — they no longer call `find`, which agent shells refuse, so those steps came back empty or failed; code review's structural pre-pass ran with literal backslashes and now runs as written. File listings now leave out files that git ignores, except the mapper's directory tree, the evaluation config search and document ingestion, which need them. (#7473)
