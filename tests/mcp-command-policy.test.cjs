'use strict';
/**
 * The commands that the MCP command tool starts, and the form in which it starts them (#7948).
 */

const { describe, test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const fc = require('./helpers/fast-check-setup.cjs');
const { createCanonicalTempDir, cleanup, runGsdTools, sandboxHome, scrubConfigLocationEnv } = require('./helpers.cjs');
const { CLI_SURFACE, GLOBAL_FLAGS, MCP_COMMANDS, MCP_REFUSED_COMMANDS } = require('../gsd-core/bin/lib/cli-surface.cjs');
const { resolveMcpCommand } = require('../gsd-core/bin/lib/mcp-command-policy.cjs');
const {
  COMMAND_CONFIG_KEYS, CONFIG_DEFAULTS, NON_COMMAND_CONFIG_KEYS, isCommandConfigKey,
} = require('../gsd-core/bin/lib/configuration.cjs');
const SCHEMA = require('../gsd-core/bin/shared/config-schema.manifest.json');
const { VALID_CONFIG_KEYS, getCapabilityConfigSchema } = require('../gsd-core/bin/lib/config-schema.cjs');
const { dispatchGsdCommand } = require('../gsd-core/bin/lib/shell-command-projection.cjs');

let base;
let root;
let outside;

before(() => {
  base = createCanonicalTempDir();
  root = path.join(base, 'project');
  outside = path.join(base, 'outside');
  for (const dir of [path.join(root, '.planning', 'phases'), path.join(root, 'sub'), outside, `${root}-next`]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(root, '.planning', 'STATE.md'), '---\nstatus: planning\n---\n# State\n\n**Status:** planning\n');
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n\n## Milestone v1.0\n\n### Phase 1: One\n');
  // A junction needs no privilege on Windows; other platforms ignore the type.
  fs.symlinkSync(outside, path.join(root, 'out'), 'junction');
  fs.symlinkSync(outside, path.join(root, '.planning', 'out'), 'junction');
});

after(() => cleanup(base));

/** One call of the policy, in the shape that the MCP tool receives it. */
function call(tokens, more = {}) {
  const [family, ...args] = tokens;
  return resolveMcpCommand({ family, args, root, ...more });
}

function accepted(tokens, more) {
  const result = call(tokens, more);
  assert.equal(result.ok, true, `${JSON.stringify(tokens)}: ${result.reason}`);
  return result;
}

function refused(tokens, more) {
  const result = call(tokens, more);
  assert.equal(result.ok, false, `${JSON.stringify(tokens)} is accepted`);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0);
  assert.equal(result.reason.includes(base), false, 'a reason shows no path of the machine');
  return result;
}

/** The words of a registry key, as a client types them. */
const wordsOf = (key) => key.split('.');

describe('each setting that holds a command is marked', () => {
  const names = () => [...VALID_CONFIG_KEYS, ...Object.keys(getCapabilityConfigSchema())];

  test('a key with a command-like name is in the list or is a named exception', () => {
    const unmarked = names().filter((key) => /_(command|script|cmd)$/.test(key)
      && !COMMAND_CONFIG_KEYS.includes(key) && !NON_COMMAND_CONFIG_KEYS.includes(key));
    assert.deepEqual(unmarked, []);
  });

  test('each listed key is a config key, and no key is in both lists', () => {
    const known = new Set(names());
    for (const key of [...COMMAND_CONFIG_KEYS, ...NON_COMMAND_CONFIG_KEYS]) assert.ok(known.has(key), key);
    assert.deepEqual(COMMAND_CONFIG_KEYS.filter((key) => NON_COMMAND_CONFIG_KEYS.includes(key)), []);
    for (const key of COMMAND_CONFIG_KEYS) assert.equal(isCommandConfigKey(key), true, key);
    for (const key of NON_COMMAND_CONFIG_KEYS) assert.equal(isCommandConfigKey(key), false, key);
  });

  test('a command-like name that a capability of a project declares is a command key', () => {
    assert.equal(isCommandConfigKey('example.after_command'), true);
    assert.equal(isCommandConfigKey('workflow.research'), false);
  });

  test('a name that the user chooses in a family of the schema is not a command key', () => {
    for (const key of [
      'agent_skills.build_command', 'agent_tools.deploy_command', 'features.run_cmd', 'claude_md_assembly.blocks.a_script',
      'model_overrides.x_script', 'effort.agent_overrides.x_command', 'fast_mode.agent_overrides.x_command',
      'execute.models.a_script',
    ]) assert.equal(isCommandConfigKey(key), false, key);
  });
});

