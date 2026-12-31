#!/usr/bin/env node
/**
 * lint-install-rewrite (#6054, ADR-4909 D5): every installed text names commands in the form its
 * runtime registers, and every installed file is one the install manifest lists.
 *
 * Half 1 installs each installable runtime, global and local, into a temporary home, reads the
 * files, re-stages one tree per runtime from the installed corpus and reads it again. Half 2 renders
 * the compiled surfaces per runtime. No allowlist and no baseline: a file is left out only by its
 * kind, listed with its reason below. It reads command names only: a flag a command does not take,
 * and a `gsd:<name>` without its slash that names no command, are not findings.
 *
 * The children get no input and no variable that would make them ask for any. SIGINT and SIGTERM
 * end them and remove the temporary folders. Under CI each install is named at its start and end.
 * Usage: node scripts/lint-install-rewrite.cjs [--runtime <id>] [--installer <path>]
 * Exit 0 clean, 1 findings, 2 the check could not run.
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { ExitError, runMain } = require('./lib/cli-exit.cjs');
const { expandCell, MANIFEST_PATH } = require('./gen-install-manifest.cjs');
const { judgeInstalled } = require('./installed-refs.cjs');

const ROOT = path.resolve(__dirname, '..');
const LIB = path.join(ROOT, 'gsd-core', 'bin', 'lib');
const lib = (name) => require(path.join(LIB, name));

const DEFAULT_INSTALLER = path.join(ROOT, 'bin', 'install.js');
const SCOPES = ['global', 'local'];
const MAX_CONCURRENCY = 6;
const MAX_NAMED_MISSING = 10;

/** Installed kinds this check does not read, matched against the path below the config dir. */
const UNREAD_KINDS = [
  {
    reason: 'history: the changelog quotes the forms of the releases it records',
    matches: (rel) => rel === 'gsd-core/CHANGELOG.md',
  },
  {
    reason: 'runtime code, copied verbatim: it formats commands when it runs, and the '
      + 'no-literal-command-form ESLint rule reads its sources',
    matches: (rel) => rel.startsWith('gsd-core/bin/'),
  },
];

/** The words of the marks `gsd:<word>`, which keep the colon. No command may take one. */
const MARK_NAMES = [
  'section', 'dispatch', 'write-continue', 'protected', 'guard', 'plan-revision-conflicts',
  'loop-host', 'ui-interaction-capture', 'live-dom-families', 'generated', 'prior-review',
  'quick-cell',
];

const reservedNames = (names) => names.filter((name) => MARK_NAMES.includes(name));

// The installer's own record of the migrations it applied: not an installed artifact, so the
// install plan and its manifest do not list it (tests/install-file-plan.install.test.cjs).
const JOURNAL = 'gsd-install-state.json';

const posix = (p) => p.split(path.sep).join('/');

/**
 * A read of a setting the installer sets per runtime, however its words are written: options,
 * each with or without a value, and quotes may stand before the key. A forwarded workstream is
 * never an option's value: with two ways to read one text, a long line would take forever.
 */
