'use strict';

// code-review:post hooks (#5745): the dispatch paragraph of code-review-disposition.md states the two argument
// forms that hand the phase, the phase directory and the workstream to a ref.skill and a ref.command hook.
// Was a case of tests/code-review-pipeline-regression.test.cjs.

const DISPOSITION = 'gsd-core/workflows/execute-phase/steps/code-review-disposition.md';
const PARAGRAPH = '**`code-review:post` (#5745).**';

module.exports = {
  id: 'code-review-post-hooks',
  issue: '#5745',
  check(ctx) {
    ctx.doc(DISPOSITION).satisfies((text) => {
      const line = text.split(/\r?\n/).find((l) => l.startsWith(PARAGRAPH));
      if (!line) return 'the dispatch paragraph does not exist';
      const missing = [
        '`args="${PHASE_NUMBER} --phase-dir ${PHASE_DIR}${GSD_WS:+ ${GSD_WS}}"`',
        '`: "${GSD_WS?}"; gsd_run ${ref.command} --phase "${PHASE_NUMBER}" --phase-dir "${PHASE_DIR}" ${GSD_WS:+--ws=${GSD_WS##* }} --raw`',
      ].filter((form) => !line.includes(form));
      return missing.length === 0 || `the dispatch paragraph lacks ${missing.join(' and ')}`;
    }, 'the code-review:post paragraph must hand phase, phase dir and workstream to its hooks');
  },
};
