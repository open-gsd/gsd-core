// RuleTester tests for `local/no-literal-command-form` (#6054, ADR-4909 D5).
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { RuleTester, ESLint } = require('eslint');

const rule = require('../eslint-rules/no-literal-command-form.cjs');

const ruleTester = new RuleTester({ languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' } });
const ERR = [{ messageId: 'literalCommandForm' }];
const SRC = path.join('src', 'x.cjs');
const HOOK = path.join('hooks', 'x.js');

describe('no-literal-command-form', () => {
  test('refused and allowed literals', () => {
    ruleTester.run('no-literal-command-form', rule, {
      valid: [
        { code: "const a = 'skills/gsd-quick/SKILL.md';", filename: SRC },
        { code: "const a = `.claude/commands/gsd-quick.md`;", filename: SRC },
        { code: "const a = '/gsd-core/bin'; const b = 'gsd-quick'; const c = 'gsd-tools';", filename: SRC },
        { code: "const a = '<!-- gsd:section'; const b = '[gsd:dispatch';", filename: SRC },
        { code: '// run /gsd:quick\nconst a = /\\/gsd:quick/;', filename: SRC },
        { code: "const a = '/gsd-quick';", filename: path.join('src', 'runtime-slash.cts') },
        { code: "const a = `$gsd-${name}`;", filename: path.join('src', 'runtime-artifact-conversion.cts') },
        { code: "const a = 'run /gsd:quick'; const b = `/gsd:${x}`;", filename: HOOK },
      ],
      invalid: [
        { code: "const a = 'run /gsd:quick';", filename: SRC, errors: ERR },
        { code: "const a = 'run /gsd-quick --discuss';", filename: SRC, errors: ERR },
        { code: "const a = '$gsd-quick';", filename: SRC, errors: ERR },
        { code: "const a = '/skill:gsd-quick';", filename: SRC, errors: ERR },
        { code: "const a = 'Skill(skill=\"gsd:quick\")';", filename: SRC, errors: ERR },
        { code: 'const a = `(/gsd:${skill})`;', filename: SRC, errors: ERR },
        { code: "const a = '/gsd-' + name;", filename: SRC, errors: ERR },
        { code: "const a = 'run /gsd-quick';", filename: HOOK, errors: ERR },
        { code: "const a = '$gsd-quick';", filename: HOOK, errors: ERR },
      ],
    });
  });

  test('the rule is an error for the sources, the hooks and the hand-written bin files', async () => {
    const eslint = new ESLint({ cwd: path.join(__dirname, '..') });
    for (const file of [
      'src/phase.cts', 'hooks/gsd-statusline.js', 'bin/install.js', 'bin/gsd-mcp-server.js',
      'gsd-core/bin/gsd-tools.cjs', 'gsd-core/bin/verify-reapply-patches.cjs', 'gsd-core/bin/lib/capability-validator.cjs',
    ]) {
      const config = await eslint.calculateConfigForFile(file);
      assert.equal(config.rules['local/no-literal-command-form'][0], 2, file);
    }
  });
});
