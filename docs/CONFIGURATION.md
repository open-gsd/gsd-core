# GSD Configuration Reference

Complete schema reference for `.planning/config.json`. For setup walkthroughs and task-oriented guides see the [docs index](README.md).

> Full configuration schema, workflow toggles, model profiles, and git branching options. For feature context, see [Feature Reference](FEATURES.md).

---

## Configuration File

GSD stores project settings in `.planning/config.json`. Created during `/gsd-new-project`, updated via `/gsd-settings`.

### Full Schema

The block below is a reference sample with default values. It is not the file `/gsd-new-project` writes: for example it shows `git.commit_timeout_ms`, which that command leaves out, so the default `30000` applies until you set the key.

```json
{
  "mode": "interactive",
  "granularity": "standard",
  "model_profile": "balanced",
  "model_overrides": {},
  "agent_tools": {},
  "models": {},
  "dynamic_routing": null,
  "planning": {
    "commit_docs": true,
    "search_gitignored": false,
    "sub_repos": []
  },
  "planner": {
    "stall_detection_enabled": true
  },
  "context": null,
  "workflow": {
    "research": true,
    "plan_check": true,
    "verifier": true,
    "auto_advance": false,
    "nyquist_validation": true,
    "ui_phase": true,
    "ui_safety_gate": true,
    "ui_review": true,
    "node_repair": true,
    "node_repair_budget": 2,
    "research_before_questions": false,
    "discuss_mode": "discuss",
    "max_discuss_passes": 3,
    "skip_discuss": false,
    "human_verify_mode": "end-of-phase",
    "tdd_mode": false,
    "text_mode": false,
    "use_worktrees": true,
    "code_review": true,
    "code_review_point": "execute:post",
    "code_review_depth": "standard",
    "code_review_depth_overrides": [],
    "plan_bounce": false,
    "plan_bounce_script": null,
    "plan_bounce_passes": 2,
    "plan_chunked": false,
    "code_review_command": null,
    "cross_ai_execution": false,
    "cross_ai_command": null,
    "cross_ai_timeout": 300,
    "test_gate_timeout": 600,
    "post_merge_gate": "always",
    "security_enforcement": true,
    "security_asvs_level": 1,
    "security_block_on": "high",
    "post_planning_gaps": true,
    "build_command": null,
    "test_command": null
  },
  "code_quality": {
    "fallow": {
      "enabled": false,
      "scope": "phase",
      "profile": "standard",
      "mcp": false
    }
  },
  "ship": {
    "pr_body_sections": []
  },
  "hooks": {
    "context_warnings": true,
    "workflow_guard": false
  },
  "statusline": {
    "context_position": "end"
  },
  "review": {
    "default_reviewers": null,
    "reviewer_instances": {},
    "models": {},
    "parallel_lanes": false
  },
  "parallelization": {
    "enabled": true,
    "plan_level": true,
    "task_level": false,
    "skip_checkpoints": true,
    "max_concurrent_agents": 3,
    "min_plans_for_parallel": 2
  },
  "git": {
    "branching_strategy": "none",
    "create_tag": true,
    "commit_timeout_ms": 30000,
    "repo_tagging": "single",
    "phase_branch_template": "gsd/phase-{phase}-{slug}",
    "milestone_branch_template": "gsd/{milestone}-{slug}",
    "quick_branch_template": null
  },
  "gates": {
    "execute_next_plan": true,
    "confirm_transition": true,
    "confirm_milestone_scope": true
  },
  "security": {
    "injection_blocking": false
  },
  "audit": {
    "enabled": false
  },
  "project_code": null,
  "agent_skills": {},
  "agent_skills_security": {
    "trusted_global_roots": []
  },
  "response_language": null,
  "features": {
    "thinking_partner": false,
    "global_learnings": false
  },
  "learnings": {
    "max_inject": 10
  },
  "intel": {
    "enabled": false
  },
  "claude_md_path": "./.claude/CLAUDE.md"
}
```

---

## When your config file cannot be read

