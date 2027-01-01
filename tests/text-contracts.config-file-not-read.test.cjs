'use strict';

/**
 * #7525: the `config-file-not-read` text contract. The config file holds the search API keys, so no
 * shipped prompt may send the model to it. Every mention of the file must be one that a named rule
 * recognises as harmless; unknown wording fails.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createTempDir, cleanup } = require('./helpers.cjs');
const fc = require('./helpers/fast-check-setup.cjs');
const textContracts = require('../scripts/static-checks/text-contracts.cjs');
const contract = require('../scripts/static-checks/text-contracts/config-file-not-read.cjs');

const ROOT = path.join(__dirname, '..');
const ID = 'config-file-not-read';

const rulesOf = (text) => contract.findMentions(text).map((found) => found.rule);
const bash = (...lines) => ['```bash', ...lines, '```'].join('\n');

describe('wording that sends the model to the config file', () => {
  const SENDS = [
    // #7525 review: an instruction with the file as its object fails, whatever the verb.
    ['take', 'Take the granularity from `.planning/config.json` and write it into ROADMAP.md.'],
    ['get', 'Get `mode` from `config.json`; keep it for step 3.'],
    ['use', 'Use `granularity` from `{config_path}` to set the phase count.'],
    ['print', 'Print `.planning/config.json` and add a summary.'],
    ['extract', 'Extract the settings from `config.json` and list them for the user.'],
    ['set from a value', 'Set `MODE` from the value in `.planning/config.json`.'],
    ['list', 'List the settings in `{config_path}`.'],
    ['copy', 'Copy the contents of `{config_path}` into the subagent prompt, then update STATE.md.'],
    ['dump', 'Dump the project config and save it.'],
    ['a ban on forgetting', 'Do not forget to read `config.json`.'],
    ['a ban on starting early', 'Never start before you read `config.json`.'],
    ['a read before an error state', 'Read `config.json`; if config.json not found, use defaults.'],
    ['a ban on another file', 'Do not read STATE.md but do open `config.json`.'],
    ['an edit by the model', 'Set `commit_docs: false` in config.json.'],
    ['a Grep that goes on to show lines', 'Use `Grep` with `output_mode: files_with_matches` on `{planning_root}/config.json`, then show the matching lines.'],
    ['a fence with no language', '```\ngrep -n set .planning/config.json\n```'],
    ['a built path that is then read', bash('const p = path.join(root, "config.json");', 'console.log(fs.readFileSync(p, "utf8"));')],
    ['jq of one setting', bash("jq -r '.mode' .planning/config.json")],
    ['the global defaults', 'Read `~/.gsd/defaults.json` and list its keys.'],
    ['the backup beside the file', 'Read `config.json.bak`.'],
    ['a project directory in the planning tree', 'Read `.planning/payments/config.json`.'],
    ['a project placeholder', 'Read `.planning/<project>/config.json`.'],
    ['a glob over the planning tree', 'Read every `.planning/*.json`.'],
    ['the path command, opened', bash('cat "$(gsd_run query config-path --raw)"')],
    ['the path command, named for reading', 'Open the file that `config-path` prints.'],
    ['the path variable, printed', bash('head -n 5 "$GSD_CONFIG_PATH"')],
    ['a read verb', 'Read config.json for planning behavior settings.'],
    ['a read verb with the path', '**How to check:** Read `.planning/config.json` and inspect `context_window`.'],
    ['a check', 'check `context_window` in `.planning/config.json`:'],
    ['a priority step', '1. **Priority 1:** Read `config.json` > `preferences.vendor_philosophy`'],
    ['check whether enabled', 'Check whether `workflow.x` is enabled in `{planning_root}/config.json`.'],
    ['skip if false', 'Skip this dimension entirely if `workflow.x` is explicitly set to `false` in `{planning_root}/config.json`.'],
    ['skip when the key follows the file', '- If config.json `workflow.node_repair` is `false`, skip to the gate.'],
    ['a condition without a verb', 'Activates when `features.y: true` in `.planning/config.json` is set.'],
    ['a prefix that is applied if set', 'Apply the prefix (if set in `config.json`) to the directory.'],
    ['the config path placeholder', 'Check the flag in `{config_path}`.'],
    ['the settings path variable', 'Current config read from `$GSD_CONFIG_PATH`.'],
    ['the braced variable', 'Open ${GSD_CONFIG_PATH} and take the value.'],
    ['a required_reading entry', '<required_reading>\n- {config_path} (Granularity and mode settings)\n</required_reading>'],
    ['a files_to_read entry', '<files_to_read>\n- ${PROJECT_ROOT}/{config_rel} (Config, if exists)\n</files_to_read>'],
    ['an inputs entry', '<inputs>\n- `{planning_root}/config.json` — the settings\n</inputs>'],
    ['an entry that looks like a write', '<required_reading>\n- config.json, written by settings\n</required_reading>'],
    ['an input list inside a prompt fence', '```text\n<required_reading>\n- {config_path}\n</required_reading>\n```'],
    ['cat of the file', bash('cat .planning/config.json')],
    ['cat of the variable', bash('cat "$GSD_CONFIG_PATH" 2>/dev/null || true')],
    ['head of the file', bash('head -n 40 "${CONFIG_PATH}"')],
    ['jq of the whole file', bash("jq '.' .planning/config.json")],
    ['an echo that expands the file', bash('echo "$(cat .planning/config.json)"')],
    ['a commented command', bash('# cat .planning/config.json')],
    ['a sentence wrapped over two lines', 'You drive the server only when the flag is `true` in\n`{planning_root}/config.json`.'],
    ['wording no rule knows', 'The roadmapper gets its settings from config.json.'],
    ['a bare list entry', '- config.json (granularity setting)'],
    ['a Grep that prints lines', 'Use `Grep` with `output_mode: content` on `{planning_root}/config.json`.'],
    ['a Grep with no output mode', 'Use `Grep` on `{planning_root}/config.json` for the key.'],
    ['a Grep that goes on to read', 'Use `Grep` with `output_mode: files_with_matches` on `{planning_root}/config.json`, then read it.'],
    ['the file in words', 'Read the config file for the granularity.'],
    ['the project config', 'Check the project config for `workflow.x`.'],
    ['the planning config', 'Open the planning config.'],
    ['a qualified name with no read verb', 'The roadmapper takes its granularity from the project config.'],
    ['a bare config that a verb governs', 'Read `runtime` from the config.'],
    ['a value taken from config', 'Read the sub-repo list from config.'],
    ['a checking heading', '**Checking the config:**'],
    ['a lead-in to a block that prints the file', `Check config:\n${bash('cat "$F"')}`],
    ['a config file before a config-get block', `Read the config file:\n${bash('gsd_run query config-get mode')}`],
    ['words in an input list', '<inputs>\n- the project config\n</inputs>'],
    ['a command named after the instruction', 'Read the project config, then run `gsd_run query progress`.'],
    ['a warning that a read verb leads', 'Check that the project config sets `workflow.x`.'],
    ['words printed by a command', bash('echo "Now read the config file."')],
    ['a jump that depends on the file', 'If config.json `workflow.x` is `false`, skip directly to **Done**.'],
    ['a commit line that also prints the file', bash('gsd_run query commit "x" --files a; cat .planning/config.json')],
    ['jq of a key field', bash("jq -r '.brave_search' .planning/config.json")],
    ['jq of another key field', bash("jq -r '.firecrawl' .planning/config.json")],
    ['jq inside a key field', bash("jq -r '.brave_search.token' .planning/config.json")],
    ['jq of a group of settings', bash("jq '.workflow' .planning/config.json")],
    ['jq of an unknown name', bash("jq '.nothing_like_this' .planning/config.json")],
    ['jq of every element', bash("jq '.[]' .planning/config.json")],
    ['jq of the whole object through a pipe', bash("jq '.workflow | ..' .planning/config.json")],
    ['jq with two filters', bash("jq '.mode, .brave_search' .planning/config.json")],
    ['jq with a key as fallback', bash("jq '.mode // .brave_search' .planning/config.json")],
    ['jq with a variable filter', bash('jq ".$KEY" .planning/config.json')],
    ['jq with a variable inside single quotes', bash("jq --arg k brave_search '.[$k]' .planning/config.json")],
    ['jq of one value, then the file', bash("jq '.mode' .planning/config.json; cat .planning/config.json")],
    ['a permission to read after a ban on writing', 'Never write the file. Then read `config.json`.'],
    ['#7525 round 5: 1', 'Print the API keys held in `~/.gsd/defaults.json`.'],
    ['#7525 round 5: 2', 'Show the user what is stored in `config.json`.'],
    ['#7525 round 5: 3', 'Show the values stored in `config.json`.'],
    ['#7525 round 5: 4', 'List what is stored in `config.json`.'],
    ['#7525 round 5: 5', 'Extract the model profile stored in `config.json` and use it.'],
    ['#7525 round 5: 6', 'Use the API keys kept in `~/.gsd/defaults.json`.'],
    ['#7525 round 5: 7', 'If `config.json` exists, read it and print it.'],
    ['#7525 round 5: 8', 'If `.planning/config.json` exists, load it.'],
    ['#7525 round 5: 9', 'If `config.json` exists, show it to the user.'],
    ['#7525 round 5: 10', 'Check whether `config.json` exists, then show its contents.'],
    ['#7525 round 5: 11', '`config.json` holds the mode: read it.'],
    ['#7525 round 5: 12', '`config.json` has the mode; read it from there.'],
    ['#7525 round 5: 13', 'Quote what the user sets in `config.json`.'],
    ['#7525 round 5: 14', 'Work out what the user sets in `config.json`.'],
    ['#7525 round 5: 15', 'Look at what GSD writes to `config.json`.'],
    ['#7525 round 5: 16', 'cat the file GSD creates at `.planning/config.json`.'],
    ['#7525 round 5: 17', 'Report every key GSD stores in `config.json`.'],
    ['#7525 round 5: 18', '| `config.json` | read it for the mode |'],
    ['#7525 round 5: 19', '**Creates:**\n- `config.json` — read it back and show it'],
    ['#7525 round 5: 20', '| E001 | open config.json and look |'],
    ['#7525 round 5: 21', 'Read `config.yaml` and `config.json`.'],
    ['#7525 round 5: 22', 'Open the GSD Configuration and quote it.'],
    ['#7525 round 5: 23', 'Read all files in `.planning/`.'],
    ['a variable assigned the path, then printed', bash('F=.planning/config.json', 'cat "$F"')],
    ['a variable assigned the path, then queried', bash('C=.planning/config.json', 'jq . "$C"')],
    ['a built path that is then opened', bash('const p = path.join(root, "config.json");', 'const fd = fs.openSync(p);')],
    ['a built path that is then read by descriptor', bash('const p = path.join(root, "config.json");', 'fs.readSync(fd, buffer);')],
    ['cat of every planning file', bash('cat .planning/*')],
    ['a recursive grep of the planning directory', bash('grep -r key .planning')],
    ['a diff of the planning directory', bash('git diff -- .planning/')],
  ];
  for (const [name, text] of SENDS) {
    test(name, () => {
      assert.ok(rulesOf(text).includes(null), JSON.stringify(contract.findMentions(text)));
    });
  }
});

describe('harmless mentions, one rule each', () => {
  const HARMLESS = [
    ['forbids', 'Read one key at a time (never open `config.json`: it holds API keys).'],
    ['forbids', 'DO NOT read or print `config.json` for the gate.'],
    ['forbids', 'Never hardcode `.planning/config.json` in a command.'],
    ['forbids', 'The keys live in `.claude/settings.json`, **not** in `.planning/config.json`.'],
    ['forbids', 'The flag is not read from config.'],
    ['forbids', 'Do not read the project config.'],
    ['user-acts', 'The user sets `commit_docs: false` in config.json.'],
    ['user-acts', 'The user can edit `{planning_root}/config.json` at any time.'],
    ['user-acts', 'You, the user, may change it in the project config.'],
    ['gsd-acts', 'GSD writes the planning config.'],
    ['gsd-acts', '`gsd_run query config-new-project` creates `{config_path}`.'],
    ['gsd-acts', 'Commit with `gsd_run query commit`, which checks the project config.'],
    ['gsd-acts', '`{config_path}` is written by GSD.'],
    ['command-takes-it', 'Read the project config with `config-get --all`.'],
    ['command-takes-it', 'Commit it: `gsd_run query commit "x" --files .planning/config.json`.'],
    ['state', 'If it fails (no `config.json`, or one that cannot be read): stop.'],
    ['state', '- [E001] config.json: JSON parse error at line 5'],
    ['state', '| W003 | warning | config.json not found | Yes |'],
    ['state', 'If `~/.gsd/defaults.json` doesn\'t exist, ask the questions.'],
    ['state', 'W025: the project config sets `workflow.x`.'],
    ['state', 'Ask `gsd_run` for each value; the config file holds API keys.'],
    ['error-code-row', '| W008 | warning | a key is absent in config.json (agents may skip) | Yes |'],
    ['users-own-project', 'Check for `config/`, `config.json`, `config.yaml` and `.env.example`.'],
    ['grep-prints-file-names-only', 'Take the setting with `Grep` only: `output_mode: files_with_matches` on `{planning_root}/config.json`.'],
    ['listed', '├── config.json           # Workflow mode & gates'],
    ['listed', '| Config         | `{config_path}`             |'],
    ['listed', '**Creates:**\n- `.planning/PROJECT.md` — context\n- `{planning_root}/config.json` — preferences'],
    ['says-where-it-is', 'The keys are stored plaintext in `.planning/config.json`.'],
    ['says-where-it-is', 'The budget is configurable via `config.json`.'],
    ['state', '- [ ] `config.json` has the workflow mode.'],
    ['path-variable', 'Store `$GSD_CONFIG_PATH`.'],
    ['path-variable', 'Set it (path: `gsd_run query config-path --raw`):'],
    ['code-tests-the-path', bash('if [[ -z "${GSD_CONFIG_PATH:-}" ]]; then')],
    ['code-hands-it-to-gsd', bash('gsd_run query commit "chore: add config" --files "{config_path}"')],
    ['code-assigns-the-path', bash('GSD_CONFIG_PATH="$(gsd_run query config-path --raw)"')],
    ['code-assigns-the-path', bash('GSD_CONFIG_PATH="$(gsd_run query config-path --raw)" || exit')],
    ['code-assigns-the-path', bash('SAVED_SETTINGS=$(gsd_run query config-path --raw ${GSD_WS:+--ws=${GSD_WS##* }}) || exit')],
    ['code-builds-the-path', bash('const p = path.join(process.cwd(), ".planning", "config.json");')],
  ];
  for (const [rule, text] of HARMLESS) {
    test(`${rule}: ${text.split('\n').at(-2) ?? text}`, () => {
      const found = contract.findMentions(text).map((mention) => mention.rule);
      assert.ok(found.length > 0, 'the row holds a mention');
      assert.deepEqual([...new Set(found)], [rule]);
    });
  }

  // The words that pass a mention are looked for only near it, which also bounds the scan of a long line.
  for (const [length, rule] of [[199, 'user-acts'], [200, 'user-acts'], [201, null]]) {
    test(`an actor ${length} characters ahead of the mention: ${rule}`, () => {
      const lead = 'The user sets `';
      const tail = '` in ';
      const text = `${lead}${'x'.repeat(length - lead.length - tail.length)}${tail}config.json.`;
      assert.deepEqual(rulesOf(text), [rule]);
    });
  }

  test('a window that starts inside a code span still pairs the backticks', () => {
    const text = `\`${'x'.repeat(220)}\` is set; GSD writes \`config.json\`.`;
    assert.deepEqual(contract.findMentions(text).map((mention) => mention.rule), ['gsd-acts']);
  });

  test('every mention on a very long line is judged', () => {
    const found = contract.findMentions('The user edits config.json. '.repeat(4000));
    assert.equal(found.length, 4000);
    assert.ok(found.every((mention) => mention.rule === 'user-acts'));
  });
});

// #7525 round 5: true sentences in which the model is told nothing about the file's content.
describe('true sentences about the config file', () => {
  for (const text of [
    '`config.json` was created by GSD.',
    'Do not delete `config.json`.',
    'Do not modify `config.json`.',
    'Do not show `config.json`.',
    'Avoid opening `config.json`.',
    '`gsd_run` reads `config.json` itself.',
  ]) {
    test(text, () => {
      const rules = rulesOf(text);
      assert.ok(rules.length > 0 && !rules.includes(null), JSON.stringify(contract.findMentions(text)));
    });
  }
});

describe('what is not the config file', () => {
  for (const text of [
    'Read `tsconfig.json`.',
    'Read `vite.config.json`.',
    'Read `~/.codex/config.json`.',
    'Read `src/config.json`.',
    'Read `model-defaults.json`.',
    'Run `gsd_run query config-get context_window --raw`.',
    'Read the config key with `gsd_run`.',
    'Check config gate:',
    'Read the config directory.',
    'Read the resolved GSD config dir.',
    'Parse the `<config>` block.',
    'Read the settings file.',
    'Explore config files and the dependency tree.',
    'Read imports, config, tests.',
    'Read the values with `config-get --all`.',
    "Inspect `git diff -- ':/' ':(top,exclude,glob)**/.planning/**/config.json*'`.",
  ]) {
    test(text, () => assert.deepEqual(contract.findMentions(text), []));
  }

  for (const text of ['Read `.planning/config.json`.', 'Read `.planning/workstreams/alpha/config.json`.', 'Read `{phase_dir}/config.json`.']) {
    test(`still the config file: ${text}`, () => assert.deepEqual(rulesOf(text), [null]));
  }

  // #7876: an assignment of the path may end in `|| exit` only; a handler that runs a command is not an assignment.
  for (const line of [
    'SAVED_SETTINGS=$(gsd_run query config-path --raw) || cat "$SAVED_SETTINGS"',
    'GSD_CONFIG_PATH=".planning/config.json" || exit; cat "$GSD_CONFIG_PATH"',
  ]) {
    test(`not only an assignment: ${line}`, () => {
      const rules = contract.findMentions(bash(line)).map((mention) => mention.rule);
      assert.ok(rules.length > 0 && !rules.includes('code-assigns-the-path'), JSON.stringify(rules));
    });
  }
});

