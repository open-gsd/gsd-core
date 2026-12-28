'use strict';

// ─────────────────────────────────────────────────────────────────────────────
// #3804 — audit-uat must see all three phase-archive layouts.
//
// listArchiveVersionDirs matched exactly one layout
// (`milestones/vX.Y-phases/<dir>/`). Two workstream layouts missed:
// archived workstream milestones (`milestones/ws-<slug>-<date>/phases/<dir>/`)
// and active workstream milestones
// (`workstreams/<ws>/milestones/vX.Y-phases/<dir>/`) — so a project using
// workstreams got an "All Clear" audit while items were open (the reporter's
// repo: 20 hidden phase artifacts), and `--ws` emptied the report entirely.
// ─────────────────────────────────────────────────────────────────────────────

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, runGsdTools, runGsdToolsCaptured } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');

function seedPhaseArtifact(dir, kind) {
  fs.mkdirSync(dir, { recursive: true });
  if (kind === 'deferred') {
    fs.writeFileSync(path.join(dir, 'deferred-items.md'), [
      '## Deferred Items',
      '',
      '- open workstream item needing a human',
      '',
    ].join('\n'));
  } else {
    // The canonical UAT.md shape the parser reads: `### N. <name>` test
    // blocks with expected/result field lines (see tests/uat.test.cjs's
    // fixtures) — the numbered-list form parses to zero items.
    fs.writeFileSync(path.join(dir, `${path.basename(dir)}-UAT.md`), [
      '---',
      'status: testing',
      '---',
      '',
      '## Tests',
      '',
      '### 1. Boot Flow',
      'expected: Workstream phase boots',
      'result: pending',
      '',
    ].join('\n'));
  }
}

function runAudit(cwd, extraArgs = []) {
  const r = runGsdTools(['query', 'audit-uat', ...extraArgs], cwd);
  assert.ok(r.success, r.error);
  return JSON.parse(r.output);
}

describe('#5042: debug sessions use the shared root directory', () => {
  test('audit-open finds root debug sessions under an active workstream', (t) => {
    const tmpDir = createTempProject('gsd-5042-debug-');
    t.after(() => cleanup(tmpDir));
    fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'alpha'), { recursive: true });
    const debugDir = path.join(tmpDir, '.planning', 'debug');
    fs.mkdirSync(debugDir);
    fs.writeFileSync(path.join(debugDir, 'login-fails.md'),
      '---\nstatus: investigating\n---\n## Current Focus\nlogin failure\n');

    const result = runGsdTools(['audit-open', '--json'], tmpDir, isolatedEnv({
      home: tmpDir, override: { GSD_WORKSTREAM: 'alpha' },
    }));
    assert.ok(result.success, result.error);
    const audit = JSON.parse(result.output);
    assert.equal(audit.counts.debug_sessions, 1);
    assert.equal(audit.items.debug_sessions[0].slug, 'login-fails');
  });

  test('audit-open ignores a workstream-scoped debug directory', (t) => {
    const tmpDir = createTempProject('gsd-5042-ws-debug-');
    t.after(() => cleanup(tmpDir));
    const workstreamDebugDir = path.join(tmpDir, '.planning', 'workstreams', 'alpha', 'debug');
    fs.mkdirSync(workstreamDebugDir, { recursive: true });
    fs.writeFileSync(path.join(workstreamDebugDir, 'wrong-location.md'),
      '---\nstatus: investigating\n---\n## Current Focus\nwrong location\n');

    const result = runGsdTools(['audit-open', '--json'], tmpDir, isolatedEnv({
      home: tmpDir, override: { GSD_WORKSTREAM: 'alpha' },
    }));
    assert.ok(result.success, result.error);
    const audit = JSON.parse(result.output);
    assert.equal(audit.counts.debug_sessions, 0);
    assert.deepEqual(audit.items.debug_sessions, []);
  });
});

describe('#7531: audit-open acknowledges the debug session it listed', () => {
  for (const { name, active, ws = [], duplicate } of [
    { name: 'flat project' },
    { name: 'active workstream', active: true },
    { name: 'explicit workstream', ws: ['--ws=alpha'] },
    { name: 'leaves a workstream file with the same slug alone', ws: ['--ws=alpha'], duplicate: true },
  ]) {
    test(name, (t) => {
      const cwd = createTempProject('gsd-7531-');
      t.after(() => cleanup(cwd));
      const env = isolatedEnv({ home: cwd });
      const planning = path.join(cwd, '.planning');
      const stream = path.join(planning, 'workstreams', 'alpha');
      const shared = path.join(planning, 'debug', 'crash.md');
      const local = path.join(stream, 'debug', 'crash.md');
      const session = '---\nstatus: investigating\n---\n# Crash\n';
      fs.mkdirSync(path.dirname(shared));
      fs.writeFileSync(shared, session);
      if (active || ws.length) fs.mkdirSync(stream, { recursive: true });
      if (active) fs.writeFileSync(path.join(planning, 'active-workstream'), 'alpha\n');
      if (duplicate) {
        fs.mkdirSync(path.dirname(local));
        fs.writeFileSync(local, session);
      }

      function audit(...args) {
        const result = runGsdTools(['query', 'audit-open', ...args, ...ws, '--json'], cwd, env);
        assert.ok(result.success, result.error);
        return JSON.parse(result.output);
      }

      assert.deepEqual(audit().items.debug_sessions.map((item) => item.slug), ['crash']);
      audit('acknowledge', '--category', 'debug_sessions', '--slug', 'crash', '--milestone', 'v1.0');
      assert.match(fs.readFileSync(shared, 'utf8'), /audit_acknowledged:/);
      if (duplicate) assert.equal(fs.readFileSync(local, 'utf8'), session);
      assert.deepEqual(audit().items.debug_sessions, []);
    });
  }
});

describe('#3804: audit-uat sees all three phase layouts', () => {
  test('#3804: archived workstream milestones surface in audit-uat', (t) => {
    const tmpDir = createTempProject('gsd-3804-wsarch-');
    t.after(() => cleanup(tmpDir));
    const wsArchive = path.join(tmpDir, '.planning', 'milestones',
      'ws-v7-3-catalog-models-2026-08-23', 'phases', '185-catalog-admin');
    seedPhaseArtifact(wsArchive, 'deferred');

    const out = runAudit(tmpDir);
    const phase185 = out.results.filter((r) => String(r.phase).startsWith('185'));
    assert.ok(
      phase185.length >= 1 && phase185.some((r) => (r.items || []).length > 0),
      `#3804: the archived workstream phase must surface with its open item; got ${JSON.stringify(out.results.map((r) => ({ phase: r.phase, items: (r.items || []).length })))}`,
    );
  });

  test('#3804: active workstream milestones surface in audit-uat (and --ws does not empty the report)', (t) => {
    const tmpDir = createTempProject('gsd-3804-wsact-');
    t.after(() => cleanup(tmpDir));
    const wsMilestone = path.join(tmpDir, '.planning', 'workstreams', 'v7-2-boot-obs',
      'milestones', 'v1.0-phases', '176-boot-flow');
    seedPhaseArtifact(wsMilestone, 'uat');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'v7-2-boot-obs'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.planning', 'workstreams', 'v7-2-boot-obs', 'config.json'), '{}');

    const bare = runAudit(tmpDir);
    assert.ok(
      bare.results.some((r) => String(r.phase).startsWith('176') && (r.items || []).length > 0),
      `#3804: a flat (no --ws) audit must see the active workstream milestone's open item; got ${JSON.stringify(bare.summary)}`,
    );

    const scoped = runAudit(tmpDir, ['--ws', 'v7-2-boot-obs']);
    assert.ok(
      scoped.summary.total_items > 0,
      `#3804: --ws must not empty the report; got ${JSON.stringify(scoped.summary)}`,
    );
  });

  test('#3804 control: the flat archive layout still surfaces', (t) => {
    const tmpDir = createTempProject('gsd-3804-flat-');
    t.after(() => cleanup(tmpDir));
    seedPhaseArtifact(path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '09-old'), 'deferred');

    const out = runAudit(tmpDir);
    assert.ok(
      out.results.some((r) => String(r.phase).startsWith('09') && (r.items || []).length > 0),
      'the pre-existing flat archive layout must keep surfacing',
    );
  });

  test('#3804 review: root and workstream v1.0 archives carry DISTINCT milestone labels', (t) => {
    // Two v1.0-phases trees (root + workstream) must not both label 'v1.0' —
    // audit acknowledge resolves --archived-milestone by strict label
    // equality, first-wins, so an ambiguous label can write the marker into
    // the wrong root's phase dir (#2237 class).
    const tmpDir = createTempProject('gsd-3804-labels-');
    t.after(() => cleanup(tmpDir));
    seedPhaseArtifact(path.join(tmpDir, '.planning', 'milestones', 'v1.0-phases', '42-root'), 'deferred');
    fs.mkdirSync(path.join(tmpDir, '.planning', 'workstreams', 'alpha'), { recursive: true });
    seedPhaseArtifact(path.join(tmpDir, '.planning', 'workstreams', 'alpha', 'milestones', 'v1.0-phases', '42-alpha'), 'deferred');

    const out = runAudit(tmpDir);
    const labels = out.results.map((r) => r.archived_milestone).filter(Boolean);
    assert.ok(labels.includes('v1.0'), `the root label stays the bare version; got ${JSON.stringify(labels)}`);
    assert.ok(labels.includes('alpha/v1.0'), `the workstream label is prefixed; got ${JSON.stringify(labels)}`);
    assert.equal(new Set(labels).size, labels.length, 'labels must be unique across roots');
  });
});

// ─── #7419 — the archive walk and the containment check ignore the active workstream ───

const CATEGORIES = ['uat_gaps', 'verification_gaps', 'context_questions', 'deferred_items'];

const ARCHIVES = [
  { label: 'v1.0', phase: '01', rel: '.planning/milestones/v1.0-phases/01-root' },
  { label: 'ws-old-2026-01-02', phase: '02', rel: '.planning/milestones/ws-old-2026-01-02/phases/02-rootws' },
  { label: 'foo/v1.0', phase: '01', rel: '.planning/workstreams/foo/milestones/v1.0-phases/01-foo' },
  { label: 'foo/ws-past-2026-02-03', phase: '04', rel: '.planning/workstreams/foo/milestones/ws-past-2026-02-03/phases/04-foopast' },
  { label: 'bar/v2.0', phase: '03', rel: '.planning/workstreams/bar/milestones/v2.0-phases/03-bar' },
];

const ACTIVE = [
  { phase: '05', rel: '.planning/phases/05-rootactive' },
  { phase: '06', rel: '.planning/workstreams/foo/phases/06-fooactive' },
  { phase: '07', rel: '.planning/workstreams/bar/phases/07-baractive' },
];

const SCOPES = [
  { name: 'no --ws', args: [], env: {}, activePhase: '05' },
  { name: '--ws foo', args: ['--ws', 'foo'], env: {}, activePhase: '06' },
  { name: '--ws bar', args: ['--ws', 'bar'], env: {}, activePhase: '07' },
  { name: 'GSD_WORKSTREAM=foo', args: [], env: { GSD_WORKSTREAM: 'foo' }, activePhase: '06' },
];