// A new setting stops these tests until a person says whether GSD runs its value.
describe('each string setting is classified as run or not run', () => {
  const words = (text) => text.trim().split(/\s+/);
  const builtin = (key) => key.split('.').reduce((at, part) => at?.[part], CONFIG_DEFAULTS);

  /** The central keys that can hold a string, and the string keys of the shipped capabilities. */
  const stringKeys = () => [
    ...[...VALID_CONFIG_KEYS].filter((key) => ['undefined', 'string'].includes(typeof builtin(key)) || builtin(key) === null),
    ...Object.entries(getCapabilityConfigSchema()).filter(([, slice]) => slice.type === 'string').map(([key]) => key),
  ];

  /**
   * Not run as a command, but a workflow or an agent puts the value into a shell line. Since #7976 GSD refuses a
   * value that is not safe there, or the line reads the value into a shell variable.
   */
  const IN_A_SHELL_LINE = words(`
    git.base_branch git.milestone_branch_template git.phase_branch_template git.quick_branch_template
    graphify.graph_path mempalace.wing project_code
  `);

  /** Reviewed: GSD does not run the value. */
  const NOT_RUN = IN_A_SHELL_LINE.concat(words(`
    agent_skills_security.trusted_global_roots agent_tools audit.enabled capabilities.strict_known_registries
    claude_md_assembly.mode claude_md_path code_quality.fallow.enabled code_quality.fallow.mcp
    code_quality.fallow.profile code_quality.fallow.scope context effort.default
    executor.stall_detect_interval_minutes executor.stall_threshold_minutes features.global_learnings
    features.thinking_partner git.allow_default_branch_commits git.branching_strategy git.protected_branches
    git.repo_tagging granularity graphify.build_timeout hooks.commit_types hooks.community
    hooks.context_critical_threshold hooks.context_warning_threshold hooks.secret_read_exempt jina keenable_search
    learnings.max_inject manager.flags.discuss manager.flags.execute manager.flags.plan mode model_policy.budget
    model_policy.high model_policy.low model_policy.medium model_policy.provider model_profile perplexity
    phase_id_convention phase_naming plan_review.source_grounding_authority planner.stall_detect_interval_minutes
    planner.stall_threshold_minutes planning.chunked_parallel ref_search response_language
    review.default_reviewers review.max_prompt_tokens review.max_prompt_tokens_per_reviewer review.parallel_lanes
    runtime serply_search statusline.context_position statusline.show_context_tokens statusline.show_git
    statusline.show_state_freshness statusline.state_format tavily_search webrouter_search
    workflow.context_guard_mode workflow.cross_ai_execution workflow.cross_ai_timeout workflow.discuss_mode
    workflow.human_verify_mode workflow.mvp_mode workflow.plan_chunked workflow.plan_review_convergence
    workflow.post_merge_gate workflow.specless_probe_fallback workflow.test_gate_timeout workflow.use_worktrees
    workflow.worktree_skip_hooks
    claude_orchestration.min_agent_sdk_version external_job.artifact_dir review.effort.claude
    review.effort.codex review.effort.opencode review.llama_cpp_host review.lm_studio_host review.models.agy
    review.models.claude review.models.codex review.models.cursor review.models.kimi-code review.models.llama_cpp
    review.models.lm_studio review.models.ollama review.models.opencode review.ollama_host
  `));

  test('each string setting is run as a command or is reviewed as not run', () => {
    const unclassified = stringKeys().filter((key) => (
      !COMMAND_CONFIG_KEYS.includes(key) && !NON_COMMAND_CONFIG_KEYS.includes(key) && !NOT_RUN.includes(key)
    ));
    assert.deepEqual(unclassified, [], 'Classify each of these settings. If GSD or a workflow runs the value, add it to '
      + 'COMMAND_CONFIG_KEYS in src/configuration.cts. If not, add it to NOT_RUN in this test.');
  });

  test('each reviewed name is a setting that is not a command key', () => {
    const known = new Set([...VALID_CONFIG_KEYS, ...Object.keys(getCapabilityConfigSchema())]);
    for (const key of NOT_RUN) {
      assert.ok(known.has(key), `${key} is not a setting: remove it from NOT_RUN`);
      assert.equal(isCommandConfigKey(key), false, key);
    }
  });

  test('each family of names that the user chooses is reviewed as not run', () => {
    const reviewed = words(`
      agent_tools agent_skills features claude_md_assembly model_profile_overrides models granularities
      dynamic_routing model_overrides effort effort fast_mode fast_mode review model_policy execute phase_commit_docs
    `);
    const families = SCHEMA.dynamicKeyPatterns.map((family) => family.source.slice(1).split('\\.')[0]);
    assert.deepEqual(families, reviewed, 'A family of setting names changed. If GSD runs a value of the new family, '
      + 'isCommandConfigKey in src/configuration.cts must not exempt it. Then update this list.');
  });
});

describe('each command states whether MCP can start it', () => {
  test('each key of the registry is in exactly one of the two lists', () => {
    const listed = [...MCP_COMMANDS, ...MCP_REFUSED_COMMANDS];
    assert.equal(new Set(listed).size, listed.length, 'a key is listed two times');
    assert.deepEqual([...listed].sort(), Object.keys(CLI_SURFACE).sort());
  });

  test('the statement of each key agrees with its list', () => {
    for (const key of MCP_COMMANDS) assert.equal(CLI_SURFACE[key].mcp, true, key);
    for (const key of MCP_REFUSED_COMMANDS) assert.equal(CLI_SURFACE[key].mcp, false, key);
  });

  test('the lists are frozen', () => {
    assert.ok(Object.isFrozen(MCP_COMMANDS));
    assert.ok(Object.isFrozen(MCP_REFUSED_COMMANDS));
  });

  test('a refused command declares no text value', () => {
    for (const key of MCP_REFUSED_COMMANDS) assert.equal(CLI_SURFACE[key].mcpText, undefined, key);
  });
});

describe('what an execute-phase run adds is not available from MCP (#7879)', () => {
  test('its commands do not start', () => {
    for (const key of [
      'check.executor-prompt', 'check.hook-gate', 'check.orchestrator-root', 'check.plan-completion',
      'check.plan-isolation', 'check.plan-progress', 'check.prior-verifications', 'check.safe-resume',
      'check.sequential-dispatch', 'review.disposition', 'run.dispatch', 'run.test-files', 'run.wave',
      'todos.close-phase',
    ]) refused(wordsOf(key));
  });

  test('classify-failure takes text, and does not take a reply file, which it removes', () => {
    accepted(['agent.classify-failure', 'rate limit']);
    for (const tokens of [
      ['agent.classify-failure', '--reply-file', 'sub/gsd-reply-x'],
      ['agent', 'classify-failure', '--reply-file=sub/gsd-reply-x'],
    ]) assert.match(refused(tokens).reason, /--reply-file is not available from MCP/);
  });
});

// A new setting stops this test until a person says whether its value names a file or folder.
describe('each setting is a path setting, a text setting, or a command setting', () => {
  const {
    MCP_PATH_SETTINGS, MCP_TEXT_SETTINGS, MCP_PATH_FAMILIES, MCP_TEXT_FAMILIES,
  } = require('../gsd-core/bin/lib/mcp-command-policy.cjs');
  const names = () => [...new Set([...VALID_CONFIG_KEYS, ...Object.keys(getCapabilityConfigSchema())])];
  const covers = (entry, name) => (entry.endsWith('.*') ? name.startsWith(entry.slice(0, -1)) : entry === name);
  const entries = () => [...MCP_PATH_SETTINGS, ...MCP_TEXT_SETTINGS, ...COMMAND_CONFIG_KEYS];

  test('each setting is in exactly one group', () => {
    const wrong = names().filter((name) => entries().filter((entry) => covers(entry, name)).length !== 1);
    assert.deepEqual(wrong, [], 'Add each of these settings to MCP_PATH_SETTINGS or MCP_TEXT_SETTINGS in '
      + 'src/mcp-command-policy.cts: the first for a value that names a file or folder.');
  });

  test('each entry of a group names a setting', () => {
    const stale = [...MCP_PATH_SETTINGS, ...MCP_TEXT_SETTINGS].filter((entry) => !names().some((name) => covers(entry, name)));
    assert.deepEqual(stale, []);
  });

  test('each family of names is in exactly one group', () => {
    const families = [...new Set(SCHEMA.dynamicKeyPatterns.map((family) => family.topLevel))];
    assert.deepEqual([...MCP_PATH_FAMILIES, ...MCP_TEXT_FAMILIES].sort(), families.sort());
  });
});

