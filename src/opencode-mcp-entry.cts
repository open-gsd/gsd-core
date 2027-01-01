/**
 * The MCP server entry GSD's installer writes: `mcp.gsd` (or the 2.x native `mcp.servers.gsd`) of OpenCode, and
 * `mcpServers.gsd` of the hosts that use that key. One owner for "is this entry ours" and for "what it must be now",
 * so install, uninstall and migration 011 cannot drift apart (#5333, #5338; epic #5331, #7875).
 */

import { PACKAGE_NAME } from './package-identity.cjs';

/** Withholds the MCP prompt catalog: OpenCode turns MCP prompts into `<server>:<prompt>` slash commands. */
export const GSD_MCP_NO_PROMPTS_FLAG = '--no-prompts';

export interface OpencodeMcpEntry {
  type?: unknown;
  command?: unknown;
  [key: string]: unknown;
}

export interface McpServersEntry {
  command?: unknown;
  args?: unknown;
  [key: string]: unknown;
}

// The installer writes the absolute path of node; a bare or relative `node` is an entry of the user.
// A version manager or a distribution can put the version in the name: node22, node-22, node-v22.1.0.
const NODE_RUNNER_RE = /^(?:\/|[A-Za-z]:\/)(?:.*\/)?node(?:js|(?:-v?)?\d+(?:\.\d+)*)?(?:\.exe)?$/i;
const INSTALLED_SERVER_RE = /^(?:\/|[A-Za-z]:\/).*\/gsd-core\/bin\/gsd-mcp-server\.cjs$/;
const slashed = (value: unknown): string => (typeof value === 'string' ? value.replace(/\\/g, '/') : '');

/** The `npx` form: `npx -y -p <package>[@<version>] gsd-mcp-server`. */
function isNpxForm(argv: unknown[]): boolean {
  const [bin, yes, pick, pkg, name, ...rest] = argv;
  return (
    bin === 'npx' && yes === '-y' && pick === '-p' && name === 'gsd-mcp-server' &&
    typeof pkg === 'string' && (pkg === PACKAGE_NAME || pkg.startsWith(`${PACKAGE_NAME}@`)) && isFlagTail(rest)
  );
}

/** The installed form: `<node> <configuration folder>/gsd-core/bin/gsd-mcp-server.cjs`. */
function isInstalledForm(argv: unknown[]): boolean {
  const [runner, server, ...rest] = argv;
  return NODE_RUNNER_RE.test(slashed(runner)) && INSTALLED_SERVER_RE.test(slashed(server)) && isFlagTail(rest);
}

function isFlagTail(rest: unknown[]): boolean {
  // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the server command line GSD writes, not argv
  return rest.length === 0 || (rest.length === 1 && rest[0] === GSD_MCP_NO_PROMPTS_FLAG);
}

/**
 * True when `argv` is a command line the installer writes, in one of its two forms and with nothing added. A
 * command the user edited or defined does not match.
 */
function isGsdMcpCommand(argv: unknown[]): boolean {
  return isNpxForm(argv) || isInstalledForm(argv);
}

/**
 * True when `entry` is the OpenCode entry the installer writes. Recognizes both generations' shapes (`enabled` on
 * 1.x, `disabled` on 2.x) because it keys only on `type` and `command`.
 */
export function isGsdMcpEntry(entry: unknown): entry is OpenCodeMcpEntryShape {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const e = entry as OpencodeMcpEntry;
  return e.type === 'local' && Array.isArray(e.command) && isGsdMcpCommand(e.command as unknown[]);
}

type OpenCodeMcpEntryShape = OpencodeMcpEntry & { command: unknown[] };

/** True when `entry` is the `mcpServers.gsd` entry (`command` and `args`) the installer writes. */
export function isGsdMcpServerEntry(entry: unknown): entry is McpServersEntryShape {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const e = entry as McpServersEntry;
  return typeof e.command === 'string' && Array.isArray(e.args) && isGsdMcpCommand([e.command, ...(e.args as unknown[])]);
}

type McpServersEntryShape = McpServersEntry & { command: string; args: unknown[] };

/**
 * The command line an install must write, or null when it must write nothing.
 *
 * `existing` is the command of an entry GSD wrote, or null when there is no entry. A global install starts the
 * installed server: `installed` is `[node, server file]`, or null where the install has no server file, and then
 * the entry stays as it is. A local install keeps `npx`, because a shared project holds the entry. A
 * `--no-prompts` of the entry stays.
 */
export function nextGsdMcpCommand(
  existing: unknown[] | null,
  { isGlobal, installed, noPrompts }: { isGlobal: boolean; installed: [string, string] | null; noPrompts: boolean },
): string[] | null {
  // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the server command line GSD writes, not argv
  const flag = noPrompts || (existing !== null && existing.includes(GSD_MCP_NO_PROMPTS_FLAG));
  const flags = flag ? [GSD_MCP_NO_PROMPTS_FLAG] : [];
  let next: string[] | null;
  if (isGlobal) {
    next = installed === null ? null : [...installed, ...flags];
  } else if (existing !== null && isNpxForm(existing)) {
    next = null;
  } else {
    next = ['npx', '-y', '-p', PACKAGE_NAME, 'gsd-mcp-server', ...flags];
  }
  const unchanged = next !== null && existing !== null && next.length === existing.length && next.every((a, i) => a === existing[i]);
  return unchanged ? null : next;
}

/** True when the entry already carries the no-prompts flag. */
export function hasNoPromptsFlag(entry: OpenCodeMcpEntryShape): boolean {
  // eslint-disable-next-line local/named-args-spec-from-registry -- #6090: the server command line GSD writes, not argv
  return entry.command.includes(GSD_MCP_NO_PROMPTS_FLAG);
}

/** The entry with `--no-prompts` appended to its command (other fields untouched). */
export function withNoPromptsFlag(entry: OpenCodeMcpEntryShape): OpenCodeMcpEntryShape {
  return hasNoPromptsFlag(entry) ? entry : { ...entry, command: [...entry.command, GSD_MCP_NO_PROMPTS_FLAG] };
}
