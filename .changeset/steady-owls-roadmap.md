---
type: Changed
pr: 6962
---
**The roadmap and phase-locator functions take the resolved project context** — the 24 functions behind `roadmap *`, `roadmap upgrade` and the phase lookup (`roadmap.cts`, `roadmap-parser.cts`, `roadmap-upgrade.cts`, `phase-locator.cts`) now take a `ProjectContext` instead of a hand-resolved string root and pass it to the planning-workspace helpers, as the third step of moving every library function below the verbs onto the context (ADR-4908); CLI behavior is unchanged. (#6932)
