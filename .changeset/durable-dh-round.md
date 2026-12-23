---
"keri-ts": minor
---

The key exchange of an individual's credential issuance survives a restart, on both sides.

- After consent, the DH private key, the signed message and the derived candidate roots are stored, encrypted where they are
  secret. A side that already sent its message sends the same one again after a restart. No new Grant is needed.
- A holder keeps a registry root only when an update the issuer anchored opens under it. An issuer keeps it when it stages its
  update. The private key and the other candidates are then deleted.
- An issuer that stopped between staging its registry update and anchoring it goes on by itself.
- A holder that replied and opens its wallet after the Grant's deadline still takes the update that was sent in time.
- New issuance results: `headUnopenable` when no update of the issuer opens, `shared` and `unconfirmed` for an issuer with and
  without the holder's Admit, `expired` with phase `commit`, and a `code` on `spurned`.
- `runtime.ipex.individualDhke(hab)` and `runtime.ipex.groupDhke(hab)` give the owner of each kind.

Fixes in the DH round:

- A forged query no longer lets a holder reply twice in one round, and removes no genuine query.
- A second Grant in a transaction that has a round is refused by name, and an ended round is not opened again.
- Every waiting blind-share Grant counts towards the limits, and one between identifiers that are not held here is refused.
- A group custodian that replied and restarted makes no second reply.
- Many copies of one query leave at most one unsent reply.
