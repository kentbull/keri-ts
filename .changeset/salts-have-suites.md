---
"cesr-ts": minor
"keri-ts": patch
---

`cesr-ts` exports the derivation of an IPEX blind share as a salt suite: `SALT_SUITE_S0`, the derivation in upstream
KERIpy's `/ipex/dhke` example, with its types and the `DhkeKeyPair` class. It also exports `blake3RegistryBlind`, the blind
that ACDC specification PR #233 proposes.
