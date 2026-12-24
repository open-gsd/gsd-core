'use strict';

// A gaps_found verdict leaves no compliance claim behind (#7233): validate-phase sets `nyquist_compliant: true`
// before the verifier runs, so the verifier takes it back for gaps_found only, before it fingerprints the covered
// files, and the shared verification step commits the corrected VALIDATION.md.

module.exports = {
  id: 'verifier-nyquist-after-gaps',
  issue: '#7233',
  check(ctx) {
    ctx.doc('agents/gsd-verifier.md')
      .slice('<output>', '</output>')
      .has(/only when the final status \(Step 9, after 9b\) is `gaps_found`/i, 'the compliance block must be limited to a final gaps_found')
      .before('--field nyquist_compliant --value false', 'gsd_run query verification.fingerprint {phaseDir}', 'the write must come before the fingerprint command');

    ctx.doc('gsd-core/workflows/execute-phase/steps/verify-phase-goal.md')
      .step('verifier_dispatch')
      .has(/\[ "\$STATUS" = "gaps_found" \] && \[ -n "\$VALIDATION_FILE" \]; then\n\s*gsd_run query commit "docs\(phase-[^\n]*--files "\$\{VALIDATION_FILE\}"[^\n]*\|\| true/, 'gaps_found must commit VALIDATION.md, only for gaps_found and without blocking')
      .lacks('frontmatter.set', 'the shared step writes nothing itself');
  },
};
