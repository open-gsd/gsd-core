'use strict';

/**
 * #6884: the rows of the "Comment filter by language" section of
 * planner-antipatterns.md, parsed from the reference itself. Every test that
 * scans a documented filter builds its pattern from these rows, never from a
 * copied literal, so the doc and the tests cannot diverge.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');

const REFERENCE = path.join(__dirname, '..', '..', 'gsd-core', 'references', 'planner-antipatterns.md');
const SECTION = 'Comment filter by language';

// The language lists the section must carry a row for, in document order.
const LANGUAGES = [
  'shell, Python, Ruby, Perl, R, YAML, TOML',
  'C, C++, Objective-C',
  'Java, Kotlin, Scala, Swift, C#, PHP, Dart, JavaScript, TypeScript, Go, Rust',
  'SQL, Lua, Haskell',
];

// The section's text, from its heading to the next `##` or `###` heading.
const sectionBody = () => {
  const content = fs.readFileSync(REFERENCE, 'utf8');
  const start = content.indexOf(`### ${SECTION}`);
  assert.ok(start !== -1, `planner-antipatterns.md must carry a "${SECTION}" section`);
  const rest = content.slice(start + 1);
  const end = rest.search(/\n#{2,3} /);
  return rest.slice(0, end === -1 ? undefined : end);
};

// The anchored construct patterns rule 1 of the section gives: every backticked
// span of the numbered line `1. ...` that starts with `^`.
const ruleOneExamples = () => {
  const line = splitLines(sectionBody()).find((l) => l.startsWith('1. '));
  assert.ok(line, 'the section must carry a rule 1 line');
  const spans = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  return spans.filter((s) => s.startsWith('^'));
};

// Rows of the section: `- <languages>: \`<pattern>\``.
const referenceRows = () => {
  const body = sectionBody();
  const rows = [];
  for (const line of splitLines(body)) {
    const m = /^- ([^:`]+): `([^`]+)`(.*)$/.exec(line);
    if (m) rows.push({ languages: m[1], pattern: m[2], note: m[3] });
  }
  return rows;
};

// The documented filters are POSIX ERE. Their POSIX classes are translated to
// explicit C-locale ranges inside the bracket expression: `[:space:]` is exactly
// space, \t, \n, \v, \f, \r (JS `\s` also matches NBSP and BOM). Only the
// classes the section uses are translated; any other class is refused.
const POSIX_CLASSES = {
  space: ' \\t\\n\\v\\f\\r',
  alnum: 'A-Za-z0-9',
  alpha: 'A-Za-z',
  digit: '0-9',
  upper: 'A-Z',
  lower: 'a-z',
};
const toRegExp = (pattern) => {
  const translated = pattern.replace(/\[:([a-z]+):\]/g, (m, name) => POSIX_CLASSES[name] ?? m);
  assert.ok(!/\[:[a-z]+:\]/.test(translated), `unsupported POSIX class in ${pattern}`);
  return new RegExp(translated);
};

// The pattern of the row whose language list starts with `prefix`.
const patternFor = (prefix) => {
  const row = referenceRows().find((r) => r.languages.startsWith(prefix));
  assert.ok(row, `the reference must carry a row starting with ${prefix}`);
  return row.pattern;
};

module.exports = { REFERENCE, SECTION, LANGUAGES, sectionBody, ruleOneExamples, referenceRows, toRegExp, patternFor };
