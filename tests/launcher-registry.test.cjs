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
      'capability.install', 'capability.update', 'check.predicate', 'check.prohibition-enforcement', 'run-with-timeout',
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

/** Value flags of a `gsd_run` verb whose value is no path. A flag that is not here is declared by its verb. */
const NOT_PATH_FLAGS = new Set([
  'action', 'active-cap', 'after', 'after-fingerprint', 'agent', 'agent-id', 'agent-sdk-version', 'allowed-bases',
  'answers', 'archive-version', 'archived-milestone', 'as', 'at', 'attempt', 'authority', 'base', 'base-revision',
  'base-sha', 'batch', 'branch', 'budget', 'cap-id', 'capacity', 'category', 'check-count', 'class', 'commit',
  'committed-since', 'confidence', 'contains', 'content', 'context-window', 'convention', 'covered',
  'current-base-revision', 'data', 'date', 'deletions', 'depth', 'description', 'descriptions', 'detail', 'duration',
  'ecosystem', 'effort', 'eligible', 'executed', 'executor-model', 'executor-runtime', 'executor-type', 'exit-code',
  'expected-base', 'explicit', 'failure-class', 'fallback-agent', 'fast-mode', 'field', 'fields', 'force-isolation',
  'format', 'freshness', 'gate', 'granularity', 'handoff', 'harness-flag', 'head-revision', 'heading', 'host', 'id',
  'in-flight', 'infra', 'integrity', 'is-protected', 'isolation', 'jobs', 'json', 'keep-recent', 'kind', 'limit',
  'line', 'max-chars', 'max-commits', 'max-per-project', 'message', 'migrate-name', 'milestone', 'mode', 'model',
  'name', 'note', 'observed-fork-base', 'older-than', 'options', 'package', 'phase', 'phase-marked', 'phase-number',
  'phase-req-ids', 'pid', 'plan', 'plan-content', 'plan-index', 'plans', 'point', 'predicate', 'prefix', 'project',
  'project-md-head-lines', 'prompt', 'provider', 'question', 'quick', 'quick-id', 'range', 'rationale', 'ready',
  'reason', 'ref', 'refused', 'renew-held', 'requested', 'research-phase', 'resume', 'role', 'role-id', 'rows',
  'run-id', 'runtime', 'safety-margin-pct', 'schema', 'scope', 'seed-id', 'selected', 'session', 'since', 'slug',
  'source', 'stack', 'status', 'stopped-at', 'story', 'summary', 'tag', 'task', 'task-content', 'task-count',
  'task-id', 'tasks', 'terms', 'text', 'tokens', 'tokens-used', 'total', 'type', 'updates', 'value', 'wave',
  'wave-order', 'waves',
]);

