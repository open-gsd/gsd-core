'use strict';

// #7875: what an install, the pi package and the MCP catalog name as the launchers. The rows are
// those of the stage design (B5 to B16, D1, D2).

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { cleanup, createTempDir } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { RUNTIME_META, copyRuntimeFixture, installRuntimeFixture, runMinimalInstall } = require('./helpers/install-shared.cjs');
const { runHook, runNode, runGit, requireExited } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS, INSTALL_TIMEOUT_MS } =require('./helpers/timeouts.cjs');
const { launcherReference, nameLaunchers } = require('../gsd-core/bin/lib/launcher-text.cjs');
const { shellFences } = require('../scripts/lib/shipped-markdown.cjs');
const { hostBehaviorsFor } = require('../gsd-core/bin/lib/runtime-name-policy.cjs');

const REPO = path.join(__dirname, '..');
const GIT_ROOT = '$(git rev-parse --show-toplevel 2>/dev/null || pwd)';
const onWindows = process.platform === 'win32' && 'the launchers are sh scripts that Git Bash resolves with other path forms';

// This scanner is written again here on purpose: it must not share the rules of the text step.
const BARE = /(?<![\w\-./\\])(?<!Bash\()gsd_(?:run|exec)(?![\w\-/=]|\.\w|\(\))/g;
const NAMED = /((?:\$HOME|\$\(git rev-parse --show-toplevel 2>\/dev\/null \|\| pwd\)|[A-Za-z]:)?\/[^"'`\s()]*)\/gsd-core\/bin\/(gsd_run|gsd_exec)(?![\w.])/g;

/** A local Kimi install writes no text that the host reads, so it names no launcher. */
const NAMES_NOTHING = new Set(['kimi local', 'kimi-code local']);

function walk(dir, out = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (entry.isFile()) out.push(full);
    }
    return out;
}

/**
 * The files that a host reads as text. The canonical command and agent sources under `gsd-core/` are
 * the input of a later conversion, except for a runtime that reads them converted.
 */
function hostTexts(runtime, root) {
    const behaviors = hostBehaviorsFor(runtime);
    // Windsurf delegates to the command sources; OpenCode converts the command and agent sources.
    const canonical = behaviors.rewritesClaudeOnlyForms === true ? null
        : behaviors.installsCommandBodiesForWorkflowDelegation === true ? /\/gsd-core\/agents\//
            : /\/gsd-core\/(agents|commands)\//;
    return walk(root).filter((file) => {
        const posix = file.replace(/\\/g, '/');
        if (!/\.(md|toml|ya?ml)$/.test(posix) || posix.endsWith('/gsd-core/CHANGELOG.md')) return false;
        return canonical === null || !canonical.test(posix);
    });
}

/** The folder that a written prefix means for an install under `root`. */
function onDisk(prefix, root) {
    return prefix.replace(GIT_ROOT, root).replace('$HOME', root).replace(/\\(.)/g, '$1');
}

describe('every runtime and scope (B5, B6, B7, B9, B15)', () => {
    for (const runtime of Object.keys(RUNTIME_META)) {
        for (const scope of ['global', 'local']) {
            test(`${runtime} --${scope}`, () => {
                const { root } = installRuntimeFixture({ runtime, scope });
                const bare = [];
                const named = [];
                for (const file of hostTexts(runtime, root)) {
                    const text = fs.readFileSync(file, 'utf8');
                    const relative = path.relative(root, file);
                    assert.doesNotMatch(text, /gsd_(run|exec) *\(\) *\{/, `${relative} holds a resolver`);
                    if (text.match(BARE)) bare.push(relative);
                    for (const match of text.matchAll(NAMED)) named.push({ relative, prefix: match[1], name: match[2] });
                }
                if (runtime === 'claude') {
                    assert.deepStrictEqual(named, []);
                    return;
                }
                assert.deepStrictEqual(bare, []);
                // An empty list would pass the two checks above and the one below for any reason.
                assert.equal(named.length > 0, !NAMES_NOTHING.has(`${runtime} ${scope}`), `${named.length} launcher paths`);
                const missing = named.filter((n) => !fs.existsSync(path.join(onDisk(n.prefix, root), 'gsd-core', 'bin', n.name)));
                assert.deepStrictEqual(missing, []);
            });
        }
    }
});

describe('the whole corpus (matrix row 10)', { skip: onWindows }, () => {
    let dir;
    before(() => { dir = createTempDir('gsd-corpus-'); });
    after(() => cleanup(dir));

    /** The indexes of the blocks that `bash -n` accepts, read by one shell. */
    function parsing(blocks, label) {
        const folder = path.join(dir, label);
        fs.mkdirSync(folder);
        blocks.forEach((body, i) => fs.writeFileSync(path.join(folder, `b${i}`), body));
        const result = runHook('-c', ['for f in b*; do bash -n "$f" >/dev/null 2>&1 && printf "%s\\n" "${f#b}"; done; true'], {
            interpreter: 'bash', cwd: folder, env: isolatedEnv({ home: dir }), timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
        });
        requireExited(result, 'bash -n');
        return new Set(result.stdout.split('\n').filter(Boolean));
    }

    test('the same calls are found before and after, and each block that parsed still parses', () => {
        const { configDir } = installRuntimeFixture({ runtime: 'claude', scope: 'global' });
        const reference = launcherReference({ runtime: 'codex', pathPrefix: '$HOME/.codex/' });
        const before = [];
        const afterwards = [];
        for (const file of walk(path.join(configDir, 'gsd-core')).filter((f) => f.endsWith('.md') && !f.endsWith('CHANGELOG.md'))) {
            const source = fs.readFileSync(file, 'utf8');
            const written = nameLaunchers(source, reference);
            const calls = (source.match(BARE) || []).length;
            assert.strictEqual([...written.matchAll(NAMED)].length - [...source.matchAll(NAMED)].length, calls, file);
            assert.strictEqual((written.match(BARE) || []).length, 0, file);
            // allow-adhoc-markdown: reads the body of each fenced shell block, to run `bash -n` on it
            const blocks = (text) => [...text.matchAll(/^[ \t]*```bash\r?\n([\s\S]*?)^[ \t]*```/gm)].map((m) => m[1]);
            before.push(...blocks(source));
            afterwards.push(...blocks(written));
        }
        assert.strictEqual(afterwards.length, before.length);
        const parsedAfter = parsing(afterwards, 'after');
        const broken = [...parsing(before, 'before')].filter((i) => !parsedAfter.has(i)).map((i) => afterwards[Number(i)]);
        assert.deepStrictEqual(broken, []);
    });
});

describe('installed text runs', { skip: onWindows }, () => {
    const shell = (script, cwd, home) => {
        const result = runHook('-c', [script], {
            interpreter: 'bash', cwd, env: isolatedEnv({ home }), timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
        });
        requireExited(result, script);
        assert.strictEqual(result.exitCode, 0, `${script}\n${result.stderr}`);
        return result.stdout;
    };

    test('a project-relative install works in a clone at another path, from a subfolder (B7)', (t) => {
        const base = createTempDir('gsd-clone-');
        t.after(() => cleanup(base));
        const first = path.join(base, 'first');
        const second = path.join(base, 'second');
        fs.mkdirSync(first);
        const git = (cwd) => requireExited(runGit(['init', '-q'], { cwd, env: isolatedEnv({ home: base }) }), 'git init');
        git(first);
        runMinimalInstall({ runtime: 'copilot', scope: 'local', root: first });
        fs.cpSync(first, second, { recursive: true });
        cleanup(first);
        const sub = path.join(second, 'deep', 'er');
        fs.mkdirSync(sub, { recursive: true });
        const written = `"${GIT_ROOT}/.github/gsd-core/bin/gsd_run"`;
        assert.ok(walk(path.join(second, '.github')).some((f) => f.endsWith('.md') && fs.readFileSync(f, 'utf8').includes(written)));
        assert.ok(JSON.parse(shell(`${written} runtime-identity --raw`, sub, base)).packageName);
    });

    test('a block that looks for the lib folder finds the one of the install', () => {
        const { configDir, root } = installRuntimeFixture({ runtime: 'codex', scope: 'global' });
        // #7878: code-review.md looks for no lib folder any more; review.md still does.
        const text = fs.readFileSync(path.join(configDir, 'gsd-core', 'workflows', 'review.md'), 'utf8');
        const section = /# gsd-resolve-lib begin pattern\.cjs[\s\S]{0,3000}?# gsd-resolve-lib end/.exec(text)[0];
        const found = shell(`${section}\nprintf '%s' "$GSD_LIB_DIR"`, root, root);
        assert.strictEqual(fs.realpathSync(found), fs.realpathSync(path.join(configDir, 'gsd-core', 'bin', 'lib')));
    });

    /** The first launcher that `text` names, as written. */
    const launcherIn = (text) => /"[^"\n]*\/gsd-core\/bin\/gsd_run"/.exec(text)?.[0];

    test('the pi package names its own launcher (B13)', (t) => {
        const cache = createTempDir('gsd-pi-cache-');
        t.after(() => cleanup(cache));
        const skills = require('../pi/gsd.cjs')._internals.renderPackageSkills(REPO, cache);
        const texts = walk(skills).map((f) => fs.readFileSync(f, 'utf8'));
        assert.deepStrictEqual(texts.filter((s) => s.match(BARE)), []);
        const written = texts.map(launcherIn).find(Boolean);
        assert.strictEqual(written, `"${REPO.replace(/\\/g, '/')}/gsd-core/bin/gsd_run"`);
        assert.ok(JSON.parse(shell(`${written} runtime-identity --raw`, cache, cache)).packageName);
    });

    test('the MCP catalog names the launcher of its package (B14)', (t) => {
        const home = createTempDir('gsd-mcp-');
        t.after(() => cleanup(home));
        const catalog = require('../gsd-core/bin/lib/mcp-catalog.cjs');
        const built = catalog.buildCatalog({ root: REPO });
        const texts = [
            ...[...built.resources.keys()].map((uri) => catalog.readResource(built, uri).text),
            ...[...built.prompts.keys()].map((name) => catalog.getPrompt(built, name).messages[0].content.text),
        ];
        assert.deepStrictEqual(texts.filter((s) => s.match(BARE)), []);
        const written = texts.map(launcherIn).find(Boolean);
        assert.ok(JSON.parse(shell(`${written} runtime-identity --raw`, home, home)).packageName);
    });
});

describe('a Claude Code install (B16, D1, D2)', () => {
    const RULES = ['Bash(gsd_run *)'];

    function install(t) {
        const root = createTempDir('gsd-claude-');
        t.after(() => cleanup(root));
        return runMinimalInstall({ runtime: 'claude', scope: 'global', root });
    }
    const again = ({ root }) => runMinimalInstall({ runtime: 'claude', scope: 'global', root });
    const settings = (configDir) => JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
    const count = (list, rule) => (list || []).filter((entry) => entry === rule).length;

    test('the allow rule is added once and uninstall removes it (D1)', (t) => {
        const first = install(t);
        again(first);
        const { allow } = settings(first.configDir).permissions;
        for (const rule of RULES) assert.strictEqual(count(allow, rule), 1, rule);
        assert.ok(!allow.some((entry) => entry.includes('gsd_exec')), 'no rule allows gsd_exec');
        assert.strictEqual(count(allow, 'Bash(gsd-tools *)'), 0, 'no install puts gsd-tools on PATH, so no rule allows it');
        const removed = runNode(
            [path.join(REPO, 'bin', 'install.js'), '--claude', '--global', '--config-dir', first.configDir, '--uninstall'],
            { cwd: first.root, env: isolatedEnv({ home: first.root }), timeoutMs: INSTALL_TIMEOUT_MS },
        );
        requireExited(removed, 'uninstall');
        assert.strictEqual(removed.exitCode, 0, removed.stderr);
        const left = settings(first.configDir).permissions?.allow || [];
        for (const rule of RULES) assert.strictEqual(count(left, rule), 0, rule);
    });

    test('a deny and an ask of the user are kept (D2)', (t) => {
        const first = install(t);
        const file = path.join(first.configDir, 'settings.json');
        const mine = settings(first.configDir);
        mine.permissions.deny = ['Bash(gsd_run *)'];
        mine.permissions.ask = ['Bash(gsd-tools *)'];
        fs.writeFileSync(file, JSON.stringify(mine));
        again(first);
        const { deny, ask } = settings(first.configDir).permissions;
        assert.deepStrictEqual({ deny, ask }, { deny: ['Bash(gsd_run *)'], ask: ['Bash(gsd-tools *)'] });
    });

    test('an update removes the resolver files of an old install and keeps a changed one as a backup (B16)', (t) => {
        const first = install(t);
        const manifestFile = path.join(first.configDir, 'gsd-file-manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        const old = ['gsd-core/references/gsd-run-resolver.md', 'gsd-core/workflows/_runtime-launcher.snippet.sh'];
        for (const relative of old) {
            fs.writeFileSync(path.join(first.configDir, relative), 'shipped\n');
            manifest.files[relative] = crypto.createHash('sha256').update('shipped\n').digest('hex');
        }
        fs.writeFileSync(manifestFile, JSON.stringify(manifest));
        fs.appendFileSync(path.join(first.configDir, old[1]), 'mine\n');
        again(first);
        for (const relative of old) assert.ok(!fs.existsSync(path.join(first.configDir, relative)), relative);
        assert.strictEqual(
            fs.readFileSync(path.join(first.configDir, 'gsd-local-patches', old[1]), 'utf8'),
            'shipped\nmine\n',
        );
    });
});

describe('#7876 an installed gate block never reads a failed config read as a setting', { skip: onWindows }, () => {
    /** The shipped check_config_gate block of an install, run in a new shell in a project with `config`. */
    function gate(t, { configDir, root }, config) {
        const project = createTempDir('gsd-7876-gate-');
        t.after(() => cleanup(project));
        fs.mkdirSync(path.join(project, '.planning'));
        // #7878: the gate reads its flags from a run, so the run is started first, with a config that can be read.
        const sh = (script, what) => requireExited(runHook('-c', [script], {
            interpreter: 'bash', cwd: project, env: isolatedEnv({ home: root }), timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
        }), what);
        fs.writeFileSync(path.join(project, '.planning', 'config.json'), '{}');
        const started = sh(`printf '2\\n' | node '${path.join(configDir, 'gsd-core', 'bin', 'gsd-tools.cjs')}' run start code-review --stdin`, 'run start');
        assert.strictEqual(started.exitCode, 0, started.stderr);
        const { run } = JSON.parse(started.stdout);
        fs.writeFileSync(path.join(project, '.planning', 'config.json'), config);
        const text = fs.readFileSync(path.join(configDir, 'gsd-core', 'workflows', 'code-review.md'), 'utf8');
        const block = shellFences(text).find((f) => f.body.includes('config-get workflow.code_review '));
        assert.ok(block, 'the installed code-review workflow holds the gate block');
        // The block is one call with `|| exit`: the line after it runs only when the config was read.
        return sh(`${block.body.replace('{run}', run)}\nprintf '\\nAFTER\\n'`, 'gate block');
    }
    const off = JSON.stringify({ workflow: { code_review: false } });

    for (const runtime of ['codex', 'opencode']) {
        test(`${runtime}: code_review false reads as false with status 0`, (t) => {
            const result = gate(t, installRuntimeFixture({ runtime, scope: 'global' }), off);
            assert.strictEqual(result.exitCode, 0, result.stderr);
            assert.strictEqual(result.stdout, 'false\nAFTER\n');
        });

        test(`${runtime}: a broken config.json stops the block with status 1 and a visible message`, (t) => {
            const result = gate(t, installRuntimeFixture({ runtime, scope: 'global' }), '{');
            assert.strictEqual(result.exitCode, 1, `${result.stdout}${result.stderr}`);
            assert.match(result.stderr, /Failed to read config\.json/);
            assert.strictEqual(result.stdout, '');
        });

        test(`${runtime}: a removed launcher stops the block, names gsd_run and gives no value`, (t) => {
            const install = copyRuntimeFixture({ runtime, scope: 'global' });
            t.after(() => cleanup(install.root));
            fs.unlinkSync(path.join(install.configDir, 'gsd-core', 'bin', 'gsd_run'));
            const result = gate(t, install, off);
            assert.notStrictEqual(result.exitCode, 0, result.stdout);
            assert.match(result.stderr, /gsd_run/);
            assert.strictEqual(result.stdout, '');
        });
    }
});
