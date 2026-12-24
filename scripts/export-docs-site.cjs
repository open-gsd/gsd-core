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
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'source', 'wbr']);
const TAG_RE = new RegExp(
  `^<(/?)(${HTML_TAGS})(?![\\w-])((?:\\s+[A-Za-z][\\w:.-]*(?:\\s*=\\s*(?:"[^"<>{}]*"|'[^'<>{}]*'))?)*)\\s*(/?)>`,
);
const ALL_TAGS_RE = new RegExp(`</?(?:${HTML_TAGS})(?![\\w-])[^<>]*>`, 'g');

const FENCE_RE = /^(`{3,}|~{3,})(.*)$/;
const LIST_RE = /^( *)((?:[-*+]|\d{1,9}[.)])(?: +|$))/;
const HEADING_RE = /^(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;
const QUOTE_PREFIX_RE = /^(?:[ \t]*>[ \t]?)*/;
const DEFINITION_RE = /^( {0,3}\[[^\]^][^\]]*\]:[ \t]*)(\S+)(.*)$/;

/* ------------------------------------------------------------------ */
/* Plain text and anchors                                              */
/* ------------------------------------------------------------------ */

/**
 * Markdown as the text a reader sees. Code spans are literal. `stripTag` says
 * which `<…>` outside code is markup rather than text.
 */
function plainText(markdown, stripTag) {
  const code = [];
  const held = markdown.replace(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g, (match, ticks, content) => {
    code.push(/^ [\s\S]*\S[\s\S]* $/.test(content) ? content.slice(1, -1) : content);
    return `\uE001${code.length - 1}\uE001`;
  });
  return held
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\((?:<[^>]*>|[^()]|\([^()]*\))*\)/g, '$1')
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
    .replace(stripTag, '')
    .replace(/(^|[^\p{L}\p{N}])(_{1,2})(?=\S)(.+?)(?<=\S)\2(?=$|[^\p{L}\p{N}])/gu, '$1$3')
    .replace(/(\*{1,3}|~~)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\uE001(\d+)\uE001/g, (match, i) => code[Number(i)])
    .trim();
}

/**
 * GitHub's anchor for a heading. The site builds its own differently, so each
 * exported heading carries this one as an explicit id. `seen` numbers repeats.
 */
function headingSlug(text, seen = new Map()) {
  const base = plainText(text, /<\/?[A-Za-z][^<>]*>/g)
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

/** A placeholder resolved once the whole page is read (tags must balance, `#x` may point down). */
const hold = (kind, list, item) => `\uE000${kind}${list.push(item) - 1}\uE000`;

/** `(destination "title")` starting at `text[from]`, or null when it is not one. */
function parseDestination(text, from) {
  let i = from;
  const skipSpace = () => {
    while (/\s/.test(text[i] ?? '')) i++;
  };
  skipSpace();
  let target = '';
  if (text[i] === '<') {
    const end = text.indexOf('>', i + 1);
    if (end < 0) return null;
    target = text.slice(i + 1, end);
    i = end + 1;
  } else {
    let depth = 0;
    const start = i;
    for (; i < text.length && !/\s/.test(text[i]); i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')' && depth-- === 0) break;
    }
    target = text.slice(start, i);
  }
  const titleStart = i;
  skipSpace();
  const close = { '"': '"', "'": "'", '(': ')' }[text[i]];
  if (close) {
    const end = text.indexOf(close, i + 1);
    if (end < 0) return null;
    i = end + 1;
  }
  const title = text.slice(titleStart, i).trimEnd();
  skipSpace();
  return text[i] === ')' ? { target, title, end: i + 1 } : null;
}

