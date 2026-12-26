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

// Preludes that make a callee resolve: a spawn site is a binding from a known module, never a name.
const SEAM = "const { runNode, runHook, runGit } = require('./helpers/process-seam.cjs');\n";
const CP = "const { execFileSync, spawnSync, spawn, execFile, fork } = require('node:child_process');\n";
const GIT_FIXTURE = "const { gitOrThrow } = require('./helpers/git-fixture.cjs');\n";
const SUB_SEAM = "const { runNode } = require('../helpers/process-seam.cjs');\n";
const TIMEOUTS = "const { PROBE_TIMEOUT_MS, SEAM_DEFAULT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');\n";

/** Lint `code` with the rule alone; `baseline` replaces the baseline file, `ruleOptions` adds options. */
function lint(code, { filename = FILE, baseline = {}, cwd = REPO_ROOT, ruleOptions = {} } = {}) {
  const linter = new Linter({ configType: 'flat', cwd });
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
        { code: `${SEAM}runHook(p, [], { timeoutMs: ${FLOOR} });`, filename: FILE },
        { code: `${SEAM}runHook(p, [], { timeoutMs: ${FLOOR + 1} });`, filename: FILE },
        { code: `${CP}spawnSync(c, a, { timeout: ${FLOOR} });`, filename: FILE },
      ],
      invalid: [
        { code: `${SEAM}runHook(p, [], { timeoutMs: ${FLOOR - 1} });`, filename: FILE, errors: SITE },
        { code: `${CP}spawnSync(c, a, { timeout: ${FLOOR - 1} });`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('zero and negative values are not a bound and are not reported; 1 is', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${SEAM}runNode(p, { timeout: 0 });`, filename: FILE },
        { code: `${SEAM}runNode(p, { timeout: -5000 });`, filename: FILE },
      ],
      invalid: [
        { code: `${SEAM}runNode(p, { timeout: 1 });`, filename: FILE, errors: SITE },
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
          code: `${CP}const X = 8000;\nexecFileSync(process.execPath, [p], { timeout: X });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `${SEAM}const X = 8000;\nfunction go() { return runHook(p, [], { timeoutMs: X }); }`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `${SEAM}const timeoutMs = 8000;\nrunNode(['-e', s], { timeoutMs });`,
          filename: FILE,
          errors: SITE,
        },
      ],
    });
  });

  test('the pre-fix perf-317 call() helper shape: a sub-floor default on a destructured timeoutMs', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [],
      invalid: [
        {
          code: `${CP}const makeSession = () => ({\n  call(event, remaining, { metrics = true, timeoutMs = 8000, spawnLog = null } = {}) {\n    return execFileSync(process.execPath, [HOOK], { timeout: timeoutMs });\n  },\n});`,
          filename: FILE,
          errors: SITE,
        },
      ],
    });
  });

  test('the message names the value, the floor, #7148 and the evidence', () => {
    const [message] = lint(`${SEAM}const X = 8000;\nrunNode(a, { timeoutMs: X });`);
    assert.equal(message.ruleId, RULE_ID);
    assert.match(message.message, /timeoutMs: 8000/);
    assert.ok(message.message.includes(String(FLOOR)), message.message);
    assert.ok(message.message.includes('#7148'), message.message);
    assert.ok(message.message.includes('48613816260'), message.message);
    assert.match(message.message, /Let completion decide/);
  });
});

