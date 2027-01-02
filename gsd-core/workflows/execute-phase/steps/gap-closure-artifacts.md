Apply response_language to all user-facing prose — narration between tool calls, status updates, progress notes, and findings included; preserve code, paths, and identifiers.

<step name="close_parent_artifacts">
From the caller: the phase number. Write it for `{phase_number}`.

**For decimal/polish phases only (X.Y pattern):** Close the feedback loop by resolving parent UAT and debug artifacts.

**Skip if** phase number has no decimal (e.g., `3`, `04`) — only applies to gap-closure phases like `4.1`, `03.1`.

**1. Derive the parent phase:** `{parent_phase}` is the part of the phase number before the first dot (`4.1` gives `4`).

**2. Find parent UAT file:**

Write the run id of the caller for `{run}`.

```bash
gsd_run query find-phase "{parent_phase}" --raw --run {run} || exit
```

The call prints the folder of the parent phase, or nothing when there is no such phase. Find the `*-UAT.md` file in that folder.

**If no parent UAT found:** Skip this step (gap-closure may have been triggered by VERIFICATION.md instead).

**3. Update UAT gap statuses:**

Read the parent UAT file's `## Gaps` section. For each gap entry with `status: failed`:
- Update to `status: resolved`

**4. Update UAT frontmatter:**

If all gaps now have `status: resolved`:
- Update frontmatter `status: diagnosed` → `status: resolved`
- Update frontmatter `updated:` timestamp

**5. Resolve referenced debug sessions:**

For each gap that has a `debug_session:` field:
- Read the debug session file
- Update frontmatter `status:` → `resolved`
- Update frontmatter `updated:` timestamp
- Move to resolved directory:
```bash
mkdir -p .planning/debug/resolved
mv .planning/debug/{slug}.md .planning/debug/resolved/
```

**6. Commit updated artifacts:** `{debug_files}` is `.planning/debug/resolved/{slug}.md` for each session that step 5 moved, or nothing.

```bash
PARENT_DIR=$(gsd_run query find-phase "{parent_phase}" --raw --run {run}) || exit
: "${PARENT_DIR:?}"
gsd_run query commit "docs(phase-{parent_phase}): resolve UAT gaps and debug sessions after {phase_number} gap closure" --run {run} --files "$PARENT_DIR"/*-UAT.md {debug_files}
```
</step>
