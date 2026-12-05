'use strict';

/**
 * no-raw-root-resolution.rule.test.cjs (#6047, Phase 5 of #4908, ADR-4908 §6).
 * RuleTester cases for local/no-raw-root-resolution; matrix rows R1-R8, N1-N7, X1-X2, I1.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { RuleTester, Linter } = require('eslint');
const fc = require('fast-check');

const rule = require('../eslint-rules/no-raw-root-resolution.cjs');

const ruleTester = new RuleTester({
  languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' },
});

const BANNED = [
  'findProjectRoot',
  'resolveProjectRoot',
  'setExplicitProjectRoot',
  'resolveWorktreeLinkage',
  'resolveWorktreeContext',
  'resolveWorktreeRoot',
  'resolveMainWorktreeCwd',
];

const resolver = (name, data = name) => ({ messageId: 'rawResolver', data: { name: data } });
const revParse = (flag) => ({ messageId: 'rawRevParse', data: { flag } });

describe('no-raw-root-resolution rule module', () => {
  test('exports create and both messages', () => {
    assert.equal(typeof rule.create, 'function');
    assert.equal(rule.meta.type, 'problem');
    assert.ok(rule.meta.messages.rawResolver);
    assert.ok(rule.meta.messages.rawRevParse);
  });
});

describe('no-raw-root-resolution: invalid', () => {
  for (const name of BANNED) {
    test(`R1: a call to ${name} is reported`, () => {
      ruleTester.run('no-raw-root-resolution', rule, {
        valid: [],
        invalid: [{ code: `${name}(process.cwd());`, errors: [resolver(name)] }],
      });
    });
  }

  test('R2: a member call is reported by its property name', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      valid: [],
      invalid: [
        { code: 'core.resolveWorktreeRoot(x);', errors: [resolver('resolveWorktreeRoot')] },
        { code: 'a.b.findProjectRoot();', errors: [resolver('findProjectRoot')] },
      ],
    });
  });

  test('R3-R8: an argv array holding rev-parse and a root flag is reported', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      valid: [],
      invalid: [
        { code: "run(['rev-parse', '--show-toplevel']);", errors: [revParse('--show-toplevel')] },
        { code: "run(['rev-parse', '--git-common-dir']);", errors: [revParse('--git-common-dir')] },
        { code: "run(['-C', d, 'rev-parse', '--show-toplevel']);", errors: [revParse('--show-toplevel')] },
        { code: "run(['rev-parse', '--git-dir', '--show-toplevel']);", errors: [revParse('--show-toplevel')] },
        {
          code: "run(['rev-parse', '--show-toplevel', '--git-common-dir']);",
          errors: [revParse('--show-toplevel'), revParse('--git-common-dir')],
        },
        { code: 'run([`rev-parse`, `--show-toplevel`]);', errors: [revParse('--show-toplevel')] },
      ],
    });
  });

  test('X2: only the exact seam path is exempt', () => {
    const code = "run(['rev-parse', '--show-toplevel']);";
    ruleTester.run('no-raw-root-resolution', rule, {
      valid: [],
      invalid: [
        { code, filename: 'src/project-context.cts.bak', errors: [revParse('--show-toplevel')] },
        { code, filename: 'other/src/project-context.cjs', errors: [revParse('--show-toplevel')] },
        { code, filename: 'src/not-project-context.cts', errors: [revParse('--show-toplevel')] },
      ],
    });
  });

  test('I1: each node is reported once, in source order', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      valid: [],
      invalid: [
        {
          code: "findProjectRoot(a);\nrun(['rev-parse', '--git-common-dir']);\nresolveMainWorktreeCwd(b);",
          errors: [resolver('findProjectRoot'), revParse('--git-common-dir'), resolver('resolveMainWorktreeCwd')],
        },
      ],
    });
  });
});

describe('no-raw-root-resolution: static command strings', () => {
  test('S1: a static string naming rev-parse and a root flag, passed to the exec family, is reported', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      valid: [],
      invalid: [
        { code: "execSync('git rev-parse --show-toplevel');", errors: [revParse('--show-toplevel')] },
        { code: 'cp.spawnSync(`git -C x rev-parse --git-common-dir`);', errors: [revParse('--git-common-dir')] },
        { code: "exec('git rev-parse --git-dir --show-toplevel', cb);", errors: [revParse('--show-toplevel')] },
      ],
    });
  });

  test('S2: other strings and calls are not reported', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      invalid: [],
      valid: [
        "execSync('git rev-parse --git-dir');",
        'execSync(cmd);',
        "console.log('git rev-parse --show-toplevel');",
        'execSync(`git rev-parse ${flag} --show-toplevel`);',
        "foo('git rev-parse --show-toplevel');",
      ],
    });
  });
});

describe('no-raw-root-resolution: property', () => {
  const linter = new Linter();
  const messages = (code) => linter.verify(
    code,
    [{
      files: ['**/*.js'],
      plugins: { l: { rules: { r: rule } } },
      rules: { 'l/r': 'error' },
      languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' },
    }],
    { filename: 'x.js' },
  );
  const word = fc.string().filter((s) => s !== '--show-toplevel' && s !== '--git-common-dir');

  test('an argv of other words is never reported; one banned flag anywhere is reported exactly once', () => {
    fc.assert(
      fc.property(fc.array(word, { maxLength: 6 }), fc.nat(), (words, at) => {
        const argv = ['rev-parse', ...words];
        assert.deepEqual(messages(`run(${JSON.stringify(argv)});`), []);
        const withFlag = [...argv];
        withFlag.splice(at % (withFlag.length + 1), 0, '--show-toplevel');
        assert.equal(messages(`run(${JSON.stringify(withFlag)});`).length, 1);
      }),
    );
  });
});

