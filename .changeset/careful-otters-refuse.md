---
type: Fixed
pr: 0
---
**GSD no longer overwrites or waves through a settings file it cannot keep** — `roadmap upgrade --apply` replaced a `config.json` with a syntax error and lost every setting, and `config-set`, `capability set --gate`, `migrate-config`, `health --repair` and the OpenCode, Kilo and Antigravity installers lost a change, rewrote bytes or reported success on a file that is not a JSON object (or, for `config.json`, not valid UTF-8); they now say why and leave it as it is, `roadmap upgrade`'s dry run included, and `roadmap upgrade --apply` and `health --repair` write `config.json` under the planning lock so a concurrent `config-set` is not lost. The installers also keep a `mcpServers`, `mcp` or `permission(s)` value of the wrong kind, the Augment and Claude ones included, instead of replacing it.
