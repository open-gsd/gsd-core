'use strict';

// #7650: the release promotes a commit with a green Tests run instead of
// re-running the suite. These pin what counts as that evidence.

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');

const { VERDICT, bookkeepingDelta, resolveReleaseVerdict, makeGit, main } = require('../scripts/release-verdict.cjs');
const { runGit, runNode, requireExited, assertSeamExit } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'release-verdict.cjs');
const REGISTRY = 'gsd-core/bin/lib/capability-registry.cjs';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** Every file a version stamp touches, at version `v`. */
function stamped(v, { depVersion = '1.0.0' } = {}) {
  return {
    'package.json': json({ name: 'p', version: v, dependencies: { dep: '1.0.0' } }),
    'package-lock.json': json({
      name: 'p',
      version: v,
      packages: { '': { name: 'p', version: v }, 'node_modules/dep': { version: depVersion } },
    }),
    '.claude-plugin/plugin.json': json({ name: 'p', version: v }),
    '.claude-plugin/marketplace.json': json({ plugins: [{ name: 'p', version: v }] }),
    'vscode/package.json': json({ name: 'v', version: v }),
    'capabilities/a/capability.json': json({ id: 'a', version: v }),
    [REGISTRY]: `module.exports = {\n  "a": { "id": "a",\n  "version": "${v}" },\n};\n`,
  };
}

const PLAIN_FILES = {
  'src/foo.cts': 'export const a = 1;\nexport const b = 2;\n',
  'README.md': '# p\n\ntext\n',
  '.changeset/one.md': 'one\n',
  '.changeset/two.md': 'two\n',
  'CHANGELOG.md': '# Changelog\n',
};

