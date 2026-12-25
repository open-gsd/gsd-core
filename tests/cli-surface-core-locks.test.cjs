'use strict';

/**
 * Behavior locks for the ten core command families that move onto the flag-declaration seam in
 * #6088 (ADR-4909 D1, P1b of #6051): init, state, phase, phases, roadmap, verify, validate,
 * verification, milestone, audit. Each case pins the observable result of an argv form on the code
 * as it stood BEFORE the migration: exit code, typed reason (--json-errors), message text, stdout
 * fields and, for a verb that writes, the resulting files. The migration must leave every one of
 * them unchanged.
 *
 * #6088 changed three expectations from the original lock: a flag-shaped value after --phase or
 * --id is now reported as that unknown flag with reason `usage`, and `audit-open acknowledge`
 * with only one flag is a `usage` error naming the missing one.
 *
 * A reason that becomes `usage` by design is not pinned: those cases pin the exit code and the
 * message text only. Rejections of undeclared flags and stray words are covered by
 * tests/cli-surface-parity.test.cjs and the failing tests beside these locks.
 *
 * HOME / GSD_HOME point at a throwaway directory for the whole suite.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runGit } = require('./helpers/process-seam.cjs');
const { runTools } = require('./helpers/gsd-tools-cli.cjs');
const { cleanup } = require('./helpers.cjs');

// ─── fixture ───────────────────────────────────────────────────────────────

const PHASES = ['alpha', 'beta', 'gamma', 'delta'];
const GAMMA = '.planning/phases/03-gamma';
const PLAN = `${GAMMA}/03-01-PLAN.md`;
const title = (name) => name[0].toUpperCase() + name.slice(1);

function planDoc(n, source = `src/a${n}.js`) {
  return [
    '---', `phase: 0${n}`, 'plan: 01', 'type: execute', 'wave: 1', 'depends_on: []',
    `files_modified: [${source}]`, 'autonomous: true', 'must_haves:', '  truths: [works]', '  artifacts:',
    `    - path: ${source}`, '      provides: a', '  key_links: []', '---', '',
    `<objective>Do ${n}</objective>`, '', '<tasks>', '<task type="auto">', '  <name>Task 1</name>',
    `  <files>${source}</files>`, '  <action>write it</action>', '  <verify>true</verify>',
    '  <done>done</done>', '</task>', '</tasks>', '',
  ].join('\n');
}

/** Phases 1-4: 1 and 3 executed and verified, 2 planned only, 4 empty. */
function baseFiles() {
  const files = {
    '.planning/config.json': '{}\n',
    '.planning/PROJECT.md': '# Project\n',
    '.planning/ROADMAP.md': [
      '# Roadmap', '', '## Roadmap v1.0: Core', '',
      ...PHASES.map((n, i) => `- [ ] **Phase ${i + 1}: ${title(n)}**`), '',
      ...PHASES.flatMap((n, i) => [`### Phase ${i + 1}: ${title(n)}`, '', `**Goal:** ship ${n}`, `**Plans:** ${i < 3 ? 1 : 0} plans`, '']),
    ].join('\n'),
    '.planning/STATE.md': [
      '---', 'gsd_state_version: 1.0', 'milestone: v1.0', 'milestone_name: Core', 'status: executing', '---',
      '# Project State', '', '## Current Position', '', 'Phase: 3 of 4 (Gamma)', 'Plan: 1 of 1',
      'Status: Executing Phase 3', 'Last activity: 2026-01-01 - started', 'Progress: [#####-----] 50%', '',
      '## Decisions', '', 'None yet.', '', '## Blockers', '', 'None.', '', '## Session', '', 'Last session: none', '',
    ].join('\n'),
  };
  PHASES.forEach((name, i) => {
    const n = i + 1;
    const dir = `.planning/phases/0${n}-${name}`;
    if (n === 4) {
      files[`${dir}/.gitkeep`] = '';
      return;
    }
    files[`${dir}/0${n}-01-PLAN.md`] = planDoc(n);
    files[`src/a${n}.js`] = `// ${n}\n`;
    if (n === 2) return;
    files[`${dir}/0${n}-01-SUMMARY.md`] = `---\nphase: 0${n}\nplan: 01\nprovides: [a]\nrequires: []\n---\n# Summary ${n}\n\nOne-liner: did ${n}\n`;
    files[`${dir}/0${n}-VERIFICATION.md`] = `---\nphase: 0${n}\nstatus: passed\n---\n# Verification\n`;
  });
  return files;
}

function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}

function git(root, ...args) {
  const r = runGit(args, { cwd: root });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.summary}`);
  return r.stdout.trim();
}

function commitAll(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', message);
}

const env = { saved: {}, scratch: null, template: null };

function setUpSuite() {
  env.scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6088-locks-')));
  const home = path.join(env.scratch, 'home');
  env.template = path.join(env.scratch, 'template');
  fs.mkdirSync(home);
  for (const key of ['HOME', 'USERPROFILE', 'GSD_HOME']) {
    env.saved[key] = process.env[key];
    process.env[key] = home;
  }
  writeFiles(env.template, baseFiles());
  git(env.template, 'init', '-q');
  git(env.template, 'config', 'user.email', 'locks@example.invalid');
  git(env.template, 'config', 'user.name', 'locks');
  commitAll(env.template, 'base');
}

function tearDownSuite() {
  for (const [key, value] of Object.entries(env.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanup(env.scratch);
}

let projects = 0;
function makeProject(files) {
  projects += 1;
  const root = path.join(env.scratch, `p${projects}`);
  fs.cpSync(env.template, root, { recursive: true });
  if (files) {
    writeFiles(root, files);
    commitAll(root, 'case files');
  }
  return root;
}

function lastJsonLine(text) {
  const rows = text.split('\n').filter((l) => l.trim().startsWith('{'));
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(rows[i]);
    } catch {
      // keep scanning
    }
  }
  return null;
}

function run(root, argv) {
  const r = runTools(['--json-errors', ...argv], root);
  const body = lastJsonLine(r.stderr);
  return { ...r, body: body && body.ok === false ? body : null };
}

// ─── observers for writing verbs ───────────────────────────────────────────

const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const list = (root, dir) => (fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir)).sort() : []);

const OBSERVE = {
  /** `.planning/phases` directory names. */
  dirs: (root) => list(root, '.planning/phases'),
  /** Archived phase trees, one `<label>-phases/<dir>` per entry. */
  archived: (root) => list(root, '.planning/milestones').flatMap((m) => list(root, `.planning/milestones/${m}`).map((d) => `${m}/${d}`)),
  /** `### Phase` headings of the roadmap. */
  headings: (root) => read(root, '.planning/ROADMAP.md').split('\n').filter((l) => l.startsWith('### ')).map((l) => l.slice(4)),
  /** Checked-off roadmap entries. */
  checked: (root) => read(root, '.planning/ROADMAP.md').split('\n').flatMap((l) => (/^- \[x\] .*?(Phase \d+)/.exec(l) ?? []).slice(1)),
  /** STATE.md position lines. */
  position: (root) => read(root, '.planning/STATE.md').split('\n').filter((l) => /^(current_phase:|Phase:|Plan:|Status:)/.test(l)),
  /** True when nothing in the project changed. */
  clean: (root) => git(root, 'status', '--porcelain', '-uall') === '',
};

