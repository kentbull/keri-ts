---
"keri-ts": patch
---

Exchange messages now carry the sender's key state, so a receiver that has not seen the sender's latest rotation
still accepts them. Before, a KERI v2 receiver that held the sender at an earlier establishment event dropped an
Apply, Offer, Agree, Admit, multisig coordination message or any other exchange signed after a rotation; only a
Grant arrived with the sender's KEL. `Poster.sendExchange` sends every counterparty exchange behind its sender's
delegation chain and KEL, to every endpoint role, as one stream. `sendCredentialBytes` and `sendCredentialStream`
are removed; use `deliverExchange`.
