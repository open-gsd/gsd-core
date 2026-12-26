**If `--auto` flag present OR `AUTO_MODE` is true:**

Display banner:
```text
### GSD ► AUTO-ADVANCING TO PLAN

Context captured (assumptions mode). Launching plan-phase...
```

This file is Read, not textually substituted: write the parent command's original argument string in place of `$ARGUMENTS`, so `--ws` reaches plan-phase.

```bash
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
GSD_WS=$(echo " $GSD_ARGS" | sed -nE 's/.* --ws( +|=)["'\'']?([A-Za-z0-9][A-Za-z0-9._-]*).*/--ws \2/p' | head -1)
printf '%s\n' "$GSD_WS"
```

Launch: `Skill(skill="gsd-plan-phase", args="${PHASE} --auto${GSD_WS:+ ${GSD_WS}}")`

Handle return: PHASE COMPLETE / PLANNING COMPLETE / PLANNING STOPPED / INCONCLUSIVE / GAPS FOUND / EXECUTION STOPPED
(identical handling to discuss-phase.md auto_advance step)
