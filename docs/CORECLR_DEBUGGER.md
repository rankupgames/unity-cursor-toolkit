# CoreCLR Debugger

CoreCLR debugging uses [DNCDbg](https://github.com/viewizard/dncdbg) v1.3.0 (MIT,
source `7b4e1600b1f20aaff71c0f204a2ccafec8766f7b`). The VSIX contains no debugger
binary. On first use, the toolkit downloads the release archive for the current
platform, checks its SHA-256 and the SHA-256 of each extracted file, and caches it.

## Editor Attach

Connect the toolkit to the Unity project, select Debug code optimization in Unity,
then run **Attach Debugger** or choose **Attach to Unity Editor (CoreCLR)** in
Run and Debug. The toolkit uses the Editor PID from the connected project's
handshake. If the package does not supply a PID, update the package and reconnect.

Editor attach, breakpoints, locals, stepping, detach, and normal shutdown were
verified with DNCDbg v1.3.0 on Windows x64 Unity `7000.0.0a16` (`0745a91df592`).
Other Editors and hosts are untested for Unity attach. The table below describes
debugger archive availability. [Editor adapter proof](../experiments/coreclr-debug-probe/README.md)

## Development Player Attach

Build a local Windows x64 CoreCLR player with **Development Build** and **Script
Debugging** enabled. Start the player, choose **Attach to Unity Player (CoreCLR)**
in Run and Debug, and select the player `.exe`. You can save the executable or
build directory as `playerPath` in `launch.json`. For multiple running instances,
the toolkit reports the PID, executable path, start time, and build GUID for each
match. Set `processId` to the instance you want.

The toolkit checks the selected build's Development player variant and script
debugging flag, then verifies the PID and start time again just before attach.
The native fixture used Unity `7000.0.0a16`, CoreCLR `10.0.10`, `StandaloneWindows64`,
and `Development|AllowDebugging`. Other player configurations and platforms are
untested. [Native fixture and results](../experiments/coreclr-debug-probe/README.md)

The pinned URLs and digests are in
`unity-cursor-toolkit/src/debug/coreclrDebugger.json`.

| Platform | Release asset |
| --- | --- |
| Windows x64 | `dncdbg-1.3.0-windows-x64.zip` |
| Windows arm64 | `dncdbg-1.3.0-windows-arm64.zip` |
| macOS x64 | `dncdbg-1.3.0-macos-x64.zip` |
| macOS arm64 | `dncdbg-1.3.0-macos-arm64.zip` |
| Linux x64 (glibc) | `dncdbg-1.3.0-linux-x64.tar.gz` |
| Linux arm64 (glibc) | `dncdbg-1.3.0-linux-arm64.tar.gz` |

Other platforms fail with `debugger_platform_unsupported`. Use the manual path
on those platforms.

## Settings

| Setting | Default | Effect |
| --- | --- | --- |
| `unityCursorToolkit.debug.coreclr.debuggerPath` | empty | Absolute path to a local `dncdbg` executable. When set, the toolkit uses it and does not download. Machine scope only. |
| `unityCursorToolkit.debug.coreclr.autoDownload` | `true` | When `false`, the toolkit uses only a verified cache entry or the manual path. |

## Cache

The cache is in the extension global storage directory:

```text
<globalStorage>/rankupgames.unity-cursor-toolkit/coreclr-debugger/dncdbg/1.3.0/<platform>/dncdbg/
```

For VS Code, `<globalStorage>` is `%APPDATA%\Code\User\globalStorage` on Windows,
`~/Library/Application Support/Code/User/globalStorage` on macOS, and
`~/.config/Code/User/globalStorage` on Linux. Cursor uses `Cursor` in place of `Code`.

The toolkit checks the file digests each time it uses a cache entry. It replaces
an entry that fails the check. To clear the cache, close the editor and delete the
`coreclr-debugger` directory.

## Manual Install

Use these steps on offline or locked-down machines:

1. Download the asset for your platform from the
   [v1.3.0 release](https://github.com/viewizard/dncdbg/releases/tag/v1.3.0).
2. Compare its SHA-256 with the `sha256` value in `coreclrDebugger.json`.
3. Extract the archive. Keep `dncdbg` and its `dbgshim` library in the same directory.
4. On macOS and Linux, make `dncdbg` executable.
5. Set `unityCursorToolkit.debug.coreclr.debuggerPath` to the absolute path of the executable.

## Errors

| Code | Cause |
| --- | --- |
| `debugger_platform_unsupported` | No pinned build for this platform. |
| `debugger_path_invalid` | The manual path is not absolute, does not exist, is not a file, or is not executable. |
| `debugger_download_disabled` | No verified cache entry and `autoDownload` is `false`. |
| `debugger_download_failed` | Network error, HTTP error, timeout, or oversized download. |
| `debugger_checksum_mismatch` | The archive or an extracted file does not match its pinned digest. Nothing is cached. |
| `debugger_archive_invalid` | The archive cannot be read or a required file is missing. |
| `debugger_manifest_invalid` | The committed manifest is malformed. |
| `debugger_cache_failed` | The cache directory cannot be written. |
