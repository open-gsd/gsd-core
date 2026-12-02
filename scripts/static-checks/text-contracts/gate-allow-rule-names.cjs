'use strict';

// The allow rule of src/token-scanner.cts and docs/reference/gate-predicates.md ("Allowed positions") name the same
// commands, flags and reserved words (#5482). Both files are read as text; the real-shell rows of
// tests/token-scanner.process.test.cjs pin what the rule does.

const SOURCE = 'src/token-scanner.cts';
const DOCS = 'docs/reference/gate-predicates.md';

// The text between the first `[` after `const NAME ... =` and its `]`.
function literal(text, name) {
  const start = text.indexOf(`const ${name}`);
  if (start < 0) return '';
  const open = text.indexOf('[', text.indexOf('=', start));
  return text.slice(open, text.indexOf(']', open));
}
const quoted = (text) => [...text.matchAll(/'([^']{1,20})'/g)].map((m) => m[1]);
const spans = (text) => text.split('`').filter((_, i) => i % 2 === 1);
const line = (text, start) => text.split('\n').find((l) => l.startsWith(start)) ?? '';
// The names stand before the first full stop of the line.
const documented = (text, start) => spans(line(text, start).split('. ')[0]);
const same = (a, b) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

const CHECKS = [
  ['data commands', (t) => same(documented(t, '- Data commands:'), quoted(literal(t, 'DATA_COMMANDS')))],
  ['script runners', (t) => same(documented(t, '- Script runners:'), [...quoted(literal(t, 'SCRIPT_COMMANDS')), ...quoted(literal(t, 'SHELL_COMMANDS'))])],
  ['python flags', (t) => same(documented(t, '- Python flags:'), quoted(literal(t, 'PYTHON_FLAGS')))],
  ['reserved words', (t) => same(spans(line(t, 'A command may stand behind')).filter((s) => !s.includes('=')), quoted(literal(t, 'KEYWORDS')))],
  ['find flags', (t) => same(spans(line(t, '- Path operand of `find`')).filter((s) => /^-[A-Z]$/.test(s)), quoted(literal(t, 'FIND_PATH_FLAGS')))],
  ['refused data options', (t) => same(spans(line(t, '  The variable is any argument.')).filter((s) => s.startsWith('-')), quoted(literal(t, 'BLOCKED_DATA_OPTIONS')))],
];

module.exports = {
  id: 'gate-allow-rule-names',
  issue: '#5482',
  check(ctx) {
    const both = ctx.docs([SOURCE, DOCS]);
    for (const [what, holds] of CHECKS) both.satisfies((text) => holds(text) || `${what} differ`, `${DOCS} and ${SOURCE} must name the same ${what}`);
  },
};
