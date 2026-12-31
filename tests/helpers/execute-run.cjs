'use strict';

// #7879: shared by the tests of the execute-phase run verbs. Every call goes through the built CLI, one process each.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, createTempGitProject, cleanup } = require('../helpers.cjs');
const { entryFor } = require('./launcher-entry.cjs');
const { runNode } = require('./process-seam.cjs');
const { gitOrThrow } = require('./git-fixture.cjs');

const environment = (env) => ({ ...process.env, GSD_WORKSTREAM: '', GSD_PROJECT: '', GIT_TERMINAL_PROMPT: '0', ...env });

/**
 * One CLI call with `--json-errors`, through the launcher of the verb (`gsd-exec.cjs` for a verb of `gsd_exec`):
 * parsed stdout of a success, parsed error of a failure.
 */
function cli(cwd, args, { input, env = {} } = {}) {
  const result = runNode([entryFor(args), '--json-errors', ...args],{ cwd, env: environment(env), input });
  const failed = result.exitCode !== 0;
  const text = (failed ? result.stderr.trim().split('\n').pop() : result.stdout).trim();
  let json = null;
  try {
    json = JSON.parse(failed && result.stdout.trim().startsWith('{') ? result.stdout : text);
  } catch { /* a value as text */ }
  return { exitCode: result.exitCode, text, json, stdout: result.stdout, stderr: result.stderr };
}

function ok(cwd, args, options) {
  const result = cli(cwd, args, options);
  assert.equal(result.exitCode, 0, `${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result.json ?? result.text;
}

/** The folder of a phase has its padded number, as the phase commands write it. */
const planDirName = (phase) => `${phase.replace(/^\d+/, (digits) => digits.padStart(2, '0'))}-x`;

/** A committed git project with one phase holding the given plan files, removed when the test ends. */
function project(t, { phase = '01', plans = ['01-01'], config = {}, git = true, planBody = '---\nwave: 1\n---\n# Plan\n' } = {}) {
  const dir = git ? createTempGitProject('gsd-7879-') : createTempDir('gsd-7879-');
  t.after(() => cleanup(dir));
  const planning = path.join(dir, '.planning');
  const phaseDir = path.join(planning, 'phases', planDirName(phase));
  fs.mkdirSync(phaseDir, { recursive: true });
  fs.writeFileSync(path.join(planning, 'ROADMAP.md'), `# Roadmap\n\n### Phase ${Number.isNaN(Number(phase)) ? phase : Number(phase)}: x\n**Goal:** g\n`);
  fs.writeFileSync(path.join(planning, 'STATE.md'), '# State\n');
  fs.writeFileSync(path.join(planning, 'config.json'), JSON.stringify(config));
  for (const plan of plans) fs.writeFileSync(path.join(phaseDir, `${plan}-PLAN.md`), planBody);
  if (git) commit(dir, 'chore: seed');
  return { dir, planning, phaseDir, phase };
}

function git(dir, args, env = {}) {
  const stdout = gitOrThrow(args, {
    cwd: dir,
    env: environment({
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test', ...env,
    }),
  });
  return { stdout };
}

/** An empty commit is allowed: the subject is what the probes read. `date` sets the committer and author time. */
function commit(dir, subject, date) {
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', subject], date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {});
}

/** `run start execute-phase` with the typed text on stdin. */
function start(cwd, text, workflow = 'execute-phase') {
  return ok(cwd, ['run', 'start', workflow, '--stdin'], { input: `${text}\n` });
}

const recordFile = (planning, run) => path.join(planning, 'runs', `${run}.json`);
const record = (planning, run) => JSON.parse(fs.readFileSync(recordFile(planning, run), 'utf-8'));

/** Moves the stored dispatch time of one plan, so a test never waits for the clock. */
function setDispatchTime(planning, run, plan, iso) {
  const value = record(planning, run);
  value.state.dispatches[plan].at = iso;
  fs.writeFileSync(recordFile(planning, run), `${JSON.stringify(value, null, 2)}\n`);
}

/** A SUMMARY of a plan with the given status and a set file time. */
function summary(phaseDir, name, { status, at } = {}) {
  const file = path.join(phaseDir, `${name}-SUMMARY.md`);
  fs.writeFileSync(file, status ? `---\nstatus: ${status}\n---\n# Summary\n` : '# Summary\n');
  if (at !== undefined) fs.utimesSync(file, new Date(at), new Date(at));
  return file;
}

const runs = new Map();

/**
 * The value of `{run}` for a shipped block that runs in `dir`: a real execute-phase run of `phase`, in the workstream
 * `ws` when one is named, started once per folder. It writes the roadmap, the state and one plan only where the
 * planning folder has none.
 */
function runIn(dir, phase = '01', ws) {
  const planning = path.join(dir, '.planning', ...(ws ? ['workstreams', ws] : []));
  const key = `${planning}\0${phase}`;
  const known = runs.get(key);
  if (known && fs.existsSync(recordFile(planning, known))) return known;
  const number = Number(phase);
  const phases = path.join(planning, 'phases');
  fs.mkdirSync(phases, { recursive: true });
  if (!fs.readdirSync(phases).some((name) => Number(name.split('-')[0]) === number)) {
    const phaseDir = path.join(phases, planDirName(phase));
    fs.mkdirSync(phaseDir);
    fs.writeFileSync(path.join(phaseDir, `${phase.padStart(2, '0')}-01-PLAN.md`), '---\nwave: 1\n---\n# Plan\n');
  }
  for (const [file, content] of [
    [path.join(planning, 'ROADMAP.md'), `# Roadmap\n\n### Phase ${number}: x\n**Goal:** g\n`],
    [path.join(planning, 'STATE.md'), '# State\n'],
  ]) if (!fs.existsSync(file)) fs.writeFileSync(file, content);
  const { run } = start(dir, ws ? `${phase} --ws ${ws}` : phase);
  runs.set(key, run);
  return run;
}

const waves = new Map();

/**
 * Wave 1 of a run in `dir`, for the gate blocks that keep their shell (#7881) and take from the record what the
 * handoff files held. One run per directory. `fill` substitutes the two values the orchestrator copies:
 * `{run}` and the wave number.
 */
function waveRun(dir) {
  if (waves.has(dir)) return waves.get(dir);
  const run = runIn(dir);
  const wave = (...args) => ok(dir, ['run', 'wave', '--run', run, '--wave', '1', ...args]);
  const fill = (body) => body.replaceAll('{run}', run).replace(/(?<!\$)\{(?:N|wave|wave_number)\}/g, '1');
  const handle = { run, wave, fill };
  waves.set(dir, handle);
  return handle;
}

module.exports = { cli, ok, environment, project, git, commit, start, record, recordFile, setDispatchTime, summary, runIn, waveRun };
