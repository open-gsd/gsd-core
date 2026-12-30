# verify-work checks a reported problem itself before it records it

**Source:** [#7728](https://github.com/open-gsd/gsd-core/issues/7728)
**Decision:** wontfix — only this part of the issue; the branch for replies that ask a question is approved
**Date:** 2026-12-29

## Proposal summary

In `/gsd-verify-work`, the user reports the result of each test. The proposal: when the
workflow can check a reported problem itself, such as wording, order, or whether a file
exists, it checks once before it records the problem, and puts what it found beside the
user's words.

## Why GSD does not own this

- **The user's result is the record.** The checkpoint asks a person whether reality matches
  what should happen. The UAT file stores the reply verbatim. A check by the model at that
  moment puts the model's judgment beside, or in place of, the result it asked for.
- **The investigation already has a place.** When the tests are done, the `diagnose_issues`
  step of `gsd-core/workflows/verify-work.md` starts one debug agent for each reported issue
  to find its root cause, and only then plans fixes.
- **The false failures have a smaller fix.** The case behind the issue was a question that
  was recorded as a failure. The approved part of #7728 answers the question and shows the
  same test again.

## What this does NOT cover

- The approved part of #7728: a reply that asks a question is answered and is not recorded.
- Automated checks that run before the user is asked, such as the `auto_passed` entries and
  the automated UI verification step.
- Changes to the diagnosis that runs after the tests.

## Re-open criteria

An example of a session in which the approved part of #7728 is in use, the user reported a
problem that was not there, and the later diagnosis did not catch it before a fix was planned.

## Related

- [#7728](https://github.com/open-gsd/gsd-core/issues/7728) (approved in part; stays open)
