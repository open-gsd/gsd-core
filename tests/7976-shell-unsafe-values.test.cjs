'use strict';

/**
 * #7976: a folder name, a branch value and project_code go into shell text in workflows. GSD refuses
 * the value when it holds a character that shell text cannot carry.
 *
 * Folder fixtures use only names that Windows can create: a backtick, an apostrophe and `$`.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { runGsdTools, createTempProject, createTempDir, cleanup } = require('./helpers.cjs');
const { gitOrThrow } = require('./helpers/git-fixture.cjs');
const { isShellUnsafeText } = require('../gsd-core/bin/lib/io.cjs');

const BAD = 'a`b';
const UNSAFE = ['`', "'", '"', '\n', '\r', '\\', '\0', '$'];
const REFUSED_RE = /is not permitted/;

function writeRoadmap(dir, numbers, milestone = 'v1.0') {
  const phases = numbers.map((n) => `### Phase ${n}: P${n}\n**Goal:** g\n`).join('\n');
  const list = numbers.map((n) => `- [ ] **Phase ${n}: P${n}**`).join('\n');
  fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), `# Roadmap\n\n## Milestone ${milestone}: M\n\n${list}\n\n${phases}`);
}

function writeFolder(dir, relative) {
  const folder = path.join(dir, '.planning', ...relative.split('/'));
  fs.mkdirSync(folder, { recursive: true });
  const number = path.basename(folder).slice(0, 2);
  fs.writeFileSync(path.join(folder, `${number}-01-PLAN.md`), '# plan\n');
}

/** A project with the given folders (relative to `.planning`), ROADMAP phases and config. */
function project(t, { folders = [], phases = [1, 2, 3], config = {} } = {}) {
  const dir = createTempProject('gsd-7976-');
  t.after(() => cleanup(dir));
  writeRoadmap(dir, phases);
  fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '# State\n\n**Current Phase:** 01\n');
  fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(config));
  for (const folder of folders) writeFolder(dir, folder);
  return dir;
}

/** Every file and folder below `.planning`, with the file text. Lock files are left out. */
function snapshot(dir) {
  const out = [];
  const walk = (current) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      if (entry.name.endsWith('.lock') || entry.name === '.lock') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        out.push(`${path.relative(dir, full)}/`);
        walk(full);
      } else {
        out.push(`${path.relative(dir, full)}:${fs.readFileSync(full, 'utf8')}`);
      }
    }
  };
  walk(path.join(dir, '.planning'));
  return out;
}

function assertRefused(result, ...texts) {
  assert.equal(result.success, false, `expected a refusal, got: ${result.output}`);
  assert.match(result.error, REFUSED_RE);
  for (const text of texts) assert.ok(result.error.includes(text), `"${text}" is not in: ${result.error}`);
}

function assertRan(result) {
  assert.equal(result.success, true, result.error);
  return result.output;
}

describe('#7976: the predicate for text that shell text cannot carry', () => {
  test('each unsafe text is found alone, at the start, in the middle and at the end', () => {
    for (const bad of UNSAFE) {
      for (const value of [bad, `${bad}ab`, `a${bad}b`, `ab${bad}`]) {
        assert.equal(isShellUnsafeText(value), true, JSON.stringify(value));
      }
    }
  });

  test('other characters are accepted', () => {
    for (const value of ['', 'a b', '(', 'a;b', 'a&b', '#1', 'ä(b)', '{a}', '[a]', 'gsd/{phase}', '%PATH%', 'a!b']) {
      assert.equal(isShellUnsafeText(value), false, JSON.stringify(value));
    }
  });

  test('a dollar sign is refused before each kind of text', () => {
    for (const value of ['$', '$a', 'a$', '$HOME', '$1', '$$', 'a$b', '$ (', '($', '$}', '$]']) {
      assert.equal(isShellUnsafeText(value), true, JSON.stringify(value));
    }
  });

  test('property: a text is unsafe exactly when it holds one of the unsafe texts', () => {
    const piece = fc.oneof(fc.constantFrom(...UNSAFE, '(', '{', '[', ' ', 'a', 'ä'), fc.string({ maxLength: 3 }));
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 8 }).map((parts) => parts.join('')), (value) => {
        assert.equal(isShellUnsafeText(value), UNSAFE.some((bad) => value.includes(bad)));
      }),
    );
  });
});

const PHASE_COMMANDS = [
  ['find-phase', '1'],
  ['init', 'execute-phase', '1'],
  ['init', 'plan-phase', '1'],
  ['init', 'verify-work', '1'],
  ['init', 'phase-op', '1'],
  ['init', 'code-review', '1'],
];

