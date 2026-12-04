# Play session evidence

The Editor-only recorder is opt-in for the current Editor process. It survives a
domain reload. A new Editor launch starts disabled. It does not alter the game,
pause on errors, restore a world, or run scenarios itself.

## Standby and capture

Configure the standalone MCP server with `UNITY_CURSOR_TOOLKIT_PROJECT_PATH`.
After MCP initialization it watches the selected project's journal without arming
recording or polling the scene. Arm capture through the Editor tool:

```json
{"action":"configure","enabled":true,"captureOnError":true}
```

Call `session_monitor` with that object. Start Play normally. The recorder emits
`session_started`, `error_observed`, `snapshot_captured` and `session_ended` events.
The final world snapshot is taken before Play teardown and preserves profiler
and grouped console artifacts. Compilation/reload interruptions remain explicit.

MCP delivers `notifications/message` with logger `unity.play_session`. Clients
can also subscribe to `unity://sessions/events` for resource update notifications.
The client decides whether a notification wakes an agent. A protocol notification
does not guarantee that a model automatically starts triage.

Explicit `session_monitor` actions `watch` and `unwatch` control the external
journal subscription. These do not enable recording. For a Node24 terminal observer:

```bash
npm run unity:watch-sessions -- --project /path/to/UnityProject
```

## Read the evidence

- `status`: current opt-in state, session ID, budgets and storage failures.
- `events`: `afterSequence` and `limit`1–100; sequence gaps remain visible.
- `capture`: request one bounded snapshot with an optional short `reason`.
- `read`: captured `sessionId`; optional `snapshotId`, `offset` and `limit`1–200.

IDs come from the recorder. Reads never accept an arbitrary filesystem path.
Artifacts live in `Library/UnityCursorToolkit/PlaySessions`. Disable capture with
`configure` and `enabled:false`; existing evidence remains on disk.

## Static field capture

Static capture is off when Unity starts. In Unity, open **Tools > Unity Cursor
Toolkit > Static Capture**. Enter the exact names of the project assemblies you
want to scan, separated by commas. Choose a field limit from 1 to 1,000 and a
time limit from 1 to 100 ms, then select **Start capture**. Unity and system
assemblies are excluded. A scan that reaches either limit discards that snapshot.
Select **Stop capture** to clear the report and disable the capture hooks. Script
compilation also stops capture.

The Editor takes a snapshot when leaving Edit Mode, entering Play Mode, leaving
Play Mode, and returning to Edit Mode. The window shows the latest comparison
between consecutive transitions. A missing or skipped snapshot makes the
comparison incomplete. **Carried** means the fingerprint stayed the
same. **Reset** means it changed. **Added** and **Removed** mean the field appeared
in only one snapshot. **Unreadable** includes a reason, such as an unsupported
type or a static initializer. Arrays and exact .NET `List`, `Dictionary`,
`HashSet`, `Queue`, and `Stack` types are compared by element count. The Unity
window shows each field's before and after fingerprints or the reason it was
unreadable or absent. The Editor keeps these results in memory.
[Windows Unity 6.3 proof](../experiments/coreclr-package-audit/results/2026-11-28-6000.3.9f1-static-capture.json),
[Windows Unity 6.6 proof](../experiments/coreclr-package-audit/results/2026-11-30-6000.6.9f1-static-capture.json)

## Snapshot meaning

Each object records its captured ID, scene handle, name, layer, tag, active state,
world and local transforms, parent ID, child count and sibling index. Component
rows retain their slot, type, ID and available enabled state. The capture distinguishes
missing scripts, missing required components, unassigned references and broken
references. Serialized strings and configuration values stay out of the capture.

Unity 6.5 and newer record object, component and reference IDs as `entityId`
strings. Object rows also use `parentEntityId` and `sceneHandleId`. Console matches
and candidate lists retain the string IDs when available. Older captures retain
their numeric IDs and remain readable. Comparisons keep both forms distinct and
preserve every digit in string IDs. Treat these IDs as local to the saved session.

The threaded error callback cannot safely capture a Unity world or identify a
native Console occurrence. Snapshots are next-safe-tick observations with UTC,
frame and capture-delay metadata. Session-scoped native Console matches retain
row indices, zero-context matches, stack compatibility and reset/range limits.
They remain candidates. Stack types identify possible component instances; they
do not prove which object threw or which null field caused an exception. An
older contextual entry never supplies exact context for a newer contextless one.

## Limits

The recorder has no idle scene scan. It groups repeated errors and takes at most
8 snapshots per session, reserving one for the final world. Limits are10000objects,
50000components and references, and8MiB per snapshot; per-object limits are32components, and each component can include16references
from at most512serialized properties. Truncation is explicit. The journal is capped at4MiB and retained evidence at512MiB.
Budget exhaustion stops capture explicitly and deletes nothing. Truncated data
must not be described as the full world. Snapshot duration is included; captures
can allocate and interrupt a frame, so they are not zero-overhead performance proof.

## Shared storage and master timeline

Live Play captures remain raw version-1 JSON. After Play ends and the Editor is
idle, `session_monitor` supports explicit completed-session maintenance:

| Action | Required arguments | Effect |
| --- | --- | --- |
| `compact` | `sessionId` | Losslessly compact that completed session; changes storage. |
| `timeline` | none | Read the global journal across sessions; `afterSequence` and `limit` 1–100 paginate it. |
| `compare` | `sessionId`, `snapshotId`, `otherSessionId`, `otherSnapshotId` | Read capture differences; `offset` and `limit` 1–200 paginate changed object IDs. |

A version-2 storage descriptor occupies the original snapshot path. It identifies
one immutable manifest with the capture's original byte length and SHA-256. The
manifest directly lists ordered byte blocks with immutable pack identity, offset,
compressed and decoded lengths, and SHA-256. Identical blocks across sessions use
the same stored bytes. New bytes use gzip compression. An older capture does not
depend on the newest capture or a chain of previous captures. Pack footers rebuild
the deduplication lookup; no mutable index is required to read evidence.

Compaction accepts completed sessions only, retains the raw capture until a full
length/hash round trip succeeds, and atomically replaces it without a backup.
Interrupted publication is retryable. Reads accept both raw captures and version-2
descriptors and retain the existing version-1 snapshot pagination response. Direct
filesystem consumers must resolve descriptors through `read`, rather than assume
all `snapshot-*.json` files contain raw object rows. Corrupt, missing, out-of-bounds
or linked payloads fail explicitly. No capture or session is deleted.

The 512 MiB ceiling measures actual physical files, including staging. Compaction
reserves its worst-case publication bytes before writing and does not use an
observed compression ratio for admission. Live capture keeps its existing full
raw-session/end-slot reservation. Compression runs only during explicit idle-Editor
maintenance, not during gameplay ticks.

`timeline` projects the existing global event order and retains session IDs, error
observations, capture references and sequence gaps. It does not invent occurrence
timestamps omitted by error grouping. `compare` reports changed/added/absent
captured object IDs within one session; an absent row is not proof of destruction
when capture limits apply. Across sessions it reports exact-block shared/unique byte counts and states
that object identity comparison is unavailable. Reused IDs never imply
shared objects across sessions. Capture truncation flags remain visible.

Native source checks are available under
`Tools/Unity Cursor Toolkit/Validation/Session Storage Contracts`. They use owned
synthetic captures and remove only their fixtures.
