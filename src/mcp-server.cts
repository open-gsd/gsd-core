/**
 * Companion MCP server (ADR-1239 Phase C-2, #1681 slice 3a).
 *
 * A minimal stdio JSON-RPC 2.0 server exposing two of the six interface points
 * so any MCP-consuming host (Claude/Codex/OpenCode/VS Code/Gemini/Cursor/Cline/
 * Hermes) can drive GSD with NO bespoke plugin:
 *
 *   - point 1 (command): tool `gsd_invoke_command` → `dispatchGsdCommand`
 *     (src/shell-command-projection.cts), a bounded subprocess-shim to
 *     gsd-tools.cjs. #2102 Stage 2: `commandRoutingHub.createHub()` called
 *     with no args here always hit `if(!_cjsRegistry) return
 *     makeUnknownCommand()` — every dispatch was UnknownCommand. No
 *     fully-populated hub factory exists anywhere in gsd-core (every
 *     createHub() caller builds a single-family hub for its own narrow
 *     purpose), so the fix routes through the SAME shared dispatch helper
 *     the pi extension uses (pi/gsd.cjs), mirroring the SUBPROCESS-REUSE
 *     precedent already established for the OpenCode/Kilo hook bridge.
 *   - point 5 (state IO): tools `gsd_read_state` / `gsd_write_state` → the
 *     Phase 3 `stateIO` seam (src/state-io.cts, filesystem default).
 *
 * No new runtime dependency — the JSON-RPC stdio loop is hand-rolled (the repo
 * ships only claude-agent-sdk + ws; adding an MCP SDK is a separate packaging
 * decision). The protocol logic (`handleMessage`) is PURE and fully testable;
 * `runServer` is a thin line-delimited-JSON loop over injectable streams.
 *
 * Bin entry / packaging / manifest-version-sync is slice 3b — this module is
 * the additive, importable server surface a host (or the bin shim) drives.
 */
'use strict';

// eslint-disable-next-line @typescript-eslint/no-require-imports
import stateIo = require('./state-io.cjs');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import shellCommandProjection = require('./shell-command-projection.cjs');
const { dispatchGsdCommand } = shellCommandProjection;
import fs from 'node:fs';
import path from 'node:path';
import { isContainedIn, realPathOnDisk, validatePath } from './security.cjs';
import { gitCanMoveProjectFolder, resolveProjectContext } from './project-context.cjs';
import { commandSettingRefusal, configWriteRefusal, resolveMcpCommand } from './mcp-command-policy.cjs';
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #7948: config-file-read exports through `export =`
import configFileRead = require('./config-file-read.cjs');
const { MCP_CALL_ENV } = configFileRead;
import {
  buildCatalog,
  readResource,
  listResources,
  getPrompt,
  REASON,
  type Catalog,
} from './mcp-catalog.cjs';

export const PROTOCOL_VERSION = '2024-11-05';
export const SERVER_NAME = 'gsd-core';

// #3072: resolve SERVER_VERSION from package.json (source tree) or the
// installed gsd-core/VERSION marker, WITHOUT a top-level `require(...)` —
// mirrors the established, already-precedented resolver in
// `runtime-artifact-conversion.cts`'s `gsdVersion()` (#1383): a top-level
// require would throw on any runtime whose root has no package.json/VERSION,
// and `scripts/sync-manifest-versions.cjs` is not a fit here — its
// `VERSIONED_MANIFESTS` list stamps a `version` FIELD into hand-authored JSON
// manifests (plugin.json, marketplace.json, vscode/package.json); a `.cts`
// source constant is not a JSON document that script can round-trip through
// `readJson`/`setByPath`, and teaching it to text-edit TypeScript source
// would be a much larger footprint than this lazy, cached, defensive read.
// Resolved once per process (never per-request) and cached; a failed lookup
// degrades to '0.0.0' (never `undefined`, never a crash) rather than making
// `initialize`'s `serverInfo.version` field absent or malformed.
const SEMVER_PREFIX = /^\d+\.\d+\.\d+/;
let cachedServerVersion: string | undefined;
function resolveServerVersion(): string {
  if (cachedServerVersion !== undefined) return cachedServerVersion;
  let version = '0.0.0';
  try {
    const v = fs.readFileSync(path.join(__dirname, '..', '..', 'VERSION'), 'utf8').trim();
    if (SEMVER_PREFIX.test(v)) version = v;
  } catch {
    /* not an installed tree (no gsd-core/VERSION) */
  }
  if (version === '0.0.0') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy, defensive: a top-level require would throw on a runtime root with no package.json.
      const pkg = require(path.join(__dirname, '..', '..', '..', 'package.json')) as { version?: string };
      if (pkg && typeof pkg.version === 'string' && SEMVER_PREFIX.test(pkg.version)) version = pkg.version;
    } catch {
      /* runtime root has no package.json */
    }
  }
  cachedServerVersion = version;
  return version;
}

