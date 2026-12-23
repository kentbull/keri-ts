---
"keri-ts": patch
---

A host that passes its own `operationStores.changes` is now told of every change. Before, the progress and the end of a
group event (`group`) and the publication of a KEL to a mailbox (`event`) went to the runtime's Signaler instead.

What the host's sink throws is logged and ends no worker, whichever component reports. `runtime.changes` is the guarded
sink that the components use, not the object the host passed.