describe('spawn-timeout-below-backstop: which calls count as a spawn', () => {
  test('node:test options, polling helpers and nested fixture data are never reported', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `const { test, describe, it, before } = require('node:test');\ntest('x', { timeout: 5000 }, fn);\ndescribe('x', { timeout: 5000 }, () => {});\nit('x', { timeout: 5000 }, fn);\nbefore(fn, { timeout: 5000 });`, filename: FILE },
        { code: `waitFor(cond, { timeoutMs: 2000 });`, filename: FILE },
        { code: `const settings = { hooks: [{ type: 'command', command: 'x', timeout: 10 }] };`, filename: FILE },
        { code: `${SEAM}runNode(p, { opts: { timeout: 5000 } });`, filename: FILE },
      ],
      invalid: [],
    });
  });

  test('a name that merely looks like a spawn is not one', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `const vm = require('node:vm');\nvm.runInNewContext('1', {}, { timeout: 50 });`, filename: FILE },
        { code: `script.runInContext(ctx, { timeout: 50 });`, filename: FILE },
        { code: `const { run } = require('node:test');\nrun({ files: [], timeout: 5000 });`, filename: FILE },
        { code: `formatDigits(1, { timeout: 5 });`, filename: FILE },
        { code: `runWith({ type: 'command', command: 'x', timeout: 10 });`, filename: FILE },
        { code: `gitOrThrow(args, { timeoutMs: 5000 });`, filename: FILE },
        { code: `execFileSync(c, a, { timeout: 5000 });`, filename: FILE },
        { code: `foo(p, { timeout: 5000 });`, filename: FILE },
      ],
      invalid: [],
    });
  });

  test('a local binding or a mocked parameter with a spawn name is not a spawn', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `function probe(spawnSync) { return spawnSync(c, a, { timeout: 5000 }); }`, filename: FILE },
        { code: `${CP}function probe(spawnSync) { return spawnSync(c, a, { timeout: 5000 }); }`, filename: FILE },
        { code: `const runner = (c, a, o) => o;\nrunner(c, a, { timeout: 5000 });`, filename: FILE },
        { code: `const spawnSync = (c, a, o) => o;\nspawnSync(c, a, { timeout: 5000 });`, filename: FILE },
        { code: `const { runNode: n } = require('./other.cjs');\nn(['a'], { timeoutMs: 5000 });`, filename: FILE },
        { code: `const { spawnSync: ss } = require('./other.cjs');\nss(c, a, { timeout: 5000 });`, filename: FILE },
        { code: `const { toLegacyResult } = require('./helpers/git-fixture.cjs');\ntoLegacyResult(r, { timeoutMs: 5000 });`, filename: FILE },
      ],
      invalid: [],
    });
  });

  test('child_process functions resolve through require, destructure, alias and member access', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [],
      invalid: [
        { code: `${CP}execFileSync(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `${CP}spawn(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `${CP}execFile(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `${CP}fork(m, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `const { exec } = require('child_process');\nexec(cmd, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `const { execSync } = require('node:child_process');\nexecSync(cmd, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `const cp = require('node:child_process');\ncp.spawnSync(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `require('node:child_process').execFileSync(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `const { spawnSync: ss } = require('node:child_process');\nss(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `const ex = require('node:child_process').execFile;\nex(c, a, { timeout: 5000 });`, filename: FILE, errors: SITE },
        {
          code: `const cp = require('node:child_process');\nconst { promisify } = require('node:util');\nconst run = promisify(cp.execFile);\nrun(c, a, { timeout: 5000 });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `const cp = require('node:child_process');\nconst util = require('node:util');\nutil.promisify(cp.execFile)(c, a, { timeout: 5000 });`,
          filename: FILE,
          errors: SITE,
        },
      ],
    });
  });

  test('process-seam exports resolve through destructure, alias and member access', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [],
      invalid: [
        { code: `${SEAM}runHook(p, [], { timeoutMs: 5000 });`, filename: FILE, errors: SITE },
        { code: `${SEAM}runGit(['status'], { timeoutMs: 5000 });`, filename: FILE, errors: SITE },
        { code: `const { runNode: n } = require('./helpers/process-seam.cjs');\nn(['a'], { timeoutMs: 5000 });`, filename: FILE, errors: SITE },
        { code: `const { runHook: runHookSeam } = require('../helpers/process-seam.cjs');\nrunHookSeam(p, [], { timeoutMs: 5000 });`, filename: 'tests/sub/foo.test.cjs', errors: SITE },
        { code: `const seam = require('./helpers/process-seam.cjs');\nseam.runNode(['a'], { timeoutMs: 5000 });`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('wrapper helpers that forward a timeout resolve through their module', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${GIT_FIXTURE}gitOrThrow(args, { cwd });`, filename: FILE },
      ],
      invalid: [
        {
          code: `${GIT_FIXTURE}const BOUND_MS = 15000;\ngitOrThrow(args, { timeoutMs: BOUND_MS });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `${GIT_FIXTURE}const { GIT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');\ngitOrThrow(args, { timeoutMs: GIT_TIMEOUT_MS });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `const gf = require('./helpers/git-fixture.cjs');\ngf.gitOrThrow(args, { timeoutMs: 5000 });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `const { runNpm } = require('./helpers.cjs');\nrunNpm(['pack'], { timeout: 5000 });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `const { runCli } = require('./helpers/cli-negative.cjs');\nrunCli(argv, { cwd, timeoutMs: 5000 });`,
          filename: FILE,
          errors: SITE,
        },
      ],
    });
  });

  test('a wrapper is matched by the resolved repo path of its require, not the basename', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `const { gitOrThrow } = require('./helpers/git-fixture.cjs');\ngitOrThrow(a, { timeoutMs: 5000 });`, filename: 'tests/sub/foo.test.cjs' },
        // Only an explicit .cjs path resolves: a .js path, or a .cjs path in another directory, does not.
        { code: `const { runHook } = require('./helpers/process-seam.js');\nrunHook(p, [], { timeoutMs: 5000 });`, filename: FILE },
        { code: `const { PROBE_TIMEOUT_MS: LIMIT } = require('./helpers/timeouts.js');\n${SEAM}runNode(p, { timeoutMs: LIMIT });`, filename: FILE },
        { code: `const { runHook } = require('./elsewhere/process-seam.cjs');\nrunHook(p, [], { timeoutMs: 5000 });`, filename: FILE },
        // Node does not resolve an extensionless require to a .cjs file.
        { code: `const { runHook } = require('./helpers/process-seam');\nrunHook(p, [], { timeoutMs: 5000 });`, filename: FILE },
        { code: `const { PROBE_TIMEOUT_MS: LIMIT } = require('./helpers/timeouts');\n${SEAM}runNode(p, { timeoutMs: LIMIT });`, filename: FILE },
        { code: `const { runNpm } = require('./helpers');\nrunNpm(['pack'], { timeout: 5000 });`, filename: FILE },
        { code: `const { gitOrThrow } = require('./helpers/git-fixture');\ngitOrThrow(a, { timeoutMs: 5000 });`, filename: FILE },
        { code: `const { runNpm } = require('./sub/helpers.cjs');\nrunNpm(['pack'], { timeout: 5000 });`, filename: FILE },
        { code: `const { gitOrThrow } = require('./other/git-fixture.cjs');\ngitOrThrow(a, { timeoutMs: 5000 });`, filename: FILE },
      ],
      invalid: [
        { code: `const { gitOrThrow } = require('../helpers/git-fixture.cjs');\ngitOrThrow(a, { timeoutMs: 5000 });`, filename: 'tests/sub/foo.test.cjs', errors: SITE },
        { code: `const { gitOrThrow } = require('./git-fixture.cjs');\ngitOrThrow(a, { timeoutMs: 5000 });`, filename: 'tests/helpers/other.cjs', options: [{ baseline: {} }], errors: SITE },
        { code: `const { runNpm } = require('./helpers.cjs');\nrunNpm(['pack'], { timeout: 5000 });`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('every seam and child_process name the rule resolves is a real export', () => {
    const seam = require('./helpers/process-seam.cjs');
    for (const name of rule.seamFns) assert.equal(typeof seam[name], 'function', `process-seam must export ${name}`);
    const cp = require('node:child_process');
    for (const name of rule.childProcessFns) assert.equal(typeof cp[name], 'function', `child_process must export ${name}`);
  });

  test('every SPAWN_WRAPPERS name is exported by its helper', () => {
    for (const [base, names] of Object.entries(rule.spawnWrappers)) {
      const modulePath = base === 'helpers' ? './helpers.cjs' : `./helpers/${base}.cjs`;
      const exported = require(modulePath);
      for (const name of names) {
        assert.equal(typeof exported[name], 'function', `${modulePath} must export ${name}`);
      }
    }
  });
});

describe('spawn-timeout-below-backstop: a sub-floor default on a timeout binding', () => {
  // A default counts only inside a function that reaches a resolved spawn call (directly or via same-file functions).
  const inHelper = (params, body = '') => `${SEAM}function helper(${params}) {${body} return runNode(['x']); }`;

  test('parameter and destructure defaults and ?? / || fallbacks are reported inside a spawn helper', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [],
      invalid: [
        { code: inHelper('args, { timeoutMs = 8000 } = {}'), filename: FILE, errors: SITE },
        { code: inHelper('args, timeoutMs = 8000'), filename: FILE, errors: SITE },
        { code: inHelper('opts', ' const { timeout = 5000 } = opts;'), filename: FILE, errors: SITE },
        { code: inHelper('opts', ' const { timeout: limit = 5000 } = opts;'), filename: FILE, errors: SITE },
        { code: `const DEFAULT_MS = 15000;\n${inHelper('options', ' const { timeoutMs = DEFAULT_MS, ...rest } = options;')}`, filename: FILE, errors: SITE },
        { code: inHelper('opts', ' const t = opts.timeoutMs ?? 15000;'), filename: FILE, errors: SITE },
        { code: inHelper('timeout', ' const t = timeout || 5000;'), filename: FILE, errors: SITE },
        { code: `${TIMEOUTS}${inHelper('opts', ' const { timeoutMs = PROBE_TIMEOUT_MS } = opts;')}`, filename: FILE, errors: SITE },
        { code: `${CP}const f = ({ timeoutMs = 8000 } = {}) => execFileSync(c, a);`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('a default reaches a spawn through same-file functions, transitively, and in a SPAWN_WRAPPERS export', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${SEAM}function inner() { return runNode(['x']); }\nfunction unrelated({ timeoutMs = 8000 } = {}) { return timeoutMs; }`, filename: FILE },
        { code: `function a({ timeoutMs = 8000 } = {}) { return b(); }\nfunction b() { return a(); }`, filename: FILE },
        { code: `function runNpm({ timeout = 5000 } = {}) { return timeout; }`, filename: 'tests/sub/helpers.cjs', options: [{ baseline: {} }] },
      ],
      invalid: [
        { code: `${SEAM}function inner(args, { timeoutMs = 60 } = {}) { return runNode(args); }\nfunction outer({ timeoutMs = 5000 } = {}) { return inner(['x'], { timeoutMs }); }`, filename: FILE, errors: [{ messageId: 'belowBackstop' }, { messageId: 'belowBackstop' }] },
        { code: `${SEAM}const leaf = () => runNode(['x']);\nconst mid = () => leaf();\nfunction top({ timeoutMs = 5000 } = {}) { return mid(); }`, filename: FILE, errors: SITE },
        // Module scope: a default counts when the file contains any resolved spawn call.
        { code: `${SEAM}const { timeoutMs = 8000 } = opts;\nrunNode(['x']);`, filename: FILE, errors: SITE },
        { code: `function readAckTrailers({ timeoutMs = 30000 } = {}) { return timeoutMs; }`, filename: 'tests/helpers/emitted-runtime.cjs', options: [{ baseline: {} }], errors: SITE },
        { code: `${SEAM}function a({ timeoutMs = 5000 } = {}) { b(); return runNode(['x']); }\nfunction b({ timeoutMs = 6000 } = {}) { return a(); }`, filename: FILE, errors: [{ messageId: 'belowBackstop' }, { messageId: 'belowBackstop' }] },
        { code: `${SEAM}function b({ timeoutMs = 6000 } = {}) { return a(); }\nfunction a({ timeoutMs = 5000 } = {}) { b(); return runNode(['x']); }`, filename: FILE, errors: [{ messageId: 'belowBackstop' }, { messageId: 'belowBackstop' }] },
        // A wrapper export is matched by repo path, not basename.
        { code: `${SEAM}function runNpm({ timeout = 5000 } = {}) { return timeout; }`, filename: 'tests/helpers.cjs', options: [{ baseline: {} }], errors: SITE },
      ],
    });
  });

  test('a default with no spawn call in its function is not reported (the review probes)', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${SEAM}function startServer({ timeoutMs = 2000 } = {}) { return timeoutMs; }\nrunNode(['x']);`, filename: FILE },
        { code: `function racePromise(p, { timeoutMs = 2000 } = {}) { return Promise.race([p, delay(timeoutMs)]); }`, filename: FILE },
        { code: `function prod(opts) { return opts.timeout ?? 100; }`, filename: FILE },
        { code: `function later(fn, timeout) { return setTimeout(fn, timeout || 250); }`, filename: FILE },
        { code: `function hookEntry({ timeout = 5 } = {}) { return { type: 'command', timeout }; }`, filename: FILE },
        { code: `${SEAM}function other() { return runNode(['x']); }\nfunction cfg({ timeoutMs = 8000 } = {}) { return timeoutMs; }`, filename: FILE },
        { code: `const { timeoutMs = 8000 } = opts;`, filename: FILE },
      ],
      invalid: [],
    });
  });

  test('a default at or above the floor, an unresolvable default and a poll helper are not reported', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: inHelper(`{ timeoutMs = ${FLOOR} } = {}`), filename: FILE },
        { code: inHelper(`{ timeoutMs = ${FLOOR + 1} } = {}`), filename: FILE },
        { code: inHelper('{ timeoutMs = SOME_DEFAULT } = {}'), filename: FILE },
        { code: inHelper('{ retries = 5, delayMs = 20 } = {}'), filename: FILE },
        { code: `${SEAM}async function waitFor(cond, { timeoutMs = 20000, intervalMs = 250 } = {}) { runNode(['x']); return cond; }`, filename: FILE },
        { code: `${SEAM}const waitForRecord = ({ timeoutMs = 2000 } = {}) => runNode(['x']);`, filename: FILE },
        { code: `${SEAM}function pollUntil(cond, timeoutMs = 2000) { runNode(['x']); return cond; }`, filename: FILE },
        { code: `${SEAM}function waitForIdle() { return () => { runNode(['x']); const { timeoutMs = 2000 } = {}; return timeoutMs; }; }`, filename: FILE },
        { code: inHelper('opts', ` const t = opts.timeoutMs ?? ${FLOOR};`), filename: FILE },
        { code: inHelper('opts', ' const t = opts.delayMs ?? 5000;'), filename: FILE },
      ],
      invalid: [],
    });
  });
});

describe('spawn-timeout-below-backstop: ternaries, held options and bound modules', () => {
  test('a ternary is reported when either branch resolves sub-floor, with the smaller branch as the value', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${SEAM}runNode(p, { timeoutMs: cond ? ${FLOOR} : ${FLOOR + 1} });`, filename: FILE },
        { code: `${SEAM}runNode(p, { timeoutMs: cond ? unknownA : unknownB });`, filename: FILE },
      ],
      invalid: [
        { code: `${SEAM}runNode(p, { timeoutMs: cond ? ${FLOOR + 1} : 5000 });`, filename: FILE, errors: SITE },
        { code: `${SEAM}runNode(p, { timeoutMs: cond ? 5000 : ${FLOOR + 1} });`, filename: FILE, errors: SITE },
        { code: `${SEAM}runNode(p, { timeoutMs: cond ? 20000 : 10000 });`, filename: FILE, errors: SITE },
        { code: `${SEAM}runNode(p, { timeoutMs: cond ? unknownA : 5000 });`, filename: FILE, errors: SITE },
        { code: `${CP}spawnSync(c, a, { timeout: typeof options.timeoutMs === 'number' ? options.timeoutMs : 10000 });`, filename: FILE, errors: SITE },
        { code: `${SEAM}const A = 20000;\nconst B = 10000;\nrunNode(p, { timeoutMs: s === X ? A : B });`, filename: FILE, errors: SITE },
      ],
    });
    const [message] = lint(`${SEAM}runNode(p, { timeoutMs: cond ? 20000 : 10000 });`);
    assert.match(message.message, /timeoutMs: 10000/);
  });

  test('an options object held in a single-write const is resolved', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${CP}let opts = { timeout: 8000 };\nexecFileSync(a, [], opts);`, filename: FILE },
        { code: `${CP}const opts = { ...base, timeout: unknownValue };\nexecFileSync(a, [], opts);`, filename: FILE },
        { code: `const opts = { timeout: 8000 };\nnotASpawn(a, [], opts);`, filename: FILE },
        { code: `${CP}const opts = { timeout: 8000 };\nconst other = 1;`, filename: FILE },
      ],
      invalid: [
        { code: `${CP}const opts = { timeout: 8000 };\nexecFileSync(a, [], opts);`, filename: FILE, errors: SITE },
        { code: `${SEAM}const spawnOpts = { cwd, timeoutMs: 5000 };\nrunNode(['x'], spawnOpts);`, filename: FILE, errors: SITE },
        // One held object used by two calls is one site, not two.
        { code: `${CP}const opts = { timeout: 8000 };\nexecFileSync(a, [], opts);\nexecFileSync(b, [], opts);`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('a destructure from a const binding of require(child_process) resolves', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `const cp = require('./other.cjs');\nconst { execFileSync } = cp;\nexecFileSync(a, [], { timeout: 5000 });`, filename: FILE },
        { code: `let cp = require('child_process');\nconst { execFileSync } = cp;\nexecFileSync(a, [], { timeout: 5000 });`, filename: FILE },
      ],
      invalid: [
        { code: `const cp = require('child_process');\nconst { execFileSync } = cp;\nexecFileSync(a, [], { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `const cp = require('node:child_process');\nconst { spawnSync: ss } = cp;\nss(a, [], { timeout: 5000 });`, filename: FILE, errors: SITE },
        { code: `const seam = require('./helpers/process-seam.cjs');\nconst { runNode } = seam;\nrunNode(a, { timeoutMs: 5000 });`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('known boundaries: spread options, let bindings and local-wrapper call sites are not reported', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${CP}execFileSync(a, [], { ...base, timeout: unknownValue });`, filename: FILE },
        { code: `${CP}execFileSync(a, [], { ...{ timeout: 8000 } });`, filename: FILE },
        { code: `${CP}let { execFileSync: run } = require('node:child_process');\nrun(a, [], { timeout: 5000 });`, filename: FILE },
        { code: `function localRun(args, o) { return o; }\nlocalRun(['x'], { timeoutMs: 8000 });`, filename: FILE },
      ],
      invalid: [],
    });
  });
});

describe('spawn-timeout-below-backstop: what resolves', () => {
  test('literals, unary +/- and * + - / expressions', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${SEAM}runNode(p, { timeout: -5000 });`, filename: FILE },
        { code: `${SEAM}runNode(p, { timeout: 2 * 60 * 1000 });`, filename: FILE },
        { code: `${SEAM}runNode(p, { timeout: 90000 / 1 });`, filename: FILE },
        { code: `${SEAM}runNode(p, { timeout: 90000 - 1000 });`, filename: FILE },
      ],
      invalid: [
        { code: `${SEAM}runNode(p, { timeout: +5000 });`, filename: FILE, errors: SITE },
        { code: `${SEAM}runNode(p, { timeout: 5 * 1000 });`, filename: FILE, errors: SITE },
        { code: `${SEAM}runNode(p, { timeout: 30000 + 1000 });`, filename: FILE, errors: SITE },
        { code: `${SEAM}runNode(p, { timeout: ${FLOOR} - 1 });`, filename: FILE, errors: SITE },
        { code: `${SEAM}runNode(p, { timeout: 100000 / 4 });`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('a string key matches; a computed key and other key names do not', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${SEAM}const k = 'timeout';\nrunNode(p, { [k]: 5000 });`, filename: FILE },
        { code: `${SEAM}runNode(p, { delayMs: 5000, retries: 5 });`, filename: FILE },
      ],
      invalid: [
        { code: `${SEAM}runNode(p, { 'timeout': 5000 });`, filename: FILE, errors: SITE },
        { code: `${SEAM}runNode(p, { 'timeoutMs': 5000 });`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('destructured helpers/timeouts.cjs constants resolve through the real module', () => {
    assert.ok(PROBE_TIMEOUT_MS > 0 && PROBE_TIMEOUT_MS < FLOOR, 'fixture premise: PROBE_TIMEOUT_MS is sub-floor');
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${SEAM}${TIMEOUTS}runNode(p, { timeoutMs: SEAM_DEFAULT_TIMEOUT_MS });`, filename: FILE },
        {
          code: `${SEAM}const { NOT_A_REAL_CONSTANT } = require('./helpers/timeouts.cjs');\nrunNode(p, { timeoutMs: NOT_A_REAL_CONSTANT });`,
          filename: FILE,
        },
        {
          code: `${SEAM}const { PROBE_TIMEOUT_MS } = require('./not-the-helper.cjs');\nrunNode(p, { timeoutMs: PROBE_TIMEOUT_MS });`,
          filename: FILE,
        },
      ],
      invalid: [
        { code: `${SEAM}${TIMEOUTS}runNode(p, { timeoutMs: PROBE_TIMEOUT_MS });`, filename: FILE, errors: SITE },
        {
          code: `${SUB_SEAM}const { PROBE_TIMEOUT_MS } = require('../helpers/timeouts.cjs');\nrunNode(p, { timeout: PROBE_TIMEOUT_MS });`,
          filename: 'tests/sub/foo.test.cjs',
          errors: SITE,
        },
        {
          code: `${SEAM}const { PROBE_TIMEOUT_MS: LIMIT } = require('./helpers/timeouts.cjs');\nrunNode(p, { timeoutMs: LIMIT });`,
          filename: FILE,
          errors: SITE,
        },
        { code: `${SEAM}${TIMEOUTS}runNode(p, { timeoutMs: PROBE_TIMEOUT_MS * 2 });`, filename: FILE, errors: SITE },
      ],
    });
  });

  test('<binding>.NAME on a whole-module require of helpers/timeouts.cjs resolves', () => {
    assert.equal(typeof SEAM_DEFAULT_TIMEOUT_MS, 'number');
    ruleTester.run(RULE_ID, rule, {
      valid: [
        {
          code: `${SEAM}const T = require('./helpers/timeouts.cjs');\nrunNode(p, { timeoutMs: T.SEAM_DEFAULT_TIMEOUT_MS });`,
          filename: FILE,
        },
        {
          code: `${SEAM}const T = require('./helpers/timeouts.cjs');\nrunNode(p, { timeoutMs: T.NOT_A_REAL_CONSTANT });`,
          filename: FILE,
        },
        {
          code: `${SEAM}const T = require('./other.cjs');\nrunNode(p, { timeoutMs: T.PROBE_TIMEOUT_MS });`,
          filename: FILE,
        },
        { code: `${SEAM}runNode(p, { timeoutMs: other.PROBE_TIMEOUT_MS });`, filename: FILE },
      ],
      invalid: [
        {
          code: `${SEAM}const T = require('./helpers/timeouts.cjs');\nrunNode(p, { timeoutMs: T.PROBE_TIMEOUT_MS });`,
          filename: FILE,
          errors: SITE,
        },
        {
          code: `${SUB_SEAM}const T = require('../helpers/timeouts.cjs');\nrunNode(p, { timeout: T['PROBE_TIMEOUT_MS'] });`,
          filename: 'tests/sub/foo.test.cjs',
          errors: SITE,
        },
      ],
    });
  });

  test('an omitted timeoutMs on a seam call is not reported', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${SEAM}runHook(p, [], { input });`, filename: FILE },
        { code: `${SEAM}runNode(['-e', s], { env });`, filename: FILE },
        { code: `${SEAM}runHook(p, []);`, filename: FILE },
      ],
      invalid: [],
    });
  });

  test('values the rule cannot resolve are not reported', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${SEAM}runNode(p, { timeoutMs: someUnknown });`, filename: FILE },
        { code: `${SEAM}function f(t) { return runNode(p, { timeoutMs: t }); }`, filename: FILE },
        { code: `${SEAM}let X = 8000;\nrunNode(p, { timeout: X });`, filename: FILE },
        { code: `${SEAM}const X = 8000;\nfunction f(X) { return runNode(p, { timeout: X }); }`, filename: FILE },
        { code: `${SEAM}runNode(p, { timeout: compute() });`, filename: FILE },
        { code: `${SEAM}runNode(p, { timeout: opts.timeout });`, filename: FILE },
        { code: `${SEAM}const A = B;\nconst B = A;\nrunNode(p, { timeout: A });`, filename: FILE },
      ],
      invalid: [],
    });
  });

  test('only files under tests/ are in scope', () => {
    ruleTester.run(RULE_ID, rule, {
      valid: [
        { code: `${SEAM}runNode(p, { timeout: 5000 });`, filename: 'src/foo.cts' },
        { code: `${SEAM}runNode(p, { timeout: 5000 });`, filename: 'bin/foo.cjs' },
        { code: `${SEAM}function f({ timeout = 5000 } = {}) { return runNode(['x']); }`, filename: 'src/foo.cts' },
      ],
      invalid: [],
    });
  });
});

