'use strict';
process.env.GSD_TEST_MODE = '1';

// Refinements for issue #1164 (PR #1998 follow-up):
// - A: document the execute:wave:post choice (at the time of #1164, wave:pre
//      was declared but not dispatched by execute-phase.md; wiring it was a
//      core-loop change #1164 put out of scope. #2285 later wired wave:pre —
//      see gsd-core/workflows/execute-phase.md step 2.75 and the
//      claude-orchestration capability, which moved to wave:pre for that
//      reason).
// - B: external_job.artifact_dir is now consumed by the adapter (was declared
//      but unused).
// - C: external_job.submit_timeout_ms / poll_timeout_ms are now read from
//      config (were shadowed by env-only reads).
// - D: CLI surface (parseFlags, findPlanningDir, resolveExternalJobSettings,
//      formatShowReport) now has unit coverage.

const { test } = require('node:test');
const { cleanup } = require('./helpers.cjs'); // #4020: fixture-tree removal
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const fc = require('./helpers/fast-check-setup.cjs');
const { runNode, requireExited } = require('./helpers/process-seam.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { splitLines } = require('../gsd-core/bin/lib/text-lines.cjs');

const {
    parseFlags,
    findPlanningDir,
    resolveExternalJobSettings,
    formatShowReport,
    ExitError,
} = require('../scripts/slurm-adapter.cjs');

// Minimal registry stand-in: only configSchema defaults are consulted by
// resolveConfigKey Level 4 (capability-activation.cjs). Real registry comes
// from gsd-core/bin/lib/capability-registry.cjs at runtime.
function fakeRegistry() {
    return {
        configSchema: {
            'external_job.submit_timeout_ms': { owner: 'external-job', type: 'number', default: 30000 },
            'external_job.poll_timeout_ms': { owner: 'external-job', type: 'number', default: 15000 },
            'external_job.artifact_dir': { owner: 'external-job', type: 'string', default: 'Artifacts/jobs' },
        },
    };
}

// ─── parseFlags ───────────────────────────────────────────────────────────────

test('parseFlags collects --key value pairs and a `--` rest array', () => {
    const f = parseFlags('submit', ['--plan', '3.1', '--phase', '3', '--', 'sbatch', '--parsable', './run.sh']);
    assert.strictEqual(f.plan, '3.1');
    assert.strictEqual(f.phase, '3');
    assert.deepStrictEqual(f['--'], ['sbatch', '--parsable', './run.sh']);
});

test('parseFlags refuses a positional word before `--`', () => {
    assert.throws(
        () => parseFlags('show', ['stray', '--job', '123']),
        (e) => e instanceof ExitError && e.code === 1 && e.message.includes('unexpected positional argument'),
    );
});

test('parseFlags gives an empty rest array when there is no `--`', () => {
    const f = parseFlags('show', ['--job', '123']);
    assert.strictEqual(f.job, '123');
    assert.deepStrictEqual(f['--'], []);
});

test('parseFlags property: any non-empty value that does not start with `--` round-trips (#7892)', () => {
    const value = fc.string({ minLength: 1 }).filter((v) => !v.startsWith('--'));
    const flag = fc.constantFrom('plan', 'phase', 'expected', 'verify', 'resume', 'ws');
    fc.assert(fc.property(flag, value, (name, v) => {
        assert.strictEqual(parseFlags('submit', ['--' + name, v])[name], v);
    }));
});

// ─── CLI (#7892) ──────────────────────────────────────────────────────────────

const ADAPTER = path.join(__dirname, '..', 'scripts', 'slurm-adapter.cjs');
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
        ran: () => fs.existsSync(marker),
        manifestFile,
        manifest: () => JSON.parse(fs.readFileSync(manifestFile, 'utf8')),
    };
}

function adapter(p, argv, { cwd = p.root, env = {} } = {}) {
    const result = runNode([ADAPTER, ...argv], { cwd, env: isolatedEnv({ home: p.root, override: env }) });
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
    const { verify: _verify, ...incomplete } = REQUIRED;
    assert.strictEqual(submit(p, incomplete).exitCode, 1);
    assert.deepStrictEqual(fs.readFileSync(p.manifestFile), before);
});

