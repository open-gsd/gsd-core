'use strict';

/**
 * spawn-timeout-below-backstop.test.cjs
 *
 * RuleTester and Linter tests for `local/spawn-timeout-below-backstop`
 * (eslint-rules/spawn-timeout-below-backstop.cjs, #7148).
 *
 * Every spawn shape below is TEST DATA: fixture code handed to RuleTester or
 * the Linter inside a string. None of it runs as a call in this file.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RuleTester, Linter } = require('eslint');

const fc = require('./helpers/fast-check-setup.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { DEFAULT_TIMEOUT_MS: FLOOR } = require('./helpers/process-seam.cjs');
const { PROBE_TIMEOUT_MS, SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const rule = require('../eslint-rules/spawn-timeout-below-backstop.cjs');
const baselineFile = require('../eslint-rules/spawn-timeout-below-backstop.baseline.json');

const REPO_ROOT = path.join(__dirname, '..');
const FILE = 'tests/foo.test.cjs';
const RULE_ID = 'local/spawn-timeout-below-backstop';

const ruleTester = new RuleTester({
  languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' },
});

const SITE = [{ messageId: 'belowBackstop' }];

/** Lint `code` with the rule alone; `baseline` replaces the baseline file, `ruleOptions` adds options. */
function lint(code, { filename = FILE, baseline = {}, cwd, ruleOptions = {} } = {}) {
  const linter = new Linter({ configType: 'flat', ...(cwd ? { cwd } : {}) });
  return linter.verify(
    code,
    {
      languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' },
      plugins: { local: { rules: { 'spawn-timeout-below-backstop': rule } } },
      rules: { [RULE_ID]: ['error', { baseline, ...ruleOptions }] },
    },
    { filename },
  );
}

describe('spawn-timeout-below-backstop: the floor', () => {
  test('floor-1 is reported; the floor and floor+1 are not', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `run(p, [], { timeoutMs: ${FLOOR} });`, filename: FILE },
        { code: `run(p, [], { timeoutMs: ${FLOOR + 1} });`, filename: FILE },
        { code: `run(p, { timeout: ${FLOOR} });`, filename: FILE },
      ],
      invalid: [
        { code: `run(p, [], { timeoutMs: ${FLOOR - 1} });`, filename: FILE, errors: SITE },
        { code: `run(p, { timeout: ${FLOOR - 1} });`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('zero and negative values are not a bound and are not reported; 1 is', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: 'run(p, { timeout: 0 });', filename: FILE },
        { code: 'run(p, { timeout: -5000 });', filename: FILE },
      ],
      invalid: [
        { code: 'run(p, { timeout: 1 });', filename: FILE, errors: SITE },
      ],
    });
  });

  test('the floor is the process seam default, not a copy of it', () => {
    assert.equal(rule.floorMs, FLOOR);
  });
});

