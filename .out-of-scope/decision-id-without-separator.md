# Bold decision ids with no separator (`- **D-01** text`) as an accepted CONTEXT.md form

**Source:** [#7136](https://github.com/open-gsd/gsd-core/issues/7136)
**Decision:** wontfix — closed as filed; the separator-less shape stays a loud `could-not-parse`
**Date:** 2026-12-12

## Proposal summary

A hand-written CONTEXT.md listed its decisions as `- **D-01** text`: the id in bold, with no colon or dash before the closing `**`. `check.decision-coverage-plan` returned `could-not-parse` with `total: 0`, and plan-phase's blocking gate stopped. The reporter asked for one of two changes. Either read `- **D-NN** text` as decision `D-NN` with body `text`, because a bold run that holds only the id is not ambiguous. Or keep the shape unsupported but still report per-id coverage, so the gate does not block on a formatting choice.

## Why GSD does not own this

- **GSD never writes this shape.** The CONTEXT.md template (`gsd-core/templates/context.md`) and the discuss-phase templates write `- **D-NN:** text`, with a bare colon inside the bold span. A separator-less id only comes from a CONTEXT.md written by hand or by another tool.
- **The separator rule is deliberate.** The decision parser (`src/decisions.cts`) accepts three bullet forms: the colon form, the em-dash/en-dash form and the titled-colon form. Each needs a separator before the closing `**`. Its own comment states the rule: the separator must be a bare colon (or a dash) before `**`. This is the #1639 fail-loud discipline.
- **Fail loud, not silently.** A bullet that starts like a decision id but matches no accepted form is a parse miss. The check returns `could-not-parse` rather than counting zero decisions and passing. The result already names the unreadable ids, so the fix is a one-line edit per decision to `- **D-01:** text`.

The report got this right, and it is not a ground for rejection: it reproduced the behavior exactly, cited the parser forms and the parse-miss guard, and the reporter's reading of the rule is correct.

## What this does NOT cover

This entry denies **adding `- **D-NN** text` (no separator) as an accepted decision form**. It does not deny:

- **Defects in the accepted forms.** A `- **D-NN:** text`, em-dash or titled-colon bullet that fails to parse is a bug.
- **A clearer `could-not-parse` message**, for example one that names the expected `- **D-NN:** text` shape next to the unreadable ids.
- **A migration or lint helper** that rewrites separator-less ids into the accepted form on request.

## Re-open criteria

- GSD's own templates or writers start emitting a separator-less id. The parser must then read what GSD writes.
- Or the decision grammar is redesigned (for example to structured frontmatter) in a way that removes the bold-bullet form entirely.

## Related

- `src/decisions.cts`: the accepted bullet forms and the parse-miss guard (#1639, #4788, #4793)
- `gsd-core/templates/context.md`: the shape GSD writes
- [#7136](https://github.com/open-gsd/gsd-core/issues/7136): the issue this was decided on
