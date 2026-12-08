---
"cesr-ts": patch
"keri-ts": patch
---

Signing, verification, digests, sealed boxes, X25519 agreement and the IPEX DHKE HKDF now run on
`@noble/curves`, `@noble/hashes` and `@noble/ciphers` 2.4.0 instead of 1.9.7, 1.8.0 and 1.3.0.
Outputs are unchanged: the pysodium sealed-box parity vectors and the existing signature and digest
tests pass byte for byte. Noble 2 is ESM-only, so the npm packages now depend on ESM-only noble releases.