GSD distinguishes a config file that is **absent** from one that is **present but unusable**. The
two used to be indistinguishable: a single trailing comma in `.planning/config.json` silently
replaced your entire configuration with built-in defaults, and nothing said so (#1880).

| Situation | What GSD does | Diagnostic |
|---|---|---|
| No `.planning/config.json` | Uses built-in defaults. This is normal. | none |
| File present, valid, has settings | Uses your settings. | none |
| File present, valid, but empty (`{}`) | Uses built-in defaults. | none |
| **File present but not valid JSON** | Uses built-in defaults — **your settings are not applied** | `warning: <path> is not valid JSON — its settings were NOT applied` |
| **File present, valid JSON, but not an object** (an array, a string, a number or `null`) | Uses built-in defaults — **your settings are not applied** | `warning: <path> does not hold a JSON object — its settings were NOT applied` |
| **File present but unreadable** (e.g. permissions) | Uses built-in defaults — **your settings are not applied** | `warning: <path> could not be read (EACCES) — its settings were NOT applied` |

The warning is printed once per file per run, so a repeated command will not spam it.

A section that is present but is not an object (for example, `"git": null`) is an explicit inheritance barrier, not a silent fall back to defaults; the full rules are in [Config section null semantics](reference/config-null-semantics.md).

**If you see this warning:** your config was not applied. Validate the file, for example with
`node -e "JSON.parse(require('fs').readFileSync('.planning/config.json','utf8'))"`, then re-run.

Every command that writes a `config.json` takes the `.lock` file of the folder it is in, so two commands run at the
same time do not drop each other's changes. Reading a file with legacy keys also saves them under their current names,
but only when that lock is free: a read never waits for it, and a later read saves them. A file that is not valid UTF-8
is read and never written back.

A lock left by a process that has ended is taken over. A command that cannot take the lock (a running process holds it,
or it cannot be read or created) says which, and writes nothing; its JSON error reason is `lock_unavailable`. A command
with nothing to write takes no lock. A `config.json` that is a link to a missing file is refused like any other file
that cannot be read, so a write does not create the target.

Under `GSD_PROJECT`, `validate health` checks and repairs the project's `.planning/<project>/config.json`.

## Agent tool grants

`agent_tools` is an opt-in, install-time addition to the tools already declared by shipped agents. Selectors are agent names and `"*"` applies to every agent. Selection, validation, precedence and per-runtime output rules are in [Agent tool grants](reference/agent-tool-grants.md). Re-run `gsd install <runtime>` after changing `agent_tools`.

## Core Settings

| Setting | Type | Options | Default | Description |
|---------|------|---------|---------|-------------|
| `mode` | enum | `interactive`, `yolo` | `interactive` | `yolo` auto-approves decisions; `interactive` confirms at each step |
| `granularity` | enum | `coarse`, `standard`, `fine` | `standard` | Controls phase count: `coarse` (2-4), `standard` (4-6), `fine` (6-10) |
| `agent_tools` | object | selector → tool array | `{}` | The container for the opt-in, install-time [agent tool grants](#agent-tool-grants); set one selector at a time with `agent_tools.<selector>`. |
| `agent_tools.<selector>` | string[] | tool names meeting the [agent tool grant validation rules](#agent-tool-grants) | (none) | Additive install-time grants for `"*"` or a named agent. A project selector replaces the corresponding global selector; wildcard grants precede named grants. Re-run `gsd install <runtime>` after changing it. |
| `model_profile` | enum | `quality`, `balanced`, `budget`, `adaptive`, `inherit` | `balanced` | Model tier for each agent (see [Model Profiles](#model-profiles)). `adaptive` was added per [#1713](https://github.com/open-gsd/gsd-core/issues/1713) / [#1806](https://github.com/open-gsd/gsd-core/issues/1806) and resolves the same way as the other tiers under runtime-aware profiles. |
| `runtime` | string | `claude`, `codex`, or any string | (none) | Active runtime for [runtime-aware profile resolution](#runtime-aware-profiles-2517). When set, profile tiers (opus/sonnet/haiku) resolve to runtime-native model IDs. The resolved ID is embedded into each agent's static frontmatter at install time on `opencode` (whose `spawn_agent` interface does not accept an inline `model` parameter, so editing `model_overrides` requires re-running `gsd install <runtime>` to take effect — see [Per-Agent Overrides](#per-agent-overrides)); other runtimes consume the resolver at spawn time. **Codex keeps profile-resolved models out of static TOML and transports them conditionally at spawn time.** A Codex skill passes the resolved `model` and `reasoning_effort` only when the visible `spawn_agent` schema advertises each field; otherwise it omits that field and inherits the session/static agent configuration. Explicit real-Codex IDs in `model_overrides` (for example `"gpt-5.6-sol"`) are still written into `.toml` as a fallback. When unset (default), model resolution is unchanged from prior versions — but the runtime GSD *reports* (`agent_runtime`) then falls through to [host detection](how-to/control-the-reported-host-runtime.md), which can resolve `codex` from Codex's own session environment. Detection affects reporting and the agent-installation check only; it never feeds tier resolution, which still reads this key alone. Added in v1.39; Codex static posture changed in v1.11; reporting-only host detection added in v1.11 |
| `model_profile_overrides.<runtime>.<tier>` | string \| object | per-runtime tier override | (none) | Override the runtime-aware tier mapping for a specific `(runtime, tier)`. Tier is one of `opus`, `sonnet`, `haiku`. Value is either a model ID string (e.g. `"gpt-5-pro"`) or `{ model, reasoning_effort }`. See [Runtime-Aware Profiles](#runtime-aware-profiles-2517). Added in v1.39 |
| `model_policy.provider` | string | `openai`, `anthropic`, `anthropic-fable`, `google`, `qwen`, `generic` | (none) | Declares the model provider. Known providers (`openai`, `anthropic`, `anthropic-fable`, `google`, `qwen`) unlock catalog-backed presets. `generic` treats all model IDs as opaque strings — no prefix inference, no reasoning-effort defaults. `model_policy.runtime_tiers` resolves before legacy `model_profile_overrides`. See [Model Policy Presets](#model-policy-presets-model_policy--added-in-v142). Added in v1.42 ([#49](https://github.com/open-gsd/gsd-core/issues/49)) |
| `model_policy.budget` | enum | `high`, `medium`, `low` | (none) | Selects a budget tier when using a known provider. GSD materializes the matching catalog preset into explicit tier mappings at resolve time. Ignored when `provider` is `generic` or `custom`. Added in v1.42 ([#49](https://github.com/open-gsd/gsd-core/issues/49)) |
| `model_policy.high` | string | model ID | (none) | High-cost tier model ID for `generic`/`custom` provider. Used when `provider: "generic"` or `"custom"`. Added in v1.42 ([#49](https://github.com/open-gsd/gsd-core/issues/49)) |
| `model_policy.medium` | string | model ID | (none) | Medium-cost tier model ID for `generic`/`custom` provider. Added in v1.42 ([#49](https://github.com/open-gsd/gsd-core/issues/49)) |
| `model_policy.low` | string | model ID | (none) | Low-cost tier model ID for `generic`/`custom` provider. Added in v1.42 ([#49](https://github.com/open-gsd/gsd-core/issues/49)) |
| `model_policy.runtime_tiers.<runtime>.<tier>` | object | `{ model, reasoning_effort? }` | (none) | Explicit per-runtime, per-tier model entry. `tier` is one of `opus`, `sonnet`, `haiku` (matching the existing profile tier names). `reasoning_effort` is forwarded only to runtimes that support it; unsupported runtimes never receive the field. Takes precedence over `model_profile_overrides`. Added in v1.42 ([#49](https://github.com/open-gsd/gsd-core/issues/49)) |
| `models.<phase_type>` | enum | `opus`, `sonnet`, `haiku`, `inherit` | (none) | Per-phase-type model tier. Six accepted slots: `planning`, `discuss`, `research`, `execution`, `verification`, `completion`. Lets you tune at the phase level ("Opus for planning, Sonnet for the rest") without learning agent names. Resolves between `model_overrides` (higher) and `model_profile` (lower); see [Per-Phase-Type Models](#per-phase-type-models-models--added-in-v141). Added in v1.40 ([#3023](https://github.com/open-gsd/gsd-core/pull/3030)) |
| `granularities.<phase_type>` | enum | `coarse`, `standard`, `fine` | (none) | Per-phase-type granularity override. Six accepted slots: `planning`, `discuss`, `research`, `execution`, `verification`, `completion`. Lets you tune phase count at the phase level without changing the global `granularity`. Precedence: `granularities[phaseType]` (highest, enum-guarded) → `granularity` (global) → `planning.granularity` → `'standard'` (hard default). Added in v1.43 ([#68](https://github.com/open-gsd/gsd-core/issues/68)) |
| `dynamic_routing.enabled` | boolean | `true`, `false` | `false` | Master switch for [dynamic routing with failure-tier escalation](#dynamic-routing-with-failure-tier-escalation-dynamic_routing--added-in-v141). When `true`, agents resolve to `tier_models[default_tier]` and escalate one tier up on orchestrator-detected soft failure. Added in v1.40 ([#3024](https://github.com/open-gsd/gsd-core/pull/3031)) |
| `dynamic_routing.tier_models.<tier>` | enum | `opus`, `sonnet`, `haiku` | (none) | Tier alias for `light`, `standard`, or `heavy`. Used when `dynamic_routing.enabled: true`. Added in v1.40 |
| `dynamic_routing.escalate_on_failure` | boolean | `true`, `false` | `true` | When `false`, escalation is disabled even if `enabled: true` — every attempt uses the default tier. Added in v1.40 |
| `dynamic_routing.max_escalations` | integer | `0`, `1`, `2`, … | `1` | Hard cap on retries per agent invocation. Beyond the cap the resolver returns the cap-tier model. Also caps `provider_escalation`. Added in v1.40 |
| `dynamic_routing.provider_escalation` | string[] | ordered model IDs | (none) | Opt-in fallback providers tried when a run dies on a quota / rate limit — see [provider escalation](#provider-escalation-on-quota-exceeded--added-in-v143). Added in v1.43 ([#2296](https://github.com/open-gsd/gsd-core/issues/2296)) |
| `project_code` | string | a short string without a backtick, a quotation mark, an apostrophe, a backslash, a dollar sign or a control character | (none) | Prefix for phase directory names (e.g., `"ABC"` produces `ABC-01-setup/`). Added in v1.31. `check evaluation-scope --plan` resolves a coded plan id (`ABC-01-01`) to its commits when the value starts with a letter, continues with letters, digits, `_`, `.` or `-`, and is at most 32 characters (`"ABC"`, `"gsd"` and `"AUTH-X"` all qualify); an empty value, one with whitespace or control characters, or a longer one is ignored and a coded id is matched literally, so a plan whose commits use the bare `01-01` spelling resolves an empty scope ([#5271](https://github.com/open-gsd/gsd-core/issues/5271)). |
| `phase_id_convention` | enum | `"sequential"`, `"milestone-prefixed"`, `"bracket"`, `null` | `null` | Phase ID naming convention. `null` and `"sequential"` use legacy numeric IDs (`Phase 1`, `Phase 2`). `"milestone-prefixed"` uses globally unique IDs that encode the enclosing milestone (`Phase 1-01`, `Phase 1-02`). Run `gsd-tools roadmap upgrade --convention milestone-prefixed` to migrate an existing ROADMAP.md; the migration stops without changes, dry run included, when `config.json` cannot be read, is not valid UTF-8, does not parse or does not hold a JSON object. `"bracket"` carries the milestone ahead of the phase number — heading `### [GSD.02] 05: Name`, directory `GSD.02-05-name` — per [ADR-612](adr/612-bracket-phase-id-convention.md) and the [compact convention card](../gsd-core/references/phase-id-convention.md). `config-set` accepts only these exact strings (or `null` to unset the key). Behavior, write-path refusals, migration and the cost of opting in are in [Bracket phase IDs](reference/bracket-phase-ids.md). ([#2761](https://github.com/open-gsd/gsd-core/issues/2761), [#3638](https://github.com/open-gsd/gsd-core/issues/3638)) |
| `response_language` | string | language code | (none) | Language for agent responses (e.g., `"pt"`, `"ko"`, `"ja"`). Propagates to all spawned agents for cross-phase language consistency. Added in v1.32. UAT checkpoint frames (`/gsd-verify-work`) render a localized banner/instruction for English, Spanish, French, German, Portuguese, Japanese, Chinese, Korean, Italian, Dutch, Polish, Russian, Ukrainian, Turkish, Hindi, Arabic, Vietnamese, and Indonesian (endonyms and ISO codes also accepted); any other value falls back to the English frame. One deliberate exception: the `spec-phase` edge-completeness probe is fed an English translation of each requirement's text, because its shape cues are English-only — the SPEC itself stays in this language. See [Spec-Phase Edge-Completeness Probe](FEATURES.md#144-spec-phase-edge-completeness-probe). Every workflow is required to carry a directive honouring this setting, including for inter-tool narration; authors add or fix one per [response-language coverage](contributing/response-language-coverage.md), and `npm run lint:response-language` enforces it. |
| `context_window` | number | any integer | `200000` | Context window size in tokens. Set `1000000` for 1M-context models (e.g., `claude-fable-5`). Values `>= 500000` enable adaptive context enrichment (full-body reads of prior SUMMARY.md, deeper anti-pattern reads). Configured via `/gsd-config --advanced`. |
| `context_profile` | string | `dev`, `research`, `review` | (none) | Execution context preset that applies a pre-configured bundle of mode, model, and workflow settings for the current type of work. Added in v1.34 |
| `claude_md_path` | string | any `.md` file in the project | `./.claude/CLAUDE.md` | Custom output path for the generated CLAUDE.md file. Useful for monorepos or projects that need CLAUDE.md in a non-root location. Defaults to `./.claude/CLAUDE.md` — a valid project-scoped memory location that keeps GSD-generated content from polluting a hand-crafted repo-root `CLAUDE.md` ([#1098](https://github.com/open-gsd/gsd-core/issues/1098)). An existing file without GSD markers is never overwritten unless `--force` is passed. With `--auto`, `generate-claude-md` keeps a managed section, and lists it in `sections_skipped` as manually edited, when its text matches none of the text the generator would write for it now, the project-root-relative import (`@.planning/<source-path>`) that earlier versions wrote into an instruction file in a subdirectory, while the section is in link mode and imports the same source, the fallback text it writes while the section's source document is missing or yields nothing, in its current or earlier wording, and the workflow text written just before the notice about the markers was added. That text is taken as the write would persist it (the write adds blank lines around headings, fences and list ends and collapses runs of blank lines), and differences only in line endings, in runs of empty lines or in white space at the start and end of the section do not count; any other change made by hand, an added blank line included, keeps the section. A blank line the write itself added and a person removed counts as unedited, and the file keeps it removed. A section that already holds the text the generator would write, as the write persists it, is left as it is, so the text around it keeps its spacing; every other managed section is regenerated, and a run without `--auto` regenerates every managed section. The write re-spaces blank lines across the whole document, hand-written text outside the markers included, when the file is over 2 MiB, and it can do so when the sections it regenerates change more than 400 lines, as on any run of `generate-claude-md`; in a file over 2 MiB a change only to blank lines therefore counts as unedited. The comparison predicts a write of the section into the file as it is now, so a section whose spacing an earlier write left differently, or a large section whose rewrite would change more than 400 lines, can be reported as manually edited although nobody edited it; its text is not replaced, and a run without `--auto` regenerates it. Default changed from `./CLAUDE.md` in v1.5. Added in v1.36. `gsd_run` accepts an `.md` file of a project with a `.planning` folder, and only the instruction file inside a runtime configuration folder; a different place needs `gsd_exec` |
| `claude_md_assembly.mode` | enum | `embed`, `link` | `embed` | Controls how managed sections are written into CLAUDE.md. `embed` (default) inlines content between GSD markers. `link` writes an `@` import of the source file instead, with the path from the instruction file's directory (`@../.planning/<source-path>` in the default `.claude/CLAUDE.md`, `@.planning/<source-path>` in a file at the project root); that directory counts by its real path, so a `.claude` that is a symbolic link gets the path from the link target (on Windows, a target on another drive gets an absolute path); an output whose path and real directory are both outside the project, such as `/dev/stdout`, keeps `@.planning/<source-path>`. Claude Code expands the reference at runtime, reducing CLAUDE.md size by ~65% on typical projects. `link` only applies to sections that have a real source file; `workflow` and fallback sections always embed. Per-block overrides: `claude_md_assembly.blocks.<section>` (e.g. `claude_md_assembly.blocks.architecture: link`). Added in v1.38 |
| `context` | string | any text | (none) | Custom context string injected into every agent prompt for the project. Use to provide persistent project-specific guidance (e.g., coding conventions, team practices) that every agent should be aware of |
| `phase_naming` | string | `"sequential"`, `"custom"` | `"sequential"` | Directory naming policy. `"custom"` (case-insensitive) enables explicit phase IDs; see [custom phase directories](#custom-phase-directories). Other values retain numeric allocation. |
| `brave_search` | boolean | `true`/`false` | auto-detected | Override auto-detection of Brave Search API availability. When unset, GSD checks for `BRAVE_API_KEY` env var or `$GSD_HOME/.gsd/brave_api_key` file |
| `firecrawl` | boolean | `true`/`false` | auto-detected | Override auto-detection of Firecrawl API availability. When unset, GSD checks for `FIRECRAWL_API_KEY` env var or `$GSD_HOME/.gsd/firecrawl_api_key` file |
| `exa_search` | boolean | `true`/`false` | auto-detected | Override auto-detection of Exa Search API availability. When unset, GSD checks for `EXA_API_KEY` env var or `$GSD_HOME/.gsd/exa_api_key` file |
| `tavily_search` | boolean | `true`/`false` | auto-detected | Override auto-detection of Tavily Search API availability. When unset, GSD checks for `TAVILY_API_KEY` env var or `$GSD_HOME/.gsd/tavily_api_key` file |
| `ref_search` | boolean | `true`/`false` | auto-detected | Override auto-detection of Ref search API availability. When unset, GSD checks for `REF_API_KEY` env var or `$GSD_HOME/.gsd/ref_api_key` file |
| `perplexity` | boolean | `true`/`false` | auto-detected | Override auto-detection of Perplexity API availability. When unset, GSD checks for `PERPLEXITY_API_KEY` env var or `$GSD_HOME/.gsd/perplexity_api_key` file |
| `jina` | boolean | `true`/`false` | `true` | Override auto-detection of Jina API availability. Jina is a terminal fallback in the docs waterfall and defaults to available (`true`); GSD checks for `JINA_API_KEY` env var or `$GSD_HOME/.gsd/jina_api_key` file when an explicit override is needed |
| `serply_search` | boolean | `true`/`false` | auto-detected | Override auto-detection of Serply search availability. When unset, GSD checks for `SERPLY_API_KEY` env var or `$GSD_HOME/.gsd/serply_api_key` file. Off unless a key is present or you set it to `true`, so nothing is sent to Serply by default. Research calls go through the Serply MCP server registered as `serply` (`mcp__serply__google_search`; [setup](https://github.com/serply-inc/mcp)) |
| `keenable_search` | boolean | `true`/`false` | auto-detected | Override auto-detection of Keenable search availability. When unset, GSD checks for `KEENABLE_API_KEY` env var or `$GSD_HOME/.gsd/keenable_api_key` file. Off by default otherwise, so nothing is sent to Keenable unless a key is present or you set it to `true`. Research calls go through the Keenable MCP server registered as `keenable` ([setup](https://docs.keenable.ai/mcp-server.md)). Keyed and keyless requests are both logged under Keenable's default policy; only Enterprise zero data retention differs ([data privacy](https://docs.keenable.ai/data-privacy)) |
| `webrouter_search` | boolean | `true`/`false` | `false` | Turn on WebRouter as a web-discovery provider. WebRouter needs no API key, so there is nothing to auto-detect: it stays off, and nothing is sent to it, until you set it to `true`. Research calls go through the WebRouter MCP server registered as `webrouter` (`mcp__webrouter__search`; [setup](https://docs.webrouter.net/mcp-server)). Once on, research query text goes to the server and on to a search backend: with no keys, its keyless backends (Nimble's keyless tier, or the keyless You.com, Exa and Parallel MCP endpoints); with provider keys in the server's own environment, those providers, which bill the calls |
| `commit_docs` | boolean | `true`/`false` | `true` | Whether `.planning/` files are committed to git. The flat form of `planning.commit_docs`: an explicit flat `commit_docs` in the effective config applies even when `planning` is `null`. Treated as `false` when `.planning/` is in `.gitignore`. |
| `resolve_model_ids` | string | `omit` | (unset) | `omit` keeps GSD from resolving Claude-tier model IDs, so a Claude session sharing a machine with a defaults file written for another runtime does not pick up that runtime's models. The installer sets it to `omit` in `~/.gsd/defaults.json` when GSD is installed for a non-Claude runtime; see [Non-Claude runtimes](#non-claude-runtimes-codex-opencode-antigravity-cli-kilo). |
| `search_gitignored` | boolean | `true`/`false` | `false` | Legacy top-level alias for `planning.search_gitignored`. Prefer the namespaced form; this alias is accepted for backward compatibility |

### Custom phase directories

Set `"phase_naming": "custom"` to create phases with explicit identities:

```json
{ "phase_naming": "custom", "project_code": "CCM" }
```

`gsd-tools phase add "Product boundary" --id PRODUCT-BOUNDARY` creates `.planning/phases/CCM-PRODUCT-BOUNDARY-product-boundary/`; the optional `project_code` prefixes the directory. `phase add --id` is a usage error unless the effective `phase_naming` is custom, and a project config (even `{}`) shadows global defaults. Which IDs are accepted or refused, the `.phase-id` marker and how markerless directories resolve: [Custom phase IDs](reference/custom-phase-ids.md).

> **Note:** `granularity` was renamed from `depth` in v1.22.3. Existing configs are auto-migrated.

> **Note:** `GSD_HOME` defaults to your home directory (`~`) when unset, so the key files above live in `~/.gsd/` unless you point `GSD_HOME` elsewhere.

---

## Integration Settings

Configured interactively via [`/gsd-config --integrations`](COMMANDS.md#gsd-config). These are *connectivity* settings — API keys and cross-tool routing — and are intentionally kept separate from `/gsd-settings` (workflow toggles).

### Search API keys

API key fields accept a string value (the key itself). They can also be set to the sentinels `true`/`false`/`null` to override auto-detection from env vars / `$GSD_HOME/.gsd/*_api_key` files (legacy behavior, see rows above; `GSD_HOME` defaults to your home directory).

A key can also be kept in `$GSD_HOME/.gsd/defaults.json` for every project. A new project does not copy it into its `config.json`, which is committed ([the rule](#global-defaults-and-api-keys)); `config-get` finds it in the global file, masked, when the project does not set that key itself, and so does `state load` for `brave_search`, `firecrawl` and `exa_search`, the three it reports (#7525). `config-get --all` prints only what the project file holds.

Clearing a key in a project (`config-set brave_search null`, or **Clear** in `/gsd-config --integrations`) removes the project's own value, so the key in the global file, if there is one, applies again. To turn a search off for one project, set it to `false`.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `brave_search` | string \| boolean \| null | `null` | Brave Search API key used for web research. Displayed as `****<last-4>` in all UI / `config-set` output; never echoed plaintext |
| `firecrawl` | string \| boolean \| null | `null` | Firecrawl API key for deep-crawl scraping. Masked in display |
| `exa_search` | string \| boolean \| null | `null` | Exa Search API key for semantic search. Masked in display |
| `tavily_search` | string \| boolean \| null | `null` | Tavily Search API key used in the web-discovery waterfall. Masked in display |
| `ref_search` | string \| boolean \| null | `null` | Ref search API key used in the docs-discovery waterfall. Masked in display |
| `perplexity` | string \| boolean \| null | `null` | Perplexity API key used in the web-discovery waterfall. Masked in display |
| `jina` | string \| boolean \| null | `null` | Jina API key (docs / scrape fallback). Masked in display |
| `serply_search` | string \| boolean \| null | `null` | Serply API key used in the web-discovery waterfall. Masked in display |
| `keenable_search` | string \| boolean \| null | `null` | Keenable API key used in the web-discovery waterfall. Masked in display |

**Masking convention (`gsd-core/bin/lib/secrets.cjs`):** keys 8+ characters render as `****<last-4>`; shorter keys render as `****`; `null`/empty renders as `(unset)`. Plaintext is written as-is to `.planning/config.json` — that file is the security boundary — but the CLI, confirmation tables, logs, and `AskUserQuestion` descriptions never display the plaintext. This applies to the output of `config-get`, `config-set` and `state load`: `config-set brave_search <key>` returns a JSON payload with the value masked. `true`/`false` are switches, not keys, and stay readable. A key path that starts at a key field (`config-get jina.0`, `config-get brave_search.value`) is masked the same way; the same name further down a path (`agent_skills.jina`) is a normal key.

**Credential names at any depth.** A string or number is also masked when a name on its path is a credential name, judged by its words however they are joined (camelCase, snake_case, kebab-case, spaces, plural, a trailing number): `api key` anywhere in the name (`openai_api_key`, `API_KEY_OPENAI`, `apikey2`), or a name ending in `secret`, `password`, `passwd`, `passphrase`, `passcode`, `credentials`, `authorization`, `bearer`, `auth`, `pat`, `token`, `apitoken`, `githubtoken`, `authkey`, `access_key`, `secret_key`, `private_key`, `ssh_key`, `signing_key` or `encryption_key` (`authToken`, `github_token`, `review.api_key`), also with `_value` after it. A count of tokens is not one (`max_tokens`, `max_token`, `token_budget`, `output_tokens`, `tokens` alone), nor is a name that says where a key is (`api_key_env`, `api_key_file`, `token_path`, `secret_dir`, `password_name`) or turns one off (`no-password`), and neither is an agent's own entry under `agent_skills`, `model_overrides` or `agent_tools`. An object or list under a credential name is masked whole; `true`/`false` and `null` stay readable. The nine key fields above match at top level in any letter case (`BRAVE_SEARCH`); further down they are normal keys (`agent_skills.jina`, `search.brave_search`), so a key kept under such a path needs a credential name. No setting GSD documents has a credential name.

**Keys written inside a value.** The display hides the usual forms, not every form (a URL password that itself contains `://` is one it misses); a key belongs in a key setting, an environment variable or a key file. Under any setting these are masked: `NAME=value` where the name is a credential name or is written in capitals and ends in `_KEY` or `_PWD`, `?key=value` in a query, a JSON member with a credential name, `--name value` and `--name=value` where the name is a credential name, `--key`, `--pass` and `--auth` with their value, and the user info of a URL (`http://user:password@host`, `http://token@host`). A header such as `x-api-key: value`, `Bearer value`, `Basic value` and `-k value` are masked when the value looks like a key (at least 8 characters with a digit or mixed case), and the password of `-u user:password` unless both parts are numbers. So in most settings a value after such a word may be masked, also in a sentence. `ship.pr_body_sections` holds prose: there only `NAME=value`, JSON members and URL user info are masked, and `--name` flags, `-k`, `-u user:password` and these loose forms are printed as written. A value that only names a variable (`$KEY`, `$(…)`) stays. One read is not masked: `config-get <key> --raw` of `workflow.cross_ai_command`, `workflow.code_review_command`, `workflow.test_command` or `workflow.build_command` prints the command as stored, because a workflow runs what that read returns.

This masking covers `config-get` (a single key, a section, or `--all`), `config-set`, `config-new-project --dry-run`, `state load` (with or without `--raw`), the previous profile that `config-set-model-profile` reports and the messages that refuse a value or warn about one. Values that GSD passes on to be used are not masked, such as a branch name, a model id or a skill entry in the output of `init`, `resolve-model`, `resolve-execution` and `agent-skills`. The stored files are never changed by it.

### Code-review CLI routing

`review.models.<key>` sets the model a reviewer lane uses: a CLI lane passes it to the CLI's own model flag (`--model`, `-m`), and a local-server lane sends it as the request's `model`. Every shipped key defaults to `""` (unset).

The key suffix is **not** always the lane slug. Each lane declares the config key it reads, and one shipped lane already differs: the Antigravity lane's slug is `antigravity` but its key is `review.models.agy`, after the CLI's own name. Consult the table below rather than deriving the key from the flag.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `review.models.claude` | string | `""` | Model id for Claude review (`--model`). Unset → the CLI's own default |
| `review.models.codex` | string | `""` | Model id for Codex review (`--model`), e.g. `"gpt-5"`. Unset → the CLI's own default |
| `review.models.opencode` | string | `""` | Model id for OpenCode review (`--model`), e.g. `"claude-sonnet-4"`. Unset → the CLI's own default |
| `review.models.cursor` | string | `""` | Model id for Cursor review (`--model`), e.g. `"cursor-grok-4.5-high"`. Unset → the CLI's own default |
| `review.models.kimi-code` | string | `""` | Model id for Kimi Code review (`-m`). Unset → the CLI's own default |
| `review.models.agy` | string | `""` | Model id for the Antigravity lane (`--antigravity` / `--agy`; `--model`). The key suffix is the CLI's name, not the lane slug. Unset → the CLI's own default |
| `review.models.ollama` | string | `""` | Model sent to the Ollama server. Unset → the server's first listed model (`data[0].id`) when usable, else the lane's fallback `llama3` |
| `review.models.lm_studio` | string | `""` | Model sent to LM Studio. Unset → the server's first listed model (`data[0].id`) when usable, else the lane's fallback `local-model` |
| `review.models.llama_cpp` | string | `""` | Model sent to llama.cpp. Unset → the server's first listed model (`data[0].id`) when usable, else the lane's fallback `local-model` |

### Resolved model recording (#2295)

Every `/gsd-review` run records the resolved model per reviewer in the `REVIEWS.md` frontmatter as `models:` and `model_sources:`, whether or not the lane was pinned via the keys above.

| `model_sources` value | Meaning |
|---|---|
| `pinned` | `review.models.<slug>` (or an ADR-1517 reviewer-instance `--model`) that really reached the invocation |
| `served` | An OpenAI-compatible server echoed the model it actually ran. Most authoritative |
| `requested` | openai-http: discovered from `/v1/models`, or the lane's declared `fallbackModel`; the server did not echo one |
| `banner` | The CLI's own startup banner named it. File-output lanes only (`codex` today) |
| `transcript` | The lane handler's own on-disk session log named it (`agy`'s `transcript_full.jsonl`) |
| `unknown` | Nothing recoverable |

A `models:` value reads `unknown` if and only if its `model_sources:` entry is `unknown`.

When GSD applies a reasoning effort to a lane, the recorded value carries it as a
`(reasoning=<level>)` suffix (for example `gpt-5.6-sol (reasoning=high)`) — the level is GSD's
own resolved effort, not the CLI's default.

**Ownership.** These keys are owned by their reviewer-lane capabilities rather than the central
config schema — `review.models.ollama` belongs to the `ollama` capability, `review.ollama_host`
to the same, and so on. Key names and existing `.planning/config.json` files are unchanged; only
which schema validates them moved.

One consequence follows: `config-set` accepts a `review.models.<key>` only when a loaded capability declares that exact key. Previously any slug matching `[a-zA-Z0-9_-]+` was accepted, so a typo or a key left over from a removed reviewer validated silently and was never read; such a key is now rejected. The shipped model keys are `claude`, `codex`, `opencode`, `cursor`, `kimi-code`, `agy` (the Antigravity lane — its key suffix is the CLI's own name, not the lane slug), `ollama`, `lm_studio` and `llama_cpp`; an installed capability can declare its own. `qwen` and `coderabbit` declare none, so `review.models.qwen` is rejected.

The same applies to `review.max_prompt_tokens_per_reviewer.<slug>` and
`review.context_window_tokens.<slug>`. `review.max_prompt_tokens`
(the global default), `review.default_reviewers` and `review.reviewer_instances` describe policy
across lanes rather than one lane's behavior, so they remain central and are unaffected.

### Reviewer lane timeouts (`review.timeouts.*`, #3274)

Eight of the eleven declared reviewer lanes accept an outer wall-clock timeout override, federated
per-lane exactly like `review.max_prompt_tokens_per_reviewer.<slug>` above — the key is owned by
that lane's own capability manifest, not a central schema. Keys are seconds:
`review.timeouts.claude`, `review.timeouts.codex`, `review.timeouts.opencode`,
`review.timeouts.antigravity`, `review.timeouts.kimi-code`, `review.timeouts.ollama`,
`review.timeouts.lm_studio`, `review.timeouts.llama_cpp`. Unset (or `0`/negative/non-numeric)
falls back to that lane's built-in floor. For the `antigravity` lane specifically, this value also
derives its native `agy --print-timeout` flag (roughly 60 seconds under the configured outer
value), so raising `review.timeouts.antigravity` raises both bounds together — this is how to fix
a reviewer lane being killed mid-run on a large plan set: `gsd config-set review.timeouts.antigravity 900`.
Two lanes — `qwen` and `coderabbit` — take neither a model flag nor a host and do not federate a
timeout key either, matching the same narrow key-ownership invariant their `review.models.*`/host
keys already follow (`coderabbit` owns only its prompt-budget key; `qwen` owns its prompt-budget and context-window keys). `cursor` gained a model flag
(`review.models.cursor`, #3653) but still owns no federated timeout key of its own.

### Reviewer lane reasoning effort (`review.effort.*`, #4255)

The three lanes that can carry a reasoning level on their command line — `codex`, `claude`,
`opencode` — federate a `review.effort.<slug>` key, owned by that lane's capability manifest like
its model and timeout keys. Accepted values are the usual effort levels (`minimal`, `low`,
`medium`, `high`, `xhigh`, `max`) plus `inherit`.

**Resolution order for a lane's effort, highest first:**

| # | Source | Result |
|---|---|---|
| 1 | `review.effort.<slug>` | the level you set, rendered in the host's own effort syntax and clamped to what that host supports |
| 2 | the lane's declared review default | `high` on all three lanes today |
| 3 | nothing declared | **no effort argument is emitted** — the reviewer CLI's own configuration decides |

Row 1 is the level you asked for, not always the level that runs: each host clamps to its own
supported set. Verified against the shipped catalog, `minimal` reaches Codex and Claude as `low`
while OpenCode takes it as-is; every other level passes through on all three. `REVIEWS.md` records
the level that actually ran, not the one requested.

`inherit` selects row 3 explicitly: use it when you want your own `~/.codex/config.toml` (or the
equivalent for another CLI) to be the authority, because the argument GSD renders is a
command-line config override and beats that file for the invocation. A value that is not a
recognized level falls back to row 2 rather than being forwarded, since an argument the CLI
rejects kills the lane outright.

The lanes with no effort channel (`cursor`, `antigravity`, `qwen`, `coderabbit`,
`kimi-code`, `ollama`, `lm_studio`, `llama_cpp`) federate no key and emit no argument, matching the
same narrow key-ownership invariant their model and timeout keys already follow.

### Reviewer defaults for `/gsd-review`

Use `review.default_reviewers` to scope the no-flag `/gsd-review` run to a subset of detected reviewers.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `review.default_reviewers` | string[] \| null | `null` (all detected reviewers) | Optional default subset for no-flag `/gsd-review`, e.g. `["codex","claude"]`. Entries may be built-in reviewer slugs or configured `review.reviewer_instances` names. Precedence is: explicit reviewer flags > `--all` > `review.default_reviewers` > all detected. Unknown slugs are ignored with a warning when no instances are configured; with `review.reviewer_instances` present, unknown entries are hard errors to catch typoed instance names. Known-but-undetected slugs are ignored with an info note; empty arrays are rejected by `config-set`. This leniency is specific to the configured default: a reviewer named by an explicit CLI flag that cannot run is an error, not an info note. |

Example:

```json
{
  "review": {
    "default_reviewers": ["codex", "claude"]
  }
}
```

### Parallel reviewer lanes for `/gsd-review` (#3034)

By default `/gsd-review` invokes reviewer lanes one at a time, because concurrent invocation can trip provider rate limits. If your providers can take concurrent requests, opt in:

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `review.parallel_lanes` | boolean | `false` | When `true`, dispatch independent selected reviewer lanes concurrently within a single `/gsd-review` pass. All lanes are joined before `REVIEWS.md` and consensus are rendered. |

**Before you enable it.** Every selected lane dispatches at once — there is no concurrency bound.
Selecting eleven lanes issues eleven concurrent requests. Two reviewer instances backed by the same
adapter (see below) also dispatch concurrently against that one provider, which is the most likely
way to hit a limit. If a lane does get rate-limited it fails the way any other failing lane does:
a diagnostic stub with captured stderr, never a silently dropped review.

The steps, how to tell the outcomes apart and what the key does not speed up are in [How to enable parallel reviewer lanes](how-to/enable-parallel-reviewer-lanes.md).

### Reviewer instances for `/gsd-review` (#1517)

Use `review.reviewer_instances` to run one model-capable adapter as several independent
reviewer identities — e.g. two OpenCode-backed reviews with different models in a single
`/gsd-review` pass. Each entry maps an instance name to `{ cli, model?, agent? }`.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `review.reviewer_instances.<name>.cli` | string | (required) | A known reviewer adapter the instance reuses (e.g. `opencode`). Must be a built-in slug; never an arbitrary shell command. |
| `review.reviewer_instances.<name>.model` | string | (adapter default) | Opaque `provider/model` id passed through verbatim to the adapter's `--model`. GSD does not parse it. |
| `review.reviewer_instances.<name>.agent` | string | (none) | Opaque agent name; honoured only by adapters with a native agent concept (OpenCode `--agent` in v1). |

Instance names must match `^[a-z0-9][a-z0-9-]*$` and must not equal a built-in reviewer slug.
Instances participate ONLY through `review.default_reviewers` (there are no per-instance CLI
flags). Instance references are expanded before built-in slugs; an instance is available iff
its `cli` is detected. An entry that is neither a defined instance nor a built-in slug is a
hard error (a typo'd instance name must be loud). When two or more selected instances share
the same `cli`, `REVIEWS.md` prints a one-line shared-adapter caveat so review consensus is
not silently overstated. See [ADR-1517](adr/1517-reviewer-instances-config-surface.md).

Example:

```json
{
  "review": {
    "reviewer_instances": {
      "opencode-deepseek": { "cli": "opencode", "model": "deepseek/deepseek-v4-pro", "agent": "review" },
      "opencode-mimo": { "cli": "opencode", "model": "xiaomi/mimo-v2.5-pro" }
    },
    "default_reviewers": ["opencode-deepseek", "opencode-mimo", "codex"]
  }
}
```

Set each field via `config-set`:

```bash
gsd config-set review.reviewer_instances.opencode-deepseek.cli opencode
gsd config-set review.reviewer_instances.opencode-deepseek.model deepseek/deepseek-v4-pro
gsd config-set review.reviewer_instances.opencode-deepseek.agent review
gsd config-set review.default_reviewers '["opencode-deepseek","opencode-mimo","codex"]'
```

### Agent-skill injection (dynamic)

`agent_skills.<agent-type>` extends the `agent_skills` map documented below. Slug is validated against `[a-zA-Z0-9_-]+` — no path separators, no whitespace, no shell metacharacters. Configured interactively via `/gsd-config --integrations`.

---

## Workflow Toggles

All workflow toggles follow the **absent = enabled** pattern. If a key is missing from config, it defaults to `true`.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `workflow.research` | boolean | `true` | Domain investigation before planning each phase |
| `workflow.plan_check` | boolean | `true` | Plan verification loop (up to 3 iterations) |
| `workflow.verifier` | boolean | `true` | Post-execution verification against phase goals |
| `workflow.auto_advance` | boolean | `false` | Auto-chain discuss → plan → execute without stopping |
| `workflow.nyquist_validation` | boolean | `true` | Test coverage mapping during plan-phase research |
| `workflow.ui_phase` | boolean | `true` | Generate UI design contracts for frontend phases |
| `workflow.ui_safety_gate` | boolean | `true` | Prompt to run /gsd-ui-phase for frontend phases during plan-phase |
| `workflow.assumption_delta` | boolean | `true` | Advisory architecture checkpoint during planning. When a phase makes something **plural, optional, or chosen** that used to be **singular, required, or derived** (e.g. a second auth method, a required field becoming optional, a constant becoming a parameter), the planner is prompted to re-ask whether the primary key / identity model still names the right thing (promote the new general representation vs. add it alongside). Non-blocking; fires only on a detected signal. Bare "or" is intentionally excluded (prose false-positives). Inspect a phase with `gsd_run query assumption-delta scan <phase>`. Added in #1561. A phase section that cannot be resolved returns `{"skipped":true,"reason":"phase_unresolved"}` rather than a fabricated `detected:false` (#3909) |
| `workflow.advisor_prefilter` | boolean | `false` | **Default-off.** Enable the advisor pre-filter (#4795): at `verify:post` and `ship:pre` the orchestrator consults the Claude Code session advisor once to ask whether the output is final and consistent before the next review gate. Advisory only, silent no-op when no advisor tool is present. A string `"false"`, `"0"`, `"no"` or `"off"` counts as off. Each consult sends the full transcript to the advisor model. See [how to enable the advisor pre-filter](how-to/enable-the-advisor-prefilter.md) |
| `workflow.ui_review` | boolean | `true` | Run visual quality audit (`/gsd-ui-review`) after phase execution in autonomous mode. When `false`, the UI audit step is skipped. |
| `workflow.live_dom_uat` | boolean | `false` | **Default-off.** Enable live-DOM verification (#2856). When `true`, a `gsd-dom-verifier` step runs after each execution wave and writes `{phase}-DOM-VERIFY.md`, and the orchestrator's automated UI verification will additionally consider `mcp__chrome-devtools__*` / `mcp__claude-in-chrome__*` when present. Browser reach is confined to `gsd-dom-verifier` — `gsd-executor`'s tool surface is unchanged in every configuration. Presence of a browser MCP server is **not** sufficient on its own: a server configured for unrelated work is never driven unless this key is on. The pre-existing `mcp__playwright__*` path is unaffected by this key. Note `chrome-devtools-mcp` holds an exclusive browser-profile lock, so concurrent waves need `--isolated` on **your** MCP server registration — GSD cannot pass it. See [Enable live-DOM verification](how-to/enable-live-dom-verification.md). |
| `workflow.deep_verify` | boolean | `false` | **Default-off.** Enable agent-driven deep verification (#3858). When `true`, a `gsd-behavior-verifier` step runs at `verify:pre` on UI phases (phases with a `{phase}-UI-SPEC.md`): it enumerates interaction-level behaviors from the plan's `must_haves` / acceptance criteria, the SUMMARY "Files Changed" list and the files it names, executes each one it can through a browser MCP server, writes the full run to `{phase}-DEEP-VERIFY.md`, and hands verify-work only judgment items, failed behaviors and anything it could not run in `DEEP-VERIFY-CHECKPOINTS.md`. `mcp__playwright__*` is driven whenever it responds; the Chrome-family servers only while `workflow.live_dom_uat` is also `true` (an instruction the agent follows, not a runtime-enforced permission). With no browser MCP the step prints the enumerated list and routes every item to the human. See [Enable deep verification](how-to/enable-deep-verification.md). |
| `workflow.deep_verify_all_phases` | boolean | `false` | **Default-off.** Widen deep verification from UI phases to every phase (#3858). Has no effect unless `workflow.deep_verify` is also `true`; on its own it activates nothing. |
| `workflow.ui_interaction_capture` | boolean | `false` | **Default-off.** Let `gsd-ui-auditor` add post-interaction captures — hover, focus ring, open menus, filled forms — to its static screenshots (#4223). The driver is the `chrome-devtools` CLI from the `chrome-devtools-mcp` package, run from `Bash`, so no MCP server is configured and the agent's tool surface is unchanged. Requires an installed Chrome (`CHROME_BIN` overrides discovery; Chromium-only — Firefox/WebKit stay on Playwright). When `false`, or when no Chrome resolves, the Playwright-only static capture runs exactly as before. Read by `/gsd-ui-review` and handed to the auditor. See [Enable UI interaction capture](how-to/enable-ui-interaction-capture.md). |
| `workflow.node_repair` | boolean | `true` | Autonomous task repair on verification failure |
| `workflow.node_repair_budget` | number | `2` | Max repair attempts per failed task |
| `workflow.smart_zone_tokens` | number | `100000` | Smart-zone token budget for phase-effort estimation (#2630, [ADR-2629](adr/2629-phase-effort-estimation-calibration.md)). A phase whose estimate exceeds this is flagged with a split recommendation — **advisory only, never a block**. This is a *policy default, not a benchmark constant*: LLM output quality degrades before the advertised context window is full, but the effective ceiling is model-, task-, and distractor-dependent, so no universal number exists. Lower it for models that degrade early; the estimate-vs-actual calibration loop corrects the figure per project over time. Must be a positive integer. |
| `workflow.research_before_questions` | boolean | `false` | Run research before discussion questions instead of after |
| `workflow.discuss_mode` | string | `'discuss'` | Controls how `/gsd-discuss-phase` gathers context. `'discuss'` (default) asks questions one-by-one. `'assumptions'` reads the codebase first, generates structured assumptions with confidence levels, and only asks you to correct what's wrong. Added in v1.28 |
| `workflow.max_discuss_passes` | number | `3` | Maximum number of question rounds in discuss-phase before the workflow stops asking. Useful in headless/auto mode to prevent infinite discussion loops. |
| `workflow.skip_discuss` | boolean | `false` | When `true`, `/gsd-autonomous` bypasses the discuss-phase entirely, writing minimal CONTEXT.md from the ROADMAP phase goal. Useful for projects where developer preferences are fully captured in PROJECT.md/REQUIREMENTS.md. Added in v1.28 |
| `workflow.text_mode` | boolean | `false` | Replaces AskUserQuestion TUI menus with plain-text numbered lists. Required for Claude Code remote sessions (`/rc` mode) where TUI menus don't render. Can also be set per-session with `--text` flag on discuss-phase. Added in v1.28 |
| `workflow.use_worktrees` | boolean | `true` | When `false`, disables git worktree isolation for parallel execution. Users who prefer sequential execution or whose environment does not support worktrees can disable this. Added in v1.31. **Branch-divergence note:** when your branch has diverged from `origin/HEAD`, GSD auto-degrades to sequential and prints a warning. See [`worktree.baseRef`](#worktree-settings) to restore parallel execution on a diverged branch. **Per-runtime note:** whether this key can be honored depends on the runtime's declared `dispatch.isolation` capability, not on its name (#2584). Runtimes whose own harness isolates each executor (**Claude Code**, **Cursor**) run parallel worktrees natively; runtimes exposing a headless exec with an explicit working directory (**Codex**, **OpenCode**, **Kimi**, **Kimi Code**) get worktrees GSD itself creates and merges — where a dispatch site can only drive the harness model, those hosts degrade to sequential with a warning rather than aborting. Every other runtime declares no isolation primitive, and forcing `use_worktrees: true` there still fails closed before any executor dispatch. `/gsd-health` reports such a value as warning `W025` (#2486). **Default on a non-Claude install:** if a worktree-capable non-Claude host is not isolating as described above, check whether the install stamped this key's default to `false` and set an explicit `use_worktrees: true`. See [Executor isolation per runtime](#executor-isolation-per-runtime). |
| `workflow.agent_hint_routing` | boolean | `true` | Per-plan specialist executor routing (#1689). When `true`, a plan whose `agent_hint:` frontmatter names a subagent that resolves on the active runtime is dispatched to that specialist instead of `gsd-executor`. Default `true` — a no-op for plans without `agent_hint:`, so existing dispatch is unchanged. Set `false` to disable. A routed specialist is recorded as the plan's executor and its dispatch is guarded for worktree isolation exactly like `gsd-executor`; its model is `model_overrides["<hint>"]` or else `gsd-executor`'s; GSD role names other than `gsd-executor` are refused. Asked as the **Executor** question by `/gsd-new-project` (after the AI Models questions, interactive and `--auto`; `config-new-project` writes the answer, else the saved `~/.gsd/defaults.json` value, else `true`) and `/gsd-settings` (Execution section). See [How to choose which executors run your plans](how-to/choose-the-executor-policy.md), [PLAN.md `agent_hint`](reference/plan-md.md#per-plan-executor-routing) and [How to route a plan to a specialist executor](how-to/route-a-plan-to-a-specialist-executor.md). |
| `workflow.cross_runtime_execution` | boolean | `false` | Opt-in gate for dispatching a plan that declares `executor_runtime:` to a foreign runtime's CLI ([ADR-3711](adr/3711-cross-runtime-plan-execution.md), #3711). Off by default because it spends a second vendor's subscription and runs outside the host's hook layer. Read by `dispatch-isolation` (see [Run a plan on another runtime](how-to/run-a-plan-on-another-runtime.md)); only the boolean `true` enables it. Plan validation (`verify plan-structure`) does not depend on it. |
| `execute.models.<runtime>` | string | (target default) | Model id passed to a foreign executor of `<runtime>` (a segment of letters, digits, `_` and `-`). Resolved from the target runtime's own entry, never from the host's model configuration. Read by `dispatch-isolation` for a plan that declares `executor_runtime`; passed only when the target descriptor declares a model flag. |
| `workflow.compact_content` | boolean | `false` | Compact content mode (#4139, [ADR-4139](adr/4139-compact-content-seam.md)). Per-project boolean selecting the terser form of GSD's own shipped prompt content (workflows, templates, agent-skill payloads). Mechanisms, the six branching workflows, the measured benchmarks and discovery are in [Compact content mode](reference/compact-content-mode.md); the stream rules are in [`compact-content-gate.md`](../gsd-core/references/compact-content-gate.md). |
| `workflow.worktree_skip_hooks` | boolean | `false` | When `true`, executor agents in worktree mode pass `--no-verify` (skipping pre-commit hooks) and post-wave hook validation runs against the merged result instead. Opt-in escape hatch for projects whose hooks cannot run in agent worktrees. Default `false` runs hooks on every commit (#2924). |
| `workflow.code_review` | boolean | `true` | Enable `/gsd-code-review` and `/gsd-code-review --fix` commands. When `false`, the commands exit with a configuration gate message. Added in v1.34 |
| `workflow.code_review_point` | string | `execute:post` | Loop point at which the code-review capability's step registers: `execute:post` reviews once, after every wave in a phase has landed (default — unchanged behavior); `execute:wave:post` reviews once per completed wave instead, scoped to what changed since the phase's prior review (the whole phase's diff on the first wave, each subsequent wave's own diff thereafter). Manual `/gsd-code-review <phase>` invocation is unaffected by this key — it is gated by `workflow.code_review` alone and runs regardless of which point is configured. `/gsd-autonomous` and `/gsd-quick` have no wave granularity of their own, so setting this to `execute:wave:post` means code review does not run automatically inside those two flows (consistent with how every other `execute:wave:post`-only capability already behaves for them). Added in #3661 |
| `workflow.code_review_depth` | string | `standard` | Default review depth for `/gsd-code-review`: `quick` (pattern-matching only), `standard` (per-file analysis), or `deep` (cross-file with import graphs). Can be overridden per-run with `--depth=`. Added in v1.34 |
| `workflow.code_review_depth_overrides` | array | `[]` | Ordered list of `{ paths: string[], depth }` rules that escalate `/gsd-code-review` depth for specific directories, e.g. `[{ "paths": ["src/auth"], "depth": "deep" }]`. Each rule's `paths` are matched against the review's changed-file set by whole-segment directory-path prefix (`src/auth` matches `src/auth/token.ts`, never `src/authfoo/x.ts` or `docs/src/auth/x.ts`); matching is case-sensitive, following git. Glob syntax (`*`, `?`) is a configuration error, not sugar for a prefix. One matched file escalates the entire review — depth is not applied per file. Resolution order: `--depth=` flag → strongest matching rule → `workflow.code_review_depth` → `standard`; a matching rule wins even when its tier is weaker than the global default. A malformed rule (bad `depth`, glob syntax, absolute path, `..` segment, empty path, non-array `overrides`, non-object rule, malformed `paths`) is a configuration error and the review halts rather than falling back silently. The resolved depth and the matching rule are printed in the review output. Added in #2554 |
| `workflow.plan_bounce` | boolean | `false` | Run external validation script against generated plans. When enabled, the plan-phase orchestrator pipes each PLAN.md through the script specified by `plan_bounce_script` and blocks on non-zero exit. Added in v1.36 |
| `workflow.plan_bounce_script` | string | (none) | Path to the external script invoked for plan bounce validation. Receives the PLAN.md path as its first argument. Required when `plan_bounce` is `true`. Added in v1.36 |
| `workflow.plan_bounce_passes` | number | `2` | Number of sequential bounce passes to run. Each pass feeds the previous pass's output back into the validator. Higher values increase rigor at the cost of latency. Added in v1.36 |
| `workflow.post_planning_gaps` | boolean | `true` | Unified post-planning gap report (#2493). After all plans are generated and committed, scans REQUIREMENTS.md and CONTEXT.md `<decisions>` against every PLAN.md in the phase directory, then prints one `Source \| Item \| Status` table. Word-boundary matching (REQ-1 vs REQ-10) and natural sort (REQ-02 before REQ-10). Non-blocking — informational report only. Set to `false` to skip Step 13e of plan-phase. |
| `workflow.plan_review_convergence` | boolean | `false` | Enable the `/gsd-plan-review-convergence` command. Disabled by default — the command exits with an enable instruction when this key is `false`. The command automates the manual plan→review→replan loop: it spawns configured reviewers (Codex, Claude, Antigravity, OpenCode, Ollama, LM Studio, llama.cpp), counts unresolved HIGH concerns and actionable MEDIUM/LOW findings via the CYCLE_SUMMARY contract, replans with `--reviews` feedback, and repeats until converged or max cycles reached. Enable with `gsd config-set workflow.plan_review_convergence true`. A `/gsd-autonomous --converge` dispatch overrides this gate for its own run (#4600); standalone invocation stays gated. Added in v1.39 |
| `workflow.plan_chunked` | boolean | `false` | Enable chunked planning mode. When `true` (or when `--chunked` flag is passed to `/gsd-plan-phase`), the orchestrator splits the single long-lived planner Task into a short outline Task followed by N short per-plan Tasks (~3-5 min each). Each plan is committed individually for crash resilience. If a Task hangs and the terminal is force-killed, rerunning with `--chunked` resumes from the last completed plan. Particularly useful on Windows where long-lived Tasks may hang on stdio. See [`planning.chunked_parallel`](#planning-settings) to dispatch the per-plan Tasks concurrently instead of one at a time. Added in v1.38 |
| `workflow.code_review_command` | string | (none) | Shell command for external code review integration in `/gsd-ship`. Receives changed file paths via stdin. Non-zero exit blocks the ship workflow. Added in v1.36 |
| `workflow.tdd_mode` | boolean | `false` | Enable TDD pipeline as a first-class execution mode. When `true`, the planner aggressively applies `type: tdd` to eligible tasks (business logic, APIs, validations, algorithms) and the executor enforces RED/GREEN/REFACTOR gate sequence. An end-of-phase collaborative review checkpoint verifies gate compliance. Added in v1.36 |
| `workflow.specless_probe_fallback` | boolean | `true` | Gate the SPEC-less probe fallback in `plan-phase`. When `true`, a phase whose SPEC lacks a `## Edge Coverage` or `## Prohibitions` section (absent or empty) runs the probe protocol for that section (the deterministic edge probe for edges, an in-planner recall pass for prohibitions) and authors the resulting predicates into PLAN.md `must_haves`; a section the SPEC supplies is never re-run or overwritten. When `false`, the fallback is skipped and `plan-phase` prints a "probe fallback disabled" marker, never a silent skip. See [ADR-1820](adr/1820-spec-optional-predicate-rail.md) |
| `workflow.mvp_mode` | boolean | `false` | Persist the MVP-mode flag in config so every phase defaults to MVP framing without requiring `--mvp` on the CLI. Resolved via the precedence chain: `--mvp` CLI flag → ROADMAP.md `**Mode:** mvp` field → this config value → `false`. When `true`, the planner, executor, verifier, and discovery surfaces treat the phase as an MVP vertical slice (UI → API → DB) of one user-visible capability instead of a horizontal layer. |
| `workflow.human_verify_mode` | string | `'end-of-phase'` | Controls human verification checkpoints. `'end-of-phase'` (default since #3309) suppresses `checkpoint:human-verify` tasks and embeds checks into `<verify><human-check>` blocks for end-of-phase review. `'mid-flight'` restores blocking checkpoint tasks. `checkpoint:decision` and `checkpoint:human-action` are unaffected. See [Checkpoints Reference](../gsd-core/references/checkpoints.md#checkpoint_types). |
| `workflow.context_guard_mode` | string | `'warn'` | Context exhaustion guard for `execute-phase`. Before each wave, the orchestrator self-assesses context pressure using the degradation signals defined in `context-budget.md`. `'warn'` (default) emits a warning and recommends `/gsd-pause-work` when POOR tier (70%+) is detected. `'auto'` automatically invokes `/gsd-pause-work` before the next wave. `'off'` disables the guard. Set via: `gsd config-set workflow.context_guard_mode auto`. Added in #1452. |
| `workflow.cross_ai_execution` | boolean | `false` | Delegate phase execution to an external AI CLI instead of spawning local executor agents. Useful for leveraging a different model's strengths for specific phases. Added in v1.36 |
| `workflow.cross_ai_command` | string | (none) | Shell command template for cross-AI execution. Receives the phase prompt via stdin. Must produce SUMMARY.md-compatible output. Required when `cross_ai_execution` is `true`. Added in v1.36 |
| `workflow.cross_ai_timeout` | number | `300` | Timeout in seconds for cross-AI execution commands. Prevents runaway external processes. Added in v1.36 |
| `workflow.test_gate_timeout` | number | `600` | Wall-clock timeout (seconds) for a verification test gate; a watch-mode runner (vitest/jest) that never exits is aborted after this budget instead of hanging the orchestrator (#1857) |
| `workflow.post_merge_gate` | enum | `always` | When `/gsd-execute-phase` runs the post-merge build and test gate (#5822): `always` or `on_merge`. `always` runs it after every wave. `on_merge` skips it, together with the dependency install that runs before its build (#6511), when `workflow.use_worktrees` reads `false` (serial mode, where a wave merges no worktree branch) and `HEAD^2` does not resolve, and prints a line naming the reason. The check reads `workflow.use_worktrees` the way `/gsd-execute-phase` does, so on a runtime installed without worktree isolation an absent key reads `false`. It does not read `ISOLATION`, the isolation mode `/gsd-execute-phase` resolves for a run: with `workflow.use_worktrees` on, `on_merge` runs the gate as `always` does, including a run whose isolation falls back to `none`. Both keys are read when the gate runs, so change `workflow.use_worktrees` between phases, not during one |
| `workflow.ai_integration_phase` | boolean | `true` | Enable the `/gsd-ai-integration-phase` command. When `false`, the command exits with a configuration gate message |
| `workflow.api_coverage_gate` | boolean | `true` | Require an explicit API-coverage decision before a phase that integrates an external API/SDK/service can seal. At `plan:pre` the planner is prompted to produce a `COVERAGE.md` matrix (full coverage by default, every opt-out reasoned); at `verify:pre` a blocking gate fails the seal unless the matrix is complete. Independent of `ai_integration_phase` (#1562). A phase whose scope cannot be established at all (no plan body and no roadmap section) is held rather than passed, reporting `scope_unavailable` — see [Resolve a skipped capability probe](how-to/resolve-a-skipped-capability-probe.md) (#3909) |
| `workflow.auto_prune_state` | boolean | `false` | When `true`, automatically prune stale entries from STATE.md at phase boundaries instead of prompting |
| `workflow.pattern_mapper` | boolean | `true` | Run the `gsd-pattern-mapper` agent between research and planning to map new files to existing codebase analogs |
| `workflow.subagent_timeout` | number | `300000` | Timeout in milliseconds for parallel subagent tasks (e.g. codebase mapping). Increase for large codebases or slower models. Default: 300000 (5 minutes) |
| `executor.stall_detect_interval_minutes` | number | `5` | Minutes between executor stall checks while an executor agent is active. The execute-phase orchestrator uses this cadence to inspect recent commits and avoid waiting forever on a silent agent. |
| `executor.stall_threshold_minutes` | number | `10` | Minutes without executor completion or expected-branch commit activity before execute-phase offers recovery choices for a possible stalled executor. |
| `planner.stall_detection_enabled` | boolean | `true` | Controls bounded stall detection for the standard planner, chunked outline/per-plan planners, plan-checker, and revision planner. Set it with `gsd config-set planner.stall_detection_enabled false` to skip watchdog polling and await each agent through the runtime-native completion mechanism instead. **Warning:** `false` gives up bounded recovery if the runtime loses the completion handoff; you may need to interrupt and use the existing filesystem fallback. Planner execution and result handling are never skipped. |
| `planner.stall_detect_interval_minutes` | number | `5` | Minutes between planner/plan-checker stall checks while a planner or plan-checker agent is active. The plan-phase orchestrator uses this cadence to inspect on-disk `*-PLAN.md` activity and avoid waiting forever on a silent agent (#2650). Set it with `/gsd-config --advanced` (Planning Tuning) or `gsd config-set`; whole minutes, minimum `1`. |
| `planner.stall_threshold_minutes` | number | `10` | Minutes without a completion marker or fresh on-disk plan activity before plan-phase automatically surfaces the accept-plans/retry/stop recovery choice for a possible stalled planner or plan-checker (#2650). Raise it if a slow model is flagged as stalled while still working. Set it with `/gsd-config --advanced` (Planning Tuning) or `gsd config-set`; whole minutes, minimum `1`. |
| `workflow.inline_plan_threshold` | number | `2` | Plans with this many tasks or fewer execute inline instead of spawning an executor subagent, which avoids the subagent spawn overhead for small plans. Set to `0` to always spawn a subagent. |
| `workflow.drift_threshold` | number | `3` | Minimum number of drift elements before the codebase-drift gate takes action: new structural elements (new directories, barrel exports, migrations, route modules) plus modified and deleted files inside directories the codebase map already describes. The gate runs at two points: `plan:pre` (before `/gsd-plan-phase` plans — **non-blocking, warn-only**, so plans are authored against a fresh STRUCTURE.md) and `execute:wave:post` (after `/gsd-execute-phase` — honors `workflow.drift_action`). See [#2003](https://github.com/open-gsd/gsd-core/issues/2003). Added in v1.39 |
| `workflow.drift_action` | string | `warn` | What to do when `workflow.drift_threshold` is exceeded **at `execute:wave:post`** (after `/gsd-execute-phase`). `warn` prints a message suggesting `/gsd-map-codebase --paths …`; `auto-remap` spawns `gsd-codebase-mapper` scoped to the affected paths. The `plan:pre` pre-check is always warn-only regardless of this setting — it never auto-spawns the mapper at plan entry. Added in v1.39 |
| `workflow.plan_drift_precheck` | boolean | `true` | Enable the non-blocking codebase-drift pre-check at `plan:pre`, before `/gsd-plan-phase` spawns the planner. Surfaces a stale STRUCTURE.md (drift over `workflow.drift_threshold`) as a warn-only advisory pointing to `/gsd-map-codebase`; never blocks planning, never spawns the mapper. Separate from the `execute:wave:post` gates so autonomous/CI runs can silence the plan-time advisory while keeping execute-time drift detection on. Added in v1.6.0. See [#1592](https://github.com/open-gsd/gsd-core/issues/1592). |
| `workflow.context_drift_precheck` | boolean | `true` | Enable the non-blocking context-drift pre-check at `plan:pre`, before `/gsd-plan-phase` reuses an existing RESEARCH.md/PATTERNS.md/VALIDATION.md/SPEC.md. Compares each artifact's effective last-changed time (git commit time, falling back to mtime for uncommitted edits) against CONTEXT.md's own; an artifact that predates CONTEXT.md's newest decision was derived from a premise that has since changed. Warn-only by default (see `workflow.context_drift_action`); never blocks planning on its own. See [#3348](https://github.com/open-gsd/gsd-core/issues/3348). |
| `workflow.context_drift_action` | string | `warn` | What to do when the context-drift gate finds a stale upstream artifact. `warn` prints an advisory naming the stale artifacts and how to regenerate them; `block` halts `/gsd-plan-phase` until the artifacts are regenerated or the check is disabled. See [#3348](https://github.com/open-gsd/gsd-core/issues/3348). |
| `workflow.build_command` | string | (none) | Shell command to build the project in the post-merge build gate (Step A of step 5.6 in execute-phase). When unset, the gate auto-detects: Xcode (`.xcodeproj` present) → `xcodebuild build`, `Makefile` with `build:` target → `make build`, Justfile → `just build`, `Cargo.toml` → `cargo build`, `go.mod` → `go build ./...`, Python → `python -m py_compile`, `package.json` with `build` script → `npm run build`. Runs with a 5-minute timeout; failure increments `WAVE_FAILURE_COUNT`. Added in v1.39 |
| `workflow.test_command` | string | (none) | Shell command to run the project's test suite in the post-merge test gate (Step B of step 5.6 in execute-phase) and the regression gate. When unset, the gate auto-detects: Xcode (`.xcodeproj` present) → `xcodebuild test`, `Makefile` with `test:` target → `make test`, Justfile → `just test`, `package.json` → `npm test`, `Cargo.toml` → `cargo test`, `go.mod` → `go test ./...`, Python → `python -m pytest`. Runs with a 5-minute timeout; failure increments `WAVE_FAILURE_COUNT`. Added in v1.39 |

## Worktree Settings

> **File:** `.claude/settings.local.json` — not `.planning/config.json`. Unlike all other keys in this reference, `worktree.*` settings live in the Claude Code runtime settings file. Fresh installs and upgrades auto-set `worktree.baseRef: "head"` there (no-clobber) when `workflow.use_worktrees` is enabled. The key can also be set via `gsd_exec worktree set-baseref`.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `worktree.baseRef` | string | (unset) | Controls which ref the worktree-based parallel executor uses as the base when creating new phase/wave worktrees. When unset, the executor bases new worktrees on the repository default branch (`origin/HEAD`); if the current branch has diverged, execute-phase auto-degrades to sequential execution rather than halting (as of v1.4.0). Set to `"head"` to base new worktrees on the local `HEAD` instead — this restores wave-based parallel execution on diverged branches. **Where it applies (#3659/#4588):** honored on runtimes where GSD itself creates the worktrees (Codex, OpenCode, Kimi, Kimi Code) by construction, and on Claude Code by its harness — measured from the project-local, project-shared and user/global layers on macOS, Windows and Linux (#4588). Cursor also declares harness-created worktrees but has not been measured; there the check trusts the setting the same way and the exit-42 guard is the backstop. (#48 had found the harness did not read the setting; that was fixed upstream in claude-code#54940, and until #4588 the base check still assumed it, degrading every wave on an unmerged branch regardless of the setting.) With `"head"` set the pre-dispatch base check trusts it and does not compare, with two exceptions: a supplied `--observed-fork-base` is compared against HEAD instead, and on a harness-created run with no observation a Claude Code `WorktreeCreate` hook in one of those three settings files — or one that does not parse — withholds the trust and the check compares against `origin/HEAD` (#4588). The #4868 prior-worktree observation does not lift that: nothing on a worktree records which creator made it, so one the plain harness left at `HEAD` before the hook was configured would read as evidence for the hook — pass `--observed-fork-base` for a trusted verdict there (#4881). The spawn-time exit-42 guard in each executor remains the observation-based backstop on a host that does not honor the setting. See [Fix the worktree base-mismatch (exit 42) error](how-to/fix-worktree-base-mismatch.md). |

### Executor isolation per runtime

When `/gsd-execute-phase` runs a wave containing several independent plans, it can execute them concurrently — but only if the runtime can keep each executor isolated. Two executors sharing one checkout race on files, git state, hooks, and `.planning/`. Which runtimes can do this is a **declared capability** (`dispatch.isolation`), not a hardcoded list, so the scheduler behaves the same way for every host that declares the same value.

| Isolation | Runtimes | What happens |
|---|---|---|
| `harness-worktree` | `claude`, `cursor` | The runtime's own harness creates and binds a git worktree per executor. GSD passes the host's isolation flag and runs no git itself. |
| `orchestrator-worktree` | `codex`, `opencode`, `kimi`, `kimi-code` | The runtime has no harness-native isolation, but exposes a headless exec that accepts a working directory. **GSD** creates the worktree, spawns each executor into it, then validates and merges the result. All git operations are performed by GSD, never by the sandboxed executor. |
| `none` | every other runtime | No isolation primitive — plans in a wave run sequentially. Setting `workflow.use_worktrees: true` here fails closed before any executor is dispatched. |

You do not configure this directly: set `workflow.use_worktrees` and GSD negotiates the rest. `use_worktrees: false` forces sequential execution on **every** runtime, including the ones that support isolation. An unknown or undeclared isolation value always degrades to sequential — GSD never guesses its way into an unisolated parallel run.

To see what your current runtime negotiated:

```bash
gsd-tools query inspect-dispatch-isolation --json
```

(`inspect-dispatch-isolation` is the read-only form. The `dispatch-isolation` query is the executor-dispatch resolver: it records its decision to the isolation sentinel as a deliberate side effect, so it is not an inspection command.)

A dispatch step that degrades to sequential execution records `none` with `--force-isolation none`, and a plain `dispatch-isolation` query holds that decision for ten minutes (`held: true`, with `decidedAt`); `inspect-dispatch-isolation` is never held, so read it when a script needs the runtime's own capability. The hold's scope rules, `--renew-held`, parallel-orchestrator behavior and the guard's separate 24-hour window are in [ADR-4630](adr/4630-dispatch-identity-and-isolation-decision-seam.md).

## Code Quality Settings

The `code_quality.*` namespace gates optional structural-analysis tooling that augments `/gsd-code-review`. Settings are additive: each tool is independently opt-in and off by default.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `code_quality.fallow.enabled` | boolean | `false` | Enables fallow structural pre-pass for `/gsd-code-review`. When `false`, no fallow binary probe or JSON artifact is produced. |
| `code_quality.fallow.scope` | string | `phase` | Scope for fallow analysis: `phase` (current review file scope) or `repo` (entire repository). |
| `code_quality.fallow.profile` | string | `standard` | Strictness preset for the fallow pre-pass (`minimal`, `standard`, `strict`). Fallow has no native profile concept, so this maps to its `--max-crap` complexity threshold: `minimal`→50, `standard`→30, `strict`→15 (lower = stricter). |
| `code_quality.fallow.mcp` | boolean | `false` | **Reserved — not yet implemented.** When `true`, enables MCP-backed structural findings mode for runtimes that support MCP server routing. Setting this to `true` is currently a no-op and emits a runtime warning. |

## Ship Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `ship.pr_body_sections` | array of objects | (none) | Extra PR body sections for `/gsd-ship`, appended after the core sections. Each entry's fields are listed below. |

`ship.pr_body_sections` adds additional PR body sections for project-specific PRD/PR body content in `/gsd-ship` without editing `gsd-core/workflows/ship.md`.

For a user guide with onboarding examples and troubleshooting, see [Custom PR Body Sections](ship-pr-body-sections.md).

This list is append-only: configured entries are added after the core `Summary`, `Changes`, `Requirements Addressed`, `Verification`, and `Key Decisions` sections. They cannot replace, remove, or reorder required sections.

Onboarding choices and troubleshooting are in [Custom PR Body Sections](ship-pr-body-sections.md).

Each entry supports:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `heading` | string | required | Markdown section heading rendered as `## {heading}`. Must be a single line. |
| `enabled` | boolean | `true` | When `false`, onboarding can keep a candidate section in config without rendering it in generated PR bodies. |
| `source` | string | (none) | Optional fallback chain of planning artifact headings, such as `PLAN.md ## Risks \|\| VERIFICATION.md ## Manual Checks`. Allowed artifacts are `ROADMAP.md`, `PLAN.md`, `SUMMARY.md`, `VERIFICATION.md`, `STATE.md`, `REQUIREMENTS.md`, and `CONTEXT.md`. |
| `template` | string | (none) | Literal Markdown with closed tokens: `{phase_number}`, `{phase_name}`, `{phase_dir}`, `{base_branch}`, `{padded_phase}`. |
| `fallback` | string | (none) | Literal Markdown used when `source` yields no content and no `template` is provided. |

At least one of `source`, `template`, or `fallback` is required for each section. The default is `[]`, so existing projects keep their current `/gsd-ship` output until onboarding adds enabled entries.

A complete example is in [Custom PR Body Sections](ship-pr-body-sections.md).

### Common Setting Combinations

The following combinations of `mode`, `granularity`, `model_profile`, and workflow toggles are commonly used together. See [Configure model profiles](how-to/configure-model-profiles.md) for setup guidance.

| Scenario | mode | granularity | profile | research | plan_check | verifier |
|----------|------|-------------|---------|----------|------------|----------|
| Prototyping | `yolo` | `coarse` | `budget` | `false` | `false` | `false` |
| Normal development | `interactive` | `standard` | `balanced` | `true` | `true` | `true` |
| Production release | `interactive` | `fine` | `quality` | `true` | `true` | `true` |

---

## Planning Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `planning.commit_docs` | boolean | `true` | Whether `.planning/` files are committed to git |
| `planning.pr_strict` | boolean | `false` | Filter mode for [`/gsd-pr-branch`](COMMANDS.md#gsd-pr-branch). `false` — the generated PR branch keeps structural planning state (`STATE.md`, `ROADMAP.md`, `MILESTONES.md`, `PROJECT.md`, `REQUIREMENTS.md`, `milestones/**`) and drops the transient subdirectories. `true` — every `.planning/` path is dropped, structural files included, and a commit is carried over only when it touches at least one file outside `.planning/`. Applies to the root repository's PR branch only; `planning.sub_repos` companion branches are unaffected |
| `planning.search_gitignored` | boolean | `false` | Add `--no-ignore` to broad searches to include `.planning/` |
| `planning.sub_repos` | array of strings | `[]` | Paths of nested sub-repos relative to the project root. When set, GSD-aware tooling scopes phase-lookup, path-resolution, and commit operations per sub-repo instead of treating the outer repo as a monorepo. Each listed folder must be a git repository of its own, with its own `.git` folder or file (a child repository, a submodule or a linked worktree). GSD does not run git in a folder that is not |
| `planning.chunked_parallel` | boolean | `false` | Opt-in concurrent per-plan planners in chunked mode. See [Concurrent per-plan planners in chunked mode](#concurrent-per-plan-planners-in-chunked-mode-3777) below. |

### Concurrent per-plan planners in chunked mode (#3777)

`planning.chunked_parallel` (default `false`) dispatches the per-plan planners that share one outline Wave together under [`workflow.plan_chunked`](#workflow-toggles). It only has an effect when the runtime's negotiated `dispatch-capacity` is greater than `1`. Setup, trade-offs and how to turn it off are in [Enable concurrent per-plan planners](how-to/enable-concurrent-chunked-planning.md).

### Project-Root Resolution in Multi-Repo Workspaces

When `sub_repos` is set and a CLI is invoked from inside a listed child repo, both CLIs walk up (never above `$HOME`) to the parent workspace that owns `.planning/`, and an explicit `--project-dir` is idempotent. The ordered rules and the artifact-path checks are in [Project-root resolution](reference/project-root-resolution.md).

### Auto-Detection

If `.planning/` is in `.gitignore`, `commit_docs` is automatically `false` regardless of config.json. This prevents git errors.

#### Caveat: `.gitignore` does not affect files git already tracks

Adding `.planning/` to `.gitignore` does not untrack files already committed, so `/gsd-health` reports the contradiction as `W029`; GSD never untracks files for you. The fix and the force-add exception are in [Keep planning docs out of a shared repo](how-to/keep-planning-docs-private.md#3-untrack-what-git-is-already-tracking).

### Per-Phase Override (`phase_commit_docs`)

`commit_docs` is a single project-wide switch by default, but a tech lead may want to commit one
phase's artifacts (e.g. an architecture or ADR phase) while keeping execution phases local. Set a
dynamic key of the form `phase_commit_docs.<phase-id>` to override `commit_docs` for that phase only:

```bash
gsd-tools config-set phase_commit_docs.03 true
gsd-tools config-set phase_commit_docs.07 false
```

```json
{
  "commit_docs": false,
  "phase_commit_docs": {
    "03": true,
    "07": false
  }
}
```

The `<phase-id>` segment accepts the same phase-number shapes GSD uses elsewhere (`3`, `03`,
`12A`, `3.2` — a project-code prefix like `PROJ-03` is normalized to the bare phase number before
lookup), so `phase_commit_docs.3` and `phase_commit_docs.03` refer to the same entry.

**Resolution order** (highest wins) when `gsd-tools commit` / `query commit` resolves the phase from
the committed `--files` and `--files-removed` paths:

1. `phase_commit_docs.<phase-id>` for the phase being committed
2. explicit `commit_docs` / `planning.commit_docs` in config.json
3. `.gitignore` auto-detect (see [Auto-Detection](#auto-detection) above)
4. the manifest default (`true`)

A per-phase value must be a real boolean — `"true"` (string), `1`, or `null` are never coerced and
fall through to the next tier. A value set for a different phase than the one being committed never
applies (no cross-phase leak). A commit that names no phase-scoped file (e.g. a project-wide
`ROADMAP.md`-only commit) has no phase to look up, so tier 1 is inapplicable and resolution starts
at tier 2 — unchanged from pre-#3587 behavior.

When tier 1 suppresses a commit, the skip envelope's `reason` is
`skipped_commit_docs_phase_false` — distinct from the project-wide `skipped_commit_docs_false` —
so a caller is never told "commit_docs is false" when the project setting is actually `true`.

A commit spanning multiple phases resolves the override against the first phase in the `--files`
and `--files-removed` paths (`--files` first), so scope both lists to one phase when using the
override.

See [Keep planning docs out of a shared repo](how-to/keep-planning-docs-private.md#per-phase-override)
for a worked example.

---

## Hook Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `hooks.context_warnings` | boolean | `true` | Show context window usage warnings via context monitor hook |
| `hooks.context_warning_threshold` | number | `35` | Percent of context window REMAINING at or below which the monitor emits CONTEXT WARNING. Must be greater than 0 and at most 100, and strictly greater than `hooks.context_critical_threshold` — `config-set` refuses 0, which no critical value can pair with. An out-of-domain value falls back **per key**; both keys revert to their defaults only when the RESOLVED pair violates `critical < warning`. Read from the root project config — a workstream-scoped `config-set` does not reach this hook. Inert on a runtime with no context-monitor hook installed, Codex among them (#2586); see [How to tune the context monitor's fire-points](how-to/tune-the-context-monitor.md) (#4285) |
| `hooks.context_critical_threshold` | number | `25` | Percent of context window REMAINING at or below which the monitor escalates to CONTEXT CRITICAL. Must be at least 0 and less than 100, and strictly less than `hooks.context_warning_threshold` — `config-set` refuses 100, which no warning value can pair with. Setting only one of the pair is checked against the other's default, so tune both when moving either past the other. Same root-config scope, and the same installed-monitor prerequisite, as the key above (#4285) |
| `hooks.workflow_guard` | boolean | `false` | Warn when file edits happen outside GSD workflow context (advises using `/gsd-quick` or `/gsd-fast`). When enabled, the hook's one hard block — `git add -f` on `agent-*`/`worktree-agent-*` branches — also fails closed on internal error (see `docs/explanation/security-model.md`, #3504) |
| `hooks.community` | boolean | `false` | Enable the opt-in community hooks: `gsd-session-state.sh` (injects the head of `STATE.md` at session start), `gsd-validate-commit.sh` (blocks a `git commit` whose message is not a Conventional Commit) and `gsd-phase-boundary.sh` (reminds the agent when a `.planning/` file is written outside the normal workflow). Each is a no-op unless this key is `true` in `.planning/config.json` |
| `hooks.commit_types` | array of strings | `[]` | Extra commit types accepted by `gsd-validate-commit.sh` (active when `hooks.community` is `true`), added to the ten built-in types `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, never replacing them. An entry must match `^[a-z][a-z0-9-]*$`; a non-string or non-conforming entry is dropped, and a value that is not an array is ignored |
| `hooks.secret_read_exempt` | array of strings | `[]` | Repo-relative paths of files the secret-read guard (`gsd-secret-read-guard.js`) lets agents read even though their names match a protected pattern — for example a committed placeholder template named `.env.production`. An exemption takes effect only while the file is committed in `HEAD` as a regular file and is a regular file (not a symlink) in the working tree; an untracked, staged-only or symlinked file stays blocked. Paths are exact: no globs, no absolute paths, no `..`; backslashes are read as `/` and a leading `./` is dropped. `config-set` refuses any other value. Read and Grep (`path`) resolve a relative path against the session directory; in Bash the file must be named by its absolute path, because a relative name can mean a different file after `cd` or inside `find -name`, and only when every command in the line is one of `cat`, `head`, `tail`, `grep`, `egrep`, `fgrep`, `rg`, `wc`, `diff`, `cmp`, `sort`, `uniq`, `cut`, `nl` or `od` (any other command, or a `$( )` / backtick body, withdraws the exemption for the whole line). A file inside a submodule cannot be exempted. A Grep `glob` is not widened. Read from the root project `.planning/config.json`. An unconfigured project blocks exactly as before. See [Let agents read a committed env template](how-to/let-agents-read-a-committed-env-template.md) (#4432) |
| `statusline.show_last_command` | boolean | `false` | Append `last: /<cmd>` suffix to the statusline showing the most recently invoked slash command. Opt-in; reads the active session transcript to extract the latest `<command-name>` tag (closes #2538) |
| `statusline.context_position` | string | `"end"` | Position of the context-window meter. `"end"` (default) renders at line tail; `"front"` renders immediately after the model name so the meter stays visible in narrow terminals. Closes #2937 |
| `statusline.show_context_tokens` | boolean | `false` | Append the absolute token count (e.g. `(156k)`) after the context meter's percentage. Sums input, cache-creation, cache-read, and output tokens from the hook payload — a broader basis than the meter's percentage (which excludes output tokens), so the two figures can diverge slightly. Opt-in; the meter is unchanged when the flag is absent |
| `statusline.state_format` | string | `"full"` | Format of the GSD-state segment. `"full"` (default) is the existing rendering with milestone name and progress bar. `"compact"` renders `<version> · P<phase>/<total> · <status>` (e.g. `v1.12 · P7/12 · executing`) — drops the milestone name and bar, and collapses narrative statuses to the canonical keyword set from `normalizeStateStatus()` (`paused` — the canonical stuck state — renders uppercase as `PAUSED`) |
| `statusline.show_git` | boolean | `false` | Append a git segment after the directory: current branch plus compact work-state markers (`+staged` `~unstaged` `?untracked` `↑ahead` `↓behind`, or `✓` when clean and in sync). One `git status --porcelain=v2` call per render; the segment is absent outside a git repo or when git is unavailable |
| `statusline.show_state_freshness` | boolean | `false` | Append `state ~N commits back` to the GSD-state segment when STATE.md carries a `state_head` stamp and the codebase has moved at least 20 commits past it (the same advisory threshold `/gsd-health`'s W024 uses). Exactly one `git rev-list` call per render, and only when enabled and a stamp is present; the marker is absent below the threshold, outside a git repo, when the project root does not own its `.git`, and in `planning.sub_repos` workspaces |

The prompt injection guard hook (`gsd-prompt-guard.js`) is always active and cannot be disabled — it's a security feature, not a workflow toggle.

### Private Planning Setup

When `planning.commit_docs` is `false` and `.planning/` is listed in `.gitignore`, GSD treats planning artifacts as local-only. `planning.search_gitignored: true` ensures broad searches still include the `.planning/` directory in this configuration. See [Keep planning docs out of a shared repo](how-to/keep-planning-docs-private.md) for the full setup, including untracking files git is already tracking.

#### Two ways to keep planning private, and what each costs

`planning.commit_docs: false` keeps `.planning/` out of git entirely, at the cost of parallel executor worktrees and planning history; `planning.pr_strict: true` keeps planning committed locally and filters it at the publication boundary, and is inert when `commit_docs` is `false`. The comparison and setup are in [Keep planning docs out of a shared repo](how-to/keep-planning-docs-private.md#if-you-need-parallel-executors-use-the-other-posture-instead) and [Publish PRs without planning artifacts](how-to/publish-prs-without-planning-artifacts.md).

### `commit_docs` Pre-Commit Guard (opt-in)

`planning.commit_docs: false` only stops GSD's own commit path from committing `.planning/`; a plain `git add -A` and `git commit` still can. `gsd_exec commit-docs-guard enable` writes a `.git/hooks/pre-commit` hook into the current repository that refuses a commit staging `.planning/` files while `commit_docs` resolves to `false` (honoring [`phase_commit_docs`](#per-phase-override-phase_commit_docs)). It is opt-in; no install path wires it.

```bash
gsd_exec commit-docs-guard enable   # write the hook
gsd_exec commit-docs-guard disable  # remove it
```

The three refusals (an existing hook you did not get from GSD, `core.hooksPath` set, not a git repository), the marker line and the linked-worktree case are in [Keep planning docs out of a shared repo](how-to/keep-planning-docs-private.md#pre-commit-guard-hook-optional).

---

## Autopause Settings (`autopause.*`)

Default-off capability for the unattended pause, `/clear` and resume cycle of a long run on Claude Code (#4846, ADR-7025). The capability is the configuration reader, the Stop hook (`hooks/gsd-pause-hook.js`, which reads `threshold_used_pct`, `request_interval_minutes`, `guard_command` and `clear_command`), the `SessionStart(clear)` resume hook (`hooks/gsd-resume-hook.js`, which reads `pending_ttl_minutes`, `claim_command` and `context_command`), the context-monitor signal, and the commands that arm a pause (`/gsd-autopause`, `/gsd-pause-work --request-now` and `--keep-session`). The how-to guide is [Pause and resume unattended](how-to/pause-and-resume-unattended.md); the file contract is [autopause-contract](reference/autopause-contract.md). Read from the project's `.planning/config.json` (nested `autopause: {}` or flat `"autopause.<key>"`, nested wins) and then `~/.gsd/defaults.json` (or `$GSD_HOME/.gsd/defaults.json`). A value that is present but unusable is reported and replaced by the default; it never stops a hook.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `autopause.enabled` | boolean | `false` | Master toggle. Anything other than a JSON boolean is refused and counts as `false`. |
| `autopause.threshold_used_pct` | number | `75` | Context used, as an integer from 1 to 100, at which a pause is requested. When unset it is 100 minus `hooks.context_critical_threshold` when that is an integer from 0 to 99. |
| `autopause.request_interval_minutes` | number | `30` | Integer from 1 to 1440: minutes before the same session is asked to pause again. |
| `autopause.pending_ttl_minutes` | number | `30` | Integer from 1 to 1440: minutes a pending resume record stays claimable. |
| `autopause.guard_command` | string | `""` | Command that can say "not now" with a non-zero exit. |
| `autopause.clear_command` | string | `""` | The project's way of typing `/clear` into its own session. GSD ships none. |
| `autopause.claim_command` | string | `""` | Command run after a handoff is claimed. |
| `autopause.context_command` | string | `""` | Command whose output (at most 4 KB) is appended to the injected resume context. |

The four `*_command` keys run a shell command on a session event, so they are honored only from `~/.gsd/defaults.json` and from the environment variables `GSD_AUTOPAUSE_GUARD_COMMAND`, `GSD_AUTOPAUSE_CLEAR_COMMAND`, `GSD_AUTOPAUSE_CLAIM_COMMAND` and `GSD_AUTOPAUSE_CONTEXT_COMMAND` (the environment wins). A value in a project's `.planning/config.json` is ignored, so a cloned repository cannot run a command on your session. A command is at most 4096 characters and contains no NUL byte; a blank value means unset.

### What the Stop hook does

The hooks, and the context monitor for its autopause wording, read these keys from the session's current directory when it is an autopause-enabled project, else from the directory the session started in when that one is (see the [autopause contract](reference/autopause-contract.md#state-directory)).

With `autopause.enabled` off the Stop hook prints nothing and writes nothing. With it on, a Stop does one of two things, never in a sub-agent and never on a hook-triggered continuation (`stop_hook_active`):

1. **Clear stage.** When the session's own role-keyed handoff pair (`HANDOFF.latest.<role>.json` and `.continue-here.latest.<role>.md`) was written after the Claude Code process started and is unchanged across two reads one second apart, the hook creates `.planning/autopause/pending.<host_pid>.json` exclusively and starts `clear_command` detached, once per pause. A `keep-session` request (`/gsd-pause-work --keep-session`) skips this stage and is consumed.
2. **Request stage.** When the statusline bridge reading is fresh and context used is at or above `threshold_used_pct` (or a `request-now` request exists), it answers `decision: block` with a reason asking the session to run `/gsd-pause-work` unattended, at most once per `request_interval_minutes`. A non-zero exit from `guard_command` skips the request.

The context monitor adds one signal while autopause is on: its WARNING tells the session to wrap up because the pause runs at the threshold, and its CRITICAL says context is nearly exhausted and the pause is requested at the next stop at or past the threshold, in place of the usual prompt to tell the user. Both messages are unchanged while autopause is off.

### What the resume hook does

After `/clear`, the resume hook acts only when the Stop hook left a fresh `.planning/autopause/pending.<host_pid>.json` for the same Claude Code process (same pid, start time within 5 seconds, record younger than `pending_ttl_minutes`, written by a different session than the one starting). Nothing else is read: a record for another process is left untouched. With `autopause.enabled` off the hook prints nothing and writes nothing.

When it acts, it claims the role's handoff slot (`HANDOFF.latest.<role>.json`) exactly as `/gsd-resume-work` does, runs `claim_command`, runs `state session-resume`, removes the `.continue-here.latest.<role>.md` file, commits the removal through `query commit` when both files are tracked and clean (the `commit_docs` setting decides whether that commit happens), runs `context_command`, and records `.planning/autopause/resumed.<host_pid>.json`. It then injects, as session context: a header naming the role and both session ids, the handoff markdown (the whole file up to 32 KB; above that, its first 8 KB and the file is left on disk), an excerpt of `STATE.md` (4 KB) and the `context_command` output (4 KB). Claude Code delivers at most 10,000 characters of injected context inline and saves a longer text to a file, so the handoff comes first. A failed step is reported as a line in that text and never blocks the session. When nothing is addressed to the process it prints one line naming any unclaimed handoffs, or nothing.

The commands receive the session facts as data in `GSD_RESUME_CLAUDE_PID`, `GSD_RESUME_OLD_SESSION_ID`, `GSD_RESUME_SESSION_ID`, `GSD_RESUME_SESSION_NAME`, `GSD_RESUME_ROLE_ID`, `GSD_RESUME_HANDOFF_JSON` (the claimed file name), `GSD_RESUME_CONTINUE_HERE` and `GSD_RESUME_CWD`; they are never interpolated into the command. Windows has no process-table reader, so the resume hook there only lists unclaimed handoffs.

---

## Agent Skills Injection

Inject custom skill files into GSD subagent prompts. Skills are read by agents at spawn time, giving them project-specific instructions beyond what CLAUDE.md provides.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `agent_skills` | object | `{}` | Map of agent types to arrays of skill entries |
| `agent_skills_security.trusted_global_roots` | array of strings | `[]` | Opt-in allowlist of additional trusted directories for `global:` skills. See [Trusted global skill roots](#trusted-global-skill-roots-agent_skills_securitytrusted_global_roots) |

### Configuration

Add an `agent_skills` section to `.planning/config.json` mapping agent types to arrays of skill entries:

```json
{
  "agent_skills": {
    "gsd-executor": [
      "skills/testing-standards",
      "global:shared-conventions",
      "global:coderabbit:code-review"
    ],
    "gsd-planner": ["skills/architecture-rules"],
    "gsd-verifier": ["skills/acceptance-criteria"]
  }
}
```

### Skill Entry Forms

Each element in the array is one of three forms:

| Form | Example | Resolution |
|------|---------|------------|
| Project-relative path | `"skills/my-skill"` | Resolves to `<project>/skills/my-skill/SKILL.md`, injected as an `@`-include |
| Global personal skill | `"global:<name>"` | Resolves to `~/.claude/skills/<name>/SKILL.md`, injected as an `@`-include |
| Plugin-provided skill (Claude only) | `"global:<plugin>:<skill>"` | A Claude Code plugin skill, loaded by name via the Skill tool at agent spawn time |

**Project-relative paths** must point to a directory containing a `SKILL.md` file. Paths are validated for safety (no traversal outside the project root).

**Global personal skills** (`global:<name>`) resolve against the runtime's global skills directory (e.g. `~/.claude/skills/`). Symlink-escape protection applies unless the target is listed in `agent_skills_security.trusted_global_roots`.

**Skill dirs named `gsd-*`.** GSD installs its own skills into that same directory as `gsd-<name>/`, and every install or update replaces the dirs GSD owns: a skill GSD ships, a third-party capability skill GSD staged, or a dir the previous install's `gsd-file-manifest.json` records. A `gsd-*` dir that matches none of those is yours. Install and update leave it in place in the skills directory the runtime reads, and print its path as preserved. Where an install clears the two legacy locations GSD has moved off, Codex's skills dir from before its skills moved to `$HOME/.agents/skills` and Windsurf's `.devin/skills`, it removes a skill GSD ships or a capability skill GSD staged and leaves any other `gsd-*` dir in place, printing its path as preserved (`gsd-dev-preferences` and symlinks there are kept without a message). The manifest does not count there, because its entries cannot tell the old location from the current one. Uninstall still removes `gsd-*` skill dirs whoever owns them. Prefer a name outside the `gsd-` prefix anyway, because a skill GSD later ships under the same name replaces yours on the next update.

**Plugin-provided skills** (`global:<plugin>:<skill>`) follow the namespaced form `seg(:seg)*`, where each segment is one or more alphanumeric characters, underscores, or hyphens joined by single colons (e.g. `global:coderabbit:code-review`). This form is **Claude-only**: on the Claude runtime GSD emits a Skill-tool load directive in the agent's `<agent_skills>` block so the agent loads the skill by name via the Skill tool, and Claude Code resolves the `plugin:skill` namespace. On all other runtimes the entry is skipped with a warning — the plugin/Skill-tool model is specific to Claude Code and has no equivalent elsewhere.

> **Why load by name rather than path?** Claude Code's plugin cache is versioned and ephemeral, so there is no stable filesystem path to `@`-include. Loading by namespaced name via the Skill tool lets Claude Code's own resolver locate the current version of the plugin skill at runtime.

The plugin must already be installed in the user's Claude Code environment (`/plugin install …`). GSD only references the skill by its namespaced name and does not read or validate the plugin cache itself.

### Supported Agent Types

Any GSD agent type can receive skills. The agent types that consume `agent_skills` are the GSD sub-agents the workflows dispatch. There are 22 consumer agents in total, including:

- `gsd-executor` — executes implementation plans
- `gsd-planner` — creates phase plans
- `gsd-plan-checker` — verifies plan quality
- `gsd-verifier` — post-execution verification
- `gsd-phase-researcher` — phase research
- `gsd-project-researcher` — new-project research
- `gsd-debugger` — diagnostic agents
- `gsd-codebase-mapper` — codebase analysis
- `gsd-code-reviewer` — code review
- `gsd-ui-researcher` — UI design contract creation
- `gsd-ui-checker` — UI spec verification
- `gsd-ui-auditor` — UI audit
- `gsd-roadmapper` — roadmap creation
- `gsd-research-synthesizer` — research synthesis
- and others (see `tests/agent-skills.test.cjs` `CONSUMER_AGENTS` list for the full 22)

The `Skill` tool is granted to consumer agents deliberately and is instruction-bounded — agents use it only to load the skills listed in the `<agent_skills>` block.

### How It Works
Skills reach consumer agents through two cooperating seams — orchestrator-side injection and agent-side self-load, with a dedup guard — described in [Agent skills dual injection](explanation/agent-skills-dual-injection.md) (ADR 1866). If no skills are configured, the block is omitted (zero overhead).

### CLI

Set skills via the CLI:

```bash
gsd-tools query config-set agent_skills.gsd-executor '["skills/my-skill"]'
```

See [How to attach a plugin-provided skill to a GSD agent](how-to/attach-a-plugin-skill-to-a-gsd-agent.md) for a step-by-step walkthrough of the `global:plugin:skill` form.

### Project skills discovery (no configuration)

Separately from `agent_skills`, skills in `.claude/skills/` or `.agents/skills/` are found without any setting. The 21 agents that read project skills, and their compact variants, all `@`-include one instruction, [`gsd-core/references/project-skills-discovery.md`](../gsd-core/references/project-skills-discovery.md), and add one line of their own saying how they apply the rules. The rule is stated once instead of in 36 copies.

The read is scoped (#4649), and the listing is produced by code (#6719):

1. For each of `.claude/skills/` and `.agents/skills/` that exists, the agent runs `gsd_run skill-manifest --skills-dir <dir>`. The [`skill-manifest`](CLI-TOOLS.md#skill-manifest) command lists each skill's `name`, `description` and `file_path` from its `SKILL.md` frontmatter, and does not emit the skill body, so the size of the listing does not depend on how long the skill bodies are (it grows with each `description` and any `TRIGGER when:` lines). A skill directory that is a symlink is listed too; a dangling link or a link to a file is skipped.
2. The agent reads the whole `SKILL.md` only when its `description` fits the task, or when the skill has no `description` (the command reports it as an empty string, which is also what a missing, unparseable or unterminated frontmatter block gives).
3. If the command cannot run or fails, the agent lists the subdirectories and reads only each `SKILL.md` frontmatter (`name`, `description`).
4. A skill it did not read in full stays available. The agent reads it if the task turns to that skill's topic.
5. Files a `SKILL.md` references (for example under `references/`, `scripts/`, or `rules/`) are loaded only as the task needs them. The instruction names no pack-specific layout, so a skill's resources are reachable through its own `SKILL.md`.

For skill authors: write a `description` that says when the skill applies. A `SKILL.md` without one is read in full on every spawn.

To see what an agent sees, run the same command in the project root:

```bash
node gsd-tools.cjs skill-manifest --skills-dir .claude/skills
```

An empty `skills` array with `present: true` means the directory has no skill subdirectories; `present: false` means the directory does not exist.

Known limits. A skill that is both listed in `agent_skills` and sits in a discovery directory is read by both paths, as before. The project-skills lines in the `execute-phase`, `plan-phase` and `quick` spawn prompts and in the research `plan-pre` fragment state the same frontmatter-first read, so the saving reaches those paths too (#5248); each line is self-contained for runtimes where the agent's `@`-include does not resolve. The spawn-prompt lines read the frontmatter themselves and do not run `skill-manifest`; only the shared reference does. A size warning for large skills is tracked in #5249.

---

## Trusted Global Skill Roots (`agent_skills_security.trusted_global_roots`)

Widen the symlink-safety boundary boundary for `global:` skills by declaring additional trusted root directories. Why the boundary exists and how it is resolved: [The trusted-roots boundary](explanation/agent-skills-dual-injection.md#the-trusted-roots-boundary).

### Configuration

```json
{
  "agent_skills_security": {
    "trusted_global_roots": [
      "~/shared/skills",
      "/opt/shared-skills"
    ]
  }
}
```

Each entry is an absolute path (`/opt/shared-skills`) or a `~`/`~/`-prefixed path. The default is `[]`, which behaves exactly as if the key were omitted. Project-relative paths, the filesystem root, drive or UNC roots and the home directory itself are refused, and roots that do not exist or cannot be read are dropped without error. A skill loaded through a trusted root writes a `[agent-skills] NOTE:` line to stderr.

> **Security note:** `trusted_global_roots` is read from the project-local `.planning/config.json`. Only add roots you control and trust. Declaring a broad shared directory widens which symlinked global skills will load for every agent in this project.

### CLI

```bash
gsd config-set agent_skills_security.trusted_global_roots '["~/shared/skills"]'
```

Setting the parent object (`agent_skills_security`) directly is not supported; use the dot-notation leaf form shown above.

---

## Capability Trust (`capabilities.*`)

Policy for installing and updating third-party capabilities (ADR-1244). These keys govern the trust gate; they have no effect if you only ever use the native first-party capabilities shipped with GSD. They are **policy inputs** read by the `gsd capability` command flow, which passes the resulting decision into the capability lifecycle — `strict_known_registries` gates whether a source may be installed at all; `auto_update` is consulted by the `update`/`outdated` flow (which always re-prompts when a new version's executable surface set changes). The full rationale — including why there is no sandbox — is in [The capability trust model](explanation/capability-trust-model.md).

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `capabilities.strict_known_registries` | array \| null | `null` | Allowlist gating **which sources** third-party capabilities may be installed from. `null` (default) is permissive: external installs (git / npm / tarball) are allowed and each still passes the consent + integrity gate. `[]` (explicit empty array) is lockdown: **all external installs are blocked** — only local-filesystem installs are permitted (managed/enterprise mode). A non-empty list is a **host-based allowlist**: only sources whose host matches an entry (exact host or a subdomain of it — `github.com` matches `api.github.com` but never `evilgithub.com`) are permitted; add the literal token `npm` to permit the npm source kind. Local installs are never "external" and are always allowed. |
| `capabilities.auto_update` | boolean | `false` | Whether installed third-party capabilities may auto-update. **Off by default.** Even when enabled, GSD re-prompts for explicit consent whenever a new version's executable surface set (hooks / command modules / MCP servers) differs from the installed one — the consent you gave was for a specific surface, not a blank cheque. |

```bash
# Lock the machine down to local-only capability installs:
gsd config-set capabilities.strict_known_registries '[]'

# Allow only your org's GitHub + npm:
gsd config-set capabilities.strict_known_registries '["github.com", "npm"]'
```

> **Security note:** `strict_known_registries` matching is **host-based, not substring** — a lookalike host like `evilgithub.com` is rejected even when `github.com` is allowed. `integrity` (sha512) pins only the top-level fetched artifact, not an npm package's transitive dependency tree; see the trust-model explanation for that boundary.

---

## Feature Flags

Toggle optional capabilities via the `features.*` config namespace. Feature flags default to `false` (disabled) — enabling a flag opts into new behavior without affecting existing workflows.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `features.thinking_partner` | boolean | `false` | Enable thinking partner analysis at workflow decision points |
| `features.global_learnings` | boolean | `false` | Enable cross-project learnings pipeline (auto-copy at phase completion, planner injection) |
| `learnings.max_inject` | number | `10` | Maximum number of cross-project learnings injected into each planner prompt. Lower values reduce prompt size; higher values provide broader historical context |
| `intel.enabled` | boolean | `false` | Enable queryable codebase intelligence system. When `true`, `/gsd-map-codebase --query` commands build and query a JSON index in `.planning/intel/`. Added in v1.34. Intel commands (`intel status`, `query`, `diff`, `snapshot`, `validate`, `api-surface`) use the same installed, surfaced and config-enabled rule through `isCapabilityActive('intel', cwd)`; intel ships no skill files, so the first two conditions always hold and this key is the effective gate |

<a id="plan-review-settings"></a>
### Plan Review Settings

The `plan_review.*` namespace controls the plan drift guard, which verifies that symbols cited in generated plans (decorators, classes, functions, CLI flags) actually exist in your source code at review time. This catches hallucinated names before execution begins.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `plan_review.source_grounding` | boolean | `true` | Enable the plan drift guard. When `true` (the default), plan review resolves every symbol reference cited in a PLAN.md against the live source tree. Plans that cite a non-existent function, class, decorator, or CLI flag produce a `needs-acknowledgement` notice before the plan is approved. The same key also gates the cross-artifact fact-drift pass, which reports when ROADMAP.md, PLAN.md, STATE.md and CONTEXT.md state the same fact in contradictory ways (advisory only — it never blocks convergence). Disable with `false` to skip both passes entirely. Toggle during setup (`/gsd-new-project`) or at any time via `/gsd-settings`. |
| `plan_review.source_grounding_authority` | enum | `grep` | Selects the resolver adapter used to verify symbol existence. Allowed values: `grep` (default — ripgrep/grep search of source files, works in any project without additional tooling), `intel` (query the `.planning/intel/api-map.json` index built by `/gsd-map-codebase`; requires `intel.enabled: true`), `treesitter` (reserved for future tree-sitter adapter), `lsp` (reserved for future LSP adapter), `scip` (reserved for future SCIP/LSIF adapter). Use `intel` when you have run `/gsd-map-codebase` and want the faster, pre-indexed lookup. All other values beyond `grep` and `intel` are reserved and have no effect in the current release. |

#### Fact-drift axis

`plan_review.source_grounding` also gates a second, cross-artifact axis: a fact-drift pass that compares the *same* fact as stated in `ROADMAP.md`, `PLAN.md`, `STATE.md` and `CONTEXT.md` and reports contradictions (a phase status, a success criterion, a requirement ID, a glossary term) with both locations and the authoritative side named. Where the source-grounding axis grounds a plan against code, this one grounds the planning artifacts against each other. It keys on contradicting knowledge rather than similar-looking text, and is advisory only — it never sets `hardBlock` and never contributes to the convergence counts.

<a id="mempalace-settings"></a>
### MemPalace Settings

MemPalace is an opt-in, default-resilient memory capability. Every hook is `onError: skip` — a missing or unreachable MemPalace installation never halts or fails the loop. Enable with `mempalace.enabled: true` after installing MemPalace (`pip install mempalace`).

The shipped `gsd-mempalace-curator` agent carries the tool grant `mcp__mempalace__*`: MemPalace's MCP server registers under the name `mempalace`, and the grant follows that registration, so on tool-allowlist runtimes the curator can call the `mempalace_*` MCP tools its instructions name. When the server is unreachable the agent falls back to the `mempalace` CLI, and every capability hook stays `onError: skip` — a missing MemPalace never fails `ship:post`. The `agent_tools` override path (above) keeps working for per-host adjustments.

`mempalace.enabled` is the **master gate**: all five loop hooks (discuss, plan, execute-wave, verify, ship) and both curator contributions are gated on this key. When it is `false` (the default), nothing fires and the GSD loop is byte-for-byte unchanged. The remaining keys only refine behavior when `mempalace.enabled` is `true`; they are honored at runtime by the skills, curator, and fragments — they do not add independent hook gating.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `mempalace.enabled` | boolean | `false` | Master gate for the MemPalace memory capability. When `false` (the default) every recall/capture hook is inactive and the loop is unchanged. All other `mempalace.*` keys are inert while this is `false`. |
| `mempalace.memory_mode` | enum: `augment`, `kg_backend`, `replace` | `augment` | How authoritative MemPalace is during recall/capture. `augment` (default — an additive recall layer alongside GSD's native graphs/learnings; native memory stays authoritative; lowest coupling). `kg_backend` (knowledge-graph queries resolve against MemPalace's temporal graph as the primary source, with `.planning/graphs/` as fallback; non-KG drawer recall stays additive). `replace` (recall resolves through the palace as the source of truth, native artifacts as fallback). Every mode is `onError:skip` and default-resilient: an unreachable palace degrades to native memory and GSD keeps writing `.planning/graphs/`, so no memory is lost. Cross-mode migration of existing `.planning/graphs/` into the palace is a separate, not-yet-implemented concern. |
| `mempalace.wing` | string | `""` | Palace wing name for this project. Empty (the default) derives the wing from `project_code` or the name of the project folder. In a linked worktree, this is the folder in the main checkout. |
| `mempalace.recall_on_discuss` | boolean | `true` | When `mempalace.enabled` is `true`: inject a wake-up + semantic-search recall fragment into the orchestrator at `discuss:pre`. Surfaces prior decisions, patterns, and surprises before the discussion starts. |
| `mempalace.recall_on_plan` | boolean | `true` | When `mempalace.enabled` is `true`: run the `mempalace-recall` skill at `plan:pre` to produce `MEMORY-RECALL.md` from prior decisions, patterns, and surprises relevant to the plan. |
| `mempalace.capture_artifacts` | boolean | `true` | When `mempalace.enabled` is `true`: file phase artifacts (`CONTEXT.md`, `PLAN.md`, `SUMMARY.md`) verbatim into MemPalace at their respective phase boundaries (`discuss:post`, `plan:post`, `verify:post`). Also captures confirmed bug→fix pairs at `execute:wave:post`. |
| `mempalace.mirror_kg` | boolean | `true` | When `mempalace.enabled` is `true`: mirror decisions and learnings into MemPalace's temporal knowledge graph (`mempalace_kg_add` with `valid_from` = phase date) alongside drawer capture. |
| `mempalace.cross_project_tunnels` | boolean | `false` | When `mempalace.enabled` is `true`: at `ship:post`, propose and create tunnels between this wing's rooms and semantically related wings in other projects (`mempalace_find_tunnels`, `mempalace_create_tunnel`). |
| `mempalace.diary_journal` | boolean | `true` | When `mempalace.enabled` is `true`: at `ship:post`, write a per-agent diary entry (`mempalace_diary_write`) summarising the session. |
| `mempalace.auto_capture_hooks` | boolean | `false` | **Reserved — not yet implemented.** Intended to install MemPalace's native Claude Code hooks (`session-start`, `stop`, `precompact`) for passive mid-session capture between loop points. The capability's `hooks` array is currently empty; no native hooks are installed by setting this key. This key is forward-declared for the future "Connected Capability" phase. |

#### Memory modes

The modes differ in which source answers knowledge-graph queries and recall: `augment` is additive and lowest-coupling, `kg_backend` makes the palace's temporal KG primary with `.planning/graphs/` as fallback, and `replace` makes the palace the source of truth. The mode is read at hook-render time, so switching is a config change, not a reinstall, and the palace stays `onError: skip` in every mode. The comparison and setup are in [Enable cross-session memory with MemPalace](how-to/enable-cross-session-memory-with-mempalace.md#step-3--choose-a-memory-mode).

<a id="graphify-settings"></a>
### Graphify Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `graphify.enabled` | boolean | `false` | Enable the project knowledge graph. When `true`, `/gsd-graphify` builds and queries a graph in `.planning/graphs/`. Added in v1.36. Graphify commands (`graphify status`, `build`, `query`, `diff`) run only when all three conditions hold: the `gsd-graphify-*` skills are installed in the active install profile, they are surfaced on the current runtime (for example in `~/.claude/commands/gsd/`), and this key is `true`. Setting the key alone is not enough; if the commands return `{ disabled: true }`, check `gsd-tools capability state` and re-run the installer |
| `graphify.build_timeout` | number (seconds) | `300` | Maximum seconds allowed for a `/gsd-graphify build` run before it aborts. Added in v1.36 |
| `graphify.auto_update` | boolean | `false` | **Opt-in (issue #3347).** When `true` (and `graphify.enabled` is also `true`), the bundled PostToolUse hook `hooks/gsd-graphify-update.sh` auto-rebuilds the project knowledge graph in a detached background process after `git commit/merge/pull/rebase --continue/cherry-pick` or an unflagged `query commit` through `gsd_run`, `gsd-tools`, or `gsd-tools.cjs` on the default branch (`git.base_branch` override, else `main`/`master`/`trunk`). Global-flag forms such as `gsd_run --cwd <path> query commit` are intentionally excluded because the hook cannot resolve their target checkout (#5935). The hook returns instantly; the rebuild updates `.planning/graphs/{graph.json,graph.html,GRAPH_REPORT.md}` and writes `.planning/graphs/.last-build-status.json` (`{ts, status: "running"\|"ok"\|"failed", exit_code, duration_ms, head_at_build}`). PID-locked, CI-aware (`$CI` env suppresses), bails silently if `graphify` is not on `PATH`. Default `false` so existing behaviour is unchanged after upgrade. |
| `graphify.graph_path` | string (path) | _unset_ | **Umbrella/multi-repo support (issue #1825).** Overrides where `/gsd-graphify query\|status\|diff` read the knowledge graph from. Set to a path (relative to the project root, or absolute) pointing at a shared umbrella-level `graph.json` so a single curated cross-repo graph serves every sub-project without N drifting mirror copies. The diff snapshot (`.last-build-snapshot.json`) travels with the configured graph (same directory); the auto-update status sidecar stays project-local. Build stays project-scoped (`.planning/graphs/`) — build the umbrella graph in the umbrella project, then point sub-projects at it. When unset, behaviour is byte-identical to the historical `.planning/graphs/graph.json`. A clear, actionable error is returned when the configured file is missing. The MCP tool `gsd_invoke_command` accepts only a path in the project or in the configured planning store. Set a path outside the project with `gsd-tools config-set` in a terminal. |

#### Multi-developer setup

When multiple developers rebuild the graph in the same repository, `graphify hook install` (run once per clone) installs a git merge driver that union-merges concurrent `graph.json` writes, eliminating conflict markers. It also registers the post-commit rebuild hook, writes `.gitattributes`, and adds `graphify merge-driver` to `.git/config`. Solo projects may skip this step. Introduced upstream in graphify v0.7.0 alongside the `built_at_commit` freshness signal surfaced by `/gsd-graphify status`.

#### Commit-based staleness

`/gsd-graphify status` reports two orthogonal staleness signals:

- **`stale`** (mtime-based, 24-hour window) — when the graph file was last
  written. Useful when graphify isn't run automatically.
- **`commit_stale`** (commit-based, requires graphify v0.7+) — whether the
  graph was built against the current `git HEAD`. Trustworthy when present.
  Tri-state: `true` / `false` / `null`. `null` means the signal is
  unavailable (pre-v0.7 graph, no git, or unreachable commit) — fall back
  to the mtime flag.

A CI-built graph rebuilt minutes ago against an old checkout will read as
fresh on mtime but `commit_stale: true`. Surface both when answering
architecture questions.

#### Who reads the graph

`gsd-planner` and `gsd-phase-researcher` query the graph through the `graphify` CLI when it is on `PATH` and fall back to the built-in reader otherwise; there is **no config key for this**, because the binary has to be installed to produce a graph. The argument is in [Why planners and researchers query graphify first](explanation/graphify-query-path.md). `graphify status` reports `graph_path`, the resolved absolute graph location after `graphify.graph_path` is applied, which is passed to the CLI as `--graph`.

<a id="refactor-trigger-settings"></a>
### Refactor-Trigger Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `refactor.trigger_enabled` | boolean | `false` | Enable the complexity-triggered refactor hook. When `true`, an `execute:post` step evaluates the complexity of the files the phase touched and writes a scoped refactor proposal if a function crosses `refactor.complexity_threshold` or jumps past `refactor.complexity_jump_delta`. Opt-in; when `false` the hook never runs. Added in v1.10.0 (#1953) |
| `refactor.complexity_threshold` | number | `15` | Absolute per-function complexity above which a refactor proposal is surfaced. Semantics match ESLint's `complexity: {max: N}` — the trigger is strictly greater, so a score of exactly `N` does not trigger. Default `15` follows SonarSource's default; ESLint's own default is `20` and radon's rank C begins at `11`. Raise it if proposals feel like noise. Added in v1.10.0 |
| `refactor.complexity_jump_delta` | number | `5` | Complexity growth above which a refactor proposal is surfaced even when the absolute threshold is not reached. Measured against the function's anchor — the score recorded the last time the function was consciously dispositioned (`refactor accept`/`refactor decline`) — so it accumulates across phases and catches slow creep the absolute threshold would miss. Strictly greater, as with the threshold. Added in v1.10.0 |
| `refactor.trigger_strict` | boolean | `false` | Record an untriaged refactor proposal as an open `deviation` entry in the broken-windows ledger, so it becomes a tracked task that must be resolved before ship. Off by default and deliberately so: a blocking complexity number is a metric an executor can satisfy by splitting one coherent function into two incoherent ones, so the entry clears on the proposal being dispositioned (`gsd-tools refactor accept\|decline`), never on the score improving. Ship blocking is the broken-windows capability's existing `ship:pre` gate — enable it separately with `workflow.windows_enforce`. With broken-windows absent, strict mode still records the proposal locally and says so; it cannot block on its own. Enabling `refactor.trigger_strict` without also enabling `workflow.windows_enforce` (or with broken-windows not installed) surfaces a typed `refactor_strict_not_enforcing` warning on every triggering `refactor evaluate`, naming the exact remediation. Advisory mode (the default) surfaces the same proposal and tracks nothing. Added in v1.10.0 |

See [ADR-1953](adr/1953-complexity-triggered-refactor.md) for the design rationale, including why the anchor moves only on disposition and never on the score improving.

### Usage

```bash
# Enable a feature
gsd-tools query config-set features.global_learnings true

# Disable a feature
gsd-tools query config-set features.thinking_partner false
```

The `features.*` namespace is a dynamic key pattern — new feature flags can be added without modifying `VALID_CONFIG_KEYS`. Any key matching `features.<name>` is accepted by the config system.

---

## Capability Overlay (installed third-party capabilities)

GSD supports an **installed overlay** of third-party capability manifests that are composed with the frozen first-party registry at runtime via `loadRegistry({ includeInstalled: true })` (ADR-1244; see [`docs/reference/capability-manifest.md`](reference/capability-manifest.md) and [`docs/how-to/import-a-capability-from-a-url.md`](how-to/import-a-capability-from-a-url.md)).

### Install roots

Capability manifests (`capability.json`) are discovered from two scoped roots:

| Scope | Path |
|-------|------|
| Global | `$GSD_HOME/.gsd/capabilities/<id>/capability.json` |
| Project | `<projectRoot>/.gsd/capabilities/<id>/capability.json` |

`GSD_HOME` defaults to your home directory (`~`) when unset. Both roots are scanned on every `loadRegistry` call; neither requires config changes to activate.

The composition rules — first-party-wins, the load-time `engines.gsd` compatibility gate, the gate-kind fail-open policy (#2009) and config-key federation — are described in [The capability overlay model](explanation/capability-overlay-model.md). For the manifest schema see [capability-manifest](reference/capability-manifest.md), for installation steps [import a capability from a URL](how-to/import-a-capability-from-a-url.md), and for the design record [ADR-1244](adr/1244-capability-ecosystem.md).


## Parallelization Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `parallelization` | boolean | `true` | Shorthand for `parallelization.enabled`. Setting `parallelization false` disables parallel execution without changing other sub-keys |
| `parallelization.enabled` | boolean | `true` | Run independent plans simultaneously |
| `parallelization.plan_level` | boolean | `true` | Parallelize at plan level |
| `parallelization.task_level` | boolean | `false` | Parallelize tasks within a plan |
| `parallelization.skip_checkpoints` | boolean | `true` | Skip checkpoints during parallel execution |
| `parallelization.max_concurrent_agents` | number | `3` | Maximum simultaneous agents |
| `parallelization.min_plans_for_parallel` | number | `2` | Minimum plans to trigger parallel execution |

`config-set` accepts only the flat `parallelization` shorthand. A sub-key such as `parallelization.max_concurrent_agents` is refused with `Unknown config key`; set it by editing `.planning/config.json` (`"parallelization": { "max_concurrent_agents": 5 }`), and read it back with `gsd-tools config-get parallelization.max_concurrent_agents`.

> **Pre-commit hooks and parallel execution**: When parallelization is enabled, executor agents commit with `--no-verify` to avoid build lock contention (e.g., cargo lock fights in Rust projects). The orchestrator validates hooks once after each wave completes. STATE.md writes are protected by file-level locking to prevent concurrent write corruption. If you need hooks to run per-commit, set `parallelization.enabled: false`.

---

## STATE.md Frontmatter (Phase Lifecycle)

`STATE.md` carries YAML frontmatter that the status-line hook reads on every render. v1.40 adds four optional phase-lifecycle fields read by `parseStateMd()` and rendered by `formatGsdState()`:

| Field | Type | Purpose |
|-------|------|---------|
| `active_phase` | string (e.g. `"4.5"`) | Phase number when an orchestrator command is in flight |
| `next_action` | string | Recommended next command when idle (`discuss-phase` / `plan-phase` / `execute-phase` / `verify-phase`) |
| `next_phases` | YAML flow array | Phases the `next_action` applies to (e.g. `["4.5"]`) |
| `progress` | block | Nested `total_phases` / `completed_phases` / `percent` for the milestone progress bar |

All four fields are **optional and additive** — STATE.md files without them keep rendering exactly as in v1.38.x. See [STATE.md schema](reference/state-md.md) for the full field reference, parser constraints, and rendering scenes.

---

## Git Branching

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `git.branching_strategy` | enum | `none` | `none`, `phase`, or `milestone` |
| `git.base_branch` | string | `main` | The integration branch that phase/milestone branches are created from and merged back into. Override when your repo uses `master` or a release branch |
| `git.protected_branches` | array of non-empty strings | (none) | Optional additional shared branches that should trigger protected-branch warnings alongside the resolved base branch |
| `git.allow_default_branch_commits` | boolean | `false` | Escape hatch (#3819): when `true`, the executor's pre-commit guard no longer refuses to commit on the resolved default branch. Explicitly configured `git.protected_branches` names are still enforced. |
| `git.create_tag` | boolean | `true` | Create a git tag (`v[X.Y]`) on milestone completion. Set to `false` for projects with their own release flow |
| `git.commit_timeout_ms` | integer (ms), 1–3600000 | `30000` | Timeout for each SDK `git commit` that runs hooks (commit, commit-to-subrepo, pr-subrepo). Raise it when a pre-commit hook legitimately takes longer than 30 s (see [how-to](how-to/raise-the-commit-timeout-for-slow-hooks.md)); on timeout the commit is killed. `config-set` rejects values outside the range; a hand-edited value that is non-numeric (a quoted number such as `"60000"` counts), fractional, `0`, negative, or above `3600000` (one hour) falls back to `30000` and writes one warning to stderr per value; `config-get` still prints the stored value as written. A workstream's own config wins over the root config, and an invalid workstream value shadows a valid root value: root `60000` with workstream `0` gives `30000`. `config-set git.commit_timeout_ms null` deletes the key from the config file `config-set` targets (the active workstream's file when a workstream is active); the root value then applies, else `30000` |
| `git.repo_tagging` | enum | `single` | Milestone tagging mode (#5706): `single` or `per_repo`. `single` is the existing behavior. `per_repo` opts a multi-repo project into recording one release per configured repository (see [Per-repository release mapping](#per-repository-release-mapping)). Independent of `git.create_tag`; `git.create_tag: false` with `per_repo` records the map and creates no tags. An invalid value in a hand-edited `config.json` reads as `single` |
| `git.phase_branch_template` | string | `gsd/phase-{phase}-{slug}` | Branch name template for phase strategy |
| `git.milestone_branch_template` | string | `gsd/{milestone}-{slug}` | Branch name template for milestone strategy |
| `git.quick_branch_template` | string or null | `null` | Optional branch name template for `/gsd-quick` tasks |

The values of `git.base_branch`, the three branch templates and `project_code` go into shell
commands of workflows. A value must not contain a backtick, a quotation mark, an apostrophe, a
backslash, a line break, a NUL character or a dollar sign. `git.base_branch` must also not start
with `-` and must not contain a character that git does not permit in a branch name: a colon, a
space, a control character, `~`, `^`, `?`, `*` or `[`. Spaces at its start and end are removed.
`project_code` must also not contain another control character, such as a tab, because it starts a
folder name. `config-set` refuses such a value. To correct the error, change the setting or rename
the branch.

The graph path and the MemPalace wing do not have this check. They go through shell variables, so a
`$` in them does not change.

These commands check the values:

- `init execute-phase` checks `project_code`, the phase and milestone branch templates and the
  branch name.
- `init quick` checks `project_code` and the quick branch template. `init quick-batch` checks
  `project_code`.
- `init plan-phase` and `init phase-op` check `project_code` only when they give the name of a
  folder that does not exist. With an existing folder, `init plan-phase` prints the value without
  a change.
- `git base-branch` stops when the base branch, from the setting or from the remote, is not
  permitted. The workflow blocks that use the base branch then stop.

`git base-branch --is-protected` and `config-get` do not change.

### Per-repository release mapping

A multi-repository project can record which release each repository shipped for a milestone. The
record is a release map: a JSON array supplied to `milestone complete <version> --release-map <file>`
and archived by value. `git.repo_tagging` selects the tagging mode; `init complete-milestone` exposes
it as `repo_tagging` next to `sub_repos` (the configured repositories, possibly empty).

Each release map entry has these fields:

| Field | Type | Description |
|-------|------|-------------|
| `repo` | string | Repository name. Required, non-blank, unique within the map. Treated as data, never as a path |
| `release` | string or null | The repository's release version or tag |
| `reference` | string or null | A commit SHA or pull request reference |
| `environment` | string or null | Target environment, free text (for example `production`, `development`, `npm`) |
| `status` | enum | Required. Release map statuses: `released`, `deployed`, `unreleased` |
| `tag` | enum | Required. Release map tag states: `created`, `already_tagged`, `skipped`, `none` |

Every string field is limited to 200 characters and a map to 256 entries. Unknown fields are rejected.
An entry is archived as recorded: it is never filtered against `planning.sub_repos`, so a repository
that is skipped, unreleased, or no longer configured stays in the map. The archive keeps the raw
values in `.planning/milestones/<version>-RELEASE-MAP.json` (`{ "version", "entries" }`), and the
MILESTONES.md entry gains a **Release mapping:** table with the values escaped for markdown. A
milestone archived without a map is unaffected.

With `git.repo_tagging: per_repo` and a non-empty `sub_repos`, `/gsd-complete-milestone` checks every requested tag before creating any and asks a separate question per repository before pushing a tag; nothing is pushed by default. A milestone version names planned work in `.planning/` and may differ from every repository's release version. See [How to tag a multi-repository milestone](how-to/tag-a-multi-repo-milestone.md).

### Protected Branch Warnings

`git.protected_branches` is optional and has no persisted default. When the field is absent,
GSD protects only the resolved base branch, preserving existing project behavior. Every configured
item must be a non-empty string. The configured list extends the resolved base branch; it never
replaces that branch or changes base-branch detection.

A match produces an advisory warning at execute-phase and ship and does not change
`git.branching_strategy: "none"`: GSD still continues on the current branch and ship still offers
to create a feature branch.

Matching is by exact branch name — there is no glob or prefix support, so a git-flow
layout must name each `release/*` or `hotfix/*` branch it wants protected. An entry that
is not a non-empty string is ignored with a warning naming it, and the remaining names
still apply.

```json
{
  "git": {
    "branching_strategy": "none",
    "protected_branches": ["develop", "staging"]
  }
}
```

### Escape Hatch: Committing on the Default Branch

Some projects intentionally run GSD directly on their default branch (no branch-per-phase
workflow). For those, `git.allow_default_branch_commits: true` tells the executor's pre-commit
guard (see `agents/gsd-executor.md`) to stop refusing commits on the resolved default branch.
It narrows only the *automatic* default-branch protection — any branch name explicitly listed
in `git.protected_branches` stays protected regardless of this flag.

```json
{
  "git": {
    "allow_default_branch_commits": true
  }
}
```

This does not change what gets committed, commit message format, or behavior on any
non-default branch — see issue #3819.

### Strategy Comparison

| Strategy | Creates Branch | Scope | Merge Point | Best For |
|----------|---------------|-------|-------------|----------|
| `none` | Never | N/A | N/A | Solo development, simple projects |
| `phase` | At `execute-phase` start | One phase | User merges after phase | Code review per phase, granular rollback |
| `milestone` | At first `execute-phase` | All phases in milestone | At `complete-milestone` | Release branches, PR per version |

### Template Variables

| Variable | Available In | Example |
|----------|-------------|---------|
| `{phase}` | `phase_branch_template` | `03` (zero-padded) |
| `{slug}` | Both templates | `user-authentication` (lowercase, hyphenated) |
| `{milestone}` | `milestone_branch_template` | `v1.0` |
| `{num}` / `{quick}` | `quick_branch_template` | `260317-abc` (quick task ID) |

**`phase_branch_template`'s `{slug}` when no slug can be derived** (no name segment on disk, or a name entirely outside the slug generator's scope): the `{slug}` token — and one adjacent separator — is dropped rather than substituted with a placeholder word, so `gsd/phase-{phase}-{slug}` renders `gsd/phase-08`, not `gsd/phase-08-phase`. This keeps the branch name honest about what it does not know instead of reading as a real (but wrong) name.

Example quick-task branching:

```json
"git": {
  "quick_branch_template": "gsd/quick-{num}-{slug}"
}
```

### Merge Options at Milestone Completion

| Option | Git Command | Result |
|--------|-------------|--------|
| Squash merge (recommended) | `git merge --squash` | Single clean commit per branch |
| Merge with history | `git merge --no-ff` | Preserves all individual commits |
| Delete without merging | `git branch -D` | Discard branch work |
| Keep branches | (none) | Manual handling later |

---

## Gate Settings

Control confirmation prompts during workflows. Each gate only applies under
`mode: "interactive"` — `"yolo"` always auto-approves regardless of these
settings (there is no third `"custom"` mode). Set a gate to `false` to skip
that one confirmation while staying in interactive mode for everything else.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `gates.execute_next_plan` | boolean | `true` | Confirm before executing next plan (`execute-plan.md`) |
| `gates.confirm_transition` | boolean | `true` | Confirm phase transition (`transition.md`) |
| `gates.confirm_milestone_scope` | boolean | `true` | Confirm milestone scope before shipping (`complete-milestone.md`) |

---

## Security Settings

Settings for the security enforcement feature (v1.31). All follow the **absent = enabled** pattern. These keys live under `workflow.*` in `.planning/config.json` — matching the shipped template and the runtime reads in `workflows/plan-phase.md`, `workflows/execute-phase.md`, `workflows/secure-phase.md`, and `workflows/verify-work.md`.

These keys live under `workflow.*` — that is where the workflows and installer write and read them. Setting them at the top level of `config.json` is silently ignored.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `workflow.security_enforcement` | boolean | `true` | Enable threat-model-anchored security verification via `/gsd-secure-phase`. When `false`, security checks are skipped entirely |
| `workflow.security_asvs_level` | number (1-3) | `1` | OWASP ASVS verification level. Level 1 = opportunistic, Level 2 = standard, Level 3 = comprehensive |
| `workflow.security_block_on` | string | `"high"` | Minimum threat severity that blocks phase advancement. The auditor counts only open threats at or above this severity toward the blocking gate; `none` disables severity blocking. Options: `"critical"`, `"high"`, `"medium"`, `"low"`, `"none"` |

### Injection blocking (top-level `security.*`)

Distinct from the `workflow.security_*` keys above: the read-injection scanner reads a **top-level** `security` object (not `workflow.security`). Set it with `gsd config-set security.injection_blocking true` — it persists as a nested key (`security.injection_blocking`), never a flat dotted key.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `security.injection_blocking` | boolean | `false` | Opt-in circuit-breaker for the read-injection scanner hook (`gsd-read-injection-scanner.js`, PostToolUse on `Read`/`WebFetch`/`WebSearch`). Default (`false`) is **advisory**: HIGH-confidence injection detections are logged but not blocked. When `true`, a HIGH detection emits `decision: "block"` to halt the agent's next step. Because the hook runs *after* the fetch, blocking does **not** retroactively redact content already in the transcript — it is a circuit-breaker, not a redactor. See the [security model](explanation/security-model.md) and [ADR-1577](adr/1577-untrusted-input-boundary-and-injection-blocking.md). |

---

## Decision Coverage Gates (`workflow.context_coverage_gate`)

When `discuss-phase` writes implementation decisions into CONTEXT.md
`<decisions>`, two gates ensure those decisions survive the trip into
plans and shipped code (issue #2492).

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `workflow.context_coverage_gate` | boolean | `true` | Toggle for both decision-coverage gates. When `false`, both the plan-phase translation gate and the verify-phase validation gate skip silently, and so does the [write-time format check](explanation/decision-coverage-gates.md#the-write-time-format-check) that discuss-phase runs. Only the nested key under `workflow` is read, exactly as `config-get workflow.context_coverage_gate` answers; a top-level `context_coverage_gate` is ignored (the config loader warns about it) and the gates stay enabled. The gates read the active workstream's `config.json` when `GSD_WORKSTREAM` is set. |

Both gates, the deliberate blocking asymmetry, the decision-writing contract and the opt-out tags are discussed in [Decision coverage gates explained](explanation/decision-coverage-gates.md). The plan gate also runs standalone:

### Invoking the plan gate directly

`gsd_run check decision-coverage-plan <phase-dir> <context-path>` runs the plan-phase translation gate standalone; `--context <path>` is accepted in place of the positional, and the flag wins when both are given. The argument forms, the fail-closed reasons and their exit statuses are in [Decision-coverage plan gate](reference/check-decision-coverage-plan.md).

---

## Review Settings

Configure per-CLI model selection for `/gsd-review`. When set, overrides the CLI's default model for that reviewer.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `review.models.claude` | string | `""` | Model used when `--claude` reviewer is invoked. Unset → the CLI's own default |
| `review.models.codex` | string | `""` | Model used when `--codex` reviewer is invoked. Unset → the CLI's own default |
| `review.models.opencode` | string | `""` | Model used when `--opencode` reviewer is invoked. Unset → the CLI's own default |
| `review.models.cursor` | string | `""` | Model used when the `--cursor` reviewer is invoked (injected into `--model`). Unset → the CLI's own default |
| `review.models.agy` | string | `""` | Model used when the `--antigravity` / `--agy` reviewer is invoked. The key suffix is the CLI's own name (`agy`), not the lane slug — the lane declares which key it reads, so the two need not match. Unset → the CLI's own default |
| `review.models.kimi-code` | string | `""` | Model used when the `--kimi-code` reviewer is invoked (injected into `-m`). Unset → the CLI's own default |
| `review.models.ollama` | string | `""` | Model name passed to Ollama when `--ollama` reviewer is invoked. Unset → the server's first listed model (`data[0].id`) when usable, else the lane's fallback `llama3`. Set to a specific tag: `gsd config-set review.models.ollama codellama` |
| `review.models.lm_studio` | string | `""` | Model name passed to LM Studio when `--lm-studio` reviewer is invoked. Unset → the server's first listed model (`data[0].id`) when usable, else the lane's fallback `local-model` |
| `review.models.llama_cpp` | string | `""` | Model name passed to llama.cpp when `--llama-cpp` reviewer is invoked. Unset → the server's first listed model (`data[0].id`) when usable, else the lane's fallback `local-model` |
| `review.default_reviewers` | string[] \| null | (all detected reviewers) | Default reviewer subset for no-flag `/gsd-review`. Example: `["codex","claude"]`. May include configured `review.reviewer_instances` names. Explicit flags and `--all` override this setting. |
| `review.max_prompt_tokens` | number\|null | null | Prompt cap, in estimated tokens, for every reviewer lane whose own `review.max_prompt_tokens_per_reviewer.<slug>` is unset. A lane whose prompt is over its cap is refused, not trimmed. `0` turns the cap off for every lane that inherits it, including the default derived from the lane's context window. null = no global cap, so each lane falls back to its context-window default. |
| `review.max_prompt_tokens_per_reviewer` | object | {} | Per-lane prompt caps. Keys are reviewer slugs; every declared reviewer lane accepts one (`claude`, `codex`, `coderabbit`, `opencode`, `qwen`, `cursor`, `antigravity`, `kimi-code`, `ollama`, `lm_studio`, `llama_cpp`). `-1` (the default) means unset: the lane inherits `review.max_prompt_tokens`. `0` turns the cap off for that lane. Any other number is that lane's own cap. |
| `review.context_window_tokens` | object | {} | Per-lane context window in tokens, used to derive the default cap (65% of the window) when neither max-prompt key applies. Keys are reviewer slugs; every prompt-fed lane accepts one (all except `coderabbit`, which sends no prompt). `-1` (the default) uses the window the lane declares: `claude` 200000, `codex` 272000, `qwen` 131072, `kimi-code` 262144. The other lanes declare none and stay uncapped unless you set one here. `0` turns the derived default off for that lane. Raise it when you have pinned a larger model, for example `gsd config-set review.context_window_tokens.claude 1000000`. |
| `review.parallel_lanes` | boolean | `false` | Dispatch independent reviewer lanes concurrently within a single `/gsd-review` pass. Default `false` keeps the sequential dispatch that protects against provider rate limits. Opt in only when your providers can accept concurrent requests. Convergence cycles stay sequential either way. |
| `review.ollama_host` | string | `http://localhost:11434` | Base URL of the Ollama server. Override when running Ollama on a non-default port or remote host: `gsd config-set review.ollama_host http://192.168.1.10:11434` |
| `review.lm_studio_host` | string | `http://localhost:1234` | Base URL of the LM Studio local server. Override when using a non-default port. |
| `review.llama_cpp_host` | string | `http://localhost:8080` | Base URL of the llama.cpp server (`llama-server`). Override when using a non-default port. |

### Prompt budgets for reviewer lanes

Every prompt-fed reviewer lane has a prompt cap. Each lane resolves its cap in this order, highest first:

| Source | Key | Notes |
|---|---|---|
| Per-lane cap | `review.max_prompt_tokens_per_reviewer.<slug>` | `-1` = unset; `0` = no cap |
| Global cap | `review.max_prompt_tokens` | `null` = unset; `0` = no cap |
| Context-window default | 65% of `review.context_window_tokens.<slug>`, or of the lane's declared window | `claude` 130000, `codex` 176800, `qwen` 85196, `kimi-code` 170393 out of the box |
| None | — | `opencode`, `cursor`, `antigravity` and the local servers declare no window, because GSD cannot know which model they run |

When the review prompt is larger than the cap, **the lane does not run.** It reports the reason `prompt_exceeds_context` and writes a stub that starts `<slug> review did not run: prompt exceeds this lane's context cap`. The stub names the estimated size, the cap, where the cap came from, and the key to change. REVIEWS.md lists the lane under `refused_reviewers` in its frontmatter. If every selected lane is refused, no REVIEWS.md is written. The prompt is never trimmed. A trimmed prompt produced a review that read exactly like a clean pass on material the model never saw, so a refusal you can act on is the safer failure.

Prompt size is an estimate with 35% headroom (see [Why the lane budget is an estimate](explanation/cross-ai-review-decisions.md#why-the-lane-budget-is-an-estimate)). The declared windows are the smallest that each CLI's default model can resolve to. If your plan or pinned model has a larger window, raise `review.context_window_tokens.<slug>`. To see each lane's resolved cap and its source, run `gsd-tools review-lane plan --selected <slug>` (it prints a JSON array, one row per lane) and read `promptBudget` and `promptCapSource`. To act on a refused lane, see [Fix a reviewer lane that refused an oversized prompt](how-to/fix-a-refused-reviewer-lane.md).

### Example

```json
{
  "review": {
    "models": {
      "codex": "gpt-5",
      "ollama": "codellama"
    }
  }
}
```

An unset key leaves the choice to the lane, as the table above describes. Added in v1.35.0 (#1849).

---

## Manager Passthrough Flags

Configure per-step flags that `/gsd-manager` appends to each dispatched command. This allows customizing how the manager runs discuss, plan, and execute steps without manual flag entry.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `manager.flags.discuss` | string | (none) | Flags appended to discuss-phase commands (e.g., `"--auto"`) |
| `manager.flags.plan` | string | (none) | Flags appended to plan-phase commands (e.g., `"--skip-research"`) |
| `manager.flags.execute` | string | (none) | Flags appended to execute-phase commands (e.g., `"--cross-ai"`) |

**Example:**

```json
{
  "manager": {
    "flags": {
      "discuss": "--auto",
      "plan": "--skip-research",
      "execute": "--cross-ai"
    }
  }
}
```

Invalid flag tokens are sanitized and logged as warnings. Only recognized GSD flags are passed through.

---

## Model Profiles

### Profile Definitions

| Agent | `quality` | `balanced` | `budget` | `adaptive` | `inherit` |
|-------|-----------|------------|----------|------------|-----------|
| gsd-planner | Opus | Opus | Sonnet | Opus | Inherit |
| gsd-roadmapper | Opus | Sonnet | Sonnet | Opus | Inherit |
| gsd-executor | Opus | Sonnet | Sonnet | Sonnet | Inherit |
| gsd-phase-researcher | Opus | Sonnet | Haiku | Sonnet | Inherit |
| gsd-project-researcher | Opus | Sonnet | Haiku | Sonnet | Inherit |
| gsd-research-synthesizer | Sonnet | Sonnet | Haiku | Haiku | Inherit |
| gsd-debugger | Opus | Sonnet | Sonnet | Opus | Inherit |
| gsd-codebase-mapper | Sonnet | Haiku | Haiku | Haiku | Inherit |
| gsd-verifier | Sonnet | Sonnet | Haiku | Sonnet | Inherit |
| gsd-plan-checker | Sonnet | Sonnet | Haiku | Haiku | Inherit |
| gsd-integration-checker | Sonnet | Sonnet | Haiku | Haiku | Inherit |
| gsd-nyquist-auditor | Sonnet | Sonnet | Haiku | Haiku | Inherit |
| gsd-pattern-mapper | Sonnet | Sonnet | Haiku | Haiku | Inherit |
| gsd-ui-researcher | Opus | Sonnet | Haiku | Sonnet | Inherit |
| gsd-ui-checker | Sonnet | Sonnet | Haiku | Haiku | Inherit |
| gsd-ui-auditor | Sonnet | Sonnet | Haiku | Haiku | Inherit |
| gsd-doc-writer | Opus | Sonnet | Haiku | Sonnet | Inherit |
| gsd-doc-verifier | Sonnet | Sonnet | Haiku | Haiku | Inherit |

> **All 36 shipped agents have explicit per-profile tier assignments** in the catalog (`gsd-core/bin/shared/model-catalog.json`). The table above shows a representative subset of the most-used agents. For agents not listed here, `model_overrides` accepts any shipped agent name. The authoritative profile data is derived from `gsd-core/bin/shared/model-catalog.json` via `src/model-catalog.cts`.

### Per-Agent Overrides

Override specific agents without changing the entire profile:

```json
{
  "model_profile": "balanced",
  "model_overrides": {
    "gsd-executor": "opus",
    "gsd-planner": "haiku"
  }
}
```

Valid override values: `opus`, `sonnet`, `haiku`, `fable`, `inherit`, or any fully-qualified model ID (e.g., `"openai/o3"`, `"google/gemini-2.5-pro"`).

On the Claude runtime, fully-qualified Claude model IDs are honored as explicit generation pins (#4192): an ID that names the current tier default (e.g. `"claude-sonnet-5"`) collapses to its tier alias — the same model in the form Claude Code's Agent tool always accepts — while any other ID (e.g. `"claude-opus-4-7"`) is resolved verbatim, so the pinned generation is what `resolve-model` reports. GSD emits a warn-once stderr breadcrumb for verbatim pins, because Claude Code setups whose Agent tool accepts only tier aliases will not honor a full ID. `fable` is a Claude Code Agent-tool alias, not a GSD profile tier: it is valid in `model_overrides` but has no column in the profile table.

`model_overrides` can be set in either `.planning/config.json` (per-project)
or `$GSD_HOME/.gsd/defaults.json` (global). The install-time embedding for
Codex and OpenCode described below reads the same store ([#5017](https://github.com/open-gsd/gsd-core/issues/5017)). Per-project entries win on conflict and
non-conflicting global entries are preserved, so you can tune a single
agent's model in one repo without re-setting global defaults. This applies
uniformly across Claude Code, Codex, OpenCode, Kilo, and the other
supported runtimes. On Codex and OpenCode, the resolved model is embedded
into each agent's static config at install time — `spawn_agent` and
OpenCode's `task` interface do not accept an inline `model` parameter, so
running `gsd install <runtime>` after editing `model_overrides` is required
for the change to take effect. See issue #2256.

#### Runtime-keyed entries (one config, two hosts)

`.planning/config.json` is committed, so it is the same file for every host working the repository. A per-agent model id is a claim only one runtime can be right about: a Codex id handed to Claude Code fails at spawn, not at resolution. An entry may therefore be an object keyed by runtime, the same shape `model_profile_overrides.<runtime>.<tier>` uses ([#4669](https://github.com/open-gsd/gsd-core/issues/4669)):

```json
{
  "model_overrides": {
    "gsd-planner":  { "claude": "opus", "codex": "gpt-6-astra" },
    "gsd-debugger": { "codex": "gpt-6-astra" },
    "gsd-verifier": "gpt-5.6-sol"
  }
}
```

| Entry | Result for the runtime that is resolving or being installed |
|---|---|
| a string | That string, on every runtime. Unchanged from before. |
| an object with a non-empty string under the runtime's key | That value. On Claude it is mapped exactly like the string form (full Claude ids collapse to a tier alias, `fable` passes through). |
| an object with no key for the runtime, or an unusable value under it (empty string, number, `null`, object, array) | No override for this agent on this runtime. It resolves by tier, exactly as if it had no entry. Above, `gsd-debugger` keeps its Codex pin and routes by tier on Claude. |

The runtime that selects the key is the one that is actually resolving, in the order `GSD_RUNTIME`, then the `runtime` config key, then the per-install marker, then `claude`. It is not the raw `runtime` key alone, which is usually absent. At install time (`gsd install <runtime>`) the key is the runtime being installed, so the same file bakes a Codex id into the Codex agent files and an OpenCode id into the OpenCode ones. Keys are the exact runtime ids (`claude`, `codex`, `opencode`, `kilo`, ...), compared case-sensitively.

Global and project files merge per runtime key: a project object replaces a global string, a project string replaces a global object, and two objects merge key by key with the project winning a conflict. Set an object with `config-set model_overrides.<agent> '{"codex":"gpt-6-astra"}'`. A per-runtime dotted path such as `model_overrides.<agent>.codex` is not an addressable key, so write the whole object. A runtime whose dispatch surface cannot carry a per-agent model at all ignores the entry; that is a no-op, not an error.

#### TDD gate models (`<executor>:tdd-red`, `<executor>:tdd-green-refactor`)

A `type: tdd` plan normally runs RED, GREEN and REFACTOR in one executor dispatch on one model. Two optional `model_overrides` keys give the RED gate and the GREEN/REFACTOR gates their own models ([#4696](https://github.com/open-gsd/gsd-core/issues/4696)):

```json
{
  "workflow": { "tdd_mode": true },
  "model_overrides": {
    "gsd-executor:tdd-red": "opus",
    "gsd-executor": "sonnet"
  }
}
```

| Key | Gate it governs | When unset |
|---|---|---|
| `<executor-type>:tdd-red` | The RED dispatch: the failing test and its RED evidence | The routed executor's own model |
| `<executor-type>:tdd-green-refactor` | The GREEN/REFACTOR dispatch | The routed executor's own model |

`<executor-type>` is `gsd-executor`, or the specialist a plan names with `agent_hint`. Each entry takes every form an agent entry takes: a model string, or an object keyed by runtime. A blank string, a non-string value, or an object without the active runtime's key counts as no entry, so that gate uses the routed executor's own model. `inherit` is a real value: that gate runs on the session's model.

`execute-phase` splits a plan into a RED dispatch and a GREEN/REFACTOR dispatch only when all of these hold:

- `workflow.tdd_mode` is `true`
- the plan's frontmatter says `type: tdd`
- the two gate models resolve to different models (`inherit` and an empty model count as the same)
- the plan declares no `executor_runtime`, and the phase does not use the `orchestrator-worktree` backend

With neither key set the two models are equal and dispatch is unchanged. A split plan runs in the orchestrator's own working tree in sequential mode, one dispatch after the other, instead of in a worktree, so that GREEN starts from the RED commit. Like any sequential-mode plan it is serialized against the other plans of its wave. Reasoning effort is not switched per gate: effort still comes from the agent's own configuration. See [How to run the TDD RED gate on a stronger model](how-to/run-the-tdd-red-gate-on-a-stronger-model.md).

### Per-Phase-Type Models (`models`) — added in v1.41

> Express tuning at the **phase** level (planning, research, execution, verification) without learning the agent taxonomy. Added in [#3023](https://github.com/open-gsd/gsd-core/pull/3030).

`model_overrides` is per-**agent** (precise but verbose; you have to know that `gsd-codebase-mapper` is research and `gsd-doc-writer` is execution). The `models` block lets you say "Opus for planning and execution, Sonnet for the rest" in two lines:

```json
{
  "model_profile": "balanced",
  "models": {
    "planning": "opus",
    "discuss": "opus",
    "research": "sonnet",
    "execution": "opus",
    "verification": "sonnet",
    "completion": "sonnet"
  },
  "model_overrides": {
    "gsd-codebase-mapper": "haiku"
  }
}
```

#### Phase-type → agent mapping

| Phase type | Agents |
|---|---|
| `planning` | `gsd-planner`, `gsd-roadmapper`, `gsd-pattern-mapper` |
| `discuss` | `gsd-assumptions-analyzer` |
| `research` | `gsd-phase-researcher`, `gsd-project-researcher`, `gsd-research-synthesizer`, `gsd-codebase-mapper`, `gsd-ui-researcher` |
| `execution` | `gsd-executor`, `gsd-debugger`, `gsd-doc-writer` |
| `verification` | `gsd-verifier`, `gsd-plan-checker`, `gsd-integration-checker`, `gsd-nyquist-auditor`, `gsd-ui-checker`, `gsd-ui-auditor`, `gsd-doc-verifier`, `gsd-code-reviewer` |
| `completion` | (reserved — no subagent today) |

`discuss` and `completion` are accepted by the schema for forward compatibility; setting them today is a no-op until a subagent maps to them.

#### Resolution precedence (highest → lowest)

```text
1. model_overrides[<agent>]              ← per-agent; full IDs; targeted exception
2. model_policy / runtime tier map       ← un-escalated attempts (see §Dynamic Routing)
3. dynamic_routing.tier_models[<tier>]   ← when enabled (see §Dynamic Routing)
4. models[<phase_type>]                  ← coarse phase-level tier (this section)
5. model_profile (per-agent col)         ← global tier strategy
6. Runtime default                       ← when nothing else applies
```

The six layers compose top-down: `model_profile` is the base tier, `models[<phase_type>]` overrides at the phase level, `dynamic_routing` (when enabled) escalates per-attempt on soft failure, a `model_policy` preset or a non-Claude runtime's tier map names the concrete model for the tier, `model_overrides[<agent>]` carves per-agent exceptions at the top, and the runtime default applies when nothing else does. In the example above, all five research agents resolve to `sonnet` *except* `gsd-codebase-mapper`, which the per-agent override pins to `haiku`. `dynamic_routing` is disabled by default — when off (`enabled: false` or block omitted), this section's behavior is unchanged from today.

#### Accepted values

`models.<phase_type>` accepts only tier aliases:

| Value | Effect |
|---|---|
| `"opus"` / `"sonnet"` / `"haiku"` | Standard tier — runtime resolution maps to the active runtime's model for that tier |
| `"inherit"` | Agents in this phase follow the session model (same semantics as `model_profile: "inherit"`) |

If you need a fully-qualified model ID (`"openai/gpt-5"`, `"google/gemini-2.5-pro"`), use `model_overrides` per agent instead. `models.*` is intentionally tier-only so the runtime-aware mapping stays correct on Codex / OpenCode / Antigravity CLI installs.

#### When to use which

| You want | Use |
|---|---|
| One global tier strategy ("balanced everywhere") | `model_profile` |
| Coarse phase-level tuning ("Opus for planning") | `models.<phase_type>` |
| Per-agent precision ("force haiku on the codebase mapper") | `model_overrides[<agent>]` |
| Full model ID for a specific agent | `model_overrides[<agent>]: "openai/gpt-5"` |

Mix freely — the precedence rule above resolves any overlap deterministically.

#### Validation

`config-set` rejects unknown phase-types:

```bash
$ gsd config-set models.deployment opus
Error: 'models.deployment' is not a valid config key

# Valid:
$ gsd config-set models.research sonnet
```

Direct edits to `.planning/config.json` are looser — the resolver simply ignores values it doesn't recognize and falls through to the profile tier — so a typo doesn't silently break tier resolution.

### Dynamic Routing with Failure-Tier Escalation (`dynamic_routing`) — added in v1.41

> Start cheap, escalate only when the agent fails the gate. Added in [#3024](https://github.com/open-gsd/gsd-core/pull/3031).

`dynamic_routing` lets you pay for the cheap tier by default and only escalate to the more expensive tier when the orchestrator detects a soft failure (verification inconclusive, plan-check FLAG, etc.).

```json
{
  "dynamic_routing": {
    "enabled": true,
    "tier_models": {
      "light":    "haiku",
      "standard": "sonnet",
      "heavy":    "opus"
    },
    "escalate_on_failure": true,
    "max_escalations": 1
  }
}
```

#### Agent default tiers

Each agent in `MODEL_PROFILES` declares one of three default tiers. The resolver picks `tier_models[default_tier]` for the first attempt, unless a higher layer in the precedence list below names the model.

| Tier | Agents | Use case |
|---|---|---|
| `light` | gsd-codebase-mapper, gsd-doc-classifier, gsd-doc-verifier, gsd-integration-checker, gsd-intel-updater, gsd-nyquist-auditor, gsd-pattern-mapper, gsd-plan-checker, gsd-research-synthesizer, gsd-ui-auditor, gsd-ui-checker | Cheap/fast — pure mappers, scanners, low-stakes audits |
| `standard` | gsd-advisor-researcher, gsd-ai-researcher, gsd-code-fixer, gsd-code-reviewer, gsd-doc-synthesizer, gsd-doc-writer, gsd-domain-researcher, gsd-eval-auditor, gsd-executor, gsd-phase-researcher, gsd-project-researcher, gsd-ui-researcher, gsd-verifier | Default workhorse — research, writing, primary verification |
| `heavy` | gsd-assumptions-analyzer, gsd-debug-session-manager, gsd-debugger, gsd-eval-planner, gsd-framework-selector, gsd-planner, gsd-roadmapper, gsd-security-auditor, gsd-user-profiler | Deep reasoning — already at top, can't escalate further |

#### Escalation flow

```text
1. Orchestrator spawns agent → resolver returns tier_models[default_tier]
2. Soft failure?
   ├─ no → ✓ done (cheap path)
   └─ yes → orchestrator re-spawns at attempt+1
            → resolver returns tier_models[next_tier_up]
            → cap at max_escalations
3. Hard failure (exception/crash) → bypass escalation, surface immediately
```

If `dynamic_routing.escalate_on_failure: false`, soft failures do **not** advance the tier — every respawn keeps using `tier_models[default_tier]` regardless of the attempt counter. The kill-switch overrides the soft-failure branch above.

`light → standard → heavy → heavy` (heavy stays at heavy; can't go further).

Under `model_profile: "inherit"` the first spawn uses the session model (`inherit`). A real escalation still moves to `tier_models[<next tier>]`, because enabling `dynamic_routing` opts the agent into escalation.

#### Resolution precedence (highest → lowest)

1. **`model_overrides[<agent>]`** — full IDs accepted; targeted exception
2. **`model_policy`**, the active non-Claude runtime's tier map (`model_profile_overrides.<runtime>` included), the `resolve_model_ids: "omit"` gate, and a `model_profile_overrides.claude.<tier>` pin on Claude Code. This applies to un-escalated attempts only; see below.
3. **`dynamic_routing.tier_models[<tier>]`** (when `enabled: true`)
4. **`models[<phase_type>]`** — coarse phase-level (#3023)
5. **`model_profile`** — per-agent column from active profile
6. **Runtime default**

This order holds for the first spawn. It also holds for every respawn that does not move the tier, for example `max_escalations: 0`, `escalate_on_failure: false`, a `heavy` agent, or a `tier_models` with no entry for the next tier. `resolve-execution --attempt N` then reports the same model as `resolve-model` and the `init` payloads (#6214). A respawn that does escalate returns `tier_models[<escalated tier>]`. Three things still outrank it:
- `model_overrides`
- a non-Claude `model_policy`
- an applied `"omit"`, which returns the escalated tier's alias on Claude Code and stays blank where it blanked the first spawn.

An explicit non-Claude `runtime` in the project config outranks `"omit"`. Its escalated respawn uses `tier_models`.

The `dynamic_routing` block is **disabled by default** — `enabled: false` (or omitting the block) preserves today's static resolution exactly.

#### Settings

| Key | Type | Default | Description |
|---|---|---|---|
| `dynamic_routing.enabled` | boolean | `false` | Master switch. When `true`, the dynamic-routing resolver is used for tier selection. |
| `dynamic_routing.tier_models.light` | enum | (none) | Tier alias for the light tier. Typically `haiku`. |
| `dynamic_routing.tier_models.standard` | enum | (none) | Tier alias for standard. Typically `sonnet`. |
| `dynamic_routing.tier_models.heavy` | enum | (none) | Tier alias for heavy. Typically `opus`. |
| `dynamic_routing.escalate_on_failure` | boolean | `true` | When false, escalation is disabled (every attempt uses the default tier). |
| `dynamic_routing.max_escalations` | integer | `1` | Hard cap on retries per agent invocation. Prevents runaway loops. Also caps the provider ladder below. |
| `dynamic_routing.provider_escalation` | string[] | (none) | Ordered fallback model IDs tried when a run dies on a provider **quota / rate limit**. Added in v1.43 ([#2296](https://github.com/open-gsd/gsd-core/issues/2296)) |

#### Provider escalation on quota-exceeded — added in v1.43

The tier ladder above escalates *within one provider*. That does not help when the
provider itself is what ran out: a heavier tier on the same throttled account is still
throttled. `provider_escalation` is a separate, opt-in ladder for exactly that case.
Under an applied `resolve_model_ids: "omit"` the ladder is skipped on Claude Code and on any runtime where the omit left the model blank (#3703).

```json
{
  "dynamic_routing": {
    "enabled": true,
    "tier_models": { "light": "haiku", "standard": "sonnet", "heavy": "opus" },
    "provider_escalation": ["gpt-5", "nvidia/llama-3.3"],
    "max_escalations": 2
  }
}
```

When an executor dies and `gsd-tools agent classify-failure` classifies the error body as
`quota-exceeded`, `execute-phase` re-resolves the model from this list instead of waiting
for a quota reset, logs the switch (`sonnet → gpt-5`), and honors any `Retry-After` the
provider sent. The ladder is capped at `min(max_escalations, provider_escalation.length)`;
once spent, GSD reports every model it tried and falls back to the manual recovery prompt
rather than silently retrying the last one.

- **Opt-in.** With no `provider_escalation` configured, quota failures keep today's manual
  wait-for-reset prompt exactly as before.
- **Quota only.** Other failure classes (`classify-handoff-bug`, `unknown-failure`) never
  consult this ladder — they keep the tier ladder.
- **`escalate_on_failure: false`** disables this ladder too.
- Entries are opaque model IDs passed to the runtime. Blank and non-string entries are
  dropped; the surviving order is preserved.

#### When to use which

| You want | Use |
|---|---|
| One tier strategy across all agents | `model_profile` |
| Coarse phase-level tuning | `models.<phase_type>` |
| Per-agent precision (full IDs) | `model_overrides` |
| **Cheap-by-default, escalate only on failure** | **`dynamic_routing`** |

`dynamic_routing` is structurally a *cost lever*: you pay Opus rates only for the hard cases that warrant Opus. Compose with `model_overrides` for per-agent exceptions (override always wins).

---

### Effort Control (`effort`) — added in v1.42

> Unified cross-provider effort knob. Added in [#443](https://github.com/open-gsd/gsd-core/issues/443).

Control the reasoning effort of agent invocations with a single config. The universal ladder is:

```
minimal < low < medium < high < xhigh < max
```

Effort is rendered per-runtime: `output_config.effort` for Claude (Claude Code subagent `effort` frontmatter / `CLAUDE_CODE_EFFORT_LEVEL` env), `model_reasoning_effort` for Codex (Responses API `reasoning.effort`), and `variant` for OpenCode (agent frontmatter).

**OpenCode `variant` is opt-in ([#3706](https://github.com/open-gsd/gsd-core/issues/3706)).** OpenCode resolves a `variant` name against the variants available for the agent's model — the built-in sets are provider-specific (Anthropic ships `high` and `max`; OpenAI the full ladder) and you can define your own in `opencode.jsonc`. GSD writes the key only when an `effort` block is actually configured; with no `effort` config the generated agent carries no `variant` line and OpenCode applies its own default.

Note that the gate is on effort being configured **at all**, not on the individual agent being named. Once any `effort` block exists, the usual cascade resolves a level for *every* agent — an `agent_overrides` entry for one agent still leaves the others resolving through `routing_tier_defaults` and the tier ladder — so every generated OpenCode agent gets a `variant` line, not only the one you named. Two levels are never written: `inherit` (which means "follow the host default", so the key is omitted) and any level outside OpenCode's supported set. Runtimes with no declared effort surface — Kilo among them — never receive the key at all.

`effort sync` maintains the key too, so changing `effort` config does not require a reinstall: it writes the newly resolved `variant` into each installed OpenCode agent, and removes the key when the agent resolves to `inherit` or to a level OpenCode does not accept — the same states under which install writes nothing.

**Cross-provider clamping:** `minimal` is Anthropic-unsupported — it clamps to `low` on Claude.

**Codex effort is resolved per model, not per runtime (#3007).** Codex advertises a
`supported_reasoning_levels` set on each model and validates against it, so the same universal level
can pass cleanly on one model and clamp on another. GSD therefore renders against the model's own
advertised set:

| Model | Advertised levels |
|---|---|
| `gpt-5.6-sol` | `low`, `medium`, `high`, `xhigh`, `max`, `ultra` |
| `gpt-5.6-terra` | `low`, `medium`, `high`, `xhigh`, `max` |
| `gpt-5.6-luna` | `low`, `medium`, `high`, `xhigh`, `max` |
| any other / unknown id | `low`, `medium`, `high`, `xhigh`, `max` (family baseline) |

Today every shipped Codex model advertises the same usable range, so the same effort resolves
identically across `gpt-5.6-sol`, `gpt-5.6-terra`, and `gpt-5.6-luna` — `ultra` is sol's only
differentiator, and GSD rejects it for every model regardless (see below), so no observable output
currently differs by model. The table is per-model, not per-runtime, because Codex declares
capability per model and the sets are free to diverge — the previous single per-runtime assumption
is exactly what went stale and produced this change.

Three consequences:

- **`max` reaches Codex.** It is no longer clamped to `xhigh`. Earlier GSD releases described `max`
  as Anthropic-only; that was accurate when written and Codex has since added it. If you set `max`
  for a Codex agent, your generated `model_reasoning_effort` now says `max` where it previously said
  `xhigh`.
- **`minimal` no longer reaches Codex.** No Codex model advertises it, so it clamps up to `low` —
  the floor every model does advertise. GSD previously emitted `minimal` verbatim, which Codex
  rejects.
- **`ultra` is refused outright**, and is not part of GSD's ladder. See below.

**Every clamp is now visible.** `resolve-execution` reports the level you asked for alongside the
level actually rendered, so a downgrade is legible instead of silent. These are flat keys in the
same result object as `effort_rendered` — there is no nested `effort` object:

```json
{
  "effort_rendered":    "low",
  "effort_requested":   "minimal",
  "effort_clamped":     true,
  "effort_clamp_reason": "requested 'minimal' is not in gpt-5.6-luna's advertised reasoning levels; clamped up to its floor, 'low'."
}
```

**Why `ultra` is rejected rather than clamped.** Codex's own catalog describes `ultra` as *"Maximum
reasoning with automatic task delegation"* — it is a mode switch, not a louder `max`. At `ultra`
Codex enters proactive multi-agent mode and spawns sub-agents on its own initiative, which would run
underneath GSD's orchestration rather than inside it ([#2167](https://github.com/open-gsd/gsd-core/issues/2167)).
GSD refuses it for every model, including `gpt-5.6-sol`, which does advertise it. This is
deliberately stricter than Codex requires: Codex only applies proactive mode to V2 sessions and
never to spawned sub-agents, but GSD writes effort into generated agent files at install time and
cannot know the session source of a future invocation. Clamping `ultra` down to `max` was rejected
as an option — it would silently discard what you actually asked for.

The model-catalog's `reasoning_effort` per-tier hint is a legacy field kept for reference; effort is now config-driven.

**Precedence (highest → lowest):**
1. Invocation override (e.g. `--effort` flag on `resolve-execution`)
2. `effort.agent_overrides[<agent-id>]`
3. `effort.routing_tier_defaults[<light|standard|heavy>]`, **merged per-tier over the
   built-in tier defaults** (`light: low`, `standard: high`, `heavy: xhigh`) — a partial
   block fills its gaps from the built-ins instead of discarding them, and an invalid
   value falls back to that tier's built-in ([#3531](https://github.com/open-gsd/gsd-core/issues/3531))
4. `effort.default`
5. `"high"` (Anthropic Opus 4.8 universal default)

```json
{
  "effort": {
    "default": "high",
    "routing_tier_defaults": {
      "light":    "low",
      "standard": "high",
      "heavy":    "xhigh"
    },
    "agent_overrides": {
      "gsd-planner": "max"
    }
  }
}
```

#### Settings

| Key | Type | Default | Description |
|---|---|---|---|
| `effort.default` | enum | `"high"` | Global fallback effort level. Applies when no tier or agent override matches. |
| `effort.routing_tier_defaults.light` | enum | `"low"` | Effort for light-tier agents (fast mappers/scanners). |
| `effort.routing_tier_defaults.standard` | enum | `"high"` | Effort for standard-tier agents (workhorse agents). |
| `effort.routing_tier_defaults.heavy` | enum | `"xhigh"` | Effort for heavy-tier agents (deep reasoning). |
| `effort.agent_overrides.<agent-id>` | enum | (none) | Per-agent effort override. Beats tier defaults. |

Valid effort values: `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `inherit` ([#3533](https://github.com/open-gsd/gsd-core/issues/3533)).

`inherit` means "follow the session/host default" — it is a declarable choice, not a level:
at install time the agent's `effort:` frontmatter key (claude), `model_reasoning_effort`
pin (Codex `.toml`), or `variant:` frontmatter key (OpenCode) is **omitted** for an agent
resolving to `inherit`; `effort sync` treats
an absent key as the correct in-sync state and strips a present one; no runtime ever receives
the literal. An explicit `inherit` also never escalates on failed attempts — your choice
outranks the automatic ladder.

Where you set `inherit` matters: every GSD agent has a routing tier, and the merged tier
ladder (#3531) answers for tiered agents before `effort.default` is consulted — so a bare
`effort.default: "inherit"` only affects agents **without** a catalog tier. To make tiered
agents follow the session, set `effort.routing_tier_defaults` (per tier, or all three) or the
agent's `agent_overrides` entry to `"inherit"`. `query resolve-execution` shows both views.

`query resolve-execution <agent>` reports two effort views ([#3534](https://github.com/open-gsd/gsd-core/issues/3534)):
`effort` is the **resolved** config-cascade value; `effort_effective` is what the installed
agent will actually run at — read from the installed agent's `effort:` frontmatter for the
claude runtime (`effort_effective_source: "frontmatter"`), reported as `"inherit"` when the
key is absent (`"frontmatter-absent"` — the agent follows the session effort), and equal to
the resolved value with source `"resolved"` when there is no install-time channel or no
agent file to read. `--pick effort` still returns the resolved value.

#### Where effort actually reaches — added in v1.8.0

Effort resolved from the cascade above reaches a runtime through one of two channels.

**Install-time.** The value is baked into the artifacts the installer generates — the
`effort:` frontmatter key on a Claude subagent, `model_reasoning_effort` in a generated
Codex `.toml`. This is fixed at install and changes only on reinstall or sync.

**Invocation-time.** When GSD spawns another CLI as a subprocess — the cross-AI reviewers
in `/gsd-review` — the effort is appended to that CLI's own command line. Whether a host
can receive effort this way is a declared capability (`effortSurface`, ADR-1239), not an
assumption:

| Reviewer CLI | Receives effort as |
|---|---|
| `claude` | `--effort <level>` |
| `opencode` | `--variant <level>` |
| `codex` | `-c model_reasoning_effort=<level>` |

A host whose documentation states no reasoning setting is left **untouched** — no flag is
guessed, and GSD never writes into your own CLI's config file to set one. Levels a given
CLI does not accept are clamped to its nearest supported value (`minimal` → `low` for
Claude, `max` → `xhigh` for Codex), so a cross-provider value never produces an invalid
argument.

Before this, a review run inherited whatever effort happened to be configured in your
personal CLI config, which is why the same project could produce very different review
times on two machines. Setting `effort.default` (or an agent/tier override) now controls
review runs too.

---

### Fast Mode (`fast_mode`) — added in v1.42

> Per-agent fast_mode propagation knob. Added in [#443](https://github.com/open-gsd/gsd-core/issues/443).

Control whether fast_mode is propagated to agent invocations. Only accepts real booleans — string `"true"` is rejected.

**Note:** `fast_mode` is only propagatable via API runtimes (`api` speed:"fast"). Claude Code has no per-subagent fast-mode mechanism — `/fast` is session-level only, so emitting a `fast_mode` frontmatter key on a Claude subagent is a silent no-op. `fast_mode_supported` in `resolve-execution` output tells you if the configured runtime supports it.

**Precedence (highest → lowest):**
1. Invocation override (e.g. `--fast-mode` flag on `resolve-execution`)
2. `fast_mode.agent_overrides[<agent-id>]` (boolean)
3. `fast_mode.routing_tier_defaults[<light|standard|heavy>]` (boolean)
4. `fast_mode.enabled` (boolean)
5. `false`

```json
{
  "fast_mode": {
    "enabled": false,
    "routing_tier_defaults": {
      "light":    true,
      "standard": false,
      "heavy":    false
    },
    "agent_overrides": {}
  }
}
```

#### Settings

| Key | Type | Default | Description |
|---|---|---|---|
| `fast_mode.enabled` | boolean | `false` | Global fast_mode flag. Only honored when no tier/agent override matches. |
| `fast_mode.routing_tier_defaults.light` | boolean | `true` | Fast mode for light-tier agents. |
| `fast_mode.routing_tier_defaults.standard` | boolean | `false` | Fast mode for standard-tier agents. |
| `fast_mode.routing_tier_defaults.heavy` | boolean | `false` | Fast mode for heavy-tier agents. |
| `fast_mode.agent_overrides.<agent-id>` | boolean | (none) | Per-agent fast_mode override. |

---

### Execution Query (`resolve-execution`)

`node gsd-tools.cjs resolve-execution <agent-type> [--effort <level>] [--fast-mode <true|false>] [--attempt <n>]` returns the resolved model, profile, effort and fast-mode for an agent. `effort_requested` is the level asked for before any clamp, `effort_rendered` is what shipped, `effort_clamped` is `true` only when they differ (with `effort_clamp_reason`), and `fast_mode_supported` reports per-agent fast_mode propagation. The flags and the full field list are in [CLI Tools](CLI-TOOLS.md#execution-settings).

---

### Non-Claude Runtimes (Codex, OpenCode, Antigravity CLI, Kilo)

> **Codex CLI minimum supported version: `0.130.0`** (issue [#3562](https://github.com/open-gsd/gsd-core/issues/3562)).
>
> [Codex CLI 0.130.0](https://github.com/openai/codex/releases/tag/rust-v0.130.0) (released 2026-05-08) removed extra-skills-roots discovery via [openai/codex#21485](https://github.com/openai/codex/pull/21485). From this version forward, Codex CLI only scans `~/.codex/skills/<name>/SKILL.md`, `<project>/.codex/skills/`, and registered plugin roots for invocable skills. GSD installs the `$gsd-*` surface as `~/.codex/skills/gsd-<name>/SKILL.md` so commands resolve after a Codex restart. Earlier Codex CLI versions can show a duplicate listing (the legacy extra-roots scan plus the user-root copies) — restart Codex and either upgrade to ≥ 0.130.0 or accept the duplicates until you do.

When GSD is installed for a non-Claude runtime, the installer automatically sets `resolve_model_ids: "omit"` in the shared `~/.gsd/defaults.json`, and records the runtime identity in the install's `.gsd-runtime` marker. The omit acts as a Claude protection — it keeps a Claude session on the same machine from resolving Claude-tier model IDs against a defaults file written for another runtime. A non-Claude session whose install marker names that runtime resolves its own runtime tier map instead (for example `gpt-5.6-*` on Codex), so agents use models the runtime actually has. No additional setup is needed for the default case.

If you want different agents to use different models, use `model_overrides` with fully-qualified model IDs that your runtime recognizes:

```json
{
  "resolve_model_ids": "omit",
  "model_overrides": {
    "gsd-planner": "o3",
    "gsd-executor": "o4-mini",
    "gsd-debugger": "o3",
    "gsd-codebase-mapper": "o4-mini"
  }
}
```

The intent is the same as the Claude profile tiers -- use a stronger model for planning and debugging (where reasoning quality matters most), and a cheaper model for execution and mapping (where the plan already contains the reasoning).

**When to use which approach:**

| Scenario | Setting | Effect |
|----------|---------|--------|
| Non-Claude runtime, single model | `resolve_model_ids: "omit"` (installer default) | Agents resolve the runtime's own tier map (runtime default where the runtime has no map) |
| Non-Claude runtime, tiered models | `resolve_model_ids: "omit"` + `model_overrides` | Named agents use specific models, others resolve from the runtime tier map |
| Claude Code with OpenRouter/local provider | `model_profile: "inherit"` | All agents follow the session model |
| Claude Code with OpenRouter, tiered | `model_profile: "inherit"` + `model_overrides` | Named agents use specific models, others inherit |

**`resolve_model_ids` values:**

| Value | Behavior | Use When |
|-------|----------|----------|
| `false` (default) | Returns Claude aliases (`opus`, `sonnet`, `haiku`) | Claude Code with native Anthropic API |
| `true` | Maps aliases to full Claude model IDs (`claude-opus-4-8`) | Claude Code with API that requires full IDs |
| `"omit"` | A runtime whose descriptor declares native tier aliases (`hostBehaviors.nativeModelAliases` — Claude Code) gets the profile's tier alias (`opus` / `sonnet` / `haiku`); a runtime identified by config, environment, or install marker that has a tier map resolves that map; every other runtime gets an empty string, and spawn sites omit `model=` | Non-Claude runtimes (Codex, OpenCode, Antigravity CLI, Kilo), or mixed-runtime projects that must not carry Claude model IDs |

**`"omit"` on Claude Code.** An explicit project `resolve_model_ids: "omit"` no longer blanks the model; every agent is spawned on its profile tier: `resolve-model gsd-codebase-mapper` under `model_profile: "quality"` returns `{"model":"sonnet",…,"tier":"sonnet"}`, not a blank. A blank `model` would leave the choice to Claude Code — `CLAUDE_CODE_SUBAGENT_MODEL` when it is set, otherwise the session model — so the profile's routing would be lost. Under `"omit"` the tier alias takes precedence over `model_profile_overrides.claude.<tier>` pins and `dynamic_routing.tier_models`, because both name concrete models. With `dynamic_routing` enabled, routing still picks the tier and escalates it on a failed attempt, and the result is that tier's alias (`light` → `haiku`, `standard` → `sonnet`, `heavy` → `opus`), not the `tier_models` value. In that case `model` names the routed tier while `tier` (and `--pick tier`) still reports the profile tier, so the two can differ. `dynamic_routing.provider_escalation` does not swap providers under an applied `"omit"`: the attempt keeps its tier alias. `model_profile: "inherit"` and agents with no catalog entry still resolve to an empty string. A `"omit"` that comes only from the shared `~/.gsd/defaults.json` is ignored on Claude Code, as before.

#### OpenCode 1.x and 2.x

One `opencode` runtime serves OpenCode 1.x and 2.x ([ADR-5331](adr/5331-opencode-v2-support-and-v1-sunset.md)). `GSD_OPENCODE_GENERATION` forces the assumed generation and `GSD_HOOK_RUNTIME` names the executable that starts hook scripts; `review.models.opencode` and `review.effort.opencode` configure the reviewer. OpenCode 1.x is deprecated: bug fixes only until **2026-12-31**. The settings, spawn-argument differences and installed-agent `permission:` behavior are in [How GSD runs on OpenCode](explanation/how-gsd-runs-on-opencode.md).

### The `tier` Field

`node gsd-tools.cjs query resolve-model <agent> --pick tier` returns the tier GSD resolved for that agent, independent of `resolve_model_ids`: `opus` | `sonnet` | `haiku` | `fable` | `inherit` | `unknown`. It is also emitted as a `tier` key in the command's full JSON output.

`tier` is computed above the `resolve_model_ids: "omit"` gate, so it stays meaningful exactly where `model` does not — every runtime without native tier aliases or a tier map (blank under `"omit"`) and any install where the runtime's tier map substitutes a name (e.g. `gpt-5.6-luna` for the haiku tier on Codex).

`tier` accounts for every step that can change which tier runs, including a `model_policy` preset — a preset resolves after the profile tier and can dispatch a different one, so `model_policy: {provider: anthropic, budget: low}` under a `balanced` profile reports `haiku`, not `sonnet`.

**Honesty semantics:** a `model_overrides` pin naming a known alias or a mappable full Claude id reports that alias; a pin to an unmappable raw model id reports `unknown`; a policy-resolved model that maps to no alias — including every non-Claude runtime, where the policy model is passed through verbatim — reports `unknown` rather than falling back to the profile tier; `model_profile: inherit` reports `inherit`; an agent with no catalog entry reports `unknown`. `tier` never guesses, so treat `unknown` and `inherit` as *cannot tell*, never as *adequate*.

**One limit:** a `model_profile_overrides.<runtime>.<tier>` entry that repoints a tier at another tier's model makes `tier` report the tier that was asked for, not the tier of the model that answers.

### Runtime-Aware Profiles (#2517)

When `runtime` is set, profile tiers (`opus`/`sonnet`/`haiku`) resolve to runtime-native model IDs instead of Claude aliases. This lets a single shared `.planning/config.json` work cleanly across Claude and Codex.

`resolve-model` JSON output includes `reasoning_effort` when the runtime tier resolved for the agent (after phase-type overrides) defines a `reasoning_effort`. Runtime adapters may pass that value to child-agent launch calls that support it; runtimes without explicit support omit it.

**Built-in tier maps:**

| Runtime | `opus` | `sonnet` | `haiku` | reasoning_effort |
|---------|--------|----------|---------|------------------|
| `claude` | `claude-opus-4-8` | `claude-sonnet-5` | `claude-haiku-4-5` | (not used) |
| `codex` | `gpt-5.6-sol` | `gpt-5.6-terra` | `gpt-5.6-luna` | `xhigh` / `medium` / `medium` |
| `qwen` | `qwen3-max-2026-01-23` | `qwen3-coder-plus` | `qwen3-coder-next` | (not used) |
| `opencode` | `anthropic/claude-opus-4-8` | `anthropic/claude-sonnet-5` | `anthropic/claude-haiku-4-5` | (not used) |
| `copilot` | `claude-opus-4-8` | `claude-sonnet-5` | `claude-haiku-4-5` | (not used) |
| `hermes` | `anthropic/claude-opus-4-8` | `anthropic/claude-sonnet-5` | `anthropic/claude-haiku-4-5` | (not used) |
| `kilo` | `anthropic/claude-opus-4-8` | `anthropic/claude-sonnet-5` | `anthropic/claude-haiku-4-5` | (not used) |
| `pi` | `claude-opus-4-8` | `claude-sonnet-5` | `claude-haiku-4-5` | (not used) |
| Group B (`cline`, `cursor`, `windsurf` (alias: `devin-desktop`), `augment`, `trae`, `codebuddy`, `antigravity`) | (no built-in default — your runtime handles model selection) | | | |

> **How these model IDs are sourced.** The catalog (`gsd-core/bin/shared/model-catalog.json`) pins each runtime's tier defaults to that provider's current frontier IDs, and may intentionally carry forward-dated IDs ahead of a provider's public docs. To verify an ID is live before changing it, check the provider's own source/API — e.g. Codex: `codex debug models` or the OpenAI Codex models page; Qwen: Alibaba Model Studio model list. Only change an ID that the provider actually rejects — absence from documentation alone is not proof of invalidity.

**Codex example** — one config, tiered models, no large `model_overrides` block:

```json
{
  "runtime": "codex",
  "model_profile": "balanced"
}
```

This resolves `gsd-planner` → `gpt-5.6-sol` (xhigh), `gsd-executor` → `gpt-5.6-terra` (medium), `gsd-codebase-mapper` → `gpt-5.6-luna` (medium). Codex skills pass each resolved `model` and `reasoning_effort` to `spawn_agent` when its visible schema advertises the corresponding field; otherwise they omit the field and inherit the session/static agent configuration.

**Claude example** — pin a tier's generation without giving up tier-based profiles (#4192):

```json
{
  "runtime": "claude",
  "model_profile": "quality",
  "model_profile_overrides": {
    "claude": { "opus": "claude-opus-4-7" }
  }
}
```

On the Claude runtime, tier resolution stays on Claude Code's adaptive tier aliases (`opus` / `sonnet` / `haiku`) unless you override a tier. An override value that names the current tier default collapses back to its alias (the same model in the always-accepted form); any other value — a pinned older generation such as `claude-opus-4-7`, a bare alias repointing the tier, or a non-Anthropic model id — is resolved verbatim, so `resolve-model` reports exactly what the profile pins. Setting `runtime: "claude"` alone (no overrides) changes nothing: aliases resolve exactly as they do with the key absent. `resolve_model_ids: true` remains the global switch for materializing full IDs on every agent.

**Per-runtime overrides** — replace one or more tier defaults:

```json
{
  "runtime": "codex",
  "model_profile": "quality",
  "model_profile_overrides": {
    "codex": {
      "opus": "gpt-5-pro",
      "haiku": { "model": "gpt-5-nano", "reasoning_effort": "low" }
    }
  }
}
```

**Precedence (highest to lowest):**

1. `model_overrides[<agent>]` — explicit per-agent ID always wins.
2. **Runtime-aware tier resolution** (this section) — when `runtime` is set and profile is not `inherit`. On non-Claude runtimes this is the built-in tier map merged with your `model_profile_overrides`; on the Claude runtime it applies only the `model_profile_overrides.claude.<tier>` entry you set (#4192) — never the built-in defaults, so unpinned installs keep resolving aliases.
3. `resolve_model_ids: "omit"` — when the runtime identity (config, environment, or install marker) names a recognized non-Claude runtime, its own tier map applies. Otherwise an explicit project-level `"omit"` yields the profile's tier alias on a runtime with native tier aliases (Claude Code), and an empty string everywhere else.
4. Claude-native default — `model_profile` tier as alias (current default).
5. `inherit` — propagates literal `inherit` for `Task(model="inherit")` semantics.

**Backwards compatibility.** A recognized Codex identity from the environment, project config or install marker resolves through the Codex tier map. An explicit project `resolve_model_ids: "omit"` keeps its existing precedence: a populated non-Claude tier entry can resolve before the omit gate; paths without such an entry follow step 3: the profile tier alias on Claude Code, an empty model elsewhere.

**Unknown runtimes.** If `runtime` is set to a value with no built-in tier map and no `model_profile_overrides[<runtime>]`, GSD falls back to the Claude-alias safe default rather than emit a model ID the runtime cannot accept. To support a new runtime, populate `model_profile_overrides.<runtime>.{opus,sonnet,haiku}` with valid IDs.

### Profile Philosophy

| Profile | Philosophy | When to Use |
|---------|-----------|-------------|
| `quality` | Opus for all decision-making, Sonnet for verification | Quota available, critical architecture work |
| `balanced` | Opus for planning only, Sonnet for everything else | Normal development (default) |
| `budget` | Sonnet for code-writing, Haiku for research/verification | High-volume work, less critical phases |
| `inherit` | All agents use current session model | Dynamic model switching, **non-Anthropic providers** (OpenRouter, local models) |

### Claude Code session advisor (#6208, #4796)

The advisor is a Claude Code setting, not a GSD key. GSD reads it and reports it, and never sets it. On Claude Code, `/gsd-plan-phase`, `/gsd-execute-phase` and `/gsd-debug` print one line at startup when it matters:

- **Advisor set** (any profile; all three commands): names the advisor model, says that every agent the run spawns inherits it and that each advisor call re-sends that agent's full transcript, uncached, and names the off switches (`/advisor off`, `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1`).
- **No advisor set** (`budget` or `balanced` profile; `/gsd-execute-phase` and `/gsd-debug` only): points to ["When it's worth enabling"](../gsd-core/references/model-profiles.md#when-its-worth-enabling) and states the same per-call cost.

GSD reads `advisorModel` from Claude Code's managed, project-local (`.claude/settings.local.json`), project (`.claude/settings.json`) and user (`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json`) settings, in that precedence order. `CLAUDE_CODE_DISABLE_ADVISOR_TOOL` set to anything other than empty, `0` or `false` counts as no advisor. The line never blocks and changes nothing. GSD prints nothing in these cases:

- the runtime is not Claude Code;
- a settings file at or above the winning scope cannot be parsed;
- the winning value is not a model id made of `A-Za-z0-9._:/@-`. GSD never echoes such a value.

An advisor set for one session with `--advisor`, a `--settings` file, and managed settings delivered by MDM or the Windows registry are not visible to GSD. `gsd-tools resolve-model` reports an active advisor as `host_modifiers.advisor` ([CLI tools](CLI-TOOLS.md#model-resolution)).

---

## Model Policy Presets (`model_policy`) — Added in v1.42

> **[#49](https://github.com/open-gsd/gsd-core/issues/49)** — provider-neutral model policy config surface. Resolves before legacy `model_profile_overrides`.

`model_policy` provides a simpler, provider-neutral way to configure model tiers across runtimes. It is the preferred surface for non-Anthropic runtimes where `model_profile_overrides` would require manually knowing the right model IDs. Configure it via `/gsd-settings` → Section 8 (Model Policy).

### Known provider preset

Choose a provider and budget level via the settings workflow; GSD writes the canonical model IDs for that provider/budget combination:

```json
{
  "runtime": "codex",
  "model_policy": {
    "provider": "openai",
    "budget": "medium",
    "high":   "gpt-5.6-sol",
    "medium": "gpt-5.6-terra",
    "low":    "gpt-5.6-luna"
  }
}
```

Known providers: `openai`, `anthropic`, `anthropic-fable`, `google`, `qwen`. Budget levels: `high`, `medium`, `low`. Use `anthropic` to keep the Opus 4.8-backed Claude preset, or `anthropic-fable` to opt into Claude Fable 5 for high-budget top-tier routing. On the default `claude` runtime, policy-resolved model IDs are mapped to Claude Code agent aliases (for example `claude-fable-5` → `fable`); an ID with no corresponding Claude alias emits a warning and falls back to the configured tier.

For advanced per-runtime control, `runtime_tiers` accepts explicit entries using the internal profile tier names (`opus`, `sonnet`, `haiku`):

```json
{
  "runtime": "codex",
  "model_policy": {
    "provider": "openai",
    "runtime_tiers": {
      "codex": {
        "opus":   { "model": "gpt-5.6-sol",        "reasoning_effort": "high" },
        "sonnet": { "model": "gpt-5.6-terra",     "reasoning_effort": "medium" },
        "haiku":  { "model": "gpt-5.6-luna",      "reasoning_effort": "low" }
      }
    }
  }
}
```

### Generic provider (escape hatch)

Use `provider: "generic"` (or `"custom"`) for OpenRouter, LiteLLM, local gateways, or any runtime where you supply exact model IDs. GSD treats model IDs as opaque strings — no prefix inference, no provider-specific defaults:

```json
{
  "runtime": "opencode",
  "model_policy": {
    "provider": "generic",
    "high":   "openrouter/anthropic/claude-opus-4-5",
    "medium": "openrouter/anthropic/claude-sonnet-4-5",
    "low":    "openrouter/anthropic/claude-haiku-4-5"
  }
}
```

### Reasoning effort gating

`reasoning_effort` within a `runtime_tiers` entry is forwarded only to runtimes that declare support for it (currently: `codex`). Any runtime not on the allowlist receives the tier entry without the `reasoning_effort` field — it is silently stripped, never leaked.

### Precedence

`model_policy` resolution sits above `model_profile_overrides` in the resolver:

1. `model_overrides[<agent>]` — per-agent explicit ID (highest)
2. `model_policy.runtime_tiers[<runtime>][<tier>]` — explicit runtime/tier entry
3. `model_policy` flat `high`/`medium`/`low` keys — for `generic`/`custom` provider
4. `model_profile_overrides[<runtime>][<tier>]` — legacy per-runtime override
5. Built-in runtime catalog default
6. `model_profile` tier alias

**Backwards compatibility.** Configs without `model_policy` are unaffected. Existing `model_profile_overrides` blocks continue to work exactly as before.

---

## Environment Variables

The full table is in [Environment variables](reference/environment-variables.md). `GSD_EXIT_CONTRACT` is covered below.

### Exit-code contract (`GSD_EXIT_CONTRACT`)

Which integers GSD's commands exit with is **versioned**, so the meanings can be
sharpened without breaking callers that already depend on today's numbers.

| Version | Behavior |
|---|---|
| `v1` | **Default.** Today's exit codes, unchanged. |
| `v2` | Codes come from the exit-code registry. |

Select `v2` either way — the flag wins when both are given:

```bash
GSD_EXIT_CONTRACT=v2 gsd-tools <command>
gsd-tools <command> --exit-contract=v2
```

An unrecognized value is **rejected**, not silently treated as `v1`. That is
deliberate: a selector that quietly ignores what you asked for is the failure
mode this contract exists to remove.

**What actually differs today.** Only one outcome: a command that ran to
completion and is reporting a condition **through its result payload** rather
than as a process failure. Under `v1` that exits `0` — a long-standing
contract across ~60 call sites, documented in
[`json-errors.md`](json-errors.md), where a caller detects the condition by
inspecting the payload rather than the exit code. Under `v2` it exits a
registered non-zero code instead. Pass or fail, and every other registered
outcome, are identical under both.

Every registered code is non-zero, so switching to `v2` can turn a false green red but never a red green. `v2` is opt-in now and becomes the default at the next major version. The decision is in [ADR-3889](adr/3889-process-exit-contract.md) and the adoption steps are in [Adopt the v2 exit contract](how-to/adopt-the-v2-exit-contract.md).

---

## Global Defaults

Save settings as global defaults for future projects:

**Location:** `$GSD_HOME/.gsd/defaults.json` (`GSD_HOME` defaults to your home directory, so `~/.gsd/defaults.json` when unset)

Every reader and writer of this store resolves its root the same way: `GSD_HOME` when it is set and non-blank, otherwise your home directory. That covers the config loader, the install-time model / tools / effort resolvers, the installer's non-Claude defaults writer, the isolation hooks' runtime fallback, capability staging, and the `/gsd-settings` and `/gsd-new-project` workflows (#5017).

`/gsd-settings` "save as global defaults" merges into this file through `config-save-defaults`: it updates the settings its save step lists and keeps the keys the flow does not manage, such as `model_overrides`, `effort` and `runtime` (#5681). On a runtime with no executor isolation it leaves the worktrees answer out of this file, which other runtimes share.

When `/gsd-new-project`, `config-ensure-section`, or `config-set-model-profile` creates a new `config.json`, it reads global defaults and merges them as the starting configuration. Per-project settings always override globals. The new file of a workstream holds no command setting as `null`. It also leaves out a command of the global defaults that the root `config.json` sets, also when the root value is `null`. A `null` that you give in the choices is still written.

#### Global defaults and API keys

A new project copies from the global file only what is safe in a committed file (#7525). A setting is judged by every name on its path: under a command, script or args name the value must be a plain command (words without `=`, quotes, `$(…)`, credential flags or flag values other than `python -m <module>`, with `&&` between commands), and under a host, URL, URI, endpoint, server, proxy or address name it must be `host[:port]` or `http(s)://host[:port]` with no path other than `/api` and version segments such as `/v1`. Any other string is copied only when GSD knows the setting and the [masking](#search-api-keys) would change nothing in it. A search key, a number under a credential name, an `agent_skills` entry or list that holds a key and a setting whose name holds a key are not copied. Switches, other numbers and `$NAME` / `${NAME}` references are copied. What is not copied stays in the global file, the command names it (`left_in_global_defaults`), and `config-get`, the config loader and the reviewer lanes read it from there. The config loader hands on only the settings GSD knows, except inside the sections it hands on whole (`agent_skills`, `dynamic_routing`, `effort`, `fast_mode`, `granularities`, `model_overrides`, `model_policy`, `model_profile_overrides`, `models`, and `planning` outside a project); `config-get` also finds another one when asked for it by name. Much of it is held back only as a precaution: where the masking finds no key in it, those reads print it as it is. The copy recognizes the listed forms only: a key written without any of them, as a bare value of a setting GSD knows, is copied. Examples are a bare word of a plain command, a one-word flag (`-pK`) and a webhook address under a name that is not one of those above. A string setting of an installed capability that GSD does not ship counts as unknown and stays in the global file. A key you pass in the `config-new-project` argument or set with `config-set` is written. A project created before this change keeps the keys already in its `config.json`. Project creation excludes the shared `runtime` key. A shared `resolve_model_ids: "omit"` is excluded only when the runtime creating the project has native model aliases (currently Claude Code). Every other runtime keeps the shared omit, preserving its existing resolution for unknown agents and the `inherit` profile as well as known agents. Boolean `true`/`false` defaults and any explicit new-project choice, including `"omit"`, are preserved. A shared `workflow.use_worktrees` other than `false` is left out when the project's runtime has no [executor isolation](#executor-isolation-per-runtime), because execution fails closed on `true` there (#5681). An explicit choice of it is kept.

Existing project configs are left unchanged, including a `resolve_model_ids: "omit"` that an older version copied from shared defaults. GSD cannot tell a copied value from an intentional one and honors it as explicit project intent. On Claude Code that omit still yields each known agent's tier alias (#3703), but custom agents resolve to an empty model and `model_profile_overrides.claude` pins and `dynamic_routing` tier models are skipped. To restore them, remove the key or set it to `false` in the project config.

### What a global file can and cannot set at runtime

The global file is the lowest file layer of the precedence ladder, and it merges **per key** ([#4071](https://github.com/open-gsd/gsd-core/issues/4071)):

- **In a directory with no `.planning/` at all**, `$GSD_HOME/.gsd/defaults.json` is the active
  configuration — model resolution reads it directly. `commit_docs`, `subagent_timeout` and the
  workflow toggles in the loader's fixed list (`research` for `workflow.research`) are read under
  either spelling there, flat first (#5681).
- **In a real project (`.planning/config.json` present, even if empty)**, each key the global file
  sets is honored unless the project config sets that key itself. A key the project sets wins on
  collision; an object such as `effort` or `model_overrides` merges field by field; a project
  section that is present but not an object (`null`, a string) still blocks the global value
  beneath it. Settings that may hold an API key, which no new project takes, are covered too,
  so a project finds them although they are kept only in the global file. The other keys covered are the model-resolution set (`model_profile`, `model_overrides`,
  `models`, `dynamic_routing`, `granularity`, `effort`, and the rest of that set). `runtime` is the
  exception: the installer stamps it with whichever runtime installed first, so it names an
  install and never fills in under a project.
- **The install-time effort, model and tool channels** (`effort sync`, the agent installers) merge the
  global defaults store with the project config in the same way, per key.
- **The whole `git.*` namespace is project-scoped and never resolves from the global file**,
  in either directory shape — not `git.base_branch`, not `git.protected_branches`, not
  `git.allow_default_branch_commits`, not
  `git.branching_strategy` or the branch templates. Branch policy is a property of the
  repository, not of the machine, so it is read only from that project's
  `.planning/config.json`. A `git` block in `$GSD_HOME/.gsd/defaults.json` still seeds new projects
  (`/gsd-new-project` copies globals into the new `config.json`), but it never takes effect
  at runtime on its own. It is outside the model-resolution set above.

---

## Observability

The Command Routing Hub emits a structured `DispatchEvent` after every dispatch — including capability commands (`graphify`, `intel`, `audit-uat`, `audit-open`) since #1646. By default, the observability layer writes nothing. When the audit opt-in is on (`GSD_AUDIT=1` or `audit.enabled`, see below), it records each dispatch in the audit file and writes **one structured JSON line to stderr on error**. The opt-in and the file belong to the project of the command.

**Which folder is the project.** `--project-dir` names the project root itself. `--cwd` and the current folder are only start points: GSD walks up from them to the project. In a linked worktree without `.planning/`, this is the project of the main checkout. If there is no project, the start folder is used, and the audit file makes `.planning/` in it.

**Limit.** A command that stops with its own error report writes no audit record and no JSON line. You see only the error text. Examples: `phases list --phase 1 --phase 2`, and `phase add` without a description. A command that the router refuses is recorded. Examples: the unknown subcommand in `phases bogus`, and `phase remove` without a phase number. `phase mvp-mode` and `phase tdd-applicable` write no record, also when they succeed.

### Stderr error format

When the audit opt-in is on and a dispatch fails, one JSON line is emitted to stderr:

```json
{ "traceId": "...", "command": "phases bogus", "timestamp": "...", "kind": "UnknownCommand", "ok": false }
```

The `kind` field matches one of the Hub's error variants: `UnknownCommand`, `InvalidArgs`, `HandlerRefusal`, `HandlerFailure`, `VerificationStatusInvalid` (a verification report whose `status` is outside the closed set), or `LockUnavailable` (a `.planning` lock could not be taken). The `command` field names the command family and the subcommand. The `args` field is absent by default; see [Args redaction](#args-redaction) below.

### Audit trail (opt-in)

Enable the append-only audit file to record every dispatch (success and error):

**Via environment variable:**
```bash
GSD_AUDIT=1 gsd-tools phases list
```

**Via config (`config.audit.enabled`):**
```json
{
  "audit": {
    "enabled": true
  }
}
```

Or set it with `gsd config-set audit.enabled true` — the value must be a boolean. The key is read from the project config (a workstream's own setting wins over the root config's). A malformed workstream config sets no value, so the audit reader inherits the root config's value; `config-get audit.enabled` instead fails with `CONFIG_PARSE_FAILED` for that file. Either source turns the trail on and neither turns the other off: `GSD_AUDIT=0` does not override `audit.enabled: true`.

#### Settings

| Key | Type | Default | Description |
|---|---|---|---|
| `audit.enabled` | boolean | `false` | Opt in to the dispatch audit trail. Strict boolean: only `true` enables it; any other value (including the string `"true"`) leaves it off. Resolved like `config-get audit.enabled` — the scoped config wins, the root key is inherited under `GSD_WORKSTREAM`. `GSD_AUDIT=1` enables the trail independently. |

**Audit file location:** `.planning/.gsd-trace.jsonl`

**The audit file and git.** At each record, GSD adds the audit file to the `info/exclude` file of the repository, if the entry is not there. A copy that git already tracks stays tracked. To remove it from git, run `git rm --cached .planning/.gsd-trace.jsonl`. One gap stays: after `git init`, a commit before the next recorded command can pick up an older audit file. A `.gitignore` rule such as `!.planning/**` ranks above `info/exclude`, and then a commit can pick up the file. If GSD cannot write `info/exclude`, the command continues and the file is not excluded. For what this means for arguments, see [Args redaction](#args-redaction).

If the audit file is a symbolic link, or is not a regular file, GSD does not write it. It writes a warning to stderr, and the command continues. The `.planning/` folder can be a symbolic link.

Each line is a full `DispatchEvent` JSON object containing both `traceId` (a unique UUID v4 per dispatch) and `parentTraceId` (present when a caller passes `req.parentTraceId` into `Hub.dispatch`). A future init-composer (Phase 2) will wire `parentTraceId` automatically so that all child dispatches of a single top-level invocation share a common parent; until then, leaf dispatches emit `parentTraceId: undefined`. You can correlate child events to a parent by filtering the audit file on `parentTraceId === <rootTraceId>`. The file is append-only and never truncated; rotate or remove it manually when desired. `parentTraceId` must be a canonical UUID v4 (RFC 4122, format `xxxxxxxx-xxxx-4xxx-[89ab]xxx-xxxxxxxxxxxx`); values that do not match this format are silently dropped from the emitted event and will not appear in audit output.

### Args redaction

By default, command args are **omitted** from all emitted events (both stderr errors and the audit file). To include the arguments as typed:

```bash
GSD_AUDIT_ARGS=1 GSD_AUDIT=1 gsd-tools phases list --type plans
```

The `args` field of the record holds the words after the subcommand (here `["--type", "plans"]`). Only the value `1` sets the field. The global options, for example `--cwd` and `--project-dir`, are not in `args`.

Without the variable, a record of an error can still quote a typed word in its `message`, `arg` or `reason` field. An unknown subcommand is also in the `command` field.

The words are stored as typed. If a word is a password, a token or another secret, the record holds that secret. Set the variable only when the audit file and stderr can safely hold these words.

**When the audit file gets no arguments.** In a git repository, GSD writes `args` to the audit file only if git ignores the file. If git does not ignore it (a `.gitignore` rule takes it back, or git tracks it), or git cannot answer, GSD writes the record without `args` and prints one warning on stderr. The stderr error line keeps its `args`, because git does not store it. Outside a git repository the audit file keeps `args`. A record without `args` can still quote a typed word in `message`, `arg`, `reason` or `command`.

`GSD_AUDIT_ARGS` applies to both the stderr error line and the audit file, with the limit above for the audit file.

---

## Related

- [Commands](COMMANDS.md)
- [Configure model profiles](how-to/configure-model-profiles.md)
- [STATE.md schema](reference/state-md.md)
- [Docs index](README.md)
