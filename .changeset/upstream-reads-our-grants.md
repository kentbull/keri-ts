---
"cesr-ts": minor
"keri-ts": minor
---

A WebOfTrust KERIpy holder can read an IPEX Grant from keri-ts, and keri-ts accepts the credentials that WebOfTrust KERIpy
wallets issue.

- A message without attachments, nested or not, now ends in `-CAB-KAA`, an attachment group with an empty signature group.
  WebOfTrust KERIpy dropped the rest of a stream at a nested body with nothing behind it and at an empty `-CAA`. All
  earlier forms are still read.
- `SerderACDC` accepts an expanded `a`, `e`, `r` or `A` section of a v2 credential that leaves a SAID empty (`d: ""`), as
  KERIpy's `acdcmap` sends it. The bytes are kept as received. A SAID that is present must still be the computed one.
