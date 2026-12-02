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
const { extractLinks, maskCode } = require('./gen-adr-index.cjs');
const { escapeRegex } = require('../gsd-core/bin/lib/pattern.cjs');
const { repoSlug } = require('../gsd-core/bin/lib/package-identity.cjs');
const { tokenizeHeadings } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const ROOT = path.join(__dirname, '..');
const TEMPLATE_FILES = ['.github/pull_request_template.md'];
const TEMPLATE_DIR = '.github/PULL_REQUEST_TEMPLATE';
const REPO_URL = escapeRegex(`https://github.com/${repoSlug}`);
const CONTRIBUTING_ANCHOR = new RegExp(
  `^${REPO_URL}/blob/[^/#]{1,255}/CONTRIBUTING\\.md#(.{1,2048})$`,
);

// `CONTRIBUTING.md#L274` and `#L10-L12` name lines of the rendered file, not headings.
const LINE_ANCHOR = /^L\d{1,9}(?:-L\d{1,9})?$/;

// Inline links come from the one owner (`extractLinks`); it stops at a `(` inside the
// destination, so `](dest(1).md)` is read here with one level of balanced parentheses.
// `href=`/`src=`, `srcset=` candidates and reference definitions `[t]: dest` are the other
// forms it does not read. Every quantifier is bounded (ADR-3212).
const OTHER_DESTINATIONS = [
  /\]\(\s{0,16}<?((?:[^()\s>]|\([^()\s]{0,2048}\)){1,2048})/g,
  /\b(?:href|src)\s{0,16}=\s{0,16}["']?([^"'\s>]{0,2048})/gi,
  /^[ \t>]{0,64}\[(?!\^)[^\]]{1,2048}\]:[ \t]{0,16}<?([^\s>]{1,2048})/gm,
];
const SRCSET = /\bsrcset\s{0,16}=\s{0,16}["']?([^"'>]{0,8192})/gi;

const destinationsOf = (md) => [...new Set([
  ...extractLinks(md).map(({ target }) => target.trim().match(/^<?([^\s>]{0,2048})/)[1]),
  ...OTHER_DESTINATIONS.flatMap((re) => [...maskCode(md).matchAll(re)].map((m) => m[1])),
  ...[...maskCode(md).matchAll(SRCSET)]
    .flatMap((m) => m[1].split(',').map((candidate) => candidate.trim().split(/\s{1,64}/)[0])),
])];

const isRelative = (dest) => !/^[a-z][a-z0-9+.-]{0,64}:/i.test(dest) && !dest.startsWith('?template=');

const anchorsOf = (md) => destinationsOf(md)
  .map((dest) => CONTRIBUTING_ANCHOR.exec(dest))
  .filter(Boolean)
  .map((match) => match[1]);

// GitHub gives the second heading of a text the slug `text-1`, the third `text-2`, and so on.
function headingSlugs(contributingMd) {
  const seen = new Map();
  const slugs = new Set();
  for (const { text } of tokenizeHeadings(contributingMd)) {
    const slug = slugify(text);
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    slugs.add(count === 0 ? slug : `${slug}-${count}`);
  }
  return slugs;
}

/** Violations of `[{ name, md }]` templates against the CONTRIBUTING.md text. */
function findTemplateLinkViolations(templates, contributingMd) {
  const headings = headingSlugs(contributingMd);
  return templates.flatMap(({ name, md }) => [
    ...destinationsOf(md).filter(isRelative).map((dest) => ({ name, kind: 'relative', dest })),
    ...anchorsOf(md).filter((anchor) => !headings.has(anchor) && !LINE_ANCHOR.test(anchor))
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
    process.stderr.write(`  ${name}: ${kind} ${JSON.stringify(dest)}\n`);
  }
  return 1;
}

if (require.main === module) {
  runMain(() => main());
}

module.exports = { destinationsOf, findTemplateLinkViolations, main };
