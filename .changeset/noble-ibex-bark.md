---
type: Fixed
pr: 6987
---
**`workflow.verifier: false` now turns the post-execution verifier off** (#6943). execute-phase used to dispatch gsd-verifier regardless of the toggle. With the toggle explicitly `false`, it skips the verifier (the security, code-review, close-parent and regression gates still run), and `verification.status` reads a new reader-side status, `skipped`, for an executed phase with no VERIFICATION.md. `skipped` completes the phase for `phase complete`, `roadmap analyze`, progress, transition, autonomous, ship and milestone closeout, which say the verification was skipped rather than passed (ADR-3180 Amendment 11). `init execute-phase` no longer reports `verifier_enabled: false` for a null `workflow` section; only an explicit `false` turns the verifier off.