// audit-uat lists a VERIFICATION report only when it names a gap or a human check.
const GAPS_FOUND = '---\nstatus: gaps_found\ngaps:\n  - truth: "it boots"\n    status: failed\n---\n';

function phaseArtifacts(phase, tag) {
  return {
    [`${phase}-UAT.md`]: [
      '---', 'status: testing', '---', '', '## Tests', '',
      `### 1. Boot ${tag}`, 'expected: boots', 'result: pending', '',
    ].join('\n'),
    [`${phase}-VERIFICATION.md`]: `${GAPS_FOUND}# Verification ${tag}\n`,
    [`${phase}-CONTEXT.md`]: `## Open Questions\n\n- Which way for ${tag}?\n`,
    'deferred-items.md': `## Deferred Items\n\n- deferred note ${tag}\n`,
  };
}

function seedPhase(root, { phase, rel }) {
  const dir = path.join(root, ...rel.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(phaseArtifacts(phase, path.basename(dir)))) {
    fs.writeFileSync(path.join(dir, name), content);
  }
}

function newProject(t, prefix) {
  const tmpDir = createTempProject(prefix);
  const home = createTempProject(`${prefix}home-`);
  t.after(() => {
    cleanup(tmpDir);
    cleanup(home);
  });
  return { tmpDir, home };
}

function seedMatrix(t, prefix) {
  const project = newProject(t, prefix);
  for (const phase of [...ARCHIVES, ...ACTIVE]) seedPhase(project.tmpDir, phase);
  return project;
}

function run(project, args, env = {}) {
  return runGsdTools(args, project.tmpDir, isolatedEnv({ home: project.home, override: env }));
}

function runJson(project, args, env = {}) {
  const r = run(project, args, env);
  assert.ok(r.success, r.error);
  return JSON.parse(r.output);
}

const openAudit = (project, args = [], env = {}) => runJson(project, ['audit-open', '--json', ...args], env);

const archivedOnly = (list) => list.filter((i) => i.archived_milestone !== undefined);

function acknowledge(project, category, item, extra = [], env = {}) {
  const args = [
    'audit-open', 'acknowledge', '--category', category, '--milestone', 'v9.0', '--at', '2026-01-01',
    '--phase', item.phase, '--file', item.file,
  ];
  if (item.archived_milestone !== undefined) args.push('--archived-milestone', item.archived_milestone);
  if (category === 'deferred_items') args.push('--text', item.text);
  return run(project, [...args, ...extra], env);
}

/** Every file and link under the project, by relative path. */
function snapshot(root, dir = root, out = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (entry.isDirectory()) snapshot(root, full, out);
    else if (entry.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(full)}`;
    else out[rel] = fs.readFileSync(full, 'utf-8');
  }
  return out;
}

function changedFiles(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((rel) => before[rel] !== after[rel])
    .sort();
}

/** Replaces `link` with a symlink to `target`; false after t.skip when the platform refuses symlinks. */
function symlinkOrSkip(t, target, link) {
  try {
    fs.unlinkSync(link);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // A junction needs no privilege on Windows.
  let type = 'file';
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) type = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    fs.symlinkSync(target, link, type);
  } catch (error) {
    if (error && ['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip('symlink creation is not available on this platform');
      return false;
    }
    throw error;
  }
  return true;
}

describe('#7419: audit-open lists the same archives whichever workstream is active', () => {
  test('#7419: the four phase-scoped categories list the same archived items in every scope', (t) => {
    const project = seedMatrix(t, 'gsd-7419-scopes-');
    const baseline = openAudit(project);
    const expectedLabels = ARCHIVES.map((a) => a.label).sort();

    for (const scope of SCOPES) {
      const { items } = openAudit(project, scope.args, scope.env);
      for (const category of CATEGORIES) {
        const archived = archivedOnly(items[category]);
        assert.deepEqual(archived.map((i) => i.archived_milestone).sort(), expectedLabels, `${scope.name} ${category}`);
        assert.deepEqual(archived, archivedOnly(baseline.items[category]), `${scope.name} ${category}`);
        assert.deepEqual(
          items[category].filter((i) => i.archived_milestone === undefined).map((i) => i.phase),
          [scope.activePhase],
          `${scope.name} ${category}: active phases stay those of the active scope`,
        );
      }
    }
  });

  test('#7419: an archived item listed under --ws foo is acknowledged with the printed values, and only it changes', (t) => {
    const project = seedMatrix(t, 'gsd-7419-ack-');
    const relOf = Object.fromEntries(ARCHIVES.map((a) => [a.label, a.rel]));
    const scoped = openAudit(project, ['--ws', 'foo']);

    for (const category of CATEGORIES) {
      const listed = archivedOnly(scoped.items[category]);
      assert.equal(listed.length, ARCHIVES.length, category);
      for (const item of listed) {
        const what = `${category} ${item.archived_milestone}`;
        const before = snapshot(project.tmpDir);
        const r = acknowledge(project, category, item, ['--ws', 'foo']);
        assert.ok(r.success, `${what}: ${r.error}`);
        assert.deepEqual(
          changedFiles(before, snapshot(project.tmpDir)),
          [`${relOf[item.archived_milestone]}/${item.file}`],
          what,
        );
        for (const args of [[], ['--ws', 'foo']]) {
          assert.ok(
            !openAudit(project, args).items[category].some((i) => i.archived_milestone === item.archived_milestone),
            `${what} is still listed (${args.join(' ') || 'no --ws'})`,
          );
        }
      }
    }
  });

  test('#7419: --file that is a path is refused and nothing is written', (t) => {
    const project = seedMatrix(t, 'gsd-7419-path-');
    const report = '---\nstatus: gaps_found\n---\n';
    fs.writeFileSync(path.join(project.tmpDir, '.planning', 'milestones', 'escape.md'), report);
    fs.writeFileSync(path.join(project.tmpDir, '.planning', 'escape.md'), report);
    const absolute = path.join(project.tmpDir, ...ARCHIVES[0].rel.split('/'), '01-VERIFICATION.md');
    const files = ['../../escape.md', '../../../escape.md', absolute, '..\\..\\escape.md', '.', '..'];
    const targets = [
      { args: [], archived_milestone: 'v1.0', phase: '01' },
      { args: ['--ws', 'foo'], archived_milestone: 'foo/v1.0', phase: '01' },
      { args: [], phase: '05' },
    ];
    const before = snapshot(project.tmpDir);

    for (const { args, ...target } of targets) {
      for (const file of files) {
        for (const category of ['verification_gaps', 'deferred_items']) {
          const r = acknowledge(project, category, { ...target, file, text: 'deferred note 01-root' }, args);
          assert.ok(!r.success, `${category} ${file} must be refused`);
          assert.match(r.error, /file not found: /, `${category} ${file}`);
        }
      }
    }
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  test('#7419: an archived report linked to outside the planning root is not listed and not written', (t) => {
    const project = seedMatrix(t, 'gsd-7419-link-');
    const outside = path.join(project.tmpDir, 'outside');
    fs.mkdirSync(outside);
    const archive = path.join(project.tmpDir, ...ARCHIVES[0].rel.split('/'));
    for (const [name, content] of Object.entries(phaseArtifacts('01', 'outside'))) {
      fs.writeFileSync(path.join(outside, name), content);
      if (!symlinkOrSkip(t, path.join(outside, name), path.join(archive, name))) return;
    }
    const before = snapshot(project.tmpDir);
    const fileOf = {
      uat_gaps: '01-UAT.md',
      verification_gaps: '01-VERIFICATION.md',
      context_questions: '01-CONTEXT.md',
      deferred_items: 'deferred-items.md',
    };

    for (const args of [[], ['--ws', 'foo']]) {
      const { items } = openAudit(project, args);
      for (const category of CATEGORIES) {
        assert.ok(!items[category].some((i) => i.archived_milestone === 'v1.0'), `${category} ${args.join(' ')}`);
        const item = { phase: '01', file: fileOf[category], archived_milestone: 'v1.0', text: 'deferred note outside' };
        const r = acknowledge(project, category, item, args);
        assert.ok(!r.success, `${category} ${args.join(' ')} must be refused`);
        assert.match(r.error, /links outside/, `${category} ${args.join(' ')}`);
      }
    }
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  test('#7419: audit-uat reports the same archived items with and without --ws', (t) => {
    const project = seedMatrix(t, 'gsd-7419-uat-');
    const archived = (scope) => archivedOnly(runJson(project, ['query', 'audit-uat', ...scope.args], scope.env).results);
    const baseline = archived(SCOPES[0]);
    assert.deepEqual(
      [...new Set(baseline.map((r) => r.archived_milestone))].sort(),
      ARCHIVES.map((a) => a.label).sort(),
    );
    for (const scope of SCOPES.slice(1)) assert.deepEqual(archived(scope), baseline, scope.name);
  });

  test('#7419: a workstream folder with an unusable name does not hide the archives of the others', (t) => {
    const project = seedMatrix(t, 'gsd-7419-badname-');
    // The walk goes from the last name to the first, so `z..z` comes before foo and bar.
    seedPhase(project.tmpDir, { phase: '10', rel: '.planning/workstreams/z..z/milestones/v1.0-phases/10-bad' });
    const { items } = openAudit(project);
    for (const category of CATEGORIES) {
      assert.deepEqual(
        archivedOnly(items[category]).map((i) => i.archived_milestone).sort(),
        ARCHIVES.map((a) => a.label).sort(),
        category,
      );
    }
  });

  test('#7419 control: phases list --include-archived stays scoped to the active workstream', (t) => {
    const project = seedMatrix(t, 'gsd-7419-phases-');
    const { directories } = runJson(project, ['phases', 'list', '--include-archived', '--ws', 'foo']);
    assert.deepEqual(
      directories.filter((d) => d.includes('[')).sort(),
      ['01-foo [v1.0]', '04-foopast [ws-past-2026-02-03]'],
    );
  });

  test('#7419: with GSD_PROJECT set the audit stays inside that project planning folder', (t) => {
    const project = newProject(t, 'gsd-7419-project-');
    const inside = [
      { phase: '01', rel: '.planning/proj/milestones/v1.0-phases/01-proj' },
      { phase: '01', rel: '.planning/proj/workstreams/foo/milestones/v1.0-phases/01-projfoo' },
    ];
    const elsewhere = [
      { phase: '08', rel: '.planning/milestones/v8.0-phases/08-other' },
      { phase: '09', rel: '.planning/workstreams/zed/milestones/v9.0-phases/09-zed' },
    ];
    for (const phase of [...inside, ...elsewhere]) seedPhase(project.tmpDir, phase);
    const env = { GSD_PROJECT: 'proj' };

    for (const args of [[], ['--ws', 'foo']]) {
      const { items } = openAudit(project, args, env);
      for (const category of CATEGORIES) {
        assert.deepEqual(
          archivedOnly(items[category]).map((i) => i.archived_milestone).sort(),
          ['foo/v1.0', 'v1.0'],
          `${category} ${args.join(' ')}`,
        );
      }
    }

    const shared = path.join(project.tmpDir, '.planning', 'shared.md');
    fs.writeFileSync(shared, '---\nstatus: gaps_found\n---\n');
    const link = path.join(project.tmpDir, ...inside[0].rel.split('/'), '01-VERIFICATION.md');
    if (!symlinkOrSkip(t, shared, link)) return;
    const before = snapshot(project.tmpDir);

    assert.deepEqual(
      archivedOnly(openAudit(project, [], env).items.verification_gaps).map((i) => i.archived_milestone),
      ['foo/v1.0'],
    );
    const item = { phase: '01', file: '01-VERIFICATION.md', archived_milestone: 'v1.0' };
    const r = acknowledge(project, 'verification_gaps', item, [], env);
    assert.ok(!r.success);
    assert.match(r.error, /links outside/);
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  test('#7419: a stored active workstream sees and acknowledges the same archives', (t) => {
    const project = seedMatrix(t, 'gsd-7419-stored-');
    const baseline = openAudit(project);
    fs.writeFileSync(path.join(project.tmpDir, '.planning', 'active-workstream'), 'foo\n');

    const { items } = openAudit(project);
    for (const category of CATEGORIES) {
      assert.deepEqual(archivedOnly(items[category]), archivedOnly(baseline.items[category]), category);
      assert.deepEqual(
        items[category].filter((i) => i.archived_milestone === undefined).map((i) => i.phase),
        ['06'],
        `${category}: the stored workstream is the active scope`,
      );
    }
    const item = items.uat_gaps.find((i) => i.archived_milestone === 'v1.0');
    const before = snapshot(project.tmpDir);
    const r = acknowledge(project, 'uat_gaps', item);
    assert.ok(r.success, r.error);
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), [`${ARCHIVES[0].rel}/01-UAT.md`]);
  });
});

// ─── #7419 — two phase folders with the same number ─────────────────────────

const TWINS = [
  { label: 'root archive', milestone: 'v1.0', base: '.planning/milestones/v1.0-phases', args: [] },
  { label: 'workstream archive', milestone: 'foo/v1.0', base: '.planning/workstreams/foo/milestones/v1.0-phases', args: [] },
  { label: 'active scope', milestone: undefined, base: '.planning/phases', args: [] },
];

describe('#7419: two phase folders with the same number are told apart by folder name', () => {
  const seedTwins = (t, prefix, base) => {
    const project = newProject(t, prefix);
    for (const name of ['01-aa', '01-bb']) seedPhase(project.tmpDir, { phase: '01', rel: `${base}/${name}` });
    seedPhase(project.tmpDir, { phase: '02', rel: `${base}/02-cc` });
    return project;
  };

  for (const { label, milestone, base, args } of TWINS) {
    test(`#7419: ${label}: each of the two is acknowledged with the printed values, and only its own file changes`, (t) => {
      const project = seedTwins(t, 'gsd-7419-twins-', base);
      const { items } = openAudit(project, args);

      for (const category of CATEGORIES) {
        assert.deepEqual(items[category].map((i) => i.phase).sort(), ['01-aa', '01-bb', '02'], category);
        const twins = items[category].filter((i) => i.phase !== '02');
        for (const item of twins) {
          assert.equal(item.archived_milestone, milestone, category);
          const before = snapshot(project.tmpDir);
          const r = acknowledge(project, category, item, args);
          assert.ok(r.success, `${category} ${item.phase}: ${r.error}`);
          assert.deepEqual(
            changedFiles(before, snapshot(project.tmpDir)),
            [`${base}/${item.phase}/${item.file}`],
            `${category} ${item.phase}`,
          );
        }
        assert.deepEqual(openAudit(project, args).items[category].map((i) => i.phase), ['02'], category);
      }
    });

    test(`#7419: ${label}: the bare number is refused, the folders are named and nothing is written`, (t) => {
      const project = seedTwins(t, 'gsd-7419-twins-bare-', base);
      const { items } = openAudit(project, args);
      const before = snapshot(project.tmpDir);

      for (const category of CATEGORIES) {
        const listed = items[category].find((i) => i.phase === '01-bb');
        assert.ok(listed, category);
        const r = acknowledge(project, category, { ...listed, phase: '01' }, args);
        assert.ok(!r.success, `${category} must be refused`);
        assert.match(r.error, /matches .*01-aa.*01-bb.*pass the folder name/, category);
      }
      assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
    });
  }

  test('#7419: folders whose numbers differ, or sit in different milestones, keep the bare number', (t) => {
    const project = seedMatrix(t, 'gsd-7419-nodup-');
    const { items } = openAudit(project);
    for (const category of CATEGORIES) {
      for (const item of items[category]) assert.match(item.phase, /^\d+$/, `${category} ${item.archived_milestone}`);
    }
  });
});

