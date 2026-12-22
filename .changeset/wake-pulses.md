---
"keri-ts": minor
---

Add wake pulses to queues, stores and held signers so workers can sleep until work arrives

`Deck`, every store and `Manager` (`signerPulse`) now carry a `Pulse` that beats when work arrives, and the runtime
surface adds `mark` and `untilChanged` to sleep on them with an optional deadline on the `RuntimeClock`. No
background loop uses them yet.
