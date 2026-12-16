#!/usr/bin/env node
'use strict';

/**
 * PR template link guard (#5427). A PR body resolves a relative href against /pull/N, so it
 * 404s. Every link in a PR template is absolute, except `?template=` links (maintainer ruling
 * on #5427). A link to CONTRIBUTING.md carries an anchor that names a real heading there.
 */

const fs = require('node:fs');
const path = require('node:path');

const { runMain } = require('./lib/cli-exit.cjs');
const { slugify } = require('./gen-features.cjs');
const { escapeRegex } = require('../gsd-core/bin/lib/pattern.cjs');
const { repoSlug } = require('../gsd-core/bin/lib/package-identity.cjs');
const { tokenizeHeadings } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const ROOT = path.join(__dirname, '..');
const TEMPLATE_FILES = ['.github/pull_request_template.md'];
const TEMPLATE_DIR = '.github/PULL_REQUEST_TEMPLATE';
const REPO_URL = escapeRegex(`https://github.com/${repoSlug}`);
const CONTRIBUTING_ANCHOR = new RegExp(
  `^${REPO_URL}/blob/[^#?]{1,255}/CONTRIBUTING\\.md#(.{1,2048})$`,
);

// A Markdown link or image ends its text with `](`, and a reference definition its label with `]:`, also when the label wraps lines, escapes a bracket or follows list and quote markers.
// An HTML URL attribute is read in any tag and any quoting. Between a marker and its destination the guard skips any whitespace, and quote markers after a line break, more than GitHub allows: it may report a link GitHub drops, but never misses one it renders.
// A destination is read up to a bracket that opens `(` or `:`, or an unquoted value up to `=`, so no read crosses the next marker; a shorter prefix keeps a destination's scheme, so it is still judged relative or not.
// A label that starts with an unescaped `^` and holds no whitespace, bracket or backslash is a footnote, not a link.
const LINK_TEXT_END = /\]\(/g;
const DEFINITION_LABEL_END = /(?<!(?:^|[^\\])\[\^[^[\]\s\\]{1,999})\]:/gm;
const URL_ATTRIBUTE = /(?:^|[\s/"'])(?:href|src|srcset|cite|poster|longdesc|background|action|formaction)(?=[\s=])/gim;
// A destination is read up to whitespace, a bracket that opens `(` or `:` (so no read crosses the next marker),
// and the characters in `stops`; a backslash escapes the next character unless that would open a marker.
const destinationPattern = (stops) => new RegExp(
  `((?:\\\\(?:[^\\s[\\]]|[[\\]](?![(:]))|[^\\s[\\]\\\\${stops}]|[[\\]](?![(:])){0,2048})`, 'y');
const LINK_DESTINATION = destinationPattern(')');
const LINK_ANGLE_DESTINATION = destinationPattern(')>');
const DEFINITION_DESTINATION = destinationPattern('');
const DEFINITION_ANGLE_DESTINATION = destinationPattern('>');
const UNQUOTED_VALUE = /[^\s>=]{0,2048}/y;
const SPACE = /\s/;
const isSpace = (ch) => SPACE.test(ch);
// A backslash before ASCII punctuation is an escape GitHub removes from a destination.
const unescape = (dest) => dest.replace(/\\([!-/:-@[-`{-~])/g, '$1');

// The index of the first character at or after `at` that `skip` does not accept.
function skipWhile(text, at, skip) {
  let i = at;
  while (i < text.length && skip(text[i])) i += 1;
  return i;
}

// The first capture group, or the whole match for a pattern without one.
function captureAt(re, text, at) {
  re.lastIndex = at;
  const match = re.exec(text);
  return match[1] ?? match[0];
}

// The index after the gap before a destination: whitespace, and quote markers once a line break is crossed.
function skipGap(text, at) {
  let i = at;
  let crossedLine = false;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') crossedLine = true;
    else if (!isSpace(ch) && !(crossedLine && ch === '>')) break;
  }
  return i;
}

// The destination after a link marker: past the gap, then either an angle destination (an opening `<`, the
// space after it, and a read that ends at `>`) or a plain one, which keeps `>`.
function destinationAt(plain, angle, text, at) {
  const start = skipGap(text, at);
  if (text[start] === '<') return unescape(captureAt(angle, text, skipWhile(text, start + 1, isSpace)));
  return unescape(captureAt(plain, text, start));
}

// An attribute's value after `name`, or null when no `=` follows. Quotes are taken as a browser takes them.
function attributeValue(text, at) {
  const equals = skipWhile(text, at, isSpace);
  if (text[equals] !== '=') return null;
  const start = skipWhile(text, equals + 1, isSpace);
  const quote = text[start];
  if (quote !== '"' && quote !== "'") return captureAt(UNQUOTED_VALUE, text, start);
  const end = text.indexOf(quote, start + 1);
  return text.slice(start + 1, end === -1 ? text.length : end).trim();
}

// The URLs of a srcset value, read as the HTML standard reads image candidates: a URL runs to whitespace,
// trailing commas end it, and its descriptors run to the next comma outside parentheses.
function srcsetUrls(value) {
  const urls = [];
  let at = 0;
  while (at < value.length) {
    at = skipWhile(value, at, (ch) => ch === ',' || isSpace(ch));
    const end = skipWhile(value, at, (ch) => !isSpace(ch));
    let url = value.slice(at, end);
    at = end;
    if (url.endsWith(',')) {
      while (url.endsWith(',')) url = url.slice(0, -1);
    } else {
      let depth = 0;
      while (at < value.length && (depth > 0 || value[at] !== ',')) {
        if (value[at] === '(') depth += 1;
        else if (value[at] === ')' && depth > 0) depth -= 1;
        at += 1;
      }
    }
    if (url) urls.push(url);
  }
  return urls;
}

// GitHub renders a PR template with cmark-gfm, and the browser parses the HTML that comes out (#7217).
// The guard hides only a comment both certainly hide: one that opens a line, while no earlier line holds
// `<` or a fence marker (a line that holds three backticks or tildes anywhere may open a fenced code
// block), as either could change how the browser reads it. It hides from
// `<!--` to where the browser ends the comment: `<!-->`, `<!--->`, or the first `-->` or `--!>`. Every
// other link stays visible, in other comments, code spans and fences too: a reported link GitHub hides
// costs an edit, a hidden link GitHub renders ships a 404. A space stands in for each hidden character
// and line breaks are kept, so the text on either side of a comment never joins into a link.
const MAX_COMMENT = 65536;
const LINE = /[^\r\n]*(?:\r\n|\r|\n)?/y;
const OPENS_COMMENT = /^ {0,3}<!--/;
const MAY_OPEN_FENCE = /`{3}|~{3}/;
const COMMENT = new RegExp(`<!--(?:>|->|[\\s\\S]{0,${MAX_COMMENT}}?--!?>)`, 'y');

// The template with every comment the guard can be sure GitHub hides blanked out.
function visibleText(md) {
  const lineAt = (at) => { LINE.lastIndex = at; return LINE.exec(md)[0]; };
  const hidden = new Uint8Array(md.length);
  for (let at = 0; at < md.length;) {
    const line = lineAt(at);
    const opener = OPENS_COMMENT.exec(line);
    if (!opener) {
      if (line.includes('<') || MAY_OPEN_FENCE.test(line)) break;
      at += line.length;
      continue;
    }
    COMMENT.lastIndex = at + opener[0].length - '<!--'.length;
    const comment = COMMENT.exec(md);
    if (!comment) break;
    hidden.fill(1, comment.index, COMMENT.lastIndex);
    const rest = lineAt(COMMENT.lastIndex);
    if (rest.includes('<')) break;
    at = COMMENT.lastIndex + rest.length;
  }
  return md.replace(/[^\r\n]/g, (ch, k) => (hidden[k] ? ' ' : ch));
}

function destinationsOf(md) {
  const text = visibleText(md);
  const found = [];
  for (const m of text.matchAll(LINK_TEXT_END)) {
    found.push(destinationAt(LINK_DESTINATION, LINK_ANGLE_DESTINATION, text, m.index + 2));
  }
  for (const m of text.matchAll(DEFINITION_LABEL_END)) {
    const dest = destinationAt(DEFINITION_DESTINATION, DEFINITION_ANGLE_DESTINATION, text, m.index + 2);
    if (dest) found.push(dest);
  }
  for (const m of text.matchAll(URL_ATTRIBUTE)) {
    const value = attributeValue(text, m.index + m[0].length);
    if (value === null) continue;
    if (/srcset$/i.test(m[0])) found.push(...srcsetUrls(value));
    else found.push(value);
  }
  return [...new Set(found)];
}

const isRelative = (dest) =>
  !/^[a-z][a-z0-9+.-]{0,64}:/i.test(dest) && !dest.startsWith('?template=');

const anchorsOf = (md) => destinationsOf(md)
  .map((dest) => CONTRIBUTING_ANCHOR.exec(dest))
  .filter(Boolean)
  .map((match) => match[1]);

// GitHub gives a heading the first of `text`, `text-1`, `text-2` that no earlier heading took.
function headingSlugs(contributingMd) {
  const slugs = new Set();
  for (const { text } of tokenizeHeadings(contributingMd)) {
    const base = slugify(text);
    let slug = base;
    for (let n = 1; slugs.has(slug); n += 1) slug = `${base}-${n}`;
    slugs.add(slug);
  }
  return slugs;
}

/** Violations of `[{ name, md }]` templates against the CONTRIBUTING.md text. */
function findTemplateLinkViolations(templates, contributingMd) {
  const headings = headingSlugs(contributingMd);
  return templates.flatMap(({ name, md }) => [
    ...destinationsOf(md).filter(isRelative).map((dest) => ({ name, kind: 'relative', dest })),
    ...anchorsOf(md).filter((anchor) => !headings.has(anchor))
      .map((dest) => ({ name, kind: 'dead-anchor', dest })),
  ]);
}

function main(rootDir = ROOT) {
  const files = [
    ...TEMPLATE_FILES,
    ...fs.readdirSync(path.join(rootDir, TEMPLATE_DIR), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => `${TEMPLATE_DIR}/${entry.name}`),
  ];
  const templates = files.map((name) => ({
    name,
    md: fs.readFileSync(path.join(rootDir, name), 'utf8'),
  }));
  const violations = findTemplateLinkViolations(
    templates,
    fs.readFileSync(path.join(rootDir, 'CONTRIBUTING.md'), 'utf8'),
  );
  if (violations.length === 0) {
    console.log(`ok lint-pr-template-links: ${files.length} templates checked`);
    return 0;
  }
  process.stderr.write(`ERROR lint-pr-template-links: ${violations.length} violation(s)\n`);
  for (const { name, kind, dest } of violations) {
    process.stderr.write(`  ${JSON.stringify(name)}: ${kind} ${JSON.stringify(dest)}\n`);
  }
  return 1;
}

if (require.main === module) {
  runMain(() => main());
}

module.exports = { findTemplateLinkViolations };