// ─── #7419 — one file list for the scan and the acknowledgement ─────────────

describe('#7419: acknowledge accepts only a file the category reads', () => {
  test('#7419: a file of the phase folder that the category does not list is refused', (t) => {
    const project = seedMatrix(t, 'gsd-7419-unlisted-');
    const archive = path.join(project.tmpDir, ...ARCHIVES[0].rel.split('/'));
    fs.writeFileSync(path.join(archive, '01-NOTES.md'), '---\nstatus: gaps_found\n---\n');
    fs.writeFileSync(path.join(archive, '02-UAT.md'), '---\nstatus: testing\n---\n');
    const before = snapshot(project.tmpDir);

    const attempts = [
      ...CATEGORIES.map((category) => [category, '01-NOTES.md']),
      ['verification_gaps', '01-UAT.md'],
      ['uat_gaps', '02-UAT.md'],
      ['deferred_items', '01-CONTEXT.md'],
    ];
    for (const [category, file] of attempts) {
      const item = { phase: '01', file, archived_milestone: 'v1.0', text: 'deferred note 01-root' };
      const r = acknowledge(project, category, item);
      assert.ok(!r.success, `${category} ${file} must be refused`);
      assert.match(r.error, /file not found: /, `${category} ${file}`);
    }
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  test('#7419: an archived report linked to another planning file is not listed and not written', (t) => {
    const project = seedMatrix(t, 'gsd-7419-state-');
    const state = path.join(project.tmpDir, '.planning', 'STATE.md');
    fs.writeFileSync(state, [
      '---', 'status: gaps_found', '---', '', '## Open Questions', '', '- q', '',
      '## Deferred Items', '', '- deferred note state', '',
      '## Tests', '', '### 1. Boot', 'expected: boots', 'result: pending', '',
    ].join('\n'));
    const archive = path.join(project.tmpDir, ...ARCHIVES[0].rel.split('/'));
    const names = Object.keys(phaseArtifacts('01', 'x'));
    for (const name of names) {
      if (!symlinkOrSkip(t, state, path.join(archive, name))) return;
    }
    const before = snapshot(project.tmpDir);
    const fileOf = Object.fromEntries(CATEGORIES.map((category, index) => [category, names[index]]));

    const { items } = openAudit(project);
    for (const category of CATEGORIES) {
      assert.ok(!items[category].some((i) => i.archived_milestone === 'v1.0'), category);
      const item = { phase: '01', file: fileOf[category], archived_milestone: 'v1.0', text: 'deferred note state' };
      const r = acknowledge(project, category, item);
      assert.ok(!r.success, `${category} must be refused`);
      assert.match(r.error, /links outside/, category);
    }
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  test('#7419: audit-uat does not read an archived deferred-items.md that links out of its phase', (t) => {
    const project = seedMatrix(t, 'gsd-7419-uat-link-');
    const secret = path.join(project.tmpDir, 'secret.md');
    fs.writeFileSync(secret, '## Deferred Items\n\n- marker-from-outside\n');
    const link = path.join(project.tmpDir, ...ARCHIVES[0].rel.split('/'), 'deferred-items.md');
    if (!symlinkOrSkip(t, secret, link)) return;

    const r = run(project, ['query', 'audit-uat']);
    assert.ok(r.success, r.error);
    assert.ok(!r.output.includes('marker-from-outside'));
  });

  test('#7419: an upper-case DEFERRED-ITEMS.md is still found where the disk ignores case', (t) => {
    const project = newProject(t, 'gsd-7419-case-');
    fs.writeFileSync(path.join(project.tmpDir, 'probe'), '');
    if (!fs.existsSync(path.join(project.tmpDir, 'PROBE'))) {
      t.skip('this disk tells upper and lower case apart');
      return;
    }
    for (const rel of ['.planning/phases/05-act', '.planning/milestones/v1.0-phases/01-old']) {
      const dir = path.join(project.tmpDir, ...rel.split('/'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'DEFERRED-ITEMS.md'), `## Deferred Items\n\n- upper ${path.basename(dir)}\n`);
    }

    const uat = runJson(project, ['query', 'audit-uat']);
    assert.deepEqual(uat.results.map((r) => r.type), ['deferred', 'deferred']);
    const { items } = openAudit(project);
    assert.equal(items.deferred_items.length, 2);
    for (const item of items.deferred_items) {
      const r = acknowledge(project, 'deferred_items', item);
      assert.ok(r.success, r.error);
    }
    assert.deepEqual(openAudit(project).items.deferred_items, []);
  });

  test('#7419: a dangling report link is a missing file, not one that links outside', (t) => {
    const project = seedMatrix(t, 'gsd-7419-dangle-');
    const report = path.join(project.tmpDir, ...ARCHIVES[0].rel.split('/'), '01-VERIFICATION.md');
    if (!symlinkOrSkip(t, path.join(project.tmpDir, 'nowhere.md'), report)) return;
    const r = acknowledge(project, 'verification_gaps', { phase: '01', file: '01-VERIFICATION.md', archived_milestone: 'v1.0' });
    assert.ok(!r.success);
    assert.match(r.error, /file not found: /);
  });

  test('#7419: folder names with control characters are acknowledged from the printed values', (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows file names hold no control characters');
      return;
    }
    const project = newProject(t, 'gsd-7419-ctl-');
    const rel = '.planning/workstreams/w\u001bs/milestones/v1.0-phases';
    seedPhase(project.tmpDir, { phase: '01', rel: `${rel}/01-a\u001bb` });
    seedPhase(project.tmpDir, { phase: '01', rel: `${rel}/01-c` });

    const { items } = openAudit(project);
    for (const item of items.verification_gaps) {
      const r = acknowledge(project, 'verification_gaps', item);
      assert.ok(r.success, `${item.phase} ${item.archived_milestone}: ${r.error}`);
    }
    assert.deepEqual(openAudit(project).items.verification_gaps, []);
  });

  test('#7419: two folders that print the same name are refused as ambiguous', (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows file names hold no control characters');
      return;
    }
    const project = newProject(t, 'gsd-7419-same-');
    // A real escape character and the four characters that print it.
    for (const name of ['01-a\u001b', '01-a\\x1b']) {
      seedPhase(project.tmpDir, { phase: '01', rel: `.planning/milestones/v1.0-phases/${name}` });
    }
    const before = snapshot(project.tmpDir);
    const [item] = openAudit(project).items.verification_gaps;
    const r = acknowledge(project, 'verification_gaps', item);
    assert.ok(!r.success);
    assert.match(r.error, /matches /);
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  test('#7419: the flat categories do not put control characters on stderr', (t) => {
    const project = newProject(t, 'gsd-7419-flat-');
    const hostile = 'x\u001b[31m\ninjected';
    for (const [category, flag] of [
      ['debug_sessions', '--slug'], ['threads', '--slug'], ['seeds', '--seed-id'],
      ['todos', '--filename'], ['quick_tasks', '--dir'], [hostile, '--slug'],
    ]) {
      const r = run(project, ['audit-open', 'acknowledge', '--category', category, '--milestone', 'v9.0', flag, hostile]);
      assert.ok(!r.success, category);
      assert.ok(!r.error.includes('\u001b'), r.error);
      assert.ok(!r.error.includes('\ninjected'), r.error);
      assert.ok(r.error.includes('\\u001b'), r.error);
    }
  });

  test('#7419: control characters in the values do not reach stderr raw', (t) => {
    const project = seedMatrix(t, 'gsd-7419-escape-');
    const hostile = '\u001b[31m\ninjected';
    const good = { phase: '01', file: '01-UAT.md', archived_milestone: 'v1.0' };
    const attempts = [
      ['uat_gaps', { ...good, file: hostile }],
      ['uat_gaps', { ...good, phase: hostile }],
      ['uat_gaps', { ...good, archived_milestone: hostile }],
      ['deferred_items', { ...good, file: 'deferred-items.md', text: hostile }],
    ];
    for (const [category, item] of attempts) {
      const r = acknowledge(project, category, item);
      assert.ok(!r.success, category);
      assert.ok(!r.error.includes('\u001b'), r.error);
      assert.ok(!r.error.includes('\ninjected'), r.error);
      assert.ok(r.error.includes('\\u001b'), r.error);
    }
  });
});

// ─── #7419 — links met by the archive walk ──────────────────────────────────

const captured = (project, args) => runGsdToolsCaptured(args, project.tmpDir, isolatedEnv({ home: project.home }));
const warningsOf = (stderr) => stderr.split('\n').filter((line) => line.includes('WARNING'));

describe('#7419: links met by the archive walk', () => {
  const at = (project, rel) => path.join(project.tmpDir, ...rel.split('/'));
  const link = (t, project, target, rel) => {
    fs.mkdirSync(path.dirname(at(project, rel)), { recursive: true });
    return symlinkOrSkip(t, target, at(project, rel));
  };
  const BOTH = [['audit-open', '--json'], ['query', 'audit-uat']];

  for (const [label, target] of [
    ['another workstream', '.planning/workstreams/foo'],
    ['the .planning folder', '.planning'],
  ]) {
    test(`#7419: a workstream link to ${label} adds no items, is named once, and every item is acknowledged`, (t) => {
      const project = seedMatrix(t, 'gsd-7419-alias-');
      if (!link(t, project, at(project, target), '.planning/workstreams/current')) return;

      for (const args of BOTH) {
        const r = captured(project, args);
        assert.equal(r.exitCode, 0, r.stderr);
        assert.ok(!r.stdout.includes('current/'), args.join(' '));
        const warnings = warningsOf(r.stderr);
        assert.equal(warnings.length, 1, r.stderr);
        assert.match(warnings[0], /current.*: it is a link/);
      }
      const { items } = openAudit(project);
      for (const category of CATEGORIES) {
        const archived = archivedOnly(items[category]);
        assert.deepEqual(archived.map((i) => i.archived_milestone).sort(), ARCHIVES.map((a) => a.label).sort(), category);
        for (const item of items[category]) {
          const r = acknowledge(project, category, item);
          assert.ok(r.success, `${category} ${item.archived_milestone}: ${r.error}`);
        }
      }
    });
  }

  for (const [label, rel, inStore] of [
    ['workstreams folder', '.planning/workstreams', 'w/milestones/v1.0-phases/11-linked'],
    ['workstream', '.planning/workstreams/w', 'milestones/v1.0-phases/11-linked'],
    ['workstream milestones folder', '.planning/workstreams/w/milestones', 'v1.0-phases/11-linked'],
    ['milestones folder', '.planning/milestones', 'v1.0-phases/11-linked'],
    ['archive folder', '.planning/milestones/v1.0-phases', '11-linked'],
    ['ws-* folder', '.planning/milestones/ws-a-2026-01-02', 'phases/11-linked'],
    ['ws-*/phases folder', '.planning/milestones/ws-a-2026-01-02/phases', '11-linked'],
    ['phase folder', '.planning/milestones/v1.0-phases/11-linked', '.'],
  ]) {
    for (const [where, store] of [['inside', '.planning/store'], ['outside', 'elsewhere']]) {
      test(`#7419: a linked ${label} pointing ${where} the planning folder is not read and is named once`, (t) => {
        const project = newProject(t, 'gsd-7419-linked-');
        seedPhase(project.tmpDir, { phase: '11', rel: path.posix.join(store, inStore) });
        if (!link(t, project, at(project, store), rel)) return;

        for (const args of BOTH) {
          const r = captured(project, args);
          assert.equal(r.exitCode, 0, r.stderr);
          assert.ok(!r.stdout.includes('11-UAT'), r.stdout);
          const warnings = warningsOf(r.stderr);
          assert.equal(warnings.length, 1, r.stderr);
          assert.match(warnings[0], /: it is a link/);
        }
      });
    }
  }

  test('#7419: a dangling workstream link is named', (t) => {
    const project = seedMatrix(t, 'gsd-7419-dangling-');
    if (!link(t, project, at(project, 'nowhere'), '.planning/workstreams/gone')) return;
    const warnings = warningsOf(captured(project, ['audit-open', '--json']).stderr);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /gone.*: it is a link/);
  });

  // An active scope that leaves `.planning` ends all three commands, flat categories included.
  const FLAT = [
    ['seeds', ['--seed-id', 'SEED-001'], 'seeds/SEED-001-o.md'],
    ['threads', ['--slug', 'o'], 'threads/o.md'],
    ['quick_tasks', ['--dir', 'o'], 'quick/o/SUMMARY.md'],
  ];
  const seedScope = (project, scope) => {
    for (const [, , file] of FLAT) {
      const full = at(project, `${scope}/${file}`);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, `---\nstatus: ${file.startsWith('threads') ? 'open' : 'dormant'}\n---\n`);
    }
  };
  const replaceWithLink = (t, project, target, rel) => {
    // createTempProject makes an empty `.planning/phases`.
    if (rel === '.planning/phases') fs.renameSync(at(project, rel), at(project, 'spare'));
    return link(t, project, at(project, target), rel);
  };

  for (const { label, args = [], env = {}, build } of [
    {
      label: 'the active workstream folder',
      args: ['--ws', 'w'],
      build: (t, project) => {
        seedPhase(project.tmpDir, { phase: '01', rel: 'elsewhere/phases/01-o' });
        seedScope(project, 'elsewhere');
        return replaceWithLink(t, project, 'elsewhere', '.planning/workstreams/w');
      },
    },
    {
      label: 'the phases folder of the active workstream',
      args: ['--ws', 'w'],
      build: (t, project) => {
        seedPhase(project.tmpDir, { phase: '01', rel: 'elsewhere/01-o' });
        seedScope(project, '.planning/workstreams/w');
        return replaceWithLink(t, project, 'elsewhere', '.planning/workstreams/w/phases');
      },
    },
    {
      label: 'the root phases folder',
      build: (t, project) => {
        seedPhase(project.tmpDir, { phase: '01', rel: 'elsewhere/01-o' });
        seedScope(project, '.planning');
        return replaceWithLink(t, project, 'elsewhere', '.planning/phases');
      },
    },
    {
      label: 'the GSD_PROJECT folder',
      env: { GSD_PROJECT: 'proj' },
      build: (t, project) => {
        seedPhase(project.tmpDir, { phase: '01', rel: 'elsewhere/phases/01-o' });
        seedScope(project, 'elsewhere');
        return replaceWithLink(t, project, 'elsewhere', '.planning/proj');
      },
    },
    {
      label: 'a workstream folder whose phases link leads back inside',
      args: ['--ws', 'w'],
      build: (t, project) => {
        seedPhase(project.tmpDir, { phase: '01', rel: 'elsewhere/reports' });
        seedScope(project, 'elsewhere');
        for (const name of Object.keys(phaseArtifacts('01', 'x'))) {
          if (!link(t, project, at(project, `elsewhere/reports/${name}`), `.planning/store/01-o/${name}`)) return false;
        }
        return link(t, project, at(project, '.planning/store'), 'elsewhere/phases')
          && replaceWithLink(t, project, 'elsewhere', '.planning/workstreams/w');
      },
    },
  ]) {
    test(`#7419: ${label} linked outside the planning folder is refused by all three commands`, (t) => {
      const project = newProject(t, 'gsd-7419-activeout-');
      if (!build(t, project)) return;
      const before = snapshot(project.tmpDir);
      const ack = (category, ...flags) => ['audit-open', 'acknowledge', '--category', category, '--milestone', 'v9.0', ...flags];
      const phaseAck = (category) => ack(category, '--phase', '01', '--file', category === 'deferred_items' ? 'deferred-items.md' : '01-UAT.md',
        ...(category === 'deferred_items' ? ['--text', 'deferred note reports'] : []));

      for (const command of [
        ['audit-open'],
        ['audit-open', '--json'],
        ['query', 'audit-uat'],
        ...CATEGORIES.map(phaseAck),
        ...FLAT.map(([category, flags]) => ack(category, ...flags)),
      ]) {
        const r = runGsdToolsCaptured([...command, ...args], project.tmpDir, isolatedEnv({ home: project.home, override: env }));
        assert.notEqual(r.exitCode, 0, command.join(' '));
        assert.match(r.stderr, /links outside the planning folder/, command.join(' '));
        assert.doesNotMatch(r.stdout, /clear/, command.join(' '));
      }
      assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
    });
  }

  // The root folder was already read when linked inside; the workstream one was not.
  for (const [label, rel, args, listedAs] of [
    ['the root phases folder', '.planning/phases', [], '#7419 control'],
    ['the phases folder of a workstream', '.planning/workstreams/w/phases', ['--ws', 'w'], '#7419'],
  ]) {
    test(`${listedAs}: ${label} linked inside the planning folder is listed and acknowledged`, (t) => {
      const project = newProject(t, 'gsd-7419-phasesin-');
      seedPhase(project.tmpDir, { phase: '01', rel: '.planning/store/01-o' });
      if (!replaceWithLink(t, project, '.planning/store', rel)) return;

      const uat = runJson(project, ['query', 'audit-uat', ...args]);
      assert.deepEqual(uat.results.map((r) => r.type).sort(), ['deferred', 'uat', 'verification']);
      const { items } = openAudit(project, args);
      for (const category of CATEGORIES) {
        assert.deepEqual(items[category].map((i) => i.phase), ['01'], category);
        const r = acknowledge(project, category, items[category][0], args);
        assert.ok(r.success, `${category}: ${r.error}`);
      }
    });

    test(`#7419 control: reports linked outside from ${label} linked inside are not read and not written`, (t) => {
      const project = newProject(t, 'gsd-7419-phasesin-out-');
      seedPhase(project.tmpDir, { phase: '01', rel: 'elsewhere' });
      const names = Object.keys(phaseArtifacts('01', 'elsewhere'));
      for (const name of names) {
        if (!link(t, project, at(project, `elsewhere/${name}`), `.planning/store/01-o/${name}`)) return;
      }
      if (!replaceWithLink(t, project, '.planning/store', rel)) return;
      const before = snapshot(project.tmpDir);

      assert.deepEqual(runJson(project, ['query', 'audit-uat', ...args]).results, []);
      const { items } = openAudit(project, args);
      for (const [index, category] of CATEGORIES.entries()) {
        assert.deepEqual(items[category], [], category);
        const r = acknowledge(project, category, { phase: '01', file: names[index], text: 'deferred note elsewhere' }, args);
        assert.ok(!r.success, category);
        assert.match(r.error, /links outside/, category);
      }
      assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
    });
  }

  test('#7419: an active report linked outside the planning folder is named once on stderr by each command', (t) => {
    const project = newProject(t, 'gsd-7419-activereport-');
    seedPhase(project.tmpDir, { phase: '01', rel: 'elsewhere' });
    const names = Object.keys(phaseArtifacts('01', 'elsewhere'));
    for (const name of names) {
      if (!link(t, project, at(project, `elsewhere/${name}`), `.planning/phases/01-o/${name}`)) return;
    }

    // audit-uat reads no CONTEXT file.
    for (const [args, skipped] of [[BOTH[0], names], [BOTH[1], names.filter((n) => !n.endsWith('-CONTEXT.md'))]]) {
      const r = captured(project, args);
      assert.equal(r.exitCode, 0, r.stderr);
      const warnings = warningsOf(r.stderr);
      assert.equal(warnings.length, skipped.length, r.stderr);
      for (const name of skipped) {
        const naming = warnings.filter((line) => line.includes(name));
        assert.equal(naming.length, 1, `${args.join(' ')} ${name}: ${r.stderr}`);
        assert.match(naming[0], /not reading ".*": it links outside the folder it must stay in/);
      }
    }
  });

  for (const { label, build } of [
    {
      label: 'an active phase folder linked outside',
      build: (t, project) => {
        seedPhase(project.tmpDir, { phase: '01', rel: 'elsewhere/01-o' });
        return link(t, project, at(project, 'elsewhere/01-o'), '.planning/phases/01-o') && ['01-o'];
      },
    },
    {
      label: 'an active report that is a dangling link',
      build: (t, project) => {
        const names = Object.keys(phaseArtifacts('01', 'gone'));
        for (const name of names) {
          if (!link(t, project, at(project, `gone/${name}`), `.planning/phases/01-o/${name}`)) return false;
        }
        return names;
      },
    },
    {
      label: 'an archived report linked outside its phase folder',
      build: (t, project) => {
        seedPhase(project.tmpDir, { phase: '01', rel: 'elsewhere' });
        const names = Object.keys(phaseArtifacts('01', 'elsewhere'));
        for (const name of names) {
          if (!link(t, project, at(project, `elsewhere/${name}`), `.planning/milestones/v1.0-phases/01-o/${name}`)) return false;
        }
        return names;
      },
    },
  ]) {
    test(`#7419: ${label} is named once on stderr by each command`, (t) => {
      const project = newProject(t, 'gsd-7419-leftout-');
      const names = build(t, project);
      if (!names) return;

      for (const args of BOTH) {
        const r = captured(project, args);
        assert.equal(r.exitCode, 0, r.stderr);
        const warnings = warningsOf(r.stderr);
        // audit-uat reads no CONTEXT file.
        const skipped = args === BOTH[0] ? names : names.filter((n) => !n.endsWith('-CONTEXT.md'));
        assert.equal(warnings.length, skipped.length, r.stderr);
        for (const name of skipped) {
          assert.equal(warnings.filter((line) => line.includes(name)).length, 1, `${args.join(' ')} ${name}: ${r.stderr}`);
        }
      }
    });
  }

  test('#7419: a linked file or folder of a flat category is named once by audit-open', (t) => {
    const project = newProject(t, 'gsd-7419-flatlink-');
    seedScope(project, 'elsewhere');
    const links = [
      ['elsewhere/seeds/SEED-001-o.md', '.planning/seeds/SEED-001-o.md'],
      ['elsewhere/threads/o.md', '.planning/threads/o.md'],
      ['elsewhere/threads/o.md', '.planning/debug/o.md'],
      ['elsewhere/threads/o.md', '.planning/todos/pending/o.md'],
      ['elsewhere/quick/o', '.planning/quick/o'],
    ];
    for (const [target, rel] of links) {
      if (!link(t, project, at(project, target), rel)) return;
    }

    const r = captured(project, ['audit-open', '--json']);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).counts.total, 0);
    const warnings = warningsOf(r.stderr);
    assert.equal(warnings.length, links.length, r.stderr);
    for (const [, rel] of links) {
      const tail = path.join(...rel.split('/').slice(1));
      const printed = JSON.stringify(tail).slice(1, -1);
      assert.equal(warnings.filter((line) => line.includes(printed)).length, 1, `${rel}: ${r.stderr}`);
    }
  });

  test('#7419 control: an active workstream linked inside the planning folder is listed and acknowledged', (t) => {
    const project = newProject(t, 'gsd-7419-activein-');
    seedPhase(project.tmpDir, { phase: '01', rel: '.planning/store/w/phases/01-o' });
    if (!link(t, project, at(project, '.planning/store/w'), '.planning/workstreams/w')) return;

    const { items } = openAudit(project, ['--ws', 'w']);
    for (const category of CATEGORIES) {
      assert.deepEqual(items[category].map((i) => i.phase), ['01'], category);
      const r = acknowledge(project, category, items[category][0], ['--ws', 'w']);
      assert.ok(r.success, `${category}: ${r.error}`);
    }
  });

  test('#7419: a linked .planning folder is read without a warning', (t) => {
    const project = seedMatrix(t, 'gsd-7419-planlink-');
    const planning = path.join(project.tmpDir, '.planning');
    const store = path.join(project.tmpDir, 'store');
    fs.renameSync(planning, store);
    try {
      fs.symlinkSync(store, planning, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
      t.skip('symlink creation is not available on this platform');
      return;
    }
    const r = captured(project, ['audit-open', '--json']);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.deepEqual(
      archivedOnly(JSON.parse(r.stdout).items.uat_gaps).map((i) => i.archived_milestone).sort(),
      ARCHIVES.map((a) => a.label).sort(),
    );
    assert.deepEqual(warningsOf(r.stderr), []);
  });
});

// ─── #7419 — a seed id carried by more than one file ────────────────────────

describe('#7419: acknowledge writes a seed only when the id names one file', () => {
  const seedPath = (project, name) => path.join(project.tmpDir, '.planning', 'seeds', name);
  const writeSeed = (project, name, fields = []) => {
    fs.mkdirSync(path.dirname(seedPath(project, name)), { recursive: true });
    fs.writeFileSync(seedPath(project, name), ['---', 'status: dormant', ...fields, '---', '', `# ${name}`, ''].join('\n'));
  };
  const ackSeed = (project, seedId) =>
    run(project, ['audit-open', 'acknowledge', '--category', 'seeds', '--seed-id', seedId, '--milestone', 'v9.0']);

  const ackChanges = (project, seedId) => {
    const before = snapshot(project.tmpDir);
    const r = ackSeed(project, seedId);
    assert.ok(r.success, r.error);
    return changedFiles(before, snapshot(project.tmpDir));
  };

  for (const [label, twin] of [
    ['closed', ['status: implemented']],
    ['already acknowledged', ['status: dormant', 'audit_acknowledged:', '  milestone: v8.0', '  at: 2026-01-01', '  status: dormant']],
  ]) {
    test(`#7419: a twin that is ${label} does not block the open seed`, (t) => {
      const project = newProject(t, 'gsd-7419-seedtwin-');
      writeSeed(project, 'SEED-001-b.md');
      fs.writeFileSync(seedPath(project, 'SEED-001-a.md'), ['---', ...twin, '---', ''].join('\n'));
      assert.deepEqual(ackChanges(project, 'SEED-001'), ['.planning/seeds/SEED-001-b.md']);
    });
  }

  test('#7419: an unreadable seed file does not hide the others, and audit-open says seeds were not checked', (t) => {
    const project = newProject(t, 'gsd-7419-seedunread-');
    writeSeed(project, 'SEED-001-good.md');
    writeSeed(project, 'SEED-002-bad.md');
    const bad = seedPath(project, 'SEED-002-bad.md');
    fs.chmodSync(bad, 0o000);
    try {
      let readable = true;
      try {
        fs.readFileSync(bad);
      } catch {
        readable = false;
      }
      if (readable) {
        t.skip('this user or platform reads a file with no permissions');
        return;
      }

      const report = run(project, ['audit-open']);
      assert.ok(report.success, report.error);
      assert.match(report.output, /Not checked: seeds could not be read\./);

      const r = ackSeed(project, 'SEED-001');
      assert.ok(r.success, r.error);
      assert.match(fs.readFileSync(seedPath(project, 'SEED-001-good.md'), 'utf-8'), /audit_acknowledged/);
    } finally {
      fs.chmodSync(bad, 0o600);
    }
  });

  test('#7419: a linked seed file does not block the open one', (t) => {
    const project = newProject(t, 'gsd-7419-seedlink-');
    writeSeed(project, 'SEED-001-b.md');
    const outside = path.join(project.tmpDir, 'outside.md');
    fs.writeFileSync(outside, '---\nid: SEED-001\nstatus: dormant\n---\n');
    if (!symlinkOrSkip(t, outside, seedPath(project, 'SEED-001-a.md'))) return;
    assert.deepEqual(ackChanges(project, 'SEED-001'), ['.planning/seeds/SEED-001-b.md']);
  });

  test('#7419: two open seeds with one id are refused, and each file name still works', (t) => {
    const project = newProject(t, 'gsd-7419-seeddup-');
    writeSeed(project, 'SEED-001-a.md');
    writeSeed(project, 'SEED-001-b.md');
    const before = snapshot(project.tmpDir);
    const r = ackSeed(project, 'SEED-001');
    assert.ok(!r.success);
    assert.match(r.error, /SEED-001-a\.md.*SEED-001-b\.md.*without \.md/);
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
    assert.deepEqual(ackChanges(project, 'SEED-001-b'), ['.planning/seeds/SEED-001-b.md']);
  });

  test('#7419: a file name wins over a seed that only shares that id', (t) => {
    const project = newProject(t, 'gsd-7419-seedstem-');
    writeSeed(project, 'SEED-001-b.md');
    writeSeed(project, 'SEED-001.md');
    assert.deepEqual(ackChanges(project, 'SEED-001'), ['.planning/seeds/SEED-001.md']);
  });

  test('#7419 control: a seed that is already acknowledged can be acknowledged again', (t) => {
    const project = newProject(t, 'gsd-7419-seedagain-');
    writeSeed(project, 'SEED-004-x.md');
    for (let i = 0; i < 2; i += 1) {
      const r = ackSeed(project, 'SEED-004');
      assert.ok(r.success, r.error);
    }
  });

  test('#7419: seeds whose ids name each other are each acknowledged by the printed value', (t) => {
    const project = newProject(t, 'gsd-7419-seedswap-');
    writeSeed(project, 'SEED-001.md', ['id: SEED-002']);
    writeSeed(project, 'SEED-002.md', ['id: SEED-001']);
    for (const [seedId, file] of [['SEED-002', 'SEED-001.md'], ['SEED-001', 'SEED-002.md']]) {
      const before = snapshot(project.tmpDir);
      const r = ackSeed(project, seedId);
      assert.ok(r.success, r.error);
      assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), [`.planning/seeds/${file}`]);
    }
  });

  test('#7419 control: a single seed is acknowledged by its id or its file stem', (t) => {
    for (const seedId of ['SEED-003', 'SEED-003-only']) {
      const project = newProject(t, 'gsd-7419-seedone-');
      writeSeed(project, 'SEED-003-only.md');
      const r = ackSeed(project, seedId);
      assert.ok(r.success, r.error);
    }
  });
});

