# How to enable TinyFish for web research

**Goal:** Let the researcher agents use [TinyFish](https://docs.tinyfish.ai/mcp-integration) for web discovery instead of dropping to the built-in `websearch` fallback.

**Prerequisites:** A runtime that can connect to remote HTTP MCP servers and a TinyFish account. Clients that support OAuth sign in through the browser; a client without OAuth needs a TinyFish API key in the server registration.

TinyFish sits after Exa, Tavily, Perplexity, Brave, Serply, Keenable, and WebRouter in the web waterfall and before the built-in `websearch` fallback. If one of those earlier providers is enabled, it wins and TinyFish is not called. TinyFish is off unless you complete both steps below, so nothing is sent to it by default.

---

## 1. Turn the provider on

The TinyFish MCP server authenticates itself, so a key in GSD's environment would not show that the server is registered. GSD never turns it on for you. Set the flag in the project:

```bash
gsd-tools config-set tinyfish_search true
```

To turn it on for every new project, add `"tinyfish_search": true` to `~/.gsd/defaults.json` (under `$GSD_HOME` when it is set).

## 2. Register the TinyFish MCP server as `tinyfish`

The agents call `mcp__tinyfish__search`, so the server must be registered under the name `tinyfish`. Follow the [TinyFish MCP documentation](https://docs.tinyfish.ai/mcp-integration) for your runtime; for example, for Claude Code:

```bash
claude mcp add --transport http tinyfish https://agent.tinyfish.ai/mcp
```

Restart Claude Code and sign in when the browser opens. A client that cannot do OAuth sends a TinyFish API key on every request instead, in an `X-API-Key` or `Authorization: Bearer` header set in the server registration. Unauthenticated requests are refused. GSD does not register the server or store the key for you.

Once it is on, the text of each web research query is sent to TinyFish's hosted server at `https://agent.tinyfish.ai/mcp`, and its `search` tool returns ranked results with `url`, `title`, and `snippet`, plus `site_name` and a `date` when one is known.

TinyFish bills MCP searches the same way as its API ([TinyFish MCP documentation](https://docs.tinyfish.ai/mcp-integration); prices are on the [pricing page](https://www.tinyfish.ai/pricing)). Searches are kept on your TinyFish account: the server's `get_search_usage` tool lists past searches from up to the last 31 days ([tools reference](https://docs.tinyfish.ai/mcp-integration/tools)).

---

## Check that it is used

Run a research step (`/gsd-plan-phase` on a phase that needs current web information) and look for `tinyfish` as the provider on the web questions in the research plan.

| What you see | Cause | Fix |
| --- | --- | --- |
| Web questions use `websearch` | `tinyfish_search` is `false` or unset | Complete step 1 and confirm the flag in `.planning/config.json` |
| Web questions use `exa`, `tavily`, `perplexity`, `brave`, `serply`, `keenable`, or `webrouter` | An earlier provider is enabled and wins | Disable that provider's flag if you want TinyFish |
| `tinyfish` is chosen but the call fails | MCP server missing, not named `tinyfish`, or not signed in | Re-do step 2 and complete the sign-in |

Web results from TinyFish are rated LOW confidence unless corroborated, the same as the other web providers.

See [Configuration](../CONFIGURATION.md) for the `tinyfish_search` key.
