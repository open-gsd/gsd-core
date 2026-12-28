# How to set up cross-AI review

**Goal:** Configure which AI reviewers participate in plan review, run a review of a planned phase, and use the feedback to converge on a plan with no HIGH-severity concerns.

**Prerequisites:** The phase has been planned (`{phase}-PLAN.md` files exist in `.planning/phases/`). At least one external AI CLI is installed and authenticated.

---

## Decide which reviewers to use

GSD Core can route review requests to any combination of: Claude (separate session), Codex CLI, CodeRabbit, OpenCode, Qwen Code, Cursor, Antigravity CLI, Ollama, LM Studio, llama.cpp, and Kimi Code.

Each of those is a reviewer lane that ships with GSD, and `/gsd-review` selects from them. A lane installed from a capability runs through `/gsd-code-review <phase> --<flag>` instead — see [Ship a reviewer lane in your capability](ship-a-reviewer-lane.md). To see which lanes your installation has loaded, run `gsd-tools review-lane sections`.

Each reviewer that runs reviews independently; all of them except CodeRabbit (which reviews your working-tree diff) get the same structured prompt built from your `PLAN.md` files. Because different models have different blind spots, multi-reviewer consensus catches more issues than any single reviewer.

**If you have no external CLIs installed yet**, install at least one:

```bash
# Antigravity CLI (free with Google credentials)
curl -fsSL https://antigravity.google/cli/install.sh | bash

# Codex CLI
npm install -g @openai/codex
```

---

## Set default reviewers (optional)

By default, `/gsd-review` runs all detected CLIs. To pin a subset as project defaults:

```bash
/gsd-config --integrations
```

The integrations wizard covers API keys, code-review CLI routing, and the `review.default_reviewers` list. Set the list to the reviewers you want as the no-flag default — for example `["codex","claude"]`.

Alternatively, set it directly with `gsd-tools`:

```bash
gsd config-set review.default_reviewers '["codex","claude"]'
```

For the full integration settings schema (API keys, model overrides per reviewer, local server host addresses), see [Configuration](../CONFIGURATION.md).

