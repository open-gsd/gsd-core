'use strict';

// #6916: the reviewer role files and the sentences each must hold. One owner for the text contract and its test (RULESET.SHARED-HELPERS-LINT-VS-TEST).
const REVIEWER_COPIES = ['agents/gsd-code-reviewer.md', 'agents/gsd-code-reviewer.compact.md', 'pi/package-agents/gsd-code-reviewer.md'];
const REVIEWER_GUARDED = ['Read it first, then Write over it', 'return its error as your result'];
// The --auto summary line and the marker test that guards it, pinned together.
const FIX_WORKFLOW = 'gsd-core/workflows/code-review-fix.md';
const UNVERIFIED_LINE = '.unverified" ] &&\n  echo "  Unverified:';

module.exports = { REVIEWER_COPIES, REVIEWER_GUARDED, FIX_WORKFLOW, UNVERIFIED_LINE };