test('the submit command in the shipped fragment is accepted by the adapter (#7892)', (t) => {
    // allow-test-rule: runtime-contract-is-the-product #7892 -- the fragment is the command the executor runs; keep while it is shipped
    const text = splitLines(fs.readFileSync(FRAGMENT, 'utf8')).map((line) => line.replace(/\\$/, ' ')).join(' ');
    const blocks = text.split('```').filter((block) => block.includes('slurm-adapter.cjs submit'));
    assert.strictEqual(blocks.length, 1, 'one submit command in the fragment');
    const words = blocks[0].match(/"[^"]{0,200}"|[^\s"]{1,200}/g);
    const given = words.slice(words.indexOf('submit') + 1, words.indexOf('--')).map((word) => {
        const bare = word.replace(/^"|"$/g, '');
        if (!bare.startsWith('<')) return bare;
        return bare === '<phase>' ? '3' : 'filled';
    });
    const p = project(t);
    accepted(p, adapter(p, ['submit', ...given, '--', ...p.command]));
});

// ─── findPlanningDir ──────────────────────────────────────────────────────────

test('findPlanningDir walks up to the nearest .planning and returns its path', (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-slurm-'));
    t.after(() => cleanup(root)); // #4020: no leaked fixture tree on the success path
    const planning = path.join(root, '.planning');
    fs.mkdirSync(planning);
    const nested = path.join(root, 'a', 'b', 'c');
    fs.mkdirSync(nested, { recursive: true });
    assert.strictEqual(findPlanningDir(nested), planning);
});

test('findPlanningDir fails closed (ExitError) when no .planning is reachable', (t) => {
    // A tmp dir with no .planning anywhere up to the walk bound (10 levels).
    // Use a fresh tmp and create 11 nested dirs so the walk can't escape to a
    // parent that happens to contain .planning (e.g. the repo root).
    const deep = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-slurm-noplan-'));
    t.after(() => cleanup(deep)); // #4020
    let cur = deep;
    for (let i = 0; i < 12; i++) {
        cur = path.join(cur, `n${i}`);
        fs.mkdirSync(cur);
    }
    assert.throws(() => findPlanningDir(cur), (e) => e instanceof ExitError && e.code === 1);
});

// ─── resolveExternalJobSettings (#1164 refinements B + C) ─────────────────────

test('resolveExternalJobSettings falls back to registry defaults when config and env are empty', () => {
    const s = resolveExternalJobSettings({ config: {}, env: {}, registry: fakeRegistry() });
    assert.strictEqual(s.submitTimeoutMs, 30000);
    assert.strictEqual(s.pollTimeoutMs, 15000);
    assert.strictEqual(s.artifactDir, 'Artifacts/jobs');
});

test('resolveExternalJobSettings reads nested config values (config key now functional, was unused)', () => {
    const config = {
        external_job: {
            submit_timeout_ms: 45000,
            poll_timeout_ms: 9000,
            artifact_dir: 'Artifacts/hpc',
        },
    };
    const s = resolveExternalJobSettings({ config, env: {}, registry: fakeRegistry() });
    assert.strictEqual(s.submitTimeoutMs, 45000, 'submit_timeout_ms from config');
    assert.strictEqual(s.pollTimeoutMs, 9000, 'poll_timeout_ms from config');
    assert.strictEqual(s.artifactDir, 'Artifacts/hpc', 'artifact_dir from config');
});

