# Code reviewer rules that flag changed behavior no test protects

**Source:** [#7410](https://github.com/open-gsd/gsd-core/issues/7410)
**Decision:** wontfix — two trials missed the pass bar that was fixed before each one
**Date:** 2026-12-24

## Proposal summary

The epic proposed an optional capability, `unguarded-change`, with a default-off key `workflow.unguarded_change`. With the key on, the `gsd-code-reviewer` agent gets extra rules. For each behavior a phase changed, it looks for callers that depend on it and for a test that would fail if the behavior broke. It reports the behavior when no such test exists. The capability was built on a branch and would merge only if a trial on real code showed a clear benefit.

## Why it was declined

The rules do not find a given gap reliably. Both trials used real changes from public repositories. A gap was a changed behavior that could be broken without any of the project's own tests failing.

| Measure | First trial | Second trial | Bar of the second trial |
|---|---|---|---|
| Full hits with the rules on | 3 of 15 | 8 of 30 | at least 18 of 30 |
| Gaps found, rules on minus rules off | 3 more of 15 | 5 more of 30 | at least 12 more of 30 |
| Gaps fully hit in at least 2 of 3 runs | 1 of 5 | 3 of 10 | at least 6 of 10 |

- **Most gaps were missed.** In the second trial, six of the ten gaps were never found with the rules on.
- **The bar was not moved.** Each bar was published before its reviews ran, and any failed row was a stop.
- **False reports were not the reason.** The rows on false findings passed in both trials.

The proposal got something right. In the second trial, reviews with the rules named 26 distinct unprotected behaviors, against 9 without them, on the same six snapshots with 18 reviews each. That count was made after the scores were opened and had no bar, so it does not change the decision.

## What this does NOT cover

This entry denies **merging the `unguarded-change` review rules, or the same idea as prompt text for the code reviewer, on the present evidence**. It does not deny:

- **A tool that measures protection by running tests**, such as mutation testing of the changed lines. It would not depend on what a reviewer notices.
- **Other capability rules for `gsd-code-reviewer`.** The channel for them works, and `--fix --auto` re-reviews receive them since [#6915](https://github.com/open-gsd/gsd-core/issues/6915).
- **Ordinary review findings about missing tests**, which the reviewer already makes.

## Re-open criteria

A new proposal needs both:

- **A reason to expect a different result:** changed rules, a different method, or a stated goal other than finding a given gap, such as the number of real gaps named per review.
- **A new trial** on gaps not used before, with its pass bar approved before the first review. The two trial sets can be rebuilt from the records below, but they have been seen and cannot serve as the test.

## Related

- [First trial set and bar](../docs/research/2026-12-24-unguarded-change-trial-set.md)
- [Second trial: plan, bar and result](../docs/research/2026-12-24-unguarded-change-second-trial.md)
- [Scored findings of the second trial](../docs/research/data/7440-unguarded-change/second-trial-findings.md)
- [#7432](https://github.com/open-gsd/gsd-core/issues/7432): the capability, built on the branch `feat/7432-unguarded-change` and not merged
