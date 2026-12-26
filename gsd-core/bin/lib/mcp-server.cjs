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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SERVER_NAME = exports.PROTOCOL_VERSION = void 0;
exports.handleMessage = handleMessage;
exports.runServer = runServer;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const stateIo = require("./state-io.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shellCommandProjection = require("./shell-command-projection.cjs");
const { dispatchGsdCommand } = shellCommandProjection;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const security_cjs_1 = require("./security.cjs");
const mcp_catalog_cjs_1 = require("./mcp-catalog.cjs");
exports.PROTOCOL_VERSION = '2024-11-05';
exports.SERVER_NAME = 'gsd-core';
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
let cachedServerVersion;
function resolveServerVersion() {
    if (cachedServerVersion !== undefined)
        return cachedServerVersion;
    let version = '0.0.0';
    try {
        const v = node_fs_1.default.readFileSync(node_path_1.default.join(__dirname, '..', '..', 'VERSION'), 'utf8').trim();
        if (SEMVER_PREFIX.test(v))
            version = v;
    }
    catch {
        /* not an installed tree (no gsd-core/VERSION) */
    }
    if (version === '0.0.0') {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy, defensive: a top-level require would throw on a runtime root with no package.json.
            const pkg = require(node_path_1.default.join(__dirname, '..', '..', '..', 'package.json'));
            if (pkg && typeof pkg.version === 'string' && SEMVER_PREFIX.test(pkg.version))
                version = pkg.version;
        }
        catch {
            /* runtime root has no package.json */
        }
    }
    cachedServerVersion = version;
    return version;
}
// Catalog is built once per process, lazily, and cached (design "Shape" /
// Gall's Law — no watching, no invalidation; Known limits: the package is
// immutable in every install mode we ship).
let cachedCatalog;
function getCatalog() {
    if (cachedCatalog === undefined)
        cachedCatalog = (0, mcp_catalog_cjs_1.buildCatalog)();
    return cachedCatalog;
}
// JSON-RPC 2.0 error codes.
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const TOOLS = [
    {
        name: 'gsd_invoke_command',
        description: 'Invoke a GSD command via the command-routing hub (interface point 1).',
        inputSchema: {
            type: 'object',
            properties: {
                family: { type: 'string', description: 'Command family (e.g. "query", "state", "phase").' },
                subcommand: { type: 'string', description: 'Subcommand name, if the command takes one. Omit or leave empty for family-only commands.' },
                args: { type: 'array', items: {}, description: 'Positional args.' },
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
function errorResponse(id, code, message, data) {
    const err = { code, message };
    if (data !== undefined)
        err.data = data;
    return { jsonrpc: '2.0', id, error: err };
}
function okResponse(id, result) {
    return { jsonrpc: '2.0', id, result };
}
function asString(v) {
    return typeof v === 'string' ? v : null;
}
/** Extract the {@link REASON} carried by a `CatalogError`, if any (see `mcp-catalog.cts`). */
function catalogErrorReason(err) {
    const reason = err && typeof err === 'object' ? err.reason : undefined;
    return typeof reason === 'string' ? reason : undefined;
}
function catalogErrorMessage(err) {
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
function catalogErrorCode(err) {
    return catalogErrorReason(err) === mcp_catalog_cjs_1.REASON.READ_FAILED ? INTERNAL_ERROR : INVALID_PARAMS;
}
function wireResource(entry) {
    return { uri: entry.uri, name: entry.name, title: entry.title, description: entry.description, mimeType: entry.mimeType };
}
function wirePrompt(entry) {
    return { name: entry.name, title: entry.title, description: entry.description };
}
const STATE_PATH_REJECTED = 'state path must be inside .planning/';
/**
 * Dispatch-edge confinement (#6146): resolve a tool path against the server cwd and
 * return it only if it stays inside `<cwd>/.planning`; the filesystem state adapter
 * enforces the same boundary again, so neither layer can drift. Fixed rejection text
 * only: the helper's own message would disclose the resolved path and the real root.
 */
function statePathOrNull(cwd, p) {
    const abs = node_path_1.default.resolve(cwd, p);
    return (0, security_cjs_1.tryWithinRoot)(abs, node_path_1.default.join(cwd, '.planning'), security_cjs_1.PathAcceptance.AbsoluteInsideRoot) === null ? null : abs;
}
function callTool(name, args, ctx) {
    const a = (args && typeof args === 'object' ? args : {});
    const cwd = asString(ctx.cwd) || process.cwd();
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
            const res = dispatchGsdCommand({ family, subcommand: subcommand ?? undefined, args: Array.isArray(a.args) ? a.args : [], cwd });
            if (!res.ok) {
                return { isError: true, content: [{ type: 'text', text: res.stderr || res.stdout || `dispatch failed (exit ${res.code})` }] };
            }
            return { content: [{ type: 'text', text: res.stdout }] };
        }
        if (name === 'gsd_read_state') {
            const p = asString(a.path);
            if (!p)
                return { isError: true, content: [{ type: 'text', text: 'gsd_read_state requires string "path".' }] };
            const target = statePathOrNull(cwd, p);
            if (!target)
                return { isError: true, content: [{ type: 'text', text: STATE_PATH_REJECTED }] };
            const io = stateIo.createStateIO({ io: 'filesystem' }, { root: node_path_1.default.join(cwd, '.planning') });
            return { content: [{ type: 'text', text: io.read(target) }] };
        }
        if (name === 'gsd_write_state') {
            const p = asString(a.path);
            const content = asString(a.content);
            if (!p || content === null)
                return { isError: true, content: [{ type: 'text', text: 'gsd_write_state requires string "path" and "content".' }] };
            const target = statePathOrNull(cwd, p);
            if (!target)
                return { isError: true, content: [{ type: 'text', text: STATE_PATH_REJECTED }] };
            const io = stateIo.createStateIO({ io: 'filesystem' }, { root: node_path_1.default.join(cwd, '.planning') });
            io.write(target, content);
            return { content: [{ type: 'text', text: JSON.stringify({ ok: true, path: p }) }] };
        }
        return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
    }
    catch (e) {
        return { isError: true, content: [{ type: 'text', text: `Tool error: ${e instanceof Error ? e.message : String(e)}` }] };
    }
}
/**
 * Pure JSON-RPC handler. Takes a parsed request object + context, returns a
 * JSON-RPC response object (or null for JSON-RPC notifications — no id).
 */
function handleMessage(request, ctx = {}) {
    if (!request || typeof request !== 'object') {
        return errorResponse(null, INVALID_REQUEST, 'Invalid Request: not an object.');
    }
    const id = request.id;
    // Notification (no id) → no response per JSON-RPC.
    const isNotification = id === undefined || id === null;
    const method = typeof request.method === 'string' ? request.method : '';
    let result;
    switch (method) {
        case 'initialize':
            result = {
                protocolVersion: exports.PROTOCOL_VERSION,
                // #3072: resources/prompts declared alongside tools. Deliberately NO
                // subscribe/listChanged — nothing ever sends those notifications
                // (design row 2 / Hyrum's Law: advertising an unimplemented
                // notification is a lie a host would act on).
                capabilities: ctx.prompts === false ? { tools: {}, resources: {} } : { tools: {}, resources: {}, prompts: {} },
                serverInfo: { name: exports.SERVER_NAME, version: resolveServerVersion() },
            };
            break;
        case 'tools/list':
            result = { tools: TOOLS };
            break;
        case 'tools/call': {
            const params = (request.params && typeof request.params === 'object' ? request.params : {});
            const toolName = asString(params.name);
            if (!toolName)
                return errorResponse(id, INVALID_PARAMS, 'tools/call requires string "name".');
            result = callTool(toolName, params.arguments, ctx);
            break;
        }
        case 'resources/list': {
            const params = (request.params && typeof request.params === 'object' ? request.params : {});
            try {
                const cursor = typeof params.cursor === 'string' ? params.cursor : undefined;
                const pageSize = typeof params.pageSize === 'number' ? params.pageSize : undefined;
                const page = (0, mcp_catalog_cjs_1.listResources)(getCatalog(), { cursor, pageSize });
                result = page.nextCursor === undefined
                    ? { resources: page.resources.map(wireResource) }
                    : { resources: page.resources.map(wireResource), nextCursor: page.nextCursor };
            }
            catch (e) {
                return errorResponse(id, catalogErrorCode(e), catalogErrorMessage(e));
            }
            break;
        }
        case 'resources/read': {
            const params = (request.params && typeof request.params === 'object' ? request.params : {});
            try {
                const read = (0, mcp_catalog_cjs_1.readResource)(getCatalog(), params.uri);
                result = { contents: [{ uri: read.uri, mimeType: read.mimeType, text: read.text }] };
            }
            catch (e) {
                return errorResponse(id, catalogErrorCode(e), catalogErrorMessage(e));
            }
            break;
        }
        case 'prompts/list':
            if (ctx.prompts === false)
                return isNotification ? null : errorResponse(id, METHOD_NOT_FOUND, 'Method not found: prompts/list.');
            result = {
                prompts: [...getCatalog().prompts.values()]
                    .map(wirePrompt)
                    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
            };
            break;
        case 'prompts/get': {
            if (ctx.prompts === false)
                return isNotification ? null : errorResponse(id, METHOD_NOT_FOUND, 'Method not found: prompts/get.');
            const params = (request.params && typeof request.params === 'object' ? request.params : {});
            const name = asString(params.name);
            if (!name)
                return errorResponse(id, INVALID_PARAMS, 'prompts/get requires string "name".');
            try {
                result = (0, mcp_catalog_cjs_1.getPrompt)(getCatalog(), name, params.arguments);
            }
            catch (e) {
                return errorResponse(id, catalogErrorCode(e), catalogErrorMessage(e));
            }
            break;
        }
        default:
            if (isNotification)
                return null;
            return errorResponse(id, METHOD_NOT_FOUND, `Method not found: ${method || '(empty)'}.`);
    }
    if (isNotification)
        return null;
    return okResponse(id, result);
}
/**
 * Thin stdio loop over injectable streams. Reads line-delimited JSON-RPC from
 * `input`, writes responses (one JSON object + newline) to `output`. Stops when
 * input ends. Errors in handleMessage are caught and emitted as JSON-RPC error
 * responses (the loop never crashes).
 */
async function runServer({ input, output, ctx = {}, }) {
    for await (const chunk of input) {
        const lines = chunk.toString('utf-8').split(/\r?\n/);
        for (const line of lines) {
            if (!line.trim())
                continue;
            let parsed;
            try {
                parsed = JSON.parse(line);
            }
            catch {
                output.write(JSON.stringify(errorResponse(null, PARSE_ERROR, 'Parse error.')) + '\n');
                continue;
            }
            try {
                const response = handleMessage(parsed, ctx);
                if (response)
                    output.write(JSON.stringify(response) + '\n');
            }
            catch (e) {
                output.write(JSON.stringify(errorResponse(null, INTERNAL_ERROR, e instanceof Error ? e.message : 'Internal error.')) + '\n');
            }
        }
    }
}
