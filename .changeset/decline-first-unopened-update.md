---
"keri-ts": minor
---

A holder tells its issuer at once when it cannot read what was issued. The first anchored registry update that opens under none of
the agreed salts ends the round as `headUnopenable`, and inside the Grant's life the holder's wallet sends one Spurn with the text
`dhke-unopenable`. The issuer then reads `spurned` with that code. Before, the holder waited for 16 such updates.

- After the Grant's deadline the round ends the same way and nothing is sent.
- A holder group goes on waiting, because another member may hold the salt.
- `MAX_TRIED_UPDATES` is removed.
