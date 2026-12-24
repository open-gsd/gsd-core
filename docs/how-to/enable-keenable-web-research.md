# How to enable Keenable for web research

**Goal:** Let the researcher agents use [Keenable](https://keenable.ai) for web discovery instead of dropping to the built-in `websearch` fallback.

**Prerequisites:** A Keenable API key and a runtime that can run MCP servers.

Keenable sits after Exa, Tavily, Perplexity, Brave, and Serply in the web waterfall and before the built-in `websearch` fallback. If one of those earlier providers is enabled, it wins and Keenable is not called. Keenable is off unless you complete both steps below, so nothing is sent to Keenable by default.

---

## 1. Tell GSD the key exists

Pick one:

```bash
export KEENABLE_API_KEY="<your key>"
```

or put the key in `~/.gsd/keenable_api_key` (under `$GSD_HOME` when it is set). New projects then get `keenable_search: true` in `.planning/config.json`. For an existing project, set it yourself:

```bash
gsd-tools config-set keenable_search true
```

## 2. Register the Keenable MCP server as `keenable`

The agents call `mcp__keenable__search_web_pages`, so the server must be registered under the name `keenable`. Follow the [Keenable MCP server](https://docs.keenable.ai/mcp-server.md) setup, for example for Claude Code:

```bash
claude mcp add keenable \
  --transport http https://api.keenable.ai/mcp \
  --scope user \
  --header "X-API-Key: keen_<your_key>"
```

GSD does not register or version the server for you.

---

## Check that it is used

Run a research step (`/gsd-plan-phase` on a phase that needs current web information) and look for `keenable` as the provider on the web questions in the research plan.

| What you see | Cause | Fix |
| --- | --- | --- |
| Web questions use `websearch` | `keenable_search` is `false` or unset | Complete step 1 and confirm the flag in `.planning/config.json` |
| Web questions use `brave`, `exa`, `tavily`, `perplexity`, or `serply` | An earlier provider is enabled and wins | Disable that provider's flag if you want Keenable |
| `keenable` is chosen but the call fails | MCP server missing or not named `keenable`, or the key is invalid | Re-do step 2 and check the server runs |

Web results from Keenable are rated LOW confidence unless corroborated, the same as the other web providers.

See [Configuration](../CONFIGURATION.md) for the `keenable_search` key.