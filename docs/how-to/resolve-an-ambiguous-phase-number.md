# How to resolve an ambiguous phase number

**Goal:** Make a phase number that matches more than one directory resolve to exactly one again, so phase commands act on it instead of reporting it as not found.

**Prerequisites:** a GSD project with `.planning/phases/`. You ran a phase command and it reported the phase as not found, or an `init` phase verb reported `phase_found: false` with `ambiguous_matches`.

GSD refuses to guess between directories that share a number (ADR-7241). Commands such as `phase list-plans`, `phase complete` and `scaffold` report the phase as not found. The `init` phase verbs and `find-phase` list the candidates in `ambiguous_matches`.

---

## 1. List the directories that share the number

```bash
node gsd-tools.cjs init plan-phase 1
```

Look for these keys in the output:

```json
{
  "phase_found": false,
  "phase_dir": null,
  "ambiguous_matches": ["01-alpha", "01-beta"]
}
```

Directory names are listed when the matches are active phases in `.planning/phases/`. Project-relative paths are listed when the matches are milestone archives (step 3).

## 2. Keep one active directory per phase number

Decide which directory is phase 1. Then do one of these with the other one:

- **It belongs to another phase.** Rename it to that phase's number, for example `git mv .planning/phases/01-beta .planning/phases/02-beta`. Check that `.planning/ROADMAP.md` lists it under that number.
- **It is a stray copy.** Delete it after you check it holds nothing you need.

Run the command from step 1 again. It now reports `phase_found: true` and the `phase_dir` you kept.

## 3. If the matches are milestone archives

The matches are paths under `.planning/milestones/` when the number has no active directory and more than one archive holds it. GSD no longer picks the newest archive for you.

- If the phase is in the current `.planning/ROADMAP.md`, GSD treats it as a phase not created yet, whatever the archives hold. Plan it as a new phase.
- Otherwise, name the milestone whose phase you want:

  ```bash
  node gsd-tools.cjs find-phase 1 --milestone 1.0
  ```

  The `directory` field is that milestone's own phase. A workstream archive (`milestones/ws-*/phases/`) carries no version, so read one by the path that `ambiguous_matches` lists.

## Related

- [CLI tools reference: which directory `find-phase` names, and phase resolution in the phase verbs](../CLI-TOOLS.md)
- [ADR-7241: one phase-resolution owner](../adr/7241-phase-resolution-owner.md)
