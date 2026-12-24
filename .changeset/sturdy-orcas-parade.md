---
type: Fixed
pr: 7425
---
**`config-get` / `config-set` now mask the Tavily, Ref, Perplexity and Jina API keys** — they were printed in plain text (including the previous value on change); they are now shown as `****<last-4>` like the Brave, Firecrawl and Exa keys.
