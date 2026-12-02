---
type: Changed
pr: 6938
---
**The planning-workspace helpers accept the resolved project context** — `planningDir`, `planningPaths`, `withPlanningLock`, the config-path helpers and the active-workstream accessors take either a `ProjectContext` or a string root, with identical results, as the first step of moving every library function below the verbs onto the context (ADR-4908); CLI behavior is unchanged. (#6930)
