'use strict';

// #6916: the reviewer role files and the sentences each must hold. One owner for the text contract and its test (RULESET.SHARED-HELPERS-LINT-VS-TEST).
const REVIEWER_COPIES = ['agents/gsd-code-reviewer.md', 'agents/gsd-code-reviewer.compact.md', 'pi/package-agents/gsd-code-reviewer.md'];
const REVIEWER_GUARDED = ['Read it first, then Write over it', 'return its error as your result'];

module.exports = { REVIEWER_COPIES, REVIEWER_GUARDED };
