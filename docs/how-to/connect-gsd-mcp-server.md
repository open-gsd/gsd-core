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

### A planning store outside the project

`.planning` can be a link to a folder outside the project, for example a
planning repository of its own. The three tools use that folder only when the
server configuration names it in `GSD_MCP_PLANNING_STORE`:

```json
{
  "gsd": {
    "command": "node",
    "args": ["<CONFIG_DIR>/gsd-core/bin/gsd-mcp-server.cjs"],
    "cwd": "/abs/path/to/your/project",
    "env": { "GSD_MCP_PLANNING_STORE": "/abs/path/to/your/planning-store" }
  }
}
```

The `npx` form takes the same `env` key. An install that refreshes the entry
keeps this key.

The value must be the full path of the folder that `.planning` links to. A
relative path, a parent folder and a folder in the store do not count. Put the
setting in the server configuration, and then start the server again. OpenCode
and Kilo name the key `environment`, not `env`, as
[OpenCode / Kilo entry shape](#opencode--kilo-entry-shape) shows. If your host
uses a different key for environment variables, use that key.

The two state tools check `<cwd>/.planning`. `gsd_invoke_command` checks the
project folder that the command line finds. That folder can be above `cwd`, or
it can be the main checkout of a linked worktree.

A `gsd_invoke_command` call can name the project folder with `--project-dir` in
`args`. Then the tool checks the `.planning` folder of that project, and the
command uses that folder. Give the flag one time, before a bare `--`. A
relative path starts at `cwd`.

`gsd_invoke_command` runs each command as `gsd_run` does. Thus it does not run
the commands that need `gsd_exec`, such as `run-with-timeout`. For a write to
the store, the rules of `gsd_run` also apply, and the setting does not change
them:

- The store must hold `PROJECT.md`, `STATE.md` or `ROADMAP.md`. To start an empty
  store, write the first file with `gsd_write_state`.
- Git must not track the `.planning` link in the project.
- Git must answer when the project is in a git repository.

[Where `gsd_run` writes](../explanation/security-model.md#where-gsd_run-writes)
gives the full rules. They do not apply to `gsd_write_state`.

Without the setting, each of the three tools returns a tool error that names
the variable. The `gsd-tools` command line does not read the variable. A
`.planning` folder in the project, or a link to a folder in the project, needs
no setting.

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

For [a planning store outside the project](#a-planning-store-outside-the-project),
add this key to the `gsd` entry:

```jsonc
"environment": { "GSD_MCP_PLANNING_STORE": "/abs/path/to/your/planning-store" }
```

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

### The commands that `gsd_invoke_command` starts

The tool starts only the commands that the GSD command registry declares for
MCP. It refuses each other command with a tool error that names the command.
The table gives examples.

| The tool starts | The tool refuses |
|-----------------|------------------|
| Commands that read and change the planning files: `state`, `roadmap`, `phase`, `milestone`, `requirements`, `todo`, `frontmatter`, `config-get`, `config-set` | `capability`, `graphify`, `learnings`, `worktree`, `review-lane`, `research-store`, `claude-orchestration`, `lane-evidence`, `dispatch-*`, `git base-branch`, `commit-docs-guard`, `effort sync`, `run`, `skills-sync`, the `review` commands of a run (`review.scope`, `review.start`, `review.accept`, `review.structural-findings`, `review.fix-*`) |
| Commands that examine a project: `init` (not `init update` and the workspace commands), `verify`, `validate`, `progress`, `check` (not the gates of an execute-phase run, `check sequential-dispatch`, `check predicate` and `check prohibition-enforcement`) | `review disposition`, `todos close-phase`, workspace commands, `run-with-timeout`, `websearch`, commands that write profile or instruction files, and commands that change the GSD installation or its defaults |
| `commit`, `template`, `workstream` | `commit-to-subrepo`, `pr-subrepo` |

To run a refused command, run it with `gsd-tools` in a terminal.

The tool also refuses the `--reply-file` flag of `agent classify-failure`,
because the command removes that file. Give the reply as text.

A call must not give `--cwd`. A call must not give `--run`, which names the run
of a workflow. The `--project-dir` flag must name the project
folder or a folder in it. A file or folder argument must also be in the project,
or in the planning store that the server configuration names. Do not use `..` or
`~` in a path. Text arguments, such as a commit message or a description, are not
paths. The `--default` value of `config-get` is only printed, so it is not a
path.

For `config-set` and for the choices of `config-new-project`, the setting
decides. A value of one of these settings names a file or folder, so it must be
in the project:

- `agent_skills.<name>` and `agent_skills_security.trusted_global_roots`
- `claude_md_path` and `graphify.graph_path`
- `external_job.artifact_dir` and `hooks.secret_read_exempt`
- `planning.sub_repos`, `project_code` and
  `workflow.code_review_depth_overrides`

The value of a setting that GSD does not ship must also be in the project. The
value of each other setting is text. To set a path outside the project, run
`gsd-tools config-set` in a terminal.

A value of a text setting of the `git.` section must not start with `-`, also
after blanks, and must not hold a control character. This applies to each entry
of `git.protected_branches`.

A linked worktree with its own `.planning` folder is a project of its own. A call
from that worktree cannot name the main checkout with `--project-dir`.

Some settings hold a command. The MCP tools do not add, change or remove these
settings:

- `workflow.test_command`, `workflow.build_command`,
  `workflow.cross_ai_command`, `workflow.code_review_command` and
  `workflow.plan_bounce_script`. GSD workflows run these values.
- `autopause.guard_command`, `autopause.clear_command`,
  `autopause.claim_command` and `autopause.context_command`. The autopause hooks
  run these values. The hooks read them only from the user defaults and the
  environment, not from a project `config.json`.

A setting whose name ends in `_command`, `_script` or `_cmd` is handled in the
same way. There are two exceptions. `statusline.show_last_command` is a display
option. In a name family such as `agent_skills.<name>`, you choose the name and
GSD does not run the value.

Set a command setting with `gsd-tools config-set` in a terminal. Change each
other setting with `config-set` or `config-new-project`.

There is one exception. `workstream complete` moves the config of a workstream
to the archive, with each command setting that it holds. A new workstream with
the same name then uses the value of the root `config.json`.

- `gsd_write_state` does not write a `config.json`, in the project or in a
  workstream. It also does not write a link that can lead to one, or a file that
  has a second hard link. It also does not write a file below a folder with the
  name `config.json`.
- A command that changes settings does not write a `config.json` larger than
  1 MiB (1,048,576 bytes), because GSD does not read a larger one.
- `config-new-project` does not take choices with more than 8 objects inside each
  other.
- `frontmatter set`, `frontmatter merge`, `intel patch-meta`, `prompt-budget`,
  `uat complete-session` and `review-scope append` do not write a `config.json`.
- `from-gsd2 --force` does not replace a `config.json` that holds a command
  setting, or one that GSD cannot read.

## 4. Browse the catalog (resources and prompts)

The server also exposes GSD's own content tree as MCP resources and the
`commands/gsd/*.md` command set as MCP prompts. This is additive. The
file-copy install (the default for every runtime) is unchanged. The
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

### Composed and verbatim content

The server gives workflow resources (`gsd://workflows/…`) in **composed** form.
That is, without the `<!-- gsd:section -->` markers, exactly as the installed
files have them. It gives reference and command content **verbatim**, because
some of those documents use the marker syntax as an example.

### The catalog of the installed server

The server reads the commands from `commands/gsd` next to `gsd-core/`. When
that folder is absent, it reads the copies of the install in
`gsd-core/commands/gsd`. Thus the installed server lists the same command names
as the package server, as `gsd://commands/*` resources and as prompts.

## If something does not work

- **`gsd_invoke_command` says that the project folder of the MCP server is not
  known** — git did not answer or it gave an error. This occurs only when the
  server is in a linked worktree, or when a `.git` entry there is not clear. A
  submodule and a `--separate-git-dir` checkout are not affected. Make sure that
  git is installed and that the server can find it on `PATH`. Also run
  `git status` in that folder, which must succeed. Then try again.
- **`gsd_invoke_command` says that a call must not give `--cwd`** — remove the
  flag from the call. To name a project folder, use `--project-dir`.
- **`gsd_invoke_command` says "--run is not available from MCP."** — remove the
  flag from the call. To use the values of a run, run the command with
  `gsd-tools` in a terminal.
- **`gsd_invoke_command` gives a message about `--project-dir`** — give the flag
  in `args`, not as `family` or `subcommand`. Give it one time, with a value,
  and before a bare `--`.
- **`gsd_invoke_command` says that a command is not available from MCP, or
  that a value is outside the project** — the tool does not start that call. Run
  the command with `gsd-tools` in a terminal, or give a path in the project. See
  [The commands that `gsd_invoke_command` starts](#the-commands-that-gsd_invoke_command-starts).
- **`command not found: gsd-mcp-server`** — use one of the two forms above, or
  install the package globally first (`npm i -g @opengsd/gsd-core`).
- **`gsd_read_state` / `gsd_write_state` fail with a "state path must be inside
  .planning/" error** — the tools only reach files under `<cwd>/.planning`, where
  `cwd` is the server's working directory. Pass an absolute path under it, or a
  path relative to `cwd` such as `.planning/STATE.md`. Absolute paths elsewhere,
  `..` segments and symlinks that leave `.planning/` are rejected. An ENOENT means
  the file inside `.planning/` does not exist yet.
- **A tool says that `.planning` is a link to a folder outside the
  project** — set `GSD_MCP_PLANNING_STORE` as
  [A planning store outside the project](#a-planning-store-outside-the-project)
  shows. If the variable is set, examine its value. It must be the full path of
  the folder that `.planning` links to, and that folder must be there. Then start
  the server again.
- **A tool says that "The .planning entry of this project does not resolve to a
  folder"** — `.planning` is a link that the server cannot follow. Make sure
  that the folder is there and that the server can read it.
- **The host lists no GSD tools** — confirm that the server starts alone. Run
  `node <CONFIG_DIR>/gsd-core/bin/gsd-mcp-server.cjs`. Then send an `initialize`
  request on stdin. The server writes a `protocolVersion` response and exits on
  EOF.
- **You manage multiple projects** — register one `gsd` entry per project with a
  distinct name and `cwd`; the server is stateless across projects.

## Reference — the three tools

| Tool | Arguments | Returns |
|------|-----------|---------|
| `gsd_invoke_command` | `{family: string, subcommand?: string, args?: string[]}` — a [declared command](#the-commands-that-gsd_invoke_command-starts) | the command's stdout as text |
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
