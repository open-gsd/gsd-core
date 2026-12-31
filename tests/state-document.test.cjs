'use strict';

/**
 * state-document.test.cjs
 *
 * Characterization tests for the STATE.md pipe-table branch of
 * stateReplaceField / stateExtractField / stateReplaceFieldWithFallback
 * (issue #2880, ADR-2143 §3/§4). These lock byte-identical behaviour across
 * the migration of the table branch off a hand-rolled whole-document regex
 * onto a line-scan + byte-range splice (see gsd-core/bin/lib/state-document.cjs
 * locateFieldRow). Any future re-implementation of the table branch must keep
 * every assertion below true.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');
const { LOOP_HOOK_POINT_CLI_TIMEOUT_MS } = require('./helpers/timeouts.cjs');

const {
  stateReplaceField,
  stateExtractField,
  stateFieldValue,
  stateReplaceFieldWithFallback,
  editedLineContinuation,
  stateFieldContinuation,
  insertMissingSessionFields,
  readableEditedBoldLabel,
  FIELD_LINE_BREAK_RE,
  maskFencedLines,
  writeOutsideFences,
  markdownFencedBlocks,
  fieldContinuationEnd,
  computeProgressPercent,
  collectOpenPhases,
  findProgressPercent,
} = require('../gsd-core/bin/lib/state-document.cjs');
const { extractFrontmatter, stripFrontmatter } = require('../gsd-core/bin/lib/frontmatter.cjs');
const { SCOPE } = require('../gsd-core/bin/lib/planning-scope.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

describe('stateReplaceField — table branch (characterization, #2880)', () => {
  test('replaces a two-cell row in place', () => {
    const input = '| Current Phase | 3 |';
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, '| Current Phase | 7 |');
  });

  test('returns null for a three-cell row', () => {
    const input = '| Current Phase | 3 | x |';
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, null);
  });

  test('matches the field name case-insensitively and preserves its original casing', () => {
    const input = '| current phase | 3 |';
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, '| current phase | 7 |');
  });

  test('replaces a row that has a header and delimiter above it', () => {
    const input = ['| F | V |', '| --- | --- |', '| Current Phase | 3 |'].join('\n');
    const expected = ['| F | V |', '| --- | --- |', '| Current Phase | 7 |'].join('\n');
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, expected);
  });

  test('replaces a header-less legacy row', () => {
    const input = '| Current Phase | 3 |';
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, '| Current Phase | 7 |');
  });

  test('replaces only the first of two rows naming the same field', () => {
    const input = ['| Current Phase | 3 |', '| Current Phase | 9 |'].join('\n');
    const expected = ['| Current Phase | 7 |', '| Current Phase | 9 |'].join('\n');
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, expected);
  });

  test('returns null when the value cell contains a pipe', () => {
    const input = '| Current Phase | a|b |';
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, null);
  });

  test('inserts before the closing pipe when the value cell is all whitespace', () => {
    const input = '| Current Phase |  |';
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, '| Current Phase |  7|');
  });

  test('never treats a delimiter row as a field', () => {
    const input = '| --- | --- |';
    const result = stateReplaceField(input, '---', 7);
    assert.equal(result, null);
  });

  test('ignores an indented row', () => {
    const input = '  | Current Phase | 3 |';
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, null);
  });

  test('inserts a dollar-sign pattern verbatim', () => {
    const input = '| Current Phase | 3 |';
    const result = stateReplaceField(input, 'Current Phase', '$&X');
    assert.equal(result, '| Current Phase | $&X |');
  });

  test("preserves the row's exact interior padding", () => {
    const input = '|   Current Phase   |   3   |';
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, '|   Current Phase   |   7   |');
  });

  test('returns null when the field is absent', () => {
    const input = '| Other | 3 |';
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, null);
  });

  test('returns null for empty content', () => {
    const result = stateReplaceField('', 'Current Phase', 7);
    assert.equal(result, null);
  });
});

describe('stateReplaceField — CRLF (#2880)', () => {
  test('preserves CRLF line endings byte-for-byte', () => {
    const input = ['| F | V |', '| --- | --- |', '| Current Phase | 3 |', ''].join('\r\n');
    const expected = ['| F | V |', '| --- | --- |', '| Current Phase | 7 |', ''].join('\r\n');
    const result = stateReplaceField(input, 'Current Phase', 7);
    assert.equal(result, expected);
  });

  test('replaces a bold field on a CRLF document', () => {
    const input = ['**Status:** old', ''].join('\r\n');
    const expected = ['**Status:** new', ''].join('\r\n');
    const result = stateReplaceField(input, 'Status', 'new');
    assert.equal(result, expected);
  });

  test('replaces a row terminated by a lone carriage return', () => {
    const input = ['| Phase | 3 |', '| Other | 9 |'].join('\r');
    const expected = ['| Phase | 5 |', '| Other | 9 |'].join('\r');
    const result = stateReplaceField(input, 'Phase', 5);
    assert.equal(result, expected);
  });
});

// #4010: when a STATE.md body field is empty, the label-to-value gap `\s*` in
// stateReplaceField's bold/plain patterns crossed the newline and `(.*)` ate the
// following line, which the rebuild then discarded — silent data-loss. The fix
// confines the gap to same-line whitespace (`[ \t]*`, mirroring the already-
// correct read side at stateExtractField) and pins the separator to a single
// space when the label line had none (no glued `**Status:**value`). These assert
// the EXACT output so the glued shape cannot pass (ADR-3180 §7.7 same-line owner).
describe('stateReplaceField — empty field preserves the following line (#4010)', () => {
  test('bold empty field: value lands on the label line, next line survives, no glue', () => {
    const input = '**Status:**\n**Current Plan:** 2 of 5';
    const expected = '**Status:** Executing Phase 5\n**Current Plan:** 2 of 5';
    assert.equal(stateReplaceField(input, 'Status', 'Executing Phase 5'), expected);
  });

  test('plain empty field: value lands on the label line, next line survives, no glue', () => {
    const input = 'Status:\nCurrent Plan: 2 of 5';
    const expected = 'Status: Executing Phase 5\nCurrent Plan: 2 of 5';
    assert.equal(stateReplaceField(input, 'Status', 'Executing Phase 5'), expected);
  });

  test('bold empty field on a CRLF document preserves the following line', () => {
    const input = '**Status:**\r\n**Current Plan:** 2 of 5';
    const expected = '**Status:** Executing Phase 5\r\n**Current Plan:** 2 of 5';
    assert.equal(stateReplaceField(input, 'Status', 'Executing Phase 5'), expected);
  });

  test('plain empty field on a CRLF document preserves the following line', () => {
    const input = 'Status:\r\nCurrent Plan: 2 of 5';
    const expected = 'Status: Executing Phase 5\r\nCurrent Plan: 2 of 5';
    assert.equal(stateReplaceField(input, 'Status', 'Executing Phase 5'), expected);
  });

  test('non-empty bold field stays byte-identical to prior behaviour', () => {
    const input = '**Status:** Planning\n**Current Plan:** 2 of 5';
    const expected = '**Status:** Executing Phase 5\n**Current Plan:** 2 of 5';
    assert.equal(stateReplaceField(input, 'Status', 'Executing Phase 5'), expected);
  });

  // Boundary: a NON-EMPTY field written with no label-to-value separator at all
  // (a hand-edited `**Status:**Planning`). The narrowed `[ \t]*` gap captures
  // nothing, so joinFieldReplacement synthesizes a single space — an intentional
  // normalization, NOT byte-identical to the pre-fix glued output. Pins that the
  // following line still survives and exactly one space is inserted, matching the
  // scoped byte-identity claim in joinFieldReplacement's JSDoc. (#4010)
  test('non-empty bold field with no separator gains one inserted space, next line survives', () => {
    const input = '**Status:**Planning\n**Current Plan:** 2 of 5';
    const expected = '**Status:** Executing Phase 5\n**Current Plan:** 2 of 5';
    assert.equal(stateReplaceField(input, 'Status', 'Executing Phase 5'), expected);
  });

  test('E2E: transitionCore update of an empty field preserves the next line (ADR-3180 Decision 4(c))', () => {
    const { transitionCore } = require('../gsd-core/bin/lib/state-transition.cjs');
    const content = '## Current Position\n\n**Status:**\n**Current Plan:** 2 of 5';
    const result = transitionCore(content, { kind: 'update', field: 'Status', value: 'Executing Phase 5' });
    assert.equal(result.content, '## Current Position\n\n**Status:** Executing Phase 5\n**Current Plan:** 2 of 5');
    assert.deepEqual(result.updated, ['Status']);
  });

  // Boundary: an empty field that is the LAST line (no following line at all).
  // `.*` matches the empty tail with no newline to cross, so the value simply
  // lands on the label line — nothing beyond it to preserve or corrupt.
  test('bold empty field at end-of-document (no following line) gets the value on its line', () => {
    assert.equal(stateReplaceField('**Status:**', 'Status', 'Executing Phase 5'), '**Status:** Executing Phase 5');
  });

  test('plain empty field at end-of-document (no following line) gets the value on its line', () => {
    assert.equal(stateReplaceField('Status:', 'Status', 'Executing Phase 5'), 'Status: Executing Phase 5');
  });

  // Boundary: two consecutive empty fields. Only the targeted label line takes
  // the value; the adjacent empty field's line must survive untouched (the read
  // side matches the FIRST label, so the second empty field cannot be swallowed).
  test('two consecutive empty fields: only the target is filled, the other empty field survives', () => {
    const input = '**Status:**\n**Current Plan:**\n**Progress:** 3 of 5';
    const expected = '**Status:** Executing Phase 5\n**Current Plan:**\n**Progress:** 3 of 5';
    assert.equal(stateReplaceField(input, 'Status', 'Executing Phase 5'), expected);
  });

  // Boundary: an EMPTY new value on an empty field. joinFieldReplacement's
  // needsSeparator branch must NOT synthesize a trailing space (value.length is
  // 0), so the label line is left as the bare `**Status:**` and the following
  // line is still preserved — no dangling separator, no line eaten.
  test('empty new value on an empty field leaves a bare label and preserves the following line', () => {
    const input = '**Status:**\n**Current Plan:** 2 of 5';
    const expected = '**Status:**\n**Current Plan:** 2 of 5';
    assert.equal(stateReplaceField(input, 'Status', ''), expected);
  });
});

// #4243: the bold branch of stateReplaceField was UNANCHORED
// (`(\*\*Field:\*\*[ \t]*)(.*)` with no ^ and no /m), so a bold label quoted
// MID-SENTENCE inside prose — the issue's `**Status:**` inside an Accumulated
// Context bullet — captured the rewrite and destroyed the rest of the line,
// silently, while the real field went stale or was updated elsewhere. The fix
// anchors the bold form to line start with same-line leading whitespace
// (`^([ \t]*\*\*Field:\*\*[ \t]*)`, 'im'), reusing #4010's same-line
// confinement idiom and #4186's recognition-by-anchoring discipline. These rows
// pin the corruption shapes; rows further down pin the negative space
// (legitimate line-start bold updates are byte-identical, branch order and
// first-occurrence-wins unchanged).
describe('stateReplaceField — anchored bold form leaves prose lookalikes untouched (#4243)', () => {
  // The issue's verbatim prose line: a bold label quoted for documentation
  // purposes inside a bullet, with the real field in the plain template form.
  const ISSUE_PROSE_LINE =
    '- [Phase 170]: archived files gained a `**Status:**Ready to execute` marker. Must not change.';

  // ROW 1 — the failing-first regression from the issue. The lookalike must
  // survive byte-identically and the REAL plain field must take the update.
  test('issue repro: mid-sentence **Status:** lookalike survives, real plain field updates', () => {
    const input = [
      '## Current Position',
      '',
      'Phase: 5 of 9',
      'Plan: 2 of 6',
      'Status: Ready to execute',
      'Last activity: 2026-08-01 — did a thing',
      '',
      '## Accumulated Context',
      '',
      '### Decisions',
      '',
      ISSUE_PROSE_LINE,
      '',
    ].join('\n');
    const result = stateReplaceField(input, 'Status', 'Executing Phase 901');
    assert.notEqual(result, null, 'the real plain field must still match');
    assert.ok(
      result.includes(ISSUE_PROSE_LINE),
      `prose lookalike must survive byte-identically, got:\n${result}`,
    );
    assert.ok(
      /^Status: Executing Phase 901$/m.test(result),
      'the real plain Status line must take the update',
    );
    assert.ok(
      !result.includes('Executing Phase 901` marker'),
      'the rewrite must not bleed into the prose occurrence',
    );
  });

  test('lookalike ordered BEFORE the real bold field: prose survives, bold field updates', () => {
    const input = [
      '## Accumulated Context',
      '',
      ISSUE_PROSE_LINE,
      '',
      '## Current Position',
      '',
      '**Status:** Ready to execute',
      '',
    ].join('\n');
    const result = stateReplaceField(input, 'Status', 'Executing Phase 901');
    assert.notEqual(result, null);
    assert.ok(result.includes(ISSUE_PROSE_LINE), `prose lookalike must survive, got:\n${result}`);
    assert.ok(
      /^\*\*Status:\*\* Executing Phase 901$/m.test(result),
      'the real line-start bold field must take the update',
    );
  });

  test('mid-word lookalike with no real field: returns null (honest absence), never a rewrite', () => {
    const input = 'Prose mentions text**Status:**tail mid-word and nothing else.';
    assert.equal(stateReplaceField(input, 'Status', 'Executing Phase 901'), null);
  });

  // A list-item bold label (`- **Status:** value`) is prose-shaped for the
  // writer: no STATE.md writer emits body fields as list items, and treating
  // a bullet as a field write target is exactly the #4243 corruption class.
  // The read side's own vocabulary (bold anywhere) is untouched; the writer
  // reports honest absence instead.
  test('list-item bold label is not a write target: returns null, bullet untouched', () => {
    const input = '- **Status:** resolved in the archived review';
    assert.equal(stateReplaceField(input, 'Status', 'new'), null);
  });

  // Every field the regex serves: a document whose ONLY occurrence of the
  // label is a mid-sentence lookalike must yield null — no served field may
  // be rewritten from prose.
  test('mid-sentence lookalike yields null for every served field', () => {
    const servedFields = [
      'Status', 'Phase', 'Plan', 'Current Plan', 'Current Phase', 'Current Phase Name',
      'Last Activity', 'Last Activity Description', 'Total Phases', 'Total Plans in Phase',
      'Progress', 'Completed Phases', 'Stopped At',
    ];
    for (const field of servedFields) {
      const input = `Some prose sentence quoting a **${field}:** label mid-sentence, plus trailing words.`;
      assert.equal(
        stateReplaceField(input, field, 'NEW'),
        null,
        `mid-sentence **${field}:** lookalike must not match (got a rewrite)`,
      );
    }
  });

  test('lookalike plus real plain field: only the real plain line changes (representative fields)', () => {
    const cases = [
      { field: 'Status', plain: 'Status: Ready to execute' },
      { field: 'Phase', plain: 'Phase: 5 of 9' },
      { field: 'Last Activity', plain: 'Last Activity: 2026-08-01 — did a thing' },
    ];
    for (const { field, plain } of cases) {
      const lookalike = `- notes: the **${field}:** label was archived here. Keep it.`;
      const input = [plain, '', '## Accumulated Context', '', lookalike, ''].join('\n');
      const result = stateReplaceField(input, field, 'NEW VALUE');
      assert.notEqual(result, null, `${field}: real plain field must match`);
      assert.ok(
        result.includes(lookalike),
        `${field}: lookalike line must survive byte-identically, got:\n${result}`,
      );
    }
  });

  // Negative space: an INDENTED line-start bold field is still a field (the
  // doc's form ranking reads bold anywhere in the section; the writer keeps
  // same-line indentation writable), and the indent is preserved.
  test('indented line-start bold field still updates, indent preserved', () => {
    const input = '  **Status:** old';
    const result = stateReplaceField(input, 'Status', 'new');
    assert.equal(result, '  **Status:** new');
  });

  // Negative space + fix-shape pin: leading blank lines before the label are
  // NOT swallowed. The anchor's leading class is same-line whitespace only
  // (`[ \t]*`, #4010's idiom); the issue's suggested `^\s*` variant would
  // consume the newlines into the match and drop them on rebuild.
  test('leading blank lines before a bold label survive byte-identically', () => {
    const input = '\n\n**Status:** Ready';
    const result = stateReplaceField(input, 'Status', 'Executing Phase 5');
    assert.equal(result, '\n\n**Status:** Executing Phase 5');
  });

  test('CRLF document: lookalike survives with CRLF intact, real plain field updates', () => {
    const input = [
      'Status: Ready to execute',
      '',
      '## Accumulated Context',
      '',
      ISSUE_PROSE_LINE,
      '',
    ].join('\r\n');
    const result = stateReplaceField(input, 'Status', 'Executing Phase 901');
    assert.notEqual(result, null);
    assert.ok(result.includes(ISSUE_PROSE_LINE), `prose lookalike must survive, got:\n${result}`);
    assert.ok(result.includes('\r\n'), 'CRLF endings must be preserved');
    assert.ok(/^Status: Executing Phase 901\r?$/m.test(result), 'real plain field must update');
  });

  // Negative space: branch ORDER is unchanged — a line-start bold field still
  // beats the plain form, and only the first bold occurrence is replaced.
  test('line-start bold still beats the plain form (branch order unchanged)', () => {
    const input = '**Status:** old bold\nStatus: old plain';
    const result = stateReplaceField(input, 'Status', 'new');
    assert.equal(result, '**Status:** new\nStatus: old plain');
  });

  test('two line-start bold occurrences: only the first is replaced', () => {
    const input = '**Status:** first\n**Status:** second';
    const result = stateReplaceField(input, 'Status', 'new');
    assert.equal(result, '**Status:** new\n**Status:** second');
  });

  // #4010 same-line adjacency under the anchor: an empty bold field's value
  // lands on its own line and the following line survives.
  test('anchored bold branch keeps the #4010 empty-field boundary', () => {
    const input = '  **Status:**\n  **Current Plan:** 2 of 5';
    const result = stateReplaceField(input, 'Status', 'Executing Phase 5');
    assert.equal(result, '  **Status:** Executing Phase 5\n  **Current Plan:** 2 of 5');
  });
});

// #5007 (Phase 6 / ADR-4910 amendment): the bold branch above was migrated
// off its hand-rolled `\*\*${escaped}:\*\*` regex onto `parsePlanningDoc` for
// LOCATING the field, the same migration shape as src/phase.cts's "Depends
// on" field (#5007). These rows pin the behaviours the migration must
// preserve OR deliberately widen — see the inline comment on
// stateReplaceField itself for the full rationale of each deviation from a
// bare findField() call, and for why the write is a LOCAL full-rest-of-line
// splice against `content` rather than a call through `setFieldValue`.
describe('stateReplaceField — bold branch migrated onto the PlanningDoc seam (#5007)', () => {
  // The exact bug class TRAILING_SEPARATOR_RE / setFieldValue's round-trip
  // check guards against (#4917 finding 2): a value containing the
  // grammar's own ` — ` separator token. Migrating this branch naively onto
  // a bare findField()/setFieldValue() call would have made such a write
  // silently no-op (findField finds the field, setFieldValue refuses,
  // stateReplaceField falls through and returns null) — this pins that the
  // local full-rest-of-line splice still writes it, untruncated. See
  // tests/planning-document.test.cjs row 32 for why this write path is
  // local to this module rather than a shared `setFieldValue` option.
  test('a value containing the trailing " — " separator is written, not silently dropped', () => {
    const input = '**Core value:** Something else';
    const result = stateReplaceField(input, 'Core value', 'Ship the seam — narrow, not delete the guard');
    assert.equal(result, '**Core value:** Ship the seam — narrow, not delete the guard');
  });

  // ROUND-TRIP REGRESSION (the corruption a code review flagged in the
  // original allowSeparator-based migration, confirmed by direct
  // reproduction before this fix): the value written above must also read
  // back CORRECTLY through the REAL production read path for this field —
  // `stateExtractField`'s own regex, `(.+)` to end of line, which does NOT
  // split on ` — ` the way `parseBoldFieldLine` does. Before this fix, the
  // write was byte-correct but nothing verified the read side; this closes
  // that gap for the actual call path STATE.md fields are read through.
  test('a separator-containing value round-trips losslessly through the real read path (stateExtractField)', () => {
    const input = '**Current Phase:** 1';
    const written = stateReplaceField(input, 'Current Phase', '1 — COMPLETE');
    assert.equal(written, '**Current Phase:** 1 — COMPLETE');
    assert.equal(stateExtractField(written, 'Current Phase'), '1 — COMPLETE');
  });

  // Case-insensitive label lookup is preserved (not findField's exact
  // match) — mirrors the removed regex's `i` flag, which state.cts /
  // state-transition.cts's explicit case-variant fallback-call pairs
  // ('Last Activity' / 'Last activity') depend on SOME lookup succeeding
  // regardless of which spelling is actually present in the document.
  test('label lookup stays case-insensitive: a lower-cased fieldName still matches an upper-cased label', () => {
    const input = '**Status:** Ready to execute';
    const result = stateReplaceField(input, 'status', 'Executing Phase 5');
    assert.equal(result, '**Status:** Executing Phase 5');
  });

  // Intentional, precedented widening (same as the "Depends on" migration,
  // src/phase.cts, #5007): BOLD_FIELD_RE recognizes BOTH bold-placement
  // spellings, so `**Label**: value` (colon outside) now also matches,
  // where the removed regex recognized only `**Label:**` (colon inside)
  // and this form matched NEITHER the bold nor the plain pattern before
  // (the plain pattern requires the line to start with the bare label
  // text, not `**`) — so it was previously a silent no-op.
  test('the colon-outside bold placement (**Label**: value) now also matches (widening, was previously a no-op)', () => {
    const input = '**Status**: Ready to execute';
    const result = stateReplaceField(input, 'Status', 'Executing Phase 5');
    assert.equal(result, '**Status**: Executing Phase 5');
  });

  // Parity with the removed regex's unconditional-clobber contract: the
  // OLD `joinFieldReplacement` call always discarded the entire captured
  // tail (both what the seam calls valueSpan AND trailingSpan) and replaced
  // it wholesale — there was never a "preserve a hand-written trailing
  // annotation" behaviour on this branch to preserve. `allowSeparator`'s
  // full-rest-of-line write reproduces that: any pre-existing trailing
  // annotation on the field's line is replaced, not kept.
  test('a pre-existing trailing annotation on the field line is replaced, matching the prior clobber-whole-tail contract', () => {
    const input = '**Plans:** short — a hand-written annotation';
    const result = stateReplaceField(input, 'Plans', 'brand new value');
    assert.equal(result, '**Plans:** brand new value');
  });

  // The seam's own missing-separator normalization (joinFieldReplacement's
  // documented behaviour, preserved via the migrated branch's own
  // `needsSeparator` check) still applies: a zero-gap bold field gains
  // exactly one inserted space.
  test('a zero-gap bold field (**Status:**value, no space) still gains exactly one inserted separator space', () => {
    const input = '**Status:**value';
    const result = stateReplaceField(input, 'Status', 'new value');
    assert.equal(result, '**Status:** new value');
  });

  // The seam excludes fenced code blocks and frontmatter from boldField
  // scanning (parseBoldFieldLine never fires inside either) — the removed
  // regex had no such awareness and would have matched and destructively
  // rewritten a `**Status:**` occurrence anywhere, including inside a
  // fenced block. This is a narrowing in the SAME direction as #4243's
  // prose-lookalike fix above (never match content that only LOOKS like a
  // field), not a regression: no STATE.md writer emits real fields inside
  // a fenced block.
  test('a bold-field lookalike inside a fenced code block is not a write target (seam fence-awareness, narrower than the removed regex)', () => {
    const input = ['```', '**Status:** example markdown, not a real field', '```', ''].join('\n');
    const result = stateReplaceField(input, 'Status', 'Executing Phase 5');
    assert.equal(result, null, 'no real field exists outside the fence, so this must be an honest no-op');
  });
});

describe('stateExtractField (#2880)', () => {
  test('extracts from a two-cell row', () => {
    const input = '| Current Phase | 3 |';
    assert.equal(stateExtractField(input, 'Current Phase'), '3');
  });

  test('extracts from a CRLF document', () => {
    const input = ['| F | V |', '| --- | --- |', '| Current Phase | 3 |', ''].join('\r\n');
    assert.equal(stateExtractField(input, 'Current Phase'), '3');
  });

  test('returns null when absent', () => {
    const input = '| Other | 3 |';
    assert.equal(stateExtractField(input, 'Current Phase'), null);
  });

  test('round-trip: extract after replace returns the new value', () => {
    const input = '| Current Phase | 3 |';
    const replaced = stateReplaceField(input, 'Current Phase', '7');
    assert.equal(stateExtractField(replaced, 'Current Phase'), '7');
  });

  test('matches a row terminated by a lone carriage return', () => {
    const input = ['| Phase | 3 |', '| Other | 9 |'].join('\r');
    assert.equal(stateExtractField(input, 'Phase'), '3');
  });

  test('does not match when the field name has more padding than the cell', () => {
    const input = '| Phase | 3 |';
    assert.equal(stateExtractField(input, '  Phase  '), null);
  });
});

describe('stateReplaceFieldWithFallback (#2880)', () => {
  test('uses the primary when present', () => {
    const input = '| Current Phase | 3 |';
    const result = stateReplaceFieldWithFallback(input, 'Current Phase', 'Phase', 7);
    assert.equal(result, '| Current Phase | 7 |');
  });

  test('falls back to the secondary name when the primary is absent', () => {
    const input = '| Phase | 3 |';
    const result = stateReplaceFieldWithFallback(input, 'Current Phase', 'Phase', 7);
    assert.equal(result, '| Phase | 7 |');
  });

  test('returns the content UNCHANGED (not null) when both are absent', () => {
    const content = '| Other | 3 |';
    const result = stateReplaceFieldWithFallback(content, 'Current Phase', 'Phase', 7);
    assert.equal(result, content);
  });
});

describe('property: bounded mutation (#2880, ADR-2143 §4)', () => {
  test('replacing one row leaves every other line byte-identical', () => {
    const safeValue = fc
      .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789 '.split('')), {
        minLength: 1,
        maxLength: 8,
      })
      .map((chars) => chars.join('').trim() || 'x');

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }).chain((n) =>
          fc.record({
            n: fc.constant(n),
            values: fc.array(safeValue, { minLength: n, maxLength: n }),
            targetIndex: fc.integer({ min: 0, max: n - 1 }),
            newValue: safeValue,
          }),
        ),
        ({ n, values, targetIndex, newValue }) => {
          const fieldNames = Array.from({ length: n }, (_, i) => `Field${i}`);
          const lines = fieldNames.map((name, i) => `| ${name} | ${values[i]} |`);
          const doc = lines.join('\n');

          const result = stateReplaceField(doc, fieldNames[targetIndex], newValue);
          assert.notEqual(result, null);

          const resultLines = result.split('\n');
          assert.equal(resultLines.length, lines.length);
          for (let i = 0; i < lines.length; i++) {
            if (i === targetIndex) continue;
            assert.equal(resultLines[i], lines[i]);
          }
          assert.equal(resultLines[targetIndex], `| ${fieldNames[targetIndex]} | ${newValue} |`);
        },
      ),
      { seed: 20880, numRuns: 200 },
    );
  });
});

// The #4010 regression was, at heart, a line-boundary violation: replacing a
// field crossed a newline and destroyed an adjacent line. This property pins the
// invariant that guards it directly on the bold/plain branches (and the new
// joinFieldReplacement helper) this fix touches: for any field name, any values
// (including empty fields), and any new value, replacing one field changes ONLY
// that field's line and never alters the total line count. (#4010)
describe('property: bold/plain field replacement stays within its own line (#4010)', () => {
  test('replacing a bold or plain field changes only the target line and never the line count', () => {
    const safeValue = fc
      .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789 '.split('')), {
        minLength: 0,
        maxLength: 8,
      })
      .map((chars) => chars.join('').replace(/^ +| +$/g, '')); // trim; may be ''

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 6 }).chain((n) =>
          fc.record({
            n: fc.constant(n),
            bold: fc.boolean(),
            values: fc.array(safeValue, { minLength: n, maxLength: n }),
            targetIndex: fc.integer({ min: 0, max: n - 1 }),
            newValue: safeValue,
          }),
        ),
        ({ n, bold, values, targetIndex, newValue }) => {
          // Distinct single-digit names (Field0..Field5) so no field label is a
          // prefix of another, and values (alphanumeric+space) can never contain
          // a `:`/`*`, so the only line matching the target pattern is its own.
          const fieldNames = Array.from({ length: n }, (_, i) => `Field${i}`);
          const lines = fieldNames.map((name, i) => {
            const label = bold ? `**${name}:**` : `${name}:`;
            return values[i] === '' ? label : `${label} ${values[i]}`;
          });
          const doc = lines.join('\n');

          const result = stateReplaceField(doc, fieldNames[targetIndex], newValue);
          assert.notEqual(result, null);

          const resultLines = result.split('\n');
          // Core #4010 guarantee: no line eaten, none added — neighbours survive.
          assert.equal(resultLines.length, lines.length);
          for (let i = 0; i < lines.length; i++) {
            if (i === targetIndex) continue;
            assert.equal(resultLines[i], lines[i]);
          }
          // The target line still opens with its label and gained no newline.
          const label = bold ? `**${fieldNames[targetIndex]}:**` : `${fieldNames[targetIndex]}:`;
          assert.ok(
            resultLines[targetIndex].startsWith(label),
            `target line lost its label: ${JSON.stringify(resultLines[targetIndex])}`,
          );
        },
      ),
      { seed: 40100, numRuns: 300 },
    );
  });
});

describe('property: fieldNameMatchesRawCell case-fold semantics, via stateExtractField (FIX A)', () => {
  test('match verdict agrees with an explicit ECMAScript non-unicode Canonicalize reference predicate', () => {
    // Independent, obviously-correct reference for "are these two code units
    // the same character under a non-`u`-flag `/i` RegExp": NOT
    // `.toLowerCase()`, which incorrectly folds some non-ASCII characters
    // (e.g. KELVIN SIGN U+212A) onto their ASCII counterparts ("k"), and
    // also incorrectly folds multi-character uppercase mappings (e.g. "ß"
    // toUpperCase()'s "SS") onto a two-character string. Per ECMAScript's
    // non-unicode Canonicalize, a fold is REJECTED (the original character
    // is kept as-is) whenever `ch.toUpperCase()` is not exactly one
    // character, OR the original is non-ASCII (>= 128) while the uppercased
    // result is ASCII (< 128).
    function canonChar(ch) {
      const upper = ch.toUpperCase();
      if (upper.length !== 1) return ch;
      if (ch.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128) return ch;
      return upper;
    }
    function canonStringEqual(a, b) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (canonChar(a[i]) !== canonChar(b[i])) return false;
      }
      return true;
    }
    // Reference predicate for the whole field-name/cell match, stated
    // independently of (and structured differently from) the scanner under
    // test: `fieldName` matches `rawCell` iff `fieldName` occurs as a literal
    // (Canonicalize-compared) substring of `rawCell` at SOME offset `j`, with
    // everything BEFORE `j` and everything AFTER the occurrence consisting
    // exclusively of ' '/'\t'. This is a full, unbounded substring scan with
    // no "leading run" shortcut.
    function referenceFieldMatchesCell(fieldName, rawCell) {
      const n = fieldName.length;
      for (let j = 0; j + n <= rawCell.length; j++) {
        const before = rawCell.slice(0, j);
        const after = rawCell.slice(j + n);
        if (!/^[ \t]*$/.test(before)) continue;
        if (!/^[ \t]*$/.test(after)) continue;
        if (canonStringEqual(rawCell.slice(j, j + n), fieldName)) return true;
      }
      return false;
    }

    const padArb = fc.array(fc.constantFrom(' ', '\t'), { minLength: 0, maxLength: 3 }).map((chars) => chars.join(''));
    // Deliberately includes the KELVIN SIGN (U+212A) and other non-ASCII
    // characters whose `.toLowerCase()`/`.toUpperCase()` folds onto an ASCII
    // character — exactly the class of character FIX A addresses.
    const coreCharArb = fc.constantFrom('a', 'b', 'K', 'k', 'P', 'p', 'H', 'A', '\u212A', '\u1E9E', '\u00DF', '1', '_');
    const coreArb = fc.array(coreCharArb, { minLength: 1, maxLength: 5 }).map((chars) => chars.join(''));
    const fieldNameArb = fc
      .record({ pre: padArb, core: coreArb, post: padArb })
      .map(({ pre, core, post }) => pre + core + post);

    fc.assert(
      fc.property(
        fieldNameArb,
        fc.boolean(),
        fc.constantFrom('same', 'upper', 'lower'),
        padArb,
        padArb,
        coreArb,
        (fieldName, deriveFromFieldName, caseMode, cellPre, cellPost, randomCore) => {
          const fieldCore = fieldName.replace(/^[ \t]+|[ \t]+$/g, '');
          let derivedCore = fieldCore;
          if (caseMode === 'upper') derivedCore = fieldCore.toUpperCase();
          else if (caseMode === 'lower') derivedCore = fieldCore.toLowerCase();
          const cellCore = deriveFromFieldName ? derivedCore : randomCore;
          const cellContent = cellPre + cellCore + cellPost;
          // The template fixes exactly one literal space on each side of
          // cellContent, so rawCell (as locateFieldRow computes it) is
          // ` ${cellContent} ` byte-for-byte.
          const doc = `| ${cellContent} | value |`;
          const rawCell = ` ${cellContent} `;
          const expected = referenceFieldMatchesCell(fieldName, rawCell);
          const result = stateExtractField(doc, fieldName);
          assert.equal(result, expected ? 'value' : null);
        },
      ),
      { seed: 28801, numRuns: 300 },
    );
  });
});

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/issue-2828-flat-roadmap-total-phases.test.cjs (H3 Wave 7, #3339)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe('folded:issue-2828-flat-roadmap-total-phases', () => {
'use strict';

// Regression guard for #2828: on a flat unmilestoned roadmap (no versioned milestone
// heading), `state-snapshot`/`state record-session` reported progress.total_phases as
// the on-disk phase-dir count (1) instead of the authoritative roadmap count (6). The
// read-path disk-scan cache fell back to phaseDirs.length when milestoneBounded was
// false, even though roadmapPhaseCount (6) was correct for a flat roadmap (no sibling
// milestones to conflate). Fix: use roadmapPhaseCount as the floor when > 0.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

describe('#2828 — total_phases uses the roadmap count on a flat unmilestoned roadmap', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-2828-');
    const planningDir = path.join(tmpDir, '.planning');
    // Flat unmilestoned roadmap with 6 phases (no versioned milestone heading).
    fs.writeFileSync(
      path.join(planningDir, 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '### Phase 1: Foundation',
        '### Phase 2: Core API',
        '### Phase 3: UI Layer',
        '### Phase 4: Integration',
        '### Phase 5: Polish',
        '### Phase 6: Release',
        '',
      ].join('\n'),
    );
    // Only phase 1 has been discussed → 1 phase dir on disk.
    const phaseDir = path.join(planningDir, 'phases', '01-foundation');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, 'CONTEXT.md'), '# Phase 1 Context\n');
    // Minimal STATE.md with a milestone set (so milestoneBounded is computed) but no
    // versioned heading to bound it to → the flat-roadmap unbounded case.
    fs.writeFileSync(
      path.join(planningDir, 'STATE.md'),
      [
        '---',
        'status: executing',
        'milestone: v1.0',
        'milestone_name: milestone',
        '---',
        '',
        '# Project State',
        '',
        '**Current Phase:** 01',
        '**Status:** In progress',
        '',
      ].join('\n'),
    );
  });

  afterEach(() => cleanup(tmpDir));

  test('state sync writes progress.total_phases === 6 (roadmap count), not 1 (phase-dir count) (#2828)', () => {
    // `state sync` derives progress.total_phases from the disk-scan cache (the read path
    // #2828 fixes) and writes it to STATE.md frontmatter. Pre-fix this wrote 1.
    const result = runGsdTools(['state', 'sync'], tmpDir);
    assert.ok(result.success, `state sync failed: ${result.error}`);

    const stateMd = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
    // Parse the `progress:` YAML block line-by-line (ReDoS-safe: avoids a nested-quantifier
    // regex over the whole block). Find total_phases among the block's indented children.
    const lines = stateMd.split(/\r?\n/);
    let inProgress = false;
    let totalPhases = null;
    for (const line of lines) {
      if (/^progress:\s*$/.test(line)) { inProgress = true; continue; }
      if (inProgress) {
        // A new top-level (column-0) key ends the progress block.
        if (/^\S/.test(line)) { inProgress = false; continue; }
        const tp = line.match(/^\s+total_phases:\s*(\d+)/);
        if (tp) { totalPhases = Number(tp[1]); break; }
      }
    }
    assert.ok(
      totalPhases !== null,
      `progress.total_phases must be written by state sync. STATE.md:\n${stateMd}`,
    );
    assert.strictEqual(
      totalPhases,
      6,
      `progress.total_phases must be the roadmap count (6) for a flat unmilestoned roadmap, not the on-disk phase-dir count (1). Got: ${totalPhases}`,
    );
  });
});
  });
}

// ────────────────────────────────────────────────────────────────────────
// Folded from tests/issue-3204-state-writer-phase-count.test.cjs (H3 Wave 7, #3339)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe('folded:issue-3204-state-writer-phase-count', () => {
// allow-test-rule: source-text-is-the-product, see #3204
// Reads STATE.md/ROADMAP.md fixture files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * #3204 / #3185 — failing-first regression suite for `buildStateFrontmatter`'s
 * `total_phases` selection (`src/state.cts:1620`, guard at `:1795-1805`).
 *
 * `hasMilestoneSectioning` (`src/roadmap-parser.cts:195`) is
 *   /^#{2,3}\s+(?!Phase\s+\S)/mi
 * — true for ANY non-Phase level-2/3 heading, so a FLAT roadmap carrying an
 * ordinary structural heading (`## Progress`, `## Overview`, ...) is
 * misclassified as milestone-sectioned. `safeToUseRoadmapCount` then goes
 * false and the on-disk phase-directory count silently clobbers the
 * ROADMAP-declared count — a regression of #2828, reported in #3204 as
 * "roadmap declares 6 phases, 4 directories exist, state.record-session
 * writes total_phases: 4".
 *
 * DO NOT fix src/state.cts or src/roadmap-parser.cts from this file. Rows 2,
 * 3, and 14 below assert the CORRECT (post-fix) value and currently FAIL —
 * that is the point of a failing-first suite. Every other row asserts
 * behavior verified to already hold today (see phase-log for the manual CLI
 * probes that established each expected value before this file was written).
 *
 * Rows and naming follow `.gsd/phase/fix-3185-state-writer-phase-count/50-test-matrix.md`
 * verbatim (row numbers refer to that matrix, not the 8-row table in
 * `40-design.md`).
 *
 * Driven via `state record-session` (the shape #3204's own report used),
 * then read back with `state json --raw` — the product's own frontmatter
 * parser — so `progress.total_phases` is asserted as a NUMBER, never a
 * regex over rendered STATE.md text. `tests/helpers.cjs`'s `parseFrontmatter`
 * only reads flat top-level keys (it does not descend into the nested
 * `progress:` block), so `state json --raw` is the correct structured seam
 * for a nested field — it is what `tests/state.test.cjs`'s own '#1761
 * read-path' and 'milestone-scoped phase counting' suites already use for
 * this exact assertion shape.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

// ─────────────────────────────────────────────────────────────────────────────
// Fixture builders
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Seed `.planning/phases/<padded>-phase-<n>` for each phase number in `nums`,
 * each with a single PLAN.md so the directory is a recognizable phase dir.
 */
