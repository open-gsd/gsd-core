'use strict';

// #7875: bash runs what the text step writes, against a stub launcher that prints its arguments.
// The promise is what a real shell reads, so these tests need a real process.

const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { cleanup } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { HOOK_FANOUT_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { launcherReference, nameLaunchers } = require('../gsd-core/bin/lib/launcher-text.cjs');

const skip = process.platform === 'win32' && 'the stub launchers are sh scripts with names that Windows refuses';
const STUB = '#!/bin/sh\nfor word in "$(basename "$0")" "$@"; do printf \'%s\\n\' "$word"; done\n';
// A space, and every character that B8 and B4 name.
const HOSTILE = 'a b $x `y "z \'q \\w';

let root;
before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-launcher-')); });
after(() => cleanup(root));

/** A folder that holds both stubs below `segment`, and the reference of an install there. */
function install(segment) {
    // The installer writes `/` on every OS.
    const prefix = `${path.join(root, segment).replace(/\\/g, '/')}/`;
    const binDir = path.join(prefix, 'gsd-core', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    for (const name of ['gsd_run', 'gsd_exec']) fs.writeFileSync(path.join(binDir, name), STUB, { mode: 0o755 });
    return { binDir, reference: launcherReference({ runtime: 'codex', pathPrefix: prefix }) };
}

function bash(script) {
    const result = runHook('-c', [script], {
        interpreter: 'bash',
        cwd: root,
        env: isolatedEnv({ home: root }),
        timeoutMs: HOOK_FANOUT_TIMEOUT_MS,
    });
    requireExited(result, 'bash');
    assert.strictEqual(result.exitCode, 0, `${script}\n${result.stderr}`);
    return result.stdout;
}

/** The shell code of a named shell block. */
const block = (code, reference) => nameLaunchers(`\`\`\`bash\n${code}\n\`\`\`\n`, reference).split('\n').slice(1, -2).join('\n');

// No skip: on Windows this is a drive-letter path that Git Bash has to read.
describe('bash runs the launcher of a folder name that every OS takes (B8)', () => {
    test('a call', () => {
        const { reference } = install("a b $x `y 'q (z) & é");
        assert.strictEqual(bash(block('gsd_run query x', reference)), 'gsd_run\nquery\nx\n');
    });
});

describe('bash reads each context (B1 to B4, B8, B12)', { skip }, () => {
    const CASES = [
        ['a call', 'gsd_run query x', 'gsd_run\nquery\nx\n'],
        ['the other launcher', 'gsd_exec run-with-timeout', 'gsd_exec\nrun-with-timeout\n'],
        ['inside "$( )"', 'out="$(gsd_run query x)"; printf \'%s\\n\' "$out"', 'gsd_run\nquery\nx\n'],
        ['inside a single-quoted string', "bash -c 'gsd_run query x'", 'gsd_run\nquery\nx\n'],
        ['after a comment with an apostrophe', "# the run's files\ngsd_run x", 'gsd_run\nx\n'],
        ['a guard', 'command -v gsd_run >/dev/null 2>&1 || { echo ERROR; exit 1; }\ngsd_run x', 'gsd_run\nx\n'],
    ];

    for (const [title, code, expected] of CASES) {
        test(title, () => {
            const { reference } = install(HOSTILE);
            assert.strictEqual(bash(block(code, reference)), expected);
        });
    }

    test('a name inside a double-quoted message becomes the path, without quotes', () => {
        const { binDir, reference } = install(HOSTILE);
        assert.strictEqual(bash(block('echo "run gsd_run first"', reference)), `run ${binDir}/gsd_run first\n`);
    });

    test('a call inside inline code runs', () => {
        const { reference } = install(HOSTILE);
        const written = nameLaunchers('Run `gsd_run query x` now.\n', reference);
        // The code span as Markdown reads it: it ends at the next run of as many backticks. The
        // folder holds one backtick, so one backtick cannot delimit the span.
        // So the end is the first run of exactly that many backticks, whatever follows it.
        const open = /^Run (`+)/.exec(written)[1];
        const rest = written.slice('Run '.length + open.length);
        const close = [...rest.matchAll(/`+/g)].find((run) => run[0].length === open.length);
        assert.strictEqual(rest.slice(close.index + open.length), ' now.\n', written);
        assert.strictEqual(bash(rest.slice(0, close.index)), 'gsd_run\nquery\nx\n');
        assert.strictEqual(nameLaunchers(written, reference), written, 'a second pass changes nothing');
    });
});

describe('bash reads back the path (B8)', { skip }, () => {
    const segment = fc.array(fc.constantFrom('a', ' ', '$', '`', '"', "'", '\\', '(', ')', '&', ';', '#', '!', '*', '{', 'é'), { minLength: 1, maxLength: 8 })
        .map((chars) => `p-${chars.join('')}-p`);

    test('for any folder name', () => {
        fc.assert(fc.property(segment, (name) => {
            const { binDir, reference } = install(name);
            const script = block("printf '%s\\n' gsd_run; bash -c 'printf \"%s\\n\" gsd_run'", reference);
            assert.strictEqual(bash(script), `${binDir}/gsd_run\n${binDir}/gsd_run\n`);
        }), { numRuns: 25 });
    });
});