function pick(source, keys) {
  return Object.fromEntries(keys.map((k) => [k, source[k]]));
}

/**
 * `c.expect`: exit, and any of reason, message (substring of the error), text (exact stdout),
 * json (subset of the stdout object), after (OBSERVE name -> value), file (path -> substrings).
 */
function check(c) {
  const root = makeProject(c.files);
  try {
    for (const step of c.pre ?? []) {
      const s = run(root, step);
      assert.equal(s.exitCode, 0, `${c.id}: setup ${step.join(' ')}: ${s.stderr}`);
    }
    const head = git(root, 'rev-parse', 'HEAD');
    const argv = c.argv.map((a) => a.split('$HEAD').join(head).split('$ROOT').join(root));
    const r = run(root, argv);
    const { exit, reason, message, text, json, after: state, file } = c.expect;
    const context = `${c.id}: stdout=${r.stdout.slice(0, 300)} stderr=${r.stderr.slice(0, 300)}`;
    assert.equal(r.exitCode, exit, context);
    if (reason !== undefined) assert.equal(r.body?.reason, reason, context);
    if (message !== undefined) assert.ok(String(r.body?.message).includes(message), `${context}: expected message "${message}"`);
    if (text !== undefined) assert.equal(r.stdout, text, context);
    if (json !== undefined) assert.deepEqual(pick(JSON.parse(r.stdout), Object.keys(json)), json, context);
    for (const [name, value] of Object.entries(state ?? {})) assert.deepEqual(OBSERVE[name](root), value, `${context}: ${name}`);
    for (const [name, parts] of Object.entries(file ?? {})) {
      const content = read(root, name);
      for (const part of parts) assert.ok(content.includes(part), `${context}: ${name} lacks ${JSON.stringify(part)}:\n${content}`);
    }
  } finally {
    cleanup(root);
  }
}

function suite(name, cases) {
  describe(name, () => {
    before(setUpSuite);
    after(tearDownSuite);
    for (const c of cases) test(c.id, () => check(c));
  });
}

const ok = (more = {}) => ({ exit: 0, ...more });
const fail = (message, more = {}) => ({ exit: 1, message, ...more });
const lock = (id, argv, expect, more = {}) => ({ id, argv, expect, ...more });

// ─── rows 8, 9: init phase verbs ───────────────────────────────────────────

const PHASE_VERBS = {
  'execute-phase': { phase_found: true, phase_number: '03', plan_count: 1 },
  'plan-phase': { phase_found: true, phase_number: '03', plan_count: 1 },
  'verify-work': { phase_found: true, phase_number: '03' },
  'phase-op': { phase_found: true, phase_number: '03', plan_count: 1 },
  'code-review': { phase_found: true, phase_number: '03' },
  'review': { phase_number: '03' },
  'discuss-phase-assumptions': { phase_found: true, phase_number: '03', plan_count: 1 },
  'todos': { area_filter: '3' },
};
const PHASE_REQUIRED = '--phase requires a value: use --phase <N> (or the positional form <N>)';

describe('init phase verbs: the three ways to name the phase', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const [verb, expected] of Object.entries(PHASE_VERBS)) {
    test(`init ${verb}: N, --phase N and --phase=N give the same result`, () => {
      const root = makeProject();
      try {
        const results = [['3'], ['--phase', '3'], ['--phase=3']].map((form) => {
          const r = run(root, ['init', verb, ...form]);
          assert.equal(r.exitCode, 0, r.stderr);
          const json = JSON.parse(r.stdout);
          delete json.timestamp; // init todos stamps each call
          return json;
        });
        assert.deepEqual(pick(results[0], Object.keys(expected)), expected);
        assert.deepEqual(results[1], results[0]);
        assert.deepEqual(results[2], results[0]);
      } finally {
        cleanup(root);
      }
    });
  }
});

suite('init phase verbs: a valueless --phase keeps its text', Object.keys(PHASE_VERBS).flatMap((verb) => [
  lock(`init ${verb} --phase`, ['init', verb, '--phase'], fail(PHASE_REQUIRED, { text: '' })),
  lock(`init ${verb} --phase=`, ['init', verb, '--phase='], fail(PHASE_REQUIRED, { text: '' })),
]));

suite('init execute-phase: --wave after the phase word', [['3', '--wave'], ['3', '--wave', '2']].map((form) =>
  lock(`init execute-phase ${form.join(' ')}`, ['init', 'execute-phase', ...form], ok({ json: { phase_number: '03', plan_count: 1 } }))));

// ─── rows 9, 10: phase complete / list-plans ───────────────────────────────

const PHASE_FORMS = [
  ['3'],
  ['--phase', '3'],
  ['--phase=3'],
  ['--phase', '1', '--phase', '3'],
  ['--phase=1', '--phase=3'],
  ['3', '3'],
  ['3', '--phase', '3'],
];
const COMPLETED = ok({
  json: { completed_phase: '3', phase_name: 'gamma', plans_executed: '1/1', roadmap_updated: true, state_updated: true },
  after: { checked: ['Phase 3'] },
});
const LISTED = ok({ json: { phase: '3', plan_count: 1, has_plans: true, plans: [PLAN] } });
const NEEDS_PHASE = 'phase number required (positional or --phase N)';

suite('phase complete and list-plans: phase forms', [
  ...PHASE_FORMS.flatMap((form) => [
    lock(`phase complete ${form.join(' ')}`, ['phase', 'complete', ...form], COMPLETED),
    lock(`phase list-plans ${form.join(' ')}`, ['phase', 'list-plans', ...form], LISTED),
  ]),
  ...['complete', 'list-plans'].flatMap((verb) => [
    lock(`phase ${verb} with no phase`, ['phase', verb], fail(NEEDS_PHASE, { after: { clean: true } })),
    lock(`phase ${verb} --phase`, ['phase', verb, '--phase'], fail('--phase requires a value', { after: { clean: true } })),
    lock(`phase ${verb} --phase --zz`, ['phase', verb, '--phase', '--zz'], fail(`phase ${verb} does not support --zz`, { reason: 'usage', after: { clean: true } })),
    lock(`phase ${verb} --phase=`, ['phase', verb, '--phase='], fail(NEEDS_PHASE, { after: { clean: true } })),
    lock(`phase ${verb} --zz`, ['phase', verb, '--zz'], fail(`phase ${verb} does not support --zz`, { after: { clean: true } })),
  ]),
]);

// ─── rows 11, 12: phase add / add-batch ────────────────────────────────────