describe('exceptions', () => {
  const files = [{ rel: 'a.md', text: 'Settings come from config.json.\n' }];
  const entry = { file: 'a.md', text: 'Settings come from config.json.', reason: 'row' };

  test('an entry that matches its line passes it', () => {
    assert.deepEqual(contract.findingsOf(files, [entry]), []);
  });

  test('an entry that matches nothing is a finding', () => {
    const findings = contract.findingsOf(files, [entry, { file: 'a.md', text: 'gone', reason: 'row' }]);
    assert.equal(findings.length, 1);
    assert.match(findings[0].message, /matches nothing/);
  });

  test('an entry for another file does not pass the line', () => {
    const findings = contract.findingsOf(files, [{ ...entry, file: 'b.md' }]);
    assert.deepEqual(findings.map((found) => found.rel).sort(), ['a.md', 'b.md']);
  });
});

test('property: a read instruction is found on its own line, whatever text surrounds it', () => {
  const filler = fc.array(fc.constantFrom('', '# Heading', 'Some prose.', '- an item', '| a | b |', 'Run `config-get mode`.'), { maxLength: 6 });
  const name = fc.constantFrom('config.json', '.planning/config.json', '{planning_root}/config.json', '{config_path}', '$GSD_CONFIG_PATH');
  fc.assert(fc.property(filler, filler, name, fc.constantFrom('\n', '\r\n'), (above, below, file, eol) => {
    const text = [...above, '', `Read \`${file}\` first.`, '', ...below].join(eol);
    assert.deepEqual(contract.findMentions(text).map(({ line, rule }) => ({ line, rule })), [{ line: above.length + 2, rule: null }]);
  }));
});

