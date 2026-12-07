'use strict';

// /gsd-code-review dispatches --fix (#3727): the code-review.md initialize step names code-review-flags.cjs to parse the
// --fix, --all and --auto flags, the host gates a dispatch-fix section on flag:--fix that points at the dispatch-fix.md
// step file, and that file holds the dispatch_fix step, which delegates to code-review-fix.md (which spawns
// gsd-code-fixer; the test's `gsd-code-fixer || code-review-fix.md` alternative was implied by that reference).
// The flag-parsing and workflow-dispatch behaviour of code-review-flags.cjs stays in tests/code-review-flags.test.cjs:
// its subject is code. An initialize step with no closing tag is a finding (the test sliced to one character short
// of the end and passed). Was the structural half of that test.
//
// #6237: the initialize step's FLAGS_JSON block must not swallow a failure. The parser half is upstream
// (#6235/#6240 on next): the space-separated forms parse and a bare flag keeps an empty value instead of
// throwing, so what the catch covers now are the real failures — a corrupt lib, a missing module (the
// require throws), a Node failure. The block parses the argv through parseCodeReviewFlags under node -e,
// catches the error (printing it as an ERROR: line), and ends with `|| exit 1`, so a failure stops the
// workflow instead of silently re-scoping the review to an empty IR behind a `2>/dev/null`. The slice's
// closing marker is the `|| exit 1` tail, so dropping the halt (or the block) is a finding, and a second
// slice spanning the whole assignment pins that no `2>/dev/null` swallow is re-added. Executing the
// shipped block under bash stays in tests/code-review-flags.test.cjs: its subject is running code.

const WORKFLOW = 'gsd-core/workflows/code-review.md';
const DISPATCH_FIX = 'gsd-core/workflows/code-review/steps/dispatch-fix.md';
const INITIALIZE = '<step name="initialize">';
const FLAGS_BLOCK = 'FLAGS_JSON=$(node -e "';
const FLAGS_BLOCK_END = '" -- "$@") || exit 1';
// Ends the swallow check past the whole FLAGS_JSON assignment (a re-added `2>/dev/null` must be a
// finding whether or not the `|| exit 1` tail survives, so this marker sits on the next line of the
// workflow, not inside the assignment).
const FLAGS_BLOCK_AFTER = '\n\n# Extract individual flag values from the IR';

module.exports = {
  id: 'code-review-flags',
  issue: '#3727',
  check(ctx) {
    const workflow = ctx.doc(WORKFLOW)
      .satisfies((text) => {
        const start = text.indexOf(INITIALIZE);
        if (start === -1) return 'the workflow has no initialize step';
        const end = text.indexOf('</step>', start);
        if (end === -1) return 'the initialize step is not closed';
        return text.slice(start, end).includes('code-review-flags.cjs') || 'the initialize step does not name it';
      }, 'the initialize step must reference code-review-flags.cjs to parse the --fix/--all/--auto flags')
      .has('<!-- gsd:section id="dispatch-fix" when="flag:--fix" -->', 'code-review.md must gate a dispatch-fix section on flag:--fix (missing: --fix is silently a no-op)')
      .has('gsd-core/workflows/code-review/steps/dispatch-fix.md', 'the gated dispatch-fix section must point at the dispatch-fix.md step file');

    workflow.slice(FLAGS_BLOCK, FLAGS_BLOCK_END)
      .has('parseCodeReviewFlags(process.argv', 'the FLAGS_JSON block must parse the argv through parseCodeReviewFlags (never re-scope a review from an unparsed IR)')
      .has('catch', 'the FLAGS_JSON block must catch the parse/Node error and print it before exiting (a corrupt lib or a missing module is reported, not swallowed)')
      .has("process.stderr.write('ERROR: '", 'the FLAGS_JSON catch must print the failure as an ERROR: line before exiting');

    workflow.slice(FLAGS_BLOCK, FLAGS_BLOCK_AFTER)
      .lacks('2>/dev/null', 'the FLAGS_JSON block must not swallow stderr with 2>/dev/null (a corrupt lib, a missing module or a Node failure would leave FLAGS_JSON empty and silently re-scope the review)');

    ctx.doc(DISPATCH_FIX)
      .has('<step name="dispatch_fix">', 'the dispatch-fix.md step file must contain the dispatch_fix step')
      .has('code-review-fix.md', 'the dispatch_fix step must reference the code-review-fix.md workflow (which spawns gsd-code-fixer)');
  },
};