describe('#7976: a command refuses the folder of the phase that it selects', () => {
  for (const command of PHASE_COMMANDS) {
    for (const name of [BAD, "a'b", 'a$(x)']) {
      test(`${command.join(' ')}: folder 01-${name}`, (t) => {
        const dir = project(t, { folders: [`phases/01-${name}`] });
        assertRefused(runGsdTools(command, dir), `01-${name}`, 'Rename the folder.');
      });
    }

    test(`${command.join(' ')}: an archived folder`, (t) => {
      const dir = project(t, { folders: [`milestones/v1.0-phases/01-${BAD}`], phases: [2] });
      assertRefused(runGsdTools(command, dir), `01-${BAD}`, 'Rename the folder.');
    });

    for (const name of ['a b', 'ä(b)', '{a}', 'a;b']) {
      test(`${command.join(' ')}: folder 01-${name} is accepted`, (t) => {
        const dir = project(t, { folders: [`phases/01-${name}`] });
        assertRan(runGsdTools(command, dir));
      });
    }

    test(`${command.join(' ')}: a refused folder of phase 2 does not stop phase 1`, (t) => {
      const dir = project(t, { folders: ['phases/01-alpha', `phases/02-${BAD}`] });
      assertRan(runGsdTools(command, dir));
    });
  }

  test('the archive folder that contains the phase folder is checked too', (t) => {
    const dir = project(t, { folders: ["milestones/v1.0'x-phases/01-alpha"], phases: [2] });
    assertRefused(runGsdTools(['find-phase', '1'], dir), "v1.0'x-phases");
  });

  test('the path of the project is not checked', (t) => {
    const parent = createTempDir('gsd-7976-parent-');
    t.after(() => cleanup(parent));
    const dir = path.join(parent, "it's `here`");
    fs.mkdirSync(path.join(dir, '.planning', 'phases'), { recursive: true });
    writeRoadmap(dir, [1]);
    writeFolder(dir, 'phases/01-alpha');
    assertRan(runGsdTools(['find-phase', '1'], dir));
  });
});

