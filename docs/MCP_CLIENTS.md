# MCP Client Setup

Build the extension first:

```bash
cd unity-cursor-toolkit
npm ci
npm run compile
```

The standalone MCP server path is:

```text
<repo>/unity-cursor-toolkit/out/mcp/server.js
```

The server uses the current toolkit bridge. Package metadata declares a Unity
2019.4+ baseline, but that declaration is not a per-version certification.
Unity CLI, Pipeline, CoreCLR-specific behavior, and Unity 7 are tracked in
`docs/ROADMAP.md`. Client configuration stays stable, but future
backend selection must be explicit and must report its origin; it must not
silently replace the project's declared Editor.

Inside VS Code/Cursor, run **Unity Toolkit: Copy MCP Client Config** to copy ready-to-edit snippets for Cursor, Claude Code, VS Code, and Zed.

## Tool Names and Origins

The advertised catalog uses canonical names such as `toolkit.project_info`,
`toolkit.read_console`, and `toolkit.run_tests`. Existing bare names remain
aliases with the same arguments and content. Tool definitions include
`_meta.origin`, `_meta.canonicalName`, and `_meta.aliases`; results include
`_meta.origin` and `_meta.canonicalName`. The `unity://tools/catalog` resource
lists the same metadata.

Use a canonical name to select an origin explicitly. A bare-name collision
selects the toolkit tool when present; other collisions return
`ambiguous_tool` with canonical candidates. Unknown names return
`unknown_tool` with the canonical catalog. The Pipeline provider registers
`pipeline.commands`.

Set `UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY=1` on the MCP server process. The
server checks the resolved canonical name and refuses unclassified tools
before backend calls, including requests with `dryRun: true`. Verification
covers the Toolkit router and Pipeline
provider with Editor and CLI call counters. The Assistant command refusal
is also tested at the router with an inert provider. The Toolkit does not
register a native Assistant backend.

Toolkit dry-run plans, direct-only test tools, progress tokens, and cancellation
request IDs retain their existing behavior. `batch_execute` accepts toolkit
operation names and their bare aliases, and refuses test tools or foreign-origin
operations at every nesting level before planning or forwarding.

## Editor Code Optimization