describe('a value that is text is not checked as a path', () => {
  const choices = (value) => ['config-new-project', JSON.stringify(value)];

  test('config-set of a text setting takes any text', () => {
    for (const tokens of [
      ['config-set', 'response_language', '~ German'],
      ['config-set', 'response_language', 'a/../b'],
      ['config-set', 'git.base_branch', '/release'],
      ['config-set', 'review.models.codex', '/models/x'],
      ['config-set', 'model_overrides.gsd-planner', '/models/x'],
      ['config-set', 'response_language', '~ German', '--dry-run'],
    ]) accepted(tokens);
  });

  test('config-set of a path setting, or of a name that is not listed, keeps the path in the project', () => {
    for (const key of ['graphify.graph_path', 'claude_md_path', 'external_job.artifact_dir', 'agent_skills.gsd-planner', 'no.such_key']) {
      accepted(['config-set', key, 'sub/x']);
      for (const value of [outside, '../x', '~/x', 'out/x']) refused(['config-set', key, value]);
    }
  });

  test('config-set reads a JSON value of a path setting as the command does', () => {
    accepted(['config-set', 'planning.sub_repos', '["sub"]']);
    for (const value of [JSON.stringify([outside]), '["sub","../x"]', JSON.stringify(outside), '["\\u002e\\u002e/x"]']) {
      refused(['config-set', 'planning.sub_repos', value]);
    }
  });

  test('config-new-project follows the same rule', () => {
    accepted(choices({ response_language: '~ German', git: { base_branch: '/release' }, models: { planning: '/m' } }));
    accepted(choices({ claude_md_path: 'sub/CLAUDE.md', planning: { sub_repos: ['sub'] } }));
    for (const value of [
      { claude_md_path: path.join(outside, 'CLAUDE.md') },
      { graphify: { graph_path: '../graph.json' } },
      { planning: { sub_repos: ['sub', outside] } },
      { agent_skills: { 'gsd-planner': ['~/skill'] } },
    ]) {
      refused(choices(value));
      refused(['config-new-project', '--dry-run', JSON.stringify(value)]);
    }
  });

  test('template fill takes JSON text in --fields', () => {
    accepted(['template', 'fill', 'summary', '--phase', '1', '--fields', '{"one-liner":"adds login, /healthz"}']);
  });

  test('config-get only prints --default; another command keeps the check', () => {
    accepted(['config-get', 'external_job.artifact_dir', '--default', '/tmp/jobs']);
    refused(['state', 'json', '--default', outside]);
  });
});

describe('a text setting of the git section does not start with "-"', () => {
  const reason = (name) => `A value of "${name}" must not start with "-".`;
  const control = (name) => `A value of "${name}" must not hold a control character.`;
  const nested = (name, value) => ({ git: { [name.slice('git.'.length)]: value } });
  const bothRefuse = (name, value, chosen = value, expected = reason(name)) => {
    for (const tokens of [
      ['config-set', name, value],
      ['config-new-project', JSON.stringify(nested(name, chosen))],
      ['config-new-project', '--dry-run', JSON.stringify(nested(name, chosen))],
      ['config-new-project', JSON.stringify({ [name]: chosen })],
    ]) assert.equal(refused(tokens).reason, expected, JSON.stringify(tokens));
  };

  test('a value that starts with "-" is refused, also after blanks', () => {
    for (const value of ['-x', '--name=value', ' -x']) bothRefuse('git.base_branch', value);
    bothRefuse('git.phase_branch_template', '-x');
  });

  test('a string inside a JSON value is checked', () => {
    bothRefuse('git.protected_branches', '["main","-x"]', ['main', '-x']);
    bothRefuse('git.protected_branches', '["\\u0020-x"]', [' -x']);
  });

  test('a value that holds a control character is refused, at any position', () => {
    const name = 'git.base_branch';
    for (const value of ['\u0000-x', '\t-x', 'main\u0000x', 'main\u007f', 'main\n', '\u001fmain']) {
      bothRefuse(name, value, value, control(name));
    }
    const list = 'git.protected_branches';
    bothRefuse(list, '["main","\\u0000-x"]', ['main', '\u0000-x'], control(list));
  });

  test('other values, and settings of other sections, pass', () => {
    accepted(['config-set', 'git.base_branch', 'entwicklung-\u00e4']);
    accepted(['config-new-project', JSON.stringify(nested('git.base_branch', 'entwicklung-\u00e4'))]);
    accepted(['config-set', 'git.protected_branches', '[\n  "main"\n]']);
    for (const value of ['/release', 'main', 'gsd/{phase}', 'release-1', 'a -b']) {
      accepted(['config-set', 'git.base_branch', value]);
      accepted(['config-new-project', JSON.stringify(nested('git.base_branch', value))]);
    }
    accepted(['config-set', 'git.protected_branches', '["main","release-1"]']);
    accepted(['config-new-project', JSON.stringify(nested('git.protected_branches', ['main', 'release-1']))]);
    accepted(['config-set', 'response_language', '-x']);
    accepted(['config-new-project', JSON.stringify({ response_language: '-x' })]);
  });
});

describe('a refused command does not start', () => {
  const spellings = {
    'words': (words) => words,
    'dotted': (words) => [words.join('.')],
    'after query': (words) => ['query', ...words],
    'dotted after query': (words) => ['query', words.join('.')],
    'after a global flag': (words) => ['--ws', 'alpha', ...words],
    'after a global flag in the = form': (words) => ['--cwd=sub', ...words],
    'after --raw': (words) => ['--raw', ...words],
  };
  for (const [name, spell] of Object.entries(spellings)) {
    test(name, () => {
      for (const key of MCP_REFUSED_COMMANDS) refused(spell(wordsOf(key)));
    });
  }
});

describe('a command that runs a program of the caller is not available (#7875)', () => {
  test('each gsd_exec command states no MCP start, and the refusal names gsd_exec', () => {
    const exec = Object.keys(CLI_SURFACE).filter((key) => CLI_SURFACE[key].launcher === 'gsd_exec');
    assert.ok(exec.includes('run-with-timeout'));
    for (const key of exec) {
      assert.notEqual(CLI_SURFACE[key].mcp, true, key);
      assert.match(refused(wordsOf(key)).reason, /gsd_exec/, key);
    }
  });
});

