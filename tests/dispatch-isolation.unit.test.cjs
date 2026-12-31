'use strict';

/**
 * The dispatch-isolation module (#4561, #4904, #7888): the closed vocabulary, `--renew-held`, and the verdict of
 * `check dispatch-gate`. Every read and write of the gate is a fake that records its calls.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const isolation = require('../gsd-core/bin/lib/dispatch-isolation.cjs');

const {
  DISPATCH_ISOLATION_MODES, DISPATCH_ISOLATION_VOCABULARY, BASE_CHECK_ISOLATION_MODES,
  BASE_CHECK_ISOLATION_VOCABULARY, isDispatchIsolation, isBaseCheckIsolationMode, parseRenewHeldMs, decideDispatchGate,
} = isolation;

const HARNESS = 'harness-worktree';
const ORCHESTRATOR = 'orchestrator-worktree';

const HELD_MESSAGE = 'Dispatch isolation is held at none: an earlier step of this run degraded to sequential dispatch within the last 10 minutes. Running sequentially on the main working tree.';
const unreadableMessage = (why) => `Could not resolve this runtime's executor-isolation capability (${why}), so GSD cannot tell whether isolation is available. Re-run once the query answers, or set workflow.use_worktrees=false to run sequentially on purpose.`;
const noPrimitiveMessage = "Runtime 'host' declares no executor-isolation primitive (dispatch.isolation=none), so agents would run unisolated against the main checkout. Set workflow.use_worktrees=false.";
const SINGLE_AGENT_MESSAGE = "Runtime 'host' declares dispatch.isolation=orchestrator-worktree, which requires GSD-driven process spawning. This dispatch site uses the host subagent tool, so it is running sequentially on the main working tree instead.";
const NO_FLAG_MESSAGE = 'Runtime declares dispatch.isolation=harness-worktree but no harnessIsolationFlag, so an agent would believe it is isolated. Set workflow.use_worktrees=false.';
const forkMessage = (reason) => `The worktree fork base does not match HEAD (${reason}). Running sequentially on the main working tree.`;
const MOVED = 'The commit before the dispatch would move HEAD past the worktree fork base; running sequentially on the main working tree.';
const MOVED_WITH_ADVICE = `${MOVED} Set worktree.baseRef: "head" to keep worktree dispatch.`;
const notWritten = (why) => `The isolation record .gsd/dispatch-isolation-sentinel.json was not written (${why}).`;
const inputMessage = (why) => `The dispatch gate could not read its input: ${why}`;

/**
 * Run the gate with fakes. `answers` replaces what a fake returns, or is a function that the fake calls.
 * @returns {{ verdict: object, calls: Array<unknown[]> }}
 */
function gate(answers = {}, input = {}) {
  const calls = [];
  const defaults = {
    configError: null,
    optedOut: false,
    commitDocs: true,
    runtime: 'host',
    resolve: { isolation: HARNESS, held: false, decidedAt: null },
    record: null,
    harnessFlag: '--worktree',
    baseCheck: { shouldDegrade: false, reason: 'up-to-date', message: null },
    pendingFiles: true,
    baseRefIsHead: false,
  };
  const deps = Object.fromEntries(Object.entries({ ...defaults, ...answers }).map(([name, answer]) => [name, (...args) => {
    calls.push([name, ...args]);
    return typeof answer === 'function' ? answer(...args) : answer;
  }]));
  return { verdict: decideDispatchGate({ singleAgent: false, commitPaths: [], ...input }, deps), calls };
}

const blocked = (reason, ...messages) => ({
  isolation: 'none', use_worktrees: false, harness_flag: null, block: true, reason, messages,
});
const sequential = (reason, ...messages) => ({
  isolation: 'none', use_worktrees: false, harness_flag: null, block: false, reason, messages,
});
const worktrees = (mode, flag) => ({
  isolation: mode, use_worktrees: true, harness_flag: flag, block: false, reason: null, messages: [],
});

const names = (calls) => calls.map(([name]) => name);
const recordsOf = (calls) => calls.filter(([name]) => name === 'record').map(([, ...args]) => args);
const throws = (why) => () => { throw new Error(why); };
const degraded = (reason, message = null) => ({ baseCheck: { shouldDegrade: true, reason, message } });
const forkHolds = (reason) => ({ baseCheck: { shouldDegrade: false, reason, message: null } });

