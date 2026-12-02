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
const { tokenizeHeadings } = require('../gsd-core/bin/lib/markdown-sectionizer.cjs');

const ROOT = path.join(__dirname, '..');
const TEMPLATE_FILES = ['.github/pull_request_template.md'];
const TEMPLATE_DIR = '.github/PULL_REQUEST_TEMPLATE';
const CONTRIBUTING_ANCHOR = /^https:\/\/github\.com\/open-gsd\/gsd-core\/blob\/[^/#]+\/CONTRIBUTING\.md#(.*)$/;

// Inline links come from the one owner (`extractLinks`); `href=`/`src=`, `srcset=` candidates
// and reference definitions `[t]: dest` are the forms it does not read.
const OTHER_DESTINATIONS = [
  /\b(?:href|src)\s*=\s*["']?([^"'\s>]*)/gi,
  /^[ \t>]*\[[^\]]+\]:\s*<?([^\s>]*)/gm,
];
const SRCSET = /\bsrcset\s*=\s*["']([^"']*)/gi;

const destinationsOf = (md) => [
  ...extractLinks(md).map(({ target }) => target.trim().replace(/^<?([^\s>]*).*$/, '$1')),
  ...OTHER_DESTINATIONS.flatMap((re) => [...maskCode(md).matchAll(re)].map((m) => m[1])),
  ...[...maskCode(md).matchAll(SRCSET)]
    .flatMap((m) => m[1].split(',').map((candidate) => candidate.trim().split(/\s+/)[0])),
];

const isRelative = (dest) => !/^[a-z][a-z0-9+.-]*:/i.test(dest) && !dest.startsWith('?template=');

const anchorsOf = (md) => destinationsOf(md)
  .map((dest) => CONTRIBUTING_ANCHOR.exec(dest))
  .filter(Boolean)
  .map((match) => match[1]);

/** Violations of `[{ name, md }]` templates against the CONTRIBUTING.md text. */
function findTemplateLinkViolations(templates, contributingMd) {
  const headings = new Set(tokenizeHeadings(contributingMd).map(({ text }) => slugify(text)));
  return templates.flatMap(({ name, md }) => [
    ...destinationsOf(md).filter(isRelative).map((dest) => ({ name, kind: 'relative', dest })),
    ...anchorsOf(md).filter((anchor) => !headings.has(anchor))
      .map((dest) => ({ name, kind: 'dead-anchor', dest })),
  ]);
}

function main(rootDir = ROOT) {
  const files = [
    ...TEMPLATE_FILES,
    ...fs.readdirSync(path.join(rootDir, TEMPLATE_DIR)).map((name) => `${TEMPLATE_DIR}/${name}`),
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
  for (const { name, kind, dest } of violations) process.stderr.write(`  ${name}: ${kind} ${dest}\n`);
  return 1;
}

if (require.main === module) {
  runMain(() => main());
}

module.exports = { destinationsOf, findTemplateLinkViolations, main };
