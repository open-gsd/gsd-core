---
id: 4030
title: Typed Phase Context for Lifecycle Hooks
group: v1.7.0 Features
---

**Purpose:** a capability hook fired at a phase-scoped loop point knew the
point and the project directory, but not which phase the invocation was
*for*. The envelope from `gsd_run loop render-hooks <point>` carried
`{point, activeHooks, rendered, warnings?}` and nothing else, so a
phase-scoped extension had to infer the phase from `STATE.current_phase`
or from artifact order and mtimes. Those disagree with the invocation
whenever one phase is planned or verified while another is still
executing — `STATE.current_phase` is project lifecycle status, not a claim
about what this call is scoped to.

**`loop render-hooks` accepts `--phase <token>` and returns a typed
`context`.** The envelope gains an additive, optional member:

```json
{ "point": "plan:pre", "activeHooks": [], "rendered": "...",
  "context": { "phase": "05", "phaseDir": ".planning/phases/05-widgets" } }
```

`context` is **authoritative for task-local phase identity** — a capability
must prefer it over `STATE.current_phase` or artifact inference when both
are available. Every phase-scoped call site now passes the phase it is
operating on, across `plan-phase.md`, `execute-phase.md`,
`execute-phase/steps/verify-phase-goal.md`, `verify-work.md`, `secure-phase.md`,
`validate-phase.md`, `discuss-phase.md`, `autonomous.md`,
and `autonomous-ui-design-contract.md`, and
`gsd-core/references/loop-hook-dispatch.md` tells every `step` dispatch how to
project it onto the unit it invokes (`gate` and `contribution` dispatch do not
project it).

**The resolver derives the directory; a supplied one is only ever a check.**
`--phase` takes the bare token every workflow already holds (`"05"`,
including decimal phases like `"07.5"`), and `phaseDir` is whatever on-disk
directory `guardedFindPhase` matched. Path traversal and absolute-path
substitution therefore have no input to travel through; a symlinked
`.planning/phases` parent that leaves the planning root (the realpath of `.planning`, so an
external `.planning` store still works) is realpath-confined and omits `context` with a warning.
Resolution goes through the same `project_code` foreign-prefix guard `init.*`
applies, so a token like `OTHER-05` does not resolve to this project's
Phase 5.

`--phase-dir <dir>` is accepted alongside `--phase` and compared against that
resolution. Any spelling of the same directory matches — relative, absolute or
`./`-prefixed — since sibling commands take absolute paths too; anything naming
a *different* directory omits `context` with a warning quoting both, and
`--phase-dir` without `--phase` omits `context` with a warning. The emitted `phaseDir` is always the
locator's, never the supplied string. This catches the mismatch a containment
check cannot: `--phase 05 --phase-dir .planning/phases/07-other` names two
different phases that are *both* inside the project.

**Contract at the edges:**
- Omitting `--phase` reproduces the previous envelope exactly — no
  `context` key appears and no fallback phase is invented.
- A token that matches no phase directory, matches more than one, matches
  only an archived milestone's phase, resolves outside `.planning/phases`, or
  carries a foreign project-code prefix, is not a safe token, or meets an unusable
  `.planning/config.json` omits `context`, appends to the existing `warnings` array and sets the
  envelope's typed `phaseDrop` code. `--phase` degrades; it never fails a render. A
  `ref.command` handler keeps the host's `${PHASE_NUMBER}` for the four drops that come from
  project state (`UNRESOLVED`, `ARCHIVED`, `AMBIGUOUS`, `CONFIG_FAULT`) and gets none for the rest.
  The handler also receives the `--ws` of the render call, when that call has one.
- `ship:pre`/`ship:post` are not given `--phase` by this change (`ship.md`
  resolves its own phase argument); `audit-milestone.md`, `quick.md`,
  `quick-batch` and the code-review reviewer lane hold no phase to pass either.
