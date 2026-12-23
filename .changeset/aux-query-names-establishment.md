---
"keri-ts": minor
---

`/ipex/dhke` and `/ipex/unblind` queries are now signed with a signature group that names the sender's establishment
event, for an individual and for every member of a group. Upstream KERIpy refuses the earlier last-establishment form on
these queries. Both forms are still accepted on receipt.

`Hab.endorse` chooses the form by route. Every existing query route (`logs`, `ksn`, `mbx`, `tels`, `tsn`,
`tels/publish`, `tels/bulk`, `tels/head` and `regs`) keeps the last-establishment form unchanged. A query on any other
route, such as an application's own, now names the signer's establishment event. The new `last` option, as in KERIpy,
overrides the choice.
