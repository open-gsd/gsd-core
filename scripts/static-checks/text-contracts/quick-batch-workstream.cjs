'use strict';

// A quick-batch run in a workstream keeps one batch (#6532): `init.quick-batch` reads BATCH.json in the scope of `--ws`,
// so every step call that opens that batch must get the same flag, or a resume with `--ws` looks for the batch where no
// step put it. Pinned: each `gsd_run quick-batch <verb>` is followed by the single-token forwarding expansion of #4772,
// except the verbs below, which decide from their arguments alone and open no planning file.

const FLAG = ' ${GSD_WS:+--ws=${GSD_WS##* }}';
const CALL = /gsd_run quick-batch ([a-z-]+)/g;
const PURE_VERBS = new Set([
  'cleanup-entry', 'effective-concurrency', 'filter-executed', 'merge-eligible', 'merge-routing', 'parse-args',
  'spawn-plan', 'verification-routing',
]);
const STEPS = [
  'batch-init', 'completion', 'merge-wave', 'planner-wave', 'research-phase', 'resume-mode', 'verification-wave',
  'worktree-dispatch',
];

module.exports = {
  id: 'quick-batch-workstream',
  issue: '#6532',
  check(ctx) {
    for (const rel of ['quick-batch.md', ...STEPS.map((step) => `quick-batch/steps/${step}.md`)]) {
      ctx.doc(`gsd-core/workflows/${rel}`)
        .has(/gsd_run quick-batch [a-z-]+/, 'the file must call a quick-batch verb')
        .satisfies((text) => {
          const bare = [...text.matchAll(CALL)].filter((m) => !PURE_VERBS.has(m[1]) && !text.startsWith(FLAG, m.index + m[0].length));
          return bare.length === 0 || `quick-batch ${bare[0][1]} without it`;
        }, 'every quick-batch call that opens the batch must forward GSD_WS');
    }
  },
};