const STAMPED_READ_RE = /\bconfig-get(?:\s+(?:\$\{GSD_WS[^\n}]*\}\}?|--[\w-]+(?:=\S+|\s+(?!\$\{GSD_WS|["']?(?:runtime|workflow\.use_worktrees)\b)[^-\s]\S*)?))*\s+["']?(workflow\.use_worktrees|runtime)(?![\w.`-])/g;
/** A runtime without worktree isolation, for which the installer sets both. */
const STAMP_PROBE = 'windsurf';

/**
 * #6053: the installer rewrites these reads per runtime by their exact form, so a
 * form it does not recognize leaves every runtime with Claude's answer. A claude
 * tree holds the forms as shipped. A read of `workflow.use_worktrees` without
 * `--default` and without `||`, or with an empty `--default`, shows the stored value and is left as it is.
 */
function settingReadFindings(files, base) {
  const { _stampNonClaudeRuntimeDefaults: stamp } = lib('runtime-artifact-conversion.cjs');
  // A line with its continuations, at the number of its first line.
  const logicalLines = (text) => text.split(/\r\n?|\n/).reduce((out, line, index) => {
    const last = out.at(-1);
    if (last?.text.endsWith('\\')) last.text = `${last.text.slice(0, -1)}${line}`;
    else out.push({ text: line, line: index + 1 });
    return out;
  }, []);
  return files.filter((file) => file.endsWith('.md')).flatMap((file) => logicalLines(fs.readFileSync(file, 'utf8'))
    .flatMap(({ text, line }) => [...text.matchAll(STAMPED_READ_RE)].flatMap((match) => {
      if (!text.slice(0, match.index).includes('$(')) return [];
      // This read alone: up to the end of its substitution.
      const read = /^[^)]*\)?/.exec(text.slice(match.index))[0];
      const key = match[1];
      if (stamp(read, STAMP_PROBE) !== read) return [];
      const storedOnly = !read.includes('--default') || /--default\s+(""|'')(?=[\s)])/.test(read);
      if (key === 'workflow.use_worktrees' && !read.includes('||') && storedOnly) return [];
      return [`${posix(path.relative(base, file))}:${line}: unrecognized_setting_read: the installer does not `
        + `recognize this read of ${key}, so every runtime gets Claude's value`];
    })));
}

function runtimeIds() {
  const { runtimes } = lib('capability-registry.cjs');
  return Object.keys(runtimes).filter((id) => runtimes[id].runtime.configHome.kind !== 'none').sort();
}

function commandNames() {
  return lib('command-roster.cjs').readGsdCommandNames();
}

// ─── Scanning ──────────────────────────────────────────────────────────────

const patterns = new Map();

/**
 * Every spelling of a known command, also in a slash list. The boundaries are the rewrite's own
 * (src/runtime-slash.cts), so a path it leaves alone is no finding. A colon form is converted
 * wherever it stands, so any that is left is one.
 */
function commandPattern(names) {
  let pattern = patterns.get(names);
  if (pattern === undefined) {
    const { COMMAND_START, COMMAND_END } = lib('runtime-slash.cjs');
    const known = [...names].sort((a, b) => b.length - a.length).join('|');
    pattern = new RegExp(
      `(?:${COMMAND_START}|(?<=${COMMAND_START}\\/gsd[-:][a-z0-9-]+))`
      + `(?:\\/gsd-core:gsd-|\\/skill:gsd-|\\/gsd[-:]|\\$gsd-)(${known})(?!\\/(?!gsd[-:]))${COMMAND_END}`
      + `|(?<![A-Za-z0-9_-])gsd:(${known})(?![A-Za-z0-9_-])`,
      'g',
    );
    patterns.set(names, pattern);
  }
  return pattern;
}

/**
 * An invocation of any name: a path segment, a file name and a section mark are none. A `>` ends a
 * path placeholder, unless it ends a tag such as `<b>`. A `/` follows a name in a list of commands
 * (`/gsd-a/gsd-b`) or in a path. A name behind `)` is read as a path: `$(pwd)/gsd-handoff`.
 */
const PREFIX = '(?:\\/gsd-core:gsd-|\\/skill:gsd-|\\/gsd[-:]|\\$gsd-)';
const PATH_END = 'A-Za-z0-9_./~}$)<-';
const ANY_COMMAND = new RegExp(
  `(?:(?<![${PATH_END}])(?<![${PATH_END}]["'])(?<!>(?<!<\\/?[a-z][a-z0-9-]*>))(?<!<!--\\s*)`
  + `|(?<=(?<![${PATH_END}>])\\/gsd[-:][a-z0-9-]+))`
  + `${PREFIX}([a-z](?:[a-z0-9-]*[a-z0-9])?)`
  + '(?![A-Za-z0-9_-]|\\/(?!gsd[-:])|\\.[A-Za-z0-9])',
  'g',
);

/** Spelled like a command and none: files and directories of the install, and two placeholders. */
const NOT_COMMANDS = new Set([
  'core', // plugins/gsd-core.js names its own path, /gsd-core
  'xxx', // plugins/gsd-core.js, a placeholder
  'sdk', // scripts/fix-slash-commands.cjs, a program name
  'tools', // scripts/fix-slash-commands.cjs, a program name
  'cmd', // scripts/fix-slash-commands.cjs, a placeholder
  'section', // scripts/gen-capability-registry.cjs, a mark
  'scan-ignore', // scripts/lib/shipped-command-scan.cjs, a comment marker
]);

/**
 * A path a converter took for a command: behind a closing quote, `}` or a `<placeholder>` that is
 * no HTML element, or a glob. `scanText` adds the form behind a star of a path.
 */
function manglePattern(names) {
  const { HTML_ELEMENTS } = lib('runtime-slash.cjs');
  const known = [...names].sort((a, b) => b.length - a.length).join('|');
  return new RegExp(
    `(?:(?<=[A-Za-z0-9_})])["']|\\})(?:\\$|\\/skill:)gsd-(?:${known})(?![A-Za-z0-9_])`
    + `|(?:\\$|\\/skill:)gsd-(?:${known})-\\*(?!\\*)`
    + `|(?<=<(?!(?:${HTML_ELEMENTS})>)[A-Za-z][A-Za-z0-9_-]*>["']?)(?:\\$|\\/skill:)gsd-(?:${known})(?![A-Za-z0-9_])`,
    'g',
  );
}

/** In every spelling the three patterns find. They look behind at each position, so other lines are skipped. */
const SPELLING = /[/$:]gsd-|gsd:/;

/** @returns {{line: number, found: string, expected: string}[]} */
function scanText(content, runtime, names) {
  const { formatGsdSlash, BEHIND_PATH_STAR } = lib('runtime-slash.cjs');
  const findings = [];
  const behindPathStar = new RegExp(BEHIND_PATH_STAR, 'y');
  const afterPathStar = (text, index) => {
    behindPathStar.lastIndex = index;
    return behindPathStar.test(text);
  };
  const pattern = commandPattern(names);
  const mangled = manglePattern(names);
  const registered = new Set(names);
  content.split(/\r?\n/).forEach((text, index) => {
    if (!SPELLING.test(text)) return;
    for (const match of text.matchAll(ANY_COMMAND)) {
      if (!registered.has(match[1]) && !NOT_COMMANDS.has(match[1])) {
        findings.push({ line: index + 1, found: match[0], expected: 'a registered command' });
      }
    }
    for (const match of text.matchAll(mangled)) {
      findings.push({ line: index + 1, found: match[0], expected: 'a path, not a command' });
    }
    for (const match of text.matchAll(pattern)) {
      let expected = match[2] === undefined ? formatGsdSlash(match[1], runtime) : `gsd-${match[2]}`;
      // A colon form converts wherever it stands, so one that is left is a finding wherever it stands.
      const colon = match[0].includes('gsd:');
      if (match[0] === expected) {
        // A converted form behind a star of a path was a path.
        if (/^(?:\$|\/skill:)/.test(match[0]) && afterPathStar(text, match.index)) {
          findings.push({ line: index + 1, found: match[0], expected: 'a path, not a command' });
        }
        continue;
      }
      if (!colon && /\*["']?$/.test(text.slice(Math.max(0, match.index - 2), match.index))) {
        if (!afterPathStar(text, match.index)) {
          // The rewrite leaves this one, since the star may be a glob. The colon form converts.
          expected = `\`/gsd:${match[1]}\` in the source, or a path that does not start with a star`;
        } else if (/^\/gsd-(?!core:)/.test(match[0])) {
          continue; // the hyphen form is the source's own path
        } else {
          expected = 'a path, not a command';
        }
      }
      findings.push({ line: index + 1, found: match[0], expected });
    }
  });
  return findings;
}

/** Regular files below `dir`, symbolic links collected in `links`; `[]` when it does not exist. */
function filesBelow(dir, links = []) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) links.push(full);
    if (entry.isDirectory()) return filesBelow(full, links);
    return entry.isFile() ? [full] : [];
  });
}

