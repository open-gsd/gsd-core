'use strict';

// docs-guard-exempt: names its ADR contract in comments only; the reads it spells are fixture source text.

/**
 * Tests for the STATE.md write-path anti-divergence drift guard
 * (epic #3408, issue #3468, ADR-3408 Decision 5; SHRUNK per ADR-3473 §8.6,
 * issue #3871) — `scripts/lint-state-write-path-drift.cjs`.
 *
 * Design contract: docs/adr/3408-state-write-path-preservation.md (§8.1/§8.2/§8.3)
 *                   docs/adr/3473-enforcement-by-construction.md (§8.6)
 *
 * The guard covers five axes, each backed by its own exported pure function
 * and each terminal (every finding carries its own `reason` — there is no
 * ratchet and nothing here reads a baseline file): `findPolicyDispatchDrift`/
 * `findUnimplementedPolicies` (Axis 1, policy dispatch), `findRawStateWrites`
 * (Axis 2, a raw `fs.writeFileSync` against the state path),
 * `findUnstrippedContentWrites` (Axis 3, a frontmatter-shaped body write),
 * `findPromptSeamUses` (Axis 4, prompt-layer prose shelling out to a
 * write-side command), and `findCompositionBypasses` (Axis 5, a direct
 * `syncStateFrontmatter`/`applyPostSyncPreservation` call outside their
 * owner). ADR-3473 §8.6 retired one prior axis's `writeStateMd(` arm and the
 * ratchet/retired-baseline machinery that backed it, once `writeStateMd`'s
 * third parameter started requiring a `StateTransaction` the type system
 * names; issue #3871 review kept that axis's OTHER arm (now
 * `findCompositionBypasses`) because the type system gates only
 * `writeStateMd`'s parameter, not a call site that never goes through
 * `writeStateMd` at all — that arm was made terminal too.
 *
 * Sections D and E drive each pure function directly with in-memory
 * fixtures — no temp tree needed, mirroring
 * tests/state-field-drift.test.cjs's own house pattern. Section F instead
 * drives the real CLI entry point, via the guard's `--root <dir>` flag
 * (`collect(root)` takes a matching parameter, default `REPO_ROOT`, so every
 * existing invocation — `npm run lint:ci` included — is unaffected): this is
 * what lets a real-tree fixture run inside a disposable `createTempDir()`
 * tree instead of ever mutating this repository's own `src/`, where a
 * planted fixture would be visible to any concurrent `tsc`/`npm run
 * build:lib`/`npm run lint`/another guard invocation, and would survive as
 * build-breaking debris if the process were killed before `t.after` ran. D1
 * is the one exception among the fixture-driven rows: it asserts the real
 * repo's own `src/` and prompt layer are clean, so it runs through the CLI's
 * `--json` output against the real `REPO_ROOT` with no `--root` override.
 *
 * Fixtures use array `.join('\n')`, never an indented template literal —
 * indentation bleed would shift every asserted line number.
 *
 * Assertions compare the frozen `REASON` enum values and the `--json`/pure
 * function return shapes only — never a substring/regex match on the human
 * formatter's prose (CONTRIBUTING.md, "Prohibited: Raw Text Matching on Test
 * Outputs").
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runNode } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const guard = require('../scripts/lint-state-write-path-drift.cjs');
const {
  REASON,
  findPromptSeamUses,
  findPolicyDispatchDrift,
  findUnstrippedContentWrites,
  findRawStateWrites,
  findCompositionBypasses,
  targetsStatePath,
  EXECUTOR_FILE,
  SEAM_OWNER_FILE,
  SEAM_OWNER_EXEMPT_FUNCTIONS,
  REPO_ROOT,
} = guard;

const GUARD_PATH = path.join(REPO_ROOT, 'scripts', 'lint-state-write-path-drift.cjs');

// A synthetic, non-executor consumer file — never a real repo path — used
// wherever a row does not specifically need EXECUTOR_FILE behavior.
const OTHER_FILE = 'src/example-consumer.cts';

// ─── D1: the real tree, through the CLI's --json contract ─────────────────

describe('D1 — the real tree', () => {
  test('guard: clean tree passes', () => {
    const result = runNode([GUARD_PATH, '--json'], { cwd: REPO_ROOT });
    assert.strictEqual(result.outcome, 'exited');
    const body = JSON.parse(result.stdout);
    assert.strictEqual(body.ok, true);
    assert.deepStrictEqual(body.findings, []);
    assert.strictEqual(result.exitCode, 0);
  });
});

// ─── D8: comments are not drift (composition-bypass shape) ────────────────

describe('D8 — comments are not drift', () => {
  test('guard: comments are not drift', () => {
    const text = [
      '// syncStateFrontmatter(content, cwd);',
      '/**',
      ' * applyPostSyncPreservation(originalContent, content, synced, statePath, options);',
      ' */',
      'function noop() {}',
    ].join('\n');

    // ADR-3180 Amendment 3's recorded false positive: a `//` line comment
    // and a `/* */` block comment both carrying the exact call text must
    // stay silent — both are blanked by `stripComments` before the seam-call
    // regex ever runs.
    assert.deepStrictEqual(findCompositionBypasses(OTHER_FILE, text), []);
  });
});

// ─── D9/D10: the owner-file exemption is function-scoped, not file-scoped ──

describe('D9 — owner functions are exempt', () => {
  test('guard: owner functions are exempt', () => {
    // `syncAndPreserveStateMd` is the sole legitimate place
    // `syncStateFrontmatter(` and `applyPostSyncPreservation(` appear
    // together (the composition every OTHER caller routes through).
    assert.ok(SEAM_OWNER_EXEMPT_FUNCTIONS.includes('syncAndPreserveStateMd'));

    const text = [
      'function syncAndPreserveStateMd(originalContent, transformedContent, statePath, cwd, options) {',
      '  const synced = syncStateFrontmatter(transformedContent, cwd, options.authoritativeFm);',
      '  return applyPostSyncPreservation(originalContent, transformedContent, synced, statePath, options);',
      '}',
    ].join('\n');

    // The seam's own internal plumbing (the one owned composition —
    // sync then post-sync preservation) is not a bypass.
    assert.deepStrictEqual(findCompositionBypasses(SEAM_OWNER_FILE, text), []);
  });

  test('guard: writeStateMd is also exempt — its own sanctioned direct syncStateFrontmatter call is not a bypass', () => {
    assert.ok(SEAM_OWNER_EXEMPT_FUNCTIONS.includes('writeStateMd'));

    const text = [
      'function writeStateMd(statePath, content, transaction, cwd, clock) {',
      "  const synced = syncStateFrontmatter(content, cwd, undefined, transaction.kind === 'rebuild');",
      '  platformWriteSync(statePath, synced);',
      '}',
    ].join('\n');

    assert.deepStrictEqual(findCompositionBypasses(SEAM_OWNER_FILE, text), []);
  });
});

describe('D10 — the owner file is not exempt', () => {
  test('guard: the owner file is not exempt', () => {
    // ADR-3408 Decision 5's named gaming route: a whole-FILE exemption on
    // the owner is exactly how getMilestoneInfo stayed invisible to an
    // earlier drift guard. A call inside any OTHER function in state.cts —
    // not one of SEAM_OWNER_EXEMPT_FUNCTIONS — must still be caught.
    const text = [
      'function patchCore(cwd) {',
      '  const modified = compute();',
      '  const synced = syncStateFrontmatter(modified, cwd);',
      '  return synced;',
      '}',
    ].join('\n');

    const out = findCompositionBypasses(SEAM_OWNER_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].reason, REASON.COMPOSITION_BYPASS);
    assert.strictEqual(out[0].line, 3);
  });
});

// ─── D12: CRLF is scanned identically to LF ────────────────────────────────

describe('D12 — CRLF is scanned identically', () => {
  test('guard: CRLF is scanned identically', () => {
    const lfText = [
      'function cmdSomethingElse(cwd) {',
      '  const synced = syncStateFrontmatter(modified, cwd);',
      '}',
    ].join('\n');
    const crlfText = lfText.split('\n').join('\r\n');

    const lfOut = findCompositionBypasses(OTHER_FILE, lfText);
    const crlfOut = findCompositionBypasses(OTHER_FILE, crlfText);

    assert.strictEqual(crlfOut.length, 1);
    const strip = (arr) => arr.map(({ line, symbol, source }) => ({ line, symbol, source }));
    assert.deepStrictEqual(strip(crlfOut), strip(lfOut));
    // A stray trailing \r surviving into the reported source (the repo's
    // documented \n-only-regex bug class) would show up here as a
    // sanitized `\x0d` escape — it must not.
    assert.strictEqual(crlfOut[0].source, 'const synced = syncStateFrontmatter(modified, cwd);');
  });
});

// ─── E1/E2 (Phase 2 / #3469, RETAINED per issue #3871): the composition-pair
// re-assembly shape itself, and the legitimate single-call composition ─────

describe('E1 — a re-assembled composition at a new call site is detected', () => {
  test('guard: a call site invoking syncStateFrontmatter and applyPostSyncPreservation directly (bypassing syncAndPreserveStateMd) is caught on BOTH calls', () => {
    // Finding 3's exact shape (ADR-3408 Amendment 2): every step calls an
    // owner, so neither call alone is undeclared — but assembling the PAIR
    // at a call site outside the seam composition is the re-derivation §8.3
    // forbids by name. Synthetic: the real instance of this shape
    // (cmdPhaseComplete's pre-#3469 adapter) was fixed by that phase.
    const text = [
      'function cmdReassembledAdapter(cwd, statePath, stateContent) {',
      '  let synced = syncStateFrontmatter(stateContent, cwd, authoritativeFm);',
      '  synced = applyPostSyncPreservation(originalStateContent, stateContent, synced, statePath, options);',
      '  return synced;',
      '}',
    ].join('\n');

    const out = findCompositionBypasses(OTHER_FILE, text);
    assert.strictEqual(out.length, 2, 'both re-assembled stages must be caught, not just one');
    assert.deepStrictEqual(out.map((f) => f.symbol).sort(), ['applyPostSyncPreservation', 'syncStateFrontmatter']);
    assert.ok(out.every((f) => f.reason === REASON.COMPOSITION_BYPASS));
  });
});

describe('E2 — a legitimate single call to the composition is not detected', () => {
  test('guard: calling syncAndPreserveStateMd (the ONE write-seam composition) is not a bypass', () => {
    // Verbatim shape from a real caller of the composition (e.g.
    // milestone.cts's cmdMilestoneComplete) — a single call to the owned
    // composition function, never to its two internal stages directly.
    const text = [
      '      const finalContent = syncAndPreserveStateMd(',
      '        originalStateContent,',
      '        result.content,',
      '        statePath,',
      '        cwd,',
      '        {',
      '          resync: true,',
      '          authoritativeFm: Object.keys(authoritativeFm).length > 0 ? authoritativeFm : undefined,',
      '          divergedFields,',
      '        },',
      '      );',
    ].join('\n');

    assert.deepStrictEqual(findCompositionBypasses(OTHER_FILE, text), []);
  });
});

// ─── D11: the prompt layer is in the scan surface ──────────────────────────

describe('D11 — the prompt layer is in the scan surface', () => {
  const PROMPT_FILE = 'gsd-core/workflows/example-workflow.md';

  test('guard: the prompt layer is in the scan surface', () => {
    const text = [
      '# Example workflow',
      '',
      'Run gsd-tools state.patch --field status --value done to record completion directly.',
    ].join('\n');

    const out = findPromptSeamUses(PROMPT_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].line, 3);
    assert.strictEqual(out[0].reason, REASON.PROMPT_LAYER_STATE_WRITE);
    assert.strictEqual(out[0].symbol, 'prompt-layer-state-write');
  });

  test('control: the same candidate wrapped in backticks is a mention, not an invocation, and is not reported', () => {
    // Proves the detection above is genuinely exercising the code-span
    // exclusion, not merely that the fixture happens to score zero.
    const text = 'Documentation only: `gsd-tools state.patch --field status --value done`.';
    assert.deepStrictEqual(findPromptSeamUses(PROMPT_FILE, text), []);
  });
});

