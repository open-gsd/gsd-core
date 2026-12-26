'use strict';

/**
 * #6812: /gsd-audit-milestone step 2 takes each phase's verification status from its owner, `verification.status`,
 * never from the report's own `status:`, and step 5c reads the SUMMARY files of the directory step 2 resolved. The
 * blocks are run here as written, under a real bash: with the real CLI on fixtures (a passed report whose covered file
 * changed reads `stale`; an executed phase with `workflow.verifier: false` and its gates recorded reads `skipped`,
 * #6943; an archived, decimal or workstream phase is read where it lies; an ambiguous number stops the
 * audit; #6978: find-phase is asked for the audited milestone's phases alone, so after --reset-phase-numbers another
 * milestone's archive or active phase never answers for this milestone's phase, and this milestone's own phase is
 * read), and with a stub CLI for the exit-status property (find-phase is asked with --milestone v<VERSION>; a failed,
 * refused or unreadable read stops the block before anything reads its answer; an answer is recorded as given). The
 * `(control)` row is the stale row's baseline:
 * the same fixture without the edit. It does not discriminate the fix by its value; on base it fails only because
 * there is no step-2 block to extract.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { span } = require('./helpers/doc-bash-span.cjs');
const { runHook, OUTCOME, assertSeamExit } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { createTempProject, createTempDir, cleanup, runGsdTools, TOOLS_PATH } = require('./helpers.cjs');
const { VERIFICATION_STATUS } = require('../gsd-core/bin/lib/verification.cjs');

const SKIP = skipUnless('bash', 'node');
const WORKFLOW = 'gsd-core/workflows/audit-milestone.md';
const PHASE_DIR = '.planning/phases/01-setup';
const ARCHIVED_DIR = '.planning/milestones/v1.0-phases/01-setup';
// The current milestone is v1.0, so find-phase --milestone v1.0 searches the active phases too (#6978).
const roadmap = (version, phases = '### Phase 1: Setup\n\n**Goal**: g\n') => `# Roadmap\n\n## ${version} Current\n\n${phases}`;
const ROADMAP = roadmap('v1.0');
const PROBE = 'printf "RECORDED=%s\\nPHASE_DIR=%s\\nNEXT_ACTION=%s\\nNEXT_COMMAND=%s\\n" "$VERIFICATION_STATUS" "$PHASE_DIR" "$NEXT_ACTION" "$NEXT_COMMAND"';
// Step 2's exit statuses: a failed or unreadable read, and the block's own stop on an ambiguous number.
const EXIT = Object.freeze({ FAILED: 1, AMBIGUOUS: 3 });

// Step 2's block and step 5c's, each to the end of its fence (the closing ``` dropped). Step 2's is the first
// planning.inspect block of the workflow and must hold the owner read, so another step's planning.inspect block is not
// run in its place; step 5c's must read the SUMMARY files of step 2's PHASE_DIR.
const fence = (from) => span(WORKFLOW, from, '```').slice(0, -1);
const block = () => {
  const lines = fence('PLANNING_ROOT=$(gsd_run query planning.inspect');
  assert.ok(lines.some((line) => line.startsWith('VERIFICATION=$(gsd_run query verification.status')), `${WORKFLOW}: the first planning.inspect block must read the owner`);
  return lines;
};
const summaryBlock = () => {
  const lines = fence('shopt -s nullglob 2>/dev/null || setopt NULL_GLOB');
  assert.ok(lines.some((line) => line.trim().startsWith('for summary in "${PHASE_DIR:?}"/')), `${WORKFLOW}: step 5c must read step 2's PHASE_DIR`);
  return lines;
};

// Step 2's block for one phase of milestone `version` (null: VERSION unset), then the probe and, with `summaries`, step
// 5c's block.
function runBlock(cwd, home, { gsdRun, phase, version = '1.0', preamble = [], setE = false, summaries = false, extraEnv = {} }) {
  const script = [
    ...(setE ? ['set -e'] : []),
    gsdRun,
    `PHASE=${phase}`,
    version === null ? 'unset VERSION' : `VERSION=${version}`,
    ...preamble,
    ...block(),
    PROBE,
    // Step 5c's answers, emitted as one field.
    ...(summaries ? ['COMPLETED=$(', ...summaryBlock(), ')', 'printf "COMPLETED=%s\\n" "$COMPLETED"'] : []),
    '',
  ].join('\n');
  const env = isolatedEnv({ home, override: { AUDIT_NODE: process.execPath, AUDIT_TOOLS: TOOLS_PATH, ...extraEnv } });
  // No timeoutMs: the child's exit decides and the seam's backstop bounds a hang (#7148).
  return runHook('-c', [script], { interpreter: 'bash', cwd, env });
}

const field = (r, name) => (new RegExp(`^${name}=(.*)$`, 'm').exec(r.stdout) || [])[1];
const dirOf = (r) => {
  const dir = field(r, 'PHASE_DIR');
  return dir ? path.normalize(dir) : undefined;
};

// A verification report with `frontmatter` and one satisfied requirement row.
const report = (...frontmatter) => ['---', ...frontmatter, '---', '# Verification', '', '| REQ-01 | 01-01 | a exists | ✓ SATISFIED | src/a.ts |', ''].join('\n');

describe('audit-milestone step 2 reads the owner (#6812)', { skip: SKIP }, () => {
  const REAL = 'gsd_run() { "$AUDIT_NODE" "$AUDIT_TOOLS" "$@"; }';

  // A project with the given files (path → text; a path ending in / is an empty directory) over a one-phase ROADMAP.
  function project(t, files = {}) {
    const dir = createTempProject('gsd-audit-owner-');
    const home = createTempDir('gsd-audit-owner-home-');
    t.after(() => {
      cleanup(dir);
      cleanup(home);
    });
    for (const [rel, text] of Object.entries({ '.planning/ROADMAP.md': ROADMAP, 'src/a.ts': 'export const a = 1;\n', ...files })) {
      const abs = path.join(dir, ...rel.split('/'));
      if (rel.endsWith('/')) {
        fs.mkdirSync(abs, { recursive: true });
        continue;
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, text);
    }
    return { dir, home };
  }

  // Phase 01's passed report covering src/a.ts; `editAfter` changes the file after the report was written.
  function fingerprinted(t, { editAfter }) {
    const { dir, home } = project(t, { [`${PHASE_DIR}/`]: '' });
    const digest = runGsdTools(['verification', 'fingerprint', PHASE_DIR, 'src/a.ts', '--raw'], dir);
    assert.ok(digest.success, digest.error);
    fs.writeFileSync(path.join(dir, PHASE_DIR, '01-VERIFICATION.md'), report('status: passed', 'covered_files:', '  - src/a.ts', `covered_digest: ${digest.output.trim()}`));
    if (editAfter) fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 2;\n');
    return { dir, home };
  }

  // #6943: an executed phase with workflow.verifier false and no report, after the verify step recorded its gates.
  function skippedPhase(t) {
    const { dir, home } = project(t, {
      '.planning/config.json': JSON.stringify({ workflow: { verifier: false } }),
      [`${PHASE_DIR}/01-01-PLAN.md`]: '---\nphase: 01\nplan: 01\n---\n\n# Plan\n',
      [`${PHASE_DIR}/01-01-SUMMARY.md`]: '---\nphase: 01\nplan: 01\n---\n\n# Summary\n',
    });
    const recorded = runGsdTools(['verification', 'record-gates', PHASE_DIR], dir);
    assert.ok(recorded.success, recorded.error);
    return { dir, home };
  }

  const at = (dir, name = '01-VERIFICATION.md') => `${dir}/${name}`;
  const S = VERIFICATION_STATUS;
  for (const [title, make, options, expected, expectedDir] of [
    ['a passed report whose covered file changed records stale', (t) => fingerprinted(t, { editAfter: true }), {}, S.STALE, PHASE_DIR],
    ['the same report before the change records passed (control)', (t) => fingerprinted(t, { editAfter: false }), {}, S.PASSED, PHASE_DIR],
    ['a human_needed report records human_needed', (t) => project(t, { [at(PHASE_DIR)]: report('status: human_needed') }), {}, S.HUMAN_NEEDED, PHASE_DIR],
    ['a gaps_found report records gaps_found', (t) => project(t, { [at(PHASE_DIR)]: report('status: gaps_found') }), {}, S.GAPS_FOUND, PHASE_DIR],
    ['a report with broken frontmatter records unparseable', (t) => project(t, { [at(PHASE_DIR)]: report('status: [unclosed') }), {}, S.UNPARSEABLE, PHASE_DIR],
    ['a phase with no report records missing', (t) => project(t, { [`${PHASE_DIR}/`]: '' }), {}, S.MISSING, PHASE_DIR],
    ['an executed phase with workflow.verifier false and its gates recorded records skipped (#6943)', (t) => skippedPhase(t), {}, S.SKIPPED, PHASE_DIR],
    ['a report without a status records missing', (t) => project(t, { [at(PHASE_DIR)]: report('phase: 01') }), {}, S.MISSING, PHASE_DIR],
    ['a phase with no directory records phase_dir_not_found, not a refusal', (t) => project(t, { [at(PHASE_DIR)]: report('status: passed') }), { phase: '07' }, S.PHASE_DIR_NOT_FOUND, undefined],
    ["an archived phase of the audited milestone is read in its archive directory", (t) => project(t, { [at(ARCHIVED_DIR)]: report('status: passed') }), { version: '1.0' }, S.PASSED, ARCHIVED_DIR],
    // The roadmap parser gives a milestone's version with its v (src/roadmap-parser.cts).
    ["an archived phase of the audited milestone is read in its archive directory, the version written v1.0", (t) => project(t, { [at(ARCHIVED_DIR)]: report('status: passed') }), { version: 'v1.0' }, S.PASSED, ARCHIVED_DIR],
    [
      "an older milestone's archived phase of the same number is not this milestone's (--reset-phase-numbers): phase_dir_not_found",
      (t) => project(t, { [at('.planning/milestones/v1.0-phases/01-old')]: report('status: passed') }),
      { version: '2.0' },
      S.PHASE_DIR_NOT_FOUND,
      undefined,
    ],
    [
      'a decimal phase (2.1) is read in its own directory, not its parent integer phase',
      (t) => project(t, {
        '.planning/ROADMAP.md': roadmap('v1.0', '### Phase 2: Base\n\n**Goal**: g\n\n### Phase 2.1: Fix\n\n**Goal**: g\n'),
        [at('.planning/phases/02-base', '02-VERIFICATION.md')]: report('status: gaps_found'),
        [at('.planning/phases/02.1-fix', '02.1-VERIFICATION.md')]: report('status: passed'),
      }),
      { phase: '2.1' },
      S.PASSED,
      '.planning/phases/02.1-fix',
    ],
    [
      'a workstream phase is read in the workstream (GSD_WS), not the root project',
      (t) => project(t, {
        '.planning/workstreams/alpha/ROADMAP.md': ROADMAP,
        [at('.planning/workstreams/alpha/phases/01-setup')]: report('status: passed'),
        [at('.planning/phases/01-other')]: report('status: gaps_found'),
      }),
      { preamble: ["GSD_WS='--ws alpha'"] },
      S.PASSED,
      '.planning/workstreams/alpha/phases/01-setup',
    ],
    [
      // The root scope's planning.inspect refuses the root's report (checked below), so the block must ask the workstream's.
      "a workstream phase's planning root is the workstream's (GSD_WS): a root report the root scope refuses does not stop it",
      (t) => project(t, {
        '.planning/workstreams/alpha/ROADMAP.md': ROADMAP,
        [at('.planning/workstreams/alpha/phases/01-setup')]: report('status: passed'),
        [at('.planning/phases/01-other')]: report('status: verified'),
      }),
      { preamble: ["GSD_WS='--ws alpha'"], inspect: true },
      S.PASSED,
      '.planning/workstreams/alpha/phases/01-setup',
    ],
    [
      // Its path holds a /milestones/ segment that is not a milestone archive.
      "a phase of a workstream named milestones is read in the workstream, not taken for another milestone's archive",
      (t) => project(t, {
        '.planning/workstreams/milestones/ROADMAP.md': ROADMAP,
        [at('.planning/workstreams/milestones/phases/01-setup')]: report('status: passed'),
      }),
      { preamble: ["GSD_WS='--ws milestones'"] },
      S.PASSED,
      '.planning/workstreams/milestones/phases/01-setup',
    ],
  ]) {
    test(`[real bash + real CLI: the block's exit status and variables] ${title}`, (t) => {
      const { dir, home } = make(t);
      const { inspect, ...rest } = options;
      if (inspect) {
        // The fixture discriminates the scope: the root's planning.inspect refuses, the workstream's answers.
        assert.equal(runGsdTools(['query', 'planning.inspect', '--pick', 'generated_from.planning_root'], dir).success, false);
        assert.ok(runGsdTools(['query', 'planning.inspect', '--ws=alpha', '--pick', 'generated_from.planning_root'], dir).success);
      }
      const r = runBlock(dir, home, { gsdRun: REAL, phase: '01', ...rest });
      assertSeamExit(assert, r, 0, title);
      assert.equal(field(r, 'RECORDED'), expected);
      assert.equal(dirOf(r), expectedDir === undefined ? undefined : path.normalize(expectedDir));
    });
  }

  // The statuses whose next step comes from the owner: the recorded one is the owner's own for the same directory.
  for (const [status, make] of [
    [S.STALE, (t) => fingerprinted(t, { editAfter: true })],
    [S.GAPS_FOUND, (t) => project(t, { [at(PHASE_DIR)]: report('status: gaps_found') })],
  ]) {
    test(`[real bash + real CLI: the block's exit status and variables] a ${status} phase's next step is the owner's`, (t) => {
      const { dir, home } = make(t);
      const r = runBlock(dir, home, { gsdRun: REAL, phase: '01' });
      assertSeamExit(assert, r, 0, `${status} next step`);
      assert.equal(field(r, 'RECORDED'), status);
      for (const [name, key] of [['NEXT_ACTION', 'next_action'], ['NEXT_COMMAND', 'next_command']]) {
        const owner = runGsdTools(['query', 'verification.status', PHASE_DIR, '--pick', key], dir);
        assert.ok(owner.success, owner.error);
        assert.notEqual(owner.output.trim(), '', key);
        assert.equal(field(r, name), owner.output.trim(), key);
      }
    });
  }

  // The number matches several directories in the audited milestone's own scope: its active phases (it is the current
  // milestone) or its archive. find-phase answers them as ambiguous_matches, and the stop is the block's.
  for (const [where, files, version] of [
    ['in its active phases', { '.planning/ROADMAP.md': roadmap('v1.0', '### Phase 3: A\n'), [at('.planning/phases/03-a', '03-VERIFICATION.md')]: report('status: passed'), '.planning/phases/03-b/': '' }, '1.0'],
    ['in its archive', { '.planning/ROADMAP.md': roadmap('v3.0', '### Phase 1: C\n'), [at('.planning/milestones/v2.0-phases/03-a', '03-VERIFICATION.md')]: report('status: passed'), '.planning/milestones/v2.0-phases/03-b/': '' }, '2.0'],
  ]) {
    test(`[real bash + real CLI: the block's exit status] a phase number that matches several directories of the audited milestone ${where} stops the block before a status is recorded`, (t) => {
      const { dir, home } = project(t, files);
      // find-phase itself succeeds and answers no directory, so the stop is the block's.
      const found = runGsdTools(['query', 'find-phase', '3', '--milestone', `v${version}`], dir);
      assert.ok(found.success, found.error);
      const answer = JSON.parse(found.output);
      assert.equal(answer.directory, null);
      assert.equal(answer.ambiguous_matches.length, 2);
      const r = runBlock(dir, home, { gsdRun: REAL, phase: '3', version });
      assert.equal(r.outcome, OUTCOME.EXITED);
      assert.equal(r.exitCode, EXIT.AMBIGUOUS, r.stderr);
      assert.equal(field(r, 'RECORDED'), undefined);
    });
  }

  // #6978, after --reset-phase-numbers: the unscoped lookup answers another milestone's directory, or refuses a number
  // that several archived directories hold (ADR-7241), and the block, asking for the audited milestone alone, reads that
  // milestone's own phase, or records phase_dir_not_found when it has none. Cases 1-3 are the issue's; the version is
  // written with and without its v.
  const OLD = '.planning/milestones/v1.0-phases/01-old';
  const NEW = '.planning/milestones/v2.0-phases/01-new';
  const NEXT = '.planning/phases/01-next';
  for (const [title, files, phase, version, unscoped, expected, expectedDir] of [
    [
      "case 1: an older archive holds the same number; the audited milestone's archived phase is read",
      { '.planning/ROADMAP.md': roadmap('v3.0'), [at(OLD)]: report('status: gaps_found'), [at(NEW)]: report('status: passed') },
      '01', '2.0', { ambiguous: 2 }, S.PASSED, NEW,
    ],
    [
      "case 1: an older archive holds the same number; the audited milestone's archived phase is read, the version written v2.0",
      { '.planning/ROADMAP.md': roadmap('v3.0'), [at(OLD)]: report('status: gaps_found'), [at(NEW)]: report('status: passed') },
      '01', 'v2.0', { ambiguous: 2 }, S.PASSED, NEW,
    ],
    [
      "case 2: an older archive's ambiguous number does not stop a phase the audited milestone has no directory for",
      {
        '.planning/ROADMAP.md': roadmap('v3.0'),
        [at('.planning/milestones/v1.0-phases/03-old', '03-VERIFICATION.md')]: report('status: passed'),
        '.planning/milestones/v1.0-phases/03-dup/': '',
        [at('.planning/milestones/v2.0-phases/01-new')]: report('status: passed'),
      },
      '3', '2.0', { ambiguous: 2 }, S.PHASE_DIR_NOT_FOUND, undefined,
    ],
    [
      "case 3: the next milestone's active phase holds the same number; the audited milestone's archived phase is read",
      { '.planning/ROADMAP.md': roadmap('v2.0'), [at(ARCHIVED_DIR)]: report('status: passed'), [at(NEXT)]: report('status: gaps_found') },
      '01', '1.0', { directory: NEXT }, S.PASSED, ARCHIVED_DIR,
    ],
    [
      "a newer archive holds the number and the audited milestone has none: phase_dir_not_found",
      {
        '.planning/ROADMAP.md': roadmap('v3.0'),
        [at('.planning/milestones/v1.0-phases/04-done')]: report('status: passed'),
        [at('.planning/milestones/v2.0-phases/05-new')]: report('status: passed'),
      },
      '05', '1.0', { directory: '.planning/milestones/v2.0-phases/05-new' }, S.PHASE_DIR_NOT_FOUND, undefined,
    ],
  ]) {
    test(`[real bash + real CLI: the block's exit status and variables] ${title}`, (t) => {
      const { dir, home } = project(t, files);
      // The unscoped lookup never answers the audited milestone's directory, so the scope is what the block's answer rests on.
      const found = runGsdTools(['query', 'find-phase', phase], dir);
      assert.ok(found.success, found.error);
      const answer = JSON.parse(found.output);
      if (unscoped.directory) assert.equal(path.normalize(answer.directory), path.normalize(unscoped.directory));
      else assert.equal(answer.ambiguous_matches.length, unscoped.ambiguous);
      const r = runBlock(dir, home, { gsdRun: REAL, phase, version });
      assertSeamExit(assert, r, 0, title);
      assert.equal(field(r, 'RECORDED'), expected);
      assert.equal(dirOf(r), expectedDir === undefined ? undefined : path.normalize(expectedDir));
    });
  }

  test("[real bash + real CLI: the block's exit status] an unset VERSION stops the block before a status is recorded", (t) => {
    const { dir, home } = project(t, { [at(PHASE_DIR)]: report('status: passed') });
    const r = runBlock(dir, home, { gsdRun: REAL, phase: '01', version: null });
    assert.equal(r.outcome, OUTCOME.EXITED);
    assert.notEqual(r.exitCode, 0);
    assert.equal(field(r, 'RECORDED'), undefined);
  });

  test("[real bash + real CLI: the blocks' output] step 5c reads the SUMMARY of an archived phase step 2 resolved", (t) => {
    const { dir, home } = project(t, {
      [at(ARCHIVED_DIR)]: report('status: passed'),
      [at(ARCHIVED_DIR, '01-01-SUMMARY.md')]: '---\nphase: 01-setup\nplan: 01\nrequirements-completed: [REQ-01]\n---\n# Summary\n',
    });
    const r = runBlock(dir, home, { gsdRun: REAL, phase: '01', summaries: true });
    assertSeamExit(assert, r, 0, 'summaries');
    assert.equal(dirOf(r), path.normalize(ARCHIVED_DIR));
    // The block's answer is the owner's for that SUMMARY file.
    const owner = runGsdTools(['query', 'summary-extract', at(ARCHIVED_DIR, '01-01-SUMMARY.md'), '--fields', 'requirements_completed', '--pick', 'requirements_completed'], dir);
    assert.ok(owner.success, owner.error);
    assert.equal(owner.output.trim(), 'REQ-01');
    assert.equal(field(r, 'COMPLETED'), owner.output.trim());
  });

  // An active phase's such report is refused as early as planning.inspect, which reads the active phases' reports
  // through the same owner; an archived one is refused by the owner read itself.
  for (const archived of [false, true]) {
    test(`[real bash + real CLI: the block's exit status] a report status outside the writer set stops the block before a status is recorded (${archived ? 'archived phase, at the owner read' : 'active phase'})`, (t) => {
      const { dir, home } = project(t, { [at(archived ? ARCHIVED_DIR : PHASE_DIR)]: report('status: verified') });
      if (archived) {
        // The two reads before the owner's answer, so the stop below is the owner read's own.
        assert.ok(runGsdTools(['query', 'planning.inspect', '--pick', 'generated_from.planning_root'], dir).success);
        const found = runGsdTools(['query', 'find-phase', '01', '--milestone', 'v1.0', '--pick', 'directory'], dir);
        assert.ok(found.success, found.error);
        assert.equal(path.normalize(found.output.trim()), path.normalize(ARCHIVED_DIR));
      }
      const r = runBlock(dir, home, { gsdRun: REAL, phase: '01' });
      assert.equal(r.outcome, OUTCOME.EXITED);
      assert.notEqual(r.exitCode, 0);
      assert.equal(field(r, 'RECORDED'), undefined);
    });
  }

  test("[real bash: the block's exit status under a stub CLI] property: find-phase is asked for the audited milestone (--milestone v<VERSION>) and its answer is recorded as given for the directory it named; a failed, refused or unreadable read, or an ambiguous number, stops the block before its answer is used, each with its own exit status, with or without set -e", (t) => {
    const home = createTempDir('gsd-audit-owner-home-');
    t.after(() => cleanup(home));
    // The real CLI answers its planning root with forward slashes, on Windows too.
    const posix = (p) => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
    const root = posix(path.join(home, '.planning'));
    // Each read fails as the real CLI does: nothing on stdout and a non-zero exit. A junk stage answers text that is not
    // JSON, with exit 0. find-phase refuses (96) unless its --milestone value is the audited milestone written v1.0. The
    // owner refuses an empty phase directory (98), as the real one does, and names the directory it was asked about in
    // its next_action, so the property sees which directory the block handed it.
    const STUB = [
      'gsd_run() {',
      '  case "$2" in',
      '    planning.inspect) [ "$STUB_FAIL" = inspect ] && return "$STUB_RC"; printf %s "$STUB_ROOT" ;;',
      '    find-phase) _m=; _p=; for _a in "$@"; do [ "$_p" != --milestone ] || _m=$_a; _p=$_a; done',
      '      [ "$_m" = v1.0 ] || return 96',
      '      [ "$STUB_FAIL" = find ] && return "$STUB_RC"; [ "$STUB_FAIL" = findJunk ] && { printf "not json"; return 0; }; printf %s "$STUB_FOUND" ;;',
      '    verification.status) [ -n "$3" ] || return 98',
      '      [ "$STUB_FAIL" = owner ] && return "$STUB_RC"',
      '      [ "$STUB_FAIL" = ownerJunk ] && { printf "not json"; return 0; }',
      // A Windows directory carries backslashes, which a JSON string must escape.
      '      printf \'{"status":"%s","next_action":"read %s","next_command":"/gsd-next-%s"}\' "$STUB_STATUS" "${3//\\\\/\\\\\\\\}" "$STUB_STATUS" ;;',
      '    *) return 97 ;;',
      '  esac',
      '}',
    ].join('\n');
    // find-phase's answers: [JSON, the PHASE_DIR the block keeps (undefined: none), whether the block stops on it].
    const FOUND = {
      none: ['{"directory":null}', undefined, false],
      active: [`{"directory":"${PHASE_DIR}"}`, PHASE_DIR, false],
      archive: [`{"directory":"${ARCHIVED_DIR}"}`, ARCHIVED_DIR, false],
      ambiguous: ['{"directory":null,"ambiguous_matches":["01-a","01-b"]}', undefined, true],
    };
    fc.assert(fc.property(
      fc.constantFrom(...Object.values(VERIFICATION_STATUS)),
      fc.constantFrom('none', 'inspect', 'find', 'findJunk', 'owner', 'ownerJunk'),
      fc.integer({ min: 1, max: 125 }),
      fc.constantFrom(...Object.keys(FOUND)),
      fc.constantFrom('1.0', 'v1.0'),
      fc.boolean(),
      (status, fail, rc, found, version, setE) => {
        const [json, kept, ambiguous] = FOUND[found];
        const r = runBlock(home, home, {
          gsdRun: STUB,
          phase: '01',
          version,
          setE,
          extraEnv: { STUB_ROOT: root, STUB_FOUND: json, STUB_STATUS: status, STUB_FAIL: fail, STUB_RC: String(rc) },
        });
        assert.equal(r.outcome, OUTCOME.EXITED);
        // A failure at or before find-phase stops the block whatever find-phase would answer; the block's own stop comes
        // before the owner read, so it is the one seen when the owner read would fail.
        const early = ['inspect', 'find', 'findJunk'].includes(fail);
        const stop = early ? EXIT.FAILED : (ambiguous ? EXIT.AMBIGUOUS : (fail === 'none' ? undefined : EXIT.FAILED));
        if (stop === undefined) {
          assert.equal(r.exitCode, 0, r.stderr);
          assert.equal(field(r, 'RECORDED'), status);
          assert.equal(field(r, 'PHASE_DIR') || undefined, kept);
          // A phase with no directory is asked about in the audited milestone's archive, where find-phase found none.
          assert.equal(field(r, 'NEXT_ACTION'), `read ${kept || `${root}/milestones/v1.0-phases/01`}`);
          assert.equal(field(r, 'NEXT_COMMAND'), `/gsd-next-${status}`);
        } else {
          assert.equal(r.exitCode, stop, r.stderr);
          assert.equal(field(r, 'RECORDED'), undefined);
        }
      },
    ), { numRuns: 60 });
  });
});
