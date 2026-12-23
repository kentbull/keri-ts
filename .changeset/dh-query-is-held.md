---
"keri-ts": minor
---

A credential whose registry state is blinded can be accepted at any time before its Grant ends, however late the person
answers.

- The issuer's DH query is kept for as long as its Grant is pending, also across a restart, and also when it is signed under
  keys this store has not seen: nothing is fetched before the person consents.
- An issuer repeats its query byte for byte while it has no reply, and never dates it again. A holder answers each copy with
  the one reply it made. `Dhke.requery` is removed; `Dhke.outstandingQuery` returns the bytes to send.
- `spurnIssuance` declines a Grant that waits for its issuance. Both sides read the new end state `spurned`.
- An `expired` issuance names the phase that did not finish.
- The number of Grants, Applies and Offers that strangers can leave waiting is limited (`parkedLimits`). A refused one is
  reported to the host as a `parkedLimit` change.

A DH round that was given up, or that a restart interrupted before its root was held, now needs a new Grant.
