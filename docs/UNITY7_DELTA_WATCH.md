# Unity 7 delta watch

Overlap review and capability matrix check passed on 2026-12-06 UTC. The published Editor under review is Unity 7000.0.0a23. Runtime evidence comes from earlier exact builds.

**Preparation only. Unity 7 and CoreCLR support are not shipped.** See the [capability matrix](CAPABILITY_MATRIX.md) for the exact Toolkit runs.

| Surface | Published version | Local evidence |
| --- | --- | --- |
| Standalone CLI | [1.3.0, 2026-12-03](https://docs.unity.com/en-us/unity-cli/release-notes/2026/december) | DEV-3 reported 1.0.0 on 2026-12-06. The Toolkit adapter still targets [1.0.0-beta.12](../experiments/unity-cli-baseline/captures/2026-10-08-cli-1.0.0-beta.12-windows-x64.json). |
| Pipeline | [1.0.1, 2026-11-20 registry publish](https://packages.unity.com/com.unity.pipeline) | Reviewed the registry package changelog. The [recorded fixture](../experiments/pipeline-composition-spike/DECISION.md) used 0.8.0-exp.1. |
| Unity 7 | [7000.0.0a23 Alpha](https://unity.com/releases/editor/alpha/7000.0.0a23) | The [Toolkit lifecycle proof](../experiments/coreclr-package-audit/results/unity7-package-lifecycle-2026-10-08T05-27-37-571Z/observation.json) used 7000.0.0a7 on Windows x64. The a23 runtime remains untested by this review. |

## Toolkit gap

**Native CoreCLR resource ownership** remains a Toolkit responsibility. On Unity 7000.0.0a7, Windows x64, the 2026-10-08 proof observed native unload and initialization callbacks. Unity's [lifecycle documentation](https://docs.unity.com/en-us/engine/7000.0/manual/programming-environment/code-reload-serialization/code-reload/code-lifecycle-section/lifecycle) defines the matching entry and exit scopes for caches, subscriptions, and native allocations. Unity CLI 1.3.0 can request recompilation. Pipeline 1.0.1 documents tagged method reloading and `[OnCodeReload]`. Neither command surface owns the Toolkit's workers, subscriptions, or static cleanup.

Unity already documents Editor selection, builds, tests, MCP, Live View, and cloud automation in the [CLI reference](https://docs.unity.com/en-us/unity-cli/unity-cli-reference) and [December CLI notes](https://docs.unity.com/en-us/unity-cli/release-notes/2026/december). Full CoreCLR patch and debugger coverage remain unverified.

## Refresh

1. Record the UTC date, published Editor release, installed CLI version, and Pipeline registry version. Compare the release notes, built-in CLI help, and Pipeline catalog with the existing gaps.
2. Run the relevant [lifecycle and consumer probes](../experiments/coreclr-package-audit/results/inventory.md#follow-up-lifecycle-sites-2026-10-08) in a disposable fixture when the exact Editor is available. Record the version, revision, platform, and skipped checks.
3. Update the [capability matrix](CAPABILITY_MATRIX.md) from accepted evidence with `node unity-cursor-toolkit/scripts/generate-capability-matrix.js --import-results <accepted-report.json>`. Run the same script with `--check`.
4. Remove items Unity already covers. Cite the release and runtime evidence for each remaining gap.
