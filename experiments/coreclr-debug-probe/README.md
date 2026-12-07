Private RUG-526 CoreCLR debugger experiment
==========================================

This directory ships no CoreCLR debugger, adapter, command, or configuration. A successful experiment grants no permission to ship one. It tests arithmetic source code in an agent-owned empty Unity project, without the toolkit package, graphics, or a render pipeline.

The license and support gate was checked on 2026-10-08 before attachment:

- [Pinned netcoredbg MIT license](https://github.com/Samsung/netcoredbg/blob/9744e1f051866215611b8440c638042aa2aa2f72/LICENSE): "in the Software without restriction". The license permits private use and requires retention of copyright and permission notices. The downloaded archive contains no license file; retain the pinned notice beside it. This experiment does not redistribute the binary. Source third-party notices were also inspected and retained locally; the Windows binary includes Roslyn and dbgshim components.
- [Unity's October 5 CoreCLR update](https://discussions.unity.com/t/coreclr-scripting-and-net-update-october-2026/1738338): "we do not recommend this for production use". It identifies the Unity 7 alpha as the first CoreCLR Editor and invites compatibility testing. This is an alpha compatibility experiment.
- [Unity's CoreCLR upgrade guide](https://discussions.unity.com/t/path-to-coreclr-2026-upgrade-guide/1714279): "use the System.Diagnostics.Debugger API instead". UnityEditor.Scripting.ManagedDebugger is unsupported under CoreCLR. Neither this guide nor the current update promises support for netcoredbg; this experiment must establish its compatibility.
- [netcoredbg's primary README](https://github.com/Samsung/netcoredbg/tree/9744e1f051866215611b8440c638042aa2aa2f72) documents CoreCLR, DAP, Windows x64, PID attachment, and the vscode interpreter. Its [pinned DAP implementation](https://github.com/Samsung/netcoredbg/blob/9744e1f051866215611b8440c638042aa2aa2f72/src/protocols/vscodeprotocol.cpp) confirms processId attachment and terminateDebuggee:false detachment. This is technical scope evidence, not a Unity support commitment.

Use netcoredbg release 3.2.0-1092, published 2026-06-25, source commit 9744e1f051866215611b8440c638042aa2aa2f72. Download only [the official win64 archive](https://github.com/Samsung/netcoredbg/releases/download/3.2.0-1092/netcoredbg-win64.zip). The [official release API](https://api.github.com/repos/Samsung/netcoredbg/releases/tags/3.2.0-1092) records 3,524,161 bytes and SHA-256 3c410a45fa502415203a94fcb88654af65bf8e3dac158a5527a722e7a6b9274a. Verify before extraction or execution. The inspected binary reports version 3.2.0-1 (9744e1f, Release), build date June 24 2026, Windows x64; the asset tag and binary version use different build suffixes.

Pass an existing verified download directory containing netcoredbg-win64.zip, LICENSE, and unpacked/netcoredbg/netcoredbg.exe. No download or machine path is built into the runner:

    node experiments/coreclr-debug-probe/run-debug-probe.js --unity <Unity.exe> --version 7000.0.0a16 --debugger-root <verified-directory>

Append `--debugger dncdbg` to use [DNCDbg v1.3.0](https://github.com/viewizard/dncdbg/releases/tag/v1.3.0) (MIT, source `7b4e1600b1f20aaff71c0f204a2ccafec8766f7b`). This release discovers the runtime through `RegisterForRuntimeStartup`. Keep the Windows x64 release archive, `LICENSE`, and `THIRD-PARTY-NOTICES.md` in the debugger root and extract `dncdbg.exe` and `dbgshim.dll` under `unpacked/dncdbg/`. The runner checks all three SHA-256 digests before launch and gives DNCDbg 60 seconds each for runtime startup and DAP request execution. It runs the player proof after the Editor proof passes.

Append `--observe-late-attach` to run an Editor-only diagnostic. After `configurationDone` returns `0x80004005`, the runner keeps the debugger connected and checks threads and the breakpoint after 10 seconds and, if needed, after 60 seconds. The feasibility gate still requires a passing Editor and player run.

Append `--startup-debugger-wait` to test Unity's `-wait-for-managed-debugger` argument on the Editor. The runner attaches to its own PID after the log reports the wait or CoreCLR initialization before code reload. If the Editor remains held at startup after the normal exit deadline, the runner terminates its fixture process and records a failed run.

After `npm run compile` in `unity-cursor-toolkit/`, use `--debugger dncdbg --toolkit-adapter` to run the proof through the compiled toolkit debug session, or `--toolkit-editor-adapter` for the Editor only. The full run exercises Development Player discovery and verifies the process identity again before attaching.

The runner checks Windows x64 and exact product metadata for the selected Editor. It accepts 7000.0.0a7 (`581996e1a8f7`), 7000.0.0a16 (`0745a91df592`), and 7000.0.0a23 (`44b2333ec962`). The Windows build support must include `win64_player_development_coreclr`. The runner records the target’s core library, runtime version, Unity version, process architecture, and optimization before attaching. An identity mismatch stops the attempt.

The runner creates an empty manifest and ProjectVersion file in a disposable project. It compiles the Editor and player sources in one assembly; Editor source is wrapped with UNITY_EDITOR. Commands are saved in observation.json with stable path placeholders:

    Unity.exe -batchmode -nographics -debugCodeOptimization -projectPath <disposable-project> -executeMethod UCTDebugProbe.EditorProbe.Run -logFile <editor.log>
    Unity.exe -batchmode -nographics -debugCodeOptimization -buildTarget Win64 -projectPath <disposable-project> -executeMethod UCTDebugProbe.EditorProbe.BuildPlayer -logFile <build.log>
    <disposable-project>/Build/Probe.exe -batchmode -nographics -logFile <player.log>
    netcoredbg.exe --interpreter=vscode --engineLogging=<engine.log>

The player build explicitly selects NamedBuildTarget.Standalone, ScriptingImplementation.CoreCLR, .NET Standard, StandaloneWindows64, and Development|AllowDebugging. Installed UnityEditor.xml confirms these APIs and states that script debugging requires a Development build. The Editor verifies CompilationPipeline.codeOptimization==Debug; the documented -debugCodeOptimization flag applies to this session. No user Editor preferences are changed.

The debugger uses DAP over standard input/output, with no TCP port. It receives initialize, attach with the owned target PID, setBreakpoints, configurationDone, stackTrace, scopes, variables, next, stepIn, stepOut, continue, and disconnect with terminateDebuggee:false. Primitive values seed=7, value=10, and input=20 distinguish real locals inspection from successful protocol responses. Breakpoint and step locations must match the fixture methods. After detach the target must report Debugger.IsAttached=false, a later heartbeat, and arithmetic result 25.

Only UCT_DEBUG_EVIDENCE and UCT_DEBUG_BUILD_RESULT are added to the target environment. Existing DOTNET/COMPlus diagnostic enablement variables are recorded individually, without copying the whole inherited environment. No diagnostic or JIT override is silently added.

Editor startup has a 300-second deadline. Player startup and build have 180 seconds each. The client waits 10 seconds for most DAP requests and up to 30 seconds for netcoredbg attach or 65 seconds for DNCDbg attach. The target exits normally after a stop file or 90 seconds. Paused targets must first be detached or resumed. Failure cleanup sends detach, closes debugger input, then requests normal EditorApplication.Exit/Application.Quit. If a process remains live, the runner preserves its disposable project and reports it.

Results are local under `results/unity7-<debugger>-<UTC timestamp>/`. The runner writes `observation.json`, Editor and player DAP JSONL, engine output, the build result, and sanitized Unity logs. It retains the disposable project for inspection. A pass requires both targets to demonstrate all required behaviors and exit normally and applies to the tested Editor and debugger pair.

Recorded outcome, 2026-10-08
----------------------------

Stop the dependent shipping work for this candidate pair. The corrected run is results/unity7-netcoredbg-2026-10-08T06-00-43-631Z. Editor PID 28192 and player PID 39832 both confirmed System.Private.CoreLib 10.0.0.0, runtime 10.0.10, and x64. The Editor reported Debug optimization. Build PID 43812 succeeded with zero errors, CoreCLR, StandaloneWindows64, Development|AllowDebugging. API selection used NET_Standard; the installed enum readback string is its legacy alias NET_Standard_2_0, retained verbatim in build.json.

On both targets, initialize and the attach request returned success, the requested source breakpoint remained pending, and configurationDone failed with 0x80004005. The [pinned native debugger source](https://github.com/Samsung/netcoredbg/blob/9744e1f051866215611b8440c638042aa2aa2f72/src/debugger/manageddebugger.cpp) explains the timing: RunIfReady defers native AttachToProcess until ConfigurationDone. The earlier attach response therefore does not prove a completed attachment. This trace does not identify which native startup call failed or assign the failure to Unity or netcoredbg.

Breakpoint hit, step over, step in, step out, locals inspection, and verified managed detach all failed to obtain evidence on both targets. disconnect with terminateDebuggee:false returned success and both debugger processes exited 0, but both target exit codes were 3221226324 (0xC0000354), not normal shutdown. No fixture arithmetic result, post-detach heartbeat, or frame/local values were observed. Microsoft names this exit status [STATUS_DEBUGGER_INACTIVE](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-erref/596a1078-e883-4972-9bbc-49e60bebca55), a failure involving a debug port being deleted. That label does not identify the original attach failure or prove which component caused it. Zero owned Editor/import-worker/player/debugger processes remained and the disposable project was removed. No forced termination was used.

The initial results/unity7-netcoredbg-2026-10-08T05-59-08-370Z run failed before attachment because the empty fixture had no JsonUtility module and a build DTO used the wrong error-count type. The fixture was corrected to managed JSON output and the obsolete DTO removed. This initial setup failure is not debugger compatibility evidence.

The real stdio protocol preflight passed initialize, initialized, disconnect(false), and debugger exit 0 without attaching to a target. No more attachment runs were attempted after the Editor/player native failure. Further work needs a separately reviewed diagnosis or a supported candidate combination. This issue ships no CoreCLR debugging and grants no permission to ship it.

Recorded outcome, 2026-12-06
----------------------------

The Windows x64 follow-up used Unity `7000.0.0a16` (`0745a91df592`) and the same verified Samsung `3.2.0-1092` release. The Editor and a `Development|AllowDebugging` Win64 player both reported CoreCLR `10.0.10`. Both DAP sessions failed at `configurationDone` with `0x80004005`. The debugger exited normally in each case. Both Unity targets exited with `0xC0000354`, and no owned processes remained. The run did not reach breakpoints, stepping, locals, or verified detach. [Unity a16 release notes](https://unity.com/releases/editor/alpha/7000.0.0a16) · [Samsung release](https://github.com/Samsung/netcoredbg/releases/tag/3.2.0-1092)

The same debugger on the same host attached to disposable standard .NET `10.0.10` and `10.0.11` console processes, enumerated threads, and detached. Both targets and the debugger exited with code 0. That verifies the debugger can attach to ordinary .NET on this host. The cause of the Unity attach failure remains undetermined. [Microsoft .NET 10 release metadata](https://builds.dotnet.microsoft.com/dotnet/release-metadata/10.0/releases.json)

Unity `7000.0.0a23` (`44b2333ec962`) reproduced the result on Windows x64 with the same netcoredbg release. The signed Editor and the `Development|AllowDebugging` Win64 player both reported CoreCLR `10.0.10`. The player build succeeded with zero errors. Both debugger sessions returned `0x80004005` at `configurationDone`. Both targets exited with `0xC0000354`, and the debugger processes exited with code 0. Neither session reached a breakpoint or verified detach. [Unity a23 release notes](https://unity.com/releases/editor/alpha/7000.0.0a23)

Editor diagnostics, 2026-12-07
-------------------------------

Windows x64 Unity `7000.0.0a16` (`0745a91df592`) and netcoredbg `3.2.0-1092` still returned `0x80004005` at `configurationDone`. With `--observe-late-attach`, no attach events arrived during the 60-second window. The debugger refused both thread requests, and the breakpoint stayed pending. [Late-attach observation](results/unity7-netcoredbg-2026-12-07T08-44-20-436Z/observation.json)

With `--startup-debugger-wait`, the Editor reached CoreCLR initialization before code reload and did not log the expected PID marker. A run that waited for the marker timed out before starting the debugger. The rerun requested attachment at the logged CoreCLR startup phase and received the same configuration error with no attach events. Both debugger attempts left the Editor with exit code `0xC0000354` and zero owned processes remaining. The netcoredbg feasibility decision remains Stop. [Startup observation](results/unity7-netcoredbg-2026-12-07T08-52-33-843Z/observation.json)

DNCDbg outcome, 2026-12-07
--------------------------

Proceed with local integration for DNCDbg v1.3.0 on Windows x64 Unity `7000.0.0a16` (`0745a91df592`). The first attach reached the process and streamed modules, then DNCDbg's DAP request expired at 15 seconds. The run with 60-second debugger deadlines verified attach, a source breakpoint, all three step operations, locals `seed=7`, `value=10`, `input=20`, and detach on the Editor and the Win64 `Development|AllowDebugging` player. Both targets continued after detach, returned `25`, and exited with code 0. Both debugger processes also exited with code 0. [Timed-out attach](results/unity7-dncdbg-2026-12-07T09-15-19-065Z/observation.json) · [Passing Editor and player proof](results/unity7-dncdbg-2026-12-07T09-18-06-773Z/observation.json)

The compiled toolkit debug session passed the same Editor behavior checks. The fixture returned `25` after detach, and both the Editor and the debugger exited with code 0. [Toolkit Editor adapter proof](results/unity7-dncdbg-2026-12-07T09-33-28-117Z/observation.json)

The full toolkit run passed on both targets. Player discovery confirmed the exact executable, build GUID, PID and process start time, and the adapter verified the player again before attach. All seven debugger checks passed on each target and each target and debugger exited with code 0. [Toolkit Editor and Player adapter proof](results/unity7-dncdbg-2026-12-07T09-46-12-380Z/observation.json)
