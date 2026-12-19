---
type: Fixed
pr: 7146
---
**The roadmapper no longer offers a `## Milestones` bullet as a place for milestone identity** — the parser reads milestone headings only, so a bullet-only roadmap made progress updates decline forever. The agent now names the heading as the identity and the bullets as a summary.
