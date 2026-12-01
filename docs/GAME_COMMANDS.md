# Game Commands

Runtime game commands let a Unity project expose project-owned gameplay workflows to MCP agents without UI automation. The command lives in the game code, runs on Unity's main thread, and can wait across frames or network responses through a coroutine.

Compatibility status: the package declares Unity 2019.4 or later. Local proof
must name the exact Editor and platform. CoreCLR transition and Unity 7 coverage
are planned under the [roadmap](ROADMAP.md); do not
silently substitute a newer Editor when an exact project version is missing.

Use this for flows such as login steps, server selection, menu navigation, mission setup, debug-only content unlocks, or deterministic test setup that should follow the same internal handlers a player-triggered UI path uses.

## Game Flow in the Editor

Projects can call `GameFlowProjectState.SetSource` from Editor code to supply
cached display text. Return null while state is unavailable and pass null to
remove the source. The window reads it on the Editor thread when controls are
enabled and shows it alongside route progress.

Open **Tools > Unity Cursor Toolkit > Game Flow** and enable the controls
for the current Editor session. The window lists project commands named
`flow.*` or `*.flow.*` and commands with authored destinations. Each command
runs in its registered Edit or Play Mode. The window shows
its latest status and result. Use **Cancel** to stop the active run. Turning
off the controls also cancels a run started from the window. Reopen the
window to check or cancel that run.

Use the optional `flowDestinations` argument on `AgentCommandRegistry.Register`
to list project-owned destinations under a command. Each `GameFlowDestination`
has a stable ID, category, label, and command arguments. Supply an unavailable
reason to prevent the window from running that destination and show the reason
to the user. Use **Custom arguments** to enter command arguments directly.

A route handler can yield `GameFlowRoute.Run(context, selectStep)`. Its selector
reads project state and returns `GameFlowStep.Act`, `Wait`, or `Finish`.
Keep the state key stable until the observed state changes. The runner limits
actions, times out a wait against realtime, and releases entered actions on
cancellation. Use the progress message on a step or call
`context.ReportProgress` to show the current operation in the window and
command status. Project code owns the destination catalog, valid transitions,
and action handlers.

## Unity Package Side

The UPM package provides `UnityCursorToolkit.AgentCommands` in the runtime assembly. No scene component is required. During play mode, the hidden command runner is created only when a command is scheduled.

Register commands from game code:

```csharp
using System.Collections;
using UnityEngine;
using UnityCursorToolkit.AgentCommands;

public static partial class ExampleAgentCommands
{
	private const string CommandName = "auth.select_us_east";

	#if UNITY_7000_0_OR_NEWER
	[Unity.Scripting.LifecycleManagement.OnCodeInitializing]
	#endif
	[RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
	private static void Register()
	{
		AgentCommandRegistry.Register(
			CommandName,
			"Selects the US East server through the game's server selection handler.",
			SelectUsEastServer);
	}

	#if UNITY_7000_0_OR_NEWER
	[Unity.Scripting.LifecycleManagement.OnCodeUnloading]
	private static void Unregister()
	{
		AgentCommandRegistry.Unregister(CommandName);
	}
	#endif

	private static IEnumerator SelectUsEastServer(AgentCommandContext context)
	{
		yield return null;

		// Call the same game subsystem methods the UI path calls.
		context.Succeed("Selected US East.");
	}
}
```

Commands without the `editor.` prefix require Play Mode. Names beginning with `editor.` use a synchronous Editor-only host and require idle Edit Mode. Their descriptors and run snapshots report `executionMode: "editorSynchronous"`; ordinary commands report `"play"`. Existing registration calls and MCP argument aliases are unchanged.

## Synchronous Editor Commands

Register authoring commands from an Editor assembly with `InitializeOnLoadMethod` or `InitializeOnLoad`. Keep the handler an `IEnumerator`, but finish it synchronously with `yield break`. Nested iterators may finish synchronously; yielding a frame, `YieldInstruction`, `AsyncOperation`, or waiting `CustomYieldInstruction` fails the run and disposes entered iterators. Compilation, Asset Database updates and Play transitions reject the call.

