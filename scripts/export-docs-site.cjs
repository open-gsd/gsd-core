#!/usr/bin/env node
'use strict';

/**
 * export-docs-site.cjs — write the user-facing docs/ pages as Mintlify pages
 * for docs.opengsd.net (#7449).
 *
 *   node scripts/export-docs-site.cjs --docs <dir> --out <site> [--ref main] [--allow-broken-links]
 *   node scripts/export-docs-site.cjs --check [--json] [--docs <dir>]
 *
 * It never writes to docs/. In a site checkout it owns `core/navigation.json`,
 * `core/redirects.json` and the `.mdx` files under `core/` that carry the
 * generated marker. No dependency and no build step. The site pages are MDX,
 * so each rule below says what MDX would do without it.
 *
 * Exit: 0 done, 1 violations (nothing written), 64 usage (ADR-3889).
 */

const fs = require('node:fs');
const path = require('node:path');

const { runMain, ExitError } = require('./lib/cli-exit.cjs');

const REASON = Object.freeze({
  LINK_TARGET_MISSING: 'link_target_missing',
  LINK_ANCHOR_MISSING: 'link_anchor_missing',
  FENCE_UNCLOSED: 'fence_unclosed',
  TITLE_MISSING: 'title_missing',
  TITLE_DUPLICATE: 'title_duplicate',
  INDENTED_CODE: 'indented_code',
  CONFIG_ENTRY_STALE: 'config_entry_stale',
  NOT_REGULAR_FILE: 'not_regular_file',
  ROUTE_COLLISION: 'route_collision',
  TARGET_NOT_GENERATED: 'target_not_generated',
  LINE_SEPARATOR: 'line_separator',
  TEXT_TOO_LONG: 'text_too_long',
  UNSAFE_PATH: 'unsafe_path',
  UNSAFE_URL: 'unsafe_url',
  UNSAFE_ATTRIBUTE: 'unsafe_attribute',
});

/** `--allow-broken-links` tolerates these: docs released before this check carry some. */
const LINK_REASONS = Object.freeze([REASON.LINK_TARGET_MISSING, REASON.LINK_ANCHOR_MISSING]);

const ROOT = path.join(__dirname, '..');
const CONFIG_PATH = path.join(__dirname, 'export-docs-site.config.json');
const REPO_URL = 'https://github.com/open-gsd/gsd-core';

/** Pages outside the quadrant folders, and the site route of each. */
const TOP_LEVEL_ROUTES = Object.freeze({
  'COMMANDS.md': 'core/reference/commands',
  'CONFIGURATION.md': 'core/reference/configuration',
  'USER-GUIDE.md': 'core/user-guide',
});

const GROUPS = Object.freeze([
  { group: 'Tutorials', prefix: 'core/tutorials/' },
  { group: 'How-to guides', prefix: 'core/how-to/' },
  { group: 'Reference', prefix: 'core/reference/' },
  { group: 'Explanation', prefix: 'core/explanation/' },
]);
const QUADRANTS = Object.freeze(['tutorials', 'how-to', 'reference', 'explanation']);

const CALLOUTS = Object.freeze({ NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Info', WARNING: 'Warning', CAUTION: 'Danger' });

/** HTML that may stay HTML. MDX reads any other `<word>` as a component and fails on it. */
const HTML_TAGS = 'a|b|br|code|details|div|em|hr|i|img|input|kbd|li|ol|p|picture|source|span|strong|sub|summary|sup|table|tbody|td|th|thead|tr|ul|wbr';
const HTML_TAG_SET = new Set(HTML_TAGS.split('|'));
/** Tags that may hold several blocks when they stand alone on their line. */
const BLOCK_TAGS = new Set('details|div|li|ol|p|picture|summary|table|tbody|td|th|thead|tr|ul'.split('|'));
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'source', 'wbr']);
/** Attributes that cannot run script or cover the page. Any other one is a violation. */
const SAFE_ATTRIBUTES = new Set('id|name|href|src|alt|title|width|height|align|colspan|rowspan|open|type|checked|disabled'.split('|'));
const URL_ATTRIBUTES = new Set(['href', 'src']);
const SAFE_SCHEMES = new Set(['http', 'https', 'mailto']);

/** The longest line, paragraph or heading read. The longest line of the docs is below 15,000. */
const MAX_TEXT = 20000;
/** Deeper quote and list markers are read as text. */
const MAX_DEPTH = 50;

