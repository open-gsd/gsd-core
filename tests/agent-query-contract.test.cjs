'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { runGsdTools, runGsdToolsAsync, createTempProject, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const runtime = require('../gsd-core/bin/gsd-tools.cjs');
const commandAliases = require('../gsd-core/bin/lib/command-aliases.cjs');
const { collectSection } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

// A row labelled (control) passes on next as well: it guards behaviour that already
// worked there. Every other runtime row fails on next and passes with #5178.

const ROOT = path.join(__dirname, '..');
const AGENT_PATH = path.join(ROOT, 'agents', 'gsd-plan-checker.md');
const SYNTHETIC_PATH = path.join(ROOT, 'tests', 'synthetic-query-contract.md');
const DOCUMENTED_ROOTS = [
  'agents', path.join('gsd-core', 'workflows'), 'commands',
  'skills', path.join('pi', 'package-skills'), path.join('pi', 'package-agents'),
];
const { queryNames, frontmatterCalls, shellTokens } = require('./helpers/agent-query-parser.cjs');

// Closed routers only: leaf commands must not execute as classification probes.
const CLOSED_ROUTER_ROOTS = new Set([
  'state', 'phase', 'roadmap', 'verify', 'validate', 'init', 'capability', 'git',
  'research-store', 'agent', 'check', 'commit-docs-guard', 'template', 'task',
  'frontmatter', 'eval', 'verification', 'quick-batch', 'phases', 'planning',
  'assumption-delta', 'requirements', 'milestone', 'uat', 'todo', 'scaffold',
  'loop', 'workstream', 'worktree', 'learnings', 'review-lane', 'package-legitimacy',
  'effort', 'user-story', 'drift-guard', 'windows', 'skills-root',
]);
const BOGUS_SUBCOMMAND = 'zz-agent-query-contract-probe';

// Some closed routers (capability) finish asynchronously, so the probes run once, awaited,
// before any test reads them through probeHostRouters(). The hook starts at the first test()
// call, while this file is still loading, so everything it reads is defined above this line
// or hoisted.
before(loadHostRouterProbes);

// Shell-quote one word three ways bash accepts; each must read back as exactly that word.
const SHELL_QUOTERS = {
  single: (word) => `'${word.replace(/'/g, `'\\''`)}'`,
  double: (word) => `"${word.replace(/[$`"\\]/g, (ch) => `\\${ch}`)}"`,
  backslash: (word) => (word === '' || word.includes('\n') ? SHELL_QUOTERS.single(word) : word.replace(/./g, (ch) => `\\${ch}`)),
};
const shellWord = fc.string({ unit: fc.constantFrom(...'aZ09 -_./~=:,@%+\t\n\'"\\$`;|&()<>#*?[]{}!^'), maxLength: 12 });

function markdownFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(fullPath);
    return entry.isFile() && entry.name.endsWith('.md') ? [fullPath] : [];
  });
}

test('shellTokens reads a shell-quoted generated argv back as the same words', () => {
  fc.assert(fc.property(
    fc.array(fc.tuple(shellWord, fc.constantFrom(...Object.keys(SHELL_QUOTERS))), { minLength: 1, maxLength: 6 }),
    fc.constantFrom(' ', '  ', '\t', ' \\\n '),
    (words, separator) => {
      const tokens = shellTokens(words.map(([word, how]) => SHELL_QUOTERS[how](word)).join(separator));
      assert.deepEqual(tokens.map((token) => token.type), words.map(() => 'word'));
      assert.deepEqual(tokens.map((token) => token.value), words.map(([word]) => word));
    },
  ));
});

