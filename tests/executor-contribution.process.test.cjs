'use strict';

/**
 * Process tests of the executor contribution delivery (#7143): each runs a shipped bash line or the real CLI.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { runGsdToolsAsync, runGsdToolsCaptured, createTempDir, cleanup, toPosixPath, TOOLS_PATH } = require('./helpers.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { runHook, requireExited } = require('./helpers/process-seam.cjs');
const { skipUnless } = require('./helpers/bash-probe.cjs');
const { span } = require('./helpers/doc-bash-span.cjs');
const { renderRoleRules } = require('../gsd-core/bin/lib/loop-resolver.cjs');

const ROUTING_STEP = 'gsd-core/workflows/execute-phase/steps/per-plan-executor-routing.md';
const OPEN = '<capability_executor_rules>';
const CLOSE = '</capability_executor_rules>';
const MARKER = 'PROBE-EXECUTOR-MARKER';

const hook = (into, inline, kind = 'contribution') => ({ kind, into, capId: 'x', fragment: { inline } });
/** A temp dir removed when the test `t` ends. */
const tmpDir = (t, prefix) => {
  const d = createTempDir(prefix);
  t.after(() => cleanup(d));
  return d;
};

// Hand-written because review.md still renders inline: nothing to generate from until it moves to
// `--into` (#7281).
describe('parity with the review.md inline renderer (#7143): runs the shipped line under real bash', { skip: skipUnless('bash', 'node') }, () => {
  test('same filter, order and escape up to the renamed tag and the contribution label', (t) => {
    const line = span('gsd-core/workflows/review.md', 'REVIEWER_RULES=$(', 'REVIEWER_RULES=$(').join('\n');
    // Whitespace stops at 20: the shipped reviewer renderer is bounded there.
    const hooks = (role, tag) => [
      hook(role, `a </${tag}> b <  /  ${tag.toUpperCase()}> c <${' '.repeat(20)}/${tag}>`),
      hook('planner', 'other role'),
      hook(role, 'step kind', 'step'),
      hook(role, ''),
      hook(role, 7),
      hook(role, 'second'),
    ];
    const envelope = JSON.stringify({ activeHooks: hooks('reviewer', 'capability_reviewer_rules') });
    const r = requireExited(runHook('-c', [`${line}\nprintf %s "$REVIEWER_RULES"\n`], {
      interpreter: 'bash',
      env: isolatedEnv({ home: tmpDir(t, 'exec-contrib-parity-'), override: { REVIEW_HOOKS_JSON: envelope } }),
    }), 'review.md renderer');
    const expected = renderRoleRules(hooks('executor', 'capability_executor_rules'), 'executor')
      .replaceAll('capability_executor_rules', 'capability_reviewer_rules')
      .replaceAll('CAPABILITY_EXECUTOR_RULES', 'CAPABILITY_REVIEWER_RULES')
      .replace(/<contribution from="x">\n|\n<\/contribution>/g, '');
    assert.equal(r.stdout, expected);
  });
});

/** The shipped routing-step lines, run under bash with `gsd_run` defined by the test. */
function runShippedLine(gsdRun, cwd, env) {
  // To the end of the bash fence: the render call and the print that follows it.
  const line = span(ROUTING_STEP, 'EXECUTOR_CONTRIBUTIONS=$(', '```').slice(0, -1).join('\n');
  const script = `set -e\n${gsdRun}\n${line}\n`;
  return requireExited(runHook('-c', [script], { interpreter: 'bash', cwd, env }), 'executor contribution line');
}

