---
"@keri-ts/tufa": patch
"@keri-ts/wallet": minor
---

`tufa ipex issue` stores the derivation coordinates of a blinded registry update in the wallet before it anchors the
update. A command that timed out or was interrupted after the anchor left them out of the wallet, and the issued
credential could not be disclosed from it. The wallet package exports `WalletDerivedUpdates`, the store a host passes to
its runtime as `operationStores.derived`.
