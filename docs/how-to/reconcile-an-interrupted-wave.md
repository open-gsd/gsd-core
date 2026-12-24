# How to reconcile an interrupted wave

**Goal:** Discover and reconcile in-flight wave manifests left behind by an interrupted `/gsd-execute-phase` wave run, clean up residual executor worktrees, and unblock subsequent wave execution.

**Prerequisites:** GSD Core installed and an active project using worktree-isolated wave execution.

---

## Step 1 — Recognize the blocked condition

When a wave run is interrupted before cleanup completes, subsequent `/gsd-execute-phase` invocations fail closed before dispatching new worktrees:

```text
BLOCKED: pre-existing wave manifest found at /absolute/path/to/.planning/phases/01-foundation/wave-1-manifest.json from an earlier/interrupted run. Confirm no worker or other session owns this wave before reconciling with: gsd_run query worktree.cleanup-wave --manifest "/absolute/path/to/.planning/phases/01-foundation/wave-1-manifest.json". If cleanup reports empty_manifest, inspect the wave worktrees before retrying with --allow-empty. If it reports invalid_manifest_json, preserve the file and reconcile the worktrees manually.
```

Execution halts immediately with exit code 1 to protect existing worktree records from truncation or accidental orphan state.

---

## Step 2 — Discover active wave manifests

To locate in-flight wave manifests left in a phase directory:

```bash
# Via gsd_run (or node gsd-tools.cjs):
gsd_run query worktree.manifest-path --phase <phase-id>

# Or by phase directory:
gsd_run query worktree.manifest-path --phase-dir .planning/phases/<phase-dir>
```

To output bare file paths for scripting or assignment:

```bash
gsd_run query worktree.manifest-path --phase <phase-id> --raw
```

---

## Step 3 — Reconcile and clean up the interrupted wave

First confirm that no worker or other orchestrator is still running this wave. On the orchestrator-worktree backend, inspect `worktree.worker-status`; wait for live workers and reconcile completed workers from their persisted evidence. If the current session only lost its shell variable, restore the owned manifest using `worktree.manifest-path --phase-dir <dir> --wave N --raw` instead of cleaning it up. Only for a confirmed stopped wave, run `cleanup-wave` **from the orchestrator's checkout, on the branch the wave was started from** — `cleanup-wave` merges into whatever branch is currently checked out and does not read `orchestrator_root`:

```bash
gsd_run query worktree.cleanup-wave --manifest "<manifest-path>"
```

*(Direct CLI equivalent: `node gsd-tools.cjs worktree cleanup-wave --manifest "<manifest-path>"`)*

`cleanup-wave` reconciles executor worktrees, removes finished worktrees, and unlinks the manifest file upon successful completion (`manifest_unlinked: true`).

**If `cleanup-wave` blocks:** When worktree branches conflict, contain uncommitted modifications, or residual worktrees fail to remove, `cleanup-wave` exits non-zero and retains the manifest on disk for investigation. Once the underlying blocking condition is addressed, rerun `cleanup-wave`. It skips entries that a previous cleanup pass marked `merged: true` whose directories, Git registrations, and branch refs are already gone, then removes the manifest once all entries are reconciled. Unmarked missing entries block as `branch_mismatch` and keep the manifest.

**Agents the manifest does not list:** A harness executor that had not returned its metadata may not be recorded; orchestrator-managed workers are recorded before launch. `cleanup-wave` does not touch its worktree or branch. Check for leftovers before and after cleanup:

```bash
git branch --list 'worktree-agent-*'
git worktree list
```

Merge or keep any work you find, then remove the worktree with `git worktree remove "<path>"`.

---

## Step 4 — Resume execution

Once `cleanup-wave` reports success and unlinks the manifest, re-run `/gsd-execute-phase`. Execution will proceed without blocking.

---

## Troubleshooting

- **`FATAL: wave manifest at <path> is tracked by git` (`manifest_tracked_in_git`):**
  Wave manifests must be ephemeral and untracked. Untrack the manifest:
  ```bash
  git rm --cached "<path-to-manifest>"
  # Verify only the intended deletion is staged before committing.
  git diff --cached --stat
  git commit -m "Untrack ephemeral wave manifest"
  ```
- **`FATAL: cannot resolve wave number before worktree dispatch`:**
  Occurs when neither `CURRENT_WAVE` nor incomplete plans with a defined wave could be resolved from `.planning/phases/`, or the resolved wave is outside `1..999`. Set `CURRENT_WAVE=<N>` explicitly or ensure phase plans carry valid `wave: <N>` frontmatter.
- **`empty_manifest`:**
  The manifest records no worktree, usually because the wave was interrupted before any executor was recorded. `cleanup-wave` refuses it so a failed recording is never mistaken for a clean wave. Check `git branch --list 'worktree-agent-*'` and `git worktree list`, merge or keep that work, then remove the manifest:
  ```bash
  gsd_run query worktree.cleanup-wave --manifest "<manifest-path>" --allow-empty
  ```
- **`invalid_manifest_json`:** An interruption during creation can leave a zero-byte or partial file. Save a copy, inspect and reconcile the wave worktrees and branches, then move the invalid manifest out of the phase directory before retrying dispatch.
- **`invalid_manifest_entry`:** One or more entries in the manifest are malformed (missing required fields or non-agent branch names). `cleanup-wave` refuses the whole manifest and lists the rejected indices (`rejected_entries`). Inspect the manifest, reconcile any valid listed worktrees manually, and remove or fix the bad entry before retrying.
- **`manifest_retirement_failed`:** All listed worktrees were reconciled, but the manifest could not be verified as the same regular file or unlinked (for example, it was replaced or its directory is read-only). Inspect the manifest path and remove it manually once verified.
- **`base_mismatch`:** If the branch is already merged, verify `git merge-base --is-ancestor <branch> HEAD` for each recorded branch and confirm workers are stopped; export `WAVE_WORKTREE_MANIFEST="<manifest-path>"` and run the manifest-scoped cleanup tail in `gsd-core/workflows/execute-phase/steps/worktree-cleanup-tail.md` for already-merged clean worktrees. Otherwise preserve the manifest and inspect the base mismatch.
- **`branch_mismatch`:** Inspect the registered worktree and branch identity. If the directory and registration are gone but the branch remains, reconcile that branch by hand before retrying.
- **`manifest_symlink_refused`:**
  Wave manifests must be regular files, not symbolic links. Remove or replace the symlink with a regular file.
- **`manifest_check_failed`:**
  Git encountered an error while verifying whether the manifest is tracked. Verify repository health and ensure the manifest path is accessible.

---

## Further Reading

For architectural details, lifecycle contracts, commit exclusions, and untracked manifest requirements, see the [Retention, commit & untracked manifest policy](../CLI-TOOLS.md#retention-commit--untracked-manifest-policy) in the CLI Tools reference.