describe('spawn-timeout-below-backstop: the #7148 shape', () => {
  test('a same-file const used as the timeout is resolved and reported', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [],
      invalid: [
        {
          code: `const X = 8000;\nexecFileSync(process.execPath, [p], { timeout: X });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `const X = 8000;\nfunction go() { return runHook(p, [], { timeoutMs: X }); }`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `const timeoutMs = 8000;\nrunNode(['-e', s], { timeoutMs });`,
          filename: FILE,
          errors: SITE,
        },
      ],
    });
  });

  test('the message names the value, the floor and #7148', () => {
    const [message] = lint(`const X = 8000;\nrunNode(a, { timeoutMs: X });`);
    assert.equal(message.ruleId, RULE_ID);
    assert.match(message.message, /timeoutMs: 8000/);
    assert.ok(message.message.includes(String(FLOOR)), message.message);
    assert.ok(message.message.includes('#7148'), message.message);
    assert.match(message.message, /Let completion decide/);
  });
});

describe('spawn-timeout-below-backstop: which calls count as a spawn', () => {
  test('node:test options, polling helpers and nested fixture data are never reported', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `test('x', { timeout: 5000 }, fn);`, filename: FILE },
        { code: `describe('x', { timeout: 5000 }, () => {});`, filename: FILE },
        { code: `it('x', { timeout: 5000 }, fn);`, filename: FILE },
        { code: `before(fn, { timeout: 5000 });`, filename: FILE },
        { code: `waitFor(cond, { timeoutMs: 2000 });`, filename: FILE },
        { code: `waitForRecord(cond, { timeoutMs: 2000 });`, filename: FILE },
        { code: `const settings = { hooks: [{ type: 'command', command: 'x', timeout: 10 }] };`, filename: FILE },
        { code: `writeSettings(dir, { hooks: [{ timeout: 10 }] });`, filename: FILE },
        { code: `run(p, { opts: { timeout: 5000 } });`, filename: FILE },
        { code: `const o = { timeout: 5000 };\nrun(p, o);`, filename: FILE },
        { code: `foo(p, { timeout: 5000 });`, filename: FILE },
      ],
      invalid: [],
    });
  });

  test('child_process functions, process-seam exports and spawn-named wrappers are spawn sites', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `const { runNode: n } = require('./other.cjs');\nn(['a'], { timeoutMs: 5000 });`, filename: FILE },
        { code: `const { spawnSync: ss } = require('./other.cjs');\nss(c, a, { timeout: 5000 });`, filename: FILE },
      ],
      invalid: [
        { code: `execFileSync(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `spawn(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `execFile(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `cp.spawnSync(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `require('node:child_process').execFileSync(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `const { spawnSync: ss } = require('node:child_process');\nss(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `const { runNode: n } = require('./helpers/process-seam.cjs');\nn(['a'], { timeoutMs: 5000 });`, filename: FILE, errors: SITE },
        { code: `const { runHook: runHookSeam } = require('../helpers/process-seam');\nrunHookSeam(p, [], { timeoutMs: 5000 });`, filename: FILE, errors: SITE },
        { code: `spawnSeam('node', [], { timeoutMs: 5000 });`, filename: FILE, errors: SITE },
        { code: `runGit(['status'], { timeoutMs: 5000 });`, filename: FILE, errors: SITE },
        {
          code: `const GIT_TIMEOUT_MS = 15000;\ngitOrThrow(args, { timeout: GIT_TIMEOUT_MS });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');\ngitOrThrow(args, { timeout: GIT_TIMEOUT_MS });`,
          filename: FILE,
          errors: SITE,
        },
      ],
    });
  });
});

describe('spawn-timeout-below-backstop: paths come from the repo root, not the cwd', () => {
  const SITE_CODE = 'run(p, { timeout: 5000 });';
  const elsewhere = os.tmpdir();

  test('an absolute path inside the repo is in scope when the linter cwd is elsewhere', () => {
    const file = path.join(REPO_ROOT, 'tests', 'zz-fixture.test.cjs');
    const messages = lint(SITE_CODE, { filename: file, cwd: elsewhere });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].messageId, 'belowBackstop');
  });

  test('a baseline entry is matched by the repo-relative path from any cwd', () => {
    const file = path.join(REPO_ROOT, 'tests', 'zz-fixture.test.cjs');
    const messages = lint(SITE_CODE, { filename: file, cwd: elsewhere, baseline: { 'tests/zz-fixture.test.cjs': 1 } });
    assert.deepEqual(messages, []);
  });

  test('a file outside the repo is out of scope even when it sits in a tests/ directory', () => {
    const file = path.join(elsewhere, 'tests', 'zz-fixture.test.cjs');
    assert.deepEqual(lint(SITE_CODE, { filename: file, cwd: elsewhere }), []);
  });

  test('the root option moves the scope to a fixture tree', () => {
    const root = path.join(elsewhere, 'zz-7148-root');
    const file = path.join(root, 'tests', 'a.test.cjs');
    assert.equal(lint(SITE_CODE, { filename: file, ruleOptions: { root } }).length, 1);
  });
});

