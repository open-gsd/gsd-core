'use strict';

// /gsd-code-review dispatches --fix (#3727): the code-review.md host gates a dispatch-fix section on flag:--fix that
// points at the dispatch-fix.md step file, and that file holds the dispatch_fix step, which delegates to
// code-review-fix.md (which spawns gsd-code-fixer; the test's `gsd-code-fixer || code-review-fix.md` alternative was
// implied by that reference). The reading of the --fix, --all and --auto flags is a verb (#7878), tested in
// tests/code-review-run.process.test.cjs. Was the structural half of tests/code-review-flags.test.cjs.

const WORKFLOW = 'gsd-core/workflows/code-review.md';
const DISPATCH_FIX = 'gsd-core/workflows/code-review/steps/dispatch-fix.md';

module.exports = {
  id: 'code-review-flags',
  issue: '#3727',
  check(ctx) {
    ctx.doc(WORKFLOW)
      .has('<!-- gsd:section id="dispatch-fix" when="flag:--fix" -->', 'code-review.md must gate a dispatch-fix section on flag:--fix (missing: --fix is silently a no-op)')
      .has('gsd-core/workflows/code-review/steps/dispatch-fix.md', 'the gated dispatch-fix section must point at the dispatch-fix.md step file');

    ctx.doc(DISPATCH_FIX)
      .has('<step name="dispatch_fix">', 'the dispatch-fix.md step file must contain the dispatch_fix step')
      .has('code-review-fix.md', 'the dispatch_fix step must reference the code-review-fix.md workflow (which spawns gsd-code-fixer)');
  },
};
