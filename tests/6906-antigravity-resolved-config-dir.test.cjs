'use strict';

/**
 * #6906 — a global Antigravity install honors the RESOLVED config dir.
 *
 * The install writes its payload under the resolved dir (ANTIGRAVITY_CONFIG_DIR, or the
 * probe-picked antigravity-cli / antigravity-ide sibling), but
 *   1. the skill and agent converters rewrote every non-skills `~/.claude` reference to
 *      the literal default `~/.gemini/antigravity`, so a workflow include pointed at a
 *      directory the install never wrote; and
 *   2. buildAntigravityAllowRules named `<configDir>/{agents,skills}/gsd-*`, but a global
 *      install writes those under the layout kind's `home` (`~/.gemini/config`, #3738).
 *
 * The path rewrite is single-sourced in src/runtime-artifact-conversion.cts; bin/install.js
 * wraps it for the dispatch, so every converter case runs against BOTH entry points.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

process.env.GSD_TEST_MODE = '1';
const bin = require('../bin/install.js');
const compiled = require('../gsd-core/bin/lib/runtime-artifact-conversion.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const { runNode } = require('./helpers/process-seam.cjs');
const { installerEnv, INSTALL_SCRIPT } = require('./helpers/install-shared.cjs');
const { isolatedEnv } = require('./helpers/isolated-env.cjs');
const { INSTALL_TIMEOUT_MS } = require('./helpers/timeouts.cjs');
const { cleanup } = require('./helpers.cjs');

const IMPLS = [
  { label: 'bin/install.js', mod: bin },
  { label: 'compiled runtime-artifact-conversion', mod: compiled },
];

const HOME = os.homedir();
const posix = (p) => p.replace(/\\/g, '/');
const DEFAULT_DIR = path.join(HOME, '.gemini', 'antigravity');
const CLI_DIR = path.join(HOME, '.gemini', 'antigravity-cli');
const OUTSIDE_DIR = '/opt/agy';
// Any rewrite that still names the DEFAULT dir (tilde or $HOME form, slash or bare).
const DEFAULT_LITERAL = /(?:~|\$HOME)\/\.gemini\/antigravity(?![\w-])/;
// Installed bodies legitimately carry the runtime-resolution shim, which lists every
// probed sibling dir (including the bare default) as source text; a REWRITTEN path is
// the slash form `.gemini/antigravity/`, which is what an installed body must not name.
const DEFAULT_DIR_PATH = /\.gemini\/antigravity\//;

const SKILL_SOURCE = [
  '---',
  'name: gsd-help',
  'description: Show help',
  '---',
  '',
  'Read @~/.claude/gsd-core/workflows/help.md then $HOME/.claude/gsd-core/x and ~/.claude here.',
  '',
].join('\n');

const AGENT_SOURCE = [
  '---',
  'name: gsd-helper',
  'description: A helper agent',
  'tools: Read',
  '---',
  '',
  'Read @~/.claude/gsd-core/workflows/help.md then $HOME/.claude/gsd-core/x and ~/.claude here.',
  '',
].join('\n');

const skillWith = (mod, isGlobal, configDir) =>
  mod.convertClaudeCommandToAntigravitySkill(SKILL_SOURCE, 'gsd-help', null, null, isGlobal, configDir);
const agentWith = (mod, isGlobal, configDir) =>
  mod.convertClaudeAgentToAntigravityAgent(AGENT_SOURCE, isGlobal, configDir);

for (const { label, mod } of IMPLS) {
  describe(`${label}: antigravity converters target the resolved config dir (#6906)`, () => {
    const converters = [
      { kind: 'skill', convert: (dir) => skillWith(mod, true, dir) },
      { kind: 'agent', convert: (dir) => agentWith(mod, true, dir) },
    ];

    for (const { kind, convert } of converters) {
      test(`${kind}: a dir under home keeps the tilde and $HOME forms of that dir`, () => {
        const out = convert(CLI_DIR);
        assert.ok(out.includes('@~/.gemini/antigravity-cli/gsd-core/workflows/help.md'), out);
        assert.ok(out.includes('$HOME/.gemini/antigravity-cli/gsd-core/x'), out);
        assert.ok(out.includes('and ~/.gemini/antigravity-cli here'), out);
        assert.doesNotMatch(out, DEFAULT_LITERAL);
      });

      test(`${kind}: a dir outside home becomes an absolute posix path`, () => {
        const out = convert(OUTSIDE_DIR);
        assert.ok(out.includes('@/opt/agy/gsd-core/workflows/help.md'), out);
        assert.ok(out.includes('/opt/agy/gsd-core/x'), out);
        assert.ok(out.includes('and /opt/agy here'), out);
        assert.doesNotMatch(out, DEFAULT_LITERAL);
      });

      test(`${kind}: the default dir and an absent dir give byte-identical output naming the default`, () => {
        const absent = convert(undefined);
        assert.equal(convert(DEFAULT_DIR), absent);
        assert.ok(absent.includes('@~/.gemini/antigravity/gsd-core/workflows/help.md'), absent);
        assert.ok(absent.includes('$HOME/.gemini/antigravity/gsd-core/x'), absent);
        assert.ok(absent.includes('and ~/.gemini/antigravity here'), absent);
      });

      test(`${kind}: a trailing separator on the dir does not change the output`, () => {
        assert.equal(convert(`${CLI_DIR}/`), convert(CLI_DIR));
        assert.equal(convert(`${OUTSIDE_DIR}/`), convert(OUTSIDE_DIR));
      });
    }

    test('skills-path references still divert to the global-discovery dir whatever the resolved dir', () => {
      const body = 'a ~/.claude/skills/x b $HOME/.claude/skills c ~/.claude/skills d $HOME/.claude/skills/y';
      const out = mod.convertClaudeToAntigravityContent(body, true, CLI_DIR);
      assert.equal(
        out,
        'a ~/.gemini/config/skills/x b $HOME/.gemini/config/skills c ~/.gemini/config/skills d $HOME/.gemini/config/skills/y',
      );
    });

    test('an emitted resolved dir is never rescanned by the later .claude/, gsd: and $HOME rules', () => {
      const body = '@~/.claude/gsd-core/a.md | $HOME/.claude/x | ~/.claude | gsd:help';
      const rows = [
        [path.join(HOME, '.claude', 'agy'), '@~/.claude/agy/gsd-core/a.md | $HOME/.claude/agy/x | ~/.claude/agy | gsd-help'],
        ['/srv/proj/.claude/agy', '@/srv/proj/.claude/agy/gsd-core/a.md | /srv/proj/.claude/agy/x | /srv/proj/.claude/agy | gsd-help'],
        ['/opt/gsd:tools/agy', '@/opt/gsd:tools/agy/gsd-core/a.md | /opt/gsd:tools/agy/x | /opt/gsd:tools/agy | gsd-help'],
      ];
      for (const [dir, expected] of rows) {
        assert.equal(mod.convertClaudeToAntigravityContent(body, true, dir), expected, dir);
      }
    });

    test('agents-path references divert to the global-discovery dir; a local install keeps .agents', () => {
      const body = 'a ~/.claude/agents/x b $HOME/.claude/agents c ~/.claude/agents d $HOME/.claude/agents/y';
      assert.equal(
        mod.convertClaudeToAntigravityContent(body, true, CLI_DIR),
        'a ~/.gemini/config/agents/x b $HOME/.gemini/config/agents c ~/.gemini/config/agents d $HOME/.gemini/config/agents/y',
      );
      assert.equal(
        mod.convertClaudeToAntigravityContent(body, false, CLI_DIR),
        'a .agents/agents/x b .agents/agents c .agents/agents d .agents/agents/y',
      );
    });

    test('local scope ignores the config dir and keeps the .agents rewrite', () => {
      for (const dir of [undefined, CLI_DIR, OUTSIDE_DIR]) {
        const skill = skillWith(mod, false, dir);
        assert.ok(skill.includes('@.agents/gsd-core/workflows/help.md'), skill);
        assert.ok(skill.includes('and .agents here'), skill);
        assert.doesNotMatch(skill, DEFAULT_LITERAL);
        assert.equal(skill, skillWith(mod, false, undefined));
        assert.equal(agentWith(mod, false, dir), agentWith(mod, false, undefined));
      }
    });
  });
}

describe('antigravity converters: property over the resolved config dir (#6906)', () => {
  // `$&`, `.claude` and `gsd:` are spellings a LATER rewrite rule would act on if the emitted
  // dir were rescanned; the home-boundary dirs (HOME itself, a sibling named HOME + "2") pin
  // the under-home test to a path boundary.
  const SEGMENTS = ['.gemini', 'antigravity', 'antigravity-cli', 'antigravity-ide', 'agy', 'cfg-1', 'x_y', '$&', '.claude', 'gsd:'];
  const TOKENS = [
    { src: '@~/.claude/gsd-core/workflows/a.md', kind: 'slash' },
    { src: '$HOME/.claude/gsd-core/b', kind: 'homeSlash' },
    { src: '~/.claude', kind: 'bare' },
    { src: '$HOME/.claude', kind: 'homeBare' },
    { src: '~/.claude/skills/s', kind: 'skills' },
    { src: '$HOME/.claude/skills', kind: 'homeSkills' },
    { src: '~/.claude/agents/a.md', kind: 'agents' },
    { src: '$HOME/.claude/agents', kind: 'homeAgents' },
  ];

  // Independent oracle for the expected spelling of the resolved dir.
  const formsOf = (dir) => {
    const p = posix(dir);
    const h = posix(HOME);
    return p === h || p.startsWith(`${h}/`)
      ? { tilde: `~${p.slice(h.length)}`, home: `$HOME${p.slice(h.length)}` }
      : { tilde: p, home: p };
  };
  const expectedFor = (kind, dir) => {
    const { tilde, home } = formsOf(dir);
    switch (kind) {
      case 'slash': return `@${tilde}/gsd-core/workflows/a.md`;
      case 'homeSlash': return `${home}/gsd-core/b`;
      case 'bare': return tilde;
      case 'homeBare': return home;
      case 'skills': return '~/.gemini/config/skills/s';
      case 'homeSkills': return '$HOME/.gemini/config/skills';
      case 'agents': return '~/.gemini/config/agents/a.md';
      case 'homeAgents': return '$HOME/.gemini/config/agents';
      default: throw new Error(kind);
    }
  };

  const dirArb = fc.oneof(
    fc.array(fc.constantFrom(...SEGMENTS), { minLength: 1, maxLength: 3 }).map((segs) => path.join(HOME, ...segs)),
    fc.array(fc.constantFrom(...SEGMENTS), { minLength: 1, maxLength: 3 }).map((segs) => `/opt/${segs.join('/')}`),
    fc.constant(HOME),
    fc.array(fc.constantFrom(...SEGMENTS), { minLength: 1, maxLength: 3 }).map((segs) => `${HOME}2/${segs.join('/')}`),
  );
  const bodyArb = fc.array(fc.constantFrom(...TOKENS), { minLength: 1, maxLength: 6 });
  // The emitted dir may legitimately spell `~/.claude` when the dir itself is under `~/.claude`.
  const hasClaudeSegment = (dir) => posix(dir).split('/').includes('.claude');

  for (const { label, mod } of IMPLS) {
    test(`${label}: global output names only the resolved dir, and skills always go to the global-discovery dir`, () => {
      fc.assert(
        fc.property(dirArb, bodyArb, (dir, tokens) => {
          const input = tokens.map((t) => t.src).join(' | ');
          const expected = tokens.map((t) => expectedFor(t.kind, dir)).join(' | ');
          const out = mod.convertClaudeToAntigravityContent(input, true, dir);
          assert.equal(out, expected);
          const def = posix(DEFAULT_DIR);
          const p = posix(dir);
          const underDefault = p === def || p.startsWith(`${def}/`);
          if (!underDefault) assert.doesNotMatch(out, DEFAULT_LITERAL);
          if (!hasClaudeSegment(dir)) assert.doesNotMatch(out, /(?:~|\$HOME)\/\.claude/);
        }),
      );
    });
  }

  test('the tilde form of the resolved dir is the one the allow rules use (toTildePosixPath)', () => {
    fc.assert(
      fc.property(dirArb, (dir) => {
        const forms = compiled._antigravityGlobalDirForms(dir);
        assert.equal(forms.tilde, bin.toTildePosixPath(dir));
        assert.equal(forms.home, forms.tilde.startsWith('~') ? `$HOME${forms.tilde.slice(1)}` : forms.tilde);
      }),
    );
  });

  test('the config dir recovered from an install pathPrefix names the same dir', () => {
    fc.assert(
      fc.property(dirArb, (dir) => {
        const prefix = compiled.computePathPrefix({
          isGlobal: true,
          isOpencode: false,
          isWindowsHost: false,
          resolvedTarget: posix(path.resolve(dir)),
          homeDir: posix(HOME),
          localDirName: undefined,
        });
        const recovered = compiled._antigravityConfigDirOfPathPrefix(prefix);
        // The resolved dir, not the literal: resolving `/opt/x` adds a drive on Windows.
        assert.deepEqual(compiled._antigravityGlobalDirForms(recovered), compiled._antigravityGlobalDirForms(path.resolve(dir)));
      }),
    );
  });
});

describe('buildAntigravityAllowRules: global skills and agents rules follow the layout home (#6906)', () => {
  const CAPABILITY = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'capabilities', 'antigravity', 'capability.json'), 'utf8'),
  );
  const globalHome = (kind) => CAPABILITY.runtime.artifactLayout.global.find((k) => k.kind === kind).home;
  const globalRules = (dir) => [
    `read_file(${bin.toTildePosixPath(dir)}/gsd-core/*)`,
    `read_file(~/${globalHome('agents')}/agents/gsd-*)`,
    `read_file(~/${globalHome('skills')}/skills/gsd-*)`,
    `command(node ${bin.toTildePosixPath(dir)}/hooks/*)`,
  ];

  test('default dir: agents and skills rules name the descriptor home; gsd-core and hooks keep the dir', () => {
    assert.deepEqual(bin.buildAntigravityAllowRules(DEFAULT_DIR, { isGlobal: true }), globalRules(DEFAULT_DIR));
  });

  test('non-default dir: same, with gsd-core and hooks rules naming the resolved dir', () => {
    const rules = bin.buildAntigravityAllowRules(CLI_DIR, { isGlobal: true });
    assert.deepEqual(rules, globalRules(CLI_DIR));
    assert.ok(rules[0].startsWith('read_file(~/.gemini/antigravity-cli/'), rules[0]);
    assert.ok(rules[3].startsWith('command(node ~/.gemini/antigravity-cli/'), rules[3]);
  });

  test('a trailing separator on the config dir (ANTIGRAVITY_CONFIG_DIR=<dir>/) does not reach the rules', () => {
    for (const dir of [CLI_DIR, OUTSIDE_DIR]) {
      const rules = bin.buildAntigravityAllowRules(dir, { isGlobal: true });
      assert.deepEqual(bin.buildAntigravityAllowRules(`${dir}/`, { isGlobal: true }), rules);
      assert.deepEqual(bin.buildAntigravityAllowRules(`${dir}//`, { isGlobal: true }), rules);
      for (const rule of rules) assert.doesNotMatch(rule, /\/\//, rule);
    }
    assert.deepEqual(bin.buildAntigravityAllowRules('/tmp/proj/.agents/'), bin.buildAntigravityAllowRules('/tmp/proj/.agents'));
  });

  test('local install: every rule stays under the config dir', () => {
    const expected = [
      'read_file(/tmp/proj/.agents/gsd-core/*)',
      'read_file(/tmp/proj/.agents/agents/gsd-*)',
      'read_file(/tmp/proj/.agents/skills/gsd-*)',
      'command(node /tmp/proj/.agents/hooks/*)',
    ];
    assert.deepEqual(bin.buildAntigravityAllowRules('/tmp/proj/.agents'), expected);
    assert.deepEqual(bin.buildAntigravityAllowRules('/tmp/proj/.agents', { isGlobal: false }), expected);
  });
});

// ---------------------------------------------------------------------------
// End to end: the spawned installer. The scenarios in one describe run in order and
// share one temp HOME: install -> assert -> corrupt + reinstall -> assert -> uninstall.
// ---------------------------------------------------------------------------

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

const markdownIn = (dir) => walkFiles(dir).filter((f) => f.endsWith('.md'));

function runInstaller(home, extraEnv, extraArgs = []) {
  const env = installerEnv(isolatedEnv({ home, override: extraEnv }));
  const res = runNode([INSTALL_SCRIPT, '--antigravity', '--global', ...extraArgs], { env, timeoutMs: INSTALL_TIMEOUT_MS });
  assert.strictEqual(res.exitCode, 0, `installer failed: ${res.stderr}`);
}

function assertGlobalDiscoveryFilesTargetDir(home, dirName) {
  const skills = markdownIn(path.join(home, '.gemini', 'config', 'skills'));
  const agents = markdownIn(path.join(home, '.gemini', 'config', 'agents'));
  assert.ok(skills.length > 0, 'the install wrote global skills');
  assert.ok(agents.length > 0, 'the install wrote global agents');
  let naming = 0;
  for (const file of [...skills, ...agents]) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(content, DEFAULT_DIR_PATH, `${file} still names the default dir`);
    if (content.includes(`.gemini/${dirName}/`)) naming += 1;
  }
  assert.ok(naming > 0, `converted bodies name the resolved ${dirName} dir`);
  assertGsdCoreTargetsDir(home, dirName);
}

// The installed gsd-core/ tree is converted by the same Antigravity converter (via
// copyWithPathReplacement), so its `~/.claude` references must name the resolved dir too.
// A file may still name the default dir where its OWN SOURCE does (the runtime-resolution
// shim and prose list every probed sibling dir): the installed count may never exceed the
// source count, so no occurrence is a rewrite product.
function assertGsdCoreTargetsDir(home, dirName) {
  const root = path.join(home, '.gemini', dirName, 'gsd-core');
  const repoRoot = path.join(__dirname, '..');
  const countOf = (text) => (text.match(new RegExp(DEFAULT_DIR_PATH.source, 'g')) || []).length;
  const sourceCount = (rel) => {
    const source = [path.join(repoRoot, 'gsd-core', rel), path.join(repoRoot, rel)].find((f) => fs.existsSync(f));
    return source ? countOf(fs.readFileSync(source, 'utf8')) : 0;
  };
  const files = markdownIn(root);
  assert.ok(files.length > 0, 'the install wrote gsd-core markdown');
  let naming = 0;
  for (const file of files) {
    const rel = path.relative(root, file);
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(countOf(content) <= sourceCount(rel), `${rel} names the default dir where its source does not`);
    if (content.includes(`.gemini/${dirName}/`)) naming += 1;
  }
  assert.ok(naming > 0, `gsd-core bodies name the resolved ${dirName} dir`);
}

function assertSettingsRulesTargetDir(home, dirName) {
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.gemini', dirName, 'settings.json'), 'utf8'));
  assert.deepEqual(settings.permissions.allow, [
    `read_file(~/.gemini/${dirName}/gsd-core/*)`,
    'read_file(~/.gemini/config/agents/gsd-*)',
    'read_file(~/.gemini/config/skills/gsd-*)',
    `command(node ~/.gemini/${dirName}/hooks/*)`,
  ]);
}

describe('global antigravity install with ANTIGRAVITY_CONFIG_DIR override (#6906)', () => {
  let home;
  const dirName = 'antigravity-cli';
  const installEnv = () => ({ ANTIGRAVITY_CONFIG_DIR: path.join(home, '.gemini', dirName) });

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6906-env-'));
    runInstaller(home, installEnv());
  });
  after(() => cleanup(home));

  test('installed skills and agents name the resolved dir, never the default literal', () => {
    assertGlobalDiscoveryFilesTargetDir(home, dirName);
  });

  test('settings.json allow rules cover the global-discovery skills and agents and the resolved payload', () => {
    assertSettingsRulesTargetDir(home, dirName);
  });

  test('a re-install heals bodies that carry the wrong default literal', () => {
    const skillFile = markdownIn(path.join(home, '.gemini', 'config', 'skills'))[0];
    const agentFile = markdownIn(path.join(home, '.gemini', 'config', 'agents'))[0];
    const stale = '\n@~/.gemini/antigravity/gsd-core/workflows/help.md\n';
    fs.appendFileSync(skillFile, stale);
    fs.appendFileSync(agentFile, stale);
    runInstaller(home, installEnv());
    for (const file of [skillFile, agentFile]) {
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), DEFAULT_DIR_PATH, `${file} was not healed`);
    }
    assertGlobalDiscoveryFilesTargetDir(home, dirName);
  });

  test('a re-install prunes the legacy GSD rules, keeps user rules and writes each new rule once', () => {
    const settingsPath = path.join(home, '.gemini', dirName, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings.permissions.allow = [
      'command(git)',
      'read_file(~/my-own/gsd-core/*)',
      `read_file(~/.gemini/${dirName}/agents/gsd-*)`,
      `read_file(~/.gemini/${dirName}/skills/gsd-*)`,
      `read_file(~/.gemini/${dirName}//gsd-core/*)`,
    ];
    fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

    runInstaller(home, installEnv());

    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).permissions.allow;
    assert.deepEqual(after, [
      'command(git)',
      'read_file(~/my-own/gsd-core/*)',
      `read_file(~/.gemini/${dirName}/gsd-core/*)`,
      'read_file(~/.gemini/config/agents/gsd-*)',
      'read_file(~/.gemini/config/skills/gsd-*)',
      `command(node ~/.gemini/${dirName}/hooks/*)`,
    ]);
  });

  // The installed code searches Claude Code's session history under HOME, not the config dir,
  // so the message has to name that folder.
  test('the installed session commands name the folder they searched', () => {
    const tool = path.join(home, '.gemini', dirName, 'gsd-core', 'bin', 'gsd-tools.cjs');
    const searched = path.join(home, '.claude', 'projects');
    for (const args of [['scan-sessions'], ['extract-messages', 'x'], ['profile-sample']]) {
      const res = runNode([tool, ...args], { env: installerEnv(isolatedEnv({ home })), cwd: home, timeoutMs: INSTALL_TIMEOUT_MS });
      assert.notEqual(res.exitCode, 0, `${args[0]} found sessions in an empty HOME`);
      assert.ok(res.stderr.includes(`No Claude Code sessions found at ${searched}.`), `${args[0]}: ${res.stderr}`);
    }
  });

  test('uninstall removes the new rules and the legacy <configDir>/{agents,skills} rules, keeping user rules', () => {
    const settingsPath = path.join(home, '.gemini', dirName, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    // Seed both generations explicitly (an upgraded settings.json holds the legacy pair
    // beside the new rules), so the outcome does not depend on which version installed.
    settings.permissions.allow = [
      'command(git)',
      `read_file(~/.gemini/${dirName}/gsd-core/*)`,
      `read_file(~/.gemini/${dirName}/agents/gsd-*)`,
      `read_file(~/.gemini/${dirName}/skills/gsd-*)`,
      'read_file(~/.gemini/config/agents/gsd-*)',
      'read_file(~/.gemini/config/skills/gsd-*)',
      `command(node ~/.gemini/${dirName}/hooks/*)`,
    ];
    fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

    runInstaller(home, installEnv(), ['--uninstall']);

    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(after.permissions.allow, ['command(git)']);
  });
});

describe('global antigravity install with a probe-picked antigravity-cli dir (#6906)', () => {
  let home;
  const dirName = 'antigravity-cli';

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6906-probe-'));
    const marker = path.join(home, '.gemini', dirName, 'gsd-core', 'VERSION');
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, '0.0.0\n');
    runInstaller(home, {});
  });
  after(() => cleanup(home));

  test('the probe resolved antigravity-cli and the converted bodies name it', () => {
    assert.ok(fs.existsSync(path.join(home, '.gemini', dirName, 'settings.json')), 'payload landed under the probe-picked dir');
    assertGlobalDiscoveryFilesTargetDir(home, dirName);
  });

  test('settings.json allow rules cover the global-discovery skills and agents and the resolved payload', () => {
    assertSettingsRulesTargetDir(home, dirName);
  });
});

describe('global antigravity install with a trailing-separator ANTIGRAVITY_CONFIG_DIR (#6906)', () => {
  let home;
  const dirName = 'antigravity-cli';
  const installEnv = () => ({ ANTIGRAVITY_CONFIG_DIR: `${path.join(home, '.gemini', dirName)}/` });
  const settingsFile = () => path.join(home, '.gemini', dirName, 'settings.json');
  // The `//` strings an earlier version wrote for this env (the unstripped dir).
  const doubleSlashRules = () => [
    `read_file(~/.gemini/${dirName}//gsd-core/*)`,
    `read_file(~/.gemini/${dirName}//agents/gsd-*)`,
    `read_file(~/.gemini/${dirName}//skills/gsd-*)`,
    `command(node ~/.gemini/${dirName}//hooks/*)`,
  ];
  const seed = (allow) => {
    const settings = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    settings.permissions.allow = allow;
    fs.writeFileSync(settingsFile(), `${JSON.stringify(settings, null, 2)}\n`);
  };

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6906-slash-'));
    runInstaller(home, installEnv());
  });
  after(() => cleanup(home));

  test('a re-install removes the legacy // rules and keeps the user rule', () => {
    seed(['command(git)', ...doubleSlashRules()]);
    runInstaller(home, installEnv());
    const allow = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).permissions.allow;
    assert.deepEqual(allow.filter((rule) => rule.includes('//')), []);
    assert.deepEqual(allow, [
      'command(git)',
      `read_file(~/.gemini/${dirName}/gsd-core/*)`,
      'read_file(~/.gemini/config/agents/gsd-*)',
      'read_file(~/.gemini/config/skills/gsd-*)',
      `command(node ~/.gemini/${dirName}/hooks/*)`,
    ]);
  });

  test('uninstall removes the legacy // rules too, leaving only the user rule', () => {
    seed(['command(git)', ...doubleSlashRules()]);
    runInstaller(home, installEnv(), ['--uninstall']);
    const after = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    assert.deepEqual(after.permissions.allow, ['command(git)']);
  });
});

// Parsed in this process, wrapped as Node wraps a CommonJS module; nothing is executed.
function parseError(file) {
  const source = fs.readFileSync(file, 'utf8').replace(/^#!.*/, '');
  try {
    new vm.Script(Module.wrap(source), { filename: file });
    return null;
  } catch (error) {
    return error.message;
  }
}

