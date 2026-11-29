# Consumer lifetime proof

This disposable proof checks that terminal results stay readable and their handler targets can be collected. The negative control removes the terminal handler release from the fixture. Both variants register instance handlers, run success, failure and cancellation, unregister their names, and check the targets through weak references.

The fixed fixture then changes only its consumer assembly twice. The outgoing owner unregisters its command and unsubscribes from patch completion. The new owner registers the replacement. On Mono, an empty Edit Mode patch request invokes the completion event without changing any methods. The fixture also checks that an unrelated registration survives Play entry and exit with domain reload disabled. Registry identity, coordinator generation and assembly MVIDs record whether Unity retained the package state or reconstructed it.

Run the Mono proof on Windows with the exact Unity 6.3 Editor:

```powershell
node experiments/consumer-lifecycle-proof/run-proof.js --editor $env:UCT_UNITY_EDITOR --editor-version 6000.3.9f1 --editor-revision 7a9955a4f2fa
```

The runner checks executable metadata before creating TEMP fixtures. It uses shipped built-in modules and the local package, installs no registry packages, and changes only owned fixture code and play settings. Startup is bounded to 180 seconds and execution to 160 seconds. Metadata, process queries and forced cleanup helpers each have a 10-second timeout. Normal shutdown requires the fixture quitting marker, exit code zero, and absence of processes whose command line names the exact fixture. Failure-only forced cleanup targets the owned Editor PID tree and is never recorded as normal shutdown.

Structured observations are saved under `evidence/`. Both disposable fixtures and their raw Editor logs are retained in TEMP.

## Mono result

The [November 28, 2026 observation](evidence/2026-11-28T11-19-31-026Z/observation.json) ran on Windows Unity `6000.3.9f1_7a9955a4f2fa`. The fixture copied the working-tree package. Its `Runtime` and `Editor/HotReload` code matched `5f6484104f80fcde699d2d5c4b8240c8f6a3c42d`, and it also held uncommitted Editor edits outside those directories. The negative control retained three handler targets. The shipped runner released all three while their success, failure and cancellation results stayed readable. The unrelated registration survived both Play Mode transitions. Two source reloads replaced the consumer assembly, and v1, v2 and v3 each returned their own version and received one patch callback. Each fixture exited with code zero and left no owned Editor process. Both reloads reconstructed static state.

## Earlier CoreCLR result

Observed on Windows, Unity 7000.0.0a7_581996e1a8f7:

- The old-code fixture retained all three captured targets after Succeeded, Failed and Canceled status; their result snapshots remained readable.
- The fixed fixture collected all three targets while preserving the same terminal status and result behavior.
- Consumer v1, v2 and v3 each executed successfully. Each version produced exactly one main-PID patch callback; owner unloading removed its registration.
- Both final Editors exited with code zero, a quitting marker and no remaining owned processes.
- Both source reloads reconstructed static state. The second kept runtime/editor/coordinator MVIDs unchanged while replacing the consumer MVID, but registry identity and coordinator generation still changed. `selectiveRetentionObserved:false`; selective static retention is unproved.

The [successful observation](evidence/2026-10-08T08-46-00-868Z/observation.json) records those checks. Two earlier attempts ([first](evidence/2026-10-08T08-42-26-962Z/observation.json), [second](evidence/2026-10-08T08-44-19-967Z/observation.json)) ended with native exit code 3221226505 during shutdown. The proof coordinator saved SessionState from its unload callback after Unity's inspector state was destroyed. The first corrective edit missed LF source; the next asserted edit removed that save. Phase state is already saved before reload. Both attempts remain failed evidence and make no normal-shutdown claim.
