# Agent-Teams Check (#1355)

Run before spawning the researcher. It prints a warning to stderr when Claude Code agent-teams is active. An active agent-teams state never blocks. A failed status call stops the block.

Start every shell that uses `GSD_WS` with its `GSD_WS="…"` assignment: `--ws <name>` when this run's arguments or your prompt name a workstream and the whole name matches `^[A-Za-z0-9][A-Za-z0-9._-]*$`, empty only when neither names one; otherwise stop.

```bash
: "${GSD_WS?}"
TEAMS_ACTIVE=$(gsd_run query teams-status --pick active ${GSD_WS:+--ws=${GSD_WS##* }}) || exit
if [ "$TEAMS_ACTIVE" = "true" ]; then
  echo "⚠️  CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS detected. GSD's multi-agent orchestration is not validated under claude-code agent-teams and may stall (a subagent's completion can fail to route to the orchestrator). Recommend disabling agent-teams for GSD workflows. See https://github.com/open-gsd/gsd-core/issues/1355" >&2
fi
```