// ─── #7419 — the report says what it did not check ──────────────────────────

describe('#7419: a category that could not be read is not reported as clear', () => {
  for (const [label, items] of [['empty', []], ['non-empty', ['todos/pending/a.md']]]) {
    test(`#7419: the ${label} report names the unread category`, (t) => {
      const project = newProject(t, 'gsd-7419-unread-');
      // A file where a folder belongs cannot be listed.
      fs.writeFileSync(path.join(project.tmpDir, '.planning', 'seeds'), 'not a folder\n');
      for (const rel of items) {
        const file = path.join(project.tmpDir, '.planning', ...rel.split('/'));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'todo\n');
      }
      const r = run(project, ['audit-open']);
      assert.ok(r.success, r.error);
      assert.match(r.output, /Not checked: seeds could not be read\./);
      assert.doesNotMatch(r.output, /All artifact types clear/);
    });
  }
});

// ─── #7419 — no raw control characters in path errors ───────────────────────

describe('#7419: path errors escape control characters', () => {
  const HOSTILE = '\u001b[31m\nforged';
  const clean = (text) => {
    assert.ok(!text.includes('\u001b'), JSON.stringify(text));
    assert.ok(!text.includes('\nforged'), JSON.stringify(text));
  };
  const planning = require('../gsd-core/bin/lib/planning-workspace.cjs');

  test('#7419: a path that leaves the allowed directory', (t) => {
    const project = newProject(t, 'gsd-7419-esc-');
    const r = run(project, ['audit-open', 'acknowledge', '--category', 'threads', '--milestone', 'v9.0', '--slug', `../../../x${HOSTILE}`]);
    assert.ok(!r.success);
    assert.match(r.error, /Path escapes allowed directory/);
    clean(r.error);
  });

  for (const [label, ws, project] of [
    ['GSD_PROJECT', null, `../a${HOSTILE}`],
    ['GSD_WORKSTREAM', `../a${HOSTILE}`, null],
  ]) {
    test(`#7419: an invalid ${label}`, () => {
      assert.throws(() => planning.planningDirFrom('/p', ws, project), (error) => {
        assert.match(error.message, new RegExp(`^${label} contains invalid path characters: `));
        clean(error.message);
        return true;
      });
    });
  }

  for (const [label, rel, args] of [
    ['audit-uat', 'phases/01-\u001bb/01-UAT.md', ['query', 'audit-uat']],
    ['acknowledge', 'seeds/SEED-001-\u001bb.md', ['audit-open', 'acknowledge', '--category', 'seeds', '--seed-id', 'SEED-001', '--milestone', 'v9.0']],
  ]) {
    test(`#7419: a read error from ${label} names the file escaped`, (t) => {
      if (process.platform === 'win32') {
        t.skip('Windows file names hold no control characters');
        return;
      }
      const project = newProject(t, 'gsd-7419-readerr-');
      const file = path.join(project.tmpDir, '.planning', ...rel.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '---\nstatus: dormant\n---\n');
      fs.chmodSync(file, 0o000);
      try {
        let readable = true;
        try {
          fs.readFileSync(file);
        } catch {
          readable = false;
        }
        if (readable) {
          t.skip('this user reads a file with no permissions');
          return;
        }
        const r = run(project, args);
        assert.ok(!r.success);
        assert.match(r.error, /EACCES/);
        assert.ok(!r.error.includes('\u001b'), JSON.stringify(r.error));
      } finally {
        fs.chmodSync(file, 0o600);
      }
    });
  }

  test('#7419: audit-uat does not read an unreadable phases folder as an empty one', (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows does not remove read access by mode');
      return;
    }
    const project = newProject(t, 'gsd-7419-phasesmode-');
    const phasesDir = path.join(project.tmpDir, '.planning', 'phases');
    fs.mkdirSync(phasesDir, { recursive: true });
    fs.chmodSync(phasesDir, 0o000);
    try {
      let readable = true;
      try {
        fs.readdirSync(phasesDir);
      } catch {
        readable = false;
      }
      if (readable) {
        t.skip('this user reads a folder with no permissions');
        return;
      }
      const r = run(project, ['query', 'audit-uat']);
      assert.ok(!r.success);
      assert.match(r.error, /EACCES/);
    } finally {
      fs.chmodSync(phasesDir, 0o700);
    }
  });

  test('#7419 control: text without control characters is unchanged', () => {
    assert.throws(() => planning.planningDirFrom('/p', 'a/b', null), { message: 'GSD_WORKSTREAM contains invalid path characters: a/b' });
  });
});