describe('#7976: a command that lists folder names refuses such a name', () => {
  for (const command of [['phases', 'list'], ['init', 'progress'], ['audit-uat']]) {
    test(command.join(' '), (t) => {
      const dir = project(t, { folders: ['phases/01-alpha', `phases/02-${BAD}`] });
      assertRefused(runGsdTools(command, dir), `02-${BAD}`, 'Rename the folder.');
    });
  }

  // audit-open escapes the names that it prints, and the blocks after it quote each value.
  test('audit-open runs to its end and lists the open item of such a folder', (t) => {
    const dir = project(t, { folders: ['phases/01-alpha', `phases/02-${BAD}`] });
    fs.writeFileSync(path.join(dir, '.planning', 'phases', `02-${BAD}`, '02-VERIFICATION.md'), '---\nstatus: gaps_found\n---\n');
    const audit = JSON.parse(assertRan(runGsdTools(['audit-open', '--json'], dir)));
    assert.deepEqual(audit.items.verification_gaps, [{ phase: '02', file: '02-VERIFICATION.md', status: 'gaps_found' }]);
  });

  test('phases list --include-archived refuses an archived folder', (t) => {
    const dir = project(t, { folders: ['phases/02-beta', `milestones/v1.0-phases/01-${BAD}`], phases: [2] });
    assertRefused(runGsdTools(['phases', 'list', '--include-archived'], dir), `01-${BAD}`);
  });

  test('init manager stops and prints no result', (t) => {
    const dir = project(t, { folders: [`phases/01-${BAD}`], phases: [1] });
    const result = runGsdTools(['init', 'manager'], dir);
    assertRefused(result, `01-${BAD}`, 'Rename the folder.');
    assert.equal(result.exitCode, 1);
    assert.equal(result.output, '');
  });

  test('roadmap validate prints the warnings that it has, and then stops', (t) => {
    const dir = project(t, { folders: [`phases/01-${BAD}`], phases: [1] });
    const result = runGsdTools(['roadmap', 'validate'], dir);
    assertRefused(result, `01-${BAD}`, 'Rename the folder.');
    assert.equal(result.exitCode, 1);
    assert.ok(Array.isArray(JSON.parse(result.output).warnings), result.output);
  });

  test('phase complete refuses the folder of the next phase and changes no file', (t) => {
    const dir = project(t, { folders: ['phases/01-alpha', `phases/02-${BAD}`], phases: [1, 2] });
    const done = path.join(dir, '.planning', 'phases', '01-alpha');
    fs.writeFileSync(path.join(done, '01-01-SUMMARY.md'), '# summary\n');
    fs.writeFileSync(path.join(done, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n');
    const before = snapshot(dir);
    assertRefused(runGsdTools(['phase', 'complete', '1'], dir), `02-${BAD}`);
    assert.deepEqual(snapshot(dir), before);
  });

  test('a folder with such a custom id keeps its record, and the command refuses it', (t) => {
    const dir = project(t, { phases: [], config: { phase_naming: 'custom' } });
    writeRoadmap(dir, [`AB${BAD}`]);
    writeFolder(dir, `phases/AB${BAD}-alpha`);
    fs.writeFileSync(path.join(dir, '.planning', 'phases', `AB${BAD}-alpha`, '.phase-id'), `AB${BAD}`);
    assertRefused(runGsdTools(['find-phase', `AB${BAD}`], dir), `AB${BAD}-alpha`);
  });

  test('validate health gives the same result as with a permitted name', (t) => {
    const report = (name) => {
      const dir = project(t, { folders: [`phases/01-${name}`] });
      const parsed = JSON.parse(assertRan(runGsdTools(['validate', 'health'], dir)));
      // The two projects differ in their path and in the folder name only.
      return JSON.stringify(parsed).split(JSON.stringify(dir).slice(1, -1)).join('<project>')
        .split(JSON.stringify(name).slice(1, -1)).join('<name>');
    };
    // Both names are outside the NN-name format, so both give the same format warning.
    assert.equal(report(BAD), report('a;b'));
  });
});

describe('#7976: a command refuses the name before it writes it', () => {
  const cases = [
    ['phase add --id', { config: { phase_naming: 'custom' } }, ['phase', 'add', 'New thing', '--id', BAD], BAD],
    ['phase add, project_code', { config: { project_code: BAD } }, ['phase', 'add', 'New thing'], 'project_code'],
    ['phase insert, project_code', { config: { project_code: BAD } }, ['phase', 'insert', '1', 'New thing'], 'project_code'],
    ['scaffold phase-dir, project_code', { config: { project_code: BAD } }, ['scaffold', 'phase-dir', '--phase', '2', '--name', 'Beta'], 'project_code'],
    ['phase remove, renumber', { folders: ['phases/01-alpha', 'phases/02-beta', `phases/03-${BAD}`] }, ['phase', 'remove', '2', '--force'], `03-${BAD}`],
  ];
  for (const [label, fixture, command, named] of cases) {
    test(label, (t) => {
      const dir = project(t, fixture);
      const before = snapshot(dir);
      assertRefused(runGsdTools(command, dir), named);
      assert.deepEqual(snapshot(dir), before);
    });
  }

  /** A git project whose `.planning` is ignored, so that `roadmap upgrade --apply` sees a clean tree. */
  function upgradeProject(t, { folder, config }) {
    const dir = createTempDir('gsd-7976-upgrade-');
    t.after(() => cleanup(dir));
    fs.writeFileSync(path.join(dir, '.gitignore'), '.planning/\n');
    const git = (argv) => gitOrThrow(argv, { cwd: dir });
    git(['init']);
    git(['config', 'user.email', 't@t.t']);
    git(['config', 'user.name', 't']);
    git(['config', 'commit.gpgsign', 'false']);
    git(['add', '-A']);
    git(['commit', '-m', 'initial']);
    fs.mkdirSync(path.join(dir, '.planning', 'phases'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'ROADMAP.md'), '## v1.0: First\n\n### Phase 1: Alpha\n\n### Phase 2: Beta\n');
    if (config) fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify(config));
    writeFolder(dir, 'phases/01-alpha');
    writeFolder(dir, `phases/${folder}`);
    return dir;
  }

  for (const [label, convention, fixture, named] of [
    ['an old folder name', [], { folder: `02-${BAD}` }, `02-${BAD}`],
    ['project_code', [], { folder: '02-beta', config: { project_code: BAD } }, 'project_code'],
    ['a tab in project_code', [], { folder: '02-beta', config: { project_code: 'a\tb' } }, 'project_code'],
    ['an old folder name, bracket convention', ['--convention', 'bracket'], { folder: `02-${BAD}`, config: { project_code: 'GSD' } }, `02-${BAD}`],
  ]) {
    test(`roadmap upgrade: ${label}`, (t) => {
      const dir = upgradeProject(t, fixture);
      const before = snapshot(dir);
      assertRefused(runGsdTools(['roadmap', 'upgrade', ...convention, '--apply'], dir), named);
      assert.deepEqual(snapshot(dir), before);
    });
  }
});

describe('#7976: git base-branch', () => {
  for (const value of [BAD, 'a$(x)', '-x']) {
    test(`refuses the setting ${value}`, (t) => {
      const dir = project(t, { config: { git: { base_branch: value } } });
      const result = runGsdTools(['git', 'base-branch'], dir);
      assert.equal(result.success, false, result.output);
      assert.ok(result.error.includes('git.base_branch'), result.error);
      assert.equal(result.output, '');
    });
  }

  test('refuses the branch that the remote names', (t) => {
    const dir = project(t);
    const git = (argv) => gitOrThrow(argv, { cwd: dir });
    git(['init']);
    git(['config', 'user.email', 't@t.t']);
    git(['config', 'user.name', 't']);
    git(['config', 'commit.gpgsign', 'false']);
    git(['commit', '--allow-empty', '-m', 'initial']);
    git(['remote', 'add', 'origin', dir]);
    git(['update-ref', `refs/remotes/origin/${BAD}`, 'HEAD']);
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${BAD}`]);
    assertRefused(runGsdTools(['git', 'base-branch'], dir), 'The base branch of the repository', BAD);
  });

  test('accepts a name with ; and --is-protected does not change', (t) => {
    const accepted = project(t, { config: { git: { base_branch: 'a;b' } } });
    assert.equal(assertRan(runGsdTools(['git', 'base-branch'], accepted)), 'a;b');
    const dir = project(t, { config: { git: { base_branch: BAD } } });
    assert.equal(assertRan(runGsdTools(['git', 'base-branch', '--is-protected', BAD], dir)), 'true');
    assert.equal(assertRan(runGsdTools(['git', 'base-branch', '--is-protected', 'topic'], dir)), 'false');
  });
});

describe('#7976: init refuses a setting that goes into a branch name or a path', () => {
  const folders = ['phases/01-alpha'];
  const cases = [
    ['git.phase_branch_template', ['init', 'execute-phase', '1'], { git: { branching_strategy: 'phase', phase_branch_template: 'gsd/`{phase}' } }],
    ['git.milestone_branch_template', ['init', 'execute-phase', '1'], { git: { branching_strategy: 'milestone', milestone_branch_template: "gsd/'{milestone}" } }],
    ['project_code', ['init', 'execute-phase', '1'], { project_code: BAD }],
    ['git.quick_branch_template', ['init', 'quick', 'do a thing'], { git: { quick_branch_template: 'q/`{slug}' } }],
    ['project_code', ['init', 'quick', 'do a thing'], { project_code: BAD }],
    ['project_code', ['init', 'quick-batch'], { project_code: BAD }],
  ];
  for (const [setting, command, config] of cases) {
    test(`${command.slice(0, 2).join(' ')}: ${setting}`, (t) => {
      const dir = project(t, { folders, config });
      assertRefused(runGsdTools(command, dir), setting);
    });
  }

  // A folder name cannot carry a tab, so the check before a write refuses it too.
  for (const command of [['init', 'execute-phase', '1'], ['init', 'quick', 'do a thing'], ['init', 'quick-batch']]) {
    test(`${command.slice(0, 2).join(' ')}: a tab in project_code`, (t) => {
      const dir = project(t, { folders, config: { project_code: 'a\tb' } });
      const before = snapshot(dir);
      assertRefused(runGsdTools(command, dir), 'project_code', 'control character');
      assert.deepEqual(snapshot(dir), before);
    });
  }

  test('init execute-phase refuses a branch name that takes such a milestone version', (t) => {
    const dir = project(t, { folders, config: { git: { branching_strategy: 'milestone' } } });
    writeRoadmap(dir, [1], 'v1.0`x');
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '---\nmilestone: v1.0`x\n---\n# State\n');
    assertRefused(runGsdTools(['init', 'execute-phase', '1'], dir), 'The branch name', 'v1.0`x');
  });
});

describe('#7976: config-set refuses such a value and does not change the file', () => {
  for (const [key, value] of [
    ['git.base_branch', BAD],
    ['git.base_branch', '-x'],
    ['git.phase_branch_template', 'a$(x)'],
    ['git.milestone_branch_template', 'a"b'],
    ['git.quick_branch_template', 'a\\b'],
    ['project_code', "a'b"],
    ['project_code', 'a\tb'],
  ]) {
    test(`${key} = ${value}`, (t) => {
      const dir = project(t);
      const before = snapshot(dir);
      const result = runGsdTools(['config-set', key, value], dir);
      assert.equal(result.success, false, result.output);
      assert.ok(result.error.includes(key), result.error);
      assert.deepEqual(snapshot(dir), before);
    });
  }

  test('an accepted value is written', (t) => {
    const dir = project(t);
    assertRan(runGsdTools(['config-set', 'git.base_branch', 'release/1.0'], dir));
    const config = JSON.parse(fs.readFileSync(path.join(dir, '.planning', 'config.json'), 'utf8'));
    assert.equal(config.git.base_branch, 'release/1.0');
  });
});
