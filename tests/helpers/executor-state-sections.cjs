'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { splitLines } = require('../../gsd-core/bin/lib/text-lines.cjs');

/**
 * #6388: the STATE.md section-read block plan execution ships once, in
 * gsd-core/references/executor-state-sections.md, as the real-bash integration test reads it.
 * What the Markdown must say around it (the include sites, the rules, the spawn prompts) is the
 * `executor-state-sections` text contract in scripts/static-checks/text-contracts/.
 */

/** The reference that holds the block. */
const REFERENCE_PATH = 'gsd-core/references/executor-state-sections.md';

/** The block's first line: its opening comment. */
const BLOCK_START = '# #6388: load only the STATE.md sections execution uses (Current Position, Decisions, Blockers), never the whole file.';
/** The block's last line: the continuation of its printf. */
const BLOCK_END_PREFIX = '  "$STATE_STATUS" ';

/**
 * The read block as shipped: from its opening comment through the line that ends its printf.
 * Returns null when the file does not carry exactly one such block.
 */
function stateSectionBlock(content) {
  const lines = content.split('\n');
  const starts = lines.flatMap((l, i) => (l === BLOCK_START ? [i] : []));
  if (starts.length !== 1) return null;
  const end = lines.findIndex((l, i) => i > starts[0] && l.startsWith(BLOCK_END_PREFIX));
  if (end === -1) return null;
  return lines.slice(starts[0], end + 1).join('\n');
}

/** The workstream line as a spawn prompt carries it, before the orchestrator substitutes {GSD_WS} (#6388). */
const WORKSTREAM_LINE = '<workstream>GSD_WS="{GSD_WS}"</workstream>';

/** Where executor spawn routes live. */
const SCAN_ROOTS = ['gsd-core/workflows', 'gsd-core/references', 'capabilities'];

/**
 * A gsd-executor spawn: an Agent() call or Workflow agent() brief for the gsd-executor type (or the
 * routed {EXECUTOR_TYPE}), a prose instruction to spawn one, or a process-spawn prompt that makes the
 * child "the gsd-executor agent". Text inside `inline code` outside a fence is a mention, not a spawn.
 */
const SPAWN_RE = /subagent_type="(?:gsd-executor|\{EXECUTOR_TYPE\})"|agentType: ?'gsd-executor'|\bspawn (?:Agent\(subagent_type="gsd-executor"|gsd-executor\b)|You are the gsd-executor agent/i;

/**
 * Matches that are not a spawn route of their own, each with the reason. Keyed by file and a text the
 * matched line or block holds, never by line number. A key that no longer matches anything is stale.
 */
const NOT_A_ROUTE = [
  { file: 'gsd-core/workflows/execute-phase.md', text: 'you MUST spawn gsd-executor agents', reason: 'the runtime rule that execution must spawn executors; the spawn itself is the Agent() call in step 3' },
  { file: 'gsd-core/workflows/quick.md', text: 'Spawn gsd-executor with plan reference:', reason: 'the lead-in to the Agent() block right below it, which is the route' },
  { file: 'gsd-core/workflows/audit-fix.md', text: 'Fix finding {ID}', reason: 'audit-fix is not workstream-scoped: it parses no --ws and runs its own queries unscoped, so it has no --ws to forward, and its executor resolves scope as the orchestrator does; it fixes an audit finding, so no plan or STATE.md @-reference is involved' },
];

function walk(dir, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, out);
    else if (entry.name.endsWith('.md')) out.push(abs);
  }
  return out;
}

/**
 * Every gsd-executor spawn site under SCAN_ROOTS: `{ file, line, text, exempt }`. A site inside a
 * fenced block is the whole block (one site per block); a site outside a fence is its line.
 */
function executorSpawnSites(root) {
  const sites = [];
  for (const scan of SCAN_ROOTS) {
    const base = path.join(root, scan);
    if (!fs.existsSync(base)) continue;
    for (const abs of walk(base, []).sort()) {
      const file = path.relative(root, abs).split(path.sep).join('/');
      const lines = splitLines(fs.readFileSync(abs, 'utf8'));
      let fenceStart = -1;
      let fenceHit = false;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (/^\s*(```|~~~)/.test(line)) {
          if (fenceStart === -1) { fenceStart = i; fenceHit = false; continue; }
          if (fenceHit) sites.push({ file, line: fenceStart + 1, text: lines.slice(fenceStart, i + 1).join('\n') });
          fenceStart = -1;
          continue;
        }
        if (fenceStart !== -1) { if (SPAWN_RE.test(line)) fenceHit = true; continue; }
        if (SPAWN_RE.test(line.replace(/`[^`]*`/g, ''))) sites.push({ file, line: i + 1, text: line });
      }
    }
  }
  for (const site of sites) {
    const rule = NOT_A_ROUTE.find((r) => r.file === site.file && site.text.includes(r.text));
    site.exempt = rule ? rule.reason : null;
  }
  return sites;
}

/**
 * What a spawned executor runs from its prompt: the site's one workstream line with {GSD_WS}
 * substituted by the orchestrator's own GSD_WS value (`--ws <name>`, or empty), as the shell
 * assignment the line carries. Returns null when the site does not carry exactly one such line.
 */
function spawnPromptBinding(text, gsdWs) {
  if (text.split(WORKSTREAM_LINE).length !== 2) return null;
  if (gsdWs.includes('"')) return null;
  // The tag's content, with the orchestrator's value in place of {GSD_WS}.
  const open = '<workstream>';
  const close = '</workstream>';
  return WORKSTREAM_LINE.split('{GSD_WS}').join(gsdWs).slice(open.length, -close.length);
}

module.exports = { REFERENCE_PATH, stateSectionBlock, WORKSTREAM_LINE, NOT_A_ROUTE, executorSpawnSites, spawnPromptBinding };
