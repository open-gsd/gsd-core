<purpose>
Remove a GSD workspace, cleaning up git worktrees and deleting the workspace directory.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<process>

## 1. Setup

Extract workspace name from $ARGUMENTS. Set `WORKSPACE_NAME` to it in each block below that reads it, single-quoted, each `'` written `'\''`. Init takes only the name of a folder directly inside the workspace folder; stop when it refuses.

```bash
RESPONSE_LANGUAGE=$(gsd_run query config-get response_language --raw --default "" 2>/dev/null || echo "")
[ -z "$WORKSPACE_NAME" ] || case "$WORKSPACE_NAME" in .|..|*/*|*\\*) echo "ERROR: not a workspace name: $WORKSPACE_NAME" >&2; exit 1;; esac
INIT=$(gsd_run query init.remove-workspace "$WORKSPACE_NAME")
if [[ "$INIT" == @file:* ]]; then INIT=$(cat "${INIT#@file:}"); fi
```

**If `response_language` is set:** All user-facing output of this workflow — narration between tool calls, status updates, progress notes, findings, questions, prompts, and explanations — MUST be presented in `{response_language}`. Technical terms, code, file paths, and subagent prompts stay in English — only user-facing output is translated.

Parse JSON for: `workspace_name`, `workspace_path` as `WORKSPACE_PATH`, `has_manifest`, `strategy`, `repos`, `repo_count`, `dirty_repos`, `has_dirty_repos`.

**If no workspace name provided:**

First run `/gsd:workspace --list` to show available workspaces, then ask:


**Text mode (`workflow.text_mode: true` in config or `--text` flag):** Set `TEXT_MODE=true` if `--text` is present in `$ARGUMENTS` OR `text_mode` from init JSON is `true`. When TEXT_MODE is active, replace every `AskUserQuestion` call with a plain-text numbered list and ask the user to type their choice number. This is required for non-Claude runtimes (OpenAI Codex, Antigravity, etc.) where `AskUserQuestion` is not available.
Use AskUserQuestion:
- header: "Remove Workspace"
- question: "Which workspace do you want to remove?"
- requireAnswer: true

Re-run init with the provided name.

## 2. Safety Checks

**If `has_dirty_repos` is true:**

```
Cannot remove workspace "$WORKSPACE_NAME" — the following repos have uncommitted changes, or `git status` failed or took too long there:

  - repo1
  - repo2

Run `git status` in each:
  cd "$WORKSPACE_PATH/repo1"
  git status

Worktree workspace: commit, or `git stash -u`. Both stay in the source repository.
Clone workspace: commit AND push, or copy the changes out. A stash or an unpushed commit is deleted with the workspace.

Remove a folder that is no repository by hand.
```

Exit. Do NOT proceed.

## 3. Confirm Removal

Use AskUserQuestion:
- header: "Confirm Removal"
- question: "Remove workspace '$WORKSPACE_NAME' at $WORKSPACE_PATH? This will delete all files in the workspace directory. Type the workspace name to confirm:"
- requireAnswer: true

**If answer does not match `$WORKSPACE_NAME`:** Exit with "Removal cancelled."

## 4. Clean Up Worktrees

**If strategy is `worktree`:**

For each repo in the workspace:

Set `REPO_NAME` and `SOURCE_REPO_PATH` to that repo's name and source path from the workspace's `repos`, and `WORKSPACE_PATH` again, all single-quoted, each `'` written `'\''`.

```bash
case "$REPO_NAME" in ''|.|..|*/*|*\\*) echo "ERROR: not a repository folder of the workspace: $REPO_NAME" >&2; exit 1;; esac
[ ! -L "$WORKSPACE_PATH/$REPO_NAME" ] || { echo "ERROR: $WORKSPACE_PATH/$REPO_NAME is a symbolic link; not removed" >&2; exit 1; }
cd "$SOURCE_REPO_PATH"
if ! git worktree remove "$WORKSPACE_PATH/$REPO_NAME" 2>&1; then
  echo "Warning: Could not remove worktree for $REPO_NAME — source repo may have been moved, deleted, locked, or dirty." >&2
fi
```

If the block stops with an `ERROR:`, stop the workflow and delete nothing.

If any `git worktree remove` fails, stop before deleting the workspace directory:
```text
Refusing to delete "$WORKSPACE_PATH" because one or more git worktrees could not be removed.
Resolve the failed worktree removal manually, then rerun remove-workspace.
```

## 5. Delete Workspace Directory

Set `WORKSPACE_NAME` again, as in Setup. The block asks init again, for uncommitted changes and then for the path. A linked worktree has a `.git` file, a clone a `.git` folder:

```bash
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: the workspace is not checked" >&2; exit 1; }
case "$WORKSPACE_NAME" in ''|.|..|*/*|*\\*) echo "ERROR: not a workspace name: $WORKSPACE_NAME" >&2; exit 1;; esac
DIRTY=$(gsd_run query init.remove-workspace "$WORKSPACE_NAME" --pick has_dirty_repos) || DIRTY=
case "$DIRTY" in
  false) ;;
  true) echo "ERROR: repositories in the workspace have uncommitted changes, or git status failed or took too long there; not deleted. Run git status in the folder. In a worktree, commit or stash; in a clone, commit and push or copy the changes out. Remove a folder that is no repository by hand." >&2; exit 1;;
  *) echo "ERROR: no answer from init; not deleted" >&2; exit 1;;
esac
WORKSPACE_PATH=$(gsd_run query init.remove-workspace "$WORKSPACE_NAME" --pick workspace_path) && [ -n "$WORKSPACE_PATH" ] || { echo "ERROR: no answer from init; not deleted" >&2; exit 1; }
(shopt -s nullglob dotglob 2>/dev/null || setopt NULL_GLOB GLOB_DOTS
for g in "$WORKSPACE_PATH"/*/.git; do [ ! -f "$g" ] || { echo "Refusing to delete \"$WORKSPACE_PATH\": \"${g%/.git}\" still holds a linked worktree. Remove it with git worktree remove from its source repository, then run this again." >&2; exit 1; }; done) || exit 1

rm -rf "$WORKSPACE_PATH"
```

## 6. Report

```
Workspace "$WORKSPACE_NAME" removed.

  Path: $WORKSPACE_PATH (deleted)
  Repos: $REPO_COUNT worktrees cleaned up
```

</process>