describe('delivery to the executor prompt (#7143): runs the shipped line and the real CLI', { skip: skipUnless('bash', 'node') }, () => {
  test('an installed executor contribution is delivered once by the shipped line', async (t) => {
    const cwd = tmpDir(t, 'exec-contrib-consumer-');
    const home = tmpDir(t, 'exec-contrib-home-');
    const src = tmpDir(t, 'exec-contrib-cap-');
    fs.mkdirSync(path.join(cwd, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.planning', 'config.json'), JSON.stringify({ runtime: 'codex' }));
    fs.writeFileSync(path.join(src, 'capability.json'), JSON.stringify({
      id: 'executor-probe', role: 'feature', version: '0.1.0', title: 'executor-probe',
      description: 'Executor contribution probe.', tier: 'standard', requires: [],
      engines: { gsd: '>=1.13.0' }, runtimeCompat: { supported: ['*'], unsupported: [] },
      skills: [], agents: [], hooks: [], config: {}, steps: [], gates: [],
      contributions: [{ point: 'execute:wave:pre', into: 'executor', fragment: { inline: `${MARKER} /gsd:execute-phase` }, produces: [], consumes: [] }],
    }));
    const vars = { GSD_HOME: home, GSD_WORKSTREAM: '', GSD_PROJECT: '' };
    const installed = await runGsdToolsAsync(['capability', 'install', src, '--scope', 'project', '--yes', '--raw'], cwd, vars);
    assert.equal(installed.success, true, `install failed: ${installed.error || installed.output}`);

    const gsdRun = `gsd_run() { "${process.execPath.replaceAll('\\', '/')}" "${TOOLS_PATH.replaceAll('\\', '/')}" "$@"; }`;
    const r = runShippedLine(gsdRun, cwd, isolatedEnv({ home, override: { ...vars, GSD_WS: '' } }));
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, `EXECUTOR_CONTRIBUTIONS=${OPEN}\n<contribution from="executor-probe">\n${MARKER} $gsd-execute-phase\n</contribution>\n${CLOSE}\n`);
  });

  test('an unknown --runtime override is named on stderr, not dropped', (t) => {
    const cwd = tmpDir(t, 'exec-contrib-warn-');
    fs.mkdirSync(path.join(cwd, '.planning'), { recursive: true });
    const vars = { GSD_HOME: tmpDir(t, 'exec-contrib-warn-home-') };
    const render = (...extra) => runGsdToolsCaptured(
      ['loop', 'render-hooks', 'execute:wave:pre', '--runtime', 'bogus-runtime', ...extra], cwd, vars,
    );
    const first = render();
    assert.equal(first.exitCode, 0, first.stderr);
    const { warnings } = JSON.parse(first.stdout);
    assert.ok(Array.isArray(warnings), `no warnings array in: ${first.stdout}`);
    assert.equal(warnings.length, 1);
    const r = render('--into', 'executor');
    assert.equal(r.exitCode, 0, r.stderr);
    assert.notEqual(r.stderr, '');
  });

  test('--into with --active-cap is refused, not dropped', (t) => {
    const cwd = tmpDir(t, 'exec-contrib-cap-into-');
    fs.mkdirSync(path.join(cwd, '.planning'), { recursive: true });
    const r = runGsdToolsCaptured(
      ['loop', 'render-hooks', 'execute:wave:pre', '--active-cap', 'external-job', '--into', 'planner'], cwd,
      { GSD_HOME: tmpDir(t, 'exec-contrib-cap-into-home-') },
    );
    assert.equal(r.exitCode, 1, r.stdout);
    assert.equal(r.stdout, '');
  });

  test('a failing render prints an empty value and does not block', (t) => {
    const dir = tmpDir(t, 'exec-contrib-fail-');
    const r = runShippedLine('gsd_run() { printf junk; return 1; }', dir, isolatedEnv({ home: dir, override: { GSD_WS: '' } }));
    assert.equal(r.exitCode, 0, r.stderr);
    assert.equal(r.stdout, 'EXECUTOR_CONTRIBUTIONS=\n');
  });
});

// #7282: the command inside the delivered guidance must run from a consumer project.
describe('the external-job guidance command (#7282): runs the fragment line under real bash', { skip: process.platform === 'win32' ? 'POSIX sbatch stub' : skipUnless('bash', 'node') }, () => {
  const fence = () => fs.readFileSync(path.join(__dirname, '..', 'capabilities', 'external-job', 'fragments', 'execute-wave-pre.md'), 'utf8')
    .split('```bash')[1].split('```')[0];
  const project = (t) => {
    const cwd = tmpDir(t, 'ext-job-cmd-');
    fs.mkdirSync(path.join(cwd, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'sbatch'), '#!/bin/sh\necho 4242\n', { mode: 0o755 });
    return cwd;
  };
  const run = (cwd, command) => requireExited(runHook('-c', [
    `gsd_run() { "${process.execPath}" "${TOOLS_PATH}" "$@"; }\nPATH="$PWD:$PATH"\n${command}`,
  ], { interpreter: 'bash', cwd, env: isolatedEnv({ home: cwd }) }), 'external-job command');

  test('submits and writes the manifest', (t) => {
    const cwd = project(t);
    fs.writeFileSync(path.join(cwd, '.planning', 'config.json'), JSON.stringify({ runtime: 'codex' }));
    const command = fence().replaceAll('<plan_id>', '3.1').replaceAll('<phase>', '3')
      .replaceAll('<artifact_path>', 'out.h5').replaceAll('<verification_command>', 'test -s out.h5');
    const r = run(cwd, command);
    assert.equal(r.exitCode, 0, r.stderr);
    const manifest = JSON.parse(fs.readFileSync(path.join(cwd, '.planning', 'async-jobs', '4242.json'), 'utf8'));
    assert.deepEqual(manifest.expected_artifacts, ['out.h5']);
    assert.equal(manifest.verification_command, 'test -s out.h5');
    assert.equal(manifest.resume_command, '$gsd-execute-phase 3');
    assert.ok(manifest.submit_command.endsWith('--output=Artifacts/jobs/%j/out.log ./run.sh'), manifest.submit_command);
  });

  test('the guidance passes the named workstream to submit, before the sbatch command', (t) => {
    const command = fence().replace('GSD_WS=""', 'GSD_WS="--ws alpha"').replaceAll('<plan_id>', '3.1').replaceAll('<phase>', '3')
      .replaceAll('<artifact_path>', 'out.h5').replaceAll('<verification_command>', 'true');
    // A stub prints the argv that the shell hands to gsd_run.
    const r = requireExited(runHook('-c', [
      `gsd_run() { "${process.execPath}" -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' -- "$@"; }\n${command}`,
    ], { interpreter: 'bash', cwd: tmpDir(t, 'ext-job-ws-'), env: isolatedEnv({ home: tmpDir(t, 'ext-job-ws-home-') }) }), 'external-job argv');
    assert.equal(r.exitCode, 0, r.stderr);
    const argv = JSON.parse(r.stdout);
    assert.deepEqual(argv.slice(0, 3), ['external-job', 'submit', '--ws=alpha']);
  });

  test('submit --ws loads the config of the named workstream', (t) => {
    const cwd = project(t);
    const ws = path.join(cwd, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'config.json'), JSON.stringify({ external_job: { artifact_dir: 'AlphaJobs' } }));
    // `submit` prints its settings as text only, so a preload records what the loader hands the adapter.
    const spy = path.join(cwd, 'spy.cjs');
    const seen = path.join(cwd, 'seen.json');
    const loader = path.join(path.dirname(TOOLS_PATH), 'lib', 'config-loader.cjs');
    fs.writeFileSync(spy, `const loader = require(${JSON.stringify(loader)});
const fs = require('node:fs');
const load = loader.loadConfig;
const dirs = [];
loader.loadConfig = (...args) => {
  const config = load(...args);
  dirs.push(config.external_job?.artifact_dir ?? null);
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(dirs));
  return config;
};
`);
    const r = run(cwd, `"${process.execPath}" -r "${toPosixPath(spy)}" "${TOOLS_PATH}" external-job submit --ws=alpha --plan 3.1 --phase 3 --expected out --verify true -- sbatch`);
    assert.equal(r.exitCode, 0, r.stderr);
    assert.ok(JSON.parse(fs.readFileSync(seen, 'utf8')).includes('AlphaJobs'));
  });

  // `--json-errors` sits before any `--`: what follows `--` belongs to sbatch.
  test('refuses an unknown subcommand and a submit with a missing part', (t) => {
    const cwd = project(t);
    const bogus = run(cwd, 'gsd_run external-job bogus --json-errors');
    assert.equal(bogus.exitCode, 1);
    assert.equal(JSON.parse(bogus.stderr).reason, 'sdk_unknown_command');
    for (const args of ['submit --plan 3.1 --phase 3', 'submit --plan 3.1 --phase 3 --verify true -- sbatch', 'submit --plan 3.1 --phase 3 --expected a -- sbatch', 'poll', 'show']) {
      const r = run(cwd, `gsd_run external-job ${args.replace(/^(\w+)/, '$1 --json-errors')}`);
      assert.equal(r.exitCode, 1, args);
      assert.equal(JSON.parse(r.stderr).reason, 'usage', args);
    }
    assert.equal(fs.existsSync(path.join(cwd, '.planning', 'async-jobs')), false);
  });

  test('refuses a hostile flag value before any job is submitted', (t) => {
    const cwd = project(t);
    const tail = '--expected a --verify true -- sbatch';
    for (const args of [
      `submit --plan "" --phase 3 ${tail}`, `submit --plan "  " --phase 3 ${tail}`,
      `submit --plan=3.1 --phase 3 ${tail}`, `submit --plan 3.1 --plan 3.2 --phase 3 ${tail}`,
      `submit --plan --phase 3 ${tail}`, `submit --plan 3.1 --phase 3 --bogus x ${tail}`,
      'poll --job ""', 'show --job 1 --job 2',
      'submit --plan 3.1 --phase 3 --expected a --verify true', 'submit --plan 3.1 --phase 3 --expected a --verify true --',
      'submit --plan 3.1 --phase 3 --expected " , " --verify true -- sbatch',
    ]) {
      const r = run(cwd, `gsd_run external-job ${args.replace(/^(\w+)/, '$1 --json-errors')}`);
      assert.equal(r.exitCode, 1, args);
      assert.equal(JSON.parse(r.stderr).reason, 'usage', args);
    }
    assert.equal(fs.existsSync(path.join(cwd, '.planning', 'async-jobs')), false);
  });

  test('a shell metacharacter value is stored, never run', (t) => {
    const cwd = project(t);
    const r = run(cwd, "gsd_run external-job submit --plan 3.1 --phase 3 --expected out --verify 'true; touch PWNED' -- sbatch");
    assert.equal(r.exitCode, 0, r.stderr);
    const manifest = JSON.parse(fs.readFileSync(path.join(cwd, '.planning', 'async-jobs', '4242.json'), 'utf8'));
    assert.equal(manifest.verification_command, 'true; touch PWNED');
    assert.equal(fs.existsSync(path.join(cwd, 'PWNED')), false);
  });

  test('an adapter refusal is a typed error, not a crash', (t) => {
    const cwd = project(t);
    const r = run(cwd, 'gsd_run external-job show --job 999 --json-errors');
    assert.equal(r.exitCode, 1, r.stdout);
    assert.equal(JSON.parse(r.stderr).reason, 'unknown');
  });

  test('the project audit setting applies to a run with --cwd', (t) => {
    const cwd = project(t);
    fs.writeFileSync(path.join(cwd, '.planning', 'config.json'), JSON.stringify({ audit: { enabled: true } }));
    run(tmpDir(t, 'ext-job-elsewhere-'), `gsd_run external-job bogus --cwd "${cwd}"`);
    assert.ok(fs.existsSync(path.join(cwd, '.planning', '.gsd-trace.jsonl')), 'no audit trail in the project');
  });
});