// Catalog is built once per process, lazily, and cached (design "Shape" /
// Gall's Law — no watching, no invalidation; Known limits: the package is
// immutable in every install mode we ship).
let cachedCatalog: Catalog | undefined;
function getCatalog(): Catalog {
  if (cachedCatalog === undefined) cachedCatalog = buildCatalog();
  return cachedCatalog;
}

// JSON-RPC 2.0 error codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

export interface McpContext {
  cwd?: string;
  /**
   * `false` withholds the prompt catalog (`--no-prompts`). Hosts that surface MCP prompts as slash
   * commands (OpenCode: `<server>:<prompt>`) otherwise list every GSD command twice, next to the command
   * files the installer already wrote (#5338, ADR-5331).
   */
  prompts?: boolean;
  /**
   * Full path of the one folder outside the project that `.planning` may link to (#7949): `<cwd>/.planning` for the
   * state tools, and for `gsd_invoke_command` the `.planning` of the project folder that the call names with
   * `--project-dir`, or else of the one that it finds.
   */
  planningStore?: string;
}

/** The variable of the server configuration that sets {@link McpContext.planningStore}. */
export const PLANNING_STORE_ENV = 'GSD_MCP_PLANNING_STORE';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method?: string;
  params?: unknown;
}

const TOOLS = [
  {
    name: 'gsd_invoke_command',
    description: 'Run a GSD command (interface point 1). The tool starts only the commands that the GSD registry declares for MCP, '
      + 'mainly those that read and change the planning files. --cwd is refused. --project-dir and file arguments must stay in the project.',
    inputSchema: {
      type: 'object',
      properties: {
        family: { type: 'string', description: 'Command family (e.g. "query", "state", "phase").' },
        subcommand: { type: 'string', description: 'Subcommand name, if the command takes one. Omit or leave empty for family-only commands.' },
        args: { type: 'array', items: { type: 'string' }, description: 'Positional args.' },
      },
      required: ['family'],
    },
  },
  {
    name: 'gsd_read_state',
    description: 'Read a .planning state file (interface point 5). Paths outside <cwd>/.planning are rejected.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path under .planning/: absolute, or relative to the server cwd (e.g. .planning/STATE.md). Anything resolving outside <cwd>/.planning is rejected.' } },
      required: ['path'],
    },
  },
  {
    name: 'gsd_write_state',
    description: 'Write a .planning state file (interface point 5). Paths outside <cwd>/.planning are rejected.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path under .planning/: absolute, or relative to the server cwd (e.g. .planning/STATE.md). Anything resolving outside <cwd>/.planning is rejected.' },
        content: { type: 'string', description: 'File content.' },
      },
      required: ['path', 'content'],
    },
  },
];

function errorResponse(id: unknown, code: number, message: string, data?: unknown) {
  const err: { code: number; message: string; data?: unknown } = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id, error: err };
}

