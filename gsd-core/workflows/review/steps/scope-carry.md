# Scoped-run carry and append (#4863)

Read by `review.md` step `write_reviews` when `.review-scope.json`'s `scope` is not `full` or cannot be read.
Run the section the calling gate names, at the point the gate sits. "The commit" is the `docs: cross-AI review`
commit of `REVIEWS.md` at the end of `write_reviews`.

## Carry (before REVIEWS.md is written)

Carry the previous review forward when this run is scoped (#4863). A scoped run reviews only some
of the phase's plans, so rewriting `REVIEWS.md` from this cycle alone would delete the findings
recorded for every plan outside the selection. `review-scope carry` turns the current file into one
marked prior-review block: this cycle's predecessor first, then the older cycles it carried, each
verbatim. An unreadable scope stops the run here, before anything is written.

```bash
RUN_DIR="{run_dir}"   # from gather_context
REVIEWS_FILE=$(cat "${RUN_DIR}/.reviews-file" 2>/dev/null)   # read back as data (scope-select.md)
PHASE_DIR=$(cat "${RUN_DIR}/.phase-dir" 2>/dev/null)
PRIOR_BLOCK="${RUN_DIR}/.prior-review-block.md"
REVIEW_SCOPE=$(node -e 'try{const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).scope;if(typeof s==="string")process.stdout.write(s)}catch(e){}' "${RUN_DIR}/.review-scope.json" 2>/dev/null || true)
: > "$PRIOR_BLOCK"
if [ -z "$REVIEWS_FILE" ] || [ -z "$PHASE_DIR" ]; then
  rm -f "$PRIOR_BLOCK"
  echo "REVIEW_SCOPE_CARRY_FAILED: the REVIEWS.md name was not saved by the plan selection; REVIEWS.md was not written." >&2
  false
elif [ -z "$REVIEW_SCOPE" ]; then
  rm -f "$PRIOR_BLOCK"
  echo "REVIEW_SCOPE_CARRY_FAILED: cannot read the review scope from ${RUN_DIR}/.review-scope.json; REVIEWS.md was not written." >&2
  false
elif [ "$REVIEW_SCOPE" != full ] && [ -e "$REVIEWS_FILE" ] && ! gsd_run review-scope carry --phase-dir "$PHASE_DIR" --reviews-file "$REVIEWS_FILE" --raw > "$PRIOR_BLOCK"; then
  rm -f "$PRIOR_BLOCK"
  echo "REVIEW_SCOPE_CARRY_FAILED: the previous REVIEWS.md could not be carried forward (reason above); REVIEWS.md was not written, so its findings are intact." >&2
  false
fi
```

**If this block prints `REVIEW_SCOPE_CARRY_FAILED`, do NOT write `REVIEWS.md` and do NOT run the
commit.** Relay the error verbatim and keep the run directory, as for a total lane failure:
overwriting the file now would lose the earlier findings the carry exists to keep.

## Append (after REVIEWS.md is written, before the commit)

**Write no prior-review section yourself (#4863).** After `REVIEWS.md` is written, this block
appends `{run_dir}/.prior-review-block.md` to it when that file is non-empty, so the carried findings
never pass through a rewrite. `review-scope append` refuses when the block file is missing (the carry
step did not run or failed), when `REVIEWS.md` already ends in a carried prior-review section, holds
another prior-review marker line outside a code block, or ends inside an unclosed code block, and when
the result would not read back with exactly the carried entries; on a refusal the file is unchanged. A phase with
no earlier review leaves the block file empty: the block then appends nothing but still runs the marker and
code-block checks, so no `REVIEWS.md` is committed with a section the next scoped run would read as carried cycles.

```bash
RUN_DIR="{run_dir}"   # from gather_context
REVIEWS_FILE=$(cat "${RUN_DIR}/.reviews-file" 2>/dev/null)   # read back as data (scope-select.md)
PHASE_DIR=$(cat "${RUN_DIR}/.phase-dir" 2>/dev/null)
PRIOR_BLOCK="${RUN_DIR}/.prior-review-block.md"
if [ -z "$REVIEWS_FILE" ] || [ -z "$PHASE_DIR" ]; then
  echo "REVIEW_SCOPE_CARRY_FAILED: the REVIEWS.md name was not saved by the plan selection; nothing was appended." >&2
  false
elif ! gsd_run review-scope append --phase-dir "$PHASE_DIR" --reviews-file "$REVIEWS_FILE" --block-file "$PRIOR_BLOCK"; then
  echo "REVIEW_SCOPE_CARRY_FAILED: the carried prior-review block was not appended to REVIEWS.md (reason above); the file is unchanged." >&2
  false
fi
```

**If this block prints `REVIEW_SCOPE_CARRY_FAILED`, do NOT run the commit.** Act on the reason
printed above it:
- `REVIEWS.md` already ends in a carried prior-review section: rewrite `REVIEWS.md` from this cycle's
  reviews alone (no `## Prior Review Cycles` section, nothing copied from the old file), then run this
  block once.
- a prior-review marker line outside a code block, or an unclosed code block: fix only that in the file
  you just wrote (put a quoted marker inside a code block or inline backticks; close the open code
  block), then run this block again.
- `REVIEWS.md` is missing: write the file from this cycle's reviews, then run this block again.
- anything else (the block file is missing because the carry step failed, the result would not read
  back with exactly the carried entries, a file cannot be read or written): relay the error verbatim,
  do not edit `REVIEWS.md` further, and keep the run directory.