const TAG_NAME_RE = new RegExp(`<(/?)(${HTML_TAGS})(?![\\w-])`, 'y');
const ATTRIBUTE_RE = /\s+([A-Za-z_][\w:.-]*)(?:\s*=\s*(?:"([^"<>{}]*)"|'([^'<>{}]*)'|([^\s"'=<>`{}]+)))?/y;
const TAG_END_RE = /\s*(\/?)>/y;
const AUTOLINK_RE = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^<>\s]*)>/y;
const EMAIL_RE = /<([\w.+-]+@[\w-]+(?:\.[\w-]+)+)>/y;
const BARE_URL_RE = /(?:https?:\/\/|www\.)[^\s<`[\]\\]*/iy;
const LABEL_RE = /\[((?:\\.|[^\\[\]])*)\]/y;
const PLAIN_RE = /[^\\`<{}[\]!hHwW\n]+/y;
const PUNCT_RE = /^[!-/:-@[-`{-~]/;

const ATX_RE = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const THEMATIC_RE = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FOOTNOTE_RE = /^ {0,3}\[\^[^\][\s]+\]:[ \t]*/;
const ALERT_RE =/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;
/** What would open a block at the start of a paragraph line. */
const BLOCK_START_RE = /^(?:#{1,6}(?:[ \t]|$)|>|\[\^[^\][\s]+\]:|[-*+](?:[ \t]|$)|1[.)](?:[ \t]|$)|~~~|([-*_])[ \t]*(?:\1[ \t]*){2,}$)/;
/** A line that holds nothing but tags: MDX would read it as a block of its own. */
const TAGS_ONLY_RE = /^\s*(?:<\/?[a-z]+(?:\s[^<>]*)?>\s*)+$/;

/** `re` (sticky) matched at `text[i]`. */
function at(re, text, i) {
  re.lastIndex = i;
  return re.exec(text);
}

/* ------------------------------------------------------------------ */
/* Tags and addresses                                                  */
/* ------------------------------------------------------------------ */

/** The allowlisted tag starting at `text[i]`, or null. */
function readTag(text, i) {
  const open = at(TAG_NAME_RE, text, i);
  if (!open) return null;
  let end = i + open[0].length;
  const attributes = [];
  for (let found = at(ATTRIBUTE_RE, text, end); found; found = at(ATTRIBUTE_RE, text, end)) {
    end = ATTRIBUTE_RE.lastIndex;
    attributes.push({ name: found[1], value: found[2] ?? found[3] ?? found[4] ?? null, quote: found[3] === undefined ? '"' : "'" });
  }
  const close = at(TAG_END_RE, text, end);
  const closing = open[1] === '/';
  if (!close || (closing && (attributes.length || close[1]))) return null;
  end = TAG_END_RE.lastIndex;
  const name = open[2];
  const alone = !closing && (VOID_TAGS.has(name) || close[1] === '/');
  return { name, closing, attributes, alone, raw: text.slice(i, end), end };
}

/** A tag shown as text: nothing in it may act as Markdown or MDX. */
const tagAsText = (tag) =>
  `&lt;${tag.raw.slice(1).replace(/[\\`*_[\]{}]/g, (c) => (c === '`' ? '&#96;' : `\\${c}`))}`;

const NAMED_REFERENCES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', colon: ':' });

const decodeReferences = (text) => text.replace(/&(#[xX][0-9A-Fa-f]{1,6}|#\d{1,7}|amp|lt|gt|quot|colon);/g, (match, ref) => {
  if (ref[0] !== '#') return NAMED_REFERENCES[ref];
  const code = /^#[xX]/.test(ref) ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD';
});

const unescapePunct = (text) => text.replace(/\\([!-/:-@[-`{-~])/g, '$1');

function unsafeScheme(url) {
  // A browser ignores tabs and line ends inside a scheme, and leading control characters.
  // eslint-disable-next-line no-control-regex -- #7449: matches them on purpose; goes with this check.
  const scheme =/^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+/, ''));
  return Boolean(scheme) && !SAFE_SCHEMES.has(scheme[1].toLowerCase());
}

/** The one encoder for every written address. `%XX` that is already there stays. */
const encodeAddress = (url) => url
  // eslint-disable-next-line no-control-regex -- #7449: encodes them on purpose; goes with this encoder.
  .replace(/[\u0000-\u0020\u007f<>{}()`"\\|]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
  .replace(/&(?=#?\w+;)/g, '&amp;');

/** The address to write for `raw`, or null to keep only the text. */
function address(ctx, raw, line, image) {
  const target = decodeReferences(unescapePunct(raw));
  if (unsafeScheme(target)) {
    ctx.violations.push({ reason: REASON.UNSAFE_URL, line, target });
    return null;
  }
  const url = ctx.resolveLink({ target, line, image, anchors: ctx.anchors, titleId: ctx.titleId });
  return url === null ? null : encodeAddress(url);
}

/** A kept tag, rebuilt on one line from its safe attributes. */
function renderTag(tag, line, ctx) {
  if (tag.closing) return `</${tag.name}>`;
  let out = `<${tag.name}`;
  for (const { name, value, quote } of tag.attributes) {
    if (!SAFE_ATTRIBUTES.has(name)) {
      ctx.violations.push({ reason: REASON.UNSAFE_ATTRIBUTE, line, target: name });
      continue;
    }
    if (value === null) {
      out += ` ${name}`;
      continue;
    }
    if (tag.name === 'a' && (name === 'id' || name === 'name')) ctx.anchors.add(value);
    if (URL_ATTRIBUTES.has(name)) {
      const url = address(ctx, value, line, name === 'src');
      if (url !== null) out += ` ${name}="${url}"`;
      continue;
    }
    out += ` ${name}=${quote}${value.replace(/`/g, '&#96;').replace(/[ \t]*\n[ \t]*/g, ' ')}${quote}`;
  }
  return `${out}${tag.alone ? ' /' : ''}>`;
}

/**
 * Opening and closing tags that match by name, in order. MDX fails on any other
 * one, so the rest are shown as text.
 */
function tagPairs(items) {
  const open = [];
  const pairs = [];
  for (const item of items) {
    if (item.tag.alone) continue;
    if (!item.tag.closing) {
      open.push(item);
      continue;
    }
    let k = open.length - 1;
    while (k >= 0 && open[k].tag.name !== item.tag.name) k--;
    if (k < 0) continue;
    pairs.push([open[k], item]);
    open.length = k;
  }
  return pairs;
}

/* ------------------------------------------------------------------ */
/* Inline syntax                                                       */
/* ------------------------------------------------------------------ */

/** The backtick runs of `text` by length, so that looking for a closer stays linear. */
function backtickRuns(text) {
  const runs = new Map();
  for (const match of text.matchAll(/`+/g)) {
    if (!runs.has(match[0].length)) runs.set(match[0].length, { starts: [], next: 0 });
    runs.get(match[0].length).starts.push(match.index);
  }
  return runs;
}

/** The code span that opens at `text[i]`: its run length, and where its closer starts (-1: none). */
function codeSpan(text, i, runs) {
  let size = 1;
  while (text[i + size] === '`') size++;
  const queue = runs.get(size);
  if (!queue) return { size, end: -1 };
  while (queue.next < queue.starts.length && queue.starts[queue.next] <= i) queue.next++;
  return { size, end: queue.starts[queue.next] ?? -1 };
}

const TITLE_QUOTES = Object.freeze({ '"': '"', "'": "'", '(': ')' });

/** Index of the unescaped `close` from `from`, or -1. */
function findClose(text, from, close) {
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === close) return i;
    else if (close === ')' && text[i] === '(') return -1;
  }
  return -1;
}

/** `(destination "title")` with `text[from]` the parenthesis, or null when it is not one. */
function parseResource(text, from) {
  let i = from + 1;
  const skipSpace = () => {
    while (text[i] === ' ' || text[i] === '\t' || text[i] === '\n') i++;
  };
  skipSpace();
  let target;
  if (text[i] === '<') {
    const angle = at(/<((?:\\.|[^\\<>\n])*)>/y, text, i);
    if (!angle) return null;
    target = angle[1];
    i += angle[0].length;
  } else {
    const start = i;
    let depth = 0;
    for (; i < text.length && text[i] > ' '; i++) {
      if (text[i] === '\\' && PUNCT_RE.test(text[i + 1] ?? '')) i++;
      else if (text[i] === '(') {
        if (++depth > 32) return null;
      } else if (text[i] === ')' && depth-- === 0) break;
    }
    if (depth > 0) return null;
    target = text.slice(start, i);
  }
  const afterTarget = i;
  skipSpace();
  let title = null;
  const close = TITLE_QUOTES[text[i]];
  if (close) {
    const end = i === afterTarget ? -1 : findClose(text, i + 1, close);
    if (end < 0) return null;
    title = text.slice(i + 1, end);
    i = end + 1;
    skipSpace();
  }
  return text[i] === ')' ? { target, title, end: i + 1 } : null;
}

/** A one-line link reference definition, or null: a tail that is no title makes it prose. */
function parseDefinition(line) {
  const head = /^ {0,3}\[((?:\\.|[^\\[\]])+)\]:[ \t]*/.exec(line);
  if (!head || !head[1].trim() || head[1].startsWith('^')) return null;
  const target = at(/<((?:\\.|[^\\<>])*)>|[^\s<]\S*/y, line, head[0].length);
  if (!target) return null;
  const tail = line.slice(head[0].length + target[0].length);
  const rest = tail.trim();
  let title = null;
  if (rest) {
    const close = TITLE_QUOTES[rest[0]];
    if (!/^[ \t]/.test(tail) || !close || findClose(rest, 1, close) !== rest.length - 1) return null;
    title = rest.slice(1, -1);
  }
  return { label: head[1], target: target[1] ?? target[0], title };
}

const labelKey = (label) => label.trim().replace(/[ \t\n]+/g, ' ').toLowerCase().toUpperCase();

const escapeTitle = (title) => title.replace(/\\[^]|[{}<`"]|\n[ \t]*/g, (token) => {
  if (token[0] === '\n' || token === '\\\n') return ' ';
  if (token === '`' || token === '\\`') return '&#96;';
  if (token[0] === '\\') return token;
  return token === '<' ? '&lt;' : `\\${token}`;
});

/**
 * Matched `*`, `_` and `~` runs by CommonMark's delimiter rules, as the
 * positions of the characters used. A tag pair that crosses one fails in MDX.
 */
function emphasisPairs(text, asSite = false, delimiters = /\*+|_+|~+/g) {
  const space = (c) => /\s/u.test(c);
  const punct = (c) => /[\p{P}\p{S}]/u.test(c);
  const pairs = [];
  const openers = [];
  const bottoms = new Map();
  for (const match of text.matchAll(delimiters)) {
    const char = match[0][0];
    const size = match[0].length;
    if (char === '~' && size > 2) continue;
    const before = text[match.index - 1] ?? ' ';
    const after = text[match.index + size] ?? ' ';
    // The site's parser also lets a `~` next to `*` or `_` open or close.
    const beside = (c) => asSite && char !== '~' && c === '~';
    const left = beside(after) || (!space(after) && (!punct(after) || space(before) || punct(before)));
    const right = beside(before) || (!space(before) && (!punct(before) || space(after) || punct(after)));
    const run = {
      char,
      size,
      left: size,
      start: match.index,
      opens: char === '_' ? left && (!right || punct(before)) : left,
      closes: char === '_' ? right && (!left || punct(after)) : right,
    };
    if (run.closes) {
      const key = `${char}${run.opens}${size % 3}`;
      for (let k = openers.length - 1; run.left && k >= (asSite ? 0 : bottoms.get(key) ?? 0); k--) {
        const opener = openers[k];
        // CommonMark's "multiple of 3" rule counts whole runs; the site's parser counts what is left of them.
        const [a, b] = asSite ? [opener.left, run.left] : [opener.size, size];
        const thirds = (opener.closes || run.opens) && (a + b) % 3 === 0 && !(asSite ? b % 3 === 0 : a % 3 === 0 && b % 3 === 0);
        if (opener.char !== char || (char === '~' ? opener.left !== run.left : thirds)) continue;
        let use = opener.left >= 2 && run.left >= 2 ? 2 : 1;
        if (char === '~') use = run.left;
        pairs.push({ open: opener.start + opener.left - use, close: run.start + size - run.left, size: use });
        opener.left -= use;
        run.left -= use;
        openers.length = opener.left ? k + 1 : k;
        for (const [name, bottom] of bottoms) bottoms.set(name, Math.min(bottom, openers.length));
        k = openers.length;
      }
      if (run.left) bottoms.set(key, openers.length);
    }
    if (run.opens && run.left) openers.push(run);
  }
  return pairs;
}

/* ------------------------------------------------------------------ */
/* Plain text and anchors                                              */
/* ------------------------------------------------------------------ */

/**
 * Markdown as the text a reader sees. Code spans are literal. `markup` says
 * which tag names outside code are markup rather than text.
 */
function plainText(markdown, markup) {
  const runs = backtickRuns(markdown);
  const open = [];
  const dropped = new Set();
  let out = '';
  // As long as `out`, with everything that cannot be a delimiter masked.
  let skeleton = '';
  const add = (text, masked = '"'.repeat(text.length)) => {
    out += text;
    skeleton += masked;
  };
  for (let i = 0; i < markdown.length;) {
    const c = markdown[i];
    let match;
    if (c === '\\' && PUNCT_RE.test(markdown[i + 1] ?? '')) {
      add(markdown[i + 1]);
      i += 2;
    } else if (c === '`') {
      const { size, end } = codeSpan(markdown, i, runs);
      if (end < 0) {
        add(markdown.slice(i, i + size));
        i += size;
      } else {
        const content = markdown.slice(i + size, end);
        add(content.startsWith(' ') && content.endsWith(' ') && content.trim() ? content.slice(1, -1) : content);
        i = end + size;
      }
    } else if (markdown.startsWith('<!--', i) && markdown.indexOf('-->', i + 2) >= 0) {
      i = markdown.indexOf('-->', i + 2) + 3;
    } else if ((match = at(/<\/?([A-Za-z][\w-]*)[^<>]*>/y, markdown, i)) && markup(match[1])) {
      i += match[0].length;
    } else if ((match = at(/&(lt|gt|quot|amp);/y, markdown, i))) {
      add(NAMED_REFERENCES[match[1]]);
      i += match[0].length;
    } else if (c === '[') {
      open.push({ at: out.length, image: markdown[i - 1] === '!' && out.endsWith('!') });
      add(c, c);
      i++;
    } else if (c === ']') {
      const bracket = open.pop();
      const resource = bracket && markdown[i + 1] === '(' ? parseResource(markdown, i + 1) : null;
      const label = bracket && !resource ? at(LABEL_RE, markdown, i + 1) : null;
      if (!resource && !label) {
        add(c, c);
        i++;
        continue;
      }
      if (bracket.image) {
        out = out.slice(0, bracket.at - 1);
        skeleton = skeleton.slice(0, bracket.at - 1);
      } else dropped.add(bracket.at);
      i = resource ? resource.end : i + 1 + label[0].length;
    } else {
      add(c, c);
      i++;
    }
  }
  for (const { open: from, close, size } of emphasisPairs(skeleton)) {
    for (let k = 0; k < size; k++) dropped.add(from + k).add(close + k);
  }
  let text = '';
  for (let i = 0; i < out.length; i++) if (!dropped.has(i)) text += out[i];
  return text.trim();
}

/**
 * GitHub's anchor for a heading. The site builds its own differently, so each
 * exported heading carries this one as an explicit id. `seen` numbers repeats.
 */
function headingSlug(text, seen = new Map()) {
  const base = plainText(text, () => true)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
  let id = base;
  while (seen.has(id)) {
    seen.set(base, seen.get(base) + 1);
    id = `${base}-${seen.get(base)}`;
  }
  seen.set(id, 0);
  return id;
}

/* ------------------------------------------------------------------ */
/* Inline conversion                                                   */
/* ------------------------------------------------------------------ */

/**
 * One run of prose (a paragraph, a heading's text, a table cell) in a form that
 * GitHub and MDX read the same way. Outside a code span nothing written can open
 * a JavaScript expression, a tag that is not paired, or a code span.
 */
function renderInline(text, firstLine, ctx) {
  const pieces = [];
  const tags = [];
  const spans = [];
  const openers = [];
  /** Pieces that are a `]` with no link behind it. */
  const bare = new Set();
  const runs = backtickRuns(text);
  // Positions line up with what MDX reads: code, tags and escapes are masked.
  let skeleton = '';
  // A bare address may or may not be linked by the site: its delimiters count both ways.
  const addresses = [];
  let lastLink = -1;
  let line = firstLine;
  let counted = 0;
  const lineAt = (position) => {
    for (; counted < position; counted++) if (text[counted] === '\n') line++;
    return line;
  };
  const put = (out, masked = '"') => {
    pieces.push(out);
    skeleton += masked;
  };
  let commentsClose = true;

  for (let i = 0; i < text.length;) {
    const c = text[i];
    let match;
    let tag;
    if (c === '\\' && PUNCT_RE.test(text[i + 1] ?? '')) {
      // `\<` leaves a live `<` when a bare address before it takes the backslash.
      const escaped = { '`': '&#96;', '<': '&lt;' }[text[i + 1]];
      put(escaped ?? text.slice(i, i + 2));
      i += 2;
    } else if (c === '`') {
      const { size, end } = codeSpan(text, i, runs);
      if (end < 0) {
        put('&#96;'.repeat(size));
        i += size;
      } else {
        // One line: a line end inside a span is a space, and no block can then split it.
        const ticks = '`'.repeat(size);
        put(`${ticks}${text.slice(i + size, end).replace(/\n[ \t]*/g, ' ')}${ticks}`);
        i = end + size;
      }
    } else if (commentsClose && text.startsWith('<!--', i)) {
      // MDX has no HTML comments.
      const end = text.indexOf('-->', i + 2);
      if (end < 0) commentsClose = false;
      else i = end + 3;
    } else if (c === '<' && (match = at(AUTOLINK_RE, text, i))) {
      // MDX reads `<https://…>` as a tag.
      const label = match[1].replace(/[\\`[\]{}]/g, (x) => (x === '`' ? '&#96;' : `\\${x}`));
      const url = address(ctx, match[1], lineAt(i), false);
      put(url === null ? label : `[${label}](${url})`);
      i += match[0].length;
    } else if (c === '<' && (match = at(EMAIL_RE, text, i))) {
      put(`[${match[1]}](mailto:${match[1]})`);
      i += match[0].length;
    } else if (c === '<' && (tag = readTag(text, i))) {
      tags.push({ tag, piece: pieces.length, at: skeleton.length, line: lineAt(i) });
      put('');
      i = tag.end;
    } else if (c === '<') {
      // Any other `<` would open a JSX tag.
      put('&lt;');
      i++;
    } else if (c === '{' || c === '}') {
      // Braces open a JavaScript expression.
      put(`\\${c}`);
      i++;
    } else if ('hHwW'.includes(c) && !/[A-Za-z0-9]/.test(text[i - 1] ?? '') && (match = at(BARE_URL_RE, text, i))) {
      let end = match[0].length;
      while ('?!.,:*_~\'";)'.includes(match[0][end - 1])) end--;
      const url = match[0].slice(0, end);
      // GitHub links a bare address: a backslash would become part of it.
      const written = url.replace(/\{/g, '%7B').replace(/\}/g, '%7D');
      addresses.push([skeleton.length, written]);
      put(written, '"'.repeat(written.length));
      i += url.length;
    } else if (c === '[') {
      const image = text[i - 1] === '!' && pieces[pieces.length - 1] === '!';
      if (image) pieces[pieces.length - 1] = '';
      openers.push({ piece: pieces.length, at: skeleton.length, from: i + 1, image });
      put(image ? '![' : '[', c);
      i++;
    } else if (c === ']') {
      const opener = openers.pop();
      if (opener) spans.push([opener.at, skeleton.length]);
      // A link holds no link: an opener before an inner link is only text.
      const active = opener && (opener.image || opener.piece > lastLink);
      const resource = active && text[i + 1] === '(' ? parseResource(text, i + 1) : null;
      let reference = null;
      let label = null;
      if (active && !resource) {
        label = at(LABEL_RE, text, i + 1);
        const name = label?.[1] || (i - opener.from < 1000 ? text.slice(opener.from, i) : '');
        reference = ctx.definitions.get(labelKey(name)) ?? null;
      }
      if (!resource && !reference) {
        bare.add(pieces.length);
        put(c, c);
        i++;
        continue;
      }
      if (!opener.image) lastLink = opener.piece;
      const url = resource ? address(ctx, resource.target, lineAt(i), opener.image) : reference.url;
      if (url === null) {
        pieces[opener.piece] = '';
        put('');
      } else if (resource) {
        const title = resource.title === null ? '' : ` "${escapeTitle(resource.title)}"`;
        put(`](${url}${title})`, '""');
      } else if (label?.[1]) {
        put(`][${renderInline(label[1], lineAt(i), ctx)}]`, '""');
      } else {
        if (!label) bare.add(pieces.length);
        put(label ? '][]' : ']', label ? '""' : c);
      }
      if (resource) i = resource.end;
      else i += 1 + (label ? label[0].length : 0);
    } else if (c === '\n') {
      put(c, c);
      i++;
    } else {
      const plain = at(PLAIN_RE, text, i)?.[0] ?? c;
      put(plain, plain);
      i += plain.length;
    }
  }

  for (const reading of readingsOf(skeleton, addresses, tags)) {
    // The site's parser matches `~` apart from `*` and `_`.
    const pairs = [...emphasisPairs(reading), ...emphasisPairs(reading, true, /\*+|_+/g), ...emphasisPairs(reading, true, /~+/g)];
    for (const { open, close } of pairs) spans.push([open, close]);
  }
  const kept = new Set(tags.filter((t) => t.tag.alone));
  for (const [open, close] of tagPairs(tags)) {
    const crosses = ([a, b]) => (a < open.at && b > open.at && b < close.at) || (a > open.at && a < close.at && b > close.at);
    if (!spans.some(crosses)) kept.add(open).add(close);
  }
  for (const t of tags) pieces[t.piece] = kept.has(t) ? renderTag(t.tag, t.line, ctx) : tagAsText(t.tag);
  return joinPieces(pieces, bare);
}

/**
 * The text as the site's parser may see its delimiters: a bare address may be
 * linked or not, may run on over what follows it, and an e-mail address takes
 * its `_` with it.
 */
function readingsOf(skeleton, addresses, tags) {
  const readings = new Set([skeleton]);
  const tagged = new Set(tags.map((t) => t.at));
  const linked = [];
  const swallowed = [];
  let copied = 0;
  let masked = 0;
  for (const [from, url] of addresses) {
    linked.push(skeleton.slice(copied, from), url);
    copied = from + url.length;
    if (from < masked) continue;
    let to = from;
    while (to < skeleton.length && !' \n\t'.includes(skeleton[to]) && !tagged.has(to)) to++;
    swallowed.push(skeleton.slice(masked, from), '"'.repeat(to - from));
    masked = to;
  }
  const full = linked.join('') + skeleton.slice(copied);
  readings.add(full);
  readings.add(swallowed.join('') + skeleton.slice(masked));
  if (skeleton.includes('@')) readings.add(full.replace(/[\w.+-]+(?:@[\w.-]+)?/g, (run) => (run.includes('@') ? '"'.repeat(run.length) : run)));
  return readings;
}

/** The written pieces as one string. Dropped comments and links must not join what surrounds them into new syntax. */
function joinPieces(pieces, bare) {
  let out = '';
  let first = '';
  let last = '';
  let afterBare = false;
  // The site's parser lets a bare address run on over a backtick, up to a space or `<`.
  let inAddress = false;
  let tail = '';
  pieces.forEach((piece, index) => {
    if (!piece) return;
    if (afterBare && (piece[0] === '(' || (piece[0] === ':' && first === '['))) out += '\\';
    else if (piece[0] === '`' && (inAddress || last === '`')) {
      out += ' ';
      inAddress = false;
    }
    out += piece;
    first ||= piece.trimStart()[0] ?? '';
    last = piece[piece.length - 1];
    afterBare = bare.has(index);
    const seen = tail + piece;
    const from = Math.max(seen.lastIndexOf(' '), seen.lastIndexOf('\n'), seen.lastIndexOf('\t'), seen.lastIndexOf('<')) + 1;
    inAddress = (inAddress && from === 0) || /(?:https?:\/\/|www\.)/i.test(seen.slice(from));
    tail = seen.slice(from).slice(-10);
  });
  return out;
}

/* ------------------------------------------------------------------ */
/* Block conversion                                                    */
/* ------------------------------------------------------------------ */

const isBlank = (text) => text.trim() === '';

/** `text` with its first `columns` columns of white space removed; tab stops are four wide. */
function stripColumns(text, columns) {
  let column = 0;
  let i = 0;
  while (column < columns && (text[i] === ' ' || text[i] === '\t')) column += text[i++] === '\t' ? 4 - (column % 4) : 1;
  return ' '.repeat(Math.max(0, column - columns)) + text.slice(i);
}

function indentOf(text) {
  let column = 0;
  for (let i = 0; text[i] === ' ' || text[i] === '\t'; i++) column += text[i] === '\t' ? 4 - (column % 4) : 1;
  return column;
}

/** A list item's marker, the column its content starts at, and the text on its first line. */
function readMarker(text) {
  const line = stripColumns(text, 0);
  const found = /^ {0,3}([-*+]|\d{1,9}[.)])(?=[ \t]|$)/.exec(line);
  if (!found) return null;
  const after = line.slice(found[0].length);
  const gap = indentOf(after);
  let content = after.trimStart();
  const spaced = content !== '' && gap <= 4;
  const marker = found[0] + ' '.repeat(spaced ? gap : 1);
  // Five spaces or more: the item starts with an indented block.
  if (content !== '' && gap > 4) content = ' '.repeat(gap - 1) + content;
  return { marker, width: marker.length, content, interrupts: content !== '' && /^(?:[-*+]|1[.)])$/.test(found[1]) };
}

/** How many of the open containers `line` continues, and what is left of it. */
function matchContainers(stack, line) {
  let rest = line;
  let matched = 1;
  for (; matched < stack.length; matched++) {
    const container = stack[matched];
    if (container.type === 'quote') {
      const quote = /^ {0,3}>[ \t]?/.exec(rest);
      if (!quote) break;
      rest = rest.slice(quote[0].length);
    } else if (isBlank(rest)) {
      // An item that starts with two blank lines is over.
      if (!container.children.length) break;
      rest = stripColumns(rest, container.width);
    } else if (indentOf(rest) >= container.width) {
      rest = stripColumns(rest, container.width);
    } else break;
  }
  return { rest, matched };
}

function readFence(text) {
  const found = FENCE_RE.exec(text);
  if (!found || (found[2][0] === '`' && found[3].includes('`'))) return null;
  return { indent: found[1], marker: found[2], info: found[3] };
}

function closesFence(text, fence) {
  const found = /^ {0,3}(`+|~+)[ \t]*$/.exec(text);
  return Boolean(found) && found[1][0] === fence.marker[0] && found[1].length >= fence.marker.length;
}

/** A block tag that stands alone: one that is not closed on the same line. */
function blockTag(text) {
  const line = text.trimStart();
  const tag = line[0] === '<' ? readTag(line, 0) : null;
  if (!tag || !BLOCK_TAGS.has(tag.name)) return null;
  if (!tag.closing && (tag.alone || line.includes(`</${tag.name}`, tag.end))) return null;
  return { tag, after: line.slice(tag.end).trim() };
}

/** Where the HTML comment that starts `text` ends inside its container, or null. */
function commentEnd(state, i, text) {
  const line = text.trimStart();
  if (!line.startsWith('<!--')) return null;
  const here = line.indexOf('-->', 2);
  if (here >= 0) return { line: i, after: line.slice(here + 3) };
  if (i >= state.lastClose) return null;
  for (let k = i + 1; k < state.lines.length; k++) {
    const { rest, matched } = matchContainers(state.stack, state.lines[k]);
    if (matched < state.stack.length) return null;
    const end = rest.indexOf('-->');
    if (end >= 0) return { line: k, after: rest.slice(end + 3) };
  }
  return null;
}

/** Whether `text` ends a paragraph without opening a list or a quote. */
const startsBlock = (state, i, text) => indentOf(text) <= 3 && Boolean(
  ATX_RE.test(text) || THEMATIC_RE.test(text) || FOOTNOTE_RE.test(text) || readFence(text) || blockTag(text) || commentEnd(state, i, text),
);

/** The cells of a table row, split at unescaped pipes. */
function splitCells(row) {
  const cells = [];
  let from = 0;
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '\\') i++;
    else if (row[i] === '|') {
      cells.push(row.slice(from, i));
      from = i + 1;
    }
  }
  cells.push(row.slice(from));
  if (cells.length > 1 && isBlank(cells[0])) cells.shift();
  if (cells.length > 1 && isBlank(cells[cells.length - 1])) cells.pop();
  return cells;
}

const isDelimiterRow = (text) =>
  /[|:]/.test(text) && splitCells(text.trim()).every((cell) => /^[ \t]*:?-+:?[ \t]*$/.test(cell));

/** Read the block that `text` starts in the innermost container. */
function addLeaf(state, i, text) {
  const n = i + 1;
  const { stack } = state;
  const add = (node) => stack[stack.length - 1].children.push(node);
  if (indentOf(text) >= 4) {
    // Four spaces make code on GitHub and plain prose in MDX. Refuse rather than guess.
    if (!state.indented) state.violations.push({ reason: REASON.INDENTED_CODE, line: n });
    state.indented = true;
    add({ type: 'code', text });
    return i;
  }
  state.indented = false;
  let line = i;
  let rest = text;
  for (;;) {
    const fence = readFence(rest);
    const heading = ATX_RE.exec(rest);
    const comment = commentEnd(state, line, rest);
    const tag = blockTag(rest);
    const definition = parseDefinition(rest);
    if (fence) {
      state.leaf = { type: 'fence', ...fence, content: [], close: null, n };
      add(state.leaf);
    } else if (heading) {
      let title = rest.slice(heading[0].length).trimEnd();
      let end = title.length;
      while (title[end - 1] === '#') end--;
      if (end === 0 || title[end - 1] === ' ' || title[end - 1] === '\t') title = title.slice(0, end).trimEnd();
      add({ type: 'heading', level: heading[1].length, text: title, n });
    } else if (THEMATIC_RE.test(rest)) {
      add({ type: 'thematic', text: rest.trim() });
    } else if (comment) {
      add({ type: 'gap' });
      line = comment.line;
      rest = comment.after.trimStart();
      if (rest) continue;
    } else if (tag) {
      add({ type: 'tag', tag: tag.tag, n: line + 1 });
      rest = tag.after;
      if (rest) continue;
    } else if (definition) {
      state.leaf = { type: 'definition', ...definition, n: line + 1 };
      add(state.leaf);
    } else {
      // A footnote definition ends the paragraph above it; its own text is a paragraph.
      const footnote = FOOTNOTE_RE.exec(rest)?.[0] ?? '';
      state.leaf = { type: 'paragraph', footnote: footnote.trim(), lines: [{ text: rest.slice(footnote.length), n: line + 1 }] };
      add(state.leaf);
    }
    return line;
  }
}

/** Whether `rest` carries on the open paragraph or table, taking it if so. */
function continuesLeaf(state, i, rest, all) {
  const { leaf, stack } = state;
  const children = stack[stack.length - 1].children;
  if (leaf?.type === 'table') {
    if (!all || startsBlock(state, i, rest)) return false;
    leaf.rows.push({ text: rest, n: i + 1 });
    return true;
  }
  // A definition is read as part of a paragraph: what cannot interrupt one stays prose.
  if (leaf?.type === 'definition') {
    if (startsBlock(state, i, rest) || parseDefinition(rest)) return false;
    state.leaf = { type: 'paragraph', lines: [{ text: rest, n: i + 1 }] };
    children.push(state.leaf);
    return true;
  }
  if (leaf?.type !== 'paragraph') return false;
  const underline = all && SETEXT_RE.exec(rest);
  if (underline) {
    // Written as an ATX heading: one form, and the id can be attached to it.
    const text = leaf.lines.map((l) => l.text.trim().replace(/(?<!\\)\\$/, '')).join(' ');
    children[children.length - 1] = { type: 'heading', level: underline[1][0] === '=' ? 1 : 2, text, n: leaf.lines[0].n };
    state.leaf = null;
    return true;
  }
  const header = leaf.lines[leaf.lines.length - 1];
  if (all && indentOf(rest) <= 3 && isDelimiterRow(rest) && splitCells(header.text.trim()).length === splitCells(rest.trim()).length) {
    leaf.lines.pop();
    if (!leaf.lines.length) children.pop();
    state.leaf = { type: 'table', rows: [header, { text: rest, n: i + 1 }] };
    children.push(state.leaf);
    return true;
  }
  if (startsBlock(state, i, rest)) return false;
  leaf.lines.push({ text: rest, n: i + 1 });
  return true;
}

/** The page's blocks, as a tree of containers. */
function parseBlocks(lines, violations) {
  const root = { type: 'root', children: [] };
  let lastClose = lines.length - 1;
  while (lastClose >= 0 && !lines[lastClose].includes('-->')) lastClose--;
  const state = { lines, lastClose, violations, stack: [root], leaf: null, indented: false };
  const { stack } = state;
  const add = (node) => stack[stack.length - 1].children.push(node);
  const closeTo = (depth) => {
    stack.length = depth;
    state.leaf = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const found = matchContainers(stack, lines[i]);
    const { matched } = found;
    let { rest } = found;
    const all = matched === stack.length;
    if (state.leaf?.type === 'fence') {
      if (all) {
        if (closesFence(rest, state.leaf)) {
          state.leaf.close = rest;
          state.leaf = null;
        } else state.leaf.content.push(rest);
        continue;
      }
      state.leaf = null;
    }
    if (isBlank(rest)) {
      closeTo(matched);
      add({ type: 'blank' });
      continue;
    }

    let opened = false;
    for (let depth = matched; depth < MAX_DEPTH && indentOf(rest) <= 3; depth++) {
      const quote = /^ {0,3}>[ \t]?/.exec(rest);
      const item = !quote && !THEMATIC_RE.test(rest) ? readMarker(rest) : null;
      // An empty item, or a number other than 1, does not interrupt a paragraph.
      const open = state.leaf?.type === 'paragraph' || state.leaf?.type === 'definition';
      if (!quote && (!item || (open && !opened && all && !item.interrupts))) break;
      closeTo(depth);
      const node = quote ? { type: 'quote', alert: null, children: [] } : { type: 'item', ...item, children: [] };
      add(node);
      stack.push(node);
      opened = true;
      if (quote) {
        rest = rest.slice(quote[0].length);
        const alert = ALERT_RE.exec(rest.trimStart());
        if (alert) {
          node.alert = alert[1].toUpperCase();
          rest = '';
        }
      } else rest = item.content;
    }
    if (isBlank(rest)) continue;

    if (!opened) {
      if (continuesLeaf(state, i, rest, all)) continue;
      closeTo(matched);
    }
    i = addLeaf(state, i, rest);
  }
  if (state.leaf?.type === 'fence') violations.push({ reason: REASON.FENCE_UNCLOSED, line: state.leaf.n });
  return root.children;
}

/* ------------------------------------------------------------------ */
/* Block output                                                        */
/* ------------------------------------------------------------------ */

/** A paragraph line that must stay prose. */
function proseLine(line, first) {
  const indent = indentOf(line);
  // Four spaces are only continuation on GitHub; MDX would read a block there.
  const text = first || indent >= 4 ? line.trimStart() : line;
  const body = text.trimStart();
  const lead = text.slice(0, text.length - body.length);
  // MDX reads a line that starts `import` or `export` as JavaScript.
  if (/^(?:import|export)(?=[ \t])/.test(body)) return `${lead}${body[0] === 'i' ? '&#105;' : '&#101;'}${body.slice(1)}`;
  const opens = BLOCK_START_RE.test(body)
    || (first ? /^\d{1,9}[.)](?:[ \t]|$)/.test(body) : SETEXT_RE.test(body) || isDelimiterRow(body));
  if (!opens) return text;
  return lead + (/^\d/.test(body) ? body.replace(/^(\d+)/, '$1\\') : `\\${body}`);
}

function renderParagraph(node, ctx) {
  const text = node.lines.map((l, i) => (i ? l.text : l.text.trimStart())).join('\n');
  if (text.length > MAX_TEXT) {
    ctx.violations.push({ reason: REASON.TEXT_TOO_LONG, line: node.lines[0].n });
    return [];
  }
  const lines = [];
  // A line of tags alone would be a block to MDX: it joins its neighbor.
  let carried = '';
  for (const line of renderInline(text, node.lines[0].n, ctx).split('\n')) {
    if (isBlank(line)) continue;
    if (TAGS_ONLY_RE.test(line)) carried += `${line.trim()} `;
    else {
      lines.push(carried + line);
      carried = '';
    }
  }
  if (carried) {
    if (lines.length) lines[lines.length - 1] += ` ${carried.trimEnd()}`;
    else lines.push(carried.trimEnd());
  }
  if (lines.length) lines[lines.length - 1] = lines[lines.length - 1].trimEnd();
  // A footnote is a container to the site's parser: one line leaves it nothing to read differently.
  if (node.footnote) return [`${node.footnote} ${proseLine(lines.join(' '), true)}`.trimEnd()];
  return lines.map((line, i) => proseLine(line, i === 0));
}

function renderHeading(node, ctx) {
  if (node.hidden) return [];
  if (node.text.length > MAX_TEXT) {
    ctx.violations.push({ reason: REASON.TEXT_TOO_LONG, line: node.n });
    return [];
  }
  let text = renderInline(node.text, node.n, ctx).trim();
  // A closing run of `#` is heading syntax: these ones are text.
  let end = text.length;
  while (text[end - 1] === '#') end--;
  if (end < text.length && (end === 0 || text[end - 1] === ' ')) text = `${text.slice(0, end)}\\${text.slice(end)}`;
  const id = node.id ? ` {#${node.id}}` : '';
  return [`${'#'.repeat(node.level)} ${text}${id}`];
}

/** A fence, with longer markers when a line inside could close it for a laxer reader. */
function renderFence(node) {
  const char = node.marker[0];
  const loose = node.content.some((line) => {
    const run = line.replace(/^[ \t>]+/, '').trimEnd();
    return run.length >= node.marker.length && run === char.repeat(run.length);
  });
  let { marker } = node;
  if (loose) {
    let longest = 0;
    for (const line of node.content) {
      for (const [run] of line.matchAll(char === '`' ? /`+/g : /~+/g)) longest = Math.max(longest, run.length);
    }
    marker = char.repeat(longest + 1);
  }
  const close = loose || node.close === null ? node.indent + marker : node.close;
  return [node.indent + marker + node.info, ...node.content, close];
}

function renderTable(node, ctx) {
  return node.rows.map(({ text, n }) => {
    const cells = splitCells(text.trim()).map((cell) => {
      const out = renderInline(cell, n, ctx);
      return out.endsWith('\\') ? `${out} ` : out;
    });
    return `|${cells.join('|')}|`;
  });
}

function renderDefinition(node, ctx) {
  if (node.url === null) return [];
  const title = node.title === null ? '' : ` "${escapeTitle(node.title)}"`;
  return [`[${renderInline(node.label, node.n, ctx)}]: ${node.url || '<>'}${title}`];
}

function trimBlank(lines) {
  let from = 0;
  let to = lines.length;
  while (from < to && isBlank(lines[from])) from++;
  while (to > from && isBlank(lines[to - 1])) to--;
  return lines.slice(from, to);
}

/** A quote, a GitHub alert (the site's callout) or a list item. */
function renderContainer(node, ctx) {
  const inner = renderNodes(node.children, ctx);
  if (node.type === 'item') {
    let from = 0;
    while (from < inner.length && inner[from] === '') from++;
    const lines = inner.slice(from);
    const indent = ' '.repeat(node.width);
    const indented = lines.map((line) => (line === '' ? '' : indent + line));
    // An indented first line after the marker would move the item's content column.
    if (!lines.length || /^[ \t]/.test(lines[0])) return [node.marker.trimEnd(), ...indented];
    return [node.marker + lines[0], ...indented.slice(1)];
  }
  if (node.alert) {
    const tag = CALLOUTS[node.alert];
    return [`<${tag}>`, '', ...trimBlank(inner), '', `</${tag}>`];
  }
  return inner.length ? inner.map((line) => (line === '' ? '>' : `> ${line}`)) : ['>'];
}

/** Whether the last block in `node` may be written as text that was no paragraph in the source. */
function endsInText(node) {
  const last = node.children[node.children.length - 1];
  if (!last) return false;
  return last.children ? endsInText(last) : ['tag', 'gap', 'definition'].includes(last.type);
}

/** The lines of sibling blocks. */
function renderNodes(nodes, ctx) {
  const pairs = tagPairs(nodes.filter((node) => node.type === 'tag'));
  const kept = new Set(pairs.flat());
  const out = [];
  // Whether a blank line is owed before the next block.
  let owed = false;
  let previous = null;
  for (const node of nodes) {
    let lines = [];
    let apart = false;
    // Under a quote or a list, a plain line would be read as more of its last paragraph.
    if (previous?.children && (node.type === 'paragraph' || endsInText(previous))) owed = true;
    previous = node;
    if (node.type === 'blank') {
      out.push('');
      owed = false;
      continue;
    } else if (node.type === 'paragraph') {
      lines = renderParagraph(node, ctx);
      apart = Boolean(node.footnote);
    }
    else if (node.type === 'heading') lines = renderHeading(node, ctx);
    else if (node.type === 'fence') lines = renderFence(node);
    else if (node.type === 'definition') lines = renderDefinition(node, ctx);
    else if (node.type === 'code' || node.type === 'thematic') lines = [node.text];
    else if (node.type === 'quote' || node.type === 'item') {
      lines = renderContainer(node, ctx);
      apart = Boolean(node.alert);
      // Markers nested on one line under a paragraph: GitHub opens them all, the site's parser does not.
      const first = node.children[0]?.type;
      if (first === 'quote' || first === 'item') owed = true;
    } else if (node.type === 'table') {
      lines = renderTable(node, ctx);
      apart = true;
    } else if (node.type === 'tag') {
      lines = [kept.has(node) ? renderTag(node.tag, node.n, ctx) : tagAsText(node.tag)];
      apart = true;
    }
    if (!lines.length) {
      owed = true;
      continue;
    }
    if ((apart || owed) && out.length && out[out.length - 1] !== '') out.push('');
    out.push(...lines);
    owed = apart;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* One page                                                            */
/* ------------------------------------------------------------------ */

/** Give every heading its id and take the title from the top-level H1. */
function readHeadings(nodes, page, top) {
  for (const node of nodes) {
    if (node.children) readHeadings(node.children, page, false);
    if (node.type !== 'heading') continue;
    node.id = headingSlug(node.text, page.seen);
    page.anchors.add(node.id);
    if (node.level !== 1 || !top) continue;
    node.hidden = true;
    if (page.title === null) {
      page.title = plainText(node.text, (name) => HTML_TAG_SET.has(name));
      page.titleId = node.id;
    } else page.violations.push({ reason: REASON.TITLE_DUPLICATE, line: node.n });
  }
}

const findNodes = (nodes, type) =>
  nodes.flatMap((node) => [...(node.type === type ? [node] : []), ...(node.children ? findNodes(node.children, type) : [])]);

/** The body of a page: resolve its definitions, then write every block. */
function renderTree(tree, ctx) {
  ctx.definitions = new Map();
  for (const node of findNodes(tree, 'definition')) {
    node.url = address(ctx, node.target, node.n, false);
    const key = labelKey(node.label);
    if (!ctx.definitions.has(key)) ctx.definitions.set(key, node);
  }
  return trimBlank(renderNodes(tree, ctx)).join('\n');
}

/**
 * One docs page as a site page. Pure: links go to `resolveLink`, which returns
 * the address to write, or null to keep only the link's text.
 */
function convertPage(source, { docPath, resolveLink = (link) => link.target, description } = {}) {
  const page = { title: null, titleId: null, seen: new Map(), anchors: new Set(), violations: [] };
  const lines = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD').split('\n').map((text, i) => {
    // Checked first: no pattern below runs on a line that is longer.
    if (text.length > MAX_TEXT) {
      page.violations.push({ reason: REASON.TEXT_TOO_LONG, line: i + 1 });
      return '';
    }
    if (!/[\u2028\u2029]/.test(text)) return text;
    page.violations.push({ reason: REASON.LINE_SEPARATOR, line: i + 1 });
    return text.replace(/[\u2028\u2029]/g, ' ');
  });
  if (lines[lines.length - 1] === '') lines.pop();

  const tree = parseBlocks(lines, page.violations);
  readHeadings(tree, page, true);
  const context = { anchors: page.anchors, titleId: page.titleId, violations: [] };
  // A first pass finds the anchors of tags: a link may point further down the page.
  renderTree(tree, { ...context, violations: [], resolveLink: () => null });
  const body = renderTree(tree, { ...context, resolveLink });
  page.violations.push(...context.violations);
  if (page.title === null) page.violations.push({ reason: REASON.TITLE_MISSING, line: 1 });

  const head = [`title: ${JSON.stringify(page.title ?? '')}`];
  if (description) head.push(`description: ${JSON.stringify(description)}`);
  const marker = `{/* Generated from docs/${docPath} in open-gsd/gsd-core. Edit it there. */}`;
  return {
    content: `---\n${head.join('\n')}\n---\n\n${marker}\n${body ? `\n${body}\n` : ''}`,
    title: page.title ?? '',
    titleId: page.titleId,
    anchors: [...page.anchors],
    violations: page.violations.map((v) => ({ ...v, file: `docs/${docPath}` })),
  };
}

/* ------------------------------------------------------------------ */
/* The whole export                                                    */
/* ------------------------------------------------------------------ */

const routeOf = (docPath) => TOP_LEVEL_ROUTES[docPath] ?? `core/${docPath.replace(/\.md$/, '')}`;

/** `- [title](target) rest`, found by position: a pattern for this backtracks. */
function indexLine(line) {
  const item = /^\s*[-*+]\s+\[/.exec(line);
  const open = item ? line.indexOf('](', item[0].length) : -1;
  if (open < 0) return null;
  let end = open + 2;
  while (end < line.length && !/[)\s#]/.test(line[end])) end++;
  const close = line.indexOf(')', end);
  return end > open + 2 && close >= 0 ? { target: line.slice(open + 2, end), rest: line.slice(close + 1) } : null;
}

/** The list lines of docs/README.md: each page's place in the menu and its description. */
function readIndex(index, violations) {
  const entries = new Map();
  index.split(/\r\n?|\n/).forEach((line, i) => {
    if (line.length > MAX_TEXT) {
      violations.push({ reason: REASON.TEXT_TOO_LONG, file: 'docs/README.md', line: i + 1 });
      return;
    }
    const match = indexLine(line);
    if (!match) return;
    const docPath = path.posix.normalize(match.target);
    if (entries.has(docPath)) return;
    const description = /^\s*(?:—|–|-|:)\s+(.*)$/.exec(match.rest);
    entries.set(docPath, {
      order: entries.size,
      description: description ? plainText(description[1], (name) => HTML_TAG_SET.has(name)) : undefined,
    });
  });
  return entries;
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const encodeRepoPath = (rel) => encodeURI(rel).replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/#/g, '%23');

/** Where one link of `docPath` points on the site, and why it cannot when it cannot. */
function resolveTarget({ target, image, anchors, titleId }, docPath, { routes, pageAnchors, stat, ref }) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return { url: target };
  const hash = target.indexOf('#');
  const linkPath = hash < 0 ? target : target.slice(0, hash);
  const fragment = hash < 0 ? null : target.slice(hash + 1);
  if (linkPath === '') {
    // The title is not in the body: a link to it is a link to the page.
    if (fragment && safeDecode(fragment) === titleId && routes.has(docPath)) return { url: `/${routes.get(docPath)}` };
    const known = !fragment || anchors.has(safeDecode(fragment));
    return known ? { url: target } : { url: null, reason: REASON.LINK_ANCHOR_MISSING };
  }
  const decoded = safeDecode(linkPath);
  const joined = decoded.startsWith('/') ? decoded.slice(1) : path.posix.join('docs', path.posix.dirname(docPath), decoded);
  const rel = path.posix.normalize(joined).replace(/\/$/, '');
  if (rel === '..' || rel.startsWith('../')) return { url: null, reason: REASON.LINK_TARGET_MISSING };
  const inDocs = rel.startsWith('docs/') ? rel.slice('docs/'.length) : null;
  const suffix = fragment === null ? '' : `#${fragment}`;
  if (inDocs !== null && routes.has(inDocs)) {
    const url = `/${routes.get(inDocs)}`;
    const page = pageAnchors.get(inDocs);
    if (fragment && safeDecode(fragment) === page.titleId) return { url };
    if (fragment && !page.anchors.has(safeDecode(fragment))) return { url, reason: REASON.LINK_ANCHOR_MISSING };
    return { url: url + suffix };
  }
  const kind = stat(rel);
  if (!kind) return { url: null, reason: REASON.LINK_TARGET_MISSING };
  let view = 'blob';
  if (kind === 'dir') view = 'tree';
  else if (image) view = 'raw';
  return { url: `${REPO_URL}/${view}/${ref}/${encodeRepoPath(rel)}${suffix}` };
}

/** The menu of the GSD Core tab: each group in docs/README.md order, unlisted pages last. */
function buildNavigation(exported, index, handWritten) {
  const place = (page) => index.get(page.docPath)?.order ?? Number.MAX_SAFE_INTEGER;
  const sorted = [...exported].sort((a, b) => place(a) - place(b) || (a.route < b.route ? -1 : 1));
  const userGuide = sorted.filter((p) => p.docPath === 'USER-GUIDE.md').map((p) => p.route);
  const groups = [{ group: 'Get started', pages: [...handWritten, ...userGuide] }];
  for (const { group, prefix } of GROUPS) {
    groups.push({ group, pages: sorted.filter((p) => p.route.startsWith(prefix)).map((p) => p.route) });
  }
  return groups.filter((g) => g.pages.length > 0);
}

/** Routes two pages would share, including the site's hand-written ones. */
function routeCollisions(exported, handWritten) {
  const taken = new Set(handWritten);
  const violations = [];
  for (const page of exported) {
    if (taken.has(page.route)) violations.push({ reason: REASON.ROUTE_COLLISION, file: `docs/${page.docPath}` });
    taken.add(page.route);
  }
  return violations;
}

/** Exclude and redirect entries that name no page. Only `--check` cares: older docs lack newer pages. */
function staleEntries(config, known, routes) {
  const stale = [
    ...Object.keys(config.exclude).filter((docPath) => !known.has(docPath)),
    ...Object.values(config.redirects).filter((docPath) => !routes.has(docPath)),
  ];
  return stale.map((docPath) => ({ reason: REASON.CONFIG_ENTRY_STALE, file: 'scripts/export-docs-site.config.json', target: docPath }));
}

/**
 * The files an export writes, from pages already read. Pure: `stat` answers
 * what a repository path is ('file', 'dir' or null).
 */
function planExport({ pages, irregular, index, config, stat, ref, check, allowBrokenLinks }) {
  const violations = irregular.map((docPath) => ({ reason: REASON.NOT_REGULAR_FILE, file: `docs/${docPath}` }));
  const entries = readIndex(index, violations);
  const exported = pages
    .filter((p) => !Object.hasOwn(config.exclude, p.docPath))
    .map((p) => ({ ...p, route: routeOf(p.docPath) }))
    .sort((a, b) => (a.docPath < b.docPath ? -1 : 1));
  const routes = new Map(exported.map((p) => [p.docPath, p.route]));
  violations.push(...routeCollisions(exported, config.handWritten));
  // A path lands in the marker comment and in a route, so it holds plain characters only.
  violations.push(...exported
    .filter((p) => !p.docPath.split('/').every((segment) => /^[A-Za-z0-9._-]+$/.test(segment)))
    .map((p) => ({ reason: REASON.UNSAFE_PATH, file: `docs/${p.docPath}` })));
  if (check) violations.push(...staleEntries(config, new Set([...pages.map((p) => p.docPath), ...irregular]), routes));

  const pageAnchors = new Map(exported.map((p) => {
    const { anchors, titleId } = convertPage(p.text, { docPath: p.docPath });
    return [p.docPath, { anchors: new Set(anchors), titleId }];
  }));
  const tolerated = [];
  const files = exported.map((page) => {
    const dead = [];
    const resolveLink = (link) => {
      const { url, reason } = resolveTarget(link, page.docPath, { routes, pageAnchors, stat, ref });
      if (reason) dead.push({ reason, file: `docs/${page.docPath}`, line: link.line, target: link.target });
      return url;
    };
    const description = entries.get(page.docPath)?.description;
    const result = convertPage(page.text, { docPath: page.docPath, resolveLink, description });
    violations.push(...result.violations);
    for (const v of dead.sort((a, b) => a.line - b.line)) {
      (allowBrokenLinks && LINK_REASONS.includes(v.reason) ? tolerated : violations).push(v);
    }
    return { path: `${page.route}.mdx`, content: result.content };
  });

  const redirects = Object.entries(config.redirects)
    .filter(([, docPath]) => routes.has(docPath))
    .map(([source, docPath]) => ({ source, destination: `/${routes.get(docPath)}` }));
  const asJson = (value) => `${JSON.stringify(value, null, 2)}\n`;
  files.push(
    { path: 'core/navigation.json', content: asJson(buildNavigation(exported, entries, config.handWritten)) },
    { path: 'core/redirects.json', content: asJson(redirects) },
  );
  return { files, violations, tolerated, pages: exported.length, excluded: pages.length - exported.length };
}

/* ------------------------------------------------------------------ */
/* File access                                                         */
/* ------------------------------------------------------------------ */

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * The candidate pages of `docsDir`. A symlink or other non-regular entry is
 * reported and never followed: a fork PR must not publish another file.
 */
function readDocs(docsDir) {
  const pages = [];
  const irregular = [];
  const read = (rel) => fs.readFileSync(path.join(docsDir, rel), 'utf8');
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(docsDir, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(next);
      else if (!entry.isFile()) irregular.push(next);
      else if (entry.name.endsWith('.md')) pages.push({ docPath: next, text: read(next) });
    }
  };
  for (const quadrant of QUADRANTS) {
    const stats = lstatOrNull(path.join(docsDir, quadrant));
    if (stats?.isDirectory()) walk(quadrant);
    else if (stats) irregular.push(quadrant);
  }
  let index = '';
  for (const name of [...Object.keys(TOP_LEVEL_ROUTES), 'README.md']) {
    const stats = lstatOrNull(path.join(docsDir, name));
    if (!stats) continue;
    if (!stats.isFile()) irregular.push(name);
    else if (name === 'README.md') index = read(name);
    else pages.push({ docPath: name, text: read(name) });
  }
  return { pages, irregular: irregular.sort(), index };
}

/** What the repository holding `docsDir` has at `rel`. */
function statIn(docsDir) {
  return (rel) => {
    const target = rel === 'docs' || rel.startsWith('docs/')
      ? path.join(docsDir, rel.slice('docs/'.length))
      : path.join(path.dirname(docsDir), rel);
    try {
      return fs.statSync(target).isDirectory() ? 'dir' : 'file';
    } catch {
      return null;
    }
  };
}

const MARKER_LINE_RE = /^\{\/\* Generated from docs\/.+ in open-gsd\/gsd-core\. Edit it there\. \*\/\}$/;

/** The export puts its marker below a head of at most this many lines. */
const MARKER_WITHIN = 6;

const isGenerated = (file) =>
  fs.readFileSync(file, 'utf8').split(/\r?\n/, MARKER_WITHIN).some((line) => MARKER_LINE_RE.test(line));

/** Whether a folder on the way to `rel` under `out` is a symlink: writing would leave the checkout. */
function crossesSymlink(out, rel) {
  let folder = out;
  return rel.split('/').slice(0, -1).some((name) => lstatOrNull((folder = path.join(folder, name)))?.isSymbolicLink());
}

/** Files the export would replace that it did not make. */
function foreignTargets(out, files) {
  return files
    .filter((file) => {
      if (crossesSymlink(out, file.path)) return true;
      const target = path.join(out, file.path);
      const stats = lstatOrNull(target);
      return stats && (!stats.isFile() || (file.path.endsWith('.mdx') && !isGenerated(target)));
    })
    .map((file) => ({ reason: REASON.TARGET_NOT_GENERATED, file: file.path }));
}

/** Write the changed files, then delete generated pages whose source is gone. */
function writeExport(out, files) {
  for (const file of files) {
    const target = path.join(out, file.path);
    if (lstatOrNull(target) && fs.readFileSync(target, 'utf8') === file.content) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content);
  }
  const planned = new Set(files.map((file) => file.path));
  const sweep = (rel) => {
    for (const entry of fs.readdirSync(path.join(out, rel), { withFileTypes: true })) {
      const next = `${rel}/${entry.name}`;
      if (entry.isDirectory()) sweep(next);
      else if (entry.isFile() && next.endsWith('.mdx') && !planned.has(next) && isGenerated(path.join(out, next))) {
        fs.unlinkSync(path.join(out, next));
      }
    }
  };
  sweep('core');
}

/* ------------------------------------------------------------------ */
/* Command line                                                        */
/* ------------------------------------------------------------------ */

const USAGE = 'usage: export-docs-site.cjs --docs <dir> --out <site> [--ref main] [--allow-broken-links]\n'
  + '       export-docs-site.cjs --check [--json] [--docs <dir>]';

const usage = (message) => new ExitError(64, `${message}\n${USAGE}`);

function parseArgs(argv) {
  const options = { docs: null, out: null, ref: 'main', check: false, json: false, allowBrokenLinks: false };
  const flags = { '--check': 'check', '--json': 'json', '--allow-broken-links': 'allowBrokenLinks' };
  const values = { '--docs': 'docs', '--out': 'out', '--ref': 'ref' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (Object.hasOwn(flags, arg)) options[flags[arg]] = true;
    else if (Object.hasOwn(values, arg)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw usage(`${arg} needs a value`);
      options[values[arg]] = value;
    } else throw usage(`unknown argument: ${arg}`);
  }
  if (options.check) {
    if (options.out || options.allowBrokenLinks) throw usage('--check writes nothing: it takes no --out or --allow-broken-links');
    options.docs ??= path.join(ROOT, 'docs');
  } else {
    if (!options.docs || !options.out) throw usage('--docs and --out are required');
    if (options.json) throw usage('--json goes with --check');
  }
  options.docs = path.resolve(options.docs);
  // lstat: a symlinked docs folder would publish whatever it points at.
  if (!lstatOrNull(options.docs)?.isDirectory()) throw usage(`not a docs folder: ${options.docs}`);
  if (options.out && !fs.statSync(path.join(options.out, 'docs.json'), { throwIfNoEntry: false })?.isFile()) {
    throw usage(`not a site checkout (no docs.json): ${options.out}`);
  }
  return options;
}

const describeViolation = (v) => `${v.file}${v.line ? `:${v.line}` : ''}: ${v.reason}${v.target ? ` ${v.target}` : ''}`;

function main() {
  const options = parseArgs(process.argv.slice(2));
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const plan = planExport({ ...options, ...readDocs(options.docs), config, stat: statIn(options.docs) });
  const violations = [...plan.violations];
  if (!options.check) violations.push(...foreignTargets(options.out, plan.files));

  if (options.json) {
    process.stdout.write(`${JSON.stringify({ violations, pages: plan.pages, excluded: plan.excluded })}\n`);
    return violations.length ? 1 : 0;
  }
  for (const v of plan.tolerated) process.stderr.write(`tolerated: ${describeViolation(v)}\n`);
  if (violations.length) {
    for (const v of violations) process.stderr.write(`${describeViolation(v)}\n`);
    throw new ExitError(1, `export-docs-site: ${violations.length} violation(s), nothing written`);
  }
  if (!options.check) writeExport(options.out, plan.files);
  process.stdout.write(
    `export-docs-site: ${plan.pages} pages ${options.check ? 'can be exported' : 'exported'}, ${plan.excluded} excluded\n`,
  );
  return 0;
}

// Guarded: the tests require this module for its pure conversion.
if (require.main === module) runMain(main);

module.exports = { REASON, convertPage, headingSlug, planExport };
