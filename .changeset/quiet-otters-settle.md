---
type: Changed
pr: 7007
---
**The remaining project-root library functions take the resolved project context** — the 146 functions behind `commands`, `git base-branch`, `roadmap`, `profile`, `graphify`, `frontmatter`, `verify`, `quick-batch`, `research-store`, `milestone release-tags`, `normalize-test-command`, `estimate`, `docs`, `audit`, `windows` and the capability state and writer now take a `ProjectContext` instead of a hand-resolved string root, as the eighth step of moving every library function below the verbs onto the context (ADR-4908); CLI behavior is unchanged. (#6937)
