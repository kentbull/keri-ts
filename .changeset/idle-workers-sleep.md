---
"keri-ts": minor
---

Idle runtime workers sleep on packets and due times instead of waking every tock. `DoerPacing.idleTocks` and
`PROTOCOL_IDLE_TOCKS` are removed. A store written by a second process is no longer noticed.
