'use strict';

/**
 * #4030: repo-content parity of the phase dispatch contract (ADR-6315 item 19: a static check of
 * scripts/run-static-checks.cjs, never a test).
 *   1. table  — the phase-argument table of loop-hook-dispatch.md names each PHASE_DROP code once.
 *   2. token  — its in-context token check, and the pattern in the mempalace commands, equal PHASE_TOKEN_RE.
 *   3. hints  — every first-party ref.skill step's command takes a phase (the dispatch passes one).
 *   4. bounce — plan-phase.md step 12.5 names its step file.
 * Not generated: the table and token sentence are prose the agent reads, with templates and
 * reasons no resolver export holds.
 */

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');
const { extractFrontmatter } = require('../../gsd-core/bin/lib/frontmatter.cjs');

const DISPATCH = 'gsd-core/references/loop-hook-dispatch.md';
// Command files that repeat the token pattern for their own argument.
const TOKEN_COPIES = ['commands/gsd/mempalace-capture.md', 'commands/gsd/mempalace-recall.md'];
const PLAN_PHASE = 'gsd-core/workflows/plan-phase.md';
const BOUNCE_POINTER = 'read and execute `gsd-core/workflows/plan-phase/steps/plan-bounce.md`';
const TOKEN_CHECK_RE = /in-context against\s+`\^([^`]{1,100})\$`/;

/** The anchored source of the contract's token check, or null when the sentence is gone. */
function tokenCheckSource(dispatchMd) {
  const m = dispatchMd.match(TOKEN_CHECK_RE);
  return m ? `^${m[1]}$` : null;
}

/** One row per envelope shape of the phase-argument table; [] when the table is gone. */
function dispatchTable(dispatchMd) {
  const lines = splitLines(dispatchMd).map((l) => l.trim());
  const head = lines.findIndex((l) => l.startsWith('| Envelope |'));
  const rows = [];
  for (let i = head + 2; head !== -1 && i < lines.length && lines[i].startsWith('|'); i++) {
    const [env, arg, tpl] = lines[i].split('|').slice(1, -1).map((c) => c.trim());
    rows.push({ env, arg, template: tpl.replace(/`/g, ''), codes: [...env.matchAll(/`([A-Z_]+)`/g)].map((m) => m[1]) });
  }
  return rows;
}

const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const finding = (file, code, message) => ({ file, line: 1, code, message });

function scanDispatch(root) {
  const md = read(root, DISPATCH);
  const { PHASE_DROP } = require('../../gsd-core/bin/lib/loop-resolver.cjs');
  const { PHASE_TOKEN_RE } = require('../../gsd-core/bin/lib/phase-id.cjs');
  const found = [];
  // Sorted with duplicates kept: a code in two rows would map to two arguments.
  const named = dispatchTable(md).flatMap((r) => r.codes).sort().join(' ');
  const codes = Object.keys(PHASE_DROP).sort().join(' ');
  if (named !== codes) found.push(finding(DISPATCH, 'table', `phase-argument table names "${named}", PHASE_DROP is "${codes}"`));
  if (tokenCheckSource(md) !== PHASE_TOKEN_RE.source) found.push(finding(DISPATCH, 'token', `in-context token check is not ${PHASE_TOKEN_RE.source}`));
  for (const rel of TOKEN_COPIES) {
    let copy = '';
    try {
      copy = read(root, rel);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (!copy.includes(`\`${PHASE_TOKEN_RE.source}\``)) found.push(finding(rel, 'token', `phase token pattern is not ${PHASE_TOKEN_RE.source}`));
  }
  return found;
}

function scanSkillHints(root) {
  const caps = path.join(root, 'capabilities');
  const skills = new Set(fs.readdirSync(caps, { withFileTypes: true }).filter((e) => e.isDirectory())
    .flatMap((e) => JSON.parse(read(root, `capabilities/${e.name}/capability.json`)).steps || [])
    .map((step) => step.ref.skill).filter(Boolean));
  if (skills.size === 0) return [finding('capabilities', 'hint', 'no ref.skill step found: the hint scan checked nothing')];
  return [...skills].flatMap((skill) => {
    const rel = `commands/gsd/${skill}.md`;
    let md;
    try {
      md = read(root, rel);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      return [finding(rel, 'hint', 'a ref.skill step names a command file that does not exist')];
    }
    return /\bphase\b/.test(String(extractFrontmatter(md)['argument-hint'])) ? []
      : [finding(rel, 'hint', 'a ref.skill step is dispatched with the phase, but argument-hint names no phase')];
  });
}

function scanBouncePointer(root) {
  return read(root, PLAN_PHASE).includes(BOUNCE_POINTER) ? [] : [finding(PLAN_PHASE, 'bounce', `step 12.5 must say "${BOUNCE_POINTER}"`)];
}

function run({ root }) {
  return [...scanDispatch(root), ...scanSkillHints(root), ...scanBouncePointer(root)];
}

module.exports = { name: 'phase-dispatch-contract', run, scanSkillHints, dispatchTable, tokenCheckSource };
