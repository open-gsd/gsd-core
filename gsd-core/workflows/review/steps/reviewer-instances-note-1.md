**Reviewer instances (#1517, optional):** if `review.reviewer_instances` is configured,
instance names in `review.default_reviewers` run as independent identities. Resolution rules
are in the reference below.

From the caller: `RUN_DIR`, `REPO_ROOT`.

Lazily: read `gsd-core/references/reviewer-instances.md` only when instances are
configured. Unconfigured → default path unchanged.
