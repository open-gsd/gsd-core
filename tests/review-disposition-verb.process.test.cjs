'use strict';

// #7879 row 32: the shell of the disposition step at commit ecded80a68 (fixture) and `review disposition` run on two
// equal phase folders. Standard output, exit code and ledger bytes are equal. Both read one preloaded clock.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, createTempGitProject, cleanup, TOOLS_PATH } = require('./helpers.cjs');
const { runHook, runNode } = require('./helpers/process-seam.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { posixBashSkip } = require('./helpers/posix-bash-gate.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { scanFencedBlocks } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const FIXTURE = path.join(__dirname, 'fixtures', 'execute-phase-ecded80a68', 'code-review-disposition.md');
const CLOCK = path.join(__dirname, 'helpers', 'fixed-clock.cjs');
const LEDGER = '01-REVIEW-DISPOSITION.md';

/** The two bash blocks of the old step, in order. */
function oldBlocks() {
  const lines = splitLines(fs.readFileSync(FIXTURE, 'utf-8'));
  const blocks = scanFencedBlocks(lines)
    .filter((b) => b.closeLineIdx !== -1 && lines[b.openLineIdx].trim() === '```bash')
    .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n'));
  assert.equal(blocks.length, 2, 'the fixture holds the counts block and the ledger block');
  return blocks;
}

/** One project with a phase folder; `commit_docs` is off so neither side writes to git. */
function copy(t) {
  const dir = createTempDir('gsd-7879-disp-');
  t.after(() => cleanup(dir));
  const phaseDir = path.join(dir, '.planning', 'phases', '01-x');
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{"commit_docs":false}');
  return { dir, phaseDir };
}

const clockEnv = (dir, at) => isolatedEnv({
  home: dir,
  override: { TOOLS: TOOLS_PATH, GSD_WS: '', NODE_OPTIONS: `--require="${CLOCK}"`, FIXED_CLOCK_ISO: at },
});

const without = (text, dir) => text.replaceAll(dir, '<dir>');

/** The old side: each block in a shell of its own, as the step ran them. */
function runOld({ dir, phaseDir }, at) {
  let stdout = '';
  let exitCode = 0;
  for (const block of oldBlocks()) {
    const res = runHook('-c', [`gsd_run() { node "$TOOLS" "$@"; }\n${block}`], {
      interpreter: 'bash', cwd: dir, env: { ...clockEnv(dir, at), PHASE_DIR: phaseDir, PHASE_NUMBER: '1' },
    });
    stdout += res.stdout;
    exitCode = exitCode || res.exitCode;
  }
  return { stdout: without(stdout, dir), exitCode };
}

function runVerb({ dir, phaseDir }, at, runtime = 'claude') {
  const res = runNode([TOOLS_PATH, 'review', 'disposition', '--phase-dir', phaseDir, '--phase-number', '1'], {
    cwd: dir, env: { ...clockEnv(dir, at), GSD_RUNTIME: runtime },
  });
  return { stdout: without(res.stdout, dir), exitCode: res.exitCode };
}

// The follow-up command is the one name that differs: the installer rewrote it in the old step, and the verb prints it
// in the form of the runtime.
const unnamed = (stdout, command) => stdout.replaceAll(command, '<code-review>');

const ledgerOf = ({ dir, phaseDir }) => {
  const file = path.join(phaseDir, LEDGER);
  return fs.existsSync(file) ? without(fs.readFileSync(file).toString('latin1'), dir) : null;
};

/** Two equal copies; `step` applies the same file changes to both, runs both, compares, and returns the old result. */
function pair(t) {
  const old = copy(t);
  const verb = copy(t);
  let pass = 0;
  const put = (name, content) => {
    for (const side of [old, verb]) fs.writeFileSync(path.join(side.phaseDir, name), content);
  };
  const edit = (from, to) => {
    for (const side of [old, verb]) {
      const file = path.join(side.phaseDir, LEDGER);
      const text = fs.readFileSync(file, 'utf-8');
      assert.ok(text.includes(from), `the ledger holds ${from}`);
      fs.writeFileSync(file, text.replace(from, to));
    }
  };
  const step = () => {
    const at = `2026-01-0${(pass += 1)}T00:00:00.000Z`;
    const before = runOld(old, at);
    const after = runVerb(verb, at);
    assert.equal(unnamed(after.stdout, '/gsd-code-review'), unnamed(before.stdout, '/gsd:code-review'), `pass ${pass}: standard output`);
    assert.equal(after.exitCode, before.exitCode, `pass ${pass}: exit code`);
    assert.equal(ledgerOf(verb), ledgerOf(old), `pass ${pass}: ledger bytes`);
    return { ...before, ledger: ledgerOf(old) };
  };
  return { put, edit, step };
}

const review = (body, { total, critical = 1, warning = 2, info = 1, status = 'issues_found' } = {}) => [
  '---', 'phase: 01', 'findings:', `  critical: ${critical}`, `  warning: ${warning}`, `  info: ${info}`,
  `  total: ${total ?? critical + warning + info}`, `status: ${status}`, '---', '', ...body, '',
].join('\n');

const BODY = [
  '## Critical Issues', '', '### CR-01: SQL injection in auth', '',
  '## Warnings', '', '### WR-01: missing null check', '', '### WR-02: unused import', '',
  '## Info', '', '### IN-01: stale TODO',
];
const FIRST = review(BODY);

const FIX = ['---', 'status: partial', '---', '', '## Fixed Issues', '', '### CR-01: SQL injection in auth', '',
  '## Skipped Issues', '', '### WR-01: missing null check', ''].join('\n');

describe('#7879: review disposition writes what the old step wrote', { skip: posixBashSkip() }, () => {
  test('a first record, and a second run without a change', (t) => {
    const p = pair(t);
    p.put('01-REVIEW.md', FIRST);
    const first = p.step();
    assert.match(first.stdout, /Code review: 4 findings/);
    assert.match(first.stdout, /disposition recorded: 4 of 4/);
    const second = p.step();
    assert.match(second.stdout, /disposition unchanged/);
    assert.equal(second.ledger, first.ledger);
  });

  test('a fix report and a reason set by hand change dispositions, and they are kept', (t) => {
    const p = pair(t);
    p.put('01-REVIEW.md', FIRST);
    p.step();
    p.put('01-REVIEW-FIX.md', FIX);
    p.step();
    p.edit('| WR-02 | warning | open | - |', '| WR-02 | warning | deferred | waits for #12 |');
    const kept = p.step();
    assert.match(kept.ledger, /\| CR-01 \| critical \| fixed \|/);
    assert.match(kept.ledger, /\| WR-02 \| warning \| deferred \| waits for #12 \|/);
  });

  test('a removed id is carried with the marker once, and a reused id drops the earlier decision by name', (t) => {
    const p = pair(t);
    p.put('01-REVIEW.md', FIRST);
    p.put('01-REVIEW-FIX.md', FIX);
    p.step();
    p.put('01-REVIEW.md', review(['## Critical Issues', '', '### CR-01: path traversal in upload'], { critical: 1, warning: 0, info: 0 }));
    const changed = p.step();
    assert.match(changed.stdout, /DROPPED/);
    assert.match(changed.ledger, /\(not in the current review\)/);
    const again = p.step();
    assert.doesNotMatch(again.ledger, /\(not in the current review\) \(not in the current review\)/);
  });

  test('backups of the fix report decide only findings the review no longer lists', (t) => {
    const p = pair(t);
    p.put('01-REVIEW.md', review(['## Warnings', '', '### WR-02: unused import'], { critical: 0, warning: 1, info: 0 }));
    p.put('01-REVIEW-FIX.iter1.md', FIX);
    p.put('01-REVIEW-FIX.md', '## Fixed\n\n### IN-01: stale TODO\n');
    assert.match(p.step().ledger, /\| CR-01 \| critical \| fixed \|/);
  });

  test('severity comes from the section, then from the record, then from the prefix', (t) => {
    const p = pair(t);
    p.put('01-REVIEW.md', review(['## Warnings', '', '### CR-05: in the warnings section', '', '## Notes', '', '### IN-07: under no section'], { critical: 0, warning: 1, info: 1 }));
    assert.match(p.step().ledger, /\| CR-05 \| warning \|/);
    p.put('01-REVIEW.md', review(['### CR-05: in the warnings section', '', '### BL-02: no section at all'], { critical: 1, warning: 1, info: 0 }));
    const next = p.step().ledger;
    assert.match(next, /\| CR-05 \| warning \|/);
    assert.match(next, /\| BL-02 \| critical \|/);
  });

  test('pipes and backslashes in a title and in a reason', (t) => {
    const p = pair(t);
    p.put('01-REVIEW.md', review(['## Critical Issues', '', '### CR-01: a | b \\ c "d": e # f'], { critical: 1, warning: 0, info: 0 }));
    p.step();
    p.edit('| CR-01 | critical | open | - |', '| CR-01 | critical | deferred | x | y \\| z \\\\ w |');
    p.step();
    p.step();
  });

  test('headings inside fences of both kinds are examples, not findings', (t) => {
    const p = pair(t);
    const fenced = ['```md', '### CR-09: quoted', '~~~', '```', '', '~~~~', '### WR-09: quoted too', '```', '~~~~', ''];
    p.put('01-REVIEW.md', review([...fenced, ...BODY]));
    const result = p.step();
    assert.match(result.stdout, /4 of 4/);
    assert.doesNotMatch(result.ledger, /(CR|WR)-09/);
  });

  test('CRLF in the review and in the ledger', (t) => {
    const p = pair(t);
    p.put('01-REVIEW.md', FIRST.replaceAll('\n', '\r\n'));
    const first = p.step();
    p.put(LEDGER, Buffer.from(first.ledger.replaceAll('\n', '\r\n'), 'latin1'));
    p.put('01-REVIEW-FIX.md', FIX.replaceAll('\n', '\r\n'));
    assert.match(p.step().ledger, /\r\n/);
    p.step();
  });

  test('a finding the heading shape cannot match is named in the unparsed note', (t) => {
    const p = pair(t);
    p.put('01-REVIEW.md', review(['## Critical Issues', '', '### CR-01: a', '', '### W6-CR-02: prefixed', '', '### no id here'], { critical: 3, warning: 0, info: 0 }));
    const result = p.step();
    assert.match(result.stdout, /recorded NOWHERE/);
    assert.match(result.stdout, /W6-CR-02/);
    assert.match(result.ledger, /unparsed: 2/);
  });

  test('dispositions in mixed case are read', (t) => {
    const p = pair(t);
    p.put('01-REVIEW.md', FIRST);
    p.step();
    p.edit('| CR-01 | critical | open | - |', '| CR-01 | critical | Deferred | later |');
    p.edit('| WR-01 | warning | open | - |', '| WR-01 | warning | FIXED | by hand |');
    const result = p.step();
    assert.match(result.ledger, /\| CR-01 \| critical \| deferred \| later \|/);
    assert.match(result.ledger, /\| WR-01 \| warning \| fixed \| by hand \|/);
  });

  test('a clean, an absent and an unparsed review, with and without a ledger', (t) => {
    const p = pair(t);
    assert.match(p.step().stdout, /disposition skipped \(status: none\)/);
    p.put('01-REVIEW.md', '# no frontmatter\n');
    assert.match(p.step().stdout, /status unparsed/);
    p.put('01-REVIEW.md', review([], { critical: 0, warning: 0, info: 0, status: 'clean' }));
    assert.equal(p.step().ledger, null);
    p.put('01-REVIEW.md', FIRST);
    p.step();
    p.put('01-REVIEW.md', review([], { critical: 0, warning: 0, info: 0, status: 'clean' }));
    assert.match(p.step().stdout, /status clean; reconciling/);
  });
});

describe('#7879: review disposition names the follow-up command of the runtime', () => {
  for (const [runtime, command] of [['claude', '/gsd-code-review'], ['codex', '$gsd-code-review']]) {
    test(`${runtime}: ${command}`, (t) => {
      const side = copy(t);
      fs.writeFileSync(path.join(side.phaseDir, '01-REVIEW.md'), FIRST);
      const { stdout, exitCode } = runVerb(side, '2026-01-01T00:00:00.000Z', runtime);
      assert.equal(exitCode, 0);
      assert.ok(stdout.includes(`Consider running: ${command} 1 --fix`), stdout);
    });
  }
});

describe('#7879 review disposition reads and writes only in a phase folder of the project', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const skipped = (result, side) => {
    assert.equal(result.exitCode, 0, result.stdout);
    assert.match(result.stdout, /Code review disposition skipped \(/);
    assert.equal(fs.existsSync(path.join(side.phaseDir, LEDGER)), false, 'no record is written');
  };

  test('a folder that is no phase folder is skipped', (t) => {
    const side = copy(t);
    const elsewhere = { dir: side.dir, phaseDir: path.join(side.dir, 'elsewhere') };
    fs.mkdirSync(elsewhere.phaseDir);
    fs.writeFileSync(path.join(elsewhere.phaseDir, '01-REVIEW.md'), FIRST);
    skipped(runVerb(elsewhere, at), elsewhere);
  });

  test('a review file that is a link is skipped', (t) => {
    const side = copy(t);
    const outside = path.join(side.dir, 'outside.md');
    fs.writeFileSync(outside, FIRST);
    try {
      fs.symlinkSync(outside, path.join(side.phaseDir, '01-REVIEW.md'), 'file');
    } catch (error) {
      if (error.code !== 'EPERM') throw error;
      t.skip('this account cannot make a file link');
      return;
    }
    const result = runVerb(side, at);
    skipped(result, side);
    assert.match(result.stdout, /symbolic link/);
  });

  // Some disks open a name in another letter case: there this link is the review that the step opens.
  test('a link in another letter case is not read', (t) => {
    const side = copy(t);
    const outside = path.join(side.dir, 'outside.md');
    fs.writeFileSync(outside, FIRST);
    try {
      fs.symlinkSync(outside, path.join(side.phaseDir, '01-review.md'), 'file');
    } catch (error) {
      if (error.code !== 'EPERM') throw error;
      t.skip('this account cannot make a file link');
      return;
    }
    skipped(runVerb(side, at), side);
  });

  // The file names of a custom id carry the `padded_phase` of init (#7878): `01` for AUTH-1.
  test('the values of a run name the review and the record of a custom phase id', (t) => {
    const side = copy(t);
    fs.writeFileSync(path.join(side.dir, '.planning', 'config.json'), '{"commit_docs":false,"phase_naming":"custom"}');
    fs.writeFileSync(path.join(side.dir, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase AUTH-1: x\n**Goal:** g\n');
    const phaseDir = path.join(side.dir, '.planning', 'phases', 'AUTH-1-x');
    fs.mkdirSync(phaseDir);
    fs.writeFileSync(path.join(phaseDir, '01-REVIEW.md'), FIRST);
    const tools = (...args) => runNode([TOOLS_PATH, ...args], { cwd: side.dir, env: clockEnv(side.dir, at) });
    const { run } = JSON.parse(tools('run', 'start', 'execute-phase', '--', 'AUTH-1').stdout);
    const res = tools('review', 'disposition', '--phase-dir', '@run:phase_dir', '--phase-number', '@run:phase_file_prefix',
      '--phase', '@run:phase_padded', '--run', run);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.ok(fs.existsSync(path.join(phaseDir, '01-REVIEW-DISPOSITION.md')), res.stdout);
    // The command for the person names the phase: `01` can be another phase.
    assert.match(res.stdout, /code-review AUTH-1 --fix/);
  });

  for (const phase of ['1; x', '$(x)', '-1', 'x\u001b[2J']) {
    test(`a --phase of ${JSON.stringify(phase)} is not printed in a command`, (t) => {
      const side = copy(t);
      const res = runNode([TOOLS_PATH, 'review', 'disposition', '--phase-dir', side.phaseDir, '--phase-number', '01', '--phase', phase], {
        cwd: side.dir, env: clockEnv(side.dir, at),
      });
      assert.equal(res.exitCode, 0, res.stderr);
      assert.match(res.stdout, /unusable phase/);
      assert.doesNotMatch(res.stdout, /Consider running/);
    });
  }

  test('a phase number with control characters is printed escaped', (t) => {
    const side = copy(t);
    const res = runNode([TOOLS_PATH, 'review', 'disposition', '--phase-dir', side.phaseDir, '--phase-number', 'x\u001b[2J'], {
      cwd: side.dir, env: clockEnv(side.dir, at),
    });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.match(res.stdout, /unusable phase number/);
    assert.equal(res.stdout.includes('\u001b'), false);
  });
});

// The old step committed the ledger in a shell block of its own. The verb does that now.
describe('#7879 review disposition commits the ledger', () => {
  /** A git project with `commit_docs` on and one review in a phase folder. */
  function project(t) {
    const dir = createTempGitProject('gsd-7879-commit-');
    t.after(() => cleanup(dir));
    const phaseDir = path.join(dir, '.planning', 'phases', '01-x');
    fs.mkdirSync(phaseDir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{"commit_docs":true}');
    fs.writeFileSync(path.join(phaseDir, '01-REVIEW.md'), FIRST);
    const git = (...args) => String(gitOrThrow(args, { cwd: dir }));
    return { dir, phaseDir, git };
  }

  test('with commit_docs on, the ledger alone is committed', (t) => {
    const p = project(t);
    assert.equal(runVerb(p, '2026-01-01T00:00:00.000Z').exitCode, 0);
    assert.equal(p.git('log', '-1', '--format=%s').trim(), 'docs(01): record code review disposition');
    assert.deepEqual(splitLines(p.git('show', '--name-only', '--format=', 'HEAD')).filter(Boolean),
      [`.planning/phases/01-x/${LEDGER}`]);
  });

  test('a commit that fails leaves the record, exits 0 and says so', (t) => {
    const p = project(t);
    const head = p.git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(p.dir, '.git', 'index.lock'), '');
    const res = runNode([TOOLS_PATH, 'review', 'disposition', '--phase-dir', p.phaseDir, '--phase-number', '1'], {
      cwd: p.dir, env: clockEnv(p.dir, '2026-01-01T00:00:00.000Z'),
    });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.match(res.stderr, /not committed/);
    assert.equal(fs.existsSync(path.join(p.phaseDir, LEDGER)), true);
    assert.equal(p.git('rev-parse', 'HEAD'), head);
  });
});
