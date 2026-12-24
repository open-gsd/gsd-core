'use strict';

// The allow rule of src/token-scanner.cts and docs/reference/gate-predicates.md ("Allowed positions") name the same
// commands, flags and reserved words (#5482). The code side is the compiled module's exported arrays; the real-shell rows of
// tests/token-scanner.process.test.cjs pin what the rule does.

const path = require('node:path');
const { splitLines } = require('../../../gsd-core/bin/lib/text-lines.cjs');

const SCANNER = 'gsd-core/bin/lib/token-scanner.cjs';
const DOCS = 'docs/reference/gate-predicates.md';

const { codeSpans: spans } = require('./lib/audit-milestone-open-work-step.cjs');
const line = (text, start) => splitLines(text).find((l) => l.startsWith(start)) ?? '';
// The names stand before the first full stop of the line.
const documented = (text, start) => spans(line(text, start).split('. ')[0]);
const same = (a, b) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

module.exports = {
  id: 'gate-allow-rule-names',
  issue: '#5482',
  check(ctx) {
    const code = require(path.join(__dirname, '..', '..', '..', SCANNER));
    const CHECKS = [
      ['data commands', (t) => same(documented(t, '- Data commands:'), code.DATA_COMMANDS)],
      ['script runners', (t) => same(documented(t, '- Script runners:'), code.SCRIPT_COMMANDS)],
      ['python flags', (t) => same(documented(t, '- Python flags:'), code.PYTHON_FLAGS)],
      ['reserved words', (t) => same(spans(line(t, 'A command may stand behind')).filter((s) => !s.includes('=')), code.KEYWORDS)],
      ['find flags', (t) => same(spans(line(t, '- Path operand of `find`')).filter((s) => /^-[A-Z]$/.test(s)), code.FIND_PATH_FLAGS)],
      ['integer variables', (t) => same(spans(/bash integer variable \(([^)]*)\)/.exec(t)?.[1] ?? ''), code.INTEGER_VARIABLES)],
      ['refused data options', (t) => {
        // One clause per rule: "`test` and `[` refuse `-v` and `-R`, and `printf` refuses `-v`".
        const documentedRefusals = line(t, '  The variable is any argument.').split(', and ').flatMap((clause) => {
          const names = spans(clause);
          return names.filter((s) => !s.startsWith('-')).flatMap((command) => names.filter((s) => s.startsWith('-')).map((option) => `${command} ${option}`));
        });
        return same(documentedRefusals, Object.entries(code.BLOCKED_DATA_OPTIONS).flatMap(([command, options]) => options.map((option) => `${command} ${option}`)));
      }],
    ];
    const doc = ctx.doc(DOCS);
    for (const [what, holds] of CHECKS) doc.satisfies((text) => holds(text) || `${what} differ`, `${DOCS} and ${SCANNER} must name the same ${what}`);
  },
};