const BASE_DIRS = ['01-alpha', '02-beta', '03-gamma', '04-delta'];
const BASE_HEADINGS = ['Phase 1: Alpha', 'Phase 2: Beta', 'Phase 3: Gamma', 'Phase 4: Delta'];
const UNTOUCHED = { clean: true };
const added = (...entries) => ({
  dirs: [...BASE_DIRS, ...entries.map(([dir]) => dir)],
  headings: [...BASE_HEADINGS, ...entries.map(([, heading]) => heading)],
});
const CUSTOM_IDS = { '.planning/config.json': '{"phase_naming":"custom"}\n' };

suite('phase add and add-batch', [
  lock('phase add joins words with one space', ['phase', 'add', 'new', 'big', 'thing'],
    ok({ json: { phase_number: 5, name: 'new big thing' }, after: added(['05-new-big-thing', 'Phase 5: new big thing']) })),
  lock('phase add --id on a sequential project', ['phase', 'add', 'new', '--id', 'CK-01', 'thing'],
    fail('phase_naming is not custom', { reason: 'phase_naming_not_custom', after: UNTOUCHED })),
  ...[
    ['first', ['--id', 'CK-01', 'new', 'thing'], 'CK-01'],
    ['middle', ['new', '--id', 'CK-01', 'thing'], 'CK-01'],
    ['last', ['new', 'thing', '--id', 'CK-01'], 'CK-01'],
    ['repeated, last wins', ['--id', 'AA-01', 'new', 'thing', '--id', 'BB-02'], 'BB-02'],
  ].map(([where, argv, id]) => lock(`phase add --id ${where}`, ['phase', 'add', ...argv],
    ok({ json: { phase_number: id, name: 'new thing' }, after: added([`${id}-new-thing`, `Phase ${id}: new thing`]) }), { files: CUSTOM_IDS })),
  lock('phase add --id without a value', ['phase', 'add', 'x', '--id'], fail('--id requires a value', { after: UNTOUCHED })),
  lock('phase add --id followed by a flag', ['phase', 'add', 'x', '--id', '--zz'], fail('phase add does not support --zz', { reason: 'usage', after: UNTOUCHED })),
  lock('phase add --zz', ['phase', 'add', '--zz'], fail('phase add does not support --zz', { after: UNTOUCHED })),
  lock('phase add with nothing', ['phase', 'add'], fail('description required for phase add', { after: UNTOUCHED })),

  lock('phase add-batch --descriptions JSON', ['phase', 'add-batch', '--descriptions', '["one two","three"]'],
    ok({ after: added(['05-one-two', 'Phase 5: one two'], ['06-three', 'Phase 6: three']) })),
  lock('phase add-batch words', ['phase', 'add-batch', 'one', 'two'],
    ok({ after: added(['05-one', 'Phase 5: one'], ['06-two', 'Phase 6: two']) })),
  ...[
    ['bad JSON', ['--descriptions', '{bad']],
    ['a non-array', ['--descriptions', '{"a":1}']],
    ['no value', ['--descriptions']],
  ].map(([what, argv]) => lock(`phase add-batch --descriptions with ${what}`, ['phase', 'add-batch', ...argv],
    fail('--descriptions must be a JSON array', { after: UNTOUCHED }))),
  lock('phase add-batch with nothing', ['phase', 'add-batch'], fail('descriptions array required', { after: UNTOUCHED })),
]);

// ─── rows 13, 14: phase insert / remove ────────────────────────────────────

const inserted = (number, name, slug) => ok({
  json: { phase_number: number, name },
  file: { '.planning/ROADMAP.md': [`### Phase ${number}: ${name} (INSERTED)`], [`.planning/phases/${number}-${slug}/.gitkeep`]: [] },
});
const SEEDED = { pre: [['phase', 'insert', '3', 'seed']] };
const REMOVED_FOUR = ok({
  json: { removed: '4', directory_deleted: '04-delta' },
  after: { dirs: BASE_DIRS.slice(0, 3), headings: BASE_HEADINGS.slice(0, 3) },
});
const REMOVED_THREE = ok({
  json: { removed: '3', directory_deleted: '03-gamma' },
  after: { dirs: ['01-alpha', '02-beta', '03-delta'], headings: ['Phase 1: Alpha', 'Phase 2: Beta', 'Phase 3: Delta'] },
});
const ONE_PHASE = 'phase remove accepts exactly one phase number';

suite('phase insert and remove', [
  lock('phase insert words', ['phase', 'insert', '3', 'some', 'words'], inserted('03.1', 'some words', 'some-words')),
  ...[
    ['last', ['3', 'some', 'words', '--sibling']],
    ['after the phase', ['3', '--sibling', 'some', 'words']],
    ['before the phase', ['--sibling', '3', 'some', 'words']],
  ].map(([where, argv]) => lock(`phase insert --sibling ${where}`, ['phase', 'insert', ...argv], inserted('03.1', 'some words', 'some-words'))),
  lock('phase insert after a decimal nests', ['phase', 'insert', '3.1', 'child', 'words'], inserted('03.1.1', 'child words', 'child-words'), SEEDED),
  lock('phase insert --sibling after a decimal joins its level', ['phase', 'insert', '3.1', 'sib', '--sibling'], inserted('03.2', 'sib', 'sib'), SEEDED),
  lock('phase insert --sibling first, after a decimal', ['phase', 'insert', '--sibling', '3.1', 'sib'], inserted('03.2', 'sib', 'sib'), SEEDED),
  lock('phase insert keeps --json inside one quoted token', ['phase', 'insert', '3', 'text with --json inside'],
    inserted('03.1', 'text with --json inside', 'text-with-json-inside')),
  lock('phase insert --dry-run', ['phase', 'insert', '3', 'text', '--dry-run'],
    fail('phase insert does not support --dry-run', { after: UNTOUCHED })),

  lock('phase remove N', ['phase', 'remove', '4'], REMOVED_FOUR),
  lock('phase remove --force N', ['phase', 'remove', '--force', '4'], REMOVED_FOUR),
  lock('phase remove N --force', ['phase', 'remove', '4', '--force'], REMOVED_FOUR),
  lock('phase remove of an executed phase', ['phase', 'remove', '3'], fail('Use --force to remove anyway', { after: UNTOUCHED })),
  lock('phase remove executed N --force', ['phase', 'remove', '3', '--force'], REMOVED_THREE),
  lock('phase remove --force executed N', ['phase', 'remove', '--force', '3'], REMOVED_THREE),
  lock('phase remove with no phase', ['phase', 'remove'], fail(ONE_PHASE, { after: UNTOUCHED })),
  lock('phase remove with two words', ['phase', 'remove', '4', '5'], fail(ONE_PHASE, { after: UNTOUCHED })),
  lock('phase remove --zz', ['phase', 'remove', '4', '--zz'], fail('phase remove does not support --zz', { after: UNTOUCHED })),
]);

// ─── row 15: uat-passed, mvp-mode, tdd-applicable, next-decimal ────────────

const uat = (requireVerification, uatOnly) => ({
  exit: 1,
  json: { phase: '3', passed: false, no_uat_artifacts: true, policy: { require_verification: requireVerification, uat_only: uatOnly } },
});
const mvp = (active, source) => ok({ json: { active, source, cli_flag_present: source === 'cli_flag' } });
const tdd = (applicable, source) => ok({ json: { applicable, source, plan_type: 'execute', cli_flag_present: source === 'cli_flag' } });

