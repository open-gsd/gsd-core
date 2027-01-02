'use strict';

// #7878: one fixture and one way to call the built CLI and the shipped blocks of the code-review workflows.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempGitProject, cleanup, TOOLS_PATH } = require('../helpers.cjs');
const { runNode, runHook, requireExited } = require('./process-seam.cjs');
const { isolatedEnv } = require('./isolated-env.cjs');
const { gitOrThrow } = require('./git-fixture.cjs');
const { posixBashSkip } = require('./posix-bash-gate.cjs');
const { scanFencedBlocks } = require('../../gsd-core/bin/lib/markdown-sectionizer.cjs');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');

const ROOT = path.join(__dirname, '..', '..');
const WORKFLOWS = path.join(ROOT, 'gsd-core', 'workflows');
const BASH_SKIP = posixBashSkip();
// zsh is an optional shell: its row has no skip here, each of its tests calls skipIfNoShell first (TESTING-STANDARDS.md).
const SHELLS = [['bash', BASH_SKIP], ['zsh', false]];

const GIT_ENV = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test',
  GIT_CONFIG_NOSYSTEM: '1',
};

const envOf = (cwd, override = {}, home = cwd) => isolatedEnv({
  home,
  override: { TOOLS: TOOLS_PATH, GSD_WORKSTREAM: '', GSD_PROJECT: '', ...GIT_ENV, ...override },
});

function write(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf-8');
const exists = (root, rel) => fs.existsSync(path.join(root, rel));

const git = (root, ...args) => gitOrThrow(args, { cwd: root, env: envOf(root) });
function commit(root, message, ...paths) {
  git(root, 'add', ...(paths.length ? paths : ['-A']));
  git(root, 'commit', '-q', '-m', message);
}
const lastSubject = (root) => git(root, 'log', '-1', '--format=%s').trim();
const filesOfHead = (root) => git(root, 'show', '--name-only', '--format=', 'HEAD')
  .split('\n').map((line) => line.trim()).filter(Boolean).sort();

const PHASE_DIR = '.planning/phases/02-b';

const summaryOf = (files) => [
  '---', 'phase: 02-b', 'plan: 01', 'key-files:', '  created:', ...files.map((f) => `    - ${f}`), '---', '', '# Summary', '',
].join('\n');

/**
 * A git project with phase 2, committed. `sources` are written and committed as the work of the phase;
 * `summary` is the list of the SUMMARY (null: no SUMMARY).
 */
function project(t, { sources = ['src/a.js', 'src/b.js'], summary = sources, config = {}, workstream = null } = {}) {
  const root = createTempGitProject('gsd-7878-');
  t.after(() => cleanup(root));
  const planning = workstream === null ? '.planning' : `.planning/workstreams/${workstream}`;
  const phase = `${planning}/phases/02-b`;
  write(root, `${planning}/ROADMAP.md`, '# Roadmap\n\n## Milestone v1.0: m\n\n### Phase 2: b\n\n**Goal:** g\n');
  write(root, `${planning}/STATE.md`, '# State\n\nCurrent Phase: 2\n');
  write(root, '.planning/config.json', JSON.stringify(config));
  write(root, `${phase}/.gitkeep`, '');
  commit(root, 'docs(02): plan phase');
  for (const file of sources) write(root, file, `module.exports = '${path.basename(file)}';\n`);
  if (sources.length > 0) commit(root, 'feat(02-01): work');
  if (summary !== null) {
    write(root, `${phase}/02-01-SUMMARY.md`, summaryOf(summary));
    commit(root, 'docs(02-01): summary');
  }
  return { root, phase };
}

const EXEC_PATH = path.join(path.dirname(TOOLS_PATH), 'gsd-exec.cjs');

/** One call of the built CLI with `--json-errors`. `exec` calls it as `gsd_exec`, for a verb of that launcher. */
function cli(root, args, { input, env = {}, home, exec = false } = {}) {
  const entry = exec ? EXEC_PATH : TOOLS_PATH;
  const result = runNode([entry, '--json-errors', ...args], { cwd: root, env: envOf(root, env, home), input });
  requireExited(result, args.join(' '));
  const failed = result.exitCode !== 0;
  const text = (failed ? result.stderr.trim().split('\n').pop() : result.stdout).trim();
  let json = null;
  try {
    json = JSON.parse(text.startsWith('@file:') ? fs.readFileSync(text.slice('@file:'.length), 'utf-8') : text);
  } catch { /* plain text */ }
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, text, json };
}

