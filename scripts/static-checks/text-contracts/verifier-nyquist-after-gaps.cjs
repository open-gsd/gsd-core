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
      .has('On `ERROR`: if `PHASE_DIR` is wrong, set it and rerun it. Else set `nyquist_compliant: false` by hand first', 'each ERROR must name its remedy')
      .has(/frontmatter\.set "\$VALIDATION_FILE" --field nyquist_compliant --value false(?: \|\| exit| \|\| \{ [^\n{}]*\bexit "\$rc"; \})?\n\s*MARK=\$\(gsd_run query frontmatter\.get/, 'the mark is set, then read back')
      .before('--field nyquist_compliant --value false', 'gsd_run query verification.fingerprint {phaseDir}', 'the write must come before the fingerprint command');

    ctx.doc('gsd-core/workflows/execute-phase/steps/verify-phase-goal.md')
      .step('verifier_dispatch')
      // Since #7879 the status read and the commit are two calls. No verb test holds the commit, so this contract does.
      // The commit is for gaps_found only, and a failed commit does not block.
      .has(/When `status` is `gaps_found` and the phase folder has a `\*-VALIDATION\.md` file, commit/, 'VALIDATION.md must be committed only for gaps_found')
      .has(/gsd_run query commit "docs\(phase-\{phase_number\}\)[^\n]*--files "@run:phase_dir\/\*-VALIDATION\.md"\n/, 'the commit must name the VALIDATION.md file')
      .has(/A failed call is also a warning:\ntell the user that VALIDATION\.md was not committed/, 'a failed commit must be visible and must not block')
      .lacks(/query commit [^\n]*2>/, "the commit's stderr must not be redirected")
      .lacks('frontmatter.set', 'the shared step writes nothing itself');
  },
};
