'use strict';

/**
 * #7888: a project and the built CLI for the tests of quick, quick-batch and fast. Each call is one process with
 * `--json-errors`, a sandboxed home, and no workstream or project from the environment of the test run.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createTempDir, cleanup, homeSandboxEnv, TOOLS_PATH } = require('../helpers.cjs');
const { runNode, runGit } = require('./process-seam.cjs');

const GIT_IDENTITY = Object.freeze({
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test',
});

const TABLE = '| # | Description | Date | Commit | Directory |\n| --- | --- | --- | --- | --- |\n';
const STATE = `# State\n\n## Quick Tasks Completed\n\n${TABLE}`;

/**
 * A project removed when the test `t` ends. `home` is a folder outside the project.
 * @param {{ config?: object, state?: string|null, roadmap?: boolean, planning?: boolean, workstreams?: string[], git?: boolean }} options
 */
function makeProject(t, { config, state = STATE, roadmap = true, planning = true, workstreams = [], git = false } = {}) {
  const root = createTempDir('gsd-7888-');
  const home = createTempDir('gsd-7888-home-');
  t.after(() => { cleanup(root); cleanup(home); });
  const project = { root, home, planning: path.join(root, '.planning') };
  if (planning) {
    for (const dir of [project.planning, ...workstreams.map((name) => path.join(project.planning, 'workstreams', name))]) {
      fs.mkdirSync(dir, { recursive: true });
      if (roadmap) fs.writeFileSync(path.join(dir, 'ROADMAP.md'), '# Roadmap\n');
      if (state !== null) fs.writeFileSync(path.join(dir, 'STATE.md'), state);
    }
    if (config) writeConfig(project, config);
  }
  if (git) {
    gitIn(project, ['init', '-q', '-b', 'main']);
    gitIn(project, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(root, 'README.md'), '# seed\n');
    gitIn(project, ['add', '-A']);
    gitIn(project, ['commit', '-q', '-m', 'seed']);
  }
  return project;
}

function writeConfig(project, config) {
  fs.writeFileSync(path.join(project.planning, 'config.json'), JSON.stringify(config));
}

const environment = (project, env) => ({
  ...process.env,
  ...homeSandboxEnv(project.home),
  ...GIT_IDENTITY,
  // The test runner sets GSD_HOME, which wins over the home folder above; an empty value counts as unset.
  GSD_HOME: '',
  GSD_WORKSTREAM: '',
  GSD_PROJECT: '',
  GSD_RUNTIME: '',
  ...env,
});

function gitIn(project, args, cwd = project.root) {
  const result = runGit(args, { cwd, env: environment(project) });
  assert.equal(result.exitCode, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function cli(project, args, { input, env = {}, cwd = project.root } = {}) {
  const result = runNode([TOOLS_PATH, '--json-errors', ...args], { cwd, env: environment(project, env), input });
  const text = result.stdout.trim();
  let json = null;
  try {
    json = JSON.parse(text.startsWith('@file:') ? fs.readFileSync(text.slice('@file:'.length), 'utf8') : text);
  } catch { /* a value as text */ }
  return { exitCode: result.exitCode, stdout: text, stderr: result.stderr, output: `${result.stdout}\n${result.stderr}`, json };
}

/** The printed value of a call that succeeds. */
function ok(project, args, options) {
  const result = cli(project, args, options);
  assert.equal(result.exitCode, 0, `${args.join(' ')}: ${result.output}`);
  return result.json ?? result.stdout;
}

/** The `--json-errors` payload of a failed call: the last line of standard error. */
function errorOf(result) {
  try {
    return JSON.parse(result.stderr.trim().split('\n').pop());
  } catch {
    return {};
  }
}

/** A call that must fail. `reason` is the typed reason of the refusal; the payload is returned. */
function refused(project, args, reason, options) {
  const result = cli(project, args, options);
  assert.notEqual(result.exitCode, 0, `${args.join(' ')}: ${result.output}`);
  const error = errorOf(result);
  if (reason) assert.equal(error.reason, reason, `${args.join(' ')}: ${result.output}`);
  return { ...result, error };
}

/** `run start <workflow>` with the typed text on standard input; the run id. */
function startRun(project, workflow, text, extra = [], options = {}) {
  return ok(project, ['run', 'start', workflow, '--stdin', ...extra], { ...options, input: `${text}\n` }).run;
}

/** Every file below `dir` with its content, run records left out. */
function snapshot(dir, rel = '', out = {}) {
  if (!fs.existsSync(path.join(dir, rel))) return out;
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.name === 'runs' || entry.name === '.git') continue;
    if (entry.isDirectory()) snapshot(dir, next, out);
    else out[next] = fs.readFileSync(path.join(dir, next), 'utf8');
  }
  return out;
}

module.exports = { STATE, TABLE, makeProject, writeConfig, gitIn, cli, ok, refused, startRun, snapshot };
