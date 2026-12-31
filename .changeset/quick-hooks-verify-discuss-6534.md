---
type: Added
pr: 6534
---
**Capability hooks run in the discussion and the verification of a `/gsd-quick` task** — a hook that lists `"quick"` in `executionContexts` can now declare four more points. With `--discuss`, steps and gates run at `discuss:pre` and `discuss:post`. With `--validate`, they run at `verify:pre` and, only after a `passed` verification, at `verify:post`. `--full` sets both flags. Contributions at `discuss:pre` and `verify:pre` go into the context of the quick orchestrator, never into the prompt of the verifier. The validator refuses a contribution at `discuss:post` or `verify:post` that lists `"quick"`. Its warning about a `query` gate names the flag that the point needs. After "All clear", `discuss:post` still runs, and no `CONTEXT.md` exists then. Hooks without the field run exactly where they did before. (#6534)