// ─── #7419 — a folder that cannot be listed is not an empty one ─────────────

describe('#7419: a folder that cannot be listed is not an empty one', () => {
  const HALVES = [
    { label: 'the active phases folder', folder: '.planning/phases', phase: '01', flags: [], kept: '02' },
    { label: 'an archive version folder', folder: '.planning/milestones/v1.0-phases', phase: '02', flags: ['--archived-milestone', 'v1.0'], kept: '01' },
    { label: 'an archived phase folder', folder: '.planning/milestones/v1.0-phases/02-z', phase: '02', flags: ['--archived-milestone', 'v1.0'], kept: '01' },
  ];

  /** True when `folder` still opens a file of its own after the chmod (root, Windows). */
  const stillOpen = (folder, mode) => {
    fs.chmodSync(folder, mode);
    try {
      const [first] = fs.readdirSync(folder);
      fs.statSync(path.join(folder, first));
      return true;
    } catch {
      return false;
    }
  };

  for (const { label, folder, phase, flags, kept } of HALVES) {
    for (const mode of [0o000, 0o444]) {
      test(`#7419: ${label} with mode ${mode.toString(8)} is said by all three commands`, (t) => {
        const project = newProject(t, 'gsd-7419-unlisted-');
        seedPhase(project.tmpDir, { phase: '01', rel: '.planning/phases/01-a' });
        seedPhase(project.tmpDir, { phase: '02', rel: '.planning/milestones/v1.0-phases/02-z' });
        const full = path.join(project.tmpDir, ...folder.split('/'));
        try {
          if (stillOpen(full, mode)) {
            t.skip('this platform or user reads through the mode');
            return;
          }
          const open = openAudit(project);
          for (const category of CATEGORIES) {
            assert.ok(open.items[category].some((item) => item.scan_error), `${category}: ${JSON.stringify(open.items[category])}`);
            assert.ok(open.items[category].some((item) => item.phase === kept), `${category}: ${JSON.stringify(open.items[category])}`);
          }
          for (const args of [
            ['query', 'audit-uat'],
            ['audit-open', 'acknowledge', '--category', 'uat_gaps', '--milestone', 'v9.0', '--phase', phase, '--file', `${phase}-UAT.md`, ...flags],
          ]) {
            const r = run(project, args);
            assert.ok(!r.success, `${args.join(' ')}: ${r.output}`);
            assert.match(r.error, /EACCES/, args.join(' '));
          }
        } finally {
          fs.chmodSync(full, 0o700);
        }
      });
    }
  }

  test('#7419: nothing is printed from a quick folder linked outside', (t) => {
    const project = newProject(t, 'gsd-7419-quickout-');
    const inside = path.join(project.tmpDir, 'elsewhere', 'quick', 'outside-name');
    fs.mkdirSync(inside, { recursive: true });
    fs.mkdirSync(path.join(project.tmpDir, '.planning'), { recursive: true });
    if (!symlinkOrSkip(t, path.join(project.tmpDir, 'elsewhere', 'note.md'), path.join(inside, 'SUMMARY.md'))) return;
    if (!symlinkOrSkip(t, path.dirname(inside), path.join(project.tmpDir, '.planning', 'quick'))) return;

    const r = captured(project, ['audit-open', '--json']);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(warningsOf(r.stderr).length, 1, r.stderr);
    assert.ok(!r.stderr.includes('outside-name'), r.stderr);
  });

  test('#7419: a linked README beside the phases and quick tasks is not named', (t) => {
    const project = newProject(t, 'gsd-7419-readme-');
    const target = path.join(project.tmpDir, 'note.md');
    fs.writeFileSync(target, '# note\n');
    for (const dir of ['phases', 'quick']) {
      fs.mkdirSync(path.join(project.tmpDir, '.planning', dir), { recursive: true });
      if (!symlinkOrSkip(t, target, path.join(project.tmpDir, '.planning', dir, 'README.md'))) return;
    }

    for (const args of [['audit-open', '--json'], ['query', 'audit-uat']]) {
      const r = captured(project, args);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.deepEqual(warningsOf(r.stderr), [], args.join(' '));
    }
  });
});