/** The findings of one file, reported under `shown`; a binary file has none and is added to `binaries`. */
function scanFile(file, shown, runtime, names, binaries) {
  const bytes = fs.readFileSync(file);
  if (bytes.includes(0)) {
    binaries.add(file);
    return [];
  }
  return scanText(bytes.toString('utf8'), runtime, names).map((finding) => ({ path: shown, ...finding }));
}

// ─── Compiled surfaces (half 2) ────────────────────────────────────────────

/** Every string and every object of a parsed JSON value. */
function valuesOf(value) {
  if (typeof value === 'string') return { strings: [value], objects: [] };
  if (value === null || typeof value !== 'object') return { strings: [], objects: [] };
  const below = Object.values(value).map(valuesOf);
  return {
    strings: below.flatMap((found) => found.strings),
    objects: [value, ...below.flatMap((found) => found.objects)],
  };
}

const REPO_TOOLS = path.join(ROOT, 'gsd-core', 'bin', 'gsd-tools.cjs');

/**
 * What `gsd-tools <args>` prints in a project of `runtime` that holds `files` (path below the
 * project to content): the parsed JSON, or the text itself. `target` names an installed gsd-tools
 * and the environment its install used; without it the repository's runs.
 */
async function toolsOutput(args, runtime, files, { tools = REPO_TOOLS, env } = {}) {
  const base = makeTemp('gsd-rewrite-cli-');
  try {
    const project = path.join(base, 'project');
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(project, rel)), { recursive: true });
      fs.writeFileSync(path.join(project, rel), content);
    }
    const result = await runNodeAsync([tools, ...args], {
      cwd: project,
      env: { ...(env ?? isolatedEnv(base)), GSD_RUNTIME: runtime },
    });
    if (result.status !== 0) {
      throw new ExitError(2, `lint-install-rewrite: gsd-tools ${args.join(' ')} failed for ${runtime}: ${result.stderr}`);
    }
    // A large result is written to a file below TMPDIR and named as `@file:<path>`.
    const printed = result.stdout.startsWith('@file:')
      ? fs.readFileSync(result.stdout.slice('@file:'.length).trim(), 'utf8')
      : result.stdout;
    try {
      return JSON.parse(printed);
    } catch {
      return printed;
    }
  } finally {
    removeTemp(base);
  }
}

