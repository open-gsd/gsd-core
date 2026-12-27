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
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { isDeclared } = require('./lib/shipped-command-scan.cjs');
const { fencedBlocks } = require('./lib/shipped-markdown.cjs');
const { escapeRegex } = require('../gsd-core/bin/lib/pattern.cjs');

const EXT = '(?:md|mdc|json|ya?ml|toml|txt)';
const SEG = '[A-Za-z0-9_.\\-{}$<>*]';
const ROOTED = '(?:~\\/|\\$HOME\\/|\\.\\/|\\/)';
const PREFIX = '(?:\\$\\{[A-Za-z0-9_]+(?::-[^}\\s]*)?\\}\\/)';
const REF_RE = new RegExp(`(?<![A-Za-z0-9_.\\/-])@(${PREFIX}?${ROOTED}?(?:${SEG}+\\/)+${SEG}+\\.${EXT})(?![A-Za-z0-9_])`, 'g');
const NAMED_RE = new RegExp(`(?<![A-Za-z0-9_@.~\\-/$}{>*])((?:${PREFIX}|${ROOTED})?(?:${SEG}+\\/)*?`
  + `(?:references|templates|workflows|contexts)\\/(?:${SEG}+\\/)*${SEG}+\\.${EXT})(?![A-Za-z0-9_])`, 'g');
const NAMED_MARK_RE = /(?:references|templates|workflows|contexts)\//;
/** A template named by its file name alone (#4783). */
const TEMPLATE_RE = /(?<![A-Za-z0-9_./-])([a-z0-9]+(?:-[a-z0-9]+)+\.md)(?=`?\s+template\b)/g;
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

/** `{ line, kind: 'ref'|'file'|'launcher', raw }` for every path `text` names. */
function namedIn(text) {
  const found = [];
  let headings;
  text.split(/\r\n?|\n/).forEach((line, index) => {
    // Asked only where a path stands: of all these tests this one costs the most.
    let declared;
    const add = (kind, raw, at) => {
      if ((declared ??= isDeclared(line))) return;
      // An example in inline code, on a line or under a heading that says it is one.
      if (line[at - 1] === '`' && (EXAMPLE_RE.test(line) || EXAMPLE_RE.test((headings ??= headingsAbove(text))[index]))) return;
      found.push({ line: index + 1, kind, raw });
    };
    // Each pattern only where its mark stands: the check reads some 25,000 files.
    if (line.includes('@')) for (const m of line.matchAll(REF_RE)) add('ref', m[1], m.index);
    if (NAMED_MARK_RE.test(line)) for (const m of line.matchAll(NAMED_RE)) add('file', m[1], m.index);
    if (line.includes('template')) for (const m of line.matchAll(TEMPLATE_RE)) add('file', m[1], m.index);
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

/**
 * Whether the text writes `raw` itself: a verb that says so, or a redirect on the same line. A
 * redirect stands after a space or a digit and after something else on its line, which leaves out
 * a quote and an arrow, and it does not close a tag.
 */
const written = (text, raw) => new RegExp(
  `(?<=\\S.*?[ \\t\\d])(?<!${OPEN_TAG})>>?[ \\t]*["']?${escapeRegex(raw)}`
  + `|\\b(?:[Ww]rite|[Cc]reate|[Ss]ave)s?\\s+(?:to\\s+)?\`?${escapeRegex(raw)}`, 'm').test(text);

/**
 * The absolute paths at which `named` of `text` may lie, or null when it is not judged.
 * `roots` is `{ base, home, project, configDir }`; `file` the installed file that names it.
 */
function lookUp({ kind, raw }, text, file, { base, real = base, home, project, configDir }) {
  const named = raw.startsWith(real + path.sep) ? base + raw.slice(real.length) : raw; // allow-handrolled-containment: names the file, not a safety decision
  const skill = SKILL_DIR_RE.exec(raw);
  const bare = raw.replace(SKILL_DIR_RE, '').replace(HOME_RE, '');
  if (/[{}<>*$]/.test(bare) || /(?:^|\/)\.planning\//.test(bare)) return null;
  if (skill) return [path.join(path.dirname(file), bare)];
  if (HOME_RE.test(raw)) return OWN_RE.test(bare) ? [path.join(home, bare)] : null;
  if (path.isAbsolute(named)) {
    return named.startsWith(base + path.sep) ? [named] : null; // allow-handrolled-containment: picks what is judged
  }
  const name = kind === 'file' && !bare.includes('/');
  if (!name && !OWN_RE.test(bare.replace(/^\.\//, ''))) return null;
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
  const exists = (place) => known.get(place) ?? known.set(place, fs.existsSync(place)).get(place);
  for (let next = 0; next < queue.length; next += 1) {
    const file = queue[next];
    const text = fs.readFileSync(file, 'utf8');
    for (const named of namedIn(text)) {
      const places = lookUp(named, text, file, linked);
      if (!places) continue;
      const target = places.find(exists);
      const finding = { file, line: named.line, reason: REASONS[named.kind], raw: named.raw };
      if (target === undefined) {
        if (!written(text, named.raw)) dangling.push(finding);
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
