// allow-test-rule: source-text-is-the-product
// Reads .md/.json/.yml product files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * GSD Tools Tests - Roadmap
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, runGsdToolsCaptured, createTempProject, cleanup, captureFdSync } = require('./helpers.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { scanFencedBlocks, tokenizeHeadings, collectSection, iterateBullets } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitTableRow, isDelimiterRow } = require('../gsd-core/bin/lib/markdown-table.cjs');
const { extractPhaseFieldMultiline } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
const { stubProjectContext } = require('./helpers/project-context-stub.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');

describe('#7593: a phase field starts on its own line', () => {
  for (const eol of ['\n', '\r\n']) {
    for (const next of ['Phase 2 will add exports.', '**Plans**: 2 plans', '~~~\nexample\n~~~']) {
      test(`empty fields before ${next.split('\n')[0]} (${eol === '\n' ? 'LF' : 'CRLF'})`, (t) => {
        const cwd = createTempProject();
        t.after(() => cleanup(cwd));
        const section = ['### Phase 1: Auth', '**Goal**:', next, '**Mode:**', next,
          '**Depends on**:', next, '**Requirements**:', next, ''].join('\n').replace(/\n/g, eol);
        fs.writeFileSync(path.join(cwd, '.planning', 'ROADMAP.md'), section);
        const result = runGsdTools('roadmap analyze', cwd);
        assert.ok(result.success, result.error);
        const [phase] = JSON.parse(result.output).phases;
        assert.deepEqual([phase.goal, phase.mode, phase.depends_on,
          extractPhaseFieldMultiline(section, 'Requirements')], [null, null, null, null]);
      });
    }
  }

  test('a wrapped goal ends at the next empty label', () => {
    const section = '**Goal**: Sign in\nwith a passkey\n**Requirements**:\nREQ-09 is deferred.';
    assert.equal(extractPhaseFieldMultiline(section, 'Goal'), 'Sign in with a passkey');
  });

  test('labels without a space after the colon still end a wrapped goal', () => {
    for (const label of ['**Mode**:mvp', '**Requirements:**REQ-01']) {
      assert.equal(extractPhaseFieldMultiline('**Goal**: Export\nas CSV\n' + label, 'Goal'), 'Export as CSV');
    }
  });

  for (const colon of [':', ' :', null]) {
    test(`readers agree on ${colon === null ? 'empty fields' : 'fields with ' + JSON.stringify(colon)}`, (t) => {
      const cwd = createTempProject();
      t.after(() => cleanup(cwd));
      const planning = path.join(cwd, '.planning');
      fs.mkdirSync(path.join(planning, 'phases', '01-auth'), { recursive: true });
      fs.writeFileSync(path.join(planning, 'STATE.md'), '---\nmilestone: v1.0\n---\n# State\n');
      const field = (key, value) => '**' + key + '**' + (colon ? colon + ' ' + value : ':');
      fs.writeFileSync(path.join(planning, 'ROADMAP.md'), [
        '# Roadmap', '', '## v1.0 Now', '', '- [ ] **Phase 1: Auth**', '', '### Phase 1: Auth',
        field('Goal', 'Sign in'), field('Mode', 'MVP'), field('Depends on', 'Phase 2'),
        field('Requirements', 'AUTH-01'), '', 'Phase 2 will add exports.', '', '## v0.9 Prior', '',
      ].join('\n'));
      function read(command) {
        const result = runGsdTools(command, cwd);
        assert.ok(result.success, result.error);
        return JSON.parse(result.output);
      }
      const [phase] = read('roadmap analyze').phases;
      const detail = read('roadmap get-phase 1');
      const [managed] = read('init manager').phases;
      assert.deepEqual([phase.goal, phase.mode, phase.depends_on], colon
        ? ['Sign in', 'mvp', 'Phase 2'] : [null, null, null]);
      assert.equal(detail.goal, phase.goal);
      assert.equal(managed.goal, phase.goal);
      assert.equal(detail.mode, phase.mode);
      assert.equal(read('phase mvp-mode 1').roadmap_mode, phase.mode);
      assert.equal(managed.depends_on, phase.depends_on);
      const [inspected] = read('planning inspect').phases;
      assert.equal(inspected.goal.value, null);
      assert.deepEqual(inspected.dependencies.value, colon ? ['2'] : []);
      assert.equal(read('init execute-phase 1').phase_req_ids, colon ? 'AUTH-01' : null);
      assert.equal(read('init plan-phase 1').phase_req_ids, colon ? 'AUTH-01' : null);
    });
  }
});

describe('roadmap get-phase command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('extracts phase section from ROADMAP.md', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0

## Phases

### Phase 1: Foundation
**Goal:** Set up project infrastructure
**Plans:** 2 plans

Some description here.

### Phase 2: API
**Goal:** Build REST API
**Plans:** 3 plans
`
    );

    const result = runGsdTools('roadmap get-phase 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'phase should be found');
    assert.strictEqual(output.phase_number, '1', 'phase number correct');
    assert.strictEqual(output.phase_name, 'Foundation', 'phase name extracted');
    assert.strictEqual(output.goal, 'Set up project infrastructure', 'goal extracted');
  });

  test('returns not found for missing phase', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0

### Phase 1: Foundation
**Goal:** Set up project
`
    );

    const result = runGsdTools('roadmap get-phase 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, false, 'phase should not be found');
  });

  test('handles decimal phase numbers', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 2: Main
**Goal:** Main work

### Phase 2.1: Hotfix
**Goal:** Emergency fix
`
    );

    const result = runGsdTools('roadmap get-phase 2.1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'decimal phase should be found');
    assert.strictEqual(output.phase_name, 'Hotfix', 'phase name correct');
    assert.strictEqual(output.goal, 'Emergency fix', 'goal extracted');
  });

  test('extracts full section content', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Setup
**Goal:** Initialize everything

This phase covers:
- Database setup
- Auth configuration
- CI/CD pipeline

### Phase 2: Build
**Goal:** Build features
`
    );

    const result = runGsdTools('roadmap get-phase 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.ok(output.section.includes('Database setup'), 'section includes description');
    assert.ok(output.section.includes('CI/CD pipeline'), 'section includes all bullets');
    assert.ok(!output.section.includes('Phase 2'), 'section does not include next phase');
  });

  test('handles missing ROADMAP.md gracefully', () => {
    const result = runGsdTools('roadmap get-phase 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, false, 'should return not found');
    assert.strictEqual(output.error, 'ROADMAP.md not found', 'should explain why');
  });

  test('accepts ## phase headers (two hashes)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0

## Phase 1: Foundation
**Goal:** Set up project infrastructure
**Plans:** 2 plans

## Phase 2: API
**Goal:** Build REST API
`
    );

    const result = runGsdTools('roadmap get-phase 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'phase with ## header should be found');
    assert.strictEqual(output.phase_name, 'Foundation', 'phase name extracted');
    assert.strictEqual(output.goal, 'Set up project infrastructure', 'goal extracted');
  });

  test('extracts goal when colon is outside bold (**Goal**: format)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.24

### Phase 5: Skill Scaffolding
**Goal**: The autonomous skill files exist following project conventions
**Plans:** 2 plans

### Phase 6: Smart Discuss
**Goal**: Grey area resolution works with proposals
`
    );

    const result = runGsdTools('roadmap get-phase 5', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'phase should be found');
    assert.strictEqual(output.goal, 'The autonomous skill files exist following project conventions', 'goal extracted with colon outside bold');
  });

  test('extracts goal for both colon-inside and colon-outside bold formats', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Alpha
**Goal:** Colon inside bold format

### Phase 2: Beta
**Goal**: Colon outside bold format
`
    );

    const result1 = runGsdTools('roadmap get-phase 1', tmpDir);
    const output1 = JSON.parse(result1.output);
    assert.strictEqual(output1.goal, 'Colon inside bold format', 'colon-inside-bold goal extracted');

    const result2 = runGsdTools('roadmap get-phase 2', tmpDir);
    const output2 = JSON.parse(result2.output);
    assert.strictEqual(output2.goal, 'Colon outside bold format', 'colon-outside-bold goal extracted');
  });

  test('detects malformed ROADMAP with summary list but no detail sections', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.0

## Phases

- [ ] **Phase 1: Foundation** - Set up project
- [ ] **Phase 2: API** - Build REST API
`
    );

    const result = runGsdTools('roadmap get-phase 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, false, 'phase should not be found');
    assert.strictEqual(output.error, 'malformed_roadmap', 'should identify malformed roadmap');
    assert.ok(output.message.includes('missing'), 'should explain the issue');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase next-decimal command
// ─────────────────────────────────────────────────────────────────────────────


describe('roadmap analyze command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('missing ROADMAP.md returns error', () => {
    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command should succeed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.error, 'ROADMAP.md not found');
  });

  test('parses phases with goals and disk status', () => {
    // #3217 (ADR-3180 §7.6 rule 4): no version token — no STATE.md exists to
    // resolve which milestone "v1.0" names, so a version-bearing title here
    // would window as UNSCOPED (§7.1 row 4), not the free-form COMPLETE
    // window this test's disk-status counting depends on.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Set up infrastructure

### Phase 2: Authentication
**Goal:** Add user auth

### Phase 3: Features
**Goal:** Build core features
`
    );

    // Create phase dirs with varying completion
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');
    // Disk-strict completion (ADR-3180 §7.4, #3186): a passing
    // *-VERIFICATION.md is what makes phase 1 count as complete now.
    fs.writeFileSync(path.join(p1, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');

    const p2 = path.join(tmpDir, '.planning', 'phases', '02-authentication');
    fs.mkdirSync(p2, { recursive: true });
    fs.writeFileSync(path.join(p2, '02-01-PLAN.md'), '# Plan');

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_count, 3, 'should find 3 phases');
    assert.strictEqual(output.phases[0].disk_status, 'complete', 'phase 1 complete');
    assert.strictEqual(output.phases[1].disk_status, 'planned', 'phase 2 planned');
    assert.strictEqual(output.phases[2].disk_status, 'no_directory', 'phase 3 no directory');
    assert.strictEqual(output.completed_phases, 1, '1 phase complete');
    assert.strictEqual(output.total_plans, 2, '2 total plans');
    assert.strictEqual(output.total_summaries, 1, '1 total summary');
    assert.strictEqual(output.progress_percent, 50, '50% complete');
    assert.strictEqual(output.current_phase, '2', 'current phase is 2');
  });

  test('extracts goals and dependencies', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Setup
**Goal:** Initialize project
**Depends on:** Nothing

### Phase 2: Build
**Goal:** Build features
**Depends on:** Phase 1
`
    );

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases[0].goal, 'Initialize project');
    assert.strictEqual(output.phases[0].depends_on, 'Nothing');
    assert.strictEqual(output.phases[1].goal, 'Build features');
    assert.strictEqual(output.phases[1].depends_on, 'Phase 1');
  });

  test('extracts goals and depends_on with colon outside bold (**Goal**: format)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap v1.24

### Phase 5: Skill Scaffolding
**Goal**: The autonomous skill files exist following project conventions
**Depends on**: Phase 4 (v1.23 complete)

### Phase 6: Smart Discuss
**Goal**: Grey area resolution works with proposals
**Depends on**: Phase 5
`
    );

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases[0].goal, 'The autonomous skill files exist following project conventions', 'goal extracted with colon outside bold');
    assert.strictEqual(output.phases[0].depends_on, 'Phase 4 (v1.23 complete)', 'depends_on extracted with colon outside bold');
    assert.strictEqual(output.phases[1].goal, 'Grey area resolution works with proposals', 'second phase goal extracted');
    assert.strictEqual(output.phases[1].depends_on, 'Phase 5', 'second phase depends_on extracted');
  });

  test('handles mixed colon-inside and colon-outside bold formats in analyze', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Alpha
**Goal:** Colon inside bold
**Depends on:** Nothing

### Phase 2: Beta
**Goal**: Colon outside bold
**Depends on**: Phase 1
`
    );

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases[0].goal, 'Colon inside bold', 'colon-inside goal works');
    assert.strictEqual(output.phases[0].depends_on, 'Nothing', 'colon-inside depends_on works');
    assert.strictEqual(output.phases[1].goal, 'Colon outside bold', 'colon-outside goal works');
    assert.strictEqual(output.phases[1].depends_on, 'Phase 1', 'colon-outside depends_on works');
  });

  // #4478: collectAnalyzePhases's phase-heading regex had no line anchor —
  // #{2,4} could match a `### Phase N:`-shaped mention ANYWHERE the global
  // regex scan reached: mid-sentence prose, inside a blockquote, inside an
  // inline code span (backtick-quoted on the same line, not a fenced code
  // block tokenizeHeadings would exclude). Any such line minted a phantom
  // phase entry. Rows mirror the issue's own reproduction table exactly.
  const PHANTOM_PHASE_LOOKALIKE_ROWS = [
    ['blockquote + inline code span', '> A note mentioning `### Phase 2:` in a blockquote.'],
    ['blockquote, no code span', '> A note mentioning ### Phase 2: in a blockquote.'],
    ['plain prose + inline code span', 'A note mentioning `### Phase 2:` in plain prose.'],
    ['plain prose, no code span', 'A note mentioning ### Phase 2: in plain prose.'],
    ['list item + inline code span', '- list item mentioning `### Phase 2:` here.'],
  ];

  for (const [label, lookalikeLine] of PHANTOM_PHASE_LOOKALIKE_ROWS) {
    test(`#4478: does not mint a phantom phase — ${label}`, () => {
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'ROADMAP.md'),
        `# Roadmap

## Milestone v1.0 — Example

${lookalikeLine}

### Phase 1: Real First Phase

**Goal**: Real.
`
      );
      const result = runGsdTools('roadmap analyze', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      const output = JSON.parse(result.output);
      assert.strictEqual(output.phase_count, 1, `expected only the real phase, got: ${JSON.stringify(output.phases)}`);
      assert.deepStrictEqual(output.phases.map((p) => p.name), ['Real First Phase']);
    });
  }

  test('#4478: a phantom does not shadow or collide with a real heading sharing its number', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

## Milestone v1.0 — Example

### Phase 1: Real First Phase

**Goal**: Real.

A note mentioning ### Phase 2: in plain prose.

### Phase 2: Real Second Phase

**Goal**: Also real.
`
    );
    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_count, 2, `expected exactly the two real phases, got: ${JSON.stringify(output.phases)}`);
    assert.deepStrictEqual(
      output.phases.map((p) => p.name).sort(),
      ['Real First Phase', 'Real Second Phase'].sort(),
    );
  });

  test('#4478: a legitimately-indented (1-3 space) real heading is still counted', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

## Milestone v1.0 — Example

  ### Phase 1: Indented but real

**Goal**: Real.
`
    );
    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_count, 1, `expected the indented heading to still count, got: ${JSON.stringify(output.phases)}`);
    assert.deepStrictEqual(output.phases.map((p) => p.name), ['Indented but real']);
  });

  // Follow-up (found by this fix's own independent code review): the "next
  // heading" section-boundary lookup a few lines below phasePattern lacked
  // the SAME {0,3} leading-space tolerance, so an indented NEXT phase heading
  // was invisible to it, letting the prior phase's field extraction bleed
  // across the section boundary. Uses **Depends on:** specifically because
  // it is a field only the SECOND phase has — Goal alone can't demonstrate
  // the bleed since both phases have one and the first (non-global) match
  // still finds phase 1's own occurrence first either way.
  test('#4478: an indented NEXT phase heading still bounds the prior phase\'s field extraction', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

## Milestone v1.0 — Example

### Phase 1: Real First Phase

**Goal**: First goal.

  ### Phase 2: Indented Next Phase

**Goal**: Second goal.
**Depends on:** Phase 1
`
    );
    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    const byNumber = Object.fromEntries(output.phases.map((p) => [p.number, p]));
    assert.strictEqual(
      byNumber['1'].depends_on,
      null,
      `phase 1 has no Depends on field of its own — it must not inherit phase 2's, got: ${JSON.stringify(byNumber['1'])}`,
    );
    assert.strictEqual(byNumber['2'].depends_on, 'Phase 1');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// roadmap analyze disk status variants
// ─────────────────────────────────────────────────────────────────────────────

describe('roadmap analyze disk status variants', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('returns researched status for phase dir with only RESEARCH.md', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Exploration
**Goal:** Research the domain
`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-exploration');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-RESEARCH.md'), '# Research notes');

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases[0].disk_status, 'researched', 'disk_status should be researched');
    assert.strictEqual(output.phases[0].has_research, true, 'has_research should be true');
  });

  test('#3511-class: roadmap analyze has_research/has_context ignore another phase\'s misplaced artifact', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Setup
**Goal:** Build the foundation

### Phase 2: API
**Goal:** Build the API
`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.mkdirSync(p1, { recursive: true });
    // Phase 02's directory holds ONLY a stray artifact whose filename token
    // ("01-") belongs to phase 01, not to this directory's own phase (02).
    const p2 = path.join(tmpDir, '.planning', 'phases', '02-api');
    fs.mkdirSync(p2, { recursive: true });
    fs.writeFileSync(path.join(p2, '01-RESEARCH.md'), '# Research for phase 01');
    fs.writeFileSync(path.join(p2, '01-CONTEXT.md'), '# Context for phase 01');

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const phase2 = output.phases.find((p) => p.number === '2');
    assert.strictEqual(phase2.has_research, false,
      'phase 2 must not report has_research from a file that belongs to phase 1');
    assert.strictEqual(phase2.has_context, false,
      'phase 2 must not report has_context from a file that belongs to phase 1');
  });

  test('returns discussed status for phase dir with only CONTEXT.md', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Discussion
**Goal:** Gather context
`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-discussion');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-CONTEXT.md'), '# Context notes');

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases[0].disk_status, 'discussed', 'disk_status should be discussed');
    assert.strictEqual(output.phases[0].has_context, true, 'has_context should be true');
  });

  test('returns empty status for phase dir with no recognized files', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Empty
**Goal:** Nothing yet
`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-empty');
    fs.mkdirSync(p1, { recursive: true });

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases[0].disk_status, 'empty', 'disk_status should be empty');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase Status Module consumers (#5060)
// ─────────────────────────────────────────────────────────────────────────────

describe('roadmap analyze — Phase Status Module consumers (#5060)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('a heading-declared phase with summaries=plans and no verification is disk_status executed, and is current_phase', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foo
**Goal:** Do the thing
`
    );
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-foo');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary');

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases[0].disk_status, 'executed', 'an unverified summaries=plans phase must read executed, not partial');
    assert.strictEqual(output.current_phase, '1', 'current_phase must recognize the executed rung');
  });

  test('a phase declared only via a Phase/Name table row is disk_status complete when verified', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '| Phase | Name |',
        '|-------|------|',
        '| 5 | Real |',
        '',
      ].join('\n')
    );
    const p5 = path.join(tmpDir, '.planning', 'phases', '05-real');
    fs.mkdirSync(p5, { recursive: true });
    fs.writeFileSync(path.join(p5, '05-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p5, '05-01-SUMMARY.md'), '# Summary');
    fs.writeFileSync(path.join(p5, 'VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification');

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const phase5 = output.phases.find((p) => p.number === '5' || p.number === '05');
    assert.ok(phase5, 'the table-declared phase must appear in output.phases');
    assert.strictEqual(phase5.disk_status, 'complete', 'a verified table-only phase must read complete, not "ok"');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// roadmap analyze milestone extraction
// ─────────────────────────────────────────────────────────────────────────────

describe('roadmap analyze milestone extraction', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('extracts milestone headings and version numbers', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

## v1.0 Test Infrastructure

### Phase 1: Foundation
**Goal:** Set up base

## v1.1 Coverage Hardening

### Phase 2: Coverage
**Goal:** Add coverage
`
    );

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.ok(Array.isArray(output.milestones), 'milestones should be an array');
    assert.strictEqual(output.milestones.length, 2, 'should find 2 milestones');
    assert.strictEqual(output.milestones[0].version, 'v1.0', 'first milestone version');
    assert.ok(output.milestones[0].heading.includes('v1.0'), 'first milestone heading contains v1.0');
    assert.strictEqual(output.milestones[1].version, 'v1.1', 'second milestone version');
    assert.ok(output.milestones[1].heading.includes('v1.1'), 'second milestone heading contains v1.1');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// roadmap analyze missing phase details
// ─────────────────────────────────────────────────────────────────────────────

describe('roadmap analyze missing phase details', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('detects checklist-only phases missing detail sections', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 1: Foundation** - Set up project
- [ ] **Phase 2: API** - Build REST API

### Phase 2: API
**Goal:** Build REST API
`
    );

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.ok(Array.isArray(output.missing_phase_details), 'missing_phase_details should be an array');
    assert.ok(output.missing_phase_details.includes('1'), 'phase 1 should be in missing details');
    assert.ok(!output.missing_phase_details.includes('2'), 'phase 2 should not be in missing details');
  });

  test('returns null when all checklist phases have detail sections', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 1: Foundation** - Set up project
- [ ] **Phase 2: API** - Build REST API

### Phase 1: Foundation
**Goal:** Set up project

### Phase 2: API
**Goal:** Build REST API
`
    );

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.missing_phase_details, null, 'missing_phase_details should be null');
  });

  test('does not report phantom missing details for milestone-prefixed (M-NN) phase IDs', () => {
    // The checklist scanner truncated dash-separated IDs at the dash (1-01 -> 1)
    // while the detail-heading scanner kept the full ID, so every milestone-prefixed
    // ROADMAP spuriously reported the truncated major as a missing detail section.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 1-01: Foundation** - Set up project
- [ ] **Phase 1-02: API** - Build REST API
- [ ] **Phase 2-01: Ship** - Release

### Phase 1-01: Foundation
**Goal:** Set up project

### Phase 1-02: API
**Goal:** Build REST API

### Phase 2-01: Ship
**Goal:** Release
`
    );

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.missing_phase_details,
      null,
      'milestone-prefixed phases with matching detail sections should report no missing details'
    );
  });

  // #4899: checklist-only ROADMAP.md (the exact shape `templates/roadmap.md`
  // itself emits before any `### Phase N:` heading or progress-table row
  // exists) used to report `phases: []` / `phase_count: 0` even though
  // `missing_phase_details` — built from the SAME checklist scan — proved
  // real phases exist. `collectAnalyzePhases` finds nothing (no headings, no
  // table), so the checklist-derived fallback must populate `phases` instead
  // of discarding that evidence.
  test('#4899: checklist-only ROADMAP with no detail headings/table populates phases, not phases: []', () => {
    // Exact repro shape from #4899: checklist entries under a milestone
    // heading, no `### Phase N:` detail sections and no progress table.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

## Milestones

- v1.0 Example Milestone

## Phases

### v1.0 Example Milestone (Phases 1-3) — ACTIVE

- [ ] **Phase 1: First Phase** - Set things up
- [x] **Phase 2: Second Phase** - Ship it
- [ ] **Phase 3: Third Phase** - Wrap up
`
    );

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phase_count, 3, `expected 3 synthesized phases, got ${output.phase_count}`);
    assert.deepStrictEqual(
      output.phases.map((p) => p.number),
      ['1', '2', '3'],
      'phases should carry one synthesized entry per checklist token, in document order'
    );
    const second = output.phases.find((p) => p.number === '2');
    assert.strictEqual(second.roadmap_complete, true, 'checked checklist entry should synthesize roadmap_complete: true');
    const first = output.phases.find((p) => p.number === '1');
    assert.strictEqual(first.roadmap_complete, false, 'unchecked checklist entry should synthesize roadmap_complete: false');

    // Decision (ADR-4910 §5 / Phase 4 of #4906): missing_phase_details still
    // means "this checklist token has no ### Phase N: heading or
    // progress-table row" — a fact that stays true for every synthesized
    // phase, since synthesis fills phases[] from the checklist itself rather
    // than manufacturing a detail section. It must NOT be cleared just
    // because phases[] is no longer empty.
    assert.deepStrictEqual(
      output.missing_phase_details,
      ['1', '2', '3'],
      'missing_phase_details should still flag every checklist token as lacking a detail section'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// roadmap get-phase success criteria
// ─────────────────────────────────────────────────────────────────────────────

describe('roadmap get-phase success criteria', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('extracts success_criteria array from phase section', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Test
**Goal:** Test goal
**Success Criteria** (what must be TRUE):
  1. First criterion
  2. Second criterion
  3. Third criterion

### Phase 2: Other
**Goal:** Other goal
`
    );

    const result = runGsdTools('roadmap get-phase 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'phase should be found');
    assert.ok(Array.isArray(output.success_criteria), 'success_criteria should be an array');
    assert.strictEqual(output.success_criteria.length, 3, 'should have 3 criteria');
    assert.ok(output.success_criteria[0].includes('First criterion'), 'first criterion matches');
    assert.ok(output.success_criteria[1].includes('Second criterion'), 'second criterion matches');
    assert.ok(output.success_criteria[2].includes('Third criterion'), 'third criterion matches');
  });

  test('#2522: wrapped success-criteria lines fold into their criterion (not dropped/truncated)', () => {
    // A criterion that wraps onto an indented continuation line must fold INTO its
    // criterion (retaining its trailing [REQ-ID]), and every criterion below the wrap
    // must still be parsed. The old regex broke the run at the wrap, truncating
    // criterion 2 mid-sentence (losing [A-02]) and silently dropping criterion 3.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '### Phase 9: T',
        '**Goal**: g',
        '**Success Criteria** (what must be TRUE):',
        '  1. alpha. [A-01]',
        '  2. beta which is long and',
        '     wraps onto a second line. [A-02]',
        '  3. gamma. [A-03]',
        '**Plans**: TBD',
        '',
      ].join('\n')
    );

    const result = runGsdTools('roadmap get-phase 9', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'phase should be found');
    assert.strictEqual(output.success_criteria.length, 3, 'all 3 criteria must parse — wrapped continuations must not drop/truncate (#2522)');
    assert.ok(output.success_criteria[1].includes('wraps onto a second line'), 'the wrapped continuation must fold into criterion 2');
    assert.ok(output.success_criteria[1].includes('[A-02]'), 'the wrapped criterion must retain its trailing [REQ-ID] tag (#2522)');
    assert.ok(output.success_criteria[2].includes('[A-03]'), 'criterion 3 (below the wrap) must not be dropped (#2522)');
    // Boundary: the parse must not bleed past the Success Criteria block.
    assert.ok(!output.success_criteria.some(c => c.includes('TBD')), 'parse must not consume the **Plans** line');
  });

  test('#2522: blank-line-separated success criteria still parse (the continuation fix must not regress blank lines)', () => {
    // Guard against the naive-form trap the issue flags: narrowing the leading
    // whitespace to [ \t]* and splitting on \n would trade wrapped-line truncation
    // for blank-line truncation. Blank lines between criteria must keep working.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '### Phase 1: T',
        '**Goal**: g',
        '**Success Criteria** (what must be TRUE):',
        '  1. alpha. [A-01]',
        '',
        '  2. beta. [A-02]',
        '',
        '  3. gamma. [A-03]',
        '**Plans**: TBD',
        '',
      ].join('\n')
    );

    const result = runGsdTools('roadmap get-phase 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.success_criteria.length, 3, 'blank-line-separated criteria must all parse (#2522 guard)');
    assert.ok(output.success_criteria[0].includes('[A-01]'));
    assert.ok(output.success_criteria[1].includes('[A-02]'));
    assert.ok(output.success_criteria[2].includes('[A-03]'));
  });

  test('returns empty array when no success criteria present', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Simple
**Goal:** No criteria here
`
    );

    const result = runGsdTools('roadmap get-phase 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.found, true, 'phase should be found');
    assert.ok(Array.isArray(output.success_criteria), 'success_criteria should be an array');
    assert.strictEqual(output.success_criteria.length, 0, 'should have empty criteria');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// roadmap update-plan-progress command
// ─────────────────────────────────────────────────────────────────────────────

describe('roadmap update-plan-progress command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('missing phase number returns error', () => {
    const result = runGsdTools('roadmap update-plan-progress', tmpDir);
    assert.strictEqual(result.success, false, 'should fail without phase number');
    assert.ok(result.error.includes('phase number required'), 'error should mention phase number required');
  });

  test('nonexistent phase returns error', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Test
**Goal:** Test goal
`
    );

    const result = runGsdTools('roadmap update-plan-progress 99', tmpDir);
    assert.strictEqual(result.success, false, 'should fail for nonexistent phase');
    assert.ok(result.error.includes('not found'), 'error should mention not found');
  });

  test('no plans found returns updated false', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Test
**Goal:** Test goal
`
    );

    // Create phase dir with only a context file (no plans)
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-CONTEXT.md'), '# Context');

    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, false, 'should not update');
    assert.ok(output.reason.includes('No plans'), 'reason should mention no plans');
    assert.strictEqual(output.plan_count, 0, 'plan_count should be 0');
  });

  test('updates progress for partial completion', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Test
**Goal:** Test goal
**Plans:** TBD

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. Test | v1.0 | 0/2 | Planned | - |
`
    );

    // Create phase dir with 2 plans, 1 summary
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(p1, '01-02-PLAN.md'), '# Plan 2');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary 1');

    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, true, 'should update');
    assert.strictEqual(output.plan_count, 2, 'plan_count should be 2');
    assert.strictEqual(output.summary_count, 1, 'summary_count should be 1');
    assert.strictEqual(output.status, 'In Progress', 'status should be In Progress');
    assert.strictEqual(output.complete, false, 'should not be complete');

    // Verify file was actually modified
    const roadmapContent = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmapContent.includes('1/2'), 'roadmap should contain updated plan count');
  });

  test('#4725: leaves surrounding prose byte-identical (bold paragraph above a tight list)', () => {
    const fixture = [
      '# Roadmap',
      '',
      '### Phase 654: Stream Consumer',
      '',
      '**Goal:** bind the evidence HMAC key in production',
      '',
      '**Scope narrowed 2026-09-14, round `663-DISPOSITION` Q7 (3/3)** (`.planning/decisions/663-disposition.md`):',
      '- The "for retry" javadoc correction moved to Phase 663',
      '- Per Q6 (3/3), crash and failed-XACK residue stay this phase\'s population',
      '',
      '**Plans:** 2 plans',
      '',
      'Plans:',
      '',
      '- [ ] 654-01-PLAN.md — (wave 1) the evidence HMAC key binds in production',
      '- [ ] 654-02-PLAN.md — (wave 2) consumer hardening',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), fixture);

    const phaseDir = path.join(tmpDir, '.planning', 'phases', '654-stream');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '654-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(phaseDir, '654-02-PLAN.md'), '# Plan 2');
    fs.writeFileSync(path.join(phaseDir, '654-01-SUMMARY.md'), '# Summary 1');

    const result = runGsdTools('roadmap update-plan-progress 654', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, true, 'should update');

    // Whole-file assertion per the issue's Expected: ONLY the **Plans:**
    // count line and the matching checkbox row change; every other byte —
    // the bold paragraph and its tight list included — is untouched.
    const expected = fixture
      .replace('**Plans:** 2 plans', '**Plans:** 1/2 plans executed')
      .replace('- [ ] 654-01-PLAN.md', '- [x] 654-01-PLAN.md');
    const written = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.strictEqual(
      written,
      expected,
      `the file must differ from the input by exactly the two intended edits; written:\n${written}`
    );
  });

  test('counts plans and summaries from plans/ subdirectory layout (#3053)', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Test
**Goal:** Test goal
`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-test', 'plans');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, 'PLAN-01.md'), '# Plan 1');
    fs.writeFileSync(path.join(p1, 'PLAN-02.md'), '# Plan 2');
    fs.writeFileSync(path.join(p1, 'SUMMARY-01.md'), '# Summary 1');

    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.phases[0].plan_count, 2);
    assert.strictEqual(output.phases[0].summary_count, 1);
    assert.strictEqual(output.phases[0].disk_status, 'partial');
  });

  test('#1988 — stray non-plan *-SUMMARY.md files do not inflate summary_count or flip phase to Complete', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 30: Big** - description

### Phase 30: Big
**Goal:** big goal
**Plans:** TBD

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 30. Big | v3.0 | 0/4 | Planned | - |
`
    );

    // 4 plans, only 1 has a real summary; plus 3 stray non-plan summaries
    // (the exact names from the #1988 report: FIX-CR02, FIX-WR02-04, GAPCLOSURE).
    const p = path.join(tmpDir, '.planning', 'phases', '30-big');
    fs.mkdirSync(p, { recursive: true });
    fs.writeFileSync(path.join(p, '30-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(p, '30-02-PLAN.md'), '# Plan 2');
    fs.writeFileSync(path.join(p, '30-03-PLAN.md'), '# Plan 3');
    fs.writeFileSync(path.join(p, '30-04-PLAN.md'), '# Plan 4');
    fs.writeFileSync(path.join(p, '30-01-SUMMARY.md'), '# Summary 1');
    // Strays — these must NOT count:
    fs.writeFileSync(path.join(p, '30-FIX-CR02-SUMMARY.md'), '# fix summary');
    fs.writeFileSync(path.join(p, '30-FIX-WR02-04-SUMMARY.md'), '# fix summary');
    fs.writeFileSync(path.join(p, '30-GAPCLOSURE-SUMMARY.md'), '# gap closure summary');

    const result = runGsdTools('roadmap update-plan-progress 30', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.plan_count, 4, 'plan_count is the 4 real plans');
    assert.strictEqual(output.summary_count, 1, 'stray summaries must not inflate the count');
    assert.strictEqual(output.status, 'In Progress', 'must not flip to Complete');
    assert.strictEqual(output.complete, false, 'must not be complete');

    // The ROADMAP row must NOT show 4/4 Complete.
    const roadmapContent = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmapContent.includes('1/4'), 'roadmap row must show the real 1/4 progress');
    assert.ok(!/4\/4\s*\|\s*Complete/.test(roadmapContent), 'must not stamp 4/4 Complete');
    assert.ok(!/\[x\] \*\*Phase 30/.test(roadmapContent), 'phase checkbox must not be checked');
  });

  test('#2022 — all summaries present but verification NOT passed → checkbox NOT checked', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 1: Test** - description

### Phase 1: Test
**Goal:** Test goal
**Plans:** TBD

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. Test | v1.0 | 0/1 | Planned | - |
`
    );

    // 1 plan + 1 summary (all summaries present) but NO VERIFICATION.md → the
    // verification gate (#2022) must prevent the checkbox from being checked.
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary 1');

    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.complete, false, 'must NOT be complete without verification');
    assert.strictEqual(output.status, 'In Progress', 'status should be In Progress (not Complete)');

    const roadmapContent = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmapContent.includes('[ ] **Phase 1'), 'phase checkbox must remain unchecked');
    assert.ok(!/\[x\] \*\*Phase 1/.test(roadmapContent), 'phase checkbox must NOT be checked without verification');
    assert.ok(roadmapContent.includes('1/1'), 'plan count should still be updated');
  });

  test('#2022 — verification status NOT passed → checkbox NOT checked', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 1: Test**

### Phase 1: Test
**Goal:** Test goal

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. Test | v1.0 | 0/1 | Planned | - |
`
    );

    const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary 1');
    // Verification exists but status is gaps_found (not passed)
    fs.writeFileSync(path.join(p1, '01-VERIFICATION.md'), '---\nstatus: gaps_found\n---\n# Verification\n');

    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.complete, false, 'must NOT be complete (verification gaps_found)');
    assert.strictEqual(output.status, 'In Progress');
    const roadmapContent = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(!roadmapContent.includes('[x]'), 'checkbox must NOT be checked (verification not passed)');
  });

  test('updates progress and checks checkbox on completion', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 1: Test** - description

### Phase 1: Test
**Goal:** Test goal
**Plans:** TBD

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. Test | v1.0 | 0/1 | Planned | - |
`
    );

    // Create phase dir with 1 plan, 1 summary (complete) + verification passed (#2022 gate)
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary 1');
    fs.writeFileSync(path.join(p1, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');

    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, true, 'should update');
    assert.strictEqual(output.complete, true, 'should be complete');
    assert.strictEqual(output.status, 'Complete', 'status should be Complete');

    // Verify file was actually modified
    const roadmapContent = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmapContent.includes('[x]'), 'checkbox should be checked');
    assert.ok(roadmapContent.includes('completed'), 'should contain completion date text');
    assert.ok(roadmapContent.includes('1/1'), 'roadmap should contain updated plan count');
  });

  test('updates unpadded ROADMAP phase entries when called with padded phase argument', () => {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

- [ ] **Phase 3: Build** - description

### Phase 3: Build
**Goal:** Test goal
**Plans:** 0 plans
- [ ] 03-01-PLAN.md

## Progress

| Phase | Plans Complete | Status | Completed |
|-------|----------------|--------|-----------|
| 3. Build | 0/1 | Planned |  |
`
    );

    const p3 = path.join(tmpDir, '.planning', 'phases', '03-build');
    fs.mkdirSync(p3, { recursive: true });
    fs.writeFileSync(path.join(p3, '03-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(p3, '03-01-SUMMARY.md'), '# Summary 1');
    fs.writeFileSync(path.join(p3, '03-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');

    const result = runGsdTools('roadmap update-plan-progress 03', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmapContent = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.match(roadmapContent, /- \[x\] \*\*Phase 3: Build\*\* - description \(completed \d{4}-\d{2}-\d{2}\)/);
    assert.ok(roadmapContent.includes('**Plans:** 1/1 plans complete'), 'phase detail plan count should be updated');
    assert.match(roadmapContent, /\| 3\. Build \| 1\/1 \| Complete\s+\| \d{4}-\d{2}-\d{2} \|/);
    assert.ok(roadmapContent.includes('- [x] 03-01-PLAN.md'), 'completed plan checkbox should still be marked');
  });

  test('missing ROADMAP.md returns updated false', () => {
    // Create phase dir with plans and summaries but NO ROADMAP.md
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary 1');

    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, false, 'should not update');
    assert.ok(output.reason.includes('ROADMAP.md not found'), 'reason should mention missing ROADMAP.md');
  });

  test('marks completed plan checkboxes', () => {
    const roadmapContent = `# Roadmap

- [ ] Phase 50: Build
  - [ ] 50-01-PLAN.md
  - [ ] 50-02-PLAN.md

### Phase 50: Build
**Goal:** Build stuff
**Plans:** 2 plans

## Progress

| Phase | Plans Complete | Status | Completed |
|-------|---------------|--------|-----------|
| 50. Build | 0/2 | Planned |  |
`;
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmapContent);

    const p50 = path.join(tmpDir, '.planning', 'phases', '50-build');
    fs.mkdirSync(p50, { recursive: true });
    fs.writeFileSync(path.join(p50, '50-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(p50, '50-02-PLAN.md'), '# Plan 2');
    // Only plan 1 has a summary (completed)
    fs.writeFileSync(path.join(p50, '50-01-SUMMARY.md'), '# Summary 1');

    const result = runGsdTools('roadmap update-plan-progress 50', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('[x] 50-01-PLAN.md') || roadmap.includes('[x] 50-01'),
      'completed plan checkbox should be marked');
    assert.ok(roadmap.includes('[ ] 50-02-PLAN.md') || roadmap.includes('[ ] 50-02'),
      'incomplete plan checkbox should remain unchecked');
  });

  test('preserves Milestone column in 5-column progress table', () => {
    const roadmapContent = `# Roadmap

### Phase 50: Build
**Goal:** Build stuff
**Plans:** 1 plans

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 50. Build | v2.0 | 0/1 | Planned |  |
`;
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmapContent);

    const p50 = path.join(tmpDir, '.planning', 'phases', '50-build');
    fs.mkdirSync(p50, { recursive: true });
    fs.writeFileSync(path.join(p50, '50-01-PLAN.md'), '# Plan');
    fs.writeFileSync(path.join(p50, '50-01-SUMMARY.md'), '# Summary');
    fs.writeFileSync(path.join(p50, '50-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');

    const result = runGsdTools('roadmap update-plan-progress 50', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    // eslint-disable-next-line local/no-unbounded-quantifier -- parses ROADMAP.md the test itself wrote via a fixed fixture string, bounded, not adversarial input
    const rowMatch = roadmap.match(/^\|[^\r\n]*50\. Build[^\r\n]*$/m);
    assert.ok(rowMatch, 'table row should exist');
    const cells = rowMatch[0].split('|').slice(1, -1).map(c => c.trim());
    assert.strictEqual(cells.length, 5, 'should have 5 columns');
    assert.strictEqual(cells[1], 'v2.0', 'Milestone column should be preserved');
    assert.ok(cells[3].includes('Complete'), 'Status column should show Complete');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3057 B3: cmdRoadmapUpdatePlanProgress surfaces an indeterminate staleness check
//
// readVerificationStatus's internal staleness check can fail (fs /
// scanPhasePlans / clock error). Pre-#3057 B3 wiring, that failure was
// dropped here — `verificationPassed` used only `.status`, never
// `.staleCheckIndeterminate` — so this command's JSON output could never
// distinguish "checked; nothing is stale" from "could not check". These
// tests require roadmap.cjs directly (in-process) so an `fs.statSync` fault
// can be injected via the same deterministic path-scoped seam #3057 B4 uses
// for git-base-branch.cts (see tests/git-base-branch.test.cjs).
// ─────────────────────────────────────────────────────────────────────────────

describe('#3057 B3: roadmap update-plan-progress — verification staleness-check indeterminate is surfaced', () => {
  const roadmapMod = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'roadmap.cjs'));
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-3057-b3-roadmap-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /**
   * In-process capture of cmdRoadmapUpdatePlanProgress's stdout JSON, stderr
   * discarded.
   *
   * io.cts's `output()` writes via `writeAllSync` → `fs.writeSync(1, ...)`
   * directly (bug #1008's non-blocking-pipe fix), NOT `process.stdout.write`
   * — so mocking `process.stdout.write` here silently captured nothing and
   * every assertion below saw `JSON.parse('')` ("Unexpected end of JSON
   * input") regardless of what the command actually produced. The fix is the
   * fd-level seam tests/io.test.cjs already established for exactly this
   * function (bug #1008's `t.mock.method(fs, 'writeSync', ...)` pattern):
   * intercept fd 1, discard fd 2, and pass every OTHER fd through to the
   * real writeSync — this command takes the planning lock, which writes its
   * own JSON via a separate fd that must not be swallowed as if it were
   * stdout (confirmed: without the pass-through, its lock-acquire JSON
   * corrupts the captured payload into two concatenated JSON objects).
   */
  function captureUpdatePlanProgress(t, cwd, phaseNum) {
    const captured = captureFdSync(1, () => roadmapMod.cmdRoadmapUpdatePlanProgress(stubProjectContext(cwd), phaseNum, false));
    assert.ok(captured.length > 0, 'cmdRoadmapUpdatePlanProgress produced no stdout output');
    return captured;
  }

  function seedVerifiedPhase() {
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Test
**Goal:** Test goal
**Plans:** TBD

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. Test | v1.0 | 0/1 | Planned | - |
`
    );
    const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
    fs.mkdirSync(p1, { recursive: true });
    fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan 1');
    fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary 1');
    fs.writeFileSync(path.join(p1, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n\n# Verification\n');

    const summaryPath = path.join(p1, '01-01-SUMMARY.md');
    const verificationPath = path.join(p1, '01-VERIFICATION.md');
    // Deterministic mtime ordering — never rely on write-order clock ties.
    const older = new Date('2026-01-01T00:00:00.000Z');
    const newer = new Date('2026-01-01T00:01:00.000Z');
    fs.utimesSync(summaryPath, older, older);
    fs.utimesSync(verificationPath, newer, newer);
    return { summaryPath, verificationPath };
  }

  test('an fs failure inside the staleness check sets verification_stale_check_indeterminate:true; routing unchanged', (t) => {
    const { summaryPath, verificationPath } = seedVerifiedPhase();
    const origStatSync = fs.statSync;

    t.mock.method(fs, 'statSync', function injectedStaleCheckFault(target, ...args) {
      const targetPath = String(target);
      if (targetPath === verificationPath || targetPath === summaryPath) {
        throw new Error('injected stat failure (#3057 B3)');
      }
      return origStatSync.call(fs, target, ...args);
    });

    const output = JSON.parse(captureUpdatePlanProgress(t, tmpDir, '1'));

    // Pre-existing no-throw fail-open routing is UNCHANGED: the phase still
    // resolves complete, exactly as it would without the injected fault.
    assert.strictEqual(output.complete, true, 'routing unchanged — phase still marked complete');
    assert.strictEqual(output.verification_stale_check_indeterminate, true);
  });

  test('a completed staleness check that finds nothing stale reports verification_stale_check_indeterminate:false', (t) => {
    seedVerifiedPhase();

    const output = JSON.parse(captureUpdatePlanProgress(t, tmpDir, '1'));

    assert.strictEqual(output.complete, true);
    assert.strictEqual(output.verification_stale_check_indeterminate, false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// regressions: #4247 — checklist-form ROADMAP.md must not produce a false
// `updated:true` (untouched phase row) nor blank-line corruption elsewhere
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The checklist house style the bundled roadmapper emits for the summary
 * checklist (`agents/gsd-roadmapper.md` §"Summary Checklist"): long
 * `- [ ] **Phase N: Title** - description` entries with column-0 continuation
 * sentences (the shape issue #4247 was filed against), plus a Progress table.
 *
 * `tableCell` controls the Progress table's Phase cell for the target phase.
 */
function buildChecklistRoadmap4247(tableCell) {
  return [
    '# Roadmap: Mango Tree',
    '',
    '## Phases',
    '',
    '- [ ] **Phase 65: Orchard Layout** - goal: design the canopy grid. Progress: 4/4 plans executed, verified 2026-08-30;',
    'grid survey closed the two-centimeter tolerance, terracing passed inspection, and the irrigation',
    'channels were flushed before the storm; soil probes re-zeroed afterwards.',
    '- [ ] **Phase 68: Scheduler** - goal: ship the picking scheduler. Progress: 1/5 plans executed;',
    '68-01 calendar model in review; 68-02 crew assignment summarized; 68-03 weather windows',
    'not started; 68-04 crate logistics blocked on warehouse slot; 68-05 billing hook pending.',
    '- [ ] **Phase 69: Packhouse** - goal: automate the line. Progress: 0/2 executed.',
    '',
    '## Execution Waves',
    '',
    '- Wave 1: Phases 65-66 — complete.',
    '- Wave 2: Phase 68 — in flight.',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 65 | 4/4 | Complete | 2026-08-30 |',
    `| ${tableCell} | 0/5 | Planned | - |`,
    '',
  ].join('\n');
}

/** Phase 68 on disk: 5 plans, 1 summary → In Progress, 1/5. */
function seedPhase68WithPlans(tmpDir, { roadmap } = {}) {
  fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
  const p68 = path.join(tmpDir, '.planning', 'phases', '68-scheduler');
  fs.mkdirSync(p68, { recursive: true });
  for (const n of ['01', '02', '03', '04', '05']) {
    fs.writeFileSync(path.join(p68, `68-${n}-PLAN.md`), `# Plan ${n}\n`);
  }
  fs.writeFileSync(path.join(p68, '68-02-SUMMARY.md'), '# Summary\n');
  return p68;
}

describe('#4247: roadmap update-plan-progress — checklist-form ROADMAP refuses instead of false-green', () => {
  let tmpDir;
  let roadmapPath;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-4247-roadmap-');
    roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // Row 1 — the issue's exact repro shape. FAILING FIRST.
  test('checklist form with non-matching table row and a stray plan row refuses with missing_phase_details and writes nothing', () => {
    const roadmap = buildChecklistRoadmap4247('Phase 68').replace(
      '- [ ] **Phase 69: Packhouse**',
      '  - [ ] 68-01: calendar model\n  - [ ] 68-02: crew assignment\n- [ ] **Phase 69: Packhouse**',
    );
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, false, 'a phase with no writable roadmap representation must not claim updated');
    assert.strictEqual(output.reason, 'missing_phase_details', 'refusal carries the typed parse diagnostic');
    assert.strictEqual(output.plan_count, 5, 'computed counts are still reported');
    assert.strictEqual(output.summary_count, 1);

    // The issue's round-trip requirement: the file must be byte-identical —
    // no plan-checkbox marks, no blank lines splitting other phases' sentences.
    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.strictEqual(written, roadmap, 'ROADMAP.md must be byte-identical on refusal');
  });

  // Row 2 — no table at all.
  test('checklist form with no Progress table refuses with missing_phase_details and writes nothing', () => {
    const roadmap = [
      '# Roadmap: T',
      '',
      '## Phases',
      '',
      '- [ ] **Phase 68: Scheduler** - goal: ship the picking scheduler.',
      '',
    ].join('\n');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, false);
    assert.strictEqual(output.reason, 'missing_phase_details');
    assert.strictEqual(
      fs.readFileSync(roadmapPath, 'utf-8'),
      roadmap,
      'ROADMAP.md must be byte-identical on refusal',
    );
  });

  // Row 3 — isolates the non-matching cell (word-prefixed) from the plan-row trigger.
  test('checklist form whose table row does not match the phase-cell grammar refuses without writing', () => {
    const roadmap = buildChecklistRoadmap4247('Phase 68');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, false);
    assert.strictEqual(output.reason, 'missing_phase_details');
    assert.strictEqual(
      fs.readFileSync(roadmapPath, 'utf-8'),
      roadmap,
      'ROADMAP.md must be byte-identical on refusal',
    );
  });

  // Row 4 — table-form MUST keep updating exactly as today (full-file byte assertion).
  test('table form with a bare-number cell still updates the row byte-exactly and touches nothing else', () => {
    // Normal-form fixture (template spacing, single-line entries): the write
    // seam's markdown normalization is a no-op here, so the byte-exact splice
    // is observable.
    const roadmap = [
      '# Roadmap: Mango Tree',
      '',
      '## Phases',
      '',
      '- [ ] **Phase 65: Orchard Layout** - goal: design the canopy grid. Progress: 4/4 plans executed, verified 2026-08-30.',
      '',
      '- [ ] **Phase 68: Scheduler** - goal: ship the picking scheduler. Progress: 1/5 plans executed.',
      '',
      '- [ ] **Phase 69: Packhouse** - goal: automate the line. Progress: 0/2 executed.',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 65 | 4/4 | Complete | 2026-08-30 |',
      '| 68 | 0/5 | Planned | - |',
      '',
    ].join('\n');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, true, 'a matching table row is a writable target');

    // Byte-exact expectation: only the Phase 68 row's count and status token
    // change (` 1/5 ` splice, ` In Progress ` padEnd(11); the `-` Completed
    // placeholder is kept, #4925), every other byte — including Phase 65/69
    // prose and the waves section — is untouched (no blank-line insertion
    // anywhere outside the row).
    const expected = roadmap.replace(
      '| 68 | 0/5 | Planned | - |',
      '| 68 | 1/5 | In Progress | - |',
    );
    assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), expected);
  });

  // Row 5 — 5-column milestone-grouped table, `68. [Scheduler]` cell form.
  test('milestone-grouped table form with template cell still updates by column name', () => {
    const roadmap = [
      '# Roadmap: T',
      '',
      '## Progress',
      '',
      '| Phase | Milestone | Plans Complete | Status | Completed |',
      '|-------|-----------|----------------|--------|-----------|',
      '| 67. [Waves] | v1.0 | 0/2 | Planned | - |',
      '| 68. [Scheduler] | v1.0 | 0/5 | Planned | - |',
      '| 69. [Packhouse] | v1.0 | 0/2 | Planned | - |',
      '',
    ].join('\n');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, true);

    const expected = roadmap.replace(
      '| 68. [Scheduler] | v1.0 | 0/5 | Planned | - |',
      '| 68. [Scheduler] | v1.0 | 1/5 | In Progress | - |',
    );
    assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), expected);
  });

  // Row 6/7 — heading-form targets keep every existing behavior.
  test('heading-form detail section still updates counts, inserts rows, and marks checkboxes', () => {
    const roadmap = [
      '# Roadmap: T',
      '',
      '## Phases',
      '',
      '- [ ] **Phase 68: Scheduler** - goal: ship scheduler.',
      '',
      '### Phase 68: Scheduler',
      '**Goal**: ship it',
      '**Plans**: 5 plans',
      '',
      'Plans:',
      '- [ ] 68-02: crew assignment',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| Phase 68 | 0/5 | Planned | - |',
      '',
    ].join('\n');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, true, 'a heading target is writable — no refusal');

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(written.includes('**Plans**: 1/5 plans executed'), 'count token rewritten');
    assert.ok(written.includes('- [x] 68-02: crew assignment'), 'summarized plan checkbox marked');
    assert.ok(written.includes('- [ ] 68-01-PLAN.md'), 'missing plan rows inserted');
  });

  // Row 9/10/11 — boundaries inside a table must not trip the refusal.
  test('first and last table rows still update; adjacent rows stay untouched', () => {
    for (const cell of ['68', 'Phase 68']) {
      const roadmap = [
        '# Roadmap: T',
        '',
        '## Progress',
        '',
        '| Phase | Plans Complete | Status | Completed |',
        '|-------|----------------|--------|-----------|',
        '| 67 | 0/2 | Planned | - |',
        `| ${cell === '68' ? '68' : 'Phase 68'} | 0/5 | Planned | - |`,
        '| 69 | 0/2 | Planned | - |',
        '',
      ].join('\n');
      seedPhase68WithPlans(tmpDir, { roadmap });

      const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      const output = JSON.parse(result.output);
      const written = fs.readFileSync(roadmapPath, 'utf-8');
      assert.ok(written.includes('| 67 | 0/2 | Planned | - |'), 'adjacent row untouched');
      assert.ok(written.includes('| 69 | 0/2 | Planned | - |'), 'adjacent row untouched');
      if (cell === '68') {
        assert.strictEqual(output.updated, true, 'bare cell 68 between siblings updates');
        assert.ok(written.includes('| 68 | 1/5 |'), 'middle row updated');
      } else {
        assert.strictEqual(output.updated, false, 'word-prefixed cell is not a writable target');
        assert.strictEqual(written, roadmap, 'nothing written on refusal');
      }
      cleanup(tmpDir);
      tmpDir = createTempProject('gsd-4247-roadmap-');
      roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    }
  });

  // Row 12 — phase exists only on disk; roadmap has no representation at all.
  test('phase absent from the roadmap entirely refuses with missing_phase_details', () => {
    const roadmap = [
      '# Roadmap: T',
      '',
      '## Phases',
      '',
      '- [ ] **Phase 65: Layout** - goal design.',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 65 | 4/4 | Complete | 2026-08-30 |',
      '',
    ].join('\n');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, false);
    assert.strictEqual(output.reason, 'missing_phase_details');
    assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), roadmap);
  });

  // Row 13 — the #3957 honest no-op decline must survive for target-found reruns.
  test('idempotent re-run on an up-to-date table row keeps the honest no-changes decline', () => {
    const roadmap = [
      '# Roadmap: T',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 68 | 1/5 | In Progress|  |',
      '',
    ].join('\n');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, false);
    assert.notStrictEqual(output.reason, 'missing_phase_details', 'target found — this is a genuine no-op');
    assert.ok(String(output.reason).includes('no changes were needed'), 'preserves the #3957 decline vocabulary');
    assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), roadmap);
  });

  // Row 8 — the completion arm: the checklist entry's own checkbox IS the
  // writable phase row for a complete phase.
  test('checklist form completing the phase still checks the phase bullet and marks its plan rows', () => {
    const roadmap = buildChecklistRoadmap4247('Phase 68').replace(
      '- [ ] **Phase 69: Packhouse**',
      '  - [ ] 68-01: calendar model\n  - [ ] 68-02: crew assignment\n- [ ] **Phase 69: Packhouse**',
    );
    const p68 = seedPhase68WithPlans(tmpDir, { roadmap });
    for (const n of ['01', '03', '04', '05']) {
      fs.writeFileSync(path.join(p68, `68-${n}-SUMMARY.md`), '# Summary\n');
    }
    fs.writeFileSync(path.join(p68, '68-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(output.complete, true);
    assert.strictEqual(output.updated, true, 'the phase bullet is a writable target when completing');

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.match(written, /- \[x\] \*\*Phase 68: Scheduler\*\* - goal: ship the picking scheduler\. Progress: 1\/5 plans executed; \(completed \d{4}-\d{2}-\d{2}\)/, 'phase bullet checked with completion date');
    // Other phases' checklist bullets are not checked or annotated.
    assert.match(written, /- \[ \] \*\*Phase 65: Orchard Layout\*\*/);
    assert.match(written, /- \[ \] \*\*Phase 69: Packhouse\*\*/);
    assert.ok(written.includes('- [x] 68-02: crew assignment'), 'summarized plan row marked');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #4925: update-plan-progress owns the Status cell's leading status TOKEN and
// the Completed cell's date — never the operator prose around them. It used to
// overwrite the whole Status cell with a bare token (` In Progress`, no
// trailing space) and clear the Completed cell to `  ` on every run, silently
// discarding a maintained record at exit 0.
// ─────────────────────────────────────────────────────────────────────────────

describe('#4925: roadmap update-plan-progress — Status-cell prose and the Completed cell survive the row write', () => {
  let tmpDir;
  let roadmapPath;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-4925-roadmap-');
    roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  /** Normal-form 5-column Progress table (the issue's shape) with a caller-supplied Phase 68 row. */
  function progressRoadmap(row68) {
    return [
      '# Roadmap: T',
      '',
      '## Progress',
      '',
      '| Phase | Milestone | Plans Complete | Status | Completed |',
      '|-------|-----------|----------------|--------|-----------|',
      '| 67. Waves | v1.3 | 2/2 | Complete | 2026-09-01 |',
      row68,
      '| 69. Packhouse | v1.3 | 0/2 | Not started | - |',
      '',
    ].join('\n');
  }

  test('Status prose after an unchanged token is kept byte-for-byte and only the Plans count moves (issue repro)', () => {
    const prose = 'In Progress — 21/21 original plans executed; **gap closure 4/4 DONE** `/gsd-verify-work 68` returned `gaps_found` on 2026-09-21';
    const roadmap = progressRoadmap(`| 68. Scheduler | v1.3 | 0/5 | ${prose} | — |`);
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.status, 'In Progress');
    assert.strictEqual(output.updated, true, 'the Plans count changed');

    const expected = roadmap.replace(
      `| 68. Scheduler | v1.3 | 0/5 | ${prose} | — |`,
      `| 68. Scheduler | v1.3 | 1/5 | ${prose} | — |`,
    );
    assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), expected);
  });

  test('a changed status token is replaced in place and the prose after it is kept, escaped pipe included', () => {
    const roadmap = progressRoadmap('| 68. Scheduler | v1.3 | 0/5 | Planned — waiting on the A \\| B crate decision | - |');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).updated, true);

    const expected = roadmap.replace(
      '| 68. Scheduler | v1.3 | 0/5 | Planned — waiting on the A \\| B crate decision | - |',
      '| 68. Scheduler | v1.3 | 1/5 | In Progress — waiting on the A \\| B crate decision | - |',
    );
    assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), expected);
  });

  test('freeform Status prose with no leading status token is operator-owned and left untouched', () => {
    const roadmap = progressRoadmap('| 68. Scheduler | v1.3 | 0/5 | Blocked on warehouse slot until 2026-10-01 | - |');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const expected = roadmap.replace(
      '| 68. Scheduler | v1.3 | 0/5 | Blocked on warehouse slot until 2026-10-01 | - |',
      '| 68. Scheduler | v1.3 | 1/5 | Blocked on warehouse slot until 2026-10-01 | - |',
    );
    assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), expected);
  });

  test('a bare status token still transitions, written with the same padding phase complete uses', () => {
    const roadmap = progressRoadmap('| 68. Scheduler | v1.3 | 0/5 | Not started | - |');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const expected = roadmap.replace(
      '| 68. Scheduler | v1.3 | 0/5 | Not started | - |',
      '| 68. Scheduler | v1.3 | 1/5 | In Progress | - |',
    );
    assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), expected);
  });

  test('a stale ISO completion date is still cleared while the phase is not complete', () => {
    const roadmap = progressRoadmap('| 68. Scheduler | v1.3 | 0/5 | In Progress | 2026-09-01 |');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).complete, false);

    const expected = roadmap.replace(
      '| 68. Scheduler | v1.3 | 0/5 | In Progress | 2026-09-01 |',
      '| 68. Scheduler | v1.3 | 1/5 | In Progress |  |',
    );
    assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), expected);
  });

  test('completing the phase swaps the token, keeps the prose, and stamps the Completed placeholder', () => {
    const roadmap = progressRoadmap('| 68. Scheduler | v1.3 | 4/5 | In Progress — close-out gate green at 80d13485 | - |');
    const p68 = seedPhase68WithPlans(tmpDir, { roadmap });
    for (const n of ['01', '03', '04', '05']) {
      fs.writeFileSync(path.join(p68, `68-${n}-SUMMARY.md`), '# Summary\n');
    }
    fs.writeFileSync(path.join(p68, '68-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).complete, true);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.match(
      written,
      /^\| 68\. Scheduler \| v1\.3 \| 5\/5 \| Complete — close-out gate green at 80d13485 \| \d{4}-\d{2}-\d{2} \|$/m,
    );
    assert.ok(written.includes('| 67. Waves | v1.3 | 2/2 | Complete | 2026-09-01 |'), 'sibling row untouched');
    assert.ok(written.includes('| 69. Packhouse | v1.3 | 0/2 | Not started | - |'), 'sibling row untouched');
  });

  // #5060 — the shared owner's matcher must not treat 'Deferred' as a
  // lifecycle token for the writer (design.md's rejection of a DEFERRED rung):
  // a Deferred cell is left byte-identical apart from the Plans count.
  test('#5060: a Deferred Status cell is left untouched (not a lifecycle token for the writer)', () => {
    const roadmap = progressRoadmap('| 68. Scheduler | v1.3 | 0/5 | Deferred | - |');
    seedPhase68WithPlans(tmpDir, { roadmap });

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const expected = roadmap.replace(
      '| 68. Scheduler | v1.3 | 0/5 | Deferred | - |',
      '| 68. Scheduler | v1.3 | 1/5 | Deferred | - |',
    );
    assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), expected, 'Deferred cell must be left untouched apart from the Plans count');
  });

  // #5060 — a lifecycle token spelled with a whitespace run is now recognized
  // (the reader already collapsed whitespace); the writer normalizes it to
  // the canonical spelling while keeping the trailing prose.
  test('#5060: a whitespace-run token (`in  progress`) is normalized to `In Progress`, prose kept', () => {
    const roadmap = progressRoadmap('| 68. Scheduler | v1.3 | 1/2 | in  progress — see notes | - |');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    const p68 = path.join(tmpDir, '.planning', 'phases', '68-scheduler');
    fs.mkdirSync(p68, { recursive: true });
    fs.writeFileSync(path.join(p68, '68-01-PLAN.md'), '# Plan 1\n');
    fs.writeFileSync(path.join(p68, '68-02-PLAN.md'), '# Plan 2\n');
    fs.writeFileSync(path.join(p68, '68-01-SUMMARY.md'), '# Summary\n');

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(
      written.includes('| 68. Scheduler | v1.3 | 1/2 | In Progress — see notes | - |'),
      `expected the whitespace-run token normalized to 'In Progress', prose kept; got:\n${written}`,
    );
  });

  // #5060: one count source. Before this fix, the `Plans Complete` cell and
  // `plan_count`/`summary_count` output read `phaseInfo.plans.length` /
  // `countMatchedSummaries(phaseInfo.plans, phaseInfo.summaries)`, which do
  // NOT exclude a plan marked `status: superseded` (#2349) — only the
  // Status-cell ladder's `coverageScan` (`scanPhasePlans`) did. A phase with
  // one superseded plan therefore reported `1/2` in the Plans Complete cell
  // while the Status token (derived from the excluding scan) already agreed
  // the phase was done. Now every output in this verb reads from the same
  // `scanPhasePlans` count.
  test('#5060: a superseded plan is excluded from the Plans Complete cell and plan_count, matching the Status-cell ladder', () => {
    const roadmap = progressRoadmap('| 68. Scheduler | v1.3 | 0/2 | Planned | - |');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    const p68 = path.join(tmpDir, '.planning', 'phases', '68-scheduler');
    fs.mkdirSync(p68, { recursive: true });
    fs.writeFileSync(path.join(p68, '68-01-PLAN.md'), '# Plan 1\n');
    fs.writeFileSync(path.join(p68, '68-02-PLAN.md'), '---\nstatus: superseded\n---\n# Plan 2\n');
    fs.writeFileSync(path.join(p68, '68-01-SUMMARY.md'), '# Summary\n');

    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.plan_count, 1, 'the superseded plan must not count toward plan_count');
    assert.strictEqual(output.summary_count, 1);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(
      /\| 68\. Scheduler \| v1\.3 \| 1\/1 \|/.test(written),
      `expected the Plans Complete cell to read 1/1 (not 1/2); got:\n${written}`,
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// phase add command
// ─────────────────────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────────────────────
// regressions: insert missing plan rows (#1163)
// ─────────────────────────────────────────────────────────────────────────────

// Phase numbers are zero-padded by normalizePhaseName so the .planning/phases/
// directory must use the padded form (e.g. "05-test-phase" for phase 5).
const PHASE_NUM_1163 = '5';       // what we pass on the command line
const PHASE_DIR_SLUG_1163 = '05'; // what ends up on disk after normalization

/**
 * ROADMAP.md with a phase-5 detail section that uses bold **Plans:** and has
 * NO per-plan checkbox rows yet.
 */
function buildRoadmapBoldPlans(phaseNum = PHASE_NUM_1163, planCount = '0/3 plans executed') {
  return [
    '# ROADMAP',
    '',
    '## Milestone v1.0',
    '',
    '| Phase | Plans | Status | Completed |',
    '| --- | --- | --- | --- |',
    `| Phase ${phaseNum}: test phase | 0/3 | Planned      |   |`,
    '',
    `### Phase ${phaseNum}: test phase`,
    '',
    'Goal: build something',
    '',
    `**Plans:** ${planCount}`,
    '',
    '(No individual plan rows yet — template freshly generated)',
    '',
  ].join('\n');
}

/**
 * ROADMAP.md using the CANONICAL template shape:
 *   **Plans**: N plans       ← bold summary metadata line
 *   (blank line)
 *   Plans:                   ← checklist header
 *   - [ ] NN-XX-PLAN.md      ← per-plan checkboxes
 *
 * The template (gsd-core/templates/roadmap.md) always uses this two-line form.
 * `**Plans**:` has the colon OUTSIDE the bold markers.
 */
function buildRoadmapCanonicalTemplate(phaseNum = PHASE_NUM_1163, existingRows = []) {
  const rowLines = existingRows.length > 0
    ? ['Plans:', ...existingRows.map(r => `- [ ] ${r}`), '']
    : ['Plans:', ''];
  return [
    '# ROADMAP',
    '',
    '## Milestone v1.0',
    '',
    '| Phase | Plans | Status | Completed |',
    '| --- | --- | --- | --- |',
    `| Phase ${phaseNum}: test phase | 0/3 | Planned      |   |`,
    '',
    `### Phase ${phaseNum}: test phase`,
    '',
    '**Goal**: build something',
    `**Plans**: 0/3 plans`,
    '',
    ...rowLines,
  ].join('\n');
}

/**
 * ROADMAP.md with a duplicate phase heading in an archived <details> section
 * plus the same phase as the ACTIVE milestone section.
 */
function buildRoadmapWithArchivedDuplicate(phaseNum = PHASE_NUM_1163) {
  return [
    '# ROADMAP',
    '',
    '<details>',
    '<summary>v0.9 — shipped</summary>',
    '',
    `### Phase ${phaseNum}: test phase`,
    '',
    '**Plans**: 2/2 plans complete',
    '',
    'Plans:',
    `- [x] ${phaseNum}-01-PLAN.md`,
    `- [x] ${phaseNum}-02-PLAN.md`,
    '',
    '</details>',
    '',
    '## Milestone v1.0',
    '',
    `### Phase ${phaseNum}: test phase`,
    '',
    '**Plans**: 0/3 plans',
    '',
    'Plans:',
    '',
  ].join('\n');
}

/**
 * ROADMAP.md with a phase-5 detail section that uses plain `Plans:` (not bold)
 * and NO per-plan checkbox rows yet.
 */
function buildRoadmapPlainPlans(phaseNum = PHASE_NUM_1163) {
  return [
    '# ROADMAP',
    '',
    '## Milestone v1.0',
    '',
    '| Phase | Plans | Status | Completed |',
    '| --- | --- | --- | --- |',
    `| Phase ${phaseNum}: test phase | 0/3 | Planned      |   |`,
    '',
    `### Phase ${phaseNum}: test phase`,
    '',
    'Goal: build something',
    '',
    `Plans: 0/3 plans executed`,
    '',
    '(No individual plan rows yet)',
    '',
  ].join('\n');
}

/**
 * Create plan files for a given phase in the .planning/phases tree.
 * Uses the normalized (zero-padded) directory name so findPhaseInternal can
 * locate the phase.  Returns the phase directory path.
 */
function createPhaseWithPlans(tmpDir, phaseNum, planNames) {
  // normalizePhaseName('5') → '05', so use zero-padded slug on disk
  const paddedNum = String(phaseNum).padStart(2, '0');
  const phaseDir = path.join(tmpDir, '.planning', 'phases', `${paddedNum}-test-phase`);
  fs.mkdirSync(phaseDir, { recursive: true });
  for (const name of planNames) {
    fs.writeFileSync(path.join(phaseDir, name), `# ${name}\n`);
  }
  return phaseDir;
}

describe('regressions: insert missing plan rows (#1163)', () => {
  let tmpDir;
  let roadmapPath;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-1163-');
    roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // ── Bold **Plans:** — insert missing rows ────────────────────────────────

  test('inserts plan checkbox rows under bold **Plans:** when none exist', () => {
    fs.writeFileSync(roadmapPath, buildRoadmapBoldPlans('5'));
    createPhaseWithPlans(tmpDir, '5', [
      '5-01-PLAN.md',
      '5-02-PLAN.md',
      '5-03-PLAN.md',
    ]);

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);

    assert.ok(result.success, `Command failed: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.equal(parsed.updated, true, 'expected updated:true');

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(written.includes('- [ ] 5-01-PLAN.md'), '5-01-PLAN.md row not inserted');
    assert.ok(written.includes('- [ ] 5-02-PLAN.md'), '5-02-PLAN.md row not inserted');
    assert.ok(written.includes('- [ ] 5-03-PLAN.md'), '5-03-PLAN.md row not inserted');
  });

  // ── Plain Plans: — insert missing rows ──────────────────────────────────

  test('inserts plan checkbox rows under plain Plans: when none exist', () => {
    fs.writeFileSync(roadmapPath, buildRoadmapPlainPlans('5'));
    createPhaseWithPlans(tmpDir, '5', [
      '5-01-PLAN.md',
      '5-02-PLAN.md',
    ]);

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);

    assert.ok(result.success, `Command failed: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.equal(parsed.updated, true, 'expected updated:true');

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(written.includes('- [ ] 5-01-PLAN.md'), '5-01-PLAN.md row not inserted (plain Plans:)');
    assert.ok(written.includes('- [ ] 5-02-PLAN.md'), '5-02-PLAN.md row not inserted (plain Plans:)');
  });

  // ── Plan count update with plain Plans: ─────────────────────────────────

  test('plan count is updated when section uses plain Plans: (not bold)', () => {
    fs.writeFileSync(roadmapPath, buildRoadmapPlainPlans('5'));
    // createPhaseWithPlans returns the padded dir path (05-test-phase)
    const phaseDir = createPhaseWithPlans(tmpDir, '5', [
      '5-01-PLAN.md',
      '5-02-PLAN.md',
    ]);
    // Create a summary for plan 1 so it's not 0/2
    fs.writeFileSync(path.join(phaseDir, '5-01-SUMMARY.md'), '# Summary\n');

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);

    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    // Plan count should reflect 1 completed out of 2
    assert.ok(
      written.match(/Plans:\s*1\/2 plans executed/),
      'Plain Plans: count not updated. ROADMAP.md:\n' + written,
    );
  });

  // ── Bold **Plans:** count update ─────────────────────────────────────────

  test('plan count is updated when section uses bold **Plans:**', () => {
    fs.writeFileSync(roadmapPath, buildRoadmapBoldPlans('5', '0/3 plans executed'));
    const phaseDir = createPhaseWithPlans(tmpDir, '5', [
      '5-01-PLAN.md',
      '5-02-PLAN.md',
      '5-03-PLAN.md',
    ]);
    // Complete 1 plan
    fs.writeFileSync(path.join(phaseDir, '5-01-SUMMARY.md'), '# Summary\n');

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);

    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(
      written.includes('**Plans:** 1/3 plans executed'),
      '**Plans:** count not updated. ROADMAP.md:\n' + written,
    );
  });

  // ── Existing rows are checked off, not duplicated ───────────────────────

  test('existing plan rows are marked complete, not duplicated when SUMMARY exists', () => {
    const roadmapWithRows = [
      '# ROADMAP',
      '',
      '## Milestone v1.0',
      '',
      '### Phase 5: test phase',
      '',
      '**Plans:** 0/2 plans executed',
      '',
      '- [ ] 5-01-PLAN.md',
      '- [ ] 5-02-PLAN.md',
      '',
    ].join('\n');
    fs.writeFileSync(roadmapPath, roadmapWithRows);

    const phaseDir = createPhaseWithPlans(tmpDir, '5', [
      '5-01-PLAN.md',
      '5-02-PLAN.md',
    ]);
    fs.writeFileSync(path.join(phaseDir, '5-01-SUMMARY.md'), '# Summary\n');

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);

    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');

    // 5-01 should be checked, 5-02 should remain unchecked
    assert.ok(written.includes('- [x] 5-01-PLAN.md'), '5-01-PLAN.md not marked complete');
    assert.ok(written.includes('- [ ] 5-02-PLAN.md'), '5-02-PLAN.md incorrectly marked complete');

    // Only two rows — no duplicates
    const matches = (written.match(/- \[.\] 5-\d+-PLAN\.md/g) || []);
    assert.equal(matches.length, 2, `Expected 2 checkbox rows, got ${matches.length}:\n${written}`);
  });

  // ── Inserted rows are sorted ─────────────────────────────────────────────

  test('inserted plan rows are sorted in ascending order', () => {
    fs.writeFileSync(roadmapPath, buildRoadmapBoldPlans('5'));
    createPhaseWithPlans(tmpDir, '5', [
      '5-03-PLAN.md',
      '5-01-PLAN.md',
      '5-02-PLAN.md',
    ]);

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);

    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    const rowPositions = [
      written.indexOf('5-01-PLAN.md'),
      written.indexOf('5-02-PLAN.md'),
      written.indexOf('5-03-PLAN.md'),
    ];
    assert.ok(
      rowPositions[0] < rowPositions[1] && rowPositions[1] < rowPositions[2],
      'Inserted plan rows are not in ascending order. ROADMAP.md:\n' + written,
    );
  });

  // ── No plans found — command returns updated:false without inserting ─────

  test('returns updated:false gracefully when phase has no plan files', () => {
    fs.writeFileSync(roadmapPath, buildRoadmapBoldPlans('5'));
    // Create phase dir (padded slug) but no plan files
    const phaseDir = path.join(tmpDir, '.planning', 'phases', `${PHASE_DIR_SLUG_1163}-test-phase`);
    fs.mkdirSync(phaseDir, { recursive: true });

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);

    assert.ok(result.success, `Command failed: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.equal(parsed.updated, false, 'Expected updated:false when no plans exist');
  });

  // ── Adversarial: CRLF in ROADMAP.md ──────────────────────────────────────

  test('CRLF line endings in ROADMAP.md are handled without corruption', () => {
    const content = buildRoadmapBoldPlans('5').replace(/\r?\n/g, '\r\n');
    fs.writeFileSync(roadmapPath, content);
    createPhaseWithPlans(tmpDir, '5', ['5-01-PLAN.md', '5-02-PLAN.md']);

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);

    assert.ok(result.success, `Command failed: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.equal(parsed.updated, true, 'CRLF ROADMAP not handled');
  });
});

describe('regressions: insert missing plan rows (#1163) — adversarial: partial gaps, canonical template, scoped insertion', () => {
  let tmpDir;
  let roadmapPath;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-1163-adv-');
    roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // ── Finding 1: partial-row gaps ──────────────────────────────────────────

  test('(Finding 1) inserts missing rows when SOME plan rows already exist', () => {
    // Phase has 5-01, 5-02, 5-03 on disk.
    // ROADMAP already has a row for 5-01 only.
    // Expected: 5-02 and 5-03 rows are inserted; 5-01 is NOT duplicated.
    const roadmapContent = [
      '# ROADMAP',
      '',
      '## Milestone v1.0',
      '',
      `### Phase 5: test phase`,
      '',
      '**Plans:** 0/3 plans executed',
      '',
      'Plans:',
      '- [ ] 5-01-PLAN.md',
      '',
    ].join('\n');
    fs.writeFileSync(roadmapPath, roadmapContent);

    createPhaseWithPlans(tmpDir, '5', [
      '5-01-PLAN.md',
      '5-02-PLAN.md',
      '5-03-PLAN.md',
    ]);

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');

    // All three plans must have rows
    assert.ok(written.includes('5-01-PLAN.md'), '5-01-PLAN.md row missing');
    assert.ok(written.includes('5-02-PLAN.md'), '5-02-PLAN.md row was not inserted for partial gap');
    assert.ok(written.includes('5-03-PLAN.md'), '5-03-PLAN.md row was not inserted for partial gap');

    // No duplicates: exactly one checkbox row per plan
    const rows01 = (written.match(/- \[.\] 5-01-PLAN\.md/g) || []);
    const rows02 = (written.match(/- \[.\] 5-02-PLAN\.md/g) || []);
    const rows03 = (written.match(/- \[.\] 5-03-PLAN\.md/g) || []);
    assert.equal(rows01.length, 1, `5-01-PLAN.md duplicated (${rows01.length} times)`);
    assert.equal(rows02.length, 1, `5-02-PLAN.md duplicated (${rows02.length} times)`);
    assert.equal(rows03.length, 1, `5-03-PLAN.md duplicated (${rows03.length} times)`);
  });

  test('(Finding 1) running twice (idempotent) does not duplicate partially-inserted rows', () => {
    const roadmapContent = [
      '# ROADMAP',
      '',
      '## Milestone v1.0',
      '',
      `### Phase 5: test phase`,
      '',
      '**Plans:** 0/2 plans executed',
      '',
      'Plans:',
      '- [ ] 5-01-PLAN.md',
      '',
    ].join('\n');
    fs.writeFileSync(roadmapPath, roadmapContent);
    createPhaseWithPlans(tmpDir, '5', ['5-01-PLAN.md', '5-02-PLAN.md']);

    // Run once to insert 5-02
    runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);
    // Run again — should be a no-op
    runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    const rows01 = (written.match(/- \[.\] 5-01-PLAN\.md/g) || []);
    const rows02 = (written.match(/- \[.\] 5-02-PLAN\.md/g) || []);
    assert.equal(rows01.length, 1, `5-01-PLAN.md duplicated after two runs (${rows01.length} times)`);
    assert.equal(rows02.length, 1, `5-02-PLAN.md duplicated after two runs (${rows02.length} times)`);
  });

  // ── Finding 2: canonical template shape ─────────────────────────────────
  // The canonical template (gsd-core/templates/roadmap.md) uses:
  //   **Plans**: N plans     ← summary line (bold word, outer colon)
  //   (blank line)
  //   Plans:                 ← checklist header
  //   - [ ] NN-XX rows
  //
  // NOTE: `**Plans**:` differs from `**Plans:**` (colon placement):
  //   **Plans**:  → bold "Plans" + outer colon (CANONICAL)
  //   **Plans:**  → bold "Plans:" (previously assumed form)
  // Rows must be inserted under the `Plans:` checklist header, not after the
  // `**Plans**:` summary line.

  test('(Finding 2) canonical template: inserts rows under Plans: checklist header, not after **Plans**: summary', () => {
    // Canonical form: **Plans**: summary + blank + Plans: checklist header + no rows yet
    fs.writeFileSync(roadmapPath, buildRoadmapCanonicalTemplate('5', []));
    createPhaseWithPlans(tmpDir, '5', ['5-01-PLAN.md', '5-02-PLAN.md']);

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(written.includes('- [ ] 5-01-PLAN.md'), '5-01-PLAN.md not inserted under Plans:');
    assert.ok(written.includes('- [ ] 5-02-PLAN.md'), '5-02-PLAN.md not inserted under Plans:');

    // Rows must appear AFTER the `Plans:` line, not between `**Plans**:` and `Plans:`
    const plansHeaderIdx = written.indexOf('\nPlans:\n');
    const boldPlansIdx = written.indexOf('**Plans**:');
    const row01Idx = written.indexOf('- [ ] 5-01-PLAN.md');
    assert.ok(boldPlansIdx !== -1, '**Plans**: summary line is missing from output');
    assert.ok(plansHeaderIdx !== -1, 'Plans: checklist header is missing from output');
    assert.ok(row01Idx > plansHeaderIdx, 'row 5-01 appears before Plans: checklist header');
  });

  test('(Finding 2) canonical template: plan count updated on **Plans**: summary line', () => {
    // **Plans**: uses bold word + outer colon — the count update regex must handle it
    fs.writeFileSync(roadmapPath, buildRoadmapCanonicalTemplate('5', []));
    const phaseDir = createPhaseWithPlans(tmpDir, '5', ['5-01-PLAN.md', '5-02-PLAN.md']);
    fs.writeFileSync(path.join(phaseDir, '5-01-SUMMARY.md'), '# Summary\n');

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    // The **Plans**: summary line should be updated to reflect 1/2
    assert.ok(
      written.match(/\*\*Plans\*\*:\s*1\/2 plans executed/),
      '**Plans**: count not updated for canonical template shape.\nROADMAP.md:\n' + written,
    );
  });

  // ── Finding 3: insertion scoped to active milestone ──────────────────────

  test('(Finding 3) rows are inserted only in the active milestone, not in archived <details>', () => {
    // ROADMAP has duplicate phase heading: one inside <details> (archived) and
    // one in the active section.  Rows must land ONLY in the active section.
    fs.writeFileSync(roadmapPath, buildRoadmapWithArchivedDuplicate('5'));
    createPhaseWithPlans(tmpDir, '5', [
      '5-01-PLAN.md',
      '5-02-PLAN.md',
      '5-03-PLAN.md',
    ]);

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');

    // The archived section already has rows for 5-01 and 5-02 only (checked off).
    // The active section should get 5-03 row (and ideally 5-01/5-02 too if they
    // were missing from the active section — the active section's Plans: was empty).
    // Key assertion: no NEW rows were inserted into the archived <details> block.

    const detailsStart = written.indexOf('<details>');
    const detailsEnd = written.indexOf('</details>');
    const archivedSection = written.slice(detailsStart, detailsEnd + '</details>'.length);

    // The archived section should still have exactly 2 rows (5-01 and 5-02)
    const archivedRows = (archivedSection.match(/- \[.\] 5-\d+-PLAN\.md/g) || []);
    assert.equal(archivedRows.length, 2, `Archived section row count changed — rows were inserted into archived section:\n${archivedSection}`);

    // The active milestone section (after </details>) should have the new rows
    const activeSection = written.slice(detailsEnd + '</details>'.length);
    assert.ok(activeSection.includes('5-03-PLAN.md'), '5-03 row not inserted in active milestone section');
  });

  // ── Finding 1 (code-review round 2): detection scoped to active region ───
  // When an archived <details> block contains checkbox rows for the SAME plan
  // files as the current phase, the missingPlans filter must detect those plans
  // as MISSING from the ACTIVE section and insert them there — not skip them
  // because they appear anywhere in the full file content.

  test('(Finding 1 code-review) inserts ALL missing rows in active section even when archived section has same plans', () => {
    // Archived section has 5-01 and 5-02 (checked off for v0.9).
    // Active section has NO checkbox rows yet (empty Plans: block).
    // Phase 5 on disk has 5-01, 5-02, 5-03.
    // Expected: active section gets rows for ALL THREE plans (5-01, 5-02, 5-03).
    // Bug (pre-fix): detection runs against full content → 5-01 and 5-02 found in
    // archived block → missingPlans = [5-03 only] → only 5-03 inserted.
    fs.writeFileSync(roadmapPath, buildRoadmapWithArchivedDuplicate('5'));
    createPhaseWithPlans(tmpDir, '5', [
      '5-01-PLAN.md',
      '5-02-PLAN.md',
      '5-03-PLAN.md',
    ]);

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    const detailsEnd = written.indexOf('</details>');
    const activeSection = written.slice(detailsEnd + '</details>'.length);

    // All three plans must be present in the active section
    assert.ok(activeSection.includes('5-01-PLAN.md'), '5-01-PLAN.md not inserted in active section (detection not scoped to active region)');
    assert.ok(activeSection.includes('5-02-PLAN.md'), '5-02-PLAN.md not inserted in active section (detection not scoped to active region)');
    assert.ok(activeSection.includes('5-03-PLAN.md'), '5-03-PLAN.md not inserted in active section');

    // Archived section must remain untouched (still exactly 2 rows)
    const archivedSection = written.slice(written.indexOf('<details>'), detailsEnd + '</details>'.length);
    const archivedRows = (archivedSection.match(/- \[.\] 5-\d+-PLAN\.md/g) || []);
    assert.equal(archivedRows.length, 2, `Archived section row count changed:\n${archivedSection}`);
  });
});


describe('#5483: update-plan-progress ticks only the active milestone row', () => {
  let tmpDir;
  let roadmapPath;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-5483-');
    roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  const ARCHIVED = [
    '<details>',
    '<summary>v0.9 - shipped</summary>',
    '',
    '### Phase 1: test phase',
    '',
    'Plans:',
    '- [ ] 01-01-PLAN.md',
    '',
    '</details>',
    '',
  ].join('\n');

  // Structured readers over the product's sectionizer; no rendered-text matching.
  const sectionizer = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
  const tickedPlanRows = (text) => sectionizer.iterateBullets(text)
    .filter((b) => b.checked === true)
    .map((b) => /^(?:\*\*)?(\d+-\d+-PLAN\.md)/.exec(b.text)?.[1])
    .filter(Boolean);
  const archivedBlocks = (text) => sectionizer.extractTaggedBlocks(text, 'details');
  const tickedInArchived = (text) => tickedPlanRows(archivedBlocks(text).join('\n'));
  const tickedInActive = (text) => tickedPlanRows(sectionizer.stripTaggedBlocks(text, 'details'));
  const P1 = ['01-01-PLAN.md'];
  const S1 = ['01-01-SUMMARY.md'];

  const assertArchivedUntouched = (input, written) =>
    assert.deepStrictEqual(archivedBlocks(written), archivedBlocks(input));

  test('archived and active rows share a plan id: active ticked, archived byte-identical', () => {
    const active = '## Milestone v1.0\n\n### Phase 1: test phase\n\nPlans:\n- [ ] 01-01-PLAN.md\n';
    const input = `# ROADMAP\n\n${ARCHIVED}${active}`;
    const written = setupPhase(1, input, P1, S1);
    assertArchivedUntouched(input, written);
    assert.deepStrictEqual(tickedInArchived(written), []);
    assert.deepStrictEqual(tickedInActive(written), ['01-01-PLAN.md']);
  });

  test('plan row under a #### sub-heading of the phase section is present: no duplicate row inserted', () => {
    const active = '## Milestone v1.0\n\n### Phase 1: test phase\n\nPlans:\n\n#### Plan list\n\n- [ ] 01-01-PLAN.md\n';
    const written = setupPhase(1, `# ROADMAP\n\n${active}`, P1, S1);
    const rows = sectionizer.iterateBullets(written).filter((b) => b.text.startsWith('01-01-PLAN.md'));
    assert.deepStrictEqual(rows.map((b) => b.checked), [true]);
  });

  test('verb-inserted active row is ticked exactly once, archived row untouched', () => {
    const active = '## Milestone v1.0\n\n### Phase 1: test phase\n\nPlans:\n';
    const input = `# ROADMAP\n\n${ARCHIVED}${active}`;
    const written = setupPhase(1, input, P1, S1);
    assertArchivedUntouched(input, written);
    assert.deepStrictEqual(tickedInArchived(written), []);
    assert.deepStrictEqual(tickedInActive(written), ['01-01-PLAN.md']);
  });

  test('plan id only in archived milestone: ticked nowhere, archived byte-identical', () => {
    // Active phase has no `Plans:` anchor, so nothing can be inserted there.
    const active = '## Milestone v1.0\n\n### Phase 1: test phase\n\nNo plan list yet.\n';
    const input = `# ROADMAP\n\n${ARCHIVED}${active}`;
    const written = setupPhase(1, input, P1, S1);
    assertArchivedUntouched(input, written);
    assert.deepStrictEqual(tickedPlanRows(written), []);
  });

  function setupPhase(n, roadmap, plans = ['01-PLAN.md'], summaries = ['01-SUMMARY.md'], verified = false) {
    fs.writeFileSync(roadmapPath, roadmap);
    const dir = createPhaseWithPlans(tmpDir, String(n), plans);
    for (const f of summaries) fs.writeFileSync(path.join(dir, f), '# Summary\n');
    // A passed verification makes the phase complete, which stamps its checklist bullet. Written after the
    // summaries: a summary newer than the verification marks the phase stale, and macOS/Windows mtimes are finer than Linux's.
    if (verified) fs.writeFileSync(path.join(dir, `0${n}-VERIFICATION.md`), '---\nstatus: passed\n---\n# Verification\n');
    const result = runGsdTools(['roadmap', 'update-plan-progress', String(n)], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    return fs.readFileSync(roadmapPath, 'utf-8');
  }
  const setupPhase2 = (roadmap) => setupPhase(2, roadmap);
  // A Progress table is the write gate's phase representation for layouts without a phase heading.
  const TABLE = '\n## Progress\n\n| Phase | Plans Complete | Status | Completed |\n|-------|---------------|--------|-----------|\n| 1. One | 0/1 | Planned |  |\n| 2. Two | 0/2 | Planned |  |\n';
  const TWO = ['01-PLAN.md', '02-PLAN.md'];

  test('un-prefixed plan names: updating phase 2 ticks only phase 2 row (existing-row loop)', () => {
    const p1 = '### Phase 1: first\n\nPlans:\n- [ ] 01-PLAN.md\n\n';
    const p2 = '### Phase 2: test phase\n\nPlans:\n- [ ] 01-PLAN.md\n';
    const written = setupPhase2(`# ROADMAP\n\n## Milestone v1.0\n\n${p1}${p2}`);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [false, true]);
  });

  test('post-insert tick stays inside phase 2 section', () => {
    // `01.5-PLAN.md` is not 01's presence (dotted sub-id) so 01 is inserted, but the
    // prefix-matching tick would hit it first in file order without section scoping.
    const p1 = '### Phase 1: first\n\nPlans:\n- [ ] 01.5-PLAN.md\n\n';
    const p2 = '### Phase 2: test phase\n\nPlans:\n';
    const written = setupPhase2(`# ROADMAP\n\n## Milestone v1.0\n\n${p1}${p2}`);
    assert.deepStrictEqual(sectionizer.iterateBullets(written).map((b) => [b.text, b.checked]), [['01.5-PLAN.md', false], ['01-PLAN.md', true]]);
  });

  test('phase 2 section located without its row: sibling phase 1 same-id row stays unticked', () => {
    const p1 = '### Phase 1: first\n\nPlans:\n- [ ] 01-PLAN.md\n\n';
    const written = setupPhase(2, `# ROADMAP\n\n## Milestone v1.0\n\n${p1}### Phase 2: test phase\n\nNo plan list yet.\n${TABLE}`);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [false]);
  });

  test('detail section with empty Plans: plus flat checklist rows: no duplicate row, checklist row ticked', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n- [ ] **Phase 1: One**\n- [ ] 01-01-PLAN.md\n\n### Phase 1: One\n\nPlans:\n${TABLE}`, ['01-01-PLAN.md'], ['01-01-SUMMARY.md']);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [true]);
  });

  test('checklist bullet without rows: sibling phase nested same-id row stays unticked', () => {
    const written = setupPhase(2, `# ROADMAP\n\n## Milestone v1.0\n\n- [ ] **Phase 1: One**\n  - [ ] 01-PLAN.md\n- [ ] **Phase 2: Two**\n${TABLE}`);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [false]);
  });

  test('a <details> block after the active milestone does not disable ticking', () => {
    const active = '## Milestone v1.0\n\n### Phase 1: test phase\n\nPlans:\n- [ ] 01-01-PLAN.md\n\n';
    const notes = '<details>\n<summary>Notes</summary>\n\nlater\n\n</details>\n';
    const table = '## Progress\n\n| Phase | Plans Complete | Status | Completed |\n|-------|---------------|--------|-----------|\n| 1. test phase | 0/1 | Planned |  |\n\n';
    // The Progress table after the notes block is the write gate's target.
    const input = `# ROADMAP\n\n${ARCHIVED}${active}${notes}\n${table}`;
    const written = setupPhase(1, input, P1, S1);
    assertArchivedUntouched(input, written);
    assert.deepStrictEqual(tickedInArchived(written), []);
    assert.deepStrictEqual(tickedInActive(written), ['01-01-PLAN.md']);
  });

  test('CRLF roadmap: only the active row is ticked', () => {
    // Line-ending normalization is the write seam's job; compare EOL-folded text.
    const active = '## Milestone v1.0\n\n### Phase 1: test phase\n\nPlans:\n- [ ] 01-01-PLAN.md\n';
    const input = `# ROADMAP\n\n${ARCHIVED}${active}`;
    const written = setupPhase(1, input.replace(/\n/g, '\r\n'), P1, S1).replace(/\r\n/g, '\n');
    assertArchivedUntouched(input, written);
    assert.deepStrictEqual(tickedInArchived(written), []);
    assert.deepStrictEqual(tickedInActive(written), ['01-01-PLAN.md']);
  });

  test('phase 1 vs 10 vs 1.1 headings: updating phase 1 ticks only phase 1', () => {
    const sec = (n) => `### Phase ${n}: p${n}\n\nPlans:\n- [ ] 01-PLAN.md\n\n`;
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n${sec('10')}${sec('1.1')}${sec('1')}`);
    // File order: phase 10, 1.1, 1.
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [false, false, true]);
  });

  // Owns temp-dir creation and cleanup so test bodies need no try/finally.
  const withTempProject = (prefix, fn) => {
    const dir = createTempProject(prefix);
    try {
      return fn(dir);
    } finally {
      cleanup(dir);
    }
  };

  test('property: in any section order, only the updated phase\'s un-prefixed row is ticked', () => {
    const fc = require('./helpers/fast-check-setup.cjs');
    const sec = (n) => `### Phase ${n}: p${n}\n\nPlans:\n- [ ] 01-PLAN.md\n\n`;
    fc.assert(fc.property(
      fc.shuffledSubarray(['1', '2', '10', '1.1'], { minLength: 4, maxLength: 4 }),
      fc.constantFrom('1', '2', '10'),
      (order, target) => withTempProject('gsd-5483-prop-', (dir) => {
        fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), `# ROADMAP\n\n## Milestone v1.0\n\n${order.map(sec).join('')}`);
        const phaseDir = createPhaseWithPlans(dir, target, ['01-PLAN.md']);
        fs.writeFileSync(path.join(phaseDir, '01-SUMMARY.md'), '# Summary\n');
        const result = runGsdTools(['roadmap', 'update-plan-progress', target], dir);
        assert.ok(result.success, `Command failed: ${result.error}`);
        const written = fs.readFileSync(path.join(dir, '.planning', 'ROADMAP.md'), 'utf-8');
        // One row per section, in file order: exactly the target's is ticked.
        assert.deepStrictEqual(planRows(written).map((b) => b.checked), order.map((n) => n === target), `order ${order} target ${target}`);
      }),
    ), { numRuns: 12 });
  });

  test('nested checklist: updating phase 2 leaves phase 1 nested row unticked', () => {
    const written = setupPhase(2, `# ROADMAP\n\n## Milestone v1.0\n\n- [ ] **Phase 1: One**\n  - [ ] 01-PLAN.md\n  - [ ] 02-PLAN.md\n- [ ] **Phase 2: Two**\n  - [ ] 01-PLAN.md\n  - [ ] 02-PLAN.md\n${TABLE}`, TWO);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [false, false, true, false]);
  });

  test('milestone bullet mentioning "Phase 2" does not anchor phase 2 scope', () => {
    const written = setupPhase(2, `# ROADMAP\n\n## Milestone v1.0\n\n- [ ] **v1.0 Milestone** - Phase 1 through Phase 2\n  - [ ] **Phase 1: One**\n    - [ ] 01-PLAN.md\n    - [ ] 02-PLAN.md\n  - [ ] **Phase 2: Two**\n    - [ ] 01-PLAN.md\n    - [ ] 02-PLAN.md\n${TABLE}`, TWO);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [false, false, true, false]);
  });

  test('bullet cross-referencing "Phase 1" listed first does not anchor phase 1 scope', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n- [ ] **Phase 2: Two** - builds on Phase 1 output\n  - [ ] 01-PLAN.md\n  - [ ] 02-PLAN.md\n- [ ] **Phase 1: One**\n  - [ ] 01-PLAN.md\n  - [ ] 02-PLAN.md\n${TABLE}`, TWO);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [false, false, true, false]);
  });

  test('rows under a #### sub-heading belong to the phase and tick (no-archive roadmaps behave as before)', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n### Phase 1: One\n\n#### Plans\n- [ ] 01-01-PLAN.md\n${TABLE}`, ['01-01-PLAN.md'], ['01-01-SUMMARY.md']);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [true]);
  });

  test('phase marked only by a bold paragraph still ticks via active-milestone fallback', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n**Phase 1: One**\n\n- [ ] 01-01-PLAN.md\n${TABLE}`, ['01-01-PLAN.md'], ['01-01-SUMMARY.md']);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [true]);
  });

  test('unscoped fallback ticks only the first matching row, not a later same-named row', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n**Phase 1: One**\n\n- [ ] 01-PLAN.md\n\n**Phase 2: Two**\n\n- [ ] 01-PLAN.md\n${TABLE}`);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [true, false]);
  });

  test('a deeper sibling phase heading ends the phase scope: its same-id row stays unticked', () => {
    const written = setupPhase(1, '# ROADMAP\n\n## Milestone v1.0\n\n### Phase 1: One\n\nPlans:\n- [x] 01-01-PLAN.md\n\n#### Phase 1.1: Sub\n\nPlans:\n- [ ] 01-01-PLAN.md\n', P1, S1);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [true, false]);
  });

  test('an empty checklist-bullet extent does not count as located: the first matching row still ticks', () => {
    const written = setupPhase(1, '# ROADMAP\n\n## Milestone v1.0\n\n- [ ] **Phase 1: One**\n- [ ] **Phase 2: Two**\n\n### Notes\n\nPlans:\n- [ ] 01-01-PLAN.md\n', P1, S1, true);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [true]);
  });

  test('flat checklist with unindented plan rows ticks the rows under the phase bullet', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n- [ ] **Phase 1: One**\n- [ ] 01-01-PLAN.md\n${TABLE}`, ['01-01-PLAN.md'], ['01-01-SUMMARY.md']);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [true]);
  });

  test('a non-milestone <details> notes block with no Progress table after it still ticks the active row', () => {
    const active = '## Milestone v1.0\n\n### Phase 1: test phase\n\nPlans:\n- [ ] 01-01-PLAN.md\n\n';
    const notes = '<details>\n<summary>Notes</summary>\n\nlater\n\n</details>\n';
    const written = setupPhase(1, `# ROADMAP\n\n${active}${notes}`, P1, S1);
    assert.deepStrictEqual(tickedPlanRows(written), ['01-01-PLAN.md']);
  });

  test('primary window and (Phase Details) window: phase 2 in the details window ticks, phase 1 row stays unticked', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    const roadmap = '# ROADMAP\n\n## Milestone v1.0\n\n- [ ] **Phase 1: One**\n  - [ ] 01-PLAN.md\n\n'
      + '## Milestone v1.0 (Phase Details)\n\n### Phase 2: Two\n\nPlans:\n- [ ] 02-01-PLAN.md\n';
    const written = setupPhase(2, roadmap, ['02-01-PLAN.md'], ['02-01-SUMMARY.md']);
    assert.deepStrictEqual(tickedPlanRows(written), ['02-01-PLAN.md']);
  });

  const NOTES = '\n<details>\n<summary>Notes</summary>\n\nlater\n\n</details>\n';
  const planRows = (text) => sectionizer.iterateBullets(text).filter((b) => /^(?:\*\*)?\d+(?:-\d+)?-PLAN\.md/.test(b.text));
  const plansFieldValue = (text) => {
    const planning = require('../gsd-core/bin/lib/planning-document.cjs');
    const doc = planning.parsePlanningDoc(text, 'ROADMAP.md').value;
    return planning.readNode(doc, planning.findField(doc, 'Plans')).value;
  };
  const phaseBulletChecked = (text, n) =>
    sectionizer.iterateBullets(text).find((b) => b.text.startsWith(`**Phase ${n}`))?.checked;

  test('Plans count is written when a non-milestone <details> block follows the active phase', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n### Phase 1: One\n\n**Plans**: 0/1 plans executed\n\nPlans:\n- [ ] 01-01-PLAN.md\n${NOTES}`, P1, S1);
    assert.strictEqual(plansFieldValue(written).split(/\s/)[0], '1/1');
  });

  test('phase checklist bullet before a non-milestone <details> block is ticked', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n- [ ] **Phase 1: One**\n${NOTES}${TABLE}`, P1, S1, true);
    assert.strictEqual(phaseBulletChecked(written, 1), true);
  });

  test('unscoped fallback never ticks a row in a shipped (non-details) milestone, before or after the active one', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    const shipped = (v) => `## ✅ ${v} - shipped\n\n**Phase 1: One**\n\n- [ ] 01-PLAN.md\n\n`;
    const active = '## 🚧 v1.0 - Active\n\n**Phase 1: One**\n\n- [ ] 01-PLAN.md\n\n';
    const details = `<details>\n<summary>v0.7 - shipped</summary>\n\n**Phase 1: One**\n\n- [ ] 01-PLAN.md\n\n</details>\n\n`;
    for (const doc of [`${shipped('v0.8')}${active}${shipped('v0.9')}`, `${details}${active}`]) {
      const written = setupPhase(1, `# ROADMAP\n\n${doc}${TABLE}`);
      assert.deepStrictEqual(planRows(written).map((b) => b.checked).filter(Boolean), [true]);
    }
  });

  test('unscoped fallback decides once across the primary and (Phase Details) windows', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    const row = '**Phase 1: One**\n\n- [ ] 01-PLAN.md\n\n';
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n${row}## Milestone v1.0 (Phase Details)\n\n${row}${TABLE}`);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [true, false]);
  });

  test('a phase present in both the primary and (Phase Details) windows gets its missing row inserted once', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    const sec = '### Phase 1: One\n\nPlans:\n\n';
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n${sec}## Milestone v1.0 (Phase Details)\n\n${sec}${TABLE}`, P1, S1);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [true]);
  });

  // Progress-table cells of the row whose Phase cell starts with `n.`.
  const progressRow = (text, n) => {
    const row = require('../gsd-core/bin/lib/markdown-table.cjs')
      .findTableWithColumns(text, ['Phase', 'Plans Complete']).rows
      .find((r) => r['Phase'].startsWith(`${n}.`));
    return [row['Phase'], row['Plans Complete']];
  };

  test('Progress table before a non-milestone <details> notes block is still written', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n### Phase 1: One\n\nPlans:\n- [ ] 01-01-PLAN.md\n${TABLE}${NOTES}`, P1, S1);
    assert.deepStrictEqual(progressRow(written, 1).slice(0, 2), ['1. One', '1/1']);
  });

  test('Progress table in a resolved milestone window before a notes block is still written', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n### Phase 1: One\n\nPlans:\n- [ ] 01-01-PLAN.md\n${TABLE}${NOTES}`, P1, S1);
    assert.deepStrictEqual(progressRow(written, 1).slice(0, 2), ['1. One', '1/1']);
  });

  test('Progress table after a planned milestone heading is still written (template layout)', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n### Phase 1: One\n\nPlans:\n- [ ] 01-01-PLAN.md\n\n## Milestone v2.0 (planned)\n\nLater.\n${TABLE}`, P1, S1);
    assert.deepStrictEqual(progressRow(written, 1).slice(0, 2), ['1. One', '1/1']);
  });

  test('Progress table before the active milestone heading is still written', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    const written = setupPhase(1, `# ROADMAP\n${TABLE}\n## Milestone v1.0\n\n### Phase 1: One\n\nPlans:\n- [ ] 01-01-PLAN.md\n`, P1, S1);
    assert.deepStrictEqual(progressRow(written, 1).slice(0, 2), ['1. One', '1/1']);
  });

  test('sibling phase carrying the same un-prefixed row does not make the phase look present', () => {
    const p1 = '### Phase 1: first\n\nPlans:\n- [ ] 01-PLAN.md\n\n';
    const written = setupPhase(2, `# ROADMAP\n\n## Milestone v1.0\n\n${p1}### Phase 2: test phase\n\nPlans:\n${TABLE}`);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [false, true]);
  });

  test('a row in both the detail section and the phase checklist bullet is ticked in both', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n- [ ] **Phase 1: One**\n  - [ ] 01-01-PLAN.md\n\n### Phase 1: One\n\nPlans:\n- [ ] 01-01-PLAN.md\n${TABLE}`, P1, S1);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), [true, true]);
  });

  test('a <details> block inside the active milestone window is not edited', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    const input = `# ROADMAP\n\n## Milestone v1.0\n\n${ARCHIVED}### Phase 1: One\n\nPlans:\n- [ ] 01-01-PLAN.md\n${TABLE}`;
    const written = setupPhase(1, input, P1, S1);
    assertArchivedUntouched(input, written);
    assert.deepStrictEqual(tickedInActive(written), ['01-01-PLAN.md']);
  });

  test('no archived milestone: a phase section or plan row inside a collapsed <details> is masked with the other blocks (#5553 owns which regions are editable)', () => {
    const wrapped = setupPhase(1, `# ROADMAP\n\n<details>\n<summary>Phase 1 details</summary>\n\n### Phase 1: One\n\nPlans:\n- [ ] 01-01-PLAN.md\n\n</details>\n${TABLE}`, P1, S1);
    assert.deepStrictEqual(planRows(wrapped).map((b) => b.checked), [false]);
    const nested = setupPhase(1, `# ROADMAP\n\n### Phase 1: One\n\n<details>\n<summary>Plans</summary>\n\n- [ ] 01-01-PLAN.md\n\n</details>\n${TABLE}`, P1, S1);
    assert.deepStrictEqual(planRows(nested).map((b) => b.checked), [false]);
  });

  test('unresolved milestone: a notes <details> nested in a shipped block keeps the whole shipped block untouched', () => {
    const shipped = '<details>\n<summary>v0.9 - shipped</summary>\n\n<details>\n<summary>Notes</summary>\n\nlater\n\n</details>\n\n### Phase 2: Old\n\nPlans: 1/1\n- [ ] 02-01-PLAN.md\n\n</details>\n';
    const active = '### Phase 2: Two\n\nPlans: 0/2\n- [ ] 02-01-PLAN.md\n- [ ] 02-02-PLAN.md\n';
    const input = `# ROADMAP\n\n${shipped}\n${active}${TABLE}`;
    const written = setupPhase(2, input, ['02-01-PLAN.md', '02-02-PLAN.md'], ['02-01-SUMMARY.md', '02-02-SUMMARY.md']);
    // The tagged-block helpers do not nest, so compare the whole shipped prefix.
    const head = `# ROADMAP\n\n${shipped}`;
    assert.strictEqual(written.slice(0, head.length), head);
    assert.deepStrictEqual(planRows(written.slice(head.length)).map((b) => b.checked), [true, true]);
  });

  test('a "-[ ]" row (no space after the dash) is not a bullet and stays unticked, as in phase complete', () => {
    const written = setupPhase(1, `# ROADMAP\n\n## Milestone v1.0\n\n### Phase 1: One\n\nPlans:\n-[ ] 01-01-PLAN.md\n${TABLE}`, P1, S1);
    assert.deepStrictEqual(planRows(written).map((b) => b.checked), []);
  });
});


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-2661-roadmap-sync-parallel.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-2661-roadmap-sync-parallel (consolidation epic #1969 B2 #1971)", () => {
// allow-test-rule: source-text-is-the-product (see #2661)
// Reads .md/.json/.yml product files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * Regression tests for bug #2661:
 *   `/gsd-execute-phase N --auto` with parallelization: true, use_worktrees: false
 *   left ROADMAP plan checkboxes unchecked until a manual
 *   `roadmap update-plan-progress` was run.
 *
 * Root cause (workflow-level): execute-plan.md `update_roadmap` step was
 * gated on a worktree-detection branch that incorrectly conflated
 * "parallel mode" with "worktree mode". When `parallelization: true,
 * use_worktrees: false` was configured, the step was still gated by the
 * worktree-only check (which is true: the executing tree IS the main repo,
 * not a worktree, so the gate happened to fire correctly there) — the
 * actual reproducer was a different code path. The original PR #2682 fix
 * made the sync unconditional, which violated the single-writer contract
 * for shared ROADMAP.md established by #1486 / dcb50396 in worktree mode.
 *
 * Minimal fix (this PR): restore the worktree guard and document its
 * intent explicitly. The `IS_WORKTREE != "true"` branch IS the
 * `use_worktrees: false` mode: only that mode runs the in-handler sync.
 * Worktree mode relies on the orchestrator's post-merge sync at
 * execute-phase.md §5.7 (lines 815-834) — the single writer for shared
 * tracking files.
 *
 * These tests:
 *   (1) assert the workflow gates the sync call on `use_worktrees: false`
 *       (i.e. the IS_WORKTREE != "true" branch is present and gates the call);
 *   (2) assert the handler itself behaves correctly under the
 *       use_worktrees: false reproducer (the original #2661 case);
 *   (3) assert the handler is idempotent and lock-safe (lockfile is the
 *       in-handler defense; the workflow gate is the cross-handler one).
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

const WORKFLOW_PATH = path.join(__dirname, '..', 'gsd-core', 'workflows', 'execute-plan.md');

function writeRoadmap(tmpDir, content) {
  fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), content);
}

function readRoadmap(tmpDir) {
  return fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
}

function seedPhase(tmpDir, phaseNum, planIds, summaryIds) {
  const phaseDir = path.join(tmpDir, '.planning', 'phases', `${String(phaseNum).padStart(2, '0')}-test`);
  fs.mkdirSync(phaseDir, { recursive: true });
  for (const id of planIds) {
    fs.writeFileSync(path.join(phaseDir, `${id}-PLAN.md`), `# Plan ${id}`);
  }
  for (const id of summaryIds) {
    fs.writeFileSync(path.join(phaseDir, `${id}-SUMMARY.md`), `# Summary ${id}`);
  }
}

const THREE_PLAN_ROADMAP = `# Roadmap

- [ ] Phase 1: Test phase with three parallel plans
  - [ ] 01-01-PLAN.md
  - [ ] 01-02-PLAN.md
  - [ ] 01-03-PLAN.md

### Phase 1: Test
**Goal:** Parallel execution regression test
**Plans:** 3 plans

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. Test | v1.0 | 0/3 | Planned |  |
`;

// ─── Structural: workflow gates sync on use_worktrees=false ──────────────────

describe('bug #2661: execute-plan.md update_roadmap gating', () => {
  const content = fs.readFileSync(WORKFLOW_PATH, 'utf-8');
  const stepMatch = content.match(
    // eslint-disable-next-line local/no-unbounded-quantifier -- parses this repo's own workflow .md content, fixed-size author-controlled content
    /<step name="update_roadmap">([\s\S]*?)<\/step>/
  );
  const step = stepMatch && stepMatch[1];

  test('update_roadmap step exists and invokes roadmap.update-plan-progress', () => {
    assert.ok(stepMatch, 'update_roadmap step must exist');
    // After #3797 architectural fix, callsites use gsd_run
    assert.ok(
      /gsd_run query roadmap\.update-plan-progress/.test(step),
      'update_roadmap must still invoke roadmap.update-plan-progress'
    );
  });

  test('use_worktrees: false mode — sync call is gated to fire (the #2661 reproducer)', () => {
    // The non-worktree branch must contain the sync call.
    // After #3797 architectural fix, callsites use gsd_run
    assert.ok(
      /IS_WORKTREE.*!=.*"true"[\s\S]*?gsd_run query roadmap\.update-plan-progress/.test(step),
      'sync call must execute on the IS_WORKTREE != "true" branch (use_worktrees: false)'
    );
  });

  test('use_worktrees: true mode — sync call does NOT fire (single-writer contract)', () => {
    // The sync call must be inside an `if [ "$IS_WORKTREE" != "true" ]` block,
    // i.e. it must NOT be unconditional and it must NOT appear on the worktree branch.
    // We verify by extracting the bash block and checking the call sits under the gate.
    const stepLines = step.split(/\r?\n/);
    const bashFence = scanFencedBlocks(stepLines).find(
      (b) => b.closeLineIdx !== -1 && (b.infoString || '').trim() === 'bash',
    );
    assert.ok(bashFence, 'update_roadmap must contain a bash block');
    const bash = stepLines.slice(bashFence.openLineIdx + 1, bashFence.closeLineIdx).join('\n');

    assert.ok(
      /IS_WORKTREE/.test(bash),
      'bash block must include the IS_WORKTREE worktree-detection check'
    );
    // Sync call must appear after the guard check, not before.
    // After #3797 architectural fix, callsites use gsd_run
    const guardIdx = bash.search(/if \[ "\$IS_WORKTREE" != "true" \]/);
    const callIdx = bash.search(/gsd_run query roadmap\.update-plan-progress/);
    assert.ok(guardIdx >= 0, 'guard must be present');
    assert.ok(callIdx > guardIdx,
      'sync call must appear inside the use_worktrees: false guard, not before/outside it');
  });

  test('intent doc references single-writer contract / orchestrator-owns-write', () => {
    // The prose must justify why worktree mode is excluded so future readers
    // do not regress this back to unconditional.
    assert.ok(
      /worktree|orchestrator|single-writer|#1486|#2661/i.test(step),
      'update_roadmap must document the contract that justifies the gate'
    );
  });
});

// ─── Handler-level: idempotence + multi-plan sync (use_worktrees: false case) ─

describe('bug #2661: roadmap update-plan-progress handler (use_worktrees: false)', () => {
  let tmpDir;
  beforeEach(() => { tmpDir = createTempProject('gsd-2661-'); });
  afterEach(() => { cleanup(tmpDir); });

  test('three parallel SUMMARY.md files produce three [x] plan checkboxes', () => {
    writeRoadmap(tmpDir, THREE_PLAN_ROADMAP);
    seedPhase(tmpDir, 1, ['01-01', '01-02', '01-03'], ['01-01', '01-02', '01-03']);

    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, `handler failed: ${result.error}`);

    const roadmap = readRoadmap(tmpDir);
    assert.ok(roadmap.includes('[x] 01-01-PLAN.md'), 'plan 01-01 should be checked');
    assert.ok(roadmap.includes('[x] 01-02-PLAN.md'), 'plan 01-02 should be checked');
    assert.ok(roadmap.includes('[x] 01-03-PLAN.md'), 'plan 01-03 should be checked');
    assert.ok(roadmap.includes('3/3'), 'progress row should reflect 3/3');
  });

  test('handler is idempotent — second call produces identical content', () => {
    writeRoadmap(tmpDir, THREE_PLAN_ROADMAP);
    seedPhase(tmpDir, 1, ['01-01', '01-02', '01-03'], ['01-01', '01-02', '01-03']);

    const first = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(first.success, first.error);
    const afterFirst = readRoadmap(tmpDir);

    const second = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(second.success, second.error);
    const afterSecond = readRoadmap(tmpDir);

    assert.strictEqual(afterSecond, afterFirst,
      'repeated invocation must not mutate ROADMAP.md further (idempotent)');
  });

  test('partial completion: only plans with SUMMARY.md get [x]', () => {
    writeRoadmap(tmpDir, THREE_PLAN_ROADMAP);
    // Only plan 01-02 has a SUMMARY.md
    seedPhase(tmpDir, 1, ['01-01', '01-02', '01-03'], ['01-02']);

    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, result.error);

    const roadmap = readRoadmap(tmpDir);
    assert.ok(roadmap.includes('[ ] 01-01-PLAN.md'), 'plan 01-01 should remain unchecked');
    assert.ok(roadmap.includes('[x] 01-02-PLAN.md'), 'plan 01-02 should be checked');
    assert.ok(roadmap.includes('[ ] 01-03-PLAN.md'), 'plan 01-03 should remain unchecked');
    assert.ok(roadmap.includes('1/3'), 'progress row should reflect 1/3');
  });

  test('lockfile contention: concurrent handler invocations within a single tree do not corrupt ROADMAP.md', async () => {
    // Scope: lockfile only serializes within a single working tree. Cross-worktree
    // serialization is enforced by the workflow gate (worktree mode never calls
    // this handler from execute-plan.md), not by the lockfile.
    writeRoadmap(tmpDir, THREE_PLAN_ROADMAP);
    seedPhase(tmpDir, 1, ['01-01', '01-02', '01-03'], ['01-01', '01-02', '01-03']);

    const invocations = Array.from({ length: 3 }, () =>
      new Promise((resolve) => {
        const r = runGsdTools('roadmap update-plan-progress 1', tmpDir);
        resolve(r);
      })
    );
    const results = await Promise.all(invocations);

    for (const r of results) {
      assert.ok(r.success, `concurrent handler invocation failed: ${r.error}`);
    }

    const roadmap = readRoadmap(tmpDir);
    // Structural integrity: each checkbox appears exactly once, progress row intact.
    for (const id of ['01-01', '01-02', '01-03']) {
      const occurrences = roadmap.split(`[x] ${id}-PLAN.md`).length - 1;
      assert.strictEqual(occurrences, 1,
        `plan ${id} checkbox should appear exactly once (got ${occurrences})`);
    }
    assert.ok(roadmap.includes('3/3'), 'progress row should reflect 3/3 after concurrent runs');
    // Lockfile should have been cleaned up after the final release.
    assert.ok(
      !fs.existsSync(path.join(tmpDir, '.planning', 'ROADMAP.md.lock')),
      'ROADMAP.md.lock should be released after concurrent invocations settle'
    );
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3599-roadmap-get-phase-project-code-prefix.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3599-roadmap-get-phase-project-code-prefix (consolidation epic #1969 B2 #1971)", () => {
/**
 * Bug #3599: roadmap.get-phase no longer matches custom phase IDs with
 * project-code prefixes like `PROJ-42`.
 *
 * `phaseMarkdownRegexSource(phaseNum)` in gsd-core/bin/lib/core.cjs
 * (and its SDK twin in sdk/src/query/roadmap-update-plan-progress.ts) strips
 * the `PROJ-` prefix before building the padding-tolerant numeric regex.
 * Result: `roadmap get-phase PROJ-42` produces a regex of `0*42`, which
 * matches `### Phase 42:` instead of (or in addition to) the intended
 * `### Phase PROJ-42:`. The function's own docstring promises a fallback to
 * `escapeRegex(phaseNum)` for non-numeric custom IDs, but that branch is
 * unreachable for project-code-prefixed numeric IDs.
 *
 * Fix: the emitted regex must match BOTH the stripped numeric form (so
 * `CK-01-name` directory inputs still resolve to `Phase 1:` in prose, the
 * #3537 contract) AND the full prefixed form (so `PROJ-42` resolves to
 * `Phase PROJ-42:`).
 */

'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

function writeRoadmap(tmpDir, body) {
  fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), body);
}

function writeState(tmpDir, version) {
  fs.writeFileSync(
    path.join(tmpDir, '.planning', 'STATE.md'),
    `---\nmilestone: ${version}\n---\n`,
  );
}

describe('bug #3599: roadmap get-phase preserves project-code prefix in lookup', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('bug-3599-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('finds ### Phase PROJ-42: when queried as PROJ-42', () => {
    writeState(tmpDir, 'v1.0.0');
    writeRoadmap(
      tmpDir,
      [
        '# Roadmap',
        '',
        '## Current Milestone: v1.0.0 - Test',
        '',
        '### Phase PROJ-42: Custom phase',
        '**Goal:** Verify project-code-prefixed lookup',
        '',
      ].join('\n'),
    );

    const result = runGsdTools('roadmap get-phase PROJ-42 --json', tmpDir);
    assert.ok(result.success, `command failed: ${result.error || result.output}`);

    const payload = JSON.parse(result.output);
    assert.strictEqual(payload.found, true, `expected found=true, got: ${result.output}`);
    assert.strictEqual(payload.phase_name, 'Custom phase');
    assert.strictEqual(payload.goal, 'Verify project-code-prefixed lookup');
  });

  test('bare numeric prefers a bare sibling over a prefixed one (#3599 anti-steal, updated for #2114)', () => {
    // #3599's real guard is anti-STEALING: when BOTH a bare `Phase 42:` and a
    // distinct prefixed `Phase PROJ-42:` exist, a bare `42` query must resolve
    // the BARE one — the numeric source is tried before the prefix-tolerant
    // fallback, so a bare query never steals a distinct prefixed sibling.
    // (Since #2114/#2121, a bare query DOES resolve a *drifted-only* prefixed
    // heading when no bare sibling exists — see the bug #2114 block below.)
    writeState(tmpDir, 'v1.0.0');
    writeRoadmap(
      tmpDir,
      [
        '# Roadmap',
        '',
        '## Current Milestone: v1.0.0 - Test',
        '',
        '### Phase 42: Bare',
        '**Goal:** Canonical bare heading',
        '',
        '### Phase PROJ-42: Prefixed',
        '**Goal:** Distinct prefixed sibling',
        '',
      ].join('\n'),
    );

    const result = runGsdTools('roadmap get-phase 42 --json', tmpDir);
    assert.ok(result.success);
    const payload = JSON.parse(result.output);
    assert.strictEqual(payload.found, true, `expected found=true, got: ${result.output}`);
    assert.strictEqual(
      payload.phase_name,
      'Bare',
      `bare '42' must resolve the bare 'Phase 42:', not steal 'Phase PROJ-42:'; got ${result.output}`,
    );
  });

  test('preserves #3537 contract: CK-01 directory form resolves to Phase 1 prose', () => {
    // Existing contract: phase directory names like `CK-01-name` carry the
    // project_code prefix and a zero-padded number, but ROADMAP prose is
    // typically un-padded (`### Phase 1:`). The padding-tolerant lookup must
    // still bridge those two surfaces.
    writeState(tmpDir, 'v1.0.0');
    writeRoadmap(
      tmpDir,
      [
        '# Roadmap',
        '',
        '## Current Milestone: v1.0.0 - Test',
        '',
        '### Phase 1: Numeric prose',
        '**Goal:** #3537 contract — CK-01 dir → Phase 1 prose',
        '',
      ].join('\n'),
    );

    const result = runGsdTools('roadmap get-phase CK-01 --json', tmpDir);
    assert.ok(result.success);
    const payload = JSON.parse(result.output);
    assert.strictEqual(
      payload.found,
      true,
      `CK-01 must still resolve to 'Phase 1:' prose (#3537 contract); got ${result.output}`,
    );
    assert.strictEqual(payload.phase_name, 'Numeric prose');
  });

  test('finds the right phase when both prefixed and bare forms coexist', () => {
    // Disambiguation test: a roadmap that contains BOTH `### Phase 42:` and
    // `### Phase PROJ-42:` must resolve each query to its specific match.
    writeState(tmpDir, 'v1.0.0');
    writeRoadmap(
      tmpDir,
      [
        '# Roadmap',
        '',
        '## Current Milestone: v1.0.0 - Test',
        '',
        '### Phase 42: Bare numeric',
        '**Goal:** Bare',
        '',
        '### Phase PROJ-42: Prefixed',
        '**Goal:** Prefixed',
        '',
      ].join('\n'),
    );

    const r42 = runGsdTools('roadmap get-phase 42 --json', tmpDir);
    const rProj = runGsdTools('roadmap get-phase PROJ-42 --json', tmpDir);

    const p42 = JSON.parse(r42.output);
    const pProj = JSON.parse(rProj.output);

    assert.strictEqual(p42.found, true);
    assert.strictEqual(p42.phase_name, 'Bare numeric');
    assert.strictEqual(p42.goal, 'Bare');

    assert.strictEqual(pProj.found, true);
    assert.strictEqual(pProj.phase_name, 'Prefixed');
    assert.strictEqual(pProj.goal, 'Prefixed');
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/enh-2447-roadmap-wave-deps.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:enh-2447-roadmap-wave-deps (consolidation epic #1969 B2 #1971)", () => {
'use strict';

// allow-test-rule: source-text-is-the-product (see #2447)
// Reads .md/.json/.yml product files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * Tests for ROADMAP wave dependency surfacing (#2447).
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

const PLAN_TEMPLATE = (wave, truths = []) => `---
phase: "1"
plan: "01-0${wave}"
type: standard
wave: ${wave}
depends_on: []
files_modified: []
autonomous: true
requirements: []
must_haves:
  truths:
${truths.map(t => `    - ${t}`).join('\n') || '    - (none)'}
  artifacts: []
  key_links: []
---

<objective>
Plan ${wave} objective
</objective>
`;

function makePlanProject(files = {}) {
  const dir = createTempProject();
  fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), '');
  fs.mkdirSync(path.join(dir, '.planning', 'phases', '01-foundation'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

describe('bug #2114: roadmap get-phase resolves drifted prefixed headings by bare number', () => {
  let tmpDir;

  beforeEach(() => { tmpDir = createTempProject('bug-2114-'); });
  afterEach(() => { cleanup(tmpDir); });

  test('bare-number query resolves a drifted project-code-prefixed heading', () => {
    // Before the fix, bare `29` did NOT match `### Phase AB-29:` from the CLI
    // (2-source lookup), even though getRoadmapPhaseInternal (init.phase-op) did
    // — the #2114 divergence. Now all three resolvers share the 3-source list.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      '---\nmilestone: v1.0.0\n---\n# State\n\n**Status:** In progress\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap',
        '',
        '## Current Milestone: v1.0.0 - Test',
        '',
        '### Phase 30: Plain',
        '**Goal:** Canonical bare heading',
        '',
        '### Phase AB-29: Prefixed',
        '**Goal:** Drifted prefixed heading',
        '',
      ].join('\n'),
    );

    const resultAB29 = runGsdTools('roadmap get-phase 29 --json', tmpDir);
    assert.ok(resultAB29.success, `command failed: ${resultAB29.error || resultAB29.output}`);
    const payloadAB29 = JSON.parse(resultAB29.output);
    assert.strictEqual(payloadAB29.found, true, `expected found=true for drifted AB-29, got: ${resultAB29.output}`);
    assert.strictEqual(payloadAB29.phase_name, 'Prefixed');
    assert.strictEqual(payloadAB29.goal, 'Drifted prefixed heading');

    // The canonical bare heading still resolves.
    const result30 = runGsdTools('roadmap get-phase 30 --json', tmpDir);
    assert.ok(result30.success);
    const payload30 = JSON.parse(result30.output);
    assert.strictEqual(payload30.found, true);
    assert.strictEqual(payload30.phase_name, 'Plain');
  });

  test('project-code-prefixed checklist-only entry surfaces malformed_roadmap for both query forms', () => {
    // #2121/#2114 route all three resolvers through the shared 3-source lookup. A
    // `**Phase PROJ-42:**` summary line with no matching `### Phase PROJ-42:` detail heading
    // is a malformed ROADMAP. Before the consolidation this project-code-prefixed checklist
    // was reported as a silent `{found:false}` for BOTH query forms — the prefixed pass
    // discarded its malformed candidate, and the bare pass could not match the `PROJ-` prefix
    // at all. The unified lookup newly surfaces the malformed_roadmap diagnostic for both, so
    // this test fails on the prior silent-empty behavior for the prefixed AND the bare form.
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      [
        '# Roadmap v1.0',
        '',
        '## Phases',
        '',
        '- [ ] **Phase PROJ-42: Checklist only, no header**',
        '',
      ].join('\n'),
    );

    const prefixed = runGsdTools('roadmap get-phase PROJ-42 --json', tmpDir);
    assert.ok(prefixed.success, `command failed: ${prefixed.error || prefixed.output}`);
    const pPayload = JSON.parse(prefixed.output);
    assert.strictEqual(pPayload.found, false, 'malformed roadmap: phase must not be found');
    assert.strictEqual(pPayload.error, 'malformed_roadmap', 'prefixed query must surface malformed_roadmap');
    assert.ok(pPayload.message.includes('missing'), 'message must explain the missing detail section');

    // Parity: the bare numeric form yields the same diagnostic against the same fixture.
    const bare = runGsdTools('roadmap get-phase 42 --json', tmpDir);
    assert.ok(bare.success, `command failed: ${bare.error || bare.output}`);
    assert.strictEqual(JSON.parse(bare.output).error, 'malformed_roadmap', 'bare query surfaces the same diagnostic');
  });
});

describe('roadmap annotate-dependencies', () => {
  let tmpDir;

  afterEach(() => cleanup(tmpDir));

  test('inserts wave headers for multi-wave plan set', () => {
    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': `# Roadmap

### Phase 1: Foundation
**Goal:** Set up project
**Plans:** 2 plans

Plans:
- [ ] 01-01-PLAN.md — Set up DB
- [ ] 01-02-PLAN.md — Build API
`,
      '.planning/phases/01-foundation/01-01-PLAN.md': PLAN_TEMPLATE(1, ['DB schema is correct']),
      '.planning/phases/01-foundation/01-02-PLAN.md': PLAN_TEMPLATE(2, ['API returns 200']),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true);
    assert.strictEqual(out.waves, 2);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('**Wave 1**'), 'Wave 1 header present');
    assert.ok(roadmap.includes('**Wave 2**'), 'Wave 2 header present');
    assert.ok(roadmap.includes('blocked on Wave 1'), 'Wave 2 blocked-on note present');
  });

  test('does not insert wave headers for single-wave plan set', () => {
    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': `# Roadmap

### Phase 1: Foundation
**Goal:** Set up project
**Plans:** 2 plans

Plans:
- [ ] 01-01-PLAN.md — Set up DB
- [ ] 01-02-PLAN.md — Build API
`,
      '.planning/phases/01-foundation/01-01-PLAN.md': PLAN_TEMPLATE(1, ['DB schema is correct']),
      '.planning/phases/01-foundation/01-02-PLAN.md': PLAN_TEMPLATE(1, ['API returns 200']),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(!roadmap.includes('**Wave 1**'), 'no Wave header for single-wave set');
    assert.ok(!roadmap.includes('blocked on'), 'no blocked-on note for single wave');
  });

  test('surfaces cross-cutting constraints when truths appear in 2+ plans', () => {
    const sharedTruth = 'All endpoints require auth';
    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': `# Roadmap

### Phase 1: Foundation
**Goal:** Set up project
**Plans:** 2 plans

Plans:
- [ ] 01-01-PLAN.md — Set up DB
- [ ] 01-02-PLAN.md — Build API
`,
      '.planning/phases/01-foundation/01-01-PLAN.md': PLAN_TEMPLATE(1, [sharedTruth, 'DB schema is correct']),
      '.planning/phases/01-foundation/01-02-PLAN.md': PLAN_TEMPLATE(2, [sharedTruth, 'API returns 200']),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.cross_cutting_constraints, 1);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('Cross-cutting constraints:'), 'constraints subsection present');
    assert.ok(roadmap.includes(sharedTruth), 'shared truth listed');
  });

  test('#1154: surfaces a cross-cutting backstop (object-form) truth by its statement, not dropped', () => {
    // An object-form backstop truth `{ statement, verification: backstop }` (the #1154 non-inferable
    // marker on must_haves.truths) shared across 2 plans must be coerced by its `statement` — the
    // Hyrum backward-compat guard: a truth-reader must tolerate the new object form, never drop it.
    const backstopTruth = 'statement: Adjacent touching intervals merge\n      verification: backstop';
    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': `# Roadmap

### Phase 1: Foundation
**Goal:** Set up project
**Plans:** 2 plans

Plans:
- [ ] 01-01-PLAN.md — Set up DB
- [ ] 01-02-PLAN.md — Build API
`,
      '.planning/phases/01-foundation/01-01-PLAN.md': PLAN_TEMPLATE(1, [backstopTruth, 'DB schema is correct']),
      '.planning/phases/01-foundation/01-02-PLAN.md': PLAN_TEMPLATE(2, [backstopTruth, 'API returns 200']),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.cross_cutting_constraints, 1, 'the shared backstop truth is surfaced, not dropped');
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('Adjacent touching intervals merge'), 'surfaced by its statement text, not [object Object]');
  });

  test('does not surface constraints that appear in only one plan', () => {
    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': `# Roadmap

### Phase 1: Foundation
**Goal:** Set up project
**Plans:** 2 plans

Plans:
- [ ] 01-01-PLAN.md — Set up DB
- [ ] 01-02-PLAN.md — Build API
`,
      '.planning/phases/01-foundation/01-01-PLAN.md': PLAN_TEMPLATE(1, ['Only in plan 1']),
      '.planning/phases/01-foundation/01-02-PLAN.md': PLAN_TEMPLATE(2, ['Only in plan 2']),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.cross_cutting_constraints, 0);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(!roadmap.includes('Cross-cutting constraints:'), 'no constraints section when none are cross-cutting');
  });

  test('is idempotent — running twice does not double-insert wave headers', () => {
    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': `# Roadmap

### Phase 1: Foundation
**Goal:** Set up project
**Plans:** 2 plans

Plans:
- [ ] 01-01-PLAN.md — Set up DB
- [ ] 01-02-PLAN.md — Build API
`,
      '.planning/phases/01-foundation/01-01-PLAN.md': PLAN_TEMPLATE(1),
      '.planning/phases/01-foundation/01-02-PLAN.md': PLAN_TEMPLATE(2),
    });

    runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    const secondResult = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(secondResult.success);

    const out = JSON.parse(secondResult.output);
    assert.strictEqual(out.updated, false, 'second run should be no-op');

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const waveMatches = roadmap.match(/\*\*Wave \d+\*\*/g) || [];
    assert.strictEqual(waveMatches.length, 2, 'exactly 2 wave headers (not doubled)');
  });

  describe('#5321: re-annotation after replan', () => {
    const ROADMAP4 = `# Roadmap

### Phase 1: Foundation
**Goal:** Set up project
**Plans:** 4 plans

Plans:
- [ ] 01-01-PLAN.md — One
- [ ] 01-02-PLAN.md — Two
- [ ] 01-03-PLAN.md — Three
- [ ] 01-04-PLAN.md — Four

### Phase 2: Next
**Goal:** Later
`;
    // Generated constraints block followed by a hand-written checklist bullet.
    const ROADMAP_GEN_HAND_BULLET = ROADMAP4.replace(
      '- [ ] 01-04-PLAN.md — Four\n',
      '- [ ] 01-04-PLAN.md — Four\n\n**Cross-cutting constraints:** <!-- gsd:generated -->\n- Shared rule\n\n- [ ] confirm with design\n',
    );
    const planPath = (n) => path.join('.planning', 'phases', '01-foundation', `01-0${n}-PLAN.md`);
    const roadmapFile = () => path.join(tmpDir, '.planning', 'ROADMAP.md');
    const makeFour = (waves, truths = [[], [], [], []], roadmap = ROADMAP4) => makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      ...Object.fromEntries(waves.map((w, i) => [planPath(i + 1), PLAN_TEMPLATE(w, truths[i])])),
    });
    const setPlan = (n, wave, truths = []) =>
      fs.writeFileSync(path.join(tmpDir, planPath(n)), PLAN_TEMPLATE(wave, truths), 'utf-8');
    const run = () => {
      const r = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
      assert.ok(r.success, `Command failed: ${r.error}`);
      return JSON.parse(r.output);
    };

    test('replanned wave change is regrouped without duplicate headers', () => {
      tmpDir = makeFour([1, 2, 3, 3]);
      run();
      setPlan(4, 4);
      const out = run();
      assert.strictEqual(out.updated, true);
      const roadmap = fs.readFileSync(roadmapFile(), 'utf-8');
      assert.strictEqual((roadmap.match(/\*\*Wave \d+\*\*/g) || []).length, 4, 'one header per new wave');
      assert.ok(
        roadmap.includes(
          '**Wave 3** *(blocked on Wave 2 completion)*\n- [ ] 01-03-PLAN.md — Three\n\n' +
          '**Wave 4** *(blocked on Wave 3 completion)*\n- [ ] 01-04-PLAN.md — Four\n',
        ),
        'plans grouped under new waves',
      );
      assert.strictEqual((roadmap.match(/### Phase 2: Next/g) || []).length, 1, 'next phase intact');
      assert.strictEqual(run().updated, false, 'immediate re-run is a no-op');
      assert.strictEqual(fs.readFileSync(roadmapFile(), 'utf-8'), roadmap);
    });

    test('immediate re-run is byte-identical and reports updated:false', () => {
      tmpDir = makeFour([1, 2, 3, 3], [['Shared rule'], ['Shared rule'], [], []]);
      run();
      setPlan(4, 4);
      run();
      const before = fs.readFileSync(roadmapFile(), 'utf-8');
      const out = run();
      assert.strictEqual(out.updated, false);
      assert.strictEqual(fs.readFileSync(roadmapFile(), 'utf-8'), before);
    });

    test('collapsing to a single wave removes the old wave headers', () => {
      tmpDir = makeFour([1, 2, 3, 3]);
      run();
      for (const n of [1, 2, 3, 4]) setPlan(n, 1);
      const out = run();
      assert.strictEqual(out.updated, true);
      const roadmap = fs.readFileSync(roadmapFile(), 'utf-8');
      assert.ok(!/\*\*Wave \d+\*\*/.test(roadmap), 'no wave headers remain');
      assert.ok(!roadmap.includes('blocked on'), 'no blocked-on notes remain');
      assert.strictEqual((roadmap.match(/- \[ \] 01-0\d-PLAN\.md/g) || []).length, 4, 'all 4 plans kept');
      assert.strictEqual(run().updated, false, 'immediate re-run is a no-op');
      assert.strictEqual(fs.readFileSync(roadmapFile(), 'utf-8'), roadmap);
    });

    test('CRLF ROADMAP.md re-annotates cleanly (platformWriteSync normalizes .md to LF)', () => {
      tmpDir = makeFour([1, 2, 3, 3], undefined, ROADMAP4.replace(/\n/g, '\r\n'));
      run();
      setPlan(4, 4);
      run();
      const roadmap = fs.readFileSync(roadmapFile(), 'utf-8');
      assert.strictEqual((roadmap.match(/\*\*Wave \d+\*\*/g) || []).length, 4);
      assert.ok(!roadmap.includes('\r'), 'no stray CR');
      assert.ok(!roadmap.includes('\n\n\n'), 'no duplicate blank lines');
    });

    for (const truth of ['[Invariant] x', '[ ] x', '[x] x']) {
      test(`bracket-leading truth "${truth}" round-trips and stays out of the plan list`, () => {
        const q = JSON.stringify(truth); // unquoted leading `[` is a YAML flow sequence
        tmpDir = makeFour([1, 1, 2, 2], [[q], [q], ['Solo A'], ['Solo B']]);
        run();
        const first = fs.readFileSync(roadmapFile(), 'utf-8');
        assert.ok(first.includes(`- ${truth}`), 'constraint bullet emitted');
        const out = run();
        assert.strictEqual(out.updated, false);
        assert.strictEqual(fs.readFileSync(roadmapFile(), 'utf-8'), first);
        const wave1 = first.split('**Wave 2**')[0];
        assert.ok(!wave1.includes(`- ${truth}`), 'constraint not injected into Wave 1');
      });
    }

    test('prose starting with **Wave N** after the checklist is preserved', () => {
      const roadmap = ROADMAP4.replace(
        '- [ ] 01-04-PLAN.md — Four\n',
        '- [ ] 01-04-PLAN.md — Four\n**Wave 9** is deferred\n',
      );
      tmpDir = makeFour([1, 2, 3, 3], undefined, roadmap);
      run();
      run();
      assert.ok(fs.readFileSync(roadmapFile(), 'utf-8').includes('**Wave 9** is deferred'));
    });

    test('standalone **Wave N** heading followed by prose is preserved', () => {
      const roadmap = ROADMAP4.replace(
        '- [ ] 01-04-PLAN.md — Four\n',
        '- [ ] 01-04-PLAN.md — Four\n**Wave 9**\n\nsome prose\n',
      );
      tmpDir = makeFour([1, 2, 3, 3], undefined, roadmap);
      run();
      run();
      assert.ok(fs.readFileSync(roadmapFile(), 'utf-8').includes('**Wave 9**\n\nsome prose'));
    });

    test('bullets directly under a generated constraints heading are machine-owned and regenerated (m1)', () => {
      tmpDir = makeFour([1, 1, 2, 2], [['Shared rule'], ['Shared rule'], ['Solo A'], ['Solo B']]);
      run();
      const rp = roadmapFile();
      fs.writeFileSync(rp, fs.readFileSync(rp, 'utf-8').replace('- Shared rule\n', '- Shared rule\n- my note\n'), 'utf-8');
      assert.ok(fs.readFileSync(rp, 'utf-8').includes('- my note'), 'fixture edit landed');
      run();
      const after = fs.readFileSync(rp, 'utf-8');
      assert.ok(!after.includes('my note'), 'contiguous bullet is regenerated away');
      assert.ok(
        after.includes('**Cross-cutting constraints:** <!-- gsd:generated -->\n- Shared rule\n'),
        'generated block is re-emitted',
      );
    });

    test('user bullet after a generated constraints block survives re-runs', () => {
      tmpDir = makeFour([1, 1, 2, 2], [['Shared rule'], ['Shared rule'], ['Solo A'], ['Solo B']]);
      run();
      const rp = roadmapFile();
      fs.writeFileSync(rp, fs.readFileSync(rp, 'utf-8').replace('- Shared rule\n', '- Shared rule\n\n- foo\n'), 'utf-8');
      run();
      const first = fs.readFileSync(rp, 'utf-8');
      assert.ok(first.includes('- Shared rule\n\n- foo\n'), 'user bullet kept after blank separator');
      const out = run();
      assert.strictEqual(out.updated, false);
      assert.strictEqual(fs.readFileSync(rp, 'utf-8'), first);
    });

    const runWithStderr = (...extra) => {
      const r = runGsdToolsCaptured(['roadmap', 'annotate-dependencies', '1', ...extra], tmpDir);
      assert.strictEqual(r.exitCode, 0, r.stderr);
      return r;
    };

    test('a hand-written bullet dropped under the generated heading is reported in the JSON (m3)', () => {
      tmpDir = makeFour([1, 1, 2, 2], [['Shared rule'], ['Shared rule'], ['Solo A'], ['Solo B']]);
      run();
      const rp = roadmapFile();
      fs.writeFileSync(rp, fs.readFileSync(rp, 'utf-8').replace('- Shared rule\n', '- Shared rule\n- my note\n'), 'utf-8');
      assert.deepStrictEqual(run().dropped_generated_constraints, ['my note']);
      assert.ok(!fs.readFileSync(rp, 'utf-8').includes('my note'));
      assert.ok(!('dropped_generated_constraints' in run()), 'quiet once the bullet is gone');
    });

    test('dropping the generated block keeps the blank line that separates user bullets below it', () => {
      const gen = '\n**Cross-cutting constraints:** <!-- gsd:generated -->\n- Shared\n\n';
      const roadmap = ROADMAP4.replace('- [ ] 01-04-PLAN.md — Four\n', `- [ ] 01-04-PLAN.md — Four\n${gen}- my note\n`);
      tmpDir = makeFour([1, 1, 2, 2], [['A'], ['B'], ['C'], ['D']], roadmap);
      run();
      assert.ok(fs.readFileSync(roadmapFile(), 'utf-8').includes('- [ ] 01-04-PLAN.md — Four\n\n- my note\n'));
    });

    test('a hand-written checklist bullet after the generated block does not stall annotation', () => {
      const roadmap = ROADMAP_GEN_HAND_BULLET;
      tmpDir = makeFour([1, 2, 3, 3], [['Shared rule'], ['Shared rule'], [], []], roadmap);
      const out = run();
      assert.ok(!out.skipped);
      assert.ok(fs.readFileSync(roadmapFile(), 'utf-8').includes('- [ ] confirm with design'));
    });

    test('a blank line after the Plans: header or between plan rows still annotates (pre-#5321 layouts)', () => {
      for (const roadmap of [
        ROADMAP4.replace('Plans:\n', 'Plans:\n\n'),
        ROADMAP4.replace('- [ ] 01-02-PLAN.md', '\n- [ ] 01-02-PLAN.md'),
      ]) {
        tmpDir = makeFour([1, 2, 3, 4], [['A'], ['B'], ['C'], ['D']], roadmap);
        const out = run();
        assert.strictEqual(out.updated, true);
        assert.ok(!out.skipped);
        assert.ok(fs.readFileSync(roadmapFile(), 'utf-8').includes('**Wave 2** *(blocked on Wave 1 completion)*'));
      }
    });

    describe('legacy constraints block (no trailing blank line)', () => {
      const legacy = (truths) => ROADMAP4.replace(
        '- [ ] 01-04-PLAN.md — Four\n',
        `- [ ] 01-04-PLAN.md — Four\n\n**Cross-cutting constraints:**\n${truths.map(t => `- ${t}\n`).join('')}`,
      );
      test('keeps a user bullet that is not a current shared truth', () => {
        tmpDir = makeFour([1, 1, 2, 2], [['Shared rule'], ['Shared rule'], ['Solo A'], ['Solo B']],
          legacy(['Shared rule', 'user note']));
        run();
        const first = fs.readFileSync(roadmapFile(), 'utf-8');
        assert.strictEqual((first.match(/- Shared rule/g) || []).length, 1, 'generated bullet not duplicated');
        assert.ok(first.includes('- user note'), 'user bullet kept');
        assert.ok(first.indexOf('- user note') > first.indexOf('- Shared rule'), 'kept after generated block');
        assert.strictEqual(run().updated, false);
        assert.strictEqual(fs.readFileSync(roadmapFile(), 'utf-8'), first);
      });
      test('keeps a user bullet when no truths are shared any more', () => {
        tmpDir = makeFour([1, 2, 3, 4], [['A'], ['B'], ['C'], ['D']], legacy(['user note']));
        run();
        const first = fs.readFileSync(roadmapFile(), 'utf-8');
        assert.ok(first.includes('- user note'), 'user bullet kept');
        assert.ok(!first.includes('**Cross-cutting constraints:**'), 'legacy heading removed');
        assert.strictEqual(run().updated, false);
        assert.strictEqual(fs.readFileSync(roadmapFile(), 'utf-8'), first);
      });
    });

    test('legacy bullets equal to a current plan truth are regenerated; others are kept and reported (M3)', () => {
      const legacy = ROADMAP4.replace(
        '- [ ] 01-04-PLAN.md — Four\n',
        '- [ ] 01-04-PLAN.md — Four\n\n**Cross-cutting constraints:**\n- Old rule\n- user note\n',
      );
      tmpDir = makeFour([1, 1, 2, 2], [['Old rule'], [], ['Solo A'], ['Solo B']], legacy);
      const out = run();
      const roadmap = fs.readFileSync(roadmapFile(), 'utf-8');
      assert.ok(!roadmap.includes('- Old rule'), 'bullet matching a current plan truth is dropped');
      assert.ok(roadmap.includes('- user note'), 'unknown bullet kept');
      assert.deepStrictEqual(out.stale_legacy_constraints, ['user note']);
    });

    test('no stale_legacy_constraints key when nothing legacy was kept', () => {
      tmpDir = makeFour([1, 1, 2, 2], [['Shared rule'], ['Shared rule'], [], []]);
      assert.ok(!('stale_legacy_constraints' in run()));
    });

    test('indented detail line before a later plan row skips instead of orphaning it (m1)', () => {
      const roadmap = ROADMAP4.replace(
        '- [ ] 01-01-PLAN.md — One\n',
        '- [ ] 01-01-PLAN.md — One\n  - detail line\n',
      );
      tmpDir = makeFour([1, 2, 3, 3], undefined, roadmap);
      const out = run();
      assert.strictEqual(out.updated, false);
      assert.strictEqual(out.skipped, 'unrecognised_checklist_row');
      assert.strictEqual(fs.readFileSync(roadmapFile(), 'utf-8'), roadmap);
    });

    test('a checklist in a later section is not mistaken for a stranded plan row (m1)', () => {
      const roadmap = ROADMAP4.replace(
        '- [ ] 01-04-PLAN.md — Four\n',
        '- [ ] 01-04-PLAN.md — Four\n\n**Success Criteria:**\n- [ ] ships\n',
      );
      tmpDir = makeFour([1, 2, 3, 3], undefined, roadmap);
      const out = run();
      assert.strictEqual(out.updated, true);
      assert.ok(!out.skipped);
      assert.ok(fs.readFileSync(roadmapFile(), 'utf-8').includes('**Success Criteria:**\n- [ ] ships'));
    });

    test('property: any replan regroups waves, keeps every plan once, and re-runs idempotently (M2)', (t) => {
      const fc = require('./helpers/fast-check-setup.cjs');
      const waves = fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 4, maxLength: 4 });
      const truth = fc.array(fc.constantFrom('Shared rule', 'Other rule', 'Solo'), { maxLength: 2 });
      const dirs = [];
      t.after(() => dirs.forEach(cleanup));
      fc.assert(fc.property(waves, waves, fc.array(truth, { minLength: 4, maxLength: 4 }), (before, after, truths) => {
        tmpDir = makeFour(before, truths);
        dirs.push(tmpDir);
        run();
        after.forEach((w, i) => setPlan(i + 1, w, truths[i]));
        run();
        const first = fs.readFileSync(roadmapFile(), 'utf-8');
        const distinct = [...new Set(after)].sort((a, b) => a - b);
        const headers = (first.match(/\*\*Wave (\d+)\*\*/g) || []).map(h => Number(h.match(/\d+/)[0]));
        assert.deepStrictEqual(headers, distinct.length > 1 ? distinct : []);
        for (let n = 1; n <= 4; n++) {
          assert.strictEqual((first.match(new RegExp(`- \\[ \\] 01-0${n}-PLAN\\.md`, 'g')) || []).length, 1);
        }
        // every plan sits under its own wave's header
        if (distinct.length > 1) {
          after.forEach((w, i) => {
            const rest = splitLines(first);
            const at = rest.findIndex(l => l.includes(`**Wave ${w}**`));
            const end = rest.findIndex((l, j) => j > at && (l === '' || l.includes('**Wave')));
            const seg = rest.slice(at + 1, end < 0 ? undefined : end).join('\n');
            assert.ok(seg.includes(`01-0${i + 1}-PLAN.md`), `plan ${i + 1} under wave ${w}`);
          });
        }
        // PLAN_TEMPLATE writes `(none)` for a plan with no truths, so those plans share it
        const perPlan = truths.map(ts => (ts.length ? ts : ['(none)']));
        const sharedAny = perPlan.some(ts => ts.some(t => perPlan.filter(o => o.includes(t)).length >= 2));
        assert.strictEqual(first.includes('**Cross-cutting constraints:**'), sharedAny);
        const again = run();
        assert.strictEqual(again.updated, false);
        assert.strictEqual(fs.readFileSync(roadmapFile(), 'utf-8'), first);

      }), { numRuns: 25, seed: 5321 });
    });

    test('user "**Cross-cutting constraints:** keep X" header and bullets are preserved', () => {
      const roadmap = ROADMAP4.replace(
        '- [ ] 01-04-PLAN.md — Four\n',
        '- [ ] 01-04-PLAN.md — Four\n**Cross-cutting constraints:** keep X\n- user bullet\n',
      );
      tmpDir = makeFour([1, 2, 3, 3], undefined, roadmap);
      run();
      const out = fs.readFileSync(roadmapFile(), 'utf-8');
      assert.ok(out.includes('**Cross-cutting constraints:** keep X\n- user bullet'));
    });

    test('a cross-cutting constraint no longer shared is removed', () => {
      tmpDir = makeFour([1, 1, 2, 2], [['Shared rule'], ['Shared rule'], ['Solo A'], ['Solo B']]);
      run();
      assert.ok(fs.readFileSync(roadmapFile(), 'utf-8').includes('**Cross-cutting constraints:**'));
      setPlan(2, 1, ['Different rule']);
      const out = run();
      assert.strictEqual(out.updated, true);
      const roadmap = fs.readFileSync(roadmapFile(), 'utf-8');
      assert.ok(!roadmap.includes('Cross-cutting constraints'), 'section removed');
      assert.ok(!roadmap.includes('Shared rule'), 'stale constraint bullet removed');
      assert.ok(roadmap.includes('### Phase 2: Next'), 'next phase intact');
    });

    test('user constraints header coexists with a generated block and re-runs are stable', () => {
      const roadmap = ROADMAP4.replace(
        '- [ ] 01-04-PLAN.md — Four\n',
        '- [ ] 01-04-PLAN.md — Four\n\n**Cross-cutting constraints:** keep X\n- user bullet\n',
      );
      tmpDir = makeFour([1, 1, 2, 2], [['Shared rule'], ['Shared rule'], ['Solo A'], ['Solo B']], roadmap);
      run();
      const first = fs.readFileSync(roadmapFile(), 'utf-8');
      assert.ok(first.includes('**Cross-cutting constraints:** <!-- gsd:generated -->\n- Shared rule\n'), 'generated block present');
      assert.ok(first.includes('**Cross-cutting constraints:** keep X\n- user bullet'), 'user content kept');
      assert.strictEqual(run().updated, false);
      assert.strictEqual(fs.readFileSync(roadmapFile(), 'utf-8'), first);
    });

    describe('a checklist row the grammar rejects splits the list', () => {
      const split = (middle) => ROADMAP4.replace(
        '- [ ] 01-02-PLAN.md — Two\n',
        middle,
      );
      const annotate = () => {
        const r = runWithStderr();
        return { out: JSON.parse(r.stdout), stderr: r.stderr };
      };
      const cases = {
        'empty generated wave header': '\n**Wave 2** *(blocked on Wave 1 completion)*\n\n**Wave 3** *(blocked on Wave 2 completion)*\n- [ ] 01-02-PLAN.md — Two\n',
        'double-space checkbox': '- [  ] 01-02-PLAN.md — Two\n',
        'asterisk bullet': '* [ ] 01-02-PLAN.md — Two\n',
      };
      for (const [name, middle] of Object.entries(cases)) {
        test(`${name}: file untouched and the skip is reported`, () => {
          const roadmap = split(middle);
          tmpDir = makeFour([1, 2, 3, 4], [['A'], ['B'], ['C'], ['D']], roadmap);
          const { out } = annotate();
          assert.strictEqual(out.updated, false);
          assert.strictEqual(out.skipped, 'unrecognised_checklist_row');
          assert.strictEqual(fs.readFileSync(roadmapFile(), 'utf-8'), roadmap, 'ROADMAP.md byte-identical');
        });
      }

      test('the skip warning quotes the stranded row once', () => {
        tmpDir = makeFour([1, 2, 3, 4], [['A'], ['B'], ['C'], ['D']], split(cases['double-space checkbox']));
        const { stderr } = annotate();
        assert.ok(stderr.includes('unrecognised checklist row "- [  ] 01-02-PLAN.md'), stderr);
        assert.ok(!stderr.includes('""'), `row is double-quoted: ${stderr}`);
      });

      test('a hand-written checklist bullet after a dropped generated block stays out of the Plans list', () => {
        const roadmap = ROADMAP_GEN_HAND_BULLET;
        tmpDir = makeFour([1, 2, 3, 3], [['A'], ['B'], ['C'], ['D']], roadmap);
        const lines = () => splitLines(fs.readFileSync(roadmapFile(), 'utf-8'));
        const planRows = () => lines().filter(l => l.includes('-PLAN.md'));
        run();
        const rows1 = planRows();
        assert.strictEqual(run().updated, false);
        const after = lines();
        const lastPlan = after.findLastIndex(l => l.includes('-PLAN.md'));
        assert.ok(after.indexOf('- [ ] confirm with design') > lastPlan, 'bullet sits after the last plan row');
        assert.deepStrictEqual(planRows(), rows1, 'Plans list rows unchanged between runs');
      });

      test('a markdown-link bullet after the list does not block annotation', () => {
        const roadmap = ROADMAP4.replace(
          '- [ ] 01-04-PLAN.md — Four\n',
          '- [ ] 01-04-PLAN.md — Four\n- [ADR-12](https://example.com/adr-12)\n',
        );
        tmpDir = makeFour([1, 2, 3, 4], [['A'], ['B'], ['C'], ['D']], roadmap);
        const { out, stderr } = annotate();
        assert.strictEqual(out.updated, true);
        assert.strictEqual(stderr, '');
        assert.ok(fs.readFileSync(roadmapFile(), 'utf-8').includes('- [ADR-12](https://example.com/adr-12)'));
      });
    });
  });

  test('returns no-op when phase has no plans', () => {
    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': `# Roadmap\n\n### Phase 1: Foundation\n**Goal:** Set up project\n`,
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, false);
  });

  test('#2757: truths containing colons do not crash annotate-dependencies', () => {
    // Unquoted truths with colons (Rails idioms: db:seed, /foo/:id, Class::Method)
    // caused parseMustHavesBlock to return {} instead of a string, then t.trim() threw.
    const colonTruths = [
      'GET /foo/:id resolves to controller#show',
      'Class::Method is idempotent',
      '"Quoted truth with colon: inside"',
    ];
    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': `# Roadmap\n\n### Phase 1: Foundation\n**Goal:** Set up project\n**Plans:** 1 plan\n\nPlans:\n- [ ] 01-01-PLAN.md — Repro plan\n`,
      '.planning/phases/01-foundation/01-01-PLAN.md': PLAN_TEMPLATE(1, colonTruths),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command threw on colon-containing truths: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.ok(typeof out.updated === 'boolean', 'should return a valid result object');
  });

  test('#314 map-lookup: found-path uses plan wave, miss-path defaults to wave 1', () => {
    // Behavior lock for the O(1) Map swap: asserts BOTH branches of the lookup.
    // - 01-01-PLAN.md is in planData (wave 2) → checklist line must land under Wave 2.
    // - 01-99-PLAN.md is NOT in planData → null-on-miss → defaults to wave 1.
    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': `# Roadmap

### Phase 1: Foundation
**Goal:** Set up project
**Plans:** 2 plans

Plans:
- [ ] 01-01-PLAN.md — Known plan
- [ ] 01-99-PLAN.md — Unknown plan (no PLAN.md)
`,
      '.planning/phases/01-foundation/01-01-PLAN.md': PLAN_TEMPLATE(2),
      // 01-99-PLAN.md intentionally absent — simulates a checklist entry with no backing plan file
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');

    // Both waves must be present (wave 1 from the miss, wave 2 from the found entry)
    assert.ok(roadmap.includes('**Wave 1**'), 'Wave 1 header present (miss-path default)');
    assert.ok(roadmap.includes('**Wave 2**'), 'Wave 2 header present (found-path)');

    // Known plan (wave 2) must appear AFTER Wave 2 header
    const wave2Idx = roadmap.indexOf('**Wave 2**');
    const knownLineIdx = roadmap.indexOf('01-01-PLAN.md');
    assert.ok(knownLineIdx > wave2Idx, 'known plan line grouped under Wave 2');

    // Unknown plan (wave 1 default) must appear AFTER Wave 1 header and BEFORE Wave 2 header
    const wave1Idx = roadmap.indexOf('**Wave 1**');
    const unknownLineIdx = roadmap.indexOf('01-99-PLAN.md');
    assert.ok(unknownLineIdx > wave1Idx, 'unknown plan line grouped under Wave 1');
    assert.ok(unknownLineIdx < wave2Idx, 'unknown plan line appears before Wave 2 section');
  });

  test('plan-phase.md documents annotate-dependencies step', () => {
    const planPhase = fs.readFileSync(
      path.join(__dirname, '../gsd-core/workflows/plan-phase.md'), 'utf-8'
    );
    // Steps 13b and 13c live in a step file that plan-phase.md loads (#7290).
    assert.ok(planPhase.includes('plan-phase/steps/record-planning.md'), 'plan-phase.md loads step 13c');
    const step = fs.readFileSync(
      path.join(__dirname, '../gsd-core/workflows/plan-phase/steps/record-planning.md'), 'utf-8'
    );
    assert.ok(step.includes('annotate-dependencies'), 'step 13c references annotate-dependencies command');
    assert.ok(planPhase.includes('13d'), 'plan-phase.md has step 13d');
    assert.ok(step.includes('Cross-cutting constraints'), 'step 13c documents cross-cutting constraints');
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-557-details-summary-milestone-strip.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-557-details-summary-milestone-strip (consolidation epic #1969 B2 #1971)", () => {
/**
 * Bug #557: Active milestone wrapped in <details open> with version only in
 * <summary> tag + 🔄 emoji causes extractCurrentMilestone() to fall through
 * to stripShippedMilestones(), erasing the active block and making
 * roadmap.analyze return phase_count: 0 — which then triggers a premature
 * milestone_complete STATE write.
 *
 * Root cause (two miss paths in extractCurrentMilestone, core.cjs):
 * 1. sectionPattern only matches ##/### headings; version in <summary> not found.
 * 2. activeMarkerPattern does not include 🔄; only 🚧 is recognised.
 * Both misses → stripShippedMilestones() deletes the active <details open> block.
 *
 * This test will FAIL before the fix (phase_count returns 0) and PASS after.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

// ─── Fixtures ────────────────────────────────────────────────────────────────

// ROADMAP where the active milestone's version ("v1.3") appears ONLY inside
// a <summary> tag, and the in-progress marker is 🔄 (not 🚧).
// Shipped milestone v1.2 is correctly collapsed in a <details> block.
const ROADMAP_DETAILS_SUMMARY = `# Roadmap

<details>
<summary>✅ v1.2: Foundation (shipped)</summary>

### Phase 1: Bootstrap
**Goal:** Set up infrastructure

### Phase 2: Core API
**Goal:** Build REST API

</details>

<details open>
<summary>🔄 v1.3: Active Sprint</summary>

### Phase 3: Auth
**Goal:** Add authentication

### Phase 4: Dashboard
**Goal:** Build dashboard UI

</details>
`;

// STATE.md with milestone: v1.3 — version matches the <summary> tag above
const STATE_V13 = `---
gsd_state_version: 1.0
milestone: v1.3
milestone_name: Active Sprint
status: in_progress
progress:
  total_phases: 2
  completed_phases: 0
  total_plans: 0
  completed_plans: 0
  percent: 0
---

# Project State

## Current Position

Phase: 3 (Auth)
`;

// Second variant: active milestone uses the 🔄 emoji in a heading (not just
// <summary>) to confirm the activeMarkerPattern gap is also covered.
const ROADMAP_ROTATE_HEADING = `# Roadmap

<details>
<summary>✅ v2.0: Shipped (shipped)</summary>

### Phase 1: Old Phase
**Goal:** Done

</details>

## 🔄 v2.1: Active Milestone

### Phase 2: New Feature
**Goal:** Build the new feature

### Phase 3: Integration
**Goal:** Wire it all together
`;

const STATE_V21 = `---
gsd_state_version: 1.0
milestone: v2.1
milestone_name: Active Milestone
status: in_progress
---

# Project State

## Current Position

Phase: 2 (New Feature)
`;

// ─── Test suite ───────────────────────────────────────────────────────────────

describe('bug #557 — <details>/<summary> active milestone strip', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // ── Core repro: version only in <summary> tag ─────────────────────────────

  test('roadmap.analyze returns correct phase_count when active milestone uses <summary> + 🔄', () => {
    const planning = path.join(tmpDir, '.planning');
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP_DETAILS_SUMMARY, 'utf-8');
    fs.writeFileSync(path.join(planning, 'STATE.md'), STATE_V13, 'utf-8');
    fs.writeFileSync(path.join(planning, 'config.json'), '{}', 'utf-8');

    const result = runGsdTools(['roadmap', 'analyze'], tmpDir);
    assert.ok(result.success, `roadmap.analyze failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.ok(
      output.phase_count >= 2,
      `Expected phase_count >= 2 (phases 3 and 4 of v1.3); got phase_count=${output.phase_count}. ` +
      `Bug: extractCurrentMilestone() stripped the active <details open> block because ` +
      `the version "v1.3" only appears in a <summary> tag and the emoji is 🔄, not 🚧.`
    );
  });

  test('roadmap.analyze does NOT return phase_count: 0 when active milestone is in <details open>', () => {
    const planning = path.join(tmpDir, '.planning');
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP_DETAILS_SUMMARY, 'utf-8');
    fs.writeFileSync(path.join(planning, 'STATE.md'), STATE_V13, 'utf-8');
    fs.writeFileSync(path.join(planning, 'config.json'), '{}', 'utf-8');

    const result = runGsdTools(['roadmap', 'analyze'], tmpDir);
    assert.ok(result.success, `roadmap.analyze failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.notStrictEqual(
      output.phase_count,
      0,
      'phase_count must not be 0 — a zero count caused by stripping the active block ' +
      'is the direct trigger for the premature milestone_complete write.'
    );
  });

  test('roadmap get-phase returns found:true for phase in active <details open> block', () => {
    const planning = path.join(tmpDir, '.planning');
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP_DETAILS_SUMMARY, 'utf-8');
    fs.writeFileSync(path.join(planning, 'STATE.md'), STATE_V13, 'utf-8');
    fs.writeFileSync(path.join(planning, 'config.json'), '{}', 'utf-8');

    const result = runGsdTools(['roadmap', 'get-phase', '3'], tmpDir);
    assert.ok(result.success, `roadmap get-phase failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.strictEqual(
      output.found,
      true,
      `Phase 3 must be found in the active v1.3 milestone block. ` +
      `Bug: stripShippedMilestones() erased the <details open> block so the phase section was lost.`
    );
  });

  test('shipped phases in collapsed <details> are NOT visible to roadmap.analyze (strip preserved for non-active)', () => {
    const planning = path.join(tmpDir, '.planning');
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP_DETAILS_SUMMARY, 'utf-8');
    fs.writeFileSync(path.join(planning, 'STATE.md'), STATE_V13, 'utf-8');
    fs.writeFileSync(path.join(planning, 'config.json'), '{}', 'utf-8');

    const result = runGsdTools(['roadmap', 'analyze'], tmpDir);
    assert.ok(result.success, `roadmap.analyze failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const phaseNums = (output.phases || []).map(p => p.number);
    assert.ok(
      !phaseNums.includes('1') && !phaseNums.includes('2'),
      `Shipped phases 1 and 2 (from collapsed <details>) must not appear in the analyze output. ` +
      `Got phases: ${JSON.stringify(phaseNums)}`
    );
  });

  // ── 🔄 in heading (not <summary>) also recognised ────────────────────────

  test('extractCurrentMilestone recognises 🔄 in milestone heading as in-progress marker', () => {
    const planning = path.join(tmpDir, '.planning');
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP_ROTATE_HEADING, 'utf-8');
    fs.writeFileSync(path.join(planning, 'STATE.md'), STATE_V21, 'utf-8');
    fs.writeFileSync(path.join(planning, 'config.json'), '{}', 'utf-8');

    const result = runGsdTools(['roadmap', 'analyze'], tmpDir);
    assert.ok(result.success, `roadmap.analyze failed: ${result.error}`);

    const output = JSON.parse(result.output);
    assert.ok(
      output.phase_count >= 2,
      `Expected phase_count >= 2 for v2.1 with 🔄 heading; got ${output.phase_count}. ` +
      `activeMarkerPattern must include 🔄, not just 🚧.`
    );
  });

  // ── Health check W026: milestone_complete vs unstarted phases ─────────────
  // Phase 11 (#3309): this subject moved off the pre-migration 'W021' code
  // onto the new 'W026' code (the split-off half of the two-subject
  // conflation the design doc's "New codes for the two split subjects"
  // section documents) — the OTHER W021 subject, phase_id_convention
  // mismatch, kept its code.

  test('validate health emits W026 when STATE says milestone complete but ROADMAP has unstarted phases', () => {
    const planning = path.join(tmpDir, '.planning');
    // ROADMAP still has active phases in it
    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP_DETAILS_SUMMARY, 'utf-8');
    // STATE falsely says milestone complete
    fs.writeFileSync(path.join(planning, 'STATE.md'), `---
gsd_state_version: 1.0
milestone: v1.3
milestone_name: Active Sprint
status: v1.3 milestone complete
---

# Project State

## Current Position

Phase: Milestone v1.3 complete
`, 'utf-8');
    fs.writeFileSync(path.join(planning, 'config.json'), '{}', 'utf-8');

    const result = runGsdTools(['validate', 'health'], tmpDir);
    assert.ok(result.success, `validate health failed: ${result.error}`);

    const output = JSON.parse(result.output);
    const warnings = output.warnings || [];
    const w026 = warnings.find(w => w.code === 'W026');
    assert.ok(
      w026 !== undefined,
      `Expected W026 warning (milestone-status vs. roadmap-progress incoherence). ` +
      `Got warnings: ${JSON.stringify(warnings.map(w => w.code))}`
    );
    // W021/W026 independence (Phase 11, #3309 split): this fixture's subject
    // is the W026 one (milestone-complete vs. unstarted phases) — it must
    // NOT also produce a W021 (phase_id_convention mismatch, an unrelated
    // subject this config.json-less fixture never triggers).
    assert.ok(
      warnings.every(w => w.code !== 'W021'),
      `W026 fixture must not also fire W021: ${JSON.stringify(warnings.map(w => w.code))}`
    );
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-549-total-phases-overcounts-with-phase-section-heading.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-549-total-phases-overcounts-with-phase-section-heading (consolidation epic #1969 B2 #1971)", () => {
'use strict';

/**
 * Regression test for bug #549:
 * STATE.md progress.total_phases is over-counted by 1 when the ROADMAP contains
 * a non-phase section heading that happens to match the broader pattern used by
 * getMilestonePhaseFilter (e.g. `## Phase Overview:`, `## Phase Details:`).
 *
 * Root cause:
 *   buildStateFrontmatter sources total_phases from getMilestonePhaseFilter.phaseCount,
 *   which uses the looser regex `#{2,4}\s*Phase\s+([\w][\w.-]*)\s*:` to build its
 *   milestonePhaseNums set.  That pattern matches section headings like
 *   `## Phase Overview:` and `## Phase Details:`, adding non-numeric tokens
 *   ("Overview", "Details") to the set and inflating phaseCount by 1 per heading.
 *
 *   roadmap.analyze uses the stricter pattern
 *   `#{2,4}\s*Phase\s+(\d+[A-Z]?(?:\.\d+)*)\s*:\s*([^\n]+)` which requires a
 *   leading digit, so it only counts real phase headings.
 *
 *   Fix: buildStateFrontmatter (and cmdStateSync) must source total_phases from
 *   the same digit-anchored phase-heading parser as roadmap.analyze — single
 *   source of truth.
 *
 * Scenario under test:
 *   ROADMAP with 6 integer phases (01-06) + 1 inserted decimal phase (05.1) = 7
 *   phases, plus a `## Phase Overview:` section header.
 *
 *   BEFORE fix: state json / state sync report total_phases: 8 (7 + 1 spurious
 *               "Overview" token from the getMilestonePhaseFilter pattern).
 *   AFTER fix:  state json / state sync report total_phases: 7, matching
 *               roadmap.analyze.phase_count.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

// ROADMAP: 6 integer phases + 1 inserted decimal + `## Phase Overview:` section header.
// The section header must include a trailing `:` so it matches the getMilestonePhaseFilter
// broader pattern (the bug trigger).
const ROADMAP = `## Milestone v1.0: Test Milestone

## Phase Overview:

High-level narrative about the phases.

### Phase 01: Alpha
**Goal:** alpha

### Phase 02: Beta
**Goal:** beta

### Phase 03: Gamma
**Goal:** gamma

### Phase 04: Delta
**Goal:** delta

### Phase 05: Epsilon
**Goal:** epsilon

### Phase 05.1: Inserted Hotfix (INSERTED)
**Goal:** inserted hotfix

### Phase 06: Zeta
**Goal:** zeta
`;

describe('bug #549 — total_phases over-counted by non-phase section headings', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('bug-549-');
    const planning = path.join(tmpDir, '.planning');

    fs.writeFileSync(path.join(planning, 'ROADMAP.md'), ROADMAP, 'utf-8');
    fs.writeFileSync(
      path.join(planning, 'STATE.md'),
      [
        '---',
        'gsd_state_version: 1.0',
        'milestone: v1.0',
        'milestone_name: Test Milestone',
        'status: executing',
        '---',
        '',
        '# Project State',
        '',
        '## Configuration',
        'Current Phase: 1',
        'Status: Executing Phase 1',
        'Last Activity: 2026-01-01',
        '',
      ].join('\n'),
      'utf-8',
    );
    fs.writeFileSync(path.join(planning, 'config.json'), '{}', 'utf-8');

    // Create 7 phase dirs (6 integer + 1 decimal).
    const phaseDirs = [
      '01-alpha',
      '02-beta',
      '03-gamma',
      '04-delta',
      '05-epsilon',
      '05.1-inserted-hotfix',
      '06-zeta',
    ];
    for (const d of phaseDirs) {
      const dir = path.join(planning, 'phases', d);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'PLAN.md'), '# Plan\n', 'utf-8');
    }
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('state json total_phases matches roadmap.analyze phase_count (7, not 8)', () => {
    // Authoritative count from roadmap.analyze — uses the digit-anchored pattern.
    const analyzeResult = runGsdTools(['roadmap', 'analyze'], tmpDir);
    assert.ok(analyzeResult.success, `roadmap analyze failed: ${analyzeResult.error}`);
    const analyzed = JSON.parse(analyzeResult.output);

    assert.equal(
      analyzed.phase_count,
      7,
      `roadmap.analyze should count 7 phases (01-06 + 05.1), got ${analyzed.phase_count}`,
    );

    // State frontmatter must equal the authoritative count.
    const stateResult = runGsdTools(['state', 'json'], tmpDir);
    assert.ok(stateResult.success, `state json failed: ${stateResult.error}`);
    const state = JSON.parse(stateResult.output);

    assert.ok(state.progress, 'state json must return a progress block');
    assert.equal(
      state.progress.total_phases,
      7,
      `progress.total_phases must be 7 (not 8) — ## Phase Overview: section must not be counted as a phase. Got ${state.progress.total_phases}`,
    );
    assert.equal(
      state.progress.total_phases,
      analyzed.phase_count,
      `progress.total_phases (${state.progress.total_phases}) must equal roadmap.analyze.phase_count (${analyzed.phase_count})`,
    );
  });

  test('state sync total_phases matches roadmap.analyze phase_count', () => {
    // Add a Progress field to the body so cmdStateSync has something to update.
    const statePath = path.join(tmpDir, '.planning', 'STATE.md');
    const before = fs.readFileSync(statePath, 'utf-8');
    fs.writeFileSync(statePath, before.replace('Last Activity: 2026-01-01', 'Last Activity: 2026-01-01\nProgress: [░░░░░░░░░░] 0%'), 'utf-8');

    const syncResult = runGsdTools(['state', 'sync'], tmpDir);
    assert.ok(syncResult.success, `state sync failed: ${syncResult.error}`);

    // Read frontmatter via state json (authoritative JSON path).
    const stateResult = runGsdTools(['state', 'json'], tmpDir);
    assert.ok(stateResult.success, `state json after sync failed: ${stateResult.error}`);
    const state = JSON.parse(stateResult.output);

    assert.ok(state.progress, 'state json must return a progress block after sync');
    assert.equal(
      state.progress.total_phases,
      7,
      `state sync must write total_phases: 7, not 8. ## Phase Overview: must not inflate the count. Got ${state.progress.total_phases}`,
    );
  });

  test('integer-only project without decimal phase also counts correctly', () => {
    // Regression guard: the fix must not break projects with no decimal phases.
    const tmpDir2 = createTempProject('bug-549-integer-');
    try {
      const planning2 = path.join(tmpDir2, '.planning');

      // ROADMAP: 4 integer phases only + non-phase section heading.
      fs.writeFileSync(
        path.join(planning2, 'ROADMAP.md'),
        [
          '## Milestone v1.0: Simple',
          '',
          '## Phase Overview:',
          '',
          '### Phase 01: One',
          '**Goal:** one',
          '',
          '### Phase 02: Two',
          '**Goal:** two',
          '',
          '### Phase 03: Three',
          '**Goal:** three',
          '',
          '### Phase 04: Four',
          '**Goal:** four',
        ].join('\n'),
        'utf-8',
      );
      fs.writeFileSync(
        path.join(planning2, 'STATE.md'),
        '---\ngsd_state_version: 1.0\nmilestone: v1.0\nstatus: executing\n---\n\n# State\n\nStatus: Executing Phase 1\nLast Activity: 2026-01-01\n',
        'utf-8',
      );
      fs.writeFileSync(path.join(planning2, 'config.json'), '{}', 'utf-8');

      for (const d of ['01-one', '02-two', '03-three', '04-four']) {
        const dir = path.join(planning2, '.planning', 'phases', d);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'PLAN.md'), '# Plan\n', 'utf-8');
      }

      const analyzeResult = runGsdTools(['roadmap', 'analyze'], tmpDir2);
      assert.ok(analyzeResult.success, `roadmap analyze failed: ${analyzeResult.error}`);
      const analyzed = JSON.parse(analyzeResult.output);
      assert.equal(analyzed.phase_count, 4, `expected 4 phases, got ${analyzed.phase_count}`);

      const stateResult = runGsdTools(['state', 'json'], tmpDir2);
      assert.ok(stateResult.success, `state json failed: ${stateResult.error}`);
      const state = JSON.parse(stateResult.output);
      assert.ok(state.progress, 'state json must return a progress block');
      assert.equal(
        state.progress.total_phases,
        4,
        `integer-only project: total_phases must be 4, not 5. Got ${state.progress.total_phases}`,
      );
    } finally {
      cleanup(tmpDir2);
    }
  });
});
  });
}


// ────────────────────────────────────────────────────────────────────────
// Folded from tests/bug-3691-annotate-deps-plans-block-variants.test.cjs — consolidation epic #1969 (B2 #1971)
// ────────────────────────────────────────────────────────────────────────
{
  const { describe: __foldDescribe } = require('node:test');
  __foldDescribe("folded:bug-3691-annotate-deps-plans-block-variants (consolidation epic #1969 B2 #1971)", () => {
'use strict';

// allow-test-rule: source-text-is-the-product (see #3691)
// Reads .md/.json/.yml product files whose deployed text IS what the
// runtime loads — testing text content tests the deployed contract.

/**
 * Regression — issue #3691
 *
 * Two regex defects fixed in `roadmap.cjs` function `cmdRoadmapAnnotateDependencies`,
 * plus two review-cycle additions (F3 defensive guard, F4 adversarial gaps):
 *
 * Bug 1 (line ~553) — Plans-block detection regex `/(Plans:\s*\n)/i` requires no text
 *   after the colon. Headers like `Plans: 3 plans across 2 waves\n` or
 *   `**Plans:** 3 plans\n` are silently skipped and the function early-returns.
 *   Fix: `(?:^|\n)(\*{0,2}Plans\*{0,2}:[^\n]*\n)` anchors to start-of-line and
 *   accepts optional bold wrappers and any trailing text on the header line.
 *
 * Bug 3 (line ~566) — Plan-ID extraction regex `/([\w-]+?)/` excludes `.`, so
 *   decimal plan IDs like `02.3-01` are captured as `02` only, never match
 *   the planData entry, and every plan defaults to wave 1.
 *   Fix: `[\w.-]+?` includes `.` so decimal IDs are captured in full.
 *
 * Note: "Bug 2" (phase-section boundary `\d` → `\d[\d.]*`) was confirmed empirically
 *   to be a no-op: any phase heading starts with a digit, so `\d` already matches.
 *   The no-op change was dropped from the PR; this file has no Bug 2 describe block.
 *
 * Review additions:
 *   F3 — Leading-dot plan ID guard: malformed IDs like `.invalid` are rejected
 *        before planData.find() rather than silently defaulting to wave 1.
 *   F4 — Adversarial gaps: multi-decimal leading-zero IDs (001.10-PLAN.md) and
 *        bare-bold `**Plans:**` (no trailing text) are explicitly covered.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

// ---------------------------------------------------------------------------
// Shared test helpers
// ---------------------------------------------------------------------------

function makePlanProject(files = {}) {
  const dir = createTempProject();
  fs.mkdirSync(path.join(dir, '.planning', 'phases'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

/** Build a minimal PLAN.md frontmatter string */
function makePlan({ phase, plan, wave, dependsOn = [] }) {
  return [
    '---',
    `phase: "${phase}"`,
    `plan: "${plan}"`,
    'type: standard',
    `wave: ${wave}`,
    `depends_on: [${dependsOn.map(d => `"${d}"`).join(', ')}]`,
    'files_modified: []',
    'autonomous: true',
    'must_haves:',
    '  truths: []',
    '  artifacts: []',
    '  key_links: []',
    '---',
    '',
    `<objective>Plan ${plan}</objective>`,
    '',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Bug 1 — Plans-block detection: inline summary text after the colon
// ---------------------------------------------------------------------------

describe('bug #3691 — Bug 1: Plans-block detection with inline summary', () => {
  let tmpDir;
  afterEach(() => cleanup(tmpDir));

  test('Plans: N plans (inline count after colon) is detected as a Plans-block', (_t) => {
    // Pre-fix: `Plans:\s*\n` requires bare newline — fails for "Plans: 2 plans\n"
    // Post-fix: `Plans:[^\n]*\n` accepts any text after the colon
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Set up project',
      '',
      'Plans: 2 plans',
      '- [ ] 01-01-PLAN.md — Task A',
      '- [ ] 01-02-PLAN.md — Task B',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/01-foundation/01-01-PLAN.md': makePlan({ phase: '1', plan: '01-01', wave: 1 }),
      '.planning/phases/01-foundation/01-02-PLAN.md': makePlan({ phase: '1', plan: '01-02', wave: 2, dependsOn: ['01-01'] }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true,
      'Plans-block with inline summary must be detected and written');
    assert.ok(out.waves >= 1, 'at least one wave must be written');

    const written = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(written.includes('Wave'), 'wave annotation must appear in ROADMAP.md');
  });

  test('Plans: N plans across N waves (longer inline text) is detected', (_t) => {
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      'Plans: 3 plans across 2 waves',
      '- [ ] 01-01-PLAN.md — Task A',
      '- [ ] 01-02-PLAN.md — Task B',
      '- [ ] 01-03-PLAN.md — Task C',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/01-foundation/01-01-PLAN.md': makePlan({ phase: '1', plan: '01-01', wave: 1 }),
      '.planning/phases/01-foundation/01-02-PLAN.md': makePlan({ phase: '1', plan: '01-02', wave: 1 }),
      '.planning/phases/01-foundation/01-03-PLAN.md': makePlan({ phase: '1', plan: '01-03', wave: 2, dependsOn: ['01-01'] }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true,
      'Plans-block with "N plans across N waves" inline text must be detected');
  });

  test('**Plans:** (bold markdown wrapper) is detected as a Plans-block', (_t) => {
    // Bold wrapper: `**Plans:** 3 plans across 2 waves`
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      '**Plans:** 2 plans',
      '- [ ] 01-01-PLAN.md — Task A',
      '- [ ] 01-02-PLAN.md — Task B',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/01-foundation/01-01-PLAN.md': makePlan({ phase: '1', plan: '01-01', wave: 1 }),
      '.planning/phases/01-foundation/01-02-PLAN.md': makePlan({ phase: '1', plan: '01-02', wave: 2 }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true,
      '**Plans:** bold-wrapped header must be detected as a Plans-block');
  });

  test('bare Plans: (no inline text, legacy format) still works after fix', (_t) => {
    // Regression guard: the fix must not break the working case
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      'Plans:',
      '- [ ] 01-01-PLAN.md — Task A',
      '- [ ] 01-02-PLAN.md — Task B',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/01-foundation/01-01-PLAN.md': makePlan({ phase: '1', plan: '01-01', wave: 1 }),
      '.planning/phases/01-foundation/01-02-PLAN.md': makePlan({ phase: '1', plan: '01-02', wave: 2 }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true,
      'bare Plans: (legacy format) must still be detected after the fix');
  });
});

// ---------------------------------------------------------------------------
// Bug 3 — Plan-ID extraction: decimal phase IDs like 02.3-01
// ---------------------------------------------------------------------------

describe('bug #3691 — Bug 3: decimal plan IDs (e.g. 02.3-01-PLAN.md) parse correctly', () => {
  let tmpDir;
  afterEach(() => cleanup(tmpDir));

  test('decimal plan ID 02.3-01 is captured fully and matched to the correct wave', (_t) => {
    // Pre-fix: `[\w-]+?` stops at `.` → captures `02` only → planData.find misses → wave = 1 for all
    // Post-fix: `[\w.-]+?` captures `02.3-01` → planData.find resolves → correct wave written
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 02.3: Surgical edit ops',
      '',
      'Plans: 2 plans across 2 waves',
      '- [ ] 02.3-01-PLAN.md — Path resolver',
      '- [ ] 02.3-02-PLAN.md — Op handlers',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/02.3-surgical-edit-ops/02.3-01-PLAN.md': makePlan({ phase: '02.3', plan: '02.3-01', wave: 1 }),
      '.planning/phases/02.3-surgical-edit-ops/02.3-02-PLAN.md': makePlan({ phase: '02.3', plan: '02.3-02', wave: 2, dependsOn: ['02.3-01'] }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 02.3', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true,
      'decimal-phase ROADMAP with inline Plans: summary must be annotated');
    assert.strictEqual(out.waves, 2,
      'two distinct waves must be identified (02.3-01→wave 1, 02.3-02→wave 2)');

    const written = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(/Wave 1/.test(written), 'Wave 1 header must appear in output');
    assert.ok(/Wave 2/.test(written), 'Wave 2 header must appear in output');
  });

  test('combined fixture: decimal phase + bold Plans: header (both bugs together)', (_t) => {
    // Exercises Bug 1 (bold **Plans:** header) AND Bug 3 (decimal IDs) simultaneously.
    // This is the exact ROADMAP fragment from the issue report.
    const roadmap = [
      '# Roadmap',
      '',
      '## Milestone v1.2',
      '',
      '### Phase 02.3: Surgical edit ops',
      '',
      '**Plans:** 3 plans across 2 waves',
      '- [ ] 02.3-01-PLAN.md — Path resolver',
      '- [ ] 02.3-02-PLAN.md — Op handlers',
      '- [ ] 02.3-03-PLAN.md — Tests',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/02.3-surgical-edit-ops/02.3-01-PLAN.md': makePlan({ phase: '02.3', plan: '02.3-01', wave: 1 }),
      '.planning/phases/02.3-surgical-edit-ops/02.3-02-PLAN.md': makePlan({ phase: '02.3', plan: '02.3-02', wave: 1 }),
      '.planning/phases/02.3-surgical-edit-ops/02.3-03-PLAN.md': makePlan({ phase: '02.3', plan: '02.3-03', wave: 2, dependsOn: ['02.3-01', '02.3-02'] }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 02.3', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true,
      'combined fixture (bold Plans: + decimal IDs) must produce updated: true');
    assert.strictEqual(out.waves, 2,
      'wave 2 dependency must be detected from decimal plan IDs');
  });
});

// ---------------------------------------------------------------------------
// F3 review fix — Leading-dot ID validation guard (defensive, malformed ROADMAP)
// ---------------------------------------------------------------------------

describe('review fix F3 — leading-dot plan ID is rejected (defensive guard)', () => {
  let tmpDir;
  afterEach(() => cleanup(tmpDir));

  test('checklist line with leading-dot plan ID is skipped and does not silently default to wave 1', (_t) => {
    // Guards: `.invalid-PLAN.md` would be captured as `.invalid` by the `[\w.-]+?` regex
    // (since `.` is now included), which starts with a dot — an invalid ID.
    // Without the guard, planData.find() misses it and wave defaults to 1, silently
    // polluting the output. With the guard, the line is skipped entirely.
    // We verify this by having TWO real plans with known waves (1 and 2), plus one
    // malformed line. The malformed line must not appear in the wave-annotated output.
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      'Plans: 3 items',
      '- [ ] 01-01-PLAN.md — Task A',
      '- [ ] .invalid-PLAN.md — Corrupted entry',
      '- [ ] 01-02-PLAN.md — Task B',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/01-foundation/01-01-PLAN.md': makePlan({ phase: '1', plan: '01-01', wave: 1 }),
      '.planning/phases/01-foundation/01-02-PLAN.md': makePlan({ phase: '1', plan: '01-02', wave: 2, dependsOn: ['01-01'] }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    // Two valid plans resolve to 2 waves — annotation must still proceed
    assert.strictEqual(out.updated, true, 'annotation must proceed despite malformed line');
    assert.strictEqual(out.waves, 2, 'two distinct waves from the two valid plans');

    const written = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    // The malformed line should not appear in the written output (it was skipped)
    assert.ok(!written.includes('.invalid-PLAN.md'),
      'malformed leading-dot entry must be dropped from the annotated output');
  });
});

// ---------------------------------------------------------------------------
// F4 review additions — adversarial test gaps
// ---------------------------------------------------------------------------

describe('review fix F4 — adversarial test gaps', () => {
  let tmpDir;
  afterEach(() => cleanup(tmpDir));

  test('001.10-PLAN.md multi-decimal leading-zero ID is captured fully and wave-assigned correctly', (_t) => {
    // Guards regression of Bug 3: `[\w-]+?` would stop at the first `.` and
    // capture `001` instead of `001.10`, which never matches any planData entry.
    // Post-fix `[\w.-]+?` must capture `001.10` in full.
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 001.10: Extended decimal phase',
      '',
      'Plans: 2 plans across 2 waves',
      '- [ ] 001.10-01-PLAN.md — First task',
      '- [ ] 001.10-02-PLAN.md — Second task',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/001.10-extended/001.10-01-PLAN.md': makePlan({ phase: '001.10', plan: '001.10-01', wave: 1 }),
      '.planning/phases/001.10-extended/001.10-02-PLAN.md': makePlan({ phase: '001.10', plan: '001.10-02', wave: 2, dependsOn: ['001.10-01'] }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 001.10', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true,
      'multi-decimal leading-zero plan ID must be captured fully and annotated');
    assert.strictEqual(out.waves, 2,
      'wave 2 dependency must be resolved from full 001.10-02 ID (not truncated to 001)');
  });

  test('**Plans:** (bold, no trailing text) is matched and checklist is processed', (_t) => {
    // Guards the bare-bold variant: `**Plans:**` with nothing after the colon.
    // The `[^\n]*` quantifier accepts zero chars so this should already work,
    // but this test would fail if `\*{0,2}Plans\*{0,2}` regressed to require no stars.
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      '**Plans:**',
      '- [ ] 01-01-PLAN.md — Task A',
      '- [ ] 01-02-PLAN.md — Task B',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/01-foundation/01-01-PLAN.md': makePlan({ phase: '1', plan: '01-01', wave: 1 }),
      '.planning/phases/01-foundation/01-02-PLAN.md': makePlan({ phase: '1', plan: '01-02', wave: 2, dependsOn: ['01-01'] }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true,
      '**Plans:** bare-bold variant (no trailing text) must be detected and annotated');
    assert.strictEqual(out.waves, 2,
      'wave assignment must resolve correctly from planData for bare-bold variant');
  });
});

// ---------------------------------------------------------------------------
// Bug #1103 — leading newline dropped in replace, fusing adjacent lines
//
// On the SUCCESSFUL mutation path, the block matcher anchors with `(?:^|\n)`.
// On a mid-string match (a `**Plans:** N plans` bold summary line directly above
// a bare `Plans:` block) `plansBlockMatch[0]` begins with the consumed `\n`. The
// replacement did not re-emit it, fusing the summary line onto the header →
// `**Plans:** 3 plansPlans:`. Distinct from #3691's silent-no-op detection bugs;
// #3691's Bug 1 fix is what let this two-line layout be matched and exposed it.
// ---------------------------------------------------------------------------

describe('bug #1103 — annotate-dependencies preserves newline before Plans: header', () => {
  let tmpDir;
  afterEach(() => cleanup(tmpDir));

  test('bold **Plans:** summary line followed by bare Plans: header are not fused', (_t) => {
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      '**Goal:** Set up project',
      '',
      '**Plans:** 3 plans',
      'Plans:',
      '- [ ] 01-01-PLAN.md — Task A',
      '- [ ] 01-02-PLAN.md — Task B',
      '- [ ] 01-03-PLAN.md — Task C',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/01-foundation/01-01-PLAN.md': makePlan({ phase: '1', plan: '01-01', wave: 1 }),
      '.planning/phases/01-foundation/01-02-PLAN.md': makePlan({ phase: '1', plan: '01-02', wave: 1 }),
      '.planning/phases/01-foundation/01-03-PLAN.md': makePlan({ phase: '1', plan: '01-03', wave: 2, dependsOn: ['01-01'] }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true, 'annotation must succeed and write back');

    const written = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');

    // Core assertion: the malformed fusion string must NOT appear.
    assert.ok(
      !written.includes('plansPlans:'),
      `ROADMAP must not contain the fused string "plansPlans:"; got:\n${written}`
    );
    // The bold summary line must keep its line boundary before Plans:.
    assert.ok(
      written.includes('**Plans:** 3 plans\nPlans:'),
      `**Plans:** 3 plans must be followed by a newline before Plans:; got:\n${written}`
    );
    assert.ok(written.includes('Wave'), 'wave annotation must appear in ROADMAP.md');
  });

  test('inline Plans: header (no bold summary prefix) still annotates after fix', (_t) => {
    const roadmap = [
      '# Roadmap',
      '',
      '### Phase 1: Foundation',
      '',
      'Plans: 2 plans',
      '- [ ] 01-01-PLAN.md — Task A',
      '- [ ] 01-02-PLAN.md — Task B',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/01-foundation/01-01-PLAN.md': makePlan({ phase: '1', plan: '01-01', wave: 1 }),
      '.planning/phases/01-foundation/01-02-PLAN.md': makePlan({ phase: '1', plan: '01-02', wave: 2, dependsOn: ['01-01'] }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true, 'inline Plans: header must still be annotated after fix');
  });

  test('mid-string Plans: header keeps exact heading→header spacing (no extra newline)', (_t) => {
    // `phaseSection` always begins with the `### Phase` heading, so the `Plans:`
    // match is always mid-string and `(?:^|\n)` matches a `\n` (the start-of-string
    // `^` branch is unreachable through the handler). This guards the inverse of the
    // bug: the re-emitted newline must restore EXACTLY the one `\n` the regex
    // consumed — not a doubled blank line and not a fusion.
    const roadmap = [
      '### Phase 1: Foundation',
      '',
      'Plans:',
      '- [ ] 01-01-PLAN.md — Task A',
      '- [ ] 01-02-PLAN.md — Task B',
      '',
    ].join('\n');

    tmpDir = makePlanProject({
      '.planning/ROADMAP.md': roadmap,
      '.planning/phases/01-foundation/01-01-PLAN.md': makePlan({ phase: '1', plan: '01-01', wave: 1 }),
      '.planning/phases/01-foundation/01-02-PLAN.md': makePlan({ phase: '1', plan: '01-02', wave: 2, dependsOn: ['01-01'] }),
    });

    const result = runGsdTools('roadmap annotate-dependencies 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.updated, true, 'Plans: must still be detected and annotated');

    const written = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      written.includes('### Phase 1: Foundation\n\nPlans:'),
      `heading→Plans spacing must be preserved exactly; got:\n${written}`
    );
    assert.ok(!written.includes('FoundationPlans:'), 'heading must not fuse onto Plans:');
    assert.ok(!written.includes('Foundation\n\n\nPlans:'), 'no doubled blank line before Plans:');
  });
});
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// bug #2978: roadmap validate returns {"warnings":[]} for every input
// ─────────────────────────────────────────────────────────────────────────────

describe('bug #2978: roadmap validate performs structural validation', () => {
  test('empty (zero-byte) ROADMAP.md → non-empty warnings, non-zero exit', () => {
    const tmpDir = createTempProject('gsd-2978-empty-');
    try {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), '');
      const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
      assert.strictEqual(result.success, false, 'empty file must exit non-zero');
      const payload = JSON.parse(result.output);
      assert.ok(Array.isArray(payload.warnings) && payload.warnings.length > 0,
        `empty file must produce non-empty warnings; got: ${JSON.stringify(payload)}`);
    } finally { cleanup(tmpDir); }
  });

  test('garbage/non-roadmap text → non-empty warnings, non-zero exit', () => {
    const tmpDir = createTempProject('gsd-2978-garbage-');
    try {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'not a roadmap at all');
      const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
      assert.strictEqual(result.success, false, 'garbage must exit non-zero');
      const payload = JSON.parse(result.output);
      assert.ok(payload.warnings.length > 0, 'garbage must produce warnings');
    } finally { cleanup(tmpDir); }
  });

  test('missing ROADMAP.md → non-empty warnings, non-zero exit', () => {
    const tmpDir = createTempProject('gsd-2978-missing-');
    try {
      // createTempProject creates .planning/phases but no ROADMAP.md — don't write one
      const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
      assert.strictEqual(result.success, false, 'missing file must exit non-zero');
      const payload = JSON.parse(result.output);
      assert.ok(payload.warnings.length > 0, 'missing file must produce warnings');
    } finally { cleanup(tmpDir); }
  });

  test('truncated frontmatter (unterminated ---) → non-empty warnings', () => {
    const tmpDir = createTempProject('gsd-2978-trunc-');
    try {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
        '---\nmilestone: v1.0\n### Phase 1: Setup\n');
      const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
      assert.strictEqual(result.success, false, 'truncated frontmatter must exit non-zero');
      const payload = JSON.parse(result.output);
      assert.ok(payload.warnings.length > 0, 'truncated frontmatter must produce warnings');
    } finally { cleanup(tmpDir); }
  });

  test('well-formed roadmap → warnings: [], exit 0 (no false positive)', () => {
    const tmpDir = createTempProject('gsd-2978-good-');
    try {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
        '# Roadmap\n\n## v1.0\n\n### Phase 1: Foundation\n**Goal:** setup\n');
      const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
      assert.ok(result.success, `well-formed roadmap must exit 0; got: ${result.error}`);
      const payload = JSON.parse(result.output);
      assert.deepStrictEqual(payload.warnings, [], 'well-formed roadmap must have no warnings');
    } finally { cleanup(tmpDir); }
  });

  test('BOM-prefixed well-formed roadmap → warnings: [], exit 0 (not corruption)', () => {
    const tmpDir = createTempProject('gsd-2978-bom-');
    try {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'),
        '\uFEFF# Roadmap\n\n### Phase 1: Foundation\n**Goal:** setup\n');
      const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
      assert.ok(result.success, `BOM-prefixed roadmap must exit 0; got: ${result.error}`);
      const payload = JSON.parse(result.output);
      assert.deepStrictEqual(payload.warnings, [], 'BOM is not corruption');
    } finally { cleanup(tmpDir); }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// bug #3263: roadmap validate is silent when the active milestone window is
// truncated (phase entries exist in the document but are excluded from the
// resolved window). The scope discriminator (#3184) already classifies this
// as SCOPE.TRUNCATED; validate must surface it as V005 + non-zero exit.
// Matrix: .gsd/bug/fix-3263-milestone-window-truncation-retest/50-test-matrix.md
// ─────────────────────────────────────────────────────────────────────────────

describe('bug #3263: roadmap validate warns on a truncated milestone window', () => {
  function writeFixture(tmpDir, roadmapContent, stateFields) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmapContent);
    if (stateFields) {
      const lines = ['---'];
      for (const [k, v] of Object.entries(stateFields)) lines.push(`${k}: ${v}`);
      lines.push('---', '');
      fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), lines.join('\n'));
    }
  }

  test('window closed before its phase entries → V005 warning, non-zero exit', () => {
    const tmpDir = createTempProject('gsd-3263-truncated-');
    try {
      // v3.0's window closes at the intervening `## v4.0 Next` heading,
      // before the phase entries — which exist in the document, under v4.0.
      writeFixture(tmpDir, [
        '# Roadmap',
        '',
        '## v3.0 In Progress 🚧',
        '',
        'Some preamble notes. No phase headings here.',
        '',
        '## v4.0 Next',
        '',
        '### Phase 1: Foo',
        '',
        '### Phase 2: Bar',
      ].join('\n'), { milestone: 'v3.0' });
      const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
      assert.strictEqual(result.success, false, 'truncated window must exit non-zero');
      const payload = JSON.parse(result.output);
      const v005 = payload.warnings.find((w) => w.code === 'V005');
      assert.ok(v005, `truncated window must produce a V005 warning; got: ${JSON.stringify(payload)}`);
      assert.ok(v005.message.length > 0, 'V005 carries a message');
    } finally { cleanup(tmpDir); }
  });

  test('phases inside the window → no V005, exit 0 (no false positive)', () => {
    const tmpDir = createTempProject('gsd-3263-normal-');
    try {
      writeFixture(tmpDir, [
        '# Roadmap',
        '',
        '## v3.0 In Progress 🚧',
        '',
        '### Phase 1: Foo',
        '',
        '### Phase 2: Bar',
        '',
        '## v4.0 Next',
        '',
        'Later plans.',
      ].join('\n'), { milestone: 'v3.0' });
      const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
      assert.ok(result.success, `normal roadmap must exit 0; got: ${result.error}`);
      const payload = JSON.parse(result.output);
      assert.deepStrictEqual(payload.warnings, [], 'normal roadmap must have no warnings');
    } finally { cleanup(tmpDir); }
  });

  test('genuinely phase-less milestone → V004 only, no V005', () => {
    const tmpDir = createTempProject('gsd-3263-empty-');
    try {
      writeFixture(tmpDir, [
        '# Roadmap',
        '',
        '## v1.0 Current 🚧',
        '',
        'Nothing planned yet.',
      ].join('\n'), { milestone: 'v1.0' });
      const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
      assert.strictEqual(result.success, false, 'phase-less roadmap must exit non-zero');
      const payload = JSON.parse(result.output);
      assert.ok(payload.warnings.some((w) => w.code === 'V004'),
        `V004 still owns the no-phase-entries case; got: ${JSON.stringify(payload)}`);
      assert.ok(!payload.warnings.some((w) => w.code === 'V005'),
        `a genuinely phase-less milestone must not produce V005; got: ${JSON.stringify(payload)}`);
    } finally { cleanup(tmpDir); }
  });

  test('unscoped versioned roadmap (no STATE.md milestone) → no V005 over-fire', () => {
    const tmpDir = createTempProject('gsd-3263-unscoped-');
    try {
      // No STATE.md: scope is UNSCOPED, not TRUNCATED — must not fire V005.
      writeFixture(tmpDir, [
        '# Roadmap',
        '',
        '## v1.0 Old ✅ SHIPPED',
        '',
        '### Phase 1: Foo',
      ].join('\n'));
      const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
      assert.ok(result.success, `unscoped roadmap must exit 0; got: ${result.error}`);
      const payload = JSON.parse(result.output);
      assert.deepStrictEqual(payload.warnings, [], 'unscoped roadmap must have no warnings');
    } finally { cleanup(tmpDir); }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3641: hasPhaseEntries is convention-blind — V005 (and V004) cannot see
// bracket-convention phase entries (`### [GSD.04] 01: Name`), so a genuinely
// truncated bracket window classifies COMPLETE and validate stays silent
// (while V004 falsely reports "no recognizable phase entries"). The fix
// threads the resolved `phase_id_convention` into hasPhaseEntries and routes
// V004 through the same owner. Mirrors the #3263 harness directly above.
// Matrix: .gsd/bug/fix-3641-hasphaseentries-convention-v005/50-test-matrix.md
// ─────────────────────────────────────────────────────────────────────────────

describe('bug #3641: bracket-convention windows are visible to validate (V005/V004)', () => {
  const ROADMAP_PARSER_LIB = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'roadmap-parser.cjs');

  function writeFixture3641(tmpDir, roadmapContent, stateFields, conventionSource) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmapContent);
    if (stateFields) {
      const lines = ['---'];
      for (const [k, v] of Object.entries(stateFields)) lines.push(`${k}: ${v}`);
      lines.push('---', '');
      fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), lines.join('\n'));
    }
    if (conventionSource && conventionSource.kind === 'config') {
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'config.json'),
        JSON.stringify({ phase_id_convention: 'bracket' }, null, 2),
      );
    }
    // kind === 'frontmatter': the roadmap content itself carries the frontmatter.
  }

  const BRACKET_TRUNCATED_ROADMAP = [
    '# Roadmap',
    '',
    '## v3.0 In Progress 🚧',
    '',
    'Some preamble notes. No phase headings here.',
    '',
    '## v4.0 Next',
    '',
    '### [GSD.04] 01: Foo',
    '',
    '### [GSD.04] 02: Bar',
  ].join('\n');

  test('bracket truncated window (config convention) → V005 fires, no false V004', (t) => {
    const tmpDir = createTempProject('gsd-3641-bracket-truncated-');
    t.after(() => cleanup(tmpDir));
  writeFixture3641(tmpDir, BRACKET_TRUNCATED_ROADMAP, { milestone: 'v3.0' }, { kind: 'config' });
  const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
  assert.strictEqual(result.success, false, 'truncated bracket window must exit non-zero');
  const payload = JSON.parse(result.output);
  assert.ok(payload.warnings.some((w) => w.code === 'V005'),
    `truncated bracket window must produce V005; got: ${JSON.stringify(payload)}`);
  assert.ok(!payload.warnings.some((w) => w.code === 'V004'),
    `the document HAS bracket phase entries — V004 must not fire; got: ${JSON.stringify(payload)}`);
  });

  test('bracket complete window → no warnings, exit 0', (t) => {
    const tmpDir = createTempProject('gsd-3641-bracket-complete-');
    t.after(() => cleanup(tmpDir));
  writeFixture3641(tmpDir, [
    '# Roadmap',
    '',
    '## v3.0 In Progress 🚧',
    '',
    '### [GSD.03] 01: Foo',
    '',
    '### [GSD.03] 02: Bar',
    '',
    '## v4.0 Next',
    '',
    'Later plans.',
  ].join('\n'), { milestone: 'v3.0' }, { kind: 'config' });
  const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
  assert.ok(result.success, `complete bracket window must exit 0; got: ${result.error}`);
  const payload = JSON.parse(result.output);
  assert.deepStrictEqual(payload.warnings, [], `complete bracket window must have no warnings; got: ${JSON.stringify(payload)}`);
  });

  test('bracket truncated window (frontmatter convention) → V005 fires', (t) => {
    const tmpDir = createTempProject('gsd-3641-bracket-fm-');
    t.after(() => cleanup(tmpDir));
  const withFrontmatter = [
    '---',
    'phase_id_convention: bracket',
    '---',
    '',
    BRACKET_TRUNCATED_ROADMAP,
  ].join('\n');
  writeFixture3641(tmpDir, withFrontmatter, { milestone: 'v3.0' }, { kind: 'frontmatter' });
  const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
  assert.strictEqual(result.success, false, 'frontmatter-convention truncated window must exit non-zero');
  const payload = JSON.parse(result.output);
  assert.ok(payload.warnings.some((w) => w.code === 'V005'),
    `frontmatter convention must resolve for V005; got: ${JSON.stringify(payload)}`);
  });

  test('legacy truncated window without convention → V005 still fires (parity)', (t) => {
    const tmpDir = createTempProject('gsd-3641-legacy-parity-');
    t.after(() => cleanup(tmpDir));
  writeFixture3641(tmpDir, [
    '# Roadmap',
    '',
    '## v3.0 In Progress 🚧',
    '',
    'Some preamble notes.',
    '',
    '## v4.0 Next',
    '',
    '### Phase 1: Foo',
    '',
    '### Phase 2: Bar',
  ].join('\n'), { milestone: 'v3.0' }, null);
  const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
  assert.strictEqual(result.success, false, 'legacy truncated window must still exit non-zero');
  const payload = JSON.parse(result.output);
  assert.ok(payload.warnings.some((w) => w.code === 'V005'),
    `legacy V005 behavior must be unchanged; got: ${JSON.stringify(payload)}`);
  });

  test('bracket-spelling roadmap without convention → not widened (V004 only)', (t) => {
    const tmpDir = createTempProject('gsd-3641-no-convention-');
    t.after(() => cleanup(tmpDir));
  writeFixture3641(tmpDir, BRACKET_TRUNCATED_ROADMAP, { milestone: 'v3.0' }, null);
  const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
  assert.strictEqual(result.success, false, 'unrecognized entries must still exit non-zero');
  const payload = JSON.parse(result.output);
  assert.ok(payload.warnings.some((w) => w.code === 'V004'),
    `a project that never opted in keeps the legacy reading (V004); got: ${JSON.stringify(payload)}`);
  assert.ok(!payload.warnings.some((w) => w.code === 'V005'),
    `no convention declared — the widened grammar must not engage; got: ${JSON.stringify(payload)}`);
  });

  test('bracket phase-less roadmap with bracket milestone name headings → V004 only, no V005', (t) => {
    const tmpDir = createTempProject('gsd-3641-bracket-phaseless-');
    t.after(() => cleanup(tmpDir));
  writeFixture3641(tmpDir, [
    '# Roadmap',
    '',
    '## [GSD.02] Foundation',
    '',
    'Nothing planned yet. A bracket MILESTONE heading is a bracket plus a',
    'name — not a phase entry (no digit-then-colon tail).',
  ].join('\n'), { milestone: 'v3.0' }, { kind: 'config' });
  const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
  assert.strictEqual(result.success, false, 'genuinely phase-less bracket roadmap must exit non-zero');
  const payload = JSON.parse(result.output);
  assert.ok(payload.warnings.some((w) => w.code === 'V004'),
    `V004 owns the phase-less case under bracket too; got: ${JSON.stringify(payload)}`);
  assert.ok(!payload.warnings.some((w) => w.code === 'V005'),
    `a phase-less window must never produce V005; got: ${JSON.stringify(payload)}`);
  });

  test('fenced bracket heading example does not count as a phase entry', (t) => {
    const tmpDir = createTempProject('gsd-3641-bracket-fence-');
    t.after(() => cleanup(tmpDir));
  writeFixture3641(tmpDir, [
    '# Roadmap',
    '',
    '## v3.0 In Progress 🚧',
    '',
    'Documentation example of the syntax:',
    '',
    '```markdown',
    '### [GSD.03] 01: Documented example',
    '```',
    '',
    'No real phase headings anywhere.',
    '',
    '## v4.0 Next',
    '',
    'Later plans.',
  ].join('\n'), { milestone: 'v3.0' }, { kind: 'config' });
  const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
  assert.strictEqual(result.success, false, 'fenced-example-only roadmap must exit non-zero');
  const payload = JSON.parse(result.output);
  assert.ok(payload.warnings.some((w) => w.code === 'V004'),
    `a fenced example is not a real entry; got: ${JSON.stringify(payload)}`);
  assert.ok(!payload.warnings.some((w) => w.code === 'V005'),
    `fenced examples must not flip the scope axis; got: ${JSON.stringify(payload)}`);
  });

  test('bracket+label mixed spelling still recognized under bracket convention', (t) => {
    const tmpDir = createTempProject('gsd-3641-bracket-mixed-');
    t.after(() => cleanup(tmpDir));
  writeFixture3641(tmpDir, [
    '# Roadmap',
    '',
    '## v3.0 In Progress 🚧',
    '',
    '### [GSD.03] Phase 01: Foo',
    '',
    '## v4.0 Next',
    '',
    'Later plans.',
  ].join('\n'), { milestone: 'v3.0' }, { kind: 'config' });
  const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
  assert.ok(result.success, `mixed spelling is already-recognized — must exit 0; got: ${result.error}`);
  const payload = JSON.parse(result.output);
  assert.deepStrictEqual(payload.warnings, [], `mixed spelling must stay recognized; got: ${JSON.stringify(payload)}`);
  });

  test('colon-bearing bracket milestone heading in-window does not read as a phase entry (#3641 review HIGH)', (t) => {
    const tmpDir = createTempProject('gsd-3641-bracket-colon-milestone-');
    t.after(() => cleanup(tmpDir));
    writeFixture3641(tmpDir, [
      '# Roadmap',
      '',
      '## [GSD.03] v3.0: Current',
      '',
      'No phases under the active milestone — and its own heading carries a',
      'colon, which must NOT make the window read as having phase entries.',
      '',
      '## [GSD.04] v4.0: Next',
      '',
      '### [GSD.04] 01: Foo',
    ].join('\n'), { milestone: 'v3.0' }, { kind: 'config' });
    const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
    assert.strictEqual(result.success, false, 'truncated bracket window (colon-bearing milestone heading) must exit non-zero');
    const payload = JSON.parse(result.output);
    assert.ok(payload.warnings.some((w) => w.code === 'V005'),
      `ADR-612 discriminator: a bracket + NAME(:version) heading is a milestone, not an entry — the window is still truncated; got: ${JSON.stringify(payload)}`);
    assert.ok(!payload.warnings.some((w) => w.code === 'V004'), `real bracket entries exist; got: ${JSON.stringify(payload)}`);
  });

  test('decoy bracket notes heading outside the window does not manufacture V005 (#3641 review MEDIUM)', (t) => {
    const tmpDir = createTempProject('gsd-3641-bracket-decoy-');
    t.after(() => cleanup(tmpDir));
    writeFixture3641(tmpDir, [
      '# Roadmap',
      '',
      '## v3.0 Current 🚧',
      '',
      'Nothing planned yet — a genuinely phase-less milestone.',
      '',
      '## v4.0 Next',
      '',
      '### [GSD.04] Notes: follow-ups',
      '',
      'Prose under a later milestone, not a phase entry.',
    ].join('\n'), { milestone: 'v3.0' }, { kind: 'config' });
    const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
    assert.strictEqual(result.success, false, 'phase-less bracket roadmap must exit non-zero');
    const payload = JSON.parse(result.output);
    assert.ok(payload.warnings.some((w) => w.code === 'V004'),
      `no real entries — V004 owns the verdict; got: ${JSON.stringify(payload)}`);
    assert.ok(!payload.warnings.some((w) => w.code === 'V005'),
      `a decoy colon heading must never flip the scope axis to TRUNCATED; got: ${JSON.stringify(payload)}`);
  });

  test('milestone-scope probe agrees with validate on a truncated bracket window (#3641 review MEDIUM)', (t) => {
    const tmpDir = createTempProject('gsd-3641-bracket-probe-');
    t.after(() => cleanup(tmpDir));
    writeFixture3641(tmpDir, BRACKET_TRUNCATED_ROADMAP, { milestone: 'v3.0' }, { kind: 'config' });
    const result = runGsdTools(['roadmap', 'milestone-scope', '--raw'], tmpDir);
    assert.ok(result.success, `probe must exit 0; got: ${result.error}`);
    const payload = JSON.parse(result.output);
    assert.strictEqual(payload.scope, 'truncated',
      `the #3262 capture/compare signal must agree with validate's V005 classifier; got: ${JSON.stringify(payload)}`);
  });

  test('colon-less legacy phase heading alone still yields V004 (owner-entry definition pin)', (t) => {
    const tmpDir = createTempProject('gsd-3641-colonless-');
    t.after(() => cleanup(tmpDir));
    writeFixture3641(tmpDir, [
      '# Roadmap',
      '',
      '## v3.0 Current 🚧',
      '',
      '### Phase 1 — Foo',
    ].join('\n'), { milestone: 'v3.0' }, null);
    const result = runGsdTools(['roadmap', 'validate', '--raw'], tmpDir);
    assert.strictEqual(result.success, false, 'colon-less-only roadmap must exit non-zero');
    const payload = JSON.parse(result.output);
    assert.ok(payload.warnings.some((w) => w.code === 'V004'),
      `the canonical entry grammar is colon-terminated — a colon-less heading is not an entry for ANY reader; got: ${JSON.stringify(payload)}`);
  });

  test('hasPhaseEntries gates the widened grammar on the bracket convention (unit seam)', () => {
    // Direct rows on the exported predicate: the widened heading grammar
    // engages ONLY when the resolved convention is 'bracket'.
    const roadmapParser = require(ROADMAP_PARSER_LIB);
    assert.strictEqual(typeof roadmapParser.hasPhaseEntries, 'function',
      'hasPhaseEntries must be exported for the validate seam (#3641)');
    const bracketHeading = '### [GSD.04] 01: Foo';
    const legacyHeading = '### Phase 01: Foo';
    assert.strictEqual(roadmapParser.hasPhaseEntries(bracketHeading, 'bracket'), true,
      "bracket convention: '[GSD.04] 01:' is a phase entry");
    assert.strictEqual(roadmapParser.hasPhaseEntries(bracketHeading, null), false,
      'no convention: the bracket+bare-number spelling is not an entry');
    assert.strictEqual(roadmapParser.hasPhaseEntries(legacyHeading, 'bracket'), true,
      'bracket convention is a superset — the legacy label stays recognized');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #3885 (ADR-3473 §8.5) / item 5 — `countPhasePlansAndSummaries` swallows an
// unreadable phase directory into "absent", indistinguishable from a phase
// that genuinely has no CONTEXT.md.
//
// Mechanism (src/roadmap.cts, countPhasePlansAndSummaries):
//   try { phaseFiles = fs.readdirSync(phaseDir); } catch { /* empty */ }
// An EACCES/EIO collapses `phaseFiles` to `[]`, which makes
// `findContextMdIn(scopedFiles)` return null — identical to a phase dir that
// was successfully read and genuinely has no CONTEXT.md. `cmdRoadmapAnalyze`
// (the only exported consumer) surfaces this as `has_context: false` on the
// phase's entry in `phases[]`, with nothing distinguishing "could not read"
// from "nothing there".
//
// DESIGN DECISION (chosen by this test file, not yet implemented): each
// `AnalyzePhase` gains a `context_read_error: string | null` field — null on
// success (including a genuinely missing/ENOENT directory), and a message
// string naming the phase directory when the readdirSync call fails with any
// non-ENOENT error (EACCES, EIO, ...). Mirrors the SCOPE.UNREADABLE
// discriminator `src/core-utils.cts`'s `getPhaseFileStats` already uses to
// keep "unreadable" separate from "absent" on the sibling phase-stats path.
//
// `countPhasePlansAndSummaries` itself is not exported from roadmap.cjs, so
// these tests drive the ONLY exported consumer, `cmdRoadmapAnalyze`, in
// process — injecting the fs failure by monkeypatching `fs.readdirSync`
// (restored in `finally`) and capturing `output()`'s raw fd-1 write by
// monkeypatching `fs.writeSync` (io.cjs writes via `fs.writeSync(1, ...)`,
// bypassing console.log, so `captureConsole()` cannot see it). NEVER
// `chmod 0o000` — root bypasses mode bits, so that trick passes with zero
// coverage in root Docker/CI.
describe('#3885 (ADR-3473 §8.5): countPhasePlansAndSummaries distinguishes unreadable from absent (roadmap.cts caller)', () => {
  let tmpDir;
  let roadmapLib;

  beforeEach(() => {
    tmpDir = createTempProject();
    roadmapLib = require('../gsd-core/bin/lib/roadmap.cjs');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '# Roadmap\n\n### Phase 3: API\n**Goal:** Build API\n',
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  // Runs `roadmapLib.cmdRoadmapAnalyze(ctx, false)` while capturing the raw
  // fd-1 bytes `output()` writes via `fs.writeSync`, and returns the parsed
  // JSON result. Restores `fs.writeSync` in `finally` even if analyze throws.
  function runAnalyzeCapturingStdout(cwd) {
    const chunks = [];
    const origWriteSync = fs.writeSync;
    fs.writeSync = function patchedWriteSync(fd, buffer, offset, length) {
      if (fd !== 1) return origWriteSync.apply(fs, arguments);
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      const start = offset ?? 0;
      const len = length ?? (buf.length - start);
      chunks.push(Buffer.from(buf.subarray(start, start + len)));
      return len;
    };
    try {
      roadmapLib.cmdRoadmapAnalyze(stubProjectContext(cwd), false);
    } finally {
      fs.writeSync = origWriteSync;
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  // Monkeypatches `fs.readdirSync` so a call whose FIRST argument resolves to
  // `targetPath` throws an error shaped like `code`; every other path is
  // delegated to the real implementation. Returns a restorer — callers MUST
  // invoke it in `finally`.
  function injectReaddirFailure(targetPath, code) {
    const resolved = path.resolve(targetPath);
    const origReaddirSync = fs.readdirSync;
    fs.readdirSync = function patchedReaddirSync(p, ...rest) {
      if (path.resolve(String(p)) === resolved) {
        const err = new Error(`${code}: simulated failure, scandir '${p}'`);
        err.code = code;
        throw err;
      }
      return origReaddirSync.call(fs, p, ...rest);
    };
    return () => { fs.readdirSync = origReaddirSync; };
  }

  function findPhase3(analyzeOutput) {
    const phase = analyzeOutput.phases.find((p) => p.number === '3');
    assert.ok(phase, `phase 3 must appear in analyze output; got: ${JSON.stringify(analyzeOutput.phases)}`);
    return phase;
  }

  // T61 — MUST STAY GREEN: a readable phase directory with no CONTEXT.md
  // reports has_context:false, and (using `?? null` so this passes both
  // before and after the fix) no read-error signal.
  test('T61: readableDirWithoutContextReportsFalse', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.md'), '---\nwave: 1\n---\n## Task 1\n');

    const output = runAnalyzeCapturingStdout(tmpDir);
    const phase = findPhase3(output);
    assert.strictEqual(phase.has_context, false, 'no CONTEXT.md on disk — has_context must be false');
    assert.strictEqual(phase.context_read_error ?? null, null, 'a readable, genuinely context-less dir must report no read error');
  });

  // T62 — RED today: measured on this tree, an EACCES on the phase
  // directory's readdirSync collapses to has_context:false /
  // disk_status:"empty" with nothing distinguishing it from a phase that was
  // successfully read and genuinely has no CONTEXT.md. Required: the failure
  // must be reported, naming the phase directory.
  test('T62: unreadablePhaseDirIsNotReportedAsAbsent', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.md'), '---\nwave: 1\n---\n## Task 1\n');

    const restore = injectReaddirFailure(phaseDir, 'EACCES');
    let output;
    try {
      output = runAnalyzeCapturingStdout(tmpDir);
    } finally {
      restore();
    }
    const phase = findPhase3(output);
    assert.strictEqual(
      typeof (phase.context_read_error ?? null),
      'string',
      `an unreadable phase directory must be reported as an error, not silently absent; got context_read_error=${JSON.stringify(phase.context_read_error)}`,
    );
    assert.ok(
      (phase.context_read_error || '').includes('03-api'),
      `the reported error must name the discarded input (the phase directory); got: ${phase.context_read_error}`,
    );
  });

  // T64 — MUST STAY GREEN: a genuinely missing directory (ENOENT) is absent,
  // not an error — this is the row that keeps T62's fix from over-firing on
  // every ordinary "no directory yet" phase. Injected the same way as T62/T63
  // (readdirSync throws ENOENT for the exact phase-dir path) so the assertion
  // exercises the discriminator itself, not merely "no error was ever
  // thrown".
  test('T64: missingDirIsGenuinelyAbsent', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.md'), '---\nwave: 1\n---\n## Task 1\n');

    const restore = injectReaddirFailure(phaseDir, 'ENOENT');
    let output;
    try {
      output = runAnalyzeCapturingStdout(tmpDir);
    } finally {
      restore();
    }
    const phase = findPhase3(output);
    assert.strictEqual(
      phase.context_read_error ?? null,
      null,
      `ENOENT must be treated as genuinely absent, not reported as an error; got: ${phase.context_read_error}`,
    );
  });

  // ─── #4014 (epic #3473 B4-unreadable) matrix rows 7-9 ───────────────────
  //
  // `countPhasePlansAndSummaries` (not exported — driven through
  // cmdRoadmapAnalyze, the same style as T61/T62/T64 above) gains a
  // `context_scope` field on its result, surfaced on `AnalyzePhase` as
  // `context_scope` — the typed SCOPE-enum sibling of the existing
  // `context_read_error` string field.

  test('#4014 matrix row 7: readable phase dir with CONTEXT.md reports has_context:true, context_scope:complete', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, 'CONTEXT.md'), '# context\n');

    const output = runAnalyzeCapturingStdout(tmpDir);
    const phase = findPhase3(output);
    assert.strictEqual(phase.has_context, true);
    assert.strictEqual(phase.context_scope, 'complete');
    assert.strictEqual(phase.context_read_error ?? null, null);
  });

  test('#4014 matrix row 8: unreadable phase dir reports context_scope:unreadable, distinct from a genuinely empty phase dir', () => {
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '03-api');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '03-01-PLAN.md'), '---\nwave: 1\n---\n## Task 1\n');

    const restore = injectReaddirFailure(phaseDir, 'EACCES');
    let output;
    try {
      output = runAnalyzeCapturingStdout(tmpDir);
    } finally {
      restore();
    }
    const phase = findPhase3(output);
    assert.strictEqual(phase.has_context, false);
    assert.strictEqual(phase.context_scope, 'unreadable',
      `an unreadable phase directory must report context_scope 'unreadable', distinct from a genuinely empty one; got: ${phase.context_scope}`);
  });

  test('#4014 matrix row 9: genuinely absent phase dir reports context_scope:complete (boundary — not unreadable)', () => {
    // No phase directory created at all — matches T64's ENOENT-shaped absence.
    const output = runAnalyzeCapturingStdout(tmpDir);
    const phase = findPhase3(output);
    assert.strictEqual(phase.has_context, false);
    assert.strictEqual(phase.context_scope, 'complete',
      `a genuinely absent phase directory must report context_scope 'complete', not 'unreadable'; got: ${phase.context_scope}`);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// #3957 (epic #3473 B9) — a no-op decline reports the real condition.
// .gsd/phase/enhance-3957-noop-real-condition/{40-design,50-test-matrix}.md
// Rows 11-18 of the test matrix. In-process (not runGsdTools's subprocess):
// a subprocess's legacy result shape drops stderr on a clean (exit 0) run
// (tests/helpers.cjs toLegacyShape), and a no-op decline is exactly that.
// ═══════════════════════════════════════════════════════════════════════════

describe('#3957 (epic #3473 B9): no-op decline reports the real condition', () => {
  const roadmapLib = require('../gsd-core/bin/lib/roadmap.cjs');

  // Mirrors state.test.cjs's captureCliIO — see that file's doc comment.
  function captureCliIO(fn) {
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    let stderr = '';
    process.stderr.write = (chunk) => {
      stderr += String(chunk);
      return true;
    };
    let stdout;
    try {
      stdout = captureFdSync(1, fn);
    } finally {
      process.stderr.write = originalStderrWrite;
    }
    return { stdout, stderr };
  }

  describe('cmdRoadmapUpdatePlanProgress', () => {
    let tmpDir;
    afterEach(() => { if (tmpDir) cleanup(tmpDir); });

    // Row 11 (signature D — false success, B9.4). Run once to produce a real
    // change, then re-run against the now-up-to-date ROADMAP.md.
    test('update-plan-progress: idempotent re-run reports updated:false, does not rewrite', () => {
      tmpDir = createTempProject();
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'ROADMAP.md'),
        [
          '# Roadmap', '',
          '- [ ] **Phase 1: Test** - description', '',
          '### Phase 1: Test', '**Goal:** Test goal', '**Plans:** TBD', '',
          '## Progress', '',
          '| Phase | Milestone | Plans Complete | Status | Completed |',
          '|-------|-----------|----------------|--------|-----------|',
          '| 1. Test | v1.0 | 0/1 | Planned | - |',
          '',
        ].join('\n'),
      );
      const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
      fs.mkdirSync(p1, { recursive: true });
      fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan 1');
      fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary 1');
      fs.writeFileSync(path.join(p1, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');

      const first = captureCliIO(() => { roadmapLib.cmdRoadmapUpdatePlanProgress(stubProjectContext(tmpDir), '1', false); });
      const firstOut = JSON.parse(first.stdout);
      assert.strictEqual(firstOut.updated, true, 'setup: first run must be a real change');

      const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
      const beforeSecond = fs.readFileSync(roadmapPath, 'utf-8');
      const beforeMtime = fs.statSync(roadmapPath).mtimeMs;

      const second = captureCliIO(() => { roadmapLib.cmdRoadmapUpdatePlanProgress(stubProjectContext(tmpDir), '1', false); });
      const secondOut = JSON.parse(second.stdout);

      assert.strictEqual(secondOut.updated, false, 'idempotent re-run must not report updated:true');
      assert.strictEqual(
        secondOut.reason,
        "no changes were needed — ROADMAP.md already reflects this phase's plan/summary counts and status",
      );
      assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), beforeSecond, 'ROADMAP.md bytes must not change');
      assert.strictEqual(fs.statSync(roadmapPath).mtimeMs, beforeMtime, 'ROADMAP.md must not be rewritten (no write call)');
      assert.match(
        second.stderr,
        /^\[gsd-tools\] WARNING: roadmap update-plan-progress skipped — no changes were needed;/,
      );
    });

    // Row 12 (boundary — must not regress; pre-existing coverage exists
    // above under "updates progress and checks checkbox on completion").
    test('update-plan-progress: real change still reports updated:true', () => {
      tmpDir = createTempProject();
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'ROADMAP.md'),
        [
          '# Roadmap', '',
          '### Phase 1: Test', '**Goal:** Test goal', '**Plans:** TBD', '',
          '## Progress', '',
          '| Phase | Milestone | Plans Complete | Status | Completed |',
          '|-------|-----------|----------------|--------|-----------|',
          '| 1. Test | v1.0 | 0/2 | Planned | - |',
          '',
        ].join('\n'),
      );
      const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
      fs.mkdirSync(p1, { recursive: true });
      fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan 1');
      fs.writeFileSync(path.join(p1, '01-02-PLAN.md'), '# Plan 2');
      fs.writeFileSync(path.join(p1, '01-01-SUMMARY.md'), '# Summary 1');

      const { stdout, stderr } = captureCliIO(() => { roadmapLib.cmdRoadmapUpdatePlanProgress(stubProjectContext(tmpDir), '1', false); });
      const out = JSON.parse(stdout);
      assert.strictEqual(out.updated, true);
      assert.strictEqual(stderr, '', 'a real change must not emit a decline disclosure');
      const roadmapContent = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
      assert.ok(roadmapContent.includes('1/2'), 'roadmap should contain updated plan count');
    });

    // Row 13 (helper adoption — same reason/computed values, stderr now emitted).
    test('update-plan-progress: missing roadmap still discloses via stderr', () => {
      // createTempProject() never writes a ROADMAP.md itself — no ROADMAP.md
      // is created at all, which is the fixture this row needs.
      tmpDir = createTempProject();
      const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
      fs.mkdirSync(p1, { recursive: true });
      fs.writeFileSync(path.join(p1, '01-01-PLAN.md'), '# Plan 1');

      const { stdout, stderr } = captureCliIO(() => { roadmapLib.cmdRoadmapUpdatePlanProgress(stubProjectContext(tmpDir), '1', false); });
      const out = JSON.parse(stdout);
      assert.strictEqual(out.updated, false);
      assert.strictEqual(out.reason, 'ROADMAP.md not found');
      assert.strictEqual(out.plan_count, 1);
      assert.strictEqual(out.summary_count, 0);
      assert.match(stderr, /^\[gsd-tools\] WARNING: roadmap update-plan-progress skipped — ROADMAP\.md not found\./);
    });

    // Row 14 (helper adoption — the issue's own cited "correct" example).
    test('update-plan-progress: zero plans still discloses via stderr', () => {
      tmpDir = createTempProject();
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'ROADMAP.md'),
        ['# Roadmap', '', '### Phase 1: Test', '**Goal:** Test goal', ''].join('\n'),
      );
      const p1 = path.join(tmpDir, '.planning', 'phases', '01-test');
      fs.mkdirSync(p1, { recursive: true });
      fs.writeFileSync(path.join(p1, '01-CONTEXT.md'), '# Context');

      const { stdout, stderr } = captureCliIO(() => { roadmapLib.cmdRoadmapUpdatePlanProgress(stubProjectContext(tmpDir), '1', false); });
      const out = JSON.parse(stdout);
      assert.strictEqual(out.updated, false);
      assert.strictEqual(out.reason, 'No plans found');
      assert.strictEqual(out.plan_count, 0);
      assert.strictEqual(out.summary_count, 0);
      assert.match(stderr, /^\[gsd-tools\] WARNING: roadmap update-plan-progress skipped — no plans found for this phase\./);
    });
  });

  describe('cmdRoadmapAnnotateDependencies', () => {
    let tmpDir;
    afterEach(() => { if (tmpDir) cleanup(tmpDir); });

    // Row 15 (signature A) — the phase number does not resolve to any phase
    // directory at all (distinct from "resolves with zero plans", row 16).
    test('annotate-dependencies: unresolvable phase reports phase-not-found', () => {
      tmpDir = createTempProject();
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'ROADMAP.md'),
        ['# Roadmap', '', '### Phase 1: Foundation', '**Goal:** Set up project', ''].join('\n'),
      );
      // No .planning/phases/* directory for phase 2 anywhere on disk.

      const { stdout, stderr } = captureCliIO(() => { roadmapLib.cmdRoadmapAnnotateDependencies(stubProjectContext(tmpDir), '2', false); });
      const out = JSON.parse(stdout);
      assert.strictEqual(out.updated, false);
      assert.strictEqual(out.reason, 'phase 2 not found');
      assert.match(stderr, /^\[gsd-tools\] WARNING: roadmap annotate-dependencies skipped — phase "2" not found\./);
    });

    // Row 16 (boundary vs #15) — the phase resolves to a real directory, but
    // that directory has zero plan files in it.
    test('annotate-dependencies: phase with no plans reports no-plans, distinct from phase-not-found', () => {
      tmpDir = createTempProject();
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'ROADMAP.md'),
        ['# Roadmap', '', '### Phase 1: Foundation', '**Goal:** Set up project', ''].join('\n'),
      );
      fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-foundation'), { recursive: true });

      const { stdout, stderr } = captureCliIO(() => { roadmapLib.cmdRoadmapAnnotateDependencies(stubProjectContext(tmpDir), '1', false); });
      const out = JSON.parse(stdout);
      assert.strictEqual(out.updated, false);
      assert.strictEqual(out.reason, 'phase 1 has no plans');
      assert.notStrictEqual(out.reason, 'phase 1 not found', 'must be a distinct string from the not-found case');
      assert.match(stderr, /^\[gsd-tools\] WARNING: roadmap annotate-dependencies skipped — phase "1" has no plans\./);
    });

    // Row 17 (helper adoption).
    test('annotate-dependencies: missing roadmap still discloses via stderr', () => {
      // createTempProject() never writes a ROADMAP.md itself — no ROADMAP.md
      // is created at all, which is the fixture this row needs.
      tmpDir = createTempProject();

      const { stdout, stderr } = captureCliIO(() => { roadmapLib.cmdRoadmapAnnotateDependencies(stubProjectContext(tmpDir), '1', false); });
      const out = JSON.parse(stdout);
      assert.strictEqual(out.updated, false);
      assert.strictEqual(out.reason, 'ROADMAP.md not found');
      assert.match(stderr, /^\[gsd-tools\] WARNING: roadmap annotate-dependencies skipped — ROADMAP\.md not found\./);
    });

    // Row 18 (helper adoption) — every plan file in the phase is unreadable.
    // Method-monkeypatch fault injection (CONTRIBUTING's cross-platform IO
    // rule) rather than chmod: a real PLAN.md exists and is discoverable by
    // findPhaseInternal, but fs.readFileSync throws for that exact path,
    // deterministically on every platform/CI user (root Docker included).
    test('annotate-dependencies: unreadable plans still discloses via stderr', () => {
      tmpDir = createTempProject();
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'ROADMAP.md'),
        [
          '# Roadmap', '',
          '### Phase 1: Foundation', '**Goal:** Set up project', '**Plans:** 1 plan', '',
          'Plans:', '- [ ] 01-01-PLAN.md — Set up DB', '',
        ].join('\n'),
      );
      const p1 = path.join(tmpDir, '.planning', 'phases', '01-foundation');
      fs.mkdirSync(p1, { recursive: true });
      const planPath = path.join(p1, '01-01-PLAN.md');
      // A minimal, well-formed PLAN.md — content is irrelevant since the
      // injected fs.readFileSync failure below fires before it is ever read.
      fs.writeFileSync(planPath, '---\nphase: "1"\nplan: "01-01"\nwave: 1\n---\n\n<objective>\nPlan 1\n</objective>\n');

      const originalReadFileSync = fs.readFileSync;
      fs.readFileSync = (filePath, ...rest) => {
        if (filePath === planPath) throw new Error('simulated unreadable plan file (#3957 row 18)');
        return originalReadFileSync(filePath, ...rest);
      };
      let stdout, stderr;
      try {
        ({ stdout, stderr } = captureCliIO(() => { roadmapLib.cmdRoadmapAnnotateDependencies(stubProjectContext(tmpDir), '1', false); }));
      } finally {
        fs.readFileSync = originalReadFileSync;
      }

      const out = JSON.parse(stdout);
      assert.strictEqual(out.updated, false);
      assert.strictEqual(out.reason, 'could not read plan frontmatter');
      assert.match(stderr, /^\[gsd-tools\] WARNING: roadmap annotate-dependencies skipped — could not read plan frontmatter/);
    });
  });
});

// ─── #4741: a superseded plan must not be ticked from its SUMMARY ────────────

describe('roadmap update-plan-progress — superseded plans (#4741)', () => {
  // The issue's self-contained fixture: phase 1 with an active plan (01-01)
  // and a superseded plan (01-02, `status: superseded` in the PLAN
  // frontmatter), each with a SUMMARY file. The count excludes the superseded
  // plan (#2349) while the checkbox tick iterated the raw summaries — so the
  // ROADMAP read "1/1 plans executed" above two checked rows.
  function write4741World(tmpDir, opts = {}) {
    const {
      supersededPlanStatus = 'superseded',
      supersededSummaryStatus = 'halted',
      includeSupersededSummary = true,
      activeSummaryStatus = 'complete',
      roadmap = null,
    } = opts;
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '01-demo'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      roadmap ?? [
        '# Roadmap',
        '',
        '### Phase 1: Demo',
        '',
        '**Goal:** demo',
        '',
        '**Plans:** 2 plans',
        '',
        'Plans:',
        '',
        '- [ ] 01-01-PLAN.md — first',
        '- [ ] 01-02-PLAN.md — second',
        '',
      ].join('\n'),
    );
    const plan = (num, extra) =>
      `---\nphase: 01-demo\nplan: ${num}\ntype: execute\nwave: 1\ndepends_on: []\nfiles_modified: []\nautonomous: true${extra ? `\n${extra}` : ''}\n---\n`;
    fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '01-demo', '01-01-PLAN.md'), plan('01'));
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'phases', '01-demo', '01-02-PLAN.md'),
      plan('02', `status: ${supersededPlanStatus}`),
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'phases', '01-demo', '01-01-SUMMARY.md'),
      `---\nphase: 01-demo\nplan: 01\nstatus: ${activeSummaryStatus}\n---\n`,
    );
    if (includeSupersededSummary) {
      fs.writeFileSync(
        path.join(tmpDir, '.planning', 'phases', '01-demo', '01-02-SUMMARY.md'),
        `---\nphase: 01-demo\nplan: 02\nstatus: ${supersededSummaryStatus}\n---\n`,
      );
    }
  }

  function runUpdate(tmpDir) {
    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    return JSON.parse(result.output);
  }

  test('#4741: a superseded plan is not ticked even when its SUMMARY exists', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    write4741World(tmpDir);

    const output = runUpdate(tmpDir);
    assert.strictEqual(output.plan_count, 1, 'the superseded plan is excluded from the count');
    assert.strictEqual(output.summary_count, 1);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('- [x] 01-01-PLAN.md'), 'the active executed plan ticks');
    assert.ok(
      roadmap.includes('- [ ] 01-02-PLAN.md'),
      'the superseded plan must stay unchecked — a plan the tool does not count must not read as executed',
    );
    assert.ok(roadmap.includes('1/1 plans executed'), 'the count line agrees with the checkboxes');
  });

  test('#4741: the superseded filter ignores the SUMMARY\'s own status', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    write4741World(tmpDir, { supersededSummaryStatus: 'complete' });

    runUpdate(tmpDir);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(
      roadmap.includes('- [ ] 01-02-PLAN.md'),
      'a superseded plan with a COMPLETE summary still must not read as executed',
    );
  });

  test('#4741: the inserted-rows tick path respects the superseded filter too', (t) => {
    // Loop 2 fires when a countable plan's row is MISSING (insertion path):
    // pre-existing superseded row + missing countable row. Before the fix the
    // insertion path's tick loop iterated the raw summaries and ticked the
    // pre-existing superseded row as well.
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    write4741World(tmpDir, {
      roadmap: [
        '# Roadmap',
        '',
        '### Phase 1: Demo',
        '',
        '**Goal:** demo',
        '',
        '**Plans:** 2 plans',
        '',
        'Plans:',
        '',
        '- [ ] 01-02-PLAN.md — second',
        '',
      ].join('\n'),
    });

    const output = runUpdate(tmpDir);
    assert.strictEqual(output.plan_count, 1);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('- [x] 01-01-PLAN.md'), 'the inserted countable row is ticked (it has a summary)');
    assert.ok(
      roadmap.includes('- [ ] 01-02-PLAN.md'),
      'the pre-existing superseded row must stay unchecked even on the insertion path',
    );
  });

  test('#4741 negative space: a superseded plan without a summary stays unchecked', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    write4741World(tmpDir, { includeSupersededSummary: false });

    const output = runUpdate(tmpDir);
    assert.strictEqual(output.plan_count, 1);
    assert.strictEqual(output.summary_count, 1);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('- [ ] 01-02-PLAN.md'), 'no summary → no tick (existing behavior preserved)');
  });

  test('#4741 negative space: a halted summary on an ACTIVE plan still ticks (#2830)', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    // #2830: `status: halted` on a plan that still COUNTS is executed-by-design.
    // The active plan's SUMMARY carries `halted` here; the superseded plan's
    // row must still stay unchecked in the same document.
    write4741World(tmpDir, { activeSummaryStatus: 'halted' });

    const output = runUpdate(tmpDir);
    assert.strictEqual(output.plan_count, 1, 'only the superseded plan is excluded');
    assert.strictEqual(output.summary_count, 1);

    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.ok(roadmap.includes('- [x] 01-01-PLAN.md'), 'a halted summary on an ACTIVE plan ticks (#2830)');
    assert.ok(
      roadmap.includes('- [ ] 01-02-PLAN.md'),
      'and the superseded plan stays unchecked in the same document',
    );
    assert.ok(roadmap.includes('1/1 plans executed'), 'numbers and checkboxes agree');
  });
});

// ─── #4786: suffix-less hand-written plan lists tick in place, never duplicated ──

describe('#4786: suffix-less hand-written plan lists are recognized, not duplicated', () => {
  let tmpDir;
  let roadmapPath;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-4786-');
    roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function writtenAfter() {
    return fs.readFileSync(roadmapPath, 'utf-8');
  }

  test('#4786: a suffix-less hand-written plan list is ticked in place, never duplicated', () => {
    // The issue's measured shape: a hand-written list WITHOUT the -PLAN.md
    // suffix, carrying em-dash descriptions. The old detection keyed on the
    // full plan filename, counted every plan "missing", and inserted a
    // canonical list above the hand-written one (32 checkbox lines for 16
    // plans, exit 0).
    fs.writeFileSync(roadmapPath, [
      '# ROADMAP',
      '',
      '### Phase 5: test phase',
      '',
      '**Plans:** 2/3 plans executed',
      '',
      'Plans:',
      '',
      '- [x] 5-01 — first: does the thing with a long hand-written description',
      '- [x] 5-02 — second: does the other thing through submit(true)',
      '- [ ] 5-03 — union run, redeploy and demo rebuild, live measurement',
      '',
    ].join('\n'));
    createPhaseWithPlans(tmpDir, '5', [
      '5-01-PLAN.md',
      '5-02-PLAN.md',
      '5-03-PLAN.md',
    ]);
    // All three plans have summaries (the issue's shape: the call lands the
    // last summary, 15/16 → 16/16). #4741: only plans the count counts are
    // tickable — a summary-less row is correctly left alone.
    for (const n of ['5-01', '5-02', '5-03']) {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '05-test-phase', `${n}-SUMMARY.md`), '# Summary\n');
    }

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    const parsed = JSON.parse(result.output);
    assert.equal(parsed.updated, true, 'the unchecked plan must be ticked');
    assert.ok(
      writtenAfter(result).includes('**Plans:** 3/3 plans executed'),
      'the count line must update to 3/3',
    );

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    // The damage was the INSERTION — none may appear.
    assert.ok(!written.includes('5-01-PLAN.md'), 'no canonical row may be inserted beside a recognized suffix-less list');
    assert.ok(!written.includes('5-02-PLAN.md'), 'no canonical row may be inserted beside a recognized suffix-less list');
    assert.ok(!written.includes('5-03-PLAN.md'), 'no canonical row may be inserted beside a recognized suffix-less list');
    // The tick happened IN PLACE, with the hand-written description byte-identical.
    assert.ok(
      written.includes('- [x] 5-03 — union run, redeploy and demo rebuild, live measurement'),
      `the unchecked suffix-less row must be ticked in place with its description intact; ROADMAP:\n${written}`,
    );
    assert.ok(
      written.includes('- [x] 5-01 — first: does the thing with a long hand-written description'),
      'already-ticked rows must be byte-identical',
    );
    assert.equal(
      (written.match(/- \[.\] 5-0/g) || []).length,
      3,
      `exactly three checkbox rows must remain (no duplication); ROADMAP:\n${written}`,
    );
  });

  test('#4786: a stem does not match a longer plan id', () => {
    // Boundary: the new stem recognition must not let `- [x] 5-011` satisfy
    // plan 5-01 (5-011 is a different plan). 5-01 carries no recognizable row,
    // so the #1163 fresh-template insertion still fires for it — that is the
    // documented contract; the pin is that 5-011 is not treated as 5-01.
    fs.writeFileSync(roadmapPath, [
      '# ROADMAP',
      '',
      '### Phase 5: test phase',
      '',
      'Plans:',
      '',
      '- [x] 5-011 — bogus longer id, not plan 5-01',
      '',
    ].join('\n'));
    createPhaseWithPlans(tmpDir, '5', [
      '5-01-PLAN.md',
      '5-02-PLAN.md',
      '5-03-PLAN.md',
    ]);

    const result = runGsdTools(['roadmap', 'update-plan-progress', '5'], tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);

    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(written.includes('- [ ] 5-01-PLAN.md'), '5-01 must still count as missing (5-011 is a different plan)');
    assert.ok(written.includes('- [ ] 5-02-PLAN.md') && written.includes('- [ ] 5-03-PLAN.md'),
      'all genuinely absent plans still insert');
    assert.equal(
      (written.match(/- \[.\] 5-0/g) || []).length,
      4,
      `3 inserted rows + the hand-written 5-011 row; ROADMAP:\n${written}`,
    );
  });
});

// ─── #4801: archived phase directories resolve in init.manager ──────────────

describe('#4801: init.manager resolves archived phase directories', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-4801-');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function writeState4801() {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nstatus: active\n---\n# State\n');
  }

  function writeRoadmap4801() {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), [
      '# Roadmap',
      '',
      '### Phase 3: shipped',
      '',
      'Goal: shipped before archive',
      '',
      '### Phase 5: live',
      '',
      'Goal: in progress',
      '',
      '### Phase 7: never started',
      '',
      'Goal: not started',
      '',
    ].join('\n'));
  }

  function seedArchivedPhase() {
    // An archived, shipped phase: PLAN + SUMMARY + a NEWER passing VERIFICATION
    // (mtime discipline per the #3057 fixture — the verification must postdate
    // the summary for the completion projection to read it as fresh).
    const arch = path.join(tmpDir, '.planning', 'milestones', 'v0.1-phases', '03-shipped');
    fs.mkdirSync(arch, { recursive: true });
    fs.writeFileSync(path.join(arch, '03-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(arch, '03-01-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(arch, '03-VERIFICATION.md'), '---\nstatus: passed\n---\n\n# Verification\n');
    const older = new Date('2026-01-01T00:00:00.000Z');
    const newer = new Date('2026-01-01T00:01:00.000Z');
    fs.utimesSync(path.join(arch, '03-01-SUMMARY.md'), older, older);
    fs.utimesSync(path.join(arch, '03-VERIFICATION.md'), newer, newer);
  }

  test('#4801: an archived phase directory resolves and reports complete', () => {
    writeState4801();
    writeRoadmap4801();
    seedArchivedPhase();
    // A live in-progress phase and a never-started phase for contrast.
    const live = path.join(tmpDir, '.planning', 'phases', '05-live');
    fs.mkdirSync(live, { recursive: true });
    fs.writeFileSync(path.join(live, '05-01-PLAN.md'), '# Plan\n');

    const output = JSON.parse(runGsdTools(['query', 'init.manager'], tmpDir).output);
    const rows = new Map(output.phases.map((p) => [String(p.number), p]));

    const archived = rows.get('3');
    assert.ok(archived, 'the archived phase must appear in the enumeration');
    assert.notStrictEqual(archived.disk_status, 'no_directory',
      'an archived phase directory must resolve — no_directory means never started');
    assert.strictEqual(archived.phase_complete, true,
      'an archived phase with a passed verification reports complete');
    const neverStarted = rows.get('7');
    assert.strictEqual(neverStarted.disk_status, 'no_directory',
      'a never-started phase still reports no_directory');
  });

  test('#4801: a live in-progress phase is unchanged by the archived-resolution swap', () => {
    writeState4801();
    writeRoadmap4801();
    seedArchivedPhase();
    const live = path.join(tmpDir, '.planning', 'phases', '05-live');
    fs.mkdirSync(live, { recursive: true });
    fs.writeFileSync(path.join(live, '05-01-PLAN.md'), '# Plan\n');

    const output = JSON.parse(runGsdTools(['query', 'init.manager'], tmpDir).output);
    const row = output.phases.find((p) => String(p.number) === '5');
    assert.strictEqual(row.phase_complete, false);
    assert.ok(['planned', 'empty', 'no_directory'].includes(row.disk_status),
      `live plan-less phase stays incomplete; got ${row.disk_status}`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #4906 Phase 2 (.gsd/phase/feat-4906-phase2-field-writes/50-test-matrix.md):
// cmdRoadmapUpdatePlanProgress's `**Plans:**` write migrated onto the
// PlanningDoc parse -> setFieldValue -> serialize seam (src/planning-document.
// cjs). Row numbers refer to the locked matrix.
//
// Row 6 (a bracketed HUMAN annotation, e.g. `[Deferred pending re-scope]`,
// must not be mistaken for the fresh-template placeholder) is #3584 Finding
// A's own regression fixture and is already covered — see tests/phase.test.
// cjs's "case 11 — a bracketed human annotation is preserved verbatim, not
// mistaken for the template placeholder" in the `bug #3584` describe block —
// not duplicated here per the fixture-provenance rule.
//
// Row 13 (parity between phase.cts and roadmap.cts for identical numeric
// inputs) is asserted once, at tests/phase.test.cjs's "row 13" test above;
// not duplicated here.
// ─────────────────────────────────────────────────────────────────────────────
describe('#4906 Phase 2: cmdRoadmapUpdatePlanProgress Plans-line seam migration (site 2)', () => {
  let tmpDir;
  let roadmapPath;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-4906-roadmap-');
    roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function seedPhase10(plansLine, { verified = true } = {}) {
    fs.writeFileSync(
      roadmapPath,
      [
        '# Roadmap', '',
        '- [ ] **Phase 10: Test Phase**', '',
        '### Phase 10: Test Phase',
        '**Goal:** goal',
        plansLine, '',
        '## Progress', '',
        '| Phase | Plans Complete | Status | Completed |',
        '|-------|----------------|--------|-----------|',
        '| 10 Test Phase | 0/1 | Not started | - |', '',
      ].join('\n'),
    );
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '10-test-phase');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '10-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(phaseDir, '10-01-SUMMARY.md'), '# Summary\n');
    if (verified) {
      fs.writeFileSync(path.join(phaseDir, '10-VERIFICATION.md'), '---\nstatus: passed\n---\n\n# Verification\n');
    }
    return phaseDir;
  }

  function plansLineIn(content) {
    // Recognizes both BOLD_FIELD_RE spellings (colon inside `**Plans:**` and
    // colon outside `**Plans**:`, the canonical templates/roadmap.md shape) —
    // rows 4/5 below seed the colon-outside spelling, and a finder anchored
    // to only one spelling silently reports "field not found" (`undefined`)
    // rather than a real assertion failure, masking whichever bug is actually
    // present. Caught by gsd-test (#4906 Phase 2 verification run).
    return content.split(/\r?\n/).find((l) => /^\*\*Plans(?::\*\*|\*\*:)/.test(l.trim()));
  }

  test('row 2 (non-regression of #2853/#3584): trailing prose survives migration', () => {
    const annotation = '— replanned per review';
    seedPhase10(`**Plans:** 1 plans ${annotation}`);
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    const line = plansLineIn(fs.readFileSync(roadmapPath, 'utf-8'));
    assert.equal(line, `**Plans:** 1/1 plans complete ${annotation}`,
      'annotation must survive byte-for-byte after the count bump');
  });

  test('row 3: a Plans line with a real count and no trailing content updates cleanly', () => {
    seedPhase10('**Plans:** 1 plans');
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    const line = plansLineIn(fs.readFileSync(roadmapPath, 'utf-8'));
    assert.equal(line, '**Plans:** 1/1 plans complete');
  });

  test('row 4: the fresh-template placeholder is replaced with the real count', () => {
    seedPhase10('**Plans**: [Number of plans, e.g., "3 plans" or "TBD"]');
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    const line = plansLineIn(fs.readFileSync(roadmapPath, 'utf-8'));
    assert.equal(line, '**Plans**: 1/1 plans complete');
  });

  test('row 5: freeform prose (not the template placeholder, not a real count) is left untouched', () => {
    seedPhase10('**Plans**: TBD — annotation');
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    const line = plansLineIn(fs.readFileSync(roadmapPath, 'utf-8'));
    assert.equal(line, '**Plans**: TBD — annotation', 'freeform prose must never be classified as a writable count');
  });

  test('row 7: a missing Plans field does not crash roadmap.update-plan-progress', () => {
    fs.writeFileSync(
      roadmapPath,
      [
        '# Roadmap', '',
        '- [ ] **Phase 10: Test Phase**', '',
        '### Phase 10: Test Phase',
        '**Goal:** goal', '',
        '## Progress', '',
        '| Phase | Plans Complete | Status | Completed |',
        '|-------|----------------|--------|-----------|',
        '| 10 Test Phase | 0/1 | Not started | - |', '',
      ].join('\n'),
    );
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '10-test-phase');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '10-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(phaseDir, '10-01-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(phaseDir, '10-VERIFICATION.md'), '---\nstatus: passed\n---\n\n# Verification\n');

    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `must not crash on a missing Plans field: ${result.error}`);
  });

  test('row 9: the write does not escape its confinement window into a sibling phase', () => {
    const annotation = '— do not touch';
    fs.writeFileSync(
      roadmapPath,
      [
        '# Roadmap', '',
        '- [ ] **Phase 10: Test Phase**',
        '- [ ] **Phase 11: Sibling Phase**', '',
        '### Phase 10: Test Phase',
        '**Goal:** goal',
        '**Plans:** 1 plans', '',
        '### Phase 11: Sibling Phase',
        '**Goal:** sibling goal',
        `**Plans:** 0/1 plans ${annotation}`, '',
        '## Progress', '',
        '| Phase | Plans Complete | Status | Completed |',
        '|-------|----------------|--------|-----------|',
        '| 10 Test Phase | 0/1 | Not started | - |',
        '| 11 Sibling Phase | 0/1 | Not started | - |', '',
      ].join('\n'),
    );
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '10-test-phase');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '10-01-PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(phaseDir, '10-01-SUMMARY.md'), '# Summary\n');
    fs.writeFileSync(path.join(phaseDir, '10-VERIFICATION.md'), '---\nstatus: passed\n---\n\n# Verification\n');

    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    const lines = fs.readFileSync(roadmapPath, 'utf-8')
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith('**Plans:**'));
    assert.equal(lines[0], '**Plans:** 1/1 plans complete', 'phase 10 (the target) is rewritten');
    assert.equal(lines[1], `**Plans:** 0/1 plans ${annotation}`,
      "phase 11's own Plans line must stay untouched by phase 10's write");
  });

  test('row 10: a migrated Plans write round-trips identically through the seam\'s own read path', () => {
    seedPhase10('**Plans:** 1 plans');
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    const written = fs.readFileSync(roadmapPath, 'utf-8');
    const { parsePlanningDoc, findField, readNode } = require('../gsd-core/bin/lib/planning-document.cjs');
    const parsed = parsePlanningDoc(written, 'ROADMAP.md');
    assert.ok(parsed.ok, 'the written ROADMAP.md must remain parseable by the same seam');
    const fieldId = findField(parsed.value, 'Plans');
    assert.ok(fieldId, 'the Plans field must still be locatable');
    const read = readNode(parsed.value, fieldId);
    assert.ok(read.ok, 'the Plans field must remain readable');
    assert.equal(read.value, '1/1 plans complete', 'round-tripped value matches exactly what was computed');
  });

  // #4947: the verb owns the count token AND the pending-plan list it derives
  // from — a glued tail naming plans that now have SUMMARY files is reconciled;
  // every other word of the annotation stays the operator's.
  function addPhase10Plan(planId) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '10-test-phase', `${planId}-PLAN.md`), '# Plan\n');
  }

  test('#4947 row 11: a pending-plan clause naming only now-summarized plans is dropped, the rest of the annotation kept', () => {
    seedPhase10('**Plans:** 0/1 plans executed in 11 waves; 1 gap-closure plan pending (10-01)');
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    assert.equal(plansLineIn(fs.readFileSync(roadmapPath, 'utf-8')), '**Plans:** 1/1 plans complete in 11 waves');
  });

  test('#4947 row 12: a pending-plan clause keeps the still-pending ids and recounts them', () => {
    seedPhase10('**Plans:** 0/2 plans executed in 3 waves; 2 gap-closure plans pending (10-01, 10-02)');
    addPhase10Plan('10-02');
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    assert.equal(
      plansLineIn(fs.readFileSync(roadmapPath, 'utf-8')),
      '**Plans:** 1/2 plans executed in 3 waves; 1 gap-closure plan pending (10-02)',
    );
  });

  test('#4947 row 13: a pending clause naming ids this command cannot match is left untouched', () => {
    seedPhase10('**Plans:** 0/1 plans executed; 1 follow-up plan pending (see backlog)');
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    assert.equal(
      plansLineIn(fs.readFileSync(roadmapPath, 'utf-8')),
      '**Plans:** 1/1 plans complete; 1 follow-up plan pending (see backlog)',
    );
  });

  test('#4947 row 14: a bare TBD value is replaced with the computed count (annotated TBD stays row 5)', () => {
    seedPhase10('**Plans**: TBD');
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    assert.equal(plansLineIn(fs.readFileSync(roadmapPath, 'utf-8')), '**Plans**: 1/1 plans complete');
  });

  test('#4947 row 15: inserting the checklist under a TBD Plans line leaves no TBD behind', () => {
    seedPhase10('**Plans**: TBD', { verified: false });
    addPhase10Plan('10-02');
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    const written = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(!/\bTBD\b/.test(written), 'no TBD placeholder remains');
    assert.ok(written.includes('**Plans**: 1/2 plans executed\n- [x] 10-01-PLAN.md\n- [ ] 10-02-PLAN.md'), written);
  });

  test('#4947 row 16: a word-prefixed Progress cell is reported, not silently skipped, when the heading is still written', () => {
    seedPhase10('**Plans**: 0/1 plans');
    fs.writeFileSync(
      roadmapPath,
      fs.readFileSync(roadmapPath, 'utf-8').replace('| 10 Test Phase |', '| Phase 10 |'),
    );
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    const output = JSON.parse(result.output);
    assert.strictEqual(output.updated, true);
    assert.ok(Array.isArray(output.warnings) && output.warnings.some((w) => /Progress table/.test(w)),
      `expected a Progress-table warning, got ${JSON.stringify(output.warnings)}`);
    assert.ok(fs.readFileSync(roadmapPath, 'utf-8').includes('| Phase 10 | 0/1 | Not started | - |'),
      'the unrecognized row stays byte-identical (#4247 decision)');
  });

  test('#4947 row 17: a recognized Progress row produces no warnings', () => {
    seedPhase10('**Plans**: 0/1 plans');
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    assert.equal(JSON.parse(result.output).warnings, undefined);
  });

  test('row 12: the Plans-line migration is CRLF-safe', () => {
    const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
    const annotation = '— crlf annotation';
    seedPhase10(`**Plans:** 1 plans ${annotation}`);
    const lf = fs.readFileSync(roadmapPath, 'utf-8');
    fs.writeFileSync(roadmapPath, splitLines(lf).join('\r\n'));
    const result = runGsdTools('roadmap update-plan-progress 10', tmpDir);
    assert.ok(result.success, `command failed: ${result.error}`);
    const written = fs.readFileSync(roadmapPath, 'utf-8');
    const line = splitLines(written).find((l) => l.trim().startsWith('**Plans:**'));
    assert.equal(line, `**Plans:** 1/1 plans complete ${annotation}`,
      'CRLF source must not corrupt the offset or strand/duplicate the annotation');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #4965 — roadmap_complete must read each phase's OWN checklist checkbox
// ─────────────────────────────────────────────────────────────────────────────
//
// collectAnalyzePhases's checkboxPattern used an unanchored `-\s*\[(x| )\]\s*.*<label>`
// fragment: the `.*` let "Phase N" match anywhere in ANY checklist line's free-form
// description, and `content.match()` returns only the FIRST hit in the whole
// document — so an earlier, unrelated line whose prose merely mentions "Phase N"
// shadowed that phase's own checkbox line. Fix: anchor to line start and require
// the label to be the first thing after the checkbox (tolerating only an optional
// `**` bold marker), never `.*` free-form prose.
describe('#4965: roadmap analyze checkbox regex must not read another phase\'s line', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function writeRoadmapWithChecklist(checklistLines) {
    const body = [
      '# Roadmap',
      '',
      ...checklistLines,
      '',
      '### Phase 1: Alpha',
      '',
      '**Goal:** alpha',
      '',
      '### Phase 2: Beta',
      '',
      '**Goal:** beta',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), body);
  }

  function analyze() {
    const result = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    return JSON.parse(result.output);
  }

  function phase(output, number) {
    const p = output.phases.find((ph) => ph.number === number);
    assert.ok(p, `phase ${number} must appear in analyze output; got: ${JSON.stringify(output.phases)}`);
    return p;
  }

  // Issue #4965 repro A (false negative): phase 1's own line is UNCHECKED but
  // mentions "Phase 2" in its description; phase 2's own line is CHECKED.
  // Buggy behavior: phase 2 reads false (shadowed by phase 1's unticked line,
  // matched first by the unanchored `.*` pattern).
  test('#4965 repro A: an earlier unticked line mentioning this phase does not shadow its own ticked line', () => {
    writeRoadmapWithChecklist([
      '- [ ] **Phase 1: Alpha** — Extends the Phase 2 store',
      '- [x] **Phase 2: Beta** — done',
    ]);
    const output = analyze();
    assert.strictEqual(phase(output, '1').roadmap_complete, false, "phase 1's own line is unticked");
    assert.strictEqual(phase(output, '2').roadmap_complete, true, "phase 2's own line is ticked — must not be shadowed by phase 1's mention of it");
  });

  // Issue #4965 repro B (false positive): phase 1's own line is CHECKED and
  // mentions "Phase 2" in its description; phase 2's own line is UNCHECKED.
  // Buggy behavior: phase 2 reads true (shadowed by phase 1's ticked line).
  test('#4965 repro B: an earlier ticked line mentioning this phase does not shadow its own unticked line', () => {
    writeRoadmapWithChecklist([
      '- [x] **Phase 1: Alpha** — Lands before Phase 2 Beta',
      '- [ ] **Phase 2: Beta** — not started',
    ]);
    const output = analyze();
    assert.strictEqual(phase(output, '1').roadmap_complete, true, "phase 1's own line is ticked");
    assert.strictEqual(phase(output, '2').roadmap_complete, false, "phase 2's own line is unticked — must not be shadowed by phase 1's mention of it");
  });

  // No-decoration checklist bullet (no bold markers) must still match.
  test('#4965: an undecorated checklist bullet (no ** bold marker) still resolves roadmap_complete', () => {
    writeRoadmapWithChecklist([
      '- [x] Phase 1: Alpha',
      '- [ ] Phase 2: Beta',
    ]);
    const output = analyze();
    assert.strictEqual(phase(output, '1').roadmap_complete, true, 'plain (unbolded) ticked checklist line must still match');
    assert.strictEqual(phase(output, '2').roadmap_complete, false, 'plain (unbolded) unticked checklist line must still match');
  });

  // Boundary: two phases on adjacent lines with no blank line between them —
  // the anchor must still resolve each phase to its OWN line, not bleed into
  // the neighboring line.
  test('#4965: adjacent checklist lines with no blank line between them each resolve independently', () => {
    writeRoadmapWithChecklist([
      '- [x] **Phase 1: Alpha** — first',
      '- [x] **Phase 2: Beta** — second, mentions Phase 1 nowhere',
    ]);
    const output = analyze();
    assert.strictEqual(phase(output, '1').roadmap_complete, true);
    assert.strictEqual(phase(output, '2').roadmap_complete, true);
  });

  // Parity check (isolated-review finding): the fix reuses
  // phaseHeadingPrefixSrcFor(LABEL_ONLY, convention) unchanged, so a bracket-
  // convention project's checklist bullet (`[GSD.02] Phase N: ...`) must still
  // resolve roadmap_complete correctly — the anchor narrows what comes AFTER
  // the checkbox, it does not touch the bracket-tolerance the prefix builder
  // already provides.
  test('#4965: bracket-convention checklist bullet ([GSD.02] Phase N:) still resolves roadmap_complete', () => {
    writeRoadmapWithChecklist([
      '- [x] **[GSD.02] Phase 1: Alpha** — first',
      '- [ ] **[GSD.02] Phase 2: Beta** — second',
    ]);
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'config.json'),
      JSON.stringify({ phase_id_convention: 'bracket' }),
      'utf-8',
    );
    const output = analyze();
    assert.strictEqual(phase(output, '1').roadmap_complete, true, 'bracket-prefixed ticked bullet must still match');
    assert.strictEqual(phase(output, '2').roadmap_complete, false, 'bracket-prefixed unticked bullet must still match');
  });

  // Negative space (isolated-review finding, recorded decision — see
  // 10-diagnosis.md): the old unanchored `.*` accidentally tolerated
  // decorations between the checkbox and the label — a blockquote marker, an
  // emoji/badge, non-bold prose padding. The anchor deliberately does NOT
  // preserve that tolerance (only whitespace + one optional `**` are
  // allowed) — this is intentional narrowing, matching `cmdRoadmapAnalyze`'s
  // own already-`**`-only `checklistPattern`, not a new gap. A ticked bullet
  // decorated this way now resolves to `roadmap_complete: false` instead of
  // matching by accident.
  test('#4965: a checklist line decorated beyond an optional ** bold marker no longer matches (intentional)', () => {
    writeRoadmapWithChecklist([
      '- [x] \u{1F680} Phase 1: Alpha — emoji before the label, no bold marker',
      '- [ ] Phase 2: Beta',
    ]);
    const output = analyze();
    assert.strictEqual(phase(output, '1').roadmap_complete, false,
      'a ticked line decorated with anything beyond an optional ** must NOT match — this is the deliberate narrowing, not a regression');
  });
});

/**
 * #5542: plan-id matching in the ROADMAP plan-checkbox writers must end at a
 * real id boundary. `47-1` is a different plan from `47-10`, and `01-01` from
 * `01-01.1`; a superseded plan's summary must tick nothing.
 */
function plansRoadmap(rows) {
  return `# Roadmap

## v1.0

- [ ] **Phase 47: Foo**

### Phase 47: Foo
**Goal:** x
**Plans:** 0/2
Plans:
${rows.join('\n')}
`;
}

describe('plan-id row boundary (#5542)', () => {
  let tmpDir;
  let phaseDir;
  beforeEach(() => {
    tmpDir = createTempProject();
    phaseDir = path.join(tmpDir, '.planning', 'phases', '47-foo');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
  });
  afterEach(() => { cleanup(tmpDir); });

  const plan = (id, extraFrontmatter = '') => fs.writeFileSync(
    path.join(phaseDir, `${id}-PLAN.md`),
    `---\nphase: foo\nplan: ${id}\nwave: 1\n${extraFrontmatter}---\n# Plan\n`);
  const summary = (id) => fs.writeFileSync(
    path.join(phaseDir, `${id}-SUMMARY.md`), `---\nphase: foo\nplan: ${id}\n---\n# Summary\n`);
  const write = (rows) => fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), plansRoadmap(rows));
  const read = () => fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf8');
  const update = () => {
    const r = runGsdTools('roadmap update-plan-progress 47', tmpDir);
    assert.ok(r.success, `update-plan-progress failed: ${r.error}`);
  };

  test('update-plan-progress ticks only the row of its own plan when one id prefixes another', () => {
    plan('47-1'); plan('47-10'); summary('47-1');
    write(['- [ ] 47-10-PLAN.md', '- [ ] 47-1-PLAN.md']);
    update();
    const out = read();
    assert.match(out, /- \[ \] 47-10-PLAN\.md/);
    assert.match(out, /- \[x\] 47-1-PLAN\.md/);
  });

  test('listing order does not change which row ticks', () => {
    plan('47-1'); plan('47-10'); summary('47-1');
    write(['- [ ] 47-1-PLAN.md', '- [ ] 47-10-PLAN.md']);
    update();
    const out = read();
    assert.match(out, /- \[x\] 47-1-PLAN\.md/);
    assert.match(out, /- \[ \] 47-10-PLAN\.md/);
  });

  test('a superseded plan\'s summary ticks no live plan', () => {
    plan('47-1', 'status: superseded\n'); plan('47-10'); summary('47-1');
    write(['- [ ] 47-10-PLAN.md']);
    update();
    assert.match(read(), /- \[ \] 47-10-PLAN\.md/);
  });

  test('a dotted sub-id is a distinct plan', () => {
    plan('47-01'); plan('47-01.1'); summary('47-01');
    write(['- [ ] 47-01.1-PLAN.md', '- [ ] 47-01-PLAN.md']);
    update();
    const out = read();
    assert.match(out, /- \[ \] 47-01\.1-PLAN\.md/);
    assert.match(out, /- \[x\] 47-01-PLAN\.md/);
  });

  // Both plans summarized (summaries older than the verification report) and
  // verification passed, so `phase complete 47` is allowed to run.
  const readyToComplete = (firstPlanFrontmatter = '') => {
    plan('47-1', firstPlanFrontmatter); plan('47-10'); summary('47-1'); summary('47-10');
    const old = new Date('2000-01-01T00:00:00Z');
    for (const id of ['47-1', '47-10']) fs.utimesSync(path.join(phaseDir, `${id}-SUMMARY.md`), old, old);
    fs.writeFileSync(path.join(phaseDir, '47-VERIFICATION.md'), '---\nstatus: passed\n---\n# Verification\n');
  };

  test('phase complete flips each plan\'s own row when one id prefixes another', () => {
    readyToComplete();
    write(['- [ ] 47-10-PLAN.md', '- [ ] 47-1-PLAN.md']);
    const r = runGsdTools('phase complete 47', tmpDir);
    assert.ok(r.success, `phase complete failed: ${r.error}`);
    const out = read();
    assert.match(out, /- \[x\] 47-10-PLAN\.md/);
    assert.match(out, /- \[x\] 47-1-PLAN\.md/);
  });

  for (const [label, row, expected] of [
    ['suffix-less with a dash description', '- [ ] 47-1 — desc', '- [x] 47-1 — desc'],
    ['bold', '- [ ] **47-1**', '- [x] **47-1**'],
    ['colon', '- [ ] 47-1: desc', '- [x] 47-1: desc'],
  ]) {
    test(`existing row form still ticks: ${label}`, () => {
      plan('47-1'); summary('47-1');
      write([row]);
      update();
      assert.ok(read().includes(expected), `expected "${expected}" in:\n${read()}`);
    });
  }

  test('existing row form still ticks: slugged plan filename with a bare-id summary', () => {
    fs.writeFileSync(path.join(phaseDir, '47-01-scaffold-PLAN.md'), '---\nphase: foo\nplan: 47-01\nwave: 1\n---\n# Plan\n');
    summary('47-01');
    write(['- [ ] 47-01-scaffold-PLAN.md']);
    update();
    assert.ok(read().includes('- [x] 47-01-scaffold-PLAN.md'), read());
  });

  test('a longer numeric id row does not count as presence of its shorter prefix id', () => {
    plan('47-01'); plan('47-01-02');
    write(['- [ ] 47-01-02-PLAN.md - b']);
    update();
    assert.match(read(), /- \[ \] 47-01-PLAN\.md/, '47-01 has no row of its own, so one must be inserted');
  });

  test('a row whose id ends in sentence punctuation still ticks', () => {
    plan('47-01'); summary('47-01');
    write(['- [ ] 47-01. Setup']);
    update();
    assert.ok(read().includes('- [x] 47-01. Setup'), read());
  });

  test('phase complete does not flip the row of a superseded plan', () => {
    readyToComplete('status: superseded\n');
    write(['- [ ] 47-1-PLAN.md', '- [ ] 47-10-PLAN.md']);
    const r = runGsdTools('phase complete 47', tmpDir);
    assert.ok(r.success, `phase complete failed: ${r.error}`);
    const out = read();
    assert.match(out, /- \[ \] 47-1-PLAN\.md/);
    assert.match(out, /- \[x\] 47-10-PLAN\.md/);
  });
});

describe('phase checklist stamp is anchored to the phase\'s own bullet (#5545)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = createTempProject();
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '02-new');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n');
    fs.writeFileSync(path.join(phaseDir, '02-01-PLAN.md'), '---\nphase: new\nplan: 02-01\nwave: 1\n---\n# Plan\n');
    fs.writeFileSync(path.join(phaseDir, '02-01-SUMMARY.md'), '---\nphase: new\nplan: 02-01\n---\n# Summary\n');
    fs.writeFileSync(path.join(phaseDir, '02-VERIFICATION.md'), '---\nphase: new\nstatus: passed\n---\n# Verification\n');
  });
  afterEach(() => { cleanup(tmpDir); });

  const write = (lines) => fs.writeFileSync(
    path.join(tmpDir, '.planning', 'ROADMAP.md'), `# Roadmap\n\n## v2.0\n\n${lines.join('\n')}\n`);
  const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
  const bullets = () => splitLines(fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf8'))
    .filter((l) => /^\s*- \[/.test(l));
  const update = () => {
    const r = runGsdTools('roadmap update-plan-progress 2', tmpDir);
    assert.ok(r.success, `update-plan-progress failed: ${r.error}`);
    return JSON.parse(r.output);
  };

  test('ticks only the phase\'s own bullet, not a bullet that merely mentions it', () => {
    write(['- [ ] v1.0 - Phase 1 through Phase 2', '- [ ] **Phase 2: New**']);
    update();
    const [mention, own] = bullets();
    assert.equal(mention, '- [ ] v1.0 - Phase 1 through Phase 2');
    assert.match(own, /^- \[x\] \*\*Phase 2: New\*\* \(completed \d{4}-\d{2}-\d{2}\)$/);
  });

  test('the completion annotation stays on its own bullet when the label ends the line', () => {
    write(['- [ ] Phase 2', '- [ ] Other work']);
    update();
    const [own, other] = bullets();
    assert.match(own, /^- \[x\] Phase 2 \(completed \d{4}-\d{2}-\d{2}\)$/);
    assert.equal(other, '- [ ] Other work');
  });

  test('a bullet that only mentions the phase does not satisfy the gate', () => {
    write(['- [ ] v1.0 - Phase 1 through Phase 2']);
    const before = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf8');
    const out = update();
    assert.equal(out.updated, false);
    assert.equal(out.reason, 'missing_phase_details');
    assert.equal(fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf8'), before);
  });

  for (const [label, bullet] of [
    ['bold', '- [ ] **Phase 2: New**'],
    ['plain', '- [ ] Phase 2: New'],
    ['padded', '- [ ] Phase 02: New'],
    ['indented', '  - [ ] **Phase 2: New**'],
  ]) {
    test(`existing bullet form still ticks: ${label}`, () => {
      write([bullet]);
      update();
      assert.match(bullets()[0], /^\s*- \[x\] .*\(completed \d{4}-\d{2}-\d{2}\)$/);
    });
  }

  test('a decimal sub-phase bullet is not matched for its parent phase', () => {
    write(['- [ ] Phase 2.1: Sub']);
    const out = update();
    assert.equal(out.updated, false);
    assert.equal(bullets()[0], '- [ ] Phase 2.1: Sub');
  });

  test('an already-checked bullet still counts as a found target', () => {
    write(['- [x] **Phase 2: New** (completed 2026-01-01)']);
    const out = update();
    assert.equal(out.updated, false);
    assert.notEqual(out.reason, 'missing_phase_details');
  });

  // Intentional narrowing (the same one #4965 made for `roadmap analyze`'s
  // checklist reader): only whitespace and one optional `**` may precede the
  // label, so a decorated bullet is not the phase's own bullet.
  for (const [label, bullet] of [
    ['an emoji prefix', '- [ ] \u{1F6A7} **Phase 2: New**'],
    ['a blockquote marker', '> - [ ] **Phase 2: New**'],
    ['leading text', '- [ ] 02 - Phase 2: New'],
  ]) {
    test(`a bullet with ${label} is not the phase's own bullet (intentional)`, () => {
      write([bullet]);
      const out = update();
      assert.equal(out.updated, false);
      assert.equal(out.reason, 'missing_phase_details');
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// #5221 — active-milestone scope must not be "text after the LAST </details>"
// (a backlog <details> AFTER the active milestone), and the Status/Completed
// writes must hit the phase table, not an earlier versions table.
// ─────────────────────────────────────────────────────────────────────────────
describe('#5221: roadmap update-plan-progress — active milestone scope and phase-table targeting', () => {
  let tmpDir;
  let roadmapPath;

  beforeEach(() => {
    tmpDir = createTempProject('gsd-5221-roadmap-');
    roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  const SHIPPED = [
    '<details>',
    '<summary>✅ v1.0 Shipped</summary>',
    '',
    '### Phase 68: Old Scheduler',
    '**Plans**: 3 plans',
    '- [ ] **Phase 68: Old Scheduler**',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 68 | 0/3 | Planned | - |',
    '</details>',
    '',
  ];
  const ACTIVE = [
    '## v2.0 Active',
    '',
    '- [ ] **Phase 68: Scheduler** - ship it',
    '',
    '### Phase 68: Scheduler',
    '**Goal**: schedule',
    '**Plans**: 0/5 plans executed',
    '',
    '## Progress',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 68 | 0/5 | Planned | - |',
    '',
  ];
  const BACKLOG = [
    '## Backlog',
    '<details>',
    '<summary>Ideas</summary>',
    'later',
    '</details>',
    '',
  ];

  function seed(lines, { state = true, complete = false } = {}) {
    if (state) fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n');
    const roadmap = lines.join('\n');
    const p68 = seedPhase68WithPlans(tmpDir, { roadmap });
    if (complete) {
      for (const n of ['01', '03', '04', '05']) fs.writeFileSync(path.join(p68, `68-${n}-SUMMARY.md`), '# S\n');
      fs.writeFileSync(path.join(p68, '68-VERIFICATION.md'), '---\nstatus: passed\n---\n# V\n');
    }
    return roadmap;
  }

  // The writer re-spaces blank lines file-wide, so assert the shipped rows, not raw bytes.
  function assertShippedUntouched(out) {
    assert.ok(out.includes('- [ ] **Phase 68: Old Scheduler**'), 'shipped checkbox untouched');
    assert.ok(out.includes('| 68 | 0/3 | Planned | - |'), 'shipped table row untouched');
    assert.ok(out.includes('**Plans**: 3 plans'), 'shipped Plans line untouched');
  }

  function run() {
    const result = runGsdTools('roadmap update-plan-progress 68', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    return JSON.parse(result.output);
  }

  test('backlog </details> after the active milestone does not hide it', () => {
    seed([...SHIPPED, ...ACTIVE, ...BACKLOG], { complete: true });
    const output = run();
    assert.strictEqual(output.updated, true, JSON.stringify(output));
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.match(out, /- \[x\] \*\*Phase 68: Scheduler\*\* - ship it/);
    assert.match(out, /\*\*Plans\*\*: 5\/5 plans complete/);
    assert.match(out, /\| 68 \| 5\/5 \| Complete\s+\| \d{4}-\d{2}-\d{2} \|/);
    // same-numbered phase inside the shipped <details> is untouched
    assertShippedUntouched(out);
    assert.ok(out.includes('<summary>Ideas</summary>\nlater\n</details>'), 'backlog untouched');
  });

  test('active milestone first, shipped <details> with a same-numbered phase below it', () => {
    seed([...ACTIVE, ...SHIPPED], { complete: true });
    assert.strictEqual(run().updated, true);
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.match(out, /- \[x\] \*\*Phase 68: Scheduler\*\* - ship it/);
    assert.match(out, /\| 68 \| 5\/5 \| Complete\s+\| \d{4}-\d{2}-\d{2} \|/);
    assertShippedUntouched(out);
  });

  test('property: activeScopeStart ignores backlog </details> after the active heading and excludes every shipped block before it', () => {
    const fc = require('fast-check');
    const { activeScopeStart } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n');
    const build = (k, m) => [...Array(k).fill(SHIPPED).flat(), ...ACTIVE, ...Array(m).fill(BACKLOG).flat()].join('\n');
    fc.assert(fc.property(fc.nat({ max: 3 }), fc.nat({ max: 3 }), (k, m) => {
      const content = build(k, m);
      const at = activeScopeStart(content, resolveProjectContext(tmpDir));
      assert.strictEqual(at, activeScopeStart(build(k, 0), resolveProjectContext(tmpDir)), 'backlog blocks after the heading never move the start');
      const scope = content.slice(at);
      assert.ok(scope.trimStart().startsWith('## v2.0 Active'), `scope starts at the active milestone (k=${k})`);
      assert.ok(!scope.includes('Old Scheduler'), 'no shipped block is in scope');
    }), { numRuns: 16, seed: 5221 });
  });

  test('activeScopeStart without a resolvable heading ignores a backlog <details> between the active phases and a later backlog entry', () => {
    const { activeScopeStart } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
    const content = ['# Roadmap', '<details>', '<summary>shipped</summary>', '- [x] **Phase 1: Old**', '</details>', '',
      '- [ ] **Phase 2: Active**', '- [ ] **Phase 3: Active**', '',
      '<details>', '<summary>Backlog A</summary>', '- [ ] **Phase 999.1: A**', '</details>',
      '<details>', '<summary>Backlog B</summary>', '- [ ] **Phase 999.2: B**', '</details>'].join('\n');
    const scope = content.slice(activeScopeStart(content, resolveProjectContext(tmpDir)));
    assert.ok(scope.includes('Phase 2: Active'), 'active phases stay in scope');
    assert.ok(!scope.includes('Phase 1: Old'), 'shipped block stays out');
  });

  test('a Plans-headed Progress table directly above a shipped <details> does not leak into the shipped table', () => {
    const active = ACTIVE.map((l) => l.replace('| Phase | Plans Complete |', '| Phase | Plans |'));
    seed([...active, ...SHIPPED], { complete: true });
    assert.strictEqual(run().updated, true);
    assertShippedUntouched(fs.readFileSync(roadmapPath, 'utf-8'));
  });

  test('an active milestone wrapped in <details open> is found', () => {
    seed(['<details open>', '<summary>v2.0 Active</summary>', '', ...ACTIVE, '</details>', ''], { complete: true });
    const output = run();
    assert.notStrictEqual(output.reason, 'missing_phase_details', JSON.stringify(output));
    const a = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(a.success, a.error);
    assert.notStrictEqual(JSON.parse(a.output).roadmap_record['68'], undefined);
  });

  test('milestone-grouped progress table: the record follows the STATE.md milestone', () => {
    fs.writeFileSync(roadmapPath, [
      '# Roadmap', '', '## v2.0 Active', '', '### Phase 1: Foo', '**Goal**: foo', '',
      '## Progress', '',
      '| Phase | Milestone | Plans Complete | Status | Completed |',
      '|-------|-----------|----------------|--------|-----------|',
      '| 1 | v1.0 | 1/1 | Complete | 2026-01-01 |',
      '| 1 | v2.0 | 0/1 | Not started | - |',
      '',
    ].join('\n'));
    const record = (milestone) => {
      fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), `---\nmilestone: ${milestone}\n---\n`);
      const a = runGsdTools('roadmap analyze', tmpDir);
      assert.ok(a.success, a.error);
      return JSON.parse(a.output).roadmap_record['1'];
    };
    assert.strictEqual(record('v2.0'), false);
    assert.strictEqual(record('v1.0'), true);
  });

  test('no resolvable milestone and a backlog <details> below the active phases: still updates', () => {
    seed([...ACTIVE, ...BACKLOG], { state: false, complete: true });
    const output = run();
    assert.strictEqual(output.updated, true, JSON.stringify(output));
  });

  test('checklist-only active milestone (no Progress table) above a shipped <details>: shipped row untouched, record complete', () => {
    seed([...ACTIVE.slice(0, 8), ...SHIPPED], { complete: true });
    assert.strictEqual(run().updated, true);
    assertShippedUntouched(fs.readFileSync(roadmapPath, 'utf-8'));
    const a = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(a.success, a.error);
    assert.strictEqual(JSON.parse(a.output).roadmap_record['68'], true);
  });

  test('a ## Progress inside a shipped <details> below a Progress-less active milestone is neither written nor read', () => {
    const shippedRow = '| 68. Old | 3/3 | Planned | - |';
    seed([
      ...ACTIVE.slice(0, 8),
      '<details>',
      '<summary>✅ v1.0 Shipped</summary>',
      '',
      '## v1.0 Old',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      shippedRow,
      '</details>',
      '',
    ], { complete: true });
    run();
    assert.ok(fs.readFileSync(roadmapPath, 'utf-8').includes(shippedRow), 'shipped Progress row untouched');
    const a = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(a.success, a.error);
    assert.strictEqual(JSON.parse(a.output).roadmap_record['68'], true, 'the shipped Planned row is not the record');
  });

  test('versions table above the phase table: execute -> verify -> phase complete -> analyze reads the phase row Complete', () => {
    const versions = [
      '| Jira version | Phases | Status | Completed |',
      '|--------------|--------|--------|-----------|',
      '| 2.0 | 68 | Open | - |',
      '',
    ];
    seed([...ACTIVE.slice(0, 10), ...versions, ...ACTIVE.slice(10)], { state: false });
    const p68 = path.join(tmpDir, '.planning', 'phases', '68-scheduler');
    for (const n of ['01', '03', '04', '05']) fs.writeFileSync(path.join(p68, `68-${n}-SUMMARY.md`), '# S\n');
    run();
    fs.writeFileSync(path.join(p68, '68-VERIFICATION.md'), '---\nstatus: passed\n---\n# V\n');
    const c = runGsdTools('phase complete 68', tmpDir);
    assert.ok(c.success, c.error);
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(out.includes(versions.join('\n')), 'versions table untouched');
    assert.match(out, /\| 68 \| 5\/5 \| Complete\s+\| \d{4}-\d{2}-\d{2} \|/);
    const a = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(a.success, a.error);
    assert.strictEqual(JSON.parse(a.output).roadmap_record['68'], true);
  });

  test('one </details> (shipped only) behaves as before', () => {
    seed([...SHIPPED, ...ACTIVE], { complete: true });
    assert.strictEqual(run().updated, true);
    assertShippedUntouched(fs.readFileSync(roadmapPath, 'utf-8'));
  });

  test('zero </details> with STATE milestone still writes', () => {
    seed([...ACTIVE, ...BACKLOG.slice(0, 1)], { complete: true });
    assert.strictEqual(run().updated, true);
  });

  test('flat roadmap with no STATE writes', () => {
    seed([...ACTIVE], { state: false, complete: true });
    assert.strictEqual(run().updated, true);
    assert.match(fs.readFileSync(roadmapPath, 'utf-8'), /\| 68 \| 5\/5 \| Complete/);
  });

  test('templates/roadmap.md layout (Progress at the bottom) with a backlog </details> after the active milestone', () => {
    seed([
      ...SHIPPED,
      '## v2.0 Active',
      '',
      '### Phase 68: Scheduler',
      '**Goal**: schedule',
      '**Plans**: [Number of plans]',
      '',
      'Plans:',
      '- [ ] 68-01: first',
      '',
      '## Backlog',
      '<details>',
      '<summary>Ideas</summary>',
      '</details>',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 68 | 0/5 | Planned | - |',
      '',
    ], { complete: true });
    assert.strictEqual(run().updated, true);
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.match(out, /\*\*Plans\*\*: 5\/5 plans complete/);
    assert.match(out, /\| 68 \| 5\/5 \| Complete/);
  });

  test('A2: a versions table above the phase table is byte-identical; the phase table gets Status/Completed', () => {
    const versions = [
      '| Jira version | Phases | Status | Completed |',
      '|--------------|--------|--------|-----------|',
      '| 2.0 | 68 | Open | - |',
      '',
    ];
    const lines = [...ACTIVE.slice(0, 10), ...versions, ...ACTIVE.slice(10)];
    seed(lines, { state: false, complete: true });
    assert.strictEqual(run().updated, true);
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(out.includes(versions.join('\n')), 'versions table untouched');
    assert.match(out, /\| 68 \| 5\/5 \| Complete\s+\| \d{4}-\d{2}-\d{2} \|/);
  });

  const DONE_ROW = /\| 68 \| 5\/5 \| Complete\s+\| \d{4}-\d{2}-\d{2} \|/;

  test('R1: phase section + Progress table ABOVE the active milestone heading (below the last shipped </details>) stay writable', () => {
    seed([
      ...SHIPPED,
      '### Phase 68: Scheduler',
      '**Plans**: 0/5 plans executed',
      '',
      '## Progress',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 68 | 0/5 | Planned | - |',
      '',
      '## v2.0 Active',
      '',
      ...BACKLOG,
    ], { complete: true });
    assert.strictEqual(run().updated, true);
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.match(out, DONE_ROW);
    assert.match(out, /\*\*Plans\*\*: 5\/5 plans complete/);
    assertShippedUntouched(out);
  });

  test('R2b: stale STATE naming a shipped milestone (all headings closed) never writes into the shipped rows', () => {
    fs.mkdirSync(path.join(tmpDir, '.planning'), { recursive: true });
    const roadmap = [
      '<details>',
      '<summary>✅ v1.0 Shipped</summary>',
      '',
      '## ✅ v1.0 Shipped',
      '### Phase 68: Old Scheduler',
      '**Plans**: 3 plans',
      '- [ ] **Phase 68: Old Scheduler**',
      '',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 68 | 0/3 | Planned | - |',
      '</details>',
      '',
      ...ACTIVE,
    ].join('\n');
    const p68 = seedPhase68WithPlans(tmpDir, { roadmap });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v1.0\n---\n');
    for (const n of ['01', '03', '04', '05']) fs.writeFileSync(path.join(p68, `68-${n}-SUMMARY.md`), '# S\n');
    fs.writeFileSync(path.join(p68, '68-VERIFICATION.md'), '---\nstatus: passed\n---\n# V\n');
    run();
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assertShippedUntouched(out);
    assert.match(out, DONE_ROW);
  });

  test('R2c: Progress table without a "Plans Complete" header falls back to the whole slice (pre-#5221 behaviour)', () => {
    seed([
      ...ACTIVE.slice(0, 9),
      '| Phase | Plans | Status | Completed |',
      '|-------|-------|--------|-----------|',
      '| 68 | 0/5 | Planned | - |',
      '',
    ], { state: false, complete: true });
    run();
    assert.match(fs.readFileSync(roadmapPath, 'utf-8'), /\| 68 \| 0\/5 \| Complete\s+\| \d{4}-\d{2}-\d{2} \|/);
  });

  test('R2d: a second phase table further down is not bound; the first (active) table is', () => {
    const second = [
      '### Notes',
      '| Phase | Plans Complete | Status | Completed |',
      '|-------|----------------|--------|-----------|',
      '| 68 | 0/9 | Planned | - |',
      '',
    ];
    seed([...ACTIVE, ...second], { state: false, complete: true });
    assert.strictEqual(run().updated, true);
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.match(out, DONE_ROW);
    assert.ok(out.includes('| 68 | 0/9 | Planned | - |'), 'second table untouched');
  });

  // ── review round: a shipped block below the active milestone, one phase-table predicate, command parity ──

  const SHIPPED_WITH_PLANS = [
    '<details>',
    '<summary>✅ v1.0 Shipped</summary>',
    '',
    '### Phase 68: Old Scheduler',
    '**Plans**: 3 plans',
    '- [ ] **Phase 68: Old Scheduler**',
    '',
    'Plans:',
    '- [ ] 68-01-PLAN.md',
    '- [ ] 68-03-PLAN.md',
    '',
    '| Phase | Plans Complete | Status | Completed |',
    '|-------|----------------|--------|-----------|',
    '| 68 | 0/3 | Planned | - |',
    '</details>',
    '',
  ];
  const nonBlank = (text) => text.split('\n').filter((l) => l.trim() !== '');
  // Every <details>...</details> span as its non-blank lines, and the text outside them.
  const splitDetails = (text) => {
    const blocks = [];
    let rest = '';
    let at = 0;
    for (;;) {
      const open = text.indexOf('<details>', at);
      const close = open === -1 ? -1 : text.indexOf('</details>', open);
      if (close === -1) break;
      rest += text.slice(at, open);
      blocks.push(nonBlank(text.slice(open, close + '</details>'.length)));
      at = close + '</details>'.length;
    }
    return { blocks, rest: rest + text.slice(at) };
  };
  const detailsBlocks = (text) => splitDetails(text).blocks;
  const phase68Cells = (text) => {
    const row = text.split('\n').find((l) => /^\|\s*68\s*\|/.test(l) && !l.includes('0/3'));
    assert.ok(row, 'active phase 68 table row present');
    return row.split('|').slice(1, -1).map((c) => c.trim());
  };

  for (const resolved of [true, false]) {
    test(`a second run never reaches the shipped block below the active milestone (STATE milestone ${resolved ? 'resolved' : 'absent'})`, () => {
      seed([...ACTIVE, ...SHIPPED_WITH_PLANS], { state: resolved, complete: true });
      const before = detailsBlocks(fs.readFileSync(roadmapPath, 'utf-8'));
      const first = run();
      assert.strictEqual(first.updated, true, JSON.stringify(first));
      const afterFirst = fs.readFileSync(roadmapPath, 'utf-8');
      assert.deepStrictEqual(detailsBlocks(afterFirst), before, 'first run leaves the shipped block alone');
      run();
      const afterSecond = fs.readFileSync(roadmapPath, 'utf-8');
      assert.deepStrictEqual(detailsBlocks(afterSecond), before, 'second run leaves the shipped block alone');
      assert.deepStrictEqual(nonBlank(afterSecond), nonBlank(afterFirst), 'second run is idempotent');
    });
  }

  test('activeScope: the scope ends at the first bare <details> below the active heading, in any tag case', () => {
    const { activeScope } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n');
    const below = [...ACTIVE, '<DETAILS>', '<summary>old</summary>', '- [ ] **Phase 68: Old**', '</DETAILS>', ''].join('\n');
    const a = activeScope(below, resolveProjectContext(tmpDir));
    assert.strictEqual(a.end, below.indexOf('<DETAILS>'));
    assert.ok(!below.slice(a.start, a.end).includes('Old'));
    const above = ['<DETAILS>', '<summary>old</summary>', '</DETAILS>', ...ACTIVE].join('\n');
    const b = activeScope(above, resolveProjectContext(tmpDir));
    assert.strictEqual(above.slice(b.start).trimStart().split('\n', 1)[0], '## v2.0 Active');
    assert.strictEqual(b.end, above.length);
  });

  test('activeScope: an unclosed <details> before the active milestone cannot be told from a wrapper, so the scope starts at 0 (documented fail-open)', () => {
    const { activeScope } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n');
    const content = ['<details>', '<summary>v1.0</summary>', '', ...ACTIVE].join('\n');
    assert.strictEqual(activeScope(content, resolveProjectContext(tmpDir)).start, 0);
  });

  test('property: no number of shipped blocks below the active milestone enters its writable scope', () => {
    const fc = require('fast-check');
    const { activeScope } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n');
    fc.assert(fc.property(fc.nat({ max: 3 }), fc.nat({ max: 3 }), fc.boolean(), (above, below, upper) => {
      const tag = (t) => (upper ? t.toUpperCase() : t);
      const block = SHIPPED.map((l) => (l === '<details>' ? tag(l) : l === '</details>' ? tag(l) : l));
      const content = [...Array(above).fill(block).flat(), ...ACTIVE, ...Array(below).fill(block).flat()].join('\n');
      const { start, end } = activeScope(content, resolveProjectContext(tmpDir));
      const scope = content.slice(start, end);
      assert.ok(!scope.includes('Old Scheduler'), `above=${above} below=${below}`);
      assert.ok(scope.includes('## v2.0 Active'));
    }), { numRuns: 24, seed: 5221 });
  });

  const VERSIONS_THEN_PHASE_TABLE = (header) => [
    ...ACTIVE.slice(0, 8),
    '## Status',
    '',
    '| Release | Phase | Status | Completed |',
    '|---------|-------|--------|-----------|',
    '| 2.0 | 68 | Open | - |',
    '',
    header,
    '|-------|-------|--------|-----------|',
    '| 68 | 0/5 | Planned | - |',
    '',
  ];

  test('a "Phase | Plans | Status" table below a versions table with Phase and Status columns is the one written', () => {
    seed(VERSIONS_THEN_PHASE_TABLE('| Phase | Plans | Status | Completed |'), { state: false, complete: true });
    run();
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(nonBlank(out).includes('| 2.0 | 68 | Open | - |'), 'versions row untouched');
    assert.strictEqual(phase68Cells(out)[2], 'Complete');
  });

  test('a lowercase phase-table header is neither written nor read as a record: roadmap_record is null', () => {
    const lines = VERSIONS_THEN_PHASE_TABLE('| phase | plans complete | status | completed |');
    seed(lines, { state: false, complete: true });
    run();
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(nonBlank(out).includes('| 68 | 0/5 | Planned | - |'), 'lowercase table row untouched');
    assert.ok(nonBlank(out).includes('| 2.0 | 68 | Open | - |'), 'versions row untouched');
    const a = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(a.success, a.error);
    assert.strictEqual(JSON.parse(a.output).roadmap_record, null);
  });

  const PARITY_LAYOUTS = {
    'shipped block above': () => [...SHIPPED, ...ACTIVE],
    'shipped block below': () => [...ACTIVE, ...SHIPPED],
    'backlog block below': () => [...SHIPPED, ...ACTIVE, ...BACKLOG],
    'shipped and backlog blocks around the active milestone': () => [...SHIPPED, ...ACTIVE, ...BACKLOG, ...SHIPPED],
  };
  for (const [name, build] of Object.entries(PARITY_LAYOUTS)) {
    test(`parity (${name}): phase complete and update-plan-progress change the same cells and nothing else`, () => {
      const outcomes = {};
      for (const [label, command] of [['phase complete', 'phase complete 68'], ['update-plan-progress', 'roadmap update-plan-progress 68']]) {
        seed(build(), { complete: true });
        const before = fs.readFileSync(roadmapPath, 'utf-8');
        const result = runGsdTools(command, tmpDir);
        assert.ok(result.success, `${label}: ${result.error}`);
        const out = fs.readFileSync(roadmapPath, 'utf-8');
        assert.deepStrictEqual(detailsBlocks(out), detailsBlocks(before), `${label}: every <details> block untouched`);
        const sectioned = nonBlank(splitDetails(out).rest);
        outcomes[label] = {
          bullet: sectioned.find((l) => /^- \[[ x]\] \*\*Phase 68: Scheduler\*\*/.test(l))?.slice(0, 5),
          row: phase68Cells(out).slice(0, 3),
        };
      }
      assert.deepStrictEqual(outcomes['phase complete'], outcomes['update-plan-progress']);
      assert.deepStrictEqual(outcomes['update-plan-progress'], { bullet: '- [x]', row: ['68', '5/5', 'Complete'] });
    });
  }

  test('a collapsible note between two phases of the active milestone does not end the writable scope', () => {
    const second = ['### Phase 69: Second', '**Plans**: 0/1 plans executed', '', 'Plans:', '- [ ] 69-01-PLAN.md', ''];
    seed([...ACTIVE.slice(0, 8), '<details>', '<summary>Notes</summary>', 'design note', '</details>', '', ...second, ...ACTIVE.slice(8)], { complete: true });
    fs.mkdirSync(path.join(tmpDir, '.planning', 'phases', '69-second'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '69-second', '69-01-PLAN.md'), '# P\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '69-second', '69-01-SUMMARY.md'), '# S\n');
    const r = runGsdTools('roadmap update-plan-progress 69', tmpDir);
    assert.ok(r.success, r.error);
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(nonBlank(out).includes('- [x] 69-01-PLAN.md'), 'phase 69 plan row ticked past the note');
  });

  test('a shipped <details> block in upper case below the active milestone is not written by the table slice', () => {
    const upper = SHIPPED_WITH_PLANS.map((l) => l.replace('<details>', '<DETAILS>').replace('</details>', '</DETAILS>'));
    seed([...ACTIVE.slice(0, 8), ...upper], { state: false, complete: true });
    run();
    const out = fs.readFileSync(roadmapPath, 'utf-8');
    assert.ok(nonBlank(out).includes('| 68 | 0/3 | Planned | - |'), 'shipped table row untouched');
  });
});

// #5553: update-plan-progress edits only the active milestone, whatever the
// archive's tag case / attributes / position relative to it.
const ACTIVE_REGION_ARCHIVE_BODY = `- [ ] **Phase 1: Old**

### Phase 1: Old
**Goal:** old
**Plans:** 0 plans

Plans:
- [ ] 01-01-PLAN.md
`;
const ACTIVE_REGION_ACTIVE_BODY = `## v2.0 Active

- [ ] **Phase 1: A**

### Phase 1: A
**Goal:** a
**Plans:** 0 plans

Plans:
- [ ] 01-01-PLAN.md

## Progress

| Phase | Plans Complete | Status | Completed |
|-------|----------------|--------|-----------|
| 1. A | 0/1 | In Progress | |
`;

const activeRegionArchive = (open, tag) => `<${tag}${open}>\n<summary>v1.0 ✅ SHIPPED</summary>\n\n${ACTIVE_REGION_ARCHIVE_BODY}\n</${tag}>\n`;
const NESTED_ARCHIVE = `<details>\n<summary>v1.0 ✅ SHIPPED</summary>\n\n<details>\n<summary>inner</summary>\n\nx\n</details>\n\n${ACTIVE_REGION_ARCHIVE_BODY}\n</details>\n`;

const ACTIVE_REGION_SHAPES = {
  'control: lowercase archive first': () => `# Roadmap\n\n${activeRegionArchive('', 'details')}\n${ACTIVE_REGION_ACTIVE_BODY}`,
  'uppercase <DETAILS> archive': () => `# Roadmap\n\n${activeRegionArchive('', 'DETAILS')}\n${ACTIVE_REGION_ACTIVE_BODY}`,
  '<details open> archive': () => `# Roadmap\n\n${activeRegionArchive(' open', 'details')}\n${ACTIVE_REGION_ACTIVE_BODY}`,
  'archive after the active section (newest-first)': () => `# Roadmap\n\n${ACTIVE_REGION_ACTIVE_BODY}\n${activeRegionArchive('', 'details')}`,
  'nested <details> inside the archive': () =>
    `# Roadmap\n\n${NESTED_ARCHIVE}\n${ACTIVE_REGION_ACTIVE_BODY}`,
  '<details open> wraps the active milestone': () =>
    `# Roadmap\n\n${activeRegionArchive('', 'details')}\n<details open>\n<summary>v2.0 🚧 Active</summary>\n\n${ACTIVE_REGION_ACTIVE_BODY}\n</details>\n`,
};

describe('roadmap update-plan-progress active-region scoping (#5553)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = createTempProject();
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-a');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(phaseDir, '01-01-PLAN.md'), '# plan\n');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '# summary\n');
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n# State\n');
  });
  afterEach(() => cleanup(tmpDir));

  // Typed view of a ROADMAP.md: tag stream, heading texts, per-phase Plans field
  // and checkbox bullets, and table rows as cell arrays (never rendered text).
  const roadmapView = (text) => {
    const phases = {};
    for (const h of tokenizeHeadings(text)) {
      if (!/^Phase \d/.test(h.text)) continue;
      const { body } = collectSection(text, (x) => x.line === h.line);
      phases[h.text] = { plans: extractPhaseFieldMultiline(body, 'Plans'), bullets: iterateBullets(body).map((b) => [b.checked, b.text]) };
    }
    return {
      tags: [...text.matchAll(/<\/?details\b[^>]*>/gi)].map((m) => m[0]),
      headings: tokenizeHeadings(text).map((h) => h.text),
      phases,
      rows: text.split('\n').filter((l) => l.trim().startsWith('|')).map(splitTableRow).filter((c) => !isDelimiterRow(c)),
    };
  };
  const TICKED_PLAN = [[true, '01-01-PLAN.md']];
  const assertArchiveIntact = (input, out) => {
    const before = roadmapView(input.replace(/\r\n/g, '\n'));
    const after = roadmapView(out);
    assert.deepEqual(after.tags, before.tags, 'archive tags unchanged');
    assert.deepEqual(after.headings, before.headings, 'headings unchanged');
    assert.deepEqual(after.phases['Phase 1: Old'], before.phases['Phase 1: Old'], 'archived phase untouched');
  };
  const assertActiveTicked = (out) => {
    const view = roadmapView(out);
    assert.deepEqual(view.phases['Phase 1: A'], { plans: '1/1 plans executed', bullets: TICKED_PLAN });
    assert.deepEqual(view.rows.filter((r) => r[0] === '1. A' && r[2] === 'In Progress'), [['1. A', '1/1', 'In Progress', '']]);
  };

  for (const [name, build] of Object.entries(ACTIVE_REGION_SHAPES)) {
    test(name, () => {
      const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
      const input = build();
      fs.writeFileSync(roadmapPath, input);
      const result = runGsdTools(['roadmap', 'update-plan-progress', '1'], tmpDir);
      assert.ok(result.success, result.error);
      assert.strictEqual(JSON.parse(result.output).updated, true);
      const out = fs.readFileSync(roadmapPath, 'utf-8');
      assertArchiveIntact(input, out);
      assertActiveTicked(out);
    });
  }

  const runActiveRegion = (roadmap) => {
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, roadmap);
    const result = runGsdTools(['roadmap', 'update-plan-progress', '1'], tmpDir);
    assert.ok(result.success, result.error);
    return fs.readFileSync(roadmapPath, 'utf-8');
  };

  test('no resolvable milestone: <details open> archive stays untouched', () => {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'STATE.md'), '---\nstatus: executing\n---\n# State\n');
    const input = `# Roadmap\n\n${activeRegionArchive(' open', 'details')}\n${ACTIVE_REGION_ACTIVE_BODY}`;
    const out = runActiveRegion(input);
    assertArchiveIntact(input, out);
    assert.deepEqual(roadmapView(out).phases['Phase 1: A'].bullets, TICKED_PLAN);
  });

  test('prose mentioning <details> without a close does not unmask later archives', () => {
    const input = `# Roadmap\n\nShipped milestones are collapsed in \`<details>\` blocks.\n\n${activeRegionArchive('', 'details')}\n${ACTIVE_REGION_ACTIVE_BODY}`;
    const out = runActiveRegion(input);
    assertArchiveIntact(input, out);
    assert.deepEqual(roadmapView(out).phases['Phase 1: A'].bullets, TICKED_PLAN);
  });

  test('plain (non-<details>) shipped milestone section stays untouched', () => {
    const shipped = `## v1.0 ✅ SHIPPED\n\n${ACTIVE_REGION_ARCHIVE_BODY}`;
    const input = `# Roadmap\n\n${shipped}\n${ACTIVE_REGION_ACTIVE_BODY}`;
    const out = runActiveRegion(input);
    assertArchiveIntact(input, out);
    assert.deepEqual(roadmapView(out).phases['Phase 1: A'].bullets, TICKED_PLAN);
  });

  // A plain shipped section followed by `## Progress`
  // must keep the heading at line start so the Progress scoping survives.
  test('plain shipped section before ## Progress: decoy table row is not rewritten', () => {
    const decoy = '### Decoy\n\n| Phase | Plans Complete | Status | Completed |\n|---|---|---|---|\n| 1. A | 0/1 | Not started | |\n';
    const active = ACTIVE_REGION_ACTIVE_BODY.replace('## Progress', `${decoy}\n## v1.0 ✅ SHIPPED\n\n${ACTIVE_REGION_ARCHIVE_BODY}\n## Progress`);
    const input = `# Roadmap\n\n${active}`;
    const out = runActiveRegion(input);
    assert.deepEqual(roadmapView(out).rows.filter((r) => r[0] === '1. A'), [
      ['1. A', '0/1', 'Not started', ''],
      ['1. A', '1/1', 'In Progress', ''],
    ]);
    assertArchiveIntact(input, out);
  });

  // A `<details>` that is not a real block-level tag (HTML comment, inline
  // prose, indented code) or a stray one must not unbalance the scan.
  const NOT_A_TAG = {
    'opener inside an HTML comment': '<!--\n<details>\n-->\n',
    'inline opener in prose': 'Wrap shipped work in <details> tags.\n',
    'indented (code) opener': '    <details>\n',
    'closer inside an HTML comment': '<!-- </details> -->\n',
    'inline-code comment opener': 'Comments start with `<!--`.\n',
    'unterminated comment opener in prose': 'Note: use <!-- to start comments.\n',
    'stray unmatched opener': '<details>\nstray\n',
  };
  for (const [name, snippet] of Object.entries(NOT_A_TAG)) {
    test(`${name} does not unmask a later archive`, () => {
      const input = `# Roadmap\n\n${snippet}\n${activeRegionArchive('', 'details')}\n${ACTIVE_REGION_ACTIVE_BODY}`;
      const out = runActiveRegion(input);
      assertArchiveIntact(input, out);
      assert.deepEqual(roadmapView(out).phases['Phase 1: A'].bullets, TICKED_PLAN);
    });
  }

  test('CRLF roadmap: archives intact and Progress row updated', () => {
    const shipped = `## v1.0 ✅ SHIPPED\n\n${ACTIVE_REGION_ARCHIVE_BODY}`;
    const active = ACTIVE_REGION_ACTIVE_BODY.replace('## Progress', `${shipped}\n## Progress`);
    const input = `# Roadmap\n\n${activeRegionArchive('', 'details')}\n${active}`;
    // The platform write seam normalizes CRLF to LF for the whole file, so compare against the LF view.
    const out = runActiveRegion(input.replace(/\n/g, '\r\n'));
    assertArchiveIntact(input, out);
    assert.deepEqual(roadmapView(out).rows.filter((r) => r[0] === '1. A'), [['1. A', '1/1', 'In Progress', '']]);
  });

  test('re-run with the active section already ticked leaves a trailing archive untouched', () => {
    const ticked = ACTIVE_REGION_ACTIVE_BODY
      .replace('- [ ] **Phase 1: A**', '- [x] **Phase 1: A** (completed 2026-01-01)')
      .replace('**Plans:** 0 plans', '**Plans:** 1/1 plans complete')
      .replace('- [ ] 01-01-PLAN.md', '- [x] 01-01-PLAN.md')
      .replace('| 1. A | 0/1 | In Progress | |', '| 1. A | 1/1 | Complete | 2026-01-01 |');
    const input = `# Roadmap\n\n${ticked}\n${activeRegionArchive('', 'details')}`;
    assertArchiveIntact(input, runActiveRegion(input));
  });

  test('an archive nested in a <details open> wrapper around the active milestone stays untouched', () => {
    const wrapper = `<details open>\n<summary>v2.0 Active</summary>\n\n${activeRegionArchive('', 'details')}\n${ACTIVE_REGION_ACTIVE_BODY}</details>\n`;
    const input = `# Roadmap\n\n${wrapper}`;
    const out = runActiveRegion(input);
    assertArchiveIntact(input, out);
    assert.deepEqual(roadmapView(out).phases['Phase 1: A'].bullets, TICKED_PLAN);
  });

  test('a collapsed Plans list in the active milestone gets no duplicate rows', () => {
    const collapsed = ACTIVE_REGION_ACTIVE_BODY.replace('Plans:\n- [ ] 01-01-PLAN.md\n', 'Plans:\n<details>\n<summary>Plans</summary>\n\n- [ ] 01-01-PLAN.md\n</details>\n');
    const { phases } = roadmapView(runActiveRegion(`# Roadmap\n\n${activeRegionArchive('', 'details')}\n${collapsed}`));
    assert.deepEqual(phases['Phase 1: Old'].bullets, [[false, '01-01-PLAN.md']], 'archived row untouched');
    assert.deepEqual(phases['Phase 1: A'].bullets.map((b) => b[1]), ['01-01-PLAN.md'], 'one active row, no inserted duplicate');
  });

  // Active phase with an empty Plans list and a Progress row, used by the shapes below.
  const EMPTY_PLANS_ACTIVE = ACTIVE_REGION_ACTIVE_BODY.replace('Plans:\n- [ ] 01-01-PLAN.md\n', 'Plans:\n');
  const PROGRESS = ACTIVE_REGION_ACTIVE_BODY.slice(ACTIVE_REGION_ACTIVE_BODY.indexOf('## Progress'));

  test('an archive after the active section does not hide the active phase from plan-row insertion', () => {
    const out = runActiveRegion(`# Roadmap\n\n${EMPTY_PLANS_ACTIVE}\n${activeRegionArchive('', 'details')}`);
    assert.deepEqual(roadmapView(out).phases['Phase 1: A'].bullets, TICKED_PLAN);
    assert.deepEqual(roadmapView(out).phases['Phase 1: Old'].bullets, [[false, '01-01-PLAN.md']], 'archived row untouched');
  });

  test('a closed-marker heading carrying the active version is part of the active milestone (not an archive)', () => {
    const before = runActiveRegion(`# Roadmap\n\n## v2.0 Active\n\n## v2.0 Notes ✅\n\nnotes\n\n### Phase 1: A\n**Plans:** 0 plans\n\nPlans:\n- [ ] 01-01-PLAN.md\n\n${PROGRESS}`);
    assertActiveTicked(before);
    const after = runActiveRegion(`# Roadmap\n\n## v2.0 Active\n\n### Phase 1: A\n**Plans:** 0 plans\n\nPlans:\n\n## v2.0 Part 2 ✅\n\nPlans:\n- [ ] 01-01-PLAN.md\n\n${PROGRESS}`);
    assert.deepEqual(roadmapView(after).phases['Phase 1: A'].plans, '1/1 plans executed');
    assert.strictEqual((after.match(/01-01-PLAN\.md/g) ?? []).length, 1, 'no duplicate plan row');
  });

  test('a shipped plain section with its own ## Progress leaves that table alone', () => {
    const shipped = '## v1.0 ✅ SHIPPED\n\n### Phase 1: Old\n**Plans:** 0 plans\n\n## Progress\n\n| Phase | Plans Complete | Status | Completed |\n|---|---|---|---|\n| 1. Old | 0/1 | In Progress | |\n';
    const input = `# Roadmap\n\n${shipped}\n${ACTIVE_REGION_ACTIVE_BODY}`;
    const out = runActiveRegion(input);
    assert.deepEqual(roadmapView(out).rows.filter((r) => r[0].startsWith('1.')), [['1. Old', '0/1', 'In Progress', ''], ['1. A', '1/1', 'In Progress', '']]);
    assert.deepEqual(roadmapView(out).phases['Phase 1: Old'], roadmapView(input).phases['Phase 1: Old']);
  });

  // Unpaired <details> tags hide where an archive ends: decline, never a half-edit.
  const AMBIGUOUS = {
    'a stray opener inside an <details open> wrapper around the active milestone': () =>
      `# Roadmap\n\n<details open>\n<summary>v2.0 Active</summary>\n\n${EMPTY_PLANS_ACTIVE.replace('Plans:\n', '<details>\nPlans:\n- [ ] 01-01-PLAN.md\n')}</details>\n`,
    'an archive opener that is never closed': () =>
      `# Roadmap\n\n<details>\n<summary>v1.0 ✅ SHIPPED</summary>\n\n${ACTIVE_REGION_ARCHIVE_BODY}\n${ACTIVE_REGION_ACTIVE_BODY}`,
    'an archive whose closer is indented four spaces': () =>
      `# Roadmap\n\n<details>\n<summary>v1.0 ✅ SHIPPED</summary>\n\n${ACTIVE_REGION_ARCHIVE_BODY}\n    </details>\n\n${ACTIVE_REGION_ACTIVE_BODY}`,
  };
  for (const [name, build] of Object.entries(AMBIGUOUS)) {
    test(`${name} is declined and ROADMAP.md is untouched`, () => {
      const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
      const input = build();
      fs.writeFileSync(roadmapPath, input);
      const result = runGsdTools(['roadmap', 'update-plan-progress', '1'], tmpDir);
      assert.ok(result.success, result.error);
      assert.strictEqual(JSON.parse(result.output).reason, 'archive_structure_ambiguous');
      assert.strictEqual(fs.readFileSync(roadmapPath, 'utf-8'), input);
    });
  }

  test('a one-line archive cannot hide a phase, so it neither blocks nor changes the edit', () => {
    const input = `# Roadmap\n\n<details><summary>v1.0 ✅ SHIPPED</summary> old notes </details>\n\n${ACTIVE_REGION_ACTIVE_BODY}`;
    const out = runActiveRegion(input);
    assert.ok(out.includes('<details><summary>v1.0 ✅ SHIPPED</summary> old notes </details>'));
    assertActiveTicked(out);
  });

  // A collapsed block in the active range that holds the Progress table is not hidden:
  // the row is updated together with the plan ticks (never `updated: true` over a stale row).
  test('a Progress table inside a collapsed active-range block is updated with the plan tick', () => {
    const collapsed = ACTIVE_REGION_ACTIVE_BODY.replace('## Progress', '<details>\n<summary>Progress</summary>\n\n## Progress').replace(/\n$/, '\n</details>\n');
    const out = runActiveRegion(`# Roadmap\n\n${collapsed}`);
    assert.deepEqual(roadmapView(out).phases['Phase 1: A'].bullets, TICKED_PLAN);
    assert.deepEqual(roadmapView(out).rows.filter((r) => r[0] === '1. A'), [['1. A', '1/1', 'In Progress', '']]);
  });

  // Archive shapes the tag scan used to miss: each must leave the archive intact and tick the active milestone.
  const MISSED_SHAPES = {
    'blockquoted archive': `> <details>\n> <summary>v1.0 ✅ SHIPPED</summary>\n>\n${ACTIVE_REGION_ARCHIVE_BODY.replace(/^/gm, '> ')}\n> </details>\n`,
    'one-line archive holding a plan row': '<details><summary>v1.0 ✅ SHIPPED</summary> Plans: - [ ] 01-01-PLAN.md </details>\n',
    'plain shipped section at heading level 4': `#### v1.0 ✅ SHIPPED\n\n${ACTIVE_REGION_ARCHIVE_BODY}`,
  };
  for (const [name, archive] of Object.entries(MISSED_SHAPES)) {
    test(`${name} stays untouched`, () => {
      const input = `# Roadmap\n\n${archive}\n${ACTIVE_REGION_ACTIVE_BODY}`;
      const out = runActiveRegion(input);
      assert.deepEqual(roadmapView(out).phases['Phase 1: Old'], roadmapView(input).phases['Phase 1: Old']);
      assert.strictEqual(out.slice(0, out.indexOf('## v2.0 Active')), input.slice(0, input.indexOf('## v2.0 Active')), 'everything above the active milestone is byte-identical');
      assertActiveTicked(out);
    });
  }

  test('a plan filename containing a guessable archive marker cannot relocate the archive', { skip: process.platform === 'win32' }, () => {
    const hostile = '01-02-<!-- gsd-archived-details-0-0 -->-PLAN.md';
    fs.writeFileSync(path.join(tmpDir, '.planning', 'phases', '01-a', hostile), '# Plan\n');
    const input = `# Roadmap\n\n${activeRegionArchive('', 'details')}\n${ACTIVE_REGION_ACTIVE_BODY}`;
    const out = runActiveRegion(input);
    assertArchiveIntact(input, out);
    const { headings } = roadmapView(out);
    assert.ok(headings.indexOf('Phase 1: Old') < headings.indexOf('v2.0 Active'), 'archive stays above the active milestone');
  });

  // The decline arm is only reachable when an edit loses a placeholder; stub the
  // masker (called through the module object, so it can be replaced) to hand back
  // a visible text with its marker already gone.
  test('an edit that loses an archive placeholder is declined as archive_placeholder_lost and ROADMAP.md is untouched', (t) => {
    const parserMod = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'roadmap-parser.cjs'));
    const roadmapMod = require(path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'roadmap.cjs'));
    const roadmapPath = path.join(tmpDir, '.planning', 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, `# Roadmap\n\n${activeRegionArchive('', 'details')}\n${ACTIVE_REGION_ACTIVE_BODY}`);
    const before = fs.readFileSync(roadmapPath);
    const real = parserMod.maskArchivedDetails;
    t.mock.method(parserMod, 'maskArchivedDetails', (content, cwd) => {
      const masked = real(content, cwd);
      return { ...masked, visible: masked.visible.replace(/<!-- gsd-archived-details-\S+ -->/, '') };
    });
    t.mock.method(process.stderr, 'write', () => true);
    const out = JSON.parse(captureFdSync(1, () => roadmapMod.cmdRoadmapUpdatePlanProgress(stubProjectContext(tmpDir), '1', false)));
    assert.strictEqual(out.updated, false);
    assert.strictEqual(out.reason, 'archive_placeholder_lost');
    assert.ok(fs.readFileSync(roadmapPath).equals(before), 'ROADMAP.md byte-identical');
  });
});

describe('inserted phase name readers agree on the bare name (#5824)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      `# Roadmap

### Phase 1: Foundation
**Goal:** Base work

### Phase 2: Name (Beta)
**Goal:** Beta work
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      '# State\n\n## Current Position\n\nPhase: 1 of 2 (Foundation)\nPlan: 0 of 0\nStatus: Ready\n',
    );
    const inserted = runGsdTools('phase insert 1 "Hotfix rows"', tmpDir);
    assert.ok(inserted.success, `phase insert failed: ${inserted.error}`);
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  const analyzedName = (number) => {
    const analyzed = runGsdTools('roadmap analyze', tmpDir);
    assert.ok(analyzed.success, `roadmap analyze failed: ${analyzed.error}`);
    return JSON.parse(analyzed.output).phases.find((p) => p.number === number).name;
  };

  test('phase insert still writes the (INSERTED) marker into the heading (#5824)', () => {
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    assert.match(roadmap, /### Phase 01\.1: Hotfix rows \(INSERTED\)/);
  });

  test('roadmap get-phase returns the bare name for an inserted phase (#5824)', () => {
    const result = runGsdTools('roadmap get-phase 1.1', tmpDir);
    assert.ok(result.success, `Command failed: ${result.error}`);
    assert.strictEqual(JSON.parse(result.output).phase_name, 'Hotfix rows');
  });

  for (const verb of ['phase-op', 'execute-phase', 'plan-phase', 'verify-work']) {
    test(`init ${verb} phase_name is the bare name for an inserted phase (#5824)`, () => {
      const result = runGsdTools(`init ${verb} 1.1`, tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      assert.strictEqual(JSON.parse(result.output).phase_name, 'Hotfix rows');
    });
  }

  test('roadmap analyze reports the bare name (#5824)', () => {
    assert.strictEqual(analyzedName('01.1'), 'Hotfix rows');
  });

  test('get-phase, init and analyze agree on one name for the same phase (#5824)', () => {
    const getPhase = JSON.parse(runGsdTools('roadmap get-phase 1.1', tmpDir).output).phase_name;
    const init = JSON.parse(runGsdTools('init phase-op 1.1', tmpDir).output).phase_name;
    assert.deepStrictEqual([getPhase, init], [analyzedName('01.1'), analyzedName('01.1')]);
  });

  test('state begin-phase with init phase_name writes the bare name to STATE.md (#5824)', () => {
    const init = JSON.parse(runGsdTools('init execute-phase 1.1', tmpDir).output);
    const begun = runGsdTools(['state', 'begin-phase', '--phase', '1.1', '--name', init.phase_name], tmpDir);
    assert.ok(begun.success, `begin-phase failed: ${begun.error}`);
    const state = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf-8');
    assert.match(state, /^current_phase_name: Hotfix rows$/m);
    assert.match(state, /^Phase: 1\.1 \(Hotfix rows\) — EXECUTING$/m);
    assert.ok(!/INSERTED/i.test(state), 'STATE.md carries no marker');
  });

  test('getRoadmapPhaseInternal returns the bare name for an inserted phase (#5824)', () => {
    const { getRoadmapPhaseInternal } = require('../gsd-core/bin/lib/roadmap-parser.cjs');
    assert.strictEqual(getRoadmapPhaseInternal(stubProjectContext(tmpDir), '1.1').phase_name, 'Hotfix rows');
  });

  test('a user description containing (INSERTED) keeps it; only the trailing tool marker is stripped (#5824)', () => {
    const inserted = runGsdTools('phase insert 1 "Fix (INSERTED) parsing"', tmpDir);
    assert.ok(inserted.success, `phase insert failed: ${inserted.error}`);
    const roadmap = fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
    const heading = roadmap.match(/### Phase (\d+\.\d+): Fix \(INSERTED\) parsing \(INSERTED\)/);
    assert.ok(heading, 'heading carries the user text plus the trailing tool marker');
    const getPhase = JSON.parse(runGsdTools(`roadmap get-phase ${heading[1]}`, tmpDir).output);
    assert.strictEqual(getPhase.phase_name, 'Fix (INSERTED) parsing');
    const init = JSON.parse(runGsdTools(`init phase-op ${heading[1]}`, tmpDir).output);
    assert.strictEqual(init.phase_name, 'Fix (INSERTED) parsing');
  });

  test('a non-inserted phase keeps its parenthetical name in get-phase and init (#5824)', () => {
    const getPhase = JSON.parse(runGsdTools('roadmap get-phase 2', tmpDir).output);
    assert.strictEqual(getPhase.phase_name, 'Name (Beta)');
    const init = JSON.parse(runGsdTools('init phase-op 2', tmpDir).output);
    assert.strictEqual(init.phase_name, 'Name (Beta)');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #6270: ROADMAP plan rows versus PLAN files on disk
//
// Nothing noticed when a PLAN file was deleted after planning: `roadmap validate` reported no warning, and
// `roadmap update-plan-progress` rewrote the `Plans:` count from disk but kept the row of the missing plan, so the
// count and the list below it disagreed and no verb could remove the row. Validate now reports a row with no PLAN
// file (V006) and a live PLAN file with no row (V007); update-plan-progress drops the rows whose file is gone.
// ─────────────────────────────────────────────────────────────────────────────
{
const fc = require('fast-check');

const planRowsRoadmap = (rows, { planLine = '**Plans**: 1/2 plans executed' } = {}) => [
  '# Roadmap',
  '',
  '## Phases',
  '',
  '- [ ] **Phase 1: Alpha**',
  '',
  '### Phase 1: Alpha',
  '',
  '**Goal**: ship alpha',
  planLine,
  '',
  'Plans:',
  ...rows,
  '',
  '## Progress',
  '',
  '| Phase | Plans Complete | Status | Completed |',
  '|-------|----------------|--------|-----------|',
  '| 1. Alpha | 1/2 | In Progress | - |',
  '',
].join('\n');

describe('#6270: ROADMAP plan rows versus PLAN files on disk', () => {
  let tmpDir;
  let phaseDir;

  const plan = (n) => path.join(phaseDir, `01-0${n}-PLAN.md`);
  const writePlan = (n, extra = '') => fs.writeFileSync(plan(n), `---\nphase: 1\nplan: ${n}\n${extra}---\n# plan ${n}\n`);
  const writeSummary = (n) => fs.writeFileSync(path.join(phaseDir, `01-0${n}-SUMMARY.md`), `---\nphase: 1\nplan: ${n}\n---\n# summary ${n}\n`);
  const setRoadmap = (text) => fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), text);
  const readRoadmap = () => fs.readFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), 'utf-8');
  const validate = () => {
    const r = runGsdToolsCaptured(['roadmap', 'validate'], tmpDir);
    const start = r.stdout.indexOf('{');
    return { exitCode: r.exitCode, warnings: JSON.parse(r.stdout.slice(start)).warnings };
  };
  const codes = (warnings) => warnings.map((w) => w.code);

  beforeEach(() => {
    tmpDir = createTempProject();
    phaseDir = path.join(tmpDir, '.planning', 'phases', '01-alpha');
    fs.mkdirSync(phaseDir, { recursive: true });
  });

  afterEach(() => cleanup(tmpDir));

  const ROWS = ['- [x] 01-01-PLAN.md — first plan', '- [ ] 01-02-PLAN.md — second plan'];

  test('validate is silent while every listed plan has its file and every file its row', () => {
    writePlan(1); writeSummary(1); writePlan(2);
    setRoadmap(planRowsRoadmap(ROWS));
    assert.deepEqual(validate(), { exitCode: 0, warnings: [] });
  });

  test('validate warns (V006) about a row whose PLAN file was deleted', () => {
    writePlan(1); writeSummary(1);
    setRoadmap(planRowsRoadmap(ROWS));
    const { exitCode, warnings } = validate();
    assert.equal(exitCode, 1);
    assert.deepEqual(codes(warnings), ['V006']);
    assert.match(warnings[0].message, /01-02/);
    assert.doesNotMatch(warnings[0].message, /01-01/);
  });

  test('validate warns (V007) about a live PLAN file with no row, but only where the phase lists its plans', () => {
    writePlan(1); writeSummary(1); writePlan(2);
    setRoadmap(planRowsRoadmap([ROWS[0]]));
    const withList = validate();
    assert.deepEqual(codes(withList.warnings), ['V007']);
    assert.match(withList.warnings[0].message, /01-02/);

    setRoadmap(planRowsRoadmap([]));
    assert.deepEqual(validate().warnings, [], 'a phase that lists no plan rows has no list to disagree with');
  });

  test('a superseded plan keeps its file, so its row is not stale, and with no row it is not a V007 either', () => {
    writePlan(1); writeSummary(1); writePlan(2, 'status: superseded\n');
    setRoadmap(planRowsRoadmap([ROWS[0], ROWS[1]]));
    assert.deepEqual(validate().warnings, []);
    setRoadmap(planRowsRoadmap([ROWS[0]]));
    assert.deepEqual(validate().warnings, []);
  });

  test('update-plan-progress drops the row of a deleted plan so the count and the list agree', () => {
    writePlan(1); writeSummary(1);
    setRoadmap(planRowsRoadmap(ROWS));

    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, result.error);
    const out = JSON.parse(result.output);
    assert.equal(out.plan_count, 1);
    assert.ok((out.warnings || []).some((w) => /Dropped plan row\(s\).*01-02/.test(w)), JSON.stringify(out.warnings));

    const after = readRoadmap();
    assert.match(after, /\*\*Plans\*\*: 1\/1 plans/);
    assert.match(after, /- \[x\] 01-01-PLAN\.md — first plan/);
    assert.doesNotMatch(after, /01-02/);
    assert.deepEqual(validate().warnings, [], 'validate agrees once the row is gone');
  });

  test('update-plan-progress keeps every row whose file exists, and the other rows byte-for-byte', () => {
    writePlan(1); writeSummary(1); writePlan(2);
    setRoadmap(planRowsRoadmap(ROWS));
    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, result.error);
    const after = readRoadmap();
    assert.match(after, /- \[x\] 01-01-PLAN\.md — first plan/);
    assert.match(after, /- \[ \] 01-02-PLAN\.md — second plan/);
    assert.ok(!(JSON.parse(result.output).warnings || []).some((w) => /Dropped plan row/.test(w)));
  });

  test('a row with a wrapped continuation line is kept and reported, never half-dropped', () => {
    writePlan(1); writeSummary(1);
    setRoadmap(planRowsRoadmap([ROWS[0], ROWS[1], '  continuation of the second plan']));
    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, result.error);
    const after = readRoadmap();
    assert.match(after, /- \[ \] 01-02-PLAN\.md — second plan\n {2}continuation of the second plan/);
    assert.ok((JSON.parse(result.output).warnings || []).some((w) => /Kept plan row\(s\).*01-02/.test(w)));
  });

  test('a row inside a fenced code block is not a plan row', () => {
    writePlan(1); writeSummary(1);
    setRoadmap(planRowsRoadmap([ROWS[0], '```', '- [ ] 01-09-PLAN.md — an example in a code fence', '```']));
    assert.deepEqual(validate().warnings, []);
    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, result.error);
    assert.match(readRoadmap(), /01-09-PLAN\.md — an example in a code fence/);
  });

  test('row spellings without the -PLAN.md suffix and with a bold id are read as the same plan rows', () => {
    writePlan(1); writeSummary(1);
    setRoadmap(planRowsRoadmap(['- [x] 01-01 — first plan', '- [ ] **01-02** second plan']));
    const { warnings } = validate();
    assert.deepEqual(codes(warnings), ['V006']);
    assert.match(warnings[0].message, /01-02/);
  });

  test('checkboxes that are not plan rows (a dated criterion, a numeric range) are neither warned about nor dropped', () => {
    writePlan(1); writeSummary(1);
    const criteria = ['- [ ] 2026-11-21 release is tagged', '- [ ] 3-5 tickets are triaged', '- [ ] 01 plan numbers are two digits'];
    setRoadmap(planRowsRoadmap([ROWS[0], ...criteria]));
    assert.deepEqual(validate().warnings, []);
    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, result.error);
    const after = readRoadmap();
    for (const line of criteria) assert.ok(after.includes(line), `${line} must survive`);
    assert.ok(!(JSON.parse(result.output).warnings || []).some((w) => /Dropped plan row/.test(w)));
  });

  test('a plan file with a slug in its name keeps its row and raises no warning', () => {
    fs.writeFileSync(path.join(phaseDir, '01-01-setup-PLAN.md'), '---\nphase: 1\nplan: 1\n---\n# plan 1\n');
    fs.writeFileSync(path.join(phaseDir, '01-01-setup-SUMMARY.md'), '---\nphase: 1\nplan: 1\n---\n# summary 1\n');
    writePlan(2);
    setRoadmap(planRowsRoadmap(['- [x] 01-01-setup-PLAN.md — a', '- [ ] 01-02-PLAN.md — b']));
    assert.deepEqual(validate().warnings, []);
    const result = runGsdTools('roadmap update-plan-progress 1', tmpDir);
    assert.ok(result.success, result.error);
    assert.match(readRoadmap(), /- \[x\] 01-01-setup-PLAN\.md — a/);
    assert.ok(!(JSON.parse(result.output).warnings || []).some((w) => /Dropped plan row/.test(w)));
  });

  test('a file whose name has no plan id of the phase is not a V007 (it could never have a row)', () => {
    writePlan(1); writeSummary(1);
    fs.writeFileSync(path.join(phaseDir, '01-zzz-PLAN.md'), '---\nphase: 1\n---\n# odd\n');
    setRoadmap(planRowsRoadmap([ROWS[0]]));
    assert.deepEqual(validate().warnings, []);
  });

  test('a checkbox in a section after the last phase does not belong to the phase', () => {
    writePlan(1); writeSummary(1); writePlan(2);
    setRoadmap(`${planRowsRoadmap(ROWS)}\n## Notes\n\n- [ ] 01-09 a note that looks like a plan id\n`);
    assert.deepEqual(validate().warnings, []);
  });

  test('property: validate names exactly the listed plans that have no file', () => {
    fc.assert(fc.property(
      fc.subarray([1, 2, 3, 4], { minLength: 1 }),
      fc.subarray([1, 2, 3, 4]),
      (listed, onDisk) => {
        cleanup(phaseDir);
        fs.mkdirSync(phaseDir, { recursive: true });
        for (const n of onDisk) writePlan(n);
        setRoadmap(planRowsRoadmap(listed.map((n) => `- [ ] 01-0${n}-PLAN.md — plan ${n}`)));
        const missing = listed.filter((n) => !onDisk.includes(n)).map((n) => `01-0${n}`).sort();
        const v006 = validate().warnings.filter((w) => w.code === 'V006');
        if (missing.length === 0) {
          assert.equal(v006.length, 0);
        } else {
          assert.equal(v006.length, 1);
          const named = splitLines(v006[0].message)[0].match(/01-0\d/g).sort();
          assert.deepEqual([...new Set(named)], missing);
        }
      },
    ), { numRuns: 12 });
  });
});
}

// #7265: a fenced example is documentation, never phase inventory, for every scan of `roadmap analyze`
// and for the phase table the reader and the writer pick.
{
  const { writeProject, build, tail } = require('./helpers/6785-parity-rows.cjs');

  describe('#7265: roadmap analyze does not read fenced examples', () => {
    let tmpDir;
    beforeEach(() => { tmpDir = createTempProject('gsd-7265-'); });
    afterEach(() => { cleanup(tmpDir); });

    const bullets = ['- [ ] **Phase 3: P3**', '- [ ] **Phase 4: P4**'];
    const fenced = (lines, open = '```markdown', close = '```') => [open, ...lines, close, ''];
    const roadmapFile = () => path.join(tmpDir, '.planning', 'ROADMAP.md');

    function run(command) {
      const result = runGsdTools(command, tmpDir);
      assert.ok(result.success, `Command failed: ${result.error}`);
      return JSON.parse(result.output);
    }
    function analyze(row, options) {
      writeProject(tmpDir, row, options);
      return run('roadmap analyze');
    }
    function assertPhases3And4(out, example = '9') {
      assert.equal(out.phase_count, 2);
      assert.deepEqual(out.phases.map((p) => p.number), ['3', '4']);
      assert.ok(!(out.missing_phase_details ?? []).includes(example), 'missing_phase_details');
      assert.ok(!(example in (out.roadmap_record ?? {})), 'roadmap_record');
      assert.notEqual(out.next_phase, example);
    }

    const checklistExample = (open, close) => build([...bullets, '', ...fenced(['- [ ] **Phase 9: Example**'], open, close), ...tail(['3', '4'])]);
    const headingExample = (open, close) => build([...fenced(['### Phase 9: Example'], open, close), ...bullets, ...tail(['3', '4'])]);

    const FENCES = [
      { name: 'backtick fence with an info string', open: '```markdown', close: '```' },
      { name: 'tilde fence', open: '~~~', close: '~~~' },
      { name: 'longer fence around a shorter one', open: '````\n```', close: '```\n````' },
    ];
    for (const fence of FENCES) {
      for (const eol of ['\n', '\r\n']) {
        const label = `${fence.name}, ${eol === '\n' ? 'LF' : 'CRLF'}`;
        test(`checklist example beside bullets: ${label}`, () => {
          assertPhases3And4(analyze({ roadmap: checklistExample(fence.open, fence.close).replace(/\n/g, eol) }));
        });
        test(`heading example above bullets: ${label}`, () => {
          assertPhases3And4(analyze({ roadmap: headingExample(fence.open, fence.close).replace(/\n/g, eol) }));
        });
      }
    }

    test('a ticked fenced example does not tick the real phase', () => {
      const out = analyze({ roadmap: build([...fenced(['- [x] **Phase 3: P3**']), '- [ ] **Phase 3: P3**', '', '### Phase 3: P3', '**Goal**: g', '']) });
      assert.equal(out.phases[0].roadmap_complete, false);
      assert.equal(out.roadmap_record['3'], false);
      assert.deepEqual(out.checkbox_conflict, []);
    });

    const twoTables = () => build([
      '### Phase 3: P3', '**Goal**: g', '', '## Progress', '',
      ...fenced(['| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 9. Ex | 1/1 | Complete | x |']),
      '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 3. P3 | 0/1 | Planned | - |', '',
    ]);

    test('a fenced Progress table is not the phase table of roadmap_record', () => {
      assert.deepEqual(analyze({ roadmap: twoTables() }).roadmap_record, { 3: false });
    });

    test('update-plan-progress writes the real table and leaves the fenced one as it is', () => {
      const before = twoTables();
      writeProject(tmpDir, { roadmap: before }, { completeFirst: true });
      run('roadmap update-plan-progress 3');
      const after = fs.readFileSync(roadmapFile(), 'utf-8');
      const block = (text) => text.slice(text.indexOf('```markdown'), text.lastIndexOf('```'));
      assert.equal(block(after), block(before));
      assert.match(after, /\| 3\. P3 \| 1\/1 \| Complete/);
    });

    test('update-plan-progress still finds a table below a fence that is never closed', () => {
      writeProject(tmpDir, { roadmap: build([
        '### Phase 3: P3', '**Goal**: g', '', '## Progress', '',
        '| Version | Status |', '|---|---|', '| v1.0 | Shipped |', '', '```', '',
        '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 3. P3 | 0/1 | Planned | - |', '',
      ]) }, { completeFirst: true });
      run('roadmap update-plan-progress 3');
      assert.match(fs.readFileSync(roadmapFile(), 'utf-8'), /\| 3\. P3 \| 1\/1 \| Complete/);
    });

    // A Progress table with no Plans column: the writer scans the whole section.
    const noPlans = (above) => build([
      '### Phase 3: P3', '**Goal**: g', '', '## Progress', '', ...above,
      '| Phase | Status | Completed |', '|---|---|---|', '| 3. P3 | Planned | - |', '',
    ]);
    const WRITTEN_ROW = /\| 3\. P3 \| Complete *\| \d{4}-\d{2}-\d{2} *\|/;

    test('a table with no Plans column below a fence that is never closed is read and written', () => {
      writeProject(tmpDir, { roadmap: noPlans(['```', '']) }, { completeFirst: true });
      assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: false });
      run('roadmap update-plan-progress 3');
      assert.match(fs.readFileSync(roadmapFile(), 'utf-8'), WRITTEN_ROW);
      assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: true });
    });

    // A phase table with Phase and Status and no Plans column, which `roadmap_record` finds by its own scan.
    const statusTable = (id) => ['| Phase | Status |', '|---|---|', `| ${id}. P${id} | Complete |`, ''];
    const withTables = (...tables) => build(['### Phase 3: P3', '**Goal**: g', '', '## Progress', '', ...tables.flat()]);

    for (const eol of ['\n', '\r\n']) {
      const label = eol === '\n' ? 'LF' : 'CRLF';
      const record = (roadmap) => analyze({ roadmap: roadmap.replace(/\n/g, eol) }).roadmap_record;

      test(`roadmap_record reads the real table below a fenced one with no Plans column (${label})`, () => {
        assert.deepEqual(record(withTables(fenced(statusTable('9')), statusTable('3'))), { 3: true });
      });

      test(`roadmap_record takes nothing from a fenced table with no Plans column and no real one (${label})`, () => {
        assert.deepEqual(record(withTables(fenced(statusTable('9')))), {});
      });

      test(`roadmap_record of a table with no Plans column and no fence (${label})`, () => {
        assert.deepEqual(record(withTables(statusTable('3'))), { 3: true });
      });
    }

    test('a fenced example with its own goal does not replace or hide the real goal', () => {
      const out = analyze({ roadmap: build([
        '### Phase 3: P3', '', ...fenced(['### Phase 9: Example', '**Goal**: example', '**Mode:** mvp', '**Depends on**: Phase 8']),
        '**Goal**: real', '**Mode:** standard', '**Depends on**: Phase 2', '',
      ]) });
      assert.equal(out.phase_count, 1);
      assert.equal(out.phases[0].goal, 'real');
      assert.equal(out.phases[0].mode, 'standard');
      assert.equal(out.phases[0].depends_on, 'Phase 2');
    });

    // A field is read from original text only: the view decides where to read, never what a label is followed by.
    const phase3 = (body) => ['# Roadmap', '', '## v1.1 Now', '', '### Phase 3: A', ...body, ''].join('\n');
    const plainFence = (...lines) => ['```', ...lines, '```'];
    const emptyLabel = (label, next) => [label, ...plainFence('ship it'), next];
    const LABEL_THEN_FENCE = [
      { name: 'an empty Goal label', body: emptyLabel('**Goal**:', '**Depends on**: Phase 2'), fields: [null, null, 'Phase 2'] },
      { name: 'an empty Mode label', body: emptyLabel('**Mode:**', '**Depends on**: Phase 2'), fields: [null, null, 'Phase 2'] },
      { name: 'an empty Depends on label', body: emptyLabel('**Depends on**:', '**Goal**: g'), fields: ['g', null, null] },
      {
        name: 'an empty Goal label after a fenced example heading',
        body: [...plainFence('### Phase 9: Example'), ...emptyLabel('**Goal**:', '**Depends on**: Phase 2')],
        fields: [null, null, 'Phase 2'],
      },
      {
        name: 'the goal after two fenced example headings',
        body: [...plainFence('### Phase 8: E'), 'text', ...plainFence('### Phase 9: E'), '**Goal**: real', '**Depends on**: Phase 2'],
        fields: ['real', null, 'Phase 2'],
      },
    ];
    for (const { name, body, fields } of LABEL_THEN_FENCE) {
      for (const eol of ['\n', '\r\n']) {
        test(`fields of a section with ${name} (${eol === '\n' ? 'LF' : 'CRLF'})`, () => {
          const [phase, ...others] = analyze({ roadmap: phase3(body).replace(/\n/g, eol) }).phases;
          assert.equal(others.length, 0);
          assert.deepEqual([phase.goal, phase.mode, phase.depends_on], fields);
        });
      }
    }

    test('property: with no fenced phase heading, the fields are those of the section read alone', () => {
      const fc = require('./helpers/fast-check-setup.cjs');
      const line = fc.constantFrom('**Goal**:', '**Goal**: g', '**Mode:**', '**Mode:** mvp', '**Depends on**:', '**Depends on**: Phase 2', '```', '```sh', '~~~', '  ```', '- ```', 'ship it', '');
      const firstLine = (section, label) => section.match(new RegExp(`^\\*\\*${label}(?::\\*\\*|\\*\\*:)([^\\n]*)`, 'im'))?.[1].trim() || null;
      fc.assert(fc.property(fc.array(line, { maxLength: 10 }), (body) => {
        const section = ['### Phase 3: A', ...body, ''].join('\n');
        const [phase] = analyze({ roadmap: phase3(body) }).phases;
        assert.deepEqual(
          [phase.goal, phase.mode, phase.depends_on],
          [extractPhaseFieldMultiline(section, 'Goal'), firstLine(section, 'Mode')?.toLowerCase() ?? null, firstLine(section, 'Depends on')],
        );
      }), { numRuns: 30 });
    });

    // The reader and the writers of the phase table share the Plans table and pass over fenced examples. Without a
    // Plans column the reader takes the first Phase and Status table; the writers start at the first table with a
    // Phase cell inside a Progress section, and else scan the whole slice.
    const statusOnly = (row) => ['| Phase | Status |', '|---|---|', row, ''];
    const realTable = ['| Phase | Status | Completed |', '|---|---|---|', '| 3. P3 | Planned | - |', ''];
    const underProgress = (ticked, ...tables) => build([
      ...(ticked ? ['- [x] **Phase 3: P3**', ''] : []), '### Phase 3: P3', '**Goal**: g', '', '## Progress', '', ...tables.flat(),
    ]);
    const fencedBlock = (text) => text.slice(text.indexOf('```markdown'), text.lastIndexOf('```'));
    function write(roadmap, command) {
      writeProject(tmpDir, { roadmap }, { completeFirst: true });
      run(command);
      const after = fs.readFileSync(roadmapFile(), 'utf-8');
      assert.equal(fencedBlock(after), fencedBlock(roadmap));
      return after;
    }
    const COMPLETED = /\| 3\. P3 \|[^\n]*\| \d{4}-\d{2}-\d{2} *\|/;

    for (const command of ['roadmap update-plan-progress 3', 'phase complete 3']) {
      test(`${command} writes the real table below a fenced one, neither with a Plans column`, () => {
        const roadmap = underProgress(false, fenced(statusOnly('| 3. P3 | Example |')), realTable);
        assert.match(write(roadmap, command), COMPLETED);
        assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: true });
      });
    }

    const versionsTable = ['| Version | Status |', '|---|---|', '| v1.0 | Shipped |', ''];
    for (const command of ['roadmap update-plan-progress 3', 'phase complete 3']) {
      // A roadmap without a fenced example is written as before: with no Plans column the Status column is taken from
      // the first table that has one.
      test(`${command} leaves the Status of a Phase and Status table below a versions table, with no fence`, () => {
        const after = write(underProgress(false, versionsTable, realTable), command);
        assert.ok(after.includes(versionsTable.join('\n')));
        assert.match(after, /\| 3\. P3 \| Planned \|/);
      });

      test(`${command} leaves a requirements table below a versions table under Progress, with no fence`, () => {
        const tables = [versionsTable, ['| Requirement | Phase | Status |', '|---|---|---|', '| REQ-1 | 3 | Pending |', '']].flat();
        assert.ok(write(underProgress(false, tables), command).includes(tables.join('\n')));
      });

      // Controls: a header spelled otherwise is not the phase table, and a Plans table is found below another table.
      test(`${command} leaves a table headed phase and status as it was`, () => {
        const table = ['| phase | status |', '|---|---|', '| 3. P3 | Planned |', ''];
        assert.ok(write(underProgress(false, table), command).includes(table.join('\n')));
      });

      test(`${command} writes the Plans table below a versions table`, () => {
        const plans = ['| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 3. P3 | 0/1 | Planned | - |', ''];
        const after = write(underProgress(false, versionsTable, plans), command);
        assert.ok(after.includes(versionsTable.join('\n')));
        assert.match(after, COMPLETED);
        assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: true });
      });
    }

    for (const [name, above] of [['alone', []], ['below a versions table', versionsTable]]) {
      test(`phase complete reports the missing row of a table with no Plans column, ${name}`, () => {
        const other = ['| Phase | Status | Completed |', '|---|---|---|', '| 2. P2 | Planned | - |', ''];
        writeProject(tmpDir, { roadmap: underProgress(false, above, other) }, { completeFirst: true });
        assert.match(run('phase complete 3').warnings.join('\n'), /has no row for phase 3 and has no `Plans Complete`/);
      });
    }

    test('update-plan-progress writes the real row when the fenced row names another phase', () => {
      const roadmap = underProgress(true, fenced(statusOnly('| 9. Ex | Complete |')), realTable);
      assert.match(write(roadmap, 'roadmap update-plan-progress 3'), COMPLETED);
      assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: true });
    });

    test('update-plan-progress writes nothing into the only phase table when it is in a fence', () => {
      const versions = ['| Version | Status |', '|---|---|', '| v1.0 | Shipped |', ''];
      const example = fenced(['| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 3. P3 | 0/1 | Planned | - |']);
      write(underProgress(false, versions, example), 'roadmap update-plan-progress 3');
    });

    const plansExample = fenced(['| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 3. P3 | 0/1 | Planned | - |']);
    for (const command of ['roadmap update-plan-progress 3', 'phase complete 3']) {
      // With no Progress section, a roadmap whose only Plans table is an example has no table to write.
      for (const status of ['Pending', '-']) {
        const requirements = ['| Requirement | Phase | Status |', '|---|---|---|', `| REQ-1 | 3 | ${status} |`, ''];
        for (const [where, tables] of [
          ['alone', [plansExample]],
          ['below a requirements table', [requirements, plansExample]],
          ['above a requirements table', [plansExample, requirements]],
        ]) {
          test(`${command} writes no table for a fenced Plans example ${where}, status ${status}`, () => {
            const block = tables.flat().join('\n');
            assert.ok(write(build(['### Phase 3: P3', '**Goal**: g', '', block]), command).includes(block));
          });
        }
      }

      // With no Progress section the writers scan the whole slice, so a requirements table is not taken for the phase table.
      for (const status of ['Pending', '-']) {
        test(`${command} leaves the tables of a roadmap without a Progress section, status ${status}`, () => {
          const tables = [
            '| Risk | Status |', '|---|---|', '| R1 | Open |', '',
            '| Requirement | Phase | Status |', '|---|---|---|', `| REQ-1 | 3 | ${status} |`, '',
          ].join('\n');
          const after = write(build(['### Phase 3: P3', '**Goal**: g', '', tables]), command);
          assert.ok(after.includes(tables));
        });
      }

      test(`${command} writes a date table and a status table`, () => {
        const dates = ['| Phase | Completed |', '|---|---|', '| 3. P3 | - |', ''];
        const after = write(underProgress(false, dates, statusOnly('| 3. P3 | Planned |')), command);
        assert.match(after, /\| 3\. P3 \| \d{4}-\d{2}-\d{2} *\|/);
        assert.match(after, /\| 3\. P3 \| Complete *\|/);
      });

      for (const [name, gap] of [['after a blank line', ['']], ['directly after the last row', []]]) {
        test(`${command} writes the real Status with a fenced Plans table ${name}`, () => {
          const real = ['| Phase | Status |', '|---|---|', '| 3. P3 | Planned |'];
          const after = write(underProgress(false, real, gap, plansExample), command);
          assert.match(after, /\| 3\. P3 \| Complete *\|\n/);
        });
      }
    }

    test('phase complete appends its row between the table and an example that follows it', () => {
      const real = ['| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 2. P2 | 0/1 | Planned | - |'];
      const after = write(underProgress(false, real, plansExample), 'phase complete 3');
      const lines = splitLines(after);
      const last = lines.findIndex((l) => l.startsWith('| 2. P2 '));
      assert.match(lines[last + 1], /^\| 3\. P3 .*Complete/);
      // The write puts a blank line before a fence.
      assert.deepEqual(lines.slice(last + 2, last + 4), ['', '```markdown']);
    });

    test('phase complete writes the real Plans table below a fenced one, with no Progress section', () => {
      const header = ['| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|'];
      const roadmap = build([
        '### Phase 3: P3', '**Goal**: g', '', ...fenced([...header, '| 9. Ex | 0/1 | Planned | - |']), ...header, '| 3. P3 | 0/1 | Planned | - |', '',
      ]);
      assert.match(write(roadmap, 'phase complete 3'), COMPLETED);
      assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: true });
    });

    // The example keeps the two stray delimiter lines apart. With it taken out they look like a pair, so neither the
    // reader nor the writers may look for fences again in the slice they are handed.
    const example = ['```markdown', 'text', '```'];
    for (const [columns, table] of [
      ['Phase and Status', ['| Phase | Status |', '|---|---|', '| 3. P3 | Planned |']],
      ['Plans', ['| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 3. P3 | 0/1 | Planned | - |']],
    ]) {
      const between = ['```', ...table, ...example, '```', ''];
      // The writers start at the table, so the first stray line is in their slice only when something above it is too.
      for (const [where, roadmap] of [
        ['under Progress', () => underProgress(false, between)],
        ['below a date table', () => underProgress(false, ['| Phase | Completed |', '|---|---|', '| 3. P3 | - |', ''], between)],
        ['with no Progress section', () => build(['### Phase 3: P3', '**Goal**: g', '', ...between])],
      ]) {
        test(`roadmap_record reads a ${columns} table between two stray fences and an example, ${where}`, () => {
          assert.deepEqual(analyze({ roadmap: roadmap() }, { completeFirst: true }).roadmap_record, { 3: false });
        });

        for (const command of ['roadmap update-plan-progress 3', 'phase complete 3']) {
          // With no Progress section `phase complete` leaves a Plans table that CommonMark reads as code, as before.
          if (where === 'with no Progress section' && columns === 'Plans' && command === 'phase complete 3') continue;
          test(`${command} writes a ${columns} table between two stray fences and an example, ${where}`, () => {
            const after = write(roadmap(), command);
            assert.ok(after.includes(example.join('\n')));
            assert.match(after, /\| 3\. P3 \|[^\n]*Complete *\|/);
            assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: true });
          });
        }
      }
    }

    // Taking an example away must not turn some other table into the phase table. A phase table has `Phase` as its
    // first column, or `Milestone` and then `Phase`.
    const requirements = (status) => ['| Requirement | Phase | Status |', '|---|---|---|', `| REQ-1 | 3 | ${status} |`, ''];
    const EXAMPLE_TABLES = [
      ['Version and Status', fenced(['| Version | Status |', '|---|---|', '| v1.0 | Shipped |'])],
      ['Phase and Status', fenced(statusOnly('| 3. P3 | Example |'))],
      ['Plans', plansExample],
    ];
    for (const command of ['roadmap update-plan-progress 3', 'phase complete 3']) {
      for (const status of ['Pending', '-', 'Planned']) {
        for (const [where, head] of [['under Progress', ['## Progress', '']], ['with no Progress section', []]]) {
          for (const [name, example] of EXAMPLE_TABLES) {
            test(`${command} and roadmap_record take no requirements table, fenced ${name}, ${where}, status ${status}`, () => {
              const block = [...example, ...requirements(status)].join('\n');
              const roadmap = build(['### Phase 3: P3', '**Goal**: g', '', ...head, block]);
              assert.deepEqual(analyze({ roadmap }, { completeFirst: true }).roadmap_record ?? {}, {});
              assert.ok(write(roadmap, command).includes(block));
            });
          }
        }
      }

      test(`${command} completes a Phase and Status table below a fenced Plans example, with no Progress section`, () => {
        const roadmap = build(['### Phase 3: P3', '**Goal**: g', '', ...plansExample, ...statusOnly('| 3. P3 | Planned |')]);
        assert.match(write(roadmap, command), /\| 3\. P3 \| Complete *\|/);
        assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: true });
      });

      test(`${command} leaves roadmap_record to the checklist beside a requirements table and an example`, () => {
        const roadmap = build(['- [x] **Phase 3: P3**', '', '### Phase 3: P3', '**Goal**: g', '', ...plansExample, ...requirements('Pending')]);
        write(roadmap, command);
        assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: true });
      });
    }

    // The entry, the tick and the plan count go where `roadmap analyze` reads them, not into an example above or below.
    const bullet = '- [ ] **Phase 3: P3**';
    const detail = ['### Phase 3: P3', '**Goal**: g', '**Plans:** 0 plans', ''];
    const around = (name, example, real) => [
      [`${name} above`, build([...example, ...real])],
      [`${name} below`, build([...real, ...example])],
    ];
    function runKeeping(roadmap, example, command) {
      writeProject(tmpDir, { roadmap }, { completeFirst: true });
      const out = run(command);
      const after = fs.readFileSync(roadmapFile(), 'utf-8');
      assert.ok(after.includes(example.join('\n')), after);
      return { out, after };
    }

    for (const [name, roadmap] of [
      ['an example above', build([...fenced([bullet]), bullet, '', ...detail])],
      ['an example below', build([bullet, '', ...fenced([bullet]), ...detail])],
    ]) {
      test(`update-plan-progress ticks the entry outside ${name}`, () => {
        runKeeping(roadmap, fenced([bullet]), 'roadmap update-plan-progress 3');
        assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: true });
      });

      for (const [command, id] of [[['phase', 'add', 'New'], '4'], [['phase', 'add-batch', '--descriptions', '["New"]'], '4'], [['phase', 'insert', '3', 'New'], '3.1']]) {
        test(`phase ${command[1]} records its entry outside ${name}`, () => {
          runKeeping(roadmap, fenced([bullet]), command);
          assert.deepEqual(run('roadmap analyze').roadmap_record, { 3: false, [id]: false });
        });
      }
    }

    for (const [name, roadmap] of around('an example section', fenced(detail), [bullet, '', ...detail])) {
      test(`update-plan-progress puts the plan count into the section outside ${name}`, () => {
        const { after } = runKeeping(roadmap, fenced(detail), 'roadmap update-plan-progress 3');
        assert.match(after, /\*\*Plans:\*\* 1\/1 plans complete/);
      });
    }

    test('phase add keeps a phase name that looks like a placeholder, and the example', () => {
      const header = ['| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|'];
      // The `---` makes `phase add` put its heading above the Progress section, so the slice does not hold the new name yet.
      const roadmap = build([
        '- [ ] **Phase 3: P3**', '', '### Phase 3: P3', '**Goal**: g', '', '---', '', '## Progress', '',
        ...plansExample, ...header, '| 3. P3 | 0/1 | Planned | - |', '',
      ]);
      writeProject(tmpDir, { roadmap }, { completeFirst: true });
      run('phase add gsdexample-0-end');
      const after = fs.readFileSync(roadmapFile(), 'utf-8');
      assert.ok(after.includes(plansExample.join('\n')));
      assert.match(after, /\| 4\. gsdexample-0-end \|/);
    });

    // Only a fenced example with a phase table's column changes how the phase table is chosen.
    const table = (header, row, delimiter = true) => [header, ...(delimiter ? [header.replace(/[^|]+/g, '---')] : []), row, ''];
    const SH = fenced(['npm test'], '```sh');
    const REQ = table('| Requirement | Phase | Status |', '| REQ-1 | 3 | Pending |');
    const REAL = table('| Phase | Status |', '| 3. P3 | Planned |');
    const versionExample = fenced(table('| Version | Status |', '| v1.0 | Shipped |'));
    const phaseDoc = (progress, ticked, ...blocks) => build([
      ...(ticked ? ['- [x] **Phase 3: P3**', ''] : []), '### Phase 3: P3', '**Goal**: g', '', ...(progress ? ['## Progress', ''] : []), ...blocks.flat(),
    ]);
    function outcome(roadmap, command) {
      writeProject(tmpDir, { roadmap }, { completeFirst: true });
      const record = run('roadmap analyze').roadmap_record ?? null;
      run(command);
      return { record, after: fs.readFileSync(roadmapFile(), 'utf-8'), recordAfter: run('roadmap analyze').roadmap_record ?? null };
    }

    for (const command of ['roadmap update-plan-progress 3', 'phase complete 3']) {
      for (const [section, progress] of [['under Progress', true], ['with no Progress section', false]]) {
        for (const [name, real] of [
          ['Wave, Phase and Status', table('| Wave | Phase | Status |', '| 1 | 3. P3 | Planned |')],
          ['Status and Phase', table('| Status | Phase |', '| Planned | 3. P3 |')],
          ['Milestone, Wave, Phase and Status', table('| Milestone | Wave | Phase | Status |', '| v1.1 | 1 | 3. P3 | Planned |')],
        ]) {
          for (const ticked of [false, true]) {
            test(`${command} treats a ${name} table beside a fenced shell block as without it, ${section}, ${ticked ? 'ticked' : 'no entry'}`, () => {
              const plain = outcome(phaseDoc(progress, ticked, real), command);
              const beside = outcome(phaseDoc(progress, ticked, SH, real), command);
              assert.equal(beside.after.replace(`${SH.join('\n')}\n`, ''), plain.after);
              assert.deepEqual([beside.record, beside.recordAfter], [plain.record, plain.recordAfter]);
              if (ticked && name !== 'Status and Phase') assert.deepEqual(beside.record, { 3: false });
            });
          }
        }

        test(`${command} and roadmap_record take no table without a delimiter row beside a shell block, ${section}`, () => {
          const block = [...SH, ...table('| Phase | Status |', '| 3. P3 | Planned |', false)];
          const out = outcome(phaseDoc(progress, true, block), command);
          assert.equal(out.record, null);
          assert.ok(out.after.includes(block.join('\n')));
        });

        test(`${command} completes the phase table below a requirements table and a fenced Version example, ${section}`, () => {
          const out = outcome(phaseDoc(progress, false, versionExample, REQ, REAL), command);
          assert.ok(out.after.includes([...versionExample, ...REQ].join('\n')));
          assert.match(out.after, /\| 3\. P3 \| Complete *\|/);
          assert.deepEqual(out.recordAfter, { 3: true });
        });

        for (const [name, tables, record] of [
          ['a Phase and Goal table and a requirements table', [table('| Phase | Goal |', '| 3. P3 | g |'), REQ], {}],
          ['a phase table inside an HTML comment', [['<!--'], REAL, ['-->', '']], null],
        ]) {
          test(`${command} writes no table for ${name} beside a fenced Plans example, ${section}`, () => {
            const block = [...plansExample, ...tables.flat()];
            const out = outcome(phaseDoc(progress, false, block), command);
            assert.ok(out.after.includes(block.join('\n')), out.after);
            assert.deepEqual([out.record, out.recordAfter].map((r) => r && { ...r }), [record, record].map((r) => r && { ...r }));
          });
        }

        test(`${command} writes only the phase table between a fenced Plans example and a requirements table, ${section}`, () => {
          const out = outcome(phaseDoc(progress, false, plansExample, REAL, REQ), command);
          assert.ok(out.after.includes(plansExample.join('\n')));
          assert.ok(out.after.includes(REQ.join('\n')));
          assert.match(out.after, /\| 3\. P3 \| Complete *\|/);
          assert.deepEqual(out.recordAfter, { 3: true });
        });

        test(`${command} and roadmap_record agree with a fenced example outside the milestone, ${section}`, () => {
          const roadmap = `${phaseDoc(progress, false, REAL)}\n## Backlog\n\n${plansExample.join('\n')}`;
          const out = outcome(roadmap, command);
          assert.ok(out.after.includes(plansExample.join('\n')));
          assert.match(out.after, /\| 3\. P3 \| Complete *\|/);
          assert.deepEqual([out.record, out.recordAfter], [{ 3: false }, { 3: true }]);
        });
      }
    }

    test('phase complete reports the missing row of a table with no Plans column beside a fenced Plans example', () => {
      const other = table('| Phase | Status |', '| 2. P2 | Planned |');
      writeProject(tmpDir, { roadmap: phaseDoc(true, false, plansExample, other) }, { completeFirst: true });
      assert.match(run('phase complete 3').warnings.join('\n'), /has no row for phase 3 and has no `Plans Complete`/);
    });

    const plansCount = table('| Phase | Plans Complete |', '| 3. P3 | 0/1 |');
    const commented = (block) => ['<!--', ...block, '-->', ''];
    for (const command of ['roadmap update-plan-progress 3', 'phase complete 3']) {
      for (const [section, progress] of [['under Progress', true], ['with no Progress section', false]]) {
        for (const [name, later] of [['a requirements table', REQ], ['a requirements table and a commented-out table', [...REQ, ...commented(REAL)]]]) {
          for (const [eolName, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
            test(`${command} writes only the count of a Plans table above ${name}, ${section} (${eolName})`, () => {
              const roadmap = phaseDoc(progress, false, plansExample, plansCount, later).replace(/\n/g, eol);
              const { after } = outcome(roadmap, command);
              // The example's row starts the same: only the row that ends after its count is the real one. The write
              // normalizes line ends, so lines are compared.
              assert.deepEqual(splitLines(after), splitLines(roadmap.replace(/\| 3\. P3 \| 0\/1 \|(?=\r?\n)/, '| 3. P3 | 1/1 |')));
            });
          }
        }
      }
    }

    const fullPlans = (row) => table('| Phase | Plans Complete | Status |', row);
    const hiddenPlans = commented(fullPlans('| 3. P3 | 0/1 | Old |'));
    const belowComment = build([
      '### Phase 3: P3', '**Goal**: g', '', '---', '', ...plansExample, ...hiddenPlans, ...fullPlans('| 3. P3 | 0/1 | Planned |'),
    ]);
    test('phase complete writes the Plans table below a commented-out one and a fenced example', () => {
      const out = outcome(belowComment, 'phase complete 3');
      assert.ok(out.after.includes(hiddenPlans.join('\n')), out.after);
      assert.match(out.after, /\| 3\. P3 \| 1\/1 \| Complete *\|/);
      assert.deepEqual(out.recordAfter, { 3: true });
    });
    for (const [command, id] of [[['phase', 'add', 'New'], '4'], [['phase', 'insert', '3', 'New'], '3.1']]) {
      test(`phase ${command[1]} puts its row into the table below a commented-out one and a fenced example`, () => {
        const out = outcome(belowComment, command);
        assert.ok(out.after.includes(hiddenPlans.join('\n')), out.after);
        assert.deepEqual(out.recordAfter, { 3: false, [id]: false });
      });
    }

    const broken = table('| Phase | Status |', '| 3. P3 | Planned |', false);
    for (const command of ['roadmap update-plan-progress 3', 'phase complete 3']) {
      test(`${command} writes nothing and roadmap_record is unknown for a phase table without a delimiter row beside an example`, () => {
        const out = outcome(phaseDoc(true, true, versionExample, broken), command);
        assert.equal(out.record, null);
        assert.equal(out.recordAfter, null);
        assert.ok(out.after.includes([...versionExample, ...broken].join('\n')), out.after);
      });

      test(`${command} does not pass over a phase table without a delimiter row to a complete one`, () => {
        const out = outcome(phaseDoc(true, true, versionExample, broken, REAL), command);
        assert.ok(out.after.includes([...versionExample, ...broken, ...REAL].join('\n')), out.after);
        assert.deepEqual([out.record, out.recordAfter], [null, null]);
      });
    }

    test('property: beside a fenced Plans example, a write changes only lines of one table', () => {
      const fc = require('./helpers/fast-check-setup.cjs');
      const { editProgressTableSlice } = require('../gsd-core/bin/lib/roadmap.cjs');
      const block = fc.constantFrom(plansCount, REAL, REQ, commented(REAL), ['text', '']);
      // A heading only at the start, so the example is always in the slice that is edited.
      fc.assert(fc.property(fc.array(block, { maxLength: 4 }), fc.nat(), fc.boolean(), fc.boolean(), (blocks, at, headed, crlf) => {
        const cut = at % (blocks.length + 1);
        const content = [...(headed ? ['## Progress', ''] : []), ...[...blocks.slice(0, cut), plansExample, ...blocks.slice(cut)].flat()]
          .join(crlf ? '\r\n' : '\n');
        const before = splitLines(content);
        const after = splitLines(editProgressTableSlice(content, (scoped) => scoped.replace(/\|/g, '!')));
        const changed = before.map((line, i) => (line === after[i] ? -1 : i)).filter((i) => i !== -1);
        assert.equal(after.length, before.length);
        changed.forEach((i, k) => assert.ok(before[i].startsWith('|') && (k === 0 || i === changed[k - 1] + 1), content));
      }));
    });

    // Taking an example out does not change how the other fences pair: each expectation is what origin/next writes.
    const stray = (fence) => [fence, ''];
    const shown = (fence) => [`${fence}markdown`, 'example', fence, ''];
    const realSection = ['### Phase 3: P3', '**Goal**: g', '', '- [ ] 03-01-PLAN.md', ''];
    const copy = ['  ```text', '### Phase 3: P3', '- [ ] 03-01-PLAN.md', '```', ''];
    const [s, t, e, f] = [stray('```'), stray('~~~'), shown('```'), shown('~~~')];
    const long = ['````markdown', 'x', '````', ''];
    // The stray pairs with the inner line of this example, so its closer opens a block that is never closed.
    const unclosedInner = [s, ['````markdown', '```', '````', ''], t];
    for (const command of ['roadmap update-plan-progress 3', 'phase complete 3']) {
      for (const [name, parts, eols = ['\n']] of [
        ['one stray fence before an example', [s, e, realSection], ['\n', '\r\n']],
        ['one stray fence after an example', [e, realSection, s]],
        ['two stray fences', [s, e, realSection, s]],
        ['four stray fences', [s, e, realSection, s, e, s, e, s]],
        ['backtick and then tilde strays', [s, e, realSection, t, f]],
        ['tilde and then backtick strays', [t, f, realSection, s]],
        ['a stray fence and an indented block around a copy of the section', [s, e, copy, realSection]],
        ['a backtick and a tilde stray before an example', [s, t, e, realSection]],
        ['a fenced block that opens in one example and closes in the next', [s, long, s, long, realSection]],
      ]) {
        for (const eol of eols) {
          test(`${command} ticks the plan row of the phase section with ${name} (${eol === '\n' ? 'LF' : 'CRLF'})`, () => {
            const roadmap = build(parts.flat()).replace(/\n/g, eol);
            const { after } = outcome(roadmap, command);
            assert.deepEqual(
              splitLines(after).filter((line) => line.endsWith('03-01-PLAN.md')),
              parts.includes(copy) ? ['- [ ] 03-01-PLAN.md', '- [x] 03-01-PLAN.md'] : ['- [x] 03-01-PLAN.md'],
            );
          });
        }
      }
    }

    test('update-plan-progress ticks the row after an example that leaves an inner block unclosed', () => {
      const roadmap = build([...unclosedInner, realSection].flat());
      const { after } = outcome(roadmap, 'roadmap update-plan-progress 3');
      assert.equal(after, roadmap.replace('- [ ] 03-01', '- [x] 03-01'));
    });

    test('property: taking the examples out leaves the other fenced blocks as they pair in the original', () => {
      const fc = require('./helpers/fast-check-setup.cjs');
      const { editProgressTableSlice } = require('../gsd-core/bin/lib/roadmap.cjs');
      const { exampleRanges } = require('../gsd-core/bin/lib/markdown-table.cjs');
      const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
      const strayLine = fc.tuple(fc.constantFrom('', ' ', '   ', '    '), fc.constantFrom('```', '````', '~~~', '~~~~~')).map(([indent, run]) => ({ indent, run }));
      const piece = fc.oneof(strayLine, fc.constantFrom('```', '~~~', 'text', 'section'));
      fc.assert(fc.property(fc.array(piece, { maxLength: 8 }), fc.boolean(), (pieces, crlf) => {
        const eol = crlf ? '\r\n' : '\n';
        // Trailing spaces make each stray line findable; it stays a bare fence.
        const content = pieces.flatMap((p, i) => {
          if (typeof p === 'object') return [`${p.indent}${p.run}${' '.repeat(i + 1)}`];
          if (p === 'section') return realSection;
          return p === 'text' ? [p] : shown(p);
        }).join(eol);
        let scoped = content;
        editProgressTableSlice(content, (text) => { scoped = text; return text; });
        const blocksOf = (text, keep) => {
          const lines = text.split('\n');
          const starts = lines.map((_, i) => lines.slice(0, i).reduce((n, line) => n + line.length + 1, 0));
          return scanFencedBlocks(lines).filter((b) => keep(starts[b.openLineIdx], starts[b.closeLineIdx]))
            .map((b) => [lines[b.openLineIdx], b.closeLineIdx === -1 ? null : lines[b.closeLineIdx]]);
        };
        const inExample = (at) => exampleRanges(content).some(({ start, end }) => at >= start && at < end);
        const outside = (open, close) => !inExample(open) && (close === undefined || !inExample(close));
        assert.deepEqual(blocksOf(scoped, () => true), blocksOf(content, outside), content);
      }));
    });

    // A missing row is appended, or reported, in the same cases beside an example as without one.
    for (const [name, header, row] of [
      ['no Status column', '| Phase | Plans Complete |', '| 2. P2 | 0/1 |'],
      ['a Status column', '| Phase | Plans Complete | Status |', '| 2. P2 | 0/1 | Planned |'],
    ]) {
      test(`phase complete treats the missing row of a Plans table with ${name} the same beside a fenced example`, () => {
        const complete = (...blocks) => {
          writeProject(tmpDir, { roadmap: phaseDoc(true, false, ...blocks) }, { completeFirst: true });
          const warnings = run('phase complete 3').warnings ?? [];
          return { warnings, after: fs.readFileSync(roadmapFile(), 'utf-8') };
        };
        const plain = complete(table(header, row));
        const beside = complete(plansExample, table(header, row));
        assert.equal(beside.after.replace(`${plansExample.join('\n')}\n`, ''), plain.after);
        assert.deepEqual(beside.warnings, plain.warnings);
      });
    }

    // Beside an example, the first header of a shape names the table: the Plans shape first, then Phase/Status.
    const THREE_WRITERS = [['roadmap update-plan-progress 3'], ['phase complete 3'], [['phase', 'add', 'New']]];
    const exampleNine = fenced(table('| Phase | Plans Complete | Status | Completed |', '| 9. Ex | 1/1 | Complete | 2026-01-01 |').slice(0, 3));
    const plansStatus = (row) => table('| Phase | Plans Complete | Status |', row);
    const inText = ['  ```text', ...plansStatus('| 3. P3 | 0/1 | Block |').slice(0, 3), '```', ''];
    const header = (row, delimiter) => table('| Phase | Status |', row, delimiter);
    const noDelimiter = header('| 3. P3 | Planned |', false);
    const ownerTable = table('| Phase | Owner | Status |', '| 3. P3 | a | Complete |');
    const otherPhase = header('| 2. P2 | Complete |');
    for (const [command] of THREE_WRITERS) {
      const name = [command].flat().slice(0, 2).join(' ');
      const tablesOf = (text) => splitLines(text).filter((line) => line.startsWith('|'));
      const rowsOf = (text) => splitLines(text).filter((line) => /^\s*\|/.test(line));
      for (const [shape, ticked, blocks] of [
        ['a table inside a fence that is no example', false, [versionExample, inText, plansStatus('| 3. P3 | 0/1 | Planned |')]],
        ['a header without a delimiter row above a complete table', false, [versionExample, noDelimiter, ownerTable]],
        ['a row above a header without a delimiter row', true, [versionExample, ['| Area | Owner |', ...noDelimiter]]],
        ['a header without a delimiter row above a table without the phase', true, [versionExample, noDelimiter, otherPhase]],
        ['a row above a header without a delimiter row, above a table without the phase', true, [versionExample, ['| Area | Owner |', ...noDelimiter], otherPhase]],
      ]) {
        test(`${name} writes no table and roadmap_record is unknown for ${shape} beside an example`, () => {
          const block = blocks.flat();
          const roadmap = phaseDoc(true, ticked, block);
          const out = outcome(roadmap, command);
          assert.deepEqual(rowsOf(out.after), rowsOf(roadmap));
          assert.equal(out.record, null);
          assert.equal(out.recordAfter, null);
          assert.ok(out.after.includes(block.join('\n')), out.after);
        });
      }

      test(`${name} reads no row of the only table, a fenced example`, () => {
        const out = outcome(phaseDoc(true, false, exampleNine), command);
        assert.ok(!('9' in (out.record ?? {})) && !('9' in (out.recordAfter ?? {})));
        assert.ok(out.after.includes(exampleNine.join('\n')), out.after);
        assert.deepEqual(tablesOf(out.after), tablesOf(exampleNine.join('\n')));
      });

      test(`${name} takes the first of two complete tables below a fenced example`, () => {
        const second = plansStatus('| 3. P3 | 0/1 | Second |');
        const out = outcome(phaseDoc(true, false, exampleNine, plansStatus('| 3. P3 | 0/1 | Planned |'), second), command);
        assert.ok(out.after.includes(exampleNine.join('\n')), out.after);
        assert.ok(out.after.includes(second.join('\n')), out.after);
        assert.deepEqual(out.record, { 3: false });
      });

      test(`${name} takes the table above a fence that is no example`, () => {
        const out = outcome(phaseDoc(false, false, versionExample, plansStatus('| 3. P3 | 0/1 | Planned |'), inText), command);
        assert.ok(out.after.includes(inText.join('\n')), out.after);
        assert.deepEqual(out.record, { 3: false });
      });

      // A fence line in a comment is not one, so the table below it is read and written.
      test(`${name} reads and writes the table below a fence line in an HTML comment beside an example`, () => {
        const above = [...versionExample, '<!--', '```', '-->', ''];
        const out = outcome(phaseDoc(true, false, above, plansStatus('| 3. P3 | 0/1 | Planned |')), command);
        assert.deepEqual(out.record, { 3: false });
        assert.match(out.after, /^\| (4\. New \||3\. P3 \| 1\/1 )/m);
        assert.ok(out.after.includes(above.join('\n')), out.after);
      });

      // Beside an example, a code fence left open makes the table unknown, and so does a table indented as code.
      const tildeExample = ['~~~markdown', ...table('| Version | Status |', '| v1.0 | Shipped |').slice(0, 3), '~~~', ''];
      const realPlans = plansStatus('| 3. P3 | 0/1 | Planned |');
      const phaseStatus = table('| Phase | Status |', '| 3. P3 | Planned |');
      for (const [shape, ticked, blocks] of [
        ['a fence line that is never closed below an example', false, [versionExample, ['```', ''], realPlans]],
        ['a fence line that is never closed above a tilde example', false, [['```', ''], realPlans, tildeExample]],
        ['a fence line that is never closed above the table and a block', true, [['```', ''], realPlans, ['```', 'x', '```', '']]],
        ['a fence left open inside a nest', false, [versionExample, ['```text', '````', '~~~'], phaseStatus.slice(0, 3), ['````', ''], phaseStatus]],
        ['a table in a fence indented in a list', false, [versionExample, ['- item', '', '    ```', ...phaseStatus.slice(0, 3).map((line) => `    ${line}`), '    ```', ''], phaseStatus]],
      ]) {
        for (const [eolName, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
          test(`${name} writes no table and roadmap_record is unknown for ${shape}, ${eolName}`, () => {
            const roadmap = phaseDoc(true, ticked, ...blocks).replace(/\n/g, eol);
            const out = outcome(roadmap, command);
            assert.deepEqual(rowsOf(out.after), rowsOf(roadmap));
            assert.equal(out.record, null);
            assert.equal(out.recordAfter, null);
            assert.ok(out.after.includes(blocks.flat().join(eol)), out.after);
          });
        }
      }

      // A fence on a list marker line is a fence in the reading of the file as written.
      const bare = ['```', 'x', '```', ''];
      const shBlock = ['```sh', 'npm test', '```', ''];
      for (const [marker, lead, item, pad] of [
        ['- ', [], '- ', '  '],
        ['1. ', [], '1. ', '   '],
        ['a nested item', ['- a'], '  - ', '    '],
      ]) {
        for (const [eolName, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
          test(`${name} takes no table from a fence on a list marker line and writes none, ${marker}, ${eolName}`, () => {
            const inList = [...lead, `${item}\`\`\`text`, ...plansStatus('| 3. P3 | 1/1 | Complete |').slice(0, 3).map((line) => pad + line), `${pad}\`\`\``, ''];
            const roadmap = phaseDoc(true, false, exampleNine, inList, realPlans, shBlock).replace(/\n/g, eol);
            const out = outcome(roadmap, command);
            assert.deepEqual(rowsOf(out.after), rowsOf(roadmap));
            assert.equal(out.record, null);
            assert.equal(out.recordAfter, null);
          });

          test(`${name} reads and writes the table below a closed fence on a list marker line, ${marker}, ${eolName}`, () => {
            const inList = [...lead, `${item}\`\`\`sh`, `${pad}npm test`, `${pad}\`\`\``, ''];
            const roadmap = phaseDoc(true, false, versionExample, inList, realPlans).replace(/\n/g, eol);
            const out = outcome(roadmap, command);
            assert.deepEqual(out.record, { 3: false });
            assert.match(out.after, /^\| (4\. New \||3\. P3 \| 1\/1 )/m);
          });
        }
      }

      test(`${name} writes no table and roadmap_record is unknown beside a fence closed at another indent`, () => {
        const roadmap = phaseDoc(true, false, ['  ```sh', 'npm test', '```', ''], realPlans, bare);
        const out = outcome(roadmap, command);
        assert.deepEqual(rowsOf(out.after), rowsOf(roadmap));
        assert.equal(out.record, null);
        assert.equal(out.recordAfter, null);
      });

      test(`${name} reads and writes the table under ## Progress below an example outside that section`, () => {
        const roadmap = phaseDoc(false, false, plansExample, ['## Progress', ''], realPlans);
        const out = outcome(roadmap, command);
        assert.deepEqual(out.record, { 3: false });
        assert.match(out.after, /^\| (4\. New \||3\. P3 \| 1\/1 )/m);
        assert.ok(out.after.includes(plansExample.join('\n')), out.after);
      });

      // A header that stands outside the examples but is hidden is unknown, never the checklist's answer.
      const openerBlock = ['  ```text', '<!-- x', '```', ''];
      const note = ['<!-- note -->', ''];
      const planned = plansStatus('| 3. P3 | 0/1 | Planned |');
      const hiddenTable = ['<!--', '```', ...plansStatus('| 3. P3 | 0/1 | Old |'), '-->', ''];
      const openerAroundExample = ['```', '<!-- x', '```markdown', ...table('| Version | Status |', '| v1.0 | Shipped |').slice(0, 3), '```', ''];
      for (const [shape, eol, blocks] of [
        ['below a block that holds a comment opener, LF', '\n', [versionExample, openerBlock, planned, note]],
        ['below a block that holds a comment opener, CRLF', '\r\n', [versionExample, openerBlock, planned, note]],
        ['below a comment opener in a block that an example closes', '\n', [openerAroundExample, planned, note]],
      ]) {
        test(`${name} writes no table and roadmap_record is unknown for the table ${shape}, beside an example`, () => {
          const roadmap = phaseDoc(true, true, ...blocks).replace(/\n/g, eol);
          const out = outcome(roadmap, command);
          assert.deepEqual(rowsOf(out.after), rowsOf(roadmap));
          assert.equal(out.record, null);
          assert.equal(out.recordAfter, null);
          assert.ok(out.after.includes(blocks.flat().join(eol)), out.after);
        });
      }

      // The two judgements of comments choose different tables, so which table is meant is not certain.
      for (const [shape, second] of [
        ['a second table with the phase', table('| Phase | Owner | Status |', '| 3. P3 | a | Planned |')],
        ['a second table without the phase', table('| Phase | Owner | Status |', '| 2. P2 | a | Complete |')],
      ]) {
        for (const [eolName, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
          test(`${name} writes no table and roadmap_record is unknown for a hidden table above ${shape}, ${eolName}`, () => {
            const blocks = [versionExample, openerBlock, planned, note, second];
            const roadmap = phaseDoc(true, true, ...blocks).replace(/\n/g, eol);
            const out = outcome(roadmap, command);
            assert.deepEqual(rowsOf(out.after), rowsOf(roadmap));
            assert.equal(out.record, null);
            assert.equal(out.recordAfter, null);
            assert.ok(out.after.includes(blocks.flat().join(eol)), out.after);
          });
        }
      }

      // The block's closer pairs with a fence line that is never closed, so the real table between them reads as an example.
      for (const [eolName, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
        test(`${name} writes no table and roadmap_record is unknown for a real table above a fence line that is never closed, ${eolName}`, () => {
          const textBlock = ['  ```text', ...table('| Phase | Status |', '| 3. P3 | Planned |').slice(0, 3), '```', ''];
          const blocks = [textBlock, planned, ['```', '']];
          const roadmap = phaseDoc(true, false, ...blocks).replace(/\n/g, eol);
          const out = outcome(roadmap, command);
          assert.deepEqual(rowsOf(out.after), rowsOf(roadmap));
          assert.equal(out.record, null);
          assert.equal(out.recordAfter, null);
          assert.ok(out.after.includes(blocks.flat().join(eol)), out.after);
        });
      }

      // A code fence left open anywhere in the slice: no table is certain.
      const loneFence = ['```', ''];
      const tildeBlock = ['  ~~~text', ...planned.slice(0, 3), '~~~', ''];
      const nest = ['````markdown', '```markdown', ...planned.slice(0, 3), '```', '````', ''];
      const completeStatus = table('| Phase | Status |', '| 3. P3 | Complete |');
      for (const [shape, ticked, blocks] of [
        ['a fence line that is never closed above a tilde block with a table', false, [exampleNine, loneFence, tildeBlock]],
        ['a block that holds a comment opener above the only table and a fence line that is never closed', true, [exampleNine, openerBlock, planned, loneFence, note]],
        ['that table below a complete one', false, [exampleNine, completeStatus, openerBlock, planned, loneFence, note]],
        ['a fence line that is never closed above a nest and a block with a table', false, [exampleNine, loneFence, nest, inText]],
      ]) {
        test(`${name} writes no table and roadmap_record is unknown for ${shape}`, () => {
          const roadmap = phaseDoc(true, ticked, ...blocks);
          const out = outcome(roadmap, command);
          assert.deepEqual(rowsOf(out.after), rowsOf(roadmap));
          assert.equal(out.record, null);
          assert.equal(out.recordAfter, null);
          assert.ok(out.after.includes(blocks.flat().join('\n')), out.after);
        });
      }

      // Markdown closes the lone `~~~` with the later tilde block, so no fence is left open: the table under the comment
      // opener is code there, and the table above it is taken.
      test(`${name} takes the table above a lone tilde fence that a later tilde block closes`, () => {
        const below = [...openerBlock, ...planned, '  ~~~text', 'x', '~~~', '', ...note];
        const out = outcome(phaseDoc(true, false, exampleNine, completeStatus, ['~~~', ''], below), command);
        assert.deepEqual(out.record, { 3: true });
        assert.ok(out.after.includes(below.join('\n')), out.after);
      });

      test(`${name} writes no table and roadmap_record is unknown below a commented table and a fence line that is never closed`, () => {
        const old = commented(plansStatus('| 3. P3 | 0/1 | Old |'));
        const blocks = [exampleNine, loneFence, old, planned];
        const roadmap = phaseDoc(true, false, ...blocks);
        const out = outcome(roadmap, command);
        assert.deepEqual(rowsOf(out.after), rowsOf(roadmap));
        assert.equal(out.record, null);
        assert.equal(out.recordAfter, null);
        assert.ok(out.after.includes(blocks.flat().join('\n')), out.after);
      });

      for (const [shape, ticked, blocks, untouched] of [
        ['above a block that holds a comment opener', true, [versionExample, planned, openerBlock, note], [versionExample, openerBlock, note]],
        ['below a comment that holds a fence line and a table', false, [versionExample, hiddenTable, planned], [versionExample, hiddenTable]],
        ['below a commented-out table', false, [versionExample, commented(plansStatus('| 3. P3 | 0/1 | Old |')), planned], [versionExample, commented(plansStatus('| 3. P3 | 0/1 | Old |'))]],
      ]) {
        test(`${name} reads and writes the table ${shape}, beside an example`, () => {
          const out = outcome(phaseDoc(true, ticked, ...blocks), command);
          assert.deepEqual(out.record, { 3: false });
          assert.match(out.after, /^\| (4\. New \||3\. P3 \| 1\/1 )/m);
          for (const block of untouched) assert.ok(out.after.includes(block.join('\n')), out.after);
        });
      }
    }

    // The chosen table ends after the line break of its last row, so a row moved into it keeps the file's line ends.
    const gapped = ['| Phase | Plans Complete | Status |', '|---|---|---|', '| 2. P2 | 0/1 | Planned |', '| 9. P9 | 0/1 | Planned |'];
    for (const command of [['phase', 'add', 'New'], ['phase', 'add-batch', '--descriptions', '["New"]'], ['phase', 'insert', '3', 'New'], 'phase complete 3']) {
      for (const [name, after] of [['followed by text', ['', 'text', '']], ['at the end of the file', ['']], ['at the end of the file without a line break', []]]) {
        test(`${[command].flat().slice(0, 2).join(' ')} leaves no doubled carriage return in a CRLF table ${name}`, () => {
          const roadmap = build(['- [ ] **Phase 3: P3**', '', '### Phase 3: P3', '**Goal**: g', '', '## Progress', '', ...exampleNine, ...gapped, ...after]);
          const out = outcome(roadmap.replace(/\n/g, '\r\n'), command);
          assert.ok(!out.after.includes('\r\r'), JSON.stringify(out.after));
          const rows = splitLines(out.after).filter((line) => /^\| (2|3|03|4|9)\b/.test(line));
          assert.equal(rows.length, 4, out.after);
          // rows[0] is the example's row.
          assert.match(rows[2], /^\| (3\.|4\.|03\.1\.|3\.1\.) /);
          assert.match(rows[3], /^\| 9\. P9 \|/);
        });
      }
    }

    test('property: beside an example the first header of a shape names the table, or nothing is read and written', () => {
      const fc = require('./helpers/fast-check-setup.cjs');
      const { editProgressTableSlice } = require('../gsd-core/bin/lib/roadmap.cjs');
      const block = fc.record({ plans: fc.boolean(), kind: fc.constantFrom('complete', 'broken', 'fenced', 'commented', 'opener') });
      fc.assert(fc.property(fc.array(block, { maxLength: 3 }), (blocks) => {
        const lines = blocks.map(({ plans, kind }, i) => {
          const rows = table(plans ? '| Phase | Plans Complete | Status |' : '| Phase | Status |', plans ? `| 3. P3 | ${i}/9 | Planned |` : `| 3. P3 | Planned ${i} |`, kind !== 'broken');
          if (kind === 'fenced') return ['  ```text', ...rows.slice(0, -1), '```', ''];
          if (kind === 'opener') return ['  ```text', '<!-- x', '```', '', ...rows];
          return kind === 'commented' ? commented(rows) : rows;
        });
        // The model: an opener block's comment, as the view judges it, runs to the next `-->`; as written it opens
        // none. A real comment is hidden in both, and so is a fenced table under an opener. The first header of the
        // Plans shape, else of the other, must be the same by both.
        let open = false;
        const judged = blocks.map(({ plans, kind }, i) => {
          open ||= kind === 'opener';
          const seen = { plans, kind, i, inView: kind !== 'commented' && !open, asWritten: kind !== 'commented' && !(kind === 'fenced' && open) };
          if (kind === 'commented') open = false;
          return seen;
        });
        const firstOf = (seen) => seen.find((b) => b.plans) ?? seen[0];
        const first = firstOf(judged.filter((b) => b.inView));
        const sure = firstOf(judged.filter((b) => b.asWritten));
        const chosen = first === sure && first?.kind === 'complete' ? first.i : -1;
        const unknown = blocks.length > 0 && chosen === -1;
        const roadmap = phaseDoc(true, false, plansExample, ...lines, ['<!-- note -->', '']);
        assert.deepEqual(analyze({ roadmap }, { completeFirst: true }).roadmap_record ?? null, unknown ? null : chosen === -1 ? {} : { 3: false });
        const written = editProgressTableSlice(roadmap, (scoped) => scoped.replace(/3\. P3/g, '3. Done'));
        const expected = lines.map((l, i) => (i === chosen ? l.map((line) => line.replace('3. P3', '3. Done')) : l));
        assert.equal(written, phaseDoc(true, false, plansExample, ...expected, ['<!-- note -->', '']), roadmap);
      }), { numRuns: 20 });
    });

    test('property: beside an example, roadmap_record is unknown or what the real table says, and only that table is written', () => {
      const fc = require('./helpers/fast-check-setup.cjs');
      const { editProgressTableSlice } = require('../gsd-core/bin/lib/roadmap.cjs');
      const note = ['<!-- note -->', ''];
      const tableOf = ({ plans, done, kind, fence }) => {
        if (kind === 'stray') return [fence, ''];
        if (kind === 'bare') return ['```', 'x', '```', ''];
        if (kind === 'markedCode') return ['- ```sh', '  npm test', '  ```', ''];
        const status = done ? 'Complete' : 'Planned';
        const rows = table(plans ? '| Phase | Plans Complete | Status |' : '| Phase | Status |', plans ? `| 3. P3 | 0/1 | ${status} |` : `| 3. P3 | ${status} |`, kind !== 'broken');
        const body = rows.slice(0, -1);
        if (kind === 'fenced') return ['  ```text', ...body, '```', ''];
        if (kind === 'marked') return ['- ```text', ...body.map((line) => `  ${line}`), '  ```', ''];
        if (kind === 'nest') return ['````markdown', '```markdown', ...body, '```', '````', ''];
        if (kind === 'list') return ['- item', '', '    ```', ...body.map((line) => `    ${line}`), '    ```', ''];
        if (kind === 'opener') return ['  ```text', '<!-- x', '```', '', ...rows];
        return kind === 'commented' ? commented(rows) : rows;
      };
      const observe = (blocks, ticked, eol) => {
        const lines = blocks.map(tableOf);
        const docOf = (all) => phaseDoc(true, ticked, plansExample, ...all, note).replace(/\n/g, eol);
        // The truth: the first table of the Plans shape, else of the other, that is in no comment and no code block.
        const inSight = blocks.map((b, i) => ({ ...b, i })).filter((b) => ['complete', 'broken', 'opener'].includes(b.kind));
        const real = inSight.find((b) => b.plans) ?? inSight[0];
        const roadmap = docOf(lines);
        const record = analyze({ roadmap }, { completeFirst: true }).roadmap_record ?? null;
        const written = editProgressTableSlice(roadmap, (scoped) => scoped.replace(/3\. P3/g, '3. Done'));
        const realWritten = real && docOf(lines.map((l, i) => (i === real.i ? l.map((line) => line.replace('3. P3', '3. Done')) : l)));
        return { real, roadmap, record: record && { ...record }, written, realWritten };
      };
      const block = (kind) => fc.record({ plans: fc.boolean(), done: fc.boolean(), kind });
      const tables = fc.constantFrom('complete', 'broken', 'fenced', 'commented', 'opener', 'bare', 'nest', 'list', 'marked', 'markedCode');
      const ticked = fc.boolean();
      const eol = fc.constantFrom('\n', '\r\n');
      // What the checklist says when there is no table.
      const answer = (real, isTicked) => {
        if (real) return { 3: real.done };
        return isTicked ? { 3: true } : {};
      };

      // Every fence closed.
      fc.assert(fc.property(fc.array(block(tables), { maxLength: 4 }), ticked, eol, (blocks, isTicked, lineEnd) => {
        const { real, roadmap, record, written, realWritten } = observe(blocks, isTicked, lineEnd);
        if (record !== null) assert.deepEqual(record, answer(real, isTicked), roadmap);
        assert.ok(written === roadmap || written === realWritten, roadmap);
      }), { numRuns: 100 });

      // A fence left open, anywhere: five characters, so no block here closes it.
      const lone = fc.record({ kind: fc.constant('stray'), fence: fc.constantFrom('`````', '~~~~~') });
      fc.assert(fc.property(fc.array(block(tables), { maxLength: 3 }), lone, fc.nat(), ticked, eol, (blocks, stray, at, isTicked, lineEnd) => {
        const i = at % (blocks.length + 1);
        const { roadmap, record, written } = observe([...blocks.slice(0, i), stray, ...blocks.slice(i)], isTicked, lineEnd);
        assert.equal(record, null, roadmap);
        assert.equal(written, roadmap, roadmap);
      }), { numRuns: 100 });

      // Answering unknown everywhere would satisfy the claim above: a plain table among closed code blocks is read and written.
      const plain = block(fc.constantFrom('complete', 'bare', 'markedCode'));
      fc.assert(fc.property(fc.array(plain, { maxLength: 3 }), block(fc.constant('complete')), fc.nat(), ticked, eol, (others, table3, at, isTicked, lineEnd) => {
        const i = at % (others.length + 1);
        const { real, roadmap, record, written, realWritten } = observe([...others.slice(0, i), table3, ...others.slice(i)], isTicked, lineEnd);
        assert.deepEqual(record, { 3: real.done }, roadmap);
        assert.equal(written, realWritten, roadmap);
      }), { numRuns: 50 });
    });

    const planEntry = ['- [ ] **Phase 3: P3**', '  - [ ] 03-01-PLAN.md'];
    const planDetail = ['### Phase 3: P3', '**Goal**: g', '**Plans:** 1 plan', ''];
    for (const [name, rows] of [['with a row of its own', ['Plans:', '- [ ] 03-01-PLAN.md', '']], ['with no row of its own', []]]) {
      test(`update-plan-progress leaves the rows of a fenced entry, ${name}`, () => {
        const roadmap = build([...fenced(planEntry), '- [ ] **Phase 3: P3**', '', ...planDetail, ...rows]);
        const { after } = runKeeping(roadmap, fenced(planEntry), 'roadmap update-plan-progress 3');
        assert.match(after.replace(fenced(planEntry).join('\n'), ''), /^- \[x\] 03-01-PLAN\.md/m);
      });
    }

    test('update-plan-progress ticks a row under the entry below a fenced example nested in it', () => {
      const roadmap = build(['- [ ] **Phase 3: P3**', '  ```text', '  example', '  ```', '  - [ ] 03-01-PLAN.md', '', ...planDetail]);
      writeProject(tmpDir, { roadmap }, { completeFirst: true });
      run('roadmap update-plan-progress 3');
      assert.match(fs.readFileSync(roadmapFile(), 'utf-8'), /^ {2}- \[x\] 03-01-PLAN\.md/m);
    });

    for (const [name, lines] of [['heading', planDetail], ['checklist entry', ['- [ ] **Phase 3: P3**']]]) {
      test(`update-plan-progress reports missing details for a phase that is only a fenced ${name}`, () => {
        const roadmap = build(fenced(lines));
        writeProject(tmpDir, { roadmap }, { completeFirst: true });
        assert.equal(run('roadmap update-plan-progress 3').reason, 'missing_phase_details');
        assert.equal(fs.readFileSync(roadmapFile(), 'utf-8'), roadmap);
      });
    }

    test('property: a fenced shell block beside no phase-table example changes neither the record nor the written rows', () => {
      const fc = require('./helpers/fast-check-setup.cjs');
      const block = fc.constantFrom(
        table('| Wave | Phase | Status |', '| 1 | 3. P3 | Planned |'), table('| Status | Phase |', '| Planned | 3. P3 |'),
        table('| Phase | Status |', '| 3. P3 | Planned |', false), REAL, REQ, ['## Progress', ''], ['text', ''],
        fenced(table('| Wave | Owner |', '| 1 | a |')),
      );
      fc.assert(fc.property(fc.array(block, { maxLength: 4 }), fc.nat(), fc.boolean(), (blocks, at, ticked) => {
        const cut = at % (blocks.length + 1);
        const plain = outcome(phaseDoc(false, ticked, ...blocks), 'roadmap update-plan-progress 3');
        const beside = outcome(phaseDoc(false, ticked, ...blocks.slice(0, cut), SH, ...blocks.slice(cut)), 'roadmap update-plan-progress 3');
        const rows = (text) => splitLines(text).filter((line) => line.startsWith('|'));
        assert.deepEqual([beside.record, beside.recordAfter, rows(beside.after)], [plain.record, plain.recordAfter, rows(plain.after)]);
      }), { numRuns: 12 });
    });

    test('property: a text without a fence is edited from the Plans header, else from the start of the slice', () => {
      const fc = require('./helpers/fast-check-setup.cjs');
      const { editProgressTableSlice } = require('../gsd-core/bin/lib/roadmap.cjs');
      const { editRoadmapProgress } = require('../gsd-core/bin/lib/roadmap-progress.cjs');
      const line = fc.constantFrom(
        '## Progress', '## Other', 'text', '', '| Phase | Plans Complete | Status | Completed |', '| Phase | Plans |', '| phase | plans complete |',
        '| Phase | Status |', '| Phase | Completed |', '| Version | Status |', '| Requirement | Phase | Status |', '|---|---|', '| 3. P3 | Planned |',
      );
      const isPlansHeader = (l) => {
        const cells = l.split('|').map((c) => c.trim().toLowerCase());
        return /^[ \t]*\|/.test(l) && cells.includes('phase') && (cells.includes('plans complete') || cells.includes('plans'));
      };
      const edit = (scoped) => `<edited>${scoped}</edited>`;
      fc.assert(fc.property(fc.array(line, { maxLength: 10 }), fc.boolean(), (lines, crlf) => {
        const content = lines.join(crlf ? '\r\n' : '\n');
        const expected = editRoadmapProgress(content, (section) => {
          const all = section.split('\n');
          const header = all.findIndex(isPlansHeader);
          const at = header === -1 ? 0 : all.slice(0, header).reduce((n, l) => n + l.length + 1, 0);
          return section.slice(0, at) + edit(section.slice(at));
        });
        assert.equal(editProgressTableSlice(content, edit), expected);
      }));
    });

    test('property: a write through the Progress slice leaves every fenced example byte-identical', () => {
      const fc = require('./helpers/fast-check-setup.cjs');
      const { editProgressTableSlice } = require('../gsd-core/bin/lib/roadmap.cjs');
      const { updateTableCell, insertTableRow } = require('../gsd-core/bin/lib/markdown-table.cjs');
      const table = (header, row) => [header, header.replace(/[^|]+/g, '---'), row];
      const tables = [
        table('| Phase | Plans Complete | Status | Completed |', '| 3. P3 | 0/1 | Planned | - |'),
        table('| Phase | Status |', '| 3. P3 | Planned |'),
        table('| Phase | Completed |', '| 3. P3 | - |'),
        table('| Version | Status |', '| v1.0 | Shipped |'),
      ];
      const block = fc.record({
        fence: fc.constantFrom('```', '~~~'),
        body: fc.subarray([...tables.flat(), 'text', ''], { maxLength: 6 }),
      });
      const piece = fc.oneof(fc.constantFrom(...tables), fc.constantFrom(['text'], [''], ['## Progress']), block);
      fc.assert(fc.property(fc.array(piece, { maxLength: 8 }), fc.boolean(), (pieces, crlf) => {
        const eol = crlf ? '\r\n' : '\n';
        const examples = [];
        const content = pieces.map((p, i) => {
          if (Array.isArray(p)) return p.join(eol);
          const example = [p.fence, `example ${i}`, ...p.body, p.fence].join(eol);
          examples.push(example);
          return example;
        }).join(eol);
        const after = editProgressTableSlice(content, (scoped) => {
          let text = scoped;
          for (const column of ['Plans Complete', 'Status', 'Completed']) {
            const r = updateTableCell(text, (row) => row.Phase === '3. P3', column, () => ' done ');
            if (r.ok) text = r.value;
          }
          const inserted = insertTableRow(text, () => '4');
          return inserted.ok ? inserted.value : text;
        });
        let from = 0;
        for (const example of examples) {
          const at = after.indexOf(example, from);
          assert.ok(at !== -1, example);
          from = at + example.length;
        }
      }));
    });

    // Only the run of a delimiter that is no example is replaced, and never by blank: the rest of its line is no entry.
    for (const stray of ['```- [x] **Phase 3: A**', '```### Phase 9: X']) {
      test(`an unclosed delimiter line is no phase, record or heading: ${stray}`, () => {
        const roadmap = ['# Roadmap', '', '## v1.1 Now', '', stray, ''].join('\n');
        const out = analyze({ roadmap });
        assert.deepEqual(out.phases, []);
        assert.deepEqual(out.roadmap_record ?? {}, {});
        const { blankFencedCode } = require('../gsd-core/bin/lib/markdown-table.cjs');
        assert.ok(tokenizeHeadings(blankFencedCode(roadmap)).every((h) => !h.text.startsWith('Phase')));
      });
    }

    test('a goal inside a fence of a real section, with no fenced phase syntax, is still reported', () => {
      const out = analyze({ roadmap: build(['### Phase 3: P3', '', ...fenced(['**Goal**: fenced']), '']) });
      assert.equal(out.phases[0].goal, 'fenced');
    });

    test('a fenced custom-id checklist example is not a record', () => {
      const out = analyze({
        config: { phase_naming: 'custom' },
        roadmap: build([...bullets, '', ...fenced(['- [x] **Phase AUTH: Example**']), ...tail(['3', '4'])]),
      });
      assertPhases3And4(out, 'AUTH');
    });

    test('bracket convention: a fenced heading and bullet are not counted', () => {
      const out = analyze({
        config: { phase_id_convention: 'bracket', project_code: 'GSD' },
        dirs: ['GSD.01-03-alpha'],
        roadmap: build([
          ...fenced(['### [GSD.01] 09: Example', '- [ ] **[GSD.01] 09: Example**']),
          '- [ ] **[GSD.01] 03: P3**', '- [ ] **[GSD.01] 04: P4**', '', '### 📋 v2.0 Later (Planned)', '',
        ]),
      });
      assert.equal(out.phase_count, 2);
      assert.deepEqual(out.phases.map((p) => p.number), ['03', '04']);
      assert.ok(!(out.missing_phase_details ?? []).includes('09'), 'missing_phase_details');
      assert.ok(!('9' in out.roadmap_record), 'roadmap_record');
    });

    test('a truncated window whose only heading is fenced falls back to the whole document', () => {
      const out = analyze({ roadmap: build([...fenced(['### Phase 9: Example']), '- [ ] Phase 3: A', '- [ ] Phase 4: B', ...tail(['3', '4'])]) });
      assertPhases3And4(out);
    });

    // Phase sections and a Progress table, with `between` under the first section and `after` under the second.
    const sections = (between = [], after = []) => [
      '# Roadmap', '', '## v1.1 Now', '',
      '### Phase 3: Alpha', '**Goal**: g', '', ...between,
      '### Phase 4: Beta', '**Goal**: h', '', ...after,
      '## Progress', '',
      '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|',
      '| 3. Alpha | 0/1 | Planned | - |', '| 4. Beta | 0/1 | Planned | - |', '',
    ];
    const shell = ['```sh', 'ls', '```', ''];
    const oneSection = (fields) => [
      '# Roadmap', '', '## v1.1 Now', '', '- [ ] **Phase 3: Alpha**', '', '### Phase 3: Alpha', '', '```', ...fields, '```', '',
      '## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', '| 3. Alpha | 0/1 | Planned | - |', '',
    ];

    // Shapes a fence reading can take for an example though they are none: every real phase stays listed.
    const KEEPS_EVERY_PHASE = [
      { name: 'a fence opened on a bullet line', lines: sections(['- ```sh', '  npm test', '  ```', ''], shell), numbers: ['3', '4'] },
      { name: 'a fence opened on a numbered line', lines: sections(['1. ```sh', '   npm test', '   ```', ''], shell), numbers: ['3', '4'] },
      { name: 'a fence opened after text on a list line', lines: sections(['- Run: ```sh', '  npm test', '  ```', ''], shell), numbers: ['3', '4'] },
      { name: 'a list-line fence with no later block', lines: sections(['- ```sh', '  npm test', '  ```', '']), numbers: ['3', '4'] },
      { name: 'a delimiter line that ends a comment', lines: sections([], ['<!--', '```', 'old', '``` -->', '']).concat(['<!-- end -->', '', ...shell]), numbers: ['3', '4'] },
      { name: 'bullets and headings below a fence that is never closed', lines: ['```', '', '- [ ] **Phase 3: A**', '- [ ] **Phase 4: B**', '', '### Phase 3: A', '**Goal**: g', '', '### Phase 4: B', '**Goal**: g', ''], numbers: ['3', '4'] },
      { name: 'fields in a code block of the section', lines: oneSection(['**Mode:** mvp', '**Goal**: Fenced goal', '**Depends on**: Nothing']), numbers: ['3'] },
      { name: 'requirements in a code block of the section', lines: oneSection(['**Goal**: g', '**Requirements**: REQ-01']), numbers: ['3'] },
      { name: 'a fenced checklist example below a phase list', lines: ['# Roadmap', '', '## Phases', '', '- [ ] **Phase 1: Real**', '', '```', '- [ ] **Phase 9: Example**', '```', ''], numbers: ['1'] },
    ];
    for (const { name, lines, numbers } of KEEPS_EVERY_PHASE) {
      for (const eol of ['\n', '\r\n']) {
        test(`every phase is listed with ${name} (${eol === '\n' ? 'LF' : 'CRLF'})`, () => {
          assert.deepEqual(analyze({ roadmap: lines.join(eol) }).phases.map((p) => p.number), numbers);
        });
      }
    }

    // By CommonMark the fence of the first line ends with its list item, so the third line opens a block and the
    // heading below it is code. `analyze` reads it that way.
    test('a heading inside the block opened after an unindented list-line fence is not a phase', () => {
      const roadmap = phase3(['**Goal**: g', '', '- ```sh', 'npm test', '```', '### Phase 4: Beta', '```', 'ls', '```']);
      assert.deepEqual(analyze({ roadmap }).phases.map((p) => p.number), ['3']);
    });

    test('every phase is listed under the bracket convention with a list-line fence', () => {
      const out = analyze({
        config: { phase_id_convention: 'bracket', project_code: 'GSD' },
        dirs: ['GSD.01-03-alpha'],
        roadmap: sections(['- ```sh', '  npm test', '  ```', ''], shell).join('\n')
          .replace('### Phase 3: Alpha', '### [GSD.01] 03: Alpha')
          .replace('### Phase 4: Beta', '### [GSD.01] 04: Beta'),
      });
      assert.deepEqual(out.phases.map((p) => p.number), ['03', '04']);
    });

    test('a stray fence line without phase syntax leaves the output byte for byte', () => {
      const lines = sections();
      const output = (roadmap) => {
        writeProject(tmpDir, { roadmap });
        const result = runGsdTools('roadmap analyze', tmpDir);
        assert.ok(result.success, result.error);
        return result.output;
      };
      const control = output(lines.join('\n'));
      const separator = lines.indexOf('|---|---|---|---|');
      for (const fence of ['```', '~~~', '```sh']) {
        // Every position but the one that splits the table header from its delimiter row.
        for (const at of [0, 4, 7, 10, separator - 1, lines.length - 1].filter((i) => i !== separator)) {
          assert.equal(output(lines.toSpliced(at, 0, fence).join('\n')), control, `${fence} at line ${at}`);
        }
      }
    });

    // A ticked bullet, so `roadmap_record` follows the table's Status cell.
    const tickedWithRow = (above, status) => [
      '# Roadmap', '', '## v1.1 Now', '', ...above, '- [x] **Phase 3: P3**', '', '### Phase 3: P3', '**Goal**: g', '',
      '## Progress', '', '| Phase | Plans Complete | Status | Completed |', '|---|---|---|---|', `| 3. P3 | 0/1 | ${status} | - |`, '',
    ].join('\n');

    test('a stray fence does not take roadmap_record from the table', () => {
      assert.deepEqual(analyze({ roadmap: tickedWithRow(['```', ''], 'Planned') }).roadmap_record, { 3: false });
    });

    test('roadmap_record is read below a comment that a delimiter line ends', () => {
      const above = ['<!--', '```', 'old', '``` -->', '', ...fenced(['### Phase 9: Example'])];
      assert.deepEqual(analyze({ roadmap: tickedWithRow(above, 'Complete') }).roadmap_record, { 3: true });
    });

    for (const [label, above] of [['a fence line inside a comment', ['<!--', '```', '-->', '']], ['a fence that is never closed', ['```', '']]]) {
      test(`the phases below ${label} are listed`, () => {
        const roadmap = build([...above, ...bullets, '', '### Phase 3: P3', '**Goal**: g', '', '### Phase 4: P4', '**Goal**: h', '']);
        assert.deepEqual(analyze({ roadmap }).phases.map((p) => p.number), ['3', '4']);
      });
    }
  });
}