describe('each command that writes a path that the client names is examined for config.json (#7948)', () => {
  /** Why the write of each of these verbs cannot remove a command setting. */
  const NOT_A_CONFIG_WRITER = {
    'audit-open.acknowledge': 'writes only a Markdown artifact that the audit lists',
    commit: 'hands the paths to git and writes no content',
    'from-gsd2': 'commandSettingRefusal examines the folder that it imports into',
    'review.archive-pass': 'writes a copy of REVIEW.md with a fixed name',
    'review.open-findings': 'writes only <phase>-REVIEW-CARRIED.md',
    'stamp-codebase-map': 'writes only the codebase map files, by their fixed names',
    'template.fill': 'reads a plan number and writes a Markdown file with a fixed name',
    'todo.complete': 'moves a file of todos/pending, by a plain file name',
    'verification.append-audit': 'writes only *-SECURITY.md and *-VALIDATION.md',
  };

  test('a declared writer is in FILE_WRITERS or has a reason here, and no entry is stale', () => {
    const { FILE_WRITERS } = require('../gsd-core/bin/lib/mcp-command-policy.cjs');
    const writers = Object.keys(CLI_SURFACE)
      .filter((key) => CLI_SURFACE[key].mcp === true)
      .filter((key) => CLI_SURFACE[key].writeTargets?.length || CLI_SURFACE[key].handlerPaths?.length);
    const examined = Object.keys(FILE_WRITERS).map((command) => command.replace(' ', '.'));
    assert.deepEqual([...examined, ...Object.keys(NOT_A_CONFIG_WRITER)].sort(), writers.sort());
  });
});

describe('a file or folder argument of a command stays in the project (#7948)', () => {
  test('no command that takes --repo-root is available', () => {
    const keys = Object.keys(CLI_SURFACE).filter((key) => CLI_SURFACE[key].readPaths?.includes('repo-root'));
    assert.ok(keys.length > 0);
    for (const key of keys) assert.notEqual(CLI_SURFACE[key].mcp, true, key);
  });

  for (const [name, tokens] of Object.entries({
    'ingest-docs cycle-check --dir': (value) => ['ingest-docs', 'cycle-check', '--dir', value],
    'milestone release-tags --map': (value) => ['milestone', 'release-tags', '--map', value],
    'milestone release-tags --map=': (value) => ['milestone', 'release-tags', `--map=${value}`],
  })) {
    test(name, () => {
      accepted(tokens('.planning'));
      for (const value of ['../x', outside, 'out/x', '.planning/out/x']) refused(tokens(value));
    });
  }
});

describe('only declared commands start', () => {
  for (const tokens of [
    ['no-such-family'],
    ['no-such-family', 'status'],
    ['state', 'no-such-verb'],
    ['.state'],
    ['query'],
    ['query', 'query', 'state'],
    ['--raw'],
    ['constructor'],
    ['__proto__'],
    ['toString'],
    ['state', 'toString'],
    ['toString.name'],
    ['query', 'query', 'websearch', 'x'],
  ]) {
    test(JSON.stringify(tokens), () => { refused(tokens); });
  }

  for (const [name, input] of Object.entries({
    'an empty family': { family: '' },
    'a family that is not a string': { family: 7 },
    'a subcommand that is not a string': { family: 'state', subcommand: {} },
    'args that are not a list': { family: 'state', args: 'json' },
    'an argument that is not a string': { family: 'state', args: ['json', 1] },
  })) {
    test(name, () => {
      const result = resolveMcpCommand({ ...input, root });
      assert.equal(result.ok, false);
      assert.equal(typeof result.reason, 'string');
    });
  }
});

describe('--run, which loads the record of a workflow run, is refused (#7877)', () => {
  const words = ['state', 'json'];
  for (const [form, flag] of [['two words', ['--run', 'add-phase-0123456789abcdef']], ['=', ['--run=add-phase-0123456789abcdef']]]) {
    for (const [position, tokens] of [['first', [...flag, ...words]], ['last', [...words, ...flag]]]) {
      test(`${form}, ${position}`, () => {
        assert.equal(refused(tokens).reason, '--run is not available from MCP.');
      });
    }
  }

  test('the same command without the flag resolves', () => { accepted(words); });

  const id = 'add-phase-0123456789abcdef';
  for (const tokens of [
    [...words, '--default', `--run=${id}`],
    [...words, '--default', '--run', id],
    [...words, '--pick', `--run=${id}`],
    [...words, '--ws', `--run=${id}`],
    [...words, '--run', id, `--run=${id}`],
    ['query', `--run=${id}`, ...words],
    ['query', ...words, '--default', `--run=${id}`],
    ['state.json', `--run=${id}`],
    ['state.json', '--default', '--run', id],
  ]) {
    test(tokens.join(' '), () => {
      assert.equal(refused(tokens).reason, '--run is not available from MCP.');
    });
  }
});

// The policy reads the tokens before main() does, and passes its own order of them on. So it must know each global
// flag of main(), and none of its readers may take one as the value of another.
describe('each global flag of main() is known to the policy', () => {
  const allFlags = [...new Set([...GLOBAL_FLAGS.valueFlags, ...GLOBAL_FLAGS.booleanFlags, ...GLOBAL_FLAGS.eqFlags])];
  const formsOf = (flag) => [
    ...(GLOBAL_FLAGS.valueFlags.includes(flag) ? [[`--${flag}`, 'x']] : []),
    ...(GLOBAL_FLAGS.booleanFlags.includes(flag) ? [[`--${flag}`]] : []),
    ...(GLOBAL_FLAGS.eqFlags.includes(flag) ? [[`--${flag}=x`]] : []),
  ];
  const isGlobal = (token) => allFlags.some((flag) => token === `--${flag}` || token.startsWith(`--${flag}=`));
  // main() reads these two before --run, and so does the policy: as their value, --run is a flag with no value.
  const readBeforeRun = ['cwd', 'project-dir'];

  for (const flag of allFlags) {
    test(`--${flag}: the policy reads it, or refuses it by a reason of its own`, () => {
      for (const form of formsOf(flag)) {
        const result = call(['state', 'json', ...form]);
        if (!result.ok) assert.doesNotMatch(result.reason, /A global flag is left/, form.join(' '));
      }
    });
  }

  for (const before of GLOBAL_FLAGS.valueFlags) {
    test(`--${before} before each other flag takes none of them as its value`, () => {
      for (const flag of allFlags) {
        for (const form of formsOf(flag)) {
          const tokens = ['state', 'json', `--${before}`, ...form];
          const result = call(tokens);
          if (!call(['state', 'json', ...form]).ok) assert.equal(result.ok, false, tokens.join(' '));
          if (flag === 'run' && !readBeforeRun.includes(before)) {
            assert.equal(result.reason, '--run is not available from MCP.', tokens.join(' '));
          }
          if (!result.ok) continue;
          for (const [at, token] of result.args.entries()) {
            if (!GLOBAL_FLAGS.valueFlags.some((name) => token === `--${name}`)) continue;
            assert.equal(isGlobal(result.args[at + 1] ?? ''), false, `${tokens.join(' ')}: ${result.args.join(' ')}`);
          }
        }
      }
    });
  }
});

