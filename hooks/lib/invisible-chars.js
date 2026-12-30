'use strict';

// invisible-chars.js — the shared "invisible character" definition for the hooks (#6724).
//
// gsd-prompt-guard.js (PreToolUse scan of writes into .planning/) and
// gsd-read-injection-scanner.js (PostToolUse scan of Read/WebFetch/WebSearch content) both
// require this module, so the two surfaces cannot drift (the same reason
// injection-patterns.js is shared). A hook cannot require the compiled CLI, so this file
// carries the definition src/security.cts owns (INVISIBLE_CHAR_PATTERN,
// STRAY_VARIATION_SELECTOR_PATTERN, listInvisibleChars, stripInvisibleChars).
// tests/invisible-char-parity.test.cjs holds the two copies to string-equal patterns and to
// identical output at the boundary of every range in either pattern.
//
// Staging: GSD_HOOK_LIB_FILES (src/install-file-plan.cts) lists this file for the shared-bundle
// runtimes; the Cursor stager discovers require('./lib/...') and the plugin path ships
// hooks/lib/ wholesale. Keep this file free of the literal gsd-colon marker; the stager
// rewrites it in staged hook content.

// Every Default_Ignorable_Code_Point plus U+2028, U+2029 and U+202F, except the variation
// selectors (U+FE00-FE0F, U+E0100-E01EF) that carry emoji and CJK glyph selection. Group 1
// captures the three RGI subdivision flags (England, Scotland, Wales); any other tag run is
// invisible.
const INVISIBLE_CHAR_PATTERN =
  '(\\u{1F3F4}\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})\\u{E007F})' +
  '|(?![\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}])[\\p{Default_Ignorable_Code_Point}\\u2028\\u2029\\u202F]';

// A run of variation selectors after any ASCII character other than 0-9, # and *: ASCII
// letters, punctuation and spaces have no variant glyph, so a selector there only hides a
// marker such as [SYS<FE0F>TEM]. Keycaps keep theirs; selectors after non-ASCII characters
// are kept. Applied after INVISIBLE_CHAR_PATTERN has removed the ignorables.
const STRAY_VARIATION_SELECTOR_PATTERN =
  '(?<=[\\u0000-\\u007F])(?<![0-9#*])[\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}]+';

// Remove every invisible character; valid subdivision flags survive.
function stripInvisibleChars(text) {
  const reduced = text.replace(new RegExp(INVISIBLE_CHAR_PATTERN, 'gu'), (_m, flag) => flag ?? '');
  return reduced.replace(new RegExp(STRAY_VARIATION_SELECTOR_PATTERN, 'gu'), '');
}

// The invisible characters in `text`: first-pass characters in order, then stray variation selectors.
function listInvisibleChars(text) {
  const found = [];
  let reduced = '';
  let last = 0;
  for (const m of text.matchAll(new RegExp(INVISIBLE_CHAR_PATTERN, 'gu'))) {
    reduced += text.slice(last, m.index);
    last = m.index + m[0].length;
    if (m[1] === undefined) found.push(m[0]);
    else reduced += m[0];
  }
  reduced += text.slice(last);
  for (const m of reduced.matchAll(new RegExp(STRAY_VARIATION_SELECTOR_PATTERN, 'gu'))) found.push(m[0]);
  return found;
}

module.exports = { INVISIBLE_CHAR_PATTERN, STRAY_VARIATION_SELECTOR_PATTERN, listInvisibleChars, stripInvisibleChars };