function seedPhaseDirs(tmpDir, nums) {
  for (const n of nums) {
    const padded = String(n).padStart(2, '0');
    const dir = path.join(tmpDir, '.planning', 'phases', `${padded}-phase-${n}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${padded}-01-PLAN.md`), '# Plan\n');
  }
}

/** Seed one arbitrarily-named phase directory (sentinel / dup / pre-milestone cases). */
function seedNamedPhaseDir(tmpDir, dirName, planBase) {
  const dir = path.join(tmpDir, '.planning', 'phases', dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${planBase}-01-PLAN.md`), '# Plan\n');
}

/**
 * Build STATE.md frontmatter + minimal body. `milestone` is always set (the
 * #3204 fixture needs it truthy — `getMilestoneInfo` defaults an absent
 * `milestone:` field to 'v1.0' anyway, so this pins the same value
 * explicitly for every row rather than relying on that fallback).
 * Lines are joined with the caller-supplied `eol` (default '\n') — row 14
 * reuses this to build the CRLF variant without a second copy.
 */
function buildStateMd({ milestone = 'v1.0', milestoneName = 'Test', totalPhases, currentPhase = '01', eol = '\n' }) {
  const lines = [
    '---',
    'gsd_state_version: 1.0',
    `milestone: ${milestone}`,
    `milestone_name: ${milestoneName}`,
    `current_phase: "${currentPhase}"`,
    'status: executing',
    'progress:',
    `  total_phases: ${totalPhases}`,
    '  completed_phases: 0',
    '  total_plans: 0',
    '  completed_plans: 0',
    '  percent: 0',
    '---',
    '',
    '# GSD State',
    '',
    '## Current Position',
    '',
    `**Current Phase:** ${currentPhase}`,
    '**Status:** Executing',
    '',
  ];
  return lines.join(eol);
}

/** Invoke `state record-session` (the #3204 entry point) then read back `state json --raw`. */
function recordSessionAndReadTotalPhases(tmpDir) {
  const recordResult = runGsdTools(
    ['state', 'record-session', '--stopped-at', 'Phase 1, Plan 1', '--resume-file', 'none'],
    tmpDir,
  );
  assert.ok(recordResult.success, `state record-session failed: ${recordResult.error}`);

  const jsonResult = runGsdTools(['state', 'json', '--raw'], tmpDir);
  assert.ok(jsonResult.success, `state json --raw failed: ${jsonResult.error}`);
  return JSON.parse(jsonResult.output);
}

// ─────────────────────────────────────────────────────────────────────────────
// Rows 1-3, 14 — #3204 regression: flat roadmap + a structural heading
// ─────────────────────────────────────────────────────────────────────────────

describe('#3204 buildStateFrontmatter total_phases — flat roadmap misclassified as milestone-sectioned', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('flat roadmap with no structural headings keeps the roadmap count', () => {
    // Row 1 (happy path / control) — no non-Phase heading anywhere, so
    // hasMilestoneSectioning is false today and this already passes. Guards
    // against a fix that overcorrects and breaks the trivial flat case.
    const roadmap = [
      '# Roadmap',
      '',
      '## Phase 1: One',
      '## Phase 2: Two',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '## Phase 5: Five',
      '## Phase 6: Six',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 6 }));
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(Number(out.progress.total_phases), 6, `expected roadmap count 6, got ${out.progress && out.progress.total_phases}`);
  });

  test('#3204 flat roadmap with a Progress heading is not treated as milestone-sectioned', () => {
    // Row 2 — the crux repro, transcribed from #3204's own report: 6
    // declared phases, 4 directories, a flat '## Progress' heading. FAILS
    // TODAY: hasMilestoneSectioning misclassifies '## Progress' as
    // sectioning, safeToUseRoadmapCount goes false, and the write clobbers
    // total_phases down to the disk count (4) instead of 6.
    const roadmap = [
      '# Roadmap',
      '',
      '## Phase 1: One',
      '## Phase 2: Two',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '## Phase 5: Five',
      '## Phase 6: Six',
      '',
      '## Progress',
      '',
      'Some progress notes.',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 6 }));
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      6,
      `#3204: total_phases must stay 6 (roadmap-declared), not clobber to the disk count of 4. Got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('#3204 multiple structural headings still count as flat', () => {
    // Row 3 — same shape as row 2 with TWO structural headings ('## Overview',
    // '## Phase Details'); '## Phase Details' is correctly excluded by the
    // heading's own '(?!Phase\s+\S)' lookahead, but '## Overview' still trips
    // the misclassification. FAILS TODAY for the same reason as row 2.
    const roadmap = [
      '# Roadmap',
      '',
      '## Overview',
      '',
      'Some overview text.',
      '',
      '## Phase 1: One',
      '## Phase 2: Two',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '## Phase 5: Five',
      '## Phase 6: Six',
      '',
      '## Phase Details',
      '',
      'More detail prose.',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 6 }));
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      6,
      `#3204: multiple structural headings must still count as flat (6), got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('#3204 repro under CRLF', () => {
    // Row 14 — row 2's exact repro, all fixture content authored with CRLF
    // line endings, proving the bug (and required fix) is not an artifact of
    // LF-only fixtures. FAILS TODAY for the same reason as row 2.
    const roadmapLines = [
      '# Roadmap',
      '',
      '## Phase 1: One',
      '## Phase 2: Two',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '## Phase 5: Five',
      '## Phase 6: Six',
      '',
      '## Progress',
      '',
      'Some progress notes.',
      '',
    ];
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmapLines.join('\r\n'));
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ totalPhases: 6, eol: '\r\n' }),
    );
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      6,
      `#3204 under CRLF: total_phases must stay 6, got ${out.progress && out.progress.total_phases}`,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rows 4-11 — negative space and boundaries (must hold both before and after the fix)
// ─────────────────────────────────────────────────────────────────────────────

describe('#3204 buildStateFrontmatter total_phases — negative space / boundaries (must not regress)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('bounded milestone uses its own section count', () => {
    // Row 4 — versioned roadmap with two sibling milestone sections ('## v1.0'
    // owning phases 1-2, '## v2.0' owning phases 3-5). The asserted milestone
    // ('v2.0') IS bound to its own heading, so `sliceMilestoneWindow`/
    // `extractCurrentMilestoneScoped` narrow to that section and
    // roadmapPhaseCount is the SECTION's count (3), not the whole-document
    // count (5) and not the disk count (2 dirs seeded).
    const roadmap = [
      '# Roadmap',
      '',
      '## v1.0',
      '## Phase 1: One',
      '## Phase 2: Two',
      '',
      '## v2.0',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '## Phase 5: Five',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v2.0', milestoneName: 'Second', totalPhases: 3 }),
    );
    seedPhaseDirs(tmpDir, [3, 4]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      3,
      `a bounded milestone must use its own section's phase count (3), not the whole document (5) or the disk count (2). Got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('a single milestone section that is not the asserted one withholds the total (#3642)', () => {
    // Row 6, REWRITTEN by #3642 (maintainer-confirmed bug; the old contract
    // here was the bug). Exactly ONE '## v2.0' section owning phases, with
    // the asserted milestone ('v9.9') absent from the roadmap entirely. The
    // old row pinned that hasMilestoneSectioning's >=2 threshold reads this
    // as flat, so the roadmap-declared count (4) was used for v9.9 — which
    // IS the leak #3642 reports: the v2.0 section's phases became a
    // different milestone's total. The #3354 withhold doctrine governs both
    // faces now: neither the whole-document count (it is the foreign
    // section's phases) NOR the on-disk dir count is authoritative for a
    // milestone absent from the roadmap, so the STORED value (99, chosen to
    // differ from every substitute) must be preserved.
    const roadmap = [
      '# Roadmap',
      '',
      '## v2.0',
      '## Phase 1: One',
      '## Phase 2: Two',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v9.9', milestoneName: 'Absent', totalPhases: 99 }),
    );
    seedPhaseDirs(tmpDir, [1, 2]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      99,
      `#3642: a single non-matching section must not leak its phases into the asserted milestone's total; stored 99 expected, got ${out.progress && out.progress.total_phases}`,
    );
    // The clobber must also be SURFACED, not silent: drive the seam directly
    // (runGsdTools discards stderr on success) and require the #3642 warning
    // naming the asserted milestone.
    const { runNode } = require('./helpers/process-seam.cjs');
    const { TOOLS_PATH, TEST_ENV_BASE } = require('./helpers.cjs');
    const rec = runNode(
      [TOOLS_PATH, 'state', 'json', '--raw'],
      { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE }, timeoutMs: LOOP_HOOK_POINT_CLI_TIMEOUT_MS },
    );
    assert.ok(rec.exitCode === 0, `state json --raw failed: ${rec.stderr}`);
    assert.ok(
      (rec.stderr || '').includes('v9.9') && (rec.stderr || '').includes('#3642'),
      `#3642: expected a stderr warning naming the asserted milestone and the issue, got stderr=${JSON.stringify(rec.stderr)}`,
    );
  });

  test('#1761/#3354 sibling milestone sections preserve the stored total', () => {
    // Row 5 — TWO sibling (unversioned) milestone sections, asserted
    // milestone ('v3.0') absent from either. This is genuinely
    // milestone-sectioned (2 phase-bearing sections would conflate if
    // whole-doc counted), so neither the whole-doc count NOR the on-disk dir
    // count is an authoritative total (#3354): the stored value must be
    // preserved instead. Pre-#3354 this row asserted the disk count (3).
    const roadmap = [
      '# Roadmap',
      '',
      '## Milestone 1: First Milestone',
      '### Phase 1: a',
      '### Phase 2: b',
      '### Phase 3: c',
      '### Phase 4: d',
      '',
      '## Milestone 2: Second Milestone',
      '### Phase 5: e',
      '### Phase 6: f',
      '### Phase 7: g',
      '### Phase 8: h',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v3.0', milestoneName: 'Third', totalPhases: 8 }),
    );
    seedPhaseDirs(tmpDir, [1, 2, 3]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      8,
      `#1761/#3354: unbounded sibling milestones must preserve the stored total (8), not clobber to the disk count (3). Got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('zero phase directories keeps the declared count', () => {
    // Row 7 — boundary limit-1: 0 dirs vs 6 declared.
    const roadmap = [
      '# Roadmap',
      '',
      '## Phase 1: One',
      '## Phase 2: Two',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '## Phase 5: Five',
      '## Phase 6: Six',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 6 }));
    // No phase dirs seeded.

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(Number(out.progress.total_phases), 6, `expected 6, got ${out.progress && out.progress.total_phases}`);
  });

  test('equal counts agree', () => {
    // Row 8 — boundary limit: 6 dirs vs 6 declared.
    const roadmap = [
      '# Roadmap',
      '',
      '## Phase 1: One',
      '## Phase 2: Two',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '## Phase 5: Five',
      '## Phase 6: Six',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 6 }));
    seedPhaseDirs(tmpDir, [1, 2, 3, 4, 5, 6]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(Number(out.progress.total_phases), 6, `expected 6, got ${out.progress && out.progress.total_phases}`);
  });

  test('extra directories win via max()', () => {
    // Row 9 — boundary limit+1. 6 heading-declared phases + a 7th phase
    // declared only via the bullet-entry syntax ('- [ ] **Phase 7 — Extra**',
    // #2199 bullet house style), which the directory-membership filter
    // counts but the heading-only roadmapPhaseCount scan does not — so disk
    // (7, all pass the membership filter) legitimately exceeds the
    // heading-only roadmap count (6), and max() must pick 7.
    //
    // NOTE: a naive "N heading-declared phases + N+1 plain directories" does
    // NOT exercise this path — the directory-membership filter
    // (getMilestonePhaseFilter, roadmap-parser.cts) excludes any directory
    // whose phase number has no matching roadmap entry at all, so an
    // out-of-roadmap directory number is silently dropped from the disk
    // count rather than inflating it. Verified against the running CLI
    // before authoring this fixture.
    const roadmap = [
      '# Roadmap',
      '',
      '## Phase 1: One',
      '## Phase 2: Two',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '## Phase 5: Five',
      '## Phase 6: Six',
      '',
      '- [ ] **Phase 7 — Extra**',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 6 }));
    seedPhaseDirs(tmpDir, [1, 2, 3, 4, 5, 6, 7]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      7,
      `expected max(7 dirs, 6 heading-declared) = 7, got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('absent roadmap falls back to disk', () => {
    // Row 10 — no ROADMAP.md at all.
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 4 }));
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(Number(out.progress.total_phases), 4, `expected disk count 4, got ${out.progress && out.progress.total_phases}`);
  });

  test('roadmap with no phase headings falls back to disk', () => {
    // Row 11 — ROADMAP.md present but zero Phase headings anywhere.
    const roadmap = ['# Roadmap', '', '## Notes', '', 'No phases declared yet.', ''].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 4 }));
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(Number(out.progress.total_phases), 4, `expected disk count 4, got ${out.progress && out.progress.total_phases}`);
  });

  test('a phase heading carrying a version token is not a milestone heading', () => {
    // Row 12 (hostile, negative space) — '### Phase 3: Ship v2.0 gaps' carries
    // a version token in its own text, but hasMilestoneSectioning's
    // isPhaseHeading check excludes any heading matching '^Phase\s+\S' before
    // the vocabulary signal is ever tested, so this must NOT count as a
    // milestone heading. Otherwise-flat roadmap, so the roadmap-declared
    // count must be used, not the disk count.
    const roadmap = [
      '# Roadmap',
      '',
      '## Phase 1: One',
      '## Phase 2: Two',
      '### Phase 3: Ship v2.0 gaps',
      '## Phase 4: Four',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 4 }));
    seedPhaseDirs(tmpDir, [1, 2]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      4,
      `a version token borne by a Phase heading must not trigger milestone sectioning; expected roadmap count 4, got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('a version heading inside a fence is not sectioning', () => {
    // Row 13 (hostile, negative space) — '## v2.0' appears only inside a
    // fenced code block (a documentation example of the heading syntax) on an
    // otherwise flat roadmap. hasMilestoneSectioning is routed through
    // tokenizeHeadings (fence-aware), so a fenced heading is never tokenised
    // and must NOT count as sectioning. The roadmap-declared count must be
    // used, not the disk count.
    const roadmap = [
      '# Roadmap',
      '',
      '## Phase 1: One',
      '## Phase 2: Two',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '',
      'Example heading syntax:',
      '',
      '```',
      '## v2.0',
      '```',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 4 }));
    seedPhaseDirs(tmpDir, [1, 2]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      4,
      `a version heading inside a fence must not trigger milestone sectioning; expected roadmap count 4, got ${out.progress && out.progress.total_phases}`,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3185 adversarial review — hasMilestoneSectioning ownership-model shapes
// missed by the original suite (BLOCKER + MAJOR findings against the #3184
// "strictly-deeper nesting" rewrite).
// ─────────────────────────────────────────────────────────────────────────────

describe('#3185 review — hasMilestoneSectioning shapes the original suite missed', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('BLOCKER: same-level sibling milestones preserve the stored total', () => {
    // Adversarial review BLOCKER (#1761 regression): the #3184 rewrite
    // required a candidate milestone heading's owned Phase heading to be
    // STRICTLY DEEPER (next.level > candidate.level). Real sibling
    // milestones are frequently at the SAME level as their own Phase
    // headings ('## v1.0' / '## Phase 1:' / '## v2.0' / '## Phase 3:'), so
    // that predicate answered false and the whole-document count conflated
    // both milestones. The asserted milestone ('v3.0') is unbound (matches
    // neither v1.0 nor v2.0), so this is genuinely sectioned and neither
    // the whole-doc count NOR the disk count may be written (#3354): the
    // stored value (4) must be preserved. Pre-#3354 this row asserted the
    // disk count (2).
    const roadmap = [
      '# Roadmap',
      '',
      '## v1.0',
      '## Phase 1: One',
      '## Phase 2: Two',
      '',
      '## v2.0',
      '## Phase 3: Three',
      '## Phase 4: Four',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v3.0', milestoneName: 'Third', totalPhases: 4 }),
    );
    seedPhaseDirs(tmpDir, [1, 2]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      4,
      `same-level sibling milestones must preserve the stored total (4), not clobber to the disk count (2). Got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('#3185 repro: structural headings interleaved among flat phases keep the roadmap count', () => {
    // #3185's own reproduction of the adjacency model this suite's
    // predecessor shipped: '## Overview' sits immediately before
    // '## Phase 1:' and '## Notes' sits immediately before '## Phase 4:',
    // giving an adjacency-based predicate 2 "owning" candidates even though
    // neither heading carries any milestone vocabulary (no version token, no
    // status marker, no "Milestone" word) and the roadmap is genuinely flat.
    const roadmap = [
      '# Roadmap',
      '',
      '## Overview',
      '## Phase 1: One',
      '## Phase 2: Two',
      '## Phase 3: Three',
      '## Notes',
      '## Phase 4: Four',
      '## Phase 5: Five',
      '## Phase 6: Six',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v9.9', milestoneName: 'Test', totalPhases: 6 }),
    );
    seedPhaseDirs(tmpDir, [1, 2]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      6,
      `#3185: structural headings adjacent to phase headings must not be treated as milestone sectioning; expected roadmap count 6, got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('MAJOR: wrapper + single nested milestone, asserted elsewhere, withholds the total (#3642)', () => {
    // Adversarial review MAJOR (#3204 reintroduction), REWRITTEN by #3642
    // (maintainer-confirmed bug). The row's original purpose survives: a
    // generic wrapper ('## Phases') with ONE real milestone nested under it
    // (bundled template shape: '### 🚧 v1.1 [Name]' -> '#### Phase N:') is
    // NOT milestone-SECTIONED — hasMilestoneSectioning's >=2 still says
    // false, pinned by the #3642 seam rows. But the row's old ASSERTION
    // pinned the leak #3642 reports: with the asserted milestone ('v9.9')
    // deliberately unbound, the roadmap count (4) — which IS the v1.1
    // section's phases — was written as v9.9's total. Pre-#3354 that arm
    // existed to stop a clobber to the disk count (2); the #3354/#3642
    // withhold doctrine supersedes it: preserve the stored value (8, chosen
    // to differ from every substitute) and warn.
    const roadmap = [
      '# Roadmap',
      '',
      '## Phases',
      '',
      '### 🚧 v1.1 [Name] (In Progress)',
      '',
      '#### Phase 1: One',
      '#### Phase 2: Two',
      '#### Phase 3: Three',
      '#### Phase 4: Four',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v9.9', milestoneName: 'Unbound', totalPhases: 8 }),
    );
    seedPhaseDirs(tmpDir, [1, 2]);

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      8,
      `#3642: a single real section's phases must not become an absent milestone's total; stored 8 expected. Got ${out.progress && out.progress.total_phases}`,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rows 15-18 — #3185 consolidation independence checks
//
// These exercise the directory-enumeration owner (listMilestonePhaseDirs /
// getMilestonePhaseFilter), not hasMilestoneSectioning. Verified PASSING
// against the current build (manual CLI probe) before being added here —
// included per the dispatch brief's "include only if they pass today"
// condition. If a future change to the #3204 fix regresses one of these,
// that is a SEPARATE finding from the #3204 repro above, not folded into it.
// ─────────────────────────────────────────────────────────────────────────────

describe('#3185 buildStateFrontmatter total_phases — directory-enumeration independence (currently passing)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('sentinel directories are excluded by the canonical enumeration', () => {
    // Row 15 — a 999.x backlog directory alongside 3 real phase directories
    // must not inflate total_phases.
    const roadmap = ['# Roadmap', '', '## Phase 1: One', '## Phase 2: Two', '## Phase 3: Three', ''].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 3 }));
    seedPhaseDirs(tmpDir, [1, 2, 3]);
    seedNamedPhaseDir(tmpDir, '999.1-backlog-idea', '999.1');

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      3,
      `sentinel 999.x directory must be excluded, expected 3, got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('pre-milestone directories are excluded', () => {
    // Row 16 — a '0-*' pre-milestone directory must not be counted.
    const roadmap = ['# Roadmap', '', '## Phase 1: One', '## Phase 2: Two', '## Phase 3: Three', ''].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 3 }));
    seedPhaseDirs(tmpDir, [1, 2, 3]);
    seedNamedPhaseDir(tmpDir, '0-premilestone', '0');

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      3,
      `pre-milestone '0-*' directory must be excluded, expected 3, got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('duplicate phase-number directories count once', () => {
    // Row 17 — two directories both keyed to phase number 2 must dedup to a
    // single count.
    const roadmap = ['# Roadmap', '', '## Phase 1: One', '## Phase 2: Two', '## Phase 3: Three', ''].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 3 }));
    seedPhaseDirs(tmpDir, [1, 2, 3]);
    seedNamedPhaseDir(tmpDir, '02-phase-2-dup', '02');

    const out = recordSessionAndReadTotalPhases(tmpDir);
    assert.strictEqual(
      Number(out.progress.total_phases),
      3,
      `duplicate phase-2 directories must dedup to a single count (3), got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('re-running record-session does not move total_phases', () => {
    // Row 18 — idempotence: a second record-session call over an unchanged
    // tree, with the clock pinned so 'Last session' does not itself vary,
    // must produce a byte-identical STATE.md.
    const roadmap = ['# Roadmap', '', '## Phase 1: One', '## Phase 2: Two', '## Phase 3: Three', ''].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    const sessionState = [
      '# GSD State',
      '',
      '## Session',
      '',
      '**Last session:** 2024-01-01T00:00:00.000Z',
      '**Stopped at:** None',
      '**Resume file:** None',
      '',
      '## Current Position',
      '',
      '**Current Phase:** 01',
      '**Status:** Executing',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), sessionState);
    seedPhaseDirs(tmpDir, [1, 2, 3]);

    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    const pinnedEnv = { GSD_TEST_MODE: '1', GSD_NOW_MS: '1600000000000' };
    const args = ['state', 'record-session', '--stopped-at', 'Phase 1, Plan 1', '--resume-file', 'none'];

    const first = runGsdTools(args, tmpDir, pinnedEnv);
    assert.ok(first.success, `first record-session failed: ${first.error}`);
    const afterFirst = fs.readFileSync(statePath, 'utf8');

    const second = runGsdTools(args, tmpDir, pinnedEnv);
    assert.ok(second.success, `second record-session failed: ${second.error}`);
    const afterSecond = fs.readFileSync(statePath, 'utf8');

    assert.strictEqual(
      afterSecond,
      afterFirst,
      're-running record-session on an unchanged tree with a pinned clock must produce a byte-identical STATE.md',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3355 — same-milestone phase-dir collision: the seenPhaseNums dedup loop in
// buildStateFrontmatter resolved duplicate phase keys by fs mtime, which
// encodes checkout write order, not repository content — identical commits
// reported different progress.total_plans / completed_plans across clones.
// The tie-break must be content-derived and the collision surfaced, while the
// Bug #2445 one-survivor-per-key invariant is preserved.
// ─────────────────────────────────────────────────────────────────────────────

describe('#3355 phase-dir dedup — collision tie-break must not consult mtime', () => {
  const { runNode } = require('./helpers/process-seam.cjs');
  const { TOOLS_PATH, TEST_ENV_BASE } = require('./helpers.cjs');

  // Both normalize to phase key '3' (phaseKeyFromDir) and are IN scope on a
  // flat roadmap, so they reach the dedup loop unfiltered. Distinct plan /
  // summary counts make the survivor observable in the derived progress
  // counts. Lexicographically 'mi' < 'mv', so DIR_LEX is the deterministic
  // survivor; DIR_MTIME is the pre-fix winner whenever it is mtime-newer.
  const DIR_LEX = '03-mi-cuenta-y-contactos';
  const DIR_MTIME = '03-mvp-modulos-portal-cliente';

  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-3355-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function buildCollisionFixture() {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      ['# Roadmap', '', '## Phase 1: One', '## Phase 2: Two', '## Phase 3: Three', ''].join('\n'),
    );
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMd({ totalPhases: 3 }));
    seedPhaseDirs(tmpDir, [1, 2]); // phases 01 + 02, one plan each

    const phasesDir = path.join(tmpDir, '.planning', 'phases');
    const lexDir = path.join(phasesDir, DIR_LEX);
    fs.mkdirSync(lexDir, { recursive: true });
    fs.writeFileSync(path.join(lexDir, '03-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(lexDir, '03-02-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(lexDir, '03-01-SUMMARY.md'), '# Summary\n');
    const mtimeDir = path.join(phasesDir, DIR_MTIME);
    fs.mkdirSync(mtimeDir, { recursive: true });
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(mtimeDir, `03-0${i}-PLAN.md`), '# Plan\n');
    }
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(mtimeDir, `03-0${i}-SUMMARY.md`), '# Summary\n');
    }
    return { phasesDir, lexDir, mtimeDir };
  }

  function readProgress() {
    const result = runGsdTools(['state', 'json', '--raw'], tmpDir);
    assert.ok(result.success, `state json --raw failed: ${result.error}`);
    return JSON.parse(result.output).progress;
  }

  test('#3355 flipping the colliding dirs\' mtimes keeps counts byte-identical, warns naming both dirs, one survivor per key', () => {
    const { lexDir, mtimeDir } = buildCollisionFixture();

    // The issue reported a 0.133 ms mtime margin flipping the winner, but
    // filesystem timestamp granularity is platform-dependent (APFS rounds
    // utimes to whole ms), so the flip uses a margin guaranteed to register
    // everywhere — pre-fix, the mtime-newer duplicate then won the dedup
    // regardless of repository content. `_diskScanCache` is process-local
    // and runGsdTools spawns a fresh node per call, so each read below is a
    // cold scan exactly like a fresh checkout.
    const base = new Date('2026-01-01T00:00:00.000Z');
    const margin = new Date(base.getTime() + 1500);
    fs.utimesSync(lexDir, base, base);
    fs.utimesSync(mtimeDir, margin, margin); // DIR_MTIME mtime-newer — must NOT win

    const first = readProgress();

    // Deterministic lexicographic survivor: 01 (1 plan) + 02 (1 plan) +
    // DIR_LEX (2 plans) = 4 — never the mtime-newer DIR_MTIME's 7, never the
    // un-deduped sum of both (Bug #2445 invariant, 9).
    assert.strictEqual(
      Number(first.total_plans),
      4,
      `#3355: total_plans must follow the lexicographic survivor (${DIR_LEX}: 1+1+2=4), got ${first && first.total_plans} — mtime still deciding the collision?`,
    );
    assert.strictEqual(
      Number(first.completed_plans),
      1,
      `#3355: completed_plans must count only the survivor's summaries (1), got ${first && first.completed_plans}`,
    );

    // The collision must be surfaced: stderr warning naming BOTH dirs
    // (runGsdTools discards stderr on success, so drive the seam directly).
    const rec = runNode(
      [TOOLS_PATH, 'state', 'json', '--raw'],
      { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE }, timeoutMs: LOOP_HOOK_POINT_CLI_TIMEOUT_MS },
    );
    assert.ok(rec.exitCode === 0, `state json --raw failed: ${rec.stderr}`);
    assert.ok(
      (rec.stderr || '').includes(DIR_LEX) && (rec.stderr || '').includes(DIR_MTIME),
      `#3355: expected a stderr warning naming both colliding dirs, got stderr=${JSON.stringify(rec.stderr)}`,
    );

    // Flip the mtimes — byte content unchanged, only checkout order would
    // differ. Every derived count must stay byte-identical.
    fs.utimesSync(mtimeDir, base, base);
    fs.utimesSync(lexDir, margin, margin);

    const second = readProgress();
    assert.strictEqual(second.total_plans, first.total_plans, `#3355: total_plans moved after the mtime flip (${first.total_plans} → ${second.total_plans})`);
    assert.strictEqual(second.completed_plans, first.completed_plans, `#3355: completed_plans moved after the mtime flip (${first.completed_plans} → ${second.completed_plans})`);
    assert.strictEqual(second.percent, first.percent, `#3355: percent moved after the mtime flip (${first.percent} → ${second.percent})`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3354 — milestoned-but-unbounded: a genuinely milestone-sectioned ROADMAP
// whose asserted milestone token matches no H1–H3 heading must not have its
// progress.total_phases clobbered to the on-disk phase-directory count.
// Surviving branch of #2828/#3204: #3204 closed only the flat-unmilestoned
// case; the sectioned-but-unbounded arm of `safeToUseRoadmapCount` still
// wrote phaseDirs.length (25 → 4 in the issue's report).
// ─────────────────────────────────────────────────────────────────────────────

describe('#3354 buildStateFrontmatter total_phases — milestoned-but-unbounded roadmap', () => {
  const { runNode } = require('./helpers/process-seam.cjs');
  const { TOOLS_PATH, TEST_ENV_BASE } = require('./helpers.cjs');

  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /** The #3354 crux fixture: 2 milestone-vocabulary sections, 25 phase headings across siblings. */
  function buildSectionedRoadmap() {
    const lines = ['# Roadmap', ''];
    lines.push('## Milestone v2.0 — Alpha', '');
    for (let i = 1; i <= 12; i++) lines.push(`### Phase ${i}: alpha-${i}`);
    lines.push('');
    lines.push('## Milestone v3.0 — Beta', '');
    for (let i = 13; i <= 25; i++) lines.push(`### Phase ${i}: beta-${i}`);
    lines.push('');
    return lines.join('\n');
  }

  test('#3354 stored total is preserved (not clobbered to the dir count), a stderr warning names the token, percent stays withheld', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), buildSectionedRoadmap());
    // milestone: v1.0 appears in NO heading of that roadmap — unbounded.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v1.0', milestoneName: 'Unbounded', totalPhases: 25 }),
    );
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    // Drive the mutating command with stderr captured (runGsdTools discards
    // stderr on success). The warning is asserted on THIS invocation.
    const rec = runNode(
      [TOOLS_PATH, 'state', 'record-session', '--stopped-at', 'Phase 1, Plan 1', '--resume-file', 'none'],
      { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE }, timeoutMs: LOOP_HOOK_POINT_CLI_TIMEOUT_MS },
    );
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

    assert.ok(
      /v1\.0/.test(rec.stderr || ''),
      `#3354: expected a stderr warning naming the unbounded milestone token 'v1.0', got stderr=${JSON.stringify(rec.stderr)}`,
    );

    const jsonResult = runGsdTools(['state', 'json', '--raw'], tmpDir);
    assert.ok(jsonResult.success, `state json --raw failed: ${jsonResult.error}`);
    const out = JSON.parse(jsonResult.output);

    assert.strictEqual(
      Number(out.progress.total_phases),
      25,
      `#3354: total_phases must preserve the stored 25, not clobber to the on-disk dir count of 4. Got ${out.progress && out.progress.total_phases}`,
    );
    assert.ok(
      !(out.progress && ('percent' in out.progress)),
      `#3354: percent must stay withheld for an unbounded milestone (existing #1761 guard); got progress=${JSON.stringify(out.progress)}`,
    );
  });

  test('#3354 with nothing stored, the key is omitted rather than written from the dir count', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), buildSectionedRoadmap());
    // No progress block in frontmatter, no "Total Phases" body annotation —
    // nothing stored to preserve, so the key must be OMITTED (never 4).
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      [
        '---',
        'gsd_state_version: 1.0',
        'milestone: v1.0',
        'milestone_name: Unbounded',
        'current_phase: "01"',
        'status: executing',
        '---',
        '',
        '# GSD State',
        '',
        '## Current Position',
        '',
        '**Current Phase:** 01',
        '**Status:** Executing',
        '',
      ].join('\n'),
    );
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const recordResult = runGsdTools(
      ['state', 'record-session', '--stopped-at', 'Phase 1, Plan 1', '--resume-file', 'none'],
      tmpDir,
    );
    assert.ok(recordResult.success, `state record-session failed: ${recordResult.error}`);

    const jsonResult = runGsdTools(['state', 'json', '--raw'], tmpDir);
    assert.ok(jsonResult.success, `state json --raw failed: ${jsonResult.error}`);
    const out = JSON.parse(jsonResult.output);

    assert.ok(
      !(out.progress && ('total_phases' in out.progress)),
      `#3354: with no stored total, the key must be omitted — never written from the dir count. Got progress=${JSON.stringify(out.progress)}`,
    );
  });
});

