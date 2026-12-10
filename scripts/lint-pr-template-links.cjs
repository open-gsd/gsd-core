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
const { maskCode } = require('./gen-adr-index.cjs');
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

// Every Markdown link and image closes with `](dest`, also when its text wraps or nests brackets.
// The other two are reference definitions and HTML `<a>`/`<img>`.
const DESTINATIONS = [
  /\]\([ \t]{0,64}\n?[ \t]{0,64}<?([^\s>)]{0,2048})/g,
  /^ {0,3}\[(?!\^)[^\]\n]{1,999}\]:[ \t]{0,64}\n?[ \t]{0,64}<?([^\s>]{1,2048})/gm,
  /<(?:a|img)\b[^<>]{0,2048}?\s(?:href|src)\s{0,64}=\s{0,64}["']?([^"'\s>]{0,2048})/gi,
];

// Quote markers go first, so a quoted fence is masked as code. A comment renders no link.
function destinationsOf(md) {
  const text = maskCode(md.replace(/^(?: {0,3}> ?){1,16}/gm, '')).replace(/<!--[\s\S]{0,65536}?-->/g, '');
  return [...new Set(DESTINATIONS.flatMap((re) => [...text.matchAll(re)].map((m) => m[1])))];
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
