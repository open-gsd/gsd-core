'use strict';

/**
 * One docs page as one page of the site (#7449).
 *
 * The source is read the way GitHub reads it (CommonMark + GFM), the tree is
 * changed, and remark writes it as MDX, which escapes by construction. The
 * written page is then parsed the way the site parses it, and refused when the
 * result holds anything that could run.
 */

const { unified } = require('unified');
const remarkParse = require('remark-parse').default;
const remarkGfm = require('remark-gfm').default;
const remarkMdx = require('remark-mdx').default;
const remarkMath = require('remark-math').default;
const remarkStringify = require('remark-stringify').default;

const REASON = Object.freeze({
  LINK_TARGET_MISSING: 'link_target_missing',
  LINK_ANCHOR_MISSING: 'link_anchor_missing',
  FENCE_UNCLOSED: 'fence_unclosed',
  TITLE_MISSING: 'title_missing',
  TITLE_DUPLICATE: 'title_duplicate',
  CONFIG_ENTRY_STALE: 'config_entry_stale',
  NOT_REGULAR_FILE: 'not_regular_file',
  ROUTE_COLLISION: 'route_collision',
  TARGET_NOT_GENERATED: 'target_not_generated',
  NOT_DOCS_ROOT: 'not_docs_root',
  NO_PAGES: 'no_pages',
  LINE_SEPARATOR: 'line_separator',
  TEXT_TOO_LONG: 'text_too_long',
  UNSAFE_PATH: 'unsafe_path',
  UNSAFE_URL: 'unsafe_url',
  UNSAFE_ATTRIBUTE: 'unsafe_attribute',
  UNSAFE_OUTPUT: 'unsafe_output',
});

const CALLOUTS = Object.freeze({ NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Info', WARNING: 'Warning', CAUTION: 'Danger' });

/** HTML that may stay HTML. MDX would read any other `<word>` as a component. */
const HTML_TAGS = new Set('a|b|br|code|details|div|em|hr|i|img|input|kbd|li|ol|p|picture|source|span|strong|sub|summary|sup|table|tbody|td|th|thead|tr|ul|wbr'.split('|'));
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'source', 'wbr']);
const ELEMENTS = new Set([...HTML_TAGS, ...Object.values(CALLOUTS)]);
/** Attributes that cannot run script or cover the page. Any other one is a violation. */
const SAFE_ATTRIBUTES = new Set('id|name|href|src|alt|title|width|height|align|colspan|rowspan|open|type|checked|disabled'.split('|'));
const URL_ATTRIBUTES = new Set(['href', 'src']);
const SAFE_SCHEMES = new Set(['http', 'https', 'mailto']);

/** The longest line read, and the longest block: parse time grows faster than the text. */
const MAX_TEXT = 20000;
const MAX_BLOCK = 60000;
/** More markers than this in one block make the parser slow; no page comes near. */
const MAX_MARKS = 2000;
/** The longest page read. The longest page of the docs is below 330,000. */
const MAX_PAGE = 400000;
/** Quote and list markers on one line. Every level makes each line below it dearer to parse. */
const MAX_DEPTH = 10;
/** What an `id` or `name` may hold. */
const ID_RE = /^[\p{L}\p{N}_.:-]+$/u;
const HEADING_ID_RE = /^(?:(?![\uFE00-\uFE0F])[\p{L}\p{M}\p{N}_-])+$/u;
/** Ends a heading line the writer gave an id. The source holds no NUL: it is replaced on reading. */
const WRITTEN_ID = '\0';

/* ------------------------------------------------------------------ */
/* Readers and the writer                                              */
/* ------------------------------------------------------------------ */

const github = unified().use(remarkParse).use(remarkGfm);
const site = unified().use(remarkParse).use(remarkMdx).use(remarkGfm).use(remarkMath);

