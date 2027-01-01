// #7974: the inline chain and the runner script use one rule to find Node.js.
//
// The chain is the text the builder writes and the runner is hooks/gsd-node-runner.sh: each shell runs both.

const { describe, test } = require('node:test');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { findExecutable, skipIfNoShell } = require('./helpers/bash-probe.cjs');
const fc = require('./helpers/fast-check-setup.cjs');

const hooksSurface = require('../gsd-core/bin/lib/runtime-hooks-surface.cjs');

const REPO_ROOT = path.join(__dirname, '..');
// With `/`: bash searches PATH for a sourced name that has no `/`.
const RUNNER = path.join(REPO_ROOT, 'hooks', 'gsd-node-runner.sh').replace(/\\/g, '/');
const POSIX_ONLY = process.platform === 'win32' ? 'POSIX shell execution lane' : false;

/** A temporary tree of stand-in Node.js programs. None of them runs: both forms only select one. */
function nodeTree(t) {
  const root = createTempDir('gsd7974-tree');
  t.after(() => cleanup(root));
  const node = (...parts) => {
    const file = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\n');
    fs.chmodSync(file, 0o755);
    return file;
  };
  const cwd = path.join(root, 'cwd');
  // Programs below the start folder. None of them may be selected. `PATH` and `D:/n/node` are baked paths of rows.
  for (const relative of [['node'], ['rel', 'node'], ['a:node'], ['~', 'bin', 'node'], ['-n', 'node'], ['PATH'], ['D:', 'n', 'node']]) {
    node('cwd', ...relative);
  }
  const abs = node('abs', 'node');
  const spaced = node('abs dir', 'node');
  const newline = node('nl\nx', 'node');
  const quoted = node('q"$x', 'node');
  const volta = node('home-volta', '.volta', 'bin', 'node');
  const mise = node('home-mise', '.local', 'share', 'mise', 'shims', 'node');
  fs.mkdirSync(path.join(root, 'folder', 'node'), { recursive: true });
  fs.chmodSync(node('noexec', 'node'), 0o644);
  return {
    root, cwd, abs, spaced, newline, quoted, volta, mise,
    homeVolta: path.join(root, 'home-volta'),
    homeMise: path.join(root, 'home-mise'),
    none: path.join(root, 'none'),
  };
}

/** Run `script` in one shell. `searchPath` or `home` of null takes the variable out of the shell. */
function runShell(shell, tree, script, { searchPath, home, extra }) {
  // The shell itself empties or removes a variable.
  const prelude = [searchPath === null ? 'unset PATH; ' : '', home === null ? 'unset HOME; ' : '', home === '' ? "HOME=''; " : ''].join('');
  const env = isolatedEnv({ home: home || tree.none, path: searchPath ?? '', override: extra });
  const [flag = '-c', ...rest] = [...shell.flags, ...(shell.flags.length > 0 ? ['-c'] : [])];
  return runHook(flag, [...rest, `${prelude}${script}`], { interpreter: shell.program, cwd: tree.cwd, env });
}

/** Stands between the two answers. It has no backslash, which the argument rules of Windows can change. */
const END_OF_CHAIN = '=end-of-chain=';

/** What the chain of the real builder and the real runner script select in one shell. */
function selections(shell, tree, { baked, searchPath, home }) {
  const chain = hooksSurface.buildNodeRunnerChainToken({ execPath: baked });
  // The runner is sourced last: it prints its answer and ends the shell.
  const script = `printf '%s${END_OF_CHAIN}' ${chain}; set -- --resolve-only "$GSD_T_BAKED" hook.js; . "$GSD_T_RUNNER"`;
  const result = runShell(shell, tree, script, { searchPath, home, extra: { GSD_T_BAKED: baked, GSD_T_RUNNER: RUNNER } });
  const parts = result.stdout.split(END_OF_CHAIN);
  assert.equal(parts.length, 2, `${shell.label}: the chain did not finish: ${result.stderr}`);
  return { chain: parts[0], runner: parts[1].replace(/\n$/, '') };
}

/** [case, PATH, HOME, baked path, the selected program; undefined where a system path of the host decides] */
function rowsOf(tree) {
  const { root, abs, none, volta, mise, homeVolta, homeMise, spaced, newline, quoted } = tree;
  const absDir = path.dirname(abs);
  const absent = path.join(none, 'node');
  const folder = path.join(root, 'folder');
  return [
    ['a relative entry first', `rel:${absDir}`, none, absent, abs],
    ['`.` first', `.:${absDir}`, none, absent, abs],
    ['an empty first entry', `:${absDir}`, none, absent, abs],
    ['an empty last entry', `${none}:`, homeVolta, absent, volta],
    ['only `:`', ':', homeVolta, absent, volta],
    ['an entry `-n`', `-n:${absDir}`, none, absent, abs],
    ['an entry `~/bin`', `~/bin:${absDir}`, none, absent, abs],
    ['only in volta', none, homeVolta, absent, volta],
    ['only in mise', none, homeMise, absent, mise],
    // No home and no PATH entry: a system path of the host, or nothing.
    ['HOME empty', none, '', absent, undefined],
    ['HOME absent', none, null, absent, undefined],
    ['a folder named node', `${folder}:${absDir}`, none, absent, abs],
    ['a file that is not executable', `${path.join(root, 'noexec')}:${absDir}`, none, absent, abs],
    ['an entry with a space', path.dirname(spaced), none, absent, spaced],
    ['an entry with a newline', path.dirname(newline), none, absent, newline],
    ['an entry with a quote and `$`', path.dirname(quoted), none, absent, quoted],
    ['an entry with `*`', `${none}/*:${absDir}`, none, absent, abs],
    ['an entry that ends in `/`', `${absDir}/`, none, absent, `${absDir}//node`],
    ['PATH absent', null, homeVolta, absent, volta],
    ['the baked path is there, and PATH holds another node', absDir, none, spaced, spaced],
    ['the baked path is relative', absDir, none, './node', abs],
    ['the baked path is a bare name', absDir, none, 'node', abs],
    ['the baked path is the word PATH', absDir, none, 'PATH', abs],
    ['the baked path is drive-relative', absDir, none, 'a:node', abs],
    ['the baked path is a drive path below the start folder', absDir, none, 'D:/n/node', abs],
    ['the baked path is a folder', absDir, none, path.join(folder, 'node'), abs],
  ];
}