test('frontmatterCalls recovers the plan expression and field from every generated argument form', () => {
  // A plan path is one shell word not starting with "-" (a leading dash reads as a flag);
  // no backtick or newline, which would alter the Markdown fence around the call.
  const planPath = shellWord.filter((word) => word !== '' && !word.startsWith('-') && !/[`\n]/.test(word));
  const field = fc.stringMatching(/^[a-z_][a-z0-9_.-]{0,10}$/);
  const fieldForm = fc.constantFrom((f) => [f], (f) => ['--field', f], (f) => [`--field=${f}`], (f) => ['--raw', '--field', f], (f) => ['--field', f, '--raw']);
  const queryForm = fc.constantFrom(['frontmatter.get'], ['frontmatter', 'get']);
  const invoker = fc.constantFrom('gsd_run', 'gsd_run --raw', 'node "$GSD_TOOLS"', 'gsd_run --cwd "path with spaces"');
  fc.assert(fc.property(planPath, fc.constantFrom(...Object.keys(SHELL_QUOTERS)), field, fieldForm, queryForm, invoker,
    (plan, how, name, form, query, command) => {
      const call = [command, 'query', ...query, SHELL_QUOTERS[how](plan), ...form(name)].join(' ');
      const calls = frontmatterCalls(`\`\`\`bash\n${call}\n\`\`\`\n`);
      assert.equal(calls.length, 1, call);
      assert.equal(calls[0].planExpression, plan, call);
      assert.equal(calls[0].field, name, call);
    },
  ));
});

test('queryNames finds every generated executable call and skips prose mentions', () => {
  const name = fc.tuple(
    fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/),
    fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/),
  ).map(([root, subcommand]) => `${root}.${subcommand}`);
  const secondToken = fc.option(fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/), { nil: undefined });
  const invoker = fc.constantFrom('gsd_run', 'gsd-tools', 'gsd_run --cwd X', 'gsd_run --cwd "path with spaces"', 'node "$GSD_TOOLS"', '"$GSD_TOOLS"');
  const placement = fc.constantFrom(
    (call) => call,
    (call) => `$(${call})`,
    (call) => `previous && ${call}`,
    (call) => `previous || ${call}`,
    (call) => `previous | ${call}`,
    (call) => `previous; ${call}`,
    (call) => `if ${call}`,
    (call) => `then ${call}`,
    (call) => `do ${call}`,
    (call) => `else ${call}`,
    (call) => `elif ${call}`,
    (call) => `while ${call}`,
    (call) => `until ${call}`,
    (call) => `example \`${call}\``,
  );

  fc.assert(fc.property(name, secondToken, invoker, placement, (queryName, arg, command, place) => {
    const call = [command, 'query', queryName, arg].filter(Boolean).join(' ');
    assert.deepEqual(queryNames(place(call)), [[queryName, arg].filter(Boolean)]);
    assert.deepEqual(queryNames(`documentation mentions ${call}`), []);
  }));
});

function documentedQueryNames(files) {
  const names = files.flatMap((file) => queryNames(fs.readFileSync(file, 'utf8')));
  return [...new Map(names.map((parts) => [parts.join(' '), parts])).values()];
}

const PRE_HUB_PHASE_SUBCOMMANDS = ['mvp-mode', 'tdd-applicable'];

let runtimeRegisteredNamesCache;

function runtimeRegisteredNames() {
  if (runtimeRegisteredNamesCache) return runtimeRegisteredNamesCache;

  const registered = new Set(Object.keys(runtime.HOST_COMMAND_ROUTERS));
  const commandList = runtime.TOP_LEVEL_USAGE.match(/Commands: ([^\n]+)/)?.[1] || '';
  for (const name of commandList.split(/,\s*/)) if (name) registered.add(name.trim());
  const subcommands = new Map();
  const bareAccepted = new Set();
  const capabilities = require('../gsd-core/bin/lib/capability-registry.cjs');
  for (const name of Object.keys(capabilities.commandFamilies)) registered.add(name);
  for (const value of Object.values(commandAliases)) {
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (!entry || typeof entry.canonical !== 'string') continue;
      registered.add(entry.canonical);
      for (const alias of entry.aliases || []) registered.add(alias);
    }
  }
  for (const subcommand of PRE_HUB_PHASE_SUBCOMMANDS) registered.add(`phase.${subcommand}`);
  // Closed routers export no authoritative subcommand list yet, so each set is read from
  // the router's own rejection line. The 8 lists command-aliases.cjs does export are not
  // used because 3 disagree with dispatch (state, phase, phases). Tracked in #5998.
  for (const [root, { bogus, bare }] of probeHostRouters()) {
    const message = bogus.error || '';
    const available = /\bUnknown\b/.test(message) && message.match(/\bAvailable:\s*([^\r\n]+)/i);
    const usage = message.match(/Usage: review-lane <([\w|.-]+)>/);
    if (available) subcommands.set(root, new Set(available[1].split(/,\s*/)));
    else if (usage) subcommands.set(root, new Set(usage[1].split('|')));
    else if (/Unknown runtime/.test(message)) subcommands.set(root, new Set(Object.keys(capabilities.runtimes)));
    else {
      assert.doesNotMatch(message, /Unknown[^\n]*(?:subcommand|workflow|scaffold type)/i,
        `unrecognized router rejection for ${root}: ${message}`);
    }
    if (bareCallAccepted(root, bare)) bareAccepted.add(root);
  }
  runtimeRegisteredNamesCache = { registered, subcommands, bareAccepted };
  return runtimeRegisteredNamesCache;
}