describe('a workflow run is not read for an MCP call (#7877)', () => {
  const RUN_REFUSAL = '--run is not available from MCP.';

  /** A project with a run record for each description, and the two files that a replaced `@run:` would name. */
  function makeRunProject(t) {
    const dir = createCanonicalTempDir();
    t.after(() => cleanup(dir));
    t.after(scrubConfigLocationEnv());
    sandboxHome(t, dir);
    fs.mkdirSync(path.join(dir, '.planning'));
    const config = path.join(dir, '.planning', 'config.json');
    const notes = path.join(dir, '.planning', 'NOTES.md');
    fs.writeFileSync(config, '{"workflow":{"research":true}}\n');
    fs.writeFileSync(notes, '---\nstatus: open\n---\n# Notes\n');
    const start = (description) => {
      const started = runGsdTools(['run', 'start', 'add-phase', '--', description], dir);
      assert.equal(started.success, true, started.error);
      return JSON.parse(started.output).run;
    };
    const calls = [
      { file: config, words: ['config-set', '@run:description', 'false'], id: start('workflow.research') },
      {
        file: notes,
        words: ['frontmatter', 'set', '@run:description', '--field', 'status', '--value', 'done'],
        id: start('.planning/NOTES.md'),
      },
    ];
    return { dir, calls };
  }

  test('the MCP server refuses the flag in each place, and no file changes', (t) => {
    const { handleMessage } = require('../gsd-core/bin/lib/mcp-server.cjs');
    const { dir, calls } = makeRunProject(t);
    for (const { file, words, id } of calls) {
      const [family, ...args] = words;
      const bytes = fs.readFileSync(file);
      for (const request of [
        { family: `--run=${id}`, args: words },
        { family, args: [`--run=${id}`, ...args] },
        { family, args: [...args, `--run=${id}`] },
        { family, args: [...args, '--run', id] },
        { family, args: [...args, '--default', `--run=${id}`] },
        { family, args: [...args, '--pick', `--run=${id}`] },
        { family, args: [...args, '--ws', `--run=${id}`] },
      ]) {
        const { result } = handleMessage(
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'gsd_invoke_command', arguments: request } },
          { cwd: dir },
        );
        assert.equal(result.isError, true, JSON.stringify(request));
        assert.equal(result.content[0].text, RUN_REFUSAL, JSON.stringify(request));
        assert.deepEqual(fs.readFileSync(file), bytes, JSON.stringify(request));
      }
    }
  });

  // The second layer, with no policy before it: main() itself, started as the MCP server starts it.
  test('main() refuses the flag for a call with the MCP mark, and reads the record without the mark', (t) => {
    const { dir, calls } = makeRunProject(t);
    for (const { file, words, id } of calls) {
      const [family, ...args] = words;
      const request = { family, args: [...args, `--run=${id}`], cwd: dir };
      const bytes = fs.readFileSync(file);

      const marked = dispatchGsdCommand({ ...request, env: { GSD_MCP_CALL: '1' } });
      assert.equal(marked.ok, false, marked.stdout);
      const failure = JSON.parse(marked.stderr);
      assert.deepEqual([failure.reason, failure.message], ['usage', RUN_REFUSAL]);
      assert.deepEqual(fs.readFileSync(file), bytes);

      const unmarked = dispatchGsdCommand(request);
      assert.equal(unmarked.ok, true, unmarked.stderr);
      assert.notDeepEqual(fs.readFileSync(file), bytes, 'the record gave the argument its value');
    }
  });
});

describe('the project root of a call', () => {
  for (const flag of ['--cwd', '--project-dir']) {
    for (const form of ['two words', '=']) {
      const tokens = (value, position) => {
        const pair = form === '=' ? [`${flag}=${value}`] : [flag, value];
        return position === 'first' ? [...pair, 'state', 'json'] : ['state', 'json', ...pair];
      };
      for (const position of ['first', 'last']) {
        test(`${flag} (${form}, ${position}): the root and a folder in it are accepted`, () => {
          for (const value of [root, '.', 'sub', path.join(root, 'sub')]) {
            const result = accepted(tokens(value, position));
            const expected = path.resolve(root, value);
            if (flag === '--cwd') {
              assert.equal(result.cwd, expected);
              assert.equal(result.args.includes('--cwd'), false);
            } else {
              assert.equal(result.cwd, root);
              assert.equal(result.args[result.args.indexOf('--project-dir') + 1], expected);
            }
          }
        });

        test(`${flag} (${form}, ${position}): a folder that is not in the root is refused`, () => {
          for (const value of ['..', base, outside, `${root}-next`, 'out', 'sub/../..', '.planning/STATE.md', 'absent']) {
            refused(tokens(value, position));
          }
        });
      }
    }

    test(`${flag}: a missing value, or a second occurrence, is refused`, () => {
      refused(['state', 'json', flag]);
      refused(['state', 'json', `${flag}=`]);
      refused(['state', 'json', flag, '--raw']);
      refused(['state', 'json', flag, '.', flag, '.']);
      refused(['state', 'json', `${flag}=.`, flag, '.']);
    });
  }
});