describe('spawn-timeout-below-backstop: paths are resolved against the repo root', () => {
  // Hermetic: each Linter's base path (cwd) contains the file it lints and is NOT the repo root, so no
  // case depends on where the repo is checked out or on the process cwd; the rule must not switch off
  // for another cwd. A relative filename reaches the rule unchanged and is taken from the repo root.
  const SITE_CODE = `${SEAM}runNode(p, { timeout: 5000 });`;

  test('an absolute path inside the repo is in scope', () => {
    const file = path.join(REPO_ROOT, 'tests', 'zz-fixture.test.cjs');
    const messages = lint(SITE_CODE, { filename: file, cwd: path.dirname(REPO_ROOT) });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].messageId, 'belowBackstop');
  });

  test('a relative filename is taken from the repo root', () => {
    const messages = lint(SITE_CODE, { filename: 'tests/zz-fixture.test.cjs', cwd: path.dirname(REPO_ROOT) });
    assert.equal(messages.length, 1);
  });

  test('the process cwd does not move the scope', (t) => {
    // This file runs in its own process with sequential tests, so the chdir stays contained.
    const original = process.cwd();
    const elsewhere = createTempDir('gsd-7148-cwd-');
    t.after(() => cleanup(elsewhere));
    const file = path.join(REPO_ROOT, 'tests', 'zz-fixture.test.cjs');
    try {
      process.chdir(elsewhere);
      const messages = lint(SITE_CODE, { filename: file, cwd: path.dirname(REPO_ROOT) });
      assert.equal(messages.length, 1);
      assert.equal(messages[0].messageId, 'belowBackstop');
    } finally {
      process.chdir(original);
    }
  });

  test('a baseline entry is matched by the repo-relative path', () => {
    const file = path.join(REPO_ROOT, 'tests', 'zz-fixture.test.cjs');
    const messages = lint(SITE_CODE, { filename: file, cwd: path.dirname(REPO_ROOT), baseline: { 'tests/zz-fixture.test.cjs': 1 } });
    assert.deepEqual(messages, []);
  });

  test('a file outside the repo is out of scope even when it sits in a tests/ directory', (t) => {
    const dir = createTempDir('gsd-7148-outside-');
    t.after(() => cleanup(dir));
    const file = path.join(dir, 'tests', 'zz-fixture.test.cjs');
    assert.deepEqual(lint(SITE_CODE, { filename: file, cwd: dir }), []);
  });

  test('the root option moves the scope to a fixture tree', (t) => {
    const root = createTempDir('gsd-7148-root-');
    t.after(() => cleanup(root));
    const file = path.join(root, 'tests', 'a.test.cjs');
    assert.equal(lint(SITE_CODE, { filename: file, cwd: root, ruleOptions: { root } }).length, 1);
  });
});

