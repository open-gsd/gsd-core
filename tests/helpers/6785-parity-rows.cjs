'use strict';

/**
 * #6785 r3 fixtures: ROADMAP variants whose declared-phase total `state` and
 * `roadmap analyze` must agree on, and the rows where they differ on purpose.
 */

const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('../helpers.cjs');

const HEAD = ['# Roadmap: Demo', '', '## Phases', '', '### 🚧 v1.1 Next (In Progress)', ''];
// The detail headings sit after the next milestone heading, outside the window.
const tail = (ids, fmt = (i) => `### Phase ${i}: P${i}\n**Goal**: g\n`) => ['', '### 📋 v2.0 Later (Planned)', '', '## Phase Details', '', ...ids.map(fmt), ''];
const bold = (ids) => ids.map((i) => `- [ ] **Phase ${i}: P${i}**`);
const BRACKET = { phase_id_convention: 'bracket', project_code: 'GSD' };
const bracketTail = (ids) => tail(ids, (i) => `### [GSD.01] ${i}: P${i}\n`);
const build = (lines) => [...HEAD, ...lines].join('\n');
const bracketBullets = (ids) => ids.map((i) => `- [ ] **[GSD.01] ${i}: P${i}**`);

// `analyze` is the expected `roadmap analyze` phase_count (asserted, so a fixture
// that stops declaring what its name says fails loudly).
const ROWS = [
  { name: 'repro: bold checklist with an (INSERTED) decimal', roadmap: build(['- [ ] **Phase 3: Alpha**', '- [ ] **Phase 3.1: Hotfix** (INSERTED)', '- [ ] **Phase 4: Beta**', ...tail(['3', '3.1', '4'])]), analyze: 3 },
  { name: 'X1: legacy sentinel heading `Phase 999.1` above bullets', roadmap: build(['### Phase 999.1: Icebox', '', ...bold(['3', '4', '5']), ...tail(['3', '4', '5'])]), analyze: 3 },
  { name: 'X1b: legacy `Phase 0` heading above bullets', roadmap: build(['### Phase 0: Setup', '', ...bold(['3', '4', '5']), ...tail(['3', '4', '5'])]), analyze: 3 },
  { name: 'X2: bracket sentinel heading above bracket bullets', config: BRACKET, dirs: ['GSD.01-03-alpha'], roadmap: build(['#### [GSD.999] 01: Icebox', '', ...bracketBullets(['03', '04', '05']), ...bracketTail(['03', '04', '05'])]), analyze: 3 },
  { name: 'X3: plain bullets without a checkbox declare nothing', roadmap: build(['- **Phase 3: A** - x', '- **Phase 4: B** - y', '- **Phase 5: C** - z', ...tail(['3', '4', '5'])]), analyze: 0 },
  { name: 'X4: legacy `Phase 0` heading above two bullets', roadmap: build(['### Phase 0: Setup', '', ...bold(['3', '4']), ...tail(['3', '4'])]), analyze: 2 },
  { name: 'X6: a prose bullet mentioning a phase is not a declaration', roadmap: build([...bold(['3', '4']), '', 'Notes:', '- Phase 7 - deferred to v2.0', ...tail(['3', '4'])]), analyze: 2 },
  { name: 'X7: checklist plus a plain deferral bullet is not counted', roadmap: build([...bold(['3', '4', '5']), '', '**Deferred to v2.0:**', '- **Phase 9: Later** - moved out', ...tail(['3', '4', '5', '9'])]), analyze: 3 },
  { name: 'S3: bracket bullets spelled with a `Phase` label declare nothing', config: BRACKET, dirs: ['GSD.01-03-alpha'], roadmap: build([...['03', '04', '05'].map((i) => `- [ ] **Phase [GSD.01] ${i}: P${i}**`), ...bracketTail(['03', '04', '05'])]), analyze: 0 },
  { name: 'S3c: bracket headings spelled with a `Phase` label', config: BRACKET, dirs: ['GSD.01-03-alpha'], roadmap: build([...['03', '04', '05'].map((i) => `#### Phase [GSD.01] ${i}: P${i}\n`), '### 📋 v2.0 Later (Planned)', '']), analyze: 0 },
  // The next milestone heading truncates the window (scope not COMPLETE) before the detail
  // headings, so `selectDeclarationScan` reads the whole document for both commands.
  // `percentWithheld`: a truncated window withholds the Progress bar's percent (it is not
  // derived from the total), so only the frontmatter total is compared on the sync path.
  { name: 'X5: unbolded checkbox bullets, truncated window (whole-document heading fallback)', roadmap: build(['- [ ] Phase 3: A', '- [ ] Phase 4: B', '- [ ] Phase 5: C', ...tail(['3', '4', '5'])]), analyze: 3, percentWithheld: true },
  { name: 'X5b: complete window, bold bullets declare; the tail headings are not read', roadmap: build(['- [ ] **Phase 3: A**', '- [ ] **Phase 4: B**', ...tail(['3', '3.1', '4'])]), analyze: 2 },
  { name: 'X5c: complete window, unbolded bracket bullets declare nothing', config: BRACKET, dirs: ['GSD.01-03-alpha'], roadmap: build(['- [ ] [GSD.01] 03: A', '- [ ] [GSD.01] 04: B', ...bracketTail(['03', '04'])]), analyze: 0 },
  { name: 'X5d: truncated window, no phase directory so no fallback', dirs: [], roadmap: build(['- [ ] Phase 3: A', '- [ ] Phase 4: B', ...tail(['3', '4'])]), analyze: 0, percentWithheld: true, total: 0 },
  { name: 'X5e: window holds its own headings, a sibling deferral bullet stays out', roadmap: build(['### Phase 3: A', '### Phase 4: B', '', '- [ ] **Phase 9: Later**', '', '### 📋 v2.0 Later (Planned)', '']), analyze: 2 },
  // Owner ruling 2026-12-17: a bracket roadmap's named Progress table declares its rows, as
  // `roadmap analyze` reads them (AC1: begin-phase total = declared = analyze phase_count).
  { name: 'A08: bracket convention, named Progress table rows declare', config: BRACKET, dirs: ['GSD.01-03-alpha'], roadmap: build(['| Phase | Name | Status |', '|---|---|---|', '| 03 | A | Planned |', '| 04 | B | Planned |', '| 05 | C | Planned |', '', '### 📋 v2.0 Later (Planned)', '', '## Phase Details', '', '### [GSD.01] 03: A', '### [GSD.01] 04: B', '### [GSD.01] 05: C', '']), analyze: 3,
    // The bracket milestone filter does not match a bare table row id to the `GSD.01-03-alpha` directory, so
    // the completed phase is not counted: sync's percent stays 0 and the Progress bar already read 0%, which
    // would make sync write nothing. A stale bar makes sync write, so its total_phases is observable; its
    // percent (0, not floor(100 / 3)) is not compared.
    stateProgress: '[█████░░░░░] 50%', percentWithheld: true },
  // Owner ruling 2026-12-17: `roadmap analyze` excludes a named Progress-table row for a sentinel phase
  // (`0`, `999`) exactly as it excludes a sentinel heading or bullet, so both commands count 2.
  { name: 'L4: legacy named Progress table with a sentinel `0` row', roadmap: build(['| Phase | Name | Status |', '|---|---|---|', '| 0 | Z | Planned |', '| 3 | A | Planned |', '| 4 | B | Planned |', ...tail(['3', '4'])]), analyze: 2 },
  { name: 'B5: bracket named Progress table with sentinel `999.1` and `0` rows', config: BRACKET, dirs: ['GSD.01-03-alpha'], roadmap: build(['| Phase | Name | Status |', '|---|---|---|', '| 03 | A | Planned |', '| 04 | B | Planned |', '| 999.1 | Icebox | Backlog |', '| 0 | Z | Planned |', ...bracketTail(['03', '04'])]), analyze: 2,
    // Same bracket-directory/bar constraint as A08: the bare row id does not match `GSD.01-03-alpha`, so the percent is not compared.
    stateProgress: '[█████░░░░░] 50%', percentWithheld: true },
  { name: 'S9: custom naming, a custom id bullet counts', config: { phase_naming: 'custom' }, roadmap: build(['- [ ] **Phase 3: Alpha**', '- [ ] **Phase AUTH-1: Auth**', '- [ ] **Phase 4: Beta**', ...tail(['3', 'AUTH-1', '4'])]), analyze: 3 },
  { name: 'S9b: custom naming, a digit-free custom id bullet counts', config: { phase_naming: 'custom' }, roadmap: build(['- [ ] **Phase 3: A**', '- [ ] **Phase SETUP: Setup**', '- [ ] **Phase 4: B**', ...tail(['3', 'SETUP', '4'])]), analyze: 3 },
  // #7265: `roadmap analyze` skips fenced examples and lists a table row id once, as `state` does.
  { name: 'A02: fenced checklist example beside bullets', roadmap: build([...bold(['3', '4']), '', '```markdown', '- [ ] **Phase 9: Example**', '```', ...tail(['3', '4'])]), analyze: 2 },
  { name: 'A07: named table duplicate row ids', roadmap: build(['| Phase | Name | Status |', '|---|---|---|', '| 3 | A | Planned |', '| 3 | A | Planned |', '| 4 | B | Planned |', ...tail(['3', '4'])]), analyze: 2 },
  { name: 'A07b: named table row ids 3 and 03', roadmap: build(['| Phase | Name | Status |', '|---|---|---|', '| 3 | A | Planned |', '| 03 | A | Planned |', '| 4 | B | Planned |', ...tail(['3', '4'])]), analyze: 2 },
  { name: 'A19: fenced heading example above bullets', roadmap: build(['```markdown', '### Phase 9: Example', '```', '', ...bold(['3', '4']), ...tail(['3', '4'])]), analyze: 2 },
];

