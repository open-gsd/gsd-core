---
type: Security
pr: 0
---
**Search API keys are now masked for every integration** — `config-get` and `config-set` printed the Tavily, Ref, Perplexity, Jina, Serply and Keenable keys in plain text, and `state load` printed the Brave, Firecrawl and Exa keys; all of them now show as `****<last-4>`. `true` and `false` switches stay readable as booleans instead of showing as `****`. (#7417)
