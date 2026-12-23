'use strict';

/**
 * #6956: `roadmap update-plan-progress` under phase_id_convention "bracket" ticks
 * the phase's own rows and never another phase's or another milestone's.
 */

const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

const projects = new Set();

afterEach(() => {
  for (const dir of projects) cleanup(dir);
  projects.clear();
});

/** A project whose phase `dirName` has one executed plan `planId`; `roadmap` is the whole ROADMAP.md. */
function project(roadmap, { convention = 'bracket', dirName = 'CK.01-01-alpha', planId = '01-01' } = {}) {
  const dir = createTempProject('adr-612-progress-');
  projects.add(dir);
  const planning = path.join(dir, '.planning');
  fs.writeFileSync(path.join(planning, 'config.json'),
    JSON.stringify({ project_code: 'CK', phase_id_convention: convention }) + '\n');
  fs.writeFileSync(path.join(planning, 'STATE.md'), '---\nmilestone: v1.0\n---\n');
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), roadmap);
  const phaseDir = path.join(planning, 'phases', dirName);
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.writeFileSync(path.join(phaseDir, `${planId}-PLAN.md`), '---\nwave: 1\ndepends_on: []\n---\n\n# Plan\n');
  fs.writeFileSync(path.join(phaseDir, `${planId}-SUMMARY.md`), '# Summary\n');
  return dir;
}

function update(dir, phase = '1') {
  const res = runGsdTools(['roadmap', 'update-plan-progress', phase], dir);
  assert.ok(res.success, res.error);
  return {
    out: JSON.parse(res.output),
    roadmap: fs.readFileSync(path.join(dir, '.planning', 'ROADMAP.md'), 'utf-8'),
  };
}

const HEAD = ['# Roadmap', '', '## [CK.01] v1.0 - Foundation', ''];
const lines = (...rows) => [...HEAD, ...rows, ''].join('\n');
const section = (heading, ...rows) => [heading, '', '**Plans:** 0 plans', '', 'Plans:', ...rows, ''];
const ticked = (text) => (text.match(/- \[x\]/g) || []).length;

