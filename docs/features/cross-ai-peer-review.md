---
id: 42
title: Cross-AI Peer Review
group: v1.27 Features
---

**Command:** `/gsd-review --phase N [--claude] [--codex] [--coderabbit] [--opencode] [--qwen] [--cursor] [--agy] [--antigravity] [--ollama] [--lm-studio] [--llama-cpp] [--kimi-code] [--all] [--plans <id,...> | --gaps | --unexecuted]`

**Purpose:** Invoke external AI CLIs (Claude, Codex, CodeRabbit, OpenCode, Qwen Code, Cursor, Antigravity, Kimi Code) and local OpenAI-compatible servers (Ollama, LM Studio, llama.cpp) to independently review phase plans. Produces structured REVIEWS.md with per-reviewer feedback.

Each reviewer is a **declared lane**: its binary, prompt and output channels, timeout, availability probe, and empty-output policy come from a capability manifest rather than hand-written per-CLI logic, so a reviewer can be shipped as an installable capability instead of a core change.

**Requirements:**
- REQ-REVIEW-01: System MUST detect available AI CLIs on the system
- REQ-REVIEW-02: System MUST build a structured review prompt from phase plans
- REQ-REVIEW-03: System MUST invoke each selected CLI independently
- REQ-REVIEW-04: System MUST collect responses and produce `REVIEWS.md`
- REQ-REVIEW-05: Reviews MUST be consumable by `/gsd-plan-phase --reviews`
- REQ-REVIEW-06: System MUST support project-level no-flag defaults via `review.default_reviewers`
- REQ-REVIEW-07: Reviewer precedence MUST be explicit flags > `--all` > `review.default_reviewers` > all detected reviewers
- REQ-REVIEW-11: `--plans <id,...>`, `--gaps` and `--unexecuted` MUST limit the prompt to the selected plans; an unknown or ambiguous id, or an empty selection, MUST stop the run before any reviewer is dispatched (#4863)
- REQ-REVIEW-12: A scoped run MUST keep the previous `REVIEWS.md` under `## Prior Review Cycles`, newest cycles first while their review text totals at most 1 MiB, with older cycles counted in one line naming the plan ids only they reviewed, and MUST mark the carried text as quoted data; a run with no scope flag MUST review every live plan (#4863)

**Produces:** `{phase}-REVIEWS.md` — Per-reviewer structured feedback

**User configuration note:**
- Set `review.default_reviewers` in `.planning/config.json` (or via `gsd config-set`) to control no-flag `/gsd-review` fan-out.
- `review.default_reviewers` may include configured `review.reviewer_instances` names; each instance runs as an independent reviewer identity backed by its configured adapter/model. Instance names are not CLI flags.
- Use `--all` for a full pre-merge sweep without changing project defaults.
- Every prompt-fed lane has a prompt cap: an explicit `review.max_prompt_tokens*` value, or else 65% of the lane's context window. `claude`, `codex`, `qwen` and `kimi-code` declare a window; set `review.context_window_tokens.<slug>` for the others or for a larger pinned model. A lane whose prompt is over its cap is **refused** with reason `prompt_exceeds_context`, never trimmed. See [Prompt budgets for reviewer lanes](../CONFIGURATION.md#prompt-budgets-for-reviewer-lanes) in CONFIGURATION.md.

The reason a lane refuses an over-window prompt instead of trimming it (#4559) is in [Cross-AI review design decisions](explanation/cross-ai-review-decisions.md#why-a-lane-refuses-instead-of-trimming-4559).

The reason each review records the model that produced it (#2295) is in [Cross-AI review design decisions](explanation/cross-ai-review-decisions.md#why-the-review-records-which-model-produced-it-2295).
