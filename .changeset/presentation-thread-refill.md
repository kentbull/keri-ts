---
"keri-ts": patch
---

A group member can now read and export the group's presentation history. `listPresentationThreads`
lists each verifier request the group answered with every accepted exchange that followed (Apply,
Offer, Agree, Grant and the verifier's Admit or Spurn), and `exportPresentationThread` returns one
thread as a CESR stream that `importCredentialStream` takes into an empty store. Before, a store
refilled from a co-member got its credentials back but not its own Offers and Grants, so an answered
request read as unanswered. A retained import now verifies its exchanges as of their own proofs, so
a presented Grant of a credential the issuer has since revoked imports too; network intake is
unchanged.
