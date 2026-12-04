---
type: Changed
pr: 6980
---
**The config loader, config writer and model resolver functions take the resolved project context** — the 34 functions behind `config-get`, `config-set`, `loadConfig` and the model, effort, granularity and fast-mode resolvers (`config.cts`, `config-loader.cts`, `configuration.cts`, `model-resolver.cts`) now take a `ProjectContext` instead of a hand-resolved string root, as the fourth step of moving every library function below the verbs onto the context (ADR-4908); CLI behavior is unchanged. (#6934)