describe('no-raw-root-resolution: valid', () => {
  test('N1: other rev-parse queries', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      invalid: [],
      valid: [
        "run(['rev-parse', '--git-dir']);",
        "run(['rev-parse', 'HEAD']);",
        "run(['rev-parse', '--is-inside-work-tree']);",
        "run(['rev-parse', '--show-prefix']);",
      ],
    });
  });

  test('N2: a root flag without rev-parse', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      invalid: [],
      valid: ["run(['--show-toplevel']);", "run(['status', '--show-toplevel']);"],
    });
  });

  test('N3-N4: a run-time element is not seen (documented limit)', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      invalid: [],
      valid: ["run(['rev-parse', flag]);", 'run([`rev-parse`, `${flag}`]);', "run(['rev-parse', `--show-${x}`]);"],
    });
  });

  test('N5: names that are not calls', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      invalid: [],
      valid: [
        'const f = findProjectRoot;',
        "const s = 'findProjectRoot';",
        'const o = { findProjectRoot: 1 };',
        "x['findProjectRoot']();",
      ],
    });
  });

  test('N6: banned text inside a comment', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      invalid: [],
      valid: ["// findProjectRoot(x) and ['rev-parse', '--show-toplevel']\nconst a = 1;"],
    });
  });

  test('N7: the seam API itself', () => {
    ruleTester.run('no-raw-root-resolution', rule, {
      invalid: [],
      valid: ['resolveProjectContext(cwd);', 'probeGitTopLevel(dir, runner);', 'probeGitDirs(dir, runner);'],
    });
  });

  test('X1: the seam file is exempt, with either path separator', () => {
    const code = "findProjectRoot(a);\nrun(['rev-parse', '--show-toplevel', '--git-common-dir']);";
    ruleTester.run('no-raw-root-resolution', rule, {
      invalid: [],
      valid: [
        { code, filename: 'src/project-context.cts' },
        { code, filename: '/repo/src/project-context.cts' },
        { code, filename: 'C:\\repo\\src\\project-context.cts' },
      ],
    });
  });
});
