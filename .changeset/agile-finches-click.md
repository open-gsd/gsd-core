---
type: Added
pr: 7054
---
**WebRouter is now an opt-in web-discovery research provider.** Set `webrouter_search: true`, register the WebRouter MCP server as `webrouter`, and the researcher agents reach it through `mcp__webrouter__search`, after Serply and before the built-in `websearch` fallback. WebRouter needs no API key, so nothing is auto-detected and projects that do not set the flag see no change. (#7005)
