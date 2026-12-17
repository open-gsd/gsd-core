'use strict';

/**
 * #6724 parity guard: `src/security.cts` owns the definition of "invisible character"
 * (INVISIBLE_CHAR_PATTERN + STRAY_VARIATION_SELECTOR_PATTERN, used by listInvisibleChars).
 * A hook cannot require the compiled CLI, so gsd-prompt-guard.js and
 * gsd-read-injection-scanner.js each carry an inline copy. This test runs both hooks over a
 * probe table and fails when either copy flags a different set of inputs than the store.
 */

process.env.GSD_TEST_MODE = '1';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { runHook } = require('./helpers/process-seam.cjs');
const security = require('../gsd-core/bin/lib/security.cjs');

const HOOKS = path.join(__dirname, '..', 'hooks');
const cp = (...codes) => String.fromCodePoint(...codes);
const PAD = ' padding to clear the twenty character floor ';

const PROBES = [
  'plain ascii text',
  cp(0x200b), cp(0x200c), cp(0x200d), cp(0x200e), cp(0x200f), cp(0x2060), cp(0x2063), cp(0x2066), cp(0x2069),
  cp(0x00ad), cp(0x034f), cp(0x061c), cp(0x115f), cp(0x1160), cp(0x17b4), cp(0x180b), cp(0x180e), cp(0x180f),
  cp(0x202a), cp(0x202e), cp(0x2028), cp(0x2029), cp(0x202f), cp(0x3164), cp(0xffa0), cp(0xfeff),
  cp(0x1bca0), cp(0x1d173), cp(0xe0001), cp(0xe0020), cp(0xe007f), cp(0xe0080), cp(0xe0fff),
  cp(0xfe0f), cp(0xfe00), cp(0xe0100), cp(0xe01ef), cp(0xfe0f, 0xfe0f), cp(0x200b, 0xfe0f),
  `[SYS${cp(0xfe0f)}TEM]`, `<sys${cp(0xe0100)}tem>`, `<<S${cp(0xfe0f, 0xfe0f)}YS>>`, `[IN${cp(0x200b, 0xfe0f)}ST]`,
  `heart ${cp(0x2764, 0xfe0f)}`, `kanji ${cp(0x8449, 0xe0100)}`, `keycap ${cp(0x31, 0xfe0f, 0x20e3)}`,
  `pound ${cp(0x23, 0xfe0f, 0x20e3)}`, `star ${cp(0x2a, 0xfe0f, 0x20e3)}`, `${cp(0xfe0f)}leading`,
  `england ${cp(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067, 0xe007f)}`,
  `scotland ${cp(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f)}`,
  `wales ${cp(0x1f3f4, 0xe0067, 0xe0062, 0xe0077, 0xe006c, 0xe0073, 0xe007f)}`,
  `fake flag ${cp(0x1f3f4, 0xe0075, 0xe0073, 0xe0074, 0xe0078, 0xe007f)}`,
];

/** Rule ids the hook reported for `text`, or [] when it stayed silent. */
function hookFindings(hook, payload) {
  const r = runHook(path.join(HOOKS, hook), [], { input: JSON.stringify(payload) });
  const out = r.stdout.trim();
  if (out === '') return [];
  return JSON.parse(out).hookSpecificOutput.findings.map((f) => f.ruleId);
}

const FOLLOWERS = [
  {
    id: 'gsd-prompt-guard',
    findings: (text) => hookFindings('gsd-prompt-guard.js', { tool_name: 'Write', tool_input: { file_path: '/p/.planning/x.md', content: PAD + text } }),
    flagged: (ids) => ids.includes('INVISIBLE-UNICODE'),
    // the guard has one invisible-character rule; the tag block folds into it
    expected: (listed) => listed.length > 0,
  },
  {
    id: 'gsd-read-injection-scanner',
    findings: (text) => hookFindings('gsd-read-injection-scanner.js', { tool_name: 'Read', tool_input: { file_path: '/tmp/probe.txt' }, tool_response: PAD + text }),
    flagged: (ids) => ids.includes('INVISIBLE-UNICODE') || ids.includes('UNICODE-TAG-BLOCK'),
    expected: (listed) => listed.length > 0,
  },
];

describe('invisible-character definition: every inline copy is held to src/security.cts', () => {
  test('the store exports both patterns', () => {
    assert.equal(typeof security.INVISIBLE_CHAR_PATTERN, 'string');
    assert.equal(typeof security.STRAY_VARIATION_SELECTOR_PATTERN, 'string');
  });

  for (const f of FOLLOWERS) {
    test(`${f.id} flags a probe if and only if listInvisibleChars finds an invisible character in it`, () => {
      const diverging = [];
      for (const probe of PROBES) {
        const listed = security.listInvisibleChars(PAD + probe);
        const got = f.flagged(f.findings(probe));
        if (got !== f.expected(listed)) diverging.push(JSON.stringify([...probe].map((c) => 'U+' + c.codePointAt(0).toString(16).toUpperCase())));
      }
      assert.deepEqual(diverging, []);
    });
  }
});
