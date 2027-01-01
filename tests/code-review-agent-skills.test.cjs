// allow-test-rule: source-text-is-the-product
// The agent_skills injection for the review-family workflows lives as text in
// the workflow .md files — that text IS what the orchestrating runtime loads
// and executes. There is no intermediate runtime that parses these workflows
// into a prompt we could assert on structurally, so the deployed contract is
// the workflow text itself.
//
// Regression guard for #991: code-review.md / code-review-fix.md /
// eval-review.md were the lone outliers among ~20 workflows that never
// injected the project-configured agent_skills into the subagents they spawn.
// Subagents do not inherit the orchestrator's auto-loaded context, so this
// injection is the ONLY channel for reviewer/fixer/auditor rule context.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { escapeRegex: escapeRe } = require('../gsd-core/bin/lib/pattern.cjs');

const WORKFLOWS_DIR = path.join(__dirname, '..', 'gsd-core', 'workflows');

// Workflow file -> EVERY subagent type it spawns and must inject skills for.
// A workflow can spawn more than one agent type: code-review-fix.md spawns the
// fixer (twice) AND re-spawns the reviewer in its --auto loop, so it must
// inject skills for BOTH. Listing every spawned type here is what catches a
// partially-fixed workflow (the gap Codex flagged on the first pass at #991).
const REVIEW_FAMILY = [
  { file: 'code-review.md', agentTypes: ['gsd-code-reviewer'] },
  { file: 'code-review-fix.md', agentTypes: ['gsd-code-fixer', 'gsd-code-reviewer'] },
  { file: 'eval-review.md', agentTypes: ['gsd-eval-auditor'] },
];

const cases = REVIEW_FAMILY.flatMap(({ file, agentTypes }) =>
  agentTypes.map((agentType) => ({ file, agentType })),
);

describe('agent_skills injection — review-family workflows (#991)', () => {
  for (const { file, agentType } of cases) {
    test(`${file} queries + injects agent_skills for every ${agentType} spawn`, () => {
      const content = fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8');

      // 1. Must get the project-configured skills for this agent type. The code
      //    review workflows may take them from `init.code-review --run` (#7878),
      //    whose value is checked in code-review-run.process.test.cjs; the
      //    others use `gsd_run query agent-skills <type>`.
      const assignRe = new RegExp(
        '([A-Z][A-Z0-9_]*)=\\$\\(\\s*gsd_run query agent-skills ' + escapeRe(agentType) + '(?:\\s+\\$\\{GSD_WS:\\+--ws=\\$\\{GSD_WS##\\* \\}\\})?\\s*\\)',
      );
      const m = content.match(assignRe);
      const field = `agent_skills_${agentType.replace('gsd-code-', '')}`;
      const fromInit = file.startsWith('code-review') && content.includes('init.code-review');
      assert.ok(
        m || fromInit,
        `${file}: configured agent_skills for ${agentType} are never queried (#991)`,
      );

      // 2. The block must be interpolated into the spawn prompt for EVERY spawn
      //    of this agent type. code-review-fix.md spawns the fixer twice
      //    (initial + auto-iteration re-spawn); both must inject, or a spawn runs
      //    under-equipped.
      const names = m ? ['${' + m[1] + '}'] : [`{${field}}`, '${' + field.toUpperCase() + '}'];
      // Each prompt is read by itself: a table that names the placeholder is not a spawn.
      const prompts = content.split(new RegExp('subagent_type=["\']' + escapeRe(agentType) + '["\']'))
        .slice(1).map((rest) => rest.split('\n```')[0]);
      // eval-review.md names its agent in prose, so its whole text is the one prompt to read.
      if (prompts.length === 0) {
        assert.equal(file, 'eval-review.md', `${file}: no spawn of ${agentType}`);
        prompts.push(content);
      }
      for (const [index, prompt] of prompts.entries()) {
        assert.ok(
          names.some((name) => prompt.includes(name)),
          `${file}: spawn ${index + 1} of ${agentType} does not inject ${names.join(' or ')} (#991)`,
        );
      }
    });
  }
});
