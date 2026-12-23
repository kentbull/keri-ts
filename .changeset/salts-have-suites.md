---
"cesr-ts": minor
"keri-ts": patch
---

`cesr-ts` exports the derivations of an IPEX blind share as salt suites: `SALT_SUITE_S1`, the HKDF-SHA256 profile keri-ts
already uses, and `SALT_SUITE_S0`, the derivation in upstream KERIpy's `/ipex/dhke` example, with their types and the
`DhkeKeyPair` class. It also exports `blake3RegistryBlind`, the blind that ACDC specification PR #233 proposes.
`keri-ts` derives with `SALT_SUITE_S1`, so salts and blinds do not change.
