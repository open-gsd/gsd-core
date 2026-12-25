# Published state of an earlier publish

Read this from `pr-branch.md` (step `detect_state`) only when an earlier publish left a `refs/gsd/pr-built*` ref, a `refs/gsd/pr-published` ref or a `-pr` branch. A first publish has none and never loads it.
Run the block in the same shell as the preconditions block: it uses their variables and helpers (`_to`, `shq`, `picked`) and defines the lookup helpers `_lk` and `_lkv`. It sets `PR_BRANCH_MERGED`, `PENDING_VERDICT`, `settle_pending` and `BASE`, or stops with exit 1 when a lookup fails.

```bash
# _lk CMD... — _to CMD...; a status outside 0 and $LK_OK (a timeout, a git error, a missing tool) sets LOOKUP_FAILED.
# A failed lookup is no verdict: the caller stops instead of dropping the pending build. LK_OK names the answers (1 for is-ancestor).
_lkset() { case " 0 $LK_OK " in *" $1 "*) ;; *) LOOKUP_FAILED=1 ;; esac; }
_lk() { local _lkrc; _to "$@"; _lkrc=$?; _lkset "$_lkrc"; return $_lkrc; }
# _lkv VAR CMD... — _lk CMD..., its output (one trailing newline cut) in VAR; run in this shell so LOOKUP_FAILED survives.
# The status rides in the captured text, so no temp file outlives a kill.
_lkv() { local _v=$1 _o _r; shift; _o=$(_to "$@"; printf '\nrc=%s' "$?"); _r=${_o##*$'\n'rc=}; _o=${_o%$'\n'rc=*}; _lkset "$_r"; printf -v "$_v" %s "${_o%$'\n'}"; return "$_r"; }

# pr_merged TIP — TIP is in $TARGET: an ancestor, or $TARGET holds TIP's content for each path TIP changed
# since their fork (squash/rebase), or gh reports $PR_BRANCH merged into it with head TIP.
pr_merged() {
  local _sha _fork _g _l _n _p _eq
  LK_OK=1 _lkv _sha git rev-parse -q --verify "$1" 2>/dev/null || return 1
  LK_OK=1 _lk git merge-base --is-ancestor "$_sha" "$TARGET_SHA" 2>/dev/null && return 0
  LK_OK=1 _lkv _fork git merge-base "$_sha" "$TARGET_SHA" 2>/dev/null
  if [ -n "$_fork" ]; then
    _lkv _n git -c diff.relative=false diff --name-only "$_fork" "$_sha"
    if [ -n "$_n" ]; then
      # A path list cut short by a failure or timeout proves nothing, so it is read to a file and its status checked first.
      _l=$(mktemp) || { LOOKUP_FAILED=1; return 1; }
      if _lk git -c diff.relative=false diff --name-only --no-renames -z "$_fork" "$_sha" >"$_l"; then
        # Batches of 100 paths in this shell: the status of xargs differs between GNU (123) and BSD (1).
        _eq=1; set --
        while IFS= read -r -d '' _p; do
          set -- "$@" ":(top,literal)$_p"
          [ $# -ge 100 ] || continue
          LK_OK=1 _lk git -c diff.relative=false diff --quiet "$_sha" "$TARGET_SHA" -- "$@" || { _eq=; break; }
          set --
        done <"$_l"
        [ -z "$_eq" ] || [ $# -eq 0 ] || LK_OK=1 _lk git -c diff.relative=false diff --quiet "$_sha" "$TARGET_SHA" -- "$@" || _eq=
        [ -z "$_eq" ] || { rm -f "$_l"; return 0; }
      fi
      rm -f "$_l" # no trap: this runs in the session shell, whose own traps must survive
    fi
  fi
  # Last proof: gh, only as an executable (a function or alias cannot be bounded); no gh: not merged. A failed gh call is a failed lookup.
  _g=$(command -v gh) || return 1
  case $_g in /*) ;; *) return 1 ;; esac
  _lkv _n gh pr list --state merged --head "$PR_BRANCH" --base "$PR_BASE" --json headRefOid --jq '.[].headRefOid' 2>/dev/null || return 1
  grep -qx "$_sha" <<<"$_n"
}

# The last build counts as published once its -pr tip (PR_TIP_REF) is merged, even with the -pr deleted.
# One verdict for the leftover -pr branch; the refusal below reads it.
[ -n "$PR_BRANCH_TIP" ] && pr_merged "$PR_BRANCH_TIP" && PR_BRANCH_MERGED=1
# drop_pending runs the printed discard command.
DISCARD_PENDING="git update-ref -d $(shq "$PENDING_REF") && git update-ref -d $(shq "$PR_TIP_REF")"
drop_pending() { eval "$DISCARD_PENDING"; }
if [ -n "$PENDING_TIP" ]; then
  # The built tip must be merged; the -pr verdict counts only while the -pr holds it (amended).
  PR_BUILT_TIP=$(git rev-parse -q --verify "$PR_TIP_REF")
  BUILT_MERGED=
  if pr_merged "$PR_TIP_REF"; then BUILT_MERGED=1
  elif [ -n "$PR_BRANCH_TIP" ] && LK_OK=1 _lk git merge-base --is-ancestor "$PR_BUILT_TIP" "$PR_BRANCH_TIP" 2>/dev/null; then BUILT_MERGED=$PR_BRANCH_MERGED; fi
  # settle_pending applies the verdict once no refusal can follow.
  if [ -n "$BUILT_MERGED" ]; then PENDING_VERDICT=promote
  elif [ -n "$PR_BRANCH_MERGED" ] && { _lkv _ahead git rev-list --count "$PR_BRANCH_TIP" --not "$PR_BUILT_TIP" 2>/dev/null; [ "$_ahead" != 0 ]; }; then PENDING_VERDICT=unproven
  else PENDING_VERDICT=drop
  fi
  # A pending build at or behind a marker that was re-anchored by hand is stale, whatever its verdict: drop it, so neither the marker nor BASE moves back.
  if [ -n "$MARKER_TIP" ]; then
    _to git merge-base --is-ancestor "$PENDING_TIP" "$MARKER_TIP" 2>/dev/null; _a=$?
    [ $_a -le 1 ] || { echo "Cannot check $MARKER_REF; re-run." >&2; exit 1; }
    [ $_a != 0 ] || PENDING_VERDICT=stale
  fi
  [ "$PENDING_VERDICT" != promote ] && [ "$PENDING_VERDICT" != stale ] && [ -n "$LOOKUP_FAILED" ] && {
    # The commands also delete a leftover -pr: without that, a gh that always fails would refuse it on every later run.
    _D=${PR_BRANCH_TIP:+"git branch -D $(shq "$PR_BRANCH") && "}$DISCARD_PENDING
    echo "Cannot check whether the pending build is merged. Re-run, or choose one, then re-run:" >&2
    echo "  published (re-anchor): git update-ref $(shq "$MARKER_REF") $PENDING_TIP && $_D" >&2
    echo "  discard: $_D" >&2; exit 1; }
fi
settle_pending() {
  case $PENDING_VERDICT in
    # One transaction writes the marker and drops both pending refs.
    promote) if printf 'update %s %s\ndelete %s\ndelete %s\n' "$MARKER_REF" "$PENDING_TIP" "$PENDING_REF" "$PR_TIP_REF" | git update-ref --stdin; then :; else KEEP=1; echo "WARNING: could not record $MARKER_REF; next run will replay commits." >&2; fi ;;
    stale) drop_pending ;;
    drop)
      drop_pending
      printf '%s\n' "WARNING: dropped the pending build $PENDING_TIP: its merge into $_T is not proven, so its commits will be replayed. If it was merged (squash, rebase, or on a remote $_T not yet pulled), update $_T, then re-anchor: git update-ref $(shq "$MARKER_REF") $PENDING_TIP" >&2 ;;
  esac
}

[ "$PENDING_VERDICT" = promote ] && MARKER_TIP=$PENDING_TIP
if [ -n "$MARKER_TIP" ]; then
  _to git merge-base --is-ancestor "$MARKER_TIP" "$CUR"; _a=$?
  [ $_a -gt 1 ] && { echo "Cannot check $MARKER_REF; re-run." >&2; exit 1; }
  if [ $_a = 0 ]; then
    BASE="$MARKER_TIP"
  else
    # History rewritten: match patch-ids over kept paths, each published patch once. A published commit with no
    # equal patch counts when its files are unchanged from the published tip to $TARGET (squash, then rebase).
    # A copy taken from $TARGET whose files changed since (a revert) uses up its published patch, so work landed
    # again is picked. BASE is the heads of the leading run of published or unpicked (N) commits. Warn on an
    # unmatched published commit, a matched one above an unpublished one, a picked one with no patch-id, or a
    # failed lookup. Name a matched commit whose files $TARGET does not hold as published.
    # rw_git GIT-ARGS... — pinned, bounded git over the kept paths.
    rw_git() {
      set -- "$@" --no-color --no-ext-diff -- ':/'
      while IFS= read -r _p; do [ -n "$_p" ] && set -- "$@" ":(exclude,literal)$_p"; done <<RW_PATHS_EOF
$FILTER_PATHS
RW_PATHS_EOF
      TO=60 _to git -c color.ui=never -c diff.relative=false "$@"
    }
    REWRITE=WARN
    # Section and F commit lines start with a TAB; git quotes any path holding one, so none can match.
    if RW_L=$(TO=60 _to git rev-list --no-merges --left-only "$MARKER_TIP...$CUR" 2>/dev/null) &&
      RW_R=$(TO=60 _to git rev-list --no-merges --parents --topo-order --right-only "$MARKER_TIP...$CUR" --not "$TARGET_SHA" 2>/dev/null) &&
      RW_N=$(for H in $(printf '%s\n%s' "$RW_L" "$RW_R" | awk '{print $1}'); do picked "$H" || echo "$H"; done) &&
      RW_D=$(rw_git diff --name-only --no-renames "$MARKER_TIP" "$TARGET_SHA" 2>/dev/null) &&
      RW_F=$(rw_git log --full-history --name-only --no-renames --format='%x09%H' "$MARKER_TIP...$CUR" 2>/dev/null) &&
      RW_P=$(set -o pipefail; rw_git log -p --full-history --format='commit %H' "$MARKER_TIP...$CUR" | TO=60 _to git patch-id --stable); then
      REWRITE=$(printf '\tL\n%s\n\tR\n%s\n\tD\n%s\n\tF\n%s\n\tP\n%s\n\tN\n%s\n' "$RW_L" "$RW_R" "$RW_D" "$RW_F" "$RW_P" "$RW_N" |
        awk '/^\t[LRDFPN]$/{s=index("LRDFPN",substr($0,2));next}
          s==1&&NF{L[$1]=nl++} s==2&&NF{R[++n]=$1; inR[$1]=1; par[$1]=$0} s==3&&$0!=""{dif[$0]=1}
          s==4&&/^\t/{cur=substr($0,2);next} s==4&&$0!=""{nf[cur]++; if($0 in dif)nd[cur]++}
          s==5&&NF{pid[$2]=$1} s==6&&NF{np[$1]=1}
          END{ if(!nl){print "WARN";exit}
            for(c in pid){ if(c in L) lp[pid[c]]++; else { here[pid[c]]=1; if(!(c in inR)&&nd[c]>0) lp[pid[c]]-- } }
            for(c in L) if(!(c in np)&&((c in pid)?(!(pid[c] in here)&&nd[c]>0):nf[c]>0)){print "WARN";exit}
            for(i=n;i>=1;i--){ c=R[i]
              if(!(c in np)&&!(c in pid)){print "WARN";exit}
              if(!stop && (c in np || lp[pid[c]]>0)){if(!(c in np)){lp[pid[c]]--; if(nd[c]>0)held=held " " c}
                run[++k]=c; m=split(par[c],a," "); for(j=2;j<=m;j++)isp[a[j]]=1; continue}
              stop=1; if(lp[pid[c]]>0){print "WARN";exit} }
            for(j=1;j<=k;j++) if(!(run[j] in isp)) head=head " " run[j]
            print "OK" (head==""?" -":head); if(held!="")print held }')
    fi
    case $REWRITE in
      "OK -") ;;
      OK\ *)
        _nl=$'\n'
        BASE=${REWRITE%%"$_nl"*}; BASE=${BASE#OK }
        case $REWRITE in *"$_nl"*) printf '%s\n' "WARNING: treated as already published, but $_T does not hold the same content (reverted there, or changed since the merge):${REWRITE#*"$_nl"}. To publish them again, run this, then re-run after: git update-ref -d $(shq "$MARKER_REF") && $DISCARD_PENDING" >&2 ;; esac ;;
      *) printf '%s\n' "WARNING: $MARKER_REF is not an ancestor of $_B and its patches do not all match a commit here (history rewritten); using $_T as base. Re-anchor: git update-ref $(shq "$MARKER_REF") <rebased commit equivalent to last published tip>" >&2 ;;
    esac
  fi
elif [ -n "$PR_BRANCH_MERGED" ]; then
  printf '%s\n' "WARNING: $_P is merged into $_T but nothing is recorded as published for $_B in $PR_MODE mode, so every commit is picked again. If an earlier publish is merged, re-anchor: git update-ref $(shq "$MARKER_REF") <last published commit on $_B>" >&2
fi
PUBLISHED_STATE_DONE=1
```