describe('a file argument stays in the project', () => {
  const positional = (value) => ['frontmatter', 'get', value];

  test('a value in the root is accepted', () => {
    for (const value of ['.planning/STATE.md', './new-file.md', 'sub', 'a..b', 'HEAD~3']) accepted(positional(value));
    accepted(positional(path.join(root, '.planning', 'STATE.md')));
  });

  const bad = () => [
    '..', '../x', '.planning/../../x', 'sub/../sub', outside, path.join(outside, 'x'), `${root}-next/x`,
    '~', '~/x', 'out', 'out/x', 'x\0y',
  ];

  test('a positional word outside the root is refused', () => {
    for (const value of bad()) refused(positional(value));
  });

  test('a flag value outside the root is refused', () => {
    for (const value of bad()) {
      refused(['state', 'add-decision', '--summary-file', value]);
      refused(['state', 'add-decision', `--summary-file=${value}`]);
    }
  });

  test('a part of a comma list is checked', () => {
    accepted(['commit', 'message', '--files', '.planning/a.md,.planning/b.md']);
    for (const value of bad()) refused(['frontmatter', 'get', `.planning/a.md,${value}`]);
  });

  test('each word of a list flag is checked', () => {
    accepted(['commit', 'message', '--files', '.planning/a.md', '.planning/b.md']);
    refused(['commit', 'message', '--files', '.planning/a.md', '../b.md']);
    refused(['commit', 'message', '--files-removed', outside]);
  });

  test('a value is also checked from the folder of the call', () => {
    accepted(['frontmatter', 'get', 'STATE.md', '--cwd', '.planning']);
    refused(['frontmatter', 'get', 'out/x', '--cwd', '.planning']);
  });

  test('a path in a configured planning store is accepted', () => {
    const file = path.join(outside, 'STATE.md');
    refused(['frontmatter', 'get', file]);
    accepted(['frontmatter', 'get', file], { store: outside });
    accepted(['frontmatter', 'get', 'out/STATE.md'], { store: outside });
    refused(['frontmatter', 'get', path.join(base, 'x')], { store: outside });
    refused(['state', 'json', '--cwd', outside], { store: outside });
  });
});

describe('each value of a file list is a path', () => {
  for (const [name, tokens] of Object.entries({
    'a second word of --files': () => ['commit', 'msg', '--files', 'a.md', outside],
    'a second --files': () => ['commit', 'msg', '--files', 'a.md', '--files', outside],
    '--files in the = form': () => ['commit', 'msg', `--files=${outside}`],
    'a word after a boolean flag in the list': () => ['commit', 'msg', '--files', 'a.md', '--amend', outside],
    'a word of --files-removed': () => ['commit', 'msg', '--files-removed', outside],
    'the value of --resume': () => ['init.quick', 'text', '--resume', outside],
    'the value of --id': () => ['phase', 'add', 'text', '--id', outside],
    // `verification fingerprint` trims each part of the list that it splits at the commas.
    'a part after a comma and a space': () => ['verification', 'fingerprint', '.planning', '--files', `a.md, ${outside}`],
    'a part after a space in the = form': () => ['verification', 'fingerprint', '.planning', `--files=a.md, ${outside}`],
    'a part that starts with ~ after a space': () => ['verification', 'fingerprint', '.planning', '--files', 'a.md, ~/x'],
  })) {
    test(name, () => { refused(tokens()); });
  }
});

describe('a text value that has path characters', () => {
  for (const tokens of [
    ['config-set', 'project.note', 'about ~3 days, see /tmp'],
    ['config-set', 'project.note', 'one, two/three and/or more'],
    ['quick-tasks-append', 'task', '--directory', '../notes/ and ~/x'],
    ['quick-batch', 'complete', '--directory', '../notes/ and ~/x'],
    ['state', 'add-roadmap-evolution', '--note', '../notes moved'],
    ['state', 'record-session', '--stopped-at', '../notes, line 3'],
    ['state', 'patch', '--Status', '../notes'],
  ]) {
    test(tokens.join(' '), () => { accepted(tokens); });
  }
});

describe('free text is not a path', () => {
  const text = '/gsd:plan-phase reads ../notes and ~/x';
  for (const tokens of [
    ['commit', text],
    ['commit', text, 'and', '..', '--files', '.planning/STATE.md'],
    ['state', 'add-decision', '--summary', text, '--rationale', text],
    ['state', 'add-blocker', '--text', text],
    ['state', 'update', 'Status', text],
    ['state', 'patch', '--Status', text],
    ['phase', 'add', text],
    ['generate-slug', text],
    ['agent', 'classify-failure', text],
    ['windows', 'waive', '1', text],
    ['frontmatter', 'set', '.planning/STATE.md', '--field', 'note', '--value', text],
    ['quick-batch', 'parse-args', '--', text],
    ['phase', 'insert', '1', text],
  ]) {
    test(tokens.slice(0, 2).join(' '), () => { accepted(tokens); });
  }

  test('the other values of the same command are still checked', () => {
    refused(['state', 'add-decision', '--summary', text, '--summary-file', '../x']);
    refused(['commit', text, '--files', '../x']);
    refused(['frontmatter', 'set', '../x', '--field', 'note', '--value', text]);
    refused(['windows', 'append', '--description', text, '--file', '../x']);
  });
});

describe('a bare --', () => {
  test('the tokens after it are not read as global flags', () => {
    const result = accepted(['quick-batch', 'parse-args', '--', '--cwd', 'sub']);
    assert.equal(result.cwd, root);
    assert.deepEqual(result.args, ['--', '--cwd', 'sub']);
  });

  test('a global flag before it stays before it', () => {
    const result = accepted(['state', 'json', '--ws', 'alpha', '--', 'x']);
    assert.ok(result.args.indexOf('--ws') < result.args.indexOf('--'));
  });

  test('a value after it is checked as a path', () => {
    refused(['state', 'json', '--', '../x']);
    refused(['quick-batch', 'parse-args', '--cwd', '..', '--', 'x']);
  });

  test('--raw and --json-errors still apply to the dispatched command', (t) => {
    const project = createCanonicalTempDir();
    t.after(() => cleanup(project));
    fs.mkdirSync(path.join(project, '.planning'));
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), '{"model_profile":"balanced"}');
    const run = (args) => dispatchGsdCommand({ family: 'config-get', args, cwd: project });
    const plain = run(['model_profile']);
    assert.equal(plain.ok, true, plain.stderr);
    const dashed = run(['model_profile', '--']);
    assert.equal(dashed.ok, true, dashed.stderr);
    assert.equal(dashed.stdout, plain.stdout);

    const failed = dispatchGsdCommand({ family: 'current-timestamp', subcommand: 'date', args: ['--'], cwd: root });
    assert.equal(failed.ok, false);
    assert.equal(JSON.parse(failed.stderr).reason, 'usage');
  });
});

describe('aliases and default verbs', () => {
  for (const tokens of [
    ['state'],
    ['progress'],
    ['progress', 'json'],
    ['progress', 'table'],
    ['progress.bar'],
    ['stats'],
    ['stats', 'table'],
    ['audit-open'],
    ['audit-uat', 'run'],
    ['check', 'decision.format'],
    ['check.decision.format'],
    ['query', 'config-get', 'model_profile'],
    ['config-path'],
    ['state', 'complete-phase', '1'],
    ['verification', 'fingerprint', '.planning/STATE.md', '--project-dir', 'sub'],
  ]) {
    test(tokens.join(' '), () => { accepted(tokens); });
  }
});