describe('the isolation vocabulary', () => {
  test('the module says it is compiled from a module with exports', () => {
    assert.equal(isolation.__esModule, true);
  });

  test('the modes and the worktree-creating modes, frozen, with their set views', () => {
    assert.deepEqual([...DISPATCH_ISOLATION_MODES], [HARNESS, ORCHESTRATOR, 'none']);
    assert.deepEqual([...BASE_CHECK_ISOLATION_MODES], [HARNESS, ORCHESTRATOR]);
    assert.ok(Object.isFrozen(DISPATCH_ISOLATION_MODES));
    assert.ok(Object.isFrozen(BASE_CHECK_ISOLATION_MODES));
    assert.deepEqual([...DISPATCH_ISOLATION_VOCABULARY], [HARNESS, ORCHESTRATOR, 'none']);
    assert.deepEqual([...BASE_CHECK_ISOLATION_VOCABULARY], [HARNESS, ORCHESTRATOR]);
  });

  test('each type guard accepts exactly its members', () => {
    const values = [HARNESS, ORCHESTRATOR, 'none', '', 'worktree', 'None', null, undefined, 1, {}];
    assert.deepEqual(values.filter(isDispatchIsolation), [HARNESS, ORCHESTRATOR, 'none']);
    assert.deepEqual(values.filter(isBaseCheckIsolationMode), [HARNESS, ORCHESTRATOR]);
  });

  test('a value that is not a string is no mode, whatever the set view holds', (t) => {
    for (const set of [DISPATCH_ISOLATION_VOCABULARY, BASE_CHECK_ISOLATION_VOCABULARY]) set.add(42);
    t.after(() => { for (const set of [DISPATCH_ISOLATION_VOCABULARY, BASE_CHECK_ISOLATION_VOCABULARY]) set.delete(42); });
    assert.equal(isDispatchIsolation(42), false);
    assert.equal(isBaseCheckIsolationMode(42), false);
  });
});