// #3573 — roadmap-absent sibling of the #3354 shape: when ROADMAP.md is
// absent/unreadable while STATE.md asserts a milestone, the #549 heading counter
// never runs (roadmapScope === null) and every state.* write persisted the on-disk
// phase-directory count as progress.total_phases — counting only phases that have
// STARTED, quietly defeating #549's single-source-of-truth (5 → 1 in the issue's
// report). The stored frontmatter total must win, with a stderr warning.
describe('#3573 total_phases — roadmap absent with an asserted milestone', () => {
  const { runNode } = require('./helpers/process-seam.cjs');
  const { TOOLS_PATH, TEST_ENV_BASE } = require('./helpers.cjs');

  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /** Read the PERSISTED progress.total_phases straight out of STATE.md (the corruption is a file write, not a read derivation). */
  function persistedTotalPhases(dir) {
    const raw = fs.readFileSync(path.join(dir, '.planning', 'STATE.md'), 'utf8');
    const m = raw.match(/^\s{2}total_phases:\s*(\d+)\s*$/m);
    return m ? Number(m[1]) : null;
  }

  function recordSession(dir, stoppedAt = 'Phase 1, Plan 1') {
    return runNode(
      [TOOLS_PATH, 'state', 'record-session', '--stopped-at', stoppedAt, '--resume-file', 'none'],
      { cwd: dir, env: { ...process.env, ...TEST_ENV_BASE }, timeoutMs: LOOP_HOOK_POINT_CLI_TIMEOUT_MS },
    );
  }

  test('#3573: roadmap-absent write keeps the stored total_phases instead of the phase-directory count', () => {
    // No ROADMAP.md at all — the issue's "scoping fails" endpoint. STATE asserts
    // milestone v1.0 with a stored total of 5; one phase directory exists.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v1.0', totalPhases: 5 }),
    );
    seedPhaseDirs(tmpDir, [1]);

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);
    assert.match(
      rec.stderr || '',
      /\(#3573\)/,
      `a stderr warning must name the roadmap-absent condition; got stderr=${JSON.stringify(rec.stderr)}`,
    );
    assert.strictEqual(
      persistedTotalPhases(tmpDir),
      5,
      `total_phases must stay at the stored 5, not the phase-directory count of 1`,
    );
  });

  test('#3573: begin-phase write keeps the stored total_phases (second issue-named verb)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v1.0', totalPhases: 5, currentPhase: '02' }),
    );
    seedPhaseDirs(tmpDir, [1]);

    // ADR-3473 §8.4 / #3358: a bare positional phase ("state begin-phase 2")
    // is now a rejected, undeclared token — see
    // tests/state.test.cjs positionalPlannedPhaseLeavesStateMdUntouched_3358,
    // the sibling regression for "planned-phase" that locks in exactly this
    // rejection. Use the documented "--phase N" flag form (see
    // CLI-TOOLS.md line 116 in the docs directory) instead; this test's own
    // assertions were never about the bare-positional shape itself, only
    // about total_phases surviving the resync.
    const rec = runNode(
      [TOOLS_PATH, 'state', 'begin-phase', '--phase', '2'],
      { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE }, timeoutMs: LOOP_HOOK_POINT_CLI_TIMEOUT_MS },
    );
    assert.ok(rec.exitCode === 0, `state begin-phase failed: ${rec.stderr}`);
    assert.strictEqual(
      persistedTotalPhases(tmpDir),
      5,
      `total_phases must stay at the stored 5 across begin-phase's frontmatter resync`,
    );
  });

  test('#3573: no milestone asserted + roadmap absent keeps the directory count (fresh-project doctrine)', () => {
    // The #3354 doctrine: with nothing declared anywhere else, the disk count is
    // the only source and stays authoritative. A milestone-less STATE must keep
    // deriving total_phases from the directories — stored 5, dirs 2, expect 2,
    // so the row DISCRIMINATES: a withhold that fires without the milestone
    // gate would leave 5 and fail here (mutation-kill guard).
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'none', totalPhases: 5 }).replace(/^milestone: none$/m, ''),
    );
    seedPhaseDirs(tmpDir, [1, 2]);

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);
    assert.strictEqual(
      persistedTotalPhases(tmpDir),
      2,
      `without an asserted milestone, the directory count (2) remains the source — not the stored 5`,
    );
  });

  test('#3573: state json read surface agrees with the persisted file (write/read parity)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v1.0', totalPhases: 5 }),
    );
    seedPhaseDirs(tmpDir, [1]);

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

    const jsonResult = runGsdTools(['state', 'json', '--raw'], tmpDir);
    assert.ok(jsonResult.success, `state json --raw failed: ${jsonResult.error}`);
    const out = JSON.parse(jsonResult.output);
    assert.strictEqual(
      Number(out.progress && out.progress.total_phases),
      5,
      `#3573 read parity: state json must report the preserved stored 5, not the dir count of 1. Got ${out.progress && out.progress.total_phases}`,
    );
  });

  test('#3573: planned-phase write keeps the stored total_phases (third issue-named verb)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v1.0', totalPhases: 5, currentPhase: '02' }),
    );
    seedPhaseDirs(tmpDir, [1]);

    // ADR-3473 §8.4 / #3358: a bare positional phase ("state planned-phase 2")
    // is now a rejected, undeclared token — see
    // tests/state.test.cjs positionalPlannedPhaseLeavesStateMdUntouched_3358,
    // the regression test that locks in exactly this rejection for this same
    // subcommand. Use the documented "--phase N" flag form (see
    // COMMANDS.md line 2192 in the docs directory) instead; this test's own
    // assertions were never about the bare-positional shape itself, only
    // about total_phases surviving the resync.
    const rec = runNode(
      [TOOLS_PATH, 'state', 'planned-phase', '--phase', '2', '--name', 'Core'],
      { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE }, timeoutMs: LOOP_HOOK_POINT_CLI_TIMEOUT_MS },
    );
    assert.ok(rec.exitCode === 0, `state planned-phase failed: ${rec.stderr}`);
    assert.strictEqual(
      persistedTotalPhases(tmpDir),
      5,
      `total_phases must stay at the stored 5 across planned-phase's frontmatter resync`,
    );
  });

  test('#3573 (control): roadmap-present scoped write derives from headings, unchanged', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      ['# Roadmap', '', '## Milestone v1.0', '', ...[1, 2, 3, 4, 5].map((i) => `### Phase ${i}: p${i}`), ''].join('\n'),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMd({ milestone: 'v1.0', totalPhases: 5 }),
    );
    seedPhaseDirs(tmpDir, [1]);

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);
    assert.strictEqual(
      persistedTotalPhases(tmpDir),
      5,
      `scoped roadmap keeps the heading-derived total of 5`,
    );
  });
});
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// #4094 — the #3354 milestone-unbounded withhold only protects
// progress.total_phases. completed_phases / total_plans / completed_plans are
// accumulated from the SAME phaseDirs walk (same IIFE, same loop) but were
// returned unconditionally and assigned straight from cached.* on every
// resyncing write, silently clobbering stored values under the exact
// condition #3354 established the scan is untrustworthy for. Extend the
// withhold-then-fall-back-to-stored pattern to all three siblings.
// Matrix: .gsd/bug/fix-4094-milestone-withhold-all-counters/50-test-matrix.md
// ─────────────────────────────────────────────────────────────────────────────

describe('#4094 milestone-unbounded withhold — all four progress counters', () => {
  // Local requires: this block sits after the closing brace of the section
  // that owned the module-level beforeEach/afterEach destructure above, so
  // (mirroring the #3642 block below) everything it needs is required here.
  const { test, beforeEach, afterEach } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
  const { runNode } = require('./helpers/process-seam.cjs');
  const { TOOLS_PATH, TEST_ENV_BASE } = require('./helpers.cjs');
  const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

  /** Seed `.planning/phases/<padded>-phase-<n>` — local copy (the block-scoped seeder at the top of this file is not reachable from here). */
  function seedPhaseDirs(dir, nums) {
    for (const n of nums) {
      const padded = String(n).padStart(2, '0');
      const phaseDir = path.join(dir, '.planning', 'phases', `${padded}-phase-${n}`);
      fs.mkdirSync(phaseDir, { recursive: true });
      fs.writeFileSync(path.join(phaseDir, `${padded}-01-PLAN.md`), '# Plan\n');
    }
  }

  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /** The #3354/#4094 crux fixture: two milestone sections, asserted milestone matches neither. */
  function buildSectionedRoadmap() {
    const lines = ['# Roadmap', ''];
    lines.push('## Milestone v2.0 — Alpha', '');
    for (let i = 1; i <= 12; i++) lines.push(`### Phase ${i}: alpha-${i}`);
    lines.push('');
    lines.push('## Milestone v3.0 — Beta', '');
    for (let i = 13; i <= 25; i++) lines.push(`### Phase ${i}: beta-${i}`);
    lines.push('');
    return lines.join('\n');
  }

  /**
   * STATE.md fixture with an explicit stored progress block. `counters`
   * entries that are null/undefined are OMITTED from the frontmatter block
   * (the partial-stored rows rely on that).
   */
  function buildStateMdWithCounters({ milestone = 'v1.0', counters = {} }) {
    const { totalPhases, completedPhases, totalPlans, completedPlans } = counters;
    const fm = [
      '---',
      'gsd_state_version: 1.0',
      `milestone: ${milestone}`,
      'milestone_name: Unbounded',
      'current_phase: "01"',
      'status: executing',
    ];
    const rows = [
      ['total_phases', totalPhases],
      ['completed_phases', completedPhases],
      ['total_plans', totalPlans],
      ['completed_plans', completedPlans],
    ].filter(([, v]) => v !== null && v !== undefined);
    if (rows.length > 0) {
      fm.push('progress:');
      for (const [k, v] of rows) fm.push(`  ${k}: ${v}`);
    }
    fm.push('---', '', '# GSD State', '', '## Current Position', '', '**Current Phase:** 01', '**Status:** Executing', '');
    return fm.join('\n');
  }

  /** Read the PERSISTED progress block values straight out of STATE.md. */
  function persistedProgress(dir) {
    const raw = fs.readFileSync(path.join(dir, '.planning', 'STATE.md'), 'utf8');
    const lines = splitLines(raw);
    const out = {};
    let inProgress = false;
    for (const line of lines) {
      if (/^progress:\s*$/.test(line)) { inProgress = true; continue; }
      if (!inProgress) continue;
      const kv = line.match(/^ {2}(\w+): (.+)$/);
      if (!kv) break; // progress block ended
      out[kv[1]] = kv[2].trim();
    }
    return out;
  }

  function recordSession(dir, stoppedAt = 'Phase 1, Plan 1') {
    return runNode(
      [TOOLS_PATH, 'state', 'record-session', '--stopped-at', stoppedAt, '--resume-file', 'none'],
      { cwd: dir, env: { ...process.env, ...TEST_ENV_BASE }, timeoutMs: LOOP_HOOK_POINT_CLI_TIMEOUT_MS },
    );
  }

  function stateJson(dir) {
    const jsonResult = runGsdTools(['state', 'json', '--raw'], dir);
    assert.ok(jsonResult.success, `state json --raw failed: ${jsonResult.error}`);
    return JSON.parse(jsonResult.output);
  }

  // Row 1 — the failing-first regression: all four counters preserved.
  test('#4094 stored completed_phases/total_plans/completed_plans are preserved alongside total_phases (milestoned-but-unbounded)', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), buildSectionedRoadmap());
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMdWithCounters({ counters: { totalPhases: 25, completedPhases: 9, totalPlans: 60, completedPlans: 40 } }),
    );
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

    const p = persistedProgress(tmpDir);
    assert.strictEqual(p.total_phases, '25', `#4094: total_phases must keep the stored 25 (existing #3354 guard)`);
    assert.strictEqual(p.completed_phases, '9', `#4094: completed_phases must keep the stored 9, not the disk-scan 0. Got ${p.completed_phases}`);
    assert.strictEqual(p.total_plans, '60', `#4094: total_plans must keep the stored 60, not the disk-scan 4. Got ${p.total_plans}`);
    assert.strictEqual(p.completed_plans, '40', `#4094: completed_plans must keep the stored 40, not the disk-scan 0. Got ${p.completed_plans}`);
  });

  // Row 2 — the #3573 roadmap-absent sibling of the same withhold.
  test('#4094 roadmap-absent withhold preserves the three sibling counters too', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMdWithCounters({ counters: { totalPhases: 5, completedPhases: 2, totalPlans: 11, completedPlans: 7 } }),
    );
    seedPhaseDirs(tmpDir, [1]);

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

    const p = persistedProgress(tmpDir);
    assert.strictEqual(p.total_phases, '5', `#4094: total_phases must keep the stored 5`);
    assert.strictEqual(p.completed_phases, '2', `#4094: completed_phases must keep the stored 2, not the disk-scan 0. Got ${p.completed_phases}`);
    assert.strictEqual(p.total_plans, '11', `#4094: total_plans must keep the stored 11, not the disk-scan 1. Got ${p.total_plans}`);
    assert.strictEqual(p.completed_plans, '7', `#4094: completed_plans must keep the stored 7, not the disk-scan 0. Got ${p.completed_plans}`);
  });

  // Row 3 — nothing stored: all four keys omitted, never written from the disk scan.
  test('#4094 with nothing stored, all four counter keys are omitted', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), buildSectionedRoadmap());
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), buildStateMdWithCounters({}));
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

    const p = persistedProgress(tmpDir);
    for (const key of ['total_phases', 'completed_phases', 'total_plans', 'completed_plans']) {
      assert.ok(!(key in p), `#4094: with nothing stored, '${key}' must be omitted — never written from the disk scan. Got ${JSON.stringify(p)}`);
    }
  });

  // Row 4 — partial stored block: stored ones preserved, unstated ones omitted.
  test('#4094 partial stored block: stored counters preserved, absent counters omitted', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), buildSectionedRoadmap());
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMdWithCounters({ counters: { totalPhases: 25, totalPlans: 60 } }),
    );
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

    const p = persistedProgress(tmpDir);
    assert.strictEqual(p.total_phases, '25', `#4094: stored total_phases preserved`);
    assert.strictEqual(p.total_plans, '60', `#4094: stored total_plans preserved. Got ${p.total_plans}`);
    assert.ok(!('completed_phases' in p), `#4094: unstored completed_phases must be omitted. Got ${JSON.stringify(p)}`);
    assert.ok(!('completed_plans' in p), `#4094: unstored completed_plans must be omitted. Got ${JSON.stringify(p)}`);
  });

  // Rows 5-8 — boundary hold-1/hold/hold+1 per counter: the gate is boolean,
  // so preservation must not depend on how the stored value relates to the
  // disk-scan value. Rows 5-7 are the three newly-protected counters; row 8
  // (total_phases) is the already-green control.
  const BOUNDARY_SPECS = [
    { key: 'completed_phases', fixtureKey: 'completedPhases', disk: 0, name: 'completed_phases' },
    { key: 'total_plans', fixtureKey: 'totalPlans', disk: 4, name: 'total_plans' },
    { key: 'completed_plans', fixtureKey: 'completedPlans', disk: 0, name: 'completed_plans' },
    { key: 'total_phases', fixtureKey: 'totalPhases', disk: 4, name: 'total_phases (control)' },
  ];
  for (const spec of BOUNDARY_SPECS) {
    for (const delta of [-1, 0, 1]) {
      test(`#4094 boundary: ${spec.name} preserved at disk${delta >= 0 ? '+' : ''}${delta}`, () => {
        fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), buildSectionedRoadmap());
        const stored = spec.disk + delta;
        fs.writeFileSync(
          path.join(tmpDir, '.planning', 'STATE.md'),
          buildStateMdWithCounters({ counters: { [spec.fixtureKey]: stored } }),
        );
        seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

        const rec = recordSession(tmpDir);
        assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

        const p = persistedProgress(tmpDir);
        assert.strictEqual(
          p[spec.key],
          String(stored),
          `#4094 boundary: ${spec.key} must keep the stored ${stored} regardless of the disk count ${spec.disk}. Got ${JSON.stringify(p)}`,
        );
      });
    }
  }

  // Row 9 — legit-decrease negative space: on a BOUNDED milestone the disk
  // scan stays authoritative and corrections still land downward.
  test('#4094 bounded milestone: disk-scan corrections still land (plan deletion)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      ['# Roadmap', '', '## Milestone v1.0', '', ...[1, 2].map((i) => `### Phase ${i}: p${i}`), ''].join('\n'),
    );
    seedPhaseDirs(tmpDir, [1, 2]);
    // One plan in phase 1, two plans in phase 2.
    fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '02-phase-2', '02-02-PLAN.md'), '# Plan\n');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMdWithCounters({ counters: { totalPhases: 2, completedPhases: 0, totalPlans: 3, completedPlans: 1 } }),
    );

    // Delete one of phase 2's plans — a legitimate decrease the scan must apply.
    fs.unlinkSync(path.join(tmpDir, '.planning', 'phases', '02-phase-2', '02-02-PLAN.md'));

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

    const p = persistedProgress(tmpDir);
    assert.strictEqual(p.total_plans, '2', `#4094 negative space: bounded scan must correct total_plans 3 -> 2 after plan deletion. Got ${p.total_plans}`);
  });

  // Row 10 — legit-decrease negative space: superseded plans still excluded on a bounded milestone.
  test('#4094 bounded milestone: superseded plans still excluded from counts', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      ['# Roadmap', '', '## Milestone v1.0', '', ...[1, 2].map((i) => `### Phase ${i}: p${i}`), ''].join('\n'),
    );
    seedPhaseDirs(tmpDir, [1, 2]);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'phases', '02-phase-2', '02-02-PLAN.md'),
      '---\nstatus: superseded\n---\n# Superseded plan\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMdWithCounters({ counters: { totalPhases: 2, completedPhases: 0, totalPlans: 3, completedPlans: 0 } }),
    );

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

    const p = persistedProgress(tmpDir);
    assert.strictEqual(p.total_plans, '2', `#4094 negative space: superseded plan must drop from total_plans on a bounded milestone. Got ${p.total_plans}`);
  });

  // Row 11 — legit-decrease negative space: phase-directory removal still corrects counters when bounded.
  test('#4094 bounded milestone: phase-directory removal still corrects counters', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      ['# Roadmap', '', '## Milestone v1.0', '', ...[1, 2].map((i) => `### Phase ${i}: p${i}`), ''].join('\n'),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMdWithCounters({ counters: { totalPhases: 2, completedPhases: 0, totalPlans: 2, completedPlans: 0 } }),
    );
    seedPhaseDirs(tmpDir, [1, 2]);
    // Removing a FIXTURE subdirectory (a phase dir), not the temp dir itself.
    // eslint-disable-next-line local/no-raw-rmsync-in-tests -- deliberate fixture mutation inside tmpDir, not a temp-dir teardown
    fs.rmSync(path.join(tmpDir, '.planning', 'phases', '02-phase-2'), { recursive: true });

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

    const p = persistedProgress(tmpDir);
    assert.strictEqual(p.total_phases, '2', `#4094 negative space: bounded roadmap keeps heading-derived total 2. Got ${p.total_phases}`);
    assert.strictEqual(p.total_plans, '1', `#4094 negative space: bounded scan must correct total_plans 2 -> 1 after phase-dir removal. Got ${p.total_plans}`);
  });

  // Row 12 — read-surface parity: `state json` reports the preserved values.
  test('#4094 state json reports preserved counters under the withhold', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), buildSectionedRoadmap());
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMdWithCounters({ counters: { totalPhases: 25, completedPhases: 9, totalPlans: 60, completedPlans: 40 } }),
    );
    seedPhaseDirs(tmpDir, [1, 2, 3, 4]);

    const rec = recordSession(tmpDir);
    assert.ok(rec.exitCode === 0, `state record-session failed: ${rec.stderr}`);

    const out = stateJson(tmpDir);
    assert.strictEqual(Number(out.progress && out.progress.total_phases), 25, `#4094 json parity: total_phases 25`);
    assert.strictEqual(Number(out.progress && out.progress.completed_phases), 9, `#4094 json parity: completed_phases must report the preserved 9. Got ${JSON.stringify(out.progress)}`);
    assert.strictEqual(Number(out.progress && out.progress.total_plans), 60, `#4094 json parity: total_plans must report the preserved 60. Got ${JSON.stringify(out.progress)}`);
    assert.strictEqual(Number(out.progress && out.progress.completed_plans), 40, `#4094 json parity: completed_plans must report the preserved 40. Got ${JSON.stringify(out.progress)}`);
  });

  // Row 13 — the `state sync` special write path keeps the stored counters too
  // (same withhold, same gate — #3573 already threads the stored total there).
  test('#4094 state sync keeps stored counters under the withhold', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      buildStateMdWithCounters({ counters: { totalPhases: 5, completedPhases: 2, totalPlans: 11, completedPlans: 7 } }),
    );
    seedPhaseDirs(tmpDir, [1]);

    const rec = runNode(
      [TOOLS_PATH, 'state', 'sync'],
      { cwd: tmpDir, env: { ...process.env, ...TEST_ENV_BASE }, timeoutMs: LOOP_HOOK_POINT_CLI_TIMEOUT_MS },
    );
    assert.ok(rec.exitCode === 0, `state sync failed: ${rec.stderr}`);

    const p = persistedProgress(tmpDir);
    assert.strictEqual(p.completed_phases, '2', `#4094: state sync must keep stored completed_phases 2. Got ${p.completed_phases}`);
    assert.strictEqual(p.total_plans, '11', `#4094: state sync must keep stored total_plans 11. Got ${p.total_plans}`);
    assert.strictEqual(p.completed_plans, '7', `#4094: state sync must keep stored completed_plans 7. Got ${p.completed_plans}`);
  });
});


