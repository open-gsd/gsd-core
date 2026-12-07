'use strict';

// ship.md (#5354): the TDD Audit drops the seal commit by its subject, so the audit rule and the seal step must name the same one.

module.exports = {
  id: 'tdd-audit-seal-subject',
  issue: '#5354',
  check(ctx) {
    ctx.doc('gsd-core/workflows/ship.md').satisfies((text) => {
      const committed = text.match(/query commit "docs\(\$\{padded_phase\}\)(: [^"]+)"/);
      return (committed !== null && text.includes(`\`docs(<any phase>)${committed[1]}\``)) || 'the TDD Audit must drop the subject that the seal step commits';
    }, 'seal commit subject parity');
  },
};
