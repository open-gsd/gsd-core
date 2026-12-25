---
type: Fixed
pr: 0
---
**GSD no longer overwrites or waves through a `config.json` it cannot use** — `roadmap upgrade --apply` replaced one with a syntax error and lost every setting, `config-set` and `capability set --gate` lost the key on one that is not a JSON object, and `migrate-config` called either "already canonical"; all now fail with the reason (a leading BOM counts, as for the config loader) and leave the file as it is, `roadmap upgrade`'s dry run included.
