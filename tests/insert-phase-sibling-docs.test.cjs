'use strict';

// #5583: `phase.insert` after a decimal phase nests by default and `--sibling` joins the parent level (#4569). The
// workflow forwards the flag (tests/insert-phase-init-context.test.cjs); the nest rule on every doc surface is held by
// scripts/lint-insert-nest-rule.cjs.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runGsdTools, createTempProject, cleanup } = require('./helpers.cjs');

describe('#5583 phase.insert allocation after a decimal phase', () => {
  let tmp;
  beforeEach(() => {
    tmp = createTempProject();
    fs.writeFileSync(path.join(tmp, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 1: Foundation\n**Goal:** Setup\n\n### Phase 1.1: Hotfix (INSERTED)\n**Goal:** Fix\n\n### Phase 2: API\n**Goal:** Build API\n');
    fs.mkdirSync(path.join(tmp, '.planning', 'phases', '01.1-hotfix'), { recursive: true });
  });
  afterEach(() => cleanup(tmp));

  test('--sibling creates the peer, nested is the default', () => {
    const sib = runGsdTools(['query', 'phase.insert', '1.1', '--sibling', 'x'], tmp);
    assert.ok(sib.success, sib.error);
    assert.equal(JSON.parse(sib.output).phase_number, '01.2');
    const nested = runGsdTools(['query', 'phase.insert', '1.1', 'y'], tmp);
    assert.ok(nested.success, nested.error);
    assert.equal(JSON.parse(nested.output).phase_number, '01.1.1');
  });
});
