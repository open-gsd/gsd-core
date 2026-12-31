'use strict';

// No shipped prompt sends the model to the config file (#7525): it holds API keys in plain text, and
// only `config-get` masks them. Every .md file under DIRS is scanned, and each mention of the file is
// judged: the known forms of an instruction that has the file as its object fail, and so does a
// mention that no rule below explains. A mention passes where a rule says that something else acts on
// it: the user, GSD or a command, a prohibition of acting on it, a description of its state, or a
// listing. The words that pass it must govern it: nothing but FILLER stands between them and the
// mention, and the words that open its clause are looked at.
// A check of prose cannot catch every wording: a new way of putting an instruction can read as one of
// the harmless forms. Review covers the rest.
// To read a value a prompt says `gsd_run query config-get <key>`, which names no file.

const DIRS = [
  'gsd-core/workflows',
  'gsd-core/references',
  'gsd-core/templates',
  'gsd-core/contexts',
  'agents',
  'commands',
  'capabilities',
];

// The names of the file, of the global store that seeds it (defaults.json), of its backup and of a
// glob that takes it in, and the placeholders and variables that hold its path. `tsconfig.json`,
// `vite.config.json` and `model-defaults.json` are other files.
const MENTION = /(?<![\w.-])(?:config\.json(?:\.bak)?|defaults\.json)(?![\w-]|\.\w)|(?<![\w-])\.planning\/(?:(?:workstreams\/)?(?:\*\*?|<[\w-]+>|\{[\w-]+\})\/)?\*\.json|\{config_path\}|\{config_rel\}|\$\{?(?:GSD_)?CONFIG_PATH\b\}?|(?<![\w-])config-path\b/g;

// A command or an instruction that takes in every file of the planning directory, the config file
// among them. A `grep -l` prints file names only, and is not one.
const DIRECTORY = [
  String.raw`\b(?:cat|head|tail|jq)\b[^|;&\n\x60]{0,120}?\s["']?(?<name>\.planning/\*+)(?=[\s"'\x60]|$)`,
  String.raw`\bgrep(?=(?: -\w+){0,8} -\w*[rR])(?!(?: -\w+){0,8} -\w*l)\b[^|;&\n\x60]{0,120}?\s["']?(?<name>\.planning/?)(?=[\s"'\x60]|$)`,
  String.raw`\bgit diff\b(?![^|;&\n\x60]{0,160}?exclude)[^|;&\n\x60]{0,120}?\s-- ["']?(?<name>\.planning/?)(?=[\s"'\x60]|$)`,
  String.raw`\b(?:read|print|show|load|cat|dump)\b[^.;|\n]{0,40}?\b(?:all|every|each)\b[^.;|\n]{0,20}?\bfiles?\b[^.;|\n]{0,20}?\b(?:in|under) \x60?(?<name>\.planning/)(?![\w*<{.-])`,
// allow-adhoc-regex-escape: every source above is a pattern written here, no runtime value goes in
].map((source) => new RegExp(source, 'gid'));

// The file in words. `config` alone is too general (tsconfig, a `<config>` block, a capability's config
// key, a "config directory"), so only these phrases count:
//   - "the/this/that/your config file";
//   - "config" qualified by GSD, project, planning, workstream, root or scoped;
//   - "config" that a verb of looking or taking governs ("Check config:", "Read worktree config");
//   - "read/take/get/load ... from (the) config".
// "settings file" is left out: it names the host's `settings.json`. So is "config files", which names a
// user's build and tool files. A "config key/value/gate" is a setting, not the file.
const NOT_THE_FILE = String.raw`(?![\w/\\-]|\.\w|>| (?:key|value|gate|flag|option|setting|director)\w*| dir\b)`;
const NAMES = [
  String.raw`(?<![\w.-])(?:the|this|that|your) (?<name>config(?:uration)? file)${NOT_THE_FILE}`,
  String.raw`(?<![\w./<-])(?:GSD|project|planning|workstream|root|scoped)(?:'s)? (?<name>config(?:uration)?(?: file)?)${NOT_THE_FILE}`,
  String.raw`(?<![\w./-])(?:re-?read|read|open|load|inspect|check|consult|cat|examine|take|get|extract|print|copy|dump|grep)(?:s|ing)?(?: (?:the|this|that|your|its|current|existing|whole|full|runtime|worktree|auto-advance|from|in|at|of|\x60[\w.]+\x60))* \*{0,2}(?<name>config(?:uration)?)${NOT_THE_FILE}`,
  String.raw`(?<![\w./-])(?:read|take|get|load|extract|use|copy)(?:s|ing)?\b[^.;:|]{0,60}?\bfrom (?:the )?(?<name>config(?:uration)?)${NOT_THE_FILE}`,
// allow-adhoc-regex-escape: every source above is a pattern written here, no runtime value goes in
].map((source) => new RegExp(source, 'gid'));

