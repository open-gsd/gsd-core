'use strict';

/**
 * #7875 (ADR-7874 D7 points 6 and 7): each verb states its launcher, the type makes
 * the field mandatory, and each module that can start a process is classified by
 * the source of its command. A new one fails here until a person decides if its
 * verb belongs to `gsd_exec`.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const { CLI_SURFACE } = require('../gsd-core/bin/lib/cli-surface.cjs');

const ROOT = path.join(__dirname, '..');

describe('#7875 the launcher field of the CLI surface registry', () => {
  test('gsd_exec owns exactly the verbs of ADR-7874 D7 point 6, and each other verb is gsd_run', () => {
    const exec = Object.keys(CLI_SURFACE).filter((verb) => CLI_SURFACE[verb].launcher === 'gsd_exec').sort();
    assert.deepEqual(exec, [
      'capability.install', 'capability.update', 'check.hook-gate', 'check.predicate', 'check.prohibition-enforcement',
      'check.regression-gate', 'review.structural-findings', 'run-with-timeout',
    ]);
    const other = Object.keys(CLI_SURFACE).filter((verb) => !['gsd_run', 'gsd_exec'].includes(CLI_SURFACE[verb].launcher));
    assert.deepEqual(other, []);
  });

  /** The diagnostics of one virtual module that declares a VerbSpec. */
  function compile(body) {
    const file = path.join(ROOT, 'src', '__verb-spec-probe__.cts');
    const source = `import type { VerbSpec } from './cli-surface.cjs';\nexport const probe: VerbSpec = ${body};\n`;
    const config = ts.getParsedCommandLineOfConfigFile(path.join(ROOT, 'tsconfig.build.json'), {}, {
      ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {},
    });
    const options = { ...config.options, noEmit: true, incremental: false, composite: false };
    const host = ts.createCompilerHost(options);
    const { fileExists, readFile, getSourceFile } = host;
    const isProbe = (name) => path.resolve(name) === file;
    host.fileExists = (name) => isProbe(name) || fileExists.call(host, name);
    host.readFile = (name) => (isProbe(name) ? source : readFile.call(host, name));
    host.getSourceFile = (name, version, ...rest) => (isProbe(name)
      ? ts.createSourceFile(name, source, version, true)
      : getSourceFile.call(host, name, version, ...rest));
    const program = ts.createProgram([file], options, host);
    const probe = program.getSourceFile(file);
    return [...program.getSyntacticDiagnostics(probe), ...program.getSemanticDiagnostics(probe)]
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  }

  test('a verb without launcher is a type error that names launcher, and the control compiles', () => {
    assert.deepEqual(compile("{ positionals: 1, launcher: 'gsd_run' }"), []);
    const errors = compile('{ positionals: 1 }');
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.ok(errors[0].includes('launcher'), errors[0]);
  });
});

/**
 * For each `gsd_run` verb, the value flags and words that are no path: a flag by its name, a word by
 * `#<index>`, and `*` for the words of a verb that takes any number. Each other one is declared.
 */
const NOT_PATH = require('./fixtures/launcher-not-path-inputs.json');

/** Each path input of a verb that has no declaration, and each entry that names no input of the verb. */
function pathInputsNotDeclared(verb, spec, notPath = NOT_PATH) {
  const flags = ['valueFlags', 'listFlags', 'multiwordFlags', 'optionalValueFlags'].flatMap((key) => spec[key] ?? []);
  const words = [];
  for (let i = verb.split('.').length; i < spec.positionals; i++) words.push(`#${i}`);
  if (spec.positionals === 'rest' || (spec.freePositionals ?? false) !== false) words.push('*');
  const declared = new Set([
    ...(spec.writeTargets ?? []).flatMap((t) => (t.flag !== undefined ? [t.flag] : t.word !== undefined ? [`#${t.word}`] : [])),
    ...(spec.handlerPaths ?? []),
    ...(spec.readPaths ?? []),
  ]);
  const listed = new Set(Object.hasOwn(notPath, verb) ? notPath[verb].split(' ') : []);
  const inputs = new Set([...flags, ...words]);
  const named = (name) => (name.startsWith('#') || name === '*' ? `${verb} ${name}` : `${verb} --${name}`);
  return [
    ...[...inputs].filter((name) => !listed.has(name) && !declared.has(name)).map((name) => `${named(name)}: not declared`),
    ...[...listed].filter((name) => !inputs.has(name)).map((name) => `${named(name)}: listed, but the verb has no such input`),
    ...[...declared].filter((name) => !name.startsWith('#') && !inputs.has(name))
      .map((name) => `${named(name)}: declared, but the verb has no such flag`),
  ];
}

describe('#7875 each path input of a gsd_run verb is declared as written, held or read', () => {
  const runVerbs = Object.entries(CLI_SURFACE).filter(([, spec]) => spec.launcher === 'gsd_run');

  test('no verb of the registry has a path input without a declaration', () => {
    assert.deepEqual(runVerbs.flatMap(([verb, spec]) => pathInputsNotDeclared(verb, spec)), []);
    const names = new Set(runVerbs.map(([verb]) => verb));
    assert.deepEqual(Object.keys(NOT_PATH).filter((verb) => !names.has(verb)), []);
  });

  test('a new path flag or word without a declaration is reported, also beside a declared word', () => {
    const spec = { launcher: 'gsd_run', positionals: 3, valueFlags: ['report-file'] };
    assert.deepEqual(pathInputsNotDeclared('new-verb', spec, {}), [
      'new-verb --report-file: not declared', 'new-verb #1: not declared', 'new-verb #2: not declared',
    ]);
    assert.deepEqual(pathInputsNotDeclared('new-verb', { ...spec, readPaths: ['report-file', '#1'] }, {}), ['new-verb #2: not declared']);
    assert.deepEqual(pathInputsNotDeclared('new-verb', { ...spec, readPaths: ['#1'] }, { 'new-verb': 'report-file #2' }), []);
  });
});

