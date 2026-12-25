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

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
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

function phaseArtifacts(phase, tag) {
  return {
    [`${phase}-UAT.md`]: [
      '---', 'status: testing', '---', '', '## Tests', '',
      `### 1. Boot ${tag}`, 'expected: boots', 'result: pending', '',
    ].join('\n'),
    [`${phase}-VERIFICATION.md`]: `---\nstatus: gaps_found\n---\n# Verification ${tag}\n`,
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
  fs.unlinkSync(link);
  try {
    fs.symlinkSync(target, link);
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
          assert.match(r.error, /bare file name/, `${category} ${file}`);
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
        assert.ok(!acknowledge(project, category, item, args).success, `${category} ${args.join(' ')} must be refused`);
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
    assert.ok(!acknowledge(project, 'verification_gaps', item, [], env).success);
    assert.deepEqual(changedFiles(before, snapshot(project.tmpDir)), []);
  });
});
