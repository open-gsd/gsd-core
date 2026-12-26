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
 * generated marker. One page is converted by `export-docs-site-page.cjs`, which
 * needs the development dependencies: run `npm ci --ignore-scripts` first.
 *
 * Exit: 0 done, 1 violations (nothing written), 64 usage (ADR-3889).
 */

const fs = require('node:fs');
const path = require('node:path');

const { runMain, ExitError } = require('./lib/cli-exit.cjs');
const { MAX_TEXT, REASON, convertPage, headingSlug, plainText } = require('./export-docs-site-page.cjs');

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
    const text = description ? plainText(description[1]) : undefined;
    if (text === null) violations.push({ reason: REASON.TEXT_TOO_LONG, file: 'docs/README.md', line: i + 1 });
    entries.set(docPath, { order: entries.size, description: text ?? undefined });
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
    const { anchors, titleId } = convertPage(p.text, { docPath: p.docPath, prove: false });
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
    for (const v of result.violations) violations.push(v);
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

/** The plan for the folder `options.docs` under the shipped config. */
function planDocs(options) {
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return planExport({ ...options, ...readDocs(options.docs), config, stat: statIn(options.docs) });
}

/**
 * Why `docsDir` is not the docs root an export may mirror: it has another name
 * (a checkout root, `docs/adr`, a translated folder such as `docs/ko-KR`), or
 * it holds no page. A plan with no pages would sweep every generated page.
 */
function docsRootViolations(docsDir, plan) {
  const violations = [];
  if (path.basename(docsDir) !== 'docs') violations.push({ reason: REASON.NOT_DOCS_ROOT, file: docsDir });
  if (plan.pages === 0) violations.push({ reason: REASON.NO_PAGES, file: docsDir });
  return violations;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const plan = planDocs(options);
  const violations = [...docsRootViolations(options.docs, plan), ...plan.violations];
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

// Guarded: the tests require this module.
if (require.main === module) runMain(main);

module.exports = { REASON, convertPage, docsRootViolations, headingSlug, planExport, planDocs };