describe('normalization is stable', () => {
  const token = fc.constantFrom(
    'state', 'json', 'query', 'state.json', 'commit', 'message', 'sub', '.', '.planning/STATE.md', '../x', '',
    '--cwd', '--cwd=sub', '--project-dir', '--ws', '--ws=alpha', '--pick', '--default', '--raw', '--json-errors',
    '--exit-contract=v2', '--files', '--', '--help',
  );

  test('the normalized call given to the policy again gives the same call', () => {
    fc.assert(fc.property(
      fc.constantFrom('state', 'commit', 'query', 'generate-slug', 'quick-batch.parse-args', '--raw'),
      fc.array(token, { maxLength: 6 }),
      (family, args) => {
        const first = resolveMcpCommand({ family, args, root });
        if (!first.ok) return;
        const again = resolveMcpCommand({
          family: first.family,
          subcommand: first.subcommand,
          args: ['--cwd', first.cwd, ...first.args],
          root,
        });
        assert.deepEqual(again, first);
      },
    ));
  });
});

describe('the policy and the CLI read one command', () => {
  const rows = [
    ['current-timestamp', 'date'],
    ['query', 'current-timestamp.date'],
    ['generate-slug', '/gsd:plan-phase next'],
    ['--pick', 'slug', 'generate-slug', 'Hello World'],
    ['generate-slug', 'Hello World', '--pick=slug'],
    ['state'],
    ['state.json'],
    ['--cwd', 'sub', 'state', 'json'],
    ['state', 'get', '--ws=alpha', 'Status'],
    ['query', 'state.get', '--raw', 'Status'],
    ['state', 'json', '--', '--cwd', 'sub'],
    ['progress', 'json'],
    ['progress', 'table'],
    ['stats'],
    ['audit-open'],
    ['check', 'decision.format', '.planning/STATE.md'],
    ['config-get', 'model_profile', '--default', 'balanced'],
    ['roadmap', '--project-dir', '.', 'analyze'],
    ['verify-path-exists', '--cwd=.planning', 'STATE.md'],
    ['frontmatter', 'get', '.planning/STATE.md', '--field', 'status', '--exit-contract=v2'],
    ['quick-batch', 'parse-args', '--', 'fix the thing', '--validate'],
    ['generate-slug', 'Hello World', '--pick=zz', '--pick', 'slug'],
    ['config-get', 'model_profile', '--default=x', '--default', 'y'],
    ['query', '--ws=alpha', 'state.json'],
    ['--default', 'y', '--pick', 'slug', 'generate-slug', 'Hello'],
    ['state', '--ws', 'alpha', 'get', 'Status', '--raw', '--exit-contract=v2'],
    ['frontmatter', '--cwd', 'sub', 'get', '--project-dir', '.', '.planning/STATE.md'],
  ];
  /** The rows that the CLI itself refuses: both calls then give the same refusal. */
  const refusedByTheCli = new Set([
    'generate-slug Hello World --pick=slug',
    'state json -- --cwd sub',
    'generate-slug Hello World --pick=zz --pick slug',
  ]);

  before(() => {
    const workstream = path.join(root, '.planning', 'workstreams', 'alpha');
    fs.mkdirSync(workstream, { recursive: true });
    fs.writeFileSync(path.join(workstream, 'STATE.md'), '# State\n\n**Status:** planning\n');
  });

  for (const tokens of rows) {
    test(tokens.join(' '), (t) => {
      t.after(scrubConfigLocationEnv());
      sandboxHome(t, base);
      const normalized = accepted(tokens);
      // `state json` writes the time of the call, which differs between the two runs.
      const timeless = (value) => value?.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<time>');
      // `--pick` reads JSON output, which `--raw` can replace with plain text. The dispatcher of the MCP tool leaves
      // out `--raw` for the same calls.
      const form = tokens.includes('--pick') ? [] : ['--raw'];
      const run = (argv, cwd) => {
        const { success, output, error, exitCode } = runGsdTools([...argv, ...form, '--json-errors'], cwd);
        return { success, output: timeless(output), error: timeless(error), exitCode };
      };
      const typed = run(tokens, root);
      // Two equal failures show nothing about a command that is meant to run.
      assert.equal(typed.success, !refusedByTheCli.has(tokens.join(' ')), typed.error);
      assert.deepEqual(
        run([normalized.family, ...(normalized.subcommand ? [normalized.subcommand] : []), ...normalized.args], normalized.cwd),
        typed,
      );
    });
  }
});

describe('the alias of verify-summary', () => {
  for (const spelling of [['verify', 'summary'], ['verify.summary'], ['query', 'verify.summary']]) {
    test(spelling.join(' '), (t) => {
      t.after(scrubConfigLocationEnv());
      sandboxHome(t, base);
      const run = (words) => {
        const { success, output, error, exitCode } = runGsdTools([...words, '.planning/STATE.md', '--raw', '--json-errors'], root);
        return { success, output, error, exitCode };
      };
      const plain = run(['verify-summary']);
      assert.equal(plain.success, true, plain.error);
      assert.deepEqual(run(spelling), plain);

      const result = accepted([...spelling, '.planning/STATE.md']);
      assert.equal(result.family, 'verify-summary');
      refused([...spelling, '../x']);
    });
  }
});

describe('a part of a dotted name is a word, not a flag', () => {
  const oneWord = () => MCP_COMMANDS.filter((key) => !key.includes('.'));

  for (const rest of ['--project-dir', '--cwd', '--cwd=x', '--ws', '--', '--raw', '']) {
    test(`<verb>.${rest} is refused`, () => {
      for (const verb of oneWord()) refused([`${verb}.${rest}`, 'x']);
    });
  }

  test('an empty first part is refused', () => {
    refused(['.state']);
    refused(['query', '.json']);
  });
});

