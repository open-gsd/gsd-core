---
type: Fixed
pr: 7841
---
**An empty ROADMAP field no longer takes the next line as its value** — an empty `Goal`, `Mode`, `Depends on` or `Requirements` label now means no value in every command. Before, `phase complete` could mark another phase's requirement as complete. A value must start on the label's own line. (#7593)