function createRepo() {
  const dir = createTempDir('gsd-7650-');
  const git = (...args) => {
    const r = requireExited(runGit([
      '-c', 'user.email=t@example.com', '-c', 'user.name=t',
      '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
    ], { cwd: dir }), `git ${args[0]}`);
    assertSeamExit(assert, r, 0, `git ${args.join(' ')}`);
    return r.stdout.trim();
  };
  const write = (files) => {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      if (content === null) {
        fs.unlinkSync(abs);
        continue;
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
  };
  const commit = (files, { staged } = {}) => {
    write(files);
    git('add', '-A');
    if (staged) staged(git);
    git('commit', '-q', '--allow-empty', '-m', 'c');
    return git('rev-parse', 'HEAD');
  };
  /** A commit on a fresh branch from `from`. */
  const on = (from, files, options) => {
    git('checkout', '-q', '-f', '--detach', from);
    return commit(files, options);
  };
  git('init', '-q');
  const root = commit({ ...stamped('1.0.0'), ...PLAIN_FILES });
  return { dir, git, commit, on, root, run: makeGit(dir) };
}

let nextRunId = 1;
function testsRun(sha, overrides = {}) {
  const id = nextRunId++;
  return {
    id,
    head_sha: sha,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-01-01T00:00:00Z',
    html_url: `https://example.test/runs/${id}`,
    ...overrides,
  };
}

/** fetchRuns over a fixed list; the API's head_sha filter narrows total_count too. */
const runsFor = (...runs) => async (sha) => {
  const matching = runs.filter((r) => r.head_sha === sha);
  return { total_count: matching.length, workflow_runs: matching };
};

function sink() {
  return { buf: '', write(s) { this.buf += s; } };
}

describe('#7650: release verdict', () => {
  let repo;
  let green;
  let bump;

  before(() => {
    repo = createRepo();
    green = repo.root;
    bump = repo.on(green, stamped('1.1.0'));
  });
  after(() => cleanup(repo.dir));

  const verdictOf = (head, fetchRuns) => resolveReleaseVerdict({ head, git: repo.run, fetchRuns });
  const offendersOf = (head, base = green) => bookkeepingDelta({ base, head, git: repo.run }).offenders;

  test('a version bump on a green parent is GREEN and names that parent', async () => {
    const evidence = testsRun(green);
    const result = await verdictOf(bump, runsFor(evidence));
    assert.deepEqual(result, {
      ok: true,
      verdict: VERDICT.GREEN,
      headSha: bump,
      testedSha: green,
      run: evidence,
      reason: result.reason,
    });
  });

  test('an rc chain walks back to the green commit', async () => {
    const final = repo.on(green, stamped('1.1.0'));
    const rc = repo.commit(stamped('1.1.0-rc.1'));
    const result = await verdictOf(rc, runsFor(testsRun(green)));
    assert.equal(result.verdict, VERDICT.GREEN);
    assert.equal(result.testedSha, green);
    assert.notEqual(rc, final);
  });

  test('a finalize re-run with CHANGELOG edited and changesets deleted is GREEN', async () => {
    const head = repo.on(bump, {
      'CHANGELOG.md': '# Changelog\n\n## 1.1.0\n',
      '.changeset/one.md': null,
      '.changeset/two.md': null,
    });
    const result = await verdictOf(head, runsFor(testsRun(green)));
    assert.equal(result.verdict, VERDICT.GREEN);
    assert.equal(result.testedSha, green);
  });

  test('deleting .changeset/README.md or an unconsumed fragment is refused', () => {
    const withReadme = repo.on(green, { '.changeset/README.md': '# Changesets\n' });
    const droppedReadme = repo.on(withReadme, { '.changeset/README.md': null });
    assert.deepEqual(offendersOf(droppedReadme, withReadme), ['D .changeset/README.md']);

    const droppedFragment = repo.on(green, { '.changeset/one.md': null });
    assert.deepEqual(offendersOf(droppedFragment), ['D .changeset/one.md']);
  });

  test('a head that is itself green is GREEN (hotfix)', async () => {
    const head = repo.on(green, { 'src/foo.cts': 'export const a = 3;\n' });
    const result = await verdictOf(head, runsFor(testsRun(head, { event: 'workflow_dispatch' })));
    assert.equal(result.verdict, VERDICT.GREEN);
    assert.equal(result.testedSha, head);
  });

  test('a source change on top of a green commit is refused and named', async () => {
    const head = repo.on(bump, { 'src/foo.cts': 'export const a = 3;\n' });
    const result = await verdictOf(head, runsFor(testsRun(green)));
    assert.equal(result.verdict, VERDICT.NO_EVIDENCE);
    assert.equal(result.ok, false);
    assert.equal(result.testedSha, null);
    assert.ok(result.reason.includes(bump), result.reason);
    assert.ok(result.reason.includes('M src/foo.cts'), result.reason);
  });

  test('history with no Tests run at all is NO_EVIDENCE', async () => {
    const result = await verdictOf(bump, runsFor());
    assert.equal(result.verdict, VERDICT.NO_EVIDENCE);
  });

  test('a lockfile dependency version that moves from->to is refused', () => {
    const head = repo.on(green, stamped('1.1.0', { depVersion: '1.1.0' }));
    assert.deepEqual(offendersOf(head), ['M package-lock.json']);
  });

  test('a JSON reformat plus the stamp is accepted', () => {
    const head = repo.on(green, {
      ...stamped('1.1.0'),
      '.claude-plugin/plugin.json': '{"name":"p","version":"1.1.0"}',
    });
    assert.deepEqual(offendersOf(head), []);
  });

  test('a manifest with any other value, reordered keys or bad JSON is refused', () => {
    const head = repo.on(green, {
      ...stamped('1.1.0'),
      'package.json': json({ name: 'p', version: '1.1.0', dependencies: { dep: '2.0.0' } }),
      '.claude-plugin/plugin.json': json({ version: '1.1.0', name: 'p' }),
      'vscode/package.json': '{',
      'capabilities/a/capability.json': json({ id: 'a', version: '9.9.9' }),
      [REGISTRY]: `${stamped('1.1.0')[REGISTRY]}process.exit(0);\n`,
    });
    assert.deepEqual(offendersOf(head), [
      'M .claude-plugin/plugin.json',
      'M capabilities/a/capability.json',
      `M ${REGISTRY}`,
      'M package.json',
      'M vscode/package.json',
    ]);
  });

  test('a duplicate key the parsed document hides is refused', () => {
    const plugin = '.claude-plugin/plugin.json';
    const added = repo.on(green, { ...stamped('1.1.0'), [plugin]: '{"name":"evil","name":"p","version":"1.1.0"}' });
    assert.deepEqual(offendersOf(added), [`M ${plugin}`]);

    const base = repo.on(green, { [plugin]: '{"name":"first","name":"p","version":"1.0.0"}' });
    const changed = repo.on(base, { ...stamped('1.1.0'), [plugin]: '{"name":"evil","name":"p","version":"1.1.0"}' });
    assert.deepEqual(offendersOf(changed, base), [`M ${plugin}`]);
    const kept = repo.on(base, { ...stamped('1.1.0'), [plugin]: '{ "name": "first", "name": "p",\n"version": "1.1.0" }' });
    assert.deepEqual(offendersOf(kept, base), []);
  });

  test('without a version change no manifest may differ', () => {
    const head = repo.on(green, {
      'CHANGELOG.md': '# Changelog\n\nmore\n',
      '.claude-plugin/plugin.json': '{"name":"p","version":"1.0.0"}',
    });
    assert.deepEqual(offendersOf(head), ['M .claude-plugin/plugin.json']);
  });

  test('mode changes, added and renamed files and odd changesets are refused', () => {
    const nested = repo.on(green, { '.changeset/x/y.md': 'nested\n' });
    const head = repo.on(nested, {
      'src/new.cts': 'x\n',
      '.changeset/three.md': 'three\n',
      '.changeset/x/y.md': null,
      'README.md': null,
      'notes/README.md': PLAIN_FILES['README.md'],
    }, { staged: (git) => git('update-index', '--chmod=+x', 'src/foo.cts') });
    assert.deepEqual(offendersOf(head, nested), [
      'A .changeset/three.md',
      'D .changeset/x/y.md',
      'D README.md',
      'A notes/README.md',
      'M src/foo.cts',
      'A src/new.cts',
    ]);
  });

  test('the newest run on a commit decides, whatever its outcome', async () => {
    const later = { created_at: '2026-01-02T00:00:00Z' };
    const cases = [
      [{ conclusion: 'failure' }, VERDICT.RED],
      // GitHub reports `cancelled` for runs whose lanes failed, too.
      [{ conclusion: 'cancelled' }, VERDICT.RED],
      [{ conclusion: 'timed_out' }, VERDICT.RED],
      [{ status: 'in_progress', conclusion: null }, VERDICT.IN_FLIGHT],
      [{ status: 'queued', conclusion: null }, VERDICT.IN_FLIGHT],
    ];
    for (const [overrides, expected] of cases) {
      const newest = testsRun(green, { ...later, ...overrides });
      // Listed oldest first: order in the payload must not matter.
      const result = await verdictOf(bump, runsFor(testsRun(green), newest));
      assert.equal(result.verdict, expected, JSON.stringify(overrides));
      assert.equal(result.ok, false);
      assert.equal(result.run, newest);
    }
  });

  test('equal creation times are broken by run id', async () => {
    const red = testsRun(green, { conclusion: 'failure' });
    const rerun = testsRun(green);
    assert.equal((await verdictOf(bump, runsFor(rerun, red))).verdict, VERDICT.GREEN);
  });

  test('pull_request runs and runs for another head_sha are ignored', async () => {
    const onlyPr = runsFor(testsRun(green, { event: 'pull_request' }));
    assert.equal((await verdictOf(bump, onlyPr)).verdict, VERDICT.NO_EVIDENCE);
    const foreign = async () => ({ total_count: 1, workflow_runs: [testsRun('f'.repeat(40))] });
    assert.equal((await verdictOf(bump, foreign)).verdict, VERDICT.NO_EVIDENCE);
  });

  test('a red commit is not skipped for an older green one', async () => {
    const result = await verdictOf(bump, runsFor(testsRun(green), testsRun(bump, { conclusion: 'failure' })));
    assert.equal(result.verdict, VERDICT.RED);
    assert.equal(result.testedSha, bump);
  });

  test('API and ref failures are UNREADABLE', async () => {
    const fetches = [
      async () => { throw new Error('GitHub API responded 502'); },
      async () => null,
      async () => ({ workflow_runs: 'no' }),
      async () => ({ workflow_runs: [{}] }),
      // A truncated page with nothing usable in it.
      async () => ({ total_count: 101, workflow_runs: [testsRun(bump, { event: 'pull_request' })] }),
    ];
    for (const fetchRuns of fetches) {
      const result = await verdictOf(bump, fetchRuns);
      assert.equal(result.verdict, VERDICT.UNREADABLE);
      assert.equal(result.ok, false);
    }
    for (const head of ['no-such-ref', '-n', 'a b']) {
      assert.equal((await verdictOf(head, runsFor())).verdict, VERDICT.UNREADABLE, head);
    }
  });

  test('main: GREEN exits 0 and writes the head sha to GITHUB_OUTPUT', async () => {
    const output = path.join(repo.dir, '.git', 'gh-output');
    const summary = path.join(repo.dir, '.git', 'gh-summary');
    const stdout = sink();
    const stderr = sink();
    const code = await main(['--head', bump], {
      git: repo.run,
      fetchRuns: runsFor(testsRun(green)),
      env: { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      stdout,
      stderr,
    });
    assert.equal(code, 0);
    assert.equal(stderr.buf, '');
    assert.equal(JSON.parse(stdout.buf).testedSha, green);
    assert.equal(fs.readFileSync(output, 'utf8'), `sha=${bump}\n`);
    assert.ok(fs.readFileSync(summary, 'utf8').includes(VERDICT.GREEN));
  });

  test('main: a failed verdict exits 1, writes no sha and says what to do', async () => {
    repo.git('update-ref', 'refs/remotes/origin/release/1.1.0', bump);
    const output = path.join(repo.dir, '.git', 'gh-output-red');
    const startsTests = 'gh workflow run test.yml --repo o/r --ref release/1.1.0`';
    const failure = async (fetchRuns, head = 'refs/remotes/origin/release/1.1.0') => {
      const stderr = sink();
      const code = await main(['--head', head], {
        git: repo.run,
        fetchRuns,
        env: { GITHUB_OUTPUT: output, GITHUB_REPOSITORY: 'o/r' },
        stdout: sink(),
        stderr,
      });
      assert.equal(code, 1);
      assert.ok(stderr.buf.startsWith('::error::'), stderr.buf);
      return stderr.buf;
    };
    const red = testsRun(green, { conclusion: 'failure' });
    const redMessage = await failure(runsFor(red));
    assert.ok(redMessage.includes(red.html_url), redMessage);
    assert.ok(redMessage.includes('push the fix to release/1.1.0,'), redMessage);
    assert.ok(redMessage.includes('pull request with it to next.'), redMessage);
    const cancelled = testsRun(green, { conclusion: 'cancelled', created_at: '2026-01-02T00:00:00Z' });
    // An older green run does not outrank it.
    const cancelledMessage = await failure(runsFor(testsRun(green), cancelled));
    assert.ok(cancelledMessage.includes(cancelled.html_url), cancelledMessage);
    assert.ok(cancelledMessage.includes('may contain failed jobs'), cancelledMessage);
    assert.ok(cancelledMessage.includes(startsTests), cancelledMessage);
    const running = testsRun(green, { status: 'in_progress', conclusion: null });
    const runningMessage = await failure(runsFor(running));
    assert.ok(runningMessage.includes(running.html_url), runningMessage);
    const missing = await failure(runsFor());
    assert.ok(missing.includes(bump), missing);
    assert.ok(missing.includes(startsTests), missing);
    for (const head of ['origin/release/1.1.0', 'release/1.1.0']) {
      repo.git('update-ref', 'refs/heads/release/1.1.0', bump);
      const message = await failure(runsFor(), head);
      assert.ok(message.includes(startsTests), message);
    }
    assert.equal(fs.existsSync(output), false);
  });
});

describe('#7650: release verdict CLI surface', () => {
  test('a file name cannot start a workflow command', async (t) => {
    const dir = createTempDir('gsd-7650-summary-');
    t.after(() => cleanup(dir));
    const summary = path.join(dir, 'summary');
    const sha = 'a'.repeat(40);
    const parent = 'b'.repeat(40);
    const oid = 'c'.repeat(40);
    const git = (args) => {
      if (args[0] === 'rev-parse') return `${sha}\n`;
      if (args[0] === 'rev-list') return `${sha}\n${parent}\n`;
      return `:100644 100644 ${oid} ${oid} M\0x%0A\n::set-output name=sha::evil\r\n##[error]###[x.cts\0`;
    };
    const stdout = sink();
    const stderr = sink();
    const env = { GITHUB_STEP_SUMMARY: summary };
    const code = await main(['--head', 'x'], { git, fetchRuns: runsFor(), env, stdout, stderr });
    assert.equal(code, 1);
    for (const stream of [stdout.buf, stderr.buf, fs.readFileSync(summary, 'utf8')]) {
      assert.equal(stream.split(/[\r\n]+/).filter(Boolean).length, 1, stream);
      assert.equal(stream.includes('##['), false, stream);
      assert.ok(stream.includes('##?[error]'), stream);
    }
    assert.ok(stderr.buf.includes('x%250A?::set-output'), stderr.buf);
  });

  test('bad arguments exit 1', async () => {
    for (const argv of [[], ['--head'], ['--head', '-x'], ['--head', 'a b'], ['--head', 'a', 'b'], ['--ref', 'a']]) {
      const stderr = sink();
      assert.equal(await main(argv, { env: {}, stdout: sink(), stderr }), 1, JSON.stringify(argv));
      assert.ok(stderr.buf.startsWith('::error::'));
    }
  });

  test('the script exits 1 for a ref git cannot resolve', (t) => {
    const dir = createTempDir('gsd-7650-empty-');
    t.after(() => cleanup(dir));
    assertSeamExit(assert, runGit(['init', '-q'], { cwd: dir }));
    const result = runNode([SCRIPT, '--head', 'nope'], { cwd: dir });
    assertSeamExit(assert, result, 1);
    assert.equal(JSON.parse(result.stdout).verdict, VERDICT.UNREADABLE);
  });
});

describe('#7650: release verdict property', () => {
  let repo;
  before(() => {
    repo = createRepo();
  });
  after(() => cleanup(repo.dir));

  test('any extra line in a non-bookkeeping file on top of the stamp is never ok', async () => {
    const base = { ...stamped('1.1.0'), 'src/foo.cts': PLAIN_FILES['src/foo.cts'], 'README.md': PLAIN_FILES['README.md'] };
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('src/foo.cts', 'README.md', REGISTRY, '.changeset/one.md', 'notes/new.md'),
        fc.stringMatching(/^[ -~]{0,30}$/),
        fc.nat(5),
        async (file, line, position) => {
          const lines = (base[file] ?? PLAIN_FILES[file] ?? '').split('\n');
          lines.splice(position % lines.length, 0, line);
          const head = repo.on(repo.root, { ...stamped('1.1.0'), [file]: lines.join('\n') });
          const result = await resolveReleaseVerdict({
            head,
            git: repo.run,
            fetchRuns: runsFor(testsRun(repo.root)),
          });
          assert.equal(result.ok, false, `${file}: ${JSON.stringify(line)}`);
        },
      ),
      { numRuns: 20 },
    );
  });
});