// ─── D14: field-name-keyed BRANCH comparisons (not just CALLS) ────────────
// #3468: `applyPreserveIfPlaceholder` shipped a `field !== 'milestone_name'`
// branch — a field-name-keyed dispatch that routed around
// `getFieldClassification` entirely, so `FIELD_NAME_DISPATCH_RE` (which only
// matches the CALL shape) reported zero violations while the branch shape
// sat in the executor undetected. This section drives the widened detector
// directly against in-memory fixtures, mirroring D2's own "guard: does the
// pure function itself report" pattern.

describe('D14 — field-name-keyed branch comparisons are caught', () => {
  test('guard: field !== literal is reported as FIELD_NAME_DISPATCH', () => {
    const text = [
      'function applyPreserveIfPlaceholder(field, cls, ctx) {',
      "  if (field !== 'milestone_name') return;",
      '}',
    ].join('\n');

    const out = findPolicyDispatchDrift(EXECUTOR_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].reason, REASON.FIELD_NAME_DISPATCH);
    assert.strictEqual(out[0].line, 2);
    assert.strictEqual(out[0].field, 'milestone_name');
  });

  test('guard: field === literal is reported as FIELD_NAME_DISPATCH', () => {
    const text = [
      'function applyPreserveWhenUnchanged(field, cls, ctx) {',
      "  if (field === 'status') return;",
      '}',
    ].join('\n');

    const out = findPolicyDispatchDrift(EXECUTOR_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].reason, REASON.FIELD_NAME_DISPATCH);
    assert.strictEqual(out[0].line, 2);
    assert.strictEqual(out[0].field, 'status');
  });

  test('guard: the reversed literal === field is reported as FIELD_NAME_DISPATCH', () => {
    const text = [
      'function applyPreserveIfPlaceholder(field, cls, ctx) {',
      "  if ('milestone' === field) return;",
      '}',
    ].join('\n');

    const out = findPolicyDispatchDrift(EXECUTOR_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].reason, REASON.FIELD_NAME_DISPATCH);
    assert.strictEqual(out[0].line, 2);
    assert.strictEqual(out[0].field, 'milestone');
  });

  test('control: preservation === literal (the CORRECT policy-dispatch shape) is NOT reported', () => {
    const text = [
      'function applyPreserveAlways(field, cls, ctx) {',
      "  if (cls.preservation === 'preserve-always') return;",
      '}',
    ].join('\n');

    assert.deepStrictEqual(findPolicyDispatchDrift(EXECUTOR_FILE, text), []);
  });

  test('control: an unrelated variable compared to a literal is NOT reported', () => {
    const text = [
      'function helper(status, cls, ctx) {',
      "  if (status !== 'unknown') return;",
      '}',
    ].join('\n');

    assert.deepStrictEqual(findPolicyDispatchDrift(EXECUTOR_FILE, text), []);
  });

  test('control: bracket-indexed field access (ctx.postFm[field]) compared to a non-literal is NOT reported', () => {
    const text = [
      'function applyPreserveWhenUnchanged(field, cls, ctx) {',
      '  if (ctx.postFm[field] === snapshot) return;',
      '}',
    ].join('\n');

    assert.deepStrictEqual(findPolicyDispatchDrift(EXECUTOR_FILE, text), []);
  });
});

// ─── D15: `file` (and other attacker-derived fields) are sanitized AT
// CONSTRUCTION, not just by the human formatter ─────────────────────────────
// Security review finding: a repo can legally track a filename containing C1
// control bytes or bidi-override codepoints — exactly as attacker-controlled
// on a fork PR as the `source` fragment this guard already sanitized before
// this fix. Before this fix `file` reached `--json` stdout unsanitized —
// only the human formatter wrapped it. A finding's `file` (and any other
// attacker-derived field, like `field`) must come back escaped from the
// FINDER itself, so every consumer (human, `--json`) inherits the
// sanitization uniformly.
//
// The two attack codepoints are built via `String.fromCharCode` rather than
// embedded as literal bytes, so this test file's own source never carries a
// live control/bidi codepoint on disk.

