'use strict';

// allow-test-rule: source-text-is-the-product see #6921 — an installed agent body IS the
// subagent's system prompt, so these rows read the bytes a real install wrote.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runGit, runNode } = require('./helpers/process-seam.cjs');
const { cleanup, parseFrontmatter } = require('./helpers.cjs');
const { RUNTIME_META, installerEnv, walk } = require('./helpers/install-shared.cjs');
const { buildOverlayRepo } = require('./helpers/overlay-repo.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');
const { stageAgentsForRuntimeWithConverter } = require('../gsd-core/bin/lib/install-profiles.cjs');
const { buildPluginRefCommit } = require('../scripts/publish-plugin-ref.cjs');

const REPO_ROOT = path.join(__dirname, '..');
const BOUNDARY = 'gsd-core/references/untrusted-input-boundary.md';
const TAXONOMY = 'references/debugger-bug-taxonomy.md';
const STANDALONE = /^[ \t]*@\S*gsd-core\/references\/\S+\.md[ \t]*$/;

const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

function install(repoRoot, runtime, scope, root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6921-'))) {
  const args = ['--preserve-symlinks', '--preserve-symlinks-main', path.join(repoRoot, 'bin', 'install.js'), `--${runtime}`];
  if (scope === 'global') args.push('--global', '--config-dir', root);
  else args.push('--local');
  const result = runNode(args, { cwd: root, env: installerEnv(isolatedEnv({ home: root })), timeoutMs: INSTALL_TIMEOUT_MS });
  return { root, status: result.exitCode, output: `${result.stdout}\n${result.stderr}` };
}

function installedAgents(root, scope) {
  const dir = scope === 'global' ? path.join(root, 'agents') : path.join(root, '.claude', 'agents');
  const out = new Map();
  for (const name of fs.readdirSync(dir).filter((f) => f.startsWith('gsd-') && f.endsWith('.md'))) {
    out.set(name, fs.readFileSync(path.join(dir, name), 'utf8'));
  }
  return out;
}

function unfencedIncludes(content) {
  const lines = content.split(/\r?\n/);
  const fenced = new Set();
  for (const b of scanFencedBlocks(lines)) {
    for (let i = b.openLineIdx; i <= (b.closeLineIdx === -1 ? lines.length - 1 : b.closeLineIdx); i++) fenced.add(i);
  }
  return lines.filter((line, i) => !fenced.has(i) && STANDALONE.test(line));
}

const count = (text, needle) => text.split(needle).length - 1;

