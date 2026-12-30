// #7473: the shipped shell snippets that listed files with `find` (which agent shells
// refuse, #4805) list the same files without it. Each snippet is taken out of the
// shipped markdown and run in real shells with `find` refused; the expected list is
// what the old `find` call, kept here as data, gives for the same tree.
// docs-guard-exempt: the docs/ paths are file names in a scratch tree the test builds; no shipped docs file is read
'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { shellFences } = require('../scripts/lib/shipped-markdown.cjs');
const { runHook, runGit, requireExited } = require('./helpers/process-seam.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..');
// `args[0]` is the shell's own first flag, which the seam takes as its target.
const runShell = (shell, args, options = {}) => runHook(args[0], args.slice(1), { ...options, interpreter: shell });
const onPath = (shell) => runShell(shell, ['-c', ':']).outcome === 'exited';
const SHELLS = ['bash', 'zsh'].filter(onPath);

/** The lines of the shipped fence that holds `from`, after `skip` lines, up to the line holding `to`. */
function snippet(file, { from, to, skip = 0 }) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  for (const fence of shellFences(text)) {
    const lines = fence.body.split('\n');
    const at = lines.findIndex((line) => line.includes(from));
    if (at === -1) continue;
    const start = at + skip;
    const end = to === undefined ? lines.length - 1 : lines.findIndex((line, i) => i >= start && line.includes(to));
    if (end !== -1) return lines.slice(start, end + 1).join('\n');
  }
  throw new Error(`${file}: no shell fence holds ${JSON.stringify(from)} followed by ${JSON.stringify(to)}`);
}

const agent = (name) => [`agents/${name}.md`, `agents/${name}.compact.md`];
const workflow = (name) => [`gsd-core/workflows/${name}.md`];

const NODE_MODULES = /(^|\/)(node_modules|\.git)(\/|$)/;
const PHASES = '"${PLANNING_ROOT}/phases"';
const phaseRow = (id, files, old, extra = {}) => ({
  id, files, from: 'PLANNING_ROOT:?', skip: 1, old, ...extra,
});