const EMPTY_STATE = { '.planning/STATE.md': '# State\n' };

/** The loop points at which a capability renders a fragment, and the config that turns them on. */
function fragmentPoints() {
  const points = [];
  const config = {};
  for (const [point, kinds] of Object.entries(lib('capability-registry.cjs').byLoopPoint)) {
    const hooks = Object.values(kinds).flat().filter((hook) => hook.fragment && hook.fragment.inline);
    if (hooks.length === 0) continue;
    points.push({ point, capIds: hooks.map((hook) => hook.capId) });
    for (const hook of hooks) {
      if (!hook.when) continue;
      const keys = hook.when.split('.');
      let node = config;
      for (const key of keys.slice(0, -1)) node = node[key] ??= {};
      node[keys.at(-1)] = true;
    }
  }
  return { points, config };
}

/** `loop render-hooks` at every point with a fragment, so the text is the one a workflow reads. */
async function renderCapabilityTexts(runtime, target) {
  const { points, config } = fragmentPoints();
  const files = { ...EMPTY_STATE, '.planning/config.json': JSON.stringify(config) };
  const texts = [];
  for (const { point, capIds } of points) {
    const { strings, objects } = valuesOf(await toolsOutput(['loop', 'render-hooks', point], runtime, files, target));
    const rendered = new Set(objects.map((object) => object.capId));
    const silent = capIds.filter((id) => !rendered.has(id));
    if (silent.length > 0) {
      throw new ExitError(2, `lint-install-rewrite: loop render-hooks ${point} did not render ${silent.join(', ')} for ${runtime}`);
    }
    texts.push(...strings);
  }
  return texts;
}

/** Two projects: one that lacks its documents, and one whose documents disagree. */
const HEALTH_PROJECTS = [
  EMPTY_STATE,
  {
    '.planning/PROJECT.md': '# Project\n',
    '.planning/ROADMAP.md': '# Roadmap\n\n- [x] Phase 1: A\n\n### Phase 1: A\n',
    '.planning/STATE.md': `# State\n\n## Current Position\n\nPhase: 1 of 1\n\nsee Phase 9\n${'row\n'.repeat(2000)}`,
    '.planning/config.json': '{"workflow":{}}',
    '.planning/phases/01-a/01-RESEARCH.md': '# Research\n\n## Validation Architecture\n\nx\n',
  },
];

/** `validate health` on the seeded projects. Every rule whose text names a command must fire. */
async function renderHealth(runtime, target) {
  const results = [];
  for (const files of HEALTH_PROJECTS) {
    results.push(valuesOf(await toolsOutput(['validate', 'health'], runtime, files, target)));
  }
  const fired = new Set(results.flatMap((result) => result.objects.map((object) => object.code)));
  const unrendered = lib('health-diagnostic.cjs').RULES
    .filter((rule) => rule.check.toString().includes('{cmd:') && !fired.has(rule.code))
    .map((rule) => rule.code);
  if (unrendered.length > 0) {
    throw new ExitError(2, `lint-install-rewrite: no seeded project makes ${unrendered.join(', ')} fire for ${runtime}`);
  }
  return results.flatMap((result) => result.strings);
}

/**
 * `tools` marks a surface that gsd-tools prints, so it is read from each installed tree.
 * @returns {{label: string, tools?: boolean, render: (runtime: string, target?: object) => (string[] | Promise<string[]>)}[]}
 */
function compiledSurfaces() {
  return [
    { label: 'capability texts', tools: true, render: renderCapabilityTexts },
    {
      label: 'smart-entry menu',
      tools: true,
      render: async (runtime, target) => valuesOf(await toolsOutput(['smart-entry'], runtime, EMPTY_STATE, target)).strings,
    },
    { label: 'health advice', tools: true, render: renderHealth },
    {
      label: 'advertised next command',
      render: (runtime) => {
        const advertised = lib('runtime-artifact-layout.cjs').resolveAdvertisedNewProject(runtime, 'global');
        return advertised.kind === 'command' ? [advertised.command] : [];
      },
    },
  ];
}

/** A `{cmd:<name>}` token of rule text that reached the output unfilled. */
const LEFT_TOKEN = /\{cmd:([a-z0-9-]{0,64})\}?/g;

