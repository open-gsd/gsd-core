'use strict';

// #7219: the two wrap-up workflows add a routing line to the project's CLAUDE.md. Text between a `GSD:` start marker and
// its end marker is generated and replaced, so both steps name a place outside every marker pair, in the same words.

const WORKFLOWS = 'gsd-core/workflows';

const PLACEMENT = [
  'Search the whole file first, and leave an existing routing line as it is.',
  'Otherwise, when the file has `<!-- GSD:...-start -->` / `<!-- GSD:...-end -->` markers, add the line after the last end marker, never between a start marker and its end marker, because that text is generated and replaced.',
  'With no markers, add it at the end of the file.',
].join(' ');

const CRITERION = '- [ ] Project CLAUDE.md has the auto-load routing line, a newly added one outside every `GSD:` marker pair';

module.exports = {
  id: 'wrap-up-routing-line',
  issue: '#7219',
  check(ctx) {
    for (const name of ['spike-wrap-up.md', 'sketch-wrap-up.md']) {
      const doc = ctx.doc(`${WORKFLOWS}/${name}`);
      doc.step('update_claude_md')
        .has(PLACEMENT, 'update_claude_md must keep the routing line outside the generated GSD sections and add it only once');
      doc.has(CRITERION, 'the success criteria must require a newly added routing line outside every GSD marker pair');
    }
  },
};
