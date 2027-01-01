// allow-test-rule: source-text-is-the-product
// Workflow .md / agent .md / command .md / reference .md files — their text
// IS what the runtime loads. Testing text content tests the deployed contract.
// Per CONTRIBUTING.md exception matrix.

/**
 * Template Tests
 *
 * Tests for cmdTemplateSelect (heuristic template selection) and
 * cmdTemplateFill (summary, plan, verification template generation).
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

// ─── template select ──────────────────────────────────────────────────────────

describe('template select command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    // Create a phase directory with a plan
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.mkdirSync(phaseDir, { recursive: true });
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('selects minimal template for simple plan', () => {
    const planPath = path.join(tmpDir, '.planning', 'phases', '01-setup', '01-01-PLAN.md');
    fs.writeFileSync(planPath, [
      '# Plan',
      '',
      '### Task 1',
      'Do the thing.',
      '',
      'File: `src/index.ts`',
    ].join('\n'));

    const result = runGsdTools(`template select .planning/phases/01-setup/01-01-PLAN.md`, tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.type, 'minimal');
    assert.ok(out.template.includes('summary-minimal'));
  });

  test('selects standard template for moderate plan', () => {
    const planPath = path.join(tmpDir, '.planning', 'phases', '01-setup', '01-01-PLAN.md');
    fs.writeFileSync(planPath, [
      '# Plan',
      '',
      '### Task 1',
      'Create `src/auth/login.ts`',
      '',
      '### Task 2',
      'Create `src/auth/register.ts`',
      '',
      '### Task 3',
      'Update `src/routes/index.ts`',
      '',
      'Files: `src/auth/login.ts`, `src/auth/register.ts`, `src/routes/index.ts`, `src/middleware/auth.ts`',
    ].join('\n'));

    const result = runGsdTools(`template select .planning/phases/01-setup/01-01-PLAN.md`, tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.type, 'standard');
  });

  test('selects complex template for plan with decisions and many files', () => {
    const planPath = path.join(tmpDir, '.planning', 'phases', '01-setup', '01-01-PLAN.md');
    const lines = ['# Plan', ''];
    for (let i = 1; i <= 6; i++) {
      lines.push(`### Task ${i}`, `Do task ${i}.`, '');
    }
    lines.push('Made a decision about architecture.', 'Another decision here.');
    for (let i = 1; i <= 8; i++) {
      lines.push(`File: \`src/module${i}/index.ts\``);
    }
    fs.writeFileSync(planPath, lines.join('\n'));

    const result = runGsdTools(`template select .planning/phases/01-setup/01-01-PLAN.md`, tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.type, 'complex');
  });

  test('returns standard as fallback for nonexistent file', () => {
    const result = runGsdTools(`template select .planning/phases/01-setup/nonexistent.md`, tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.type, 'standard');
    assert.ok(out.error, 'should include error message');
  });
});

// ─── template fill ────────────────────────────────────────────────────────────

describe('template fill command', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'ROADMAP.md'),
      '## Roadmap\n\n### Phase 1: Setup\n**Goal:** Initial setup\n'
    );
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  test('fills summary template', () => {
    const result = runGsdTools('template fill summary --phase 1', tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.created, true);
    assert.ok(out.path.includes('01-01-SUMMARY.md'));

    const content = fs.readFileSync(path.join(tmpDir, out.path), 'utf-8');
    assert.ok(content.includes('---'), 'should have frontmatter');
    assert.ok(content.includes('Phase 1'), 'should reference phase');
    assert.ok(content.includes('Accomplishments'), 'should have accomplishments section');
  });

  test('fills plan template', () => {
    const result = runGsdTools('template fill plan --phase 1', tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.created, true);
    assert.ok(out.path.includes('01-01-PLAN.md'));

    const content = fs.readFileSync(path.join(tmpDir, out.path), 'utf-8');
    assert.ok(content.includes('---'), 'should have frontmatter');
    assert.ok(content.includes('Objective'), 'should have objective section');
    assert.ok(content.includes('<task type="code">'), 'should have task XML');
  });

  test('fills verification template', () => {
    const result = runGsdTools('template fill verification --phase 1', tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.strictEqual(out.created, true);
    assert.ok(out.path.includes('01-VERIFICATION.md'));

    const content = fs.readFileSync(path.join(tmpDir, out.path), 'utf-8');
    assert.ok(content.includes('Observable Truths'), 'should have truths section');
    assert.ok(content.includes('Required Artifacts'), 'should have artifacts section');
  });

  test('rejects existing file', () => {
    // Create the file first
    const phaseDir = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.writeFileSync(path.join(phaseDir, '01-01-SUMMARY.md'), '# Existing');

    const result = runGsdTools('template fill summary --phase 1', tmpDir);
    assert.ok(result.success); // outputs JSON, doesn't crash
    const out = JSON.parse(result.output);
    assert.ok(out.error, 'should report error for existing file');
    assert.ok(out.error.includes('already exists'));
  });

  test('errors on unknown template type', () => {
    const result = runGsdTools('template fill bogus --phase 1', tmpDir);
    assert.ok(!result.success, 'should fail for unknown type');
    assert.ok(result.error.includes('Unknown template type'));
  });

  test('errors when phase not found', () => {
    const result = runGsdTools('template fill summary --phase 99', tmpDir);
    assert.ok(result.success);
    const out = JSON.parse(result.output);
    assert.ok(out.error, 'should report phase not found');
  });

  test('respects --plan option for plan number', () => {
    const result = runGsdTools('template fill plan --phase 1 --plan 03', tmpDir);
    assert.ok(result.success, `Failed: ${result.error}`);
    const out = JSON.parse(result.output);
    assert.ok(out.path.includes('01-03-PLAN.md'), `Expected plan 03 in path, got ${out.path}`);
  });
});

// ─── template fill --plan (#7951) ─────────────────────────────────────────────

describe('template fill --plan value', () => {
  let tmpDir;
  let phaseDir;

  beforeEach(() => {
    tmpDir = createTempProject();
    phaseDir = path.join(tmpDir, '.planning', 'phases', '01-setup');
    fs.mkdirSync(phaseDir, { recursive: true });
  });

  afterEach(() => {
    cleanup(tmpDir);
  });

  function fill(type, plan, phase = '1') {
    const planArgs = plan === undefined ? [] : ['--plan', plan];
    return runGsdTools(['--json-errors', 'template', 'fill', type, '--phase', phase, ...planArgs], tmpDir);
  }

  function assertRefused(type, plan, phase) {
    const before = fs.readdirSync(phaseDir);
    const result = fill(type, plan, phase);
    const label = `${type} --plan ${JSON.stringify(plan)}`;
    assert.equal(result.exitCode, 1, `${label}: ${result.output}`);
    assert.equal(JSON.parse(result.error).reason, 'usage', label);
    assert.deepEqual(fs.readdirSync(phaseDir), before, label);
  }

  test('refuses a value with a separator', () => {
    assertRefused('plan', 'a/b');
  });

  test('refuses each value that is not a plan number, for each type', () => {
    const values = ['..', '../x', 'a\\b', path.join(tmpDir, 'x'), ' 1', '1 ', 'abc', '1\n', '01_x', '-1', '03-02', '03-02A', '3-02', '02-20', '02.1-01'];
    for (const type of ['summary', 'plan', 'verification']) {
      for (const value of values) assertRefused(type, value);
    }
  });

  test('keeps each supported form', () => {
    const forms = [
      [undefined, '01'], ['', '01'], ['1', '01'], ['01', '01'], ['03', '03'], ['0', '00'],
      ['100', '100'], ['12A', '12A'], ['01.1', '01.1'], ['02-hardening', '02-hardening'],
      ['02-2fa', '02-2fa'], ['02-api-2024', '02-api-2024'], ['02-2024-report', '02-2024-report'], ['02-123', '02-123'],
      ['02-3d-viewer', '02-3d-viewer'], ['02-10x-speedup', '02-10x-speedup'], ['02-2-factor-auth', '02-2-factor-auth'],
      ['02-20-items', '02-20-items'],
      // Only the first group of digits is padded to two digits.
      ['3-hardening', '03-hardening'], ['1.1', '01.1'], ['3A', '03A'],
    ];
    for (const [value, planNum] of forms) {
      const expected = `.planning/phases/01-setup/01-${planNum}-PLAN.md`;
      const result = fill('plan', value);
      assert.equal(result.exitCode, 0, `--plan ${JSON.stringify(value)}: ${result.error}`);
      assert.equal(JSON.parse(result.output).path, expected);
      fs.unlinkSync(path.join(tmpDir, expected));
    }
  });

  test('the plan and the summary of one value have matching names', () => {
    for (const [type, suffix] of [['plan', 'PLAN'], ['summary', 'SUMMARY']]) {
      const result = fill(type, '3-hardening');
      assert.equal(result.exitCode, 0, result.error);
      assert.equal(JSON.parse(result.output).path, `.planning/phases/01-setup/01-03-hardening-${suffix}.md`);
    }
  });

  test('the plan check comes first', () => {
    assertRefused('plan', 'a/b', '99');
  });

  function symlinkOrSkip(t, target, linkPath) {
    try {
      fs.symlinkSync(target, linkPath, 'file');
      return true;
    } catch (error) {
      if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
        t.skip('symlink creation is not available on this platform');
        return false;
      }
      throw error;
    }
  }

  test('a link to an existing file reads as an existing file', (t) => {
    const target = path.join(tmpDir, 'outside.md');
    fs.writeFileSync(target, '# Outside');
    if (!symlinkOrSkip(t, target, path.join(phaseDir, '01-01-PLAN.md'))) return;
    const result = fill('plan');
    assert.equal(result.exitCode, 0, result.error);
    assert.equal(JSON.parse(result.output).error, 'File already exists');
    assert.equal(fs.readFileSync(target, 'utf-8'), '# Outside');
  });

  test('gsd_run does not write through a link to a missing file', (t) => {
    const target = path.join(tmpDir, 'missing.md');
    const planPath = path.join(phaseDir, '01-01-PLAN.md');
    if (!symlinkOrSkip(t, target, planPath)) return;
    const result = fill('plan');
    assert.equal(result.exitCode, 1, result.output);
    assert.match(JSON.parse(result.error).message, /gsd_exec template fill plan --phase 1/);
    assert.equal(fs.lstatSync(planPath).isSymbolicLink(), true);
    assert.equal(fs.existsSync(target), false);
  });
});