// Rows where state and `roadmap analyze` deliberately differ, each with the reason.
const PINNED_DIFFERENCES = [
  {
    // analyze unions a named Progress table's rows with the window headings
    // (an analyze-side behavior this change leaves as it is); state counts the window's headings only.
    name: 'S6: headings plus a named Progress table listing other milestones',
    roadmap: ['# Roadmap', '', '## v1.0 MVP', '', '### Phase 1: A', '### Phase 2: B', '## v1.1 Next', '', '### Phase 4: D', '### Phase 5: E', '## Progress', '', '| Phase | Name | Milestone | Status |', '|---|---|---|---|', '| 1 | A | v1.0 | Complete |', '| 2 | B | v1.0 | Complete |', '| 4 | D | v1.1 | Planned |', '| 5 | E | v1.1 | Planned |', '| 6 | F | v1.1 | Planned |', ''].join('\n'),
    dirs: ['04-a'],
    state: 2,
    analyze: 5,
  },
  {
    // The window is truncated (unbolded bullets, no headings). state keeps the window because its own
    // heading reading found no declaration to replace it with; analyze, reading phases.length > 0, falls
    // back to the whole document and counts the named Progress table's rows (3, 4, 8).
    name: 'N2: truncated window of unbolded bullets, named Progress table after the next milestone',
    roadmap: build(['- [ ] Phase 3: A', '- [ ] Phase 4: B', '', '### 📋 v2.0 Later (Planned)', '', '## Progress', '', '| Phase | Name | Status |', '|---|---|---|', '| 3 | A | Planned |', '| 4 | B | Planned |', '| 8 | H | Planned |', '']),
    state: 1,
    analyze: 3,
  },
  {
    // state is max(on-disk dirs, declared): a thin `| Phase | Status |` table
    // declares nothing, so the one dir is the total while analyze reports 0.
    name: 'S11: bullets beside a thin status table (max(dirs, declared))',
    roadmap: build(['- [ ] **Phase 3: A**', '- [ ] **Phase 4: B**', '- [ ] **Phase 5: C**', '', '| Phase | Status |', '|---|---|', '| 3 | Planned |', ...tail(['3', '4', '5'])]),
    state: 1,
    analyze: 0,
  },
  {
    // #7265: a fence that is never closed hides nothing from `analyze`, but the heading reader `state` uses
    // hides everything below it, so state keeps its earlier reading and counts the one dir.
    name: 'F1: bullets and headings below a fence that is never closed',
    roadmap: build(['```', '', '- [ ] **Phase 3: A**', '- [ ] **Phase 4: B**', '', '### Phase 3: A', '**Goal**: g', '', '### Phase 4: B', '**Goal**: g', '']),
    state: 1,
    analyze: 2,
  },
];