suite('phase uat-passed, mvp-mode, tdd-applicable, next-decimal', [
  lock('uat-passed N', ['phase', 'uat-passed', '3'], uat(false, false)),
  lock('uat-passed N --require-verification', ['phase', 'uat-passed', '3', '--require-verification'], uat(true, false)),
  lock('uat-passed --require-verification N', ['phase', 'uat-passed', '--require-verification', '3'], uat(true, false)),
  lock('uat-passed N --uat-only', ['phase', 'uat-passed', '3', '--uat-only'], uat(false, true)),
  lock('uat-passed both flags', ['phase', 'uat-passed', '3', '--uat-only', '--require-verification'],
    fail('--uat-only and --require-verification are mutually exclusive')),
  lock('uat-passed with no phase', ['phase', 'uat-passed'], fail('phase number required for phase uat-passed')),
  lock('uat-passed --zz', ['phase', 'uat-passed', '3', '--zz'], fail('phase uat-passed does not support --zz')),

  lock('mvp-mode N', ['phase', 'mvp-mode', '3'], mvp(false, 'none')),
  lock('mvp-mode N --cli-flag', ['phase', 'mvp-mode', '3', '--cli-flag'], mvp(true, 'cli_flag')),
  lock('mvp-mode --cli-flag N', ['phase', 'mvp-mode', '--cli-flag', '3'], mvp(true, 'cli_flag')),
  lock('mvp-mode with no phase', ['phase', 'mvp-mode'], fail('Usage: phase.mvp-mode <phase-number> [--cli-flag]', { reason: 'usage' })),

  lock('tdd-applicable F', ['phase', 'tdd-applicable', PLAN], tdd(false, 'none')),
  lock('tdd-applicable F --cli-flag', ['phase', 'tdd-applicable', PLAN, '--cli-flag'], tdd(true, 'cli_flag')),
  lock('tdd-applicable with a missing plan', ['phase', 'tdd-applicable', 'nope.md'], fail('Plan file not found: nope.md', { reason: 'phase_not_found' })),
  lock('tdd-applicable with no argument', ['phase', 'tdd-applicable'], fail('Usage: phase.tdd-applicable <plan-file> [--cli-flag]', { reason: 'usage' })),

  lock('next-decimal N', ['phase', 'next-decimal', '3'], ok({ json: { found: true, base_phase: '03', next: '03.1', existing: [] } })),
  lock('phase scaffold is refused', ['phase', 'scaffold'], fail('routed through the top-level scaffold command', { reason: 'sdk_unknown_command' })),
  lock('phases archive is refused', ['phases', 'archive'], fail('Unknown phases subcommand. Available: list, clear', { reason: 'sdk_unknown_command' })),
]);

// ─── row 16: state ─────────────────────────────────────────────────────────

const BAD_PLANS = 'Invalid --plans value. Expected a non-negative integer.';
const completePhase = ok({
  json: { phase: '3' },
  after: { position: ['current_phase: 3', 'Phase: 3 — COMPLETE', 'Plan: 1 of 1', 'Status: Phase 3 complete'] },
});

suite('state', [
  lock('patch --Field v pairs', ['state', 'patch', '--Status', 'Paused', '--Plan', '9 of 9'],
    ok({ file: { '.planning/STATE.md': ['Status: Paused', 'Plan: 9 of 9'] } })),
  lock('patch JSON object', ['state', 'patch', '{"Status":"Paused"}'], ok({ file: { '.planning/STATE.md': ['Status: Paused'] } })),
  lock('patch of an unknown field name', ['state', 'patch', '--zz', 'q'],
    ok({ json: { updated: [], failed: ['zz'] }, after: UNTOUCHED })),
  lock('update takes a flag-shaped value', ['state', 'update', 'Status', '--v'],
    ok({ json: { updated: true }, file: { '.planning/STATE.md': ['Status: --v'] } })),
  lock('get field', ['state', 'get', 'Status'], ok({ json: { Status: 'executing' } })),

  lock('prune', ['state', 'prune'], ok({ json: { pruned: false, reason: 'Only 3 phases — nothing to prune with --keep-recent 3' } })),
  lock('prune --keep-recent', ['state', 'prune', '--keep-recent', '1'], ok({ json: { pruned: false, keep_recent: 1, cutoff_phase: 2 } })),
  lock('prune --keep-recent 0 --dry-run', ['state', 'prune', '--keep-recent', '0', '--dry-run'],
    ok({ json: { dry_run: true, keep_recent: 0, cutoff_phase: 3 }, after: UNTOUCHED })),
  lock('prune --keep-recent x', ['state', 'prune', '--keep-recent', 'x'], fail('--keep-recent must be a whole number >= 0 (got "x")', { reason: 'usage' })),
  lock('prune --keep-recent -1', ['state', 'prune', '--keep-recent', '-1'], fail('--keep-recent must be a whole number >= 0 (got "-1")', { reason: 'usage' })),
  lock('prune --keep-recent without a value', ['state', 'prune', '--keep-recent'], fail('Missing value for --keep-recent', { reason: 'usage' })),
  lock('prune --keep-recent twice', ['state', 'prune', '--keep-recent', '1', '--keep-recent', '2'],
    fail('--keep-recent was given more than once', { reason: 'usage' })),

  lock('begin-phase', ['state', 'begin-phase', '--phase', '4', '--name', 'Delta', '--plans', '2'],
    ok({ json: { phase: '4', phase_name: 'Delta' }, after: { position: ['current_phase: 4', 'Phase: 4 (Delta) — EXECUTING', 'Plan: 1 of 2', 'Status: Executing Phase 4'] } })),
  lock('planned-phase', ['state', 'planned-phase', '--phase', '4', '--name', 'Delta', '--plans', '2'],
    ok({ json: { phase: '4', plan_count: 2 }, after: { position: ['current_phase: 4', 'Phase: 4 (Delta) — READY TO EXECUTE', 'Plan: 1 of 1', 'Status: Ready to execute'] } })),
  ...['begin-phase', 'planned-phase'].flatMap((verb) => [
    ...[['missing', ['--plans']], ['x', ['--plans', 'x']], ['-1', ['--plans', '-1']], ['empty', ['--plans', '']]].map(([what, plans]) =>
      lock(`${verb} --plans ${what}`, ['state', verb, '--phase', '4', ...plans], fail(BAD_PLANS, { reason: 'usage', after: UNTOUCHED }))),
    lock(`${verb} --plans twice`, ['state', verb, '--phase', '4', '--plans', '1', '--plans', '2'],
      fail('--plans given more than once', { reason: 'usage', after: UNTOUCHED })),
    lock(`${verb} --plans=N is not a form of --plans`, ['state', verb, '--phase', '4', '--plans=2'],
      fail('unknown flag "--plans=2"', { reason: 'usage', after: UNTOUCHED })),
  ]),

  lock('complete-phase --phase N', ['state', 'complete-phase', '--phase', '3'], completePhase),
  lock('complete-phase N', ['state', 'complete-phase', '3'], completePhase),
  lock('complete-phase takes the current phase', ['state', 'complete-phase'], completePhase),
]);

