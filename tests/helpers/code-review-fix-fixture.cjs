'use strict';

// The fixture of the --fix --auto cases (#7878): the two report texts, and a project with a started `--fix` run.

const h = require('./code-review-run-cli.cjs');

const review = (status, { files = ['src/a.js', 'src/b.js'], body = [] } = {}) => [
  '---', 'phase: 02-b', `status: ${status}`, 'depth: standard', 'files_reviewed: 2', 'files_reviewed_list:',
  ...files.map((f) => `  - ${f}`), '---', '', '# Phase 2: Code Review Report', '', ...body,
].join('\n');
const fixReport = (inScope) => [
  '---', 'phase: 02-b', 'status: partial', ...(inScope === null ? [] : [`findings_in_scope: ${inScope}`]),
  'fixed: 1', 'skipped: 1', 'iteration: 1', '---', '', '# Fixes', '',
].join('\n');

/** A project with a committed REVIEW.md and a started `--fix` run. */
function fixture(t, { text = '2 --fix --auto', status = 'issues_found', files, sources, workstream = null, config } = {}) {
  const { root, phase } = h.project(t, { workstream, sources, config });
  const paths = {
    review: `${phase}/02-REVIEW.md`,
    fix: `${phase}/02-REVIEW-FIX.md`,
  };
  h.write(root, paths.review, review(status, { files }));
  h.commit(root, 'docs(02): add code review report');
  const { run } = h.start(root, text);
  const call = (name, ...rest) => h.verb(root, name, run, ...rest);
  return {
    root,
    phase,
    run,
    paths,
    fixStart: () => call('review.fix-start'),
    loop: (after) => call('review.fix-loop', ...(after ? ['--after', after] : [])),
    fixer: (inScope = 2) => h.write(root, paths.fix, fixReport(inScope)),
    reviewer: (next = 'issues_found', options) => h.write(root, paths.review, review(next, options ?? { files })),
  };
}

module.exports = { review, fixReport, fixture };