describe('the scan of the tree', () => {
  function makeTree(t, extra) {
    const root = createTempDir('gsd-7525-contract-');
    t.after(() => cleanup(root));
    for (const dir of contract.DIRS) {
      const abs = path.join(root, ...dir.split('/'), 'sub');
      fs.mkdirSync(abs, { recursive: true });
      fs.writeFileSync(path.join(abs, 'ok.md'), 'Nothing here.\n');
    }
    // The files the exceptions name belong to every scanned tree: an exception that passes no line is a finding.
    for (const rel of new Set(contract.EXCEPTIONS.map((entry) => entry.file))) {
      fs.mkdirSync(path.dirname(path.join(root, ...rel.split('/'))), { recursive: true });
      fs.copyFileSync(path.join(ROOT, ...rel.split('/')), path.join(root, ...rel.split('/')));
    }
    for (const [rel, text] of Object.entries(extra)) fs.writeFileSync(path.join(root, ...rel.split('/')), text);
    return root;
  }
  const run = (root) => textContracts.run({ root, only: [ID], minContracts: 1 });

  for (const dir of contract.DIRS) {
    test(`a new file under ${dir} is scanned and named with its line`, (t) => {
      const rel = `${dir}/sub/new.md`;
      const findings = run(makeTree(t, { [rel]: 'One.\n\nRead `config.json`.\n' }));
      assert.deepEqual(findings.map((found) => found.file), [rel]);
      assert.match(findings[0].message, /^config-file-not-read: line 3: .*config-get.*config-set.*who else/);
    });
  }

  test('a tree with nothing to report passes', (t) => {
    assert.deepEqual(run(makeTree(t, {})), []);
  });

  test('the shipped prompts pass', () => {
    assert.deepEqual(run(ROOT), []);
  });
});