describe('#6956: update-plan-progress under the bracket convention', () => {
  test('ticks the row and the count in the writer-created section', () => {
    const dir = project(lines(...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md')));
    const { out, roadmap } = update(dir);
    assert.equal(out.updated, true);
    assert.match(roadmap, /^- \[x\] 01-01-PLAN\.md$/m);
    assert.match(roadmap, /^\*\*Plans:\*\* 1\/1 plans executed$/m);
    assert.match(roadmap, /^### \[CK\.01\] 01: Alpha$/m);
  });

  test('cuts the section at a deeper bracket phase heading', () => {
    const dir = project(lines(
      ...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md'),
      ...section('#### [CK.01] 02: Beta', '- [ ] 01-01-PLAN.md'),
    ));
    const { out, roadmap } = update(dir);
    assert.equal(out.updated, true);
    assert.equal(ticked(roadmap), 1);
    assert.match(roadmap.split('#### [CK.01] 02: Beta')[1], /\*\*Plans:\*\* 0 plans[\s\S]*- \[ \] 01-01-PLAN\.md/);
  });

  test('leaves a row that only the next phase section has', () => {
    const next = section('### [CK.01] 02: Beta', '- [ ] 01-01-PLAN.md');
    const dir = project(lines(...section('### [CK.01] 01: Alpha'), ...next));
    const { out, roadmap } = update(dir);
    assert.equal(out.updated, true);
    assert.ok(roadmap.includes(next.join('\n').trimEnd()), roadmap);
    assert.match(roadmap.split('### [CK.01] 02: Beta')[0], /- \[x\] 01-01-PLAN\.md/);
  });

  test('leaves a row nested under the next phase checklist bullet', () => {
    const dir = project(lines(
      '- [ ] **[CK.01] 01: Alpha**',
      '- [ ] **[CK.01] 02: Beta**',
      '  - [ ] 01-01-PLAN.md',
      '',
      ...section('### [CK.01] 01: Alpha'),
    ));
    const { out, roadmap } = update(dir);
    assert.equal(out.updated, true);
    assert.match(roadmap, /^ {2}- \[ \] 01-01-PLAN\.md$/m);
    assert.match(roadmap, /^- \[ \] \*\*\[CK\.01\] 02: Beta\*\*$/m);
  });

  test('edits the current milestone phase, not the same number listed earlier in a later milestone', () => {
    const later = [
      '## [CK.02] v2.0 - Later', '',
      '- [ ] **[CK.02] 01: Zed**', '',
      ...section('### [CK.02] 01: Zed', '- [ ] 01-01-PLAN.md'),
    ];
    const roadmap0 = ['# Roadmap', '', ...later, '## [CK.01] v1.0 - Foundation', '',
      ...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md')].join('\n');
    const { out, roadmap } = update(project(roadmap0));
    assert.equal(out.updated, true);
    assert.ok(roadmap.includes(later.join('\n').trimEnd()), roadmap);
    assert.match(roadmap.split('## [CK.01] v1.0 - Foundation')[1], /- \[x\] 01-01-PLAN\.md/);
  });

  test('declines a ROADMAP with no writable entry and writes nothing', () => {
    const before = lines(...section('### [CK.01] 02: Beta', '- [ ] 01-01-PLAN.md'));
    const { out, roadmap } = update(project(before));
    assert.equal(out.updated, false);
    assert.equal(out.reason, 'missing_phase_details');
    assert.equal(roadmap, before);
  });

  test('ignores a bracket heading inside a fence or an HTML comment', () => {
    const before = lines(
      '```', ...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md'), '```', '',
      '<!--', ...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md'), '-->',
    );
    const { out, roadmap } = update(project(before));
    assert.equal(out.updated, false);
    assert.equal(roadmap, before);
  });

  // `.` stops at these three, so a title holding one must still get its bracket id back.
  for (const [name, ch] of [['U+2028', '\u2028'], ['U+2029', '\u2029'], ['a lone CR', '\r']]) {
    test(`restores a bracket heading whose title holds ${name}`, () => {
      const headings = [`### [CK.01] 02: Be${ch}ta`, `### [CK.02] 03: Ga${ch}mma`];
      const { out, roadmap } = update(project(lines(
        ...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md'),
        ...section(headings[0]),
        ...section(headings[1]),
      )));
      assert.equal(out.updated, true);
      for (const heading of headings) assert.ok(roadmap.includes(heading), JSON.stringify(roadmap));
    });
  }

  test('declines when a phase label cannot be restored exactly once', () => {
    const before = lines(
      ...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md'),
      'Phase note \u0000gsd-bracket:0\u0000',
    );
    const { out, roadmap } = update(project(before));
    assert.equal(out.updated, false);
    assert.equal(out.reason, 'phase_label_lost');
    assert.equal(roadmap, before);
  });

  test('leaves NUL-delimited digits in the text alone', () => {
    const note = 'note \u00007\u0000 end';
    const { out, roadmap } = update(project(lines(note, '', ...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md'))));
    assert.equal(out.updated, true);
    assert.ok(roadmap.includes(note), JSON.stringify(roadmap));
  });

  test('ticks the bracket section, not an unlabelled `Phase 1` of an earlier milestone', () => {
    const old = ['## v0.9 Old', '', '- [ ] **Phase 1: Old**', '', ...section('### Phase 1: Old', '- [ ] 01-01-PLAN.md')];
    const before = ['# Roadmap', '', ...old, '## [CK.01] v1.0 - Foundation', '',
      ...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md')].join('\n');
    const { out, roadmap } = update(project(before));
    assert.equal(out.updated, true);
    assert.ok(roadmap.includes(old.join('\n').trimEnd()), roadmap);
    assert.match(roadmap.split('## [CK.01] v1.0 - Foundation')[1], /- \[x\] 01-01-PLAN\.md/);
  });

  test('ticks a complete phase\'s own bracket bullet, not another project\'s same number', () => {
    const other = ['- [ ] **[ZZ.01] 01: Other**', '', ...section('### [ZZ.01] 01: Other', '- [ ] 01-01-PLAN.md')];
    const dir = project(lines(...other, '- [ ] **[CK.01] 01: Alpha**', '', ...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md')));
    fs.writeFileSync(path.join(dir, '.planning', 'phases', 'CK.01-01-alpha', '01-VERIFICATION.md'), '---\nstatus: passed\n---\n');
    const { out, roadmap } = update(dir);
    assert.equal(out.complete, true);
    assert.match(roadmap, /^- \[x\] \*\*\[CK\.01\] 01: Alpha\*\* \(completed \d{4}-\d{2}-\d{2}\)$/m);
    assert.ok(roadmap.includes(other.join('\n').trimEnd()), roadmap);
  });

  test('drops a row whose plan file is gone, and says so', () => {
    const dir = project(lines(...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md', '- [ ] 01-09-PLAN.md')));
    const { out, roadmap } = update(dir);
    assert.doesNotMatch(roadmap, /01-09-PLAN\.md/);
    assert.match(out.warnings.join('\n'), /01-09/);
  });

  // Bracket ids have no letter form in the directory lookup (`get-phase 02A` finds a letter phase), so only the decimal case exists here.
  test('ticks a decimal phase section', () => {
    const dir = project(
      lines(...section('### [CK.01] 01.01: Gamma', '- [ ] 01.01-01-PLAN.md')),
      { dirName: 'CK.01-01.01-gamma', planId: '01.01-01' },
    );
    const { out, roadmap } = update(dir, '01.01');
    assert.equal(out.updated, true);
    assert.equal(ticked(roadmap), 1);
  });

  // The writer's normalization makes the file LF, as under sequential.
  test('restores every heading of a CRLF ROADMAP', () => {
    const before = lines(...section('### [CK.01] 01: Alpha', '- [ ] 01-01-PLAN.md')).replace(/\n/g, '\r\n');
    const { out, roadmap } = update(project(before));
    assert.equal(out.updated, true);
    const expected = before.replace('0 plans', '1/1 plans executed').replace('- [ ]', '- [x]');
    assert.equal(roadmap.replace(/\r/g, '').trimEnd(), expected.replace(/\r/g, '').trimEnd());
  });

  test('a sequential project still ticks its Phase section', () => {
    const dir = project(
      ['# Roadmap', '', '## v1.0 Foundation', '', ...section('### Phase 1: Alpha', '- [ ] 01-01-PLAN.md')].join('\n'),
      { convention: 'sequential', dirName: '01-alpha' },
    );
    const { out, roadmap } = update(dir);
    assert.equal(out.updated, true);
    assert.match(roadmap, /^- \[x\] 01-01-PLAN\.md$/m);
  });
});
