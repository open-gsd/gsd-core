---
type: Added
pr: 7195
---
**TinyFish is now an opt-in web-discovery research provider.** — Set `tinyfish_search: true`, register the TinyFish MCP server as `tinyfish`, and the researcher agents reach it through `mcp__tinyfish__search`, after WebRouter and before the built-in `websearch` fallback. The server signs in on its own, so nothing is auto-detected and projects that do not set the flag see no change. (#7186)
