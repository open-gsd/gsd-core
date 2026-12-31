'use strict';

// #7892: the command line of scripts/slurm-adapter.cjs.
//
// These tests need a real process. The promise is that a refusal comes before the
// job process starts, so each test starts the real script with a stand-in for
// sbatch and looks at what the stand-in did (TESTING-STANDARDS.md, "In-process
// CLI tests: the rules"). The parser and the pure helpers are tested in
// slurm-adapter.test.cjs.

const { before, describe, test } = require('node:test');
const { cleanup } = require('./helpers.cjs'); // #4020: fixture-tree removal
const { installRuntimeFixture } = require('./helpers/install-shared.cjs');
const { runHook } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

// #7875: each install has the program; the path in a checkout is a wrapper with the same command line.
const PROGRAMS = [
    path.join(__dirname, '..', 'scripts', 'slurm-adapter.cjs'),
    path.join(__dirname, '..', 'gsd-core', 'bin', 'slurm-adapter.cjs'),
];
let adapterPath;
const FRAGMENT = path.join(__dirname, '..', 'capabilities', 'external-job', 'fragments', 'execute-wave-post.md');
const REQUIRED = { plan: '3.1', phase: '3', expected: 'out.txt', verify: 'true' };
const SUBMIT_FLAGS = ['plan', 'phase', 'expected', 'verify', 'resume', 'ws'];

/**
 * A temporary project with a stand-in for sbatch: a node script that leaves a
 * marker file and prints a job id.
 */
function project(t, config) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-slurm-cli-'));
    t.after(() => cleanup(root));
    fs.mkdirSync(path.join(root, '.planning'));
    fs.writeFileSync(path.join(root, '.planning', 'config.json'), JSON.stringify(config || {}));
    const stub = path.join(root, 'sbatch-stub.cjs');
    const marker = path.join(root, 'ran');
    fs.writeFileSync(stub, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1');\nconsole.log('777');\n`);
    const manifestFile = path.join(root, '.planning', 'async-jobs', '777.json');
    return {
        root,
        command: [process.execPath, stub],
        marker,
        ran: () => fs.existsSync(marker),
        manifestFile,
        manifest: () => JSON.parse(fs.readFileSync(manifestFile, 'utf8')),
    };
}

function adapter(p, argv, { cwd = p.root, env = {}, nodeArgs = [] } = {}) {
    const result = runNode([...nodeArgs, adapterPath, ...argv], { cwd, env: isolatedEnv({ home: p.root, override: env }) });
    requireExited(result, 'slurm-adapter');
    return result;
}

function flagArgs(flags) {
    return Object.entries(flags).flatMap(([name, v]) => ['--' + name, v]);
}

function submit(p, flags, { extra = [], jobArgs = [], ...options } = {}) {
    return adapter(p, ['submit', ...flagArgs(flags), ...extra, '--', ...p.command, ...jobArgs], options);
}

function accepted(p, result) {
    assert.strictEqual(result.exitCode, 0, result.stderr);
    return p.manifest();
}

function refused(p, result, named) {
    assert.strictEqual(result.exitCode, 1, result.stderr);
    assert.ok(result.stderr.includes(named), `stderr must name ${named}: ${result.stderr}`);
    assert.strictEqual(p.ran(), false, 'the job must not start');
    assert.strictEqual(fs.existsSync(p.manifestFile), false, 'no manifest');
}