The Editor host creates no scene object and has no idle update callback. Discovery reports `requiresPlayMode: false` and `supportsBatchmode: true` for this prefix. A player rejects `editor.*` execution even if a registration was accidentally included in a build. Game-authored diagnostics should still be excluded from shipped builds.

## Cancellation and Lifetime

`AgentCommandRunner.SupportsDeterministicCancellation` and the catalog's `capabilities.deterministicCancellation` advertise the entered-iterator ownership contract. Use `try`/`finally` in handlers to release held input, virtual devices and other run-owned resources. The runner owns nested `IEnumerator` values and disposes them inside-out exactly once after completion, failure, cancellation, host disable/destruction, Play exit, or assembly reload. One throwing disposer does not prevent outer cleanup; it makes the final status `Failed` with `command_cleanup_failed`.

Runtime handlers retain Unity wait semantics, including nested/custom iterators and opaque Unity waits. A realtime 300-second deadline also bounds opaque waits while `timeScale` is zero. There are at most 16 active runs, 128 retained statuses, 128 nested iterators and 1,024 immediate advances per frame. The runtime component is disabled when no commands are active. No command is replayed after reload; its old run status is unavailable after that host is destroyed.

Cancellation runs on Unity's main thread. A request made inside a handler callback takes effect after that callback returns. A blocked callback delays cleanup. The runner owns the entered iterator stack. Verify cleanup for independently started coroutines and project-specific input devices in the target project.

## Consumer lifetime

A registration owns its handler until that name is unregistered or replaced. The owner should remove only its own registrations before its code unloads. Registration is idempotent for the same name, including Play Mode entry with domain reload disabled. Finish or cancel the owner's active runs before an intentional code reload; unregistering a name prevents future scheduling but does not cancel an existing run.

The runner retains terminal status and result data without retaining the completed handler delegate. Consumer handlers should return package result data rather than place consumer objects in external static caches.

CoreCLR can keep unmodified assemblies and their statics alive while replacing consumer code. References from those statics can prevent the old consumer assembly from unloading. See Unity's [CoreCLR upgrade guide](https://discussions.unity.com/t/path-to-coreclr-2026-upgrade-guide/1714279). Use owner lifecycle hooks rather than clearing the shared registry or another owner's subscriptions.

Editor consumers of `ILPatcher.OnPatchCompleted` must also detach their own callback. This example uses the existing Mono reload event and Unity 7 lifecycle attributes:

```csharp
#if UNITY_EDITOR
using UnityEditor;
using UnityCursorToolkit.HotReload;

public static partial class ProjectPatchObserver
{
#if UNITY_7000_0_OR_NEWER
    [Unity.Scripting.LifecycleManagement.OnCodeInitializing]
#else
    [InitializeOnLoadMethod]
#endif
    private static void Attach()
    {
        ILPatcher.OnPatchCompleted -= OnPatch;
        ILPatcher.OnPatchCompleted += OnPatch;
#if !UNITY_7000_0_OR_NEWER
        AssemblyReloadEvents.beforeAssemblyReload -= Detach;
        AssemblyReloadEvents.beforeAssemblyReload += Detach;
#endif
    }

#if UNITY_7000_0_OR_NEWER
    [Unity.Scripting.LifecycleManagement.OnCodeUnloading]
#endif
    private static void Detach()
    {
        ILPatcher.OnPatchCompleted -= OnPatch;
#if !UNITY_7000_0_OR_NEWER
        AssemblyReloadEvents.beforeAssemblyReload -= Detach;
#endif
    }

    private static void OnPatch(PatchResult result)
    {
        // Read result.Success before treating the patch as applied.
    }
}
#endif
```

On CoreCLR, IL patching is refused and the completion event still reports that refusal. The callback must inspect the result. Native source reload is a separate lifecycle path.

The [consumer proof](../experiments/consumer-lifecycle-proof/README.md) tests terminal target collection, owner-only unregistering and callback replacement. Its evidence records whether package statics were retained; ordinary static reconstruction does not prove selective reload retention.

## MCP Tool

The companion extension exposes the generic `game_command` MCP tool:

