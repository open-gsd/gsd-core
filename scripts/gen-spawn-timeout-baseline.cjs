#!/usr/bin/env node
'use strict';

/**
 * gen-spawn-timeout-baseline.cjs: maintains eslint-rules/spawn-timeout-below-backstop.baseline.json
 * (#7148), counting test timeouts below the process seam backstop with the rule's own logic
 * (an EMPTY baseline, so every site is reported). The rule fails only a file OVER its entry; an
 * entry above its count or for a deleted file never breaks the queue, and `--write` lowers it.
 * `--write` regenerates the file (sorted keys, zero-site files omitted). `--check` exits 1
 * listing every entry above its count and every entry whose file is missing.
 * `--root <dir>` and `--baseline <path>` point both at a fixture tree (tests use this).
 *
 * Usage: node scripts/gen-spawn-timeout-baseline.cjs [--write | --check] [--root <dir>] [--baseline <path>]
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT = path.join(__dirname, '..');
const RULE_ID = 'local/spawn-timeout-below-backstop';

/** @returns {Promise<Record<string, number>>} repo-relative POSIX test path -> sub-floor site count, sorted */
async function measure(root) {
  const { ESLint } = require('eslint');
  const rule = require('../eslint-rules/spawn-timeout-below-backstop.cjs');
  const eslint = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [{
      files: ['tests/**/*.cjs'],
      plugins: { local: { rules: { 'spawn-timeout-below-backstop': rule } } },
      languageOptions: { sourceType: 'commonjs', ecmaVersion: 'latest' },
      rules: { [RULE_ID]: ['error', { baseline: {}, root }] },
    }],
  });
  const results = await eslint.lintFiles(['tests/**/*.cjs']);
  const counts = {};
  for (const result of results) {
    const rel = path.relative(root, result.filePath).split(path.sep).join('/');
    const n = result.messages.filter((m) => m.ruleId === RULE_ID).length;
    if (n > 0) counts[rel] = n;
  }
  const sorted = {};
  for (const file of Object.keys(counts).sort()) sorted[file] = counts[file];
  return sorted;
}

const render = (counts) => `${JSON.stringify(counts, null, 2)}\n`;

/** Entries above their file's count, and entries whose file is gone. */
function staleEntries(baseline, counts, root) {
  const stale = [];
  for (const file of Object.keys(baseline).sort()) {
    if (!fs.existsSync(path.join(root, file))) {
      stale.push(`${file}: file is missing; remove its entry`);
    } else if (baseline[file] > (counts[file] || 0)) {
      stale.push(`${file}: baseline ${baseline[file]} is above the current count ${counts[file] || 0}`);
    }
  }
  return stale;
}

const USAGE = 'usage: node scripts/gen-spawn-timeout-baseline.cjs --write | --check [--root <dir>] [--baseline <path>]\n';

class UsageError extends Error {}

/** The value after `name`, or `fallback` when the flag is absent; a missing value or a following flag is a usage error. */
function option(argv, name, fallback) {
  const i = argv.indexOf(name);
  if (i < 0) return fallback;
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} needs a value`);
  return value;
}

async function main(argv = process.argv.slice(2)) {
  let root;
  let baselinePath;
  try {
    root = path.resolve(option(argv, '--root', DEFAULT_ROOT));
    baselinePath = path.resolve(
      option(argv, '--baseline', path.join(root, 'eslint-rules', 'spawn-timeout-below-backstop.baseline.json')),
    );
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`spawn-timeout baseline: ${error.message}\n${USAGE}`);
    return 2;
  }
  if (argv.includes('--check') && argv.includes('--write')) {
    process.stderr.write(`spawn-timeout baseline: --check and --write are mutually exclusive\n${USAGE}`);
    return 2;
  }
  const counts = await measure(root);

  if (argv.includes('--check')) {
    const baseline = fs.existsSync(baselinePath) ? JSON.parse(fs.readFileSync(baselinePath, 'utf8')) : {};
    const stale = staleEntries(baseline, counts, root);
    if (stale.length === 0) {
      process.stdout.write(`spawn-timeout baseline: no entry above its count (${Object.keys(baseline).length} entries)\n`);
      return 0;
    }
    process.stderr.write(`spawn-timeout baseline: ${stale.length} stale entr${stale.length === 1 ? 'y' : 'ies'}; run node scripts/gen-spawn-timeout-baseline.cjs --write\n`);
    for (const line of stale) process.stderr.write(`  ${line}\n`);
    return 1;
  }
  if (argv.includes('--write')) {
    fs.writeFileSync(baselinePath, render(counts));
    process.stdout.write(`spawn-timeout baseline: wrote ${Object.keys(counts).length} files\n`);
    return 0;
  }
  process.stderr.write(USAGE);
  return 2;
}

if (require.main === module) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`spawn-timeout baseline: ${error && error.stack ? error.stack : error}\n`);
      process.exitCode = 1;
    },
  );
}

module.exports = { measure, render, staleEntries, main };
