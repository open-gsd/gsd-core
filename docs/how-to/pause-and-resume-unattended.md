# Pause and resume unattended

Let a long Claude Code run pause itself before context runs out, clear, and continue from its own handoff with nobody at the keyboard. Autopause is off by default and works on Claude Code only. For what each file and command does, see the [autopause contract](../reference/autopause-contract.md).

## Before you start

- GSD is installed for Claude Code, so the hooks are in place (`/gsd-autopause status` says so).
- The session has a **role**: autopause pauses and resumes the role's own handoff slot, and a role is recorded for a session by `/gsd-pause-work --role <text>` (it writes `.planning/sessions/<session id>.json`). Run that once in the session before the unattended work starts. A session without a role is never cleared.
- You can type `/clear` into the session from outside (a tmux pane, an IDE macro). GSD does not ship that part.

## 1. Turn it on

```bash
gsd-tools config-set autopause.enabled true
```

This writes `autopause.enabled` to the project's `.planning/config.json`. To change the context threshold (default 75% used), set `autopause.threshold_used_pct` the same way.

## 2. Tell GSD how to type `/clear`

Commands run unattended on a session event, so they are read only from your user defaults, never from a project file. Add the command to `~/.gsd/defaults.json`:

```json
{
  "autopause": {
    "clear_command": "tmux send-keys -t \"$TMUX_PANE\" /clear Enter"
  }
}
```

The example assumes Claude Code runs in a tmux pane; use whatever types `/clear` into your session. It starts detached, once per pause, with the session's facts in `GSD_CLEAR_*` variables (see the contract). The optional `guard_command`, `claim_command` and `context_command` live in the same place.

## 3. Check it

```text
/gsd-autopause status
```

You should see `"autopause":"on"`, the threshold, `clear` set, and the Claude Code process id. If it says the host process is unidentified, autopause cannot arm or resume this session: it only works where the hooks can find the `claude` process (not on Windows).

## 4. Run the long work

Start your phase or milestone as usual. While context is below the threshold nothing changes. At the threshold the context monitor tells the session the pause is coming, and at its next stop the session is asked to run `/gsd-pause-work` without questions. When the handoff is written, your clear command runs, the session is cleared, and the new session starts with the handoff already injected. No `/gsd-resume-work` is needed.

The cycle also works when the session has `cd`ed out of the project it was started in: the pause request then gives the `cd` command to the project, and the handoff is written there. `/gsd-autopause` and the `--request-now` and `--keep-session` flags report the project they are run in (`/gsd-autopause` takes the git top level); a request armed in the directory the session stands in still counts for the session, except that one armed at the top level of another repository is not seen while the session stands in a subdirectory of it.

## Pause one session now

```text
/gsd-autopause request
```

This asks the session to pause at its next stop even though context is below the threshold. The same arming is `/gsd-pause-work --request-now`, which writes no handoff itself.

## Pause without clearing

```text
/gsd-pause-work --keep-session
```

The handoff is written and committed as usual, and autopause skips the clear for this session. `/gsd-autopause keep` arms the same opt-out ahead of time.

## See what happened

```text
/gsd-autopause logs
```

Lists the newest records under `.planning/autopause/`. A `resumed.<pid>.json` shows which session was resumed, whether `state session-resume` succeeded and whether the handoff removal was committed; when it was not, `commit_reason` says why (`skipped_commit_docs_false` when `commit_docs` is off, `commit_failed` when git refused the commit). A paused session whose clear never happened leaves a `pending.<pid>.json`; it expires after `autopause.pending_ttl_minutes` and `/gsd-resume-work` still picks the handoff up by hand.

## Turn it off

```bash
gsd-tools config-set autopause.enabled false
```

With it off, both hooks print nothing and write nothing, and the context monitor's messages are the usual ones.