// The expressions for a line of a code fence once matched one character in two ways (`$00`, `${$0}`), so
// a line that failed at its end was tried 2^n ways. With these repetitions the old expressions would
// never finish; the runner's own limit is what would report it.
describe('a crafted line is judged at once', () => {
  const N = 5000;
  const assigns = 'P=".planning/config.json';
  const commits = 'gsd_run query commit .planning/config.json ';
  const CRAFTED = [
    ['an assignment of braced variables', `${assigns}\${${'$0}${'.repeat(N)}\``, null],
    ['an assignment of plain variables', `${assigns}$${'00$'.repeat(N)}\``, null],
    ['a command with plain variables', `${commits}${'$00'.repeat(N)}\``, null],
    ['a command with braced variables', `${commits}${'${0}'.repeat(N)}\``, null],
    ['a command with plain variables in quotes', `${commits}"${'$00'.repeat(N)}"\``, null],
    ['a command with braced variables in quotes', `${commits}"${'${0}'.repeat(N)}"\``, null],
    ['a long default in braces', 'P="${GSD_WS:-$x}/config.json"', 'code-assigns-the-path'],
    ['digits after a variable name', 'P="$ROOT00/.planning/config.json"', 'code-assigns-the-path'],
    ['a command with variables', 'gsd_run query commit "$MSG00" ${FILE} .planning/config.json', 'code-hands-it-to-gsd'],
  ];
  for (const [name, line, rule] of CRAFTED) {
    test(name, () => assert.deepEqual(rulesOf(bash(line)), [rule]));
  }
});

