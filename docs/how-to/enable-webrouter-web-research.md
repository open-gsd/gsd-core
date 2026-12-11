# How to enable WebRouter for web research

**Goal:** Let the researcher agents use [WebRouter](https://github.com/Nimbleway/webrouter) for web discovery instead of dropping to the built-in `websearch` fallback.

**Prerequisites:** A runtime that can run MCP servers, [`uv`](https://docs.astral.sh/uv/) (for `uvx`), and Python 3.11 or newer for the server (`uvx --python ">=3.11"` below fetches one if your default is older). No API key is needed.

WebRouter sits after Exa, Tavily, Perplexity, Brave, and Serply in the web waterfall and before the built-in `websearch` fallback. If one of those earlier providers is enabled, it wins and WebRouter is not called. WebRouter is off unless you complete both steps below, so nothing is sent to it by default.

---

## 1. Turn the provider on

WebRouter runs without a key, so GSD has nothing to detect and never turns it on for you. Set the flag in the project:

```bash
gsd-tools config-set webrouter_search true
```

To turn it on for every new project, add `"webrouter_search": true` to `~/.gsd/defaults.json` (under `$GSD_HOME` when it is set).

## 2. Register the WebRouter MCP server as `webrouter`

The agents call `mcp__webrouter__search`, so the server must be registered under the name `webrouter`. Follow the [WebRouter MCP server documentation](https://docs.webrouter.net/mcp-server); for example, for Claude Code:

```bash
claude mcp add webrouter -- uvx --python ">=3.11" --from "webrouter[mcp]" web-router-mcp
```

The `[mcp]` extra and `--python ">=3.11"` are both required: without the flag, `uvx` fails where its default Python is older than 3.11. GSD does not register or version the server for you.

Once it is on, the text of each web research query is sent to the WebRouter server and on to a search backend. With no keys, that is one of its keyless backends (Nimble's keyless tier, or the keyless You.com, Exa and Parallel MCP endpoints), and each result reports `cost_usd: 0`. If you put provider keys you already hold (for example Exa, Tavily, or Brave) in the server's own environment, queries go to those providers instead: WebRouter uses them, falls back to the next backend when one fails, and those calls are billed by that provider.

---

## Check that it is used

Run a research step (`/gsd-plan-phase` on a phase that needs current web information) and look for `webrouter` as the provider on the web questions in the research plan.

| What you see | Cause | Fix |
| --- | --- | --- |
| Web questions use `websearch` | `webrouter_search` is `false` or unset | Complete step 1 and confirm the flag in `.planning/config.json` |
| Web questions use `exa`, `tavily`, `perplexity`, `brave`, or `serply` | An earlier provider is enabled and wins | Disable that provider's flag if you want WebRouter |
| `webrouter` is chosen but the call fails | MCP server missing, not named `webrouter`, or started without the `[mcp]` extra or `--python ">=3.11"` | Re-do step 2 and check the server runs |

Web results from WebRouter are rated LOW confidence unless corroborated, the same as the other web providers. The keyless backends can return news results without a publish date.

See [Configuration](../CONFIGURATION.md) for the `webrouter_search` key.
