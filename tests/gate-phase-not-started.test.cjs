'use strict';

/**
 * #7877, #6914: `check phase-not-started`, the one mapping from the disk status of a phase to "may a command
 * convert this phase". Disk status alone decides; the roadmap checkbox does not.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('fast-check');

const { createTempProject, cleanup, runGsdTools } = require('./helpers.cjs');
const { withFsFailure } = require('./helpers/fs-failure.cjs');
const { resolveProjectContext } = require('../gsd-core/bin/lib/project-context.cjs');
const { lookupRoadmapPhase, milestoneByLine, phaseList } = require('../gsd-core/bin/lib/roadmap.cjs');
const { phaseStartStatus, evaluatePhaseNotStarted } = require('../gsd-core/bin/lib/gate-phase-not-started.cjs');
const { DISK_STATUS } = require('../gsd-core/bin/lib/phase-status.cjs');

const PHASES = [
  { id: '8', folder: '08-eight' },
  { id: '12', folder: '12-twelve' },
  { id: '2.1', folder: '02.1-inserted' },
  { id: '12A', folder: '12A-letter' },
];

const FILES = {
  empty: [],
  discussed: ['CONTEXT'],
  researched: ['RESEARCH'],
  planned: ['01-PLAN'],
  partial: ['01-PLAN', '02-PLAN', '01-SUMMARY'],
  executed: ['01-PLAN', '01-SUMMARY'],
  complete: ['01-PLAN', '01-SUMMARY', 'VERIFICATION'],
};

const EXPECTED = {
  no_directory: 'not_started',
  empty: 'not_started',
  discussed: 'not_started',
  researched: 'not_started',
  planned: 'in_progress',
  partial: 'in_progress',
  executed: 'in_progress',
  complete: 'completed',
};

describe('check phase-not-started (#7877)', () => {
  let root;

  beforeEach(() => {
    root = createTempProject('gsd-gate-started-');
    const body = PHASES.map(({ id }) => `- [x] **Phase ${id}: Name ${id}**\n`).join('')
      + PHASES.map(({ id }) => `\n### Phase ${id}: Name ${id}\n\n**Goal:** g\n`).join('');
    fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), `# Roadmap\n\n${body}`);
  });
  afterEach(() => cleanup(root));

  function setDisk(folder, status) {
    const dir = path.join(root, '.planning', 'phases', folder);
    cleanup(dir);
    if (status === 'no_directory') return;
    fs.mkdirSync(dir, { recursive: true });
    const token = folder.split('-')[0];
    for (const name of FILES[status]) {
      const body = name === 'VERIFICATION' ? '---\nstatus: passed\n---\n' : '# x\n';
      fs.writeFileSync(path.join(dir, `${token}-${name}.md`), body);
    }
  }

  function gate(...args) {
    const result = runGsdTools(['check', 'phase-not-started', ...args], root);
    assert.equal(result.success, true, result.error);
    return JSON.parse(result.output);
  }

  test('parity: each disk status of src/phase-status.cts has one answer', () => {
    assert.deepEqual(Object.values(DISK_STATUS).sort(), Object.keys(EXPECTED).sort());
    for (const disk of Object.values(DISK_STATUS)) assert.equal(phaseStartStatus(disk), EXPECTED[disk], disk);
    assert.equal(phaseStartStatus('paused'), null);
    assert.equal(phaseStartStatus('constructor'), null);
  });

  for (const disk of Object.keys(EXPECTED)) {
    test(`disk status ${disk}`, () => {
      setDisk('08-eight', disk);
      const got = gate('8');
      assert.equal(got.disk_status, disk);
      assert.equal(got.status, EXPECTED[disk]);
      assert.equal(got.block, EXPECTED[disk] !== 'not_started');
      assert.equal(got.forced, false);
      assert.equal(got.message.includes('--force'), got.block);
    });
  }

  test('rows 2 and 3: a planned phase blocks without --force, for each spelling', () => {
    for (const { folder } of PHASES) setDisk(folder, 'planned');
    for (const phase of ['8', '08', '12', '2.1', '02.1', '12A', '12a']) {
      const blocked = gate(phase);
      assert.equal(blocked.block, true, phase);
      assert.equal(blocked.phase, phase);
      const forced = gate(phase, '--force');
      assert.equal(forced.block, false, phase);
      assert.equal(forced.forced, true, phase);
      assert.equal(forced.status, 'in_progress', phase);
    }
  });

  // Phase 1 is shipped (its details are collapsed) and phase 30 is planned: the report lists neither.
  for (const [milestone, id, folder] of [['shipped', '1', '01-old'], ['planned', '30', '30-later']]) {
    test(`a phase of a ${milestone} milestone gets the status of its folder`, () => {
      fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), ['# Roadmap', '',
        '<details>', '<summary>v1.0 (shipped)</summary>', '', '### Phase 1: Old', '', '</details>', '',
        '## Milestone v2.0: now', '', '### Phase 8: Name 8', '', '**Goal:** g', ''].join('\n'));
      fs.writeFileSync(path.join(root, '.planning', 'STATE.md'), '---\nmilestone: v2.0\n---\n');
      for (const disk of ['planned', 'partial', 'complete']) {
        setDisk(folder, disk);
        const got = gate(id);
        assert.deepEqual([got.disk_status, got.status, got.block], [disk, EXPECTED[disk], true], disk);
        assert.equal(gate(id, '--force').block, false, disk);
      }
    });
  }

  // ─── The complete rule of the start gate (design, "The start gate: complete rule") ─────────────
  const at = (...parts) => path.join(root, '.planning', ...parts);
  const section = (id, title = 'B') => `### Phase ${id}: ${title}\n\n**Goal:** g\n`;
  const CURRENT = `# Roadmap\n\n## Milestone v3.0: now\n\n${section('2')}`;
  const LATER = `# Roadmap\n\n## Milestone v3.0: now\n\n${section('1', 'A')}\n## Milestone v4.0: next\n\n${section('2')}`;
  const UNVERSIONED = `# Roadmap\n\n## Milestone v3.0: now\n\n${section('1', 'A')}\n## 📋 Later\n\n${section('2')}`;
  const SHIPPED = `# Roadmap\n\n## ✅ Milestone v1.0: old\n\n${section('2')}\n## Milestone v3.0: now\n\n${section('8', 'H')}`;
  // get-phase does not look inside <details>.
  const COLLAPSED = `# Roadmap\n\n<details>\n<summary>v1.0 (shipped)</summary>\n\n${section('2')}\n</details>\n\n## Milestone v3.0: now\n\n${section('8', 'H')}`;
  const PATCH = `# Roadmap\n\n## ✅ Milestone v1.0.1: old\n\n${section('2')}\n## Milestone v3.0: now\n\n${section('8', 'H')}`;
  // Headings grouped below a milestone, as the roadmap template writes them.
  const GROUPED = '# Roadmap\n\n## Phases\n\n### 🚧 v3.0 Now\n\n#### Phase 2: B\n\n**Goal:** g\n';
  // Shared details below the lists of the milestones.
  const shared = (inCurrent) => '# Roadmap\n\n## Phases\n\n<details>\n<summary>✅ v1.0 MVP - SHIPPED</summary>\n\n'
    + `- [x] **Phase 2: B**\n\n</details>\n\n### 🚧 v3.0 Now\n\n- [ ] **Phase ${inCurrent}: H**\n\n## Phase Details\n\n${section('2')}`;
  // Shared details below milestone bullets with ranges, as the roadmap template writes the bullets.
  const ranged = (shipped = 'Phases 1-4', current = 'Phases 5-6') => '# Roadmap\n\n## Milestones\n\n'
    + `- ✅ **v1.0 MVP** - ${shipped} (shipped 2026-01-01)\n- 🚧 **v3.0 Now** - ${current} (in progress)\n`
    + '- 📋 **v4.0 Next** - Phases 7-10 (planned)\n\n## Phase Details\n\n'
    + ['1', '2', '2.1', '5', '7'].map((id) => section(id)).join('\n');
  const NO_MILESTONE = `# Roadmap\n\n${section('1', 'A')}`;
  const BULLETS = `# Roadmap\n\n## Milestones\n\n- ✅ **v1.0 MVP** (shipped)\n- 🚧 **v3.0** (in progress)\n\n## Phases\n\n${section('1', 'A')}`;
  const archived = (version, folder) => `milestones/${version}-phases/${folder}`;
  // Restarted numbers: v1.0 is a range, and the current milestone stands in a bullet above a plain phase list.
  const restarted = ({ current = '', list = '- [ ] **Phase 1: B**\n' } = {}) => ({
    roadmap: '# Roadmap\n\n## Milestones\n\n- ✅ v1.0 MVP — Phases 1-4\n'
      + `- 🚧 **v1.1 Next** ${current}\n\n## Phases\n\n${list}\n## Phase Details\n\n${section('1')}\n${section('5')}`,
    milestone: 'v1.1',
  });
  const ONE = `# Roadmap\n\n## Milestone v1.0: now\n\n${section('1', 'A')}`;
  const CLOSED = `# Roadmap\n\n### ✅ v1.0 MVP\n\n${section('1', 'A')}`;
  const collapsed = (summary) => `# Roadmap\n\n## v1.1 New (In Progress)\n\n<details>\n<summary>${summary}</summary>\n\n${section('1', 'A')}\n</details>\n`;
  const listedBy = (bullets, id) => `# Roadmap\n\n## Milestones\n\n${bullets}\n## Phase Details\n\n${section(id)}`;
  const PROSE = `# Roadmap\n\nBuilt on v1.0.\n\n${section('1', 'A')}`;

  /** A phase folder below `.planning`, with a file for each name of `files`. */
  function folder(rel, files = ['PLAN']) {
    fs.mkdirSync(at(...rel.split('/')), { recursive: true });
    for (const name of files) {
      const token = /(\d+)[^/]*$/.exec(rel)[1];
      const body = name === 'VERIFICATION' ? '---\nstatus: passed\n---\n' : '# x\n';
      const plan = name === 'PLAN' || name === 'SUMMARY' ? '-01' : '';
      fs.writeFileSync(at(...rel.split('/'), `${token}${plan}-${name}.md`), body);
    }
  }

  // With bracket ids a number is not unique across milestones.
  const BRACKET = { phase_id_convention: 'bracket', project_code: 'GSD' };
  const BRACKETED = '# Roadmap\n\n## Milestone v2.0: now\n\n### [GSD.02] 01: a\n\n**Goal:** g\n\n'
    + '## Milestone v3.0: later\n\n### [GSD.03] 02: c\n\n**Goal:** g\n';
  const bracketed = (...folders) => ({ roadmap: BRACKETED, config: BRACKET, milestone: 'v2.0', folders });

  function scene({ roadmap = CURRENT, config = {}, folders = [], milestone = 'v3.0' }) {
    for (const rel of ['phases', 'milestones']) cleanup(at(rel));
    fs.mkdirSync(at('phases'), { recursive: true });
    fs.writeFileSync(at('ROADMAP.md'), roadmap);
    fs.writeFileSync(at('config.json'), JSON.stringify(config));
    // An empty `milestone` leaves the key out of STATE.md.
    fs.writeFileSync(at('STATE.md'), `---\n${milestone ? `milestone: ${milestone}\n` : ''}---\n# State\n`);
    for (const [rel, files] of folders) folder(rel, files);
  }

  /** `answer` is `blocked`, `not_started` or `unreadable`; it holds with and without --force. */
  function answers(phase, answer, cause) {
    for (const force of [false, true]) {
      const label = `${phase}, force ${force}`;
      const result = runGsdTools(['check', 'phase-not-started', phase, ...(force ? ['--force'] : [])], root);
      assert.equal(result.exitCode ?? 0, answer === 'unreadable' ? 69 : 0, `${label}: ${result.output}`);
      const got = JSON.parse(result.output);
      assert.equal(got.block, answer === 'unreadable' || (answer === 'blocked' && !force), `${label}: ${result.output}`);
      if (answer === 'unreadable') assert.match(got.message, cause, label);
      else assert.equal(got.status === 'not_started', answer === 'not_started', `${label}: ${result.output}`);
    }
  }

  const RULE = [
    ['a section of the current milestone without a live folder, two archives hold the number', 'not_started',
      { folders: [[archived('v1.0', '02-a')], [archived('v2.0', '02-b')]] }],
    ['a later section with a version, archives of other versions hold the number', 'not_started',
      { roadmap: LATER, folders: [[archived('v1.0', '02-a')], [archived('v3.0', '02-b')]] }],
    ['a later section with a version, its archive holds the number', 'blocked',
      { roadmap: LATER, folders: [[archived('v4.0', '02-b')]] }],
    ['a later section without a known version, one archive has plans', 'blocked',
      { roadmap: UNVERSIONED, folders: [[archived('v1.0', '02-a')]] }],
    ['a later section without a known version, a workstream archive has plans', 'blocked',
      { roadmap: UNVERSIONED, folders: [['milestones/ws-old-2026-01-01/phases/02-a']] }],
    ['a shipped section, its archive has plans', 'blocked', { roadmap: SHIPPED, folders: [[archived('v1.0', '02-a')]] }],
    ['custom naming: API-1 without a folder beside AUTH-1-login', 'not_started',
      { roadmap: `# Roadmap\n\n${section('API-1')}`, config: { phase_naming: 'custom' }, folders: [['phases/AUTH-1-login']] }, 'API-1'],
    ['only context and research in the folder', 'not_started', { folders: [['phases/02-b', ['CONTEXT', 'RESEARCH']]] }],
    ['bracket ids: the folder of the later section has a plan', 'blocked', bracketed(['phases/GSD.03-02-c'])],
    ['bracket ids: only the same number of another bracket has a plan', 'not_started', bracketed(['phases/GSD.02-02-x'])],
    ['no milestone heading: an archive does not count', 'not_started',
      { roadmap: NO_MILESTONE, folders: [[archived('v1.0', '01-old')]] }, '1'],
    ['milestone bullets without phases: an archive does not count', 'not_started',
      { roadmap: BULLETS, folders: [[archived('v1.0', '01-old')]] }, '1'],
    ['shared details, phase listed only by a shipped milestone', 'blocked',
      { roadmap: shared('8'), folders: [[archived('v1.0', '02-a')]] }],
    ['shared details, number listed by a shipped and the current milestone', 'not_started',
      { roadmap: shared('2'), folders: [[archived('v1.0', '02-a')]] }],
    ['a section below a grouped milestone heading is current', 'not_started',
      { roadmap: GROUPED, folders: [[archived('v1.0', '02-a')]] }],
    ['a section inside <details> that get-phase does not find', 'not_started',
      { roadmap: COLLAPSED, folders: [[archived('v1.0', '02-a')]] }],
    ['an unversioned other milestone, plan in a dated archive', 'blocked',
      { roadmap: UNVERSIONED, folders: [['milestones/archived-20260101-phases/02-a']] }],
    ['custom naming: the folder of AUTH-1 is not a folder of section 1', 'not_started',
      { roadmap: `# Roadmap\n\n${section('1', 'base')}\n${section('AUTH-1', 'auth')}`, config: { phase_naming: 'custom' }, folders: [['phases/01-base', []], ['phases/AUTH-1-login']] }, '1'],
    ['a phase that only a checklist names', 'not_started',
      { roadmap: '# Roadmap\n\n## Milestone v3.0: now\n\n- [ ] **Phase 2: B**\n', folders: [[archived('v1.0', '02-a')]] }],
    ['an archive label that is a leading part of the version of the heading', 'blocked',
      { roadmap: PATCH, folders: [[archived('v1.0', '02-a')]] }],
    ['an archive label without the v', 'blocked', { roadmap: SHIPPED, folders: [[archived('1.0', '02-a')]] }],
    ['the first phase of a shipped range', 'blocked', { roadmap: ranged(), folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['a decimal phase inside a shipped range', 'blocked', { roadmap: ranged(), folders: [[archived('v1.0', '02.1-a')]] }, '2.1'],
    ['a number in a shipped and in the current range', 'not_started',
      { roadmap: ranged('Phases 1-4', 'Phases 2-6'), folders: [[archived('v1.0', '02-a')]] }],
    ['`Phase 1-01` is an id and no range', 'blocked',
      { roadmap: ranged('Phase 1-01'), folders: [[archived('v2.0', '01-a')]] }, '1'],
    ['a phase of a planned range without a folder', 'not_started', { roadmap: ranged() }, '7'],
    ['a phase of a planned range, an archive of another version', 'not_started',
      { roadmap: ranged(), folders: [[archived('v1.0', '07-old')]] }, '7'],
    ['restarted numbers: an open entry belongs to a current milestone that names no phase', 'not_started',
      { ...restarted(), folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['restarted numbers: the current bullet names `Phase 1`', 'not_started',
      { ...restarted({ current: '— Phase 1' }), folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['restarted numbers: the current bullet names `Phases 1-1`', 'not_started',
      { ...restarted({ current: '— Phases 1-1' }), folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['restarted numbers: a checked entry stays with its milestone', 'blocked',
      { ...restarted({ list: '- [x] **Phase 1: B**\n- [ ] **Phase 5: B**\n' }), folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['restarted numbers: the open entry beside the checked one', 'not_started',
      { ...restarted({ list: '- [x] **Phase 1: B**\n- [ ] **Phase 5: B**\n' }), folders: [[archived('v1.0', '05-a')]] }, '5'],
    ['restarted numbers: a current milestone that names other phases', 'blocked',
      { ...restarted({ current: '— Phases 5-6' }), folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['the current milestone is archived and the roadmap is not rewritten', 'blocked',
      { roadmap: ONE, milestone: 'v1.0', folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['the same without milestone headings', 'blocked',
      { roadmap: NO_MILESTONE, milestone: 'v1.0', folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['a shipped heading of the version that STATE names', 'blocked',
      { roadmap: CLOSED, milestone: 'v1.0', folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['a `<summary>` with markup names its version', 'blocked',
      { roadmap: collapsed('<strong>v1.0 Old</strong>'), milestone: 'v1.1', folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['a `<summary>` over two lines names its version', 'blocked',
      { roadmap: collapsed('\n<strong>v1.0 Old</strong>\n'), milestone: 'v1.1', folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['a version bullet that mentions a phase does not list it', 'blocked', {
      roadmap: listedBy('- ✅ v1.0 MVP - Phases 1-4\n- 🚧 **v1.1 Security** (in progress, starts after Phase 4)\n', '4'),
      milestone: 'v1.1', folders: [[archived('v1.0', '04-a')]],
    }, '4'],
    ['a current milestone that mentions a phase names none', 'not_started',
      { ...restarted({ current: '(in progress, continues after Phase 4)' }), folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['a list in the brackets after the name', 'not_started',
      { roadmap: listedBy('- ✅ v1.0 MVP (Phases 1-4) - SHIPPED 2026-01-01\n', '1'), folders: [[archived('v2.0', '01-a')]] }, '1'],
    ...[
      'v1.0 MVP (beta) — Phases 1-4 (shipped 2026-01-01)',
      'v1.0 Sign-in - part one - Phases 1-4',
      'v1.0 MVP (beta) (Phases 1-4)',
    ].map((bullet) => [`a list in \`${bullet}\``, 'not_started',
      { roadmap: listedBy(`- ✅ ${bullet}\n`, '1'), folders: [[archived('v2.0', '01-a')]] }, '1']),
    ['a mention after a dash lists nothing', 'blocked', {
      roadmap: listedBy('- ✅ v1.0 MVP - Phases 1-4\n- 🚧 v1.1 Security — continues after Phase 4\n', '4'),
      milestone: 'v1.1', folders: [[archived('v1.0', '04-a')]],
    }, '4'],
    ['a line indented below a version bullet belongs to that version', 'not_started', {
      roadmap: listedBy('- ✅ v1.0 MVP - Phases 1-4\n- 🚧 v3.0 Now\n  - [x] **Phase 2: B**\n', '2'),
      folders: [[archived('v1.0', '02-a')]],
    }],
    ['without a milestone in STATE and without a version, no archive counts', 'not_started',
      { roadmap: NO_MILESTONE, milestone: '', folders: [[archived('v1.0', '01-a')]] }, '1'],
    ['without a milestone in STATE, a version in the text is the current one', 'blocked',
      { roadmap: PROSE, milestone: '', folders: [[archived('v1.0', '01-a')]] }, '1'],
  ];
  for (const [name, answer, layout, phase = '2'] of RULE) {
    test(`rule: ${name}`, () => {
      scene(layout);
      answers(phase, answer);
    });
  }

  test('rule: whatever spelling get-phase finds takes the number of the section', () => {
    for (const config of [{}, { project_code: 'CK' }, { phase_naming: 'custom' }]) {
      scene({ config, folders: [['phases/02-b']] });
      for (const phase of ['2', '02', '002', 'CK-2', 'ck-02', 'XX-2']) answers(phase, 'blocked');
    }
  });

  test('rule: a live folder and archives give the most advanced status', () => {
    scene({ roadmap: SHIPPED, folders: [['phases/02-b', []], [archived('v1.0', '02-a'), ['PLAN', 'SUMMARY', 'VERIFICATION']]] });
    assert.equal(gate('2', '--force').disk_status, 'complete');
  });

  test('rule: a project without a phases folder has no started phase', () => {
    scene({});
    cleanup(at('phases'));
    answers('2', 'not_started');
  });

  test('rule: two live folders for one number are unreadable', () => {
    scene({ folders: [['phases/02-a', []], ['phases/02-b']] });
    answers('2', 'unreadable', /more than one folder/);
  });

  for (const [name, make] of [
    ['a link to a folder', () => { folder('other/02-b'); fs.symlinkSync(at('other', '02-b'), at('phases', '02-b'), 'junction'); }],
    ['a link to nowhere', () => fs.symlinkSync(at('nowhere'), at('phases', '02-b'), 'junction')],
  ]) {
    test(`rule: ${name} with a matching name is unreadable`, () => {
      scene({});
      make();
      answers('2', 'unreadable', /02-b/);
    });
  }

  test('rule: the milestone-grouped roadmap of the template', () => {
    const template = fs.readFileSync(path.join(__dirname, '..', 'gsd-core', 'templates', 'roadmap.md'), 'utf8');
    const roadmap = template.split('## Milestone-Grouped Roadmap')[1].split(/```markdown\r?\n/)[1].split(/\r?\n```/)[0];
    scene({ roadmap, milestone: 'v1.1', folders: [['phases/05-a'], [archived('v1.0', '01-a')]] });
    answers('5', 'blocked');
    // get-phase does not look inside <details>, and a phase of a planned range has no folder.
    for (const phase of ['1', '7', '10']) answers(phase, 'not_started');
  });

  test('rule: a phase that `milestone complete` archived stays blocked', () => {
    scene({ roadmap: NO_MILESTONE, milestone: 'v1.0', folders: [['phases/01-a', ['PLAN', 'SUMMARY']]] });
    const completed = runGsdTools(['milestone', 'complete', 'v1.0', '--confirm'], root);
    assert.equal(completed.success, true, completed.error);
    answers('1', 'blocked');
  });

  test('the milestone lookup does work in proportion to the size of the roadmap', () => {
    const steps = (n) => {
      let count = 0;
      milestoneByLine(`# Roadmap\n\n${'<details>\n# h\n</details>\n'.repeat(n)}${'- [ ] **Phase 1: x**\n'.repeat(n)}`,
        () => { count += 1; });
      return count;
    };
    assert.ok(steps(2000) <= 2 * steps(1000), `${steps(1000)} then ${steps(2000)}`);
    assert.ok(steps(1000) >= 1000);
  });

  // The table of the grammar of a phase list: the line, the phases that it lists and phases that it does not list.
  for (const [line, listed, unlisted] of [
    ['v1.1 Next — Phases 2-3 (in progress)', ['2', '3'], ['1', '4']],
    ['v1.1 Next — Phases 2-3, 1 plan (in progress)', ['2', '3'], ['1']],
    ['v1.1 Next — Phases 2-3 and 1 hotfix', ['2', '3'], ['1']],
    ['v1.1 Next — Phases 2-3 (Phase 1 rework)', ['2', '3'], ['1']],
    ['v1.1 Next — Phases 2-3 (in progress), after v1.0 (Phases 1-1)', ['2', '3'], ['1']],
    ['v1.1 Next (Phase 1 rework) — Phases 2-3', ['2', '3'], ['1']],
    ['v1.0 MVP (beta) — Phases 1-4 (shipped 2026-01-01)', ['1', '4'], ['5']],
    ['v1.0 MVP (Phases 1-4) - SHIPPED 2026-01-01', ['1', '4'], ['5']],
    ['v1.1 Next — Phases 2, 4-5 and 7', ['2', '4', '5', '7'], ['3', '6']],
    ['**v1.0 MVP**: Phases 1-4', ['1', '4'], ['5']],
    ['v1.0 MVP -- Phases 1-4', ['1', '4'], ['5']],
    ['v1.0 MVP (shipped 2026-01-01, Phases 1-4)', ['1', '4'], ['5']],
    ['v1.0 MVP — Phases 1 through 4', ['1', '4'], ['5']],
    ['v1.1 Next (starts after Phase 4)', [], ['4']],
    ['v1.1 Next — continues after Phase 4', [], ['4']],
    ['v1.1 Next — Phases 2 and Phase 5', ['2', '5'], ['3']],
    ['v1.1 Next — Phases 2-3 and later', ['2', '3'], ['4']],
    ['v1.1 Next — Phases 2-3, Phase 1 rework', ['2', '3'], ['1']],
    ['v1.1 Next — Phases 5, 5.1', ['5', '5.1'], ['4', '5.2']],
    ['v1.1 Next — Phases 1-4.1', ['1', '2.1', '4.1'], ['4.2', '5']],
    ['v1.1 Next — Phases 1-4', ['2.1', '4'], ['4.1']],
    ['v1.1 Next — Phase 1-01', [], ['1']],
    ['v1.1 Next (follows v1.0, Phases 1-1) — Phases 2-3', ['2', '3'], ['1']],
    ['v1.1 Next (after v1.0 — Phases 1-1): Phases 2-3', ['2', '3'], ['1']],
    ['v1.1 Next — Phases 5-6 in progress', ['5', '6'], ['4']],
    ['v1.1 Next — Phases 5-6 🚧', ['5', '6'], ['4']],
    ['v1.1 Next — Phases 5-6 _(in progress)_', ['5', '6'], ['4']],
    ['v1.1 Next — Phases 05-06 (in progress)', ['5', '6'], ['4']],
    ['v1.1 Next — Phase 5 — 3 plans', ['5'], ['3', '4']],
    ['v1.1 Next — Phase 5 - 2026-02-01', ['5'], ['6']],
    ['v1.1 Next — Phase 5 — 8 plans', ['5'], ['6', '8']],
    ['v1.1 Next — Phases 2-3, 1/4 plans complete', ['2', '3'], ['1']],
    ['v1.1 Next — Phases 2-3, 1 / 2 done', ['2', '3'], ['1']],
    ['v1.1 Next — Phases 2-3, 1% done', ['2', '3'], ['1']],
    ['v1.1 Next — Phases 2-3, 1+ plans', ['2', '3'], ['1']],
    ['v1.1 Next — Phase 5 — 40% done', ['5'], ['4', '40']],
  ]) {
    test(`rule: the phase list of \`${line}\``, () => {
      const ids = [...listed, ...unlisted];
      // Only an archive of another version: it counts for a phase that no line lists. The first bullet makes the
      // roadmap one with milestone lists, so that such a phase is not simply current.
      scene({
        roadmap: `# Roadmap\n\n## Milestones\n\n- v0.9 Start - Phases 90\n- ${line}\n\n## Phase Details\n\n${ids.map((id) => section(id)).join('\n')}`,
        folders: ids.map((id) => [archived('v2.0', `0${id}-a`)]),
      });
      for (const id of listed) answers(id, 'not_started');
      for (const id of unlisted) answers(id, 'blocked');
    });
  }

  test('property: a valid phase list among free text gives exactly its numbers', () => {
    const number = fc.tuple(fc.integer({ min: 1, max: 99 }), fc.option(fc.integer({ min: 1, max: 12 })))
      .map(([whole, decimal]) => (decimal === null ? `${whole}` : `${whole}.${decimal}`));
    const item = fc.oneof(
      number.map((n) => ({ text: n, range: [n, n] })),
      fc.tuple(number, number, fc.constantFrom('-', '–', ' - ', ' — ', ' to ', ' through ')).map(([a, b, joiner]) => {
        const [first, last] = [a, b].sort((x, y) => x.localeCompare(y, 'en', { numeric: true }));
        return { text: `${first}${joiner}${last}`, range: [first, last] };
      }),
    );
    // A side note in brackets with a valid list of its own; the list outside brackets goes first.
    const note = fc.option(fc.constantFrom('(follows v1.0, Phases 1-1)', '(after v1.0 — Phases 7-8)', '[was: Phase 3]'));
    const free = fc.array(fc.oneof(
      fc.constantFrom('MVP', 'Sign-in', '(beta)', '[Name]', 'rework', '3 plans', '(2 hotfixes)', '- part one', '1/4 plans', '1 / 2', '40%', '1+'),
      number.map((n) => `after Phase ${n}`),
      number.map((n) => `(Phase ${n} rework)`),
    ), { maxLength: 4 }).map((words) => words.join(' '));
    const separator = fc.tuple(fc.constantFrom(', ', ' and ', ' & '), fc.constantFrom('', 'Phase ', 'Phases '))
      .map(([mark, word]) => `${mark}${word}`);
    const items = fc.array(fc.tuple(item, separator), { minLength: 1, maxLength: 4 });
    fc.assert(fc.property(
      free, fc.constantFrom(' — ', ' - ', ' -- ', ' (', ': ', ', '), items,
      fc.constantFrom('', ' (in progress)', ')', ' - SHIPPED', '; done', '. Done', ', 1 plan', ' and 1 hotfix', ' and later', ', Phase 9 rework',
        ', 1/4 plans complete', ', 1 / 2 done', ', 1% done', ', 1+ plans'), free, note, note,
      (before, opener, list, follower, after, noteBefore, noteAfter) => {
        const text = list.map(([entry, separator], i) => `${i === 0 ? '' : separator}${entry.text}`).join('');
        // A side note stands beside a list outside brackets only.
        const [first, last] = opener === ' (' ? ['', ''] : [noteBefore ?? '', noteAfter ?? ''];
        const tail = follower === '' ? '' : `${after} ${last}`;
        const line = `v1.0 ${first} ${before}${opener}Phases ${text}${follower} ${tail}`.trimEnd();
        assert.deepEqual(phaseList(line), list.map(([entry]) => entry.range), line);
      },
    ), { numRuns: 500, seed: 7877 });
  });

  test('rule: a regular file never counts', () => {
    for (const planned of [true, false]) {
      scene({ folders: planned ? [['phases/02-b']] : [] });
      for (const name of ['02-CONTEXT.md', '02-notes.md', '02-b.zip']) fs.writeFileSync(at('phases', name), 'x');
      answers('2', planned ? 'blocked' : 'not_started');
    }
  });

  for (const rel of [['phases'], ['milestones'], ['milestones', 'v1.0-phases'], ['milestones', 'ws-old-2026-01-01']]) {
    test(`rule: a ${rel.at(-1)} link that leads nowhere is unreadable`, () => {
      scene({ roadmap: UNVERSIONED });
      cleanup(at(...rel));
      fs.mkdirSync(at(...rel.slice(0, -1)), { recursive: true });
      fs.symlinkSync(at('nowhere'), at(...rel), 'junction');
      answers('2', 'unreadable', new RegExp(rel.at(-1).replaceAll('.', '\\.')));
    });
  }

  // A failed read is injected: permission bits do not bind root, and Windows has none.
  for (const [name, denied, layout] of [
    ['the phases folder', ['.planning', 'phases'], { folders: [['phases/02-b']] }],
    ['the milestones folder', ['.planning', 'milestones'], { roadmap: UNVERSIONED }],
    ['an archive', ['milestones', 'v1.0-phases'], { roadmap: UNVERSIONED, folders: [[archived('v1.0', '02-a')]] }],
    ['a phase folder', ['phases', '02-b'], { folders: [['phases/02-b']] }],
    ['the nested plans folder', ['02-b', 'plans'], { folders: [['phases/02-b/plans', []]] }],
  ]) {
    test(`rule: ${name} that cannot be listed is unreadable, and the message names it`, () => {
      scene(layout);
      const suffix = path.join(...denied);
      const ctx = resolveProjectContext(root);
      for (const force of [false, true]) {
        const got = withFsFailure('readdirSync', (target) => target.endsWith(suffix), 'EACCES',
          () => evaluatePhaseNotStarted({ ctx, args: ['2', ...(force ? ['--force'] : [])] }));
        assert.deepEqual([got.outcome, got.block], ['unreadable', true], got.payload.message);
        assert.ok(got.payload.message.includes(denied.at(-1)), got.payload.message);
      }
    });
  }

  test('property: a phase is blocked exactly when a folder that counts has a plan, for each spelling get-phase finds', () => {
    const ctx = resolveProjectContext(root);
    let found = 0;
    const plain = fc.record({
      config: fc.constantFrom({}, { project_code: 'CK' }, { phase_naming: 'custom' }),
      layout: fc.constantFrom([[], false], [[['phases/02-b']], true], [[[archived('v1.0', '02-a')]], false], [[['phases/02-b', []]], false]),
    }).map(({ config, layout: [folders, counts] }) => [{ config, folders }, counts]);
    const bracket = fc.constantFrom(
      [bracketed(), false],
      [bracketed(['phases/GSD.03-02-c']), true],
      [bracketed(['phases/02-b']), true],
      [bracketed(['phases/GSD.02-02-x']), false],
      [bracketed([archived('v3.0', 'GSD.03-02-c')]), true],
      [bracketed([archived('v1.0', 'GSD.01-02-a')]), false],
    );
    const layouts = fc.constantFrom(
      [{ roadmap: GROUPED }, false],
      [{ roadmap: GROUPED, folders: [['phases/02-b']] }, true],
      [{ roadmap: GROUPED, folders: [[archived('v1.0', '02-a')]] }, false],
      [{ roadmap: shared('8'), folders: [[archived('v1.0', '02-a')]] }, true],
      [{ roadmap: shared('2'), folders: [[archived('v1.0', '02-a')]] }, false],
      [{ roadmap: `# Roadmap\n\n${section('2')}`, folders: [[archived('v1.0', '02-a')]] }, false],
      [{ roadmap: `# Roadmap\n\n${section('2')}`, folders: [['phases/02-b']] }, true],
    );
    fc.assert(fc.property(
      fc.oneof(plain, bracket, layouts),
      fc.constantFrom('', 'CK-', 'ck-', 'Ck-', 'XX-', 'AUTH-', 'M1-', 'PROJ.01-', 'Phase '),
      fc.constantFrom('', '0', '00'),
      fc.constantFrom('', '-b', '.0', 'A'),
      ([layout, counts], prefix, zeros, tail) => {
        scene(layout);
        const { config, folders = [] } = layout;
        const phase = `${prefix}${zeros}2${tail}`;
        const got = evaluatePhaseNotStarted({ ctx, args: [phase] });
        const isFound = lookupRoadmapPhase(ctx, phase).found === true;
        if (isFound) found += 1;
        if (isFound) assert.deepEqual([got.outcome, got.block], counts ? ['block', true] : ['pass', false], `${phase} ${JSON.stringify(config)}`);
        else if (!counts && folders.length === 0) assert.deepEqual([got.outcome, got.block], ['pass', false], phase);
      },
    ), { seed: 7877, numRuns: 300 });
    assert.ok(found > 0);
  });

  test('with a project code, each letter case finds the phase', () => {
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify({ project_code: 'CK' }));
    setDisk('CK-08-eight', 'no_directory');
    fs.mkdirSync(path.join(root, '.planning', 'phases', 'CK-08-eight'), { recursive: true });
    fs.writeFileSync(path.join(root, '.planning', 'phases', 'CK-08-eight', '08-01-PLAN.md'), '# x\n');
    for (const phase of ['CK-08', 'ck-08', '8']) assert.equal(gate(phase).block, true, phase);
  });

  test('row 4: a phase without a folder is not started', () => {
    setDisk('08-eight', 'planned');
    const got = gate('99');
    assert.equal(got.status, 'not_started');
    assert.equal(got.block, false);
    assert.equal(got.disk_status, 'no_directory');
  });

  test('without a roadmap the answer is unreadable, exit status 69', () => {
    fs.unlinkSync(path.join(root, '.planning', 'ROADMAP.md'));
    const result = runGsdTools(['check', 'phase-not-started', '8'], root);
    assert.equal(result.exitCode, 69, result.output);
  });

  test('a roadmap that cannot be read is unreadable, exit status 69', () => {
    fs.unlinkSync(path.join(root, '.planning', 'ROADMAP.md'));
    fs.mkdirSync(path.join(root, '.planning', 'ROADMAP.md'));
    const result = runGsdTools(['check', 'phase-not-started', '8'], root);
    assert.equal(result.exitCode, 69, result.output);
  });

  test('a call without a phase, or with an unknown flag, is a usage error', () => {
    assert.equal(runGsdTools(['check', 'phase-not-started'], root).success, false);
    assert.equal(runGsdTools(['check', 'phase-not-started', '8', '--nope'], root).success, false);
    assert.equal(typeof evaluatePhaseNotStarted, 'function');
  });

  test('--force of the run applies with --run', () => {
    setDisk('08-eight', 'planned');
    for (const [text, block] of [['8 --force', false], ['8', true]]) {
      const started = runGsdTools(['run', 'start', 'mvp-phase', '--', ...text.split(' ')], root);
      assert.equal(started.success, true, started.error);
      const { run } = JSON.parse(started.output);
      assert.equal(gate('@run:phase', '--run', run).block, block, text);
    }
  });
});