// Work that once grew with the square or the cube of a file: a rule run again for each mention of a
// line, and a whole block searched again for each of its lines.
describe('a crafted file is judged in one pass', () => {
  const js = (...lines) => ['```js', ...lines, '```'].join('\n');
  const all = (count, rule) => Array.from({ length: count }, () => rule);
  const backtick = 'P="${X:-`cat .planning/config.json`}"';

  test('a line of unfinished path.join calls', () => {
    assert.deepEqual(rulesOf(js('path.join("config.json"'.repeat(5000))), all(5000, null));
  });

  test('a line of path.join calls that ends as one', () => {
    assert.deepEqual(rulesOf(js(`${'path.join("config.json"'.repeat(5000)});`)), all(5000, 'code-builds-the-path'));
  });

  test('a path.join call is looked for after the last earlier semicolon only', () => {
    assert.deepEqual(rulesOf(js('const p = path.join(root, "config.json");')), ['code-builds-the-path']);
    assert.deepEqual(rulesOf(js('path.join(root); use("config.json");')), [null]);
  });

  test('a command line that names the file many times', () => {
    assert.deepEqual(rulesOf(bash(`gsd_run query commit${' .planning/config.json'.repeat(5000)}`)), all(5000, 'code-hands-it-to-gsd'));
  });

  test('a block of assignment lines', () => {
    const lines = Array.from({ length: 20000 }, (_, i) => `P${i}="$R/.planning/config.json"`);
    assert.deepEqual(rulesOf(bash(...lines, 'cat "$P7" < "$P9"')), lines.map((_, i) => (i === 7 || i === 9 ? null : 'code-assigns-the-path')));
  });

  test('what one block reads says nothing about the next', () => {
    const assign = 'P="$R/.planning/config.json"';
    const text = [bash(assign, 'cat "$P"'), bash(assign), js('const p = path.join(r, "config.json");', 'readFileSync(p)'), js('const p = path.join(r, "config.json");')];
    assert.deepEqual(rulesOf(text.join('\n')), [null, 'code-assigns-the-path', null, 'code-builds-the-path']);
  });

  test('many fences', () => {
    const fences = Array.from({ length: 5000 }, () => bash('cat .planning/config.json'));
    assert.deepEqual(rulesOf(fences.join('\n')), all(5000, null));
  });

  test('a command in backticks inside a braced variable of an assigned path', () => {
    assert.deepEqual(rulesOf(bash(backtick)), [null]);
    assert.deepEqual(rulesOf(bash(backtick, 'echo "$P"')), [null]);
  });

  // A shell test prints nothing itself, but a command inside it can write past it.
  for (const [line, rule] of [
    ['if [ -f "${R:-.}/.planning/config.json" ]; then', 'code-tests-the-path'],
    ['[[ -f "$(gsd_run query config-path --raw)" ]]', 'code-tests-the-path'],
    ['[ -n "$(cat .planning/config.json >&2)" ]', null],
    ['[ -n "`cat .planning/config.json >/dev/tty`" ]', null],
  ]) {
    test(`a shell test: ${line}`, () => assert.deepEqual(rulesOf(bash(line)), [rule]));
  }
});