// ─── #7419 — archives with a suffixed version ───────────────────────────────

describe('#7419: the audit lists an archive with a suffixed version', () => {
  const HELD = [
    { label: 'v1.0-rc1', phase: '01', rel: '.planning/milestones/v1.0-rc1-phases/01-a' },
    { label: 'foo/v1.0-rc1', phase: '02', rel: '.planning/workstreams/foo/milestones/v1.0-rc1-phases/02-b' },
  ];

  test('#7419: its items are listed by audit-open and audit-uat and acknowledged with the printed values', (t) => {
    const project = newProject(t, 'gsd-7419-rc-');
    for (const held of HELD) seedPhase(project.tmpDir, held);
    const labels = HELD.map((h) => h.label).sort();

    const uat = runJson(project, ['query', 'audit-uat']);
    assert.deepEqual([...new Set(uat.results.map((r) => r.archived_milestone))].sort(), labels);
    const { items } = openAudit(project);
    for (const category of CATEGORIES) {
      assert.deepEqual(items[category].map((i) => i.archived_milestone).sort(), labels, category);
      for (const item of items[category]) {
        const r = acknowledge(project, category, item);
        assert.ok(r.success, `${category} ${item.archived_milestone}: ${r.error}`);
      }
    }
    const after = openAudit(project).items;
    for (const category of CATEGORIES) assert.deepEqual(after[category], [], category);
  });

  test('#7419 control: phases list --include-archived keeps to numeric versions', (t) => {
    const project = newProject(t, 'gsd-7419-rclist-');
    seedPhase(project.tmpDir, HELD[0]);
    seedPhase(project.tmpDir, { phase: '03', rel: '.planning/milestones/v2.0-phases/03-c' });
    const { directories } = runJson(project, ['phases', 'list', '--include-archived']);
    assert.deepEqual(directories.filter((d) => d.includes('[')), ['03-c [v2.0]']);
  });
});

// ─── #7419 — acknowledge writes only what the audit listed ──────────────────