describe('parseRenewHeldMs', () => {
  test('1 to 16 digits of a safe integer parse, leading zeros included', () => {
    assert.equal(parseRenewHeldMs('1'), 1);
    assert.equal(parseRenewHeldMs('1700000000000'), 1700000000000);
    assert.equal(parseRenewHeldMs('0000000000000001'), 1);
    assert.equal(parseRenewHeldMs(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
  });

  test('anything else is null', () => {
    const values = [
      undefined, null, 5, ['5'], '', '00000000000000001', '9007199254740992', '-1', '+1', '1.5', '1e3',
      ' 1', '1 ', '1\n', 'a1', '1a',
    ];
    for (const value of values) assert.equal(parseRenewHeldMs(value), null, JSON.stringify(value));
  });
});

describe('decideDispatchGate', () => {
  test('a configuration that cannot be read blocks before any other read', () => {
    const { verdict, calls } = gate({ configError: 'config.json is not JSON' });
    assert.deepEqual(verdict, blocked('isolation_unreadable', 'config.json is not JSON'));
    assert.deepEqual(names(calls), ['configError']);
  });

  test('the project opt-out is recorded as none', () => {
    const { verdict, calls } = gate({ optedOut: true });
    assert.deepEqual(verdict, sequential('workflow.use_worktrees is false'));
    assert.deepEqual(recordsOf(calls), [['none', null]]);
  });

  test('the opt-out stands although the runtime cannot be resolved', () => {
    const { verdict, calls } = gate({ optedOut: true, resolve: throws('no registry') });
    assert.deepEqual(verdict, sequential('workflow.use_worktrees is false'));
    assert.deepEqual(recordsOf(calls), [['none', null]]);
  });

  for (const optedOut of [false, true]) {
    test(`a held degrade is renewed with its decision time (opt-out ${optedOut})`, () => {
      const { verdict, calls } = gate({ optedOut, resolve: { isolation: 'none', held: true, decidedAt: 1234 } });
      assert.deepEqual(verdict, sequential('held', HELD_MESSAGE));
      assert.deepEqual(recordsOf(calls), [['none', 1234]]);
    });
  }

  test('a held answer of a worktree mode is not held', () => {
    const { verdict, calls } = gate({ resolve: { isolation: HARNESS, held: true, decidedAt: 1234 } });
    assert.deepEqual(verdict, worktrees(HARNESS, '--worktree'));
    assert.deepEqual(recordsOf(calls), [[HARNESS, null]]);
  });

  for (const [name, answers, why] of [
    ['an unknown mode', { resolve: { isolation: 'sandbox', held: false, decidedAt: null } }, "the answer 'sandbox' is not an isolation mode"],
    ['a resolver that throws', { resolve: throws('no registry') }, 'no registry'],
    ['a runtime that throws', { runtime: throws('no runtime') }, 'no runtime'],
  ]) {
    test(`${name} blocks and records nothing`, () => {
      const { verdict, calls } = gate(answers);
      assert.deepEqual(verdict, blocked('isolation_unreadable', unreadableMessage(why)));
      assert.deepEqual(recordsOf(calls), []);
    });
  }

  test('a host without a primitive blocks', () => {
    const { verdict, calls } = gate({ resolve: { isolation: 'none', held: false, decidedAt: null } }, { singleAgent: true });
    assert.deepEqual(verdict, blocked('no_isolation_primitive', noPrimitiveMessage));
    assert.deepEqual(recordsOf(calls), []);
  });

  describe('a host-only question (#7888)', () => {
    const ask = (answers, input = {}) => gate(answers, { hostOnly: true, commitPaths: ['a'], ...input });
    const writesNothing = (calls) => {
      assert.deepEqual(names(calls).filter((name) => ['record', 'baseCheck', 'pendingFiles'].includes(name)), []);
    };

    test('a host without a primitive, and a harness host without its flag, block', () => {
      const none = ask({ resolve: { isolation: 'none', held: false, decidedAt: null } });
      assert.deepEqual(none.verdict, blocked('no_isolation_primitive', noPrimitiveMessage));
      writesNothing(none.calls);
      const flagless = ask({ harnessFlag: null });
      assert.equal(flagless.verdict.reason, 'no_isolation_primitive');
      writesNothing(flagless.calls);
    });

    test('a resolver that cannot answer blocks', () => {
      const { verdict } = ask({ resolve: throws('no registry') });
      assert.deepEqual(verdict, blocked('isolation_unreadable', unreadableMessage('no registry')));
    });

    for (const [name, answers, input, expected] of [
      ['a harness host', {}, {}, worktrees(HARNESS, '--worktree')],
      ['an orchestrator host', { resolve: { isolation: ORCHESTRATOR, held: false, decidedAt: null } }, {}, worktrees(ORCHESTRATOR, null)],
      ['a single-agent site of an orchestrator host', { resolve: { isolation: ORCHESTRATOR, held: false, decidedAt: null } },
        { singleAgent: true }, sequential('single-agent site', SINGLE_AGENT_MESSAGE)],
      ['the opt-out', { optedOut: true }, {}, sequential('workflow.use_worktrees is false')],
    ]) {
      test(`${name} passes and writes nothing`, () => {
        const { verdict, calls } = ask(answers, input);
        assert.deepEqual(verdict, expected);
        writesNothing(calls);
      });
    }
  });

  test('a single-agent site of an orchestrator host runs sequentially', () => {
    const { verdict, calls } = gate({ resolve: { isolation: ORCHESTRATOR, held: false, decidedAt: null } }, { singleAgent: true });
    assert.deepEqual(verdict, sequential('single-agent site', SINGLE_AGENT_MESSAGE));
    assert.deepEqual(recordsOf(calls), [['none', null]]);
    assert.ok(!names(calls).includes('baseCheck'));
  });

  test('a single-agent site of a harness host keeps the worktree', () => {
    const { verdict, calls } = gate({}, { singleAgent: true });
    assert.deepEqual(verdict, worktrees(HARNESS, '--worktree'));
    assert.deepEqual(recordsOf(calls), [[HARNESS, null]]);
  });

  test('a multi-agent site of an orchestrator host keeps the worktree and asks for no flag', () => {
    const { verdict, calls } = gate({ resolve: { isolation: ORCHESTRATOR, held: false, decidedAt: null } });
    assert.deepEqual(verdict, worktrees(ORCHESTRATOR, null));
    assert.deepEqual(recordsOf(calls), [[ORCHESTRATOR, null]]);
    assert.deepEqual(calls.find(([name]) => name === 'baseCheck'), ['baseCheck', ORCHESTRATOR]);
    assert.ok(!names(calls).includes('harnessFlag'));
  });

  for (const flag of [null, '']) {
    test(`a harness host with the flag ${JSON.stringify(flag)} blocks`, () => {
      const { verdict, calls } = gate({ harnessFlag: flag });
      assert.deepEqual(verdict, blocked('no_isolation_primitive', NO_FLAG_MESSAGE));
      assert.deepEqual(recordsOf(calls), []);
    });
  }

  for (const [name, message, head, said, asked] of [
    ['no message', null, false, forkMessage('diverged'), false],
    ['a message of its own', 'fetch first', true, 'fetch first', false],
    ['baseRef advice while baseRef is not head', 'set worktree.baseRef', false, 'set worktree.baseRef', true],
    ['baseRef advice while baseRef is head', 'set worktree.baseRef', true, forkMessage('diverged'), true],
  ]) {
    test(`a base that degrades, with ${name}`, () => {
      const { verdict, calls } = gate({ ...degraded('diverged', message), baseRefIsHead: head });
      assert.deepEqual(verdict, sequential('diverged', said));
      assert.deepEqual(recordsOf(calls), [['none', null]]);
      assert.equal(names(calls).includes('baseRefIsHead'), asked);
    });
  }

  for (const reason of ['head-matches-fork', 'fork-from-head-observed']) {
    for (const [head, said] of [[false, MOVED_WITH_ADVICE], [true, MOVED]]) {
      test(`a commit before the dispatch with ${reason} and baseRefIsHead ${head} runs sequentially`, () => {
        const { verdict, calls } = gate({ ...forkHolds(reason), baseRefIsHead: head }, { commitPaths: ['a.md', 'b.md'] });
        assert.deepEqual(verdict, sequential('commit-before-dispatch', said));
        assert.deepEqual(calls.find(([name]) => name === 'pendingFiles'), ['pendingFiles', ['a.md', 'b.md']]);
        assert.deepEqual(recordsOf(calls), [['none', null]]);
      });
    }
  }

  for (const [name, answers, commitPaths, mode] of [
    ['another base reason', forkHolds('up-to-date'), ['a.md'], HARNESS],
    ['no path to commit', forkHolds('head-matches-fork'), [], HARNESS],
    ['commit_docs off', { ...forkHolds('head-matches-fork'), commitDocs: false }, ['a.md'], HARNESS],
    ['nothing pending', { ...forkHolds('head-matches-fork'), pendingFiles: false }, ['a.md'], HARNESS],
    ['an orchestrator host', { ...forkHolds('head-matches-fork'), resolve: { isolation: ORCHESTRATOR, held: false, decidedAt: null } }, ['a.md'], ORCHESTRATOR],
  ]) {
    test(`the worktree stays with ${name}`, () => {
      const { verdict, calls } = gate(answers, { commitPaths });
      assert.deepEqual(verdict, worktrees(mode, mode === HARNESS ? '--worktree' : null));
      assert.deepEqual(recordsOf(calls), [[mode, null]]);
    });
  }

  for (const [path, answers, input, before] of [
    ['held', { resolve: { isolation: 'none', held: true, decidedAt: 7 } }, {}, [HELD_MESSAGE]],
    ['opt-out', { optedOut: true }, {}, []],
    ['single agent', { resolve: { isolation: ORCHESTRATOR, held: false, decidedAt: null } }, { singleAgent: true }, [SINGLE_AGENT_MESSAGE]],
    ['base degrade', degraded('diverged'), {}, [forkMessage('diverged')]],
    ['commit before dispatch', forkHolds('head-matches-fork'), { commitPaths: ['a.md'] }, [MOVED_WITH_ADVICE]],
    ['worktree', {}, {}, []],
  ]) {
    test(`a record that is not written blocks on the ${path} path`, () => {
      const { verdict } = gate({ ...answers, record: 'disk full' }, input);
      assert.deepEqual(verdict, blocked('record_not_written', ...before, notWritten('disk full')));
    });
  }

  for (const [name, input] of [
    ['configError', {}], ['optedOut', {}], ['commitDocs', { commitPaths: ['a.md'] }], ['record', {}],
    ['harnessFlag', {}], ['baseCheck', {}], ['pendingFiles', { commitPaths: ['a.md'] }],
  ]) {
    test(`a ${name} that throws blocks`, () => {
      const answers = { ...forkHolds('head-matches-fork'), [name]: throws(`${name} failed`) };
      assert.deepEqual(gate(answers, input).verdict, blocked('isolation_unreadable', inputMessage(`${name} failed`)));
    });
  }

  test('a baseRefIsHead that throws blocks', () => {
    const { verdict } = gate({ ...degraded('diverged', 'set worktree.baseRef'), baseRefIsHead: throws('no config') });
    assert.deepEqual(verdict, blocked('isolation_unreadable', inputMessage('no config')));
  });
});