function writeProject(tmpDir, row, { completeFirst = false } = {}) {
  const planning = path.join(tmpDir, '.planning');
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), row.roadmap);
  if (row.config) fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify(row.config));
  const dirs = row.dirs ?? ['03-alpha'];
  for (const name of dirs) {
    const dir = path.join(planning, 'phases', name);
    fs.mkdirSync(dir, { recursive: true });
    // Bracket dirs are `GSD.01-03-alpha`: the plan prefix is the first two parts.
    const prefix = name.split('-').slice(0, name.startsWith('GSD') ? 2 : 1).join('-');
    fs.writeFileSync(path.join(dir, `${prefix}-01-PLAN.md`), '# plan\n');
    if (completeFirst && name === dirs[0]) {
      fs.writeFileSync(path.join(dir, `${prefix}-01-SUMMARY.md`), '# summary\n');
      fs.writeFileSync(path.join(dir, `${prefix}-VERIFICATION.md`), ['---', 'status: passed', '---', '', '# Verification', ''].join('\n'));
    }
  }
  fs.writeFileSync(
    path.join(planning, 'STATE.md'),
    ['---', 'milestone: v1.1', 'milestone_name: Next', 'status: planning', '---', '', '# Project State', '', '**Current Phase:** 03', '**Status:** Planning', `Progress: ${row.stateProgress ?? '[░░░░░░░░░░] 0%'}`, ''].join('\n'),
  );
}