describe('D15 — file (and field) values are sanitized at construction', () => {
  const RLO = String.fromCharCode(0x202e); // RIGHT-TO-LEFT OVERRIDE (bidi)
  const C1_CSI = String.fromCharCode(0x9b); // C1 CONTROL: CSI
  const ATTACK_FILE = `src/evil${RLO}${C1_CSI}name.cts`;
  const ESCAPED_FILE = 'src/evil\\u202e\\x9bname.cts';

  test('findRawStateWrites: an attacker-controlled filename comes back escaped', () => {
    const text = ['function cmdSomethingElse(cwd) {', '  fs.writeFileSync(statePath, modified);', '}'].join('\n');

    const out = findRawStateWrites(ATTACK_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].file, ESCAPED_FILE);
    // Neither raw attack codepoint survives in the finding at all — this is
    // exactly what reaches `--json` stdout verbatim (JSON.stringify
    // neutralizes C0 but NOT C1 or bidi codepoints, which is why
    // construction-time escaping — not JSON.stringify — is load-bearing).
    assert.ok(!out[0].file.includes(RLO));
    assert.ok(!out[0].file.includes(C1_CSI));
  });

  test('findPromptSeamUses: an attacker-controlled filename comes back escaped', () => {
    const text = 'Run gsd-tools state.patch --field status --value done to record completion directly.';

    const out = findPromptSeamUses(ATTACK_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].file, ESCAPED_FILE);
    assert.ok(!out[0].file.includes(RLO));
    assert.ok(!out[0].file.includes(C1_CSI));
  });

  test('findPolicyDispatchDrift: filename AND the field literal are both escaped', () => {
    const text = ["  if (field === 'status" + RLO + C1_CSI + "') return;"].join('\n');

    const out = findPolicyDispatchDrift(ATTACK_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].file, ESCAPED_FILE);
    assert.strictEqual(out[0].field, 'status\\u202e\\x9b');
    assert.ok(!out[0].field.includes(RLO));
    assert.ok(!out[0].field.includes(C1_CSI));
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Section E (Phase 2 / #3469) — ADR-3408 §8.3 Matrix section E: guard rows
// closing Phase 1's declared known gap (Axis 3, §8.3(b)). E1/E2/E6/E7/E8
// (all of which drove the retired `findSeamBypasses`/ratchet machinery) are
// REMOVED along with it, per ADR-3473 §8.6. E3/E4/E5 (the frontmatter-write
// axis ADR-3473 §8.6 did NOT name for removal) are retained.
// ─────────────────────────────────────────────────────────────────────────

describe('E3 — a patchCore-style frontmatter write is detected (closes the Phase 1 declared gap)', () => {
  test('guard: stateReplaceField over unstripped content with a variable field name is caught', () => {
    // The pre-Phase-2 shape #3469 fixed: patchCore ran stateReplaceField
    // over content that was never stripped of frontmatter, letting a
    // lowercase/frontmatter-shaped patch key rewrite the YAML block
    // directly, outside FIELD_CLASSIFICATION.
    const text = [
      'function patchCoreOld(content, intent) {',
      '  let modified = content;',
      '  for (const [field, value] of Object.entries(intent.patches)) {',
      '    const replaced = stateReplaceField(modified, field, value);',
      '    if (replaced !== null) modified = replaced;',
      '  }',
      '  return { content: modified };',
      '}',
    ].join('\n');

    const out = findUnstrippedContentWrites(EXECUTOR_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].reason, REASON.UNSTRIPPED_CONTENT_WRITE);
    assert.strictEqual(out[0].line, 4);
  });
});

describe('E4 — updateCore\'s strip-then-replace is NOT detected', () => {
  test('guard: the real updateCore call site (content stripped first) is not flagged', () => {
    // Verbatim from src/state-transition.cts's real updateCore — the shape
    // Phase 1 measured a naive co-occurrence detector at 29 false positives
    // to 1 true positive against; this is one of the 29.
    const text = [
      'function updateCore(content, intent) {',
      '  const existingFm = extractFrontmatter(content) as Record<string, unknown>;',
      '  const hasFrontmatter = Object.keys(existingFm).length > 0;',
      '  const body = stripFrontmatter(content);',
      '  const result = stateReplaceField(body, intent.field, intent.value);',
      '  if (result === null) {',
      '    return { content, updated: [], data: { updated: false } };',
      '  }',
      '}',
    ].join('\n');

    assert.deepStrictEqual(findUnstrippedContentWrites(EXECUTOR_FILE, text), []);
  });
});

describe('E5 — sectionBody-scoped stateReplaceField calls are NOT detected', () => {
  test('guard: a literal field name against a non-stripFrontmatter-derived section slice is not flagged', () => {
    // Verbatim from src/state-transition.cts's real mutateCurrentPositionFirstTime:
    // sectionBody is a Current-Position section slice (frontmatter-free by
    // construction — it comes from body.slice(...), never from raw content),
    // and the field name is a fixed Title-Case literal that can never
    // collide with a lowercase/snake_case YAML key. One of the ~20 calls
    // Phase 1's naive detector over-reported.
    const text = [
      'function mutateCurrentPositionFirstTime(body, intent, today, updated) {',
      '  const span = locateCurrentPosition(body);',
      '  if (span === null) return body;',
      '  let sectionBody = body.slice(span.start, span.end);',
      '  const phaseLabel = `${intent.phaseNumber} — EXECUTING`;',
      '  if (/^Phase:/m.test(sectionBody)) {',
      '    sectionBody = sectionBody.replace(/^Phase:.*$/m, `Phase: ${phaseLabel}`);',
      '  } else {',
      "    const replaced = stateReplaceField(sectionBody, 'Phase', phaseLabel);",
      '    if (replaced !== null) sectionBody = replaced;',
      '  }',
      '}',
    ].join('\n');

    assert.deepStrictEqual(findUnstrippedContentWrites(EXECUTOR_FILE, text), []);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// F — ADR-3473 §8.6: the raw-write axis (`findRawStateWrites`), and the
// guard's own real CLI entry point proving the shrunk guard can still fail.
// ─────────────────────────────────────────────────────────────────────────

describe('F1 — the raw-write axis: pure function coverage', () => {
  test('guard: fs.writeFileSync against statePath is reported', () => {
    const text = [
      'function bogusRawWrite(statePath, content) {',
      '  fs.writeFileSync(statePath, content);',
      '}',
    ].join('\n');

    const out = findRawStateWrites(OTHER_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].reason, REASON.RAW_STATE_WRITE);
    assert.strictEqual(out[0].line, 2);
    assert.strictEqual(out[0].source, 'fs.writeFileSync(statePath, content);');
  });

  test('guard: fs.writeFileSync against a STATE.md literal is reported', () => {
    const text = [
      'function bogusRawWrite(cwd, content) {',
      "  fs.writeFileSync(path.join(cwd, 'STATE.md'), content);",
      '}',
    ].join('\n');

    const out = findRawStateWrites(OTHER_FILE, text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].reason, REASON.RAW_STATE_WRITE);
  });

  test('control: fs.writeFileSync against an unrelated target is NOT reported', () => {
    const text = ['function writeSomethingElse(otherPath, content) {', '  fs.writeFileSync(otherPath, content);', '}'].join(
      '\n',
    );

    assert.deepStrictEqual(findRawStateWrites(OTHER_FILE, text), []);
  });

  test('control: platformWriteSync (the sanctioned seam) against statePath is NOT reported — a different call, by name', () => {
    // The type/seam this axis exists BESIDE, not instead of: every real
    // STATE.md writer in this codebase calls `platformWriteSync`, never raw
    // `fs.writeFileSync`, against `statePath`. This axis only matches the
    // literal `fs.writeFileSync` call shape.
    const text = ['function realWriter(statePath, content) {', '  platformWriteSync(statePath, content);', '}'].join(
      '\n',
    );

    assert.deepStrictEqual(findRawStateWrites(OTHER_FILE, text), []);
  });

  test('guard: comments are not drift', () => {
    const text = [
      '// fs.writeFileSync(statePath, modified);',
      '/**',
      ' * fs.writeFileSync(statePath, modified);',
      ' */',
      'function noop() {}',
    ].join('\n');

    assert.deepStrictEqual(findRawStateWrites(OTHER_FILE, text), []);
  });

  test('targetsStatePath: bare identifier and STATE.md-literal both match; an unrelated identifier does not', () => {
    assert.ok(targetsStatePath('statePath'));
    assert.ok(targetsStatePath("path.join(cwd, 'STATE.md')"));
    assert.ok(!targetsStatePath('otherPath'));
  });
});

describe('F2 — a guard that cannot fail is not a guard: the real CLI entry point catches a raw write', () => {
  test('CLI: --root <synthetic tree> with fs.writeFileSync(statePath, ...) is reported, without touching the real src/ tree', (t) => {
    // A throwaway tree in an OS temp dir, never inside this repository — the
    // guard's own `--root` flag (default REPO_ROOT, so every OTHER caller of
    // this CLI is unaffected) is what makes this possible without mutating
    // the repo under test. See this file's header for why a real-src/
    // fixture was rejected.
    const tmpRoot = createTempDir('state-write-path-drift-guard-');
    t.after(() => cleanup(tmpRoot));

    const srcDir = path.join(tmpRoot, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const fixtureContent = [
      "import * as fs from 'node:fs';",
      '',
      'function bogusRawWrite(statePath: string, content: string): void {',
      '  fs.writeFileSync(statePath, content);',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(srcDir, 'bogus.cts'), fixtureContent, 'utf8');

    const result = runNode([GUARD_PATH, '--root', tmpRoot, '--json'], { cwd: REPO_ROOT });
    assert.strictEqual(result.outcome, 'exited');
    assert.strictEqual(result.exitCode, 1, 'a real raw write against statePath must fail the CLI, not pass it');

    const body = JSON.parse(result.stdout);
    assert.strictEqual(body.ok, false);
    const finding = body.findings.find((f) => f.file === 'src/bogus.cts');
    assert.ok(finding, 'the planted fixture must appear in --json findings');
    assert.strictEqual(finding.reason, REASON.RAW_STATE_WRITE);
    assert.strictEqual(finding.line, 4);
  });

  test('CLI: --root <a clean synthetic tree> passes, proving --root does not silently widen scope back to REPO_ROOT', (t) => {
    const tmpRoot = createTempDir('state-write-path-drift-guard-clean-');
    t.after(() => cleanup(tmpRoot));

    const srcDir = path.join(tmpRoot, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'clean.cts'), "export const noop = () => 'noop';\n", 'utf8');
    const result = runNode([GUARD_PATH, '--root', tmpRoot, '--json'], { cwd: REPO_ROOT });
    assert.strictEqual(result.outcome, 'exited');
    assert.strictEqual(result.exitCode, 0);
    const body = JSON.parse(result.stdout);
    assert.strictEqual(body.ok, true);
    assert.deepStrictEqual(body.findings, []);
  });
});

describe('F3 — a guard that cannot fail is not a guard: the real CLI entry point catches a composition bypass', () => {
  test('CLI: --root <synthetic tree> with a re-assembled syncStateFrontmatter + applyPostSyncPreservation pair is reported, without touching the real src/ tree', (t) => {
    const tmpRoot = createTempDir('state-write-path-drift-guard-composition-');
    t.after(() => cleanup(tmpRoot));

    const srcDir = path.join(tmpRoot, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const fixtureContent = [
      'function cmdReassembledAdapter(cwd: string, statePath: string, stateContent: string): string {',
      '  let synced = syncStateFrontmatter(stateContent, cwd, authoritativeFm);',
      '  synced = applyPostSyncPreservation(originalStateContent, stateContent, synced, statePath, options);',
      '  return synced;',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(srcDir, 'bogus-composition.cts'), fixtureContent, 'utf8');

    const result = runNode([GUARD_PATH, '--root', tmpRoot, '--json'], { cwd: REPO_ROOT });
    assert.strictEqual(result.outcome, 'exited');
    assert.strictEqual(result.exitCode, 1, 'a re-assembled write-seam composition must fail the CLI, not pass it');

    const body = JSON.parse(result.stdout);
    assert.strictEqual(body.ok, false);
    const findings = body.findings.filter((f) => f.file === 'src/bogus-composition.cts');
    assert.strictEqual(findings.length, 2, 'both re-assembled stages must appear in --json findings');
    assert.ok(findings.every((f) => f.reason === REASON.COMPOSITION_BYPASS));
  });
});

// ---------------------------------------------------------------------------
// C1 of epic #4629 (ADR-4629 §8.1, migration step 1) — the OPAQUE-TRANSFORM
// recognition CAPABILITY. `findOpaqueStateTransforms` recognizes a residual
// `readModifyWriteStateMd(path, (content) => …)` write whose transform is an
// inline anonymous arrow / function expression (the shape §8.1 replaces with a
// declared StateWriteIntent). C1 ships the capability proven on a seeded fixture;
// it is deliberately NOT wired into collect()'s failing scan (that is C2 —
// §8.2/§8.3 Required — Phase 2), so the ~16 existing residual callers do not turn
// lint:ci red and no ratchet is introduced (ADR-3408 §6 phased migration).
describe('C1 (ADR-4629 §8.1): findOpaqueStateTransforms — opaque readModifyWriteStateMd recognition', () => {
  test('positive control: an inline arrow transform (the #4551 residue shape) is flagged', () => {
    const text = [
      'stateUpdated = readModifyWriteStateMd(',
      '  statePath,',
      '  (stateContent) => {',
      "    return stateContent.replace(/None/g, '');",
      '  },',
      '  cwd,',
      ');',
    ].join('\n');
    const out = guard.findOpaqueStateTransforms('src/some-residual-writer.cts', text);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].reason, REASON.OPAQUE_STATE_TRANSFORM);
    assert.strictEqual(out[0].axis, 'opaque-transform');
  });

  test('positive control: a function-expression transform is also flagged (Postel: over-report-safe)', () => {
    const text = 'readModifyWriteStateMd(p, function (c) { return c; }, cwd);';
    assert.strictEqual(guard.findOpaqueStateTransforms('src/x.cts', text).length, 1);
  });

  test('negative control: a declared-intent (identifier) 2nd arg is NOT flagged', () => {
    const text = 'readModifyWriteStateMd(p, writeIntent, cwd);';
    assert.strictEqual(guard.findOpaqueStateTransforms('src/x.cts', text).length, 0);
  });

  test('negative control: a non-readModifyWriteStateMd call with an arrow is NOT flagged', () => {
    const text = 'someOther(p, (c) => c, cwd);';
    assert.strictEqual(guard.findOpaqueStateTransforms('src/x.cts', text).length, 0);
  });

  test('no behavior change: the capability is NOT wired into the failing scan (collect has no opaque-transform findings)', () => {
    // C1 ships recognition; C2 wires enforcement. Wiring it now would red the ~16 residual callers.
    const { findings } = guard.collect();
    assert.strictEqual(
      findings.some((f) => f.reason === REASON.OPAQUE_STATE_TRANSFORM),
      false,
      'C1 must not wire opaque-transform into collect() (that is C2, §8.2/§8.3 Required — Phase 2)',
    );
  });

  // #7459 promise 1: the field writers (patch, update, update-progress, the paused repair) declare
  // their writes. #7460 row 20: so does advance-plan.
  // #7461 row 1: so do begin-phase, planned-phase and complete-phase. cmdStatePrune and cmdStateRebuild belong to #7462;
  // cmdStatePruneQuick (#6389) is the retention half of cmdStatePrune.
  test('#7460 row 20: the census of opaque transforms in src/state.cts is down by `cmdStateAdvancePlan` and the three phase commands', () => {
    // allow-test-rule: the census under test is the guard's scan of this source text (#7459)
    const text = fs.readFileSync(path.join(__dirname, '..', 'src', 'state.cts'), 'utf8');
    const rows = splitLines(text);
    const owners = guard.findOpaqueStateTransforms('src/state.cts', text).map((finding) => rows
      .slice(0, finding.line).reverse().find((row) => row.startsWith('function ')).slice('function '.length).split('(')[0]);
    assert.deepStrictEqual(owners.sort(), [
      'cmdStatePrune', 'cmdStatePruneQuick', 'cmdStateRebuild',
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// G — #5279 (also #5104; epic #4629, ADR-4629 Decision 5): Axis 2 judges a
// write from the syntax tree, so the call may be spelled or wrapped any way
// and the target may arrive through variables, containers or functions.
// Several rows come from the closed PR #5119.
// ─────────────────────────────────────────────────────────────────────────

const lf = (...rows) => rows.join('\n');
// Wraps body lines in a function; the body starts on line 2.
const inWriter = (...body) => lf('function w(statePath, dir, c) {', ...body, '}');
const flagged = (text) => findRawStateWrites(OTHER_FILE, text).map((f) => f.line);
const verdicts = (text) => findRawStateWrites(OTHER_FILE, text).map((f) => [f.line, f.reason]);

// Each row is [name, text, lines that must be reported].
function lineRows(title, rows) {
  describe(title, () => {
    for (const [name, text, expected] of rows) {
      test(name, () => assert.deepStrictEqual(flagged(text), expected));
    }
  });
}

describe('G1: the 46 fixtures of #5279', () => {
  const rows = [
    ['P1', 'flag', 'fs.writeFileSync(statePath, c);'],
    ['P2', 'flag', "fs.writeFileSync(path.join(cwd, 'STATE.md'), c);"],
    ['P3', 'flag', 'fs.writeFileSync(`${cwd}/STATE.md`, c);'],
    ['P4', 'flag', 'fs.writeFileSync(`${a({b:1}).dir}/STATE.md`, c);'],
    ['A1', 'flag', "const u = 'http://x'; fs.writeFileSync(statePath, c);"],
    ['A2', 'flag', 'const r = /\\//; fs.writeFileSync(statePath, c);'],
    ['B1', 'flag', lf('fs.writeFileSync(', 'statePath,', 'c);')],
    ['B2', 'flag', lf('fs.writeFileSync(path.join(cwd,', "'STATE.md'), c);")],
    ['C1', 'flag', lf("const p = path.join(dir, 'STATE.md');", 'fs.writeFileSync(p, c);')],
    ['C2', 'flag', lf("const STATE_FILENAME = 'STATE.md';", 'function w(){ fs.writeFileSync(path.join(d, STATE_FILENAME), c); }')],
    ['C3', 'flag', "const p = path.join(dir, 'STATE.md');\r\nfs.writeFileSync(p, c);\r\n"],
    ['C4', 'flag', lf('let p = dir;', "p += '/STATE.md';", 'fs.writeFileSync(p, c);')],
    ['C5', 'flag', "let p; p = path.join(dir,'STATE.md'); fs.writeFileSync(p, c);"],
    ['C6', 'flag', 'const a = statePath; const b = a; fs.writeFileSync(b, c);'],
    ['C7', 'flag', lf("const p: {a: string} = path.join(dir, 'STATE.md');", 'fs.writeFileSync(p, c);')],
    ['C8', 'flag', lf("const p: string = path.join(dir, 'STATE.md');", 'fs.writeFileSync(p, c);')],
    ['S1', 'flag', "function w(){ const p = join(dir,'STATE.md'); fs.writeFileSync(p,c); }"],
    ['D1', 'flag', 'fs.promises.writeFile(statePath, c);'],
    ['D2', 'flag', 'fs.writeFile(statePath, c, cb);'],
    ['D3', 'flag', 'fs.appendFileSync(statePath, c);'],
    ['D4', 'flag', 'fs.renameSync(tmp, statePath);'],
    ['D5', 'flag', "const { writeFileSync } = require('fs'); writeFileSync(statePath, c);"],
    ['D6', 'flag', "const f = require('fs'); f.writeFileSync(statePath, c);"],
    ['D7', 'flag', "require('fs').writeFileSync(statePath, c);"],
    ['D8a', 'flag', 'fs?.writeFileSync(statePath, c);'],
    ['D8b', 'flag', "fs['writeFileSync'](statePath, c);"],
    ['D8c', 'flag', 'fs . writeFileSync (statePath, c);'],
    ['G1', 'flag', 'fs.createWriteStream(statePath).end(c);'],
    ['G2', 'flag', 'fs.copyFileSync(tmp, statePath);'],
    ['G3', 'flag', "const fsp = require('fs/promises'); fsp.writeFile(statePath, c);"],
    ['G4', 'flag', lf("import { writeFileSync } from 'node:fs';", 'writeFileSync(statePath, c);')],
    ['H1', 'flag', "fs.writeFileSync(path.join(d, 'STATE' + '.md'), c);"],
    ['H2', 'flag', lf('const { statePath: p } = ctx;', 'fs.writeFileSync(p, c);')],
    ['H3', 'flag', lf('fs', '  .writeFileSync(statePath, c);')],
    ['E1', 'clear', "fs.writeFileSync(path.join(cwd, 'STATE.md.bak'), c);"],
    ['E2', 'clear', 'const s = "fs.writeFileSync(statePath, c)";'],
    ['E3', 'clear', "fs.writeFileSync(path.join(path.dirname(statePath), 'ROADMAP.md'), c);"],
    ['F1', 'clear', '// fs.writeFileSync(statePath, c)'],
    ['F2', 'clear', '/* fs.writeFileSync(statePath, c) */'],
    ['F3', 'clear', "fs.writeFileSync(path.join(cwd, 'ROADMAP.md'), c);"],
    ['F4', 'clear', "fs.readFileSync(statePath, 'utf8');"],
    ['F5', 'clear', 'fs.writeFileSync(out, statePath);'],
    ['F6', 'clear', lf("const a = () => { const p = 'x'; };", 'const b = (p) => { fs.writeFileSync(p, c); };')],
    ['F7', 'clear', lf("const p = path.join(d,'STATE.md');", 'const b = (p) => { fs.writeFileSync(p, c); };')],
    ['F8', 'clear', lf("const r = path.join(path.dirname(statePath), 'ROADMAP.md');", 'fs.writeFileSync(r, c);')],
    ['F9', 'clear', lf("const t = fs.readFileSync(statePath,'utf8').trim();", 'fs.writeFileSync(t, c);')],
  ];

  test('the table holds all 46', () => assert.strictEqual(rows.length, 46));

  for (const [id, expected, text] of rows) {
    test(`fixture ${id} is ${expected}`, () => {
      assert.strictEqual(flagged(text).length, expected === 'flag' ? 1 : 0);
    });
  }
});

lineRows('G2: a directory taken from statePath does not decide the file', [
  ['joined inline with another file name', inWriter("  fs.writeFileSync(path.join(path.dirname(statePath), 'ROADMAP.md'), c);"), []],
  ['joined through variables', inWriter('  const d = path.dirname(statePath);', "  const p = path.join(d, 'ROADMAP.md');", '  fs.writeFileSync(p, c);'), []],
  ['joined with a const holding another name', inWriter('  const d = path.dirname(statePath);', "  const n = 'ROADMAP.md';", '  fs.writeFileSync(path.join(d, n), c);'), []],
  ['joined with STATE.md again', inWriter("  fs.writeFileSync(path.join(path.dirname(statePath), 'STATE.md'), c);"), [2]],
]);

lineRows('G3: assignments, declarations and scopes', [
  ['two assignments of a chain on the write line', inWriter("  const d = path.join(dir, 'STATE.md'); const p = d; fs.writeFileSync(p, c);"), [2]],
  ['a later statement on the line does not leak into a value', inWriter("  const p = path.join(dir, 'ROADMAP.md'); const q = statePath;", '  fs.writeFileSync(p, c);'), []],
  ['both branches of a one-line if/else reassign', inWriter("  let p = path.join(dir, 'STATE.md');", "  if (c) p = 'x'; else p = 'y';", '  fs.writeFileSync(p, c);'), []],
  ['both arms of a ternary reassign', inWriter("  let p = path.join(dir, 'STATE.md');", "  c ? (p = 'x') : (p = 'y');", '  fs.writeFileSync(p, c);'), []],
  ['a word in template text is not a variable', inWriter('  const notes = statePath;', '  const p = `${dir}/notes`;', '  fs.writeFileSync(p, c);'), []],
  ['value starting on the next line', inWriter('  const p =', "    path.join(dir, 'STATE.md');", '  fs.writeFileSync(p, c);'), [4]],
  ['value continuing over later lines', inWriter('  const p = path.join(', '    dir,', "    'STATE.md',", '  );', '  fs.writeFileSync(p, c);'), [6]],
  ['a name holding STATE.md on a later line', inWriter("  const n = 'STATE.md';", '  const p = path.join(', '    dir,', '    n,', '  );', '  fs.writeFileSync(p, c);'), [7]],
  ['type annotation holding a semicolon', inWriter("  const p: { a: string; b: string } = path.join(dir, 'STATE.md');", '  fs.writeFileSync(p, c);'), [3]],
  ['default parameter', lf("function w(p = path.join(dir, 'STATE.md')) {", '  fs.writeFileSync(p, c);', '}'), [2]],
  ['module constant used inside a function', lf("const STATE_FILENAME = 'STATE.md';", 'function f(d, c) {', '  fs.writeFileSync(path.join(d, STATE_FILENAME), c);', '}'), [3]],
  ['nested function between assignment and write', inWriter("  const p = path.join(dir, 'STATE.md');", '  function helper() {', '    return 1;', '  }', '  fs.writeFileSync(p, c);'), [6]],
  ['file name returned by a function', lf('function stateName() {', "  return 'STATE.md';", '}', 'function f(d, c) {', '  fs.writeFileSync(path.join(d, stateName()), c);', '}'), [5]],
  ['Map value built in another function', lf('function names() {', '  const m = new Map();', "  m.set('state', 'STATE.md');", '  return m;', '}', 'function f(d, c) {', '  const m = names();', "  fs.writeFileSync(path.join(d, m.get('state')), c);", '}'), [8]],
  ['member target assigned in the same function', inWriter("  o.p = path.join(dir, 'STATE.md');", '  fs.writeFileSync(o.p, c);'), [3]],
  ['nested function parameter shadows', inWriter('  const target = statePath;', '  function inner(target) { fs.writeFileSync(target, c); }'), []],
  ['top-level function parameter is not another function variable', lf('function other(dir) {', "  const p = path.join(dir, 'STATE.md');", '  return p;', '}', 'function w(p, c) { fs.writeFileSync(p, c); }'), []],
  ['bare arrow parameter shadows', inWriter('  let x = statePath;', '  const save = x => {', '    fs.writeFileSync(x, c);', '  };'), []],
  ['for header let stays in its loop', inWriter('  for (let p = statePath; i < 0; i++) n++; fs.writeFileSync(p, c);'), []],
  ['block-scoped sibling binding', lf('function f(p, statePath, c) {', '  if (a) { const p = statePath; use(p); } else { fs.writeFileSync(p, c); }', '}'), []],
  ['arrow parameter shadows an outer STATE.md variable', inWriter("  const p = path.join(dir, 'STATE.md');", '  const save = (p) => {', '    fs.writeFileSync(p, c);', '  };'), []],
  ['sibling arrow binding the same name', lf('const a = (dir) => {', "  const p = path.join(dir, 'STATE.md');", '  return p;', '};', 'const b = (p, c) => {', '  fs.writeFileSync(p, c);', '};'), []],
  ['class method parameter', lf('class S {', '  load(dir) {', "    const p = path.join(dir, 'STATE.md');", '    return p;', '  }', '  async save(p, c) {', '    fs.writeFileSync(p, c);', '  }', '}'), []],
  ['function expression parameter', inWriter("  const p = path.join(dir, 'STATE.md');", '  const save = function (p) {', '    fs.writeFileSync(p, c);', '  };'), []],
  ['catch binding shadows', inWriter("  const p = path.join(dir, 'STATE.md');", '  try { q(); } catch (p) { fs.writeFileSync(p, c); }'), []],
  ['target derived from the state file', inWriter("  const p = readTarget(path.join(dir, 'STATE.md'));", '  fs.writeFileSync(p, c);'), []],
  ['name built in a template', inWriter("  fs.writeFileSync(path.join(dir, `STATE${'.md'}`), c);"), [2]],
  ['split name through a variable', inWriter("  const p = path.join(dir, 'STATE' + '.md');", '  fs.writeFileSync(p, c);'), [3]],
  ['target only read as a later object default', inWriter("  const p = path.join(dir, 'STATE.md');", '  const { fallback = p } = options;', '  fs.writeFileSync(p, c);'), [4]],
  ['target only read as a later array default', inWriter("  const p = path.join(dir, 'STATE.md');", '  const [a = p] = options;', '  fs.writeFileSync(p, c);'), [4]],
  ['target only read as a computed key', inWriter("  const p = path.join(dir, 'STATE.md');", '  const { [p]: value } = options;', '  fs.writeFileSync(p, c);'), [4]],
  ['for-of binding is not a sibling const', inWriter('  {', "    const filePath = path.join(dir, 'STATE.md');", '    platformWriteSync(filePath, c);', '  }', '  for (const [filePath, backup] of backups) {', '    fs.writeFileSync(filePath, backup.content);', '  }'), []],
  ['destructured binding is not a sibling const', inWriter('  {', "    const filePath = path.join(dir, 'STATE.md');", '    platformWriteSync(filePath, c);', '  }', '  const { filePath, body } = entry;', '  fs.writeFileSync(filePath, body);'), []],
  ['a quoted word and a property are not the variable', inWriter('  const target = statePath;', "  fs.writeFileSync(path.join(dir, 'target'), c);", '  fs.writeFileSync(opts.target, c);'), []],
  ['comparison is not an assignment', lf('function w(p, dir, c) {', "  const ok: boolean = p == path.join(dir, 'STATE.md');", '  fs.writeFileSync(p, c);', '}'), []],
  ['object key is not an assignment', lf('function w(p, dir, c) {', "  const o = { p: path.join(dir, 'STATE.md') };", '  fs.writeFileSync(p, c);', '}'), []],
  ['typed union annotation', inWriter("  let p: string | undefined = path.join(dir, 'STATE.md');", '  fs.writeFileSync(p, c);'), [3]],
]);

lineRows('G4: which assignments reach a write', [
  ...[
    ['braceless if', ["  if (c) p = 'x';"]],
    ['braced if', ["  if (c) { p = 'x'; }"]],
    ['else only', ['  if (c) {', '  }', "  else p = 'y';"]],
    ['else-if', ['  if (c) {', "  } else if (d) p = 'y';"]],
    ['for-of body', ['  for (const x of xs) p = x;']],
    ['for-in body', ['  for (const k in o) p = k;']],
    ['while body', ['  while (c) p = x;']],
    ['C-style for body', ['  for (let i = 0; i < c; i++) { p = dir; }']],
    ['and-expression', ["  c && (p = 'x');"]],
    ['nullish assignment', ["  p ||= 'x';"]],
    ['switch clause', ['  switch (c) {', "    case 1: p = 'x'; break;", '  }']],
    ['try block', ["  try { p = 'x'; } catch { }"]],
  ].map(([name, between]) => [
    `a conditional reassignment (${name}) leaves STATE.md possible`,
    inWriter("  let p = path.join(dir, 'STATE.md');", ...between, '  fs.writeFileSync(p, c);'),
    [between.length + 3],
  ]),
  ['switch: write under a later clause', inWriter("  let p = path.join(dir, 'STATE.md');", '  switch (c) {', "    case 1: p = 'x'; break;", '    case 2: fs.writeFileSync(p, c);', '  }'), [5]],
  ['switch: STATE.md set in the clause above', inWriter('  let p = dir;', '  switch (c) {', '    case 1: p = statePath;', '    case 2: fs.writeFileSync(p, c);', '  }'), [5]],
  ['a certain reassignment ends the search', inWriter("  let p = path.join(dir, 'STATE.md');", "  p = path.join(dir, 'ROADMAP.md');", '  fs.writeFileSync(p, c);'), []],
  ['a certain reassignment ends the search from inside a later block', inWriter("  let p = path.join(dir, 'STATE.md');", "  p = 'x';", '  if (dir) { fs.writeFileSync(p, c); }'), []],
  ['finally always runs', inWriter("  let p = path.join(dir, 'STATE.md');", "  try { q(); } finally { p = 'x'; }", '  fs.writeFileSync(p, c);'), []],
  ['catch sees a value set in try', inWriter('  let p = dir;', "  try { p = statePath; q(); p = 'x'; } catch { fs.writeFileSync(p, c); }"), [3]],
  ['loop back edge', inWriter('  let p = dir;', '  for (const x of xs) {', '    fs.writeFileSync(p, x);', '    p = statePath;', '  }'), [4]],
  ['closure sees a later assignment', inWriter('  let p = dir;', '  const flush = () => fs.writeFileSync(p, c);', '  p = statePath;', '  flush();'), [3]],
  ['assignment inside a callback', inWriter('  let p = dir;', '  xs.forEach(() => { p = statePath; });', '  fs.writeFileSync(p, c);'), [4]],
  ['write before the assignment', lf('function w(p, dir, c) {', "  fs.writeFileSync(p, c); p = path.join(dir, 'STATE.md');", '}'), []],
  ['reassignment to a .tmp name', inWriter("  let p = path.join(dir, 'STATE.md');", "  p = p + '.tmp';", '  fs.writeFileSync(p, c);'), []],
  ['conditional reassignment to a .tmp name', inWriter("  let p = path.join(dir, 'STATE.md');", "  if (c) p = p + '.tmp';", '  fs.writeFileSync(p, c);'), [4]],
  ['unrelated name reassigned', inWriter("  let p = path.join(dir, 'notes');", "  p = p + '.md';", '  fs.writeFileSync(p, c);'), []],
  ['outer value after a shadowing block', inWriter("  const p = path.join(dir, 'STATE.md');", "  if (x) { const p = 'ROADMAP.md'; use(p); }", '  fs.writeFileSync(p, c);'), [4]],
  ['write inside a method of a returned object', inWriter("  const p = path.join(dir, 'STATE.md');", '  return {', '    commit() {', '      fs.writeFileSync(p, c);', '    },', '  };'), [5]],
  ['a chain of 200 declarations', inWriter("  const v0 = path.join(dir, 'STATE.md');", ...Array.from({ length: 200 }, (_, k) => `  const v${k + 1} = v${k};`), '  fs.writeFileSync(v200, c);'), [203]],
  ['a run of 40 conditional reassignments', inWriter("  let p = path.join(dir, 'STATE.md');", ...Array.from({ length: 40 }, (_, k) => `  if (c) p = p + '${k}';`), '  fs.writeFileSync(p, c);'), [43]],
  ['a loop that grows the value ends', inWriter('  let p = statePath;', "  for (const x of xs) p = p + 'x';", '  fs.writeFileSync(p, c);'), [4]],
  ['a function returning itself ends', lf('function f(n) { return n ? f(n - 1) : statePath; }', 'fs.writeFileSync(f(2), c);'), [2]],
]);

lineRows('G5: containers built in the file', [
  ['object property', lf("const o = { a: 'STATE.md', b: 'x' };", 'fs.writeFileSync(path.join(d, o.a), c);'), [2]],
  ['object, other key', lf("const o = { a: 'STATE.md', b: 'x' };", 'fs.writeFileSync(path.join(d, o.b), c);'), []],
  ['object, unknown key', lf("const o = { a: 'STATE.md', b: 'x' };", 'fs.writeFileSync(path.join(d, o[k]), c);'), [2]],
  ['frozen object', lf("const o = Object.freeze({ a: 'STATE.md' });", "fs.writeFileSync(path.join(d, o['a']), c);"), [2]],
  ['array index', lf("const a = ['STATE.md', 'x'];", 'fs.writeFileSync(path.join(d, a[0]), c);'), [2]],
  ['array, other index', lf("const a = ['STATE.md', 'x'];", 'fs.writeFileSync(path.join(d, a[1]), c);'), []],
  ['array push', lf('const a = [];', 'a.push(statePath);', 'for (const p of a) fs.writeFileSync(p, c);'), [3]],
  ['Map from entries', lf("const m = new Map([['s', 'STATE.md'], ['r', 'x']]);", "fs.writeFileSync(path.join(d, m.get('s')), c);"), [2]],
  ['Map, other key', lf("const m = new Map([['s', 'STATE.md'], ['r', 'x']]);", "fs.writeFileSync(path.join(d, m.get('r')), c);"), []],
  ['Set in a loop', lf("const s = new Set(['STATE.md']);", 'for (const n of s) fs.writeFileSync(path.join(d, n), c);'), [2]],
  ['Object.values loop', lf('const o = { a: statePath };', 'for (const p of Object.values(o)) fs.writeFileSync(p, c);'), [2]],
  ['Object.entries loop', lf('const o = { a: statePath };', 'for (const [k, p] of Object.entries(o)) fs.writeFileSync(p, c);'), [2]],
  ['object destructuring', lf("const o = { a: 'STATE.md' };", 'const { a: n } = o;', 'fs.writeFileSync(path.join(d, n), c);'), [3]],
  ['array destructuring, other position', lf("const [a, b] = ['STATE.md', 'x'];", 'fs.writeFileSync(path.join(d, b), c);'), []],
  ['basename of the state path', lf('fs.writeFileSync(path.join(d, path.basename(statePath)), c);'), [1]],
  ['wrappers keep the value', lf('fs.writeFileSync((await String(path.normalize(statePath.toString().trim())))! as string, c);'), [1]],
  ['either side of ||', lf('fs.writeFileSync(x || statePath, c);'), [1]],
  ['path.posix.resolve', lf("fs.writeFileSync(path.posix.resolve(d, 'STATE.md'), c);"), [1]],
  ['a trailing dot-dot is a directory', lf("fs.writeFileSync(path.join(statePath, '..'), c);"), []],
  ['a longer file name', lf("fs.writeFileSync(path.join(d, 'MY-STATE.md'), c);"), []],
  ['an unknown prefix', lf('fs.writeFileSync(`${prefix}STATE.md`, c);'), [1]],
]);

lineRows('G6: which calls write', [
  ...['writeFile', 'appendFile', 'truncate', 'createWriteStream'].flatMap((name) =>
    [name, `${name}Sync`].flatMap((call) => [
      [`${call}: first argument`, `fs.${call}(statePath, other);`, [1]],
      [`${call}: second argument is data`, `fs.${call}(other, statePath);`, []],
    ]),
  ),
  ...['rename', 'copyFile', 'cp', 'link', 'symlink'].flatMap((name) =>
    [name, `${name}Sync`].flatMap((call) => [
      [`${call}: destination`, `fs.${call}(other, statePath);`, [1]],
      [`${call}: source`, `fs.${call}(statePath, other);`, []],
    ]),
  ),
  ...["'w'", "'a'", "'r+'", 'flags', 'fs.constants.O_WRONLY'].flatMap((flag) =>
    ['open', 'openSync'].map((call) => [`${call} with ${flag}`, `fs.${call}(statePath, ${flag});`, [1]]),
  ),
  ...["'r'", 'fs.constants.O_RDONLY'].map((flag) => [`openSync with ${flag} reads`, `fs.openSync(statePath, ${flag});`, []]),
  ['openSync with no flag reads', 'fs.openSync(statePath);', []],
  ['aliased member', lf('const w = fs.writeFileSync;', 'w(statePath, c);'), [2]],
  ['aliased destructuring', lf("const { writeFileSync: w } = require('node:fs');", 'w(statePath, c);'), [2]],
  ['aliased import', lf("import { renameSync as mv } from 'node:fs';", 'mv(tmp, statePath);'), [2]],
  ['a function of the file with a write name', lf('function rename(a, b) { return b; }', 'rename(x, statePath);'), []],
  ['a spread hides the target', 'fs.writeFileSync(...args, statePath);', []],
  ['too few arguments', 'fs.renameSync(statePath);', []],
  ['two writes on one line', 'fs.writeFileSync(statePath, c); fs.appendFileSync(statePath, c);', [1, 1]],
  ['a comment after the opening parenthesis', inWriter('  fs.writeFileSync( // the state file', '    statePath, c);'), [2]],
  ['a /* in a string hides nothing', lf("const G = 'src/*';", 'function w(statePath, c) {', '  fs.writeFileSync(statePath, c);', '}'), [3]],
  ['a /* in a regex hides nothing', lf("const strip = (s) => s.replace(/^\\/*/, '');", 'function w(statePath, c) {', '  fs.writeFileSync(statePath, c);', '}'), [3]],
  ['a regex holding ) in the target', inWriter("  fs.writeFileSync(x.replace(/\\)/g, '') + statePath, c);"), [2]],
  ['a regex test deciding the target', inWriter('  fs.writeFileSync(/\\)/.test(x) ? statePath : y, c);'), [2]],
]);

lineRows('G7: what must not be reported', [
  ['the seam', inWriter('  platformWriteSync(statePath, c);'), []],
  ['a temp file beside STATE.md', inWriter("  fs.writeFileSync(statePath + '.tmp', c);"), []],
  ['a lock beside STATE.md', inWriter("  fs.writeFileSync(statePath + '.lock', c);"), []],
  ['rename to a backup', inWriter('  fs.renameSync(statePath, backup);'), []],
  ['writeSync on a descriptor', inWriter('  fs.writeSync(fd, c);'), []],
  ['STATE.md as content', inWriter("  fs.writeFileSync(out, 'STATE.md');"), []],
  ['doubling a value ends', inWriter("  let a = 'x';", ...Array(60).fill('  a = a + a;'), '  fs.writeFileSync(a, c);'), []],
]);

test('G8: the temp file is clear and the rename onto statePath is reported', () => {
  const text = inWriter("  const tmp = statePath + '.tmp';", '  fs.writeFileSync(tmp, c);', '  fs.renameSync(tmp, statePath);');
  assert.deepStrictEqual(flagged(text), [4]);
});

test('G8: targetsStatePath judges the value of one expression', () => {
  assert.strictEqual(targetsStatePath("path.join(cwd, 'STATE.md')"), true);
  assert.strictEqual(targetsStatePath("path.join(cwd, 'STATE.md.bak')"), false);
  assert.strictEqual(targetsStatePath("path.join(path.dirname(statePath), 'ROADMAP.md')"), false);
});

describe('G9: a file that cannot be judged is reported, never passed', () => {
  for (const [name, text, line] of [
    ['a syntax error with no write', lf('const a = 1;', 'f('), 2],
    ['a syntax error beside a write', lf('fs.writeFileSync(statePath, c);', 'function a({'), 2],
    ['code after a stray comment closer', lf("const G = 'src/*';", 'foo(); */ function w(statePath,c){ fs.writeFileSync(statePath, c); }'), 2],
    ['nesting too deep to parse', `const x = ${'('.repeat(20000)}1${')'.repeat(20000)};`, 1],
  ]) {
    test(name, () => assert.deepStrictEqual(verdicts(text), [[line, REASON.RAW_STATE_WRITE_UNPARSED]]));
  }

  test('CLI: a syntax error fails the run as a raw-write finding', (t) => {
    const tmpRoot = createTempDir('state-write-path-drift-guard-unparsed-');
    t.after(() => cleanup(tmpRoot));
    fs.mkdirSync(path.join(tmpRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'src', 'broken.cts'), 'export const a = f(\n', 'utf8');

    const result = runNode([GUARD_PATH, '--root', tmpRoot, '--json'], { cwd: REPO_ROOT });
    assert.strictEqual(result.outcome, 'exited');
    assert.strictEqual(result.exitCode, 1);
    const body = JSON.parse(result.stdout);
    assert.strictEqual(body.summary.rawWriteViolations, 1);
    assert.deepStrictEqual(body.findings.map((f) => [f.file, f.reason]), [['src/broken.cts', 'raw_state_write_unparsed']]);
  });

  // The limit is internal, so it is found: the smallest number of writes of `p`
  // that is not fully judged. Each write looks back over 500 assignments.
  const costly = (writes) =>
    lf(
      'function w(statePath, c) {',
      '  fs.writeFileSync(statePath, c);',
      "  let p = 'a';",
      ...Array(500).fill("  if (c) p = 'b';"),
      ...Array(writes).fill('  fs.writeFileSync(p, c);'),
      '}',
    );
  const lineOfWrite = (n) => 503 + n;

  test('work limit: up to the limit judged, one write over reported, earlier verdicts stand', () => {
    const first = [2, REASON.RAW_STATE_WRITE];
    let judged = 1;
    let over = 4000;
    assert.ok(verdicts(costly(over)).length > 1, 'the work of a file is bounded');
    while (over - judged > 1) {
      const mid = Math.floor((judged + over) / 2);
      if (verdicts(costly(mid)).length === 1) judged = mid;
      else over = mid;
    }
    assert.deepStrictEqual(verdicts(costly(judged)), [first]);
    assert.deepStrictEqual(verdicts(costly(over)), [first, [lineOfWrite(over), REASON.RAW_STATE_WRITE_UNRESOLVED]]);
    // The file is reported once, where the limit was reached.
    assert.deepStrictEqual(verdicts(costly(over + 2)), [first, [lineOfWrite(over), REASON.RAW_STATE_WRITE_UNRESOLVED]]);
  });
});

// Random programs over three variables. Each is executed under every setting of
// its three conditions, so the paths each write line really receives are known.
describe('G10: properties over generated programs', () => {
  const fc = require('./helpers/fast-check-setup.cjs');
  const posix = path.posix;

  const name = fc.constantFrom('v0', 'v1', 'v2');
  const flag = fc.constantFrom('c0', 'c1', 'c2');
  const value = fc.oneof(
    name,
    fc.constantFrom('statePath', "'STATE.md'", "'ROADMAP.md'", "path.join(dir, 'STATE.md')", "path.join(dir, 'a.md')", "dir + '/STATE' + '.md'"),
    name.map((v) => `${v} + '.tmp'`),
    name.map((v) => `path.join(path.dirname(${v}), 'ROADMAP.md')`),
    name.map((v) => `path.join(${v}, 'STATE.md')`),
    fc.tuple(flag, name).map(([c, v]) => `${c} ? ${v} : statePath`),
  );
  const assign = fc.tuple(name, value).map(([v, e]) => [`${v} = ${e};`]);
  const write = name.map((v) => [`fs.writeFileSync(${v}, LINE);`]);
  const { block } = fc.letrec((tie) => ({
    block: fc.array(tie('statement'), { minLength: 1, maxLength: 3 }).map((parts) => parts.flat()),
    statement: fc.oneof(
      { depthSize: 'small', withCrossShrink: true },
      assign,
      write,
      name.map((v) => [`${v} += '/STATE.md';`]),
      fc.tuple(flag, name, value).map(([c, v, e]) => [`${c} && (${v} = ${e});`]),
      fc.tuple(flag, tie('block')).map(([c, a]) => [`if (${c}) {`, ...a, '}']),
      fc.tuple(flag, tie('block'), tie('block')).map(([c, a, b]) => [`if (${c}) {`, ...a, '} else {', ...b, '}']),
      // `let x = x` throws before it assigns, so such a block is not generated.
      fc.tuple(name, value, tie('block'))
        .filter(([v, e]) => !e.includes(v))
        .map(([v, e, a]) => ['{', `let ${v} = ${e};`, ...a, '}']),
      tie('block').map((a) => ['for (let k = 0; k < 2; k++) {', ...a, '}']),
      tie('block').map((a) => ['(() => {', ...a, '})();']),
      fc.tuple(flag, tie('block'), tie('block'), tie('block')).map(([c, a, b, d]) => ['try {', ...a, `if (${c}) throw 0;`, ...b, '} catch {', ...d, '}']),
      fc.tuple(flag, tie('block'), tie('block')).map(([c, a, b]) => [`switch (${c}) {`, 'case true:', ...a, 'case false:', ...b, '}']),
      // Loop heads, the right side of a logical assignment, a destructuring default, an optional call.
      fc.tuple(name, value, name, value, tie('block'))
        .map(([v, first, w, next, a]) => [`for (let k = ((${v} = ${first}), 0); k < 2; k++, ${w} = ${next}) {`, ...a, '}']),
      fc.tuple(flag, name, value).map(([c, v, e]) => [`{ let q = ${c}; q ||= (${v} = ${e}); }`]),
      fc.tuple(flag, name, value).map(([c, v, e]) => [`{ const { a = (${v} = ${e}) } = { a: ${c} ? 1 : undefined }; }`]),
      fc.tuple(flag, name, value).map(([c, v, e]) => [`(${c} ? String : undefined)?.(${v} = ${e});`]),
    ),
  }));
  const program = fc.tuple(value.filter((e) => !/\bv\d/.test(e)), block, block).map(([initial, a, b]) => {
    const body = [`let v0 = ${initial};`, "let v1 = 'a';", "let v2 = 'b';", ...a, ...b, 'fs.writeFileSync(v0, LINE);'];
    // Line 1 is the function header, so body row i is line i + 2.
    return body.map((row, i) => row.replace('LINE', String(i + 2)));
  });
  const source = (body) => lf('function w(statePath, dir, c0, c1, c2) {', ...body, '}');

  function linesThatWriteState(body) {
    const run = new Function('fs', 'path', 'statePath', 'dir', 'c0', 'c1', 'c2', body.join('\n'));
    const hit = new Set();
    const fakeFs = {
      writeFileSync(target, line) {
        if (/(^|\/)STATE\.md$/.test(target)) hit.add(line);
      },
    };
    for (let bits = 0; bits < 8; bits++) {
      run(fakeFs, posix, '/r/STATE.md', '/r', Boolean(bits & 1), Boolean(bits & 2), Boolean(bits & 4));
    }
    return [...hit];
  }

  test('a write the program makes to STATE.md is reported', () => {
    fc.assert(
      fc.property(program, (body) => {
        const reported = new Set(flagged(source(body)));
        return linesThatWriteState(body).every((line) => reported.has(line));
      }),
    );
  });

  test('renaming variables and adding comments, spaces or CRLF moves no verdict', () => {
    const noise = fc.constantFrom('', '   ', '/* fs.writeFileSync(statePath) */ ', '\t');
    const tail = fc.constantFrom('', '  ', ' // STATE.md', ' /* } */');
    fc.assert(
      fc.property(program, noise, tail, fc.constantFrom('\n', '\r\n'), (body, before, after, eol) => {
        const rewritten = source(body)
          .replace(/\bv(\d)\b/g, 'target_$1_name')
          .split('\n')
          .map((row) => `${before}${row}${after}`)
          .join(eol);
        assert.deepStrictEqual(flagged(rewritten), flagged(source(body)));
      }),
    );
  });
});

// ─── H: a target that is unknown on some path (#5279 review) ───────────────
// The line scanner this axis replaced reported any argument naming the state
// path. A target the guard cannot follow is still reported when the call as
// written names it.

const call = (target) => `fs.writeFileSync(${target}, c);`;
const reasons = (text) => findRawStateWrites(OTHER_FILE, text).map((f) => f.reason);

lineRows('H1: unknown, and the call names the state path: reported', [
  "safeJoin(d, 'STATE.md')",
  'toPosixPath(statePath)',
  'fs.realpathSync(statePath)',
  'path.toNamespacedPath(statePath)',
  "path.format({ dir: d, base: 'STATE.md' })",
  "new URL('STATE.md', base)",
  'Buffer.from(statePath)',
  "[d, 'STATE.md'].join('/')",
  "d.concat('/STATE.md')",
  'statePath.slice(0)',
  "statePath.replace(/x/, 'y')",
  'String.raw`${d}/STATE.md`',
  'statePath + suffix',
  "path.join(...[d, 'STATE.md'])",
  "path.join(d, 'STATE.md', '.')",
  "path.basename(statePath, '.bak')",
  "(() => path.join(d, 'STATE.md'))()",
].map((target) => [target, call(target), [1]]));

lineRows('H2: known to be something else, or nothing names the state path: clear', [
  ...[
    "statePath + '.bak'",
    "statePath + '.tmp'",
    "statePath + '.lock'",
    "path.join(d, 'STATE.md.bak')",
    'path.join(path.dirname(statePath), name)',
    'path.dirname(statePath) + name',
    "fs.readFileSync(statePath, 'utf8').trim()",
    'JSON.parse(fs.readFileSync(statePath)).out',
    "path.join(statePath, '..')",
    'safeJoin(d, name)',
  ].map((target) => [target, call(target), []]),
  ['a function of this file that was followed', lf("function beside(p) { return 'notes.md'; }", call('beside(statePath)')), []],
  ['an unknown function reached through a variable', lf("const p = readTarget(path.join(dir, 'STATE.md'));", call('p')), []],
]);

lineRows('H3: a read-only open is not a write', [
  ...[
    'constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0)',
    'fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOCTTY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0)',
    'fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0)',
    'O_RDONLY | O_NOFOLLOW',
    '0 | constants.O_CLOEXEC',
    "c ? 'r' : 'rs'",
  ].map((flags) => [flags, `fs.openSync(statePath, ${flags});`, []]),
  ['flags held in a const', lf('const flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;', 'fs.openSync(statePath, flags);'), []],
  ...[
    'fs.constants.O_RDONLY | fs.constants.O_CREAT',
    'fs.constants.O_NONBLOCK',
    "c ? 'r' : mode",
  ].map((flags) => [flags, `fs.openSync(statePath, ${flags});`, [1]]),
  ['a parameter default', "function f(statePath, mode = 'r') { return fs.openSync(statePath, mode); }", [1]],
  ['a destructured parameter default', "function f(statePath, { flags = 'r' }) { fs.openSync(statePath, flags); }", [1]],
  ['one assignment is unknown', "function f(statePath, mode) { let flags = 'r'; if (mode) flags = mode; fs.openSync(statePath, flags); }", [1]],
]);

describe('H4: many possible values', () => {
  const list = (names) => `const A = [${names.map((n) => `'${n}'`).join(',')}];`;
  const count = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const each = 'for (const n of A) fs.writeFileSync(path.join(d, n), c);';

  lineRows('names, extensions and grown strings', [
    ['65 literal names', lf(list(count(65, (i) => `f${i}.md`)), each), []],
    ['9 names by 8 extensions', lf(list(count(9, (i) => `a${i}`)), `const B = [${count(8, (i) => `'.x${i}'`)}];`, 'for (const n of A) for (const e of B) fs.writeFileSync(path.join(d, n + e), c);'), []],
  ]);

  test('STATE.md behind 65 names is a state write', () => {
    const text = lf(list([...count(65, (i) => `f${i}`), 'STATE.md']), each);
    assert.deepStrictEqual(reasons(text), [REASON.RAW_STATE_WRITE]);
  });

  test('a chain of 40 conditional suffixes is a state write', () => {
    const text = lf('let p = statePath;', ...count(40, (k) => `if (c) p = p + '${k}';`), call('p'), call("'x.txt'"));
    assert.deepStrictEqual(verdicts(text), [[42, REASON.RAW_STATE_WRITE]]);
  });

  test('too many values that could still name STATE.md are unresolved, for that write only', () => {
    const names = count(70, (i) => i.toString(2).padStart(7, '0').replace(/0/g, 'S').replace(/1/g, 'T'));
    assert.deepStrictEqual(verdicts(lf(list(names), each, call("'x.txt'"))), [[2, REASON.RAW_STATE_WRITE_UNRESOLVED]]);
  });
});

lineRows('H5: names that are not fs, and path helpers under other names', [
  ['truncate imported from another module', lf("import { truncate } from './format.cjs';", 'log(truncate(statePath, 40));'), []],
  ['link required from another module', lf("const { link } = require('./markdown.cjs');", "link('State', statePath);"), []],
  ['default import with a write name', lf("import rename from './rename.cjs';", 'rename(x, statePath);'), []],
  ['a name from an unknown source', lf('const { truncate } = deps;', 'truncate(statePath, 0);'), [2]],
  ['import from node:fs/promises', lf("import { truncate } from 'node:fs/promises';", 'truncate(statePath, 0);'), [2]],
  ...[
    ['import = require', "import p = require('node:path');", 'p.join'],
    ['destructured require', "const { join: j } = require('path');", 'j'],
    ['const of path.join', 'const j = path.join;', 'j'],
    ['a path member of a dependency object', '', 'deps.path.join'],
    ['named posix import', "import { posix } from 'node:path';", 'posix.join'],
    ['aliased named import', "import { join as j } from 'path';", 'j'],
    ['dynamic import', "const p = await import('node:path');", 'p.join'],
  ].map(([name, head, join]) => [name, lf(head, call(`${join}(d, 'STATE.md')`)), [2]]),
  ...[
    ['realpath', 'fs.realpathSync(statePath)'],
    ['toNamespacedPath', 'path.toNamespacedPath(statePath)'],
    ['path.format', "path.format({ dir: d, base: 'STATE.md' })"],
  ].map(([name, value]) => [`${name} through a variable`, lf(`const p = ${value};`, call('p')), [2]]),
  ['path.format of another file', lf("const p = path.format({ dir: d, base: 'a.md' });", call('p')), []],
  ['a trailing slash', call("path.resolve(d, 'STATE.md/')"), [1]],
  ['an empty last segment on one branch', call("path.join(d, 'STATE.md', c ? 'x' : '')"), [1]],
  ['an index behind a spread', lf("const a = [...x, 'STATE.md'];", call('path.join(d, a[2])')), [2]],
  ['a rest element', lf("const [a, ...rest] = ['x', 'STATE.md'];", call('path.join(d, rest[0])')), [2]],
  ['destructuring assignment from fs', lf('let w; ({ writeFileSync: w } = fs);', 'w(statePath, c);'), [2]],
  ['a conditional alias', lf('const w = c ? fs.writeFileSync : g;', 'w(statePath, c);'), [2]],
  ['a computed member known in the file', lf("const k = 'writeFileSync';", 'fs[k](statePath, c);'), [2]],
  ['a chain of 5000 aliases', lf('const w0 = fs.writeFileSync;', ...Array.from({ length: 5000 }, (_, i) => `const w${i + 1} = w${i};`), 'w5000(statePath, c);'), [5002]],
]);

lineRows('H6: assignments that need not run, loop heads and long chains', [
  ...[
    ['an optional call', 'log?.(p = dir);'],
    ['the right side of ||=', 'q ||= (p = dir);'],
    ['a destructuring default', 'const { a = (p = dir) } = o;'],
    ['a parameter default', 'function f(a = (p = dir)) {} f(1);'],
    ['a computed class member name', 'class A { [p = dir]() {} }'],
    ['a static block', 'class A { static { if (c) p = dir; } }'],
  ].map(([name, between]) => [name, inWriter('  let p = statePath;', `  ${between}`, `  ${call('p')}`), [4]]),
  ['a static block assigns STATE.md', inWriter('  let p = dir;', '  class A { static { p = statePath; } }', `  ${call('p')}`), [4]],
  ['for incrementor', `for (let p = 'x'; c; p = statePath) ${call('p')}`, [1]],
  ['for initializer, body reassigns', `let p; for (p = 'x'; c; ) { ${call('p')} p = statePath; }`, [1]],
  ['for-of expression, body reassigns', `let p; for (const q of (p = 'x', xs)) { ${call('p')} p = statePath; }`, [1]],
  ['declared head, body reassigns', `for (let p = 'x', i = 0; i < 2; i++) { ${call('p')} p = statePath; }`, [1]],
  ['4000 literals are judged', call(Array(4000).fill("'a'").join(' + ')), []],
  ['4000 literals ending in STATE.md', call(`${Array(4000).fill("'a'").join(' + ')} + '/STATE.md'`), [1]],
]);

// The "not rebound" shapes of the last fixture comment on #5279.
lineRows('H7: a target only read by a later line keeps its value', [
  'const { a = p } = o;',
  'const [a = /p=;/.source] = o;',
  "const [a = 'p=1'] = o;",
  'const { a }: { a: typeof p } = o;',
  'const { a = `${`, p, `}` } = o;',
  'const { a = \\u{0000061}in / f(1 / 2, p) } = o;',
  'const { a = \u00a0typeof /,/, c = 1 / p } = o;',
].map((row) => [row, lf('function w(dir, o, c) {', " const p = path.join(dir, 'STATE.md');", ` ${row}`, ` ${call('p')}`, '}'), [4]]));

lineRows('H8: only a relative import is a project function', [
  ['a write name from a package', lf("import { writeFileSync } from 'graceful-fs';", 'writeFileSync(statePath, c);'), [2]],
  ['a write name required from a package', lf("const { rename } = require('fs-extra');", 'rename(tmp, statePath);'), [2]],
  ['a write name from a sibling module', lf("import { truncate } from './format.cjs';", 'log(truncate(statePath, 40));'), []],
  ['a write name from a parent directory', lf("const { link } = require('../markdown.cjs');", "link('State', statePath);"), []],
]);

lineRows('H9: a function of the file is something else only when its returns are known', [
  ['an unknown return', lf("const join = (a, b) => a + '/' + b;", call("join(d, 'STATE.md')")), [2]],
  ['one unknown return of two', lf("function pick(p) { if (p) return 'notes.md'; return look(); }", call('pick(statePath)')), [2]],
  ['a known suffix', lf("function beside(x) { return x + '.bak'; }", call('beside(statePath)')), []],
  ['a known name, inside an unknown call', lf("function beside() { return 'notes.md'; }", call('safe(beside(statePath))')), []],
]);

lineRows('H10: `..` cancels the segment before it', [
  ["path.join(statePath, 'x', '..')", [1]],
  ["path.join(statePath, 'a', 'b', '..', '..')", [1]],
  ["path.join(statePath, 'a/b', '../..')", [1]],
  ["path.join(d, 'STATE.md/x', '..')", [1]],
  ["path.join(dir, 'STATE.md', '..')", []],
  ["path.join(statePath, '..')", []],
  ["path.join(d, 'STATE.md', 'x', '..', '..')", []],
].map(([target, expected]) => [target, call(target), expected]));

lineRows('H11: a path is its segments, whatever spelled it', [
  ...[
    "path.join(d, 'STATE.md/.')",
    "path.resolve(d, './STATE.md/./')",
    "path.normalize(d + '/STATE.md/x/..')",
    "path.join(statePath, name, '..')",
    "path.join(d, 'STATE.md', sub, '..')",
    "path.join(d, 'a/STATE.md', 'STATE.md', '..')",
  ].map((target) => [target, call(target), [1]]),
  ...[
    '`${statePath}.${process.pid}`',
    "statePath + '.tmp-' + process.pid",
    "path.join(d, 'STATE.md.' + ext)",
  ].map((target) => [target, call(target), []]),
  ['a temp name through a variable', lf("const tmp = statePath + '.tmp-' + process.pid;", call('tmp')), []],
]);

lineRows('H12: every function a name can be is judged', [
  ['a local function or an fs write', lf('let w = () => {};', 'if (c) w = fs.writeFileSync;', 'w(statePath, c);'), [3]],
  ['a project function or an fs rename', lf("let r = require('./x.cjs').rename;", 'r = fs.renameSync;', 'r(t, statePath);'), [3]],
  ['a project module or an fs write', lf("let w = require('./x.cjs');", 'w = fs.writeFileSync;', 'w(statePath, c);'), [3]],
  ['a local function or an unknown one', lf("let f = () => 'x';", 'if (c) f = deps.norm;', call('f(statePath)')), [3]],
  ['a local function reassigned', lf("let f = (p) => 'x';", 'f = imported;', call('f(statePath)')), [3]],
]);

lineRows('H13: a read or a join by name alone does not clear', [
  ['a read on another receiver', call('cache.read(statePath)'), [1]],
  ['path bound to an array', lf('const path = [d];', call("path.join(statePath, '..')")), [2]],
  ['a bare join', call("join(statePath, '..')"), [1]],
  ['the condition of ?:', call('statePath ? outA : outB'), []],
  ["a comparison in the condition of ?:", call("name === 'STATE.md' ? outA : outB"), []],
]);

describe('H14: the work limit', () => {
  const burn = ["let k = 'writeFileSync';", ...Array(1500).fill("if (c) k = k + '';")];

  test('reached while finding a computed name: one finding of the file', () => {
    assert.deepStrictEqual(reasons(lf(...burn, 'fs[k](statePath, c);', 'fs[k](statePath, c);')), [REASON.RAW_STATE_WRITE_UNRESOLVED]);
  });

  test('a sum of 20000 names is judged clear or left as one finding', () => {
    const found = reasons(lf("const v = 'a';", call(Array(20000).fill('v').join(' + '))));
    assert.ok(found.length === 0 || (found.length === 1 && found[0] === REASON.RAW_STATE_WRITE_UNRESOLVED), String(found));
  });

  test('a chain of 3000 method calls is read', () => {
    assert.deepStrictEqual(reasons(`x${'.b()'.repeat(3000)};`), []);
  });

  // However deep the members go, the set of things one can be stays small.
  const members = '.a'.repeat(1000);
  for (const [name, text] of [
    ['1000 member levels', call(`x${members}.f()`)],
    ['1000 member levels of a literal', call(`({})${members}.f()`)],
    ['a destructuring 200 levels deep', lf(`const ${'{ a: '.repeat(200)}w${' }'.repeat(200)} = q;`, 'w(statePath, c);')],
  ]) {
    test(`${name} gives a verdict`, () => assert.deepStrictEqual(reasons(text), []));
  }

  test('5000 calls of a name with 5000 values end as a finding', () => {
    const values = Array.from({ length: 5000 }, (_, i) => `w = q.f${i};`);
    const found = reasons(lf('let w;', ...values, 'w = fs.writeFileSync;', ...Array(5000).fill('w(statePath, c);')));
    assert.ok(found.includes(REASON.RAW_STATE_WRITE) || found.includes(REASON.RAW_STATE_WRITE_UNRESOLVED), String(found.slice(0, 5)));
  });

  test('1000 choices among 100 names are judged', () => {
    const choice = `(${Array.from({ length: 100 }, (_, i) => `q${i}`).join(' || ')})(x, c);`;
    assert.deepStrictEqual(reasons(lf(...Array(1000).fill(choice), call('statePath'))), [REASON.RAW_STATE_WRITE]);
  });

  test('3000 declarations with 3000 writes are judged', () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `const p${i} = path.join(d, 'f${i}'); fs.writeFileSync(p${i}, c);`);
    assert.deepStrictEqual(reasons(lf(...lines)), []);
  });
});

const BINDINGS = [
  ['import *', ["import * as path from 'node:path';", "import * as fs from 'node:fs';"]],
  ['import default', ["import path from 'node:path';", "import fs from 'node:fs';"]],
  ['require', ["const path = require('path');", "const fs = require('fs');"]],
  ['aliased require', ['const _require: NodeRequire = require;', "const path = _require('node:path') as typeof import('node:path');", "const fs = _require('node:fs');"]],
  ['importStar and importDefault', ["const path = __importStar(require('path'));", "const fs = __importDefault(require('fs')).default;"]],
  ['injected with ??', ["const path = deps.path ?? require('node:path');", "const fs = deps.fs ?? require('fs');"]],
  ['a ?: of two modules', ["const path = win ? require('path').win32 : require('path').posix;", "const fs = c ? deps.fs : require('fs');"]],
  ['destructured', ['const { path, fs } = deps;']],
  ['destructured and renamed', ['const { path: np, fs: nfs } = deps;'], 'np', 'nfs'],
  ['a nested choice', ["const np = a ? b : c ? (deps.p ?? require('path')) : e;", "const nfs = a || (b && require('fs'));"], 'np', 'nfs'],
  ['reassigned', ['let path;', 'let fs;', "path = require('path');", "fs = require('fs');"]],
  ['a member of an injected object', ['const np = deps.path;', 'const nfs = deps.fs.promises;'], 'np', 'nfs'],
  ['named imports of a relative path', ["import { path, fs } from './deps.cjs';"]],
  ['a helper taken off the module', ["const fs = require('fs');", "const { join: j } = require('path').posix;"], 'path', 'fs', 'j'],
  ['a local object that holds both', ["import * as fs from 'node:fs';", "import * as path from 'node:path';", 'const deps = { fs, path };'], 'deps.path', 'deps.fs'],
  ['a parameter default', ["function f({ path: np = require('path'), fs: nfs = require('fs') } = {}) {"], 'np', 'nfs', 'np.join', ['}']],
  ['path/posix and fs', ["import * as path from 'node:path/posix';", "import * as fs from 'node:fs';"]],
  ['path/win32 under another name', ["const np = require('path/win32');", "const nfs = require('fs');"], 'np', 'nfs'],
];

lineRows('H15: what a name can be, however it is bound', BINDINGS.flatMap(([name, head, p = 'path', f = 'fs', join = `${p}.join`, tail = []]) => [
  [`${name}: STATE.md is reported`, lf(...head, `const p = ${join}(d, 'STATE.md');`, `${f}.writeFileSync(p, c);`, ...tail), [head.length + 2]],
  [`${name}: a temp name is clear`, lf(...head, `const t = ${join}(d, 'STATE.md') + '.tmp';`, `${f}.writeFileSync(t, c);`, ...tail), []],
  [`${name}: content read from it is clear`, lf(...head, `${f}.writeFileSync(${f}.readFileSync(statePath, 'utf8').trim(), c);`, ...tail), []],
  [`${name}: beside it is clear`, lf(...head, `${f}.writeFileSync(${join}(${p}.dirname(statePath), 'ROADMAP.md'), c);`, ...tail), []],
]).concat(
  [[
    'a getter of a local object: STATE.md is reported',
    lf("const deps = { get path() { return require('path'); } };", "const p = deps.path.join(d, 'STATE.md');", 'fs.writeFileSync(p, c);'),
    [3],
  ]],
  [['asked alone', [], []], ['the module asked before', ['md();'], []], ['the module asked after', [], ['md();']]].map(
    ([name, before, after]) => [
      `a function of a project module, ${name}`,
      lf("import md = require('./md.cjs');", 'const { link } = md;', ...before, "link('State', statePath);", ...after),
      [],
    ],
  ),
));

lineRows('H16: a write function, however it is bound', [
  ['a choice used directly', call('x').replace('fs.writeFileSync(x', '(deps.write ?? fs.writeFileSync)(statePath'), [1]],
  ['a choice of two writes', '(c ? fs.writeFileSync : fs.appendFileSync)(statePath, c);', [1]],
  ['writes with different targets', '(c ? fs.writeFileSync : fs.renameSync)(tmp, statePath);', [1]],
  ['a nested choice', lf('const write = a ? b : c ? fs.writeFileSync : g;', 'write(statePath, c);'), [2]],
  ['a choice with an unknown one', lf('const write = deps.write ?? fs.writeFileSync;', 'write(statePath, c);'), [2]],
  ['taken off an injected fs', lf('const { fs: { writeFileSync: w } } = deps;', 'w(statePath, c);'), [2]],
  ['an assignment to a wrapped name', lf("let p = 'x';", '(p as any) = statePath;', call('p')), [3]],
  ['an assignment to a name in parentheses', lf("let p = 'x';", '(p) = statePath;', call('p')), [3]],
  ['an array named path, whose join is not followed', lf('const path = [d];', "const p = path.join(d, 'STATE.md');", call('p')), []],
  ['path bound to a name with no value here', lf('const path = someGlobal;', "const p = path.join(d, 'STATE.md');", call('p')), [3]],
  ['path bound to undefined', lf('let path = undefined;', "const p = path.join(d, 'STATE.md');", call('p')), [3]],
  ['a literal, then a function that returns its argument', lf('function g(p) { return p; }', "let f = () => 'x';", 'f = g;', call('f(statePath)')), [4]],
  ['a literal, then a choice of two functions', lf("let f = () => 'x';", "f = c ? (p) => p : () => 'y';", call('f(statePath)')), [3]],
  ['a function reached through another name', lf("const g = () => 'x';", 'const f = g;', call('f(statePath)')), []],
  ['two names bound only to each other', lf('let writeFileSync = w; let w = writeFileSync;', 'writeFileSync(statePath, c);'), [2]],
  ['dirname or an injected function', lf('const get = opts.locate ?? path.dirname;', call('get(statePath)')), [2]],
  ['a read or an unknown function', lf('const g = c ? fs.readFileSync : pickPath;', call('g(statePath)')), [2]],
  ['a join or an injected function', lf('const j = helpers.pick ?? path.join;', call("j(statePath, 'x')")), [2]],
  ['dirname of an injected or required path', lf("const p = deps.path ?? require('path');", call('p.dirname(statePath)')), []],
  ['a helper of an injected path under another name', lf('const { join: j } = deps.path;', "fs.writeFileSync(j(statePath, '..'), c);"), []],
  ['an unknown part cancelled after a known one', call("path.join(d, `${name}STATE.md`, 'x', '..', '..')"), [1]],
  ['an unknown part behind a known directory', call("'/repo/' + f(statePath)"), [1]],
  ['an unknown part behind an unknown one', call('root + f(statePath)'), [1]],
  ['an unknown part glued to a name', call("'x' + f(statePath)"), []],
  ['a child added to a partly known STATE.md and taken back', call("path.join(`${pre}STATE.md`, 'a', '..')"), [1]],
]);

describe('H17: joined paths against path.posix', () => {
  const parts = ["'STATE.md'", "'x'", "'..'", "'a/..'", "'STATE.md/x'", "'../STATE.md'", 'name', 'statePath'];
  // Every list of 1 to 4 parts, depth first, a list before its children.
  const build = (list = []) => [
    ...(list.length > 0 ? [list] : []),
    ...(list.length < 4 ? parts.flatMap((part) => build([...list, part])) : []),
  ];
  const target = (list) => `path.join(${['d', ...list].join(', ')})`;
  // What `path.posix` makes of the join: a quoted part is a literal, `d` is '/r/q'.
  const joined = (list, name) => path.posix.join('/r/q', ...list.map((part) => part === 'name' ? name : part === 'statePath' ? '/r/p/STATE.md' : part.slice(1, -1)));

  test('no join of up to 4 parts that names STATE.md is missed', () => {
    const joins = build();
    const isState = (list) => path.posix.basename(joined(list, 'foo')) === 'STATE.md';
    const found = [];
    for (let at = 0; at < joins.length; at += 500) {
      const some = joins.slice(at, at + 500);
      const lines = new Set(flagged(lf(...some.map(target).map(call))));
      found.push(...some.filter((list, i) => isState(list) && !lines.has(i + 1)).map(target));
    }
    assert.deepStrictEqual(found.slice(0, 5), []);
  });

  // A report for a join that cannot name STATE.md is allowed only where a `..`
  // cancels a part nobody knows, or a STATE.md part.
  test('a join is reported wrongly only where `..` cancels an unknown or a STATE.md part', () => {
    const joins = build();
    const cancels = (list) => {
      const stack = ['unknown']; // `d`
      for (const part of list) {
        const segments = part === 'name' ? ['unknown'] : part === 'statePath' ? ['STATE.md'] : part.slice(1, -1).split('/');
        for (const segment of segments) {
          if (segment !== '..') stack.push(segment);
          else if ([undefined, 'unknown', 'STATE.md'].includes(stack.pop())) return true;
        }
      }
      return false;
    };
    const canBeState = (list) => ['foo', 'STATE.md'].some((name) => path.posix.basename(joined(list, name)) === 'STATE.md');
    const found = [];
    for (let at = 0; at < joins.length; at += 500) {
      const some = joins.slice(at, at + 500);
      const lines = new Set(flagged(lf(...some.map((list) => call(target(list))))));
      found.push(...some.filter((list, i) => lines.has(i + 1) && !canBeState(list) && !cancels(list)).map(target));
    }
    assert.deepStrictEqual(found.slice(0, 5), []);
  });
});

describe('H18: a verdict does not depend on what was asked before it', () => {
  const heads = [
    ["import md = require('./md.cjs');", 'const { link } = md;'],
    ["import * as md from './md.cjs';", 'const m = md;', 'const { link } = m;'],
    ["const rq = require;", "const { link } = rq('./md.cjs');"],
    ['let a = link; let link = a;'],
    ['let a = b; let b = a;', 'const link = a.writeFileSync;'],
    ["const deps = { link: require('fs').linkSync };", 'const link = deps.link;'],
    ['const o = { link: o.link };', 'const { link } = o;'],
    ["let link = () => 'x';", 'link = link || other;'],
    ['let link = q;', 'link = link.path; link = link.join;'],
  ];
  for (const head of heads) {
    test(head.join(' '), () => {
      const names = [...new Set(head.join(' ').match(/\b(?:md|m|rq|a|b|o|deps|link)\b(?=\s*=|\s*})/g) ?? [])];
      const asks = names.map((name) => `${name}();`).join(' ');
      const at = (before, after) => {
        const lines = [...head, before, "link('State', statePath);", after];
        return flagged(lf(...lines)).includes(head.length + 2);
      };
      assert.deepStrictEqual([at(asks, ''), at('', asks)], [at('', ''), at('', '')]);
    });
  }
});