for (const program of PROGRAMS) {
describe(`${path.relative(path.join(__dirname, '..'), program)} as a real process, because a refusal must come before the job process starts (#7892)`, () => {
    before(() => { adapterPath = program; });

    for (const [label, config, env, expected] of [
        ['codex by config', { runtime: 'codex' }, {}, '$gsd-execute-phase 3'],
        ['codex by GSD_RUNTIME', {}, { GSD_RUNTIME: 'codex' }, '$gsd-execute-phase 3'],
        ['no runtime set', {}, {}, '/gsd-execute-phase 3'],
        ['kimi', { runtime: 'kimi' }, {}, '/skill:gsd-execute-phase 3'],
    ]) {
        test(`submit: the default resume command has the form of the runtime (${label}) (#7892)`, (t) => {
            const p = project(t, config);
            assert.strictEqual(accepted(p, submit(p, REQUIRED, { env })).resume_command, expected);
        });
    }

    test('submit: the default resume command takes the form of the install marker when nothing else names a runtime (#7892)', (t) => {
        const p = project(t);
        // The source tree has no `gsd-core/.gsd-runtime`: the preload sets what the adapter would read from it.
        const preload = path.join(p.root, 'marker-preload.cjs');
        const runtimeSlash = path.join(__dirname, '..', 'gsd-core', 'bin', 'lib', 'runtime-slash.cjs');
        fs.writeFileSync(preload, `require(${JSON.stringify(runtimeSlash)})._setInstallRuntimeMarkerForTests('codex');\n`);
        const manifest = accepted(p, submit(p, REQUIRED, { nodeArgs: ['--require', preload] }));
        assert.strictEqual(manifest.resume_command, '$gsd-execute-phase 3');
    });

    test('submit: started in a subfolder, the default resume command follows the project config (#7892)', (t) => {
        const p = project(t, { runtime: 'codex' });
        const cwd = path.join(p.root, 'a', 'b');
        fs.mkdirSync(cwd, { recursive: true });
        assert.strictEqual(accepted(p, submit(p, REQUIRED, { cwd })).resume_command, '$gsd-execute-phase 3');
    });

    test('submit: a given --resume is stored unchanged', (t) => {
        const p = project(t);
        assert.strictEqual(accepted(p, submit(p, { ...REQUIRED, resume: 'echo x' })).resume_command, 'echo x');
    });

    for (const flag of SUBMIT_FLAGS) {
        const others = { ...REQUIRED };
        delete others[flag];
        for (const [label, argv] of [
            ['another flag', (command) => ['--' + flag, ...flagArgs(others), '--', ...command]],
            ['`--`', (command) => [...flagArgs(others), '--' + flag, '--', ...command]],
            ['an empty word', (command) => [...flagArgs(others), '--' + flag, '', '--', ...command]],
        ]) {
            test(`submit: --${flag} followed by ${label} stops before the job (#7892)`, (t) => {
                const p = project(t);
                refused(p, adapter(p, ['submit', ...argv(p.command)]), `Missing value for --${flag}`);
            });
        }
    }

    for (const [label, extra, named] of [
        ['a misspelled flag', ['--reusme', 'x'], '--reusme'],
        ['the --flag=value form', ['--verify=v'], '--verify=v'],
        ['a repeated flag', ['--verify', 'w'], '--verify given more than once'],
        ['a stray word', ['stray'], 'stray'],
    ]) {
        test(`submit: ${label} stops before the job (#7892)`, (t) => {
            const p = project(t);
            refused(p, submit(p, REQUIRED, { extra }), named);
        });
    }

    test('submit: values with one dash, with an inner ` --` word and with backslashes are stored unchanged', (t) => {
        const p = project(t);
        const manifest = accepted(p, submit(p, {
            ...REQUIRED,
            verify: 'python -m v.py --all 1',
            resume: '-x',
            expected: 'C:\\jobs\\out.txt',
        }));
        assert.strictEqual(manifest.verification_command, 'python -m v.py --all 1');
        assert.strictEqual(manifest.resume_command, '-x');
        assert.deepStrictEqual(manifest.expected_artifacts, ['C:\\jobs\\out.txt']);
    });

    test('submit: a --verify command with `$(…)`, a variable, backticks and a single quote is stored unchanged', (t) => {
        const p = project(t);
        const verify = 'test "$(cat out.txt)" = "$HOME" && echo `id` it\'s';
        assert.strictEqual(accepted(p, submit(p, { ...REQUIRED, verify })).verification_command, verify);
    });

    test('submit: the flags of the job command after `--` are not read', (t) => {
        const p = project(t);
        const jobArgs = ['--parsable', '--verify'];
        const manifest = accepted(p, submit(p, REQUIRED, { jobArgs }));
        assert.strictEqual(manifest.verification_command, 'true');
        assert.strictEqual(manifest.submit_command, [...p.command, ...jobArgs].join(' '));
    });

    test('submit: --ws is accepted and changes nothing in the manifest', (t) => {
        const stable = (p, flags) => {
            const manifest = accepted(p, submit(p, flags));
            delete manifest.submitted_at;
            delete manifest.submit_command; // holds the temporary folder of each project
            return manifest;
        };
        assert.deepStrictEqual(stable(project(t), { ...REQUIRED, ws: 'pay' }), stable(project(t), REQUIRED));
    });

    for (const sub of ['poll', 'show']) {
        for (const [label, argv] of [
            ['nothing', ['--job']],
            ['an empty word', ['--job', '']],
        ]) {
            test(`${sub}: --job followed by ${label} is refused by name (#7892)`, (t) => {
                const p = project(t);
                const result = adapter(p, [sub, ...argv]);
                assert.strictEqual(result.exitCode, 1, result.stderr);
                assert.ok(result.stderr.includes('Missing value for --job'), result.stderr);
            });
        }
    }

    test('submit: a refused call leaves an existing manifest unchanged', (t) => {
        const p = project(t);
        accepted(p, submit(p, REQUIRED));
        const before = fs.readFileSync(p.manifestFile);
        fs.unlinkSync(p.marker);
        const { verify: _verify, ...others } = REQUIRED;
        const result = submit(p, others, { extra: ['--verify', '--resume', 'echo x'] });
        assert.strictEqual(result.exitCode, 1, result.stderr);
        assert.strictEqual(p.ran(), false, 'the job must not start');
        assert.deepStrictEqual(fs.readFileSync(p.manifestFile), before);
    });

    test('the submit command in the shipped fragment is accepted by the adapter (#7892)', (t) => {
        // allow-test-rule: runtime-contract-is-the-product #7892 -- the fragment is the command the executor runs; keep while it is shipped
        const text = splitLines(fs.readFileSync(FRAGMENT, 'utf8')).map((line) => line.replace(/\\$/, ' ')).join(' ');
        const blocks = text.split('```').filter((block) => block.includes('"$SLURM_ADAPTER" submit'));
        assert.strictEqual(blocks.length, 1, 'one submit command in the fragment');
        const words = blocks[0].match(/"[^"]{0,200}"|'[^']{0,200}'|[^\s"']{1,200}/g);
        // In double quotes the shell would run `$(...)` of the command when the job is submitted.
        assert.match(words[words.indexOf('--verify') + 1], /^'.*'$/, 'the --verify command is in single quotes');
        const given = words.slice(words.indexOf('submit') + 1, words.indexOf('--')).map((word, i, all) => {
            const bare = word.replace(/^["']|["']$/g, '');
            if (all[i - 1] === '--expected') {
                // Two paths, written as the placeholder shows: its optional part is in `[...]`.
                const paths = ['a.txt', 'b.txt'];
                return bare.replace(/[[\]]/g, '').replace(/<path>/g, () => paths.shift());
            }
            if (!bare.startsWith('<')) return bare;
            return bare === '<phase>' ? '3' : 'filled';
        });
        const p = project(t);
        const manifest = accepted(p, adapter(p, ['submit', ...given, '--', ...p.command]));
        assert.deepStrictEqual(manifest.expected_artifacts, ['a.txt', 'b.txt']);
    });
});
}

describe('the submit block of an installed text submits the job (#7875)', () => {
    for (const runtime of ['claude', 'codex']) {
        test(`${runtime}: the block that the executor gets writes the manifest`, { skip: process.platform === 'win32' && 'SLURM and its sbatch are not Windows programs' }, (t) => {
            const { configDir, root: home } = installRuntimeFixture({ runtime, scope: 'global' });
            const p = project(t, { runtime, external_job: { enabled: true } });
            const env = isolatedEnv({ home });
            const rendered = runNode(
                [path.join(configDir, 'gsd-core', 'bin', 'gsd-tools.cjs'), 'loop', 'render-hooks', 'execute:wave:post', '--raw'],
                { cwd: p.root, env },
            );
            requireExited(rendered, 'render-hooks');
            assert.strictEqual(rendered.exitCode, 0, rendered.stderr);
            const hook = JSON.parse(rendered.stdout).activeHooks.find((h) => h.capId === 'external-job');
            // allow-adhoc-markdown: takes the body of the fenced shell block that the executor runs
            const block = [...hook.fragment.inline.matchAll(/```bash\r?\n([\s\S]*?)```/g)]
                .map((match) => match[1])
                .find((body) => body.includes('slurm-adapter.cjs'))
                .replace('<plan_id>', '3.1')
                .replace('<phase>', '3')
                .replace('"<path>[,<path>]"', 'out.txt')
                .replace("'<command>'", "'true'");

            const tools = path.join(p.root, 'tools');
            fs.mkdirSync(tools);
            fs.writeFileSync(path.join(tools, 'node'), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
            fs.writeFileSync(path.join(tools, 'sbatch'), '#!/bin/sh\necho 777\n', { mode: 0o755 });
            // Claude Code finds `gsd_run` on PATH; the text of another runtime names it by its path.
            const launchers = runtime === 'claude' ? [path.join(configDir, 'gsd-core', 'bin')] : [];
            const result = runHook('-c', [block], {
                interpreter: 'bash',
                cwd: p.root,
                env: { ...env, PATH: [...launchers, tools, '/usr/bin', '/bin'].join(path.delimiter) },
                timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
            });
            requireExited(result, 'submit block');
            assert.strictEqual(result.exitCode, 0, result.stderr);
            assert.strictEqual(p.manifest().job_id, '777');
        });
    }
});
