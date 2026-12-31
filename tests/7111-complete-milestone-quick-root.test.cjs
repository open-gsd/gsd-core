'use strict';

// allow-test-rule: source-text-is-the-product see #7111
// The workflow's shell fences are what the runtime runs: they are read out of
// the archive_milestone step and RUN here against the built CLI.

/**
 * #7111 — under `--ws`, the quick-task archive question reads the workstream's
 * quick directory, and both `milestone complete` calls run on that workstream.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempProject, cleanup, readFileNormalized, TOOLS_PATH } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { throwIfFailed } = require('./helpers/git-fixture.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const WORKFLOW = path.join(__dirname, '..', 'gsd-core', 'workflows', 'complete-milestone.md');

function archiveStep() {
  const content = readFileNormalized(WORKFLOW);
  const start = content.indexOf('<step name="archive_milestone">');
  assert.notEqual(start, -1, 'archive_milestone step not found');
  return content.slice(start, content.indexOf('</step>', start));
}

function fence(marker) {
  const lines = archiveStep().split('\n');
  for (const block of scanFencedBlocks(lines)) {
    const body = lines.slice(block.openLineIdx + 1, block.closeLineIdx).join('\n');
    if (body.includes(marker)) return body;
  }
  return assert.fail(`archive_milestone has no fence containing "${marker}"`);
}

/** The fence as the workflow tells the model to edit it when the answer was Yes. */
function answerYes(body) {
  const line = /^ARCHIVE_QUICK_FLAG="" {2}# "--archive-quick" when the answer was Yes\n/;
  assert.match(body, line, 'the fence must begin with the answer line');
  return body.replace(line, 'ARCHIVE_QUICK_FLAG="--archive-quick"\n');
}

/** Run one fence in its own shell, with the typed arguments put where the runtime puts them. */
function runFence(cwd, body, typed) {
  // The curated list the extract_accomplishments step writes before this one (#6175).
  fs.writeFileSync(path.join(cwd, 'accomplishments.json'), '["Shipped a"]');
  const script = [
    'gsd_run() { node "$GSD_TOOLS" "$@"; }',
    body
      .replace('\n$ARGUMENTS\nGSD_ARGS_END', () => `\n${typed}\nGSD_ARGS_END`)
      .replaceAll('v[X.Y]', 'v1.0')
      .replaceAll('[ACCOMPLISHMENTS_FILE]', 'accomplishments.json'),
  ].join('\n');
  const r = runHook('-c', [script], {
    interpreter: 'bash',
    cwd,
    env: { ...process.env, GSD_TOOLS: TOOLS_PATH, GSD_WS: '' },
  });
  throwIfFailed(r, 'bash <archive_milestone fence>');
  return r.stdout;
}

const rootDir = (dir) => path.join(dir, '.planning');
const wsDir = (dir) => path.join(dir, '.planning', 'workstreams', 'alpha');

function seedScope(planning) {
  const phase = path.join(planning, 'phases', '01-a');
  fs.mkdirSync(phase, { recursive: true });
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), '# Roadmap\n\n## v1.0\n\n- [x] Phase 1: a\n');
  fs.writeFileSync(path.join(planning, 'STATE.md'), '---\nmilestone: v1.0\n---\n# State\n');
  fs.writeFileSync(path.join(phase, '01-01-PLAN.md'), '# p\n');
  fs.writeFileSync(path.join(phase, '01-01-SUMMARY.md'), '# s\n');
}

function addQuickTask(planning, name) {
  fs.mkdirSync(path.join(planning, 'quick', name), { recursive: true });
  fs.writeFileSync(path.join(planning, 'quick', name, 'SUMMARY.md'), '# q\n');
}

/** Every root-scope file and directory (workstreams excluded) with its bytes. */
function snapshotRoot(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (abs === path.join(rootDir(dir), 'workstreams')) continue;
      const rel = path.relative(dir, abs);
      if (entry.isDirectory()) {
        out[rel] = 'dir';
        walk(abs);
      } else {
        out[rel] = fs.readFileSync(abs, 'utf8');
      }
    }
  };
  walk(rootDir(dir));
  return out;
}

