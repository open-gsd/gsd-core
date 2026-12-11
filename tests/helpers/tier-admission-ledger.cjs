'use strict';

/**
 * Admission ledger for a conformance tier (ADR-4641, amended by #6958).
 *
 * A ledger is a text file with one line per tier file: `<path><TAB><reason>`, sorted by path. Lines that are
 * blank or start with `#` are comments. A tier is bounded by its ledger: the set of files a fresh sweep puts in
 * the tier must equal the set of paths the ledger lists, in both directions. Two branches that admit different
 * files add different lines: lines that land in different places of the sorted file merge cleanly, while two lines
 * that sort into the same gap can still conflict textually, and the resolution is to keep both lines. The tier's
 * size is the ledger's length, and nobody types it by hand.
 */

/**
 * Parse ledger text into entries. Returns `{ entries, problems }`; `problems` is a list of human-readable
 * format faults (missing reason, duplicate path, out-of-order path) so a caller can name every one.
 */
function parseLedger(text) {
  const entries = [];
  const problems = [];
  const seen = new Set();
  let previous = null;
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '' || line.startsWith('#')) continue;
    const tab = line.indexOf('\t');
    const file = tab === -1 ? line.trim() : line.slice(0, tab).trim();
    const reason = tab === -1 ? '' : line.slice(tab + 1).trim();
    if (file === '') problems.push(`line ${i + 1}: has no path (expected "<path><TAB><#issue: reason>")`);
    if (reason === '') problems.push(`line ${i + 1}: ${file} has no reason (expected "<path><TAB><#issue: reason>")`);
    if (seen.has(file)) problems.push(`line ${i + 1}: ${file} is listed twice`);
    if (previous !== null && file < previous) problems.push(`line ${i + 1}: ${file} is out of order (sorted by path, after ${previous})`);
    seen.add(file);
    previous = file;
    entries.push({ path: file, reason });
  }
  return { entries, problems };
}

/**
 * Compare a fresh sweep's file set with a ledger. Returns `{ missing, stale }`: files in the tier with no
 * ledger line, and ledger lines whose file is no longer in the tier. Both sorted.
 */
function diffTierAgainstLedger(tierFiles, entries) {
  const tier = new Set(tierFiles);
  const ledger = new Set(entries.map((e) => e.path));
  return {
    missing: [...tier].filter((f) => !ledger.has(f)).sort(),
    stale: [...ledger].filter((f) => !tier.has(f)).sort(),
  };
}

/**
 * Assert a tier's file set equals its ledger. The message names every file at fault and the edit that fixes it.
 * `assert` is the caller's `node:assert/strict`.
 */
function assertTierMatchesLedger(assert, tierFiles, ledgerText, label, ledgerRel) {
  assert.ok(tierFiles.length > 0, `expected a nonzero ${label} conformance tier`);
  const { entries, problems } = parseLedger(ledgerText);
  assert.deepEqual(problems, [], `${ledgerRel} is malformed`);
  const { missing, stale } = diffTierAgainstLedger(tierFiles, entries);
  assert.ok(
    missing.length === 0,
    `the ${label} conformance tier admitted ${missing.length} file(s) with no line in ${ledgerRel} (ADR-4641 amended by #6958): ` +
      `${missing.join(', ')}. Add one line per file, "<path><TAB><#issue: why it needs a real ${label} lane>", in sorted position.`,
  );
  assert.ok(
    stale.length === 0,
    `${ledgerRel} lists ${stale.length} file(s) that left the ${label} conformance tier: ${stale.join(', ')}. ` +
      'Delete those lines so the bound only tightens.',
  );
}

module.exports = { parseLedger, diffTierAgainstLedger, assertTierMatchesLedger };
