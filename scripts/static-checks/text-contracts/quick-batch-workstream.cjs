'use strict';

// A quick-batch run in a workstream keeps one batch (#6532): `init.quick-batch` reads BATCH.json in the scope of `--ws`,
// so every step call that creates, reads or writes that batch must get the same flag, or a resume with `--ws` looks for
// the batch where no step put it. Pinned: each `gsd_run quick-batch create|resume|update|complete` is followed by the
// single-token forwarding expansion of #4772. The verbs that never open BATCH.json take no flag and are not checked.

const FLAG = ' ${GSD_WS:+--ws=${GSD_WS##* }}';
const CALL = /gsd_run quick-batch (?:create|resume|update|complete)\b/g;
const STEPS = ['batch-init', 'completion', 'merge-wave', 'planner-wave', 'resume-mode', 'worktree-dispatch'];

module.exports = {
  id: 'quick-batch-workstream',
  issue: '#6532',
  check(ctx) {
    for (const step of STEPS) {
      ctx.doc(`gsd-core/workflows/quick-batch/steps/${step}.md`)
        .has(/gsd_run quick-batch (?:create|resume|update|complete)\b/, 'the step must open the batch through a quick-batch verb')
        .satisfies(
          (text) => [...text.matchAll(CALL)].every((m) => text.startsWith(FLAG, m.index + m[0].length))
            || 'a quick-batch call that opens BATCH.json does not forward --ws',
          'every quick-batch create/resume/update/complete call must forward GSD_WS',
        );
    }
  },
};