/** Every heading carries its GitHub anchor, which the default writer has no place for. */
function writeHeading(node, _, state, info) {
  const exit = state.enter('headingAtx');
  const subexit = state.enter('phrasing');
  const tracker = state.createTracker(info);
  const marks = '#'.repeat(node.depth);
  tracker.move(`${marks} `);
  // The site puts the text of a heading with an id on a line of its own, so it is escaped as the start of one.
  let text = state.containerPhrasing(node, { before: '\n', after: '\n', ...tracker.current() }).replace(/\r?\n/g, ' ');
  subexit();
  exit();
  // A last `#` would be read as the closing sequence.
  if (text.endsWith('#') && !text.endsWith('\\#')) text = `${text.slice(0, -1)}\\#`;
  // The site would take a `{#x}` of the text for the heading's id.
  if (!node.id && /\{\s*#[^}]*\}$/.test(text)) text = `${text.slice(0, -1)}&#x7D;`;
  // A heading with no text takes no id: the site would read `{#x}` alone as code.
  return [marks, text, node.id && text ? `{#${node.id}}${WRITTEN_ID}` : ''].filter(Boolean).join(' ');
}

/** A `{/` at the end of emphasis would open a comment with the `*` that closes it. */
function writeText(node, _, state, info) {
  const text = state.safe(node.value, info);
  return info.after.startsWith('*') ? text.replace(/\{\/$/, '{\\/') : text;
}

const writer = unified()
  .use(remarkGfm, { tablePipeAlign: false })
  // For its escapes: `$` must not start math on the site.
  .use(remarkMath)
  .use(remarkMdx)
  .use(remarkStringify, {
    bullet: '-',
    rule: '-',
    emphasis: '*',
    fences: true,
    listItemIndent: 'one',
    resourceLink: true,
    handlers: { heading: writeHeading, text: writeText },
    // The empty node that `ownLine` puts before code takes no blank line.
    join: [(left) => (left.type === 'html' && !left.value ? 0 : undefined)],
    // MDX reads a line that starts like this as module code.
    unsafe: [
      { atBreak: true, character: 'i', after: 'mport(?![\\w$])' },
      { atBreak: true, character: 'e', after: 'xport(?![\\w$])' },
      // The site's tools take `{/*` for the start of a comment, after a backslash too.
      { character: '*', before: '\\{\\/' },
    ],
  });

/* ------------------------------------------------------------------ */
/* Text, anchors and addresses                                         */
/* ------------------------------------------------------------------ */

const TAG_OPEN_RE = /<(\/?)([A-Za-z][A-Za-z0-9-]*)(?![\w:.-])/y;
const ATTRIBUTE_RE = /\s+([A-Za-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;
const TAG_END_RE = /\s*(\/?)>/y;

function at(re, text, i) {
  re.lastIndex = i;
  return re.exec(text);
}

/** Named and numbered character references, decoded by the Markdown parser itself. */
const decodeReferences = (text) => text.replace(/&(?:#[xX][0-9A-Fa-f]{1,6}|#\d{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g,
  (reference) => github.parse(`a${reference}`).children[0].children[0].value.slice(1));

/** The allowlisted tag at `text[i]`, or null. */
function readTag(text, i) {
  const open = at(TAG_OPEN_RE, text, i);
  if (!open || !HTML_TAGS.has(open[2])) return null;
  let end = i + open[0].length;
  const attributes = [];
  for (let found = at(ATTRIBUTE_RE, text, end); found; found = at(ATTRIBUTE_RE, text, end)) {
    end = ATTRIBUTE_RE.lastIndex;
    const value = found[2] ?? found[3] ?? found[4];
    attributes.push({ name: found[1], value: value === undefined ? null : decodeReferences(value).replace(/\s*\n\s*/g, ' ') });
  }
  const close = at(TAG_END_RE, text, end);
  const closing = open[1] === '/';
  if (!close || (closing && (attributes.length || close[1]))) return null;
  end = TAG_END_RE.lastIndex;
  const name = open[2];
  return { name, closing, attributes, alone: !closing && (VOID_TAGS.has(name) || close[1] === '/'), raw: text.slice(i, end), end };
}

/** Raw HTML as text and allowlisted tags. Comments go; MDX has none. */
function htmlTokens(node) {
  const { value } = node;
  const tokens = [];
  let line = node.position.start.line;
  let from = 0;
  let counted = 0;
  let commentsClose = true;
  const lineAt = (i) => {
    for (; counted < i; counted++) if (value[counted] === '\n') line++;
    return line;
  };
  const text = (to) => {
    if (to > from) tokens.push({ text: decodeReferences(value.slice(from, to)), line, origin: node });
  };
  for (let i = value.indexOf('<'); i >= 0; i = value.indexOf('<', i + 1)) {
    if (i < from) continue;
    if (commentsClose && value.startsWith('<!--', i)) {
      const end = value.indexOf('-->', i + 2);
      if (end < 0) {
        commentsClose = false;
        continue;
      }
      text(i);
      from = end + 3;
      continue;
    }
    const tag = readTag(value, i);
    if (!tag) continue;
    text(i);
    tokens.push({ tag, line: lineAt(i), origin: node, start: i });
    from = tag.end;
  }
  text(value.length);
  return tokens;
}

/** What a reader sees of `node`. `html` says what stays of raw HTML. */
function textOf(node, html) {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'html') return html(node.value);
  if (node.type === 'break') return ' ';
  return (node.children ?? []).map((child) => textOf(child, html)).join('');
}

/** A title keeps the words in angle brackets that are no HTML, such as `<phase>`. */
const keepUnknownTags = (value) => {
  const name = /^<\/?([A-Za-z][\w-]*)/.exec(value)?.[1];
  return value.startsWith('<!--') || HTML_TAGS.has(name) ? '' : value;
};

const oneLine = (text) => text.replace(/\s*\n\s*/g, ' ').trim();

/** Markdown as plain text, for a description. Null when a page's limits refuse it. */
function plainText(markdown) {
  const refused = [];
  const source = readable(markdown, refused);
  if (refused.length) return null;
  try {
    return oneLine(textOf(github.parse(source), keepUnknownTags));
  } catch {
    // Deep nesting overflows the stack.
    return null;
  }
}

/** GitHub's anchor for the text of a heading. `seen` numbers repeats. */
function slugOf(text, seen) {
  const base = oneLine(text).toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
  let id = base;
  while (seen.has(id)) {
    seen.set(base, seen.get(base) + 1);
    id = `${base}-${seen.get(base)}`;
  }
  seen.set(id, 0);
  return id;
}

/** The anchor of a heading written as Markdown. The site builds its own differently. */
const headingSlug = (markdown, seen = new Map()) => slugOf(textOf(github.parse(`# ${markdown}`), () => ''), seen);

function unsafeScheme(url) {
  // A browser ignores tabs and line ends inside a scheme, and leading control characters.
  // eslint-disable-next-line no-control-regex -- #7449: matches them on purpose; goes with this check.
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url.replace(/[\t\n\r]/g, '').replace(/^[\u0000-\u0020]+/, ''));
  return Boolean(scheme) && !SAFE_SCHEMES.has(scheme[1].toLowerCase());
}

/** Characters that mean something to MDX, math or a table cell. `%XX` that is already there stays. */
const encodeAddress = (url) => url
  // eslint-disable-next-line no-control-regex -- #7449: encodes them on purpose; goes with this encoder.
  .replace(/[\u0000-\u0020\u007f<>{}()`"\\|$]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);

/* ------------------------------------------------------------------ */
/* Reading the source tree                                             */
/* ------------------------------------------------------------------ */

function walk(node, visit, parent) {
  visit(node, parent);
  for (const child of node.children ?? []) walk(child, visit, node);
}

/** A fence that runs to the end of the page without its closing line. */
function unclosedAtEnd(node, source) {
  const { start, end } = node.position;
  if (end.offset < source.trimEnd().length) return false;
  const lines = source.slice(start.offset, end.offset).trimEnd().split('\n');
  const open = /^(`{3,}|~{3,})/.exec(lines[0]);
  if (!open) return false;
  // The closing line repeats the opening marker, or is longer.
  const close = /^[ \t>]*(`+|~+)[ \t]*$/.exec(lines[lines.length - 1]);
  return lines.length === 1 || !close?.[1].startsWith(open[1]);
}

/** Headings, definitions and footnotes, all of which act on the whole page. */
function survey(tree, source, page) {
  const seen = new Map();
  const footnotes = new Map();
  const plain = (label) => /^[A-Za-z0-9_-]{1,100}$/.test(label);
  // A new label must not be one the page uses.
  const taken = new Set();
  walk(tree, (node) => {
    if (node.type.startsWith('footnote') && plain(node.label)) taken.add(node.identifier);
  });
  let number = 0;
  const newLabel = () => {
    do number++; while (taken.has(`note-${number}`));
    return `note-${number}`;
  };
  walk(tree, (node, parent) => {
    if (node.type === 'heading') {
      node.id = slugOf(textOf(node, () => ''), seen);
      if (node.depth !== 1 || parent !== tree) return;
      node.hidden = true;
      if (page.title === null) {
        page.title = oneLine(textOf(node, keepUnknownTags));
        page.titleId = node.id;
        if (node.id) page.anchors.add(node.id);
      } else page.violations.push({ reason: REASON.TITLE_DUPLICATE, line: node.position.start.line });
    } else if (node.type === 'code') {
      if (unclosedAtEnd(node, source)) page.violations.push({ reason: REASON.FENCE_UNCLOSED, line: node.position.start.line });
    } else if (node.type === 'definition') {
      if (!page.definitions.has(node.identifier)) page.definitions.set(node.identifier, node);
    } else if (node.type === 'footnoteDefinition' || node.type === 'footnoteReference') {
      // A label is written as it is, so it holds plain characters only.
      if (!footnotes.has(node.identifier)) footnotes.set(node.identifier, plain(node.label) ? node.label : newLabel());
      node.label = footnotes.get(node.identifier);
      node.identifier = node.label.toLowerCase();
    } else if (node.type === 'imageReference') page.imageDefinitions.add(node.identifier);
  });
}

/* ------------------------------------------------------------------ */
/* Changing the tree                                                   */
/* ------------------------------------------------------------------ */

const FLOW_PARENTS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition']);

/** Pair opening and closing tags of one container by name, in order. */
function pairTags(items) {
  const open = [];
  items.forEach((item, i) => {
    if (!item.tag || item.tag.alone) return;
    if (!item.tag.closing) {
      open.push(item);
      return;
    }
    let k = open.length - 1;
    while (k >= 0 && open[k].tag.name !== item.tag.name) k--;
    if (k < 0) return;
    open[k].close = i;
    open.length = k;
  });
}

function element(item, type, children, page, inTable) {
  const { tag, line } = item;
  const attributes = [];
  for (const { name, value } of tag.attributes) {
    // A pipe in an attribute would split the table row it is written in.
    if (!SAFE_ATTRIBUTES.has(name) || (inTable && value?.includes('|') && !URL_ATTRIBUTES.has(name))) {
      page.violations.push({ reason: REASON.UNSAFE_ATTRIBUTE, line, target: name });
      continue;
    }
    if ((name === 'id' || name === 'name') && value !== null) {
      // The site's own scripts look things up by names like `__NEXT_DATA__`.
      if (value.startsWith('__')) {
        page.violations.push({ reason: REASON.UNSAFE_ATTRIBUTE, line, target: `${name}=${value}` });
        continue;
      }
      if (!ID_RE.test(value)) continue;
      if (tag.name === 'a') page.anchors.add(value);
    }
    attributes.push({ type: 'mdxJsxAttribute', name, value });
  }
  return { type, name: tag.name, attributes, children, line };
}

/**
 * The children of one container, with raw HTML turned into elements. A tag
 * without a partner in the same container is shown as text.
 */
function elements(items, flow, page, inTable) {
  pairTags(items);
  const build = (from, to) => {
    const out = [];
    // Text and inline tags of one HTML block share a paragraph.
    let run = null;
    const phrase = (node, origin) => {
      if (!flow) out.push(node);
      else {
        if (run?.origin !== origin) {
          run = { type: 'paragraph', children: [], origin };
          out.push(run);
        }
        run.children.push(node);
      }
    };
    for (let i = from; i < to; i++) {
      const item = items[i];
      if (item.node) {
        out.push(item.node);
        run = null;
      } else if (!item.tag) phrase({ type: 'text', value: item.text }, item.origin);
      else if (item.tag.alone) phrase(element(item, 'mdxJsxTextElement', [], page, inTable), item.origin);
      else if (item.close === undefined) phrase({ type: 'text', value: item.tag.raw }, item.origin);
      else {
        const end = items[item.close];
        const inline = !flow || (end.origin === item.origin && !item.origin.value.slice(item.start, end.start).includes('\n'));
        if (inline) {
          const children = flow ? items.slice(i + 1, item.close) : null;
          const inner = children?.some((child) => child.node) ? null : build(i + 1, item.close);
          const flat = (inner ?? []).flatMap((node) => (node.type === 'paragraph' ? node.children : [node]));
          phrase(element(item, 'mdxJsxTextElement', flat, page, inTable), item.origin);
        } else {
          out.push(element(item, 'mdxJsxFlowElement', build(i + 1, item.close), page, inTable));
          run = null;
        }
        i = item.close;
      }
    }
    return out;
  };
  return build(0, items.length);
}

/** `> [!NOTE]` is the site's callout. */
function alert(node) {
  const paragraph = node.children[0];
  const first = paragraph?.type === 'paragraph' ? paragraph.children[0] : null;
  const found = first?.type === 'text' ? /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i.exec(first.value) : null;
  if (!found) return null;
  first.value = first.value.slice(found[0].length);
  if (!first.value) paragraph.children.shift();
  if (paragraph.children[0]?.type === 'break') paragraph.children.shift();
  if (!paragraph.children.length) node.children.shift();
  return CALLOUTS[found[1].toUpperCase()];
}

/**
 * The site does not see a fence that opens on the line of a list or footnote
 * marker, and would take its closing line for an opening one.
 */
function ownLine(node) {
  if (node.children[0]?.type === 'code') node.children.unshift({ type: 'html', value: '' });
}

/**
 * The site reads an id only of a heading that stands in no quote, list,
 * footnote or element. Other headings get none, and no link can name them.
 */
function placeIds(tree, page) {
  walk(tree, (node, parent) => {
    if (node.type !== 'heading') return;
    if (parent === tree && node.children.length && HEADING_ID_RE.test(node.id) && !node.id.startsWith('__')) page.anchors.add(node.id);
    else node.id = '';
  });
}

/** HTML, alerts, references and hidden headings. Links are resolved afterwards, when all anchors are known. */
function rewrite(node, page, inTable = false) {
  if (node.type === 'linkReference' || node.type === 'imageReference') {
    const definition = page.definitions.get(node.identifier);
    node.type = node.type === 'linkReference' ? 'link' : 'image';
    node.definition = definition;
    node.url = definition.url;
    node.title = definition.title;
  }
  if (!node.children) {
    if (node.type === 'inlineCode') node.value = node.value.replace(/\r?\n/g, ' ');
    return node;
  }
  const callout = node.type === 'blockquote' ? alert(node) : null;
  const items = [];
  for (const child of node.children) {
    if (child.type === 'definition' || child.hidden) continue;
    if (child.type === 'html') for (const token of htmlTokens(child)) items.push(token);
    else items.push({ node: rewrite(child, page, inTable || node.type === 'table') });
  }
  node.children = elements(items, FLOW_PARENTS.has(node.type), page, inTable);
  if (node.type === 'listItem' || node.type === 'footnoteDefinition') ownLine(node);
  // In a tight list, an element would run into the paragraph above it.
  if (node.type === 'listItem' && node.children.some((child) => child.type === 'mdxJsxFlowElement')) node.spread = true;
  return callout ? { type: 'mdxJsxFlowElement', name: callout, attributes: [], children: node.children } : node;
}

/** The address to write, or null to keep only the text. */
function address(page, target, line, image) {
  if (unsafeScheme(target)) {
    page.violations.push({ reason: REASON.UNSAFE_URL, line, target });
    return null;
  }
  const url = page.resolveLink({ target, line, image, anchors: page.anchors, titleId: page.titleId });
  return url === null ? null : encodeAddress(url);
}

const BLOCK_TEXT = new Set(['paragraph', 'heading', 'tableCell']);

/** Join neighbouring text, so that the writer escapes what is really next to what. */
function tidy(node, hasElement) {
  const out = [];
  for (let child of node.children) {
    // A heading is written on one line. As text, the blank is trimmed at its start like any other.
    if (child.type === 'break' && node.type === 'heading') child = { type: 'text', value: ' ' };
    // Beside a tag, a line end can make MDX read the tag as a block of its own.
    else if (child.type === 'break' && hasElement) child = { type: 'mdxJsxTextElement', name: 'br', attributes: [], children: [] };
    const last = out[out.length - 1];
    if (child.type !== 'text') out.push(child);
    else if (last?.type === 'text') last.value += child.value;
    else if (child.value) out.push({ type: 'text', value: child.value });
  }
  for (const child of out) {
    if (child.type !== 'text') continue;
    child.value = child.value.replace(/[ \t]*\n\s*/g, hasElement ? ' ' : '\n');
  }
  if (BLOCK_TEXT.has(node.type) && out.length) {
    const first = out[0];
    const last = out[out.length - 1];
    if (first.type === 'text') first.value = first.value.trimStart();
    if (last.type === 'text') last.value = last.value.trimEnd();
  }
  node.children = out.filter((child) => !(child.type === 'text' && !child.value) && !(child.type === 'paragraph' && !child.children.length));
}

const holdsElement = (node) => node.type === 'mdxJsxTextElement' || Boolean(node.children?.some(holdsElement));

/** Resolve every address, unwrapping the links that have none to write. */
function relink(node, page, hasElement = false, above = 1) {
  // A bare address the parser found on its own has no position.
  const here = node.position?.start.line ?? node.line ?? above;
  for (const attribute of node.attributes ?? []) {
    if (!URL_ATTRIBUTES.has(attribute.name) || attribute.value === null) continue;
    attribute.value = address(page, attribute.value, node.line, attribute.name === 'src');
  }
  if (node.attributes) node.attributes = node.attributes.filter((a) => !(URL_ATTRIBUTES.has(a.name) && a.value === null));
  if (!node.children) return;
  const inElement = hasElement || (node.type === 'paragraph' && holdsElement(node));
  const out = [];
  for (const child of node.children) {
    relink(child, page, inElement, here);
    if (child.type !== 'link' && child.type !== 'image') {
      out.push(child);
      continue;
    }
    const { definition } = child;
    const url = definition
      ? definition.written
      : address(page, child.url, child.position?.start.line ?? here, child.type === 'image');
    if (url === null) {
      if (child.type === 'image') out.push({ type: 'text', value: child.alt ?? '' });
      else for (const inner of child.children) out.push(inner);
    } else {
      child.url = url;
      out.push(child);
    }
  }
  node.children = out;
  tidy(node, inElement);
}

/* ------------------------------------------------------------------ */
/* The proof                                                           */
/* ------------------------------------------------------------------ */

/**
 * A written page in the two forms the site may parse: without the heading ids,
 * and with each such heading as the site's tools rewrite it, before they parse,
 * into `<h2 id>`, its text and `</h2>`. `refused` is a heading those tools
 * would not rewrite that way: one they count as code or as a comment, or one
 * whose text holds `{#`, where they take the id to start, or `{/*`, which they
 * may take for a comment.
 */
function siteForms(written) {
  const bare = [];
  const tagged = [];
  let refused = null;
  let fence = null;
  let comment = false;
  written.split('\n').forEach((line, i) => {
    const heading = line.endsWith(WRITTEN_ID) ? /^(#{1,6}) (.*) \{#([^{}]*)\}\0$/.exec(line) : null;
    if (heading) {
      const [, marks, text, id] = heading;
      if (fence || comment) refused ??= { line: i + 1, target: 'heading the site would not read' };
      if (/\{\s*#/.test(text)) refused ??= { line: i + 1, target: 'heading text with "{#", which the site takes for the id' };
      if (text.includes('{/*')) refused ??= { line: i + 1, target: 'heading text with "{/*", which the site may take for a comment' };
      bare.push(`${marks} ${text}`);
      tagged.push(`<h${marks.length} id="${id}">`, text.trim(), `</h${marks.length}>`);
      return;
    }
    bare.push(line);
    tagged.push(line);
    const run = /^\s*(`{3,}(?=[^`]*$)|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (run && run[1].startsWith(fence) && !run[2].trim()) fence = null;
    } else if (run && !comment) [, fence] = run;
    else {
      // What stands in a code span or in quotes opens no comment.
      const visible = line.replace(/(`+).*?\1|=\s*'[^'\n]*'|"[^"\n]*"/g, ' ');
      for (const [mark] of visible.matchAll(/\{\/\*|\*\//g)) comment = mark === '{/*';
    }
  });
  return { bare: bare.join('\n'), tagged: tagged.join('\n'), refused };
}

/**
 * Whether the site's tools rewrite `line` as a heading with an id. They do so before
 * they parse, in code as well. In a fenced block that is harmless, unless the
 * heading's text, on a line of its own, closes the fence (#7503).
 */
function rewrittenAsHeading(line, fenced) {
  const marks = /^\s*#{1,6}\s+/.exec(line);
  const text = line.trimEnd();
  if (!marks || !text.endsWith('}')) return false;
  const id = text.slice(text.lastIndexOf('}', text.length - 2) + 1);
  return /\{\s*#[^}]/.test(id) && (!fenced || /^(?:```|~~~)/.test(text.slice(marks[0].length)));
}

/** Why the site would not show `body` as plain content, or null. */
function unsafeContent(body, comment) {
  let tree;
  try {
    tree = site.parse(body);
  } catch (error) {
    return { line: error.line, target: String(error.reason ?? error.message) };
  }
  let found = null;
  const refuse = (node, what) => {
    found ??= { line: node.position?.start.line, target: what };
  };
  const fenced = new Set();
  walk(tree, (node) => {
    if (node.type === 'code') for (let line = node.position.start.line; line <= node.position.end.line; line++) fenced.add(line);
    if (node.type === 'mdxjsEsm') refuse(node, 'import or export');
    else if (node.type === 'mdxFlowExpression' || node.type === 'mdxTextExpression') {
      if (node.value !== comment) refuse(node, 'expression');
    } else if (node.type === 'math' || node.type === 'inlineMath') refuse(node, 'math');
    else if (node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') {
      if (!ELEMENTS.has(node.name) && !/^h[1-6]$/.test(node.name)) refuse(node, `element ${node.name}`);
      for (const { type, name, value } of node.attributes) {
        const text = value === null || typeof value === 'string';
        if (type !== 'mdxJsxAttribute' || !SAFE_ATTRIBUTES.has(name) || !text) refuse(node, `attribute ${name}`);
        else if (URL_ATTRIBUTES.has(name) && value !== null && unsafeScheme(value)) refuse(node, 'address scheme');
      }
    } else if (typeof node.url === 'string' && unsafeScheme(node.url)) refuse(node, 'address scheme');
  });
  if (found) return found;
  const line = body.split('\n').findIndex((text, i) => rewrittenAsHeading(text, fenced.has(i + 1))) + 1;
  return line ? { line, target: 'line the site would rewrite as a heading' } : null;
}

/* ------------------------------------------------------------------ */
/* One page                                                            */
/* ------------------------------------------------------------------ */

/**
 * Lines the parser would be slow on are taken out before it runs, each with a
 * violation: a long line, deep nesting, or a block that is long or full of
 * markers. A block is what stands between blank lines, whatever it holds.
 */
function readable(source, violations) {
  if (source.length > MAX_PAGE) {
    violations.push({ reason: REASON.TEXT_TOO_LONG, line: 1 });
    return '';
  }
  const lines = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD').split('\n');
  let length = 0;
  let marks = 0;
  return lines.map((text, i) => {
    const line = i + 1;
    if (/[\u2028\u2029]/.test(text)) violations.push({ reason: REASON.LINE_SEPARATOR, line });
    if (/^[ \t]*$/.test(text)) {
      length = 0;
      marks = 0;
    }
    length += text.length;
    marks += text.match(/[[\]*_~<!]|:\/\/|www\./g)?.length ?? 0;
    // Long runs of blanks are slow too.
    const blanks = text.length - text.replace(/[ \t]+/g, ' ').length;
    const depth = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)))*/.exec(text.slice(0, MAX_TEXT))[0].match(/>|[-*+]|[.)]/g)?.length ?? 0;
    marks += depth;
    if (text.length <= MAX_TEXT && length <= MAX_BLOCK && marks <= MAX_MARKS && blanks <= MAX_MARKS && depth <= MAX_DEPTH) return text;
    violations.push({ reason: REASON.TEXT_TOO_LONG, line });
    length = 0;
    marks = 0;
    return '';
  }).join('\n');
}

function writeBody(source, page) {
  const tree = github.parse(source);
  survey(tree, source, page);
  rewrite(tree, page);
  placeIds(tree, page);
  // A definition is judged once, used or not.
  for (const [identifier, definition] of page.definitions) {
    definition.written = address(page, definition.url, definition.position.start.line, page.imageDefinitions.has(identifier));
  }
  relink(tree, page);
  return writer.stringify(tree).replace(/\n+$/, '');
}

const MDX_TAG = /<\/?MDX/;

/**
 * One docs page as a site page. Pure: links go to `resolveLink`, which returns
 * the address to write, or null to keep only the link's text. `prove: false`
 * is for a pass that only wants the anchors.
 */
function convertPage(input, { docPath, resolveLink = (link) => link.target, description, prove = true } = {}) {
  const page = {
    title: null, titleId: null, anchors: new Set(), violations: [], definitions: new Map(), imageDefinitions: new Set(), resolveLink,
  };
  const source = readable(input, page.violations);
  const comment = `/* Generated from docs/${docPath} in open-gsd/gsd-core. Edit it there. */`;
  const marker = `{${comment}}`;
  let body = '';
  try {
    body = writeBody(source, page);
    const forms = siteForms(body ? `${marker}\n\n${body}\n` : `${marker}\n`);
    body = body.replaceAll(WRITTEN_ID, '');
    if (prove) {
      const unsafe = forms.refused ?? unsafeContent(forms.bare, comment) ?? (forms.tagged === forms.bare ? null : unsafeContent(forms.tagged, comment));
      if (unsafe) page.violations.push({ reason: REASON.UNSAFE_OUTPUT, ...unsafe });
    }
  } catch (error) {
    // Deep nesting overflows the stack: refuse the page, do not stop the export.
    page.violations.push({ reason: REASON.UNSAFE_OUTPUT, target: String(error.message) });
  }
  if (page.title === null) page.violations.push({ reason: REASON.TITLE_MISSING, line: 1 });

  const head = [`title: ${JSON.stringify(page.title ?? '')}`];
  if (description) head.push(`description: ${JSON.stringify(description)}`);
  const content = `---\n${head.join('\n')}\n---\n\n${marker}\n${body ? `\n${body}\n` : ''}`;
  // `readable` sees the source; a character reference becomes the character only here (#7503).
  if (prove && /[\r\u2028\u2029]/.test(content) && !page.violations.some((v) => v.reason === REASON.LINE_SEPARATOR)) {
    page.violations.push({ reason: REASON.LINE_SEPARATOR, target: 'a character reference such as &#x2028;' });
  }
  // The site rewrites a page that holds this tag in a second way, which the proof above does not cover.
  if (prove && MDX_TAG.test(content)) {
    const before = source.slice(0, Math.max(0, source.search(MDX_TAG)));
    // A comment is not written, so a match in one is not the place: better no line than a wrong one.
    const inComment = before.lastIndexOf('<!--') > before.lastIndexOf('-->');
    const line = MDX_TAG.test(source) && !inComment ? { line: before.split('\n').length } : {};
    page.violations.push({ reason: REASON.UNSAFE_OUTPUT, target: 'an MDX tag, for which the site has a second rewrite', ...line });
  }
  return {
    content,
    title: page.title ?? '',
    titleId: page.titleId,
    anchors: [...page.anchors],
    violations: page.violations.map((v) => ({ ...v, file: `docs/${docPath}` })),
  };
}

module.exports = { MAX_TEXT, REASON, convertPage, headingSlug, plainText };