async function compiledFindings(surfaces, runtimes, names, target) {
  const { formatGsdSlash } = lib('runtime-slash.cjs');
  const findings = [];
  for (const runtime of runtimes) {
    for (const { label, render } of surfaces) {
      const text = (await render(runtime, target)).join('\n');
      const left = text.split(/\r?\n/).flatMap((line, index) => [...line.matchAll(LEFT_TOKEN)]
        .map((match) => ({ line: index + 1, found: match[0], expected: formatGsdSlash(match[1], runtime) })));
      findings.push(...[...scanText(text, runtime, names), ...left].map((finding) => ({ runtime, path: label, ...finding })));
    }
  }
  return findings;
}

// ─── Installs (half 1) ─────────────────────────────────────────────────────

// ─── Temporary folders, children and signals ───────────────────────────────

const temps = new Set();
const children = new Set();
let stopping = false;

function makeTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.add(dir);
  return dir;
}

function removeTemp(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  temps.delete(dir);
}

/** End the children, remove the folders, then let the signal end this process as it would have. */
function stop(signal) {
  stopping = true;
  const ended = [...children].map((child) => new Promise((resolve) => {
    child.once('close', resolve);
    child.kill('SIGKILL');
  }));
  Promise.all(ended).then(() => {
    for (const dir of [...temps]) {
      try {
        removeTemp(dir);
      } catch (err) {
        process.stderr.write(`lint-install-rewrite: could not remove ${dir}: ${err.message}\n`);
      }
    }
    // Only now, so that a second signal cannot end the process before the folders are gone.
    for (const name of SIGNALS) process.removeAllListeners(name);
    process.kill(process.pid, signal);
  });
}

const SIGNALS = ['SIGINT', 'SIGTERM'];

/**
 * One directory with the two programs the installer needs, and no other: a host CLI the developer
 * has installed is not part of the install, and the installer would run it and leave its files in
 * the temporary home. `node` runs the installer and the programs it starts. `bash` is the
 * interpreter of the installed `.sh` hooks; the installer looks it up and fails without it.
 * Windows resolves bash by other means, has no right to link, and needs System32 for `where`.
 */
function isolatedPath(base) {
  const bin = path.join(base, 'bin');
  const win32 = process.platform === 'win32';
  if (!fs.existsSync(bin)) {
    fs.mkdirSync(bin, { recursive: true });
    if (win32) {
      const node = path.join(bin, 'node.exe');
      try {
        fs.linkSync(process.execPath, node);
      } catch {
        fs.copyFileSync(process.execPath, node); // another volume
      }
    } else {
      const bash = (process.env.PATH || '').split(path.delimiter)
        // Absolute, since the link is followed from the temporary folder.
        .map((dir) => path.resolve(dir, 'bash'))
        .find((file) => {
          try {
            return fs.statSync(file).isFile();
          } catch {
            return false; // absent, or in a folder that cannot be read
          }
        });
      if (bash === undefined) throw new ExitError(2, 'lint-install-rewrite: no bash on PATH');
      fs.symlinkSync(process.execPath, path.join(bin, 'node'));
      fs.symlinkSync(bash, path.join(bin, 'bash'));
    }
  }
  // Windows always sets SystemRoot.
  if (!win32 || !process.env.SystemRoot) return bin;
  return [bin, path.join(process.env.SystemRoot, 'System32')].join(path.delimiter);
}

/** An environment that holds nothing of the caller, with its home and temp below `base`. */
function isolatedEnv(base) {
  const home = path.join(base, 'home');
  const tmp = path.join(base, 'tmp');
  for (const dir of [home, tmp]) fs.mkdirSync(dir, { recursive: true });
  return {
    PATH: isolatedPath(base),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
  };
}

/** Run Node with `args` and no input; resolves with the exit status, stdout and stderr. */
function runNodeAsync(args, options) {
  return new Promise((resolve) => {
    if (stopping) return; // never settles: nothing may start after a signal
    const child = spawn(process.execPath, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => resolve({ status: null, stdout, stderr: err.message }));
    child.on('close', (status) => {
      children.delete(child);
      if (!stopping) resolve({ status, stdout, stderr });
    });
  });
}

function compareWithManifest(files, { required, optional }) {
  const listed = new Set([...required, ...optional]);
  const written = new Set(files);
  return {
    unlisted: files.filter((file) => !listed.has(file)).sort(),
    missing: required.filter((file) => !written.has(file)).sort(),
  };
}

const isBelow = (file, dir) => file.startsWith(dir + path.sep); // allow-handrolled-containment: picks how to name or read a file, not a safety decision

