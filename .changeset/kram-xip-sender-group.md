---
"keri-ts": patch
---

KRAM now binds the verified signatures on an `xip` exchange opener to the sender's current establishment event, as it
already did for an `exn` and as KERIpy does for both. Previously a single-key sender's `xip` carrying bare indexed
signatures passed KRAM but never reached IPEX, because the Exchanger authenticates sender signature groups.