/** An allowlisted tag, with relative `href`/`src` held for rewriting. */
function holdTag(match, line, ctx) {
  const [raw, slash, name, attributes, selfSlash] = match;
  const isVoid = VOID_TAGS.has(name);
  if (slash && isVoid) return `&lt;${raw.slice(1)}`;
  const linked = attributes.replace(/\s+(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/g, (attr, key, double, single) =>
    hold('A', ctx.links, { target: double ?? single, attribute: key, image: key === 'src', line }),
  );
  let text = raw;
  // MDX has no void elements: `<br>` waits for a `</br>` that never comes.
  if (isVoid) text = `<${name}${linked} />`;
  else if (!slash) text = `<${name}${linked}${selfSlash ? ' /' : ''}>`;
  return hold('T', ctx.tags, { name, raw: text, closing: Boolean(slash), alone: isVoid || Boolean(selfSlash) });
}

/** Convert one run of prose: a paragraph, a heading's text or a table row. */
function convertInline(text, firstLine, ctx) {
  let out = '';
  const open = [];
  let line = firstLine;
  let counted = 0;
  const lineAt = (position) => {
    for (; counted < position; counted++) if (text[counted] === '\n') line++;
    return line;
  };
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const c = rest[0];
    let match;
    // MDX reads a paragraph line that starts `import` or `export` as JavaScript.
    if ((i === 0 || text[i - 1] === '\n') && (match = /^(import|export)(?=[ \t])/.exec(rest))) {
      out += `${match[0][0] === 'i' ? '&#105;' : '&#101;'}${match[0].slice(1)}`;
      i += match[0].length;
    } else if (c === '\\' && /^\\[!-/:-@[-`{-~]/.test(rest)) {
      out += rest.slice(0, 2);
      i += 2;
    } else if (c === '`') {
      // A code span is copied byte for byte: MDX does not parse inside it.
      const ticks = /^`+/.exec(rest)[0];
      const closer = new RegExp(`(?<!\`)\`{${ticks.length}}(?!\`)`, 'g');
      closer.lastIndex = ticks.length;
      const end = closer.exec(rest) ? closer.lastIndex : ticks.length;
      out += rest.slice(0, end);
      i += end;
    } else if (rest.startsWith('<!--') && text.indexOf('-->', i + 4) >= 0) {
      // MDX has no HTML comments.
      i = text.indexOf('-->', i + 4) + 3;
    } else if ((match = /^<((?:https?|mailto):[^<>\s{}]*)>/.exec(rest))) {
      // MDX reads `<https://…>` as a tag.
      out += `[${match[1]}](${match[1]})`;
      i += match[0].length;
    } else if ((match = /^<([\w.+-]+@[\w-]+(?:\.[\w-]+)+)>/.exec(rest))) {
      out += `[${match[1]}](mailto:${match[1]})`;
      i += match[0].length;
    } else if ((match = TAG_RE.exec(rest))) {
      out += holdTag(match, lineAt(i), ctx);
      i += match[0].length;
    } else if (c === '<') {
      // Any other `<` would open a JSX tag.
      out += '&lt;';
      i++;
    } else if (c === '{' || c === '}') {
      // Braces open a JavaScript expression.
      out += `\\${c}`;
      i++;
    } else if (c === '[') {
      const image = i > 0 && text[i - 1] === '!' && out.endsWith('!');
      if (image) out = out.slice(0, -1);
      const bracket = { image, link: null };
      out += hold('O', ctx.brackets, bracket);
      open.push(bracket);
      i++;
    } else if (c === ']') {
      const bracket = open.pop();
      const destination = bracket && rest[1] === '(' ? parseDestination(text, i + 2) : null;
      if (destination) {
        bracket.link = { ...destination, image: bracket.image, line: lineAt(i) };
        out += hold('C', ctx.links, bracket.link);
        i = destination.end;
      } else {
        out += c;
        i++;
      }
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Block conversion                                                    */
/* ------------------------------------------------------------------ */

/** Quote depth of a line, its quote markers and the text after them. */
function splitQuote(text) {
  const prefix = QUOTE_PREFIX_RE.exec(text)[0];
  return { prefix, depth: prefix.split('>').length - 1, rest: text.slice(prefix.length) };
}

/** `text` with exactly `depth` quote markers removed: inside a fence a further `>` is code. */
function stripQuotes(text, depth) {
  let rest = text;
  for (let i = 0; i < depth; i++) rest = rest.replace(/^[ \t]*>[ \t]?/, '');
  return rest;
}

const indentOf = (text) => /^[ \t]*/.exec(text)[0].replace(/\t/g, '    ').length;

/** Whether `line` ends the open fence: its closing run, or the end of the quote or list holding it. */
function fenceStep(line, fence) {
  if (splitQuote(line.text).depth < fence.depth) return 'container-ended';
  const content = stripQuotes(line.text, fence.depth);
  if (content.trim() !== '' && indentOf(content) < fence.base) return 'container-ended';
  const closing = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(content);
  const closes = closing && closing[1][0] === fence.marker[0] && closing[1].length >= fence.marker.length
    && indentOf(content) <= fence.base + 3;
  return closes ? 'closed' : 'inside';
}

/**
 * A comment that starts a line may span blank lines and fences. Returns the
 * index of the next line to read, or null when it never closes.
 */
function skipComment(lines, i) {
  const from = lines[i].text.indexOf('<!--') + 4;
  for (let k = i; k < lines.length; k++) {
    const { text } = lines[k];
    const end = text.indexOf('-->', k === i ? from : 0);
    if (end < 0) continue;
    const after = text.slice(end + 3);
    if (after.trim() === '') return k + 1;
    lines[k] = { ...lines[k], text: splitQuote(lines[i].text).prefix + after.trimStart() };
    return k;
  }
  return null;
}

/** A GitHub alert becomes the site's callout; returns the index after the alert. */
function convertAlert(lines, i, kind, out, ctx) {
  const { prefix, depth } = splitQuote(lines[i].text);
  const outer = prefix.slice(0, prefix.lastIndexOf('>'));
  const inner = [];
  let k = i + 1;
  for (; k < lines.length; k++) {
    const quote = splitQuote(lines[k].text);
    const lazy = quote.depth < depth && quote.rest.trim() !== '' && inner.length > 0
      && inner[inner.length - 1].text.trim() !== '' && !/^\s*(?:[-*+#>]|\d+[.)]|`{3}|~{3}|\[!)/.test(quote.rest);
    if (quote.depth < depth && !lazy) break;
    let text = lines[k].text;
    if (!lazy) {
      text = stripQuotes(text, depth);
    }
    inner.push({ n: lines[k].n, text });
  }
  const converted = convertBlocks(inner, ctx);
  while (converted.length && converted[0].trim() === '') converted.shift();
  while (converted.length && converted[converted.length - 1].trim() === '') converted.pop();
  if (out.length && out[out.length - 1].trim() !== '') out.push(outer.trimEnd());
  const tag = CALLOUTS[kind];
  out.push(`${outer}<${tag}>`, outer.trimEnd(), ...converted.map((t) => outer + t), outer.trimEnd(), `${outer}</${tag}>`);
  if (k < lines.length && lines[k].text.trim() !== '') out.push(outer.trimEnd());
  return k;
}

/** A heading: the top-level H1 is the title, every other one gets an explicit id. */
function convertHeading(match, lead, line, topLevel, out, ctx) {
  const level = match[1].length;
  const text = (match[2] ?? '').replace(/(^|[ \t]+)#+$/, '');
  const id = headingSlug(text, ctx.seen);
  ctx.anchors.add(id);
  if (level === 1 && topLevel) {
    if (ctx.title === null) ctx.title = plainText(text, ALL_TAGS_RE);
    else ctx.violations.push({ reason: REASON.TITLE_DUPLICATE, line: line.n });
    return;
  }
  const body = convertInline(text, line.n, ctx).trimEnd();
  out.push(`${lead}${match[1]} ${body}${id ? ` {#${id}}` : ''}`);
}

/** Walk lines, copying fences verbatim and converting everything else. */
function convertBlocks(lines, ctx) {
  const out = [];
  let paragraph = [];
  let fence = null;
  let list = [];
  let depth = 0;
  let blank = true;
  let indented = false;
  const flush = () => {
    if (!paragraph.length) return;
    out.push(...convertInline(paragraph.map((l) => l.text).join('\n'), paragraph[0].n, ctx).split('\n'));
    paragraph = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const step = fenceStep(line, fence);
      if (step !== 'container-ended') {
        out.push(line.text);
        if (step === 'closed') fence = null;
        continue;
      }
      fence = null;
    }

    const quote = splitQuote(line.text);
    if (quote.rest.trim() === '') {
      flush();
      out.push(line.text);
      blank = true;
      if (quote.depth !== depth) list = [];
      depth = quote.depth;
      continue;
    }
    const entered = quote.depth > depth;
    if (quote.depth !== depth) {
      flush();
      list = [];
      depth = quote.depth;
      blank = true;
    }

    const indent = indentOf(quote.rest);
    const marker = LIST_RE.exec(quote.rest);
    if (blank || marker) while (list.length && indent < list[list.length - 1]) list.pop();
    const base = list.length ? list[list.length - 1] : 0;
    let lead = quote.prefix;
    let inner = quote.rest.trimStart();
    let column = base;
    if (marker && indent - base < 4) {
      flush();
      column = marker[2].length - marker[2].trimEnd().length > 4 ? indent + marker[2].trimEnd().length + 1 : marker[0].length;
      list.push(column);
      lead += marker[0];
      inner = quote.rest.slice(marker[0].length);
    } else {
      lead += quote.rest.slice(0, quote.rest.length - inner.length);
      // Four spaces make code on GitHub and plain prose in MDX. Refuse rather than guess.
      if (indent - base >= 4 && paragraph.length === 0 && (blank || indented)) {
        if (!indented) ctx.violations.push({ reason: REASON.INDENTED_CODE, line: line.n });
        indented = true;
        out.push(line.text);
        blank = false;
        continue;
      }
    }
    indented = false;
    blank = false;

    const alert = entered && ALERT_RE.exec(inner);
    const fenceOpen = FENCE_RE.exec(inner);
    const heading = HEADING_RE.exec(inner);
    const definition = DEFINITION_RE.exec(quote.rest);
    if (alert) {
      flush();
      i = convertAlert(lines, i, alert[1].toUpperCase(), out, ctx) - 1;
      depth = quote.depth - 1;
      blank = true;
    } else if (fenceOpen && !(fenceOpen[1][0] === '`' && fenceOpen[2].includes('`'))) {
      flush();
      fence = { marker: fenceOpen[1], depth: quote.depth, base: column, line: line.n };
      out.push(line.text);
    } else if (heading) {
      flush();
      convertHeading(heading, lead, line, quote.depth === 0 && list.length === 0, out, ctx);
    } else if (inner.startsWith('<!--') && paragraph.length === 0 && skipComment(lines, i) !== null) {
      i = skipComment(lines, i) - 1;
      blank = true;
    } else if (definition && paragraph.length === 0) {
      const link = { target: definition[2].replace(/^<|>$/g, ''), line: line.n, definition: true };
      link.before = quote.prefix + definition[1];
      link.after = definition[3];
      out.push(hold('D', ctx.links, link));
    } else if (inner.startsWith('|')) {
      flush();
      out.push(convertInline(line.text, line.n, ctx));
    } else {
      paragraph.push(line);
    }
  }
  flush();
  if (fence) ctx.violations.push({ reason: REASON.FENCE_UNCLOSED, line: fence.line });
  return out;
}

/* ------------------------------------------------------------------ */
/* One page                                                            */
/* ------------------------------------------------------------------ */

/** MDX fails on an opening tag without its closing tag, so an unpaired one is shown as text. */
function unpairedTags(tags) {
  const open = [];
  const unpaired = new Set();
  for (const tag of tags) {
    if (tag.alone) continue;
    if (!tag.closing) {
      open.push(tag);
      continue;
    }
    const at = open.map((t) => t.name).lastIndexOf(tag.name);
    if (at < 0) unpaired.add(tag);
    else open.splice(at).slice(1).forEach((t) => unpaired.add(t));
  }
  open.forEach((t) => unpaired.add(t));
  return unpaired;
}

/** Fill the placeholders. A link the resolver returns no address for becomes its text. */
function fill(body, ctx, resolveLink) {
  const unpaired = unpairedTags(ctx.tags);
  const urls = new Map();
  const urlOf = (link) => {
    if (!urls.has(link)) {
      urls.set(link, resolveLink({ target: link.target, line: link.line, image: Boolean(link.image), anchors: ctx.anchors }));
    }
    return urls.get(link);
  };
  const fillers = {
    T: (tag) => (unpaired.has(tag) ? `&lt;${tag.raw.slice(1)}` : tag.raw),
    O: (bracket) => {
      if (bracket.link && urlOf(bracket.link) === null) return '';
      return bracket.image ? '![' : '[';
    },
    C: (link) => (urlOf(link) === null ? '' : `](${urlOf(link)}${link.title})`),
    A: (link) => (urlOf(link) === null ? '' : ` ${link.attribute}="${urlOf(link)}"`),
    D: (link) => (urlOf(link) === null ? '' : `${link.before}${urlOf(link)}${link.after}`),
  };
  const lists = { T: ctx.tags, O: ctx.brackets, C: ctx.links, A: ctx.links, D: ctx.links };
  const replace = (text) =>
    text.replace(/\uE000([TOCAD])(\d+)\uE000/g, (match, kind, i) => replace(fillers[kind](lists[kind][Number(i)])));
  return replace(body);
}

/**
 * One docs page as a site page. Pure: links go to `resolveLink`, which returns
 * the address to write, or null to keep only the link's text.
 */
function convertPage(source, { docPath, resolveLink = (link) => link.target, description } = {}) {
  const lines = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\uE000/g, '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const ctx = { title: null, seen: new Map(), anchors: new Set(), violations: [], tags: [], brackets: [], links: [] };
  for (const match of source.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) ctx.anchors.add(match[1]);

  const converted = convertBlocks(lines.map((text, i) => ({ text, n: i + 1 })), ctx).join('\n');
  const body = fill(converted, ctx, resolveLink).replace(/^(?:[ \t]*\n)+/, '').replace(/\n+$/, '');
  if (ctx.title === null) ctx.violations.push({ reason: REASON.TITLE_MISSING, line: 1 });

  const head = [`title: ${JSON.stringify(ctx.title ?? '')}`];
  if (description) head.push(`description: ${JSON.stringify(description)}`);
  const marker = `{/* Generated from docs/${docPath} in open-gsd/gsd-core. Edit it there. */}`;
  return {
    content: `---\n${head.join('\n')}\n---\n\n${marker}\n${body ? `\n${body}\n` : ''}`,
    title: ctx.title ?? '',
    anchors: [...ctx.anchors],
    violations: ctx.violations.map((v) => ({ ...v, file: `docs/${docPath}` })),
  };
}

/* ------------------------------------------------------------------ */
/* The whole export                                                    */
/* ------------------------------------------------------------------ */

const routeOf = (docPath) => TOP_LEVEL_ROUTES[docPath] ?? `core/${docPath.replace(/\.md$/, '')}`;

/** The list lines of docs/README.md: each page's place in the menu and its description. */
function readIndex(index) {
  const entries = new Map();
  for (const line of index.split(/\r?\n/)) {
    const match = /^\s*[-*+]\s+\[.*?\]\(([^)\s#]+)[^)]*\)(.*)$/.exec(line);
    if (!match) continue;
    const docPath = path.posix.normalize(match[1]);
    if (entries.has(docPath)) continue;
    const description = /^\s*(?:—|–|-|:)\s+(.*)$/.exec(match[2]);
    entries.set(docPath, {
      order: entries.size,
      description: description ? plainText(description[1], ALL_TAGS_RE) : undefined,
    });
  }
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
function resolveTarget({ target, image, anchors }, docPath, { routes, pageAnchors, stat, ref }) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return { url: target };
  const hash = target.indexOf('#');
  const linkPath = hash < 0 ? target : target.slice(0, hash);
  const fragment = hash < 0 ? null : target.slice(hash + 1);
  if (linkPath === '') {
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
    if (fragment && !pageAnchors.get(inDocs).has(safeDecode(fragment))) return { url, reason: REASON.LINK_ANCHOR_MISSING };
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
  const entries = readIndex(index);
  const exported = pages
    .filter((p) => !Object.hasOwn(config.exclude, p.docPath))
    .map((p) => ({ ...p, route: routeOf(p.docPath) }))
    .sort((a, b) => (a.docPath < b.docPath ? -1 : 1));
  const routes = new Map(exported.map((p) => [p.docPath, p.route]));
  const violations = irregular.map((docPath) => ({ reason: REASON.NOT_REGULAR_FILE, file: `docs/${docPath}` }));
  violations.push(...routeCollisions(exported, config.handWritten));
  if (check) violations.push(...staleEntries(config, new Set([...pages.map((p) => p.docPath), ...irregular]), routes));

  const pageAnchors = new Map(exported.map((p) => [p.docPath, new Set(convertPage(p.text, { docPath: p.docPath }).anchors)]));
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

/** Files the export would replace that it did not make. */
function foreignTargets(out, files) {
  return files
    .filter((file) => {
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
  if (!fs.statSync(options.docs, { throwIfNoEntry: false })?.isDirectory()) throw usage(`not a docs folder: ${options.docs}`);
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