function ok(root, args, options) {
  const result = cli(root, args, options);
  assert.equal(result.exitCode, 0, `${args.join(' ')}: ${result.text}\n${result.stderr}`);
  return result;
}

const start = (root, text, workflow = 'code-review', options = {}) => ok(root, ['run', 'start', workflow, '--stdin'], { ...options, input: `${text}\n` }).json;
const startRefused = (root, text, workflow = 'code-review') => {
  const result = cli(root, ['run', 'start', workflow, '--stdin'], { input: `${text}\n` });
  assert.notEqual(result.exitCode, 0, `${text}: ${result.text}`);
  return result.json;
};
const values = (root, run) => ok(root, ['run', 'get', '--run', run]).json.values;
const verb = (root, name, run, ...rest) => ok(root, ['query', name, '--run', run, ...rest]).json;

/** The record of a run: in the runs folder of the project, or in that of its workstream. */
function recordFile(root, run) {
  const planning = path.join(root, '.planning');
  const workstreams = path.join(planning, 'workstreams');
  const folders = [planning, ...(fs.existsSync(workstreams) ? fs.readdirSync(workstreams).map((name) => path.join(workstreams, name)) : [])];
  const files = folders.map((folder) => path.join(folder, 'runs', `${run}.json`));
  return files.find((file) => fs.existsSync(file)) ?? files[0];
}
/** The state of a run record. */
const stateOf = (root, run) => JSON.parse(fs.readFileSync(recordFile(root, run), 'utf-8')).state ?? {};
/** Writes fields of the state into the record, for a state that a session reaches only when it is cut off. */
function setState(root, run, fields) {
  const record = JSON.parse(fs.readFileSync(recordFile(root, run), 'utf-8'));
  fs.writeFileSync(recordFile(root, run), JSON.stringify({ ...record, state: { ...record.state, ...fields } }));
}

/** Every bash block of a shipped workflow or step file, in order. */
function blocksOf(relative) {
  const lines = splitLines(fs.readFileSync(path.join(WORKFLOWS, relative), 'utf-8'));
  return scanFencedBlocks(lines)
    .filter((b) => b.closeLineIdx !== -1 && lines[b.openLineIdx].trim() === '```bash')
    .map((b) => lines.slice(b.openLineIdx + 1, b.closeLineIdx).join('\n'));
}

const fill = (source, names) => Object.entries(names)
  .reduce((text, [name, value]) => text.replaceAll(`{${name}}`, () => value), source);

/** The shipped block of `relative` that holds every word of `words` and none of `without`. */
function block(relative, words, names = {}, without = []) {
  const found = blocksOf(relative).filter((b) => words.every((w) => b.includes(w)) && !without.some((w) => b.includes(w)));
  assert.ok(found.length > 0, `${relative} has no block with ${words.join(' + ')}`);
  return fill(found[0], names);
}

// `gsd_exec` has an entry file of its own, beside that of `gsd_run`.
const LAUNCHER = 'gsd_run() { node "$TOOLS" "$@"; }\ngsd_exec() { node "${TOOLS%gsd-tools.cjs}gsd-exec.cjs" "$@"; }\n';

/** Runs `source` in a new shell that has the launcher and nothing else. */
function shell(source, cwd, { interpreter = 'bash', env = {}, preamble = LAUNCHER, home } = {}) {
  const [flag, ...rest] = interpreter === 'zsh' ? ['-f', '-c', `${preamble}${source}`] : ['-c', `${preamble}${source}`];
  return requireExited(runHook(flag, rest, { interpreter, cwd, env: envOf(cwd, env, home) }), 'shipped block');
}

module.exports = {
  ROOT, WORKFLOWS, SHELLS, BASH_SKIP, PHASE_DIR, LAUNCHER,
  write, read, exists, git, commit, lastSubject, filesOfHead, envOf, project,
  cli, ok, start, startRefused, values, verb, stateOf, setState, blocksOf, block, fill, shell,
};
