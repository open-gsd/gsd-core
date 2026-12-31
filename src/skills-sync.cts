/**
 * `skills-sync --run <id>` (#7878): the verb of the `sync-skills` workflow. `--from` and `--to` come from the record
 * of the run.
 *
 * #3025: a skill sync from one runtime to another is refused. Skill content and layout are runtime-specific, so only
 * a sync of a runtime to itself remains, and it has no difference to apply. The copy loop of the old shell could not
 * be reached and is not here.
 */

import fs from 'node:fs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7878 io.cjs is a CommonJS module
import io = require('./io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7878 CJS interop import, as in the sibling modules
import runContext = require('./run-context.cjs');
import { getGlobalSkillsBase, isRegisteredRuntimeId } from './runtime-homes.cjs';
import { type ProjectContext } from './project-context.cjs';

const { output, error, ERROR_REASON } = io;

/** The runtimes that `--to all` names. */
const ALL_RUNTIMES = [
  'antigravity', 'augment', 'claude', 'cline', 'codebuddy', 'codex', 'copilot', 'cursor', 'grok', 'hermes', 'kilo', 'kimi',
  'kimi-code', 'opencode', 'pi', 'qwen', 'trae', 'windsurf', 'zcode',
];

const RUNTIME_ID = /^[a-z0-9][a-z0-9-]*$/;

const isDirectory = (file: string): boolean => {
  try { return fs.statSync(file).isDirectory(); } catch { return false; }
};

/** The refusal of #3025, word for word. */
function refusal(from: string, to: string): string {
  return [
    `error: cross-runtime skill sync is not supported (--from ${from} --to ${to}).`,
    '       Skill content and directory layout are runtime-specific: the installer applies',
    '       per-runtime converters, adapter headers, brand swaps, and layout rules that a',
    '       verbatim copy cannot reproduce, and some runtimes share another runtime\'s skills',
    '       root — so a cross-runtime sync can damage a runtime you did not name.',
    `       To install correctly-converted skills for the '${to}' runtime, run the GSD`,
    '       installer for that runtime (not sync):',
    '         npx -y @opengsd/gsd-core@latest --global --<runtime>',
    '       (grok has no dedicated installer flag — it aliases the codex skills root,',
    '       which is itself why sync refuses it.)',
    '       sync only supports identity sync, where --from and --to are the same runtime.',
    '',
  ].join('\n');
}

/** Prints the one line of the report: a runtime synced to itself has no difference. */
function cmdSkillsSync(ctx: ProjectContext, id: string): void {
  const result = runContext.readRun(ctx, id);
  if (!result.ok) return error(result.message, result.reason);
  const { workflow, values } = result.value.record;
  if (workflow !== 'sync-skills') return error(`skills-sync takes a run of sync-skills, not one of ${workflow}`, ERROR_REASON.INVALID_ARGUMENT);
  const from = typeof values['from'] === 'string' ? values['from'] : '';
  const to = typeof values['to'] === 'string' ? values['to'] : '';
  const destinations = to === 'all' ? ALL_RUNTIMES : [to];

  if (!RUNTIME_ID.test(from)) return error(`invalid --from runtime id (not lowercase alphanumeric): '${from}'`, ERROR_REASON.INVALID_ARGUMENT);
  const malformed = destinations.find((dest) => !RUNTIME_ID.test(dest));
  if (malformed !== undefined) return error(`invalid --to runtime id (not lowercase alphanumeric): '${malformed}'`, ERROR_REASON.INVALID_ARGUMENT);

  // #3025: refused before any root is resolved.
  const other = destinations.find((dest) => dest !== from);
  if (other !== undefined) {
    process.stderr.write(refusal(from, other));
    process.exitCode = 1;
    return;
  }

  for (const runtime of [from, ...destinations]) {
    if (!isRegisteredRuntimeId(runtime) || getGlobalSkillsBase(runtime) === null) {
      return error(`failed to resolve skills root for runtime '${runtime}' (gsd_run query skills-root ${runtime} --raw)`, ERROR_REASON.INVALID_ARGUMENT);
    }
  }
  const source = getGlobalSkillsBase(from) as string;
  if (!isDirectory(source)) {
    process.stderr.write([
      `error: source skills root not found: ${source}`,
      `       Is GSD installed globally for the '${from}' runtime?`,
      // grok has no installer flag of its own: it shares the skills folder of codex.
      `       Run: npx -y @opengsd/gsd-core@latest --global --${from === 'grok' ? 'codex' : from}`,
      '',
    ].join('\n'));
    process.exitCode = 1;
    return;
  }
  const message = 'All destinations are up to date. No changes needed.';
  output({ from, to, message }, true, message);
}

export = { cmdSkillsSync };