/** Each file below `home` and `project` as the manifest names it. */
function manifestNames(files, { home, project, configDir }) {
  return files.map((file) => {
    if (configDir !== null && configDir !== project && isBelow(file, configDir)) {
      return `<CONFIG_DIR>/${posix(path.relative(configDir, file))}`;
    }
    if (isBelow(file, project)) return `<PROJECT_ROOT>/${posix(path.relative(project, file))}`;
    return `<HOME>/${posix(path.relative(home, file))}`;
  });
}

/** The directory that holds `gsd-core/VERSION`, or null when the install wrote none. */
function installedConfigDir(files) {
  const version = files.find((file) => posix(file).endsWith('/gsd-core/VERSION'));
  return version === undefined ? null : path.dirname(path.dirname(version));
}

/** Where the install keeps authoring source, by the plan that writes it. */
function corpusDirs(configDir) {
  return lib('install-file-plan.cjs').corpusTrees(ROOT, configDir).map((tree) => tree.dest);
}

function scanInstalled(files, { base, configDir, runtime, names, binaries }) {
  const corpus = configDir === null ? [] : corpusDirs(configDir);
  return files.flatMap((file) => {
    if (corpus.some((dir) => isBelow(file, dir))) return [];
    const rel = configDir === null ? null : posix(path.relative(configDir, file));
    if (rel !== null && UNREAD_KINDS.some((kind) => kind.matches(rel))) return [];
    return scanFile(file, posix(path.relative(base, file)), runtime, names, binaries);
  });
}

/** What `/gsd:surface` runs: re-stage the installed surface from the installed corpus. */
const RESTAGE = `
const path = require('node:path');
const [configDir, runtime] = process.argv.slice(1);
const lib = (name) => require(path.join(configDir, 'gsd-core', 'bin', 'lib', name));
const { resolveRuntimeArtifactLayout, findInstallSourceRoot } = lib('runtime-artifact-layout.cjs');
lib('surface.cjs').applySurface(
  configDir,
  resolveRuntimeArtifactLayout(runtime, configDir, 'global'),
  lib('install-profiles.cjs').loadSkillsManifest(findInstallSourceRoot(configDir)),
  lib('clusters.cjs').CLUSTERS,
  lib('capability-registry.cjs'),
);
`;

/**
 * R5 and R6 (#6053) on one installed tree: what it names and does not hold. From a full tree also
 * what a leaner profile of the manifest holds a text of and not the file the text names.
 */
function referenceFindings(files, { base, home, project, configDir }, { manifest, runtime, scope, profile }) {
  const corpus = configDir === null ? [] : corpusDirs(configDir);
  const rel = (file) => (configDir === null ? null : posix(path.relative(configDir, file)));
  const { dangling, resolved } = judgeInstalled({
    files,
    roots: { base, home, project, configDir },
    isCorpus: (file) => corpus.some((dir) => isBelow(file, dir)),
    isUnread: (file) => rel(file) !== null && UNREAD_KINDS.some((kind) => kind.matches(rel(file))),
  });
  const cell = profile === 'full' ? `${runtime}/${scope}` : `${runtime}/${scope}/${profile}`;
  const found = (finding, at) => ({
    cell: at, path: posix(path.relative(base, finding.file)), line: finding.line, reason: finding.reason, raw: finding.raw,
  });
  const out = dangling.map((finding) => found(finding, cell));
  if (profile !== 'full') return out;
  const prefixMode = Object.keys(manifest.cells[`${runtime}/${scope}`].includePrefix)[0];
  const paths = (of) => expandCell(manifest, { runtime, scope, profile: of, prefixMode }).paths;
  const named = (file) => manifestNames([file], { home, project, configDir })[0];
  const full = paths('full');
  for (const lean of ['standard', 'core']) {
    const held = paths(lean);
    out.push(...resolved
      .filter(({ file, target }) => held.has(named(file)) && full.has(named(target)) && !held.has(named(target)))
      .map((finding) => found(finding, `${cell}/${lean}`)));
  }
  return out;
}

/** One line for each place and path, naming every cell in which it dangles. */
function describeReferences(findings) {
  const places = new Map();
  for (const { cell, path: file, line, reason, raw } of findings) {
    const key = `${file}:${line}: ${reason} ${raw}`;
    places.set(key, (places.get(key) ?? new Set()).add(cell));
  }
  return [...places].map(([key, cells]) => `${key} is not installed in ${[...cells].sort().join(', ')}`).sort();
}

const describeFinding = (cell) => (f) => `${cell} ${f.path}:${f.line}: found ${f.found}, expected ${f.expected}`;

