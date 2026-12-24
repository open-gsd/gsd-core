---
type: Security
pr: 0
---
**Search API keys are now masked for every integration** — `config-get` and `config-set` printed the Tavily, Ref, Perplexity, Jina, Serply and Keenable keys in plain text, and `state load` printed the Brave, Firecrawl and Exa keys; all of them now show as `****<last-4>`. `true` and `false` switches stay readable as booleans instead of showing as `****`. A new `config-get --all` prints the whole project config with the keys masked. The settings, complete-milestone and transition workflows and the `graphify` and `mempalace` command gates read the config through it instead of printing or opening the file, and the errors and warnings about a `config.json` that is not valid JSON no longer quote it, which could show part of a key. The forensics workflow and the MemPalace steps no longer open the config file either. The three settings workflows now read and write the config of the same workstream when `--ws` names another one than the stored workstream. (#7417)
