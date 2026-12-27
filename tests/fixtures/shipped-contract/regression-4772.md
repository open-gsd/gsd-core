# #4772: a workflow call that drops the workstream (execute-phase.md before #5147)

```bash
INIT=$(gsd_run query init.execute-phase "${PHASE_ARG}" $WAVE_PARAM)
AGENT_SKILLS=$(gsd_run query agent-skills gsd-executor)
```

`/gsd:verify-work {X} ${GSD_WS}`
