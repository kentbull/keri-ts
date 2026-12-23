---
"keri-ts": patch
"@keri-ts/tufa": patch
---

`tufa multisig rotate` and `tufa multisig join` wait for a registry root copy that the runtime is still sending, and
report it. Before, the command could end while the copy was on its way: it printed no `root_copy` line, and the copy
could stay unsent until the next run. The copies a group issuance reports are waited for in the same way.
