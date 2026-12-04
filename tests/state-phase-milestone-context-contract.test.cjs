'use strict';

/**
 * #6933 (Phase 2c-3d of #6898, epic #4908, ADR-4908 section 3): the exported library functions of the state,
 * phase, milestone-lock and state-contract modules take the ProjectContext, not a hand-resolved string root.
 *
 * Contract: an exported function that took the project root as a string now takes `ctx: ProjectContext` and
 * guards it with `requireProjectContext`, so a string fails with a TypeError naming the function. Four of them
 * (`writeStateMd`, `syncStateFrontmatter`, `syncAndPreserveStateMd`, `readStateHeadFreshness`) keep an optional
 * context: an absent one is still the "unreadable root" answer, a present non-context fails loud.
 *
 * Test matrix: .gsd/phase/chore-6933-state-phase-milestone-ctx/50-test-matrix.md
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const { createTempProject, createTempGitProject, cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');

const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const state = require('../gsd-core/bin/lib/state.cjs');
const phase = require('../gsd-core/bin/lib/phase.cjs');
const milestone = require('../gsd-core/bin/lib/milestone.cjs');
const lock = require('../gsd-core/bin/lib/milestone-lock.cjs');
const contract = require('../gsd-core/bin/lib/state-contract.cjs');

const GUARD_MESSAGE = 'a ProjectContext is required';
const T = 1_000_000;

function isGuardError(name) {
  return (err) =>
    err instanceof TypeError && err.message.includes(`${name}:`) && err.message.includes(GUARD_MESSAGE);
}

function statePathOf(dir) {
  return path.join(dir, '.planning', 'STATE.md');
}

/**
 * One row per exported function that took a string root. `root` is the value under test, `dir` a real
 * project. `optional` rows accept `undefined` (an absent root); `safe` rows run end to end on an empty
 * fixture, the others print, lock or write and are exercised for the guard only.
 */
const CASES = [
  { module: 'state', name: 'writeStateMd', optional: true, safe: false, rootIndex: 3,
    run: (root, dir) => state.writeStateMd(statePathOf(dir), '# State\n', { kind: 'rebuild' }, root) },
  { module: 'state', name: 'readModifyWriteStateMd', optional: false, safe: false, rootIndex: 2,
    run: (root, dir) => state.readModifyWriteStateMd(statePathOf(dir), (content) => content, root) },
  { module: 'state', name: 'syncStateFrontmatter', optional: true, safe: true, rootIndex: 1,
    run: (root) => state.syncStateFrontmatter('# State\n', root) },
  { module: 'state', name: 'assertVerificationReportsReadable', optional: false, safe: true, rootIndex: 1,
    run: (root) => state.assertVerificationReportsReadable('body', root) },
  { module: 'state', name: 'statePhaseDirsToScan', optional: false, safe: true, rootIndex: 0,
    run: (root) => state.statePhaseDirsToScan(root) },
  { module: 'state', name: 'syncAndPreserveStateMd', optional: true, safe: false, rootIndex: 3,
    run: (root, dir) => state.syncAndPreserveStateMd('a', 'b', statePathOf(dir), root, {}) },
  { module: 'state', name: 'readStateHeadFreshness', optional: true, safe: true, rootIndex: 0,
    run: (root) => state.readStateHeadFreshness(root, null) },
  { module: 'state', name: 'updatePerformanceMetricsSection', optional: false, safe: true, rootIndex: 1,
    run: (root) => state.updatePerformanceMetricsSection('# State\n', root, '1', 1, 1) },
  { module: 'state', name: 'applyStateWriteIntent', optional: false, safe: false, rootIndex: 3,
    run: (root, dir) => state.applyStateWriteIntent(statePathOf(dir), {}, (content) => content, root) },
  { module: 'state', name: 'cmdStateSnapshot', optional: false, safe: false, rootIndex: 0,
    run: (root) => state.cmdStateSnapshot(root, true) },
  { module: 'phase', name: 'cmdPhasesList', optional: false, safe: false, rootIndex: 0,
    run: (root) => phase.cmdPhasesList(root, {}, true) },
  { module: 'phase', name: 'cmdFindPhase', optional: false, safe: false, rootIndex: 0,
    run: (root) => phase.cmdFindPhase(root, '1', true) },
  { module: 'phase', name: 'cmdPhasePlanIndex', optional: false, safe: false, rootIndex: 0,
    run: (root) => phase.cmdPhasePlanIndex(root, '1', true) },
  { module: 'phase', name: 'resolvePlanAgentHint', optional: false, safe: true, rootIndex: 0,
    run: (root) => phase.resolvePlanAgentHint(root, '1', '01-01') },
  { module: 'phase', name: 'listPhaseAgentHints', optional: false, safe: true, rootIndex: 0,
    run: (root) => phase.listPhaseAgentHints(root, '1') },
  { module: 'phase', name: 'listAllPhaseAgentHints', optional: false, safe: true, rootIndex: 0,
    run: (root) => phase.listAllPhaseAgentHints(root) },
  { module: 'phase', name: 'resolvePlanAgentHintAcrossPhases', optional: false, safe: true, rootIndex: 0,
    run: (root) => phase.resolvePlanAgentHintAcrossPhases(root, '01-01') },
  { module: 'phase', name: 'resolvePlanExecutorRuntime', optional: false, safe: true, rootIndex: 0,
    run: (root) => phase.resolvePlanExecutorRuntime(root, '1', '01-01') },
  { module: 'lock', name: 'claimMilestonePhase', optional: false, safe: true, rootIndex: 0,
    run: (root) => lock.claimMilestonePhase(root, '1', T) },
  { module: 'lock', name: 'checkMilestonePosition', optional: false, safe: true, rootIndex: 0,
    run: (root) => lock.checkMilestonePosition(root, '1', T) },
  { module: 'lock', name: 'checkMilestoneConflictForPhase', optional: false, safe: true, rootIndex: 0,
    run: (root) => lock.checkMilestoneConflictForPhase(root, '1', T) },
  { module: 'lock', name: 'releaseMilestonePhase', optional: false, safe: true, rootIndex: 0,
    run: (root) => lock.releaseMilestonePhase(root, '1') },
  { module: 'contract', name: 'buildStateContract', optional: false, safe: true, rootIndex: 0,
    run: (root) => contract.buildStateContract(root, { now: () => 0 }) },
  { module: 'contract', name: 'publishStateContract', optional: false, safe: true, rootIndex: 0,
    run: (root) => contract.publishStateContract(root, { now: () => 0 }) },
];