const ROWS = [
  {
    id: 'mapper-directories', files: agent('gsd-codebase-mapper'), from: 'ls src/index.*', above: true,
    old: "find . -type d -not -path '*/node_modules/*' -not -path '*/.git/*' | head -50", drop: NODE_MODULES,
  },
  {
    id: 'mapper-tests', files: agent('gsd-codebase-mapper'), from: 'ls jest.config.*', skip: 1, to: 'head -30',
    old: 'find . -name "*.test.*" -o -name "*.spec.*" | head -30', drop: NODE_MODULES,
  },
  {
    id: 'mapper-large', files: agent('gsd-codebase-mapper'), from: 'TODO', skip: 1, to: 'head -20', fence: 'TODO',
    // NUL-separated: the shipped call split a name with a space into two names.
    old: 'find src/ \\( -name "*.ts" -o -name "*.tsx" \\) -print0 | xargs -0 wc -l 2>/dev/null | sort -rn | head -20',
  },
  {
    id: 'eval-tests', files: agent('gsd-eval-auditor'), from: '# Eval/test files', to: 'head -40',
    old: 'find . \\( -name "*.test.*" -o -name "*.spec.*" -o -name "test_*" -o -name "eval_*" \\) -not -path "*/node_modules/*" -not -path "*/.git/*" 2>/dev/null | head -40',
  },
  {
    id: 'eval-configs', files: agent('gsd-eval-auditor'), from: '# Eval config files', to: 'head -10',
    old: 'find . \\( -name "promptfoo.yaml" -o -name "eval.config.*" -o -name "*.jsonl" -o -name "evals*.json" \\) -not -path "*/node_modules/*" 2>/dev/null | head -10',
  },
  {
    id: 'framework-signals', files: agent('gsd-framework-selector'), from: 'requirements*.txt',
    old: 'find . -maxdepth 2 \\( -name "package.json" -o -name "pyproject.toml" -o -name "requirements*.txt" \\) -not -path "*/node_modules/*" 2>/dev/null | head -5',
  },
  {
    id: 'app-routes', files: ['agents/gsd-integration-checker.md'], from: '# Next.js App Router', to: 'done',
    old: 'find src/app/api -name "route.ts" 2>/dev/null | while read route; do echo "/api$(echo "$route" | sed \'s|src/app/api||\' | sed \'s|/route.ts||\')"; done',
  },
  {
    id: 'pages-routes', files: ['agents/gsd-integration-checker.md'], from: '# Next.js Pages Router', to: 'done',
    old: 'find src/pages/api -name "*.ts" 2>/dev/null | while read route; do echo "/api$(echo "$route" | sed \'s|src/pages/api||\' | sed \'s|\\.ts||\')"; done',
  },
  {
    id: 'auth-route', files: ['agents/gsd-integration-checker.md'], from: 'api_route=$(', to: 'api_route=$(', local: true,
    post: 'echo "$api_route"', old: 'find src -path "*api/auth*" -name "*.ts" 2>/dev/null | head -1',
  },
  {
    id: 'component-file', files: ['agents/gsd-integration-checker.md'], from: 'comp_file=$(', to: 'comp_file=$(', local: true,
    post: 'echo "$comp_file"', old: 'find src -name "*$component*" -name "*.tsx" 2>/dev/null | head -1',
  },
  {
    id: 'route-file', files: ['agents/gsd-integration-checker.md'], from: 'route_file=$(', to: 'route_file=$(', local: true,
    post: 'echo "$route_file"', old: 'find src -path "*$api_route*" -name "*.ts" 2>/dev/null | head -1',
  },
  {
    id: 'form-file', files: ['agents/gsd-integration-checker.md'], from: 'form_file=$(', to: 'form_file=$(', local: true,
    post: 'echo "$form_file"', old: 'find src -name "*$form_component*" -name "*.tsx" 2>/dev/null | head -1',
  },
  {
    id: 'audit-files', files: agent('gsd-ui-auditor'), from: '# Find all frontend files',
    old: 'find src -name "*.tsx" -o -name "*.jsx" -o -name "*.css" -o -name "*.scss" 2>/dev/null',
  },
  {
    id: 'components', files: agent('gsd-ui-researcher'), from: 'grep -r "spacing', skip: 1, to: 'head -20',
    old: 'find src -name "*.tsx" -path "*/components/*" 2>/dev/null | head -20',
  },
  {
    id: 'components-and-ui', files: agent('gsd-ui-researcher'), from: 'grep -rn "spacing', skip: 1, to: 'head -20',
    old: 'find src -name "*.tsx" -path "*/components/*" -o -name "*.tsx" -path "*/ui/*" 2>/dev/null | head -20',
  },
  {
    id: 'styles', files: agent('gsd-ui-researcher'), from: 'grep -rn "spacing', skip: 1, to: 'head -10', after: 'head -20',
    old: 'find src -name "*.css" -o -name "*.scss" 2>/dev/null | head -10',
  },
  {
    id: 'probes', files: ['agents/gsd-verifier.md'], from: '# Probes', to: '| sort',
    old: "find scripts -path '*/tests/probe-*.sh' -type f 2>/dev/null | sort",
  },
  phaseRow('smart-discuss-context', ['gsd-core/references/autonomous-smart-discuss.md'], `find ${PHASES} -name "*-CONTEXT.md" 2>/dev/null`, { fence: '-CONTEXT.md' }),
  phaseRow('discuss-context', workflow('discuss-phase'), `find ${PHASES} -name "*-CONTEXT.md" 2>/dev/null`, { fence: '-CONTEXT.md' }),
  phaseRow('assumptions-context', workflow('discuss-phase-assumptions'), `find ${PHASES} -name "*-CONTEXT.md" 2>/dev/null`, { fence: '-CONTEXT.md' }),
  phaseRow('learnings', workflow('graduation'), `find ${PHASES} -name "*-LEARNINGS.md" | sort | tail -n "$GRADUATION_WINDOW"`, { fence: '-LEARNINGS.md' }),
  phaseRow('import-context', workflow('import'), 'find "${PLANNING_ROOT}/phases/" -name "*-CONTEXT.md" -o -name "CONTEXT.md" 2>/dev/null', { fence: 'CONTEXT.md' }),
  phaseRow('uat', workflow('verify-work'), `find ${PHASES} -name "*-UAT.md" -type f 2>/dev/null`, { fence: '-UAT.md' }),
  {
    id: 'test-directories', files: workflow('add-tests'), from: '# Find existing test directories', to: 'head -20',
    old: 'find . -type d -name "*test*" -o -name "*spec*" -o -name "*__tests__*" 2>/dev/null | head -20', drop: NODE_MODULES,
  },
  {
    id: 'test-files', files: workflow('add-tests'), from: '# Find existing test files', to: 'head -20',
    old: 'find . -type f \\( -name "*.test.*" -o -name "*.spec.*" -o -name "*Tests.fs" -o -name "*Test.fs" \\) 2>/dev/null | head -20', drop: NODE_MODULES,
  },
  {
    id: 'milestone-stats', files: workflow('complete-milestone'), from: 'git diff --stat FIRST_COMMIT', skip: 1, to: 'wc -l',
    // NUL-separated, for the same reason; the dependency tree stays out of the statistic.
    old: 'find . \\( -name "*.swift" -o -name "*.ts" -o -name "*.py" \\) -not -path "*/node_modules/*" -print0 | xargs -0 wc -l 2>/dev/null || true',
  },
  {
    id: 'quick-question', files: workflow('complete-milestone'), from: 'PLANNING_ROOT:?', skip: 1, to: 'QUICK_QUESTION=', fence: 'QUICK_QUESTION=',
    old: 'echo "QUICK_QUESTION=$([ -n "$(find "${PLANNING_ROOT}/quick/" -mindepth 1 -maxdepth 1 -type d 2>/dev/null)" ] && echo due || echo skip)"',
  },
  {
    id: 'xcodeproj-build', files: workflow('execute-phase/steps/post-merge-gate'), from: 'XCODEPROJ=$(', to: 'XCODEPROJ=$(', fence: '# Resolve build command',
    post: 'echo "$XCODEPROJ"', old: 'find . -maxdepth 2 -name "*.xcodeproj" -not -path "*/node_modules/*" 2>/dev/null | head -1',
  },
  {
    id: 'xcodeproj-test', files: workflow('execute-phase/steps/post-merge-gate'), from: 'XCODEPROJ=$(', to: 'XCODEPROJ=$(', fence: '# Resolve test command',
    post: 'echo "$XCODEPROJ"', old: 'find . -maxdepth 2 -name "*.xcodeproj" -not -path "*/node_modules/*" 2>/dev/null | head -1',
  },
  {
    id: 'py-compile', files: workflow('execute-phase/steps/post-merge-gate'), from: 'python -m py_compile', to: 'python -m py_compile',
    // The gate hands BUILD_CMD to a shell again, so the names are read back the same way: each must arrive as one word.
    post: 'eval "printf \'%s\\n\' ${BUILD_CMD#python -m py_compile }"',
    old: "find . -name '*.py' -not -path './.planning/*' -not -path './node_modules/*' | head -20",
  },
  {
    id: 'prior-verifications', files: workflow('execute-phase/steps/regression-gate'), from: 'PRIOR_VERIFICATIONS=', to: '|| :)',
    post: 'printf \'%s\\n\' "$PRIOR_VERIFICATIONS"',
    old: 'find -H "${PLANNING_ROOT}/phases" -mindepth 1 -maxdepth 1 -print0 2>/dev/null | while IFS= read -rd \'\' _d; do [ "$_d" -ef "$PHASE_DIR" ] || find -H "$_d" -name "*-VERIFICATION.md" 2>/dev/null; done',
  },
  {
    id: 'stale-tasks', files: workflow('health'), from: 'STALE_DIRS=$(', to: 'STALE_COUNT=$(',
    // Not the old `-mtime +1`, which started at 48 hours: the step says 24, so the data here is `-mmin +1440`.
    post: 'echo $STALE_COUNT', old: 'echo $( (find "$TASKS_DIR" -maxdepth 1 -type d -mmin +1440 2>/dev/null || true) | wc -l )',
  },
  {
    id: 'ingest-conventions', files: workflow('ingest-docs'), from: '# ADRs', fence: '# ADRs',
    // ADRs, PRDs, SPECs and generic docs: the union is de-duplicated by the reader, so compare the four lists as they come.
    // The shipped call named NNNN-*.md with `-regex '.*/[0-9]\{4\}-.*\.md'`. BSD find reads that as four digits;
    // GNU find's default regex type has no `\{4\}` and matched none. The four digits are what it named, so
    // the expectation spells them out and means the same with either find.
    old: [
      "find . -type f \\( -path '*/adr/*' -o -path '*/adrs/*' -o -name 'ADR-*.md' -o -path '*/[0-9][0-9][0-9][0-9]-*.md' \\) 2>/dev/null",
      "find . -type f \\( -path '*/prd/*' -o -path '*/prds/*' -o -name 'PRD-*.md' \\) 2>/dev/null",
      "find . -type f \\( -path '*/spec/*' -o -path '*/specs/*' -o -path '*/rfc/*' -o -path '*/rfcs/*' -o -name 'SPEC-*.md' -o -name 'RFC-*.md' \\) 2>/dev/null",
      "find . -type f -path '*/docs/*' -name '*.md' 2>/dev/null",
    ].join('\n'),
    replace: ['{SCAN_PATH}', '.'],
  },
  {
    id: 'milestone-phase-dirs', files: workflow('pr-branch'), from: 'MILESTONE_PHASE_DIRS=$(', to: 'MILESTONE_PHASE_DIRS=$(',
    post: 'printf \'%s\\n\' "$MILESTONE_PHASE_DIRS"',
    old: "find .planning/milestones -mindepth 1 -maxdepth 1 -type d -name '*-phases' -exec printf '%s/\\n' {} \\; 2>/dev/null",
  },
  {
    id: 'test-config', files: workflow('validate-phase'), from: 'pytest.ini', to: 'head -10',
    old: 'find . -name "pytest.ini" -o -name "jest.config.*" -o -name "vitest.config.*" -o -name "pyproject.toml" 2>/dev/null | head -10', drop: NODE_MODULES,
  },
  {
    id: 'test-inventory', files: workflow('validate-phase'), from: 'test_*',
    old: 'find . \\( -name "*.test.*" -o -name "*.spec.*" -o -name "test_*" \\) -not -path "*/node_modules/*" 2>/dev/null | head -40',
  },
];

