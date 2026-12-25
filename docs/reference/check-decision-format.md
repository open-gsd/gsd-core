# Decision format check

> Reference. Invoking `check decision-format` directly. Why it exists is in
> [Decision coverage gates explained](../explanation/decision-coverage-gates.md#the-write-time-format-check).

The discuss-phase workflows (interactive, assumptions mode and power mode) run this check right after
they write CONTEXT.md. It fails a decisions section whose decisions cannot be read.

## Arguments

```bash
gsd_run check decision-format <context-path>
gsd_run check decision-format --context <path>
```

The `--context` flag wins over a positional path. The path must be inside the project; a path outside it
is a usage failure (nonzero exit, no JSON).

## Output

JSON on stdout:

| Field | Meaning |
|-------|---------|
| `passed` | `true` when the check passed or was skipped. |
| `skipped` | `true` when `workflow.context_coverage_gate` is `false`. |
| `reason` | One of the reasons below. |
| `section` | `<decisions>`, the heading of the section read instead, or `null`. Control and format characters are removed from a heading, and it is cut at 80 characters. |
| `expected` | `- **D-NN:** text`. |
| `lines` | 1-based file lines that were not read as a decision, ascending and unique. A failing check lists all of them together. |
| `unreadable` | Decision ids that could not be read. |
| `message` | What to fix. It lists at most 20 lines and 20 ids, then `and N more`. It names the line that opens the first code fence whose text needs a look, and the line of a decisions tag that is not part of a pair. |

## Reasons and exit status

| `reason` | `passed` | Exit status |
|----------|----------|-------------|
| `format ok` | `true` | 0 |
| `workflow.context_coverage_gate is false` | `true` | 0 |
| `no decision ids` | `false` | 0 |
| `could-not-parse` | `false` | 0 |
| `missing context path argument` | `false` | 0 |
| `context file not found` | `false` | 0 |
| `context path is not a file` | `false` | 0 |
| `unreadable evidence` | `false` | 69 |

Read `passed`, not only the exit status: a failed check is a delivered answer and exits 0.

## What passes and what fails

The section is the `<decisions>` blocks, or without a tag the first heading that mentions decisions.
Content under `### Claude's Discretion` or `### Folded Todos` needs no id, up to the next heading of level 1
to 3. A decision counts as readable wherever the plan gate would track it, which is everywhere outside
Discretion, Folded Todos included. The plan gate ends Discretion only at a `###` heading, so a decision under
a `## Storage` that follows it does not count until it has a `###` heading of its own. A decision inside an
HTML comment does not count either. Comments and thematic breaks (`---`, `***`, `___`) are not content.

- **Passes:** at least one decision is readable, the parser finds nothing it cannot read, and no fence hides
  decisions (bullets without an id beside a readable decision are not reported). Without a readable decision
  it passes only when the section visibly holds nothing to decide: it is empty, or holds only headings,
  comments, empty code fences or content under the two exempt headings. Decisions tagged `[informational]`,
  `[folded]` or `[deferred]` are readable. A file with no decisions section, no `D-NN` id and no decisions tag
  passes.
- **Fails with `could-not-parse`:** the section holds something that looks like a decision and cannot be
  read, such as `- **D-02** text` without a separator, an id of another form (`DEC-01`), or an id in a
  table or a heading. A line such as `- **D-02** x` inside an HTML comment fails too, even beside a readable
  decision. A file with no decisions section fails this way when it mentions `D-NN` ids. It also fails this
  way when a fence hides decisions (below), and, with no readable decision and no section, when it holds a
  decisions tag that is not part of a `<decisions>` … `</decisions>` pair, including a spelling the parser
  does not read, such as `<Decisions>` or `<decisions phase="1">`.
- **Fails with `no decision ids`:** none of the above, there is no readable decision, and the section has
  content that needs an id. This covers bullets without an id, prose and a code fence with text.

A failing check lists every line it did not read: without a readable decision, the first line of each
top-level item and paragraph that needs an id; the lines that fail the parser; each code fence with text in
the section outside the exempt headings; and the fence or tag that hides something.

## Fenced text

Text in a code fence is never read as a decision. A fence hides decisions, and the check fails with
`could-not-parse`, in these cases:

- It stands in the section, outside `### Claude's Discretion`, and holds a `- **D-NN` bullet, well-formed or
  malformed. This holds beside a readable decision too. An example fence outside the section is left alone
  beside a readable decision.
- With no readable decision, it holds a `<decisions>` or `</decisions>` tag, open or closed.
- Beside a readable decision, it is unclosed and holds one of the tags, or it is closed and holds one of them
  without its partner while the text outside fences has an unpaired one too.
- It is unclosed, holds no tag, and stands inside the heading section, or is the only reason the section
  cannot be read.

Three cases beside a readable decision are not reported: a fence that opens inside one `<decisions>` block
and closes inside the next, so that the visible tags pair up; an open fence in an untagged heading section that
a later fence closes; and a closed fence whose text holds no `- **D-NN` bullet, for example only bullets without
an id, with an id of another form or with another marker (`*`, `1.`).