describe('spawn-timeout-below-backstop: the baseline file is re-read when it changes', () => {
  test('a regenerated baseline is picked up by the same process', (t) => {
    const dir = createTempDir('gsd-7148-cache-');
    t.after(() => cleanup(dir));
    const baselinePath = path.join(dir, 'baseline.json');
    const code = `${SEAM}runNode(p, { timeout: 5000 });`;
    const lintFromFile = () => {
      const linter = new Linter({ configType: 'flat', cwd: REPO_ROOT });
      return linter.verify(
        code,
        {
          languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' },
          plugins: { local: { rules: { 'spawn-timeout-below-backstop': rule } } },
          rules: { [RULE_ID]: ['error', { baselinePath }] },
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

describe('spawn-timeout-below-backstop: the baseline ratchet', () => {
  const TWO_SITES = `${SEAM}runNode(p, { timeout: 5000 });\nrunNode(p, { timeoutMs: 6000 });`;
  const ONE_SITE = `${SEAM}runNode(p, { timeout: 5000 });`;
  const NO_SITE = `${SEAM}runNode(p, { timeoutMs: ${FLOOR} });`;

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

  for (const [what, key] of [
    ['the file that motivated the rule', 'tests/perf-317-context-monitor-fs.test.cjs'],
    // It once gave every caller a sub-floor default (#7307).
    ['the git fixture helper', 'tests/helpers/git-fixture.cjs'],
  ]) {
    test(`${what} is at zero and has no entry`, () => {
      assert.equal(Object.prototype.hasOwnProperty.call(baselineFile, key), false);
      const source = fs.readFileSync(path.join(REPO_ROOT, key), 'utf8');
      const messages = lint(source, { filename: key, baseline: baselineFile }).filter((m) => m.ruleId === RULE_ID);
      assert.deepEqual(messages, []);
    });
  }

  test('this test file is clean under the shipped baseline', () => {
    const key = 'tests/spawn-timeout-below-backstop.test.cjs';
    const source = fs.readFileSync(path.join(REPO_ROOT, key), 'utf8');
    assert.deepEqual(lint(source, { filename: key, baseline: baselineFile }).filter((m) => m.ruleId === RULE_ID), []);
  });
});

describe('spawn-timeout-below-backstop: property', () => {
  test('an integer timeout literal on a seam call is reported iff 0 < v < the floor', () => {
    fc.assert(
      fc.property(fc.integer({ min: -10, max: FLOOR + 10 }), (v) => {
        const messages = lint(`${SEAM}runNode(p, { timeout: ${v} });`);
        const expected = v > 0 && v < FLOOR;
        return messages.length === (expected ? 1 : 0)
          && messages.every((m) => m.messageId === 'belowBackstop');
      }),
    );
  });

  test('a destructure default follows the same bounds', () => {
    fc.assert(
      fc.property(fc.integer({ min: -10, max: FLOOR + 10 }), (v) => {
        const messages = lint(`${SEAM}function f({ timeoutMs = ${v} } = {}) { return runNode(['x']); }`);
        return messages.length === (v > 0 && v < FLOOR ? 1 : 0);
      }),
    );
  });

  test('the same holds through a same-file const and a * expression', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100 }), fc.integer({ min: 1, max: 2000 }), (a, b) => {
        const product = a * b;
        const expected = product > 0 && product < FLOOR;
        const viaConst = lint(`${SEAM}const V = ${a} * ${b};\nrunNode(p, { timeoutMs: V });`);
        return viaConst.length === (expected ? 1 : 0);
      }),
    );
  });
});