// ─── row 17: init quick ────────────────────────────────────────────────────

const quick = (description, slug) => ok({ json: { description, slug } });

suite('init quick', [
  lock('free text with an undeclared flag', ['init', 'quick', 'add', 'a', '--dry-run', 'option'], quick('add a --dry-run option', 'add-a-dry-run-option')),
  lock('declared flags are stripped from the text', ['init', 'quick', 'fix', '--discuss', 'the', '--zz', 'thing', '--full'], quick('fix the --zz thing', 'fix-the-zz-thing')),
  lock('flags on both sides of the text', ['init', 'quick', '--research', 'x', '--validate'], quick('x', 'x')),
  lock('no text', ['init', 'quick'], quick(null, null)),
  ...[['--resume', 'nope'], ['--resume=nope']].map((form) =>
    lock(`init quick ${form.join(' ')}`, ['init', 'quick', ...form], fail('No quick task found with slug: nope', { reason: 'quick_resume_not_found' }))),
  lock('--resume twice', ['init', 'quick', '--resume', 'a', '--resume', 'b'], fail('--resume given more than once', { reason: 'usage' })),
  lock('--resume with words', ['init', 'quick', '--resume', 'a', 'words'], fail('--resume takes no description', { reason: 'usage' })),
  lock('--resume without a value', ['init', 'quick', '--resume'], fail('Missing value for --resume', { reason: 'usage' })),
  lock('--resume= without a value', ['init', 'quick', '--resume='], fail('Missing value for --resume', { reason: 'usage' })),
]);

// ─── row 18: verification ──────────────────────────────────────────────────

const PLAN_INDEX = JSON.stringify({ plans: [{ id: '03-01', has_summary: true }], incomplete: [], runnable: [], waves: {} });
const summarized = (...argv) => ['verification', 'all-summarized', GAMMA, ...argv];
const decision = (value) => ok({ json: { decision: value } });
const fingerprint = (...argv) => ['verification', 'fingerprint', GAMMA, ...argv];
const COVERED = ok({ json: { covered_files: [PLAN, `${GAMMA}/03-01-SUMMARY.md`, 'src/a1.js', 'src/a2.js', 'src/a3.js'] } });
const SECURITY = `${GAMMA}/03-SECURITY.md`;
const AUDIT_FILES = { [SECURITY]: '# S\n\n## Audit\n\n| a |\n|---|\n' };

suite('verification', [
  lock('all-summarized', summarized('--plan-index', PLAN_INDEX), decision('update-roadmap')),
  lock('all-summarized --phase-marked empty is not marked', summarized('--plan-index', PLAN_INDEX, '--phase-marked', ''), decision('update-roadmap')),
  lock('all-summarized --phase-marked true', summarized('--plan-index', PLAN_INDEX, '--phase-marked', 'true'), decision('exit-unchanged')),
  lock('all-summarized repeated --phase-marked, last wins', summarized('--plan-index', PLAN_INDEX, '--phase-marked', 'true', '--phase-marked', 'false'), decision('update-roadmap')),
  lock('all-summarized repeated --plan-index, last wins', summarized('--plan-index', 'bad', '--plan-index', PLAN_INDEX), decision('update-roadmap')),
  lock('all-summarized --filter-active needs no plan index', summarized('--filter-active'), decision('exit-filtered')),
  lock('all-summarized without --plan-index', summarized(), fail('--plan-index is required unless --filter-active is given')),
  lock('all-summarized --phase-marked without a plan index', summarized('--phase-marked', 'true'), fail('--plan-index is required unless --filter-active is given')),
  lock('all-summarized --plan-index without a value', summarized('--plan-index'), fail('--plan-index needs a value')),
  lock('all-summarized --phase-marked without a value', summarized('--phase-marked'), fail('--phase-marked needs a value')),
  lock('all-summarized --plan-index bad JSON', summarized('--plan-index', 'bad'), fail('--plan-index is not valid phase-plan-index JSON')),

  lock('fingerprint words', fingerprint('src/a1.js', 'src/a2.js', 'src/a3.js'), COVERED),
  lock('fingerprint words, --files and --files=', fingerprint('src/a1.js', '--files', 'src/a2.js', '--files=src/a3.js'), COVERED),
  lock('fingerprint --files= list before a word', fingerprint('--files=src/a3.js,src/a1.js', 'src/a2.js'), COVERED),
  lock('fingerprint --files empty', fingerprint('--files', ''), fail('--files requires at least one path')),
  lock('fingerprint --files=,', fingerprint('--files=,'), fail('--files requires at least one path')),
  lock('fingerprint --files without a value', fingerprint('--files'), fail('--files requires a value')),
  lock('fingerprint with no files', fingerprint(), fail('at least one covered file required')),

  lock('status', ['verification', 'status', GAMMA], ok({ json: { status: 'passed' } })),
  lock('resolve-file', ['verification', 'resolve-file', GAMMA], ok()),
  lock('append-audit', ['verification', 'append-audit', SECURITY, '--heading', '## Audit', '--rows', '{"a":1}', '--date', '2026-01-02'],
    ok({ json: { appended: true }, file: { [SECURITY]: ['## ## Audit 2026-01-02', '| a | 1 |'] } }), { files: AUDIT_FILES }),
  lock('append-audit --rows not an object', ['verification', 'append-audit', SECURITY, '--heading', 'H', '--rows', '[]'],
    fail('--rows must be a JSON object', { after: UNTOUCHED }), { files: AUDIT_FILES }),
]);

// ─── row 19: validate, phases, roadmap, verify, audit, milestone ───────────

const context = (...argv) => ['validate', 'context', ...argv];
const HEALTHY = ok({ text: 'Context utilization: 1% (healthy)' });

suite('validate', [
  ...[[], ['--repair'], ['--backfill'], ['--repair', '--backfill']].map((flags) =>
    lock(`health ${flags.join(' ')}`, ['validate', 'health', ...flags], ok({ json: { status: 'degraded', repairable_count: 0 } }))),
  lock('context', context('--tokens-used', '1000', '--context-window', '200000'), HEALTHY),
  lock('context flags in the other order', context('--context-window', '200000', '--tokens-used', '1000'), HEALTHY),
  lock('context --json', context('--tokens-used', '150000', '--context-window', '200000', '--json'), ok({ json: { percent: 75, state: 'critical' } })),
  lock('context repeated flag, first wins', context('--tokens-used', '1', '--tokens-used', '150000', '--context-window', '200000'),
    ok({ text: 'Context utilization: 0% (healthy)' })),
  lock('context without --tokens-used', context('--context-window', '200000'), { exit: 1 }),
  lock('context without --context-window', context('--tokens-used', '1'), { exit: 1 }),
  lock('context with a non-number', context('--tokens-used', 'x', '--context-window', '200000'), fail('--tokens-used must be a non-negative integer')),
  lock('consistency', ['validate', 'consistency'], ok({ json: { passed: true, errors: [] } })),
  lock('agents', ['validate', 'agents'], ok({ json: { agents_found: true } })),
]);