// ─────────────────────────────────────────────────────────────────────────────
// #3642: hasMilestoneSectioning's >=2 threshold let a single non-matching
// milestone section's phases leak into an unrelated asserted milestone's
// total_phases. Fix: the >=1 sibling (hasAnyMilestoneSection) governs the
// unbounded branch's flat test, so the single-section shape takes the #3354
// withhold (stored value preserved + warning) instead of substituting the
// whole-document count. Controls pin what must NOT change.
// Matrix: .gsd/bug/fix-3642-milestone-sectioning-leak/50-test-matrix.md
// ─────────────────────────────────────────────────────────────────────────────

describe('#3642 — single-section leak controls and seam pins', () => {
  const { test, beforeEach, afterEach } = require('node:test');
  const assert = require('node:assert/strict');
  const fs = require('fs');
  const path = require('path');
  const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

  // Compact local builders (this file's sections are deliberately
  // self-contained; the #3204 suite's identical builders live in its own
  // scope).
  function seedDirs(tmpDir, nums) {
    for (const n of nums) {
      const padded = String(n).padStart(2, '0');
      const dir = path.join(tmpDir, '.planning', 'phases', `${padded}-phase-${n}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${padded}-01-PLAN.md`), '# Plan\n');
    }
  }

  function stateMd({ milestone, totalPhases }) {
    return [
      '---',
      'gsd_state_version: 1.0',
      `milestone: ${milestone}`,
      'milestone_name: M',
      'current_phase: "01"',
      'status: executing',
      'progress:',
      `  total_phases: ${totalPhases}`,
      '  completed_phases: 0',
      '  total_plans: 0',
      '  completed_plans: 0',
      '  percent: 0',
      '---',
      '',
      '# GSD State',
      '',
      '## Current Position',
      '',
      '**Current Phase:** 01',
      '**Status:** Executing',
      '',
    ].join('\n');
  }

  function writeTotalAfterRecord(tmpDir) {
    const recordResult = runGsdTools(
      ['state', 'record-session', '--stopped-at', 'Phase 1, Plan 1', '--resume-file', 'none'],
      tmpDir,
    );
    assert.ok(recordResult.success, `state record-session failed: ${recordResult.error}`);
    const jsonResult = runGsdTools(['state', 'json', '--raw'], tmpDir);
    assert.ok(jsonResult.success, `state json --raw failed: ${jsonResult.error}`);
    return Number(JSON.parse(jsonResult.output).progress.total_phases);
  }

  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-3642-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('control: a single section that MATCHES the assert keeps its own count', () => {
    // Bounded arm unchanged: asserted v2.0 IS bound to the one heading, so
    // the section's own count (4) is used — neither the stored (7) nor the
    // disk count (2).
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), [
      '# Roadmap', '', '## v2.0', '## Phase 1: One', '## Phase 2: Two',
      '## Phase 3: Three', '## Phase 4: Four', '',
    ].join('\n'));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), stateMd({ milestone: 'v2.0', totalPhases: 7 }));
    seedDirs(tmpDir, [1, 2]);
    assert.strictEqual(writeTotalAfterRecord(tmpDir), 4,
      'bounded single section keeps its own count (4)');
  });

  test('control: a FLAT roadmap with an unbounded assert keeps the roadmap count (#2828 doctrine)', () => {
    // Zero vocabulary headings → genuinely flat → the whole-document count
    // is correct (no milestone section exists to conflate with).
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), [
      '# Roadmap', '', '## Phase 1: One', '## Phase 2: Two',
      '## Phase 3: Three', '## Phase 4: Four', '',
    ].join('\n'));
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), stateMd({ milestone: 'v9.9', totalPhases: 7 }));
    seedDirs(tmpDir, [1, 2]);
    assert.strictEqual(writeTotalAfterRecord(tmpDir), 4,
      'flat roadmap + unbounded assert keeps the roadmap count (4)');
  });

  test('seam pins: hasAnyMilestoneSection counts >=1; hasMilestoneSectioning stays >=2', () => {
    const roadmapParser = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'roadmap-parser.cjs'));
    assert.strictEqual(typeof roadmapParser.hasAnyMilestoneSection, 'function',
      'hasAnyMilestoneSection must be exported for buildStateFrontmatter (#3642)');
    const one = ['# Roadmap', '', '## v2.0', '## Phase 1: One'].join('\n');
    const two = ['# Roadmap', '', '## v1.0', '## Phase 1: One', '', '## v2.0', '## Phase 2: Two'].join('\n');
    const flat = ['# Roadmap', '', '## Phase 1: One'].join('\n');
    assert.strictEqual(roadmapParser.hasAnyMilestoneSection(one), true, 'one signal heading is a section');
    assert.strictEqual(roadmapParser.hasAnyMilestoneSection(two), true, 'two signal headings is a section');
    assert.strictEqual(roadmapParser.hasAnyMilestoneSection(flat), false, 'zero signal headings is flat');
    assert.strictEqual(roadmapParser.hasMilestoneSectioning(one), false, '>=2 predicate unchanged: one heading is NOT sectioning');
    assert.strictEqual(roadmapParser.hasMilestoneSectioning(two), true, '>=2 predicate unchanged: two headings is sectioning');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #4186 — normalizeStateStatus must derive the `status` token by ANCHORED
// matching against the declared status vocabulary (whole-field value,
// case-insensitive, whitespace-collapsed), never by substring-scanning the
// free-prose body Status field. Prose that merely MENTIONS a status word (a
// `.planning/` path, Italian `verifica*`, `completezza`, `fasi complete`)
// must pass through verbatim — the visible paragraph beats a valid, credible,
// wrong token. The lenient fallback itself is a recorded contract
// (state-md-schema.cts #3873 phase-3 row 26) and is preserved.
// ─────────────────────────────────────────────────────────────────────────────

describe('#4186: normalizeStateStatus anchored status vocabulary — substring traps', () => {
  const { normalizeStateStatus } = require('../gsd-core/bin/lib/state-document.cjs');

  // Row 1 — the failing-first regression: a `.planning/` path inside Italian
  // prose must NOT land on `planning` (the trigger word lives in the
  // DIRECTORY NAME; the reporter measured this exact counter-pair).
  test('row 1: a .planning/ path inside prose never yields `planning`', () => {
    assert.strictEqual(
      normalizeStateStatus('Lavoro sospeso, vedi .planning/STATE.md', null),
      'Lavoro sospeso, vedi .planning/STATE.md',
    );
  });

  test('rows 2-5: Italian prose mentioning paths/verification/completeness passes through verbatim', () => {
    const prose = [
      'Esecuzione in corso su .planning/',
      'Fase 34 COMPLETA, VERIFICATA 8/8 e FUSA IN PRODUZIONE',
      'Aggiornato .planning/STATE.md dopo la verifica di fase',
      'Referto in .planning/phases/34, completezza ok',
    ];
    for (const p of prose) {
      assert.strictEqual(normalizeStateStatus(p, null), p, `prose must pass through verbatim: ${p}`);
    }
  });

  test('row 6: Italian verifica-family words do not match the `verif` trigger', () => {
    for (const p of ['verifica', 'verificata', 'verifiche', 'ri-verifica']) {
      assert.strictEqual(normalizeStateStatus(p, null), p);
    }
  });

  test('rows 7-8: `completezza` and `fasi complete` do not yield `completed`', () => {
    assert.strictEqual(normalizeStateStatus('riportata per completezza', null), 'riportata per completezza');
    assert.strictEqual(normalizeStateStatus('fasi complete', null), 'fasi complete');
  });

  test('rows 9-10: control — prose with no trigger words was already verbatim and stays so', () => {
    const control = [
      'completata / completato / completo / completa / incompleta / completamente',
      'Lavoro sospeso in attesa del CEO',
    ];
    for (const p of control) {
      assert.strictEqual(normalizeStateStatus(p, null), p);
    }
  });

  test('row 11: English status words embedded in prose sentences are not rewrites either', () => {
    assert.strictEqual(normalizeStateStatus('Waiting on the planning department', null), 'Waiting on the planning department');
    assert.strictEqual(normalizeStateStatus('Notes done, see log', null), 'Notes done, see log');
    assert.strictEqual(
      normalizeStateStatus('Discussed the verif steps with QA, paused decision', null),
      'Discussed the verif steps with QA, paused decision',
    );
  });

  test('row 12 (existing #3873 row-26 contract): unrecognized text passes through unchanged', () => {
    assert.strictEqual(
      normalizeStateStatus('totally-unrecognized-status-text', null),
      'totally-unrecognized-status-text',
    );
  });
});

describe('#4186: normalizeStateStatus anchored status vocabulary — documented vocabulary still normalizes', () => {
  const { normalizeStateStatus } = require('../gsd-core/bin/lib/state-document.cjs');

  test('rows 13-15: variable handler-written phase statuses (case/whitespace variants)', () => {
    assert.strictEqual(normalizeStateStatus('Executing Phase 5', null), 'executing');
    assert.strictEqual(normalizeStateStatus('EXECUTING PHASE 5', null), 'executing');
    assert.strictEqual(normalizeStateStatus('executing phase 46', null), 'executing');
    assert.strictEqual(normalizeStateStatus('Planning Phase 3', null), 'planning');
    assert.strictEqual(normalizeStateStatus('Verifying Phase 2', null), 'verifying');
  });

  test('row 16: `Phase N complete` still lands on `completed` (composes with the #3578 demote guard)', () => {
    assert.strictEqual(normalizeStateStatus('Phase 12 complete', null), 'completed');
    assert.strictEqual(normalizeStateStatus('Phase 3A complete', null), 'completed');
  });

  test('rows 17-18: ADR-2207 lifecycle terminal statuses (CONTEXT.md:94 recorded contract)', () => {
    assert.strictEqual(normalizeStateStatus('All phases complete', null), 'completed');
    assert.strictEqual(normalizeStateStatus('ALL PHASES COMPLETE', null), 'completed');
    assert.strictEqual(normalizeStateStatus('v1.0 milestone complete', null), 'completed');
    assert.strictEqual(normalizeStateStatus('1.0 milestone complete', null), 'completed');
  });

  test('#6176: ADR-2207 terminal `Awaiting next milestone` (written by milestone complete) normalizes to completed, whole-value only', () => {
    assert.strictEqual(normalizeStateStatus('Awaiting next milestone', null), 'completed');
    assert.strictEqual(normalizeStateStatus('  AWAITING   NEXT MILESTONE ', null), 'completed');
    // Anchored like the rest of the vocabulary: prose merely containing the phrase passes through.
    const prose = 'Awaiting next milestone decision from the PM';
    assert.strictEqual(normalizeStateStatus(prose, null), prose);
  });

  test('rows 19-25: fixed-form handler defaults, including case and whitespace variants', () => {
    assert.strictEqual(normalizeStateStatus('Ready to plan', null), 'planning');
    assert.strictEqual(normalizeStateStatus('Ready to execute', null), 'planned');
    assert.strictEqual(normalizeStateStatus('In progress', null), 'executing');
    assert.strictEqual(normalizeStateStatus('In   progress', null), 'executing');
    assert.strictEqual(normalizeStateStatus('  Paused  ', null), 'paused');
    assert.strictEqual(normalizeStateStatus('Paused', null), 'paused');
    assert.strictEqual(normalizeStateStatus('Stopped', null), 'paused');
    assert.strictEqual(normalizeStateStatus('stopped', null), 'paused');
    assert.strictEqual(normalizeStateStatus('Discussing', null), 'discussing');
    assert.strictEqual(normalizeStateStatus('Verifying', null), 'verifying');
    assert.strictEqual(normalizeStateStatus('Completed', null), 'completed');
    assert.strictEqual(normalizeStateStatus('Done', null), 'completed');
    assert.strictEqual(normalizeStateStatus('done', null), 'completed');
    assert.strictEqual(normalizeStateStatus('Complete', null), 'completed');
    assert.strictEqual(normalizeStateStatus('Complete ✓', null), 'completed');
    assert.strictEqual(normalizeStateStatus('Complete✔', null), 'completed');
  });

  test('rows 26-27: branch-order artifacts are preserved byte-for-behaviour', () => {
    // `verif` outranks `complete` (pinned by tests/state.test.cjs's
    // advance-plan case-5 comment); `planning` outranks `complete`.
    assert.strictEqual(normalizeStateStatus('Phase complete — ready for verification', null), 'verifying');
    assert.strictEqual(normalizeStateStatus('Planning complete', null), 'planning');
  });

  test('rows 29-30: unknown fallback and the pausedAt force are unchanged', () => {
    assert.strictEqual(normalizeStateStatus(null, null), 'unknown');
    assert.strictEqual(normalizeStateStatus('', null), 'unknown');
    assert.strictEqual(normalizeStateStatus('Executing Phase 5', '2026-09-01'), 'paused');
  });

  test('row 31: statuses with no branch today stay verbatim', () => {
    assert.strictEqual(normalizeStateStatus('Defining requirements', null), 'Defining requirements');
    assert.strictEqual(normalizeStateStatus('Active', null), 'Active');
  });

  test('row 32: trailing prose after a vocabulary form is executor-authored and passes through', () => {
    // Same discipline as #1070's KNOWN_STATUS_PATTERNS: "Complete but needs
    // manual QA" is NOT a template default. The anchored vocabulary only
    // recognizes the whole-field value.
    assert.strictEqual(normalizeStateStatus('Executing Phase 5 — final stretch', null), 'Executing Phase 5 — final stretch');
    assert.strictEqual(normalizeStateStatus('Complete but needs manual QA', null), 'Complete but needs manual QA');
  });
});

describe('editedLineContinuation (#4998): the continuation of the line a write changed', () => {
  const doc = [
    '## Session', '',
    'Last session: archived v1.0 and moved',
    'its files to milestones.',
    'Stopped at: Phase 2 complete',
    '| Resume file | None |',
    'not a continuation of a table cell',
    '',
  ].join('\n');

  test('names the wrapped tail of the edited line, located from the edit', () => {
    const after = stateReplaceField(doc, 'Last session', '2026-10-07');
    assert.strictEqual(editedLineContinuation(doc, after), 'its files to milestones.');
  });

  test('a single-line field, an unchanged write, and a table row have none', () => {
    assert.strictEqual(editedLineContinuation(doc, stateReplaceField(doc, 'Stopped at', 'Phase 3')), null);
    assert.strictEqual(editedLineContinuation(doc, doc), null);
    assert.strictEqual(editedLineContinuation(doc, stateReplaceField(doc, 'Resume file', 'x.md')), null);
  });

  test('a new value that only extends the old one still resolves to the same line', () => {
    const after = doc.replace('moved\n', 'moved them\n');
    assert.strictEqual(editedLineContinuation(doc, after), 'its files to milestones.');
  });

  test('CRLF documents resolve the same continuation', () => {
    const crlf = doc.replace(/\n/g, '\r\n');
    const after = stateReplaceField(crlf, 'Last session', '2026-10-07');
    assert.strictEqual(editedLineContinuation(crlf, after), 'its files to milestones.');
  });
});

describe('#4998 review round: single-line writes, colon-outside reads, continuation boundaries', () => {
  // U+2028/U+2029 included: the readers' `m`-flag anchors start a line there
  // too (trek-e review 2026-10-10, Major 1). U+0085 is not a JS line
  // terminator, so it is a plain character to these readers — the control row.
  test('every stateReplaceField rung refuses a value with a line break (it would forge sibling lines)', () => {
    for (const value of ['a\nForged: x', 'a\rForged: x', 'a\r\nForged: x', 'a\u2028Forged: x', 'a\u2029Forged: x']) {
      assert.equal(stateReplaceField('**Status:** old', 'Status', value), null, 'bold');
      assert.equal(stateReplaceField('Status: old', 'Status', value), null, 'plain');
      assert.equal(stateReplaceField('| Status | old |', 'Status', value), null, 'table');
    }
    // Control: the same rungs still write a single-line value.
    assert.equal(stateReplaceField('Status: old', 'Status', 'new'), 'Status: new');
    assert.equal(stateReplaceField('Status: old', 'Status', 'a\u0085b'), 'Status: a\u0085b');
  });

  test('FIELD_LINE_BREAK_RE is exactly the set of characters a multiline anchor starts a line at', () => {
    // Ground truth from the engine, not a list: every BMP code point that
    // `^` under the `m` flag treats as a line start.
    const engine = [];
    for (let c = 0; c <= 0xffff; c++) {
      if (/^x/m.test(`a${String.fromCharCode(c)}x`)) engine.push(c);
    }
    const ours = [];
    for (let c = 0; c <= 0xffff; c++) if (FIELD_LINE_BREAK_RE.test(String.fromCharCode(c))) ours.push(c);
    assert.deepStrictEqual(ours, engine);
  });

  test('a forged sibling through U+2028 is not readable after a refused write', () => {
    const doc = '**Stopped at:** before\n**Resume file:** None';
    assert.equal(stateReplaceField(doc, 'Stopped at', 'x\u2028**Resume file:** forged'), null);
    assert.equal(stateExtractField(doc, 'Resume file'), 'None');
  });

  // The reader is NOT widened to `**Label**:` — that let a fenced example
  // override a live field (Codex review). The writer respells instead.
  test('a fenced **Status**: example never overrides the live Status field', () => {
    const doc = 'Status: Executing\n\n```md\n**Status**: Complete\n```\n';
    assert.equal(stateExtractField(doc, 'Status'), 'Executing');
  });

  test('readableEditedBoldLabel respells only the line the write changed', () => {
    const before = '**Stopped at**: old\n```\n**Stopped at**: example\n```\n**Resume file**: None';
    const after = '**Stopped at**: new\n```\n**Stopped at**: example\n```\n**Resume file**: None';
    assert.equal(readableEditedBoldLabel(before, after),
      '**Stopped at:** new\n```\n**Stopped at**: example\n```\n**Resume file**: None');
    assert.equal(readableEditedBoldLabel(before, before), before, 'no change, nothing respelled');
    assert.equal(readableEditedBoldLabel('Status: a', 'Status: b'), 'Status: b', 'plain lines are left alone');
    assert.equal(readableEditedBoldLabel('**S:** a', '**S:** b'), '**S:** b', 'already readable');
  });

  // Continuation-run length 0 / 1 / 2: a blank line, end of file or a sibling ends it.
  for (const [label, doc, expected] of [
    ['run 0 (blank line)', 'F: a\n\nb', null],
    ['run 1', 'F: a\nb', 'b'],
    ['run 2', 'F: a\nb\nc\n\nd', 'b c'],
  ]) {
    test(`stateFieldContinuation: ${label}`, () => {
      assert.equal(stateFieldContinuation(doc, 'F'), expected);
    });
  }

  // Indentation boundary for a fence and a sibling field below a field: 0-3
  // spaces open them, 4 is indented code — every row ends the run. An
  // indented bullet stays a continuation (fails toward skipping the field).
  for (const indent of [0, 1, 3, 4]) {
    const pad = ' '.repeat(indent);
    test(`a fence indented ${indent} is not a continuation`, () => {
      assert.equal(stateFieldContinuation(`F: a\n${pad}\`\`\`\nx\n${pad}\`\`\``, 'F'), null);
      assert.equal(stateFieldContinuation(`F: a\n${pad}~~~\nx`, 'F'), null);
    });
    test(`a sibling field indented ${indent} is not a continuation`, () => {
      assert.equal(stateFieldContinuation(`F: a\n${pad}**G:** b`, 'F'), null);
      assert.equal(stateFieldContinuation(`F: a\n${pad}G: b`, 'F'), null);
    });
  }
  // A heading opens with up to three leading spaces too (Codex whole-PR review): an
  // indented ` ## Notes` directly below a field is the next construct, not a wrapped tail.
  for (const indent of [0, 1, 3, 4]) {
    const pad = ' '.repeat(indent);
    test(`a heading indented ${indent} is not a continuation`, () => {
      assert.equal(stateFieldContinuation(`F: a\n${pad}## Notes\nx`, 'F'), null);
      assert.equal(editedLineContinuation('F: a\n' + pad + '## Notes', 'F: b\n' + pad + '## Notes'), null);
    });
  }
  // Isolated review: an empty heading, a blockquote and a thematic break open with 0-3 spaces too.
  for (const indent of [0, 1, 3, 4]) {
    const pad = ' '.repeat(indent);
    for (const [name, line] of [['an empty heading', '##'], ['a blockquote', '> quoted'], ['a thematic break', '---']]) {
      test(`${name} indented ${indent} is not a continuation`, () => {
        assert.equal(stateFieldContinuation(`F: a\n${pad}${line}\nx`, 'F'), null);
      });
    }
  }
  test('an indented line that only starts with a hash is still a continuation', () => {
    assert.equal(stateFieldContinuation('F: a\n  #hashtag tail', 'F'), '#hashtag tail');
  });
  test('an indented bullet below a field stays its continuation', () => {
    assert.equal(stateFieldContinuation('F: a\n  - note', 'F'), '- note');
  });

  // trek-e review 2026-10-10, Minor 5: labels carrying `.`, `(`, `)` or `/`
  // are siblings, not a wrapped tail. Prose without a label shape still wraps.
  for (const sibling of ['Phase 3.1 status: ok', 'Next (planned): x', 'Owner/reviewer: me', '**Phase 3.1 status:** ok']) {
    test(`a sibling field "${sibling}" is not a continuation`, () => {
      assert.equal(stateFieldContinuation(`F: a\n${sibling}`, 'F'), null);
    });
  }
  test('prose that only contains a colon past a sentence is still a continuation', () => {
    assert.equal(stateFieldContinuation('F: a\nand then, as noted: more', 'F'), 'and then, as noted: more');
  });

  // First-diff index around a line start: limit-1 (the newline ending the
  // previous line), limit (the line's first byte), limit+1.
  test('editedLineContinuation attributes the edit to the right line at a line boundary', () => {
    // Labels STATE.md defines: a plain unknown label may be a wrapped tail to this writer (Minor 2 below).
    const before = 'Status: 1\nmore a\n\nPhase: 2\nmore b';
    const bStart = before.indexOf('Phase: 2');
    const editAt = (i) => before.slice(0, i) + 'X' + before.slice(i);
    assert.equal(editedLineContinuation(before, editAt(0)), 'more a', 'index 0 is line A');
    assert.equal(editedLineContinuation(before, editAt(bStart - 1)), null, 'limit-1 is the blank line above B');
    assert.equal(editedLineContinuation(before, editAt(bStart)), 'more b', 'limit is line B');
    assert.equal(editedLineContinuation(before, editAt(bStart + 1)), 'more b', 'limit+1 is line B');
  });

  test('editedLineContinuation: an edit at byte 0 of a document opening with a blank line is that blank line', () => {
    assert.equal(editedLineContinuation('\nnext', 'X\nnext'), 'next');
  });

  // trek-e review 2026-10-10, Minor 6: the edited line is located from the
  // first differing byte. Property: for any surrounding lines and any pair of
  // single-line values sharing any prefix or suffix, it is the line written —
  // its continuation is that field's, and an identical write changes nothing
  // (so nothing can be orphaned and there is nothing to skip).
  // trek-e review 5638530738 (Minor 2): the oracle is written out per line
  // kind, not computed by the shared scan under test — a label shape that
  // could be a wrapped tail (`A: 1`) continues the value for this writer; a
  // bold label, one STATE.md defines, a blank line or structure ends it.
  test('property: editedLineContinuation names the continuation of exactly the line written', () => {
    const ENDS = ['', '**B:** 2', 'Status: ok', '| C | 3 |', '```', '- item'];
    const CONTINUES = ['prose', 'more prose', 'A: 1', 'records and verified: all good', 'Zf'];
    const LINE = fc.constantFrom(...ENDS, ...CONTINUES);
    const VALUE = fc.stringMatching(/^[a-z ]{0,6}$/);
    fc.assert(fc.property(fc.array(LINE, { maxLength: 6 }), fc.array(LINE, { maxLength: 6 }), VALUE, VALUE, fc.boolean(),
      (above, below, oldValue, newValue, crlf) => {
        const eol = crlf ? '\r\n' : '\n';
        const doc = (v) => [...above, `Zfield: ${v}`, ...below].join(eol);
        const end = below.findIndex((line) => ENDS.includes(line));
        const run = below.slice(0, end === -1 ? below.length : end);
        const expected = oldValue === newValue || run.length === 0 ? null : run.join(' ');
        assert.equal(editedLineContinuation(doc(oldValue), doc(newValue)), expected);
      },
    ));
  });

  test('a wrapped tail shaped like a label continues the value for the writer, and ends it for the validator', () => {
    const doc = 'Stopped at: finished the migration of the old\nrecords and verified: all good\nResume file: None';
    assert.equal(editedLineContinuation(doc, stateReplaceField(doc, 'Stopped at', 'new')), 'records and verified: all good');
    assert.equal(stateFieldContinuation(doc, 'Stopped at'), null, 'the validator never reports a sibling as dropped text');
    // A label STATE.md defines, and any bold label, are siblings for both.
    for (const sibling of ['Resume file: None', 'last session: x', '**Phase 3.1 status:** ok', '**Note**: x']) {
      const d = `Stopped at: old\n${sibling}`;
      assert.equal(editedLineContinuation(d, stateReplaceField(d, 'Stopped at', 'new')), null, sibling);
    }
  });
});

describe('readableEditedBoldLabel (#4998): respells only the line written', () => {
  // Boundary rows for the one spelling it rewrites.
  for (const [label, before, after, expected] of [
    ['colon outside → inside', '**S**: a', '**S**: b', '**S:** b'],
    ['already readable', '**S:** a', '**S:** b', '**S:** b'],
    ['indented, indent kept', '  **S**: a', '  **S**: b', '  **S:** b'],
    ['plain line untouched', 'S: a', 'S: b', 'S: b'],
    ['no space after the colon', '**S**:a', '**S**:b', '**S:**b'],
    ['a bold run that is not a label', 'see **this**: a', 'see **this**: b', 'see **this**: b'],
  ]) {
    test(label, () => assert.equal(readableEditedBoldLabel(before, after), expected));
  }

  test('property: every line but the written one is byte-identical, and the written one reads back', () => {
    const LINE = fc.constantFrom('', 'prose', '**Other**: z', '**Other:** y', 'Other: x', '```', '| T | v |');
    const VALUE = fc.stringMatching(/^[a-z]{1,5}$/);
    fc.assert(fc.property(fc.array(LINE, { maxLength: 5 }), fc.array(LINE, { maxLength: 5 }), VALUE, VALUE,
      fc.constantFrom('**Stopped at**: ', '**Stopped at:** ', 'Stopped at: '),
      (above, below, oldValue, newValue, label) => {
        fc.pre(oldValue !== newValue);
        const doc = (v) => [...above, `${label}${v}`, ...below].join('\n');
        const out = readableEditedBoldLabel(doc(oldValue), doc(newValue)).split('\n');
        const expected = doc(newValue).split('\n');
        assert.equal(out.length, expected.length);
        for (let i = 0; i < out.length; i++) if (i !== above.length) assert.equal(out[i], expected[i]);
        assert.equal(stateExtractField(out[above.length], 'Stopped at'), newValue);
      },
    ));
  });
});