function assertInstalledJavaScriptParses(root) {
  const files = walkFiles(root).filter((f) => /\.c?js$/.test(f));
  assert.ok(files.length > 0, 'the install wrote .js and .cjs files');
  const broken = files
    .map((file) => [path.relative(root, file), parseError(file)])
    .filter(([, error]) => error !== null);
  assert.deepEqual(broken, []);
}

describe('global antigravity install into a dir with an apostrophe, a space and `$&` (#6906)', () => {
  let home;
  const segments = ["o'b $& dir", 'agy'];
  const configDir = () => path.join(home, ...segments);

  before(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6906-quote-'));
    runInstaller(home, { ANTIGRAVITY_CONFIG_DIR: configDir() });
  });
  after(() => cleanup(home));

  test('every installed .js and .cjs file parses', () => {
    assertInstalledJavaScriptParses(configDir());
  });
});

// The installed hook runs with ANTIGRAVITY_CONFIG_DIR unset: only the path the install wrote
// into it can name the dir.
const UPDATE_HOOK_DIRS = [
  { where: 'under home', via: '--config-dir', outside: false },
  { where: 'outside home', via: '--config-dir', outside: true },
  { where: 'outside home', via: 'ANTIGRAVITY_CONFIG_DIR', outside: true },
];

for (const { where, via, outside } of UPDATE_HOOK_DIRS) {
  describe(`global antigravity install ${where} with ${via} (#6906)`, () => {
    let home;
    let outsideRoot;
    const configDir = () => path.join(outside ? outsideRoot : home, 'custom');

    before(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6906-flag-'));
      if (outside) outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6906-outside-'));
      if (via === '--config-dir') runInstaller(home, {}, ['--config-dir', configDir()]);
      else runInstaller(home, { ANTIGRAVITY_CONFIG_DIR: configDir() });
    });
    after(() => {
      cleanup(home);
      if (outsideRoot) cleanup(outsideRoot);
    });

    test('the installed update hook looks for the install under that dir', () => {
      // Run the installed hook with its worker spawn replaced by a recorder.
      const preload = path.join(home, 'record-spawn.cjs');
      const record = path.join(home, 'spawned.json');
      fs.writeFileSync(preload, [
        "require('child_process').spawn = (cmd, args, options) => {",
        `  require('fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify(options.env.GSD_GLOBAL_VERSION_FILE));`,
        '  return { on() {}, unref() {} };',
        '};',
        '',
      ].join('\n'));
      const env = installerEnv(isolatedEnv({ home }));
      const res = runNode(['-r', preload, path.join(configDir(), 'hooks', 'gsd-check-update.js')], {
        env,
        cwd: home,
        timeoutMs: INSTALL_TIMEOUT_MS,
      });
      assert.strictEqual(res.exitCode, 0, `hook failed: ${res.stderr}`);
      assert.equal(JSON.parse(fs.readFileSync(record, 'utf8')), path.join(configDir(), 'gsd-core', 'VERSION'));
    });
  });
}

