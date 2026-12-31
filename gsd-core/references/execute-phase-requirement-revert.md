**Revert this phase's own requirement IDs out of `Complete` before rendering the gap report (#2388).** A shared requirement ID can already read `Complete` at this point (its first-declaring plan finished before this verification ran) — a `gaps_found` verdict must not leave that premature `Complete` sitting in REQUIREMENTS.md. Scoped strictly to `PHASE_REQ_IDS` (this phase's own citations from `init.execute-phase`), so another phase's `Complete` row is never touched:

`{phase_req_ids}` is `phase_req_ids` of the `init.execute-phase` answer. Each ID must match
`^[A-Za-z0-9][A-Za-z0-9._-]*$`, else leave that ID out. When no ID is left, run neither block. A failed call stops.

```bash
gsd_run query requirements.revert-phase {phase_req_ids} --run {run}
```

`{requirements_path}` is `requirements_path` of the same answer.

```bash
gsd_run query commit "docs(phase-{X}): revert premature Complete requirements after gaps found" --run {run} --files "{requirements_path}"
```