describe('writeOutsideFences / maskFencedLines (#4998): a fenced example is never the field written', () => {
  const write = (field, value) => (c) => stateReplaceField(c, field, value);

  test('a fenced example line is skipped; the live field after it is the one replaced', () => {
    const doc = '```\nLast session: example\n```\nLast session: real\n';
    assert.equal(writeOutsideFences(doc, write('Last session', 'now')), '```\nLast session: example\n```\nLast session: now\n');
  });

  test('with only a fenced example, the write is a miss (null), not a rewrite of the example', () => {
    assert.equal(writeOutsideFences('```\nLast session: example\n```\n', write('Last session', 'now')), null);
  });

  test('no fence: identical to the bare writer, including its null and unchanged returns', () => {
    for (const doc of ['Last session: a\n', '**Last session:** a', 'nothing here']) {
      assert.equal(writeOutsideFences(doc, write('Last session', 'b')), stateReplaceField(doc, 'Last session', 'b'));
    }
  });

  test('bold and table rungs, an unclosed fence, tilde fences and CRLF', () => {
    assert.equal(writeOutsideFences('~~~\n**S:** ex\n~~~\n**S:** a', write('S', 'b')), '~~~\n**S:** ex\n~~~\n**S:** b');
    assert.equal(writeOutsideFences('| S | a |\n```\n| S | ex |', write('S', 'b')), '| S | b |\n```\n| S | ex |');
    assert.equal(writeOutsideFences('S: a\n```\nS: ex', write('S', 'longer value')), 'S: longer value\n```\nS: ex');
    assert.equal(writeOutsideFences('```\r\nS: ex\r\n```\r\nS: a\r\n', write('S', 'b')), '```\r\nS: ex\r\n```\r\nS: b\r\n');
  });

  test('a write whose edit would land on a fenced line is refused (null), never a partial write', () => {
    const doc = 'S: a\n```\nT: ex\n```';
    // A writer that edits the masked fence region: the splice cannot be carried back.
    assert.equal(writeOutsideFences(doc, (m) => m.replace(/\n {5}\n/, '\nT: forged\n')), null);
  });

  // Codex review: re-masking hid an edit that consumed masked bytes.
  test('an edit that shortens a masked (fenced) line is refused, even when re-masking would hide it', () => {
    assert.equal(writeOutsideFences('S: a\n```\nT: ex\n```', (m) => m.replace('\n     \n', '\n    \n')), null);
  });

  test('an edit to a whitespace-only fenced line is refused too (Codex review round 2)', () => {
    assert.equal(writeOutsideFences('S: a\n```\n     \n```', (m) => m.replace('\n     \n', '\n    \n')), null);
  });

  test('stateReplaceFieldInSession never writes a fenced example (#4998, the session writers agree with the readers)', () => {
    const { stateReplaceFieldInSession } = require('../gsd-core/bin/lib/state-document.cjs');
    const doc = '## Session\n\n```md\nStopped at: example\n```\nStopped at: real\n';
    assert.equal(stateReplaceFieldInSession(doc, 'Stopped At', 'Stopped at', 'new'),
      '## Session\n\n```md\nStopped at: example\n```\nStopped at: new\n');
    assert.equal(stateReplaceFieldInSession('## Session\n\n```\nStopped at: example\n```\n', 'Stopped At', 'Stopped at', 'new'),
      '## Session\n\n```\nStopped at: example\n```\n', 'only a fenced example: a miss, content unchanged');
  });

  test('readableBoldLabels respells `**Label**:` for reading only', () => {
    const { readableBoldLabels } = require('../gsd-core/bin/lib/state-document.cjs');
    assert.equal(readableBoldLabels('**Resume file**: plan.md\n  **S**: x\n**T:** y\nsee **this**: z'),
      '**Resume file:** plan.md\n  **S:** x\n**T:** y\nsee **this**: z');
  });

  test('maskFencedLines keeps length and line terminators and blanks only fenced lines', () => {
    const doc = 'a\r\n```\r\nb\r\n```\r\nc';
    const masked = maskFencedLines(doc);
    assert.equal(masked.length, doc.length);
    assert.equal(masked, 'a\r\n   \r\n \r\n   \r\nc');
  });
});

describe('insertMissingSessionFields (#4998)', () => {
  const FIELDS = (ls, sa, rf) => [
    { label: 'Last session', needed: ls, value: 'V-LS' },
    { label: 'Stopped at', needed: sa, value: 'V-SA' },
    { label: 'Resume file', needed: rf, value: 'V-RF' },
  ];

  test('inserts beside the template-order sibling, plain beside plain, bold beside bold', () => {
    assert.equal(insertMissingSessionFields('Last session: x\nResume file: y', FIELDS(false, true, false)),
      'Last session: x\nStopped at: V-SA\nResume file: y');
    assert.equal(insertMissingSessionFields('**Stopped at:** x', FIELDS(true, false, false)),
      '**Last session:** V-LS\n**Stopped at:** x');
  });

  test('with no sibling outside a fence, the field goes at the top in bold', () => {
    assert.equal(insertMissingSessionFields('prose\n```\nStopped at: example\n```', FIELDS(true, false, false)),
      '**Last session:** V-LS\nprose\n```\nStopped at: example\n```');
  });

  test('a CRLF body gets CRLF inserted lines, including after an unterminated last line', () => {
    assert.equal(insertMissingSessionFields('Last session: a\r\nResume file: b\r\n', FIELDS(false, true, false)),
      'Last session: a\r\nStopped at: V-SA\r\nResume file: b\r\n');
    assert.equal(insertMissingSessionFields('Last session: a\r\nnote', FIELDS(false, true, false)),
      'Last session: a\r\nnote\r\nStopped at: V-SA');
  });

  // Property: every pre-existing line survives, in order; exactly the needed
  // fields are added; no added line lands inside a fenced block; each added
  // line sits where the template order puts it (below the nearest earlier
  // sibling present, else above the nearest later one, else at the top) —
  // so "always insert at the top" fails it; and a CRLF body stays CRLF.
  test('property: keeps every line in order, adds exactly the needed fields, in template position, never inside a fence', () => {
    const LINE = fc.constantFrom('', 'prose text', 'Last session: a', '**Stopped at:** b', 'Stopped at**: c',
      'Resume file: d', '```', '~~~', '````md', '  ```', '  - bullet', '    code', '**Other:** z', '## Heading');
    const ORDER = ['Last session', 'Stopped at', 'Resume file'];
    const labelOf = (l) => ORDER.findIndex((f) => new RegExp(`^[ \\t]*(?:\\*\\*)?${f}(?::\\*\\*|\\*\\*:|:)(?:\\s|$)`, 'i').test(l));
    const fencedSet = (lines) => {
      const set = new Set();
      for (const b of scanFencedBlocks(lines)) {
        const end = b.closeLineIdx === -1 ? lines.length - 1 : b.closeLineIdx;
        for (let i = b.openLineIdx; i <= end; i++) set.add(i);
      }
      return set;
    };
    fc.assert(fc.property(
      fc.array(LINE, { maxLength: 14 }), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(),
      (input, ls, sa, rf, crlf) => {
        // A body with no line break has no style to keep: it reads as LF.
        const body = input.join(crlf ? '\r\n' : '\n');
        const eol = body.includes('\r\n') ? '\r\n' : '\n';
        const out = insertMissingSessionFields(body, FIELDS(ls, sa, rf));
        if (eol === '\r\n') assert.ok(!/(^|[^\r])\n/.test(out), `bare LF in CRLF output: ${JSON.stringify(out)}`);
        const lines = out.split(eol);
        const isAdded = (l) => /V-(LS|SA|RF)$/.test(l);
        assert.deepStrictEqual(lines.filter((l) => !isAdded(l)), body.split(eol));
        const added = lines.map((l, i) => [l, i]).filter(([l]) => isAdded(l));
        assert.equal(added.length, [ls, sa, rf].filter(Boolean).length);
        const fenced = fencedSet(lines);
        for (const [, i] of added) assert.ok(!fenced.has(i), `added line ${i} is inside a fence:\n${out}`);
        // Placement. Fields are inserted in template order, so when field k
        // goes in, an earlier sibling may be an input line or a field added
        // just before it; a later sibling can only be an input line.
        const inLines = body.split(eol);
        const inFenced = fencedSet(inLines);
        const kept = lines.map((l, i) => [l, i]).filter(([l]) => !isAdded(l)).map(([, i]) => i); // input index → output index
        const inputAt = (k) => {
          const at = inLines.findIndex((l, i) => !inFenced.has(i) && labelOf(l) === k);
          return at === -1 ? -1 : kept[at];
        };
        const outputAt = (k) => lines.findIndex((l, i) => !fenced.has(i) && labelOf(l) === k);
        for (const [l, i] of added) {
          const k = ['V-LS', 'V-SA', 'V-RF'].findIndex((v) => l.endsWith(v));
          const earlier = [...Array(k).keys()].reverse().map(outputAt).find((x) => x !== -1 && x !== i);
          const later = [...Array(3).keys()].slice(k + 1).map(inputAt).find((x) => x !== -1);
          if (earlier !== undefined) assert.ok(i > earlier, `${l} must follow its earlier sibling:\n${out}`);
          else if (later !== undefined) assert.ok(i < later, `${l} must precede its later sibling:\n${out}`);
          else assert.ok(lines.slice(0, i).every(isAdded), `${l} must be at the top:\n${out}`);
        }
      },
    ));
  });
});

// #4998 review (Minor 1): in-process rows for the paths the CLI rows in
// tests/state.test.cjs reach only out of process — the in-line line break of
// editedLineContinuation and the whole-document frontmatter branch of the fence
// helpers — so their behavior is pinned where a mutation run can see it.
describe('#4998 in-process: in-line breaks and the whole-document fence scope', () => {
  const edit = (before, from, to) => before.replace(from, to);

  test('editedLineContinuation: text after an in-line CR / U+2028 / U+2029 is the continuation, joined with spaces', () => {
    const before = 'Last session: one\u2028two\u2029 three \rfour\nStopped at: x\n';
    assert.equal(editedLineContinuation(before, edit(before, 'one', 'ONE')), 'two three four');
  });

  test('editedLineContinuation: an in-line break on the LAST line (no terminator) still yields its tail', () => {
    const before = 'Stopped at: x\nLast session: one\u2028tail';
    assert.equal(editedLineContinuation(before, edit(before, 'one', 'ONE')), 'tail');
  });

  test('editedLineContinuation: an unchanged write has no continuation even when the last line wraps in-line', () => {
    // Nothing changed, so nothing the write touched can be wrapped.
    const doc = 'Last session: one\u2028tail';
    assert.equal(editedLineContinuation(doc, doc), null);
  });

  test('editedLineContinuation: an edited last line with no break has no continuation', () => {
    assert.equal(editedLineContinuation('Stopped at: x', 'Stopped at: y'), null);
  });

  test('editedLineContinuation: an indented table row without a closing pipe is still a table row', () => {
    // A table cell cannot wrap, so the line below is never its continuation.
    const before = '  | Resume file | None\nnot a continuation\n';
    assert.equal(editedLineContinuation(before, edit(before, 'None', 'x.md')), null);
  });

  // Frontmatter whose block scalar holds a ``` line, then a real fence in the body.
  const doc = [
    '---',            // 0
    'a: 1',           // 1
    'b: |',           // 2
    '  ```',          // 3  YAML data, not a fence
    '  x',            // 4
    '---',            // 5
    '# Title',        // 6
    'Status: live',   // 7
    '```',            // 8
    'Status: fenced', // 9
    '```',            // 10
    'tail',           // 11
  ];
  const blank = (line) => line.replace(/[^\r]/g, ' ');

  test('document scope: frontmatter content is blanked (delimiters kept) and its ``` never opens a fence', () => {
    const expected = doc.map((line, i) => ((i >= 1 && i <= 4) || (i >= 8 && i <= 10) ? blank(line) : line));
    assert.equal(maskFencedLines(doc.join('\n'), { document: true }), expected.join('\n'));
    assert.deepEqual(
      markdownFencedBlocks(doc, { document: true }).map((b) => [b.openLineIdx, b.closeLineIdx]),
      [[8, 10]],
      'only the body fence is a fence; line indices are those of the whole document',
    );
  });

  test('section scope: a leading --- is a rule, so the same ``` line DOES open a fence', () => {
    // The scope switch is what keeps a session body that opens with rules from being read as YAML.
    const masked = maskFencedLines(doc.join('\n')).split('\n');
    assert.equal(masked[1], 'a: 1', 'outside document scope nothing is frontmatter');
    assert.equal(masked[7], blank('Status: live'), 'the fence opened at line 3 runs to line 8');
    assert.equal(masked[9], 'Status: fenced', 'and line 9 is outside every fence');
    assert.deepEqual(markdownFencedBlocks(doc).map((b) => b.openLineIdx), [3, 10]);
  });

  test('document scope: an UNCLOSED frontmatter block is Markdown, so its ``` lines are a real fence', () => {
    const open = ['---', '```', 'Status: example', '```', 'Status: live'];
    const masked = maskFencedLines(open.join('\n'), { document: true }).split('\n');
    assert.deepEqual(masked, ['---', blank('```'), blank('Status: example'), blank('```'), 'Status: live']);
  });

  test('document scope on CRLF: the same lines are masked and every CR is kept', () => {
    const crlf = doc.join('\r\n');
    const expected = doc.map((line, i) => ((i >= 1 && i <= 4) || (i >= 8 && i <= 10) ? blank(line) : line));
    assert.equal(maskFencedLines(crlf, { document: true }), expected.join('\r\n'));
  });
});

// #4945's fieldContinuationEnd (shared with this PR's record-session path) is
// otherwise reached only through out-of-process begin-phase rows. Its contract:
// removing content.slice(valueEnd, end) drops every wrapped line and the
// terminator in front of each, and keeps the terminator after the last one.
describe('#4998 in-process: fieldContinuationEnd removes exactly the wrapped lines', () => {
  const dropTail = (content) => {
    const valueEnd = content.indexOf('A: x') + 'A: x'.length;
    return content.slice(0, valueEnd) + content.slice(fieldContinuationEnd(content, valueEnd));
  };

  test('two wrapped lines go, the blank line and what follows stay', () => {
    assert.equal(dropTail('A: x\nwrap one\nwrap two\n\nnext'), 'A: x\n\nnext');
  });

  test('a value at end of file, or followed by a sibling field, heading or setext title, has no tail', () => {
    for (const content of ['A: x', 'A: x\nB: y', 'A: x\n# Heading', 'A: x\nTitle\n=====']) {
      assert.equal(fieldContinuationEnd(content, 4), 4, JSON.stringify(content));
    }
  });

  test('CRLF: the wrapped line and its CR go, the CRLF after it stays', () => {
    assert.equal(dropTail('A: x\r\nwrap one\r\n\r\nB'), 'A: x\r\n\r\nB');
  });

  test('a wrapped tail running to end of file is removed whole', () => {
    assert.equal(dropTail('A: x\nwrap one\nwrap two'), 'A: x');
  });
});

// #7010: extractFrontmatter parses under js-yaml FAILSAFE_SCHEMA, so YAML
// `current_phase: null` / `~` (and Core Schema `Null`/`NULL`) arrive as strings.
// stateFieldValue must treat those spellings as an absent phase on `current_phase`
// (falling back to body just like an empty/absent key) without altering other fields.
describe('#7010: stateFieldValue treats YAML null spellings on current_phase as absent', () => {
  for (const spelling of ['null', '~', 'Null', 'NULL']) {
    test(`frontmatter current_phase: ${spelling} with no body phase yields null`, () => {
      const raw = `---\ncurrent_phase: ${spelling}\n---\n# Project State\n`;
      const fm = extractFrontmatter(raw);
      const body = stripFrontmatter(raw);
      assert.deepEqual(stateFieldValue(fm, body, 'current_phase', 'Current Phase'), {
        value: null,
        scope: SCOPE.COMPLETE,
      });
      assert.deepEqual(stateFieldValue(fm, body, 'current_phase', null), {
        value: null,
        scope: SCOPE.COMPLETE,
      });
    });

    test(`frontmatter current_phase: ${spelling} falls back to body Current Phase`, () => {
      const raw = `---\ncurrent_phase: ${spelling}\n---\n# Project State\n\n**Current Phase:** 3\n`;
      const fm = extractFrontmatter(raw);
      const body = stripFrontmatter(raw);
      assert.equal(stateFieldValue(fm, body, 'current_phase', 'Current Phase').value, '3');
    });
  }

  test('whitespace-padded, commented, and quoted YAML null spellings on current_phase fall back and preserve caller scope', () => {
    const commented = '---\ncurrent_phase: null # cleared\n---\n# Project State\n\n**Current Phase:** 4\n';
    assert.equal(
      stateFieldValue(extractFrontmatter(commented), stripFrontmatter(commented), 'current_phase', 'Current Phase').value,
      '4',
    );
    assert.equal(stateFieldValue({ current_phase: ' null ' }, '**Current Phase:** 5', 'current_phase', 'Current Phase').value, '5');
    assert.equal(stateFieldValue({ current_phase: ' ~ ' }, '', 'current_phase', 'Current Phase').value, null);
    // Under FAILSAFE_SCHEMA, quoted `"null"`/`'~'` decodes identically to bare null/~.
    for (const quotedNull of ['current_phase: "null"', "current_phase: '~'"]) {
      const raw = `---\n${quotedNull}\n---\n# Project State\n\n**Current Phase:** 6\n`;
      assert.equal(stateFieldValue(extractFrontmatter(raw), stripFrontmatter(raw), 'current_phase', 'Current Phase').value, '6', quotedNull);
    }
    assert.deepEqual(
      stateFieldValue({ current_phase: 'null' }, '', 'current_phase', 'Current Phase', { scope: SCOPE.UNSCOPED }),
      { value: null, scope: SCOPE.UNSCOPED },
    );
  });

  test('empty, absent, JS null, and quoted-comment current_phase values (control)', () => {
    assert.equal(stateFieldValue({ current_phase: null }, '**Current Phase:** 5', 'current_phase', 'Current Phase').value, '5');
    assert.equal(stateFieldValue({}, '**Current Phase:** 5', 'current_phase', 'Current Phase').value, '5');
    assert.equal(stateFieldValue({}, '', 'current_phase', 'Current Phase').value, null);
    // Bare empty YAML value (`current_phase:`) normalizes to `{}`; empty/whitespace strings also fall back.
    for (const yamlLine of ['current_phase:', 'current_phase: ""', 'current_phase: "   "']) {
      const noBody = `---\n${yamlLine}\n---\n# Project State\n`;
      assert.equal(stateFieldValue(extractFrontmatter(noBody), stripFrontmatter(noBody), 'current_phase', 'Current Phase').value, null, yamlLine);
      const withBody = `---\n${yamlLine}\n---\n# Project State\n\n**Current Phase:** 6\n`;
      assert.equal(stateFieldValue(extractFrontmatter(withBody), stripFrontmatter(withBody), 'current_phase', 'Current Phase').value, '6', yamlLine);
    }
    // Quoted comment text is not a bare YAML null scalar and stays literal.
    const quotedLiteral = '---\ncurrent_phase: "null # cleared"\n---\n# Project State\n\n**Current Phase:** 6\n';
    assert.equal(
      stateFieldValue(extractFrontmatter(quotedLiteral), stripFrontmatter(quotedLiteral), 'current_phase', 'Current Phase').value,
      'null # cleared',
    );
  });

  test('real current_phase values (3, 03, 3.1, numeric 0) and non-null tokens are preserved (control)', () => {
    for (const phase of ['3', '03', '3.1', '3A', '2-01']) {
      const raw = `---\ncurrent_phase: ${phase}\n---\n# Project State\n\n**Current Phase:** 9\n`;
      const fm = extractFrontmatter(raw);
      const body = stripFrontmatter(raw);
      assert.equal(stateFieldValue(fm, body, 'current_phase', 'Current Phase').value, phase);
    }
    assert.equal(stateFieldValue({ current_phase: ' 03 ' }, '**Current Phase:** 9', 'current_phase', 'Current Phase').value, '03');
    assert.equal(stateFieldValue({ current_phase: 0 }, '**Current Phase:** 9', 'current_phase', 'Current Phase').value, '0');
    assert.equal(stateFieldValue({ current_phase: false }, '**Current Phase:** 9', 'current_phase', 'Current Phase').value, 'false');
    // Partial/substring and non-Core-Schema spellings must not match the anchored YAML null pattern.
    for (const literal of ['nullx', 'xnull', '~1', '1~', 'nUlL']) {
      assert.equal(stateFieldValue({ current_phase: literal }, '**Current Phase:** 9', 'current_phase', 'Current Phase').value, literal);
    }
  });

  test('other STATE.md fields keep literal null and ~ frontmatter text unchanged (control)', () => {
    for (const [fmKey, bodyField] of [
      ['status', 'Status'],
      ['current_phase_name', 'Current Phase Name'],
      ['stopped_at', 'Stopped At'],
      ['paused_at', 'Paused At'],
      ['last_activity_desc', 'Last Activity Description'],
    ]) {
      for (const literal of ['null', '~', 'Null', 'NULL']) {
        assert.equal(
          stateFieldValue({ [fmKey]: literal }, `**${bodyField}:** fallback`, fmKey, bodyField).value,
          literal,
          `${fmKey}=${literal} must not be altered`,
        );
      }
    }
    assert.equal(stateFieldValue({ null: 'wrong', current_phase: '3' }, '**Current Phase:** 7', null, 'Current Phase').value, '7');
  });
});

// #7130: a phase that is only planned was recorded as `status: executing` before any of its plans had started.
describe('#7130 a planned phase is not reported as executing', () => {
  const { test, beforeEach, afterEach } = require('node:test');
  const fs = require('node:fs');
  const path = require('node:path');
  const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
  const { STATUS_EXACT_TOKENS, STATUS_ANCHORED_PATTERNS, normalizeStateStatus } = require('../gsd-core/bin/lib/state-document.cjs');
  const { STATUS_LIFECYCLE_ENUM } = require('../gsd-core/bin/lib/state-md-schema.cjs');
  const { classify } = require('../gsd-core/bin/lib/smart-entry.cjs');
  const { parseStateMd, formatGsdState, formatGsdStateCompact } = require('../hooks/gsd-statusline.js');

  const ROADMAP = '# Roadmap\n\n## v1 Demo\n\n### Phase 1: Alpha\n**Goal:** a\n**Plans:** 1 plan\n\n### Phase 2: Beta\n**Goal:** b\n**Plans:** 3 plans\n';
  const stateDoc = (status, bodyStatus) => `---\nmilestone: v1\nstatus: ${status}\n---\n\n# Project State\n\n## Current Position\n\nPhase: 2 (Beta) — PLANNING\nPlan: Not started\nStatus: ${bodyStatus}\nLast activity: 2026-12-01\n`;

  let dir;
  const planning = (...parts) => path.join(dir, '.planning', ...parts);
  const write = (rel, text) => fs.writeFileSync(planning(rel), text);
  const state = () => fs.readFileSync(planning('STATE.md'), 'utf8');
  const field = (key) => new RegExp(`^\\s*${key}:\\s*(.*)$`, 'm').exec(state().split('\n---')[0])?.[1];
  const run = (...args) => {
    const r = runGsdTools(['query', ...args], dir);
    assert.ok(r.success, r.error);
    return r.output;
  };
  const beginPhase = (n, name, plans) => run('state.begin-phase', '--phase', n, '--name', name, '--plans', plans);
  const planBeta = () => run('state.planned-phase', '--phase', '2', '--name', 'Beta', '--plans', '3');

  beforeEach(() => {
    dir = createTempProject();
    for (const phase of ['01-alpha', '02-beta']) fs.mkdirSync(planning('phases', phase), { recursive: true });
    write('ROADMAP.md', ROADMAP);
    write('STATE.md', stateDoc('planning', 'Ready to plan'));
    for (const i of [1, 2, 3]) write(`phases/02-beta/02-0${i}-PLAN.md`, `---\nphase: 02-beta\nplan: 0${i}\nwave: 1\n---\n`);
  });

  afterEach(() => cleanup(dir));

  test('state planned-phase records planned, with no plan completed', () => {
    planBeta();
    assert.strictEqual(field('status'), 'planned');
    assert.strictEqual(field('completed_plans'), '0');
  });

  test('begin-phase after planned-phase reads executing', () => {
    planBeta();
    beginPhase('2', 'Beta', '3');
    assert.strictEqual(field('status'), 'executing');
  });

  test('a phase that is actually executing still normalizes to executing', () => {
    for (const status of ['EXECUTING', 'In progress']) {
      assert.strictEqual(normalizeStateStatus(status, null), 'executing', status);
    }
  });

  test('the token table and the declared enum name the same set', () => {
    const produced = new Set([...Object.values(STATUS_EXACT_TOKENS), ...STATUS_ANCHORED_PATTERNS.map(([, token]) => token)]);
    assert.deepStrictEqual([...produced].sort(), [...STATUS_LIFECYCLE_ENUM].sort());
  });

  test('state json and the status line say planned after planned-phase', () => {
    planBeta();
    assert.strictEqual(JSON.parse(run('state.json')).status, 'planned');
    const content = state();
    const bodyOnly = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    for (const parsed of [parseStateMd(content), parseStateMd(bodyOnly)]) {
      assert.strictEqual(parsed.status, 'planned');
      for (const text of [formatGsdState(parsed), formatGsdStateCompact(parsed)]) {
        assert.match(text, /\bplanned\b/);
      }
    }
  });

  test('another executing phase stays executing when a phase is planned (#6509)', () => {
    beginPhase('1', 'Alpha', '1');
    planBeta();
    assert.strictEqual(field('status'), 'executing');
    assert.match(state(), /^Also planned:/m);
  });

  test('a STATE.md written with the old token keeps it through an unrelated write and is corrected by sync', () => {
    write('STATE.md', stateDoc('executing', 'Ready to execute'));
    run('state.update', 'Last Activity', '2026-12-02');
    assert.strictEqual(field('status'), 'executing');
    run('state.sync');
    assert.strictEqual(field('status'), 'planned');
  });

  test('phase complete into an already planned phase does not say executing', () => {
    planBeta();
    write('phases/01-alpha/01-01-PLAN.md', '---\nphase: 01-alpha\nplan: 01\nwave: 1\n---\n');
    write('phases/01-alpha/01-01-SUMMARY.md', '# Summary\n');
    write('phases/01-alpha/01-VERIFICATION.md', '---\nstatus: passed\n---\n');
    run('phase.complete', '1');
    assert.strictEqual(field('status'), 'planned');
  });

  test('smart-entry routes planned to execution and planning to planning', () => {
    const signals = (status) => ({
      status, has_planning: true, has_roadmap: true, paused: false, blockers: [], verify_failed: false,
      total_phases: 2, roadmap_total_phases: 2, roadmap_completed_phases: 0, milestone_phases: [], current_phase: '2',
    });
    assert.strictEqual(classify(signals('planned')), 'executing');
    assert.strictEqual(classify(signals('planning')), 'planning');
  });

  test('state validate still reports a planned phase whose plans all have summaries', () => {
    planBeta();
    for (const i of [1, 2, 3]) write(`phases/02-beta/02-0${i}-SUMMARY.md`, '# Summary\n');
    const codes = JSON.parse(run('state.validate')).warnings.map((w) => w.code);
    assert.ok(codes.includes('S007'), codes.join(','));
    write('phases/02-beta/02-VERIFICATION.md', '---\nstatus: passed\n---\n');
    const verified = JSON.parse(run('state.validate')).warnings.map((w) => w.code);
    assert.ok(verified.includes('S006'), verified.join(','));
  });

  const summary = (plan) => write(`phases/02-beta/${plan}-SUMMARY.md`, '# Summary\n');

  test('advance-plan after plan 1 of 3 stays executing, also after state sync', () => {
    beginPhase('2', 'Beta', '3');
    // #7460 promise 1: the advance needs plan 1 finished on disk.
    summary('02-01');
    run('state.advance-plan');
    assert.strictEqual(field('status'), 'executing');
    run('state.sync');
    assert.strictEqual(field('status'), 'executing');
  });

  test('phase complete into a phase with a finished plan says executing', () => {
    beginPhase('1', 'Alpha', '1');
    write('phases/01-alpha/01-01-PLAN.md', '---\nphase: 01-alpha\nplan: 01\nwave: 1\n---\n');
    write('phases/01-alpha/01-01-SUMMARY.md', '# Summary\n');
    write('phases/01-alpha/01-VERIFICATION.md', '---\nstatus: passed\n---\n');
    summary('02-01');
    run('phase.complete', '1');
    assert.strictEqual(field('status'), 'executing');
  });

  test('re-planning a phase whose work has begun keeps it executing', () => {
    const replanned = {
      'begun, no plan done': () => beginPhase('2', 'Beta', '3'),
      'one plan done': () => {
        beginPhase('2', 'Beta', '3');
        summary('02-01');
        run('state.advance-plan');
      },
      'all plans done': () => {
        beginPhase('2', 'Beta', '3');
        for (const i of [1, 2, 3]) {
          summary(`02-0${i}`);
          run('state.advance-plan');
        }
        assert.strictEqual(field('status'), 'verifying');
      },
      'written by the old advance-plan': () =>
        write('STATE.md', stateDoc('planning', 'Ready to execute').replace('PLANNING', 'EXECUTING').replace('Not started', '2 of 3')),
    };
    for (const [name, arrange] of Object.entries(replanned)) {
      write('STATE.md', stateDoc('planning', 'Ready to plan'));
      arrange();
      planBeta();
      assert.strictEqual(field('status'), 'executing', name);
    }
  });

  test('the phase named by `Executing Phase X` alone decides whether work has begun', () => {
    const rows = {
      // #7461: with the marker, 3-01 is executing and keeps the position (#6509); the test below holds that.
      'another sub-phase (3-01, planning 3-02)': [() => {
        beginPhase('3-01', 'Gamma', '3');
        write('STATE.md', state().replace(' — EXECUTING', ''));
      }, '3-02'],
      'another phase than the Phase line names': [
        () => write('STATE.md', stateDoc('planning', 'Executing Phase 1').replace(' — PLANNING', '')),
        '2',
      ],
    };
    for (const [name, [arrange, phase]] of Object.entries(rows)) {
      write('STATE.md', stateDoc('planning', 'Ready to plan'));
      arrange();
      run('state.planned-phase', '--phase', phase, '--name', 'Beta', '--plans', '3');
      assert.match(state(), /^Status: Ready to execute$/m, name);
      assert.strictEqual(field('status'), 'planned', name);
    }
  });

  test('#7461: planning 3-02 while 3-01 is executing records it beside 3-01', () => {
    beginPhase('3-01', 'Gamma', '3');
    const position = () => state().match(/^(?:Phase|Status):.*$/gm);
    const before = position();
    const result = JSON.parse(run('state.planned-phase', '--phase', '3-02', '--name', 'Beta', '--plans', '3'));
    assert.strictEqual(result.current_phase_kept, '3-01');
    assert.match(state(), /^Also planned: Phase 3-02 \(Beta\) — 3 plans$/m);
    assert.deepStrictEqual(position(), before);
  });

  test('the status line reads a body-only `In progress` as executing', () => {
    assert.strictEqual(parseStateMd('# Project State\n\nStatus: In progress\n').status, 'executing');
  });

  test('advance-plan after planning beside an executing phase stays executing (#6509)', () => {
    beginPhase('1', 'Alpha', '3');
    planBeta();
    run('state.advance-plan');
    assert.strictEqual(field('status'), 'executing');
  });

  test('smart-entry words a planned phase as planned, with the same recommended command', () => {
    planBeta();
    const entry = JSON.parse(run('smart-entry', '--json'));
    assert.match(entry.summary, / · planned$/);
    assert.strictEqual(entry.actions.find((a) => a.id === 'execute-phase').label, 'Execute phase 2');
    assert.match(entry.actions.find((a) => a.recommended).command, /progress --next$/);
    write('STATE.md', `${state().replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')}\nTotal Phases: 2\n`);
    assert.match(JSON.parse(run('smart-entry', '--json')).summary, / · planned$/, 'body-only `Ready to execute`');
  });
});

