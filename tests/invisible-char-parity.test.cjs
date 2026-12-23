'use strict';

/**
 * #6724 parity guard: `src/security.cts` owns the definition of "invisible character"
 * (INVISIBLE_CHAR_PATTERN + STRAY_VARIATION_SELECTOR_PATTERN, used by listInvisibleChars and
 * stripInvisibleChars). A hook cannot require the compiled CLI, so both hooks
 * (gsd-prompt-guard.js, gsd-read-injection-scanner.js) read one copy from
 * hooks/lib/invisible-chars.js. This test holds that copy to the store in-process: equal
 * pattern strings, equal compiled `.source` and `.flags`, and identical list and strip output
 * at the boundary of every range in either pattern, in several contexts.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');
const security = require('../gsd-core/bin/lib/security.cjs');
const lib = require('../hooks/lib/invisible-chars.js');

const cp = (...codes) => String.fromCodePoint(...codes);
const MAX_CODE_POINT = 0x10ffff;
const isSurrogate = (c) => c >= 0xd800 && c <= 0xdfff;

// Contexts that exercise the first pass, the stray-selector pass, an ASCII neighbour, a keycap base,
// a non-ASCII neighbour and a selector exposed once a zero-width character is removed.
const CONTEXTS = [
  (c) => `a${c}b`,
  (c) => c,
  (c) => `1${c}`,
  (c) => `#${c}`,
  (c) => `${cp(0x2764)}${c}`,
  (c) => `a${cp(0x200b)}${c}b`,
  (c) => `@${c}`,
  (c) => ` ${c}`,
];

// Every code point at the edge of a range or a single escape in either pattern, plus its neighbours
// (start-1, start, end, end+1). The escapes are parsed out of the pattern strings, so a range edit in
// either pattern is covered without touching this test. \p{Default_Ignorable_Code_Point} is not an
// escape list: its runs are derived by scanning the Unicode scalar values once against the property.
function boundaryCodePoints() {
  const edges = new Set();
  for (const pattern of [lib.INVISIBLE_CHAR_PATTERN, lib.STRAY_VARIATION_SELECTOR_PATTERN, security.INVISIBLE_CHAR_PATTERN, security.STRAY_VARIATION_SELECTOR_PATTERN]) {
    for (const m of pattern.matchAll(/\\u\{([0-9A-Fa-f]+)\}|\\u([0-9A-Fa-f]{4})/g)) edges.add(parseInt(m[1] ?? m[2], 16));
  }
  const ignorable = /^\p{Default_Ignorable_Code_Point}$/u;
  let prev = false;
  for (let c = 0; c <= MAX_CODE_POINT; c++) {
    if (isSurrogate(c)) continue;
    const now = ignorable.test(cp(c));
    if (now && !prev) edges.add(c);
    if (!now && prev) edges.add(c - 1);
    prev = now;
  }
  const out = new Set();
  for (const e of edges) {
    for (const c of [e - 1, e, e + 1]) {
      if (c >= 0 && c <= MAX_CODE_POINT && !isSurrogate(c)) out.add(c);
    }
  }
  return out;
}

function compiled(pattern) {
  const re = new RegExp(pattern, 'gu');
  return { source: re.source, flags: re.flags };
}

describe('invisible-character definition: hooks/lib/invisible-chars.js is held to src/security.cts', () => {
  test('the store and the hook lib export the same four names', () => {
    for (const name of ['INVISIBLE_CHAR_PATTERN', 'STRAY_VARIATION_SELECTOR_PATTERN']) {
      assert.equal(typeof security[name], 'string', `security.${name}`);
      assert.equal(typeof lib[name], 'string', `lib.${name}`);
    }
    for (const name of ['listInvisibleChars', 'stripInvisibleChars']) {
      assert.equal(typeof security[name], 'function', `security.${name}`);
      assert.equal(typeof lib[name], 'function', `lib.${name}`);
    }
  });

  for (const name of ['INVISIBLE_CHAR_PATTERN', 'STRAY_VARIATION_SELECTOR_PATTERN']) {
    test(`${name} is string-equal in the lib and the store, and compiles to the same source and flags`, () => {
      assert.equal(lib[name], security[name]);
      assert.deepEqual(compiled(lib[name]), compiled(security[name]));
      assert.equal(compiled(lib[name]).flags, 'gu');
    });
  }

  test('listInvisibleChars and stripInvisibleChars agree with the store at the start-1, start, end and end+1 of every range and single code point in either pattern, in every context', () => {
    const boundaries = boundaryCodePoints();
    const diverging = [];
    for (const c of boundaries) {
      const ch = cp(c);
      for (let k = 0; k < CONTEXTS.length; k++) {
        const text = CONTEXTS[k](ch);
        const listed = lib.listInvisibleChars(text);
        const same = JSON.stringify(listed) === JSON.stringify(security.listInvisibleChars(text))
          && lib.stripInvisibleChars(text) === security.stripInvisibleChars(text)
          // strip removes exactly the characters list reports
          && text.length - lib.stripInvisibleChars(text).length === listed.join('').length;
        if (!same) diverging.push(`context ${k} U+${c.toString(16).toUpperCase()}`);
      }
    }
    assert.deepEqual(diverging.slice(0, 20), []);
    // the boundary set is derived, not empty: both patterns' escapes and the Default_Ignorable_Code_Point runs contribute
    assert.ok(boundaries.size >= 100,`boundary set has ${boundaries.size} code points`);
    for (const c of [0x200b, 0x1d173, 0xe0100, 0xe01ef, 0xe01f0, 0x1f3f4, 0xe007f, 0xe0080, 0xfe0f]) {
      assert.ok(boundaries.has(c), `U+${c.toString(16).toUpperCase()} is a boundary`);
    }
  });

  test('the subdivision flags survive and a different tag run does not', () => {
    const flag = (...tags) => cp(0x1f3f4, ...tags, 0xe007f);
    const england = flag(0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067);
    const scotland = flag(0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074);
    const wales = flag(0xe0067, 0xe0062, 0xe0077, 0xe006c, 0xe0073);
    const texas = flag(0xe0075, 0xe0073, 0xe0074, 0xe0078);
    for (const f of [england, scotland, wales]) {
      assert.deepEqual(lib.listInvisibleChars(`x ${f} y`), []);
      assert.equal(lib.stripInvisibleChars(`x ${f} y`), `x ${f} y`);
    }
    assert.notDeepEqual(lib.listInvisibleChars(`x ${texas} y`), []);
  });

  test('property: the lib equals the store on arbitrary text drawn from the characters that matter', () => {
    const interesting = fc.constantFrom(
      0x20, 0x41, 0x5b, 0x23, 0x2a, 0x30, 0x39, 0xa0, 0xad, 0x2028, 0x2029, 0x202f, 0x200b, 0x200d, 0xfeff,
      0xfe00, 0xfe0e, 0xfe0f, 0xe0100, 0xe01ef, 0xe01f0, 0xe0001, 0xe0067, 0xe007f, 0x1f3f4, 0x2764, 0x8449, 0x20e3, 0x1d173, 0x1d174,
    );
    const anyScalar = fc.integer({ min: 0, max: MAX_CODE_POINT }).filter((c) => !isSurrogate(c));
    const text = fc.array(fc.oneof(interesting, anyScalar), { maxLength: 24 }).map((codes) => cp(...codes));
    fc.assert(fc.property(text, (t) => {
      assert.deepEqual(lib.listInvisibleChars(t), security.listInvisibleChars(t));
      assert.equal(lib.stripInvisibleChars(t), security.stripInvisibleChars(t));
    }));
  });
});