// Expected bare rejections, listed explicitly with their exact usage line. sync-skills.md:115
// names `query skills-root` in prose; every real call there passes a runtime.
const EXPECTED_BARE_REJECTIONS = new Map([
  ['skills-root', 'Usage: gsd-tools query skills-root <runtime>'],
]);

/**
 * A bare `query <root>` is registered only when the runtime ran it (exit 0), or when the
 * root is a listed rejection failing with exactly its usage line. A usage error, missing
 * argument or crash anywhere else is not acceptance.
 */
function bareCallAccepted(root, bare) {
  if (!bare) return false;
  if (bare.exitCode === 0) return true;
  const expected = EXPECTED_BARE_REJECTIONS.get(root);
  return expected !== undefined && (bare.error || '').trim().replace(/^Error:\s*/, '') === expected;
}

function isRegistered(parts, registry) {
  const [name, subcommand] = parts;
  const dot = name.indexOf('.');
  const root = dot < 0 ? name : name.slice(0, dot);
  const verb = dot < 0 ? subcommand : name.slice(dot + 1);
  // Symbolic values (for example skills-root "$DEST_RUNTIME") cannot be resolved
  // statically; validate their root, without claiming to validate the expansion.
  if (verb && /[$`]|^</.test(verb)) return registry.registered.has(root);
  if (verb === undefined) {
    return registry.subcommands.has(root) ? registry.bareAccepted.has(root) : registry.registered.has(root);
  }
  if (registry.registered.has(`${root}.${verb}`) || registry.registered.has(`${root} ${verb}`)) return true;
  if (registry.subcommands.has(root)) return registry.subcommands.get(root).has(verb);
  return dot < 0 && registry.registered.has(root);
}

function findUnregisteredQueries(files, registry) {
  const failures = [];
  for (const file of files) {
    const relative = path.relative(ROOT, file.path).split(path.sep).join('/');
    for (const parts of queryNames(file.content)) {
      if (!isRegistered(parts, registry)) {
        failures.push(`${relative}: ${parts.join(' ')}`);
      }
    }
  }
  return failures;
}

test('every documented query names a registered command', () => {
  const files = DOCUMENTED_ROOTS
    .flatMap((root) => markdownFiles(path.join(ROOT, root)));
  const names = documentedQueryNames(files);
  const registered = runtimeRegisteredNames();
  assert.deepEqual(names.filter((parts) => !isRegistered(parts, registered)).map((parts) => parts.join(' ')), []);

  assert.deepEqual(findUnregisteredQueries([{
    path: SYNTHETIC_PATH,
    content: 'gsd-tools query synthetic.unregistered\n',
  }], registered), ['tests/synthetic-query-contract.md: synthetic.unregistered']);
  assert.deepEqual(findUnregisteredQueries([{
    path: SYNTHETIC_PATH,
    content: 'gsd-tools query verify.plan-structure\n',
  }], registered), []);
});

test('a bad subcommand under a registered non-family root is rejected (control)', () => {
  const registered = runtimeRegisteredNames();
  assert.deepEqual(findUnregisteredQueries([{
    path: SYNTHETIC_PATH,
    content: [
      'gsd-tools query frontmatter.no-such-subcommand',
      'gsd-tools query worktree.no-such-subcommand',
      'gsd-tools query phase.plan-index',
      'gsd-tools query phase.mvp-mode',
      'gsd-tools query phase.tdd-applicable',
      'gsd-tools query frontmatter.get',
      'gsd-tools query worktree.base-check',
    ].join('\n'),
  }], registered), [
    'tests/synthetic-query-contract.md: frontmatter.no-such-subcommand',
    'tests/synthetic-query-contract.md: worktree.no-such-subcommand',
    'tests/synthetic-query-contract.md: phase.plan-index',
  ]);
});

test('spaced router-owned subcommands reject frontmatter bogus without rejecting leaf arguments (control)', () => {
  const registered = runtimeRegisteredNames();
  assert.deepEqual(findUnregisteredQueries([{
    path: SYNTHETIC_PATH,
    content: [
      'gsd_run query frontmatter bogus',
      'gsd_run query worktree bogus',
      'gsd_run query state bogus',
      'gsd_run query frontmatter get file --field status',
      'gsd_run query resolve-model gsd-planner',
    ].join('\n'),
  }], registered), [
    'tests/synthetic-query-contract.md: frontmatter bogus',
    'tests/synthetic-query-contract.md: worktree bogus',
    'tests/synthetic-query-contract.md: state bogus',
  ]);
});

for (const [root, valid] of [
  ['package-legitimacy', 'check'], ['planning', 'inspect'],
  ['research-store', 'put'], ['review-lane', 'plan'],
]) {
  test(`the spaced-only ${root} router checks its subcommand (control)`, () => {
    const registered = runtimeRegisteredNames();
    assert.equal(isRegistered([root, 'bogus'], registered), false);
    assert.equal(isRegistered([root, valid], registered), true);
  });
}

for (const [label, invoker] of [
  ['node wrapper', 'node "$GSD_TOOLS"'],
  ['executable wrapper', '"$GSD_TOOLS"'],
  ['continuation before query', 'gsd_run \\\n  '],
]) {
  test(`query contracts recognize ${label}`, () => {
    const content = `RESULT=$(${invoker} query synthetic.unregistered)`;
    assert.deepEqual(findUnregisteredQueries([{ path: SYNTHETIC_PATH, content }], runtimeRegisteredNames()), [
      'tests/synthetic-query-contract.md: synthetic.unregistered',
    ]);
    assert.deepEqual(frontmatterCalls(`${invoker} query frontmatter.get "file with spaces" --field status`), [
      { planExpression: 'file with spaces', args: ['--field', 'status'], field: 'status' },
    ]);
  });
}

for (const [label, content] of [
  ['query name', 'gsd-tools query \\\n  synthetic.unregistered'],
  ['spaced subcommand', 'gsd_run query frontmatter \\\n  bogus'],
]) {
  test(`query contracts recognize a continued ${label}`, () => {
    const expected = label === 'query name' ? 'synthetic.unregistered' : 'frontmatter bogus';
    assert.deepEqual(findUnregisteredQueries([{ path: SYNTHETIC_PATH, content }], runtimeRegisteredNames()), [
      `tests/synthetic-query-contract.md: ${expected}`,
    ]);
  });
}

test('frontmatter argument validation follows line continuations', () => {
  assert.deepEqual(frontmatterCalls('gsd_run query frontmatter.get "file with spaces" \\\r\n  must_haves'), [
    { planExpression: 'file with spaces', args: ['must_haves'], field: 'must_haves' },
  ]);
});

for (const [label, content, expectedError] of [
  ['missing field', '---\nphase: 1\n---\n# Plan\n', 'Field not found'],
  ['missing file', null, 'File not found'],
  ['empty file', '', 'File not found'],
  ['invalid YAML', '---\nmust_haves: [\n---\n# Plan\n', 'Frontmatter is not parseable YAML — fix the syntax error in the frontmatter block'],
]) {
  test(`frontmatter guidance documents the exit-zero error for ${label}`, (t) => {
    const dir = createTempProject('agent-query-error-');
    t.after(() => cleanup(dir));
    const planPath = path.join(dir, 'PLAN.md');
    if (content !== null) fs.writeFileSync(planPath, content);
    const result = runGsdTools(['query', 'frontmatter.get', planPath, '--field', 'must_haves'], dir);
    assert.equal(result.exitCode, 0, result.error);
    assert.equal(JSON.parse(result.output).error, expectedError);
    const guidance = collectSection(fs.readFileSync(AGENT_PATH, 'utf8'), (heading) => heading.text === 'Step 3: Parse must_haves');
    assert.ok(guidance.body.includes(expectedError), `Step 3 must document ${expectedError}`);
  });
}

test('every documented frontmatter.get call accepts its argument form (control)', (t) => {
  const dir = createTempProject('agent-query-arguments-');
  t.after(() => cleanup(dir));
  const fixturePath = path.join(dir, 'fixture.md');
  fs.writeFileSync(fixturePath, '---\nstatus: complete\ndepends_on: []\nmust_haves: {}\nfiles_modified: []\n---\n');
  const failures = [];
  for (const root of DOCUMENTED_ROOTS) {
    for (const file of markdownFiles(path.join(ROOT, root))) {
      for (const call of frontmatterCalls(fs.readFileSync(file, 'utf8'))) {
        const result = runGsdTools(['query', 'frontmatter.get', fixturePath, ...call.args], dir);
        if (!result.success) failures.push(`${path.relative(ROOT, file).split(path.sep).join('/')}: ${call.args.join(' ')}: ${result.error}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('plan-checker frontmatter.get calls return must_haves and files_modified (control)', (t) => {
  const calls = frontmatterCalls(fs.readFileSync(AGENT_PATH, 'utf8'));
  assert.ok(calls.length > 0, 'expected documented frontmatter.get calls');

  const dir = createTempProject('agent-query-contract-');
  t.after(() => cleanup(dir));
  const planPath = path.join(dir, '.planning', 'phases', '01-test', '01-01-PLAN.md');
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  const expectedMustHaves = { truths: ['Fixture truth'], artifacts: [], key_links: [] };
  const expectedFiles = ['src/example.js'];
  fs.writeFileSync(planPath, [
    '---', 'phase: 1', 'plan: 1',
    'must_haves:', '  truths:', '    - Fixture truth', '  artifacts: []', '  key_links: []',
    'files_modified:', '  - src/example.js', '---', '# Fixture plan', '',
  ].join('\n'));

  for (const call of calls) {
    const result = runGsdTools(['query', 'frontmatter.get', planPath, ...call.args], dir);
    assert.equal(result.success, true, `${call.planExpression} ${call.args.join(' ')}: ${result.error}`);
    const parsed = JSON.parse(result.output);
    if (call.field === 'must_haves') assert.deepEqual(parsed.must_haves, expectedMustHaves);
    if (call.field === 'files_modified') assert.deepEqual(parsed.files_modified, expectedFiles);
  }
  const fields = new Set(calls.map((call) => call.field));
  assert.ok(fields.has('must_haves'), 'expected a documented must_haves query');
  assert.ok(fields.has('files_modified'), 'expected a documented files_modified query');
});

test('plan-checker verify.plan-structure fields match the runtime output (control)', (t) => {
  const step = collectSection(fs.readFileSync(AGENT_PATH, 'utf8'), (heading) => heading.text === 'Step 5: Validate Task Structure');
  assert.ok(step, 'plan-checker Step 5 must exist');
  const fields = [...step.body.matchAll(/^- `([\w]+)` — /gm)].map((match) => match[1]);
  assert.ok(fields.length > 0, 'Step 5 must document task output fields');
  const dir = createTempProject('agent-query-structure-');
  t.after(() => cleanup(dir));
  const planPath = path.join(dir, '.planning', 'phases', '01-test', '01-01-PLAN.md');
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(planPath, [
    '---', 'phase: 1', 'plan: 1', 'type: execute', 'wave: 1',
    'depends_on: []', 'files_modified: [src/example.js]', 'autonomous: true',
    'must_haves:', '  truths: [Fixture truth]', '  artifacts: []', '  key_links: []', '---',
    '# Plan', '', '<tasks>', '<task type="auto">', '<name>Add fixture</name>',
    '<files>src/example.js</files>', '<action>Add fixture behavior.</action>',
    '<verify>node --test</verify>', '<done>Fixture behavior exists.</done>',
    '</task>', '</tasks>', '',
  ].join('\n'));

  const result = runGsdTools(['query', 'verify.plan-structure', planPath], dir);
  assert.equal(result.success, true, result.error);
  const parsed = JSON.parse(result.output);
  assert.equal(parsed.task_count, 1);
  assert.ok(Array.isArray(parsed.tasks));
  for (const field of fields) {
    assert.ok(Object.hasOwn(parsed.tasks[0], field), `task output is missing ${field}`);
  }
});

/** Every path under dir mapped to its file bytes' sha256, or 'dir'. */
function treeSnapshot(dir) {
  const snapshot = new Map();
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const relative = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) { snapshot.set(relative, 'dir'); walk(full); }
      else snapshot.set(relative, require('node:crypto').createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  walk(dir);
  return snapshot;
}

function snapshotChanges(before, after) {
  const changes = [];
  for (const [file, hash] of after) if (before.get(file) !== hash) changes.push(`${before.has(file) ? 'changed' : 'added'} ${file}`);
  for (const file of before.keys()) if (!after.has(file)) changes.push(`removed ${file}`);
  return changes.sort();
}

let hostRouterProbes;
/** The probes loadHostRouterProbes ran in the file's before hook. */
function probeHostRouters() {
  assert.ok(hostRouterProbes, 'the router probes run in the before hook, ahead of every test');
  return hostRouterProbes;
}

async function loadHostRouterProbes() {
  const probes = new Map();
  const bareRoots = new Set(['state']); // Also exercise state's accepted default operation.
  for (const [name, verb] of documentedQueryNames(DOCUMENTED_ROOTS.flatMap((root) => markdownFiles(path.join(ROOT, root))))) {
    if (!verb && CLOSED_ROUTER_ROOTS.has(name)) bareRoots.add(name);
  }
  for (const root of CLOSED_ROUTER_ROOTS) {
    assert.ok(Object.hasOwn(runtime.HOST_COMMAND_ROUTERS, root), `closed router ${root} must exist`);
    const dir = createTempProject('agent-query-router-');
    try {
      // No ambient credentials or config homes: probes can only write fixtures. runGsdTools
      // spreads process.env under the env it is handed, so every ambient key is masked first;
      // isolatedEnv, built on an empty base, then supplies the home and nothing ambient.
      const env = Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined]));
      Object.assign(env, isolatedEnv({ home: dir, base: {}, path: process.env.PATH, override: {
        TMPDIR: fs.realpathSync(require('node:os').tmpdir()), GIT_CONFIG_NOSYSTEM: '1',
        SystemRoot: process.env.SystemRoot } }));
      const snapshot = treeSnapshot(dir);
      const bogus = await runGsdToolsAsync(['query', root, BOGUS_SUBCOMMAND], dir, env);
      const bare = bareRoots.has(root) ? await runGsdToolsAsync(['query', root], dir, env) : null;
      probes.set(root, { bogus, bare, sideEffects: snapshotChanges(snapshot, treeSnapshot(dir)) });
    } finally {
      cleanup(dir);
    }
  }
  hostRouterProbes = probes;
}