function ok(args, tmpDir) {
  const r = runGsdTools(args, tmpDir);
  if (!r.success) throw new Error(`${args.join(' ')} failed: ${r.error}`);
  return r.output;
}

/** `roadmap analyze` phase_count (the oracle), `state json` total (read path) and the total `state begin-phase` writes. */
function readTotals(row) {
  const tmpDir = createTempProject('gsd-6785r3-');
  try {
    writeProject(tmpDir, row);
    const analyze = JSON.parse(ok(['roadmap', 'analyze'], tmpDir)).phase_count;
    const json = Number(JSON.parse(ok(['state', 'json'], tmpDir)).progress.total_phases);
    ok(['state', 'begin-phase', '--phase', '3', '--name', 'Alpha'], tmpDir);
    const text = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
    const line = text.split(/\r?\n/).find((l) => /^\s+total_phases:/.test(l));
    return { analyze, json, beginPhase: line ? Number(line.split(':')[1]) : null };
  } finally {
    cleanup(tmpDir);
  }
}

/** `state sync` writes its own total_phases and derives the Progress bar from it: one of N phases complete. */
function syncTotals(row) {
  const tmpDir = createTempProject('gsd-6785r3s-');
  try {
    writeProject(tmpDir, row, { completeFirst: true });
    ok(['state', 'sync'], tmpDir);
    const text = fs.readFileSync(path.join(tmpDir, '.planning', 'STATE.md'), 'utf8');
    const m = text.match(/^Progress: \[[█░]{10}\] (\d+)%$/m);
    if (!m) throw new Error('state sync wrote no Progress bar');
    const line = text.split(/\r?\n/).find((l) => /^\s+total_phases:/.test(l));
    return { percent: Number(m[1]), total: line ? Number(line.split(':')[1]) : null };
  } finally {
    cleanup(tmpDir);
  }
}

function syncPercent(row) {
  return syncTotals(row).percent;
}

module.exports = { ROWS, PINNED_DIFFERENCES, writeProject, readTotals, syncPercent, syncTotals, build, tail };