| Action | Purpose |
|---|---|
| `list` | Returns registered command names, descriptions, and play-mode requirements |
| `run` | Runs a synchronous Editor command or schedules a Play command and returns a `runId` |
| `status` | Reads the retained status for a `runId` |
| `cancel` | Releases entered handler scopes and stops a pending or running command |

Example agent flow:

```json
{ "action": "list" }
```

```json
{ "action": "run", "commandName": "auth.select_us_east", "args": {} }
```

```json
{ "action": "status", "runId": "auth_select_us_east_1_638840000000000000" }
```

The `commandName` field also accepts the alias `name`. The `runId` field also accepts the alias `id`.

## Editor Batchmode Host

Use `host: "editorBatchmode"` for command list/run calls that should execute in a fresh Unity batchmode process instead of the attached editor bridge. This is intended for non-rendering command discovery, CI smoke tests, and deterministic workflows that do not depend on an already-open Unity window.

```json
{ "action": "list", "host": "editorBatchmode" }
```

```json
{ "action": "run", "host": "editorBatchmode", "commandName": "editor.lab.export", "args": {}, "timeoutMs": 120000 }
```

A batchmode run requires a registered synchronous `editor.*` command; it does not enter Play Mode for runtime commands.

The MCP server launches Unity with `-batchmode -quit -executeMethod UnityCursorToolkit.AgentCommands.BatchCommandEntry.Run`. Automatic selection requires the exact version from `ProjectSettings/ProjectVersion.txt` in the default Unity Hub location. For a custom install location, pass `unityPath` or set `UNITY_CURSOR_TOOLKIT_UNITY_PATH` to the Editor executable.

Batchmode commands return the planned Unity command, temp argument/result paths, Unity exit code, parsed result JSON when present, and up to 80 lines from the final 64 KiB of the Unity log. Success requires exit code `0` and a valid UTF-8 JSON result with `success: true` and unique properties. Results above 8 MiB fail the inline reply and remain available at the result path. Use normal editor-host commands for rendering, play-mode UI, or any flow that depends on an existing interactive editor session.

To repeat the static-field inventory investigation on Windows, compile the extension
and run this command from the repository root:

```shell
node experiments/headless-investigation/run-proof.js "<Unity 6000.3.9f1 executable>" "<cached Newtonsoft 3.2.2 package directory>"
```

The runner creates a disposable project and prints the evidence directory. Each
case keeps its request, outcome, Unity log, and any result together. The outcome
uses paths relative to the case directory after the owned processes exit. The
runner checks invalid input, oversized results, timeout, cancellation after command
entry, and a repeat scan. The top-level `observation.json` records `passed: true`
after every check, or `passed: false` with the failed case, error, and completed cases.

## Project Integration Checklist

1. Install the UPM package from GitHub, OpenUPM, or a scoped registry.
2. Add a reference to `UnityCursorToolkit.Runtime` in the game runtime assembly definition that owns command registrations.
3. Register commands with stable names and short descriptions.
4. Keep command handlers thin: find the active subsystem, call existing public game methods, wait for completion, then report `context.Succeed(...)` or `context.Fail(...)`.
5. Prefer deterministic names such as `auth.select_us_east`, `menu.open_missions`, or `mission.start_smoke_test`.
6. Keep commands behind development-only compilation when they should not ship in production builds.
7. For batchmode-safe commands, avoid renderer, scene view, editor window, and interactive input dependencies.

## WarInArms First Command

WarInArms uses `auth.select_us_east` as the first command sequence. It selects the US East server through the existing server selection handler, matching the environment used for active testing.

For branch testing before a tagged release, the package dependency can target a branch ref:

```json
"com.rankupgames.unity-cursor-toolkit": "https://github.com/rankupgames/unity-cursor-toolkit.git?path=Packages/com.rankupgames.unity-cursor-toolkit#codex/game-command-backend"
```

For released project manifests, prefer a tag ref or the default Git URL:

```json
"com.rankupgames.unity-cursor-toolkit": "https://github.com/rankupgames/unity-cursor-toolkit.git?path=Packages/com.rankupgames.unity-cursor-toolkit"
```
