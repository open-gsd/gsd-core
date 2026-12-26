"use strict";
/**
 * Claude Settings Sources Module (#4747, #6208).
 *
 * Reads the Claude Code settings files that carry host-owned switches GSD must
 * observe: the workflow kill switches (#4747) and the session `advisorModel`
 * (#6208). Returns the four settings layers in precedence order, highest first:
 * managed, projectLocal, project, user. No subprocesses; never throws. The layer
 * names and their order are owned by `configLoader.claudeSettingsLayers` (#6032);
 * this module only reads each layer and reports its status.
 */
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.CLAUDE_SETTINGS_SCOPES = void 0;
exports.managedSettingsDir = managedSettingsDir;
exports.readClaudeSettingsSources = readClaudeSettingsSources;
exports.isClaudeEnvFlagSet = isClaudeEnvFlagSet;
exports.resolveClaudeSettingsSources = resolveClaudeSettingsSources;
const node_fs_1 = __importDefault(require("node:fs"));
const node_os_1 = __importDefault(require("node:os"));
const node_path_1 = __importDefault(require("node:path"));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6208: config-loader.cjs is an export= CommonJS module
const configLoader = require("./config-loader.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports -- #6208: shell-command-projection.cjs is an export= CommonJS module
const shellProjection = require("./shell-command-projection.cjs");
const project_context_cjs_1 = require("./project-context.cjs");
/**
 * Documented managed-settings directory per platform (#4747;
 * code.claude.com/docs/en/managed-settings). Any non-darwin, non-win32 platform
 * uses the Linux/WSL path.
 */
function managedSettingsDir(platform) {
    if (platform === 'darwin')
        return '/Library/Application Support/ClaudeCode';
    if (platform === 'win32')
        return ['C:', 'Program Files', 'ClaudeCode'].join(node_path_1.default.win32.sep);
    return '/etc/claude-code';
}
/** The four settings layers in precedence order, highest first. */
exports.CLAUDE_SETTINGS_SCOPES = ['managed', 'projectLocal', 'project', 'user'];
// #4747: a repo-controlled .claude/settings*.json must not hang or exhaust the CLI.
const MAX_SETTINGS_FILE_BYTES = 1024 * 1024;
/**
 * Read one JSON settings file. Missing (ENOENT/ENOTDIR) is `absent`; any other
 * read error, invalid JSON, or a non-object root is `unreadable` (fail-closed).
 */
function readJsonObjectFile(p) {
    let text;
    try {
        const st = node_fs_1.default.statSync(p);
        if (!st.isFile() || st.size > MAX_SETTINGS_FILE_BYTES)
            return { status: 'unreadable' };
        text = node_fs_1.default.readFileSync(p, 'utf8');
    }
    catch (e) {
        const code = e?.code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? { status: 'absent' } : { status: 'unreadable' };
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return { status: 'unreadable' };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { status: 'unreadable' };
    }
    return { status: 'ok', settings: parsed };
}
function readManagedSource(dir) {
    try {
        const base = readJsonObjectFile(node_path_1.default.join(dir, 'managed-settings.json'));
        const dropInDir = node_path_1.default.join(dir, 'managed-settings.d');
        let names = [];
        try {
            names = node_fs_1.default.readdirSync(dropInDir);
        }
        catch (e) {
            const code = e?.code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR')
                return { scope: 'managed', status: 'unreadable' };
        }
        const dropIns = names.filter((n) => !n.startsWith('.') && n.endsWith('.json')).sort()
            .map((n) => readJsonObjectFile(node_path_1.default.join(dropInDir, n)));
        if (base.status === 'unreadable' || dropIns.some((d) => d.status === 'unreadable')) {
            return { scope: 'managed', status: 'unreadable' };
        }
        const layers = [];
        if (base.status === 'ok')
            layers.push(base.settings);
        for (const d of dropIns) {
            if (d.status === 'ok')
                layers.push(d.settings);
        }
        if (layers.length === 0)
            return { scope: 'managed', status: 'absent' };
        return { scope: 'managed', status: 'ok', settings: Object.assign({}, ...layers) };
    }
    catch {
        return { scope: 'managed', status: 'unreadable' };
    }
}
/**
 * Read the Claude Code settings files used by the #4747 workflow kill switches
 * and the #6208 session-advisor detector. Returns exactly four sources,
 * precedence-ordered highest first: managed, projectLocal, project, user.
 * `--settings` and non-file managed sources are not observable. No
 * subprocesses; never throws.
 */
function readClaudeSettingsSources(opts) {
    const fileSource = (scope, p) => {
        try {
            const r = readJsonObjectFile(p);
            return r.status === 'ok' ? { scope, status: 'ok', settings: r.settings } : { scope, status: r.status };
        }
        catch {
            return { scope, status: 'unreadable' };
        }
    };
    const managedDir = opts.managedDir ?? managedSettingsDir(opts.platform ?? process.platform);
    const configDir = opts.env ? shellProjection.envGet(opts.env, 'CLAUDE_CONFIG_DIR') : undefined;
    let userDir = null;
    if (typeof configDir === 'string' && configDir.length > 0) {
        userDir = configDir;
    }
    else if (typeof opts.homedir === 'string' && opts.homedir.length > 0) {
        userDir = node_path_1.default.join(opts.homedir, '.claude');
    }
    // The loader names the layers and their order (#6032); this reads each one and reports its status.
    const projectCtx = opts.ctx ?? (0, project_context_cjs_1.resolveProjectContext)(opts.cwd, { explicit: opts.cwd });
    const files = new Map(configLoader.claudeSettingsLayers(projectCtx, userDir).map((layer) => [layer.scope, layer.file]));
    const sourceFor = (scope) => {
        const file = files.get(scope);
        return file === undefined ? { scope, status: 'unreadable' } : fileSource(scope, file);
    };
    return [readManagedSource(managedDir), sourceFor('projectLocal'), sourceFor('project'), sourceFor('user')];
}
/**
 * The truthiness rule Claude Code's `CLAUDE_CODE_DISABLE_*` kill switches share:
 * a string that, trimmed and lower-cased, is not empty, `0` or `false`.
 */
function isClaudeEnvFlagSet(raw) {
    if (typeof raw !== 'string')
        return false;
    const v = raw.trim().toLowerCase();
    return v !== '' && v !== '0' && v !== 'false';
}
/**
 * Resolve the four Claude settings sources for a project context. `env` supplies
 * `CLAUDE_CONFIG_DIR` and the test-only managed-directory seam (`GSD_TEST_MODE`
 * plus `GSD_TEST_MANAGED_SETTINGS_DIR`); the home directory comes from
 * `os.homedir()` and the platform from `process.platform`.
 * Never throws; on any failure returns the four sources as `unreadable`.
 */
function resolveClaudeSettingsSources(ctx, env = process.env) {
    try {
        let home;
        try {
            home = node_os_1.default.homedir();
        }
        catch {
            home = undefined;
        }
        // Test-only seam so CLI tests do not read the host's real managed settings; ignored outside GSD_TEST_MODE.
        const injectedManagedDir = env['GSD_TEST_MODE'] === '1'
            ? shellProjection.envGet(env, 'GSD_TEST_MANAGED_SETTINGS_DIR')
            : undefined;
        const testManagedDir = typeof injectedManagedDir === 'string' && injectedManagedDir.length > 0 ? injectedManagedDir : undefined;
        return readClaudeSettingsSources({
            cwd: ctx.projectRoot,
            ctx,
            env,
            platform: process.platform,
            homedir: home,
            ...(testManagedDir ? { managedDir: testManagedDir } : {}),
        });
    }
    catch {
        return exports.CLAUDE_SETTINGS_SCOPES.map((scope) => ({ scope, status: 'unreadable' }));
    }
}
