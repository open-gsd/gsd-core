/**
 * #6053 (ADR-4909 D4, R5 and R6): every `@`-ref and every named template or reference file of an
 * installed text is a file of that install. It reads the trees lint-install-rewrite installs, so
 * the installer's own rewrite has already run, and it looks each path up where the host would.
 *
 * Judged: `~/`, `$HOME/`, `./`, absolute paths into the install, `${…_SKILL_DIR}/` and relative
 * paths. A path that holds another variable or a `{placeholder}`, `<placeholder>` or glob is built
 * at run time. `.planning/**` belongs to the project. A relative `@`-ref is read from the project,
 * as the host reads it; a relative named file is found by convention, from the gsd-core payload,
 * the config directory, the file's own directory or the project.
 *
 * A pointer is read whole, so one that goes on past a file name, or has none, is not read as a
 * shorter one. In an execution context every line that starts with `@` is a pointer up to the next
 * blank inside the install: the host inlines it first, so nothing there waits for a run.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { isDeclared } = require('./lib/shipped-command-scan.cjs');
const { fencedBlocks } = require('./lib/shipped-markdown.cjs');
const { escapeRegex } = require('../gsd-core/bin/lib/pattern.cjs');
const { isContainedIn } = require('../gsd-core/bin/lib/security.cjs');

const EXT = '(?:md|mdc|json|ya?ml|toml|txt)';
const SEG = '[A-Za-z0-9_.\\-{}$<>*]';
const ROOTED = '(?:~\\/|\\$HOME\\/|\\.\\/|\\/)';
const PREFIX = '(?:\\$\\{[A-Za-z0-9_]+(?::-[^}\\s]*)?\\}\\/)';
/** The word after `@`, read whole: it ends at a blank, a quote, a bracket, a backslash or a closing tag (#6055). */
const REF_RE = /(?<![A-Za-z0-9_.\\/-])@((?:(?!<\/)[^\s"'`()[\]|,;\\])+)/g;
/** A pointer of an execution context, as the host reads it: up to the next blank or a closing tag. */
const LISTED_RE = /@((?:(?!<\/)\S)+)/y;
/** What follows a stop character that ended a pointer which goes on right after it. */
const GLUED_RE = /^[()|,;\\]+(?=[^\s"'`()[\]|,;\\.:!?*<>@])[^\s"'`]*/;
/** A part that only a run fills in. */
const BUILT_RE = /[{}<>*$]/;
/** The punctuation of the sentence around a pointer. */
const TRAILING_RE = /(?:[.:!?>]|(?<!\/)\*\*)+$/;
/** A word that is a pointer: it starts at a root or a folder of GSD's own, or ends in a text file below a folder. */
const POINTER_RE = new RegExp(`^(?:(?:${PREFIX}|${ROOTED}|\\.[a-z-]+\\/|(?:gsd-core|references|templates|contexts|workflows)\\/).*`
  + `|(?:${SEG}+\\/)+${SEG}+\\.${EXT})$`);
/** Followed by nothing but comments and the first pointer: prose that mentions the tag opens nothing. */
const CONTEXT_OPEN_RE = /^\s*<execution_context(?:_extended)?>(?:\s|<!--(?:(?!-->).)*-->)*(?=@|$)/;
const CONTEXT_CLOSE_RE = /<\/execution_context(?:_extended)?>/;
const NAMED_RE = new RegExp(`(?<![A-Za-z0-9_@.~\\-/$}{>*])((?:${PREFIX}|${ROOTED})?(?:${SEG}+\\/)*?`
  + `(?:references|templates|workflows|contexts)\\/(?:${SEG}+\\/)*${SEG}+\\.${EXT})(?![A-Za-z0-9_])`, 'g');
const NAMED_MARK_RE = /(?:references|templates|workflows|contexts)\//;
/** A template or a `-prompt.md` named by its file name alone (#4783). */
const BY_NAME_RE = /(?<![A-Za-z0-9_./}$*-])([a-z0-9]+(?:-[a-z0-9]+)*-prompt\.md(?![A-Za-z0-9_-])|[a-z0-9]+(?:-[a-z0-9]+)+\.md(?=`?\s+template\b))/g;
/** The launcher's own path where a command runs it. */
const LAUNCHER_RE = /\bnode\s+(["']?)([^\s"'`]*gsd-core\/bin\/gsd-tools\.cjs)\1/g;

/** A path of GSD's own: the others are files of the user's project. */
const OWN_RE = /gsd|^(?:references|templates|contexts|workflows)\//;
const HOME_RE = /^(?:~|\$HOME)\//;
const SKILL_DIR_RE = /^\$\{[A-Za-z0-9_]*SKILL_DIR\}\//;
const EXAMPLE_RE = /\be\.g\.|\bexamples?\b|\bfor instance\b/i;
const TEXT_FILE_RE = /\.(?:md|mdc|toml|ya?ml|txt)$/;

/** The nearest heading above each line of `text`; in a fence a `#` line is a comment, not a heading. */
function headingsAbove(text) {
  const lines = text.split(/\r\n?|\n/);
  for (const block of fencedBlocks(text)) {
    const end = block.closed ? block.startLine + block.body.split('\n').length : lines.length - 1;
    for (let at = block.startLine - 1; at <= end; at += 1) lines[at] = '';
  }
  let heading = '';
  return lines.map((line) => (/^#{1,6} /.test(line) ? (heading = line) : heading));
}

/**
 * The `@` pointers of one line. The `@` at `listedAt`, where an execution context's line starts, is
 * a pointer whatever it looks like (`listed`): the host inlines it.
 */
function pointersIn(line, listedAt) {
  return [...line.matchAll(REF_RE)].flatMap((m) => {
    const listed = m.index === listedAt;
    LISTED_RE.lastIndex = m.index;
    const head = (listed ? LISTED_RE.exec(line)[1] : m[1]).replace(TRAILING_RE, '');
    if (!head || !(listed || POINTER_RE.test(head))) return [];
    const glued = listed ? null : GLUED_RE.exec(line.slice(m.index + m[0].length));
    return [{ raw: glued ? m[1] + glued[0] : head, listed, at: m.index }];
  });
}

/** `{ line, kind: 'ref'|'file'|'launcher', raw, listed }` for every path `text` names. */
function namedIn(text) {
  const found = [];
  let headings;
  let inContext = false;
  text.split(/\r\n?|\n/).forEach((line, index) => {
    const opening = CONTEXT_OPEN_RE.exec(line);
    if (opening) inContext = true;
    let listedAt = -1;
    if (inContext) listedAt = opening ? opening[0].length : line.length - line.trimStart().length;
    if (CONTEXT_CLOSE_RE.test(line)) inContext = false;
    // Asked only where a path stands: of all these tests this one costs the most.
    let declared;
    const add = (kind, raw, at, listed = false) => {
      if ((declared ??= isDeclared(line))) return;
      // An example in inline code, on a line or under a heading that says it is one.
      if (line[at - 1] === '`' && (EXAMPLE_RE.test(line) || EXAMPLE_RE.test((headings ??= headingsAbove(text))[index]))) return;
      found.push({ line: index + 1, kind, raw, listed });
    };
    // Each pattern only where its mark stands: the check reads some 25,000 files.
    if (line.includes('@')) for (const p of pointersIn(line, listedAt)) add('ref', p.raw, p.at, p.listed);
    if (NAMED_MARK_RE.test(line)) for (const m of line.matchAll(NAMED_RE)) add('file', m[1], m.index);
    if (line.includes('template') || line.includes('-prompt.md')) for (const m of line.matchAll(BY_NAME_RE)) add('file', m[1], m.index);
    if (line.includes('gsd-tools.cjs')) {
      for (const m of line.matchAll(LAUNCHER_RE)) add('launcher', m[2], m.index + m[0].indexOf(m[2]));
    }
  });
  return found;
}

/**
 * What stands before the `>` that closes a tag: `<name`, with any `attribute="value"`. The `<` of a
 * heredoc (`<<EOF`) or of a file that is read (`<in.txt`) has another shape.
 */
const OPEN_TAG = '(?<!<)<\\/?[A-Za-z][A-Za-z0-9_-]*(?:\\s+[A-Za-z_:][\\w:.-]*=(?:"[^"<>\\n]*"|\'[^\'<>\\n]*\'|[^\\s"\'<>]+))*[ \\t]*\\/?';

/** Where a clause ends, after a word: the line, a punctuation mark, or the next verb. */
const CLAUSE_END = '`?(?=[ \\t\\r]*(?:$|[(|—–]|[.,;:!?)"\'*](?![\\w/])|(?:and|then)\\b))';

/**
 * Between a verb that writes and the name: what is written, in a few words of one line. "as" and
 * "in" also name a model ("as x.md shows"), so after them the name has to end its clause.
 */
const WRITTEN_OBJECT = '[ \\t]+(?:it|them|(?:the|this|that|a|an|each)(?:[ \\t]+[\\w-]+){1,2})[ \\t]+'
  + `(?:to|(?:as|in)(?=[ \\t]+\`?[^\\s\`]+?${CLAUSE_END}))[ \\t]+`;

/** Before a verb on its line: the text forbids the write. */
const FORBIDDEN = '(?<!\\b(?:[Nn][Ee][Vv][Ee][Rr](?:[ \\t*]+[Ee][Vv][Ee][Rr])?|[Nn][Oo][Tt]|[Dd][Oo][Nn][\'’][Tt]|[Cc][Aa][Nn][Nn][Oo][Tt])[ \\t*]+)';

/**
 * Whether the text writes `raw` itself: a verb that says so, or a redirect on the same line. A
 * redirect stands after a space or a digit and after something else on its line, which leaves out
 * a quote and an arrow, and it does not close a tag.
 */
const written = (text, raw) => {
  // A file named alone is also written by a redirect into a folder that the run builds.
  const folder = raw.includes('/') ? '' : '(?:[^\\s"\'`]*[{}$<>][^\\s"\'`]*\\/)?';
  return new RegExp(
    `(?<=\\S.*?[ \\t\\d])(?<!${OPEN_TAG})>>?[ \\t]*["']?${folder}${escapeRegex(raw)}`
    + `|\\b${FORBIDDEN}(?:[Ww]rite|[Cc]reate|[Ss]ave)s?(?:\\s+(?:to\\s+)?|${WRITTEN_OBJECT})\`?${folder}${escapeRegex(raw)}`, 'm').test(text);
};

/**
 * The absolute paths at which `named` of `text` may lie, or null when it is not judged.
 * `roots` is `{ base, home, project, configDir }`; `file` the installed file that names it.
 * A listed pointer has no place but one inside the install.
 */
function lookUp(named, text, file, roots) {
  if (!named.listed) return placesOf(named, text, file, roots);
  if (BUILT_RE.test(named.raw.replace(SKILL_DIR_RE, '').replace(HOME_RE, ''))) return [];
  return placesOf(named, text, file, roots).filter((place) => isContainedIn(path.resolve(place), roots.base));
}

function placesOf({ kind, raw, listed }, text, file, { base, real = base, home, project, configDir }) {
  const named = raw.startsWith(real + path.sep) ? base + raw.slice(real.length) : raw; // allow-handrolled-containment: names the file, not a safety decision
  const skill = SKILL_DIR_RE.exec(raw);
  const bare = raw.replace(SKILL_DIR_RE, '').replace(HOME_RE, '');
  if (!listed && (BUILT_RE.test(bare) || /(?:^|\/)\.planning\//.test(bare))) return null;
  if (skill) return [path.join(path.dirname(file), bare)];
  if (HOME_RE.test(raw)) return listed || OWN_RE.test(bare) ? [path.join(home, bare)] : null;
  if (path.isAbsolute(named)) {
    return listed || named.startsWith(base + path.sep) ? [named] : null; // allow-handrolled-containment: picks what is judged
  }
  const name = kind === 'file' && !bare.includes('/');
  if (!listed && !name && !OWN_RE.test(bare.replace(/^\.\//, ''))) return null;
  if (raw.startsWith('./')) return [path.join(project, raw)];
  // A project path beside its home form is the first of two places a text looks in.
  if (kind === 'file' && raw.startsWith('.') && (text.includes(`~/${raw}`) || text.includes(`$HOME/${raw}`))) return null;
  if (kind !== 'file' || raw.startsWith('.')) return [path.join(project, raw)];
  const payload = configDir && path.join(configDir, 'gsd-core');
  const roots = [payload, configDir, path.dirname(file), project].filter(Boolean);
  // A template's file name alone is also looked up in the template folder.
  if (name && payload) roots.push(path.join(payload, 'templates'));
  return roots.map((root) => path.join(root, raw));
}

const REASONS = { ref: 'dangling_ref', file: 'dangling_file', launcher: 'dangling_file' };

/**
 * The names of the installed texts among `files` and of the corpus files they send the reader to.
 * `dangling` holds `{ file, line, reason, raw }`; `resolved` holds `{ file, line, reason, raw,
 * target }`, for a reader of a leaner install. `isUnread` leaves a file out by its path.
 */
function judgeInstalled({ files, roots, isCorpus, isUnread }) {
  const dangling = [];
  const resolved = [];
  const queue = files.filter((file) => TEXT_FILE_RE.test(file) && !isCorpus(file) && !isUnread(file));
  const seen = new Set(queue);
  // A child's working directory is the real path of a linked temporary folder.
  const linked = { ...roots, real: fs.realpathSync(roots.base) };
  const known = new Map();
  // A folder is no file: the host inlines and reads files only.
  const isFile = (place) => {
    try {
      return fs.statSync(place).isFile();
    } catch {
      return false;
    }
  };
  const exists = (place) => known.get(place) ?? known.set(place, isFile(place)).get(place);
  for (let next = 0; next < queue.length; next += 1) {
    const file = queue[next];
    const text = fs.readFileSync(file, 'utf8');
    for (const named of namedIn(text)) {
      const places = lookUp(named, text, file, linked);
      if (!places) continue;
      const target = places.find(exists);
      const finding = { file, line: named.line, reason: REASONS[named.kind], raw: named.raw };
      if (target === undefined) {
        // The host inlines a listed pointer before any run could write its file.
        if (named.listed || !written(text, named.raw)) dangling.push(finding);
        continue;
      }
      resolved.push({ ...finding, target });
      // A text the reader is sent to is read, whatever folder it lies in.
      if (isCorpus(target) && TEXT_FILE_RE.test(target) && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return { dangling, resolved };
}

module.exports = { judgeInstalled, lookUp, namedIn };