// ═════════════════════════════════════════════════════════════════════════
// #7455 — the milestone percentage (ADR-4629 §8.5): every phase counts
// equally, an open phase earns credit per finished plan.
// ═════════════════════════════════════════════════════════════════════════

const evidence = (completed, openFractions = [], reopened = 0) => ({ completed, openFractions, reopened });

describe('computeProgressPercent — table', () => {
  // [name, completedPlans, totalPlans, completedPhases, totalPhases, openPhases, expected]
  const ROWS = [
    ['no data', null, null, null, null, undefined, null],
    ['all zero', 0, 0, 0, 0, undefined, null],
    ['zero plan total, no phases', 0, 0, null, null, undefined, null],
    ['zero phase total, no plans', null, null, 0, 0, undefined, null],
    ['plan total without a count', null, 5, null, null, undefined, null],
    ['plan count without a total', 1, null, null, null, undefined, null],
    ['phase total without a count', null, null, null, 4, undefined, null],
    ['phase count without a total', null, null, 1, null, undefined, null],
    ['evidence without any data', null, null, null, null, evidence(0), null],
    ['plans only', 1, 2, null, null, undefined, 50],
    ['plans only, rounded', 2, 3, null, null, undefined, 67],
    ['plans only, none done', 0, 4, null, null, undefined, 0],
    ['plans only, over-counted', 7, 5, null, null, undefined, 100],
    ['plans only beside a zero phase total', 1, 2, 0, 0, undefined, 50],
    ['plans only beside evidence', 1, 2, null, null, evidence(0), 50],
    ['stored count alone', null, null, 1, 4, undefined, 25],
    ['stored count beats the plan ratio', 1, 1, 1, 4, undefined, 25],
    ['pinned control', 11, 11, 1, 3, undefined, 33],
    ['no plan files, stored count', 0, 0, 2, 3, undefined, 67],
    ['no plan files, no evidence', 0, 0, 2, 3, evidence(0), 67],
    ['200 of 200 less one stays at 99', 200, 200, 199, 200, undefined, 99],
    ['every phase', 200, 200, 200, 200, undefined, 100],
    ['more phases than declared', 1, 1, 3, 2, undefined, 100],
    ['open fractions add to the finished phases', 17, 30, 2, 3, evidence(1, [0.2, 0.5]), 57],
    ['the stored count adds nothing beside evidence', 17, 30, 3, 3, evidence(1, [0.2, 0.5]), 57],
    ['an open fraction alone', 1, 2, 1, 2, evidence(0, [0.5]), 25],
    ['open phases without a plan done', 0, 0, 2, 2, evidence(0, [0, 0]), 0],
    ['an open folder keeps 99 whatever is stored', 2, 2, 3, 3, evidence(2, [1]), 99],
    ['evidence above a low stored count', 1, 1, 1, 3, evidence(2), 67],
    ['evidence below a full stored count', 1, 1, 3, 3, evidence(1), 33],
    ['every phase finished, stored count behind', 1, 1, 2, 3, evidence(3), 99],
    ['every phase finished and counted', 1, 1, 3, 3, evidence(3), 100],
    ['more finished than declared', 1, 1, 2, 2, evidence(5), 100],
    ['a reopened phase keeps its credit', 1, 2, 3, 3, evidence(0, [], 1), 33],
    ['reopened and complete add up', 1, 2, 3, 3, evidence(1, [], 1), 67],
    ['reopened only, stored count behind', 1, 2, 0, 1, evidence(0, [], 1), 99],
    ['reopened left out', 1, 2, 0, 2, { completed: 1, openFractions: [] }, 50],
    ['a fraction above 1 counts 1', 3, 1, 0, 2, evidence(0, [3]), 50],
    ['a fraction below 0 counts 0', 1, 2, 0, 2, evidence(0, [-1, 0.5]), 25],
  ];
  for (const [name, completedPlans, totalPlans, completedPhases, totalPhases, openPhases, expected] of ROWS) {
    test(name, () => {
      assert.strictEqual(computeProgressPercent(
        completedPlans, totalPlans, completedPhases, totalPhases, SCOPE.COMPLETE, openPhases), expected);
    });
  }

  for (const scope of [SCOPE.TRUNCATED, SCOPE.UNSCOPED, SCOPE.UNREADABLE]) {
    test(`a ${scope} scope withholds the percent`, () => {
      assert.strictEqual(computeProgressPercent(1, 1, 1, 1, scope), null);
      assert.strictEqual(computeProgressPercent(1, 2, 0, 1, scope, evidence(0, [0.5])), null);
    });
  }
});

describe('collectOpenPhases — table', () => {
  const folder = (key, complete = false, fraction = 0, reopened) => (
    { key, complete, fraction, ...(reopened === undefined ? {} : { reopened }) });
  const found = (completed, openFractions, reopened, phaseFolders) => ({ completed, openFractions, reopened, phaseFolders });
  // [name, folders, roadmapCompleteKeys, declaredKeys, expected]
  const ROWS = [
    ['nothing', [], [], null, found(0, [], 0, 0)],
    ['open folders', [folder('4'), folder('5', false, 0.5)], [], null, found(0, [0, 0.5], 0, 2)],
    ['a complete folder', [folder('4', true, 1)], [], null, found(1, [], 0, 1)],
    ['a complete folder with its mark counts once', [folder('4', true, 1)], ['4'], null, found(1, [], 0, 1)],
    ['a mark for an open folder', [folder('4'), folder('5', false, 0.5)], ['1', '4'], null, found(1, [0.5], 0, 2)],
    ['marks without folder or declaration', [folder('4')], ['1', '2'], null, found(0, [0], 0, 1)],
    ['a mark for a declared phase without folder', [], ['1', '9'], new Set(['1', '2']), found(1, [], 0, 0)],
    ['a mark for a scanned folder beside a declaration', [folder('7')], ['7'], new Set(['1']), found(1, [], 0, 1)],
    ['a repeated mark counts once', [], ['1', '1'], new Set(['1']), found(1, [], 0, 0)],
    ['a reopened folder', [folder('4', false, 0.5, true)], [], null, found(0, [], 1, 1)],
    ['a reopened folder with its mark is complete', [folder('4', false, 0.5, true)], ['4'], null, found(1, [], 0, 1)],
    ['a complete folder is not also reopened', [folder('4', true, 1, true)], [], null, found(1, [], 0, 1)],
    ['two folders of one phase', [folder('4', true, 1), folder('4')], [], null, found(1, [], 0, 2)],
    ['folders without a plan give no fraction', [folder('4', false, null), folder('5', false, null)], [], null, found(0, [], 0, 2)],
    ['one folder without a plan beside an open plan', [folder('4', false, null), folder('5')], [], null, found(0, [0], 0, 2)],
    ['a passed report without a plan still completes', [folder('4', true, null)], [], null, found(1, [], 0, 1)],
  ];
  for (const [name, folders, marks, declared, expected] of ROWS) {
    test(name, () => {
      assert.deepStrictEqual(collectOpenPhases(folders, marks, declared), expected);
    });
  }

  test('without named phases the declaration defaults to none', () => {
    assert.deepStrictEqual(collectOpenPhases([folder('4')], ['1']), found(0, [0], 0, 1));
  });
});

const PHASE_ARB = fc.record({
  plans: fc.integer({ min: 0, max: 8 }),
  summaries: fc.integer({ min: 0, max: 10 }),
  complete: fc.boolean(),
});
const PHASES_ARB = fc.array(PHASE_ARB, { minLength: 1, maxLength: 6 });

/** The percent for these phases, with the evidence the disk scan reports for them. */
function composeFrom(phases, completed = phases.filter((p) => p.complete).length) {
  const totalPlans = phases.reduce((n, p) => n + p.plans, 0);
  const completedPlans = phases.reduce((n, p) => n + Math.min(p.plans, p.summaries), 0);
  const openFractions = phases.filter((p) => !p.complete).map((p) => (p.plans > 0 ? p.summaries / p.plans : 0));
  return computeProgressPercent(completedPlans, totalPlans, completed, phases.length, SCOPE.COMPLETE,
    { completed: phases.filter((p) => p.complete).length, openFractions });
}

/** Every way a declared phase can show up to the scan and to the ROADMAP. */
const MIXED_ARB = fc.array(fc.record({
  kind: fc.constantFrom('disk', 'diskAndRoadmap', 'open', 'roadmapOpenFolder', 'roadmapNoFolder', 'notStarted'),
  fraction: fc.integer({ min: 0, max: 13 }).map((n) => n / 13),
}), { minLength: 1, maxLength: 8 });

/** The evidence a scan and a ROADMAP give for these phases. */
function evidenceOf(phases) {
  const declared = new Set(phases.map((_, i) => `${i + 1}`));
  const disk = phases.flatMap((p, i) => (['roadmapNoFolder', 'notStarted'].includes(p.kind) ? [] : [{
    key: `${i + 1}`, complete: p.kind.startsWith('disk'), fraction: p.fraction,
  }]));
  const roadmap = phases.flatMap((p, i) => (
    ['diskAndRoadmap', 'roadmapOpenFolder', 'roadmapNoFolder'].includes(p.kind) ? [`${i + 1}`] : []));
  return collectOpenPhases(disk, roadmap, declared);
}

function percentOf(phases) {
  const found = evidenceOf(phases);
  return computeProgressPercent(1, 2, found.completed, phases.length, SCOPE.COMPLETE, found);
}

describe('computeProgressPercent and collectOpenPhases — properties (ADR-4629 §8.5)', () => {
  test('composition invariants', () => {
    fc.assert(fc.property(PHASES_ARB, fc.nat(), fc.integer({ min: 0, max: 20 }), (phases, pick, otherPlans) => {
      const percent = composeFrom(phases);
      assert.ok(percent >= 0 && percent <= 100);
      assert.strictEqual(percent === 100, phases.every((p) => p.complete));
      const i = pick % phases.length;
      const moreWork = phases.map((p, j) => (j === i ? { ...p, summaries: p.summaries + 1 } : p));
      assert.ok(composeFrom(moreWork) >= percent, 'finishing a plan never lowers the percent');
      const moreDone = phases.map((p, j) => (j === i ? { ...p, complete: true } : p));
      assert.ok(composeFrom(moreDone) >= percent, 'completing a phase never lowers the percent');
      const otherCounts = phases.map((p) => (p.complete ? { ...p, plans: otherPlans } : p));
      assert.strictEqual(composeFrom(otherCounts), percent, 'a complete phase keeps its credit whatever its plan count');
    }));
  });

  test('0..100 for any counts, and 99 at most while a phase is uncounted or open', () => {
    const count = fc.integer({ min: 0, max: 40 });
    const fraction = fc.integer({ min: -13, max: 26 }).map((n) => n / 13);
    fc.assert(fc.property(count, count, count, fc.integer({ min: 1, max: 40 }), count,
      fc.array(fraction, { maxLength: 5 }), count, (cp, tp, done, total, completed, openFractions, reopened) => {
        const percent = computeProgressPercent(cp, tp, done, total, SCOPE.COMPLETE, { completed, openFractions, reopened });
        assert.ok(Number.isInteger(percent) && percent >= 0 && percent <= 100, `${percent}`);
        if (done < total || openFractions.length > 0) assert.ok(percent <= 99, `${percent}`);
      }));
  });

  test('a phase is complete when the disk or the ROADMAP says so', () => {
    fc.assert(fc.property(MIXED_ARB, (phases) => {
      const open = phases.filter((p) => p.kind === 'open');
      const done = phases.filter((p) => !['open', 'notStarted'].includes(p.kind)).length;
      const credit = open.reduce((n, p) => n + p.fraction, 0);
      const whole = Math.round((100 * (done + credit)) / phases.length);
      assert.strictEqual(evidenceOf(phases).completed, done);
      assert.strictEqual(percentOf(phases), done < phases.length ? Math.min(99, whole) : 100);
    }));
  });

  test('finishing or ticking a phase never lowers the percent', () => {
    fc.assert(fc.property(MIXED_ARB, (phases) => {
      const before = percentOf(phases);
      phases.forEach((phase, i) => {
        const kind = { open: 'disk', disk: 'diskAndRoadmap' }[phase.kind];
        if (kind) assert.ok(percentOf(phases.with(i, { ...phase, kind })) >= before);
      });
    }));
  });

  test('rows of phases the milestone does not declare never change the count or the percent', () => {
    fc.assert(fc.property(MIXED_ARB, fc.array(fc.integer({ min: 100, max: 120 }), { maxLength: 5 }), (phases, foreign) => {
      const declared = new Set(phases.map((_, i) => `${i + 1}`));
      const disk = phases.flatMap((p, i) => (['roadmapNoFolder', 'notStarted'].includes(p.kind) ? [] : [{
        key: `${i + 1}`, complete: p.kind.startsWith('disk'), fraction: p.fraction,
      }]));
      const rows = phases.flatMap((p, i) => (p.kind === 'roadmapNoFolder' ? [`${i + 1}`] : []));
      const without = collectOpenPhases(disk, rows, declared);
      const withForeign = collectOpenPhases(disk, [...rows, ...foreign.map(String)], declared);
      assert.deepStrictEqual(withForeign, without);
    }));
  });

  test('finishing, verifying and marking never lower the percent, whatever counter is stored', () => {
    const PHASE = fc.record({
      plans: fc.integer({ min: 1, max: 6 }),
      summaries: fc.integer({ min: 0, max: 6 }),
      status: fc.constantFrom('verified', 'reopened', 'open', 'gaps'),
      marked: fc.boolean(),
    });
    const STEP = fc.record({ kind: fc.constantFrom('finish', 'addPlan', 'verify', 'gaps', 'mark'), pick: fc.nat() });
    fc.assert(fc.property(fc.array(PHASE, { minLength: 1, maxLength: 5 }), fc.array(STEP, { maxLength: 12 }), fc.nat(),
      (start, steps, seed) => {
        const phases = start.map((p) => ({ ...p, summaries: Math.min(p.plans, p.summaries) }));
        const declared = new Set(phases.map((_, i) => `${i + 1}`));
        let counter = seed % (phases.length + 1);
        // One ordinary write: the completed counter never falls.
        const write = () => {
          const found = collectOpenPhases(phases.map((p, i) => ({
            key: `${i + 1}`, complete: p.status === 'verified', reopened: p.status === 'reopened', fraction: p.summaries / p.plans,
          })), phases.flatMap((p, i) => (p.marked ? [`${i + 1}`] : [])), declared);
          counter = Math.max(counter, found.completed);
          const at = (stored) => computeProgressPercent(1, 2, stored, phases.length, SCOPE.COMPLETE, found);
          const percent = at(counter);
          assert.strictEqual(Math.min(99, percent), Math.min(99, at(phases.length)), 'an inflated counter adds nothing');
          if (counter < phases.length || found.openFractions.length > 0) assert.ok(percent < 100);
          return percent;
        };
        let percent = write();
        for (const step of steps) {
          const phase = phases[step.pick % phases.length];
          let rises = false;
          if (step.kind === 'finish' && phase.summaries < phase.plans) {
            phase.summaries++;
            if (phase.status === 'verified') phase.status = 'reopened';
            rises = true;
          } else if (step.kind === 'addPlan') {
            phase.plans++;
          } else if (step.kind === 'verify') {
            phase.status = 'verified';
            rises = true;
          } else if (step.kind === 'gaps') {
            phase.status = 'gaps';
          } else if (step.kind === 'mark') {
            phase.marked = true;
            rises = true;
          }
          const next = write();
          if (rises) assert.ok(next >= percent, `${step.kind}: ${next} < ${percent}`);
          percent = next;
        }
      }));
  });

  test('an open phase earns credit per finished plan', () => {
    const at = (summaries) => composeFrom([
      { plans: 13, summaries: 13, complete: true },
      { plans: 13, summaries: 13, complete: true },
      { plans: 13, summaries, complete: false },
    ]);
    assert.deepStrictEqual([0, 1, 7, 12, 13].map(at), [67, 69, 85, 97, 99]);
  });
});

describe('findProgressPercent — table', () => {
  // [line, the text the bar replaces, the percent it names]
  const ROWS = [
    ['80%', '80%', 80],
    ['80.5%', '80.5%', 80.5],
    ['80,5%', '80,5%', 80.5],
    ['.5%', '.5%', 0.5],
    ['-5%', '-5%', -5],
    ['+40%', '+40%', 40],
    ['70-80%', '70-80%', 80],
    ['1000%', '1000%', 1000],
    ['1.2.3%', '1.2.3%', 2.3],
    ['[████] 81%', '[████] 81%', 81],
    ['80.[████] 81%', '80.[████] 81%', 81],
    ['80,[██] 5% (note 30%)', '80,[██] 5%', 5],
    ['v1.2-50% (100% tested)', '50%', 50],
    ['v1-[██] 40%', '[██] 40%', 40],
    ['was 30% now 60%', '30%', 30],
    ['done,75%', '75%', 75],
    ['3/4 75%', '75%', 75],
    ['[bar 50%] 60%', '[bar 50%] 60%', 60],
  ];
  for (const [line, segment, percent] of ROWS) {
    test(JSON.stringify(line), () => {
      const found = findProgressPercent(line);
      assert.deepStrictEqual([line.slice(found.start, found.end), found.percent], [segment, percent]);
    });
  }

  for (const [name, line] of [
    ['no percent', 'blocked'],
    ['a space before the sign', '50 %'],
    ['a long digit run', '9'.repeat(80000)],
    ['many open brackets', '['.repeat(60000)],
    ['many comma-joined digits', '1,,'.repeat(20000)],
    ['a long version run', `v${'1-'.repeat(20000)}`],
    ['a long sign run after a letter', `a${'-'.repeat(60000)}`],
    ['a long dotted run after a letter', `v${'1.-'.repeat(20000)}`],
    ['many comma-sign pairs', ',-'.repeat(30000)],
  ]) {
    test(`no percent: ${name}`, () => {
      assert.strictEqual(findProgressPercent(line), null);
    });
  }
});

