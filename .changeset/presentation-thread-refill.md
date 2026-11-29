---
"keri-ts": patch
---

A store can now read and export an AID's presentation history, for a single-signature AID or a group
(any member, whatever its weight). `listApplyThreads` lists each verifier request the AID answered with
every accepted exchange that followed (Apply, Offer, Agree, Grant and the verifier's Admit or Spurn), and
`exportApplyThread` returns one Apply thread as a CESR stream that `importCredentialStream` takes into an
empty store. Before, a store refilled from a co-member got its credentials back but not its own Offers and
Grants, so an answered request read as unanswered. A retained import now verifies its exchanges as of their
own proofs, so a presented Grant of a credential the issuer has since revoked imports too; network intake
is unchanged.