function okResponse(id: unknown, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** Extract the {@link REASON} carried by a `CatalogError`, if any (see `mcp-catalog.cts`). */
function catalogErrorReason(err: unknown): string | undefined {
  const reason = err && typeof err === 'object' ? (err as { reason?: unknown }).reason : undefined;
  return typeof reason === 'string' ? reason : undefined;
}

function catalogErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Map a `mcp-catalog.cts` `CatalogError.reason` to a JSON-RPC error code.
 * `READ_FAILED` is a server-side IO/compose failure (`INTERNAL_ERROR`);
 * every other reason (unknown uri/prompt/cursor/root, malformed/traversal
 * uri, wrong-typed param) is a client-supplied-value problem (`INVALID_PARAMS`)
 * — deliberately never `METHOD_NOT_FOUND`, so a refusal is never
 * indistinguishable from the method simply not existing (test-matrix rows
 * 33/35).
 */
function catalogErrorCode(err: unknown): number {
  return catalogErrorReason(err) === REASON.READ_FAILED ? INTERNAL_ERROR : INVALID_PARAMS;
}

function wireResource(entry: { uri: string; name: string; title: string; description: string; mimeType: string }) {
  return { uri: entry.uri, name: entry.name, title: entry.title, description: entry.description, mimeType: entry.mimeType };
}

function wirePrompt(entry: { name: string; title: string; description: string }) {
  return { name: entry.name, title: entry.title, description: entry.description };
}

const STATE_PATH_REJECTED = 'state path must be inside .planning/';

const PLANNING_STORE_REFUSED = 'The .planning folder of this project is a link to a folder outside the project. '
  + `To use it, set ${PLANNING_STORE_ENV} in the configuration of the MCP server to the full path of that folder, and start the server again.`;

const PLANNING_ENTRY_UNRESOLVED = 'The .planning entry of this project does not resolve to a folder. '
  + 'Make sure that the folder is there and that the server can read it.';

const PROJECT_FOLDER_UNKNOWN = 'The project folder of the MCP server is not known, because git did not answer or gave an error. '
  + 'Make sure that git works in that folder, and try again.';

const CWD_FLAG_REFUSED = 'A call must not give --cwd. The MCP server runs each command from its own folder.';
const PROJECT_DIR_MISPLACED = 'Give --project-dir in args only, not as family or subcommand.';
const PROJECT_DIR_TWICE = 'Give --project-dir one time only.';
const PROJECT_DIR_AFTER_DASHES = 'Give --project-dir before a bare -- in the call.';
const PROJECT_DIR_NO_VALUE = 'Missing value for --project-dir.';

type CallFolder = { refusal: string } | { folder: string | null; words: string[] };

/**
 * #7949: the project folder that a call names with `--project-dir` (#4894), read as `gsd-tools` main() reads it.
 * The server writes the flag back at its place with the absolute path, so that the command line uses the folder
 * whose store was checked.
 * `gsd-tools` reads both folder flags anywhere in its argument list, so no other spelling of a folder gets past:
 * not `--cwd`, and not a second flag.
 */
function readCallFolder(family: string, subcommand: string | null, args: string[], cwd: string): CallFolder {
  const call = [family, ...(subcommand ? [subcommand] : []), ...args];
  const gives = (word: string, flag: string) => word === flag || word.startsWith(`${flag}=`);
  if (call.some((word) => gives(word, '--cwd'))) return { refusal: CWD_FLAG_REFUSED };
  const at = call.findIndex((word) => gives(word, '--project-dir'));
  if (at === -1) return { folder: null, words: args };
  const first = at - (call.length - args.length);
  if (first < 0) return { refusal: PROJECT_DIR_MISPLACED };
  if (call.filter((word) => gives(word, '--project-dir')).length > 1) return { refusal: PROJECT_DIR_TWICE };
  if (call.slice(0, at).includes('--')) return { refusal: PROJECT_DIR_AFTER_DASHES };
  // eslint-disable-next-line local/named-args-spec-from-registry -- a global flag (GLOBAL_FLAGS, src/cli-surface.cts), read here as main() of gsd-tools reads it: by hand, before any verb spec applies (#7949)
  const twoWords = args[first] === '--project-dir';
  const value = twoWords ? args[first + 1] : args[first].slice('--project-dir='.length).trim();
  if (!value || (twoWords && value.startsWith('--'))) return { refusal: PROJECT_DIR_NO_VALUE };
  const folder = path.resolve(cwd, value);
  // The two-word form, because `gsd-tools` trims the value of the `=` form.
  return { folder, words: [...args.slice(0, first), '--project-dir', folder, ...args.slice(first + (twoWords ? 2 : 1))] };
}

type PlanningStoreState = 'allowed' | 'outside' | 'unresolved';

/**
 * #7949: the tools use a `.planning` folder that is in the project, or the one folder outside it that the server
 * configuration names. A folder that is not a link is in the project; a link is compared by real path, and a link
 * that does not resolve is not used.
 */
function planningStoreState(projectFolder: string, store: string | undefined): PlanningStoreState {
  const planning = path.join(projectFolder, '.planning');
  try {
    if (fs.lstatSync(planning).isDirectory()) return 'allowed';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'allowed' : 'unresolved';
  }
  let real: string;
  let project: string;
  try {
    // The native form also gives the letter case that the disk holds.
    real = fs.realpathSync.native(planning);
    project = fs.realpathSync.native(projectFolder);
  } catch {
    return 'unresolved';
  }
  if (isContainedIn(real, project)) return 'allowed';
  if (store === undefined || !path.isAbsolute(store)) return 'outside';
  try {
    return path.relative(fs.realpathSync.native(store), real) === '' ? 'allowed' : 'outside';
  } catch {
    return 'outside';
  }
}

/** Whether two paths name one folder that is there. */
function isSameFolder(a: string, b: string): boolean {
  try {
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return false;
  }
}

/**
 * #7948: the configured store when the `.planning` of one of these project folders links to it, so that a setting
 * that no link uses gives a file argument no access.
 */
function linkedStore(projectFolders: string[], store: string | undefined): string | undefined {
  return projectFolders.some(
    (folder) => planningStoreState(folder, undefined) === 'outside' && planningStoreState(folder, store) === 'allowed',
  ) ? store : undefined;
}

/**
 * Dispatch-edge confinement (#6146): resolve a tool path against the server cwd and
 * return it only if it stays inside `<cwd>/.planning`; the filesystem state adapter
 * enforces the same boundary again, so neither layer can drift. Fixed rejection text
 * only: the helper's own message would disclose the resolved path and the real root.
 */
function statePathOrNull(cwd: string, p: string): string | null {
  const abs = path.resolve(cwd, p);
  // #7948: by the spelling of the disk, so a path that spells a folder in another letter case is the same path.
  const inside = validatePath(abs, path.join(cwd, '.planning'), { allowAbsolute: true, realpath: realPathOnDisk });
  return inside.safe ? abs : null;
}

function callTool(name: string, args: unknown, ctx: McpContext): { content: Array<{ type: string; text: string }>; isError?: boolean } {
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const cwd = asString(ctx.cwd) || process.cwd();
  // `projectFolder` is the folder whose `.planning` the tool is about to use.
  const storeRefusal = (projectFolder: () => string) => {
    let state: PlanningStoreState;
    try {
      state = planningStoreState(projectFolder(), ctx.planningStore);
    } catch {
      state = 'unresolved';
    }
    if (state === 'allowed') return null;
    const text = state === 'outside' ? PLANNING_STORE_REFUSED : PLANNING_ENTRY_UNRESOLVED;
    return { isError: true, content: [{ type: 'text', text }] };
  };
  try {
    if (name === 'gsd_invoke_command') {
      const family = asString(a.family);
      const subcommand = asString(a.subcommand);
      if (!family) {
        return { isError: true, content: [{ type: 'text', text: 'gsd_invoke_command requires a non-empty string "family".' }] };
      }
      if (a.subcommand !== undefined && subcommand === null) {
        return { isError: true, content: [{ type: 'text', text: 'gsd_invoke_command requires string "subcommand" when provided.' }] };
      }
      // #7948: a finite number is read as its text. Each other type stays, for the policy to refuse.
      const given = Array.isArray(a.args)
        ? a.args.map((arg: unknown) => (typeof arg === 'number' && Number.isFinite(arg) ? String(arg) : arg))
        : a.args;
      // #7949: the folder flags are read first, and `--project-dir` is written back with the absolute path.
      const named = readCallFolder(family, subcommand, Array.isArray(given) ? given.map(String) : [], cwd);
      if ('refusal' in named) return { isError: true, content: [{ type: 'text', text: named.refusal }] };
      // The command line finds its own project folder, above `cwd` or in the main checkout.
      const server = resolveProjectContext(cwd);
      const root = server.projectRoot;
      // A linked worktree with no `.planning` uses the one of the main checkout: both are folders of the project.
      const checkout = server.provenance.source === 'main-checkout' ? server.worktreeRoot : undefined;
      const call = resolveMcpCommand({
        family,
        subcommand: a.subcommand,
        // Args that are not a list of strings go on as given, and the policy refuses them.
        args: given === undefined || (Array.isArray(given) && given.every((arg) => typeof arg === 'string'))
          ? named.words
          : given,
        root,
        cwd,
        checkout,
        store: (folder) => linkedStore([root, resolveProjectContext(folder).projectRoot], ctx.planningStore),
      });
      if (!call.ok) {
        // A store that is not permitted comes first, because its refusal names the setting that corrects the problem.
        // Only for the folder of the server: the answer tells a client nothing about another folder that the call names.
        const store = named.folder === null || isSameFolder(named.folder, root) ? storeRefusal(() => root) : null;
        if (store) return store;
        // With no answer from git, `root` is only the start folder, so a named main checkout reads as outside it. The
        // message then names that cause too.
        const unknown = named.folder !== null && !isContainedIn(named.folder, root)
          && server.provenance.degraded && server.provenance.source === 'none' && gitCanMoveProjectFolder(cwd);
        return { isError: true, content: [{ type: 'text', text: unknown ? `${call.reason} ${PROJECT_FOLDER_UNKNOWN}` : call.reason }] };
      }
      const context = resolveProjectContext(call.cwd, { explicit: call.projectDir });
      // With no answer from git, `projectRoot` is only the start folder: in a linked worktree the command can find
      // another one. An unclear `.git` entry counts as one.
      if (context.provenance.degraded && context.provenance.source === 'none' && gitCanMoveProjectFolder(cwd)) {
        return { isError: true, content: [{ type: 'text', text: PROJECT_FOLDER_UNKNOWN }] };
      }
      const refused = storeRefusal(() => context.projectRoot);
      if (refused) return refused;
      const held = commandSettingRefusal(call, context.projectRoot);
      if (held) return { isError: true, content: [{ type: 'text', text: held }] };
      const res = dispatchGsdCommand({
        family: call.family, subcommand: call.subcommand, args: call.args, cwd: call.cwd, env: { [MCP_CALL_ENV]: '1' },
      });
      if (!res.ok) {
        return { isError: true, content: [{ type: 'text', text: res.stderr || res.stdout || `dispatch failed (exit ${res.code})` }] };
      }
      return { content: [{ type: 'text', text: res.stdout }] };
    }
    if (name === 'gsd_read_state') {
      const p = asString(a.path);
      if (!p) return { isError: true, content: [{ type: 'text', text: 'gsd_read_state requires string "path".' }] };
      const refused = storeRefusal(() => cwd);
      if (refused) return refused;
      const target = statePathOrNull(cwd, p);
      if (!target) return { isError: true, content: [{ type: 'text', text: STATE_PATH_REJECTED }] };
      const io = stateIo.createStateIO({ io: 'filesystem' }, { root: path.join(cwd, '.planning') });
      return { content: [{ type: 'text', text: io.read(target) }] };
    }
    if (name === 'gsd_write_state') {
      const p = asString(a.path);
      const content = asString(a.content);
      if (!p || content === null) return { isError: true, content: [{ type: 'text', text: 'gsd_write_state requires string "path" and "content".' }] };
      const refused = storeRefusal(() => cwd);
      if (refused) return refused;
      const target = statePathOrNull(cwd, p);
      if (!target) return { isError: true, content: [{ type: 'text', text: STATE_PATH_REJECTED }] };
      const held = configWriteRefusal(target, path.join(cwd, '.planning'));
      if (held) return { isError: true, content: [{ type: 'text', text: held }] };
      const io = stateIo.createStateIO({ io: 'filesystem' }, { root: path.join(cwd, '.planning') });
      io.write(target, content);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, path: p }) }] };
    }
    return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  } catch (e) {
    return { isError: true, content: [{ type: 'text', text: `Tool error: ${e instanceof Error ? e.message : String(e)}` }] };
  }
}