For Mono Editor breakpoints, use Debug mode. Connect to the linked Unity Editor
with **Start/Attach**, then run **Unity Toolkit: Set Code Optimization Mode**
from the command palette or the Debug group in Quick Actions.
The command reads the current mode and offers Debug and Release. The Editor attach
configuration warns when it reads a mode other than Debug. Changing the mode
recompiles and reloads scripts. Wait for Unity to reconnect before attaching.
Toolkit verifies that the connected Mono Editor matches the linked project before
adding missing entries to `.vscode/launch.json` or starting Editor attach. It
preserves comments, compounds, and configured ports. Fix a malformed file before
running the attach command again.
[Unity Code Optimization API](https://docs.unity.com/en-us/engine/6000.3/script-reference/unityeditor/compilation/compilationpipeline/codeoptimization)

The generated entries follow the project runtime. A live Editor handshake
decides first. Without one, the version in `ProjectSettings/ProjectVersion.txt`
decides: 2020-2022 and 6000.0-6000.7 select Mono, 7000.x selects CoreCLR. Any
other version, or a missing, unreadable, or malformed file, writes both sets.
Entries with an existing name are never changed.

| Runtime | Generated entries |
| --- | --- |
| Mono | `Attach to Unity Editor` and `Attach to Unity Player`, type `unityCursorToolkit.debug`, `debugPort` 56000 |
| CoreCLR | `Attach to Unity Editor (CoreCLR)`, which takes the project from the verified connection, and `Attach to Unity Player (CoreCLR)` with `target: "player"`. Both use `unity-coreclr`. |
| Undetermined | Both Editor and Player entries for each runtime |

For the validated versions and player build settings, see [CoreCLR Debugger](CORECLR_DEBUGGER.md).

Use `toolkit.editor_lifecycle` with `action: "getCodeOptimization"` to read
`mode` and `editorVersion`. Use `action: "setCodeOptimization"` with `mode`
set to `"Debug"` or `"Release"`. Preview a write with `dryRun: true`.
Read-only MCP mode allows the read and blocks the write. Editors before Unity
2020.1 return `capability_unavailable` for both actions. The mode changes and
post-reload reads were verified on Windows Unity `6000.3.9f1`.

## Pipeline Commands

Unity Pipeline is a composed first-party backend. Use `pipeline.commands`
with `action: "list"`, an absolute `projectPath`, and the exact `editorPid`.
The catalog returns command groups, descriptions, parameter schemas, and
reviewed classifications. Projects pinned to Pipeline `0.8.0-exp.1` with CLI
`1.0.0-beta.12` can discover commands and inspect local plans.

Execution requires official Pipeline `1.0.1`, CLI `1.0.0`, matching reviewed
package sources, and an exact ready Editor. Use
`UNITY_CURSOR_TOOLKIT_PIPELINE_CLI_PATH` to select the Pipeline CLI binary
when another Toolkit tool uses a different pin. Discovery and execution
verify the project, Editor version, PID, and port. Execution also checks the
first-party catalog row and its parameter schema.

Set `action: "run"` and choose an entry with `executionEligible: true`.
`editor.status`, `authoring.get_root`, and `gameobject.get_selection` take
no arguments. `asset.read_text` accepts a project `Assets/` file as `args.path`
and an optional `args["max-bytes"]` up to 65536. `gameobject.set_selection`
clears the selection with no arguments. `asset.delete` accepts a regular
`Assets/` file as `args.asset`. `authoring.set_root` accepts an existing
subfolder of `Assets/` as `args.root`. Both require `args.confirm: true`.
Use `dryRun: true` to preview the checks without contacting the Editor.
Deletion checks that the file is unchanged at the end of preflight. The
Editor then deletes by path, so avoid editing or replacing the asset while
deletion is running.

Read-only mode permits reviewed reads and a local `dryRun` preview of the
selection change. The preview names the command and makes no backend calls.
Unknown commands and unapproved policy-escape commands are refused.
If the server cannot verify an operation after dispatch, it reports
`executed: null`.
Check the same Editor before retrying. The tested execution profile is for
Unity 6.3.

Set `UNITY_CURSOR_TOOLKIT_PIPELINE_AUDIT_PATH` explicitly before any call.
The writer records a durable start and outcome with a shared invocation ID,
time, origin, action, reviewed command, classification, verified PID when
available, verified Editor version, and bounded result codes. It excludes
arguments, results, paths, host names, and credentials. The local file must
be regular, not linked, and contain only valid toolkit audit records. Use a
local disk; UNC and device paths are refused, but mapped network drives
cannot be identified from path syntax alone.

A cooperative exclusive `.lock` protects the 5 MiB cap across processes.
An unavailable, invalid, busy, or full journal refuses the call before backend
traffic; terminal-write failure also refuses the result. Records are never
rotated or deleted. A crash can leave a start record and a lock; the toolkit
does not take over that lock. File records are flushed; first creation is
not a guarantee against power loss. Preserve the journal and resolve its ownership
before recovery, or configure a new explicit audit path.

## CoreCLR Migration Tool

`coreclr_migration` is always read-only, including `action: "scan"`.
Use `action: "scan"` for JSON source findings, `action: "report"` for
Markdown content, or `action: "rules"` for the rule set and version.
The standalone server scans `UNITY_CURSOR_TOOLKIT_PROJECT_PATH`, or the
existing project-root fallback when that variable is unset. These actions never
save a report or change project files, and work without a Unity connection.

Pass `includeStatics: true` with scan/report only when loaded user static
field metadata is needed. This requires the matching connected Unity project
and current toolkit package. Unavailable or mismatched inventory returns a
typed `INVENTORY_UNAVAILABLE` error. `staticsInventory` reports fields,
cleanup attribute flags, traversal limits, counts, duration, truncation, and
reflection errors. It reads metadata without reading or changing field values.
See [the agent guide](AI_AGENTS.md#coreclr-migration-inspection) for scope and limits.

To save a report from the extension, run **Unity Toolkit: CoreCLR Migration
Scan**. It creates `CoreCLR-Migration-Report.md` at the linked project root.
MCP's report action returns the same report format in memory.

## Environment Variables

| Variable | Purpose |
|---|---|
| `UNITY_CURSOR_TOOLKIT_PROJECT_PATH` | Unity project root used for `.meta` resolution and migration source scans |
| `UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY` | Set to `1` to block mutating tools |
| `UNITY_CURSOR_TOOLKIT_PIPELINE_AUDIT_PATH` | Explicit absolute local `.jsonl` audit file; its parent must already exist |
| `UNITY_CURSOR_TOOLKIT_MCP_PORTS` | Comma-separated Unity TCP ports, default `55500,55501,55502,55503,55504` |
| `UNITY_CURSOR_TOOLKIT_UNITY_PATH` | Optional Unity executable path for `game_command` with `host: "editorBatchmode"` |

## Cursor

Create `.cursor/mcp.json` in your Unity project:

```json
{
  "mcpServers": {
    "unity-cursor-toolkit": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/unity-cursor-toolkit/out/mcp/server.js"],
      "env": {
        "UNITY_CURSOR_TOOLKIT_PROJECT_PATH": "${workspaceFolder}",
        "UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY": "0"
      }
    }
  }
}
```

## Claude Code

Project-scoped `.mcp.json`:

```json
{
  "mcpServers": {
    "unity-cursor-toolkit": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/unity-cursor-toolkit/out/mcp/server.js"],
      "env": {
        "UNITY_CURSOR_TOOLKIT_PROJECT_PATH": "${CLAUDE_PROJECT_DIR:-.}",
        "UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY": "1"
      }
    }
  }
}
```

Read-only mode is recommended for shared project configs. In read-only mode, a mutating tool must declare a boolean `dryRun` input to accept a preview. Pass `dryRun: true` to preview its normalized command.

## VS Code Copilot Agent Mode

Workspace `.vscode/mcp.json`:

```json
{
  "servers": {
    "unity-cursor-toolkit": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/unity-cursor-toolkit/out/mcp/server.js"],
      "env": {
        "UNITY_CURSOR_TOOLKIT_PROJECT_PATH": "${workspaceFolder}",
        "UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY": "0"
      },
      "sandboxEnabled": false
    }
  }
}
```

## Zed

Add a custom context server to Zed `settings.json`:

```json
{
  "context_servers": {
    "unity-cursor-toolkit": {
      "command": "node",
      "args": ["/absolute/path/to/unity-cursor-toolkit/out/mcp/server.js"],
      "env": {
        "UNITY_CURSOR_TOOLKIT_PROJECT_PATH": "/absolute/path/to/unity/project",
        "UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY": "0"
      }
    }
  }
}
```

## Verification

1. Open the Unity project in Unity and install `com.rankupgames.unity-cursor-toolkit`.
2. Confirm the Unity Editor is running.
3. Start the MCP client and list tools.
4. Call `project_info`.
5. Call `editor_validation` with `action: "status"`, then preview `action: "sync_and_compile"` with `dryRun: true` before requesting project-file synchronization and compilation.
6. Call `unity_context` with `action: "scan"` to create `.umetacontext/index.json`, then call `action: "summary"` to confirm indexed asset/object counts.
7. Call `read_console`.
8. Call `profiler_snapshot` with `action: "current"` to confirm Unity can return the current console/profiler session and compact console transcript path.
9. Call `profiler_snapshot` with `action: "readConsoleTranscript"` and the captured session id to confirm the MCP client can fetch the grouped whole-console timeline.
10. Call `game_command` with `action: "list"` to confirm runtime command discovery works when the Unity project has registered commands.
11. For safety, try `manage_gameobject` with `dryRun: true` before any real scene mutation.

The extension and standalone MCP server require the current Unity package handshake. If attach fails while Unity is running, update `com.rankupgames.unity-cursor-toolkit`; older package versions can expose a TCP port without answering the required toolkit ping.

## Unity Context Index

The `unity_context` tool builds and reads `.umetacontext/index.json` under the Unity project root. `scan` refreshes the index, while `summary`, `query`, and `read` are read-only lookups for assets, serialized objects, components, GUIDs, and references.

```json
{ "action": "scan" }
```

```json
{ "action": "query", "query": "Player", "limit": 10 }
```

```json
{ "action": "read", "nodeId": "Assets/Scenes/Sample.unity:114:123456" }
```

## Runtime Game Commands

The `game_command` tool bridges MCP clients to commands registered by the Unity project itself. Use it for deterministic gameplay workflows such as login steps, server selection, menu navigation, or mission setup.

```json
{ "action": "list" }
```

```json
{ "action": "run", "commandName": "auth.select_us_east", "args": {} }
```

```json
{ "action": "status", "runId": "<run id returned by run>" }
```

See `docs/GAME_COMMANDS.md` for the C# registration pattern and project setup checklist.

For headless discovery or non-rendering command workflows, pass `host: "editorBatchmode"`:

```json
{ "action": "list", "host": "editorBatchmode" }
```

The server resolves Unity from `UNITY_CURSOR_TOOLKIT_UNITY_PATH`, the `unityPath` argument, or the project version under `ProjectSettings/ProjectVersion.txt`.

When rebuilding the extension from source, install with `npm ci`. Dependency updates should use npm 11.14.1 or newer with `--min-release-age=7`; security fixes for packages younger than 7 days need explicit hotfix approval before changing the lockfile.

## Editor recovery

Set `UNITY_CURSOR_TOOLKIT_PROJECT_PATH` to the selected Unity project. The standalone
MCP process monitors an active compile request or a failed Editor response independently
of Unity's main thread. After verifying the selected project's existing lock owner
and executable, it sets that exact PID's `frontmost` state through macOS System Events.
It does not open an application bundle or launch an Editor. This requires the host's
Automation and Accessibility permissions. A fresh read-only `osascript` process must
then confirm that exact PID is foreground. It never replays a command.

`editor_validation` with `action: "recover"` opens a bounded recovery episode. The
monitor permits at most two focus attempts and stops on compiler errors, project/process
mismatch or its deadline. Read-only servers do not foreground applications.
`compileSucceeded` requires the matching request, compiler diagnostics and a fresh
post-reload main-thread observation. Sync-only completion and a responsive Editor do
not prove compilation.

For an explicit operational focus on Node24:

```bash
npm run unity:focus -- --project /path/to/UnityProject
```

The command reports `activated` only after verifying the foreground process. Other
results remain explicit; activation alone is not compile or bridge proof.

## Play sessions

Use `session_monitor` to opt in to start/error/end snapshots and read object/component
evidence. The selected-project journal supports event-driven standby notifications
and the `unity://sessions/events` resource. See [Play session evidence](PLAY_SESSIONS.md)
for capture timing, attribution limits, budgets and subscription commands.

### Scene object IDs

Unity 6.5 and newer return opaque `entityId` strings from scene hierarchy and GameObject create/find calls, and `componentEntityId` from component creation. Pass `entityId` to GameObject or component actions and `parentEntityId` to setParent. Keep these strings unchanged and pass them as strings in JavaScript.

Older Editors use integer `instanceId`, `parentInstanceId`, and `componentInstanceId`. A supplied string ID takes precedence. Unsupported or malformed IDs fail before mutation. Names remain available when the request supplies no ID. An unresolved parent returns an error. Omit all parent identifiers to detach.

## Unity tests

Use `list_tests` or `run_tests` with `mode: "EditMode"` or `"PlayMode"`. Optional fields are `projectPath`, `backend: "auto" | "cli" | "bridge"`, `timeoutMs` (1 to 600000; default 600000), and `filter` with literal `assembly`, `namespace`, `class`, `test`, or `category` strings. Filters combine with AND; a namespace includes its descendants. `run_tests` also accepts `dryRun`.

`list_tests` and dry runs discover leaf tests without executing them. They require the connected Editor bridge and Unity Test Framework. Read-only mode (`UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY=1` or `true`, including the extension process environment) permits discovery and blocks all test execution. The extension exposes **Unity Toolkit: List Tests** and **Unity Toolkit: Run Tests**; results go to **Unity Tests** with the selected backend and exact Editor version.

`auto` uses the matching Editor's advertised test runner. Without an available bridge, execution can select the CLI before starting. Explicit backends never switch, and failures never trigger a retry on another backend. Test tools must be called directly; batch_execute refuses them. The pinned CLI has no discovery or dry-run support and cannot preserve assembly/category filters. CLI execution requires a closed local project; a present `Temp/UnityLockfile` returns `project_locked` before any CLI spawn. A lockfile can be stale after an interrupted Editor, so close an open Editor normally, or confirm no Editor has the project open before removing the lockfile. CLI execution also requires the exact declared installed Editor, and resolved Test Framework/NUnit metadata. It performs no package installation or version substitution. Remote bridge execution requires a matching project and advertised capability; the CLI always runs on the MCP host.

Bridge execution requires a reviewed Test Framework version and its verified GUID registration contract. The supported versions are 1.4.6, 1.6.0, 1.8.0, and 1.9.0. Other versions can still advertise discovery. The bridge refuses execution when it cannot confirm that an owned run has stopped. Unity can skip NUnit teardown during cancellation. Unity 2019.4 runtime parity remains unverified.

Results include `success`, `backend`, `editorVersion`, `mode`, `runId`, `status`, exact `selection`, per-test `id/fullName/status/durationMs/message/stackTrace`, and `summary` counts and duration. Failures include `error.code/message/recovery`; native CLI failures can also report `nativeCode` and `exitCode`. Test statuses are `passed`, `failed`, `skipped`, `inconclusive`, and `not_run`. Run statuses distinguish discovery, execution, completion, failure, cancellation, timeout, and errors. Private paths and credential-like text are redacted. A CLI run containing an inconclusive test can return `tests_failed` with native `TESTS_FAILED`/exit 8 even when no leaf failed; its inconclusive status and counts remain intact. The bridge can complete that same selection with an inconclusive leaf.

MCP clients can send a standard `_meta.progressToken` on `tools/call` for bridge progress (a strictly increasing heartbeat sequence; test counts are in the message) and `notifications/cancelled` with the original JSON-RPC request ID to cancel their request. Extension progress notifications also expose Cancel. Cancellation targets only the owned CLI process or framework run. A bridge cancellation request is not completion: the provider waits for a terminal response and reports `cancellation_unconfirmed` if it cannot verify shutdown. A deadline can include an additional bounded cancellation grace period.

The CLI checks cancellation and the deadline through NUnit report validation. If
the request ends after the child exits, the result carries the interruption code
and no partial test results. Inspect an interrupted run before retrying.

Example dry run: `{"mode":"EditMode","backend":"bridge","filter":{"namespace":"Game.Tests"},"dryRun":true}`.

Progress follows the [MCP progress contract](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/schema/2025-06-18/schema.ts): notification values increase for each request token.