describe('#6921: installed Claude agents hold the text they refer to', () => {
  const roots = [];
  const installs = {};
  before(() => {
    for (const scope of ['global', 'local']) {
      const run = install(REPO_ROOT, 'claude', scope);
      roots.push(run.root);
      assert.equal(run.status, 0, run.output);
      installs[scope] = { root: run.root, agents: installedAgents(run.root, scope) };
    }
  });
  after(() => roots.forEach((root) => cleanup(root)));

  test('row 1 — every agent that names the input boundary carries its text', () => {
    const names = fs.readdirSync(path.join(REPO_ROOT, 'agents'))
      .filter((f) => f.endsWith('.md') && !f.endsWith('.compact.md'))
      .filter((f) => unfencedIncludes(readRepo(`agents/${f}`)).some((l) => l.includes('untrusted-input-boundary.md')));
    assert.ok(names.length >= 10, `expected the ten boundary agents, got ${names.length}`);
    const boundary = readRepo(BOUNDARY).split(/\r?\n/).filter((l) => l.trim() && !l.includes('.claude') && !l.includes('/gsd:'));
    for (const scope of ['global', 'local']) {
      for (const name of names) {
        const body = installs[scope].agents.get(name);
        const missing = boundary.filter((l) => !body.includes(l));
        assert.deepEqual(missing, [], `${scope}/${name} lacks boundary text`);
      }
    }
  });

  test('row 2 — no installed agent keeps a standalone reference include', () => {
    for (const scope of ['global', 'local']) {
      for (const [name, body] of installs[scope].agents) {
        assert.deepEqual(unfencedIncludes(body), [], `${scope}/${name}`);
      }
    }
  });

  test('row 6 — a reference named twice is embedded once', () => {
    const body = installs.global.agents.get('gsd-debugger.md');
    assert.equal(count(body, `<!-- gsd-core/${TAXONOMY} -->`), 1);
    assert.equal(count(body, `(gsd-core/${TAXONOMY} is included above.)`), 1);
  });

  test('row 10 — an update over an install made with the flag off embeds the text', () => {
    const registry = 'gsd-core/bin/lib/capability-registry.cjs';
    const off = readRepo(registry).replaceAll('"embedsAgentReferences": true', '"embedsAgentReferences": false');
    const overlay = buildOverlayRepo({ [registry]: off });
    roots.push(overlay);
    const { root } = installs.global;
    const old = install(overlay, 'claude', 'global', root);
    assert.equal(old.status, 0, old.output);
    assert.notDeepEqual(unfencedIncludes(installedAgents(root, 'global').get('gsd-doc-classifier.md')), []);
    const update = install(REPO_ROOT, 'claude', 'global', root);
    assert.equal(update.status, 0, update.output);
    assert.deepEqual(installedAgents(root, 'global'), installs.global.agents);
  });

  test('row 12 — restaging from the installed corpus keeps the embedded text', () => {
    const { root } = installs.global;
    const staged = stageAgentsForRuntimeWithConverter(path.join(root, 'gsd-core', 'agents'),
      { skills: '*', agents: new Set() }, (content) => content, true,
      { runtime: 'claude', pathPrefix: `${root.replaceAll('\\', '/')}/`, attribution: undefined });
    roots.push(staged);
    const body = fs.readFileSync(path.join(staged, 'gsd-doc-classifier.md'), 'utf8');
    assert.ok(body.includes('<!-- gsd-core/references/untrusted-input-boundary.md -->'));
    assert.deepEqual(unfencedIncludes(body), []);
  });

  test('row 9 — no other runtime gets the embed marker (checks the marker only, not bytes)', () => {
    for (const runtime of Object.keys(RUNTIME_META).filter((r) => r !== 'claude')) {
      const run = install(REPO_ROOT, runtime, 'global');
      roots.push(run.root);
      assert.equal(run.status, 0, `${runtime}: ${run.output}`);
      const embedded = walk(run.root).filter((file) => /[\\/]agents[\\/]/.test(file)
        && fs.readFileSync(file, 'utf8').includes('<!-- gsd-core/references/'));
      assert.deepEqual(embedded, [], runtime);
    }
  });
});

