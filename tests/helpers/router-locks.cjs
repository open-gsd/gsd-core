'use strict';

/**
 * The fixture and runner of the behavior-lock files (tests/cli-surface-host-router-locks.test.cjs and
 * tests/cli-surface-orchestration-gate-locks.test.cjs): a git project with four phases, one CLI call
 * per row, and the expectation checked on its exit code, output and files.
 *
 * Projects: a row that declares no fixture (`files`, `pre`, `remove`), no observer (`after`, `file`)
 * and not `writes` shares one project with the other such rows of its suite. `sharedUntouched` then
 * checks with git that the project has no changed or untracked file and no new commit. That does not
 * find every write: not an empty directory, an ignored file, a git ref or config, a write outside the
 * project, or a write that a later row undoes. Every other row gets its own copy. Each distinct set of
 * `files` is committed once per test file and copied from there.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runGit, runNode } = require('./process-seam.cjs');
const { runTools } = require('./gsd-tools-cli.cjs');
const { cleanup } = require('../helpers.cjs');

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

function writeFiles(root, files) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}

function runCommand(argv, cwd) {
  let r;
  if (argv[0] === 'git') r = runGit(argv.slice(1), { cwd });
  else if (argv[0] === 'node') r = runNode(argv.slice(1), { cwd });
  else throw new Error(`runCommand: unsupported command ${argv[0]}`);
  if (r.exitCode !== 0) throw new Error(`${argv.join(' ')}: ${r.summary}`);
  return r.stdout;
}

// ─── fixture ───────────────────────────────────────────────────────────────

const PHASES = ['alpha', 'beta', 'gamma', 'delta'];
const GAMMA = '.planning/phases/03-gamma';
const PLAN = `${GAMMA}/03-01-PLAN.md`;
const CUSTOM_IDS = { '.planning/config.json': '{"phase_naming":"custom"}\n' };
const UNTOUCHED = { clean: true };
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

const git = (root, ...args) => runCommand(['git', ...args], root).trim();

function commitAll(root, message) {
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', message);
}

// ─── committed templates, built once per test file ─────────────────────────

const templates = new Map();
let store = null;
let baseHead = null;

after(() => {
  if (store !== null) cleanup(store);
});

function templateFor(files) {
  const key = files ? JSON.stringify(files) : '';
  if (templates.has(key)) return templates.get(key);
  // Before `dir` is named from templates.size: building the base adds an entry.
  const base = files ? templateFor(null) : null;
  if (store === null) store = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-locks-templates-'));
  const dir = path.join(store, `t${templates.size}`);
  if (files) {
    fs.cpSync(base, dir, { recursive: true });
    writeFiles(dir, files);
    commitAll(dir, 'case files');
  } else {
    writeFiles(dir, baseFiles());
    git(dir, 'init', '-q');
    // A commit starts a detached `git maintenance` run; its lock file vanishes under a copy of the template.
    git(dir, 'config', 'maintenance.auto', 'false');
    git(dir, 'config', 'gc.auto', '0');
    git(dir, 'config', 'user.email', 'locks@example.invalid');
    git(dir, 'config', 'user.name', 'locks');
    commitAll(dir, 'base');
    baseHead = git(dir, 'rev-parse', 'HEAD');
  }
  templates.set(key, dir);
  return dir;
}

// ─── suite environment and projects ────────────────────────────────────────

const env = { saved: {}, scratch: null, shared: null };

function setUpSuite() {
  // `.native` expands a Windows 8.3 short name (RUNNER~1) to the spelling the CLI prints.
  env.scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6088-locks-')));
  env.shared = null;
  const home = path.join(env.scratch, 'home');
  fs.mkdirSync(home);
  for (const key of ['HOME', 'USERPROFILE', 'GSD_HOME']) {
    env.saved[key] = process.env[key];
    process.env[key] = home;
  }
}

function tearDownSuite() {
  for (const [key, value] of Object.entries(env.saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  cleanup(env.scratch);
}

let projects = 0;
/** A copy of the template for `files`, in the scratch directory of the suite that ran setUpSuite. */
function makeLockProject(files) {
  const template = templateFor(files);
  projects += 1;
  const root = path.join(env.scratch, `p${projects}`);
  fs.cpSync(template, root, { recursive: true });
  return root;
}

/** The one project the rows of the running suite share. They must not write into it. */
function sharedProject() {
  env.shared ??= makeLockProject();
  return env.shared;
}

/** Fails, naming `name`, when anything was written or committed in the project. */
function assertUntouched(root, name) {
  assert.equal(git(root, 'status', '--porcelain', '-uall'), '', `${name}: a row wrote into the shared project`);
  assert.equal(git(root, 'rev-parse', 'HEAD'), baseHead, `${name}: a row committed into the shared project`);
}

/** Registers the check of the shared project; call it after the tests of a suite that uses one. */
function sharedUntouched(name) {
  test('the shared project is untouched', () => assertUntouched(sharedProject(), name));
}

// ─── rows ──────────────────────────────────────────────────────────────────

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

/** True when the row can run in the project its suite shares (see the header). */
function isShared(c) {
  return !(c.files || c.pre || c.remove || c.writes || c.expect.after || c.expect.file);
}

/**
 * `c.expect`: exit, and any of reason, message (substring of the error), text (exact stdout),
 * json (subset of the stdout object), after (OBSERVE name -> value), file (path -> substrings).
 */
function check(c) {
  const shared = isShared(c);
  const root = shared ? sharedProject() : makeLockProject(c.files);
  try {
    for (const step of c.pre ?? []) {
      const s = run(root, step);
      assert.equal(s.exitCode, 0, `${c.id}: setup ${step.join(' ')}: ${s.stderr}`);
    }
    const head = c.argv.some((a) => a.includes('$HEAD')) ? git(root, 'rev-parse', 'HEAD') : '';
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
    if (!shared) cleanup(root);
  }
}

function suite(name, cases) {
  describe(name, () => {
    before(setUpSuite);
    after(tearDownSuite);
    for (const c of cases) test(c.id, () => check(c));
    if (cases.some(isShared)) sharedUntouched(name);
  });
}

const ok = (more = {}) => ({ exit: 0, ...more });
const fail = (message, more = {}) => ({ exit: 1, message, ...more });
const lock = (id, argv, expect, more = {}) => ({ id, argv, expect, ...more });

module.exports = {
  CUSTOM_IDS,
  GAMMA,
  PLAN,
  UNTOUCHED,
  fail,
  lastJsonLine,
  lock,
  makeLockProject,
  ok,
  pick,
  planDoc,
  read,
  run,
  runCommand,
  setUpSuite,
  sharedProject,
  sharedUntouched,
  suite,
  tearDownSuite,
  writeFiles,
};