describe('#7111 complete-milestone quick tasks follow the active workstream', () => {
  let dir;
  beforeEach(() => {
    dir = createTempProject('gsd-7111-');
    fs.writeFileSync(path.join(rootDir(dir), 'config.json'), '{}\n');
    seedScope(rootDir(dir));
    seedScope(wsDir(dir));
  });
  afterEach(() => cleanup(dir));

  const question = (typed) => runFence(dir, fence('QUICK_QUESTION='), typed).trim();

  test('--ws: a quick task only in the workstream makes the question due', () => {
    addQuickTask(wsDir(dir), '260101-ws-task');
    assert.equal(question('v1.0 --ws alpha'), 'QUICK_QUESTION=due');
  });

  test('--ws: a quick task only in the root does not', () => {
    addQuickTask(rootDir(dir), '260101-root-task');
    assert.equal(question('v1.0 --ws alpha'), 'QUICK_QUESTION=skip');
  });

  test('without --ws the root quick directory decides', () => {
    addQuickTask(wsDir(dir), '260101-ws-task');
    assert.equal(question('v1.0'), 'QUICK_QUESTION=skip');
    addQuickTask(rootDir(dir), '260101-root-task');
    assert.equal(question('v1.0'), 'QUICK_QUESTION=due');
  });

  test('without --ws the active-workstream file decides', () => {
    fs.writeFileSync(path.join(rootDir(dir), 'active-workstream'), 'alpha\n');
    addQuickTask(rootDir(dir), '260101-root-task');
    assert.equal(question('v1.0'), 'QUICK_QUESTION=skip');
    addQuickTask(wsDir(dir), '260101-ws-task');
    assert.equal(question('v1.0'), 'QUICK_QUESTION=due');
  });

  test('quick tasks in both places make the question due with and without --ws', () => {
    addQuickTask(rootDir(dir), '260101-root-task');
    addQuickTask(wsDir(dir), '260101-ws-task');
    assert.equal(question('v1.0 --ws alpha'), 'QUICK_QUESTION=due');
    assert.equal(question('v1.0'), 'QUICK_QUESTION=due');
  });

  test('a quick directory that is absent or holds only a file is not due', () => {
    assert.equal(question('v1.0'), 'QUICK_QUESTION=skip');
    fs.mkdirSync(path.join(rootDir(dir), 'quick'), { recursive: true });
    fs.writeFileSync(path.join(rootDir(dir), 'quick', 'notes.md'), 'x\n');
    assert.equal(question('v1.0'), 'QUICK_QUESTION=skip');
  });

  test('--ws with Yes archives the workstream quick directories and leaves the root byte-identical', () => {
    addQuickTask(rootDir(dir), '260101-root-task');
    addQuickTask(wsDir(dir), '260101-ws-task');
    const before = snapshotRoot(dir);
    runFence(dir, answerYes(fence('milestone.complete')), 'v1.0 --ws alpha');
    assert.ok(fs.existsSync(path.join(wsDir(dir), 'milestones', 'v1.0-quick', '260101-ws-task')));
    assert.ok(!fs.existsSync(path.join(wsDir(dir), 'quick', '260101-ws-task')));
    assert.ok(readFileNormalized(path.join(wsDir(dir), 'MILESTONES.md')).split('\n').includes('- Shipped a'), 'the supplied line reaches the entry (#6175)');
    assert.deepEqual(snapshotRoot(dir), before);
  });

  test('--ws: the --no-archive-phases call runs on the workstream', () => {
    const before = snapshotRoot(dir);
    runFence(dir, fence('--no-archive-phases'), 'v1.0 --ws alpha');
    assert.ok(fs.existsSync(path.join(wsDir(dir), 'milestones', 'v1.0-ROADMAP.md')));
    assert.ok(fs.existsSync(path.join(wsDir(dir), 'phases', '01-a')));
    assert.deepEqual(snapshotRoot(dir), before);
  });

  test('Yes with kept phase directories moves the quick task and keeps the phases', () => {
    addQuickTask(wsDir(dir), '260101-ws-task');
    const before = snapshotRoot(dir);
    runFence(dir, answerYes(fence('--no-archive-phases')), 'v1.0 --ws alpha');
    assert.ok(fs.existsSync(path.join(wsDir(dir), 'milestones', 'v1.0-quick', '260101-ws-task')));
    assert.ok(!fs.existsSync(path.join(wsDir(dir), 'quick', '260101-ws-task')));
    assert.ok(fs.existsSync(path.join(wsDir(dir), 'phases', '01-a')));
    assert.deepEqual(snapshotRoot(dir), before);
  });

  test('without --ws the archive call runs on the root', () => {
    addQuickTask(rootDir(dir), '260101-root-task');
    runFence(dir, answerYes(fence('milestone.complete')), 'v1.0');
    assert.ok(fs.existsSync(path.join(rootDir(dir), 'milestones', 'v1.0-quick', '260101-root-task')));
  });

  test('the step names no root-only quick or milestones path', () => {
    assert.doesNotMatch(archiveStep(), /\.planning\/(quick|milestones)/);
  });
});
