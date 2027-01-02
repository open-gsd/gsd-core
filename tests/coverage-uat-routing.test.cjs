// verify-work.md / execute-plan.md / summary*.md are workflow & template text the
// runtime loads and executes. Asserting that they wire the deterministic coverage
// classifier (and preserve the legacy prose fall-through) tests the deployed
// contract. Per CONTRIBUTING.md exception matrix. The behavioral classification
// itself is exercised through the CLI (no source-grep) in the first half of this
// file and in coverage-metadata-parser.test.cjs.

'use strict';

/**
 * Issue #1602 — `verify-work` consumes the SUMMARY `coverage:` block
 * deterministically (auto-pass vs human-UAT), and the authoring/consuming
 * workflows + templates are wired for it.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');
const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const coverage = require('../gsd-core/bin/lib/coverage.cjs');

const ROOT = path.resolve(__dirname, '..');
const PHASE_DIR_REL = path.join('.planning', 'phases', '01-foundation');

function summaryDoc(frontmatterBodyLines) {
  return [
    '---',
    'phase: 01-foundation',
    'plan: 01',
    'status: complete',
    ...frontmatterBodyLines,
    '---',
    '',
    '# Phase 1 Plan 1: Foundation Summary',
    '',
    '## Accomplishments',
    '- Built the thing',
    '',
  ].join('\n');
}

function writeSummary(tmpDir, frontmatterBodyLines) {
  const dir = path.join(tmpDir, PHASE_DIR_REL);
  fs.mkdirSync(dir, { recursive: true });
  const rel = path.join(PHASE_DIR_REL, '01-01-SUMMARY.md');
  fs.writeFileSync(path.join(tmpDir, rel), summaryDoc(frontmatterBodyLines), 'utf-8');
  return rel;
}

function classify(tmpDir, rel) {
  const result = runGsdTools(`uat classify-coverage --summary ${rel}`, tmpDir);
  assert.ok(result.success, `command should succeed: ${result.error || result.output}`);
  return JSON.parse(result.output);
}

describe('verify-work coverage consumption — issue scenarios (behavioral, via CLI)', () => {
  test('(a) all entries auto-covered => all_auto_covered true, nothing presented', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    const rel = writeSummary(tmpDir, [
      'coverage:',
      '  - id: D1',
      '    description: "covered one"',
      '    verification:',
      '      - kind: unit',
      '        ref: "tests/a.test.ts#a"',
      '        status: pass',
      '    human_judgment: false',
      '  - id: D2',
      '    description: "covered two"',
      '    verification:',
      '      - kind: integration',
      '        ref: "tests/b.test.ts#b"',
      '        status: pass',
      '    human_judgment: false',
    ]);
    const out = classify(tmpDir, rel);
    assert.equal(out.all_auto_covered, true);
    assert.equal(out.present.length, 0);
    assert.equal(out.auto_passed.length, 2);
  });

  test('(b) mixed => only the non-auto entries are presented', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    const rel = writeSummary(tmpDir, [
      'coverage:',
      '  - id: D1',
      '    description: "auto covered"',
      '    verification:',
      '      - kind: unit',
      '        ref: "tests/a.test.ts#a"',
      '        status: pass',
      '    human_judgment: false',
      '  - id: D2',
      '    description: "needs judgment"',
      '    verification:',
      '      - kind: automated_ui',
      '        ref: "playwright:x.png"',
      '        status: pass',
      '    human_judgment: true',
      '    rationale: "visual sign-off"',
      '  - id: D3',
      '    description: "uncovered"',
      '    verification: []',
      '    human_judgment: false',
    ]);
    const out = classify(tmpDir, rel);
    assert.equal(out.total, 3);
    assert.equal(out.all_auto_covered, false);
    assert.equal(out.auto_passed.length, 1);
    assert.equal(out.auto_passed[0].id, 'D1');
    const presentedIds = out.present.map((e) => e.id).sort();
    assert.deepEqual(presentedIds, ['D2', 'D3']);
  });

  test('(c) absent coverage block => legacy mode (caller uses prose extraction unchanged)', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    const rel = writeSummary(tmpDir, ['tags: [auth]']);
    const out = classify(tmpDir, rel);
    assert.equal(out.mode, 'legacy');
  });

  test('(d) fail-safe: an entry the executor left unclassified routes to present, never auto', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    const rel = writeSummary(tmpDir, [
      'coverage:',
      '  - id: D1',
      '    description: "left unclassified"',
      '    verification: []',
      '    human_judgment: true',
      '    rationale: "Coverage not determined at authoring time — verifier must classify"',
    ]);
    const out = classify(tmpDir, rel);
    assert.equal(out.auto_passed.length, 0);
    assert.equal(out.present.length, 1);
    assert.equal(out.present[0].reason, 'human_judgment');
  });
});

describe('verify-work.md is wired to the deterministic classifier (deployed contract)', () => {
  const VERIFY_WORK = fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', 'verify-work.md'), 'utf-8');

  test('extract_tests invokes the deterministic classify-coverage verb', () => {
    assert.ok(
      /uat[. ]classify-coverage/.test(VERIFY_WORK),
      'verify-work.md extract_tests must invoke the `uat classify-coverage` verb',
    );
  });

  test('preserves the legacy prose fall-through for un-migrated SUMMARYs', () => {
    assert.ok(
      /legacy/i.test(VERIFY_WORK) && /fall (through|back)/i.test(VERIFY_WORK),
      'verify-work.md must describe the legacy fall-through when the coverage block is absent',
    );
  });

  test('routes human_judgment / non-passing entries to human UAT', () => {
    assert.ok(
      VERIFY_WORK.includes('human_judgment') || VERIFY_WORK.includes('present'),
      'verify-work.md must reference the present/human_judgment routing',
    );
  });
});

describe('execute-plan.md create_summary populates the coverage block (deployed contract)', () => {
  const EXECUTE_PLAN = fs.readFileSync(path.join(ROOT, 'gsd-core', 'workflows', 'execute-plan.md'), 'utf-8');

  test('create_summary documents coverage population with the fail-safe default', () => {
    assert.ok(EXECUTE_PLAN.includes('coverage'), 'create_summary must mention the coverage block');
    assert.ok(
      EXECUTE_PLAN.includes('human_judgment'),
      'create_summary must reference human_judgment for the fail-safe default',
    );
  });
});

describe('SUMMARY templates carry the coverage field (deployed contract)', () => {
  const templates = {
    main: fs.readFileSync(path.join(ROOT, 'gsd-core', 'templates', 'summary.md'), 'utf-8'),
    standard: fs.readFileSync(path.join(ROOT, 'gsd-core', 'templates', 'summary-standard.md'), 'utf-8'),
    complex: fs.readFileSync(path.join(ROOT, 'gsd-core', 'templates', 'summary-complex.md'), 'utf-8'),
    minimal: fs.readFileSync(path.join(ROOT, 'gsd-core', 'templates', 'summary-minimal.md'), 'utf-8'),
  };

  test('the main template documents the coverage schema and field semantics', () => {
    assert.ok(templates.main.includes('coverage:'), 'summary.md must include the coverage block');
    assert.ok(templates.main.includes('human_judgment'), 'summary.md must document human_judgment');
    assert.ok(templates.main.includes('verification'), 'summary.md must document verification');
  });

  for (const [name, body] of Object.entries(templates)) {
    test(`${name} template references coverage`, () => {
      assert.ok(body.includes('coverage'), `${name} template must reference the coverage field`);
    });
  }

  test('variant templates do not ship a live empty coverage list (fail-open footgun guard)', () => {
    for (const name of ['standard', 'complex', 'minimal']) {
      const body = templates[name];
      const live = body.split('\n').some((l) => /^coverage:\s*\[\]\s*$/.test(l));
      assert.ok(
        !live,
        `${name} template must not default to a live \`coverage: []\` — that would auto-skip UAT; keep it commented/illustrative`,
      );
    }
  });
});

// ─── #6658: missing_block — a SUMMARY that lists deliverables but has no coverage block ───

const FM6658 = (lines) => ['---', 'phase: 01-foundation', 'plan: 01', ...lines, '---', ''].join('\n');
const ACC6658 = (bullets) => ['# S', '', '## Accomplishments', ...bullets, ''].join('\n');
const BLOCK6658 = [
  'coverage:',
  '  - id: D1', '    description: "a"', '    verification:', '      - kind: unit', '        ref: "t#a"', '        status: pass', '    human_judgment: false',
  '  - id: D2', '    description: "b"', '    verification: []', '    human_judgment: true', '    rationale: "r"',
];
const TWO_BULLETS = ['- one', '- two'];
const classify6658 = (content) => coverage.classifyContent(content, 'S.md');

describe('#6658 classify-coverage reports missing_block (behavioral)', () => {
  test('row 1: no coverage block + Accomplishments bullets => legacy with missing_block true, all else unchanged', () => {
    const r = classify6658(FM6658([]) + ACC6658(TWO_BULLETS));
    assert.equal(r.mode, 'legacy');
    assert.equal(r.missing_block, true);
    assert.equal(r.total, 0);
    assert.deepEqual(r.auto_passed, []);
    assert.deepEqual(r.present, []);
    assert.deepEqual(r.errors, []);
  });

  test('row 2: no coverage block and no Accomplishments section => missing_block false', () => {
    assert.equal(classify6658(FM6658([]) + '# S\n\nprose only\n').missing_block, false);
  });

  test('row 3: Accomplishments heading with no bullets (prose only) => missing_block false', () => {
    assert.equal(classify6658(FM6658([]) + ACC6658(['Shipped it, no list.'])).missing_block, false);
  });

  test('row 4: `coverage: []` with bullets => coverage mode, missing_block false', () => {
    const r = classify6658(FM6658(['coverage: []']) + ACC6658(TWO_BULLETS));
    assert.equal(r.mode, 'coverage');
    assert.equal(r.missing_block, false);
    assert.equal(r.total, 0);
  });

  test('row 5: a valid block with bullets => buckets unchanged, missing_block false', () => {
    const r = classify6658(FM6658(BLOCK6658) + ACC6658(TWO_BULLETS));
    assert.equal(r.mode, 'coverage');
    assert.equal(r.missing_block, false);
    assert.equal(r.total, 2);
    assert.equal(r.auto_passed.length, 1);
    assert.equal(r.present.length, 1);
  });

  test('row 6: a malformed block keeps malformed_block and missing_block is false', () => {
    const r = classify6658(FM6658(['coverage: nope']) + ACC6658(TWO_BULLETS));
    assert.equal(r.mode, 'legacy');
    assert.deepEqual(r.errors.map((e) => e.code), ['malformed_block']);
    assert.equal(r.missing_block, false);
  });

  test('row 7: the real CLI prints the missing_block key', (t) => {
    const tmpDir = createTempProject();
    t.after(() => cleanup(tmpDir));
    const rel = writeSummary(tmpDir, ['tags: [auth]']);
    const out = classify(tmpDir, rel);
    assert.equal(out.mode, 'legacy');
    assert.equal(out.missing_block, true);
  });

  const BODIES = [
    ['ordered item with `.`', ACC6658(['1. one']), true],
    ['ordered item with `)`', ACC6658(['2) two']), true],
    ['`*` marker', ACC6658(['* one']), true],
    ['`+` marker', ACC6658(['+ one']), true],
    ['item indented three spaces', ACC6658(['   - one']), true],
    ['any heading case and closing hashes', '## ACCOMPLISHMENTS ##\n- one\n', true],
    ['an unfilled template placeholder bullet', ACC6658(['- [Key outcome 1]']), true],
    ['bullets only in a backtick fence', ACC6658(['```', '- x', '```']), false],
    ['bullets only in a tilde fence', ACC6658(['~~~md', '- x', '~~~']), false],
    ['bullets only in a comment', ACC6658(['<!--', '- x', '-->']), false],
    ['bullets only in an unclosed comment', ACC6658(['<!--', '- x']), false],
    ['a bullet after two comments', ACC6658(['<!-- a --> <!--', '- hidden', '-->', '- shown']), true],
    ['a section that is itself commented out', '<!--\n## Accomplishments\n- x\n-->\n', false],
    ['bullets only in another section', '# S\n\n## Accomplishments\nprose\n\n## Other\n- x\n', false],
    ['a level-3 Accomplishments heading', '# S\n\n### Accomplishments\n- x\n', false],
    ['thematic breaks', ACC6658(['- - -', '* * *', '***', '---']), false],
    ['a blockquoted item', ACC6658(['> - x']), false],
    ['a four-space-indented item', ACC6658(['    - x']), false],
    ['empty items', ACC6658(['-', '- ', '1.', '-x']), false],
  ];
  for (const [name, body, expected] of BODIES) {
    test(`row 8: ${name} => missing_block ${expected}, LF and CRLF`, () => {
      const content = FM6658([]) + body;
      assert.equal(classify6658(content).missing_block, expected);
      assert.equal(classify6658(content.replace(/\n/g, '\r\n')).missing_block, expected);
    });
  }

  test('row 9: a BOM-prefixed SUMMARY with no frontmatter => missing_block true', () => {
    assert.equal(classify6658('\uFEFF## Accomplishments\n- one\n').missing_block, true);
  });

  test('row 10 (property): missing_block is true exactly when the block is absent and at least one bullet exists', () => {
    const blockKinds = {
      absent: { lines: [], mode: 'legacy', total: 0 },
      present: { lines: BLOCK6658, mode: 'coverage', total: 2 },
      empty: { lines: ['coverage: []'], mode: 'coverage', total: 0 },
      malformed: { lines: ['coverage: nope'], mode: 'legacy', total: 0 },
    };
    const marker = fc.constantFrom('-', '*', '+', '1.', '2)');
    // Each segment states by construction whether it lists an item, so the oracle never parses.
    const bullet = marker.map((m) => ({ lines: [`${m} deliverable`], listed: true }));
    const hidden = marker.chain((m) => fc.constantFrom(
      ['```', `${m} x`, '```'],
      ['<!--', `${m} x`, '-->'],
      [`> ${m} x`],
      [`    ${m} x`],
      [m],
      ['Some prose.'],
      ['* * *'],
      ['- - -'],
    )).map((lines) => ({ lines, listed: false }));
    fc.assert(
      fc.property(
        fc.constantFrom('absent', 'present', 'empty', 'malformed'),
        fc.array(fc.oneof(bullet, hidden), { maxLength: 6 }),
        fc.boolean(),
        fc.constantFrom('\n', '\r\n'),
        (kind, segments, otherSection, eol) => {
          const body = ACC6658(segments.flatMap((s) => [...s.lines, ''])) + (otherSection ? '## Other\n- after\n' : '');
          const r = classify6658((FM6658(blockKinds[kind].lines) + body).replace(/\n/g, eol));
          assert.equal(r.missing_block, kind === 'absent' && segments.some((s) => s.listed));
          assert.equal(r.mode, blockKinds[kind].mode);
          assert.equal(r.total, blockKinds[kind].total);
        },
      ),
    );
  });
});

describe('#6658 omit rule and authoring contract (deployed contract)', () => {
  const CANONICAL_OMIT =
    'Omit the `coverage:` block only when the SUMMARY lists no shipped deliverables (no `## Accomplishments` bullets); ' +
    'a SUMMARY that lists any deliverable carries the block, with `human_judgment: true` and a rationale for each ' +
    'deliverable whose coverage you cannot determine.';
  const SITES = [
    ['agents', 'gsd-executor.md'],
    ['gsd-core', 'workflows', 'execute-plan.md'],
    ['gsd-core', 'templates', 'summary.md'],
    ['gsd-core', 'templates', 'summary.compact.md'],
    ['gsd-core', 'templates', 'summary-standard.md'],
    ['gsd-core', 'templates', 'summary-minimal.md'],
    ['gsd-core', 'templates', 'summary-complex.md'],
  ];
  // Template sites carry the sentence inside YAML comments; the normalisation strips a leading `# ` per line.
  const normalise = (text) => text.split('\n').map((l) => l.replace(/^# /, '')).join('\n');
  const read = (parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf-8');

  for (const parts of SITES) {
    test(`row 13: ${parts.join('/')} carries the canonical omit sentence and not the old wording`, () => {
      const text = normalise(read(parts));
      assert.ok(text.includes(CANONICAL_OMIT), `${parts.join('/')} must carry the canonical omit sentence verbatim`);
      assert.ok(!/prose-only/i.test(text), `${parts.join('/')} must not use the old "prose-only" omit wording`);
      assert.ok(!/OMITTING the block|OMIT (?:this whole block|for legacy)|Omit the whole block/.test(text), `${parts.join('/')} must not use the old OMIT wording`);
      if (parts[1] === 'templates') {
        assert.ok(!/coverage:[^\n]*\boptional\b/i.test(text), `${parts.join('/')} must not call the coverage block optional`);
      }
    });
  }

  test('row 14: executor lists coverage as required frontmatter; executor and execute-plan self-check it with the classifier', () => {
    const executor = read(['agents', 'gsd-executor.md']);
    const summaryCreation = executor.slice(executor.indexOf('<summary_creation>'), executor.indexOf('</summary_creation>'));
    const selfCheck = executor.slice(executor.indexOf('<self_check>'), executor.indexOf('</self_check>'));
    assert.ok(/\*\*Frontmatter:\*\*[^\n]*`coverage`/.test(summaryCreation), '<summary_creation> Frontmatter list must name `coverage`');
    assert.ok(selfCheck.includes('uat.classify-coverage'), '<self_check> must run uat.classify-coverage');
    assert.ok(/FAIL[^\n]*`missing_block: true`/.test(selfCheck), '<self_check> must FAIL on missing_block: true');
    assert.ok(selfCheck.includes('human_judgment: true'), '<self_check> must name the fail-safe human_judgment fallback');

    assert.ok(/Phase plans only, skip for a quick task[^\n]*coverage block/.test(selfCheck), '<self_check> must scope the coverage check to phase plans');
    const failLine = selfCheck.split('\n').find((l) => l.startsWith('FAIL') && l.includes('missing_block'));
    assert.ok(failLine, '<self_check> must state when the coverage check fails');
    for (const needle of ['non-zero exit', 'non-JSON output', 'malformed_block']) {
      assert.ok(failLine.includes(needle), `executor coverage check must name ${needle}`);
    }

    // execute-plan writes the SUMMARY in the main context for Patterns B and C: create_summary states the check.
    const executePlan = read(['gsd-core', 'workflows', 'execute-plan.md']);
    const step = (name) => {
      const start = executePlan.indexOf(`<step name="${name}">`);
      assert.ok(start >= 0, `execute-plan must have step ${name}`);
      return executePlan.slice(start, executePlan.indexOf('</step>', start));
    };
    const check = step('create_summary').split('\n').find((l) => l.includes('uat.classify-coverage'));
    assert.ok(check, 'execute-plan create_summary must run uat.classify-coverage');
    for (const needle of [
      '{phase_dir}/{summary_file}', 'before the commit', 'non-zero exit', 'non-JSON output',
      'missing_block: true', 'malformed_block', 'failed self-check',
    ]) {
      assert.ok(check.includes(needle), `execute-plan coverage check must name ${needle}`);
    }
    // #7879: both check the file that they write, and both take its name by one rule.
    assert.ok(selfCheck.includes('uat.classify-coverage --summary "{phase_dir}/{summary_file}"'), 'executor must check {summary_file}');
    const named = "`{summary_file}` is the prompt's `<summary_file>`, else `{phase}-{plan}-SUMMARY.md`.";
    for (const [file, text] of [['gsd-executor', executor], ['execute-plan', executePlan]]) {
      assert.ok(text.includes(named), `${file} must say what {summary_file} is`);
    }
    assert.ok(
      executePlan.indexOf('<step name="create_summary">') < executePlan.indexOf('<step name="git_commit_metadata">'),
      'create_summary must run before the SUMMARY commit step',
    );
    const segment = step('segment_execution');
    const reference = segment.indexOf('coverage self-check from step name="create_summary"');
    assert.ok(reference >= 0 && reference < segment.indexOf('Then commit'), 'segment_execution must run the create_summary check before its commit');
  });

  test('row 15: verify-work tells the user about missing_block and still falls through to prose extraction', () => {
    const verifyWork = read(['gsd-core', 'workflows', 'verify-work.md']);
    const legacyLine = verifyWork.split('\n').find((l) => l.startsWith('- **`mode: legacy`**'));
    assert.ok(legacyLine, 'verify-work.md must keep its mode: legacy branch');
    assert.ok(legacyLine.includes('missing_block'), 'the legacy branch must handle missing_block');
    assert.ok(legacyLine.includes('summary_file'), 'the legacy branch must name the SUMMARY file');
    assert.ok(/fall through/.test(legacyLine) && /prose/.test(legacyLine), 'the legacy branch must still fall through to prose extraction');
  });
});