test('closed-router probes leave their scrubbed project unchanged (control)', () => {
  const probes = probeHostRouters();
  for (const root of CLOSED_ROUTER_ROOTS) assert.ok(Object.hasOwn(runtime.HOST_COMMAND_ROUTERS, root), `closed router ${root} must be a host router`);
  for (const [root, { sideEffects }] of probes) {
    assert.deepEqual(sideEffects, [], `probing ${root} changed its project`);
  }
});

test('a bare router call counts as accepted only when it exits zero or is a listed rejection (control)', () => {
  assert.equal(bareCallAccepted('loop', { exitCode: 0, error: '' }), true);
  for (const error of ['Usage: gsd-tools query loop <op>', 'Missing argument: phase', 'TypeError: crash', '']) {
    assert.equal(bareCallAccepted('loop', { exitCode: 1, error }), false, error);
  }
  assert.equal(bareCallAccepted('loop', { exitCode: 1, error: 'Unknown loop subcommand: x' }), false);
  assert.equal(bareCallAccepted('loop', null), false);
  // The one listed rejection: sync-skills.md names the family in prose; its real calls pass a runtime.
  const usage = 'Usage: gsd-tools query skills-root <runtime>';
  assert.equal(bareCallAccepted('skills-root', { exitCode: 1, error: usage }), true);
  assert.equal(bareCallAccepted('skills-root', { exitCode: 1, error: 'TypeError: crash' }), false);
  assert.equal(bareCallAccepted('skills-root', { exitCode: 1, error: `${usage} extra` }), false);
  assert.equal(bareCallAccepted('loop', { exitCode: 1, error: usage }), false);
});