If you need multiple independent reviewer voices from the same adapter, configure `review.reviewer_instances` and add those instance names to `review.default_reviewers`. Instance names run only through `review.default_reviewers`; they are not valid `/gsd-review` flags. See [Reviewer instances](../CONFIGURATION.md#reviewer-instances-for-gsd-review-1517) for the schema.

---

## Run a review

### Standard review (uses your configured defaults or all detected CLIs)

```bash
/gsd-review --phase 3
```

GSD invokes each reviewer in sequence, collects structured feedback (Summary, Strengths, Concerns at HIGH/MEDIUM/LOW, Suggestions, Risk Assessment), and writes the combined output to `.planning/phases/03-.../03-REVIEWS.md`.

### Select a single reviewer for a one-off run

```bash
/gsd-review --phase 3 --agy
/gsd-review --phase 3 --codex
/gsd-review --phase 3 --cursor
```

Any explicit flag overrides both the `--all` default and `review.default_reviewers` for that run.

### Run every available reviewer

```bash
/gsd-review --phase 3 --all
```

`--all` always overrides config and runs the full detected set, including any configured local model servers (Ollama, LM Studio, llama.cpp). Reviewers still run one at a time unless `review.parallel_lanes` is `true`.

### Local model server reviewers

If you run Ollama or LM Studio locally, they are included automatically with `--all` when the server is reachable. You can also target them explicitly:

```bash
/gsd-review --phase 3 --ollama
/gsd-review --phase 3 --lm-studio
```

Configure the host addresses and model selection under `review.*` keys via `/gsd-config --integrations` if the defaults (`localhost:11434` / `localhost:1234`) do not apply.

### Review only some of the phase's plans

After gap-closure planning adds plans to a phase whose first plans already ran, review only the new ones:

```bash
/gsd-review --phase 3 --gaps               # gap-closure plans only
/gsd-review --phase 3 --gaps --unexecuted  # gap-closure plans that have not run yet
/gsd-review --phase 3 --plans 07,08        # named plans (full id 03-07, or 07)
```

Only the selected plans go into the prompt, so the reviewers do not spend their context on work that is already done. If an id matches no plan, or matches two, or a filter leaves no plan, the run stops before any reviewer starts and prints the phase's plan ids. Pick from that list and run again.

A scoped run keeps the findings for the plans it did not review. `REVIEWS.md` gets this cycle's reviews first, then a `## Prior Review Cycles` section that holds the previous file verbatim, keeping the newest earlier cycles whose review text totals at most 1 MiB (older cycles are counted in one line and stay in git history), quoted as data about earlier cycles. A run with no scope flag reviews every plan and starts the file fresh.

---

## Read the review output

The `{padded_phase}-REVIEWS.md` file contains:

- Individual reviews from each reviewer with severity-classified concerns
- A **Consensus Summary** section that synthesises concerns raised by two or more reviewers — start here for the highest-priority signal
- A **Divergent Views** section for areas where reviewers disagreed
- `models:` and `model_sources:` frontmatter maps — the resolved model each reviewer actually ran under, and how that value was determined

### Which model produced a review

Compare two reviewers' verdicts only after checking what actually produced each one — `models:` in the frontmatter gives the model per reviewer, and `model_sources:` gives the mechanism that recovered it.

If a reviewer's entry reads `unknown` and the lane has a model key, set that key and rerun (the key suffix is not always the lane's slug — Antigravity's is `review.models.agy`). See [Code-review CLI routing](../CONFIGURATION.md#code-review-cli-routing) for the full key table.

Some `unknown` values are expected, not a bug to chase: lanes that declare no model key (`qwen`, `coderabbit`), and any lane whose CLI didn't disclose one on this run. `pinned` is a certain value; `banner` and `transcript` are recovered from third-party CLI output and can degrade to `unknown` after an upstream release changes that output.

A `models:` entry like `gpt-5.6-sol (reasoning=high)` is not a formatting quirk: the `(reasoning=<level>)` suffix is the reasoning effort GSD rendered onto that lane's command line, not the CLI's own default; see [Reviewer lane reasoning effort](../CONFIGURATION.md#reviewer-lane-reasoning-effort-revieweffort-4255).

---

## Incorporate feedback into the plan

Once you have reviewed the output, replan incorporating the feedback:

```bash
/gsd-plan-phase 3 --reviews
```

The planner reads `REVIEWS.md` and adjusts the plans to address the concerns before saving.

After a scoped review, the current cycle's findings replace the prior-cycle findings for the plans it lists in `plans_reviewed`. For every other plan, the newest prior cycle that reviewed it still counts.

---

## Automate the plan–review–replan loop

For phases where you want to iterate until all HIGH-severity concerns are resolved, use the convergence loop:

```bash
/gsd-plan-review-convergence 3
```

This runs `plan-phase → review → replan → re-review` up to three cycles (default). The loop exits when the HIGH-concern count reaches zero.

### Convergence with a specific reviewer

```bash
/gsd-plan-review-convergence 3 --codex
/gsd-plan-review-convergence 3 --agy
```

### Convergence with all reviewers and a higher cycle cap

```bash
/gsd-plan-review-convergence 3 --all --max-cycles 5
```

**Stall detection:** if the HIGH-concern count is not decreasing across cycles, GSD warns you. When the cycle cap is reached with open HIGH concerns, an escalation gate asks whether to proceed or review manually.

---

## Conditionals: which reviewers to choose

| Situation | Recommended approach |
|-----------|---------------------|
| You have Antigravity already installed | `--agy` is always a good starting reviewer |
| You want free multi-reviewer coverage | `--agy` (Google credentials) + `--claude` |
| Your project is OpenAI-heavy | add `--codex` for an OpenAI-model perspective |
| You want GitHub Copilot's model | add `--opencode` |
| You want to avoid API costs entirely | configure Ollama with a local model and use `--ollama` |
| You need maximum coverage before a release | `/gsd-plan-review-convergence N --all` |
| You're iterating quickly and want fast feedback | pick one CLI: `/gsd-review --phase N --agy` |

---

## Related

- [Verify and ship](verify-and-ship.md)
- [Ship a reviewer lane in your capability](ship-a-reviewer-lane.md) — add a reviewer GSD does not ship with, by declaring it in a capability manifest
- [Configuration](../CONFIGURATION.md)
- [Commands](../COMMANDS.md)
- [docs index](../README.md)
