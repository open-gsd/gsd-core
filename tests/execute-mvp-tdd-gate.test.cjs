/**
 * execute-phase MVP+TDD gate — contract test
 * Verifies the workflow markdown documents the gate's resolution chain,
 * per-task firing condition, and end-of-phase review escalation.
 */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');
const { SAMPLES_BY_GLOB } = require('./helpers/tdd-test-paths.cjs');

const WORKFLOW = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-phase.md');

function parseGateContract(content) {
  const lines = content.split(/\r?\n/);
  const lowerLines = lines.map(line => line.toLowerCase());

  // Detect whether the proceed-past-tdd-escalation is conditional on the MVP+TDD block
  // being ABSENT (correct) or unconditional (contradicts the block — regression).
  //
  // A contradicting unconditional proceed looks like:
  //   "regardless ... gate results ... always proceed"
  // That pattern is illegal once the MVP+TDD block is documented, because it nullifies it.
  // The proceed must be guarded ("if ... not blocked ... proceed").
  const hasUnconditionalProceed = /regardless[\s\S]{0,60}gate results[\s\S]{0,60}always proceed/i.test(content)
    || /always proceed[\s\S]{0,80}regardless/i.test(content);

  // The corrected proceed must co-occur with a conditional guard near the block mention.
  // We accept either: explicit conditional keyword ("if ... not ... block" / "otherwise proceed")
  // adjacent to the block text, OR absence of the unconditional pattern altogether.
  const hasProceedConditional = !hasUnconditionalProceed;

  return {
    hasMvpModeVariable: lowerLines.some(line => line.includes('mvp_mode')),
    hasRoadmapModeResolution: lowerLines.some(line => line.includes('phase.mvp-mode') || line.includes('roadmap') && line.includes('mode')),
    // #4011: the gate keys on TDD_MODE ALONE. Any line conjoining MVP_MODE and
    // TDD_MODE re-couples a discipline gate to a product-scope flag and makes
    // workflow.tdd_mode=true silently inert on non-MVP phases.
    hasTddOnlyGateCondition: lines.some(line => /\$TDD_MODE.{0,40}=.{0,20}"true"/.test(line) && !/MVP_MODE/.test(line)),
    // Scoped to shell-condition lines only — explanatory prose legitimately
    // mentions both flags on one line.
    hasNoMvpTddConjunct: !lines.some(line =>
      (/if \[|\] &&|&& \[/.test(line)) && /MVP_MODE/.test(line) && /TDD_MODE/.test(line)),
    hasTddOnlyEscalation: !/mvp_mode\s*(=|&&|and)/i.test((content.split('tdd review escalation')[1] || '') ),
    hasGateLabel: lowerLines.some(line => line.includes('mvp+tdd gate') || line.includes('mvp-tdd gate') || line.includes('tdd gate')),
    hasRedCommitRule: lowerLines.some(line => line.includes('failing-test commit') || line.includes('missing red commit') || line.includes('test(')),
    // Must assert the REAL refusal semantics, not merely the words "blocking" + "mvp+tdd"
    // (which "advisory (blocking: false) ... under MVP+TDD" would satisfy as a false green).
    hasBlockingEscalation:
      (content.toLowerCase().includes('refuse to mark the phase complete')
        || content.toLowerCase().includes('phase blocked')),
    hasReferenceDoc: lowerLines.some(line => line.includes('execute-mvp-tdd.md')),
    // Must NOT have an unconditional "proceed regardless of gate results" that overrides the block.
    // hasProceedConditional is true when the proceed is properly gated (or absent entirely).
    hasProceedConditional,
  };
}

describe('execute-phase — MVP+TDD gate', () => {
  const contract = parseGateContract(fs.readFileSync(WORKFLOW, 'utf-8'));

  test('Step 1 resolves MVP_MODE from roadmap mode field', () => {
    assert.ok(contract.hasMvpModeVariable, 'workflow must declare MVP_MODE');
    assert.ok(contract.hasRoadmapModeResolution, 'must consult phase mode from roadmap');
  });

  test('gate fires on TDD_MODE alone — no MVP conjunct (#4011)', () => {
    assert.ok(contract.hasTddOnlyGateCondition, 'the per-task gate must key on TDD_MODE alone');
    assert.ok(contract.hasNoMvpTddConjunct,
      'no shipped line may conjoin MVP_MODE with TDD_MODE as a gate condition — workflow.tdd_mode=true must enforce TDD on non-MVP phases too (#4011)');
  });

  test('per-task gate is documented before behavior-adding task execution', () => {
    assert.ok(contract.hasGateLabel, 'must label the gate');
    assert.ok(contract.hasRedCommitRule, 'must reference failing-test commit check');
  });

  test('end-of-phase TDD review escalates to blocking under TDD (#4011)', () => {
    assert.ok(contract.hasBlockingEscalation, 'must escalate end-of-phase review to blocking');
    assert.ok(contract.hasTddOnlyEscalation, 'the escalation must not require MVP_MODE (#4011)');
  });

  test('proceed past TDD escalation is conditional — not an unconditional override', () => {
    assert.ok(
      contract.hasProceedConditional,
      'workflow must NOT contain an unconditional "regardless of gate results, ALWAYS proceed" that nullifies the MVP+TDD block; the proceed must be guarded by the absence of an MVP+TDD block',
    );
  });

  test('workflow references execute-mvp-tdd.md', () => {
    assert.ok(contract.hasReferenceDoc, 'must reference the gate semantics file');
  });
});

describe('execute-phase MVP+TDD — resolution chain integration', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject(); });
  afterEach(() => { cleanup(tmpDir); });

  test('roadmap.get-phase --pick mode returns mvp when **Mode:** mvp set', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n## v1.0.0\n\n### Phase 1: User Auth\n**Goal:** As a user, I want to log in, so that I can access.\n**Mode:** mvp\n`
    );
    const result = runGsdTools('roadmap get-phase 1 --pick mode', tmpDir);
    assert.ok(result.success, `roadmap get-phase should succeed, stderr: ${result.error || '(none)'}`);
    assert.strictEqual(result.output.trim(), 'mvp');
  });

  test('roadmap.get-phase --pick mode returns null/empty when no Mode line', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap\n\n## v1.0.0\n\n### Phase 1: User Auth\n**Goal:** Users can log in.\n`
    );
    const result = runGsdTools('roadmap get-phase 1 --pick mode', tmpDir);
    assert.ok(result.success, `roadmap get-phase should succeed, stderr: ${result.error || '(none)'}`);
    assert.ok(result.output.trim() === '' || result.output.trim() === 'null');
  });

  test('config-get workflow.mvp_mode default is unset in fresh project', () => {
    const result = runGsdTools('config-get workflow.mvp_mode', tmpDir);
    if (result.success) {
      assert.notStrictEqual(result.output.trim(), 'true');
    }
  });
});