const phasesList = (...argv) => ['phases', 'list', ...argv];
const clear = (...argv) => ['phases', 'clear', ...argv];
const ALL_DIRS = ok({ json: { directories: BASE_DIRS, count: 4 } });
const ALL_PLANS = ok({ json: { files: ['01-01-PLAN.md', '02-01-PLAN.md', '03-01-PLAN.md'], count: 3 } });
const cleared = (label) => ok({ json: { cleared: 4 }, after: { dirs: [], archived: BASE_DIRS.map((d) => `${label}-phases/${d}`) } });
const KEPT = { dirs: BASE_DIRS, archived: [] };
const VERSION_REQUIRED = '--archive-version requires a value';

suite('phases', [
  lock('list', phasesList(), ALL_DIRS),
  lock('list --include-archived', phasesList('--include-archived'), ALL_DIRS),
  lock('list --type without a value', phasesList('--type'), ALL_DIRS),
  lock('list --type plans', phasesList('--type', 'plans'), ALL_PLANS),
  lock('list --type twice, first wins', phasesList('--type', 'plans', '--type', 'summaries'), ALL_PLANS),
  lock('list --type summaries', phasesList('--type', 'summaries'), ok({ json: { files: ['01-01-SUMMARY.md', '03-01-SUMMARY.md'], count: 2 } })),
  lock('list --phase', phasesList('--phase', '3'), ok({ json: { directories: ['03-gamma'], count: 1 } })),
  lock('list --type plans --phase', phasesList('--type', 'plans', '--phase', '3'), ok({ json: { files: ['03-01-PLAN.md'], count: 1, phase_dir: 'gamma' } })),
  lock('list all three flags', phasesList('--phase', '3', '--type', 'plans', '--include-archived'), ok({ json: { files: ['03-01-PLAN.md'], count: 1 } })),

  lock('clear without --confirm', clear(), fail('Pass --confirm to proceed', { after: KEPT })),
  lock('clear --confirm', clear('--confirm'), cleared('v1.0')),
  lock('clear --confirm --force', clear('--confirm', '--force'), cleared('v1.0')),
  lock('clear --confirm --archive-version v', clear('--confirm', '--archive-version', 'v0.9'), cleared('v0.9')),
  lock('clear --archive-version v --confirm', clear('--archive-version', 'v0.9', '--confirm'), cleared('v0.9')),
  lock('clear --archive-version without a value', clear('--confirm', '--archive-version'), fail(VERSION_REQUIRED, { after: KEPT })),
  lock('clear --archive-version blank', clear('--confirm', '--archive-version', ''), fail(VERSION_REQUIRED, { after: KEPT })),
  lock('clear --archive-version followed by a flag', clear('--confirm', '--archive-version', '--force'), fail(VERSION_REQUIRED, { after: KEPT })),
  lock('clear --archive-version with a path', clear('--confirm', '--archive-version', '../x'), fail('is invalid', { after: KEPT })),
  lock('clear with uncommitted phase work', clear('--confirm'), fail('uncommitted change', { after: { archived: [] } }), { pre: [['phase', 'add', 'x']] }),
  lock('clear --force with uncommitted phase work', clear('--confirm', '--force'), ok({ json: { cleared: 5 }, after: { dirs: [] } }), { pre: [['phase', 'add', 'x']] }),
]);

const upgrade = (...argv) => ['roadmap', 'upgrade', ...argv];
const DRY_PLAN = ok({ json: { alreadyMigrated: false }, after: UNTOUCHED });
const APPLIED = ok({ after: { dirs: ['01-01-alpha', '01-02-beta', '01-03-gamma', '01-04-delta'] } });
const BAD_CONVENTION = 'Only --convention milestone-prefixed or bracket is supported';
const NO_PROJECT_CODE = 'Cannot migrate to the bracket convention without a project_code';

suite('roadmap', [
  lock('upgrade is a dry run', upgrade(), DRY_PLAN),
  lock('upgrade --convention v', upgrade('--convention', 'milestone-prefixed'), DRY_PLAN),
  lock('upgrade --convention=v', upgrade('--convention=milestone-prefixed'), DRY_PLAN),
  lock('upgrade --apply', upgrade('--apply'), APPLIED),
  lock('upgrade --apply --convention v', upgrade('--apply', '--convention', 'milestone-prefixed'), APPLIED),
  lock('upgrade --convention bracket', upgrade('--convention', 'bracket'), fail(NO_PROJECT_CODE, { after: UNTOUCHED })),
  lock('upgrade --convention=bracket --apply', upgrade('--convention=bracket', '--apply'), fail(NO_PROJECT_CODE, { after: UNTOUCHED })),
  lock('upgrade --convention unknown', upgrade('--convention', 'zz'), fail(BAD_CONVENTION, { after: UNTOUCHED })),
  lock('upgrade --convention= empty', upgrade('--convention='), fail(BAD_CONVENTION, { after: UNTOUCHED })),
  lock('upgrade --convention without a value', upgrade('--convention'), fail(BAD_CONVENTION, { after: UNTOUCHED })),

  lock('analyze', ['roadmap', 'analyze'], ok({ json: { milestones: [{ heading: 'Roadmap v1.0: Core', version: 'v1.0' }] } })),
  lock('milestone-scope', ['roadmap', 'milestone-scope'], ok({ json: { scope: 'complete', phases: ['1', '2', '3', '4'], phase_count: 4 } })),
  lock('get-phase N', ['roadmap', 'get-phase', '3'], ok({ json: { found: true, phase_number: '3', phase_name: 'Gamma' } })),
  lock('get-phase with no phase', ['roadmap', 'get-phase'], ok({ json: { found: false } })),
  lock('update-plan-progress N', ['roadmap', 'update-plan-progress', '3'], ok({ json: { updated: true, phase: '3', complete: true }, after: { checked: ['Phase 3'] } })),
  lock('annotate-dependencies N', ['roadmap', 'annotate-dependencies', '3'], ok({ json: { updated: false, phase: '3', waves: 1 } })),
  lock('validate', ['roadmap', 'validate'], ok({ json: { warnings: [] } })),
]);

const DRIFT_FILES = { [PLAN]: planDoc(3, 'prisma/schema.prisma'), 'prisma/schema.prisma': 'model A { id Int }\n' };
const drift = (skipped) => ok({ json: { block: !skipped, drift_detected: true, skipped } });
const structure = ok({ json: { valid: true, errors: [], task_count: 1 } });

