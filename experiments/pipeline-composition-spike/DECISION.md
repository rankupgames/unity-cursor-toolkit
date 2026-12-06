The original proof selected direct CLI composition. The [0.8.0-exp.1 discovery milestone](results/2026-10-09-discovery-milestone.json) verified the read-only router, wrong-PID refusal, zero command traffic for run/plan refusals, audit privacy, and normal owned shutdown. That pin remains discovery-only.

On 2026-12-06, the reviewed Pipeline 1.0.1 composition bound qualified command IDs to the first-party package. Its registry preserves the package declaration when a project declares a duplicate and refuses dynamic replacement of an attribute-declared command. The Toolkit checks official cached source digests, the catalog package and parameter schema, and the Editor PID, version, project, and port before dispatch. It uses CLI 1.0.0 with one bounded child per diagnostic or command. Each reply is checked against the same Editor after dispatch. A failed or missing reply can leave the operation outcome unverified.

Direct CLI dispatch keeps the registered Toolkit catalog limited to `pipeline.commands` and verifies the selected catalog entry before each call. Its CLI process has a finite lifetime and reports native failures. The original MCP experiment observed a persistent daemon whose cancelled reply left the Editor operation running. The client guide describes the command review and confirmation rules. The Windows proof covers seven commands on Unity 6.3, including confirmed changes to a synthetic asset and the authoring root. [Client guide](../../docs/MCP_CLIENTS.md#pipeline-commands) · [Windows execution proof](results/2026-12-06-pipeline-execution-windows.json)

The [completed capture](results/2026-10-08T06-32-23-165Z-windows-x64.json) uses CLI 1.0.0-beta.12, Pipeline 0.8.0-exp.1, and two disposable Windows Editors at 6000.3.9f1_7a9955a4f2fa. A fresh official registry age/minimum-Editor gate preceded the second exact-pin install. Both targets returned different seeded text through both backends. A read-only inspection after normal shutdown confirmed the second fixture's resolved pin and 13-package lock.

| Boundary | Direct CLI | Stdio MCP |
| --- | --- | --- |
| Success | One complete JSON envelope; native exit 0 | JSON-RPC tool result containing JSON text |
| Missing file | COMMAND_FAILED, native exit 6 | isError: true, text message; daemon remains alive |
| Progress | NDJSON progress frames at 40% and 100%, followed by a result | No notifications/progress during the same delay, despite a supplied progress token |
| Deadline | Native timeout: COMMAND_FAILED, exit 6 | Local bounded request deadline; a later successful reply was recorded |
| Cancellation | Exact owned CLI PID-tree termination; observed exit 1 | notifications/cancelled suppressed the reply; fixture operation still completed |
| Shutdown | Per-call child exits | Stdin close exited both MCP daemons with native exit 0 |

proof_delay deliberately omits cooperative cancellation checks. Its completion after a caller deadline/cancel proves that cancelling the caller does not force the Editor to stop. It does not prove how SDK commands that check cancellation behave. Native PID-tree cancellation is distinct from the earlier baseline's native PTY Ctrl+C result. The unrelated sentinel survived.

The original CLI success tag was `command read_text_file`. Failures used `unity command read_text_file`. The 1.0.1 execution profile uses the newer CLI's JSON result format. JSON and NDJSON require separate framing contracts.

Both SDK servers listened on loopback, rejected requests through a routable host interface with ECONNRESET, returned 401 for missing/wrong credentials and 200 for the valid in-memory credential, and rejected foreign and null Origins with 403. The descriptor at Library/Pipeline/.unity-pipeline-port had inheritance disabled and one current-user FullControl grant. The fixtures declare Library/ ignored; they are not Git repositories, so Git ignore behavior was not proven. The separate [Git-ignore semantics proof](results/git-ignore-semantics-2026-10-09T00-36-30-738Z.json) executes the actual reproducer Git statements in a disposable TEMP repository with the exact ignore rules and an empty descriptor-relative fixture. Removing Library/ fails; restoring it passes. No token or Editor is involved. This supplements the historical descriptor-location/ACL observation; it does not repeat transport or ACL checks. Future live reproductions initialize their disposable Git fixtures and require the descriptor to be ignored. Source supports an explicit browser opt-in that permits Origin: null; observed default refusal is not a universal claim.

The [matrix](../../unity-cursor-toolkit/src/core/pipelinePolicy.json) covers all 160 package commands: 49 read-only, 46 mutating, 43 destructive, and 22 policy-escape. Each row names the installed source file, symbol, and line. Classification uses reviewed implementations and helpers, not tags or command names. Operational diagnostic logs/cache are excluded from authoring mutations. Custom getter/setter or executable-source risks are conservative source inferences; no exploit was executed. The exact-version bake_navmesh_surfaces stub only refuses and is classified accordingly. Unknown/new commands fail closed. Follow-up review reclassified search as policy-escape because SearchService.Request and SearchItem accessors can call project SearchProvider code.

The 2026-10-09 source review promotes 16 package/settings commands based on their maximum effect. Confirmation or a dry-run option does not reduce the applied command's risk. The pinned shared ProjectSettingsCommand.Apply explicitly states that project-setting writes are not Undoable. The following high-risk families are listed separately:

| Effect | Commands | Class |
| --- | --- | --- |
| Caller C# evaluation/execution | eval, eval_file, run_script, create_script, reload_file, reload_file_editor_interpreter, reload_file_player_interpreter | policy-escape |
| Package dependency changes | package_add, package_resolve; package_remove | policy-escape; destructive |
| Asset deletion | delete_asset | destructive |
| Project/build configuration | add_scene_to_build, remove_scene_from_build, set_build_settings, switch_build_target, set_audio_settings, set_graphics_settings, set_input_settings, set_physics_settings, set_player_settings, set_quality_settings, set_time_settings, set_lighting_settings, set_navmesh_settings, set_tags_layers | destructive |
| Sandbox/server policy | set_authoring_root, set_runtime_pipeline_settings | policy-escape |
| Build execution/output | build | destructive |

PackageResolve calls Client.Resolve without confirm/dry-run and can re-link executable dependencies. The authoring-root setter can change the allowed Assets subtree. Runtime settings persist server enablement, port and audit controls. Build/scene settings write EditorBuildSettings, EditorUserBuildSettings or PlayerSettings, and target switching causes full reimport/reload. Lighting marks active settings dirty. Navigation settings use ApplyModifiedPropertiesWithoutUndo. The matrix records the source files, symbols, and reasons for the legacy pin.

The 0.8.0-exp.1 SDK catalog exposes names, groups, descriptions, and parameters. It does not report the selected method. Its registry adds commands without rejecting duplicate names, and its server selects the first matching name. That source finding keeps the legacy pin discovery-only.

The authoring checks set and observed Assets/PipelineSafety before refusal calls. Asset deletion dry-run preserved bytes; deletion without confirmation refused; outside-root text writes refused in both dry-run and write modes. A batch dry-run left scene bytes and hierarchy unchanged. Standalone create_gameobjects, create_scene, and menu do not advertise dry-run; no scene/menu command was executed. The explicitly approved two-object creation was removed by one Undo. Both Editors emitted normal-quit and quitting markers and exited; no forced cleanup was used. Editor exit codes are unknown because the launcher did not retain them.

The [failed refinement](results/2026-10-08T06-35-57-475Z-windows-x64.json) preserves a recorder issue: readiness briefly saw an earlier log before Unity replaced it. Only the first Editor launched and it quit normally; the second was never launched. The final reproducer deletes only its exact owned log before launch and filters events by launch time. No additional run was made for this recorder correction.

The direct CLI option fits the existing bounded, shell-free adapter and exposes native failures and observed progress. An unrestricted MCP relay advertises all 160 risk classes plus the fixture command and supplies no enforced read-only boundary. Any later integration still needs an explicit source-backed read allowlist, exact target/pin checks, captured tag validation, and owned-process cleanup. No automatic updates, eval, package mutation, or fallback are authorized by this decision.

Run the reproducer after compiling the extension, with PIPELINE_OWNED_FIXTURE set to the retained TEMP project created by the isolated install proof. It refuses a non-TEMP path, a different package pin, or an already-open fixture. Exact Editor/CLI paths come from inventory/environment. Endpoint credentials stay in memory and are never written to artifacts.