for (const root of CLOSED_ROUTER_ROOTS) {
  test(`router ${root}: bogus dispatch name agrees with the runtime (control)`, () => {
    const result = probeHostRouters().get(root).bogus;
    const rejected = /Unknown.*(?:subcommand|workflow|scaffold type|runtime)|Usage: review-lane </i.test(result.error || '');
    assert.equal(rejected, true, `closed router ${root} must reject unknown dispatch: ${result.error}`);
    assert.equal(isRegistered([root, BOGUS_SUBCOMMAND], runtimeRegisteredNames()), false, result.error);
  });
}

test('bare query state remains registered when its default runtime operation succeeds (control)', () => {
  assert.equal(probeHostRouters().get('state').bare.exitCode, 0);
  assert.equal(isRegistered(['state'], runtimeRegisteredNames()), true);
});

for (const [label, content] of [
  ['negated if', 'if ! gsd_run query synthetic.unregistered; then :; fi'],
  ['negation', '! gsd_run query synthetic.unregistered'],
  ['assignment prefix', 'NAME=value gsd_run query synthetic.unregistered'],
  ['quoted assignment prefix', 'NAME="a b" gsd_run query synthetic.unregistered'],
  ['env prefix', 'env NAME=value gsd_run query synthetic.unregistered'],
  ['env options', 'env -i -u NAME OTHER=value gsd_run query synthetic.unregistered'],
  ['cwd equals', 'gsd_run --cwd=/tmp query synthetic.unregistered'],
  ['quoted cwd equals', 'gsd_run --cwd="path with spaces" query synthetic.unregistered'],
  ['braced node variable', 'node "${GSD_TOOLS}" query synthetic.unregistered'],
  ['unquoted node variable', 'node $GSD_TOOLS query synthetic.unregistered'],
  ['literal node path', 'node ~/.claude/gsd-core/bin/gsd-tools.cjs query synthetic.unregistered'],
  ['quoted literal node path', 'node "$HOME/.claude/gsd-core/bin/gsd-tools.cjs" query synthetic.unregistered'],
  ['braced executable variable', '"${GSD_TOOLS}" query synthetic.unregistered'],
  ['brace group', '{ gsd_run query synthetic.unregistered; }'],
  ['subshell group', '(gsd_run query synthetic.unregistered)'],
  ['time prefix', 'time gsd_run query synthetic.unregistered'],
]) {
  test(`shell parser recognizes ${label}`, () => {
    assert.deepEqual(queryNames(content), [['synthetic.unregistered']]);
  });
}