describe('a global flag is read as main() reads it', () => {
  test('--pick= and --default= are not global flags', () => {
    const picked = accepted(['generate-slug', 'x', '--pick=zz', '--pick', 'slug']);
    assert.deepEqual([picked.subcommand, ...picked.args], ['x', '--pick=zz', '--pick', 'slug']);
    const fallback = accepted(['config-get', 'model_profile', '--default=x', '--default', 'y']);
    assert.deepEqual([fallback.subcommand, ...fallback.args], ['model_profile', '--default=x', '--default', 'y']);
  });

  test('one --json-errors is removed and a second one is refused', () => {
    const result = accepted(['state', 'json', '--json-errors']);
    assert.deepEqual(result.args, []);
    refused(['state', 'json', '--json-errors', '--json-errors']);
  });

  const commands = [
    ['state', 'json'],
    ['state.json'],
    ['generate-slug', 'word'],
    ['config-get', 'model_profile'],
    ['frontmatter', 'get', '.planning/STATE.md'],
    ['frontmatter.get', '.planning/STATE.md'],
  ];
  const either = (flag, value) => fc.option(fc.constantFrom([flag, value], [`${flag}=${value}`]), { nil: undefined });
  const maybe = (...unit) => fc.option(fc.constant(unit), { nil: undefined });
  const calls = fc.record({
    words: fc.constantFrom(...commands),
    query: fc.boolean(),
    cwd: either('--cwd', 'sub'),
    projectDir: either('--project-dir', 'sub'),
    ws: either('--ws', 'alpha'),
    pick: maybe('--pick', 'slug'),
    fallback: maybe('--default', 'other'),
    raw: maybe('--raw'),
    jsonErrors: maybe('--json-errors'),
    contract: maybe('--exit-contract=v2'),
    verbArgs: fc.subarray(['--pick=zz', '--default=zz']),
    tail: fc.constantFrom([], ['--'], ['--', 'x'], ['--', '--cwd', 'sub']),
    places: fc.array(fc.nat(), { minLength: 8, maxLength: 8 }),
  });

  test('each global flag at each position, in each form, gives the same call', () => {
    fc.assert(fc.property(calls, (input) => {
      const units = [...(input.query ? ['query'] : []), ...input.words, ...input.verbArgs].map((token) => [token]);
      const flags = [
        input.cwd, input.projectDir, input.ws, input.pick, input.fallback, input.raw, input.jsonErrors, input.contract,
      ];
      flags.forEach((unit, i) => {
        if (unit !== undefined) units.splice(input.places[i] % (units.length + 1), 0, unit);
      });
      const tokens = [...units.flat(), ...input.tail];
      const result = accepted(tokens);

      const [first, ...others] = input.words;
      const [family, ...dotted] = first.split('.');
      const projectDir = input.projectDir === undefined ? undefined : path.join(root, 'sub');
      assert.equal(result.family, family);
      assert.equal(result.cwd, input.cwd === undefined ? root : path.join(root, 'sub'));
      assert.equal(result.projectDir, projectDir);
      assert.deepEqual([result.subcommand, ...result.args], [
        ...dotted, ...others, ...input.verbArgs,
        ...(projectDir === undefined ? [] : ['--project-dir', projectDir]),
        ...(input.ws === undefined ? [] : ['--ws', 'alpha']),
        ...(input.pick ?? []),
        ...(input.fallback ?? []),
        ...(input.contract ?? []),
        ...input.tail,
      ]);
    }));
  });
});

describe('each value that a person writes is text', () => {
  const text = '/healthz endpoint, ~12 min and ../x';
  for (const tokens of [
    ['phase', 'insert', '1', 'Add', text],
    ['assumption-delta', 'scan', '1', '--terms', text],
    ['context-predicates', '--contains', text],
    ['quick-batch', 'merge-routing', '--detail', text],
    ['quick-tasks-append', 'task', '--status', text],
    ['scaffold', 'context', '--phase', '1', '--name', 'a', text],
    ['state', 'begin-phase', '--phase', '1', '--name', text],
    ['state', 'planned-phase', '--phase', '1', '--name', text],
    ['state', 'milestone-switch', '--milestone', 'v1.1', '--name', text],
    ['state', 'record-metric', '--phase', '1', '--plan', '1', '--duration', text],
    ['state', 'add-roadmap-evolution', '--action', text],
    ['state', 'record-session', '--role', text],
    ['state', 'sessions', '--role', text],
    ['state', 'session-resume', '--role', text],
    ['state', 'session-resume', '--action', text],
    ['template', 'fill', 'summary', '--name', text],
    ['workstream', 'create', text],
    ['workstream', 'create', 'next', '--migrate-name', text],
  ]) {
    test(tokens.join(' '), () => { accepted(tokens); });
  }

  test('the phase that phase insert follows is not text', () => {
    refused(['phase', 'insert', text, 'Add']);
  });
});

describe('the dispatcher contract', () => {
  function argvOf(t, options) {
    let argv;
    const spawn = mock.method(childProcess, 'spawnSync', (_program, args) => {
      argv = args;
      return { status: 0, stdout: '', stderr: '' };
    });
    t.after(() => spawn.mock.restore());
    dispatchGsdCommand({ ...options, cwd: '/project', gsdToolsPath: '/tools.cjs' });
    return argv;
  }

  test('without a bare -- the argv is the tokens and then the flags of the dispatcher', (t) => {
    assert.deepEqual(argvOf(t, { family: 'state', subcommand: 'json', args: ['--a', 'b'] }), [
      '/tools.cjs', 'state', 'json', '--a', 'b', '--cwd', '/project', '--raw', '--json-errors',
    ]);
  });

  test('with a bare -- the flags of the dispatcher go before it', (t) => {
    assert.deepEqual(argvOf(t, { family: 'state', subcommand: 'json', args: ['a', '--', 'b', '--', 'c'] }), [
      '/tools.cjs', 'state', 'json', 'a', '--cwd', '/project', '--raw', '--json-errors', '--', 'b', '--', 'c',
    ]);
  });

  // `--pick` needs JSON output, and `--raw` can replace that output with plain text.
  for (const [args, raw] of [
    [['--pick', 'slug'], false],
    [['--pick=slug'], true],
    [['--', '--pick', 'slug'], true],
  ]) {
    test(`${args.join(' ')}: the dispatcher ${raw ? 'adds' : 'leaves out'} --raw`, (t) => {
      const argv = argvOf(t, { family: 'generate-slug', args: ['a', ...args] });
      assert.equal(argv.includes('--raw'), raw);
    });
  }

  test('--pick gives the field of a command whose plain output is not JSON', () => {
    const picked = dispatchGsdCommand({ family: 'generate-slug', args: ['Hello World', '--pick', 'slug'], cwd: root });
    assert.equal(picked.ok, true, picked.stderr);
    assert.equal(picked.stdout.trim(), 'hello-world');
  });
});