/** The shipped snippet of `row` in `file`, ready to run. */
function shipped(row, file) {
  // `fence` pins the fence when `from` alone would match an earlier one; `above` takes what precedes the `from` line.
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const fences = shellFences(text).filter((f) => f.body.includes(row.fence ?? row.from));
  for (const fence of fences) {
    const lines = fence.body.split('\n');
    let at = lines.findIndex((line) => line.includes(row.from));
    if (row.after) at = lines.findIndex((line, i) => i > at && line.includes(row.after));
    if (at === -1) continue;
    const start = row.above ? 0 : at + (row.skip ?? 0);
    let end = row.to === undefined ? lines.length - 1 : lines.findIndex((line, i) => i >= start && line.includes(row.to));
    if (row.above) end = at - 1;
    if (end === -1) continue;
    let body = lines.slice(start, end + 1).join('\n');
    if (row.local) body = body.replace(/^\s*local /, '');
    if (row.replace) body = body.replaceAll(row.replace[0], row.replace[1]);
    return body;
  }
  throw new Error(`${file}: no shell fence holds the ${row.id} snippet`);
}

const PRESENT = [
  'package.json', 'pyproject.toml', 'requirements-dev.txt', 'pytest.ini', 'jest.config.js', 'my app/package.json',
  'src/components/Button.tsx', 'src/components/my card.tsx', 'src/ui/Dialog.tsx', 'src/styles/main.css',
  'src/styles/theme x.scss', 'src/legacy.jsx', 'src/app/api/users/route.ts', 'src/app/api/auth/login/route.ts',
  'src/pages/api/hello.ts', 'src/util.ts', 'tests/a.test.ts', 'tests/b two.spec.js', 'tests/test_one.py',
  'tests/eval_two.py', '__tests__/c.ts', 'specs/readme.md', 'FooTests.fs', 'App.swift', 'lib dir/mod.py',
  'promptfoo.yaml', 'eval.config.json', 'evals.jsonl', 'evals a.json', 'scripts/x/tests/probe-a.sh',
  'scripts/y z/tests/probe-b.sh', 'App.xcodeproj/project.pbxproj', 'docs/adr/0001-x.md', 'docs/private/ADR-2.md',
  'docs/prd/p.md', 'docs/PRD-a.md', 'docs/spec/s.md', 'docs/rfc/r 1.md', 'docs/guide.md', 'notes/0002-y.md',
  'node_modules/dep/package.json', 'node_modules/dep/a.test.js', 'node_modules/dep/i.ts', 'node_modules/dep/x.py',
  'node_modules/dep/X.xcodeproj/p',
  '.planning/phases/01-a/01-CONTEXT.md', '.planning/phases/01-a/CONTEXT.md', '.planning/phases/01-a/01-VERIFICATION.md',
  '.planning/phases/02 b/02-CONTEXT.md', '.planning/phases/02 b/02-VERIFICATION.md', '.planning/phases/02 b/02-LEARNINGS.md',
  '.planning/phases/01-a/01-LEARNINGS.md', '.planning/phases/02 b/02-UAT.md', '.planning/quick/q one/x.md',
  '.planning/milestones/v1.0-phases/x.md', '.planning/milestones/v2 x-phases/x.md', '.planning/milestones/other/x.md',
];
// The directories the snippets search exist, with nothing in them that any snippet matches.
const NONE = ['notes.txt', 'src/readme.txt', 'scripts/readme.txt', '.planning/phases/01-a/notes.txt', '.planning/quick/notes.txt', '.planning/milestones/notes.txt'];
const ABSENT = ['z.txt'];
const IGNORE = 'node_modules/\n.planning/\nevals.jsonl\ndocs/private/\n';
const STATES = { 'files present': PRESENT, 'directories without a match': NONE, 'directories absent': ABSENT };
const HOUR = 60 * 60 * 1000;