// ─── #4011: the gate semantics reference loads on TDD_MODE alone ─────────────

describe('execute-mvp-tdd.md — load condition decoupled from MVP (#4011)', () => {
  const REF = path.join(__dirname, '..', 'gsd-core', 'references', 'execute-mvp-tdd.md');
  const content = fs.readFileSync(REF, 'utf-8');

  test('reference no longer requires MVP_MODE to load', () => {
    const head = content.slice(0, 1200);
    assert.ok(!/MVP_MODE\s*=\s*true\s*(AND|&&|and)\s*TDD_MODE|both.{0,20}MVP_MODE\s*=\s*true\s*AND/i.test(head),
      'execute-mvp-tdd.md must load on TDD_MODE alone (#4011)');
    assert.ok(/TDD_MODE\s*=\s*true/i.test(head), 'load condition must still name TDD_MODE');
  });
});

// ─── #5106: one definition of "a test file" for the gate ─────────────────────
// The behavior-adding check (router) and the RED-commit pathspec (this workflow) both decide
// what a test file is. They were two lists: the pathspec learned Go/Elixir/RSpec/pytest names in
// #4715 and the router never did, so a task listing only `placement_test.go` was classified
// behavior-adding and asked for a RED commit for the task that IS the RED commit.

// ─── #5766: the gate folds case the way the router does ──────────────────────
// The router treats `Tests/foo.rs` and `Foo.TEST.js` as test files; the gate's RED-commit pathspec was a plain
// (case-sensitive) git pathspec, so a RED commit made only of such files was invisible to it. The workflow's exact
// pathspec flags are run over a real repository and must find what the router calls a test file, whatever the case,
// for the paths the gate already matches (a nested `src/Tests/` directory is the nested-directory change, #5181).
describe('#5766: the RED-commit pathspec and the router agree on letter case', () => {
  const os = require('node:os');
  const { gitOrThrow } = require('./helpers/git-fixture.cjs');
  const { isTestFilePath, gitPathspec } = require('../gsd-core/bin/lib/tdd-test-files.cjs');
  const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

  const IDENTITY = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t.io', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t.io' };
  const FILES = [
    'tests/lower.rs', 'Tests/Upper.rs', 'TESTS/Shout.rs', 'Foo.TEST.js', 'foo.test.js', 'Bar.Spec.ts',
    'pkg/Foo_Test.go', 'pkg/foo_test.go', 'Test_User.py', 'test_user.py', 'User_Test.PY', 'src/prod.js', 'src/Contest.py', 'lib/testing_utils.go',
  ];

  function workflowPathspecs() {
    const line = splitLines(fs.readFileSync(WORKFLOW, 'utf8')).find(l => l.includes('check evaluation-scope') && l.includes('--commits-only') && l.includes('--pathspec'));
    assert.ok(line, 'execute-phase.md has no RED-commit evaluation-scope line');
    return [...line.matchAll(/--pathspec "([^"]{1,80})"/g)].map(m => m[1]);
  }

  test('for every path, `git log -- <the workflow flags>` finds the commit exactly when the router calls it a test file', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5766-'));
    t.after(() => cleanup(dir));
    // No user or system git config reaches the fixture (a global `commit.gpgsign` would break it).
    const env = { ...process.env, ...IDENTITY, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args) => gitOrThrow(args, { cwd: dir, env }).trim();
    git('init', '--initial-branch=main');
    git('config', 'core.ignorecase', 'false');
    // Git plumbing, not files on disk: `Tests/` and `tests/` are one directory on a case-insensitive filesystem
    // (macOS, Windows), which would fold the fixture. The index holds every path exactly as spelled.
    const blobs = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-5766-blobs-'));
    t.after(() => cleanup(blobs));
    const shaOf = {};
    FILES.forEach((file, i) => {
      const blobFile = path.join(blobs, `blob-${i}`);
      fs.writeFileSync(blobFile, `${file}\n`);
      const blob = git('hash-object', '-w', blobFile);
      git('update-index', '--add', '--cacheinfo', `100644,${blob},${file}`);
      git('commit', '-m', `add ${file}`);
      shaOf[file] = git('rev-parse', 'HEAD');
    });
    const specs = workflowPathspecs();
    const found = new Set(git('log', '--format=%H', '--', ...specs).split('\n').filter(Boolean));
    for (const file of FILES) {
      assert.equal(found.has(shaOf[file]), isTestFilePath(file),
        `${file}: the gate (git log over the workflow pathspecs) and the router must agree (router says ${isTestFilePath(file)})`);
    }
    for (const file of ['Tests/Upper.rs', 'TESTS/Shout.rs', 'Foo.TEST.js', 'Bar.Spec.ts', 'pkg/Foo_Test.go', 'Test_User.py', 'User_Test.PY']) {
      assert.equal(found.has(shaOf[file]), true, `${file} differs from the lowercase convention only by case and must be found`);
    }
    for (const file of ['src/prod.js', 'src/Contest.py', 'lib/testing_utils.go']) {
      assert.equal(found.has(shaOf[file]), false, `${file} is production source and must not match`);
    }
  });

  test('the magic is spelled in one place, and a second magic word combines inside the same parentheses', () => {
    assert.equal(gitPathspec('tests/'), ':(icase)tests/');
    assert.equal(gitPathspec('**/tests/**', ['icase', 'glob']), ':(icase,glob)**/tests/**');
  });

  test('the gate pathspecs fold case with git\'s own magic on every entry', () => {
    for (const spec of workflowPathspecs()) {
      assert.match(spec, /^:\((glob,)?icase\)/, `${spec} must be case-insensitive`);
    }
  });
});

