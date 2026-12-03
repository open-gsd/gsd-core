'use strict';

/**
 * Owner of the shipped-prompt markdown walk: the scan roots and the recursive `.md` listing that the
 * `git add` guard, the pasted-path placeholder check and their tests share.
 */

const fs = require('node:fs');
const path = require('node:path');

// The repo-wide walk: every `.md` file (recursive) under each scan root.
const SCAN_ROOTS = [
  'gsd-core/workflows',
  'gsd-core/references',
  'agents',
  'commands',
  'skills',
];

// The roots above plus the pi package copies of the same prompts.
const PROMPT_ROOTS = [...SCAN_ROOTS, 'pi/package-skills', 'pi/package-agents'];

const listScanFiles = (repoRoot, roots = SCAN_ROOTS) => roots.flatMap((root) => {
  const rootDir = path.join(repoRoot, root);
  if (!fs.existsSync(rootDir)) return [];
  return fs.readdirSync(rootDir, { recursive: true }).map(String).filter((f) => f.endsWith('.md')).map((f) => `${root}/${f.split(path.sep).join('/')}`);
});

module.exports = { SCAN_ROOTS, PROMPT_ROOTS, listScanFiles };