function makeTree(dir, files, repo) {
  for (const file of files) {
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    // A snippet's `node` runs here, and with a `--require` in NODE_OPTIONS it parses the folder's package.json.
    fs.writeFileSync(path.join(dir, file), path.basename(file) === 'package.json' ? '{}\n' : `${file}\n`);
  }
  fs.writeFileSync(path.join(dir, '.gitignore'), IGNORE);
  if (files === PRESENT) {
    for (const [name, age] of [['fresh', 1], ['old', 72], ['old two', 72]]) {
      const task = path.join(dir, '.planning', 'tasks', name);
      fs.mkdirSync(task, { recursive: true });
      // A directory is listed for the files in it, so each holds one; the age is set afterwards.
      fs.writeFileSync(path.join(task, 'log'), 'x');
      const when = new Date(Date.now() - age * HOUR);
      fs.utimesSync(task, when, when);
    }
  }
  if (!repo) return;
  requireExited(runGit(['init', '-q'], { cwd: dir }), 'git init');
  requireExited(runGit(['add', '--', '.gitignore'], { cwd: dir }), 'git add');
}

const PRELUDE = [
  'PLANNING_ROOT="$PWD/.planning"', 'PHASE_DIR="$PLANNING_ROOT/phases/01-a"', 'GRADUATION_WINDOW=5',
  'TASKS_DIR="$PLANNING_ROOT/tasks"', "component='card'", "api_route='api/users'", "form_component='Button'",
].join('\n');