for (const [label, content, expected] of [
  ['descriptor duplication', 'gsd_run query state.load 2>&1', [['state.load']]],
  ['raw flag', 'gsd_run query state.load --raw', [['state.load']]],
  ['global flag before subcommand', 'gsd_run query frontmatter --raw get file', [['frontmatter', 'get']]],
  ['bare root redirect', 'gsd_run query state 2>/dev/null', [['state']]],
]) {
  test(`shell parser separates ${label} from command names`, () => assert.deepEqual(queryNames(content), expected));
}

for (const [label, content, expected] of [
  ['spaced get', 'gsd_run query frontmatter get "$P" must_haves', { planExpression: '$P', args: ['must_haves'], field: 'must_haves' }],
  ['stderr redirect', 'X=$(gsd_run query frontmatter.get "$P" --field status 2>/dev/null)', { planExpression: '$P', args: ['--field', 'status'], field: 'status' }],
  ['fd duplication', 'gsd_run query frontmatter get "$P" --field status 2>&1', { planExpression: '$P', args: ['--field', 'status'], field: 'status' }],
  ['nested substitution', 'gsd_run query frontmatter.get "$(dirname "$PLAN")/x.md" --field status', { planExpression: '$(dirname "$PLAN")/x.md', args: ['--field', 'status'], field: 'status' }],
  ['field equals', 'gsd_run query frontmatter.get "$P" --field=must_haves', { planExpression: '$P', args: ['--field=must_haves'], field: 'must_haves' }],
  ['trailing comment', 'gsd_run query frontmatter.get "$P" --field status # note', { planExpression: '$P', args: ['--field', 'status'], field: 'status' }],
  ['single-quoted newline', "gsd_run query frontmatter.get 'file\\\nname' --field status", { planExpression: 'file\\\nname', args: ['--field', 'status'], field: 'status' }],
  // post-wave-requirements.md (#6102): the #4772 --ws expansion holds a space and is not the plan path.
  ['workstream forwarding', 'gsd_run query frontmatter.get ${GSD_WS:+--ws=${GSD_WS##* }} "${PLAN_PATH}" requirements', { planExpression: '${PLAN_PATH}', args: ['requirements'], field: 'requirements' }],
  ['workstream forwarding after the file', 'gsd_run query frontmatter.get "$P" ${GSD_WS:+--ws=${GSD_WS##* }} --field status', { planExpression: '$P', args: ['${GSD_WS:+--ws=${GSD_WS##* }}', '--field', 'status'], field: 'status' }],
]) {
  test(`frontmatter parser preserves argv for ${label}`, () => assert.deepEqual(frontmatterCalls(content), [expected]));
}