const MODULES = { state, phase, milestone, lock, contract };

const NOT_CONTEXTS = [
  ['null', null],
  ['a number', 0],
  ['a boolean', true],
  ['a string', 'str'],
  ['an empty object', {}],
  ['an array', []],
  ['an object with only projectRoot', { projectRoot: '/x' }],
  ['an object with only worktreeRoot', { worktreeRoot: '/x' }],
  ['an object without provenance', { projectRoot: '/x', worktreeRoot: '/x' }],
];

describe('#6933 the state, phase, milestone-lock and state-contract exports take the ProjectContext', () => {
  let dir;
  let ctx;

  before(() => {
    dir = createTempProject('gsd-6933-');
    ctx = resolveProjectContext(dir);
  });

  after(() => {
    cleanup(dir);
  });

  describe('every exported function that took a string root', () => {
    for (const c of CASES.filter((row) => row.safe)) {
      test(`${c.name} accepts the resolved context`, () => {
        assert.doesNotThrow(() => c.run(ctx, dir));
      });
    }

    for (const c of CASES) {
      test(`${c.name} rejects a string root`, () => {
        assert.throws(() => c.run(dir, dir), isGuardError(c.name));
      });

      for (const [label, value] of NOT_CONTEXTS) {
        test(`${c.name} rejects ${label}`, () => {
          assert.throws(() => c.run(value, dir), isGuardError(c.name));
        });
      }

      if (!c.optional) {
        test(`${c.name} rejects an absent context`, () => {
          assert.throws(() => c.run(undefined, dir), isGuardError(c.name));
        });
      }
    }
  });

  describe('parity: no exported function of these modules takes a root-named parameter', () => {
    const ROOT_PARAMS = new Set(['cwd', 'projectDir', 'baseDir', 'projectRoot', 'rootDir']);

    function parameterNames(fn) {
      const match = /^(?:async\s+)?function\s*[\w$]*\s*\(([^)]*)\)/.exec(Function.prototype.toString.call(fn));
      if (match === null) return null;
      return match[1]
        .split(',')
        .map((part) => part.replace(/=.*$/, '').replace(/^\s*\.\.\./, '').trim())
        .filter((part) => part.length > 0);
    }

    for (const [moduleName, exported] of Object.entries(MODULES)) {
      test(`${moduleName}: every exported function names its root ctx, never cwd`, () => {
        const offenders = [];
        for (const [name, value] of Object.entries(exported)) {
          if (typeof value !== 'function') continue;
          const params = parameterNames(value);
          if (params === null) continue;
          const roots = params.filter((p) => ROOT_PARAMS.has(p));
          if (roots.length > 0) offenders.push(`${name}(${params.join(', ')})`);
        }
        assert.deepEqual(offenders, [], 'these exports still take a hand-resolved string root');
      });
    }

    test('the contract table names its root parameter at the position the export declares', () => {
      const wrong = [];
      for (const c of CASES) {
        const params = parameterNames(MODULES[c.module][c.name]);
        if (params === null || params[c.rootIndex] !== 'ctx') wrong.push(`${c.name}: ${params && params[c.rootIndex]}`);
      }
      assert.deepEqual(wrong, []);
    });
  });

  describe('readStateHeadFreshness measures against the context root', () => {
    let repo;

    before(() => {
      repo = createTempGitProject('gsd-6933-git-');
    });

    after(() => {
      cleanup(repo);
    });

    function commitAndHead(label) {
      gitOrThrow(['commit', '--allow-empty', '-m', label], { cwd: repo });
      return gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
    }

    test('an absent context is the unknown answer, never fresh', () => {
      const head = gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
      const result = state.readStateHeadFreshness(undefined, head);
      assert.equal(result.current_commit, null);
      assert.equal(result.commits_behind, null);
      assert.equal(result.commit_stale, null);
    });

    test('commits_behind tracks HEAD at 0, 1 and 2 commits', () => {
      const stamp = gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
      const repoCtx = resolveProjectContext(repo);
      const at0 = state.readStateHeadFreshness(repoCtx, stamp);
      assert.equal(at0.commits_behind, 0);
      assert.equal(at0.commit_stale, false);
      commitAndHead('c1');
      const at1 = state.readStateHeadFreshness(repoCtx, stamp);
      assert.equal(at1.commits_behind, 1);
      assert.equal(at1.commit_stale, true);
      commitAndHead('c2');
      const at2 = state.readStateHeadFreshness(repoCtx, stamp);
      assert.equal(at2.commits_behind, 2);
      assert.equal(at2.commit_stale, true);
    });

    test('a stamp that is not an ancestor of HEAD is unknown, not fresh', () => {
      const first = gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
      const second = commitAndHead('divergent-a');
      gitOrThrow(['reset', '--hard', first], { cwd: repo });
      const result = state.readStateHeadFreshness(resolveProjectContext(repo), second);
      assert.equal(result.commits_behind, null);
      assert.equal(result.commit_stale, null);
    });

    test('a project that does not own its repo degrades to unknown', () => {
      const stamp = gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
      const sub = path.join(repo, 'nested-project');
      fs.mkdirSync(path.join(sub, '.planning'), { recursive: true });
      const subCtx = resolveProjectContext(sub);
      assert.equal(subCtx.projectRoot, sub, 'precondition: the nested project is its own root');
      const result = state.readStateHeadFreshness(subCtx, stamp);
      assert.equal(result.current_commit, null);
      assert.equal(result.commit_stale, null);
    });

    test('a sub_repos workspace degrades to unknown', () => {
      const stamp = gitOrThrow(['rev-parse', 'HEAD'], { cwd: repo }).trim();
      const configPath = path.join(repo, '.planning', 'config.json');
      const before = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : null;
      fs.writeFileSync(configPath, JSON.stringify({ planning: { sub_repos: ['child'] } }));
      try {
        const result = state.readStateHeadFreshness(resolveProjectContext(repo), stamp);
        assert.equal(result.current_commit, null);
        assert.equal(result.commit_stale, null);
      } finally {
        if (before === null) fs.rmSync(configPath, { force: true });
        else fs.writeFileSync(configPath, before);
      }
    });
  });

  describe('the milestone lock lives under the context planning dir', () => {
    let project;
    let projectCtx;

    before(() => {
      project = createTempProject('gsd-6933-lock-');
      projectCtx = resolveProjectContext(project);
    });

    after(() => {
      cleanup(project);
    });

    const lockPathOf = () => path.join(project, '.planning', lock.MILESTONE_LOCK_FILENAME);

    function plantClaim(phaseToken, updatedAt) {
      fs.writeFileSync(
        lockPathOf(),
        JSON.stringify({ phase: phaseToken, session: 'another-session', pid: 1, updated_at: updatedAt }),
      );
    }

    test('claim, heartbeat and release, and a second release finds nothing', () => {
      assert.equal(lock.claimMilestonePhase(projectCtx, '3', T), null);
      assert.ok(fs.existsSync(lockPathOf()), 'the claim file lands under the project planning dir');
      assert.equal(lock.checkMilestonePosition(projectCtx, '3', T + 1), null);
      assert.equal(lock.releaseMilestonePhase(projectCtx, '3'), true);
      assert.equal(lock.releaseMilestonePhase(projectCtx, '3'), false);
      assert.equal(fs.existsSync(lockPathOf()), false);
    });

    test('a live claim for another phase held by another session conflicts', () => {
      plantClaim('A', T);
      try {
        const conflict = lock.claimMilestonePhase(projectCtx, 'B', T + 1);
        assert.equal(conflict.locked_phase, 'A');
        assert.equal(conflict.locked_session, 'another-session');
        assert.equal(conflict.phase, 'B');
      } finally {
        fs.rmSync(lockPathOf(), { force: true });
      }
    });

    test('a claim is live until exactly the TTL: ttl-1 conflicts, ttl and ttl+1 do not', () => {
      plantClaim('A', T);
      try {
        const ttl = lock.MILESTONE_LOCK_TTL_MS;
        assert.equal(lock.checkMilestoneConflictForPhase(projectCtx, 'B', T + ttl - 1).locked_phase, 'A');
        assert.equal(lock.checkMilestoneConflictForPhase(projectCtx, 'B', T + ttl), null);
        assert.equal(lock.checkMilestoneConflictForPhase(projectCtx, 'B', T + ttl + 1), null);
      } finally {
        fs.rmSync(lockPathOf(), { force: true });
      }
    });

    test('claim then release round-trips for any phase token, and releases only the matching one', () => {
      const normalize = (token) => {
        const trimmed = token.trim();
        return /^\d+$/.test(trimmed) ? String(parseInt(trimmed, 10)) : trimmed;
      };
      const token = fc.string({ minLength: 1, maxLength: 12 }).filter((t) => t.trim().length > 0);
      fc.assert(
        fc.property(token, token, (claimed, released) => {
          try {
            assert.equal(lock.claimMilestonePhase(projectCtx, claimed, T), null);
            assert.equal(lock.releaseMilestonePhase(projectCtx, released), normalize(claimed) === normalize(released));
          } finally {
            fs.rmSync(lockPathOf(), { force: true });
          }
        }),
        { numRuns: 40, seed: 6933 },
      );
    });
  });

  describe('the state contract composes the context', () => {
    let project;

    before(() => {
      project = createTempProject('gsd-6933-contract-');
    });

    after(() => {
      cleanup(project);
    });

    const roadmap = [
      '# Roadmap', '', '## Phases', '',
      '- [x] **Phase 1: Foundation** - first',
      '- [ ] **Phase 2: Next** - second', '',
      '## Progress', '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 1. Foundation | 1/1 | Complete | 2026-01-01 |',
      '| 2. Next | 0/1 | Not started | - |', '',
    ];

    test('classify receives the context, not a string', () => {
      const received = [];
      const projectCtx = resolveProjectContext(project);
      contract.buildStateContract(projectCtx, {
        now: () => 0,
        classify: (arg) => {
          received.push(arg);
          return { actions: [], recommended: null, summary: '' };
        },
      });
      assert.equal(received.length, 1);
      assert.equal(typeof received[0], 'object');
      assert.equal(received[0].projectRoot, project);
    });

    test('publish writes nothing without a planning dir', () => {
      const bare = fs.mkdtempSync(path.join(path.dirname(project), 'gsd-6933-bare-'));
      try {
        const bareCtx = resolveProjectContext(bare);
        assert.deepEqual(contract.publishStateContract(bareCtx, { now: () => 0 }), {
          published: false,
          reason: contract.PUBLISH_REASON.NO_PLANNING_DIR,
        });
        assert.equal(fs.existsSync(path.join(bare, '.planning')), false);
      } finally {
        fs.rmSync(bare, { recursive: true, force: true });
      }
    });

    test('CRLF documents produce the same contract as LF documents', () => {
      const roadmapPath = path.join(project, '.planning', 'ROADMAP.md');
      const projectCtx = resolveProjectContext(project);
      fs.writeFileSync(roadmapPath, roadmap.join('\n'));
      const lf = contract.buildStateContract(projectCtx, { now: () => 0 });
      fs.writeFileSync(roadmapPath, roadmap.join('\r\n'));
      const crlf = contract.buildStateContract(projectCtx, { now: () => 0 });
      assert.deepEqual(lf.phases.map((p) => p.number), ['1', '2'], 'precondition: the fixture parses to two phases');
      assert.deepEqual(crlf.phases, lf.phases);
    });
  });
});