/** The id `runAll` prints last: without it the shell did not reach the end of its script. */
const END = 'end of script';

/**
 * Runs `bodies` (id to shell text), each in its own subshell, and returns id to its sorted output lines.
 * The script goes in on stdin: as an argument, Git Bash on Windows cut it after 8191 characters.
 * `eval "$(cat)"` reads all of it before anything runs. A parse error then ends the `eval`, so the
 * end marker is missing; `zsh -s` would go on after one and could look like a complete run.
 */
function runAll(shell, cwd, bodies, refuseFind, env = {}) {
  const script = [
    'printf \'@@PWD %s\\n\' "$PWD"',
    refuseFind ? 'find() { echo "find is refused in this shell" >&2; return 126; }' : '',
    ...bodies.map(([id, body]) => `printf '\\n@@%s\\n' '${id}'\n(\n${PRELUDE}\n${body}\n) </dev/null`),
    `printf '\\n@@%s\\n' '${END}'\n`,
  ].join('\n');
  const args = [...(shell === 'zsh' ? ['-f'] : []), '-c', 'eval "$(cat)"'];
  const result = runShell(shell, args, { cwd, input: script, env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(cwd), ...env } });
  requireExited(result, shell);
  const out = new Map();
  let id;
  // Paths count from the folder as this shell names it: the next shell may print another name for the same folder.
  const [first, ...rest] = result.stdout.split('\n');
  assert.match(first, /^@@PWD ./, `${shell}: the first line names the folder; exit ${result.exitCode}\n${result.stderr}`);
  const here = `${first.slice('@@PWD '.length).trimEnd()}/`;
  for (const line of rest.map((text) => text.replaceAll(here, '<here>/'))) {
    if (line.startsWith('@@')) out.set(id = line.slice(2), []);
    else if (line.trim() && id) out.get(id).push(line.trim().replace(/^\.\//, '').replace(/\/{2,}/g, '/').replace(/^(\d+)\s+(?:\.\/)?/, '$1 '));
  }
  const missing = [...bodies.map(([id]) => id), END].filter((id) => !out.has(id));
  assert.ok(missing.length === 0, `${shell}: no output section for ${missing.join(', ')}; exit ${result.exitCode}\n${result.stderr}`);
  for (const lines of out.values()) lines.sort();
  return { out, stderr: result.stderr };
}

describe('#7473: shipped snippets list, without find, what their find call listed', { skip: !SHELLS.includes('bash') && 'needs bash' }, () => {
  let base;
  before(() => { base = createTempDir('gsd-7473-find-'); });
  after(() => cleanup(base));

  for (const [state, files] of Object.entries(STATES)) {
    for (const repo of [true, false]) {
      const where = `${state}, ${repo ? 'inside' : 'outside'} a git repository`;
      test(where, async (t) => {
        const dir = path.join(base, `${Object.keys(STATES).indexOf(state)}${repo ? 'r' : 'p'}`);
        fs.mkdirSync(dir);
        makeTree(dir, files, repo);
        const expected = runAll('bash', dir, ROWS.map((row) => [row.id, row.old]), false).out;
        if (files === PRESENT) {
          const empty = ROWS.filter((row) => expected.get(row.id).length === 0).map((row) => row.id);
          assert.deepEqual(empty, [], 'every old call lists something in the full tree, so no comparison is vacuous');
        }
        for (const shell of SHELLS) {
          await t.test(shell, async (s) => {
            const bodies = ROWS.flatMap((row) => row.files.map((file) => [
              `${row.id} ${file}`,
              `${shipped(row, file)}\n${row.post ?? ''}`,
            ]));
            const { out, stderr } = runAll(shell, dir, bodies, true);
            for (const row of ROWS) {
              for (const file of row.files) {
                await s.test(`${row.id} (${file})`, () => {
                  const want = expected.get(row.id).filter((line) => !(row.drop && row.drop.test(line)));
                  assert.deepEqual(out.get(`${row.id} ${file}`).filter(Boolean), want, stderr);
                });
              }
            }
          });
        }
      });
    }
  }

  // Git Bash shells that run at one time share one `/tmp`, taken from the first one's temp folder. So two runs in one
  // folder can print two names for it. A link gives the folder two names on every platform.
  test('two runs in one folder compare equal when their shells name it differently', (t) => {
    const dir = createTempDir('gsd-7473-names-');
    t.after(() => cleanup(dir));
    const real = path.join(dir, 'real');
    const link = path.join(dir, 'link');
    fs.mkdirSync(real);
    fs.symlinkSync(real, link, 'dir');
    const list = (cwd) => runAll('bash', cwd, [['list', 'echo "$PLANNING_ROOT/a b.md"; echo "2 $PWD/c.md"']], true, { PWD: cwd }).out.get('list');
    assert.deepEqual(list(link), list(real));
    assert.deepEqual(list(real), ['2 <here>/c.md', '<here>/.planning/a b.md'], 'an absolute path stays apart from a relative one');
  });

  /** A temp tree holding `files`, a git repository, removed when the test ends. */
  function repoTree(t, files) {
    const dir = createTempDir('gsd-7473-tree-');
    t.after(() => cleanup(dir));
    for (const file of files) {
      fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), `${file}\n`);
    }
    requireExited(runGit(['init', '-q'], { cwd: dir }), 'git init');
    return dir;
  }

  for (const shell of SHELLS) {
    test(`${shell}: the ingest scan takes its path literally and lists no file behind a link`, (t) => {
      const dir = repoTree(t, ['my docs/adr/a.md', 'docs[1]/adr/b.md', 'docs1/adr/c.md', "it's/adr/q.md", 'outside/adr/o.md']);
      fs.symlinkSync(path.join(dir, 'outside', 'adr', 'o.md'), path.join(dir, 'docs[1]', 'adr', 'link.md'));
      fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'docs[1]', 'linked'), 'dir');
      requireExited(runGit(['add', '-A'], { cwd: dir }), 'git add');
      const body = snippet('gsd-core/workflows/ingest-docs.md', { from: '# ADRs' });
      // As the step says: single quotes kept, a quote inside the path written as '\''.
      const scan = (scanPath) => {
        const filled = body.replaceAll('{SCAN_PATH}', () => scanPath.replaceAll("'", "'\\''"));
        return runAll(shell, dir, [['scan', filled]], true).out.get('scan');
      };
      assert.deepEqual(scan('my docs'), ['my docs/adr/a.md']);
      assert.deepEqual(scan('docs[1]'), ['docs[1]/adr/b.md']);
      assert.deepEqual(scan("it's"), ["it's/adr/q.md"]);
    });

    for (const route of ['api/users', '/api/users']) {
      test(`${shell}: the route lookup finds src/api/users.ts for ${route}`, (t) => {
        const body = snippet('agents/gsd-integration-checker.md', { from: 'route_file=$(', to: 'route_file=$(' }).replace(/^\s*local /, '');
        for (const file of ['src/api/users.ts', 'src/app/api/users.ts']) {
          const dir = repoTree(t, [file]);
          const { out } = runAll(shell, dir, [['route', `api_route='${route}'\n${body}\necho "$route_file"`]], true);
          assert.deepEqual(out.get('route'), [file]);
        }
        const other = repoTree(t, ['src-old/api/users.ts', 'src/myapi/users.ts', 'src/app/myapi/users.ts']);
        const { out } = runAll(shell, other, [['route', `api_route='${route}'\n${body}\necho "$route_file"`]], true);
        assert.deepEqual(out.get('route'), [], 'no sibling of src/ and no name that only ends like the route');
      });
    }

    /** A repository with a nested one, a tracked file deleted from disk and a tracked link. */
    function listingTree(t) {
      const dir = repoTree(t, ['src/a.tsx', 'src/gone.tsx', 'src/nested/b.tsx']);
      requireExited(runGit(['init', '-q'], { cwd: path.join(dir, 'src', 'nested') }), 'git init (nested)');
      fs.symlinkSync(path.join(dir, 'src', 'a.tsx'), path.join(dir, 'src', 'link.tsx'));
      requireExited(runGit(['add', '--', 'src/a.tsx', 'src/gone.tsx', 'src/link.tsx'], { cwd: dir }), 'git add');
      fs.unlinkSync(path.join(dir, 'src', 'gone.tsx'));
      return dir;
    }
    const auditList = () => shipped(ROWS.find((row) => row.id === 'audit-files'), 'agents/gsd-ui-auditor.md');
    const LISTED = ['src/a.tsx', 'src/nested/b.tsx'];

    test(`${shell}: a listing enters a nested repository and names no deleted file and no link`, (t) => {
      const { out, stderr } = runAll(shell, listingTree(t), [['list', auditList()]], true);
      assert.deepEqual(out.get('list'), LISTED, stderr);
    });

    test(`${shell}: a listing carries no colour codes under color.ui=always`, (t) => {
      const dir = listingTree(t);
      const config = path.join(dir, 'gitconfig');
      fs.writeFileSync(config, '[color]\n\tui = always\n');
      const { out, stderr } = runAll(shell, dir, [['list', auditList()]], true, { GIT_CONFIG_GLOBAL: config });
      assert.deepEqual(out.get('list'), LISTED, stderr);
    });

    // Windows has no file name with a double quote in it.
    test(`${shell}: a Python file git quotes in its output is compiled by its own name`, { skip: process.platform === 'win32' }, (t) => {
      // A name with a newline reads as two paths that do not exist: the gate drops both.
      const dir = repoTree(t, ['a.py', 'q"x.py', 'new\nline.py']);
      const gate = snippet('gsd-core/workflows/execute-phase/steps/post-merge-gate.md', { from: 'python -m py_compile', to: 'python -m py_compile' });
      const { out, stderr } = runAll(shell, dir, [['gate', `${gate}\neval "printf '%s\\n' \${BUILD_CMD#python -m py_compile }"`]], true);
      assert.deepEqual(out.get('gate'), ['a.py', 'q"x.py'], stderr);
    });

    test(`${shell}: the ingest path check runs nothing that is written in a path`, (t) => {
      const dir = repoTree(t, ['a.md']);
      const body = snippet('gsd-core/workflows/ingest-docs.md', { from: "SCAN_PATH='{SCAN_PATH}'" })
        .replaceAll('{SCAN_PATH}', () => '$(touch scanned)')
        .replaceAll('{MANIFEST_PATH}', () => '`touch manifested`');
      const { out } = runAll(shell, dir, [['check', body]], true);
      assert.deepEqual(out.get('check'), ['MANIFEST_NOT_FOUND', 'PATH_NOT_FOUND']);
      assert.ok(!fs.existsSync(path.join(dir, 'scanned')) && !fs.existsSync(path.join(dir, 'manifested')));
    });

    test(`${shell}: a root file named like an option reaches the compile and count commands as a path`, (t) => {
      const dir = repoTree(t, ['-x.py', 'a.py']);
      const gate = snippet('gsd-core/workflows/execute-phase/steps/post-merge-gate.md', { from: 'python -m py_compile', to: 'python -m py_compile' });
      const stats = snippet('gsd-core/workflows/complete-milestone.md', { from: 'git diff --stat FIRST_COMMIT', to: 'wc -l' })
        .split('\n').slice(1).join('\n');
      const { out, stderr } = runAll(shell, dir, [
        ['gate', `${gate}\neval "printf '%s\\n' \${BUILD_CMD#python -m py_compile }"`],
        ['stats', stats],
      ], true);
      // runAll drops the leading `./`; what matters is that both names are listed and counted.
      assert.deepEqual(out.get('gate'), ['-x.py', 'a.py'], stderr);
      assert.ok(out.get('stats').some((line) => line.endsWith('-x.py')), stderr);
      assert.ok(out.get('stats').some((line) => line.endsWith('total')), stderr);
    });

    test(`${shell}: an ignored probe is listed`, (t) => {
      const dir = repoTree(t, ['scripts/local/tests/probe-x.sh', 'scripts/node_modules/dep/tests/probe-y.sh']);
      fs.writeFileSync(path.join(dir, '.gitignore'), 'scripts/local/\n');
      const body = snippet('agents/gsd-verifier.md', { from: '# Probes', to: '| sort' });
      assert.deepEqual(runAll(shell, dir, [['probes', body]], true).out.get('probes'), ['scripts/local/tests/probe-x.sh']);
    });

    test(`${shell}: a task directory counts as stale one minute over 24 hours and not one minute under`, (t) => {
      const body = snippet('gsd-core/workflows/health.md', { from: 'STALE_DIRS=$(', to: 'STALE_COUNT=$(' });
      const count = (minutes) => {
        const dir = createTempDir('gsd-7473-stale-');
        t.after(() => cleanup(dir));
        const task = path.join(dir, 'tasks', 'one');
        fs.mkdirSync(task, { recursive: true });
        const when = new Date(Date.now() - minutes * 60 * 1000);
        fs.utimesSync(task, when, when);
        const { out } = runAll(shell, dir, [['count', `TASKS_DIR="$PWD/tasks"\n${body}\necho $STALE_COUNT`]], true);
        return out.get('count');
      };
      assert.deepEqual(count(24 * 60 - 1), ['0']);
      assert.deepEqual(count(24 * 60 + 1), ['1']);
    });

    test(`${shell}: the stale report names the stale task directories only, and no command that removes them all`, (t) => {
      const dir = createTempDir('gsd-7473-report-');
      t.after(() => cleanup(dir));
      for (const [name, hours] of [['live one', 1], ['dead one', 72]]) {
        const task = path.join(dir, '.claude', 'tasks', name);
        fs.mkdirSync(task, { recursive: true });
        const when = new Date(Date.now() - hours * HOUR);
        fs.utimesSync(task, when, when);
      }
      const body = snippet('gsd-core/workflows/health.md', { from: 'TASKS_DIR=' });
      const { out } = runAll(shell, dir, [['report', `HOME="$PWD"\n${body}`]], true);
      const report = out.get('report').join('\n');
      assert.ok(report.includes('.claude/tasks/dead one'), report);
      assert.ok(!report.includes('live one'), report);
      assert.ok(!report.includes('rm -rf'), report);
    });

    test(`${shell}: the phase archive moves the directories the old command moved, hidden ones too, and no file or link`, (t) => {
      const body = snippet('gsd-core/workflows/new-milestone/steps/reset-phase-safety.md', { from: 'mkdir -p "${phase_archive_path}"' });
      const old = 'mkdir -p "${phase_archive_path}"\nfind "${phases_dir}" -mindepth 1 -maxdepth 1 -type d -exec mv {} "${phase_archive_path}/" \\;';
      const run = (name, script, refuse) => {
        const dir = createTempDir(`gsd-7473-reset-${name}-`);
        t.after(() => cleanup(dir));
        for (const file of ['phases/01-a/x', 'phases/02 b/x', 'phases/.hidden/x', 'phases/notes.md', 'outside/x']) {
          fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
          fs.writeFileSync(path.join(dir, file), 'x');
        }
        fs.symlinkSync(path.join(dir, 'outside'), path.join(dir, 'phases', 'linked'), 'dir');
        const { stderr } = runAll(shell, dir, [['run', `phases_dir="$PWD/phases"\nphase_archive_path="$PWD/archive"\n${script}`]], refuse);
        const list = (sub) => fs.readdirSync(path.join(dir, sub)).sort();
        return { left: list('phases'), moved: list('archive'), stderr };
      };
      const want = run('old', old, false);
      const got = run('new', body, true);
      assert.deepEqual(got.moved, want.moved, got.stderr);
      assert.deepEqual(got.left, want.left);
    });

    test(`${shell}: the phase archive with no phases directory path moves nothing`, (t) => {
      const body = snippet('gsd-core/workflows/new-milestone/steps/reset-phase-safety.md', { from: 'mkdir -p "${phase_archive_path}"' });
      const dir = createTempDir('gsd-7473-reset-unset-');
      t.after(() => cleanup(dir));
      // `echo` stands in for mv: a glob built from an empty path would name the file system root.
      runAll(shell, dir, [['run', `mv() { echo "$@" >> "$PWD/moves"; }\nphases_dir=''\nphase_archive_path="$PWD/archive"\n${body}`]], true);
      assert.ok(!fs.existsSync(path.join(dir, 'moves')), 'nothing is moved');
    });

    for (const [name, seeds, code] of [['a seed with the drawn id', ['SEED-260101-abc-old slug.md'], 1], ['no seed with the drawn id', ['SEED-260101-abd-x.md'], 0], ['no seeds directory', null, 0]]) {
      test(`${shell}: the new-seed id guard with ${name} exits ${code}`, (t) => {
        const dir = createTempDir('gsd-7473-seed-');
        t.after(() => cleanup(dir));
        if (seeds) {
          fs.mkdirSync(path.join(dir, '.planning', 'seeds'), { recursive: true });
          for (const seed of seeds) fs.writeFileSync(path.join(dir, '.planning', 'seeds', seed), 'x');
        }
        const body = snippet('gsd-core/workflows/plant-seed.md', { from: 'SEED_DATE=$(' });
        const script = [
          'find() { echo "find is refused in this shell" >&2; return 126; }',
          'date() { echo 260101; }',
          'tr() { printf abc; }',
          body,
        ].join('\n');
        const result = runShell(shell, shell === 'zsh' ? ['-f', '-c', script] : ['-c', script], { cwd: dir });
        requireExited(result, shell);
        assert.equal(result.exitCode, code, result.stderr);
      });
    }
  }
});