/** `gsd_run` verbs that take words after their own, none of which is a path. */
const NOT_PATH_WORDS = new Set([
  'agent-skills', 'agent.classify-failure', 'assumption-delta.scan', 'audit-open', 'audit-uat', 'capability.disable',
  'capability.enable', 'capability.remove', 'capability.set', 'capability.trust.revoke', 'check.api-coverage-verify-pre',
  'check.auto-mode', 'check.gap-analysis-plan-post', 'check.tdd-review-checkpoint', 'check.ui-plan-gate',
  'check.ui-safety-gate', 'check.verify-codebase-drift', 'check.verify-context-drift',
  'check.verify-failure-directions', 'check.verify-schema-drift', 'commit', 'commit-to-subrepo', 'config-get',
  'config-new-project', 'config-save-defaults', 'config-set', 'config-set-model-profile', 'current-timestamp',
  'extract-messages',
  'find-phase', 'generate-slug', 'git.base-branch', 'graphify.build', 'graphify.query', 'init.code-review',
  'init.discuss-phase-assumptions', 'init.execute-phase', 'init.phase-op', 'init.plan-phase', 'init.quick',
  'init.remove-workspace', 'init.review', 'init.todos', 'init.verify-work', 'intel.query', 'lane-evidence-persist',
  'learnings.delete', 'list-seeds', 'list-todos', 'loop.render-hooks', 'milestone.archive-quick', 'milestone.complete',
  'milestone.next-step', 'normalize-test-command', 'package-legitimacy.check', 'phase-plan-index', 'phase.add',
  'phase.add-batch', 'phase.complete', 'phase.insert', 'phase.list-plans', 'phase.mvp-mode', 'phase.next-decimal',
  'phase.remove', 'phase.uat-passed', 'pr-subrepo', 'project-instruction-file', 'quick-tasks-append',
  'requirements.mark-complete', 'requirements.ready-ids', 'requirements.revert-phase', 'research-store.get',
  'research-store.put', 'resolve-execution', 'resolve-granularity', 'resolve-model', 'resolve-package-manager',
  'roadmap.annotate-dependencies', 'roadmap.get-phase', 'roadmap.update-plan-progress', 'scaffold', 'skills-root',
  'state.complete-phase', 'state.get', 'state.patch', 'state.update', 'template.fill', 'todo.match-phase',
  'verification.all-summarized', 'verification.fingerprint', 'verify.commits', 'verify.context-drift',
  'verify.phase-completeness', 'verify.schema-drift', 'websearch', 'windows.fixed', 'windows.waive',
  'workstream.complete', 'workstream.create', 'workstream.set', 'workstream.status',
]);

/** Each path input of a verb that has no declaration, and each declaration that names no input of the verb. */
function pathInputsNotDeclared(verb, spec) {
  const flags = ['valueFlags', 'listFlags', 'multiwordFlags', 'optionalValueFlags'].flatMap((key) => spec[key] ?? []);
  const declared = new Set([
    ...(spec.writeTargets ?? []).flatMap((t) => (t.flag !== undefined ? [t.flag] : t.word !== undefined ? [`#${t.word}`] : [])),
    ...(spec.handlerPaths ?? []),
    ...(spec.readPaths ?? []),
  ]);
  const takesWords = spec.positionals === 'rest' || spec.freePositionals !== undefined && spec.freePositionals !== false
    || spec.positionals > verb.split('.').length;
  const problems = flags.filter((f) => !NOT_PATH_FLAGS.has(f) && !declared.has(f)).map((f) => `${verb} --${f}: not declared`);
  if (takesWords && !NOT_PATH_WORDS.has(verb) && ![...declared].some((d) => d.startsWith('#'))) {
    problems.push(`${verb}: takes a word that is not declared`);
  }
  for (const d of declared) {
    if (!d.startsWith('#') && !flags.includes(d)) problems.push(`${verb} --${d}: declared, but the verb has no such flag`);
  }
  return problems;
}

describe('#7875 each path input of a gsd_run verb is declared as written, held or read', () => {
  test('no verb of the registry has a path input without a declaration', () => {
    const problems = Object.entries(CLI_SURFACE)
      .filter(([, spec]) => spec.launcher === 'gsd_run')
      .flatMap(([verb, spec]) => pathInputsNotDeclared(verb, spec));
    assert.deepEqual(problems, []);
  });

  test('a new path flag or word without a declaration is reported', () => {
    const spec = { launcher: 'gsd_run', positionals: 2, valueFlags: ['report-file'] };
    assert.deepEqual(pathInputsNotDeclared('new-verb', spec), [
      'new-verb --report-file: not declared', 'new-verb: takes a word that is not declared',
    ]);
    assert.deepEqual(pathInputsNotDeclared('new-verb', { ...spec, readPaths: ['report-file', '#1'] }), []);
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
  'src/prohibition-enforcement.cts': ['caller'], // check prohibition-enforcement (gsd_exec)
  'src/project-context.cts': ['git'],
  'src/review-lane-runner.cts': ['git'],
  'src/roadmap-upgrade.cts': ['git'],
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
