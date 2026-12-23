---
"@keri-ts/tufa": patch
---

The unpublished workspace package `@keri-ts/multisync` is removed. Its one function chose which new group members need a copy of a
registry's root, from a member list the caller supplied, and nothing used it. `RegistryRoot.newcomers` in `keri-ts/runtime` reads
the same answer from the group's accepted KEL.