describe('#5106: test-file conventions are one definition', () => {
  const { isBehaviorAddingTaskContent } = require('../gsd-core/bin/lib/task-command-router.cjs');
  const { TEST_FILE_PATHSPECS, TEST_FILE_GIT_PATHSPECS, isTestFilePath } = require('../gsd-core/bin/lib/tdd-test-files.cjs');
  const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

  const task = (...files) => `<task tdd="true"><behavior>It does the thing</behavior><files>\n${files.map(f => `- ${f}`).join('\n')}\n</files></task>`;
  const hasSource = (...files) => isBehaviorAddingTaskContent(task(...files)).checks.has_source_files;

  test('a task listing only test files is not behavior-adding, whatever the language', () => {
    for (const file of [
      'a.test.ts', 'a.spec.js', 'tests/helper.cjs', 'test/helper.exs', '__tests__/a.js',
      'worker/internal/placement/placement_test.go', 'lib/thing_test.exs', 'spec/models/user_spec.rb',
      'spec/models/user_test.rb', 'tests/test_user.py', 'pkg/test_user.py', 'pkg/user_test.py',
    ]) {
      assert.equal(hasSource(file), false, `${file} is a test file, not production source`);
    }
  });

  test('production source is still behavior-adding, alone or beside its test', () => {
    assert.equal(hasSource('worker/internal/placement/placement.go'), true);
    assert.equal(hasSource('worker/internal/placement/placement.go', 'worker/internal/placement/placement_test.go'), true);
    assert.equal(hasSource('lib/testing_utils.go'), true, 'a name that merely contains "test" is not a test file');
    assert.equal(hasSource('src/contest.py'), true);
  });

  test('the router and the RED pathspec in execute-phase.md cannot diverge', () => {
    const src = fs.readFileSync(WORKFLOW, 'utf8');
    const line = splitLines(src).find(l => l.includes('check evaluation-scope') && l.includes('--commits-only') && l.includes('--pathspec'));
    assert.ok(line, 'execute-phase.md has no RED-commit evaluation-scope line');
    const workflowSpecs = [...line.matchAll(/--pathspec "([^"]{1,80})"/g)].map(m => m[1]);
    assert.deepEqual([...workflowSpecs].sort(), [...TEST_FILE_GIT_PATHSPECS].sort(),
      'the workflow pathspec list and TEST_FILE_GIT_PATHSPECS must be the same set');
    const bare = workflowSpecs.map(s => s.replace(/^:\(icase\)/, ''));
    assert.deepEqual(bare.filter(s => TEST_FILE_PATHSPECS.includes(s)).sort(), [...TEST_FILE_PATHSPECS].sort(),
      'behind the :(icase) magic the workflow list holds every TEST_FILE_PATHSPECS entry');
    // #5181: git anchors a spec that does not start with `*` at the root, so each has a nested twin.
    assert.deepEqual(bare.filter(s => !TEST_FILE_PATHSPECS.includes(s)).sort(),
      [':(glob,icase)**/test_*.py', '*/__tests__/*', '*/tests/*'].sort(), 'the only other entries are the nested twins');
    assert.deepEqual(Object.keys(SAMPLES_BY_GLOB).sort(), [...TEST_FILE_PATHSPECS].sort(), 'one sample entry per TEST_FILE_PATHSPECS entry');
    // And every entry means the same thing to the router: a path built from the spec is a test file.
    for (const spec of TEST_FILE_PATHSPECS) {
      const sample = spec.endsWith('/') ? `${spec}x.js` : spec.replace(/\*/g, 'sample');
      assert.equal(isTestFilePath(sample), true, `${spec} (as ${sample}) must be recognised as a test file`);
    }
    assert.equal(isTestFilePath('placement.go'), false);
  });
});