// The text on either side of a mention that is looked at. It bounds the work a long line costs.
const WINDOW = 200;

// Every mention in one piece of text, by name and in words: { at, end, text }.
function mentionsIn(text) {
  const found = new Map();
  for (const match of text.matchAll(MENTION)) {
    const end = match.index + match[0].length;
    if (!isOtherFile(text, match.index) && !isLeftOut(text, match.index)) found.set(match.index, { at: match.index, end, text: match[0] });
  }
  for (const pattern of [...NAMES, ...DIRECTORY]) {
    for (const match of text.matchAll(pattern)) {
      const [at, end] = match.indices.groups.name;
      if (!found.has(at)) found.set(at, { at, end, text: text.slice(at, end) });
    }
  }
  return [...found.values()].sort((a, b) => a.at - b.at);
}

// `<dir>/config.json` is another program's file when <dir> is a literal name outside the planning tree.
function isOtherFile(text, at) {
  const dirs = /([^\s`"'(]*)\/$/.exec(text.slice(Math.max(0, at - WINDOW), at));
  if (!dirs) return false;
  const parts = dirs[1].split('/').filter(Boolean);
  if (parts.some((part) => part === '.planning' || part === 'workstreams' || part === '.gsd')) return false;
  return /^[\w.-]+$/.test(parts.at(-1) ?? '');
}

// A git pathspec that leaves the file out of what the command prints: `':(exclude)…/config.json'`.
const isLeftOut = (text, at) => /:\([\w,]*\bexclude\b[\w,]*\)[^\s'"`]*$/.test(text.slice(Math.max(0, at - WINDOW), at));

const CLAUSE_END = /[.;!?](?=\s|$)/g;
// A code span that runs a GSD command acts itself (¤); any other span is a value (§).
const COMMAND = /^(?:gsd_run(?: query |$)|\/gsd[:-]|config-(?:get|set|new|save|ensure)|loadConfig\b|validate health)/;
const spans = (text) => text.replace(/`([^`]*)`/g, (_, inside) => (COMMAND.test(inside) ? '¤' : '§'));

// Words that may stand between the words that pass a mention and the mention itself. None is a verb.
const FILLER = new Set(('a an the this that your its their these those each every it them of in into to at on via by with from under for and or '
  + 'same own new existing current resolved project planning workstream root global user\'s gsd gsd\'s project\'s workstream\'s scoped full whole missing '
  + 'active hand directly also manually anytime both namespace preferences config §: file key keys setting settings value values flag field entry block section option options § ~').split(' '));

// The clause ahead of a mention, without the FILLER that ends it. A cut clause starts with `…`.
function headOf(text) {
  const words = text.split(/\s+/).filter(Boolean);
  while (words.length) {
    const word = words.at(-1).replace(/^[*_"'([{]+|[*_"')\]},]+$/g, '').toLowerCase();
    if (word !== '' && !FILLER.has(word) && !/^[`/\\$<>{}✓✗⚠•-]+$/.test(word)) break;
    words.pop();
  }
  return words.join(' ').replace(/\*+/g, '');
}

