One verb runs fallow and prints its findings for the reviewer (#7552). Run it through `gsd_exec`, because it starts a program of the project.

```bash
gsd_exec query review.structural-findings --run {run}
```

The verb looks for `node_modules/.bin/fallow` first and then for fallow on `PATH`. Without a binary the call fails and shows how to install one. When fallow is off, the call prints nothing.

Standard output is exactly one `<structural_findings>` element, or nothing. It is `${STRUCTURAL_FINDINGS_BLOCK}` of the reviewer prompt. Put nothing else in that place. Show the warnings on standard error to the user.

The review goes on without findings in each of these cases:

- Fallow times out, crashes or writes no report. The warning names the kind, so a failed run does not look like a missing program (#2667).
- The report is larger than 50,000 bytes.

Fallow exits with 1 when it finds issues. That is a successful run, so the verb decides from the report and not from the exit code. It uses only the report of this run.

With scope `phase`, fallow gets the base of the evaluation scope of the phase (#3191, #3503, #5164, #5170). The verb loads the fallow modules from its own install and never from the current directory (#5640, #7875). Fallow has no option for an upper bound. Thus a review of an earlier phase also audits the files of later phases (#4467).

If `fallow_mcp` is true, set the reviewer input mode to structural findings through MCP. If it is false, use the element above.