describe('antigravity installed tree: agent files are where the installed text says (#6906)', () => {
  const AGENT_REF = /((?:~|\$HOME)\/[\w./-]+?|\.agents)\/agents\/(gsd-[a-z-]+\.md)/g;

  for (const scope of ['--global', '--local']) {
    test(`${scope}: every referenced agents/gsd-*.md exists`, (t) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-6906-agents-'));
      t.after(() => cleanup(home));
      const env = installerEnv(isolatedEnv({ home, override: { ANTIGRAVITY_CONFIG_DIR: path.join(home, '.gemini', 'antigravity-cli') } }));
      const res = runNode([INSTALL_SCRIPT, '--antigravity', scope], { env, cwd: home, timeoutMs: INSTALL_TIMEOUT_MS });
      assert.strictEqual(res.exitCode, 0, `installer failed: ${res.stderr}`);

      const missing = [];
      let seen = 0;
      for (const file of markdownIn(home)) {
        for (const [ref, dir, name] of fs.readFileSync(file, 'utf8').matchAll(AGENT_REF)) {
          seen += 1;
          const base = dir === '.agents' ? path.join(home, '.agents') : path.join(home, dir.replace(/^(~|\$HOME)\//, ''));
          if (!fs.existsSync(path.join(base, 'agents', name))) missing.push(`${path.relative(home, file)}: ${ref}`);
        }
      }
      assert.ok(seen > 0, 'the installed text references agent files');
      assert.deepEqual(missing, []);
    });
  }
});

// Each runtime below installs installer-migrations/*.cjs. The `gsd:` rule fixed here rewrites
// them for antigravity, copilot, cursor and windsurf; augment copies its .cjs files unchanged.
describe('installed JavaScript parses for every runtime that hyphenates `gsd:` (#6906)', () => {
  for (const runtime of ['antigravity', 'augment', 'copilot', 'cursor', 'windsurf']) {
    test(`${runtime}: every installed .js and .cjs file parses`, (t) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), `gsd-6906-parse-${runtime}-`));
      t.after(() => cleanup(home));
      const env = installerEnv(isolatedEnv({ home }));
      const res = runNode([INSTALL_SCRIPT, `--${runtime}`, '--global'], { env, timeoutMs: INSTALL_TIMEOUT_MS });
      assert.strictEqual(res.exitCode, 0, `installer failed: ${res.stderr}`);
      assertInstalledJavaScriptParses(home);
    });
  }
});

describe('`gsd:<name>` is hyphenated, `gsd: ` is left alone (#6906)', () => {
  const CONVERTERS = [
    'convertClaudeToAntigravityContent',
    'convertClaudeToCopilotContent',
    'convertClaudeToCursorMarkdown',
    'convertClaudeToWindsurfMarkdown',
    'convertClaudeToAugmentMarkdown',
  ];
  const IN = 'a /gsd:help b gsd:update c { ...servers, gsd: updated } d gsd:\n e';
  const OUT = 'a /gsd-help b gsd-update c { ...servers, gsd: updated } d gsd:\n e';

  for (const name of CONVERTERS) {
    test(`${name}`, () => {
      assert.equal(compiled[name](IN), OUT);
    });
  }

  for (const name of ['convertClaudeToAntigravityContent', 'convertClaudeToCopilotContent']) {
    test(`bin/install.js ${name}`, () => {
      assert.equal(bin[name](IN), OUT);
    });
  }
});
