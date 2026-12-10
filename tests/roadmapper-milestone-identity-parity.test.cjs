/**
 * #6907 — the roadmapper agent contract and the roadmap parser must agree on
 * what marks a milestone. The parser reads milestone headings only, so the
 * roadmapper must not offer a `## Milestones` bullet as a place identity may
 * live, and a heading-bearing roadmap must update progress.
 */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..');
const AGENT_FILES = [
  'agents/gsd-roadmapper.md',
  'agents/gsd-roadmapper.compact.md',
  'pi/package-agents/gsd-roadmapper.md',
];

const PHASES = `## Phases

- [ ] **Phase 1: Alpha** - first
- [ ] **Phase 2: Beta** - second

## Phase Details

### Phase 1: Alpha
**Goal**: a

### Phase 2: Beta
**Goal**: b
`;
const BULLET_ONLY = `# Roadmap: Example

## Milestones

- 🚧 **v1.0 First release** - Phases 1-2 (in progress)

${PHASES}`;
const WITH_HEADING = BULLET_ONLY.replace('## Phases\n', '## Phases\n\n## v1.0 — First release\n');

describe('roadmapper milestone identity matches the parser (#6907)', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = createTempProject('roadmapper-identity-');
    fs.writeFileSync(
      path.join(tmpDir, '.planning', 'STATE.md'),
      '---\nmilestone: v1.0\nprogress:\n  total_phases: 2\n  completed_phases: 0\n  total_plans: 1\n  completed_plans: 0\n---\n\n# State\n\n**Progress:** [░░░░░░░░░░] 0%\n',
    );
    const dir = path.join(tmpDir, '.planning', 'phases', '01-alpha');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '01-01-PLAN.md'), '---\nphase: 1\nplan: 1\n---\n# Plan\n');
  });
  afterEach(() => { cleanup(tmpDir); });

  function updateProgress(roadmap) {
    fs.writeFileSync(path.join(tmpDir, '.planning', 'ROADMAP.md'), roadmap);
    const r = runGsdTools(['state', 'update-progress'], tmpDir);
    assert.ok(r.success, r.error);
    return JSON.parse(r.output);
  }

  test('the parser takes a milestone heading and declines a bullet-only milestone', () => {
    assert.strictEqual(updateProgress(WITH_HEADING).updated, true);
    assert.strictEqual(updateProgress(BULLET_ONLY).updated, false);
  });

  for (const file of AGENT_FILES) {
    test(`${file} names the milestone heading as the identity and the bullets as a summary`, () => {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf-8').replace(/\s+/g, ' ');
      const sentence = text.match(/Milestone identity \(version \+ name\) lives in [^.]{0,300}\./);
      assert.ok(sentence, 'the milestone-identity sentence is present');
      assert.ok(!/headings.{0,6} or `## Milestones` bullets/.test(sentence[0]),
        'the roadmapper must not offer a bullet as a place milestone identity may live');
      assert.match(text, /`## Milestones` bullets \(`🚧 \*\*vX\.Y \[Name\]\*\*`\) are a summary only/);
    });
  }
});
