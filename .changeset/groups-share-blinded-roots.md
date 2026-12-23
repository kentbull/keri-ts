---
"keri-ts": minor
"@keri-ts/wallet": minor
"@keri-ts/tufa": minor
---

A group issuer and a group holder share a blinded registry the way an individual does, and each member ends with the registry
root.

- The member that proposes the group's Grant runs the key exchange. There is no election, and no `coordinator` or `custodian`
  option any more, neither in the API nor in `tufa ipex`.
- One approval of the Grant also signs the key exchange and the registry update that follow from it. A member signs the update
  only after it read in it what the group approved.
- The registry salt travels sealed to every current key of every member, in the field `salts` of `/multisig/bup` and
  `/multisig/rpy`. Members that sign without reading and writing `salts` cannot take part in such a group.
- A member whose key is not Ed25519, or is held where no sealed box can be opened, is refused by name before the group anchors a
  registry (`MemberKeyUnsupportedError`).
- A group's round survives a restart of any member, with the same message and the same keys.
- A group derives salts under suite `S0` alone, as issuer and as holder. An individual that issues to a group has to use `S0` too
  (`issuerSaltSuite`).
- A member of a holder group that does not hold the root reads `awaitingRoot` and cannot approve the group's Admit yet.
- `/registry/root` copies are sealed to every current key of the receiver, and kept only when they explain every anchored update
  of the registry.
- `runtime.ipex.dhke(hab)` gives the owner for an individual and for a group. `individualDhke`, `groupDhke`,
  `followGroupIssuanceProof` and `groupIssuanceElection` are removed.

Fixes:

- One group member that cannot be reached no longer holds up the messages for the others.
- A partly signed group Grant is not dropped after ten seconds while its members still sign.
