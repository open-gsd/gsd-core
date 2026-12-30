# How to connect a host to the GSD companion MCP server

This guide shows you how to make a MCP-capable host (Claude Code, Codex,
OpenCode, VS Code, Antigravity CLI, Cursor, Cline, Hermes, Augment Code) drive
GSD — run GSD
commands and read/write `.planning/` state — through the companion MCP server,
with no bespoke plugin.

Once connected, three tools appear in the host alongside its others:
`gsd_invoke_command`, `gsd_read_state`, `gsd_write_state`. The server also
serves a read-only **catalog** of GSD's own content — workflows and
references as MCP resources, and the `/gsd-*` commands as MCP prompts — so a
host can browse and pull that content directly instead of shelling out to the
CLI. (For the tool contracts, see the reference section below; for *why* this
server exists and its trust model, see
[ADR-1239](../adr/1239-gsd-embeddable-orchestration-engine.md) and the
[capability trust model](../explanation/capability-trust-model.md).)

## 1. Add the server to your host's MCP config

The entry shape is the same everywhere. Only the config file and key differ by
host.

If GSD is installed for your user, start the installed server file with `node`.
`<CONFIG_DIR>` is the configuration folder of the host that holds `gsd-core/`.
Use absolute paths:

```jsonc
{
  "gsd": {
    "command": "node",
    "args": ["<CONFIG_DIR>/gsd-core/bin/gsd-mcp-server.cjs"],
    "cwd": "/abs/path/to/your/project"
  }
}
```

A global install for OpenCode, Antigravity or Augment Code writes this form of
the entry, with the absolute path of `node`.

Each install refreshes a `gsd` entry that has a form that GSD writes. It does so
also if you wrote that entry. Thus give an entry of your own another name than
`gsd`, for example `gsd-mine`. Do this for the package form and for a source
checkout. An install does not change a `gsd` entry of a different form.

If the host has no GSD install, use the package with `npx`:

```jsonc
{
  "gsd": {
    "command": "npx",
    "args": ["-y", "-p", "@opengsd/gsd-core", "gsd-mcp-server"],
    "cwd": "/abs/path/to/your/project"
  }
}
```

`npx` reads the `.npmrc` of the folder that it starts in, and it runs programs
from the `node_modules/.bin` of that folder. Thus use this form only when `cwd` is
your own project. Do not use it in a project of another person. A `--local`
install writes the `npx` form, so the same rule applies.

- **Claude Code / Codex / Cursor / Cline / Hermes** — under the host's
  `mcpServers` object (project or user config).
- **Augment Code** — under the `mcpServers` block of its own
  `settings.json` (not a standalone MCP config file, unlike Antigravity)
  — global at `~/.augment/settings.json`, project-local at
  `.augment/settings.json`. GSD's installer configures this entry
  automatically (`--augment` installs).
- **VS Code** — in the workspace MCP servers list.
- **Antigravity** — under the `mcpServers` block of its standalone
  `mcp_config.json` profile (not embedded in `settings.json`) — global at
  `~/.gemini/antigravity/mcp_config.json` (or the sibling
  `antigravity-ide`/`antigravity-cli` dir GSD resolved into), project-local at
  `.agents/mcp_config.json`. GSD's installer configures this entry
  automatically (`--antigravity` installs).
- **OpenCode** — under the `mcp` key (**not** `mcpServers`), in
  `~/.config/opencode/opencode.jsonc` (global) or `./opencode.json`
  (project). The entry shape also differs — see below.
- **Kilo Code** — an OpenCode fork; also under the `mcp` key (**not**
  `mcpServers`), in `~/.config/kilo/opencode.jsonc` (global) or
  `./opencode.json` (project). Same entry shape as OpenCode.

Set `cwd` to the project whose `.planning/` you want GSD to manage — the server
resolves state paths against it.

### OpenCode / Kilo entry shape