test('a spaced positional frontmatter field reads the same value as --field at runtime (#6087) (control)', (t) => {
  const calls = frontmatterCalls('gsd_run query frontmatter get "$P" must_haves');
  assert.equal(calls.length, 1);
  const dir = createTempProject('agent-query-spaced-');
  t.after(() => cleanup(dir));
  const fixture = path.join(dir, 'PLAN.md');
  fs.writeFileSync(fixture, '---\nmust_haves:\n  truths: [a]\n---\n');
  const positional = runGsdTools(['query', 'frontmatter.get', fixture, ...calls[0].args], dir);
  const flagged = runGsdTools(['query', 'frontmatter.get', fixture, '--field', calls[0].field], dir);
  assert.equal(positional.success, true, positional.error);
  assert.equal(flagged.success, true, flagged.error);
  assert.deepEqual(JSON.parse(positional.output), JSON.parse(flagged.output));
  assert.deepEqual(JSON.parse(positional.output), { must_haves: { truths: ['a'] } });
});

test('quoted heredoc content is data rather than executable query calls', () => {
  assert.deepEqual(queryNames("cat <<'EOF'\ngsd_run query synthetic.unregistered\nEOF\n"), []);
});

test('Markdown prose quotes do not hide inline shell examples', () => {
  assert.deepEqual(queryNames("Planner's `gsd_run query synthetic.unregistered` example."), [['synthetic.unregistered']]);
});

test('Markdown prose quotes do not spill into fenced shell blocks', () => {
  assert.deepEqual(queryNames("A task's contract.\n```bash\ngsd_run query synthetic.unregistered\n```\n"), [['synthetic.unregistered']]);
});

test('frontmatter argv retains a documented trailing raw flag', () => {
  assert.deepEqual(frontmatterCalls('gsd_run query frontmatter.get file --field status --raw'), [
    { planExpression: 'file', args: ['--field', 'status', '--raw'], field: 'status' },
  ]);
});