describe('#6921: what gets embedded, and when the install stops', () => {
  const PROBE = 'agents/gsd-codebase-mapper.md';
  const FIRST = 'gsd-core/references/tdd.md';
  const SECOND = 'gsd-core/references/verification-patterns.md';
  const include = (rel) => `@~/.claude/${rel}`;
  const PATH_SENTINEL = '~/.claude/gsd-core/bin/probe-6921';
  const FENCED = ['```text', include(SECOND), '```'].join('\n');
  const MID_LINE = `Mid line: ${include(SECOND)}`;
  const TRAILING = `${include(SECOND)} followed by prose`;

  const roots = [];
  after(() => roots.forEach((root) => cleanup(root)));

  function installOverlay(overrides) {
    const overlay = buildOverlayRepo(overrides);
    roots.push(overlay);
    const run = install(overlay, 'claude', 'global');
    roots.push(run.root);
    return run;
  }

  test('rows 4, 5, 7, 11 — nested text is embedded, rewritten and kept well formed', () => {
    const run = installOverlay({
      [PROBE]: [readRepo(PROBE), include(FIRST), '', FENCED, '', MID_LINE, TRAILING, `Own path: ${PATH_SENTINEL}`, ''].join('\n'),
      [FIRST]: ['---', 'zz-front: 6921', '---', '<!-- gsd:section id="zz-6921" when="always" -->', 'FIRST-BODY-6921',
        '<!-- /gsd:section -->', `Embedded path: ${PATH_SENTINEL}`, include(SECOND), ''].join('\n'),
      [SECOND]: ['SECOND-BODY-6921', include(FIRST), ''].join('\n'),
    });
    assert.equal(run.status, 0, run.output);
    const body = installedAgents(run.root, 'global').get('gsd-codebase-mapper.md');

    assert.equal(count(body, 'FIRST-BODY-6921'), 1);
    assert.equal(count(body, 'SECOND-BODY-6921'), 1);
    assert.equal(count(body, `(${FIRST} is included above.)`), 1, 'the cycle ends at a pointer');

    const own = /^Own path: (.*)$/m.exec(body)[1];
    assert.notEqual(own, PATH_SENTINEL);
    assert.equal(/^Embedded path: (.*)$/m.exec(body)[1], own);

    // The agent has ```text blocks of its own, so match the probe's whole block.
    assert.match(body, /^```text\r?\n@\S*verification-patterns\.md\r?\n```$/m);
    assert.match(body, /^Mid line: @\S*verification-patterns\.md$/m);
    assert.match(body, /^@\S*verification-patterns\.md followed by prose$/m);

    assert.equal(parseFrontmatter(body).name, 'gsd-codebase-mapper');
    assert.ok(!body.includes('zz-front'));
    assert.ok(!body.includes('gsd:section'));
    assert.ok(scanFencedBlocks(splitLines(body)).every((b) => b.closeLineIdx !== -1));
  });

  test('row 3 — a fenced reference line stays a line', () => {
    const planner = 'agents/gsd-planner.md';
    const anchor = /^@\S*gsd-core\/workflows\/execute-plan\.md$/m;
    const run = installOverlay({ [planner]: readRepo(planner).replace(anchor, (line) => `${line}\n${include(SECOND)}`) });
    assert.equal(run.status, 0, run.output);
    const body = installedAgents(run.root, 'global').get('gsd-planner.md');
    assert.match(body, /^@\S*workflows\/execute-plan\.md\r?\n@\S*references\/verification-patterns\.md$/m);
    assert.equal(count(body, `<!-- ${SECOND} -->`), 0);
  });

  test('row 14 — a reference path with ".." stops the install', () => {
    const run = installOverlay({ [PROBE]: `${readRepo(PROBE)}\n${include('gsd-core/references/../VERSION.md')}\n` });
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /gsd-codebase-mapper\.md.*contains "\.\."/);
  });

  test('row 8 — a missing referenced file stops the install and names agent and file', () => {
    const run = installOverlay({ [PROBE]: `${readRepo(PROBE)}\n${include('gsd-core/references/absent-6921.md')}\n` });
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /gsd-codebase-mapper\.md.*absent-6921\.md/);
  });
});

describe('#6921: the published plugin tree', () => {
  let root;
  before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6921-plugin-')); });
  after(() => cleanup(root));

  test('row 13 — agents/ is staged with the text embedded and the checkout is left alone', () => {
    const git = (...args) => {
      const r = runGit(['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
      assert.equal(r.exitCode, 0, `git ${args.join(' ')}: ${r.stderr}`);
      return String(r.stdout);
    };
    for (const dir of ['agents', 'gsd-core/references']) {
      fs.cpSync(path.join(REPO_ROOT, dir), path.join(root, dir), { recursive: true });
    }
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'source');
    fs.mkdirSync(path.join(root, 'gsd-core', 'bin', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(root, 'gsd-core', 'bin', 'lib', 'cli-exit.cjs'), '');
    const built = buildPluginRefCommit({ root, source: 'HEAD' });
    assert.equal(built.ok, true, built.error);
    for (const name of fs.readdirSync(path.join(root, 'agents'))) {
      assert.deepEqual(unfencedIncludes(git('show', `${built.commit}:agents/${name}`)), [], name);
    }
    const boundary = readRepo(BOUNDARY).split(/\r?\n/).filter((l) => l.trim());
    const classifier = git('show', `${built.commit}:agents/gsd-doc-classifier.md`);
    assert.deepEqual(boundary.filter((l) => !classifier.includes(l)), []);
    assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');
  });
});