suite('verify', [
  lock('schema-drift N', ['verify', 'schema-drift', '3'], drift(false), { files: DRIFT_FILES }),
  lock('schema-drift N --skip', ['verify', 'schema-drift', '3', '--skip'], drift(true), { files: DRIFT_FILES }),
  lock('schema-drift --skip N', ['verify', 'schema-drift', '--skip', '3'], drift(true), { files: DRIFT_FILES }),
  lock('plan-structure F', ['verify', 'plan-structure', PLAN], structure),
  lock('plan-structure F --replay', ['verify', 'plan-structure', PLAN, '--replay'], structure),
  lock('plan-structure --replay F', ['verify', 'plan-structure', '--replay', PLAN], structure),
  lock('commits one hash', ['verify', 'commits', '$HEAD'], ok({ json: { all_valid: true, total: 1 } })),
  lock('commits three hashes', ['verify', 'commits', '$HEAD', '$HEAD', 'deadbeef'], { exit: 1, json: { all_valid: false, invalid: ['deadbeef'], total: 3 } }),
  lock('references F', ['verify', 'references', PLAN], ok({ json: { valid: true, missing: [] } })),
  lock('phase-completeness N', ['verify', 'phase-completeness', '3'], ok({ json: { complete: true, plan_count: 1, summary_count: 1 } })),
  lock('artifacts F', ['verify', 'artifacts', PLAN], ok({ json: { all_passed: true, total: 1 } })),
  lock('key-links F', ['verify', 'key-links', PLAN], { exit: 66, json: { error: 'No must_haves.key_links found in frontmatter' } }),
  lock('codebase-drift', ['verify', 'codebase-drift'], ok({ json: { skipped: true, reason: 'no-structure-md' } })),
  lock('context-drift N', ['verify', 'context-drift', '3'], ok({ json: { skipped: true, reason: 'no-context-md' } })),
]);

const UAT = `${GAMMA}/03-UAT.md`;
const UAT_FILES = { [UAT]: '---\nstatus: testing\n---\n# UAT\n' };
const acknowledge = (...argv) => ['audit-open', 'acknowledge', ...argv];
const ACK = ['--category', 'uat_gaps', '--milestone', 'v1.0', '--phase', '03', '--file', '03-UAT.md', '--at', '2026-01-01'];
const ACKED = ok({ json: { acknowledged: true, category: 'uat_gaps' }, file: { [UAT]: ['audit_acknowledged:', 'milestone: v1.0', 'at: 2026-01-01'] } });

suite('audit and milestone', [
  lock('audit-uat', ['audit-uat'], ok({ json: { results: [] } })),
  lock('audit-open --json', ['audit-open', '--json'], ok({ json: { has_open_items: false } })),
  lock('audit-open acknowledge', acknowledge(...ACK), ACKED, { files: UAT_FILES }),
  lock('audit-open acknowledge repeated flag, first wins', acknowledge(...ACK, '--category', 'zz'), ACKED, { files: UAT_FILES }),
  lock('audit-open acknowledge without --category', acknowledge('--milestone', 'v1.0'), { exit: 1, after: UNTOUCHED }),
  lock('audit-open acknowledge without --milestone', acknowledge('--category', 'uat_gaps'), { exit: 1, after: UNTOUCHED }),
  lock('release-tags --map --dry-run', ['milestone', 'release-tags', '--map', 'map.json', '--dry-run'],
    { exit: 1, json: { ok: false, phase: 'preflight', created: [] } }, { files: { 'map.json': '[]\n' } }),
  lock('release-tags without --map', ['milestone', 'release-tags'], { exit: 1, reason: 'usage' }),
]);

// ─── row 27: global flags ──────────────────────────────────────────────────

const THREE = ['phase', 'list-plans', '3'];

suite('global flags before and after these verbs are stripped', [
  lock('--raw before', ['--raw', ...THREE], LISTED),
  lock('--raw between', ['phase', '--raw', 'list-plans', '3'], LISTED),
  lock('--raw after', [...THREE, '--raw'], LISTED),
  lock('--cwd before', ['--cwd', '$ROOT', ...THREE], LISTED),
  lock('--cwd= between', ['phase', 'list-plans', '--cwd=$ROOT', '3'], LISTED),
  lock('--pick before', ['--pick', 'plan_count', ...THREE], ok({ text: '1' })),
  lock('--pick after', [...THREE, '--pick', 'plan_count'], ok({ text: '1' })),
  lock('--pick before the phase word', ['roadmap', 'get-phase', '--pick', 'phase_name', '3'], ok({ text: 'Gamma' })),
  lock('--ws before', ['--ws', 'w1', ...THREE], ok({ json: { phase: '3', plan_count: 0 } })),
  lock('--ws after', [...THREE, '--ws', 'w1'], ok({ json: { phase: '3', plan_count: 0 } })),
  lock('--default after', ['state', 'get', 'Status', '--default', 'zz'], ok({ json: { Status: 'executing' } })),
  lock('--raw before the field word', ['state', 'get', '--raw', 'Status'], ok({ text: 'executing' })),
  lock('--raw before the file word', ['verify', 'references', '--raw', PLAN], ok({ text: 'valid' })),
  lock('--cwd before the phase word', ['init', 'execute-phase', '--cwd', '$ROOT', '3'], ok({ json: { phase_number: '03' } })),
]);

// ─── rows 3-7: what the migration changes ──────────────────────────────────

// These cases fail until the families read their flags from the registry.
const refusedAs = (message) => ({ exit: 1, reason: 'usage', message, after: UNTOUCHED });
const unknownFlag = refusedAs('unknown flag "--zz"');
const strayWord = refusedAs('unexpected positional argument "zzword"');

suite('#6088 an undeclared flag in an owned word slot', [
  ['init', 'phase-op', '--zz'],
  ['init', 'todos', '--zz'],
  ['verify', 'references', '--zz'],
  ['roadmap', 'get-phase', '--zz'],
  ['state', 'get', '--zz'],
  ['milestone', 'complete', '--zz'],
  ['milestone', 'complete', '--zz', '--confirm'],
  ['milestone', 'archive-quick', '--zz'],
].map((argv) => lock(argv.join(' '), argv, unknownFlag)));

suite('#6088 init todos names areas, not phases, when two differ', [
  lock('init todos ui --phase db', ['init', 'todos', 'ui', '--phase', 'db'], refusedAs('two different areas given')),
]);

suite('#6088 a stray word past the owned ones', [
  ['roadmap', 'analyze', 'zzword'],
  ['validate', 'agents', 'zzword'],
  ['state', 'load', 'zzword'],
  ['init', 'resume', 'zzword'],
].map((argv) => lock(argv.join(' '), argv, strayWord)));

suite('#6088 a writing verb refuses ignored input and writes nothing', [
  lock('phase insert with a bare --json', ['phase', 'insert', '3', 'text', '--json'], refusedAs('phase insert does not support --json')),
  lock('phase add-batch with --zz', ['phase', 'add-batch', 'one', '--zz'], refusedAs('--zz')),
  lock('phase add-batch with a word beside --descriptions', ['phase', 'add-batch', '--descriptions', '["one"]', 'zzword'], refusedAs('zzword')),
  lock('phases clear --confirm --zz', ['phases', 'clear', '--confirm', '--zz'], refusedAs('--zz')),
]);

