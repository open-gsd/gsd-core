# TDD-applicability resolution (#4266/#4272)

Run for each plan, immediately after executor routing and before composing
that plan's `Agent()` prompt in step 3. Resolves whether this dispatch is TDD
— fail closed, do not guess.

## Resolution

Write the run id for `{run}`. The run gives the workstream and `--tdd` to the verb.

```bash
TDD_APPLICABLE_RAW=$(gsd_run query phase.tdd-applicable "@run:phase_dir/{plan_file}" --pick applicable --run {run})
TDD_APPLICABLE_RC=$?
if [ $TDD_APPLICABLE_RC -ne 0 ] || { [ "$TDD_APPLICABLE_RAW" != "true" ] && [ "$TDD_APPLICABLE_RAW" != "false" ]; }; then
  echo "FATAL: could not resolve TDD-applicability for plan {plan_number} — 'gsd_run query phase.tdd-applicable' failed or answered neither true nor false. Refusing to guess whether this dispatch needs the TDD procedure. Halting." >&2
  exit 1
fi
TDD_APPLICABLE="$TDD_APPLICABLE_RAW"
```

## Pre-dispatch check (MANDATORY)

Before calling Agent(), confirm every `${...}` conditional in the prompt below
(`TDD_APPLICABLE`, `CONTEXT_WINDOW`, `AGENT_SKILLS`) was resolved to concrete
text for THIS plan. If any marker's value was not computed, HALT — do not
dispatch a prompt containing literal `${...}` template syntax (#4266).
