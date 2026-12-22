---
"keri-ts": minor
---

Idle runtime workers sleep on packets and due times instead of waking every tock. `DoerPacing.idleTocks` and
`PROTOCOL_IDLE_TOCKS` are removed. A store written by a second process is no longer noticed.

Queries for missing evidence (replies, transaction-state notices, pending exchanges, introductions) are asked on
arrival, then after 8 s doubling to 60 s. The witness drain keeps every cue it does not answer. A host settles an
inbound frame with `settleWitnessFrame` instead of `dispatch({ escrows: true })`.