suite('#6088 two different phases in one call', [
  ['phase', 'complete', '3', '4'],
  ['phase', 'complete', '3', '--phase', '4'],
  ['state', 'complete-phase', '3', '--phase', '4'],
].map((argv) => lock(argv.join(' '), argv, { exit: 1, reason: 'usage', after: UNTOUCHED })));

suite('#6088 init execute-phase reads the phase after a flag', [['--tdd', '3'], ['--wave', '2', '3']].map((form) =>
  lock(`init execute-phase ${form.join(' ')}`, ['init', 'execute-phase', ...form], ok({ json: { phase_number: '03', plan_count: 1 } }))));

suite('#6088 a rejected call keeps its text and carries reason usage', [
  ...Object.keys(PHASE_VERBS).flatMap((verb) => ['--phase', '--phase='].map((form) =>
    lock(`init ${verb} ${form}`, ['init', verb, form], refusedAs(PHASE_REQUIRED)))),
  ...[
    ['add', []], ['remove', ['4']], ['complete', []], ['uat-passed', ['3']], ['list-plans', []],
  ].map(([verb, words]) => lock(`phase ${verb} --zz`, ['phase', verb, ...words, '--zz'], refusedAs(`phase ${verb} does not support --zz`))),
  lock('phase insert --dry-run', ['phase', 'insert', '3', 'text', '--dry-run'], refusedAs('phase insert does not support --dry-run')),
]);

suite('audit-open acknowledge without both flags it needs', [
  ...['slug s', 'seed-id s', 'filename f.md', 'dir d', 'phase 03', 'file 03-UAT.md', 'archived-milestone v0.9', 'text t', 'at 2026-01-01']
    .map((f) => [f, 'category']),
  ['category uat_gaps', 'milestone'],
  ['milestone v1.0', 'category'],
].map(([f, missing]) => lock(`audit-open acknowledge --${f}`, ['audit-open', 'acknowledge', ...`--${f}`.split(' ')],
  refusedAs(`missing required flag --${missing} <value>`))));

// ─── row 28: shipped call forms ────────────────────────────────────────────

// One argv per verb and per flag that shipped workflows, agents, commands, docs and tests pass
// (collected by scanning those trees), plus the flagless form of each verb. "roadmap get-phase
// --phase" is left out: only the JSON-errors reference shows it and the verb never read it.
const SHIPPED = [
  'audit-uat', 'audit-open', 'audit-open --json',
  'init autonomous --converge', 'init autonomous --cross-ai', 'init code-review 3 --fix',
  'init discuss-phase-assumptions 3 --auto', 'init onboard --fast', 'init onboard --text', 'init quick --resume s',
  'init update --next', 'init update --rc', 'init execute-phase 3 --validate', 'init execute-phase 3 --tdd',
  'init execute-phase 3 --wave 2', 'init plan-phase 3 --validate', 'init plan-phase 3 --tdd',
  'init plan-phase 3 --reviews', 'init plan-phase 3 --chunked', 'init plan-phase 3 --granularity coarse',
  'init plan-phase 3 --prd p.md', 'init plan-phase 3 --ingest i.md', 'init plan-phase 3 --research-phase 3',
  'init new-project --auto', 'init new-milestone --reset-phase-numbers', 'init progress --forensic',
  'init debug --diagnose', 'init quick-batch --research --validate',
  ...['new-project', 'new-milestone', 'onboard', 'quick', 'quick-batch', 'ingest-docs', 'resume', 'milestone-op',
    'map-codebase', 'progress', 'manager', 'complete-milestone', 'autonomous', 'docs-update', 'update', 'transition',
    'debug', 'new-workspace', 'list-workspaces', 'remove-workspace w'].map((v) => `init ${v}`),
  'milestone release-tags --map map.json', 'milestone release-tags --map map.json --dry-run',
  'milestone complete v1.0 --name Core --confirm', 'milestone complete v1.0 --no-archive-phases', 'milestone complete v1.0 --force',
  'milestone complete v1.0 --dry-run --release-map', 'milestone complete v1.0 --archive-quick',
  'milestone archive-quick v1.0 --dry-run', 'milestone next-step',
  'phase add x --id CK-01', 'phase insert 3 x --sibling', 'phase remove 4 --force',
  `phase tdd-applicable ${PLAN} --cli-flag`, 'phase uat-passed 3 --uat-only', 'phase uat-passed 3 --require-verification',
  'phases list --type plans', 'phases clear --confirm', 'phases clear --confirm --archive-version v1.0',
  'phases clear --confirm --force',
  'roadmap upgrade --convention milestone-prefixed', 'roadmap upgrade --apply',
  'state', 'state load', 'state json', 'state get', 'state advance-plan', 'state update-progress',
  'state record-metric --phase 3 --plan 1 --duration 5m --tasks 2 --files 3',
  'state add-blocker --text t', 'state add-blocker --text-file src/a1.js',
  'state add-decision --phase 3 --summary s --rationale r', 'state add-decision --summary-file src/a1.js --rationale-file src/a2.js',
  'state add-roadmap-evolution --phase 3 --action inserted --after 2 --note n --urgent',
  'state begin-phase --phase 3 --name Gamma --plans 1', 'state planned-phase --phase 3 --name Gamma --plans 1',
  'state complete-phase --phase 3', 'state milestone-switch --milestone v1.1 --name Next',
  'state patch --field1 v --field2 w', 'state patch --field f --value v',
  'state prune --keep-recent 1 --dry-run', 'state rebuild --dry-run', 'state rebuild --verbose',
  'state record-session --stopped-at here --resume-file f.md --session s1 --role r --role-id r1',
  'state resolve-blocker --text t', 'state session-resume --handoff h.md --session s1 --role r --role-id r1 --action keep --keep-handoff',
  'state sessions --role r --session s1 --role-id r1', 'state signal-waiting --type t --question q --options a,b',
  'state signal-resume', 'state sync --verify', 'state update Status --x', 'state update Status --json', 'state validate --strict',
  'validate context --tokens-used 1 --context-window 10 --json', 'validate health --repair',
  `verify plan-structure ${PLAN} --replay`, 'verify schema-drift 3 --skip',
  `verification all-summarized ${GAMMA} --filter-active`,
  `verification all-summarized ${GAMMA} --plan-index {} --phase-marked true`,
  `verification append-audit ${GAMMA}/03-SECURITY.md --heading H --rows {}`,
];

describe('shipped call forms are not usage rejections', () => {
  before(setUpSuite);
  after(tearDownSuite);

  for (const form of SHIPPED) {
    test(form, () => {
      const root = makeProject({ 'map.json': '[]\n' });
      try {
        const r = run(root, form.split(' '));
        // A handler may still refuse for lack of state; the parser must not.
        assert.notEqual(r.body?.reason, 'usage', `${form}: ${r.stderr}`);
        assert.notEqual(r.body?.reason, 'sdk_unknown_command', `${form}: ${r.stderr}`);
        assert.doesNotMatch(String(r.body?.message ?? ''), /unknown flag|unexpected positional/i, form);
      } finally {
        cleanup(root);
      }
    });
  }
});