OpenCode (and Kilo, which shares OpenCode's config schema) use a
`type`/`command`/`timeout` entry under the `mcp` key instead of the generic
`command`/`args`/`cwd` form above:

```jsonc
{
  "mcp": {
    "gsd": {
      "type": "local",
      "command": ["node", "<CONFIG_DIR>/gsd-core/bin/gsd-mcp-server.cjs"],
      "timeout": 10000
    }
  }
}
```

Without a GSD install, the `command` list is
`["npx", "-y", "-p", "@opengsd/gsd-core", "gsd-mcp-server"]`, with the rule above.

## 2. Restart the host

On startup the host performs the MCP `initialize` handshake. The response
advertises `tools`, `resources`, and `prompts` capabilities, so the three GSD
tools become callable and the host can also list the served catalog
(resources and prompts) described below. The server never advertises
`resources.subscribe` or `listChanged` — the catalog is fixed for the life of
the server process, so there is nothing to subscribe to.

## 3. Verify

Ask the host to read an existing planning file:

```jsonc
{ "name": "gsd_read_state", "arguments": { "path": "/abs/path/to/your/project/.planning/STATE.md" } }
```

It returns the file's contents. `gsd_invoke_command` takes
`{family, subcommand?, args?}` and returns the command's stdout as text.
`family` must be a non-empty string. Omit `subcommand` (or pass an empty
string) for family-only commands such as `config-path` or `current-timestamp`:

```jsonc
{ "name": "gsd_invoke_command", "arguments": { "family": "config-path" } }
```

When supplied, `subcommand` must be a string; explicit JSON `null` is rejected
(omit the field to invoke a family-only command). Commands that require one keep
their existing CLI validation.

## 4. Browse the catalog (resources and prompts)

The server also exposes GSD's own content tree as MCP resources and the
`commands/gsd/*.md` command set as MCP prompts. This is additive: the
file-copy install (the default for every runtime) is unchanged, and the
catalog only adds a way for an MCP-capable host to read the same content
directly over the protocol.

### List and read a resource

List available resources (paginated — ask the host to follow `nextCursor`
until it is absent):

```jsonc
{ "name": "resources/list", "arguments": { "cursor": null } }
```

Each entry has a `gsd://<segment>/<relpath>` URI, where `<segment>` is
`workflows`, `references`, or `commands`, and `<relpath>` is the file's path
within that segment (for example, `gsd://workflows/plan-phase.md`,
`gsd://references/untrusted-input-boundary.md`, or
`gsd://commands/plan-phase.md`). Commands appear in both surfaces: read one as
a resource to get its raw markdown, or get it as a prompt to have the host
treat it as an invocable message. Read one by URI:

```jsonc
{ "name": "resources/read", "arguments": { "uri": "gsd://workflows/plan-phase.md" } }
```

An unknown or unrecognized URI (including any path-traversal or absolute-path
attempt) returns a JSON-RPC error rather than an empty or partial result.

### List and get a prompt

```jsonc
{ "name": "prompts/list", "arguments": {} }
```

Each entry is keyed by its bare command name — `plan-phase`, not a path. Get
one:

```jsonc
{ "name": "prompts/get", "arguments": { "name": "plan-phase" } }
```

An unknown prompt name returns a JSON-RPC error. `prompts/get` accepts an
`arguments` object but ignores it — no shipped command template takes
injected arguments today.

### Composed vs. verbatim content

Workflow resources (`gsd://workflows/…`) are served **composed** — with
`<!-- gsd:section -->` markers stripped — exactly as the installed file tree
gets them, while reference and command content is served **verbatim**, because
some reference and command docs use that marker syntax as a documented example
rather than a real marker.

### The catalog of the installed server

The server reads the commands from `commands/gsd` next to `gsd-core/`. An
install has no commands there, because its copies are in
`gsd-core/commands/gsd`. Thus the installed server lists no
`gsd://commands/*` resources and no prompts. Workflow resources, reference
resources and the three tools are available. To get the commands over MCP too,
use the package form.

## If something does not work

- **`command not found: gsd-mcp-server`** — use one of the two forms above, or
  install the package globally first (`npm i -g @opengsd/gsd-core`).
- **`gsd_read_state` / `gsd_write_state` fail with a "state path validation
  failed" error** — the tools only reach files under `<cwd>/.planning`, where
  `cwd` is the server's working directory. Pass an absolute path under it, or a
  path relative to `cwd` such as `.planning/STATE.md`. Absolute paths elsewhere,
  `..` segments and symlinks that leave `.planning/` are rejected. An ENOENT means
  the file inside `.planning/` does not exist yet.
- **The host lists no GSD tools** — confirm the server starts in isolation:
  `node <CONFIG_DIR>/gsd-core/bin/gsd-mcp-server.cjs`, then send an `initialize`
  request on stdin. It writes a `protocolVersion` response and exits on EOF.
- **You manage multiple projects** — register one `gsd` entry per project with a
  distinct name and `cwd`; the server is stateless across projects.

## Reference — the three tools

| Tool | Arguments | Returns |
|------|-----------|---------|
| `gsd_invoke_command` | `{family: string, subcommand?: string, args?: unknown[]}` | the command's stdout as text |
| `gsd_read_state` | `{path: string}` — under `<cwd>/.planning`, absolute or cwd-relative | the file contents as text |
| `gsd_write_state` | `{path: string, content: string}` — under `<cwd>/.planning`, absolute or cwd-relative | `{ok: true, path}` as JSON text |

A `gsd_write_state` whose `path` names a file called `STATE.md` holds the
STATE.md lock for the write and writes through GSD's STATE.md write seam, so
it cannot interleave with another STATE.md writer (#5120). The bytes on disk
are the seam's rather than the exact `content`: line endings become LF and
the file ends in one newline; the seam's other spacing rules (a blank line
after a heading, a list or a closing fence that text follows; blank-line runs
collapsed) apply only where the write changed the document relative to the
file it replaces, and to the whole document when the file is new. A STATE.md
held by another live writer makes the write wait for the lock (up to 30 seconds), and the server answers
no other request while it waits, since each tool call is handled
synchronously; a lock that cannot be taken returns a tool error and writes
nothing. An existing `STATE.md` that is not a regular file with a single
name (a symlink, a FIFO, a device, a socket, a directory, or a hard link) is
refused with a tool error and nothing is written, neither through it nor over
it. A symlink that leaves `.planning/` or points at nothing is refused by the
path confinement before that check. These errors name the file from
`.planning/`, never by an absolute path. A
`STATE.md` path whose directory is missing or is not a directory returns a
tool error at once, before any lock wait. The name match is case-sensitive: on a case-insensitive file system a
`path` ending in `state.md` is written without the lock and the seam, so name
it `STATE.md`. A `path` that is a link to a `STATE.md` is written the same
way as the `STATE.md` it points at. Every other `path` is written exactly as
given.

Errors from a tool are returned as MCP tool errors (`isError: true`), not as
JSON-RPC protocol errors — the host surfaces them in its normal tool-failure UX.

## Reference — the served catalog

| Method | Arguments | Returns |
|--------|-----------|---------|
| `resources/list` | `{cursor?: string}` | `{resources: [{uri, name, title, description, mimeType}], nextCursor?: string}` |
| `resources/read` | `{uri: string}` | `{contents: [{uri, mimeType, text}]}` |
| `prompts/list` | `{}` | `{prompts: [{name, title, description}]}` |
| `prompts/get` | `{name: string, arguments?: object}` | `{description, messages: [{role: "user", content: {type: "text", text}}]}` |

Errors from the catalog (unknown URI, unknown prompt name, malformed cursor,
a refused path-traversal attempt) are returned as JSON-RPC protocol errors,
not MCP tool errors — unlike the three tools above.
