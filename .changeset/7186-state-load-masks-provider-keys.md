---
type: Fixed
pr: 7195
---
**`state load` no longer prints research provider API keys** — Its JSON output includes the project config, which now carries all eleven research provider flags, and several of them can hold an API key. Any of those flags set to a value other than a boolean or an empty string now prints as `****` plus at most its last four characters. Boolean flags print as before, and `loadConfig` itself is unchanged. (#7186)
