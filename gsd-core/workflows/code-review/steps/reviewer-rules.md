Capability review rules for the built-in code reviewer (#4790). `code-review.md` and the `--auto` re-review in `code-review-fix.md` both hand them over (#6915). The verb takes the workstream from the run record (#4772).

The `reviewer_contributions` field of `init.code-review --run` holds them. It is one `<capability_review_rules>` element, or an empty text. The verb reads the `contribution` hooks with `into: code-reviewer` at the loop point of the review.

Put the text into the prompt where it says `${REVIEWER_CONTRIBUTIONS}`, one time, beside `${AGENT_SKILLS_REVIEWER}` and never instead of it. The rules are advisory. When they cannot be rendered, the verb writes a warning and gives an empty text, and the review goes on.
