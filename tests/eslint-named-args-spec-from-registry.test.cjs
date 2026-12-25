'use strict';

/**
 * eslint-named-args-spec-from-registry.test.cjs
 *
 * RuleTester unit tests for local/named-args-spec-from-registry (#6087, ADR-4909 D1).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ESLint, RuleTester } = require('eslint');

const rule = require('../eslint-rules/named-args-spec-from-registry.cjs');

const ruleTester = new RuleTester({
  languageOptions: {
    ecmaVersion: 2022,
    sourceType: 'commonjs',
  },
});

describe('named-args-spec-from-registry rule', () => {
  test('exports meta and create', () => {
    assert.strictEqual(typeof rule.meta, 'object');
    assert.strictEqual(typeof rule.create, 'function');
    assert.ok(rule.meta.messages.inlineSpec);
    assert.ok(rule.meta.messages.adhocFlag);
  });

  test('valid and invalid cases', () => {
    ruleTester.run('named-args-spec-from-registry', rule, {
      valid: [
        { code: "parseNamedArgsOrExit(args, specFor('x'), error);" },
        { code: "parseNamedArgs(args, specFor('a.b'));" },
        { code: "if (tok.startsWith('--')) {}" },
        { code: "args.indexOf('--');" },
        { code: "foo.indexOf('x');" },
        // A spec variable initialised from specFor() in the same scope is a registry spec.
        { code: "const spec = specFor('x'); parseNamedArgsOrExit(args, spec, error); positionalWords(args, spec);" },
        { code: "function f() { const spec = specFor('x'); parseNamedArgs(args, spec); }" },
        // Generic shape tests and non-flag cases stay valid.
        { code: "switch (tok) { case 'plain': break; case '--': break; }" },
        { code: "/^--$/.test(tok); /^foo/.test(tok); tok.match(/^-x/);" },
        { code: "['a', 'b'].includes(tok); new Set(['a', '--']).has(tok);" },
        { code: "const F = 'raw'; args.includes(F);" },
        { code: "const F = '--raw'; other.includes(F2);" },
        // #6090: a literal of hyphens and `>` only is a marker, not a flag.
        { code: "line.startsWith('---'); text.includes('-->'); if (line === '---') {}" },
        { code: "switch (line) { case '---': break; } ['-->'].includes(line);" },
        // Only the argv receivers make a variable argument a flag read.
        { code: 'list.includes(name); names.indexOf(name);' },
        { code: "const F = '--'; tok === F; const M = '---'; line.startsWith(M);" },
        { code: "const FLAGS = { x: 'raw' }; args.includes(FLAGS.x);" },
        { code: 'list.some(a => a === name); args.some(a => a === 1); args.some(a => a.id === name);' },
        { code: 'list.slice(1).includes(name);' },
        { code: "const [A] = Object.freeze(['raw']); tok === A;" },
      ],
      invalid: [
        // #6090: a constant destructured from a frozen list of flags.
        {
          code: "const FLAGS = Object.freeze(['--plans', '--gaps']); const [P, G] = FLAGS; tok === G;",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--gaps' } }],
        },
        // #6090 review: a flag name held in a constant, or an argv copy searched for a name.
        {
          code: "const F = '--raw'; tok === F;",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--raw' } }],
        },
        {
          code: "const F = '--cwd='; tok.startsWith(F);",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--cwd=' } }],
        },
        {
          code: "const F = '--raw'; switch (tok) { case F: break; }",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--raw' } }],
        },
        {
          code: "const FLAGS = { x: '--raw' }; args.includes(FLAGS.x);",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--raw' } }],
        },
        {
          code: 'function f(args, name) { return args.slice(2).includes(name); }',
          errors: [{ messageId: 'adhocFlag', data: { literal: 'name' } }],
        },
        {
          code: 'function f(args, name) { return args.some(a => a === name); }',
          errors: [{ messageId: 'adhocFlag', data: { literal: 'name' } }],
        },
        // #6090: argv searched for a name that is not written here.
        {
          code: 'function f(args, name) { return args.indexOf(name); }',
          errors: [{ messageId: 'adhocFlag', data: { literal: 'name' } }],
        },
        {
          code: 'function f(argv, name) { return argv.includes(name); }',
          errors: [{ messageId: 'adhocFlag', data: { literal: 'name' } }],
        },
        {
          code: "let F = '--raw'; rest.includes(F);",
          errors: [{ messageId: 'adhocFlag', data: { literal: 'F' } }],
        },
        {
          code: 'parseNamedArgsOrExit(args, { flags: {} }, error);',
          errors: [{ messageId: 'inlineSpec' }],
        },
        {
          code: 'parseNamedArgs(args, spec);',
          errors: [{ messageId: 'inlineSpec' }],
        },
        {
          code: "args.indexOf('--raw');",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--raw' } }],
        },
        {
          code: 'args.includes(`--${n}`);',
          errors: [{ messageId: 'adhocFlag', data: { literal: '--' } }],
        },
        {
          code: "a === '--files';",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--files' } }],
        },
        {
          code: "'--x' !== tok;",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--x' } }],
        },
        {
          code: "tok.startsWith('--cwd=');",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--cwd=' } }],
        },
        {
          code: "args.find(a => a.startsWith('--project-dir='));",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--project-dir=' } }],
        },
        // switch cases
        {
          code: "switch (tok) { case '--raw': break; }",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--raw' } }],
        },
        {
          code: "switch (tok) { case 'a': case '--x': break; default: break; }",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--x' } }],
        },
        // regex literals
        {
          code: '/^--dry-run$/.test(tok);',
          errors: [{ messageId: 'adhocFlag', data: { literal: '/^--dry-run$/' } }],
        },
        {
          code: 'tok.match(/^--cwd=(.*)$/);',
          errors: [{ messageId: 'adhocFlag', data: { literal: '/^--cwd=(.*)$/' } }],
        },
        {
          code: '/^--ws(?:=|$)/.exec(tok);',
          errors: [{ messageId: 'adhocFlag', data: { literal: '/^--ws(?:=|$)/' } }],
        },
        // flag sets and arrays
        {
          code: "new Set(['--raw', '--json']).has(tok);",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--raw' } }],
        },
        {
          code: "const KNOWN = new Set(['a', '--x']);",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--x' } }],
        },
        {
          code: "['--raw', '--json'].includes(tok);",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--raw' } }],
        },
        {
          code: "['x', '--json'].indexOf(tok);",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--json' } }],
        },
        // an identifier bound to a flag literal
        {
          code: "const FLAG = '--raw'; args.includes(FLAG);",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--raw' } }],
        },
        {
          code: "const FLAG = '--files'; function f() { return args.indexOf(FLAG); }",
          errors: [{ messageId: 'adhocFlag', data: { literal: '--files' } }],
        },
        // a spec that is not initialised from specFor()
        {
          code: "const spec = { valueFlags: [] }; parseNamedArgs(args, spec);",
          errors: [{ messageId: 'inlineSpec' }],
        },
        {
          code: "let spec = specFor('x'); parseNamedArgs(args, spec);",
          errors: [{ messageId: 'inlineSpec' }],
        },
        {
          code: "const spec = other(); parseNamedArgs(args, spec);",
          errors: [{ messageId: 'inlineSpec' }],
        },
      ],
    });
  });
});

// #6090: the `.cts` sources write such a constant `as const`.
test('a constant written `as const` is read as its value', () => {
  const tsTester = new RuleTester({ languageOptions: { parser: require('typescript-eslint').parser } });
  tsTester.run('named-args-spec-from-registry', rule, {
    valid: [{ code: "const F = 'raw' as const; tok === F;" }],
    invalid: [
      {
        code: "const F = '--raw' as const; tok === F;",
        errors: [{ messageId: 'adhocFlag', data: { literal: '--raw' } }],
      },
      {
        code: "const FLAGS = Object.freeze(['--plans'] as const); const [P] = FLAGS; tok === P;",
        errors: [{ messageId: 'adhocFlag', data: { literal: '--plans' } }],
      },
    ],
  });
});

// #6088: the files whose verbs moved onto the registry are linted by the rule, so a new inline spec
// or hand-read flag in one of them is an error.
describe('eslint.config.mjs applies named-args-spec-from-registry to the migrated files (#6088)', () => {
  const root = path.join(__dirname, '..');
  const eslint = new ESLint({ cwd: root });
  const MIGRATED = [
    'gsd-core/bin/gsd-tools.cjs',
    ...['audit', 'init', 'phase', 'phases', 'roadmap', 'state', 'validate', 'verification', 'verify']
      .map((family) => `src/${family}-command-router.cts`),
    'src/audit.cts',
    'src/milestone.cts',
    'src/milestone-release-tags.cts',
    'src/phase.cts',
    'src/quick-resume.cts',
    'src/verification.cts',
  ];

  for (const file of MIGRATED) {
    test(`${file}: the rule is an error`, async () => {
      const config = await eslint.calculateConfigForFile(path.join(root, file));
      // Severity 2 is 'error'.
      assert.strictEqual(config?.rules?.['local/named-args-spec-from-registry']?.[0], 2, file);
    });
  }
});

// #6089 matrix row 26: the orchestration and gate routers, and every gate file (`src/gate-*.cts`,
// all of which may read argv), report a hand-written flag read, and none is left in them.
describe('eslint.config.mjs applies named-args-spec-from-registry to the routers and gates (#6089)', () => {
  const root = path.join(__dirname, '..');
  // With CI=true the TypeScript parser infers a single run and reads the file from disk, so it
  // would not see the line added to the text below.
  const eslint = new ESLint({
    cwd: root,
    overrideConfig: { languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } } },
  });
  const RULE = 'local/named-args-spec-from-registry';
  const MIGRATED = [
    ...['check', 'claude-orchestration', 'graphify', 'quick-batch', 'refactor-trigger'].map((f) => `src/${f}-command-router.cts`),
    ...fs.readdirSync(path.join(root, 'src')).filter((f) => /^gate-.*\.cts$/.test(f)).map((f) => `src/${f}`),
  ];
  const hits = (results) => results.flatMap((r) => r.messages.filter((m) => m.ruleId === RULE));

  for (const file of MIGRATED) {
    test(`${file}: a hand-written read is reported, and none is there`, async () => {
      const filePath = path.join(root, file);
      const source = fs.readFileSync(filePath, 'utf8');
      const injected = await eslint.lintText(`${source}\ndeclare const argv6089: string[];\nargv6089.indexOf('--zz');\n`, { filePath });
      assert.strictEqual(hits(injected).length, 1, `${file}: ${JSON.stringify(hits(injected))}`);
    });
  }
});

// #6090: the last verbs are on the registry, so the rule covers every source file and every
// hand-written router.
describe('eslint.config.mjs applies named-args-spec-from-registry to all of src/ (#6090)', () => {
  const root = path.join(__dirname, '..');
  const eslint = new ESLint({ cwd: root });
  for (const file of [
    'gsd-core/bin/lib/capability-command-router.cjs',
    'gsd-core/bin/lib/profile-pipeline-command-router.cjs',
    'src/eval.cts',
    'src/worktree-safety.cts',
  ]) {
    test(`${file}: the rule is an error`, async () => {
      const config = await eslint.calculateConfigForFile(path.join(root, file));
      assert.strictEqual(config?.rules?.['local/named-args-spec-from-registry']?.[0], 2, file);
    });
  }
});
