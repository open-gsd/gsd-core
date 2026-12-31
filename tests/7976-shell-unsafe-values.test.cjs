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
const { isShellUnsafeText, shellUnsafeMessage, branchNameMessage, ERROR_REASON } = require('../gsd-core/bin/lib/io.cjs');
const { isUnsafeFolderName, projectCodeRefusal } = require('../gsd-core/bin/lib/phase-id.cjs');

const BAD = 'a`b';
const UNSAFE = ['`', "'", '"', '\n', '\r', '\\', '\0', '$'];

const folderRefusal = (name) => shellUnsafeMessage('Folder of a phase', name, 'Rename the folder.');
const settingRemedy = (key) => `Change the setting ${key} in .planning/config.json.`;
const settingRefusal = (key, value) => (key === 'project_code'
  ? projectCodeRefusal(value, settingRemedy(key))
  : shellUnsafeMessage(`The setting ${key}`, value, settingRemedy(key)));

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

/** Run a command that fails, with the typed form of its error on stderr. */
function refused(command, dir) {
  const result = runGsdTools(['--json-errors', ...command], dir);
  assert.equal(result.success, false, `expected a refusal, got: ${result.output}`);
  const line = result.error.split('\n').find((text) => text.startsWith('{"ok":false'));
  assert.ok(line, result.error);
  return { ...result, payload: JSON.parse(line) };
}

