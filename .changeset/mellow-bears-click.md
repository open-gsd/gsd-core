---
type: Added
pr: 7195
---
**TinyFish is now an opt-in web-discovery research provider.** — Set `tinyfish_search: true`, register the TinyFish MCP server as `tinyfish`, and the researcher agents reach it through `mcp__tinyfish__search`, after WebRouter and before the built-in `websearch` fallback. The server signs in on its own, so nothing is auto-detected and projects that do not set the flag see no change. `research-plan` now reads `tinyfish_search`, `exa_search`, `brave_search` and `firecrawl` from `.planning/config.json`, so a saved flag takes effect; a flag in the `--input` file still wins. (#7186)