/**
 * Where the command of each process-starting module comes from:
 * `fixed` — a program and arguments that GSD fixes; `git` — git; `capability` — an
 * executable of an accepted capability or runtime descriptor; `caller` — a command,
 * or a file to execute, that the caller supplies.
 */
const PROCESS_STARTERS = {
  'gsd-core/bin/check-latest-version.cjs': ['fixed'],
  'gsd-core/bin/ensure-runtime-build.cjs': ['fixed'],
  'gsd-core/bin/gsd-tools.cjs': ['fixed', 'git', 'capability', 'caller'], // caller: run-with-timeout (gsd_exec)
  // `submit` runs the program and arguments that the caller writes after `--`; `poll` runs squeue
  // and sacct. It is its own file: no verb of gsd_run starts it, and no allow rule names it.
  'gsd-core/bin/slurm-adapter.cjs': ['fixed', 'caller'],
  'src/active-workstream-store.cts': ['fixed'],
  'src/capability-lock.cts': ['fixed'],
  'src/capability-source.cts': ['fixed', 'git'], // install and update (gsd_exec)
  'src/commands.cts': ['git'],
  'src/config-loader.cts': ['git'],
  'src/execute-run.cts': ['git'],
  'src/gate-codebase-drift.cts': ['git'],
  'src/gate-evaluation-scope.cts': ['git'],
  'src/gate-predicate.cts': ['caller'], // check predicate (gsd_exec)
  'src/git-base-branch.cts': ['git'],
  'src/git-info-exclude.cts': ['git'],
  'src/graphify.cts': ['fixed', 'git'],
  'src/init.cts': ['git'],
  'src/mcp-server.cts': ['fixed'], // gsd-tools, so it refuses the verbs of gsd_exec
  'src/milestone-release-tags.cts': ['git'],
  'src/milestone.cts': ['git'],
  'src/opencode-version.cts': ['fixed'],
  'src/phase.cts': ['fixed'],
  'src/planning-snapshot.cts': ['git'],
  'src/pristine-baseline.cts': ['git'],
  'src/review-disposition.cts': ['fixed'], // `query commit` of gsd-tools
  'src/prohibition-enforcement.cts': ['caller'], // check prohibition-enforcement (gsd_exec)
  'src/project-context.cts': ['git'],
  'src/regression-gate.cts': ['caller'], // check regression-gate (gsd_exec)
  'src/review-lane-runner.cts': ['git'],
  'src/review-run.cts': ['git', 'caller'], // caller: the fallow of the project, review.structural-findings (gsd_exec)
  'src/roadmap-upgrade.cts': ['git'],
  'src/run-context.cts': ['git'],
  'src/shell-command-projection.cts': ['fixed', 'git', 'caller'], // the seam: its caller decides
  'src/smart-entry.cts': ['fixed', 'git'],
  'src/state.cts': ['git'],
  'src/task-content-resolution.cts': ['capability'],
  'src/verification.cts': ['git'],
  // `verify plan-structure --replay` runs PLAN commands inside the grep/git quarantine of ADR-4310.
  'src/verify.cts': ['git', 'caller'],
  'src/watched-git.cts': ['git'],
  'src/worktree-base-ref.cts': ['git'],
  'src/worktree-safety.cts': ['git'],
  'src/write-target.cts': ['git'], // ls-files, for a linked .planning
};

const SEAM_STARTERS = new Set(['execGit', 'execNpm', 'execTool', 'execArgvQuarantined', 'probeTty', 'dispatchGsdCommand']);

/** True when the module imports child_process, or imports the seam and names one of its starters. */
function startsProcess(file) {
  const tree = ts.createSourceFile(file, fs.readFileSync(path.join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const imports = [];
  let namesStarter = false;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      imports.push(node.arguments[0].text);
    }
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) imports.push(node.moduleSpecifier.text);
    if (ts.isExternalModuleReference(node)) imports.push(node.expression.text);
    if (ts.isIdentifier(node) && SEAM_STARTERS.has(node.text)) namesStarter = true;
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return imports.some((name) => /^(node:)?child_process$/.test(name))
    || (namesStarter && imports.some((name) => /(^|\/)shell-command-projection(\.cjs)?$/.test(name)));
}

/** Each hand-written module under src/ and gsd-core/bin (the compiled copies of src/ are left out). */
function modules() {
  const list = (dir) => fs.readdirSync(path.join(ROOT, dir), { recursive: true })
    .map((file) => `${dir}/${String(file).split(path.sep).join('/')}`)
    .filter((file) => /\.(cts|cjs)$/.test(file) && !file.endsWith('.d.cts'));
  const sources = list('src');
  const compiled = new Set(sources.map((file) => file.replace(/^src\//, 'gsd-core/bin/lib/').replace(/\.cts$/, '.cjs')));
  return [...sources, ...list('gsd-core/bin').filter((file) => !compiled.has(file))];
}

test('#7875 each module that can start a process is classified by the source of its command', () => {
  const found = modules().filter(startsProcess).sort();
  assert.deepEqual(found, Object.keys(PROCESS_STARTERS).sort());
  for (const [file, sources] of Object.entries(PROCESS_STARTERS)) {
    for (const source of sources) assert.ok(['fixed', 'git', 'capability', 'caller'].includes(source), `${file}: ${source}`);
  }
});
