Gather the capability review rules addressed to the built-in code reviewer (#4790): active `contribution` hooks with
`into: code-reviewer`, read from the loop point the review step is registered at (`workflow.code_review_point`, default
`execute:post`). `code-review.md` and the `--auto` re-review in `code-review-fix.md` both run this step (#6915), and each
appends `${REVIEWER_CONTRIBUTIONS}` to its reviewer prompt once, beside — never instead of — `${AGENT_SKILLS_REVIEWER}`.
The fence sets `GSD_WS` itself from the `--ws <name>` argument. The fence prints one `<capability_review_rules>` block, or
no block; put the block, and nothing else it prints, where the prompt says `${REVIEWER_CONTRIBUTIONS}`, because a shell
variable does not reach an `Agent()` call. This is advisory by construction: a failure to resolve, render or read the rules
prints no block and never blocks the review.
```bash
command -v gsd_run >/dev/null 2>&1 || { echo "ERROR: gsd_run is not defined here: this block did not run" >&2; exit 1; }
IFS= read -rd '' GSD_ARGS <<'GSD_ARGS_END' || true
$ARGUMENTS
GSD_ARGS_END
GSD_ARGS=${GSD_ARGS%$'\n'}
# #4772: this file is Read, not textually substituted - write the parent command's original argument string in place of $ARGUMENTS so --ws reaches the query.
GSD_WS=$(echo -E " $GSD_ARGS " | tr -s '[:space:]' ' ' | sed -nE 's/["'\'']([^"'\'' ]*)["'\'']/\1/g;s/.* --ws[= ]([[:alnum:]][[:alnum:]._-]*)["'\'']? .*/--ws \1/p')
[ "$GSD_WS" ] || case " $GSD_ARGS " in *[[:space:]\"\']--ws[=[:space:]\"\']*) echo "ERROR: --ws needs a workstream name" >&2; exit 1;; esac
if ! REVIEWER_POINT=$(gsd_run query config-get workflow.code_review_point --raw ${GSD_WS:+--ws=${GSD_WS##* }}); then
  echo "Warning: cannot read workflow.code_review_point (see the error above) — the review goes on with execute:post." >&2
  REVIEWER_POINT=""
fi
case "$REVIEWER_POINT" in execute:post|execute:wave:post) ;; *) REVIEWER_POINT="execute:post" ;; esac
if ! REVIEWER_HOOKS_JSON=$(gsd_run loop render-hooks "${REVIEWER_POINT}" ${GSD_WS:+--ws=${GSD_WS##* }} --raw); then
  echo "Warning: cannot render the capability review rules (see the error above) — the review goes on without them." >&2
  REVIEWER_HOOKS_JSON=""
fi
if [[ "$REVIEWER_HOOKS_JSON" == @file:* ]]; then REVIEWER_HOOKS_JSON=$(cat "${REVIEWER_HOOKS_JSON#@file:}" 2>/dev/null || true); fi
# A literal closing tag inside a fragment is escaped so third-party text cannot end the block early.
REVIEWER_CONTRIBUTIONS=$(printf '%s' "$REVIEWER_HOOKS_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const h=(JSON.parse(s).activeHooks||[]).filter(x=>x&&x.kind==="contribution"&&x.into==="code-reviewer"&&x.fragment&&typeof x.fragment.inline==="string"&&x.fragment.inline!=="").map(x=>x.fragment.inline.split("</capability_review_rules>").join("<"+String.fromCharCode(92)+"/capability_review_rules>"));if(h.length)process.stdout.write("<capability_review_rules>\n"+h.join("\n\n")+"\n</capability_review_rules>")}catch(e){}})' 2>/dev/null || true)
printf '%s' "$REVIEWER_CONTRIBUTIONS"
```
