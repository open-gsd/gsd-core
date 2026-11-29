#!/usr/bin/env bash
# build.sh head|base : builds <arm>/project (pristine) and <arm>/prompt.iter2.txt.
# No reviewer is run.
set -euo pipefail
. "$(dirname "$(readlink -f "$0")")/lib/env.sh"
arm=${1:?head|base}; wt_of "$arm" >/dev/null
P=$W/$arm/project; rm -rf "${W:?}/$arm"; mkdir -p "$P/src" "$P/phase" "$P/tmp"
cp "$A"/lib/fixture/{config,lockout,messages,auth}.js "$P/src/"
if [ "$arm" = head ]; then
  # dispatch (shipped fence; only review-lane dispatch-step stubbed) -> writes lane dir
  # + persisted evidence state under TMPDIR
  run_shipped dispatch head "$P" > "$W/$arm/dispatch.block.txt" 2> "$W/$arm/dispatch.stderr.txt"
  # the iteration-1 reviewer's output
  cp "$A/lib/fixture/01-REVIEW.md" "$P/phase/01-REVIEW.md"
  # shipped commit_review fence with FIX_AUTO=true and LANE_RUN_DIR set
  run_shipped commit head "$P" > "$W/$arm/commit.out.txt"
else
  cp "$A/lib/fixture/01-REVIEW.md" "$P/phase/01-REVIEW.md"
fi
"$A/prompt.sh" "$arm" "$P" > "$W/$arm/prompt.iter2.txt"
echo "built $W/$arm"
