# Runtime identity: why workflows call `gsd_run`

> Explanation. This page records how GSD keeps a workflow away from a foreign `gsd-tools`
> binary. The behavior and the verb are in the [Runtime Identity feature entry](../FEATURES.md).
> The diagnostic steps are in
> [Diagnose which gsd-tools is running](../how-to/diagnose-a-foreign-gsd-tools.md).

## The defect: two packages, one binary name

The predecessor package `get-shit-done-cc` publishes a binary named `gsd-tools`, and so does
this one. They answer some of the same verb names with different semantics.
[#3129](https://github.com/open-gsd/gsd-core/issues/3129) is the worked example:
`phases.clear` archives here and deletes there. Both print success-shaped output, and
`.planning/` is gitignored by default. A user lost 43 phase directories with no error and no
warning. The workflow could not tell that it reached the wrong handler (#3146).

## Why the name is the defense

A workflow shell block calls `gsd_run`. Only this package publishes `gsd_run`. The
predecessor publishes `gsd-tools` and `gsd-sdk`. `gsd_run` follows its own symlink chain and
runs the `gsd-tools.cjs` beside it. It cannot reach a foreign handler.

## Why workflows do not define the launcher

Earlier releases put a resolver function into each workflow file. The function searched for
an install, then checked its identity in the shell. Each copy added bytes to files with size
ceilings, and each runtime added a branch. Since #7875, `gsd_run` is a plain command
(ADR-7874 D7). On Claude Code, the `SessionStart` PATH hook puts the `gsd-core/bin` of the
install on `PATH`.

A shell block that cannot find `gsd_run` or `gsd_exec` gets a "command not found" error. A
block that could read this as a test result, a state or a passed gate stops first, with an
`ERROR` line. A block that reads a setting that changes the run does the same. Some blocks that read a display or tuning setting
continue with a default value. The block that reads `workflow.code_review_point` prints a
warning and continues. Advisory steps also continue. Examples are the codebase drift check, the
worktree check of `/gsd-health`, the stall watcher and the record of a code review.
No block calls `gsd-tools` by name in the place of `gsd_run`. One lookup is different. When `/gsd-update` finds no `gsd-tools.cjs` in the
install folders, it uses the path of the `gsd-tools` on `PATH` to read the installed version.