/**
 * What to install: the full profile of every runtime and scope, and a lean profile only where the
 * manifest lists a path of it that no installed profile holds (`standard` outside `full`; `core`
 * outside `standard` and `full`). Paths are compared, not contents.
 */
function planInstalls(manifest, runtimes) {
  return runtimes.flatMap((runtime) => SCOPES.flatMap((scope) => {
    const prefixMode = Object.keys(manifest.cells[`${runtime}/${scope}`].includePrefix)[0];
    const paths = (profile) => [...expandCell(manifest, { runtime, scope, profile, prefixMode }).paths.keys()];
    const full = new Set(paths('full'));
    const standard = paths('standard');
    const held = new Set([...full, ...standard]);
    const profiles = ['full'];
    if (standard.some((p) => !full.has(p))) profiles.push('standard');
    if (paths('core').some((p) => !held.has(p))) profiles.push('core');
    return profiles.map((profile) => ({ runtime, scope, profile }));
  }));
}

/** A lean profile is read as installed; re-staging and gsd-tools are checked on the full tree. */
async function checkCell({ runtime, scope, profile, installer, manifest, names }) {
  const base = makeTemp('gsd-rewrite-');
  const cell = `${runtime}/${scope}`;
  const full = profile === 'full';
  const label = full ? cell : `${cell}/${profile}`;
  const progress = (step) => {
    if (process.env.CI) process.stderr.write(`lint-install-rewrite: ${step} ${label}\n`);
  };
  progress('start');
  try {
    const env = isolatedEnv(base);
    const home = env.HOME;
    const project = path.join(base, 'project');
    fs.mkdirSync(project);
    const profileArgs = full ? [] : [`--profile=${profile}`];
    const installed = await runNodeAsync([installer, `--${runtime}`, `--${scope}`, ...profileArgs], { cwd: project, env });
    if (installed.status !== 0) {
      return { broken: `${label}: the install failed (status ${installed.status})\n${installed.stderr}` };
    }
    const written = (links) => [...filesBelow(home, links), ...filesBelow(project, links)];
    const links = [];
    const binaries = new Set();
    const files = written(links);
    const meta = manifest.cells[cell];
    if (files.length === 0 && meta.installs) return { broken: `${label}: the install wrote no file` };

    const configDir = installedConfigDir(files);
    const { paths } = expandCell(manifest, { runtime, scope, profile, prefixMode: Object.keys(meta.includePrefix)[0] });
    const required = [...paths].filter(([, condition]) => !condition).map(([dest]) => dest);
    const optional = [...paths].filter(([, condition]) => condition).map(([dest]) => dest);
    const { unlisted, missing } = compareWithManifest(
      manifestNames(files.filter((file) => path.basename(file) !== JOURNAL), { home, project, configDir }),
      { required, optional },
    );
    const problems = unlisted.map((file) => `${label}: written and not listed: ${file}`);
    problems.push(...missing.slice(0, MAX_NAMED_MISSING).map((file) => `${label}: listed and not written: ${file}`));
    if (missing.length > MAX_NAMED_MISSING) problems.push(`${label}: and ${missing.length - MAX_NAMED_MISSING} more listed and not written`);

    const linked = new Set(links);
    const scan = { base, configDir, runtime, names, binaries };
    const asInstalled = scanInstalled(files, scan).map(describeFinding(label));
    problems.push(...asInstalled);
    if (full && runtime === 'claude') {
      problems.push(...settingReadFindings(files, base).map((finding) => `${label} ${finding}`));
    }
    const cellOf = { manifest, runtime, scope, profile };
    const references = referenceFindings(files, { base, home, project, configDir }, cellOf);

    // `/gsd:surface` re-stages from the commands corpus; a tree without one cannot run it.
    if (full && scope === 'global' && configDir !== null && fs.existsSync(path.join(configDir, 'gsd-core', 'commands'))) {
      const restaged = await runNodeAsync(['-e', RESTAGE, configDir, runtime], { cwd: project, env });
      if (restaged.status !== 0) return { broken: `${label}: re-staging from the corpus failed\n${restaged.stderr}`, problems };
      const before = new Set(asInstalled);
      const again = [];
      problems.push(...scanInstalled(written(again), scan)
        .map(describeFinding(label))
        .filter((line) => !before.has(line))
        .map((line) => `${line} (after re-staging from the corpus)`));
      for (const link of again) linked.add(link);
      const installed = new Set(references.map((finding) => JSON.stringify(finding)));
      references.push(...referenceFindings(written([]), { base, home, project, configDir }, cellOf)
        .filter((finding) => !installed.has(JSON.stringify(finding)))
        .map((finding) => ({ ...finding, cell: `${finding.cell} (re-staged)` })));
    }
    problems.push(...manifestNames([...linked], { home, project, configDir })
      .map((link) => `${label}: symbolic link in the installed tree: ${link}`));

    // The installed gsd-tools, in the environment of its install.
    const tools = !full || configDir === null ? null : path.join(configDir, 'gsd-core', 'bin', 'gsd-tools.cjs');
    if (tools !== null && !fs.existsSync(tools)) {
      problems.push(`${label}: no gsd-core/bin/gsd-tools.cjs in the installed tree`);
    } else if (tools !== null) {
      const printed = compiledSurfaces().filter((surface) => surface.tools);
      try {
        problems.push(...(await compiledFindings(printed, [runtime], names, { tools, env }))
          .map((f) => `${label} ${f.path}:${f.line}: found ${f.found}, expected ${f.expected}`));
      } catch (err) {
        return { broken: `${label}: ${err.message}`, problems };
      }
    }
    return { problems, references, binaries: binaries.size, links: linked.size };
  } finally {
    removeTemp(base);
    progress('end');
  }
}

