---
type: Fixed
pr: 0
---
**The routing line from `/gsd:spike --wrap-up` and `/gsd:sketch --wrap-up` is no longer lost** — it could land inside a generated section of CLAUDE.md, where `generate-claude-md` dropped it or reported the section as edited by hand. The line now goes outside the `GSD:` markers, and the generated file says which text is generated. (#7219)
