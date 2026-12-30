---
"@keri-ts/observer": patch
---

An observer no longer ingests a source answer that is byte-identical to the last one it accepted. It renews the observation record instead, while no recorded registry is pending and the store still holds every recorded head.
