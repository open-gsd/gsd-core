'use strict';

/**
 * #6053 — declared inputs in the CLI registry (`needs`), the refusal of a
 * leftover `{GSD_WS}` placeholder, and `workstreamScoped`. Rows are those of the
 * stage 1 test matrix. Every CLI row runs the real gsd-tools in its own project.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runNode, runGit, requireExited } = require('./helpers/process-seam.cjs');
const { entryFor } = require('./helpers/launcher-entry.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { start } = require('./helpers/execute-run.cjs');
const { buildManifest: manifest } = require('../scripts/gen-cli-surface-manifest.cjs');

const surface = () => require('../gsd-core/bin/lib/cli-surface.cjs');

const STATE = '---\ncurrent_phase: 1\nmilestone: v1.0\n---\n# State\n\n**Current Phase:** 1\n**Status:** ready\n';
const roadmap = (name) => `# Roadmap\n\n## Milestone v1.0\n\n### Phase 1: ${name}\n`;

function writePlanning(dir, name) {
  fs.mkdirSync(path.join(dir, 'phases', `01-${name}`), { recursive: true });
  // history-digest reads summaries, so each root needs one of its own.
  fs.writeFileSync(path.join(dir, 'phases', `01-${name}`, '01-01-SUMMARY.md'), `---\nphase: "01"\nprovides:\n  - ${name}\n---\n`);
  fs.writeFileSync(path.join(dir, 'STATE.md'), STATE.replace('ready', `ready ${name}`));
  fs.writeFileSync(path.join(dir, 'ROADMAP.md'), roadmap(name));
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify({ model_profile: name === 'alpha' ? 'balanced' : 'budget' })}\n`);
}

/** A git project with a home of its own; `workstream: true` adds `.planning/workstreams/foo`. */
function makeProject(t, { workstream = false } = {}) {
  const base = createTempDir('gsd-declared-inputs-');
  t.after(() => cleanup(base));
  const dir = path.join(base, 'proj');
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  writePlanning(path.join(dir, '.planning'), 'alpha');
  if (workstream) writePlanning(path.join(dir, '.planning', 'workstreams', 'foo'), 'delta');
  const env = isolatedEnv({ home, claudeConfigDir: path.join(home, '.claude'), override: { GSD_HOME: home } });
  const git = (...args) => {
    const r = requireExited(runGit(['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: dir, env }), args.join(' '));
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout;
  };
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'init');
  return { dir, home, env, git };
}

function cli(project, args) {
  const r = requireExited(runNode([entryFor(args), ...args], { cwd: project.dir, env: project.env }), args.join(' '));
  return { exitCode: r.exitCode, stdout: r.stdout.trim(), stderr: r.stderr.trim() };
}

/** Every file of the project outside `.git`, with its bytes. */
function snapshot(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
    .filter((e) => e.name !== '.git')
    .flatMap((e) => {
      const at = path.posix.join(rel, e.name);
      return e.isDirectory() ? snapshot(dir, at) : [`${at}\n${fs.readFileSync(path.join(dir, at), 'utf8')}`];
    })
    .sort();
}

const PLACEHOLDER = '{GSD_WS}';

describe('#6053 a leftover {GSD_WS} placeholder is refused (rows 18-20)', () => {
  const calls = [
    ['commit', 'docs: x', PLACEHOLDER],
    ['commit', PLACEHOLDER, 'docs: x'],
    ['commit', 'docs: x', '--files', '.planning/STATE.md', PLACEHOLDER],
    ['phase', 'add', 'New thing', PLACEHOLDER],
    ['phase', 'add', PLACEHOLDER, 'New thing'],
    ['find-phase', '1', PLACEHOLDER],
    ['find-phase', PLACEHOLDER, '1'],
    ['state', 'update', 'Status', 'done', PLACEHOLDER],
    ['state', 'update', PLACEHOLDER, 'Status', 'done'],
    // An optional value is no free text: the placeholder there is a leftover too.
    ['init', 'execute-phase', '2', '--wave', PLACEHOLDER],
    // `state patch`: a field name, or a word the pairs would drop.
    ['state', 'patch', PLACEHOLDER, 'done'],
    ['state', 'patch', '--Status', 'done', PLACEHOLDER],
    ['state', 'patch', '--Status', '--done', PLACEHOLDER],
    // The JSON form takes no second argument, so nothing after it is a value.
    ['state', 'patch', '{"Status":"done"}', PLACEHOLDER],
  ];

  for (const args of calls) {
    test(`row 18: ${args.join(' ')} exits 1, names the placeholder and changes nothing`, (t) => {
      const project = makeProject(t);
      const before = snapshot(project.dir);
      const head = project.git('rev-parse', 'HEAD');
      const r = cli(project, args);
      assert.equal(r.exitCode, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /\{GSD_WS\}.*not filled in/);
      assert.deepEqual(snapshot(project.dir), before);
      assert.equal(project.git('rev-parse', 'HEAD'), head);
    });
  }

  // These answer before the flag seam, or with the exit code of their own refusals.
  const EXIT_2 = /^(worktree\.|run-with-timeout$)/;
  // These name the placeholder in a refusal of their own: a missing subcommand, and a verb that takes nothing.
  const OWN_WORDS = new Set(['capability.trust', 'planning.inspect']);

  test('row 18: every verb of the manifest refuses the placeholder', (t) => {
    const project = makeProject(t);
    const before = snapshot(project.dir);
    const wrong = [];
    for (const { verb } of manifest().verbs) {
      const r = cli(project, [...verb.split('.'), PLACEHOLDER]);
      const refused = EXIT_2.test(verb)
        ? r.exitCode === 2
        : (r.exitCode === 1 && (OWN_WORDS.has(verb) ? /\{GSD_WS\}/ : /\{GSD_WS\}.*not filled in/).test(r.stderr))
          || /"disabled": true/.test(r.stdout);
      if (!refused) wrong.push(`${verb}: exit ${r.exitCode}: ${(r.stderr || r.stdout).slice(0, 160)}`);
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual(snapshot(project.dir), before);
  });

  test('row 19: a `state patch` value is text', (t) => {
    const project = makeProject(t);
    const r = cli(project, ['state', 'patch', '--Status', PLACEHOLDER]);
    assert.equal(r.exitCode, 0, r.stderr);
  });

  test('row 19: the text inside a longer argument is text', (t) => {
    const project = makeProject(t);
    const r = cli(project, ['generate-slug', `keep ${PLACEHOLDER} here`]);
    assert.equal(r.exitCode, 0, r.stderr);
  });

  test('row 19: the value of a flag is text', (t) => {
    const project = makeProject(t);
    const r = cli(project, ['state', 'add-blocker', '--text', PLACEHOLDER]);
    assert.equal(r.exitCode, 0, r.stderr);
  });

  test('row 20: with --json-errors the refusal is the documented JSON error', (t) => {
    const project = makeProject(t);
    const r = cli(project, ['--json-errors', 'find-phase', '1', PLACEHOLDER]);
    assert.equal(r.exitCode, 1);
    const report = JSON.parse(r.stderr);
    assert.equal(report.ok, false);
    assert.equal(report.reason, 'usage');
    assert.match(report.message, /\{GSD_WS\}/);
  });
});

// What a refusal for a missing input says, in the words of the handlers.
const INPUT_REFUSAL_RE = /requir|missing|usage:|exactly one|expected \d+ positional|: undefined|pass --confirm/i;

describe('#6053 needs (rows 21-23)', () => {
  // Values a handler accepts, where the word `1` would draw a refusal of its own.
  const VALUES = {
    'check.evaluation-scope:phase-dir': ['.planning/phases/01-alpha'],
    'check.prohibition-enforcement:<1>': ['request.json'],
    'drift-guard.severity:status': ['VERIFIED'],
    'eval.score:infra': ['ok,ok,ok,ok,ok'],
    'lane-evidence-persist:<3>': ['review.md', 'abc123', 'auto'],
    'package-legitimacy.check:ecosystem': ['npm'],
    'quick-batch.merge-routing:kind': ['merged'],
    'quick-batch.verification-routing:status': ['passed'],
    'record-dispatch-isolation:isolation': ['none'],
    'worktree.create:manifest': ['worktrees.json'],
    'worktree.create:branch': ['worktree-agent-1'],
    'worktree.record-agent:manifest': ['worktrees.json'],
  };

  /** The files those values name. */
  function writeInputs(project) {
    // `commit-to-subrepo` reads its files only in a project that has sub-repositories.
    fs.writeFileSync(path.join(project.dir, '.planning', 'config.json'), '{"sub_repos":["sub"]}\n');
    fs.writeFileSync(path.join(project.dir, 'request.json'), '{"prohibition":{},"check":{}}\n');
    fs.writeFileSync(path.join(project.dir, 'worktrees.json'),
      `${JSON.stringify({ orchestrator_root: project.dir, worktrees: [] })}\n`);
  }

  /** A call of the verb that passes each member of `picks`. */
  function callWith(entry, picks) {
    const flags = [];
    let words = [];
    for (const member of picks) {
      // A run that no record holds is refused before the other inputs, so each call gets a run of its own:
      // `run end` removes its record.
      const values = member === 'run' && picks.project ? [start(picks.project, '01').run] : VALUES[`${entry.verb}:${member}`];
      const positional = /^<([1-9])>$/.exec(member);
      if (positional) {
        const given = values ?? Array(Number(positional[1])).fill('1');
        if (given.length > words.length) words = given;
      } else {
        flags.push(`--${member}`, ...(entry.flags[member] === 'boolean' ? [] : values ?? ['1']));
      }
    }
    return [...entry.verb.split('.'), ...words, ...flags];
  }

  // `state advance-plan` answers an unreadable STATE.md, not a missing input.
  const refusesInput = (r) => (r.exitCode !== 0 || /"(error|readError)":/.test(r.stdout))
    && INPUT_REFUSAL_RE.test(r.stderr + r.stdout);

  test('row 21: a bare call of each verb is refused for input exactly when needs is not empty', (t) => {
    const project = makeProject(t);
    const wrong = [];
    for (const entry of manifest().verbs) {
      const r = cli(project, entry.verb.split('.'));
      if (refusesInput(r) !== (entry.needs.length > 0)) {
        wrong.push(`${entry.verb}: needs ${JSON.stringify(entry.needs)}, exit ${r.exitCode}: ${(r.stderr || r.stdout).slice(0, 160)}`);
      }
    }
    assert.deepEqual(wrong, []);
  });

  test('row 21: each group is demanded on its own, and each alternative meets its group', (t) => {
    const project = makeProject(t);
    writeInputs(project);
    const wrong = [];
    const run = (entry, picks) => {
      const args = callWith(entry, Object.assign([...picks], { project: project.dir }));
      const r = cli(project, args);
      return { r, said: `${args.join(' ')}: exit ${r.exitCode}: ${(r.stderr || r.stdout).slice(0, 160)}` };
    };
    // A left-out positional moves a flag into its slot, which the parser may refuse as a stray word.
    const demanded = (r) => refusesInput(r) || /unexpected positional argument/.test(r.stderr);
    // A verdict in JSON with a non-zero exit is an answer, not a refusal.
    const stillRefused = (r) => refusesInput(r) && (r.stderr !== '' || /"(error|readError)":/.test(r.stdout));
    for (const entry of manifest().verbs.filter((v) => v.needs.length > 0)) {
      const firsts = entry.needs.map((group) => group[0]);
      entry.needs.forEach((group, at) => {
        const without = run(entry, firsts.filter((_, i) => i !== at));
        if (!demanded(without.r)) wrong.push(`${entry.verb}: group ${at} not demanded: ${without.said}`);
        for (const member of group) {
          const met = run(entry, firsts.map((first, i) => (i === at ? member : first)));
          if (stillRefused(met.r)) wrong.push(`${entry.verb}: ${member} does not meet group ${at}: ${met.said}`);
        }
      });
    }
    assert.deepEqual(wrong, []);
  });

  test('row 22: each member is a declared flag, or a count within the positionals', () => {
    const { GLOBAL_FLAGS } = surface();
    const global = new Set([...GLOBAL_FLAGS.valueFlags, ...GLOBAL_FLAGS.booleanFlags]);
    let members = 0;
    for (const entry of manifest().verbs) {
      for (const group of entry.needs) {
        assert.ok(group.length > 0, `${entry.verb}: empty group`);
        for (const member of group) {
          members += 1;
          const count = /^<([1-9])>$/.exec(member);
          if (!count) {
            assert.ok(Object.hasOwn(entry.flags, member) || global.has(member), `${entry.verb}: --${member} is not a flag of it`);
          } else if (!entry.freePositionals && entry.positionals !== 'rest') {
            const slots = entry.positionals - entry.verb.split('.').length;
            assert.ok(Number(count[1]) <= slots, `${entry.verb}: ${member} exceeds its ${slots} positional slot(s)`);
          }
        }
      }
    }
    assert.ok(members >= 150, `expected the declarations to be read, saw ${members} members`);
  });

  // Rows with `--` in their text: the declarations must not have changed how these two are read.
  const pinned = [
    [['state', 'patch', '{"Status":"done -- now"}'], 0, { updated: ['Status', 'gsd_state_version', 'state_head'], failed: [] }],
    [['state', 'patch', '--Status', 'go -- --x'], 0, { updated: ['Status', 'gsd_state_version', 'state_head'], failed: [] }],
    [['state', 'patch', '{"Nope":"x"}'], 0,
      { updated: [], failed: ['Nope'], reasons: { Nope: 'Field "Nope" not found in STATE.md' } }],
    [['agent', 'classify-failure', 'rate limit -- --retry'], 0, { class: 'quota-exceeded', sentinel: 'rate limit' }],
    [['agent', 'classify-failure', '--', 'x -- y'], 0, { class: 'unknown-failure' }],
  ];

  for (const [args, exitCode, answer] of pinned) {
    test(`row 23: ${args.join(' ')} keeps its exit code and answer`, (t) => {
      const project = makeProject(t);
      const r = cli(project, args);
      assert.equal(r.exitCode, exitCode, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), answer);
    });
  }
});

describe('#6053 workstreamScoped (row 24)', () => {
  // Each only reads the config of the workstream, which equal output does not show.
  test('row 24: verbs that read only the config of the workstream are declared dependent', () => {
    for (const verb of ['check.decision-coverage-plan', 'check.decision-coverage-verify', 'check.decision-format',
      'verification.status', 'validate.context', 'capability.list', 'review-lane.sections']) {
      assert.equal(surface().specFor(verb).workstreamScoped, true, verb);
    }
  });

  test('every verb is in exactly one of the dependent and the independent list', () => {
    const { CLI_SURFACE, WORKSTREAM_DEPENDENT, WORKSTREAM_INDEPENDENT } = surface();
    const listed = [...WORKSTREAM_DEPENDENT, ...WORKSTREAM_INDEPENDENT];
    assert.deepEqual([...listed].sort(), Object.keys(CLI_SURFACE).sort());
    for (const verb of WORKSTREAM_DEPENDENT) assert.equal(CLI_SURFACE[verb].workstreamScoped, true, verb);
    for (const verb of WORKSTREAM_INDEPENDENT) assert.ok(!CLI_SURFACE[verb].workstreamScoped, verb);
  });

  const sample = [
    ['config-get', 'model_profile'],
    ['config-set', 'model_profile', 'quality'],
    ['config-path'],
    ['find-phase', '1'],
    ['phase', 'add', 'New thing'],
    ['state', 'update', 'Status', 'done'],
    ['state', 'add-blocker', '--text', 'blocked'],
    ['state', 'json'],
    ['roadmap', 'analyze'],
    ['history-digest'],
  ];

  for (const args of sample) {
    test(`row 24: ${args.join(' ')} is declared dependent and differs under --ws`, (t) => {
      const verb = args.length > 1 && surface().isCovered(`${args[0]}.${args[1]}`) ? `${args[0]}.${args[1]}` : args[0];
      assert.equal(surface().specFor(verb).workstreamScoped, true, verb);
      const run = (ws) => {
        const project = makeProject(t, { workstream: true });
        const before = new Set(snapshot(project.dir));
        const r = cli(project, ws ? [...args, '--ws', 'foo'] : args);
        const changed = snapshot(project.dir).filter((f) => !before.has(f)).map((f) => f.split('\n')[0]);
        return JSON.stringify([r.stdout.split(fs.realpathSync(project.dir)).join('<p>'), changed]);
      };
      assert.notEqual(run(true), run(false));
    });
  }
});
