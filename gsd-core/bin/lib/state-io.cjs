/**
 * State IO seam (ADR-1239 Phase C-1, AC4 / #1680).
 *
 * Abstracts `.planning/` + config IO behind the negotiated `stateIO` axis
 * (host-integration.cts):
 *
 *   - `filesystem`           — most hosts: reads/writes under `.planning/` +
 *                              `configHome`. TODAY's behavior. Delegates to fs.
 *   - `sandboxed-storage`    — VS Code web (no arbitrary FS). Seam: a
 *                              host-supplied backend; fail-closed until Phase 5.
 *   - `session-log-append`   — pi (JSONL session log). Seam: host-supplied
 *                              backend; fail-closed until Phase 5.
 *
 * `filesystem` is the default and reproduces today's IO byte-for-behavior
 * (planning-workspace.cts keeps routing its fs ops; this seam is the
 * abstraction a non-filesystem host swaps in). `configHome` write-confinement
 * (ADR-1239 Phase B / #1679) applies to the filesystem path.
 *
 * Minimal seam: the host-backend protocol is fixed when a real non-filesystem
 * host lands (Phase 5 / #1682).
 */
'use strict';
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createStateIO = createStateIO;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const security_cjs_1 = require("./security.cjs");
function createStateIO({ io }, options = {}) {
    if (io !== 'filesystem' && io !== 'sandboxed-storage' && io !== 'session-log-append') {
        throw new TypeError(`createStateIO: io must be 'filesystem' | 'sandboxed-storage' | 'session-log-append' (got ${JSON.stringify(io)})`);
    }
    if (io === 'filesystem') {
        // fs delegation confined to `root` (#6146): fail closed without one.
        const root = options.root;
        if (typeof root !== 'string' || root === '') {
            throw new TypeError("createStateIO: io 'filesystem' requires a non-empty options.root");
        }
        // Absolute paths only: a relative path would otherwise resolve silently
        // against `root`, while the MCP dispatch resolves it against the cwd.
        const confine = (path) => {
            if (!node_path_1.default.isAbsolute(path)) {
                throw new TypeError(`state path must be absolute (got ${JSON.stringify(path)})`);
            }
            try {
                return (0, security_cjs_1.assertWithinRoot)(path, root, 'state path', security_cjs_1.PathAcceptance.AbsoluteInsideRoot);
            }
            catch {
                // Fixed text: the helper's message carries the resolved escaping path and the
                // real root, an existence/realpath oracle for an untrusted MCP client.
                throw new Error(`state path must be inside ${node_path_1.default.basename(root)}/`);
            }
        };
        return Object.freeze({
            io: 'filesystem',
            read(path) { return node_fs_1.default.readFileSync(confine(path), 'utf-8'); },
            write(path, content) { node_fs_1.default.writeFileSync(confine(path), content, 'utf-8'); },
        });
    }
    // sandboxed-storage / session-log-append: host backend, fail-closed until bound.
    const backend = options.backend;
    const unbound = () => {
        throw new Error(`${io} stateIO: no host backend bound — non-filesystem state requires a backend (Phase 5 wires the concrete host).`);
    };
    if (!backend || typeof backend.read !== 'function' || typeof backend.write !== 'function') {
        return Object.freeze({ io, read: unbound, write: unbound });
    }
    return Object.freeze({
        io,
        read(path) { return backend.read(path); },
        write(path, content) { backend.write(path, content); },
    });
}
