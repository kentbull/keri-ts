---
"cesr-ts": minor
"keri-ts": minor
---

A holder now finds out which salt suite its issuer used, so a keri-ts wallet can receive a blind-share credential from an
upstream KERIpy issuer.

- The holder tries the suites `S0` and `S1` against the issuer's anchored update and records the one that opens it with the root.
- The runtime option `issuerSaltSuite` sets the suite an issuer uses. It stays `S1` by default, which upstream KERIpy holders do
  not open.
- A peer's `D` or `B` (Ed25519) public key is converted to X25519. A key of small or mixed order, or one that is no point of the
  curve, is refused before anything is derived. `cesr-ts` exports `agreementKeyFromEd25519` and `agreementKeyFromX25519`.
- A witness's answer to a `ksn` query is accepted while KRAM is on. KRAM refused it, because the answer names the subject as
  its sender and the witness signs it.
- An issuer asks the holder's witnesses whether the keys of a reply are current before it derives a salt. It reads
  `peerKeyStatePending` until one answers, and refuses a reply under superseded keys.
- New issuance result `suiteUnsupported`, with the code of the peer's key. A holder that consented also sends a Spurn with the
  code `dhke-unsupported`.
- An issuance Grant can be proposed with `anchor: true`, which writes `ax` and anchors it. A holder anchors its Admit for such a
  Grant, and a group refuses it by name. A default Grant has no `ax`.

Fixes:

- An issuer that stopped, or failed, before it staged its registry update no longer signs one after the Grant's deadline, and
  its registry can be used again.
- An issuer whose staged update cannot be anchored yet reads `active` with a `failure` and tries again, in place of `failed`.
  `abandonIssuance` ends such a round for good.
- The secrets of a key exchange are deleted when it ends, also when the Grant expired or was spurned without a live operation.
- An issuer that stopped while it took the reply takes the next copy of it, also while KRAM still remembers the first.
- A key exchange query or reply may be dated up to KRAM's drift before its Grant, so a peer whose clock runs slightly behind is not refused.
- Queries that name unknown keys of an issuer lead to one key-state request at a time, not one each.
- The caps on waiting Grants also count the ones whose credential schema is unknown.
- A Grant with a source seal is rebuilt from the store with its credentials inside their own enclosure, so a receiver can
  read it.