// The number of backticks ahead of `end`. The positions are kept for the text in hand, so a long line
// is walked once and not once for each mention.
let ticksOf = { text: '', at: [] };
function backticksAhead(text, end) {
  if (ticksOf.text !== text) ticksOf = { text, at: [...text.matchAll(/`/g)].map((match) => match.index) };
  ticksOf.text = text;
  let low = 0;
  let high = ticksOf.at.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (ticksOf.at[middle] < end) low = middle + 1;
    else high = middle;
  }
  return low;
}

// What a rule sees of one mention. `head` is the clause ahead of it without its FILLER, `open` the code
// span the mention stands in, and `after` the clause from the mention on.
function factsOf(text, mention) {
  const cut = mention.at > WINDOW;
  let before = text.slice(Math.max(0, mention.at - WINDOW), mention.at);
  // A window that starts inside a code span drops the rest of that span, so the backticks still pair.
  if (cut && backticksAhead(text, mention.at - WINDOW) % 2 === 1) before = before.slice(before.indexOf('`') + 1);
  const ends = [...before.matchAll(CLAUSE_END)];
  if (ends.length) before = before.slice(ends.at(-1).index + 1);
  else if (cut) before = `… ${before}`;
  const parts = before.split('`');
  let open = '';
  if (parts.length % 2 === 0) {
    open = parts.pop();
    before = parts.join('`');
  }
  // The directory part of a path belongs to the mention.
  before = before.replace(/[\w~.<>{}$:-]*\/(?:[\w~.<>{}$:-]*\/)*$/, '');
  let after = text.slice(mention.end, mention.end + WINDOW);
  const end = [...after.matchAll(CLAUSE_END)][0];
  if (end) after = after.slice(0, end.index);
  // Close the span the mention stands in, so that what follows reads as prose.
  after = after.replace(/^[`}"'*]*/, '');
  // The rest of the sentence, across a `;`, for a pronoun that hands the file back to the model.
  const rest = text.slice(mention.end, mention.end + WINDOW).split(/[.!?](?=\s|$)/)[0];
  return { head: headOf(spans(before)), open, rest, after: spans(after).replace(/^[\s,*)\]]+/, ''), text: mention.text };
}

const NEGATION = String.raw`\b(?:never|do not|don't|must not|should not|does not|doesn't|is not|are not|nor|not)(?: (?:ever|directly))?`;
const BANNED = String.raw`(?:read|reads|open|opens|print|prints|cat|edit|edits|write|writes|load|loads|touch|parse|persist|hardcode|persisted|written|delete|modify|show|display|overwrite|remove)`;
const FORBIDS = new RegExp(`${NEGATION} ${BANNED}(?:,? (?:or|nor|and) ${BANNED})*$|(?:^|[,(:] ?|\\bbut )not$|${NEGATION}$|\\bavoid (?:reading|opening|printing|editing|writing|loading|showing)$`, 'i');
// An actor passes a mention only where it opens its clause: at the start, after punctuation, or after
// a word that joins clauses. "Quote what the user sets in" has an instruction ahead of the actor.
const OPENING = String.raw`(?:^|[:;(|—\]>]\s?|, (?:and |but |or |so )?|^(?:and|but|or|so|then|if|when|because) )(?:(?:[-*✓✗⚠•]|\[[ x]\]) )*`;
const USER_ACTS = new RegExp(`${OPENING}(?:the user|users|you, the user,?)(?: (?:can|may|must|could|should|will|also|then))* (?:sets?|edits?|changes?|adds?|writes?|updates?|keeps?|maintains?|removes?|deletes?|configures?)$`, 'i');
const GSD = String.raw`(?:(?:\bthe )?\bGSD(?: installer)?\b|\bthe CLI\b|\bthe (?:installer|command)\b|¤)`;
const GSD_VERB = String.raw`(?: (?:then|always|only|itself|may|can|also))* (?:writes?|creates?|reads?|updates?|merges?|rewrites?|rewrite|resets?|loads?|persists?|saves?|seeds?|stores?|checks?|recreates?|sets?|adds?|deletes?)$`;
const GSD_ACTS = new RegExp(`(?:${OPENING}${GSD}|¤,? which)${GSD_VERB}`, 'i');
const DONE_BY_GSD = new RegExp(`^(?:is|are|was|were|gets?|has been)(?: only)? (?:written|created|read|updated|rewritten|merged|seeded)(?: \\S+){0,2}? by ${GSD}`, 'i');
// A verb that shows the model what a file holds; with a pronoun it hands back a mention already made.
const SHOWS = String.raw`(?:re-?read|read|open|load|show|print|cat|quote|display|dump|inspect)`;
const ORDERS = new RegExp(`\\b${SHOWS}\\b`, 'i');
const HANDS_BACK = new RegExp(`\\b${SHOWS}s?\\b[^.!?]{0,30}?\\b(?:it|them|its contents?)\\b`, 'i');
// A table cell, or the text after a dash or a colon, that is itself an instruction.
const CELL_ORDERS = new RegExp(`(?:\\||—|:| - )\\s*(?:\\*\\*)?${SHOWS}\\b`, 'i');
// A test of a whole line answers the same for every mention on it, so it is made once for each line:
// a long line of mentions would otherwise be walked once for each of them.
function oncePerLine(test) {
  let text;
  let answer;
  return (line) => {
    if (line !== text) answer = test(line);
    // Kept even when equal: an equal copy of a long line is then compared once, not at every call.
    text = line;
    return answer;
  };
}
const ordersInCell = oncePerLine((line) => CELL_ORDERS.test(line));
const namesConfigYaml = oncePerLine((line) => line.includes('`config.yaml`'));
const listsOutput = oncePerLine((lead) => /\bcreates\b|^<output>|\bartifacts\b/i.test(lead));
const isErrorCodeRow = oncePerLine((line) => /^\s*\|\s*[EWI]\d{3}\s*\|/.test(line));
const isTreeRow = oncePerLine((line) => /^[\s│]*[├└]──/.test(line));
const isTableRow = oncePerLine((line) => /^\s*\|/.test(line));
const isListItem = oncePerLine((line) => /^\s*[-*] /.test(line));
// A rule that passes a mention for where it stands (a row, a listing, a title) does not pass one that
// an instruction stands beside.
const unordered = ({ line, head, rest }) => !ordersInCell(line) && !ORDERS.test(head) && !HANDS_BACK.test(rest);
// Ahead of a state description the mention is the subject: nothing, or a condition, opens its clause.
const OPENS_CLAUSE = /^$|[:|(—\]-]$|(?:^|[,:(|—] ?)(?:(?:and|or|but) )?(?:if|when|because|whether|or|no)$|\bwhose$|^(?:check|ask|see) (?:if|whether)$/i;
const STATE = /^(?:(?:is|was) )?(?:JSON )?(?:not found|missing|invalid|absent|not present|does not exist|doesn't exist|already exists|exists|parse error|unreadable|cannot be read|predates|: Created|: JSON parse error)/i;
// "config sets x" states a fact where it opens a sentence; after "whether" it asks the model to look.
const HOLDS = /^(?:currently |now )?(?:sets|names|holds|accepts|has|contains|stores|keeps|lists|is ignored)\b/i;
// A participle says where something is only after "is"/"are" or at the start of its clause: in "Print
// the keys held in", the instruction takes what the file holds. "lives" needs a setting as subject.
const WHERE_IT_IS = /(?:(?:^|[:(|—] ?|(?<!\b(?:what|whatever|that) )\b(?:is|are)(?: (?:only|also|now|always))? )(?:stored|saved|configurable|configured|toggleable|recorded|declared|defined|kept|written|held)|\b(?:keys?|values?|settings?|flags?) lives?)(?: plaintext| only)*$/i;

const PROSE_RULES = [
  { id: 'forbids', inInputs: true, test: ({ head }) => FORBIDS.test(head) },
  { id: 'user-acts', test: ({ head }) => USER_ACTS.test(head) },
  { id: 'gsd-acts', test: ({ head, after }) => GSD_ACTS.test(head) || (OPENS_CLAUSE.test(head) && DONE_BY_GSD.test(after)) },
  // The mention stands in a GSD command, or is read "with" one.
  {
    id: 'command-takes-it',
    test: ({ open, after }) => /^(?:gsd_run query (?:commit|config-\w[\w-]*)|config-\w[\w-]*)\b[^;&|]*$/.test(open) || /^(?:with|via|through) ¤/.test(after),
  },
  {
    id: 'state',
    test: ({ head, after, rest }) =>
      !HANDS_BACK.test(rest) &&
      (/(?:^|\()no$|\bthere is no$/i.test(head) ||
        (OPENS_CLAUSE.test(head) && STATE.test(after)) ||
        (/^$|[:(]$/.test(head) && HOLDS.test(after))),
  },
  { id: 'says-where-it-is', test: ({ head }) => WHERE_IT_IS.test(head) },
  // Naming the variable or placeholder that holds the path, or the command that prints it.
  {
    id: 'path-variable',
    test: ({ head, text }) =>
      (/^[${]|^config-path$/.test(text) && /\b(?:store|stores|resolved (?:via|with|by))$/i.test(head)) || /(?:^|\()path:$/i.test(head),
  },
  // `Grep` that prints file names only shows no line of the file, so no key can reach the transcript.
  {
    id: 'grep-prints-file-names-only',
    test: ({ before, after }) => /`Grep`[^.;]*\boutput_mode: files_with_matches\b[^.;]*\bon \S*$/.test(before) && (after === '' || after.startsWith('(')),
  },
  { id: 'error-code-row', test: ({ line, rest }) => isErrorCodeRow(line) && !ordersInCell(line) && !HANDS_BACK.test(rest) },
  // A list of the user's own project files, told apart by `config.yaml`.
  { id: 'users-own-project', test: (facts) => namesConfigYaml(facts.line) && unordered(facts) },
  // "Planning Configuration" in title case is the name of a section of a document.
  { id: 'a-title', test: (facts) => facts.text === 'Configuration' && unordered(facts) },
  {
    id: 'listed',
    test: ({ line, lead, head, rest }) =>
      !ordersInCell(line) && !HANDS_BACK.test(rest) &&
      (isTreeRow(line) ||
        (isTableRow(line) && /\|$/.test(head)) ||
        (/^$|^[-*]$/.test(head) && isListItem(line) && listsOutput(lead))),
  },
];

// Rules for a line of a code fence. A comment is judged as prose, and so is a name in words.
// In a repeated group, a `$` takes only what no other part of the group can (`$\w`, not `$\w+`): with
// two ways to match a character, a line that fails at its end is tried 2^n times.
// A path in quotes: the one command it may run is GSD's own for the path.
const PATH_CALL = /\$\(gsd_run query config-path(?: --raw)?(?: \$\{GSD_WS:\+--ws=\$\{GSD_WS##\* \}\})?\)/.source;
const QUOTED_PATH = `"(?:[^"\`$]|\\$\\{[^{}()\`]*\\}|\\$\\w|${PATH_CALL})*"`;
// The assignment may stop the block when the path command fails; no other handler is allowed.
const ASSIGNS_PATH = new RegExp(`^\\s*(?:export |local |readonly )?[A-Za-z_]\\w*=(?:${QUOTED_PATH}|${PATH_CALL}|[^\\s"'\`$();|&<>]+)(?:\\s*\\|\\|\\s*exit)?\\s*$`);
const TESTS_PATH = new RegExp(`^\\s*(?:if )?\\[\\[? -[znf] ${QUOTED_PATH}\\s*\\]\\]?(?:; then)?\\s*$`);
// A variable that a command of the block prints the content of, or reads as its input.
const READ_VARIABLE = /(?<=\b(?:cat|head|tail|jq|grep|sed|awk|less|more)\b[^\n|;&]{0,120}|<\s*"?)\$\{?(\w+)/g;
// `once(key, make)` keeps what is read out of a whole block, so it is made once however many lines ask.
const CODE_RULES = [
  { id: 'code-tests-the-path', test: ({ line }) => TESTS_PATH.test(line) },
  // Only where the block does not then hand the variable to a command that prints the file.
  {
    id: 'code-assigns-the-path',
    test: ({ line, block, once }) => {
      if (!ASSIGNS_PATH.test(line)) return false;
      const read = once('read', () => new Set([...block.matchAll(READ_VARIABLE)].map((match) => match[1])));
      return !read.has(/([A-Za-z_]\w*)=/.exec(line)[1]);
    },
  },
  { id: 'code-hands-it-to-gsd', test: ({ line }) => /^\s*gsd_run query (?:commit\b|config-\w)(?:[^"`$;&|<>]|"(?:[^"`$]|\$\{?\w)*"|\$\{?\w)*$/.test(line) },
  // Only a block that does nothing to print or read what it has built.
  {
    id: 'code-builds-the-path',
    // The end first, then the call after the last earlier `;`: one expression for both would start
    // again at every `path.join(` of the line.
    test: ({ line, block, once }) => {
      const end = /"config\.json"\);\s*$/.exec(line);
      if (!end) return false;
      const ahead = line.slice(0, end.index);
      return /\bpath\.join\(/.test(ahead.slice(ahead.lastIndexOf(';') + 1))
        && !once('uses', () => /readFile|readSync|openSync|\.open\(|createReadStream|require\(|console\.|process\.stdout|\bcat\b/.test(block));
    },
  },
];

// Lines that are right as they stand and that no rule can tell from the outside. An entry that matches
// no mention fails.
const EXCEPTIONS = [
  ...['agents/gsd-code-fixer.md', 'agents/gsd-code-fixer.compact.md'].map((file) => ({
    file,
    text: '...(ws.length ? ["workstreams", ...ws] : []), "config.json");',
    reason: 'the block runs before the CLI is available and prints only workflow.use_worktrees',
  })),
  {
    file: 'gsd-core/workflows/new-project.md',
    text: 'DEFAULTS_RAW=$(cat "${GSD_HOME:-$HOME}/.gsd/defaults.json" 2>/dev/null)',
    reason: 'the content stays in a shell variable; the block prints only the labelled preference values (tests/new-project-saved-defaults-gate.test.cjs)',
  },
];

// A line that only prints a literal message is judged by the words of the message.
const MESSAGE = /^\s*(?:echo|printf) (?:"[^"`]*"|'[^']*')(?:\s*>&2)?\s*$/;
const isMessage = (line) => MESSAGE.test(line) && !line.includes('$(');

const INPUT_TAG = /^\s*<(\/?)(required_reading|files_to_read|inputs)\b[^>]*>\s*$/;
const FENCE = /^\s*(`{3,}|~{3,})\s*([\w-]*)/;
const CODE_LANGUAGE = /^(?:bash|sh|shell|zsh|js|javascript|node|powershell|ps1)$/i;
// A line that starts its own block: a list item, a heading, a table row, a tag or a bold lead-in.
const BLOCK_START = /^\s*(?:[-*+] |\d+\. |#{1,6} |\||<\/?[\w-]+|\*\*|[├└│])/;

// The rule that passes a mention in prose, or null. In an input list the file is handed to the model.
function judge(text, mention, context) {
  const facts = { ...factsOf(text, mention), ...context, before: text.slice(Math.max(0, mention.at - WINDOW), mention.at) };
  const rules = context.input ? PROSE_RULES.filter((rule) => rule.inInputs) : PROSE_RULES;
  return rules.find((rule) => rule.test(facts))?.id ?? null;
}

// Every mention of the config file in `text`: { line, mention, rule }, where `rule` is the id of the
// rule that makes it harmless, or null.
function findMentions(text) {
  const lines = text.split(/\r?\n/);
  const found = [];
  let fence = null;
  let input = false;
  let lead = '';
  // Lines that wrap one sentence are joined, so a rule sees the sentence.
  let block = [];
  const flush = () => {
    const joined = block.map((entry) => entry.text).join(' ');
    let start = 0;
    for (const entry of block) {
      for (const mention of mentionsIn(entry.text)) {
        const inBlock = { ...mention, at: start + mention.at, end: start + mention.end };
        found.push({ line: entry.number, mention: mention.text, rule: judge(joined, inBlock, { line: entry.raw, lead: entry.lead, input: entry.input }) });
      }
      start += entry.text.length + 1;
    }
    block = [];
  };

  lines.forEach((raw, i) => {
    const marker = FENCE.exec(raw);
    if (marker && (!fence || (marker[1][0] === fence.marker[0] && marker[1].length >= fence.marker.length && !marker[2]))) {
      flush();
      if (fence) {
        fence = null;
      } else {
        let body = null;
        if (CODE_LANGUAGE.test(marker[2])) {
          // Searched from here on, not from the top of the file for each fence.
          let close = i + 1;
          while (close < lines.length && !lines[close].trim().startsWith(marker[1])) close += 1;
          body = lines.slice(i + 1, close).join('\n');
        }
        const kept = new Map();
        const once = (key, make) => {
          if (!kept.has(key)) kept.set(key, make());
          return kept.get(key);
        };
        fence = { marker: marker[1], body, once };
      }
      return;
    }
    const tag = INPUT_TAG.exec(raw);
    if (tag) {
      flush();
      input = tag[1] === '';
      lead = raw.trim();
      return;
    }
    if (typeof fence?.body === 'string') {
      const comment = /^\s*(?:#|\/\/) ?(.*)$/.exec(raw);
      if (comment) {
        block.push({ raw, text: comment[1], number: i + 1, lead, input });
        return;
      }
      flush();
      // A code rule judges the line, not the mention, so each set of rules is run once for the line.
      const passing = (rules) => (input ? undefined : rules.find((candidate) => candidate.test({ line: raw, block: fence.body, once: fence.once }))?.id);
      const passingPath = oncePerLine(() => passing(CODE_RULES));
      const passingWords = oncePerLine(() => passing(CODE_RULES.filter((candidate) => candidate.id === 'code-hands-it-to-gsd')));
      const message = oncePerLine(isMessage);
      for (const mention of mentionsIn(raw)) {
        // Words on a code line, and a printed message, are judged as prose.
        const inWords = /^config(?:uration)?(?: file)?$/.test(mention.text);
        const code = (inWords ? passingWords : passingPath)(raw);
        const rule = code ?? (inWords || message(raw) ? judge(raw, mention, { line: raw, lead, input }) : null);
        found.push({ line: i + 1, mention: mention.text, rule });
      }
      return;
    }
    if (raw.trim() === '') {
      flush();
      return;
    }
    if (BLOCK_START.test(raw)) flush();
    block.push({ raw, text: raw.replace(/^\s*(?:>\s*)+/, '').trim(), number: i + 1, lead, input });
    if (!/^\s*(?:[-*+] |\d+\. |\|)/.test(raw)) lead = raw.trim();
    if (/^\s*(?:#{1,6} |\|)/.test(raw)) flush();
  });
  flush();
  return found.sort((a, b) => a.line - b.line);
}

// The findings for a set of files ({ rel, text }) under a table of exceptions ({ file, text, reason }).
function findingsOf(files, exceptions = EXCEPTIONS) {
  const findings = [];
  const used = new Set();
  for (const { rel, text } of files) {
    const lines = text.split(/\r?\n/);
    const about = oncePerLine((line) => ({
      exception: exceptions.find((entry) => entry.file === rel && line.includes(entry.text)),
      excerpt: line.trim().slice(0, WINDOW),
    }));
    for (const { line, mention, rule } of findMentions(text)) {
      if (rule) continue;
      const { exception, excerpt } = about(lines[line - 1]);
      if (exception) used.add(exception);
      else findings.push({ rel, message: `line ${line}: an instruction has the config file as its object (${mention}); read a setting with config-get, change one with config-set, or say who else acts (the user, GSD, a command): ${excerpt}` });
    }
  }
  for (const entry of exceptions) {
    if (!used.has(entry)) findings.push({ rel: entry.file, message: `the exception for ${JSON.stringify(entry.text)} matches nothing; remove it` });
  }
  return findings;
}

module.exports = {
  id: 'config-file-not-read',
  issue: '#7525',
  DIRS,
  findMentions,
  findingsOf,
  EXCEPTIONS,
  check(ctx) {
    const files = DIRS.flatMap((dir) => ctx.list(dir, '.md', 'the shipped prompts are scanned'))
      .map((rel) => ({ rel, text: ctx.doc(rel).text }));
    for (const { rel, message } of findingsOf(files)) ctx.fail(rel, message);
  },
};