describe('#7419: acknowledge writes only what the audit listed', () => {
  const TASK = '260101-abc-x';
  const SUMMARY = `.planning/quick/${TASK}/${TASK}-SUMMARY.md`;
  const STATE = '---\nstatus: gaps_found\n---\n## Deferred Items\n\n- precious state\n';
  const at = (project, rel) => path.join(project.tmpDir, ...rel.split('/'));
  const put = (project, rel, content) => {
    fs.mkdirSync(path.dirname(at(project, rel)), { recursive: true });
    fs.writeFileSync(at(project, rel), content);
  };
  const link = (t, project, target, rel) => {
    fs.mkdirSync(path.dirname(at(project, rel)), { recursive: true });
    return symlinkOrSkip(t, at(project, target), at(project, rel));
  };
  const ack = (project, category, ...flags) => run(project, ['audit-open', 'acknowledge', '--category', category, '--milestone', 'v9.0', ...flags]);
  const quickAck = (project) => ack(project, 'quick_tasks', '--dir', TASK);
  const REMEDY = /it is a link.*stays open; resolve it in the file itself, or replace the link by the file/;
  // Only a phase report can also be resolved through its link.
  const LINKED = /it is a link; replace the link by the file/;
  const newTask = (t, prefix) => {
    const project = newProject(t, prefix);
    put(project, '.planning/STATE.md', STATE);
    put(project, `.planning/quick/${TASK}/PLAN.md`, '# plan\n');
    return project;
  };

  for (const [label, target, seeded] of [
    ['to STATE.md', '.planning/STATE.md', false],
    ['to nothing', '.planning/nowhere.md', false],
    ['outside the planning folder', 'elsewhere/o.md', true],
  ]) {
    test(`#7419: a quick task whose summary is a link ${label} stays listed, and acknowledge refuses it`, (t) => {
      const project = newTask(t, 'gsd-7419-quicklink-');
      if (seeded) put(project, target, 'precious\n');
      if (!link(t, project, target, SUMMARY)) return;
      const before = snapshot(project.tmpDir);

      const listed = captured(project, ['audit-open', '--json']);
      assert.equal(listed.exitCode, 0, listed.stderr);
      assert.deepEqual(JSON.parse(listed.stdout).items.quick_tasks.map((item) => item.status), ['missing']);
      const warnings = warningsOf(listed.stderr);
      assert.equal(warnings.length, 1, listed.stderr);
      assert.ok(warnings[0].includes(`${TASK}-SUMMARY.md`), listed.stderr);

      const r = quickAck(project);
      assert.ok(!r.success, r.output);
      assert.match(r.error, LINKED);
      assert.doesNotMatch(r.error, /stays open/);
      assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
    });
  }

  test('#7419: a quick task with a folder where its summary goes stays listed, and acknowledge refuses it', (t) => {
    const project = newTask(t, 'gsd-7419-quickdir-');
    fs.mkdirSync(at(project, SUMMARY));
    const before = snapshot(project.tmpDir);

    assert.deepEqual(openAudit(project).items.quick_tasks.map((item) => item.status), ['missing']);
    const r = quickAck(project);
    assert.ok(!r.success, r.output);
    assert.match(r.error, /refusing to acknowledge .*stays open; write the summary as a file at that name/);
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  test('#7419: a --dir with a trailing slash names its task', (t) => {
    const project = newTask(t, 'gsd-7419-slash-');
    const r = ack(project, 'quick_tasks', '--dir', `${TASK}/`);
    assert.ok(r.success, r.error);
    assert.match(fs.readFileSync(at(project, SUMMARY), 'utf-8'), /audit_acknowledged/);
  });

  test('#7419: a linked quick task folder is not written', (t) => {
    const project = newProject(t, 'gsd-7419-quickfolder-');
    put(project, `.planning/store/${TASK}-SUMMARY.md`, '---\nstatus: partial\n---\n');
    fs.mkdirSync(at(project, '.planning/quick'), { recursive: true });
    if (!link(t, project, '.planning/store', `.planning/quick/${TASK}`)) return;
    const before = snapshot(project.tmpDir);

    const r = quickAck(project);
    assert.ok(!r.success, r.output);
    assert.match(r.error, /it is a link/);
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  for (const [category, rel, flags] of [
    ['debug_sessions', '.planning/debug/x.md', ['--slug', 'x']],
    ['threads', '.planning/threads/x.md', ['--slug', 'x']],
    ['todos', '.planning/todos/pending/x.md', ['--filename', 'x.md']],
    ['seeds', '.planning/seeds/SEED-001-x.md', ['--seed-id', 'SEED-001-x']],
  ]) {
    const control = category === 'seeds' ? ' control:' : ':';
    test(`#7419${control} acknowledge --category ${category} does not write through a link`, (t) => {
      const project = newProject(t, 'gsd-7419-flatwrite-');
      put(project, '.planning/STATE.md', STATE);
      if (!link(t, project, '.planning/STATE.md', rel)) return;
      const before = snapshot(project.tmpDir);

      const r = ack(project, category, ...flags);
      assert.ok(!r.success, r.output);
      if (category !== 'seeds') assert.match(r.error, LINKED);
      assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
    });
  }

  test('#7419: debug_sessions refuses the knowledge base, which the audit never lists', (t) => {
    const project = newProject(t, 'gsd-7419-kb-');
    put(project, '.planning/debug/knowledge-base.md', '# knowledge\n');
    const before = snapshot(project.tmpDir);

    const r = ack(project, 'debug_sessions', '--slug', 'knowledge-base');
    assert.ok(!r.success, r.output);
    assert.match(r.error, /the audit does not list it/);
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  test('#7419: a todo whose printed name is also that of a link leaving todos/ is acknowledged', (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows file names hold no control characters');
      return;
    }
    const project = newProject(t, 'gsd-7419-twinlink-');
    put(project, '.planning/todos/pending/a\u001bb.md', 'todo\n');
    put(project, 'elsewhere/o.md', 'precious\n');
    if (!link(t, project, 'elsewhere/o.md', '.planning/todos/pending/a\\x1bb.md')) return;

    const r = ack(project, 'todos', '--filename', 'a\\x1bb.md');
    assert.ok(r.success, r.error);
    assert.match(fs.readFileSync(at(project, '.planning/todos/pending/a\u001bb.md'), 'utf-8'), /audit_acknowledged/);
    assert.equal(fs.readFileSync(at(project, 'elsewhere/o.md'), 'utf-8'), 'precious\n');
  });

  // The command runs in this process, so a replaced `fs` method is one it calls.
  // GSD_TEST_CLI_MODE=process runs it in a child, which the replacement cannot reach.
  const spawnsTheCli = process.env.GSD_TEST_CLI_MODE === 'process'
    && 'GSD_TEST_CLI_MODE=process runs the CLI in a child, which the in-process `fs` swap cannot reach';

  // The summary is a file when its folder is listed, then a link to a file of the
  // same name, so only a link check made before resolving it can refuse.
  test('#7419: a quick task summary that becomes a link after it was listed is refused', { skip: spawnsTheCli }, (t) => {
    const project = newProject(t, 'gsd-7419-quickswap-');
    const other = `.planning/store/${TASK}-SUMMARY.md`;
    const content = '---\nstatus: incomplete\n---\nanother record\n';
    put(project, '.planning/STATE.md', STATE);
    put(project, other, content);
    // Made up front, so a system without links skips here; the listing moves it over the summary.
    if (!link(t, project, other, '.planning/spare-link')) return;
    put(project, `.planning/quick/${TASK}/PLAN.md`, '# plan\n');
    put(project, SUMMARY, '---\nstatus: incomplete\n---\n');
    const readdir = fs.readdirSync;
    const realpath = fs.realpathSync;
    let swapped = false;
    let r;
    // Should the link be resolved all the same, it is a file again right after.
    const swapBack = (resolve) => function (file, ...rest) {
      const result = resolve.call(this, file, ...rest);
      if (swapped && String(file).endsWith(`${TASK}-SUMMARY.md`) && fs.lstatSync(at(project, SUMMARY)).isSymbolicLink()) {
        fs.unlinkSync(at(project, SUMMARY));
        fs.writeFileSync(at(project, SUMMARY), '---\nstatus: incomplete\n---\n');
      }
      return result;
    };

    try {
      fs.readdirSync = function (dir, ...rest) {
        const result = readdir.call(this, dir, ...rest);
        if (!swapped && path.basename(String(dir)) === TASK) {
          swapped = true;
          fs.renameSync(at(project, '.planning/spare-link'), at(project, SUMMARY));
        }
        return result;
      };
      fs.realpathSync = Object.assign(swapBack(realpath), { native: swapBack(realpath.native) });
      r = quickAck(project);
    } finally {
      fs.readdirSync = readdir;
      fs.realpathSync = realpath;
    }
    assert.ok(swapped, 'the summary was not swapped');
    assert.equal(fs.readFileSync(at(project, other), 'utf-8'), content);
    assert.equal(fs.readFileSync(at(project, '.planning/STATE.md'), 'utf-8'), STATE);
    assert.ok(!r.success, r.output);
    assert.match(r.error, LINKED);
  });

  test('#7419: acknowledge --category uat_gaps never writes to the old target of a link replaced meanwhile', { skip: spawnsTheCli }, (t) => {
    const project = newProject(t, 'gsd-7419-swap-');
    const rel = '.planning/phases/01-a/01-UAT.md';
    put(project, '.planning/STATE.md', STATE);
    if (!link(t, project, '.planning/STATE.md', rel)) return;
    const tail = rel.split('/').slice(-2).join(path.sep);
    const realpath = fs.realpathSync;
    let done = false;
    let r;
    // The link becomes a real file right after it is first resolved, which is while
    // the reports are listed. The link check then sees a file, so that file is written.
    const swapAfter = (resolve) => function (file, ...rest) {
      const result = resolve.call(this, file, ...rest);
      if (!done && String(file).endsWith(tail)) {
        done = true;
        fs.unlinkSync(at(project, rel));
        fs.writeFileSync(at(project, rel), '---\nstatus: open\n---\n');
      }
      return result;
    };

    try {
      fs.realpathSync = Object.assign(swapAfter(realpath), { native: swapAfter(realpath.native) });
      r = ack(project, 'uat_gaps', '--phase', '01', '--file', '01-UAT.md');
    } finally {
      fs.realpathSync = realpath;
    }
    assert.ok(!fs.lstatSync(at(project, rel)).isSymbolicLink(), 'the link was not swapped');
    assert.ok(r.success, r.error);
    assert.match(fs.readFileSync(at(project, rel), 'utf-8'), /audit_acknowledged/);
    assert.equal(fs.readFileSync(at(project, '.planning/STATE.md'), 'utf-8'), STATE);
  });

  // A linked thread is refused from the folder listing, so this swap goes the other way.
  test('#7419: a thread that becomes a link after it was listed is refused', { skip: spawnsTheCli }, (t) => {
    const project = newProject(t, 'gsd-7419-threadswap-');
    const thread = '.planning/threads/t.md';
    put(project, '.planning/STATE.md', STATE);
    // Made up front, so a system without links skips here; the listing moves it over the thread.
    if (!link(t, project, '.planning/STATE.md', '.planning/spare-link')) return;
    put(project, thread, '---\nstatus: open\n---\n');
    const readdir = fs.readdirSync;
    let done = false;
    let r;

    try {
      fs.readdirSync = function (dir, ...rest) {
        const result = readdir.call(this, dir, ...rest);
        if (!done && path.basename(String(dir)) === 'threads') {
          done = true;
          fs.renameSync(at(project, '.planning/spare-link'), at(project, thread));
        }
        return result;
      };
      r = ack(project, 'threads', '--slug', 't');
    } finally {
      fs.readdirSync = readdir;
    }
    assert.ok(fs.lstatSync(at(project, thread)).isSymbolicLink(), 'the thread was not swapped');
    assert.ok(!r.success, r.output);
    assert.match(r.error, LINKED);
    assert.equal(fs.readFileSync(at(project, '.planning/STATE.md'), 'utf-8'), STATE);
  });

  test('#7419: a seed that becomes a link after it was listed is refused', { skip: spawnsTheCli }, (t) => {
    const project = newProject(t, 'gsd-7419-seedswap-');
    const seed = '.planning/seeds/SEED-001-a.md';
    put(project, '.planning/STATE.md', STATE);
    // Made up front, so a system without links skips here; the command moves it over the seed.
    if (!link(t, project, '.planning/STATE.md', '.planning/spare-link')) return;
    put(project, seed, '---\nid: SEED-001\nstatus: dormant\n---\n# seed\n');
    const spare = at(project, '.planning/spare-link');
    const read = fs.readFileSync;
    let r;

    try {
      fs.readFileSync = function (file, ...rest) {
        const result = read.call(this, file, ...rest);
        if (String(file).endsWith('SEED-001-a.md') && fs.existsSync(spare)) fs.renameSync(spare, at(project, seed));
        return result;
      };
      r = ack(project, 'seeds', '--seed-id', 'SEED-001');
    } finally {
      fs.readFileSync = read;
    }
    assert.ok(fs.lstatSync(at(project, seed)).isSymbolicLink(), 'the seed was not swapped');
    assert.ok(!r.success, r.output);
    assert.match(r.error, LINKED);
    assert.equal(fs.readFileSync(at(project, '.planning/STATE.md'), 'utf-8'), STATE);
  });

  test('#7419: a --slug that walks to another planning file is not found', (t) => {
    const project = newProject(t, 'gsd-7419-walk-');
    put(project, '.planning/STATE.md', STATE);
    put(project, '.planning/threads/t.md', '---\nstatus: open\n---\n');
    const before = snapshot(project.tmpDir);

    const r = ack(project, 'threads', '--slug', '../STATE');
    assert.ok(!r.success, r.output);
    assert.match(r.error, /file not found: /);
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  const ACTIVE = '.planning/phases/01-a';
  const ARCHIVED = '.planning/milestones/v1.0-phases/01-a';
  const AT_V1 = ['--archived-milestone', 'v1.0'];
  // An active report may link to any file inside `.planning`, an archived one only inside
  // its phase folder. audit-uat keeps an active VERIFICATION to its phase folder (#5118).
  for (const [label, phasesRel, flags, target, open, uat] of [
    ['an active report that is a link to STATE.md', ACTIVE, [], '.planning/STATE.md', 1, ['deferred']],
    ['an active report that is a link to a file of its own phase', ACTIVE, [], `${ACTIVE}/notes.md`, 1, ['deferred', 'verification']],
    ['an archived report that is a link to a file of its own phase', ARCHIVED, AT_V1, `${ARCHIVED}/notes.md`, 1, ['deferred', 'verification']],
    ['an archived report that is a link to STATE.md', ARCHIVED, AT_V1, '.planning/STATE.md', 0, []],
  ]) {
    const control = open ? ':' : ' control:';
    test(`#7419${control} ${label} is ${open ? 'listed' : 'left out and named'}, and not written`, (t) => {
      const project = newProject(t, 'gsd-7419-reportlink-');
      put(project, target, `${GAPS_FOUND}## Deferred Items\n\n- precious state\n`);
      if (!link(t, project, target, `${phasesRel}/deferred-items.md`)) return;
      if (!link(t, project, target, `${phasesRel}/01-VERIFICATION.md`)) return;
      const before = snapshot(project.tmpDir);

      const listed = captured(project, ['audit-open', '--json']);
      assert.equal(listed.exitCode, 0, listed.stderr);
      const { items } = JSON.parse(listed.stdout);
      assert.deepEqual([items.deferred_items.length, items.verification_gaps.length], [open, open]);
      assert.equal(warningsOf(listed.stderr).length, open ? 0 : 2, listed.stderr);
      assert.deepEqual(runJson(project, ['query', 'audit-uat']).results.map((r) => r.type).sort(), uat);

      for (const [category, file, extra] of [
        ['deferred_items', 'deferred-items.md', ['--text', 'precious state']],
        ['verification_gaps', '01-VERIFICATION.md', []],
      ]) {
        const r = ack(project, category, '--phase', '01', '--file', file, ...flags, ...extra);
        assert.ok(!r.success, `${category}: ${r.output}`);
        assert.match(r.error, open ? REMEDY : /it links outside/, category);
      }
      assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
    });
  }

  const ESC = 'a\u001bb';
  for (const [category, rel, flag] of [
    ['debug_sessions', `.planning/debug/${ESC}.md`, '--slug'],
    ['threads', `.planning/threads/${ESC}.md`, '--slug'],
    ['todos', `.planning/todos/pending/${ESC}.md`, '--filename'],
    ['quick_tasks', `.planning/quick/260101-${ESC}/PLAN.md`, '--dir'],
    ['uat_gaps', `.planning/phases/01-a/01-${ESC}-UAT.md`, '--file'],
  ]) {
    test(`#7419: acknowledge --category ${category} takes the printed form of a name with a control character`, (t) => {
      if (process.platform === 'win32') {
        t.skip('Windows file names hold no control characters');
        return;
      }
      const project = newProject(t, 'gsd-7419-printed-');
      // `open` is a status every one of these categories lists; a thread marked `testing` is not open.
      put(project, rel, '---\nstatus: open\n---\n\n### 1. A\nexpected: x\nresult: pending\n');
      const [item] = openAudit(project).items[category];
      // A quick task folder dated YYMMDD prints no `date`; its `slug` is then the whole folder name.
      const dir = item.date ? `${item.date}-${item.slug}` : item.slug;
      const value = { '--slug': item.slug, '--filename': item.filename, '--dir': dir, '--file': item.file }[flag];
      assert.ok(!value.includes('\u001b'), JSON.stringify(value));

      const r = ack(project, category, ...(flag === '--file' ? ['--phase', item.phase] : []), flag, value);
      assert.ok(r.success, r.error);
      assert.deepEqual(openAudit(project).items[category], []);
    });
  }

  test('#7419: a printed value that names two files is refused', (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows file names hold no control characters');
      return;
    }
    const project = newProject(t, 'gsd-7419-twoprinted-');
    put(project, `.planning/threads/${ESC}.md`, '---\nstatus: open\n---\n');
    put(project, '.planning/threads/a\\x1bb.md', '---\nstatus: open\n---\n');
    const before = snapshot(project.tmpDir);

    const r = ack(project, 'threads', '--slug', 'a\\x1bb');
    assert.ok(!r.success, r.output);
    assert.match(r.error, /more than one/);
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });

  test('#7419: acknowledge says that a quick task folder name is too long for a summary file', (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows limits the whole path');
      return;
    }
    const project = newProject(t, 'gsd-7419-longack-');
    const name = 'm'.repeat(250);
    put(project, `.planning/quick/${name}/PLAN.md`, '# plan\n');
    const r = ack(project, 'quick_tasks', '--dir', name);
    assert.ok(!r.success, r.output);
    assert.match(r.error, /the folder name is too long for a summary file; shorten it/);
    assert.doesNotMatch(r.error, /ENAMETOOLONG/);
  });

  test('#7419 control: a quick task folder with a long name is listed and leaves the category checked', (t) => {
    if (process.platform === 'win32') {
      t.skip('Windows limits the whole path');
      return;
    }
    const project = newProject(t, 'gsd-7419-longname-');
    put(project, `.planning/quick/${'m'.repeat(250)}/PLAN.md`, '# plan\n');
    assert.deepEqual(openAudit(project).items.quick_tasks.map((item) => [item.status, item.scan_error]), [['missing', undefined]]);
  });

  /** True after the chmod when `folder` can be listed and searched all the same (root, Windows). */
  const stillListed = (folder, mode) => {
    fs.chmodSync(folder, mode);
    try {
      fs.readdirSync(folder);
      fs.accessSync(folder, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  /** Runs `check` while `rel` has `mode`; skips where the mode takes nothing away. */
  const withMode = (t, project, rel, mode, check) => {
    const folder = at(project, rel);
    try {
      if (process.platform === 'win32' || stillListed(folder, mode)) {
        t.skip('this platform or user reads through the mode');
        return;
      }
      check();
    } finally {
      fs.chmodSync(folder, 0o700);
    }
  };

  for (const [category, rel, flags] of [
    ['debug_sessions', '.planning/debug/x.md', ['--slug', 'x']],
    ['threads', '.planning/threads/x.md', ['--slug', 'x']],
    ['todos', '.planning/todos/pending/x.md', ['--filename', 'x.md']],
    ['quick_tasks', SUMMARY, ['--dir', TASK]],
  ]) {
    for (const mode of [0o000, 0o444]) {
      test(`#7419: acknowledge --category ${category} gives the read error for a folder with mode ${mode.toString(8)}`, (t) => {
        const project = newProject(t, 'gsd-7419-flatmode-');
        put(project, rel, '---\nstatus: open\n---\n');
        const folder = category === 'quick_tasks' ? '.planning/quick' : path.posix.dirname(rel);
        withMode(t, project, folder, mode, () => {
          const r = ack(project, category, ...flags);
          assert.ok(!r.success, r.output);
          assert.match(r.error, /EACCES/);
          assert.doesNotMatch(r.error, /not found/);
        });
      });
    }
  }

  for (const mode of [0o333, 0o111]) {
    test(`#7419: a quick task folder with mode ${mode.toString(8)} is not read as one with no summary`, (t) => {
      const project = newProject(t, 'gsd-7419-quickmode-');
      const content = '---\nstatus: incomplete\n---\nprecious body\n';
      put(project, SUMMARY, content);
      put(project, '.planning/quick/260102-def-y/SUMMARY.md', '---\nstatus: partial\n---\n');
      withMode(t, project, `.planning/quick/${TASK}`, mode, () => {
        const listed = captured(project, ['audit-open', '--json']);
        const items = JSON.parse(listed.stdout).items.quick_tasks;
        assert.ok(warningsOf(listed.stderr).some((line) => line.includes(TASK)), listed.stderr);
        assert.ok(items.some((item) => item.scan_error), JSON.stringify(items));
        assert.deepEqual(items.filter((item) => !item.scan_error).map((item) => item.status), ['partial']);
        const r = quickAck(project);
        assert.ok(!r.success, r.output);
        assert.match(r.error, /EACCES/);
      });
      assert.equal(fs.readFileSync(at(project, SUMMARY), 'utf-8'), content);
    });
  }

  test('#7419: a refused write names the path on the error, so the router can escape it', (t) => {
    const project = newProject(t, 'gsd-7419-enxio-');
    fs.mkdirSync(at(project, '.planning'), { recursive: true });
    if (!link(t, project, '.planning/loop', '.planning/loop')) return;
    const target = path.join(at(project, '.planning/loop'), 'x.md');
    const { platformWriteSync } = require('../gsd-core/bin/lib/shell-command-projection.cjs');
    assert.throws(() => platformWriteSync(target, 'x'), (error) => {
      assert.equal(error.code, 'ENXIO');
      assert.equal(error.path, target);
      return true;
    });
  });
});