/** The command refuses with exactly this message of the product. */
function assertRefused(command, dir, message) {
  const result = refused(command, dir);
  assert.equal(result.payload.message, message);
  return result;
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

describe('#7976: one character set and one project_code refusal', () => {
  test('a folder name is unsafe for a command when shell text cannot carry it or it holds a control character', () => {
    for (let code = 0; code < 160; code++) {
      const c = String.fromCharCode(code);
      const control = code < 32 || code === 127;
      assert.equal(isUnsafeFolderName(`a${c}b`), isShellUnsafeText(`a${c}b`) || control, JSON.stringify(c));
      assert.equal(projectCodeRefusal(`a${c}b`, 'x') === null, !isUnsafeFolderName(`a${c}b`), JSON.stringify(c));
    }
  });
});

describe('#7976: a command refuses the folder of the phase that it selects', () => {
  for (const command of PHASE_COMMANDS) {
    for (const name of [BAD, "a'b", 'a$(x)']) {
      test(`${command.join(' ')}: folder 01-${name}`, (t) => {
        const dir = project(t, { folders: [`phases/01-${name}`] });
        assert.equal(assertRefused(command, dir, folderRefusal(`01-${name}`)).payload.reason, ERROR_REASON.USAGE);
      });
    }

    test(`${command.join(' ')}: an archived folder`, (t) => {
      const dir = project(t, { folders: [`milestones/v1.0-phases/01-${BAD}`], phases: [2] });
      assertRefused(command, dir, folderRefusal(`01-${BAD}`));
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
    assertRefused(['find-phase', '1'], dir, folderRefusal("v1.0'x-phases"));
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
      assertRefused(command, dir, folderRefusal(`02-${BAD}`));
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
    assertRefused(['phases', 'list', '--include-archived'], dir, folderRefusal(`01-${BAD}`));
  });

  test('init manager stops and prints no result', (t) => {
    const dir = project(t, { folders: [`phases/01-${BAD}`], phases: [1] });
    const result = assertRefused(['init', 'manager'], dir, folderRefusal(`01-${BAD}`));
    assert.equal(result.exitCode, 1);
    assert.equal(result.output, '');
  });

  test('roadmap validate reports the folder and goes on with the other phases', (t) => {
    const dir = project(t, { folders: [`phases/01-${BAD}`, 'phases/02-beta'], phases: [1, 2] });
    fs.appendFileSync(path.join(dir, '.planning', 'ROADMAP.md'), '\nPlans:\n- [ ] 02-02-PLAN.md\n');
    const result = runGsdTools(['roadmap', 'validate'], dir);
    assert.equal(result.exitCode, 1);
    const { warnings } = JSON.parse(result.output);
    // V008: the refused folder of phase 1. V006: the row of phase 2, which comes after it.
    assert.deepEqual(warnings.map((w) => w.code).filter((code) => code === 'V006' || code === 'V008'), ['V008', 'V006']);
    assert.ok(warnings.find((w) => w.code === 'V008').message.endsWith(folderRefusal(`01-${BAD}`)));
  });

  // A caller that catches the refusal reports its text, not the exit status.
  for (const command of [['check', 'verify-failure-directions', '1'], ['check', 'tdd.review-checkpoint', '1']]) {
    test(`${command.join(' ')} reports the refusal`, (t) => {
      const dir = project(t, { folders: [`phases/01-${BAD}`], phases: [1] });
      const result = runGsdTools(command, dir);
      assert.equal(result.success, false, result.output);
      const verdict = JSON.parse(result.output);
      const reason = verdict.readError ?? verdict.unreadable[0].reason;
      assert.ok(reason.endsWith(folderRefusal(`01-${BAD}`)), reason);
    });
  }

  test('review id-seed reports the refusal', (t) => {
    const dir = project(t, { folders: [`phases/01-${BAD}`], phases: [1] });
    const result = JSON.parse(runGsdTools(['review', 'id-seed', '--phase', '1'], dir).output);
    assert.equal(result.ok, false);
    assert.equal(result.error, `cannot resolve phase 1: ${folderRefusal(`01-${BAD}`)}`);
  });

  test('phase complete refuses the folder of the next phase and changes no file', (t) => {
    const dir = project(t, { folders: ['phases/01-alpha', `phases/02-${BAD}`], phases: [1, 2] });
    const done = path.join(dir, '.planning', 'phases', '01-alpha');
    fs.writeFileSync(path.join(done, '01-01-SUMMARY.md'), '# summary\n');
    fs.writeFileSync(path.join(done, '01-VERIFICATION.md'), '---\nstatus: passed\n---\n');
    const before = snapshot(dir);
    assertRefused(['phase', 'complete', '1'], dir, folderRefusal(`02-${BAD}`));
    assert.deepEqual(snapshot(dir), before);
  });

  test('a folder with such a custom id keeps its record, and the command refuses it', (t) => {
    const dir = project(t, { phases: [], config: { phase_naming: 'custom' } });
    writeRoadmap(dir, [`AB${BAD}`]);
    writeFolder(dir, `phases/AB${BAD}-alpha`);
    fs.writeFileSync(path.join(dir, '.planning', 'phases', `AB${BAD}-alpha`, '.phase-id'), `AB${BAD}`);
    assertRefused(['find-phase', `AB${BAD}`], dir, folderRefusal(`AB${BAD}-alpha`));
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
  const projectCode = settingRefusal('project_code', BAD);
  const cases = [
    ['phase add --id', { config: { phase_naming: 'custom' } }, ['phase', 'add', 'New thing', '--id', BAD],
      shellUnsafeMessage('Custom phase id', BAD, 'Choose an id without these characters.')],
    ['phase add, project_code', { config: { project_code: BAD } }, ['phase', 'add', 'New thing'], projectCode],
    ['phase add, a tab in project_code', { config: { project_code: 'a\tb' } }, ['phase', 'add', 'New thing'], settingRefusal('project_code', 'a\tb')],
    ['phase insert, project_code', { config: { project_code: BAD } }, ['phase', 'insert', '1', 'New thing'], projectCode],
    ['scaffold phase-dir, project_code', { config: { project_code: BAD } }, ['scaffold', 'phase-dir', '--phase', '2', '--name', 'Beta'], projectCode],
    ['phase remove, renumber', { folders: ['phases/01-alpha', 'phases/02-beta', `phases/03-${BAD}`] }, ['phase', 'remove', '2', '--force'], folderRefusal(`03-${BAD}`)],
    // A phase of the ROADMAP without a folder: init names the folder that the workflow would make.
    ['init plan-phase without a folder, project_code', { config: { project_code: BAD } }, ['init', 'plan-phase', '3'], projectCode],
  ];
  for (const [label, fixture, command, message] of cases) {
    test(label, (t) => {
      const dir = project(t, fixture);
      const before = snapshot(dir);
      assertRefused(command, dir, message);
      assert.deepEqual(snapshot(dir), before);
    });
  }

  test('init plan-phase without a folder refuses such a phase id of the ROADMAP', (t) => {
    const dir = project(t, { phases: [], config: { phase_naming: 'custom' } });
    writeRoadmap(dir, [`AB${BAD}`]);
    assertRefused(['init', 'plan-phase', `AB${BAD}`], dir, shellUnsafeMessage('Phase id', `AB${BAD}`, 'Change the phase id in ROADMAP.md.'));
  });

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

  for (const [label, convention, fixture, message] of [
    ['an old folder name', [], { folder: `02-${BAD}` }, folderRefusal(`02-${BAD}`)],
    ['project_code', [], { folder: '02-beta', config: { project_code: BAD } }, settingRefusal('project_code', BAD)],
    ['a tab in project_code', [], { folder: '02-beta', config: { project_code: 'a\tb' } }, settingRefusal('project_code', 'a\tb')],
  ]) {
    test(`roadmap upgrade: ${label}`, (t) => {
      const dir = upgradeProject(t, fixture);
      const before = snapshot(dir);
      assertRefused(['roadmap', 'upgrade', ...convention, '--apply'], dir, message);
      assert.deepEqual(snapshot(dir), before);
    });
  }

  // The bracket upgrade makes the new name from the title, so the name of the old folder does not go on.
  test('roadmap upgrade, bracket convention: a folder that gets a permitted name is renamed', (t) => {
    const dir = upgradeProject(t, { folder: `02-a${BAD}`, config: { project_code: 'GSD' } });
    assertRan(runGsdTools(['roadmap', 'upgrade', '--convention', 'bracket', '--apply'], dir));
    const folders = fs.readdirSync(path.join(dir, '.planning', 'phases'));
    assert.equal(folders.length, 2);
    assert.deepEqual(folders.filter(isShellUnsafeText), []);
  });
});

describe('#7976: git base-branch', () => {
  for (const value of [BAD, 'a$(x)', '-x']) {
    test(`refuses the setting ${value}`, (t) => {
      const dir = project(t, { config: { git: { base_branch: value } } });
      const result = runGsdTools(['git', 'base-branch'], dir);
      assert.equal(result.success, false, result.output);
      const { payload } = refused(['git', 'base-branch'], dir);
      assert.equal(payload.reason, ERROR_REASON.USAGE);
      if (isShellUnsafeText(value)) assert.equal(payload.message, settingRefusal('git.base_branch', value));
      // The payload has only `reason` and `message`, so the message carries the name of the setting.
      assert.ok(payload.message.startsWith('The setting git.base_branch '), payload.message);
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
    assertRefused(['git', 'base-branch'], dir,
      shellUnsafeMessage('The base branch of the repository', BAD, 'Rename the branch, or set git.base_branch to a different branch.'));
  });

  test('accepts a name with ; and --is-protected does not change', (t) => {
    const accepted = project(t, { config: { git: { base_branch: 'a;b' } } });
    assert.equal(assertRan(runGsdTools(['git', 'base-branch'], accepted)), 'a;b');
    const dir = project(t, { config: { git: { base_branch: BAD } } });
    assert.equal(assertRan(runGsdTools(['git', 'base-branch', '--is-protected', BAD], dir)), 'true');
    assert.equal(assertRan(runGsdTools(['git', 'base-branch', '--is-protected', 'topic'], dir)), 'false');
  });
});

// git check-ref-format: these characters are in no branch name.
describe('#7976: a base branch with a character that git does not permit', () => {
  for (const char of [':', ' ', '\t', '\x01', '\x7f', '~', '^', '?', '*', '[']) {
    const value = `a${char}b`;
    test(`${JSON.stringify(char)} is refused at read`, (t) => {
      const dir = project(t, { config: { git: { base_branch: value } } });
      assertRefused(['git', 'base-branch'], dir,
        branchNameMessage('The setting git.base_branch', value, settingRemedy('git.base_branch')));
    });

    test(`${JSON.stringify(char)} is refused at write and the file does not change`, (t) => {
      const dir = project(t);
      const before = snapshot(dir);
      assertRefused(['config-set', 'git.base_branch', value], dir,
        branchNameMessage('The setting git.base_branch', value, 'Use the name of a branch.'));
      assert.deepEqual(snapshot(dir), before);
    });
  }

  for (const value of ['release/1.0', 'main', 'feature/a@b', 'fonctionnalit\u00e9/x', '  develop  ']) {
    test(`${JSON.stringify(value)} is written and read`, (t) => {
      const dir = project(t);
      assertRan(runGsdTools(['config-set', 'git.base_branch', value], dir));
      assert.equal(assertRan(runGsdTools(['git', 'base-branch'], dir)), value.trim());
    });
  }
});

describe('#7976: init refuses a setting that goes into a branch name or a path', () => {
  const folders = ['phases/01-alpha'];
  const cases = [
    ['git.phase_branch_template', 'gsd/`{phase}', ['init', 'execute-phase', '1'], { branching_strategy: 'phase' }],
    ['git.milestone_branch_template', "gsd/'{milestone}", ['init', 'execute-phase', '1'], { branching_strategy: 'milestone' }],
    ['project_code', BAD, ['init', 'execute-phase', '1']],
    ['git.quick_branch_template', 'q/`{slug}', ['init', 'quick', 'do a thing']],
    ['project_code', BAD, ['init', 'quick', 'do a thing']],
    ['project_code', BAD, ['init', 'quick-batch']],
  ];
  for (const [setting, value, command, git] of cases) {
    test(`${command.slice(0, 2).join(' ')}: ${setting}`, (t) => {
      const key = setting.replace('git.', '');
      const config = setting === 'project_code' ? { project_code: value } : { git: { ...git, [key]: value } };
      const dir = project(t, { folders, config });
      assertRefused(command, dir, settingRefusal(setting, value));
    });
  }

  // A folder name cannot carry a tab, so the check before a write refuses it too.
  for (const command of [['init', 'execute-phase', '1'], ['init', 'quick', 'do a thing'], ['init', 'quick-batch']]) {
    test(`${command.slice(0, 2).join(' ')}: a tab in project_code`, (t) => {
      const dir = project(t, { folders, config: { project_code: 'a\tb' } });
      const before = snapshot(dir);
      assertRefused(command, dir, settingRefusal('project_code', 'a\tb'));
      assert.deepEqual(snapshot(dir), before);
    });
  }

  test('init execute-phase refuses a branch name that takes such a milestone version', (t) => {
    const dir = project(t, { folders, config: { git: { branching_strategy: 'milestone' } } });
    writeRoadmap(dir, [1], 'v1.0`x');
    fs.writeFileSync(path.join(dir, '.planning', 'STATE.md'), '---\nmilestone: v1.0`x\n---\n# State\n');
    const { payload } = refused(['init', 'execute-phase', '1'], dir);
    assert.equal(payload.reason, ERROR_REASON.USAGE);
    assert.ok(payload.message.startsWith('The branch name from the setting git.milestone_branch_template '), payload.message);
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
      const { payload } = refused(['config-set', key, value], dir);
      assert.equal(payload.reason, ERROR_REASON.USAGE);
      const remedy = 'Use a value without these characters.';
      if (key === 'project_code') assert.equal(payload.message, projectCodeRefusal(value, remedy));
      else if (isShellUnsafeText(value)) assert.equal(payload.message, shellUnsafeMessage(`The setting ${key}`, value, remedy));
      // The payload has only `reason` and `message`, so the message carries the name of the setting.
      if (key !== 'project_code') assert.ok(payload.message.startsWith(`The setting ${key} `), payload.message);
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