describe('STATE.md entry readers, in process (#7457)', () => {
  const {
    readStateDecisions,
    readStateBlockers,
    isStateEntryHeading,
  } = require('../gsd-core/bin/lib/state-document.cjs');
  const fcShared = require('./helpers/fast-check-setup.cjs');

  const d = (phase, summary, rationale = '') => ({ phase, summary, rationale });
  const found = (entries, unreadable = null) => ({ entries, unreadable });
  // A row is [label, lines, decisions, blockers]; a reader with no expectation given finds nothing.
  const check = (lines, decisions = found([]), blockers = found([])) => {
    const body = lines.join('\n');
    assert.deepStrictEqual(
      { decisions: readStateDecisions(body), blockers: readStateBlockers(body) },
      { decisions, blockers },
    );
  };
  const rows = (table) => {
    for (const [label, lines, decisions, blockers] of table) {
      test(label, () => check(lines, decisions, blockers));
    }
  };
  const D = (...entries) => found(entries);
  const B = D;
  const stray = (heading) => found([], heading);
  const head = ['| Phase | Decision | Rationale |', '|---|---|---|'];
  const tableOf = (name) => [...head, `| 1 | ${name} | r |`];

  test('which headings hold entries: level 2 or 3, the whole text, any case', () => {
    const names = {
      decisions: ['Decisions', 'decisions made', 'Accumulated Decisions', 'ACCUMULATED CONTEXT DECISIONS'],
      blockers: ['Blockers', 'blockers/concerns', 'CONCERNS'],
    };
    const near = {
      decisions: ['Old Decisions', 'Decisions log', 'Old Decisions Made', 'Old Accumulated Decisions', 'Accumulated Decisions log', 'Concerns'],
      blockers: ['Old Blockers', 'Blockers resolved', 'Old Blockers/Concerns', 'Old Concerns', 'Concerns raised', 'Decisions'],
    };
    for (const kind of ['decisions', 'blockers']) {
      for (const text of names[kind]) {
        assert.deepStrictEqual(
          [1, 2, 3, 4].map((level) => isStateEntryHeading(kind, { level, text })),
          [false, true, true, false],
          `${kind}: ${text}`,
        );
      }
      for (const text of near[kind]) {
        assert.strictEqual(isStateEntryHeading(kind, { level: 2, text }), false, `${kind}: ${text}`);
      }
    }
  });

  describe('where a section starts and ends', () => {
    rows([
      ['Decisions Made is read at level 1, for decisions only', ['# Decisions Made', '- a'], D(d('', 'a'))],
      ['Decisions Made is read at level 4', ['#### decisions made', '- a'], D(d('', 'a'))],
      ['a level 1 heading that only contains Decisions Made', ['# Old Decisions Made', '- a', '# Decisions Made later', '- b']],
      ['a level 2 section takes in a level 4 subheading', ['## Concerns', '#### More', '- a'], undefined, B('a')],
      ['a level 2 section ends at level 1', ['## Concerns', '- a', '# Next', '- b'], undefined, B('a')],
      ['a level 4 section ends at level 4', ['#### Decisions Made', '- a', '#### Next', '- b', ...tableOf('t')], D(d('', 'a'))],
      ['a level 4 section takes in a level 5 subheading', ['#### Decisions Made', '##### Sub', '- a'], D(d('', 'a'))],
      ['a deeper heading of the other kind ends a section', ['## Blockers', '- a', '#### Decisions Made', '- b'], D(d('', 'b')), B('a')],
      ['under a decisions subheading of Blockers, later subheadings are decisions', ['## Blockers', '### Decisions', '#### Sub', '- a'], D(d('', 'a'))],
      ['a level 3 heading ends that decisions subheading', ['## Blockers', '### Decisions', '### More', '- a'], undefined, B('a')],
      [
        'a Decisions Made heading ends a Blockers subheading of its own section',
        ['## Decisions Made', '### Blockers', '#### Decisions Made', '#### Later', ...tableOf('t')],
        D(d('1', 't', 'r')),
      ],
      ['only the Blockers heading itself takes subheadings in', ['## Old Blockers', '### Sub', '- a', '## Blockers resolved', '### Sub', '- b']],
      ['only the Decisions Made heading itself takes subheadings in', ['## Old Decisions Made', '### Sub', ...tableOf('a'), '## Decisions Made log', '### Sub', ...tableOf('b')]],
      ['a heading ends the Blockers section and its subheadings', ['## Blockers', '### Sub', '- a', '## Other', '- b', '### Sub', '- c'], undefined, B('a')],
    ]);
  });

  describe('tables', () => {
    rows([
      ['two tables of one section', ['## Decisions', ...tableOf('a'), '', ...tableOf('b')], D(d('1', 'a', 'r'), d('1', 'b', 'r'))],
      ['a bullet, then a table', ['## Decisions', '- a', ...tableOf('t')], D(d('', 'a'), d('1', 't', 'r'))],
      ['a table ends the bullet above it', ['## Decisions', '- a', ...tableOf('t'), '  more'], D(d('', 'a'), d('1', 't', 'r'))],
      ['a heading ends a table', ['## Decisions', ...tableOf('a'), '## Concerns', '- b'], D(d('1', 'a', 'r')), B('b')],
      ['the first three filled cells of a row', ['## Decisions', '| A | B | C | D |', '|---|---|---|---|', '| 1 |  | b | c |', '| 2 | d | e | f |'], D(d('1', 'b', 'c'), d('2', 'd', 'e'))],
      ['a row with two filled cells', ['## Decisions', ...head, '| 1 | a |'], stray('Decisions')],
      ['a dash beside text is a row', ['## Decisions', ...head, '| - | a | — |'], D(d('-', 'a', '—'))],
      ['a table of placeholders', ['## Decisions', ...head, '| - | — | None |'], undefined, undefined],
      ['a blank line after a table of placeholders', ['## Decisions', ...head, '| - | - | - |', '']],
      ['a lone pipe line',['## Concerns', '| a |'], undefined, stray('Concerns')],
      ['a table under Blockers', ['## Blockers', ...tableOf('a')], undefined, stray('Blockers')],
      [
        'a table below a Blockers subheading',
        ['## Blockers', ...head, '| - | - | - |', '#### Sub', ...tableOf('a')],
        undefined,
        stray('Blockers'),
      ],
      [
        'Decisions Made: its own table, not the one under a subheading',
        ['## Decisions Made', ...tableOf('a'), '### Sub', ...tableOf('b')],
        D(d('1', 'a', 'r')),
      ],
      [
        'Decisions Made: with no table of its own, the first under a subheading, whole',
        ['## Decisions Made', '### One', ...tableOf('a'), '| 2 | b | r |', '', ...tableOf('c'), '### Two', ...tableOf('e')],
        D(d('1', 'a', 'r'), d('2', 'b', 'r')),
      ],
      [
        'each Decisions Made section has its own first table',
        ['## Decisions Made', ...tableOf('a'), '## Decisions Made', '### Sub', ...tableOf('b')],
        D(d('1', 'a', 'r'), d('1', 'b', 'r')),
      ],
      [
        'Decisions Made: the first table of a section wins, a later one below a deeper subheading is skipped',
        ['## Decisions Made', ...tableOf('a'), '#### Sub', ...tableOf('b')],
        D(d('1', 'a', 'r')),
      ],
      [
        'a Decisions heading under Decisions Made is a section of its own',
        ['## Decisions Made', ...tableOf('a'), '### Decisions', ...tableOf('b')],
        D(d('1', 'a', 'r'), d('1', 'b', 'r')),
      ],
      [
        'a table that is skipped still ends the bullet above it',
        ['## Decisions Made', ...tableOf('a'), '#### Sub', '- x', ...tableOf('b'), '  more'],
        D(d('1', 'a', 'r'), d('', 'x')),
      ],
      ['two tables right in a Decisions Made section', ['## Decisions Made', ...tableOf('a'), '', ...tableOf('b')], D(d('1', 'a', 'r'), d('1', 'b', 'r'))],
      ['a row with an empty cell has two filled ones', ['## Decisions', ...head, '| 1 |  | a |'], stray('Decisions')],
      ['a line that only ends with a pipe is no table', ['## Concerns', '- run a |'], undefined, B('run a |')],
      ['a table under a Blockers subheading is not reported', ['## Blockers', '### Sub', ...tableOf('a')]],
      ['a bullet under a subheading of Decisions Made is no decision', ['## Decisions Made', '### Sub', '- x']],
      ['a Blockers subheading of Decisions Made holds no decisions', ['## Decisions Made', '### Blockers', ...tableOf('a')], undefined, stray('Blockers')],
      ['a level 3 Blockers heading takes no subheadings in', ['### Blockers', '#### Decisions Made', '#### Sub', '- a']],
    ]);
  });

  describe('labels and the rationale dash', () => {
    const one = (label, text, entry) => [label, ['## Decisions', `- ${text}`], D(entry)];
    rows([
      one('any case, spaces around the number and before the colon', '[phase  7 ] :  a  —  b', d('7', 'a', 'b')),
      one('a label after other text', 'see [Phase 1]: a', d('', 'see [Phase 1]: a')),
      one('a longer word than Phase', '[Phases]: a', d('', '[Phases]: a')),
      one('a label without a colon', '[Phase 1] a', d('', '[Phase 1] a')),
      one('a label that never closes', '[Phase 1:', d('', '[Phase 1:')),
      one('a dash without space before it', 'a— b', d('', 'a— b')),
      one('a dash without space after it', 'a —b', d('', 'a —b')),
      one('a dash at the end', 'a —', d('', 'a —')),
      one('a dash with only spaces after it', 'a —   ', d('', 'a —')),
      one('a dash right after the label', '[Phase 1]: — why', d('1', '— why')),
      one('a colon first', ': a', d('', ': a')),
      one('a colon after a first word', 'db: locked', d('', 'db: locked')),
    ]);
  });

  describe('which lines belong to an entry', () => {
    const block = (label, lines, ...entries) => [label, ['## Blockers', ...lines], undefined, B(...entries)];
    rows([
      block('indented and unindented lines, joined by one space', ['- a   ', '  b  ', 'c'], 'a b c'),
      block('an indented line after a blank line, and what follows it', ['- a', '', '  b', 'c'], 'a b c'),
      block('an unindented line with spaces after a blank line', ['- a', '', 'b c d'], 'a'),
      block('a deeper bullet joins its parent', ['- a', '  - b'], 'a b'),
      block('a bullet at the same or a smaller indent does not', ['  - a', '  - b', '- c'], 'a', 'b', 'c'),
      block('text on the line after an empty mark', ['-', '  a'], 'a'),
      block('a mark without a space is no bullet', ['- a', '-b'], 'a -b'),
      block('a dash inside a line is no bullet', ['- a', 'b - c'], 'a b - c'),
      block('a placeholder bullet with trailing space', ['- a', '- None  ', 'b'], 'a'),
      block('a placeholder wording that went on is an entry', ['- None', '  but', 'see #1'], 'None but see #1'),
      ['a placeholder bullet, a blank line, an indented line', ['## Blockers', '- None', '', '  b'], undefined, stray('Blockers')],
      ['the first unreadable section is named', ['## Concerns', 'a', '## Blockers', 'b'], undefined, stray('Concerns')],
      block('breaks of each mark end the entry', ['- a', '- - -', '  x', '- b', '***', '- c', '_  _  _', '- e', '----'], 'a', 'b', 'c', 'e'),
      block('lines that are no break', ['- a', '--', '-*-', 'x ---', '--- x'], 'a -- -*- x --- --- x'),
      block('a numbered item that starts at 1', ['- a', '  001. x', '- b', '1)'], 'a', 'b'),
      block('lines that are no numbered item', ['- a', '11. x', 'see 1. y', '1.z'], 'a 11. x see 1. y 1.z'),
    ]);
  });

  describe('placeholders', () => {
    const shipped = [
      'Decisions are logged in PROJECT.md Key Decisions table.',
      'Recent decisions affecting current work:',
      '[Phase X]: [Decision summary]',
      '[Phase Y]: [Decision summary]',
      '[Issues that affect future work]',
      'Migrated from GSD-2. Review PROJECT.md for key decisions.',
    ];
    const nothing = [
      'none', 'None yet', 'none active', 'N/A', 'nothing', 'no blockers', 'no blockers yet', 'no decisions', 'no decisions yet',
      '(none)', '_none_', '*none*', ')none(', '**None**.',
    ];
    for (const text of [...shipped, ...nothing, '<!-- a -->', '<!-->']) {
      test(`"${text}" as a line and as a bullet`, () => {
        check(['## Decisions', text, '', `- ${text}`, '## Blockers', text, '', `- ${text}`]);
      });
    }
    for (const text of ['.none', 'none!', 'see -->', '<!-- a --> b <!-- c -->', '<!-- a', 'x [Phase X]: [Decision summary]']) {
      test(`"${text}" is an entry`, () => {
        check(['## Blockers', `- ${text}`], undefined, B(text));
      });
    }
  });

  describe('comments', () => {
    const block = (label, lines, ...entries) => [label, ['## Blockers', ...lines], undefined, B(...entries)];
    rows([
      block('a second comment after an entry', ['<!-- x -->', '- a', '  <!--', '- hidden', '-->', '- b'], 'a', 'b'),
      block('after a comment, later comments are still found', ['<!--', '-->', '- a', '<!--', '- hidden', '-->'], 'a'),
      block('a one-line comment takes its whole line', ['- a', '<!-- x --> tail'], 'a'),
      block('the mark inside a line opens nothing', ['- a <!--', '- b', '-->'], 'a <!--', 'b'),
      block('a heading on the closing line', ['<!--', '- a', '## Other -->'], 'a'),
      block('an opening mark before a heading, its closing mark after', ['- a', '<!--', '- b', '## Other', '-->'], 'a', 'b'),
      block('a comment after a line that holds a closing mark', ['- see -->', '<!--', '- hidden', '-->', '- b'], 'see -->', 'b'),
      block('a comment right under the heading', ['<!--', '- hidden', '-->', '- a'], 'a'),
      block('an opening mark that never closes is text', ['- a', '<!-- open'], 'a <!-- open'),
      block('a bare opening mark that never closes is text', ['- a', '<!--', 'b'], 'a <!-- b'),
      block('an empty nested mark adds nothing', ['- a', '  -'], 'a'),
    ]);
  });

  test('property: entries come back in order, whatever prose and fences stand around and between them, LF or CRLF', () => {
    const word = fcShared.stringMatching(/^[a-z]{1,8}$/).map((w) => `w${w}`);
    const words = fcShared.array(word, { minLength: 1, maxLength: 4 }).map((w) => w.join(' '));
    const decision = fcShared.record({
      // An empty phase is a decision written without a label.
      phase: fcShared.option(fcShared.stringMatching(/^[1-9][0-9]?$/), { nil: '' }),
      summary: words,
      rationale: fcShared.option(words, { nil: '' }),
    }).map((x) => ({ ...x }));
    const noise = fcShared.constantFrom('', 'Some prose.', '```\n- fenced\n```', '~~~\n## Blockers\n- fenced\n~~~', '<!--\n- hidden\n-->');
    const around = fcShared.array(noise, { maxLength: 4 });
    // What stands before each entry but the first: unindented, after a blank line, so never part of an entry.
    const between = fcShared.array(noise, { minLength: 5, maxLength: 5 });
    const apart = (entryLines, gaps) => entryLines.flatMap((line, i) => (i === 0 ? [line] : ['', gaps[i], '', line]));
    fcShared.assert(
      fcShared.property(
        fcShared.array(decision, { maxLength: 5 }),
        fcShared.array(words, { maxLength: 5 }),
        around,
        around,
        between,
        (decisions, blockers, before, after, gaps) => {
          const body = [
            '## Notes', '- not an entry', ...before,
            '## Decisions', '',
            ...apart(decisions.map((x) => `- ${x.phase && `[Phase ${x.phase}]: `}${x.summary}${x.rationale && ` — ${x.rationale}`}`), gaps),
            '## Blockers', '',
            ...apart(blockers.map((x) => `- ${x}`), gaps),
            '', '## Later', ...after, '- not an entry',
          ].join('\n');
          for (const text of [body, body.replace(/\n/g, '\r\n')]) {
            assert.deepStrictEqual(readStateDecisions(text), found(decisions));
            assert.deepStrictEqual(readStateBlockers(text), found(blockers));
          }
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe('readProgressPercent — table (#7455)', () => {
  const { readProgressPercent } = require('../gsd-core/bin/lib/state-document.cjs');

  for (const [name, value, expected] of [
    ['a percent with a bar', '[####] 40%', 40],
    ['a zero percent with a bar', '[░░░░░░░░░░] 0%', 0],
    ['a plain number', '45', 45],
    ['a decimal percent is rounded', '80.5%', 81],
    ['a decimal comma percent is rounded', '45,5%', 46],
    ['a plain number ends at a decimal comma', '45,5', 45],
    ['a range reads as its end', '70-80%', 80],
    ['a space before the sign', '45 %', 45],
    ['a no-break space before the sign', '45\u00a0%', 45],
    ['a note after the number', '40 (est)', 40],
    ['a number and more text', '45 of 50', 45],
    ['an exponent is not read', '1e3', 1],
    ['a hexadecimal is not read', '0x10', 0],
    ['below zero', '-5%', 0],
    ['above a hundred', '150%', 100],
    ['the first of two percents', '10% -> 50%', 10],
    ['a percent before a count', '45% (9/20)', 45],
    ['text', 'blocked on vendor', null],
    ['empty', '', null],
    ['spaces only', '   ', null],
    ['null', null, null],
    ['not a finite number', 'Infinity', null],
    ['a percent too long to be finite', `${'9'.repeat(400)}%`, null],
  ]) {
    test(name, () => {
      assert.strictEqual(readProgressPercent(value), expected);
    });
  }
});

describe('holdStatedPercent (#7455)', () => {
  const { holdStatedPercent } = require('../gsd-core/bin/lib/state-document.cjs');

  test('a number that is not finite is no percent', () => {
    assert.deepStrictEqual([Infinity, -Infinity, NaN].map(holdStatedPercent), [null, null, null]);
  });
});

describe('#7456: isNothingWording', () => {
  const { isNothingWording } = require('../gsd-core/bin/lib/state-document.cjs');
  for (const [text, expected] of [
    ['none', true], ['none yet', true], ['none active', true], ['n/a', true], ['nothing', true],
    ['no blockers', true], ['no blockers yet', true], ['no decisions', true], ['no decisions yet', true],
    ['NoNe YeT', true],
    // Trailing `(`, `)`, `_`, `*` and `.` come off; so do leading ones, the period excepted.
    ['none(', true], ['none)', true], ['none_', true], ['none*', true], ['none.', true], ['none...', true],
    ['(none', true], [')none', true], ['_none', true], ['*none', true], ['.none', false],
    ['(None)', true], ['*None yet.*', true], ['_N/A_', true], ['**none**.', true],
    ['', false], ['.', false], ['()_*.', false],
    // Nothing else is trimmed, and the whole text must be a wording.
    [' none', false], ['none ', false], ['none!', false], ['-none', false], ['nones', false], ['non', false],
    ['none yet here', false],
  ]) {
    test(`${JSON.stringify(text)} -> ${expected}`, () => {
      assert.strictEqual(isNothingWording(text), expected);
    });
  }
});

describe('#7456: blankBlockComments', () => {
  const { blankBlockComments } = require('../gsd-core/bin/lib/state-document.cjs');
  // `headings` holds 1-based line numbers, as the tokenizer gives them.
  for (const [name, input, headings, expected] of [
    ['a one-line comment', ['<!-- x -->', 'a'], [], ['', 'a']],
    ['an indented mark', [' \t<!-- x -->'], [], ['']],
    ['text after the close goes with its line', ['<!-- x --> a', 'b'], [], ['', 'b']],
    ['`<!-->` closes itself', ['<!-->', 'a', '-->'], [], ['', 'a', '-->']],
    ['a mark inside a line', ['a <!-- x -->', 'b'], [], ['a <!-- x -->', 'b']],
    ['a comment over several lines', ['<!--', '- x', '-->', 'b'], [], ['', '', '', 'b']],
    ['a close on the last line', ['a', '<!--', '-->'], [], ['a', '', '']],
    ['a mark that never closes', ['<!--', 'a'], [], ['<!--', 'a']],
    ['a heading before the close', ['<!--', '## h', '-->'], [2], ['<!--', '## h', '-->']],
    ['a heading that is the closing line', ['<!--', '## h -->'], [2], ['<!--', '## h -->']],
    ['a heading right after the close', ['<!--', 'a', '-->', '## h'], [4], ['', '', '', '## h']],
    ['two comments', ['<!--', '-->', 'x', '<!--', '-->'], [], ['', '', 'x', '', '']],
    ['a mark on a closing line opens nothing', ['<!--', '--> <!--', 'a', '-->'], [], ['', '', 'a', '-->']],
    ['a later comment after a refused one', ['<!-- a', '## h', '<!-- b', 'c -->'], [2], ['<!-- a', '## h', '', '']],
    ['a second mark below a heading that the first ran into', ['<!--', '<!--', '## h', 'a', '-->'], [3], ['<!--', '<!--', '## h', 'a', '-->']],
  ]) {
    test(name, () => {
      const lines = [...input];
      const result = blankBlockComments(lines, new Map(headings.map((line) => [line, true])));
      assert.strictEqual(result, lines, 'the lines are blanked in place');
      assert.deepStrictEqual(result, expected);
    });
  }
});

describe('#7510 direct state-document section operations', () => {
  const {
    appendStateEntry,
    removeStateEntries,
    insertStateTableRow,
    stripPlaceholderLines,
    resolveStateSection,
    isStateTemplateDefault,
  } = require('../gsd-core/bin/lib/state-document.cjs');

  describe('resolveStateSection direct rows', () => {
    test('kind targets resolve decisions, blockers and session spans', () => {
      const text = ['## Decisions', '', '- d', '', '### Blockers', '', '- b', '', '## Session', '', '- s', ''].join('\n');
      const decisions = resolveStateSection(text, { kind: 'decisions' });
      const blockers = resolveStateSection(text, { kind: 'blockers' });
      const session = resolveStateSection(text, { kind: 'session' });
      assert.ok(decisions);
      assert.ok(blockers);
      assert.ok(session);
      assert.equal(decisions.heading, 'Decisions');
      assert.equal(decisions.level, 2);
      assert.equal(text.slice(decisions.bodyStart, decisions.end).trim(), '- d');
      assert.equal(blockers.heading, 'Blockers');
      assert.equal(blockers.level, 3);
      assert.equal(text.slice(blockers.bodyStart, blockers.end).trim(), '- b');
      assert.equal(session.heading, 'Session');
      assert.equal(session.level, 2);
      assert.equal(text.slice(session.bodyStart, session.end).trim(), '- s');
    });

    test('a named heading resolves case-insensitively to its exact span', () => {
      const text = ['## Risk Register', '', '- one', '', '## Notes', '', 'keep', ''].join('\n');
      const span = resolveStateSection(text, { heading: 'risk register' });
      assert.ok(span);
      assert.equal(span.heading, 'Risk Register');
      assert.equal(span.level, 2);
      assert.equal(span.start, text.indexOf('## Risk Register'));
      assert.equal(span.bodyStart, span.start + '## Risk Register\n'.length);
      assert.equal(span.end, text.indexOf('## Notes'));
      assert.equal(text.slice(span.bodyStart, span.end).trim(), '- one');
    });

    test('within selects the requested occurrence inside its parent', () => {
      const text = [
        '## Project', '', '### Risk Register', '', '- one', '',
        '## Other', '', '### Risk Register', '', '- two', '',
      ].join('\n');
      const first = resolveStateSection(text, { heading: 'risk   register', level: 3, within: 'Project' });
      const second = resolveStateSection(text, { heading: 'Risk Register', level: 3, within: 'Other' });
      assert.ok(first);
      assert.ok(second);
      assert.equal(first.start, text.indexOf('### Risk Register'));
      assert.equal(first.end, text.indexOf('## Other'));
      assert.equal(text.slice(first.bodyStart, first.end).trim(), '- one');
      assert.equal(second.start, text.lastIndexOf('### Risk Register'));
      assert.equal(second.end, text.length);
      assert.equal(text.slice(second.bodyStart, second.end).trim(), '- two');
    });

    test('invalid targets, missing parents and empty documents return null', () => {
      const text = '## Other\n\n### Risk Register\n';
      assert.equal(resolveStateSection(text, { heading: '' }), null);
      assert.equal(resolveStateSection(text, { heading: 'Risk Register', level: 0 }), null);
      assert.equal(resolveStateSection(text, { heading: 'Risk Register', level: 3, within: 'Project' }), null);
      assert.equal(resolveStateSection('', { kind: 'decisions' }), null);
    });
  });

  describe('stripPlaceholderLines direct rows', () => {
    test('standalone nothing wordings are removed, including an empty body', () => {
      assert.equal(stripPlaceholderLines('None'), '');
      assert.equal(stripPlaceholderLines('None yet'), '');
      assert.equal(stripPlaceholderLines('No blockers'), '');
      assert.equal(stripPlaceholderLines('\nNone\n'), '\n');
      assert.equal(stripPlaceholderLines(''), '');
    });

    test('list and table rows keep the whole body', () => {
      const list = '- item\n\nNone';
      const table = '| A |\n| --- |\n\nNone';
      assert.equal(stripPlaceholderLines(list), list);
      assert.equal(stripPlaceholderLines(table), table);
    });

    test('a child heading keeps its placeholder', () => {
      const body = '### Child\n\nNone';
      assert.equal(stripPlaceholderLines(body), body);
    });

    test('a fenced placeholder stays', () => {
      const body = '```\nNone\n```';
      assert.equal(stripPlaceholderLines(body), body);
    });

    test('a commented placeholder stays', () => {
      const body = '<!--\nNone\n-->';
      assert.equal(stripPlaceholderLines(body), body);
    });

    test('an answer stays but a yet wording is removed', () => {
      const colon = 'Question:\n\nNone';
      const question = 'Question?\n\nNone yet';
      assert.equal(stripPlaceholderLines(colon), colon);
      assert.equal(stripPlaceholderLines(question), 'Question?\n');
    });
  });

  describe('appendStateEntry direct rows', () => {
    test('appends to an existing kind section', () => {
      const content = '## Decisions\n\n- old\n';
      const result = appendStateEntry(content, {
        op: 'append-entry', target: { kind: 'decisions' }, entry: '- new',
      });
      assert.equal(result.content, '## Decisions\n\n- old\n- new\n');
      assert.deepStrictEqual(result.updated, ['Decisions']);
      assert.deepStrictEqual(result.skipped, []);
      assert.deepStrictEqual(result.entry, { lines: ['- new'], by: '- new' });
    });

    test('skips a duplicate without changing CRLF bytes', () => {
      const content = '## Decisions\r\n\r\n- same\r\n';
      const result = appendStateEntry(content, {
        op: 'append-entry', target: { kind: 'decisions' }, entry: '- same', ifPresent: 'skip',
      });
      assert.equal(result.content, content);
      assert.deepStrictEqual(result.updated, []);
      assert.deepStrictEqual(result.skipped, [{ field: 'Decisions', reason: 'duplicate' }]);
      assert.deepStrictEqual(result.data, {});
    });

    test('reports a missing section without create', () => {
      const content = '# State\n';
      const result = appendStateEntry(content, {
        op: 'append-entry', target: { kind: 'decisions' }, entry: '- new',
      });
      assert.equal(result.content, content);
      assert.deepStrictEqual(result.skipped, [{ field: 'Decisions', reason: 'no_section' }]);
    });

    test('handles an empty document without create', () => {
      const result = appendStateEntry('', {
        op: 'append-entry', target: { kind: 'decisions' }, entry: '- new',
      });
      assert.equal(result.content, '');
      assert.deepStrictEqual(result.skipped, [{ field: 'Decisions', reason: 'no_section' }]);
    });

    test('creates each kind section when create is set', () => {
      const decisions = appendStateEntry('# State\n', {
        op: 'append-entry', target: { kind: 'decisions' }, entry: '- d', create: true,
      });
      const blockers = appendStateEntry('# State\n', {
        op: 'append-entry', target: { kind: 'blockers' }, entry: '- b', create: true,
      });
      const session = appendStateEntry('# State\n', {
        op: 'append-entry', target: { kind: 'session' }, entry: '- s', create: true,
      });
      assert.equal(decisions.content, '# State\n\n## Decisions\n\n- d\n');
      assert.equal(blockers.content, '# State\n\n### Blockers\n\n- b\n');
      assert.equal(session.content, '# State\n\n## Session\n\n- s\n');
      assert.deepStrictEqual(decisions.data, { created: true });
      assert.deepStrictEqual(blockers.data, { created: true });
      assert.deepStrictEqual(session.data, { created: true });
    });

    test('creates a named section when create is set', () => {
      const result = appendStateEntry('# State\n', {
        op: 'append-entry', target: { heading: 'Risks', level: 2 }, entry: '- risk', create: true,
      });
      assert.equal(result.content, '# State\n\n## Risks\n\n- risk\n');
      assert.deepStrictEqual(result.data, { created: true });
    });

    test('creates a missing parent and within subsection', () => {
      const result = appendStateEntry('# State\n', {
        op: 'append-entry', target: { heading: 'Risks', level: 3, within: 'Project' }, entry: '- risk', create: true,
      });
      assert.equal(result.content, '# State\n\n## Project\n\n### Risks\n\n- risk\n');
      assert.deepStrictEqual(result.data, { created: true, subsectionCreated: true });
    });

    test('creates a within subsection under an existing parent', () => {
      const result = appendStateEntry('## Project\n\nText', {
        op: 'append-entry', target: { heading: 'Risks', level: 3, within: 'Project' }, entry: '- risk', create: true,
      });
      assert.equal(result.content, '## Project\n\nText\n\n### Risks\n\n- risk\n');
      assert.deepStrictEqual(result.data, { subsectionCreated: true });
      assert.deepStrictEqual(result.updated, ['Risks']);
    });

    test('replaces a standalone placeholder', () => {
      const result = appendStateEntry('## Decisions\n\nNone\n', {
        op: 'append-entry', target: { kind: 'decisions' }, entry: '- new',
      });
      assert.equal(result.content, '## Decisions\n\n- new\n');
    });

    test('creates a section in an empty document', () => {
      const result = appendStateEntry('', {
        op: 'append-entry', target: { kind: 'decisions' }, entry: '- new', create: true,
      });
      assert.equal(result.content, '\n\n## Decisions\n\n- new\n');
      assert.deepStrictEqual(result.data, { created: true });
    });
  });

  describe('removeStateEntries direct rows', () => {
    test('removes a matching entry and keeps its neighbour', () => {
      const result = removeStateEntries('## Decisions\n\n- keep this\n- remove this\n', {
        op: 'remove-entries', target: { kind: 'decisions' }, containing: 'remove this',
      });
      assert.equal(result.content, '## Decisions\n\n- keep this\n');
      assert.deepStrictEqual(result.updated, ['Decisions']);
      assert.deepStrictEqual(result.data, { sectionFound: true, matched: true });
    });

    test('reports no match without changing the document', () => {
      const content = '## Decisions\n\n- keep this\n';
      const result = removeStateEntries(content, {
        op: 'remove-entries', target: { kind: 'decisions' }, containing: 'absent',
      });
      assert.equal(result.content, content);
      assert.deepStrictEqual(result.skipped, [{ field: 'Decisions', reason: 'no_match' }]);
      assert.deepStrictEqual(result.data, { sectionFound: true, matched: false });
    });

    test('reports a missing section, including an empty document', () => {
      const content = '# State\n';
      const result = removeStateEntries(content, {
        op: 'remove-entries', target: { kind: 'decisions' }, containing: 'entry',
      });
      const empty = removeStateEntries('', {
        op: 'remove-entries', target: { kind: 'decisions' }, containing: 'entry',
      });
      assert.equal(result.content, content);
      assert.deepStrictEqual(result.skipped, [{ field: 'Decisions', reason: 'no_section' }]);
      assert.deepStrictEqual(result.data, { sectionFound: false, matched: false });
      assert.equal(empty.content, '');
      assert.deepStrictEqual(empty.data, { sectionFound: false, matched: false });
    });

    test('inserts None when the removed entry was the only entry', () => {
      const result = removeStateEntries('## Decisions\n\n- only\n', {
        op: 'remove-entries', target: { kind: 'decisions' }, containing: 'only',
      });
      assert.equal(result.content, '## Decisions\n\nNone\n');
      assert.deepStrictEqual(result.data, { sectionFound: true, matched: true });
    });

    test('keeps a comment below the removed entry', () => {
      const result = removeStateEntries('## Decisions\n\n- remove me\n<!-- keep comment -->\n- keep me\n', {
        op: 'remove-entries', target: { kind: 'decisions' }, containing: 'remove me',
      });
      assert.equal(result.content, '## Decisions\n\n<!-- keep comment -->\n- keep me\n');
    });

    test('keeps a fence below the removed entry', () => {
      const result = removeStateEntries('## Decisions\n\n- remove me\n```\n- keep fenced\n```\n- keep me\n', {
        op: 'remove-entries', target: { kind: 'decisions' }, containing: 'remove me',
      });
      assert.equal(result.content, '## Decisions\n\n```\n- keep fenced\n```\n- keep me\n');
    });

    test('keeps an indented entry belonging to a neighbour', () => {
      const result = removeStateEntries('## Decisions\n\n- keep parent\n  - keep nested\n- remove me\n', {
        op: 'remove-entries', target: { kind: 'decisions' }, containing: 'remove me',
      });
      assert.equal(result.content, '## Decisions\n\n- keep parent\n  - keep nested\n');
    });

    test('preserves CRLF while removing an entry', () => {
      const result = removeStateEntries('## Decisions\r\n\r\n- keep\r\n- remove\r\n', {
        op: 'remove-entries', target: { kind: 'decisions' }, containing: 'remove',
      });
      assert.equal(result.content, '## Decisions\r\n\r\n- keep\r\n');
    });
  });

  describe('insertStateTableRow direct rows', () => {
    test('reports a missing section without create, including an empty document', () => {
      const change = {
        op: 'insert-table-row', target: { kind: 'decisions' }, columns: ['Phase', 'Decision'], cells: ['1', 'Chosen'],
      };
      const result = insertStateTableRow('# State\n', change);
      const empty = insertStateTableRow('', change);
      assert.equal(result.content, '# State\n');
      assert.deepStrictEqual(result.skipped, [{ field: 'Decisions', reason: 'no_section' }]);
      assert.equal(empty.content, '');
    });

    test('creates a missing section and table when create is set', () => {
      const result = insertStateTableRow('# State\n', {
        op: 'insert-table-row', target: { kind: 'decisions' }, columns: ['Phase', 'Decision'], cells: ['1', 'Chosen'], create: true,
      });
      assert.equal(result.content, [
        '# State', '', '## Decisions', '', '| Phase | Decision |', '|-------|----------|', '| 1 | Chosen |', '',
      ].join('\n'));
      assert.deepStrictEqual(result.data, { created: true });
    });

    test('adds a new table without a title to an existing section', () => {
      const result = insertStateTableRow('## Decisions\n\nIntro', {
        op: 'insert-table-row', target: { kind: 'decisions' }, columns: ['Phase', 'Decision'], cells: ['1', 'Chosen'],
      });
      assert.equal(result.content, [
        '## Decisions', '', 'Intro', '| Phase | Decision |', '|-------|----------|', '| 1 | Chosen |', '',
      ].join('\n'));
    });

    test('adds a new table with a title to an existing section', () => {
      const result = insertStateTableRow('## Decisions\n\nIntro', {
        op: 'insert-table-row', target: { kind: 'decisions' }, columns: ['Phase', 'Decision'], cells: ['1', 'Chosen'], title: 'Decisions table',
      });
      assert.equal(result.content, [
        '## Decisions', '', 'Intro', 'Decisions table', '', '| Phase | Decision |', '|-------|----------|', '| 1 | Chosen |', '',
      ].join('\n'));
    });

    test('appends to an existing table', () => {
      const result = insertStateTableRow('## Decisions\n\n| Phase | Decision |\n|-------|----------|\n| 1 | Old |', {
        op: 'insert-table-row', target: { kind: 'decisions' }, columns: ['Phase', 'Decision'], cells: ['2', 'New'],
      });
      assert.equal(result.content, [
        '## Decisions', '', '| Phase | Decision |', '|-------|----------|', '| 1 | Old |', '| 2 | New |',
      ].join('\n'));
    });

    test('replaces the placeholder in an empty table', () => {
      const result = insertStateTableRow('## Decisions\n\n| Phase | Decision |\n|-------|----------|\n\nNone', {
        op: 'insert-table-row', target: { kind: 'decisions' }, columns: ['Phase', 'Decision'], cells: ['2', 'New'],
      });
      assert.equal(result.content, [
        '## Decisions', '', '| Phase | Decision |', '|-------|----------|', '| 2 | New |', '',
      ].join('\n'));
    });

    test('preserves CRLF in an existing table', () => {
      const result = insertStateTableRow('## Decisions\r\n\r\n| Phase | Decision |\r\n|-------|----------|\r\n| 1 | Old |', {
        op: 'insert-table-row', target: { kind: 'decisions' }, columns: ['Phase', 'Decision'], cells: ['2', 'New'],
      });
      assert.equal(result.content, [
        '## Decisions', '', '| Phase | Decision |', '|-------|----------|', '| 1 | Old |', '| 2 | New |',
      ].join('\r\n'));
    });

    test('escapes pipes and backslashes in cells', () => {
      const result = insertStateTableRow('## Decisions\n\n| Phase | Decision |\n|-------|----------|\n| 1 | Old |', {
        op: 'insert-table-row', target: { kind: 'decisions' }, columns: ['Phase', 'Decision'], cells: ['2', 'a|b\\c'],
      });
      assert.equal(result.content, [
        '## Decisions', '', '| Phase | Decision |', '|-------|----------|', '| 1 | Old |', '| 2 | a\\|b\\\\c |',
      ].join('\n'));
    });
  });

  describe('isStateTemplateDefault direct rows', () => {
    test('null, undefined and blank values are defaults', () => {
      assert.equal(isStateTemplateDefault('Status', null), true);
      assert.equal(isStateTemplateDefault('Status', undefined), true);
      assert.equal(isStateTemplateDefault('Status', ''), true);
      assert.equal(isStateTemplateDefault('Status', '   '), true);
    });

    test('exact defaults match field and value case-insensitively', () => {
      assert.equal(isStateTemplateDefault('Resume File', 'None'), true);
      assert.equal(isStateTemplateDefault('resume file', 'none'), true);
      assert.equal(isStateTemplateDefault('Status', 'Ready to execute'), true);
      assert.equal(isStateTemplateDefault('Status', 'Executing'), true);
    });

    test('status patterns and ISO dates are defaults', () => {
      assert.equal(isStateTemplateDefault('Status', 'Executing Phase 5'), true);
      assert.equal(isStateTemplateDefault('Status', 'Planning Phase 3'), true);
      assert.equal(isStateTemplateDefault('Status', 'Phase 2 complete'), true);
      assert.equal(isStateTemplateDefault('Status', 'Complete ✓'), true);
      assert.equal(isStateTemplateDefault('Last Activity', '2026-12-29'), true);
      assert.equal(isStateTemplateDefault('last activity', '2026-12-29'), true);
    });

    test('unknown fields, values and date shapes are not defaults', () => {
      assert.equal(isStateTemplateDefault('Unknown', 'None'), false);
      assert.equal(isStateTemplateDefault('Status', 'Custom status'), false);
      assert.equal(isStateTemplateDefault('Status', 'Complete but needs manual QA'), false);
      assert.equal(isStateTemplateDefault('Resume File', 'notes.md'), false);
      assert.equal(isStateTemplateDefault('Last Activity', '12/29/2026'), false);
    });
  });
});

describe('#7510 state-document section operations: whole results', () => {
  const {
    appendStateEntry, removeStateEntries, insertStateTableRow, stripPlaceholderLines, resolveStateSection,
    isStateTemplateDefault, isStateSectionTarget, stateSectionName, stateParentLevel, resolveStateParent, KNOWN_TEMPLATE_DEFAULTS,
  } = require('../gsd-core/bin/lib/state-document.cjs');
  const doc = (...lines) => `${lines.join('\n')}\n`;
  const FM = '---\nstatus: x\n---\n\n';
  const NOTES = ['', '## Notes', '', 'keep'];
  const decisions = { kind: 'decisions' };
  const blockers = { kind: 'blockers' };
  const session = { kind: 'session' };

  describe('isStateSectionTarget', () => {
    for (const [target, expected] of [
      [null, false], [undefined, false], ['x', false], [{}, false],
      [decisions, true], [blockers, true], [session, true],
      [{ kind: 'nope' }, false], [{ kind: 'toString' }, false], [{ kind: 1 }, false],
      [{ kind: 'decisions', heading: 'x' }, false],
      [{ heading: 'x' }, true], [{ heading: ' ' }, false], [{ heading: 3 }, false],
      [{ heading: 'x', level: 0 }, false], [{ heading: 'x', level: 1 }, true],
      [{ heading: 'x', level: 6 }, true], [{ heading: 'x', level: 7 }, false],
      [{ heading: 'x', level: 2.5 }, false], [{ heading: 'x', level: '2' }, false],
      [{ heading: 'x', within: 'p' }, true], [{ heading: 'x', within: ' ' }, false],
      // No heading stands above level 1, so nothing at level 1 is inside a parent.
      [{ heading: 'x', within: 'p', level: 1 }, false], [{ heading: 'x', within: 'p', level: 2 }, true],
    ]) {
      test(`${JSON.stringify(target)} -> ${expected}`, () => {
        assert.strictEqual(isStateSectionTarget(target), expected);
      });
    }
  });

  test('a target is named by its kind or its heading, and a parent stands one level above', () => {
    assert.deepStrictEqual([decisions, blockers, session, { heading: 'Foo' }].map(stateSectionName),
      ['Decisions', 'Blockers/Concerns', 'Session', 'Foo']);
    assert.strictEqual(stateParentLevel({}), 2);
    assert.strictEqual(stateParentLevel({ level: 4 }), 3);
  });

  describe('resolveStateSection', () => {
    const nested = doc('## Decisions', '', '- d', '', '#### Deep', '', '- e', '', '### Next', '', 'n', '',
      '## Session', '', 's', '', '### Sub', '', 'u', '', '## End');
    for (const [name, text, target, expected] of [
      ['a list section runs over a level-4 heading and ends at level 3', nested, decisions,
        ['Decisions', 2, '\n- d\n\n#### Deep\n\n- e\n\n']],
      ['the session section keeps its level-3 child', nested, session, ['Session', 2, '\ns\n\n### Sub\n\nu\n\n']],
      ['a named section keeps its child', nested, { heading: 'Session' }, ['Session', 2, '\ns\n\n### Sub\n\nu\n\n']],
      ['Session Continuity stands in for Session', doc('## Session Continuity', '', 'c'), session,
        ['Session Continuity', 2, '\nc\n']],
      ['Session wins over an earlier Session Continuity',
        doc('## Session Continuity', '', 'c', '', '## Session', '', 's'), session, ['Session', 2, '\ns\n']],
      ['inner whitespace counts without `within`', doc('## Risk  Register', '', 'r'), { heading: 'Risk Register' }, null],
      ['outer whitespace and case do not', doc('## Risk Register', '', 'r'), { heading: '  risk register ' },
        ['Risk Register', 2, '\nr\n']],
      ['inner whitespace does not count with `within`', doc('## My  Project', '', '### Risk  Register', '', 'r'),
        { heading: 'risk register', within: 'my project' }, ['Risk  Register', 3, '\nr\n']],
      ['a parent at another level is none', doc('### Project', '', '#### Risks', '', 'r'),
        { heading: 'Risks', level: 3, within: 'Project' }, null],
      ['a child under a later parent is none', doc('## Project', '', 'p', '', '## Other', '', '### Risks', '', 'r'),
        { heading: 'Risks', level: 3, within: 'Project' }, null],
      ['a level picks the heading of that level', doc('### Risks', '', 'a', '', '## Risks', '', 'b'),
        { heading: 'Risks', level: 2 }, ['Risks', 2, '\nb\n']],
      ['no level takes the first heading', doc('### Risks', '', 'a', '', '## Risks', '', 'b'),
        { heading: 'Risks' }, ['Risks', 3, '\na\n\n']],
      ['a list heading at level 1 is none', doc('# Decisions', '', 'x'), decisions, null],
      ['a list heading at level 3', doc('### Decisions Made', '', 'x'), decisions, ['Decisions Made', 3, '\nx\n']],
    ]) {
      test(name, () => {
        const span = resolveStateSection(text, target);
        assert.deepStrictEqual(span && [span.heading, span.level, text.slice(span.bodyStart, span.end)], expected);
        if (span) assert.strictEqual(text.slice(span.start, span.bodyStart), `${'#'.repeat(span.level)} ${span.heading}\n`);
      });
    }
  });

  describe('resolveStateParent', () => {
    const text = doc('## Road  Map', '', 'a', '', '### Risks', '', 'b', '', '## Next', '', '### road map', '', 'c');
    for (const [name, target, expected] of [
      ['one level above the section, inner whitespace does not count', { heading: 'Risks', level: 3, within: ' road map ' },
        ['Road  Map', 2, '\na\n\n### Risks\n\nb\n\n']],
      ['no level stands for level 3', { heading: 'Risks', within: 'Road Map' }, ['Road  Map', 2, '\na\n\n### Risks\n\nb\n\n']],
      ['a parent at the level asked for', { heading: 'Risks', level: 4, within: 'Road Map' }, ['road map', 3, '\nc\n']],
      ['a missing parent', { heading: 'Risks', level: 3, within: 'Plan' }, null],
      ['no parent named', { heading: 'Risks', level: 3 }, null],
      ['a list section has none', decisions, null],
    ]) {
      test(name, () => {
        const span = resolveStateParent(text, target);
        assert.deepStrictEqual(span && [span.heading, span.level, text.slice(span.bodyStart, span.end)], expected);
      });
    }
  });

  describe('stripPlaceholderLines', () => {
    // `null`: the body stays as it is.
    for (const [body, expected] of [
      ['* a\n\nNone', null], ['+ a\n\nNone', null], ['1. a\n\nNone', null], ['2) a\n\nNone', null], ['  - a\n\nNone', null],
      ['-a\n\nNone', '-a\n'],
      ['None\n\n### C\n\n- a', '\n### C\n\n- a'], ['None\n### C', '### C'],
      ['text\nNone', null], ['None\ntext', null], ['Text\n\nNone\n\nMore', 'Text\n\n\nMore'],
      ['A\n\nNone\n\nNone', 'A\n\n'], ['Text.\n\n_None._', 'Text.\n'],
      ['**Q:**\n\nNone', null], ['Q?\n\nNone', null], ['Q?\n\nNone yet.', 'Q?\n'], ['Q:\n\n(None yet)', 'Q:\n'],
      ['<!-- - a -->\n\nNone', '<!-- - a -->\n'],
    ]) {
      test(`${JSON.stringify(body)} ${expected === null ? 'stays' : `-> ${JSON.stringify(expected)}`}`, () => {
        assert.strictEqual(stripPlaceholderLines(body), expected ?? body);
      });
    }
  });

  const nothingDone = (content, field, reason, data = {}) => ({ content, updated: [], skipped: [{ field, reason }], data });

  describe('appendStateEntry', () => {
    const append = (content, target, entry, more = {}) => appendStateEntry(content, { op: 'append-entry', target, entry, ...more });
    const added = (content, updated, lines, data = {}, more = {}) =>
      ({ content, updated, skipped: [], data, entry: { lines, by: lines[0] }, ...more });
    const risks = { heading: 'Risks', level: 3, within: 'Project' };
    for (const [name, before, target, entry, more, expected] of [
      ['an entry of two lines, between frontmatter and a later section',
        FM + doc('# S', '', '## Decisions', '', '- old', ...NOTES), decisions, '- new\n  more', {},
        added(FM + doc('# S', '', '## Decisions', '', '- old', '- new', '  more', ...NOTES), ['Decisions'], ['- new', '  more'])],
      ['a placeholder before a later section', doc('## Blockers', '', 'None yet.', ...NOTES), blockers, '- n', {},
        added(doc('## Blockers', '', '- n', ...NOTES), ['Blockers'], ['- n'])],
      ['a duplicate, not asked to skip it', doc('## Decisions', '', '- a'), decisions, '- a', {},
        added(doc('## Decisions', '', '- a', '- a'), ['Decisions'], ['- a'])],
      ['a new entry, asked to skip a duplicate', doc('## Decisions', '', '- a'), decisions, '- b', { ifPresent: 'skip' },
        added(doc('## Decisions', '', '- a', '- b'), ['Decisions'], ['- b'])],
      ['the same line in another section is no duplicate', doc('## Decisions', '', '- a', '', '## Notes', '', '- b'), decisions,
        '- b', { ifPresent: 'skip' },
        added(doc('## Decisions', '', '- a', '- b', '', '## Notes', '', '- b'), ['Decisions'], ['- b'])],
      ['a named section is created at level 2', doc('# S'), { heading: 'Risks' }, '- r', { create: true },
        added(doc('# S', '', '## Risks', '', '- r'), ['Risks'], ['- r'], { created: true })],
      ['a subsection goes to the end of its parent, before the next section', FM + doc('## Project', '', 'Text', ...NOTES),
        risks, '- r\n  s', { create: true },
        added(FM + doc('## Project', '', 'Text', '', '### Risks', '', '- r', '  s', ...NOTES), ['Risks'], ['- r', '  s'],
          { subsectionCreated: true })],
      ['a subsection of an empty parent', doc('## Project', ...NOTES), risks, '- r', { create: true },
        added(doc('## Project', '### Risks', '', '- r', ...NOTES), ['Risks'], ['- r'], { subsectionCreated: true })],
      ['no section, by name', doc('# S'), { heading: 'Risks' }, '- r', {}, nothingDone(doc('# S'), 'Risks', 'no_section')],
      ['no section, session', doc('# S'), session, '- r', {}, nothingDone(doc('# S'), 'Session', 'no_section')],
      ['no section, blockers', doc('# S'), blockers, '- r', {}, nothingDone(doc('# S'), 'Blockers/Concerns', 'no_section')],
      ['into a fence that never closes -> unreadable', doc('## Decisions', '', '```', 'x'), decisions, '- n', {},
        added(doc('## Decisions', '', '```', 'x', '- n'), ['Decisions'], ['- n'], {}, { unreadable: true })],
      ['a new section behind such a fence -> unreadable', doc('# S', '', '```', 'x'), decisions, '- n', { create: true },
        added(doc('# S', '', '```', 'x', '', '## Decisions', '', '- n'), [], ['- n'], { created: true }, { unreadable: true })],
      ['such a fence only in a later section -> readable', doc('## Decisions', '', '- a', '', '## Notes', '', '```', 'x'),
        decisions, '- n', {},
        added(doc('## Decisions', '', '- a', '- n', '', '## Notes', '', '```', 'x'), ['Decisions'], ['- n'])],
      ['after a closed fence -> readable', doc('## Decisions', '', '```', 'x', '```'), decisions, '- n', {},
        added(doc('## Decisions', '', '```', 'x', '```', '- n'), ['Decisions'], ['- n'])],
    ]) {
      test(name, () => assert.deepStrictEqual(append(before, target, entry, more), expected));
    }

    test('a CRLF entry is reported line by line, without the CR', () => {
      assert.deepStrictEqual(append(doc('## Decisions', '', '- old'), decisions, '- new\r\n  more').entry,
        { lines: ['- new', '  more'], by: '- new' });
    });
  });

  describe('removeStateEntries', () => {
    const remove = (content, target, containing) => removeStateEntries(content, { op: 'remove-entries', target, containing });
    const removed = (content, heading) => ({ content, updated: [heading], skipped: [], data: { sectionFound: true, matched: true } });
    // `after` null: nothing matches, and the file stays.
    for (const [name, before, containing, after] of [
      ['the entry in the middle', ['- a', '- foo', '- b'], 'foo', ['- a', '- b']],
      ['the only entry leaves None', ['- foo'], 'foo', ['None']],
      ['a pasted bullet and other letter case', ['- Foo bar', '- b'], '- foo BAR', ['- b']],
      ['a pasted bullet of another kind, padded', ['- foo', '- b'], '*  foo ', ['- b']],
      ['every bullet kind, every match', ['* foo 1', '- b', '+ foo 2'], 'foo', ['- b']],
      ['an empty text matches nothing', ['- a'], '', null],
      ['a bare bullet matches nothing', ['- a'], '- ', null],
      ['a text below the first line matches nothing', ['- a', '  foo', '- b'], 'foo', null],
      ['a nested entry is part of the entry above', ['- a', '  - foo', '- b'], 'foo', null],
      ['a thematic break is no entry', ['- - -', '- b'], '- -', null],
      ['nested lines and a fence go along', ['- foo', '  - kid', '  ```', '  - in', '  ```', '- b'], 'foo', ['- b']],
      ['an unindented line directly below goes along', ['- foo', 'lazy', '- b'], 'foo', ['- b']],
      ['an indented line after a blank goes along', ['- foo', '', '  more', '- b'], 'foo', ['- b']],
      ['an unindented line after a blank stays', ['- foo', '', 'para', '- b'], 'foo', ['', 'para', '- b']],
      ['an indented mark that never closes goes along', ['- foo', '  <!-- x', '- b'], 'foo', ['- b']],
      ['a closed comment indented under it goes along', ['- foo', '  <!--', '  - in', '  -->', '- b'], 'foo', ['- b']],
      ['a closed comment at its own indent stays', ['- foo', '<!--', '- in', '-->', '- b'], 'foo', ['<!--', '- in', '-->', '- b']],
      ['an open mark at its own indent stays', ['- foo', '<!-- x', '- b'], 'foo', ['<!-- x', '- b']],
      ['an indented mark with a close behind a heading stays', ['- foo', '  <!-- x', '', '#### H', '', '-->', '- b'], 'foo',
        ['  <!-- x', '', '#### H', '', '-->', '- b']],
      ['a close mark alone ends it', ['- foo', '-->', '- b'], 'foo', ['-->', '- b']],
      ['an indented quote goes along', ['- foo', '  > quoted', '- b'], 'foo', ['- b']],
      ['a thematic break ends it', ['- foo', '---', '- b'], 'foo', ['---', '- b']],
      ['a list from 1 ends it and is an entry', ['- foo', '1. one'], 'foo', ['1. one']],
      ['a heading ends it', ['- foo', '#### Sub', '', '- s'], 'foo', ['#### Sub', '', '- s']],
      ['a placeholder goes on over an indented line', ['- none yet', '  foo', '- b'], 'none yet', ['- b']],
      ['a placeholder that went on takes nested entries', ['- none yet', '  foo', '  - kid', '- b'], 'none yet', ['- b']],
      ['a placeholder does not go on over an unindented line', ['- none yet', 'foo', '- b'], 'none yet', ['foo', '- b']],
      ['a placeholder ends at a blank line', ['- none', '', '  foo', '- b'], 'none', ['', '  foo', '- b']],
      ['a quote is parted from the entry above', ['- a', '- foo', '> q'], 'foo', ['- a', '', '> q']],
      ['a quote after a fence that went too', ['- a', '- foo', '  ```', '  x', '  ```', '> q'], 'foo', ['- a', '', '> q']],
      ['text after a fence that went is parted from the entry above', ['- a', '- foo', '  ```', '  x', '  ```', 'para'], 'foo',
        ['- a', '', 'para']],
      ['an open mark is parted from the entry above', ['- a', '- foo', '<!-- x'], 'foo', ['- a', '', '<!-- x']],
      ['an entry needs no parting', ['- a', '- foo', '  ```', '  x', '  ```', '- b'], 'foo', ['- a', '- b']],
      ['a table with a row counts as an entry', ['- foo', '', '| A |', '|---|', '| 1 |'], 'foo', ['', '| A |', '|---|', '| 1 |']],
      ['a table without a row does not', ['- foo', '', '| A |', '|---|'], 'foo', ['', '| A |', '|---|', '', 'None']],
      ['a numbered item counts as an entry', ['- foo', '', '2. two'], 'foo', ['', '2. two']],
      ['a thematic break does not', ['- foo', '', '- - -'], 'foo', ['', '- - -', '', 'None']],
      ['None that is there already is not repeated', ['None', '', '- foo'], 'foo', ['None', '']],
      ['None comes after a description', ['About.', '', '- foo'], 'foo', ['About.', '', 'None']],
      ['an entry under a child heading counts', ['- foo', '', '#### Sub', '', '- s'], 'foo', ['', '#### Sub', '', '- s']],
      ['None comes before a child heading', ['- foo', '', '#### Sub', '', 'text'], 'foo', ['None', '', '#### Sub', '', 'text']],
    ]) {
      test(name, () => {
        const content = FM + doc('## Blockers', '', ...before, ...NOTES);
        assert.deepStrictEqual(remove(content, blockers, containing), after === null
          ? nothingDone(content, 'Blockers/Concerns', 'no_match', { sectionFound: true, matched: false })
          : removed(FM + doc('## Blockers', '', ...after, ...NOTES), 'Blockers'));
      });
    }

    test('no None is written into a fence that never closes', () => {
      assert.deepStrictEqual(remove(doc('## Blockers', '', '- foo', '', '```', 'x'), blockers, 'foo'),
        removed(doc('## Blockers', '', '', '```', 'x'), 'Blockers'));
    });

    test('a section given by its heading that is missing', () => {
      assert.deepStrictEqual(remove(doc('# S'), { heading: 'Risks' }, 'foo'),
        nothingDone(doc('# S'), 'Risks', 'no_section', { sectionFound: false, matched: false }));
    });

    test('property: exactly the matching entries go, the text around the section stays, and a second run finds nothing', () => {
      const own = fc.constantFrom([], ['  more'], ['  - foo kid'], ['  ```', '  - foo', '  ```']);
      const entries = fc.array(fc.record({ match: fc.boolean(), own }), { minLength: 1, maxLength: 6 });
      const around = fc.record({ head: fc.constantFrom('', FM, '# S\n\n', `${FM}## Decisions\n\n- foo\n\n`), tail: fc.constantFrom('', '\n## Notes\n\n- foo\n') });
      fc.assert(fc.property(entries, around, (list, { head, tail }) => {
        const lines = (e, i) => [`- ${e.match ? 'foo' : 'keep'} ${i}`, ...e.own];
        const kept = list.flatMap((e, i) => (e.match ? [] : lines(e, i)));
        const whole = (body) => head + doc('## Blockers', '', ...body) + tail;
        const first = remove(whole(list.flatMap(lines)), blockers, 'foo');
        assert.strictEqual(first.content, whole(kept.length > 0 ? kept : ['None']));
        assert.strictEqual(first.data.matched, list.some((e) => e.match));
        assert.strictEqual(remove(first.content, blockers, 'foo').data.matched, false);
      }));
    });
  });

  describe('insertStateTableRow', () => {
    const COLUMNS = ['Phase', 'Note'];
    const HEAD = ['| Phase | Note |', '|---|---|'];
    const NEW_TABLE = ['| Phase | Note |', '|-------|------|', '| 2 | new |'];
    const insert = (content, more = {}) => insertStateTableRow(content,
      { op: 'insert-table-row', target: decisions, columns: COLUMNS, cells: ['2', 'new'], ...more });
    const added = (content, updated, lines, data = {}, more = {}) =>
      ({ content, updated, skipped: [], data, entry: { lines, by: lines[lines.length - 1] }, ...more });
    const section = (...lines) => FM + doc('## Decisions', '', ...lines, ...NOTES);

    for (const [name, before, after] of [
      ['after the last row, before a later section', [...HEAD, '| 1 | a |'], [...HEAD, '| 1 | a |', '| 2 | new |']],
      ['after ragged rows, before the text below', [...HEAD, '| 1 | a |', '| 2 |', '| 3 | c | d |', '', 'tail'],
        [...HEAD, '| 1 | a |', '| 2 |', '| 3 | c | d |', '| 2 | new |', '', 'tail']],
      ['into the second table, the one with these columns', ['| X | Y |', '|---|---|', '| 9 | 9 |', '', ...HEAD, '| 1 | a |'],
        ['| X | Y |', '|---|---|', '| 9 | 9 |', '', ...HEAD, '| 1 | a |', '| 2 | new |']],
      ['other case and padding in the header', ['|  PHASE | note |', '| :-- | --: |', '| 1 | a |'],
        ['|  PHASE | note |', '| :-- | --: |', '| 1 | a |', '| 2 | new |']],
      ['an empty table', HEAD, [...HEAD, '| 2 | new |']],
      ['an empty table with None directly below', [...HEAD, 'None'], [...HEAD, '| 2 | new |']],
      ['an empty table with other text below keeps it', [...HEAD, '', 'Some text'], [...HEAD, '| 2 | new |', '', 'Some text']],
      ['None below a table with rows stays', [...HEAD, '| 1 | a |', '', 'None'], [...HEAD, '| 1 | a |', '| 2 | new |', '', 'None']],
    ]) {
      test(name, () => assert.deepStrictEqual(insert(section(...before)), added(section(...after), ['Decisions'], ['| 2 | new |'])));
    }

    // Not a table of these columns: a new one is added below, and the old lines stay.
    for (const [name, lines] of [
      ['one column more', ['| Phase | Note | Z |', '|---|---|---|']],
      ['another column name', ['| Phase | Other |', '|---|---|']],
      ['a header without a delimiter row', ['| Phase | Note |', '| 1 | a |']],
      ['a delimiter row of another width', ['| Phase | Note |', '|---|']],
    ]) {
      test(`a new table beside ${name}`, () => {
        const result = insert(section(...lines));
        assert.deepStrictEqual(result, added(section(...lines, ...NEW_TABLE, ''), ['Decisions'], NEW_TABLE));
      });
    }

    test('a new table with a title reports the title as added', () => {
      assert.deepStrictEqual(insert(section('Intro'), { title: 'Log' }),
        added(section('Intro', 'Log', '', ...NEW_TABLE, ''), ['Decisions'], ['Log', ...NEW_TABLE]));
    });

    test('a new table takes the CRLF of its section', () => {
      const crlf = (...lines) => doc(...lines).replace(/\n/g, '\r\n');
      assert.strictEqual(insert(crlf('## Decisions', '', 'Intro', '', '## Notes')).content,
        crlf('## Decisions', '', 'Intro', ...NEW_TABLE, '', '', '## Notes'));
    });

    test('line breaks in a cell become spaces', () => {
      const result = insert(section(...HEAD), { cells: ['2', 'a\nb\u2028c\rd'] });
      assert.deepStrictEqual(result, added(section(...HEAD, '| 2 | a b c d |'), ['Decisions'], ['| 2 | a b c d |']));
    });

    test('a missing section is created under its name, or reported', () => {
      for (const [target, name] of [[{ heading: 'Log' }, 'Log'], [blockers, 'Blockers/Concerns']]) {
        assert.deepStrictEqual(insert(doc('# S'), { target, create: true }),
          added(doc('# S', '', `## ${name}`, '', ...NEW_TABLE), [name], NEW_TABLE, { created: true }));
        assert.deepStrictEqual(insert(doc('# S'), { target }), nothingDone(doc('# S'), name, 'no_section'));
      }
    });

    test('a table behind a fence that never closes is unreadable, a row before one is not', () => {
      assert.deepStrictEqual(insert(doc('# S', '', '```', 'x'), { create: true }),
        added(doc('# S', '', '```', 'x', '', '## Decisions', '', ...NEW_TABLE), [], NEW_TABLE, { created: true }, { unreadable: true }));
      assert.deepStrictEqual(insert(doc('## Decisions', '', '```', 'x')),
        added(doc('## Decisions', '', '```', 'x', ...NEW_TABLE, ''), ['Decisions'], NEW_TABLE, {}, { unreadable: true }));
      assert.deepStrictEqual(insert(doc('## Decisions', '', ...HEAD, '| 1 | a |', '', '```', 'x')),
        added(doc('## Decisions', '', ...HEAD, '| 1 | a |', '| 2 | new |', '', '```', 'x'), ['Decisions'], ['| 2 | new |']));
    });
  });

  describe('a missing section is created where the next call finds it (#7896, #7899)', () => {
    const ENTRY = { text: ['- r'], again: ['- r', '- r'], by: '- r',
      run: (content, target) => appendStateEntry(content, { op: 'append-entry', target, entry: '- r', create: true }) };
    const TABLE = { text: ['| A |', '|---|', '| 1 |'], again: ['| A |', '|---|', '| 1 |', '| 1 |'], by: '| 1 |',
      run: (content, target) => insertStateTableRow(content,
        { op: 'insert-table-row', target, columns: ['A'], cells: ['1'], create: true }) };
    const withParent = FM + doc('# S', '', '## Project', '', 'Text', ...NOTES);
    const inParent = (heading) => (text) => FM + doc('# S', '', '## Project', '', 'Text', '', heading, '', ...text, ...NOTES);
    const atEnd = (...headings) => (text) => withParent + doc('', ...headings.flatMap((h) => [h, '']), ...text);
    const risks = (more) => ({ heading: 'Risks', ...more });

    for (const [kind, { text, again, by, run }] of [['an entry', ENTRY], ['a table row', TABLE]]) {
      for (const [name, before, target, after, data] of [
        ['a parent that exists, no level', withParent, risks({ within: 'Project' }), inParent('### Risks'), { subsectionCreated: true }],
        ['a parent that exists, level 3', withParent, risks({ within: 'Project', level: 3 }), inParent('### Risks'), { subsectionCreated: true }],
        ['a parent that is missing, no level', withParent, risks({ within: 'Plan' }), atEnd('## Plan', '### Risks'),
          { created: true, subsectionCreated: true }],
        ['a parent that is missing, level 2', withParent, risks({ within: 'Plan', level: 2 }), atEnd('# Plan', '## Risks'),
          { created: true, subsectionCreated: true }],
        ['a parent of that name at another level, level 4', withParent, risks({ within: 'Project', level: 4 }),
          atEnd('### Project', '#### Risks'), { created: true, subsectionCreated: true }],
        ['a parent on the last line, without a final line break', '# S\n\n## Project', risks({ within: 'Project' }),
          (body) => doc('# S', '', '## Project', '### Risks', '', ...body), { subsectionCreated: true }],
        ['a parent written with other inner whitespace', doc('## Road  Map', '', 'Text', ...NOTES), risks({ within: 'Road Map' }),
          (body) => doc('## Road  Map', '', 'Text', '', '### Risks', '', ...body, ...NOTES), { subsectionCreated: true }],
        ['no parent, no level', withParent, risks(), atEnd('## Risks'), { created: true }],
        ...[1, 2, 3, 6].map((level) => [`no parent, level ${level}`, withParent, risks({ level }),
          atEnd(`${'#'.repeat(level)} Risks`), { created: true }]),
      ]) {
        test(`${kind}: ${name}`, () => {
          const first = run(before, target);
          assert.deepStrictEqual(first,
            { content: after(text), updated: ['Risks'], skipped: [], data, entry: { lines: text, by } });
          assert.strictEqual(run(first.content, target).content, after(again));
        });
      }
    }

    test('a target at level 1 with a parent creates nothing', () => {
      for (const { run } of [ENTRY, TABLE]) {
        assert.deepStrictEqual(run(withParent, risks({ within: 'Project', level: 1 })), nothingDone(withParent, 'Risks', 'no_section'));
      }
    });

    test('the text of an entry is written as it is, CRLF included', () => {
      for (const more of [{}, { within: 'Project' }, { within: 'Plan' }]) {
        const { content, entry } = appendStateEntry(withParent,
          { op: 'append-entry', target: risks(more), entry: '- r\r\n  s', create: true });
        assert.ok(content.includes('Risks\n\n- r\r\n  s\n'), JSON.stringify(content));
        assert.deepStrictEqual(entry, { lines: ['- r', '  s'], by: '- r' });
      }
    });

    test('property: a created section is found again, and the text that was there stays', () => {
      const place = fc.oneof(
        fc.record({ level: fc.constantFrom(undefined, 1, 2, 3, 4, 5, 6) }),
        fc.record({ within: fc.constantFrom('Project', 'Notes', 'Plan', 'Road Map'), level: fc.constantFrom(undefined, 2, 3, 4, 5, 6) }),
      );
      const before = fc.constantFrom('', FM, '# S\n', withParent, doc('### Project', '', 'Text', '', '### Notes'),
        '# S\n\n## Project', `${FM}### Notes`, doc('## Road  Map', '', 'Text', '', '## Project'));
      fc.assert(fc.property(fc.constantFrom(ENTRY, TABLE), before, place, ({ text, again, run }, content, more) => {
        const target = risks(more);
        const first = run(content, target);
        assert.deepStrictEqual(first.updated, ['Risks']);
        assert.strictEqual(resolveStateSection(first.content.slice(content.startsWith(FM) ? FM.length : 0), target).level,
          more.level ?? (more.within === undefined ? 2 : 3));
        const kept = content.split('\n').filter((line) => line !== '');
        assert.deepStrictEqual(first.content.split('\n').filter((line) => kept.includes(line)).slice(0, kept.length).sort(), [...kept].sort());
        assert.strictEqual(run(first.content, target).content, first.content.replace(text.join('\n'), again.join('\n')));
      }));
    });
  });

  describe('isStateTemplateDefault', () => {
    test('the Status list, handler values and older ones', () => {
      assert.deepStrictEqual(KNOWN_TEMPLATE_DEFAULTS.Status, [
        'Ready to execute', 'Phase complete — ready for verification', 'Ready to plan', 'Defining requirements', 'Planning complete',
        'Executing', 'In progress', 'Planning', 'Verifying', 'Completed', 'Done', 'Active', 'Paused', 'unknown',
      ]);
    });

    for (const [field, value, expected] of [
      ['Status', ' Executing ', true], ['STATUS', 'paused', true], ['Resume File', ' none ', true],
      ['Status', 'Executing phase AUTH', true], ['Status', 'Planning Phase 11-01', true],
      ['Status', 'Verifying Phase 11-01', true], ['Status', 'Phase AB-29 complete', true],
      // A plain number may be followed by more text; another id may not.
      ['Status', 'Executing Phase 5 now', true], ['Status', 'Executing Phase X now', false],
      ['Status', 'Planning Phase 5 now', true], ['Status', 'Verifying Phase 5 now', true],
      ['Status', 'Phase 3 complete, late', true], ['Status', 'Phase complete — x', true],
      ['Status', 'The Phase complete', false], ['Status', 'Now Executing Phase 5', false],
      ['Status', 'Complete', true], ['Status', 'Complete✓', true], ['Status', 'complete ✅ ', true],
      ['Status', 'Complete ☑', true], ['Status', 'Complete ✔', true], ['Status', 'Complete ✗', false], ['Status', 'Not Complete', false],
      ['Status', false, false], ['Status', 0, false],
      ['Last Activity', ' 2026-12-29 ', true], ['Last Activity', '2026-12-29 - prose', false],
      ['Last Activity', 'x2026-12-29', false], ['Last Activity', '2026-12-2', false], ['Last Activity', 'Executing Phase 5', false],
      ['Resume File', '2026-12-29', false], ['Resume File', 'Executing Phase 5', false], ['Phase', 'Executing', false],
    ]) {
      test(`${field}: ${JSON.stringify(value)} -> ${expected}`, () => {
        assert.strictEqual(isStateTemplateDefault(field, value), expected);
      });
    }
  });
});
