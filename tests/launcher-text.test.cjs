'use strict';

// #7875: how an installed text names the launchers (src/launcher-text.cts). The rows are those of
// the stage design. What bash does with a named text is tested in launcher-text.process.test.cjs.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');
const { launcherReference, nameLaunchers, nameInstalledLaunchers } = require('../gsd-core/bin/lib/launcher-text.cjs');

const GIT_ROOT = '$(git rev-parse --show-toplevel 2>/dev/null || pwd)';
const bin = (pathPrefix, extra = {}) => launcherReference({ runtime: 'codex', pathPrefix, ...extra }).bin;

describe('launcher reference (B5 to B8, B15)', () => {
    test('a global install below the home folder is named from $HOME', () => {
        assert.strictEqual(bin('$HOME/.codex/'), '$HOME/.codex/gsd-core/bin');
        assert.strictEqual(bin('~/.codex/'), '$HOME/.codex/gsd-core/bin');
    });

    test('another install is named by its absolute path, with POSIX separators', () => {
        assert.strictEqual(bin('/opt/x/.codex/'), '/opt/x/.codex/gsd-core/bin');
        assert.strictEqual(bin('C:\\Users\\x\\.codex\\'), 'C:/Users/x/.codex/gsd-core/bin');
    });

    test('a project-relative install is found through git', () => {
        assert.strictEqual(bin('.github/'), `${GIT_ROOT}/.github/gsd-core/bin`);
        assert.strictEqual(bin('/abs/.github/', { projectDir: '.github' }), `${GIT_ROOT}/.github/gsd-core/bin`);
        assert.strictEqual(bin('./'), `${GIT_ROOT}/gsd-core/bin`);
    });

    test('the characters that end a double-quoted word are escaped', () => {
        assert.strictEqual(bin('/a b/$x/`y/"z/'), '/a b/\\$x/\\`y/\\"z/gsd-core/bin');
        assert.strictEqual(bin('/a\\b/'), '/a\\\\b/gsd-core/bin');
    });

    test('Claude Code has no reference, so its text is unchanged', () => {
        assert.strictEqual(launcherReference({ runtime: 'claude', pathPrefix: '$HOME/.claude/' }), null);
        const text = 'Run `gsd_run query x` and `gsd_exec run-with-timeout`.\n';
        assert.strictEqual(nameInstalledLaunchers(text, 'claude', '$HOME/.claude/'), text);
    });

    test('a local install of a runtime with no path rewrite is named through git', () => {
        const named = nameInstalledLaunchers('`gsd_run x`', 'copilot', '/abs/.github/', false);
        assert.strictEqual(named, `\`"${GIT_ROOT}/.github/gsd-core/bin/gsd_run" x\``);
    });
});

const REFERENCE = { bin: '$HOME/.codex/gsd-core/bin' };
// Every piece that opens or closes a context of the text step, and both names.
const piece = fc.constantFrom(
    'gsd_run', 'gsd_exec', ' ', '\n', '"', "'", '`', '```', '```bash', '$(', ')', '(', '#', '\\', '<<EOF', 'EOF', '---',
    'echo', 'a', '/', '-', '_', '.', '=', 'Bash(', '*',
);
const text = fc.array(piece, { maxLength: 40 }).map((pieces) => pieces.join(''));

describe('the text step (B10 to B12)', () => {
    test('a second pass changes nothing', () => {
        fc.assert(fc.property(text, (source) => {
            const once = nameLaunchers(source, REFERENCE);
            assert.strictEqual(nameLaunchers(once, REFERENCE), once);
        }));
    });

    test('text without the names is unchanged', () => {
        fc.assert(fc.property(text.map((s) => s.replace(/gsd_(run|exec)/g, 'gsd')), (source) => {
            assert.strictEqual(nameLaunchers(source, REFERENCE), source);
        }));
    });

    test('words that only contain a name are unchanged', () => {
        const source = 'gsd_running my_gsd_run bin/gsd_run Bash(gsd_run *) gsd_exec.cjs gsd_run=1 gsd_run() x\n';
        assert.strictEqual(nameLaunchers(source, REFERENCE), source);
    });

    test('gsd_exec gets its own path', () => {
        assert.strictEqual(
            nameLaunchers('`gsd_exec capability update`', REFERENCE),
            '`"$HOME/.codex/gsd-core/bin/gsd_exec" capability update`',
        );
    });

    test('frontmatter gets no added quote', () => {
        const named = nameLaunchers('---\ndescription: Runs gsd_run\n---\nbody\n', REFERENCE);
        assert.strictEqual(named, '---\ndescription: Runs $HOME/.codex/gsd-core/bin/gsd_run\n---\nbody\n');
    });
});
