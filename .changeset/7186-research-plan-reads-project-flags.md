---
type: Fixed
pr: 7195
---
**`research-plan` now reads the research provider flags saved in `.planning/config.json`** — Before, it read them only from its `--input` file, and the researcher agents copied just four of them, so a provider turned on in the project config could be skipped. All eleven flags (`exa_search`, `tavily_search`, `brave_search`, `firecrawl`, `ref_search`, `perplexity`, `jina`, `serply_search`, `keenable_search`, `webrouter_search`, `tinyfish_search`) now come from the project config, and a value in the `--input` file still wins. If you already set one of these flags, research queries can start going to that provider (`ref_search` never changes the pick, because `context7` comes first in the docs waterfall). A project created without a Jina key has `jina: false`, so its scrape questions fall back to `websearch` instead of Jina; set `jina: true` to keep Jina. (#7186)