describe('spawn-timeout-below-backstop: the baseline file is re-read when it changes', () => {
  test('a regenerated baseline is picked up by the same process', (t) => {
    const dir = createTempDir('gsd-7148-cache-');
    t.after(() => cleanup(dir));
    const baselinePath = path.join(dir, 'baseline.json');
    const code = 'run(p, { timeout: 5000 });';
    const useFile = { baselinePath };
    const lintFromFile = () => {
      const linter = new Linter({ configType: 'flat' });
      return linter.verify(
        code,
        {
          languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' },
          plugins: { local: { rules: { 'spawn-timeout-below-backstop': rule } } },
          rules: { [RULE_ID]: ['error', useFile] },
        },
        { filename: FILE },
      );
    };

    assert.equal(lintFromFile().length, 1, 'no baseline file: the site is reported');
    fs.writeFileSync(baselinePath, JSON.stringify({ [FILE]: 1 }));
    assert.deepEqual(lintFromFile(), [], 'an entry for the file admits its one site');
    fs.writeFileSync(baselinePath, JSON.stringify({}));
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(baselinePath, later, later);
    assert.equal(lintFromFile().length, 1, 'the emptied baseline is re-read once its mtime moves');
  });
});

describe('spawn-timeout-below-backstop: what resolves', () => {
  test('literals, unary +/- and * + - / expressions', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: 'run(p, { timeout: -5000 });', filename: FILE },
        { code: 'run(p, { timeout: 2 * 60 * 1000 });', filename: FILE },
        { code: 'run(p, { timeout: 90000 / 1 });', filename: FILE },
      ],
      invalid: [
        { code: 'run(p, { timeout: +5000 });', filename: FILE, errors: SITE },
        { code: 'run(p, { timeout: 5 * 1000 });', filename: FILE, errors: SITE },
        { code: 'run(p, { timeout: 30000 + 1000 });', filename: FILE, errors: SITE },
        { code: 'run(p, { timeout: 90000 - 1000 });', filename: FILE, errors: SITE },
        { code: 'run(p, { timeout: 100000 / 4 });', filename: FILE, errors: SITE },
      ],
    });
  });

  test('a string key matches; a computed key and other key names do not', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `const k = 'timeout'; run(p, { [k]: 5000 });`, filename: FILE },
        { code: 'run(p, { delayMs: 5000, retries: 5 });', filename: FILE },
        { code: 'const { timeout = 5000 } = opts;', filename: FILE },
      ],
      invalid: [
        { code: `run(p, { 'timeout': 5000 });`, filename: FILE, errors: SITE },
        { code: `run(p, { 'timeoutMs': 5000 });`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('destructured helpers/timeouts.cjs constants resolve through the real module', () => {
    assert.ok(PROBE_TIMEOUT_MS > 0 && PROBE_TIMEOUT_MS < FLOOR, 'fixture premise: PROBE_TIMEOUT_MS is sub-floor');
    ruleTester.run(RULE_ID, rule, {
      valid: [
        {
          code: `const { SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');\nrun(p, { timeoutMs: SEAM_DEFAULT_TIMEOUT_MS });`,
          filename: FILE,
        },
        {
          code: `const { NOT_A_REAL_CONSTANT } = require('./helpers/timeouts.cjs');\nrun(p, { timeoutMs: NOT_A_REAL_CONSTANT });`,
          filename: FILE,
        },
        {
          code: `const { PROBE_TIMEOUT_MS } = require('./not-the-helper.cjs');\nrun(p, { timeoutMs: PROBE_TIMEOUT_MS });`,
          filename: FILE,
        },
      ],
      invalid: [
        {
          code: `const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');\nrun(p, { timeoutMs: PROBE_TIMEOUT_MS });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `const { PROBE_TIMEOUT_MS } = require('../helpers/timeouts.cjs');\nrun(p, { timeout: PROBE_TIMEOUT_MS });`,
          filename: 'tests/sub/foo.test.cjs',
          errors: SITE,
        },
        {
          code: `const { PROBE_TIMEOUT_MS: LIMIT } = require('./helpers/timeouts');\nrun(p, { timeoutMs: LIMIT });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `const { PROBE_TIMEOUT_MS } = require('./helpers/timeouts.cjs');\nrun(p, { timeoutMs: PROBE_TIMEOUT_MS * 2 });`,
          filename: FILE,
          errors: SITE,
        },
      ],
    });
  });

  test('<binding>.NAME on a whole-module require of helpers/timeouts.cjs resolves', () => {
    assert.equal(typeof SEAM_DEFAULT_TIMEOUT_MS, 'number');
    ruleTester.run(RULE_ID, rule, {
      valid: [
        {
          code: `const T = require('./helpers/timeouts.cjs');\nrun(p, { timeoutMs: T.SEAM_DEFAULT_TIMEOUT_MS });`,
          filename: FILE,
        },
        {
          code: `const T = require('./helpers/timeouts.cjs');\nrun(p, { timeoutMs: T.NOT_A_REAL_CONSTANT });`,
          filename: FILE,
        },
        {
          code: `const T = require('./other.cjs');\nrun(p, { timeoutMs: T.PROBE_TIMEOUT_MS });`,
          filename: FILE,
        },
        {
          code: `run(p, { timeoutMs: other.PROBE_TIMEOUT_MS });`,
          filename: FILE,
        },
      ],
      invalid: [
        {
          code: `const T = require('./helpers/timeouts.cjs');\nrun(p, { timeoutMs: T.PROBE_TIMEOUT_MS });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `const T = require('../helpers/timeouts.cjs');\nrun(p, { timeout: T['PROBE_TIMEOUT_MS'] });`,
          filename: 'tests/sub/foo.test.cjs',
          errors: SITE,
        },
      ],
    });
  });

  test('a seam call with a sub-floor timeoutMs is reported; an omitted timeoutMs is not', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `runHook(p, [], { input });`, filename: FILE },
        { code: `runNode(['-e', s], { env });`, filename: FILE },
        { code: `runHook(p, []);`, filename: FILE },
      ],
      invalid: [
        { code: `runHook(p, [], { timeoutMs: 5000 });`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('values the rule cannot resolve are not reported', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `run(p, { timeoutMs: someUnknown });`, filename: FILE },
        { code: `function f(t) { return run(p, { timeoutMs: t }); }`, filename: FILE },
        { code: `let X = 8000; run(p, { timeout: X });`, filename: FILE },
        { code: `const X = 8000; function f(X) { return run(p, { timeout: X }); }`, filename: FILE },
        { code: `run(p, { timeout: compute() });`, filename: FILE },
        { code: `run(p, { timeout: opts.timeout });`, filename: FILE },
        { code: `const A = B; const B = A; run(p, { timeout: A });`, filename: FILE },
      ],
      invalid: [],
    });
  });

  test('only files under tests/ are in scope', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: 'run(p, { timeout: 5000 });', filename: 'src/foo.cts' },
        { code: 'run(p, { timeout: 5000 });', filename: 'bin/foo.cjs' },
      ],
      invalid: [],
    });
  });
});

describe('spawn-timeout-below-backstop: the baseline ratchet', () => {
  const TWO_SITES = 'run(p, { timeout: 5000 });\nrun(p, { timeoutMs: 6000 });';
  const ONE_SITE = 'run(p, { timeout: 5000 });';
  const NO_SITE = `run(p, { timeoutMs: ${FLOOR} });`;

  test('a file not in the baseline reports every site', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [],
      invalid: [
        {
          code: TWO_SITES,
          filename: FILE,
          options: [{ baseline: { 'tests/other.test.cjs': 5 } }],
          errors: [{ messageId: 'belowBackstop' }, { messageId: 'belowBackstop' }],
        },
      ],
    });
  });

  test('a count over the baseline reports every site, not only the extra one', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [],
      invalid: [
        {
          code: TWO_SITES,
          filename: FILE,
          options: [{ baseline: { [FILE]: 1 } }],
          errors: [{ messageId: 'belowBackstop' }, { messageId: 'belowBackstop' }],
        },
      ],
    });
  });

  test('a count equal to the baseline reports nothing', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: TWO_SITES, filename: FILE, options: [{ baseline: { [FILE]: 2 } }] },
        { code: ONE_SITE, filename: FILE, options: [{ baseline: { [FILE]: 1 } }] },
      ],
      invalid: [],
    });
  });

  test('a count under the baseline, or an entry with no sites left, reports nothing', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: ONE_SITE, filename: FILE, options: [{ baseline: { [FILE]: 3 } }] },
        { code: NO_SITE, filename: FILE, options: [{ baseline: { [FILE]: 2 } }] },
        { code: ONE_SITE, filename: FILE, options: [{ baseline: { [FILE]: 1, 'tests/deleted.test.cjs': 4 } }] },
      ],
      invalid: [],
    });
  });

  test('a file with no sites and no baseline entry is clean', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: NO_SITE, filename: FILE, options: [{ baseline: {} }] },
        { code: 'const x = 1;', filename: FILE, options: [{ baseline: { 'tests/other.test.cjs': 1 } }] },
      ],
      invalid: [],
    });
  });
});

describe('spawn-timeout-below-backstop: the shipped baseline', () => {
  test('every baseline entry is a POSIX tests/ path with a positive integer count', () => {
    const keys = Object.keys(baselineFile);
    assert.ok(keys.length > 0, 'the baseline lists the files that were over the floor when the rule landed');
    for (const key of keys) {
      assert.ok(key.startsWith('tests/') && !key.includes('\\'), `${key}: not a repo-relative POSIX tests/ path`);
      assert.ok(Number.isInteger(baselineFile[key]) && baselineFile[key] > 0, `${key}: count must be a positive integer`);
    }
    assert.deepEqual(keys, [...keys].sort(), 'keys are sorted, as the generator writes them');
  });

  test('the file that motivated the rule is at zero and has no entry', () => {
    const key = 'tests/perf-317-context-monitor-fs.test.cjs';
    assert.equal(Object.prototype.hasOwnProperty.call(baselineFile, key), false);
    const source = fs.readFileSync(path.join(REPO_ROOT, key), 'utf8');
    const messages = lint(source, { filename: key, baseline: baselineFile });
    assert.deepEqual(messages, []);
  });

  test('this test file is clean under the shipped baseline', () => {
    const key = 'tests/spawn-timeout-below-backstop.test.cjs';
    const source = fs.readFileSync(path.join(REPO_ROOT, key), 'utf8');
    assert.deepEqual(lint(source, { filename: key, baseline: baselineFile }), []);
  });
});

describe('spawn-timeout-below-backstop: property', () => {
  test('an integer timeout literal is reported iff 0 < v < the floor', () => {
    fc.assert(
      fc.property(fc.integer({ min: -10, max: FLOOR + 10 }), (v) => {
        const messages = lint(`run(p, { timeout: ${v} });`);
        const expected = v > 0 && v < FLOOR;
        return messages.length === (expected ? 1 : 0)
          && messages.every((m) => m.messageId === 'belowBackstop');
      }),
    );
  });

  test('the same holds through a same-file const and a * expression', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 1, max: 2000 }), (a, b) => {
        const product = a * b;
        const expected = product > 0 && product < FLOOR;
        const viaConst = lint(`const V = ${a} * ${b};\nrun(p, { timeoutMs: V });`);
        return viaConst.length === (expected ? 1 : 0);
      }),
    );
  });
});
