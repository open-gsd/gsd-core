# The run context

A workflow starts a run with one call. The call reads the typed arguments, checks them, and writes a run record. Each later call passes only the run id.

## Start the run

Use this form for the first call. The workflow gives its own name.

```text
gsd_run run start <workflow> --stdin <<'GSD_RUN_{random}'
{arguments}
GSD_RUN_{random}
```

- `{arguments}` is the text inside the `<arguments>` block of the command. Copy it without changes. The verb drops the mode flag of the command.
- `{random}` is new for each call. Use letters and digits. It must not occur in the text.
- The body of the heredoc is data. The shell does not run it.

You can use the plain form `gsd_run run start <workflow> -- <arguments>` for some texts. Such a text has only letters, digits, `.`, `_`, `-` and single spaces between words.

If your prompt names a workstream and the arguments do not, add `--ws <name>` before `--stdin`.

## Keep the run id

The call prints JSON with `run`, `values`, `derived`, `resumed` and `notices`.

- Keep `run`. Write it as `{run}` in each later call.
- Read `values` and `derived` from this answer. Write one of them as `{name}` only in prose and in a command for the user.
- In a call, write a value as `@run:<key>`. Do not copy typed text into a call.
- For a workflow with a phase, `derived.phase_padded` names the phase in ROADMAP.md, and `derived.phase_file_prefix` is the phase part of its file names. Do not use one for the other. A call that names an empty `derived.phase_file_prefix` as `@run:<key>` fails.
- A value that the call did not give is `null`. A call that names it as `@run:<key>` fails.
- Pass `--run {run}` to each later call. Do not add `--ws` to such a call.
- Show each line of `notices` to the user.

## Stop and end

If a call fails after the start, show its message and stop. Run no later step and do not run `run end`. The run stays, so the user can continue it. A gate answer with `block` true is not a failed call.

Store a text that the user typed later, or that a step made, with `gsd_run run set --run {run} --key <key> --stdin` and a quoted heredoc. Then name it as `@run:<key>`.

The last call of a workflow is `gsd_run run end --run {run}`. Run it also when the workflow itself stops: a refusal in its text, or a question that the user declines.

To continue an interrupted run, give the same arguments with `--run <id>`. The resume command that GSD prints contains the flags and their values. The command does not contain a flag value that has a double quote, a backtick, `$(` or a line break. The run keeps that value. If one line cannot contain the other values, the command contains only `--ws` and `--run`.

The command of `execute-phase` does not contain `--auto` or `--no-transition`: each belongs to one start. The command contains `--wave`, but a continued run uses only the `--wave` of its own call. Use `run resume-command --without --wave` to print the command for the remaining waves.