async function mapLimited(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}

function parseArgs(argv) {
  const opts = { runtime: null, installer: DEFAULT_INSTALLER };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined || (flag !== '--runtime' && flag !== '--installer')) {
      throw new ExitError(2, 'Usage: node scripts/lint-install-rewrite.cjs [--runtime <id>] [--installer <path>]');
    }
    if (flag === '--runtime') opts.runtime = value;
    else opts.installer = path.resolve(value);
  }
  return opts;
}

/** The installer copies hooks from hooks/dist, which `npm ci --ignore-scripts` does not build. */
function buildHooks() {
  const built = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-hooks.js')], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (built.status !== 0) throw new ExitError(2, `lint-install-rewrite: build-hooks failed\n${built.stderr || built.error}`);
}

async function main() {
  const { runtime, installer } = parseArgs(process.argv.slice(2));
  const all = runtimeIds();
  if (runtime !== null && !all.includes(runtime)) throw new ExitError(2, `unknown runtime: ${runtime}`);
  const runtimes = runtime === null ? all : [runtime];
  const names = commandNames();
  const reserved = reservedNames(names);
  if (reserved.length > 0) {
    throw new ExitError(1, `lint-install-rewrite: a command is named like a mark: ${reserved.join(', ')}`);
  }
  for (const signal of SIGNALS) process.on(signal, () => { if (!stopping) stop(signal); });
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));

  if (installer === DEFAULT_INSTALLER) buildHooks();
  const cells = planInstalls(manifest, runtimes).map((planned) => ({ ...planned, installer, manifest, names }));
  // os.cpus() is empty on some hosts, and no worker would mean no install.
  const workers = Math.max(1, Math.min(MAX_CONCURRENCY, os.cpus().length));
  const results = await mapLimited(cells, workers, checkCell);
  const broken = cells.flatMap((cell, index) => {
    if (results[index] === undefined) return [`${cell.runtime}/${cell.scope}/${cell.profile}: no result`];
    return results[index].broken === undefined ? [] : [results[index].broken];
  });
  if (broken.length > 0) {
    const found = results.flatMap((result) => result?.problems ?? []);
    throw new ExitError(2, `lint-install-rewrite could not run:\n${[...broken, ...found].join('\n')}`);
  }
  const count = (key) => results.reduce((sum, result) => sum + result[key], 0);
  const skipped = `lint-install-rewrite: skipped: ${count('binaries')} binary file(s), ${count('links')} symbolic link(s)`;

  const unprinted = compiledSurfaces().filter((surface) => !surface.tools);
  const problems = [
    ...results.flatMap((result) => result.problems),
    ...describeReferences(results.flatMap((result) => result.references)),
    ...(await compiledFindings(unprinted, runtimes, names))
      .map((f) => `${f.runtime} ${f.path}:${f.line}: found ${f.found}, expected ${f.expected}`),
  ];
  const took = `lint-install-rewrite: took ${Math.round(process.uptime())} s`;
  if (problems.length > 0) {
    throw new ExitError(1, `${problems.join('\n')}\n${skipped}\nlint-install-rewrite: ${problems.length} problem(s)\n${took}`);
  }
  process.stdout.write(`${skipped}\nlint-install-rewrite: ${cells.length} installs, ${runtimes.length} runtimes, no problem.\n${took}\n`);
  return 0;
}

if (require.main === module) runMain(main);

module.exports = { describeReferences, referenceFindings, scanText, planInstalls, compiledFindings, compiledSurfaces, compareWithManifest, runtimeIds, reservedNames };