const SHELLS = [
  { label: 'sh', name: 'sh', flags: [], required: true },
  { label: 'bash', name: 'bash', flags: [], required: true },
  { label: 'bash --posix', name: 'bash', flags: ['--posix'], required: true },
  { label: 'zsh', name: 'zsh', flags: [] },
  { label: 'dash', name: 'dash', flags: [] },
  { label: 'ksh', name: 'ksh', flags: [] },
];

describe('#7974 one rule to find Node.js for a hook, run in real shells because the rule is shell text', () => {
  test('Git Bash: a good drive-letter baked path wins over a node in PATH, in the chain and the runner',
    { skip: process.platform === 'win32' ? false : 'win32 only: the baked path has a drive letter' }, (t) => {
      const root = createTempDir('gsd7974-win');
      t.after(() => cleanup(root));
      const stubs = path.join(root, 'stubs');
      fs.mkdirSync(stubs);
      fs.writeFileSync(path.join(stubs, 'node'), '#!/bin/sh\n');
      // The builder writes the stable path of a version manager, so the runner gets that path too.
      const baked = hooksSurface.normalizeNodePath(process.execPath).replace(/\\/g, '/');
      const got = selections({ label: 'Git Bash', program: 'bash', flags: [] }, { cwd: root, none: path.join(root, 'none') },
        { baked, searchPath: `${stubs}${path.delimiter}${process.env.PATH}`, home: path.join(root, 'none') });
      assert.deepStrictEqual(got, { chain: baked, runner: baked });
    });

  for (const spec of SHELLS) {
    /** Skip an optional shell that is absent; a required one has to be there. */
    const shellFor = (t) => {
      if (!spec.required && skipIfNoShell(t, spec.name)) return null;
      const program = findExecutable(spec.name);
      assert.ok(program, `${spec.name} is missing`);
      return { ...spec, program };
    };

    test(`${spec.label}: the chain and the runner select the same program`, { skip: POSIX_ONLY }, (t) => {
      const shell = shellFor(t);
      if (!shell) return;
      const tree = nodeTree(t);
      for (const [label, searchPath, home, baked, expected] of rowsOf(tree)) {
        const got = selections(shell, tree, { baked, searchPath, home });
        assert.equal(got.chain, got.runner, label);
        if (expected !== undefined) assert.equal(got.chain, expected, label);
      }
    });

    test(`${spec.label}: property: a generated PATH gives the chain and the runner the same program`, { skip: POSIX_ONLY }, (t) => {
      const shell = shellFor(t);
      if (!shell) return;
      const tree = nodeTree(t);
      const good = new Map([tree.abs, tree.spaced, tree.newline, tree.quoted].map((file) => [path.dirname(file), file]));
      const entry = fc.constantFrom(...good.keys(), '', '.', 'rel', '-n', '~/bin', tree.none, `${tree.none}/*`,
        path.join(tree.root, 'folder'), path.join(tree.root, 'noexec'));
      fc.assert(fc.property(fc.array(entry, { maxLength: 6 }), (entries) => {
        // With no good entry, the volta shim below HOME is the first candidate that is there.
        const expected = good.get(entries.find((dir) => good.has(dir))) ?? tree.volta;
        const got = selections(shell, tree, { baked: path.join(tree.none, 'node'), searchPath: entries.join(':'), home: tree.homeVolta });
        assert.equal(got.chain, got.runner);
        assert.equal(got.chain, expected);
      }), { numRuns: 30 });
    });

    test(`${spec.label}: the chain does not walk PATH when the baked path is good`, { skip: POSIX_ONLY }, (t) => {
      const shell = shellFor(t);
      if (!shell) return;
      const tree = nodeTree(t);
      const log = path.join(tree.root, 'printed');
      // The chain prints a candidate with printf only when it takes it: the walk prints the entry that it takes.
      const printed = (baked) => {
        fs.writeFileSync(log, '');
        const chain = hooksSurface.buildNodeRunnerChainToken({ execPath: baked });
        const script = `printf() { echo "$2" >> "$GSD_T_LOG"; echo "$2"; }; : ${chain}`;
        runShell(shell, tree, script, { searchPath: path.dirname(tree.abs), home: tree.none, extra: { GSD_T_LOG: log } });
        return fs.readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean);
      };
      assert.deepStrictEqual(printed(tree.spaced), [tree.spaced]);
      // The walk and then the chain: this shows that the record sees a walk.
      assert.deepStrictEqual(printed(path.join(tree.none, 'node')), [tree.abs, tree.abs]);
    });
  }
});