/**
 * Pure JSON-RPC handler. Takes a parsed request object + context, returns a
 * JSON-RPC response object (or null for JSON-RPC notifications — no id).
 */
export function handleMessage(request: JsonRpcRequest, ctx: McpContext = {}): Record<string, unknown> | null {
  if (!request || typeof request !== 'object') {
    return errorResponse(null, INVALID_REQUEST, 'Invalid Request: not an object.');
  }
  const id = request.id;
  // Notification (no id) → no response per JSON-RPC.
  const isNotification = id === undefined || id === null;
  const method = typeof request.method === 'string' ? request.method : '';

  let result: unknown;
  switch (method) {
    case 'initialize':
      result = {
        protocolVersion: PROTOCOL_VERSION,
        // #3072: resources/prompts declared alongside tools. Deliberately NO
        // subscribe/listChanged — nothing ever sends those notifications
        // (design row 2 / Hyrum's Law: advertising an unimplemented
        // notification is a lie a host would act on).
        capabilities: ctx.prompts === false ? { tools: {}, resources: {} } : { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: SERVER_NAME, version: resolveServerVersion() },
      };
      break;
    case 'tools/list':
      result = { tools: TOOLS };
      break;
    case 'tools/call': {
      const params = (request.params && typeof request.params === 'object' ? request.params : {}) as Record<string, unknown>;
      const toolName = asString(params.name);
      if (!toolName) return errorResponse(id, INVALID_PARAMS, 'tools/call requires string "name".');
      result = callTool(toolName, params.arguments, ctx);
      break;
    }
    case 'resources/list': {
      const params = (request.params && typeof request.params === 'object' ? request.params : {}) as Record<string, unknown>;
      try {
        const cursor = typeof params.cursor === 'string' ? params.cursor : undefined;
        const pageSize = typeof params.pageSize === 'number' ? params.pageSize : undefined;
        const page = listResources(getCatalog(), { cursor, pageSize });
        result = page.nextCursor === undefined
          ? { resources: page.resources.map(wireResource) }
          : { resources: page.resources.map(wireResource), nextCursor: page.nextCursor };
      } catch (e) {
        return errorResponse(id, catalogErrorCode(e), catalogErrorMessage(e));
      }
      break;
    }
    case 'resources/read': {
      const params = (request.params && typeof request.params === 'object' ? request.params : {}) as Record<string, unknown>;
      try {
        const read = readResource(getCatalog(), params.uri);
        result = { contents: [{ uri: read.uri, mimeType: read.mimeType, text: read.text }] };
      } catch (e) {
        return errorResponse(id, catalogErrorCode(e), catalogErrorMessage(e));
      }
      break;
    }
    case 'prompts/list':
      if (ctx.prompts === false) return isNotification ? null : errorResponse(id, METHOD_NOT_FOUND, 'Method not found: prompts/list.');
      result = {
        prompts: [...getCatalog().prompts.values()]
          .map(wirePrompt)
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
      };
      break;
    case 'prompts/get': {
      if (ctx.prompts === false) return isNotification ? null : errorResponse(id, METHOD_NOT_FOUND, 'Method not found: prompts/get.');
      const params = (request.params && typeof request.params === 'object' ? request.params : {}) as Record<string, unknown>;
      const name = asString(params.name);
      if (!name) return errorResponse(id, INVALID_PARAMS, 'prompts/get requires string "name".');
      try {
        result = getPrompt(getCatalog(), name, params.arguments);
      } catch (e) {
        return errorResponse(id, catalogErrorCode(e), catalogErrorMessage(e));
      }
      break;
    }
    default:
      if (isNotification) return null;
      return errorResponse(id, METHOD_NOT_FOUND, `Method not found: ${method || '(empty)'}.`);
  }
  if (isNotification) return null;
  return okResponse(id, result);
}

/**
 * Thin stdio loop over injectable streams. Reads line-delimited JSON-RPC from
 * `input`, writes responses (one JSON object + newline) to `output`. Stops when
 * input ends. Errors in handleMessage are caught and emitted as JSON-RPC error
 * responses (the loop never crashes).
 */
export async function runServer({
  input,
  output,
  ctx = {},
}: {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  ctx?: McpContext;
}): Promise<void> {
  for await (const chunk of input as AsyncIterable<Buffer>) {
    const lines = chunk.toString('utf-8').split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        output.write(JSON.stringify(errorResponse(null, PARSE_ERROR, 'Parse error.')) + '\n');
        continue;
      }
      try {
        const response = handleMessage(parsed as JsonRpcRequest, ctx);
        if (response) output.write(JSON.stringify(response) + '\n');
      } catch (e) {
        output.write(JSON.stringify(errorResponse(null, INTERNAL_ERROR, e instanceof Error ? e.message : 'Internal error.')) + '\n');
      }
    }
  }
}

// handleMessage + runServer are exported above (export function); PROTOCOL_VERSION
// + SERVER_NAME are exported above (export const).