test('resolveExternalJobSettings hands the config loader a resolved ProjectContext when no config is passed (the production path of submit and poll)', (t) => {
    // Production callers pass only `cwd`; the adapter loads the config through the config loader inside a catch that
    // turns any throw into `{}`. The later layers re-read the config file themselves, so a configured value cannot tell a
    // thrown load from a successful one: record the argument the loader receives instead.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-slurm-config-'));
    t.after(() => cleanup(dir));
    const configLoader = require('../gsd-core/bin/lib/config-loader.cjs');
    const received = [];
    t.mock.method(configLoader, 'loadConfig', (arg) => { received.push(arg); return {}; });
    resolveExternalJobSettings({ cwd: dir, env: {}, registry: fakeRegistry() });
    assert.strictEqual(received.length, 1, 'the adapter loads the config once');
    assert.notStrictEqual(typeof received[0], 'string', 'a string root is rejected by the loader');
    assert.strictEqual(received[0].projectRoot, path.resolve(dir));
    assert.strictEqual(typeof received[0].worktreeRoot, 'string');
    assert.strictEqual(typeof received[0].provenance, 'object');
});

test('resolveExternalJobSettings: env override beats config (precedence env > config > default)', () => {
    const config = { external_job: { submit_timeout_ms: 45000, poll_timeout_ms: 9000 } };
    const env = {
        GSD_SLURM_SUBMIT_TIMEOUT_MS: '7777',
        GSD_SLURM_POLL_TIMEOUT_MS: '8888',
        GSD_EXTERNAL_JOB_ARTIFACT_DIR: 'Artifacts/env',
    };
    const s = resolveExternalJobSettings({ config, env, registry: fakeRegistry() });
    assert.strictEqual(s.submitTimeoutMs, 7777, 'env submit wins');
    assert.strictEqual(s.pollTimeoutMs, 8888, 'env poll wins');
    assert.strictEqual(s.artifactDir, 'Artifacts/env', 'env artifact_dir wins');
});

test('resolveExternalJobSettings degrades to hardcoded defaults when registry is absent and config empty', () => {
    // Defensive: if a caller passes no registry (e.g. a minimal embed), the
    // adapter must still produce sane timeouts (CLAUDE.md bounded-subprocess).
    const s = resolveExternalJobSettings({ config: {}, env: {} });
    assert.strictEqual(s.submitTimeoutMs, 30000);
    assert.strictEqual(s.pollTimeoutMs, 15000);
    assert.strictEqual(s.artifactDir, 'Artifacts/jobs');
});

test('resolveExternalJobSettings ignores a non-numeric config value (no guessing — falls back)', () => {
    const config = { external_job: { submit_timeout_ms: 'not-a-number' } };
    const s = resolveExternalJobSettings({ config, env: {}, registry: fakeRegistry() });
    // Bad config value must not produce NaN that would unbound execFileSync.
    assert.ok(Number.isFinite(s.submitTimeoutMs), 'submit must stay finite');
    assert.strictEqual(s.submitTimeoutMs, 30000, 'fell back to registry default');
});

// ─── formatShowReport (trust boundary: surface commands, never auto-run) ──────

test('formatShowReport surfaces job identity, status, terminal_details, and the UNTRUSTED command hint', () => {
    const manifest = {
        job_id: '12345',
        plan_id: '3.1',
        backend: 'slurm',
        status: 'completed-unverified',
        terminal_details: { reason: 'ok', exit_code: 0 },
        submit_command: 'sbatch --parsable ./run.sh',
        verification_command: 'python -m verify.py 12345',
        resume_command: '/gsd:execute-phase 3',
    };
    const out = formatShowReport(manifest);
    assert.match(out, /job 12345 \(plan 3\.1, backend slurm\)/);
    assert.match(out, /status: completed-unverified/);
    assert.match(out, /terminal_details:/);
    assert.match(out, /UNTRUSTED — confirm before running/);
    assert.match(out, /verification_command: python -m verify\.py 12345/);
});

test('formatShowReport omits the terminal_details line when none are present', () => {
    const manifest = {
        job_id: '1', plan_id: '1', backend: 'slurm', status: 'running',
        submit_command: 's', verification_command: 'v', resume_command: 'r',
        terminal_details: null,
    };
    const out = formatShowReport(manifest);
    assert.doesNotMatch(out, /terminal_details:/, 'no details line when null');
    assert.match(out, /status: running/);
});
