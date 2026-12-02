---
type: Changed
pr: 6942
---
**The init, onboard and smart-entry functions take the resolved project context** — the 58 functions behind `init *`, `agent-skills`, `skill-manifest`, `onboard` and `smart-entry` now take a `ProjectContext` instead of a hand-resolved string root and pass it to the planning-workspace helpers, as the second step of moving every library function below the verbs onto the context (ADR-4908); CLI behavior is unchanged. (#6931)
