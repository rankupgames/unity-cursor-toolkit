# Unity Cursor Toolkit

[![VS Code Marketplace](https://img.shields.io/badge/VS_Code_Marketplace-Install-007ACC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=rankupgames.unity-cursor-toolkit)
[![Open VSX](https://img.shields.io/open-vsx/v/rankupgames/unity-cursor-toolkit?label=Open%20VSX)](https://open-vsx.org/extension/rankupgames/unity-cursor-toolkit)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/rankupgames/unity-cursor-toolkit?label=Open%20VSX%20Downloads)](https://open-vsx.org/extension/rankupgames/unity-cursor-toolkit)
[![CI](https://img.shields.io/github/actions/workflow/status/rankupgames/unity-cursor-toolkit/ci.yml?branch=main&label=CI)](https://github.com/rankupgames/unity-cursor-toolkit/actions)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://opensource.org/licenses/MIT)

Unity Cursor Toolkit connects VS Code, Cursor, and MCP agents to the Unity
Editor. It has two parts:

- A VS Code/Cursor extension in [`unity-cursor-toolkit/`](unity-cursor-toolkit/README.md)
  that includes a standalone MCP server.
- A Unity package, `com.rankupgames.unity-cursor-toolkit`, in
  [`Packages/`](Packages/com.rankupgames.unity-cursor-toolkit/).

The package declares Unity 2019.4 or later. The verified Windows baseline is
Unity 6000.3.9f1. See the [capability matrix](docs/CAPABILITY_MATRIX.md) for
feature-specific support.

This project is not affiliated with or endorsed by Unity Technologies. Unity is a
trademark of Unity Technologies or its affiliates.

## Install

1. Install the extension from the
   [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=rankupgames.unity-cursor-toolkit)
   or [Open VSX](https://open-vsx.org/extension/rankupgames/unity-cursor-toolkit).
   To install manually, download a VSIX from [GitHub Releases](https://github.com/rankupgames/unity-cursor-toolkit/releases)
   and run **Extensions: Install from VSIX**.
   Published builds can be older than this source.
2. Add the Unity package. Use OpenUPM:

   ```bash
   openupm add com.rankupgames.unity-cursor-toolkit
   ```

   Or, in **Window > Package Manager > + > Add package from git URL**:

   ```text
   https://github.com/rankupgames/unity-cursor-toolkit.git?path=Packages/com.rankupgames.unity-cursor-toolkit
   ```

## Connect

1. Open the Unity project in Unity, and open the same folder in VS Code or Cursor.
2. Click **Unity Attach** in the status bar, or run
   **Unity Toolkit: Start/Attach to Project**.

The extension scans ports 55500-55504 and attaches only to a Unity package that
answers the toolkit handshake. If Unity runs an older package, update the package.

To connect an MCP agent, build the server and copy a client config:

```bash
cd unity-cursor-toolkit
npm ci
npm run compile
npm run mcp:serve
```

Run **Unity Toolkit: Copy MCP Client Config**, or follow
[MCP client setup](docs/MCP_CLIENTS.md) for Cursor, Claude Code, VS Code Copilot,
and Zed. Set `UNITY_CURSOR_TOOLKIT_MCP_READ_ONLY=1` to block mutating tools, and
pass `dryRun: true` to preview a mutation.

## Features

Extension:

| Feature | What it does |
| --- | --- |
| Live console | Streams Unity logs with filters, search, workspace-safe stack-trace links, copy, export, and send to AI chat. |
| Hot reload | Refreshes Unity on save. On Mono, IL patching updates method bodies in Play Mode. |
| Play Mode control | Enter, exit, pause, and step one frame from the editor. |
| Hierarchy view | Shows and focuses the Unity scene hierarchy in the sidebar. |
| Mono debugger | Attaches to the Unity Editor or a Development Player. |
| `.meta` handling | Hides `.meta` files and resolves them on request. |
| Unity CLI Doctor | Checks the standalone Unity CLI and reports its version. |
| Offline sessions | Reads saved profiler and console captures while Unity is closed. |

MCP server: console, project, scene, asset, screenshot, profiler, context index,
test, and runtime command tools. See the [AI agent guide](docs/AI_AGENTS.md).

Unity package, under **Tools > Unity Cursor Toolkit**:

| Feature | What it does |
| --- | --- |
| Game Flow | Runs project-registered `flow.*` commands and destinations. See [game commands](docs/GAME_COMMANDS.md). |
| Play session recorder | Opt-in capture of Play sessions, errors, and world snapshots. See [play sessions](docs/PLAY_SESSIONS.md). |
| Static Capture | Compares fingerprints for selected project assemblies across Play Mode transitions. See [play sessions](docs/PLAY_SESSIONS.md#static-field-capture). |
| Spotlight | Search palette in the Editor. |
| Copy Console Logs | Copies profiler and console context, and saves a PNG of the Editor window. |
| Documentation previews | Shows Markdown, Obsidian Canvas, and Excalidraw files in the Inspector. See [documentation previews](docs/DOCUMENTATION_PREVIEWS.md). |
| Unity-Unterm | Terminal and code editor windows. Requires Unity 6000.3 or later on macOS or Windows. |

## Offline sessions

After `npm run compile`, run from `unity-cursor-toolkit/`:

```bash
npm run --silent sessions -- list --project "<Unity project>"
npm run --silent sessions -- read --project "<Unity project>" --id "<session ID>"
npm run --silent sessions -- console --project "<Unity project>" --id "<session ID>"
```

The CLI reads files only and never starts Unity. Output is JSON; failures exit
with code 1 and a JSON error on stderr. The default scope is `saved`; add
`--scope temp` for unsaved clipboard captures. Captures can contain private logs
and paths, and the CLI does not redact them.

Compare two saved captures:

```bash
npm run --silent sessions -- compare --project "<Unity project>" --id "<before ID>" --other-id "<after ID>"
```

It reads two saved captures. Add `--other-project` when the after capture
is in another project. It reports sample count, minimum, maximum, and average for
each side, plus the change in average. Frame timings are in milliseconds.
Missing measurements have null values and no change. Unity records zero for
unavailable GPU timings, so the report excludes those samples. Captures whose raw
samples disagree with their stored summary return `invalid_artifact`.

## Documentation

- [Documentation index](docs/README.md)
- [Extension README](unity-cursor-toolkit/README.md): settings, commands, and packaging
- [Roadmap](docs/ROADMAP.md) and [Unity landscape research](docs/UNITY_LANDSCAPE.md)
- [llms.txt](llms.txt) for agents

## Development

Run from `unity-cursor-toolkit/`:

```bash
npm ci
npm run validate
```

`npm run validate` is the local and CI gate. See [build and release](docs/CI.md)
for CI, release approval, and other local checks, and
[CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) for contribution
rules.

[CHANGELOG.md](CHANGELOG.md) records changes. Report vulnerabilities through
[SECURITY.md](SECURITY.md).

## License

MIT. Copyright (c) 2025 Rank Up Games LLC. See
[LICENSE](unity-cursor-toolkit/LICENSE).
