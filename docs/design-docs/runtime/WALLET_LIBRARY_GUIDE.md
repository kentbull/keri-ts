# Wallet developer guide

For someone embedding keri-ts in a wallet, most often a browser app on IndexedDB. The runtime
and its workflows are library code; Tufa is one caller of them, not the owner of any behavior.
Source is the authority. Statements below that the code does not show are marked
**unconfirmed**.

Related: [store contract (ADR-0015)](../../adr/adr-0015-pluggable-store-contract.md),
[held signers (ADR-0016)](../../adr/adr-0016-held-signers-and-presigned-habs.md),
[ingress and egress](INGRESS_AND_EGRESS.md), [mailbox](../mailbox/MAILBOX.md),
[IPEX](../exchange/IPEX.md), [2.1 to 2.2 migration](../../reference/compatibility/MIGRATING_FROM_2_1.md).

## Entry points

| Import                 | Purpose                                                                                     | Browser |
| ---------------------- | ------------------------------------------------------------------------------------------- | ------- |
| `keri-ts/runtime`      | Runtime, workflows, operation owners, proposals, Counselor                                  | yes     |
| `keri-ts/runtime/web`  | `barrierHttpClient`, `acquireStoreLock`, `requestPersistentStorage`                         | yes     |
| `keri-ts/db`           | Backend-neutral stores and `StoreOpener`                                                    | yes     |
| `keri-ts/db/indexeddb` | `indexedDbOpener`, `IndexedDbPersistence` (single-writer by default)                        | yes     |
| `keri-ts/db/lmdb`      | LMDB backend                                                                                | no      |
| `keri-ts/runtime/node` | TCP and local files                                                                         | no      |
| `@keri-ts/wallet`      | `Wallet` inventory, `WalletAuthor`, `RegistryCustody`, `WalletDiscloser`, `openWalletBaser` | yes     |
| `@keri-ts/wallet/web`  | The root surface plus `openWebWallet`, `recoverWebWallet` and the wallet-level API          | yes     |
| `@keri-ts/wallet/lmdb` | `createWalletBaser` (LMDB inventory)                                                        | no      |

Entries marked "yes" carry a `browser` export condition; the npm bundle gate
(`scripts/npm/check_browser_bundle.mjs`) bundles them with esbuild and rejects Node-only
modules.

## Opening a browser wallet

`openWebWallet({ name, bran, delivery })` (or `seed` with `aeid`) composes, in order: one
`indexedDbOpener` (which takes the Web Locks single-writer lock for the wallet's identity), an
encrypted Habery (an unencrypted keeper is refused with `UnencryptedKeeperError`), the
persistent-storage request, the wallet inventory on the same queue, `createAgentRuntime` over
the output-barrier HTTP client, and `runAgentRuntime` with mailbox polling. The barrier holds
every request until the commit that preceded it is durable (ADR-0015 rule 6).

`delivery` is required and has no default: a relay `{ aid, oobi }` (the agent's AID and its own OOBI) makes the
wallet an edge that reaches only that agent ([Delivering through an agent](#delivering-through-an-agent)), and
`"direct"` is the explicit opt-in to delivering to each party's endpoints, mailboxes and witnesses. A relay with an
empty AID or an OOBI that is not an absolute HTTP(S) URL rejects the open with `ValidationError` before any store
opens. `recoverWebWallet` reopens with the same `delivery`.

Defaults a host can override through `runtime`: KRAM is on with `WALLET_KRAM_CACHES` (5 minute
drift, 24 hour acceptance and pruning windows, so a wallet offline for hours can drain its
mailbox, and 7 days for an IPEX exchange, which waits for a person), and `operationStores.derived` is the wallet's `derived-updates.` table so
`recordIssued` can read derivation coordinates.

`close()` stops the runtime, flushes and closes every store, then releases the lock, and rejects
with every failure after all steps ran. After a latched persistence failure, `close()` then
`openWebWallet()` loads the last durable state; `recoverWebWallet` does that for you.

### Recovering a wallet

Call `recoverWebWallet(wallet, { open, group?, attempts? })` when `health()` reports `latched` (or
`persistenceStatus()` reads `latched`): a latched composition never commits again (ADR-0015 rule 3), so
recovery is a new composition. The wallet never recovers by itself; the call is the host's decision.

It closes the given handle (a latched or closed handle is expected and fine), opens again with `open`
(the same `OpenWebWalletOptions`, held signers included), retrying a failed open up to `attempts`
times (default 3, 250 ms apart), and returns a **new** `WebWallet` in `{ wallet, rejoin, skipped }`.
Drop the old handle: its `health()` reads `closed`, and its calls fail with `WalletStoppedError`
(workflow calls, `readPersisted`) or `DatabaseNotOpenError` (synchronous reads of its closed stores).
When every open fails it throws `WalletRecoveryError`, whose `cause` is the last failure.

A reopen restores the durable prefix: every commit made durable before the latch, and nothing after
it. With `group` (`{ oobi, group, alias, member, memberOobis, timeoutMs? }`, `member` being the local
single-signature member) and no local record of the group, it resolves the co-members' OOBIs and calls
`groups.rejoin`; `rejoin` is that typed result. Otherwise `rejoin` is null and `skipped` says why:
`no-group`, `group-recorded`, or `member-missing`.

`member-missing` means a wiped store: the member itself is gone, and only the host holds what adopts
it again. The host re-adopts the member with `wallet.hby.makeSignedHab(alias, undefined, { serder, sigers })` from the member's signed inception, holds its signer (`heldSigners` at open, or
`hby.mgr.hold`), resolves the co-members' OOBIs and calls `groups.rejoin`. Credentials, registry state
and exchanges are refilled from a co-member as the next section describes; `recoverWebWallet` does not
request them.

### Refilling an empty store from a co-member

A `joined` rejoin, from `recoverWebWallet` or `groups.rejoin`, carries `written`. `written: true` means this
call wrote the group record: the identifier was already a member and this store had no record of the group, so
it holds none of the group's credentials either. That is the signal to refill. `written: false` means the
record was already there and nothing is due. The request to the co-member and its response are the embedder's
own (a co-member's host answers it from its stores, as KERIA serves its REST API); keri-ts supplies both ends:

1. On the edge: re-adopt the member (`makeSignedHab` and its held signer), then `recoverWebWallet` or
   `groups.rejoin`. On `written: true`, ask the co-member for the group's credentials.
2. On the co-member: `listGroupDisclosures(hby, exc, group)` lists the group's completed disclosures, held and
   issued. For each Grant, `exportDisclosureStream(replaySources(runtime), hab, grant)` returns one
   CESR stream: KELs, the registry TEL, the Grant and its Admit, in dependency order. A KERI 1.0 disclosure also
   carries the credential TEL and the ACDC (what KERIpy `sendCredential` sends), because a v1 Grant and Admit do not
   restore the credential by themselves, and its stream has no leading genus-version counter. The group's presentation
   history is a separate read: `listApplyThreads(hby, exc, group)` lists each verifier request the group
   answered with every accepted exchange that followed (Apply, Offer, Agree, Grant and the verifier's Admit or
   Spurn), and `exportApplyThread(replaySources(runtime), hab, apply)` returns one Apply thread
   as a stream in the same form. Without it an answered request reads as unanswered after a refill. For a
   registry the group issues from, send the registry root copy to the edge member with `replicateRootCopy`; the
   root is a random salt held in the keeper, so nothing else gives it to the edge.
3. On the edge: pin each schema the credentials use (`credentials.pinSchema`; schemas are not in the stream),
   `credentials.importStream(bytes)` each stream (disclosures first, then threads, whose Grants re-present
   credentials the disclosures brought in), then `credentials.rebuild()`. Import accepts the stream as
   retained history (KRAM's window does not apply to it, so old exchanges are accepted); rebuild writes the
   `admitted.` rows of the held credentials and, once the root copy is in, the `issued.` rows of the group's
   own issuances, and returns the inventory. Rebuild checks a held row against the history it was accepted
   under, so a credential revoked since is still listed as held.

What is trusted: each artifact is verified on import (signatures, KEL anchors, the route's own checks) and
every row rebuild writes is checked against that evidence, so a co-member cannot forge a credential. Nothing
proves the set is complete or current: a co-member can withhold a disclosure or serve an older TEL, and the
edge cannot tell. An interrupted refill is repaired by comparing the two sides' `listGroupDisclosures` and
`listApplyThreads` and importing what is missing (compare per message, not per thread: a store can hold an
Apply thread's Apply from its mailbox and lack the Offer); import and rebuild are idempotent, so repeating a
stream or a rebuild changes nothing.

Known limit: a Grant in which the sender re-presents a credential that names a presentation registry
(`a.rd`) is refused on a retained import, because that registry needs the receiver receipt a retained exchange
does not carry ([message admission](../exchange/MESSAGE_ADMISSION.md)). A direct issuance Grant, which a refill
mostly carries, needs none.

### Keeper salt at open

`openWebWallet({ name, bran, salt })` takes the keeper's root salt as the qb64 of a 128-bit salt and hands it to
`openHabery`. A fresh store stores it as its root salt; a store that already has one keeps it, so a supplied salt that
differs rejects the open with `KeeperSaltMismatchError`, after the wallet closed everything it had opened and released the
lock (neither salt is in the message). A salt that is not a 128-bit salt rejects with `ValidationError` before any store
opens. Without `salt`, a fresh store makes a random one and an existing store keeps its own.

What the passcode and salt re-derive on a **fresh** store:

- the AEID and seed (from the passcode alone);
- the signator (`hby.signator`);
- every salty habitat, by name: `makeHab(name)` or `identifiers.incept({ alias })` on the same salt, the same
  namespace and the same inception options derive the same keys, hence the same identifier. Its KEL is not stored, so the
  inception is recreated, and the rest of the KEL (rotations, anchors) comes back by KERI replay from a peer or witness.

What they do not re-derive, because nothing in the salt determines it:

- held signers (`makeSignedHab`, `heldSigners`): the host keeps those keys, and the identifier is not derived from the salt;
- randy keys, which are random per identifier;
- registry roots, which are 128-bit salts stored encrypted in the keeper and sent to a group member as a root copy;
- the group record (members, thresholds, the proposals), which is wallet state, rebuilt by `groups.rejoin`;
- the wallet inventory (`issued.` and `admitted.` rows) and the exchanges and credentials behind it.

Retirement markers (the keeper's `pres.` rows) belong to the store and do not outlive it. A fresh store with the same
salt derives a retired identifier's keys again and accepts the alias; the guard against reusing a retired name protects
only the store that retired it.

### Held signers at open

A host that keeps an identifier's keys itself (`Habery.makeSignedHab`, ADR-0016) lends them to the Manager with
`Manager.hold`; they are never stored, so a reopen must lend them again. `openWebWallet` starts its runtime before it
returns, and a hold made after the open can come too late for the first mailbox poll, which would find no signer. Pass
the signers as `heldSigners` instead: a list of `Signer`s (`HeldSigners`), held by `openHabery` right after the
Manager is built and before the Habery exists, so before any runtime loop can sign. The option is on `HaberyArgs`, so
every opener built on `openHabery` (`createHabery` included) takes it, and `openWebWallet` forwards its own
`heldSigners`. It is a list, not a callback, because holding needs nothing but the signers.

Opening without a signer stays legal and does not end the runtime. Signer availability is state, read where it is
needed: every background loop reads `Hab.canSign()` in its pass and skips an identifier that cannot sign, `health()`
reports `signer-unavailable` with `Habery.unsignable()` (derived on read), and a later `Manager.hold` lets the
identifier act at once: it sends a `signerHeld` packet, and every worker looks at what it parked. A deadline still
passes while the signer is absent. Held signers only grow while the store is open; retiring an identifier drops its
own (`Manager.forget`), and there is no other release.

## The wallet-level API

(Composition note, read last: the namespaces below are classes that each hold one `WalletScope`, the wallet's collaborators
and the single place an app's promise meets the runtime's scope; none extends a base class. `createWalletApi` builds them
once, and the classes are exported as types only. Every option and outcome a method takes or returns is a named type
(`TimeoutOptions`, `ReceiveOptions`, `UnblindOptions`, `PresentWaitOptions`, `ProposalListOptions`, the `*Outcome` and
`*Result` unions), so a signature never carries an inline object or union.)

Promise-returning, typed, and the wallet owns the Effection bridge (`wallet-api.ts`):
an app never calls `run(...)`.

| Call                                         | Result `outcome`                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------- |
| `identifiers.incept(opts)`                   | `complete`, `incomplete` (with `reason`), `timed-out`                                 |
| `identifiers.rotate(pre, opts)`              | as `incept`                                                                           |
| `identifiers.complete(pre, opts)`            | as `incept`; retries receipts and the delegation wait                                 |
| `identifiers.retire(pre)`                    | synchronous `RetiredIdentifier`; see below                                            |
| `oobis.resolve(url, opts)`                   | `resolved`, `failed`, `timed-out`                                                     |
| `mailboxes.add / remove(pre, mailbox, opts)` | `authorized` / `revoked`, `rejected`, `timed-out`                                     |
| `credentials.pending(pre?)`                  | pure read of Grants awaiting consent                                                  |
| `credentials.receive(grant, opts)`           | `admitted` (with `delivery`), `ended`, `timed-out`; for a group also `needs-approval` |
| `credentials.resendAdmit(grant)`             | `delivered` or `undelivered` delivery state                                           |
| `credentials.issue(opts)`                    | `issued`, `ended`, `timed-out`; for a group also `needs-approval`                     |
| `credentials.present(input, opts)`           | `delivered`, `ended`, `timed-out`                                                     |
| `credentials.requestProof(pre, options)`     | the verifier's `apply`, as `present`                                                  |
| `credentials.presentations(pre?)`            | pure read of pending presentation Grants                                              |
| `credentials.unblind(grant, opts)`           | `unblinded`, `ended`, `timed-out`                                                     |
| `credentials.importStream(bytes, opts)`      | the importer's `CredentialImportResult`; see refill                                   |
| `credentials.rebuild()`                      | the inventory, after recording imported history                                       |

Every call that waits takes `timeoutMs` (defaults in `WALLET_TIMEOUTS`). After `timed-out` the
operation keeps running in the runtime; `receive` and `unblind` called again resume it, and a
finished `issue` is recorded in the inventory by the wallet's own `ChangeSink`. `receive` records
the admission before it delivers the Admit, so consent is on record whatever the network does.
`issue` takes an optional `registry`; omitted, each issuance gets a fresh registry, because a DH
exchange derives a registry's root with the recipient and the registry takes it once.

`health()` returns `ok`, `latched` (a persistence write failed), `stopped` (the runtime task ended
without `close()`; `cause` says why: a fault in any runtime loop ends the runtime), `relay-unresolved`
and `relay-unauthorized` (relay onboarding is incomplete; see
[Delivering through an agent](#delivering-through-an-agent)), `mailbox-unreachable` (the runtime gave
up telling a mailbox a rotated KEL; see below), `signer-unavailable` (a local identifier's signer is
not held) or `closed`. Precedence: `closed`, `stopped`, `latched`, `relay-unresolved`,
`relay-unauthorized`, `mailbox-unreachable`, `signer-unavailable`, `ok`. Each is derived when read. A
call on a stopped or closed wallet rejects with `WalletStoppedError`.
`mailboxes.publication(pre)` and `mailboxes.waitForPublication(pre)` report where each mailbox stands
in being told the identifier's KEL.

Group identifiers use the group surface in the next section.

## The group wallet surface

A group acts through its members' separate consents, so the wallet's group API is organised the same way
(`src/web/group-api.ts`). The proposer starts something; every other member sees the same item in one list and
consents with one call; the runtime's Counselor and owners finish the work. The app only consents.

| Call                                      | What it does                                                                                                                |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `groups.incept / rotate / interact`       | Propose the event as this member (`proposeGroupInception`, `...Rotation`, `...Interaction`) and wait on the Counselor       |
| `groups.join(id, { alias })`              | Approve an inception (or the rotation of a group not joined yet) under a local alias                                        |
| `groups.status(event) / wait(event)`      | Read or wait on the Counselor for a group event                                                                             |
| `groups.inceptRegistry(group, name)`      | Propose the group's ACDC v2 registry (`proposeRegistryEvent`)                                                               |
| `groups.proposeMailbox / completeMailbox` | Propose the group's mailbox role; once approved, post it to the provider                                                    |
| `proposals.list({ group?, all? })`        | One typed list: key and reply events, registry events, group IPEX messages, group issuance Grants and what their rounds ask |
| `proposals.approve(id, opts)`             | Consent to that one item; the wallet picks the call from its kind and waits                                                 |
| `proposals.dismiss(id)`                   | Remove an event proposal's notices (KERI has no reject message; 0 for kinds that raise none)                                |

`proposals.approve` calls `approveGroupProposal` for events and registry events (then waits on the
Counselor), `approveGroupIpex` for a group IPEX message, `approveGroupIssuance` for a group issuance Grant, and
`approveGroupRoundProposal` for the DH query, DH reply or registry update of that Grant's round (types `qry`, `rpy` and
`bup` of family `issuance`). After the last two it waits until the issuance is over or needs this member again. It returns `complete`, `approved` (consent recorded, nothing further observable, as for an
endpoint-role reply), `ended` (with a `reason`) or `timed-out`, each with the status read at return. Group event
waits return `complete`, `superseded`, `unknown` or `timed-out`.

The credential calls select the group path when the identifier is a local group:

- `credentials.issue({ pre: group, registry, ... })`: any member may propose the Grant, and it then runs the key exchange
  for the group. The registry must already exist (`groups.inceptRegistry`). Other issuer members consent through
  `proposals.approve`, each item by itself: the Grant, then the query, then the registry update. The proposer's call signs the
  Grant alone: it returns `needs-approval` when its query waits, and it approves that and then its registry update in
  `proposals.list()` too, before the others see them. Nothing is signed for any member without that call. An app that wants to approve for its user makes the call itself.
- `credentials.receive(grant)`: a holder group member approves the DH exchange, returns `needs-approval` when the group's reply
  waits in `proposals.list()` (approve it, then call `receive` again), waits for the issuer to finish the exchange, then proposes the Admit, or approves the Admit another member proposed for that Grant, waits until the group's
  Admit is accepted and records the admission. The elected lead member delivers the Admit (`delivery: by-lead`).
- `credentials.present({ verb: "grant", pre: group, ... })` proposes the group's Grant (`proposeGroupPresentation`);
  the other members approve it as a proposal and the lead delivers it.
- `credentials.unblind(grant)` requests the proofs as the disclosee or answers as the discloser
  (`requestUnblind` / `answerUnblind`); every member must name the same `proposer`, which defaults to the member
  the group's latest event elects.
- `credentials.pending(group)` lists the pending Grants addressed to the group.

A group inception checks that every other member can be reached (an end role is known for each, so resolve their
OOBIs first) before it creates the group habitat; otherwise it rejects and nothing is left behind, so the same alias
can be tried again (`proposeGroupInception`, so the CLI behaves the same). A group issuance is recorded in the wallet
inventory when it completes, for the member that proposed it and for one that consented through `proposals.approve`, through
the same `ChangeSink` reaction as a single-signature issuance. A member that did not sign the update may not hold the registry root yet; its
recorder then stays registered and tries again on the next issuance change or when the root is retained (the proposer's `issued` result carries
`recorded`). `proposals.approve` for a Grant tracks the recording on every call until the credential is in the inventory, so a page that reloaded after its consent records it on the next call.

## The workflow contract

Defined in `app/runtime/workflow-contract.ts` and followed by every library workflow:

- `begin*` is an explicit operation that returns after local commit. A consent call may sign.
- `*Status` is a pure synchronous read of durable state.
- `waitFor*` only observes. It starts no worker and returns `WaitResult`: `settled` or
  `timed-out`, each with the status read at return. Remote and time-driven outcomes are values;
  only caller-contract, invariant and infrastructure failures throw. It takes `runtime.results` first and `timeoutMs`,
  and sleeps until a committed fact concerns what it waits for: `waitForOobi(runtime.results, { db }, url, { timeoutMs })`.
  The state it waits for changes only while the runtime's workers run. A component of the host's own can sleep on
  accepted exchanges, registry events and saved credentials: connect its Deck to `runtime.applicationWork`.
- Owners publish a `WorkflowChange` (`kind`, `id`) to a `ChangeSink` after commit. Every component of a runtime reports
  to the one sink you pass as `operationStores.changes`, or to the Signaler without one. The sink is a
  hint: consumers re-read status. A sink must not throw; what yours throws is logged, that change is lost to it, and no
  worker ends. The one change that is not an identity to re-read is `KramRefusedChange`, which carries its facts (see
  below).
- Nothing in an operation blocks on a remote without a timeout. The [waiting-work policy](WAITING_WORK_POLICY.md) lists them.

### Refused remote messages

When this receiver's KRAM refuses a message another party sent, in a mailbox poll or on ingress, the runtime pushes a
`KramRefusedChange` (`kind: "kramRefused"`, `id` the message SAID, `refusal` a `KramRefused`) to the same
`ChangeSink`. Unlike a workflow change there is no status to re-read, so `refusal` carries `sender`, `ilk`, `route`,
`reason`, the message `stamp`, a `deadline` (absent for `unknownThread`) and the exchange id `xid` when the message
has one. With the Signaler sink it appears as a signal on `/workflow/kramRefused`, collapsed per SAID. A local caller
never gets it: its own call already reports the refusal.

An exchange refused because too many like it already wait is pushed as a `ParkedLimitChange` (`kind: "parkedLimit"`, `id` the
message SAID, `refusal` with `sender`, `route` and the `limit` that was reached). The caps are the runtime option
`parkedLimits`; see [the policy](WAITING_WORK_POLICY.md#exchanges-strangers-leave-waiting).

A holder declines a pending issuance Grant with `spurnIssuance(operations, grant, text)` and delivers the Spurn with
`deliverIssuanceSpurn`; both sides then read `spurned`. A Spurn that the holder's wallet sent by itself has a `code`
(`dhke-unopenable` or `dhke-unsupported`). An `expired` status names the `phase` that did not finish: `declare` (no consent),
`agree` (no key exchange) or `commit` (the issuer had the reply and did not stage its update). `headUnopenable` means that an
update of the issuer did not open under the agreed root, or that none came by the end of the exchange, and the holder kept
nothing. In the first case the holder's wallet sends the Spurn `dhke-unopenable` by itself while the Grant lives.

`suiteUnsupported` means that the peer's public key has a CESR code (`keyCode`) this side derives nothing from. A holder reads it
before consent too, and the entry of `pendingIssuanceGrants` then has `unsupportedKey`: decline the Grant with `spurnIssuance`, or
consent, which ends the exchange and tells the issuer. An issuer reads `peerKeyStatePending` while the holder's witnesses have
not confirmed that the keys of its reply are current.

A Grant asks for no anchor unless the issuer proposes it with `anchor: true`, which writes `ax`. The Grant is then anchored in the
issuer's KEL and the holder anchors its Admit in its own. A group can do neither, and refuses by name.

A `done` issuance has a `phase`. For an issuer: `issued` while the holder's Admit is awaited, `shared` once it is accepted, and
`unconfirmed` when the exchange ended without it. The credential is issued in all three. For a holder: `admitted`.

A restart needs no action from the user: an individual's round goes on where it was, on both sides. A round that was given up
needs a new Grant under a new opener, because one transaction has one round.

What a `KramRefusedChange` proves is narrow: a message signed by `sender` arrived too late (`timeliness`), after its exchange closed
(`lifetime`) or outside any live exchange (`unknownThread`). It does not prove the sender is misbehaving now. For a
multi-key sender one valid signature is enough to produce it, and old authentic bytes re-posted after the replay row
was pruned produce it too. Match `xid` against the exchange the user is waiting on and treat the rest as
informational: an application that re-reads mailbox history gets a burst of them.

Only these three reasons are signalled. `timestamp`, `replay` and `authentication` are reachable by anyone who can post
bytes, so they appear only in the log. The change is transient: it is lost on restart, and nothing
durable backs it.

## Operation owners

`runtime.operations` (a writable Habery's runtime always has it) holds in-memory live tables whose
status is derived from the protocol stores:

| Owner          | Consents (may sign)                                                                                                                                                                                                      | Pure reads and waits                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `issuance`     | `proposeIssuance` (or `prepareIssuanceGrant` then `beginIssuance(ops, grant)`), `approveIssuanceExchange(ops, grant)`, `receiveIssuance` or `admitIssuance(deps, grant)` then `deliverIssuanceAdmit` (`admitAndDeliver`) | `issuanceStatus`, `pendingIssuanceGrants`, `waitForIssuance`    |
| `presentation` | `present` (offer, grant, apply, agree, spurn)                                                                                                                                                                            | `presentationStatus`, `waitForPresentation`                     |
| `unblinding`   | `requestUnblind(ops, grant, options?)`; `answerUnblind(ops, grant, options)` for a group discloser (an individual discloser answers its own Grant's queries with no consent call)                                        | `unblindingStatus`, `pendingPresentations`, `waitForUnblinding` |
| `groupIpex`    | `proposeGroupAdmit`, `proposeGroupIpex`, `approveGroupIpex`                                                                                                                                                              | `groupIpexStatus`, `groupIpexProposals`, `waitForGroupIpex`     |

The party is derived from the Grant: the issuer is the credential registry's identifier, the holder is the Grant's
recipient, and an Unblind's party is the Grant's recipient (the disclosee) or its sender (the discloser). So
`beginIssuance(ops, grant, auths?)`, `approveIssuanceExchange(ops, grant)`, `admitIssuance(deps, grant, options?)`,
`requestUnblind(ops, grant, options?)` and `answerUnblind(ops, grant, options)` take no habitat; `UnblindingOptions`
carries `states` and, for a group, the `proposer`. `receiveIssuance(results, ops, input)` is the whole individual holder path
(approve the DH exchange, wait, then `admitAndDeliver`) with the outcome `admitted`, `ended` or `timed-out`, and calling
it again after `timed-out` resumes. `admitAndDeliver(deps, input)` signs the Admit, runs the host's `onAdmitted` step once
before delivery (the wallet records its consent in its inventory there) and delivers within a budget; a failed or
expired delivery is a value, and `deliver: false` leaves the bytes to the caller.

An exchange lives until its KRAM deadline: the opener's stamp plus the exchange window `xl`, by default
[seven days](WAITING_WORK_POLICY.md#what-an-ipex-exchange-waits-for) for IPEX. Once it passes,
`issuanceStatus` reads `expired` with the Grant's `deadline` while the pending Grant is still stored. KRAM prunes the
Grant's cache row at that deadline and the escrow sweep then ejects the Grant itself; from then on `issuanceStatus`,
`approveIssuanceExchange`, `beginIssuance` and `receiveIssuance` throw `KramRefusedError` (a `ValidationError`) with
`refusal.reason` `lifetime` and `refusal.deadline`, so a wallet can say the Grant expired, and when, instead of
reporting an unknown Grant. `Exchanger.exchangeExpiry(said)` is the read behind this: it keeps answering after the
prune from the stored opener's own stamp, and after the ejection from what this process remembered when it ejected the
Grant. That memory is not durable, so after a restart an ejected Grant reads as unknown again. `pendingApplies` uses the
same read, so an Apply past its deadline stays out of the list after the prune; with KRAM off an Apply has no lifetime
and is listed with `deadline: null`.

A Habery can hold both parties of one Grant (a host with two tenants: a member of the issuing group and a member of the
receiving group, or an issuer and a holder). The issuance owner then keeps one live operation per party,
keyed by the Grant and the party (`partyKey(grant, role)`; read them with `liveOf(grant, role?)` and `endedOf`). The
consents name their party by the call (`beginIssuance` and `approveGroupIssuance` are the issuer's, `approveIssuanceExchange`
and `approveGroupIssuanceExchange` the holder's), so none can pick the wrong side. The reads and waits, `issuanceStatus`,
`waitForIssuance` and `abandonIssuance`, take an optional `IssuanceParty` (`{ role }`); without it a Habery that holds both
answers for the issuer and says so in the status `role`, and one that holds a single party answers for it as before. A
side of the Grant is finished (`partyComplete`) when it has its own proof of the root, not merely when the Grant is
accepted. An outbox message for a recipient that is an identifier of the same Habery takes the ordinary reactor path in
process, and a local group's members that are not held there are delivered to. Presentation and group IPEX operations are
the sender's alone, so they need no party. Unblind keeps one live operation per Grant and does not yet support a Habery
that holds both the requester and the responder of one Grant; that is the same re-keying.

### When background work runs

Every background loop is a worker with one input Deck of packets (`app/runtime/doing.ts`). It runs a pass when its Deck
holds a packet or at the earliest retry or expiry time it holds, and at no other time. There is no sweep, no rest between
passes and no pacing option: an idle wallet runs nothing, so there is nothing to slow down in a background tab or on
battery. What a host can set is how often the network is used: `mailboxPolling`, `operationRetry`, `kelPublishRetry`,
`counselorReceiptRetry` and `issuanceQueryResendMs`.

A worker with nothing waiting reads no store and arms no timer. `runAgentRuntime` connects the fact ports of the
store objects (`Baser.facts`, `Manager.facts`, `Reger.facts`, the registry store's `facts`) to one fact router and
sends `started` to each store worker, which gives it one look at rows already stored. A port takes one reader, so run
one `runAgentRuntime` per store at a time. After a write that bypasses the protocol processors, the writer sends the
matching fact (`db.pinSchema` does this for schemas). A second process writing the same keystore is not supported: its
writes are never noticed. An embedder that composes the workers itself must run `runtime.respondant.respondDo` and route
`kel` and `signerHeld` facts to `runtime.respondant.work`, or no receipt or answer is signed or sent.

Time-driven behavior: an unsignable receipt or reply waits 1 hour and an unsendable query 5 minutes; a reply or
TEL query that found no signer key state is asked again after 8 s, doubling to 60 s, on a later escrow pass; a relay
OOBI is retried every second; TEL publication and delegation sends back off from 1 s to 60 s; the delegator anchor
query repeats every 8 s. A signal expires at its own time (`Signaler.SignalTimeoutMs` after its `dt`). A live operation
holds its retry, resend and Grant expiry times; a mailbox publication holds its next attempt.

`openWebWallet` and `runAgentRuntime` run all of these. A host that composes an owner itself gives it a `WorkPort` as
`owners` and runs `workerDo(work, clock, (packets) => owner.processOnce(packets))`. Calling `processOnce()` without packets
is one full look, for a command that runs passes by hand.

### Failures, retries and what is durable

A failure of one operation ends that operation as `failed`; remote, network and validation outcomes never escape an
owner pass. What does escape (a store fault, missing durable state such as a `MissingDurableStateError`) ends the
owner loop and `runAgentRuntime`, and the wallet reads `stopped`. A halted loop is not a fault. Issuance, presentation and Unblind (single and group) deliver
through one `DeliveryOutbox`: a failed message keeps its signed bytes and is retried with a doubling delay until the
Grant's deadline, or, for an operation with no deadline, until failures have lasted a bound (10 minutes), when it ends
`failed`. An individual issuer whose update is staged does not end that way: it stays active, tries the anchor again and reads
the reason as `failure`, until it succeeds or `abandonIssuance` ends it. An active status reports a retrying delivery as `failure` (`attempts`, `reason` with the error's `cause` chain
flattened, `retryAt`); presentation status has no `attempts` or `blocked` fields any more.

The waits are injectable through the runtime options, with the production values as defaults: `RetryPolicy`
(`baseMs`, `maxMs`, `boundMs`; `DEFAULT_RETRY_POLICY` is 1 s, 30 s, 10 minutes) for `operationRetry` (delivery retries),
`counselorReceiptRetry` and `kelPublishRetry` (`DEFAULT_KEL_PUBLISH_RETRY`, 1 s doubling to 60 s with a 5 minute bound);
`issuanceQueryResendMs` for the first repeat of the issuer's DH query (the gap then doubles up to one hour); and `mailboxPolling` (request-open, poll-window,
read-idle and refusal back-off times). Group issuance keeps the production delays.

Two requests are durable so a restart does not lose what KRAM would drop as a replay: a DH query that reached an Issuee
before its consent (`Baser.heldq`, keyed by holder and exchange id, for as long as the Grant is pending) and an Unblind request a discloser has accepted and owes a reply
to (`Baser.heldu`, keyed by discloser and exchange id, removed when the operation ends). No `ipexQueries` runtime option
exists. The issuance owner rescans for resumable Grants every `ISSUANCE_SWEEP_MS` (5 s) rather than once, so a member
that reloaded while its registry update awaited the other members resumes when the update is accepted.
Compiled schema validators are cached: `validateSchema` keeps the compiled validator of a fully resolved schema closure
per store, keyed by the verified root SAID (at most 256 per store, oldest evicted), so a Grant that waits in escrow does
not recompile its schemas on every retry; a missing or invalid result is never kept.

Presentation selects credentials from the embedder's inventory through
`OperationStores.views`; `openWebWallet` binds it to its `Wallet`. Without it only replies and
`apply` can be presented.

Unblind is keyed like issuance: one live operation per Grant and party (`unblindingKey(grant, role)`, read with `liveOf` and
`settledOf`), so a Habery that holds both the discloser and the disclosee of a presentation runs both sides.
`unblindingStatus`, `waitForUnblinding` and `abandonUnblinding` take an optional `UnblindingParty` (`{ role }`); without it
a Habery that holds both answers for the requester and says so in the status `role`. A recipient held in the same Habery
takes the bytes through the reactor in process (the `reactor` dependency).

An Unblind must be requested before the verifier answers the presentation. The discloser consents to answer queries
about a live presentation, and the terminal response (an Admit or a Spurn) ends that authority, so `requestUnblind` after
an Admit throws `PresentationClosedError` (a `ValidationError`) saying so. This is by design, not a gap: a verifier that
admits first cannot audit later through the discloser. An Unblind also opens only updates derived from the registry root:
an update blinded with a random blinder (what `Registry.blind` produces without custody) can be opened only by its author or
from an opening the author published, so a holder cannot answer for it; revoke a DH-issued credential through the custody
path (`RegistryAuthor.stage(registry, credential, "revoked")`), which derives the opening from the root the holder shares.

A verifier cannot Admit a presentation of a credential the issuer has since revoked: signing an Admit requires the graph
to be currently authenticated for new use (`proposeGroupAdmit` and `admitIssuance` refuse with "Current authenticated
graph acceptance is required before signing"). That is intended, because an Admit states that the verifier accepts the
credential. What a verifier answers instead depends on how the Grant began. A Spurn rejects an Apply, an Offer, an Agree
or a _flow-starting_ Grant (one with no prior, an unsolicited presentation), as in KERIpy (`ipexing.spurn` and its receiver
refuse a Grant that has a prior, and the ACDC specification lists no rejection of a Grant at all). A Grant that answers the
verifier's own Apply or Agree cannot be spurned: `proposeGroupIpex` and the individual builder refuse it ("Only a
flow-starting Grant ... may be spurned"), because a KERIpy peer would drop that Spurn. For it the verifier simply does not
Admit, and keeps the presentation Grant and the registry state as the evidence (the revoked head is on the registry; an
Unblind before any response opens it). The group path is the same builder, so it refuses the same Grants.

A discloser whose presentation closed before it was asked (the verifier already held the opening, settled with no query, and
answered) ends its Unblind `unneeded`, which is not a failure; `answerUnblind` after the close returns at once with that
status. A query whose registry updates are anchored by an issuer event the discloser has not received is held (`heldu`, the
durable record of an owed reply), the issuer's KEL is requested through an ordinary missing-state query, and the query is
answered when the event arrives; if it never does, the Unblind ends at the Grant deadline with a reason naming the missing
anchor.

Restart behavior: status after a reopen is what the protocol stores prove. In-memory only: the
transient phases, `abandoned` and `failed` reasons, consent times, and the destinations of a
delivery. An individual's issuance goes on after a reopen, also when the process ended between staging and anchoring the
update. A group issuance that had not anchored reads `interrupted` and needs a new Grant.
`resendPresentation(ops, said)` and `rebuildIssuanceAdmit(deps, admit)` rebuild a signed message
from stored signatures and deliver it again without signing.

## Groups

Group work is a set of explicit library calls plus the `Counselor`.

- **Proposals.** A member proposes with `proposeGroupInception`, `proposeGroupRotation`,
  `proposeGroupInteraction` or `proposeGroupEndpointRole`; each creates this member's event,
  hands it to the Counselor, publishes the proposal and returns without waiting. Other members
  see proposals with `listGroupProposals` / `findGroupProposal` (pure reads), approve with
  `approveGroupProposal(deps, said, ...)` (calling it is the consent; nothing prompts), or hide
  the notice with `dismissGroupProposal` (KERI has no reject message). Registry events use
  `proposeRegistryEvent`; legacy credential events `proposeCredentialRegistry`,
  `proposeCredentialIssue`, `proposeCredentialRevocation`; a group mailbox role
  `proposeGroupMailbox` then `completeGroupMailbox`; a group delegator's approval
  `proposeGroupDelegationApproval` then `requestDelegatedEvent`.
- **Counselor.** `runtime.counselor` completes group events on KERIpy's `gpse`, `gpwe`, `cgms`
  rows: signature stage, witness receipts judged against the event's own witness set, and
  delegation. It acts only on events registered with `start` or `supply`, survives restarts, never
  signs, and lets a non-elected member submit receipts after `fallbackAfterMs`. An event that does
  not complete within seven days is no longer counseled and reads `unknown`; `start` takes it up again
  ([waiting-work policy](WAITING_WORK_POLICY.md)). Observe it with `waitForGroupEvent`. A group habitat is held across a reopen even while its inception is
  unaccepted.
- **Issuance and Admit.** A group issues or receives a v2 DH credential through `runtime.operations.issuance`. The
  group is derived from the Grant, the proposal or the credential's registry, not passed in:
  `proposeGroupIssuance(ops, draft, options?)` (the proposer's consent to the Grant),
  `approveGroupIssuance(ops, grant, options?)` (another issuer member's consent),
  `approveGroupIssuanceExchange(ops, grant)` (a holder group member) and `groupIssuanceProof`. The member that proposed the
  Grant runs the key exchange; there is nothing to choose. The query, the reply and the registry update of the round each
  wait for `approveGroupRoundProposal(ops, id)` in every member's host, first in that of the member that made it; `groupRoundProposals(ops)` lists them. A member
  the group completed without (signing weight 0, offline, or one that left after contributing) needs no call: the owner
  follows each pending group Grant for it, signs nothing, and accepts the Grant once the member holds the registry root
  (`/registry/root`) or another member's public proof (`/multisig/ipex-proof`). A follow without either ends `expired`
  at the deadline. `takeGroupIssuanceProof(ops, proof)` takes a proof supplied as bytes. A member that has a root
  but not yet the update's proof reads `proving`; a holder member without the root reads `awaitingRoot`.
  Admit (`approveGroupIpex`) stays an explicit consent, and throws `AwaitingRootError` for a member that cannot read the
  credential yet. A round whose update the issuer lost is ended with `abandonIssuance` before the same registry is
  accepted again under another Grant: nobody can tell a holder that it was lost. `groupIssuanceProposals` lists what
  a member may consent to and `pendingGroupGrants` the Grants addressed to a group. A group's Admit or other v2 IPEX message goes through
  `runtime.operations.groupIpex` (`approveGroupIpex(ops, said, options?)`). A consent whose message this member's own
  KRAM refuses (an Offer past its exchange lifetime) throws `KramRefusedError`; an operation whose later collection is
  refused ends `expired`, with the KRAM reason and deadline, instead of retrying until its wait times out. A group presents through
  `proposeGroupPresentation`, with a presentation registry too (the registry update is proposed first and the member's
  Grant contribution waits for it, phase `awaitingRegistryUpdate`), and proves with `requestUnblind` / `answerUnblind`
  naming a `proposer`. Root copies for the other members come from the runtime's `RootReplicator`, which derives what is
  owed from state and records sent copies in `rrsn.`; `RegistryRoot` publishes a `root` change when it retains one.
- **Replacing the local member after a rotation.** A group habitat records one local member, the
  habitat that signs, polls and contributes for it. Membership changes only by a rotation; the record
  does not follow one. When a rotation removes the recorded member and another habitat of the same
  Habery is now a member, `replaceGroupMember(runtime, { group, member, smids, rmids })` (the wallet's
  `groups.replaceMember`) re-points the record and ends the work bound to the old member. It creates no
  event and signs nothing. `Habery.joinGroupHab` does the record and refuses unless the group has
  accepted key state, the recorded member is in neither its signing nor rotation members, and the new
  member is in one of them; the caller's lists are never consulted for that decision. The record keeps
  its name, domain and other fields, and its stored member lists are brought in line with accepted state.
  What is keyed by the group stays: registry roots (`rroots`), mailbox cursors and the credentials the
  group holds, so the new member needs no root copy from a peer when the Habery already holds the
  group's roots. `kpub` re-posts the new member's KEL. The call drops the durable rows that address the
  group to the old member (root copies escrowed for it, markers of copies sent to it). The runtime call
  also ends, as `abandoned` with the reason, every live issuance whose party member
  is the old member and every live Unblind that holds it; ending releases their held
  `heldq`/`heldu` rows. They are not carried over: start a new proposal. Group IPEX messages and
  presentations keep no member binding and run on. An exchange the old member led is not resumed.
  Last, the call retires the old member (`retireIdentifier`, below) unless `keepPrevious` is set or
  the runtime still needs it. The result's `previousMember` says which: `{ kind: "retired", retired }`
  or `{ kind: "kept", reason }`. A kept member does not fail the replacement; it is kept when it is
  still a member of another local group, a delegator, a registry issuer, or has live work, and the
  reason names which. After a replacement that retired the old member, `health()` reads `ok` once
  the poller and the publisher have answered the `habitat` packet, with no special case.
- **Rejoining a group after a lost store.** When a host loses its store but keeps its member (a
  held-signer member re-adopted at open with `makeSignedHab`), the group record is gone while a
  co-member still holds the group's KEL. `rejoinGroup(deps, { oobi, group, member, alias, timeoutMs })`
  (the wallet's `groups.rejoin`) resolves the group's OOBI, waits on the runtime clock until the
  group's key state is accepted locally, reads the signing and rotation members of its latest
  accepted establishment event, and records the group with `joinGroupHab`. Membership comes from
  accepted state and its member lists only, never from caller lists and never from signing weight,
  so a weight-0 member rejoins like any other. Key state names keys, not members: every member's KEL
  must be local to attribute them, and a group OOBI carries only the group's KEL, so resolve the
  co-members' OOBIs first. Outcomes are values: `joined` (with the members used and `written`),
  `not-member`, `oobi-failed`, and `timed-out` with `waiting` set to `oobi`, `group-key-state` or
  `member-key-state`. Only `joined` writes a record; a record already naming the member returns
  `joined` with `written: false` without any I/O, and one naming a different member throws (use
  `replaceGroupMember`). The join sends a `habitat` packet, so the poller, KEL publisher and root replicator
  look at the group. Rejoin restores the record only; `written: true` says the credentials, registry state
  and exchanges are due from a co-member (see "Refilling an empty store from a co-member").
- **Retiring an identifier.** `retireIdentifier(runtime, pre)` (the wallet's `identifiers.retire`)
  retires a local single-signature identifier: `Habery.retireHab` deletes its `habs.` record, its
  name and the Keeper's stored keys, and the runtime then releases its held signers, stops its
  mailbox poll workers (the `habitat` packet makes the poller halt them, and they leave no signer condition), deletes
  its mailbox poll cursors (`tops.`) and its KEL publisher rows (`kpub.`). It makes no event and signs nothing. `retireIdentifierRefusal(runtime, pre)` is the
  pure read behind it: before any write it refuses a group, a local group's member, a local
  habitat's delegator, a registry issuer, an identifier with a pending delegated event or pinned as a
  delegation proxy, the habitat of a live issuance or Unblind, the source of a queued Poster event,
  the signer of a queued query, and the querier's configured signer. What retirement keeps, so
  BADA/RUN acceptance and replay protection still hold: the KEL and its attachments, `states.` and
  key-state notices, every accepted reply the identifier authored or that names it (end-role and
  location records, reply SADs, date-times, signatures and seal couples), transaction-state notices,
  KRAM cache rows, stored exchanges and credentials, and Keeper `rroots.` rows. The identifier is
  afterwards an ordinary remote one. Retirement is one-way: the retired name cannot be reused with
  the same salt and namespace (the Keeper refuses an inception that derives the retired keys), and
  the seeds of salt-derived keys stay derivable from the Keeper's root salt and the name, so
  deleting them is not secret erasure.

## Mailboxes and rotation

A mailbox is authorized by an accepted `/end/role/add` for the identifier, which `addMailbox`
(or `mailboxes.add`) posts to the provider as `application/cesr`. The runtime polls each
authorized mailbox. A mailbox authenticates a poll against the KEL it holds for the identifier, so a
rotation has to reach it. Telling it is the `KelPublisher`'s job (`app/mailbox/kel-publisher.ts`,
`runtime.kelPublisher`):

- **Packets and its own fiber.** The publisher sleeps until something it depends on is committed: an accepted event or
  late receipt of a local identifier, a stored authorizing seal, a mailbox role or address, or a new habitat. A packet
  only says where to look: what is owed is derived from state.
- **A durable record.** `Baser.kpub.` keeps, per (identifier, mailbox), the establishment event whose KEL the
  mailbox last answered 2xx for, and a `failed` entry when publishing used up its budget. A post is owed unless the
  record shows the identifier's latest establishment event, so a bare `Hab.rotate`, a crash or a
  one-shot host (the CLI runs a pass after a rotation) loses nothing. Groups are included.
- **When it posts.** An event is published once it is fully witnessed and, for a delegated identifier, its
  authorizing source seal is stored. A host that cannot take a multi-message stream (KERIpy answers 400 or 406) is
  recorded as told, because it does not authenticate polls.
- **Retry and give-up.** A failed post is retried after 1 s, doubling to 60 s, and given up when the next attempt
  would start more than 5 minutes after the first (`KEL_PUBLISH_BUDGET_MS`). Giving up writes `failed` to the record
  and publishes a change. The runtime never fails because a mailbox is unreachable.
- **What re-arms a given-up entry.** A new rotation of the identifier, a successful poll of that mailbox, a
  new address or role of the mailbox, a 403 to a poll of it, `prompt`, or the next runtime open (memory starts
  empty, so each owed entry gets a fresh budget). A mailbox that goes on answering 403 is given up on 5 minutes after the
  first one, even if it takes the KEL each time; after that a further 403 re-arms nothing, and the others in this list do.
- **Observing it.** `kelPublisher.status()` reads every (identifier, mailbox) as `published`, `pending` (being
  sent or waiting out a retry delay), `waiting` (gated: unwitnessed, unanchored or no URL) or `timed-out`, and
  `kelPublisher.waitForPublication(runtime.results, pre, { timeoutMs })` observes until every mailbox of `pre` is `published` or
  `timed-out` (a `WaitResult`). The wallet wraps them as `mailboxes.publication(pre)` and
  `mailboxes.waitForPublication(pre)`, and `health()` reports `mailbox-unreachable` (with the identifier,
  mailbox and last reason) while an entry is `timed-out`.

### Who may read a mailbox

On a keri-ts host a transferable identifier's mailbox is read by the identifier itself (its current threshold met) and,
for a group, by any signing member that polls as itself with `q.i` set to the group, which is also the shape
KERIpy's `GroupHab.query` emits. The member must meet its own current threshold and provably have controlled a
group-current key (a poll signature by a key in both key lists, or a verifying signature by such a key on an
establishment event in the member's KEL), so a member that rotated ahead of its group is still served. Forwarded mail
is plaintext CESR unless the sender used ESSR, which makes this check the read protection. A KERIpy host does no
read authorization of `mbx` queries at all, so a poll it accepts can be refused here. Two refusals are expected:

- **The host does not hold the member's KEL.** The keri-ts poller and `KelPublisher` submit it (a local group's
  submission carries the signing member's KEL). A KERIpy member's poller does not, so its KEL has to reach the host
  by OOBI or a mailbox add first; until then its poll is refused with 403.
- **A rotation-only member.** A member named only in the group's `rmids` holds no current group key and is refused
  until a rotation makes it a signing member.

### The mailbox poller

The poller is a state machine (`mailbox-poller.ts`). Each poll ends in a `PollOutcome` (`served`, `no-response`,
`unreachable`, `unauthorized`, `refused`) and `nextPoll` turns it and the back-off state into the next action; only a
served poll resets the back-off, and an unreachable mailbox no longer stops the runtime. The poller does not post the KEL
itself: it puts a `polled` packet on the KEL publisher's input Deck. `unauthorized` (a 403) makes the publisher forget what the
mailbox was given and post it again, and the worker backs off. `served` re-arms a given-up publication. The poller
re-selects its workers when a packet names an identifier or endpoint it depends on: a subject's or member's key state, a
mailbox role, an endpoint address, a habitat, a held signer or the polled topics.

## Delivering through an agent

A wallet opened with `delivery: { aid, oobi }` is an edge: it signs locally and hands everything it sends to that
agent inside a `/fwd` exchange, queries and polls only the agent, and resolves other OOBIs by asking the agent
(`AgentRuntimeOptions.relay`, `app/delivery/relaying.ts`). An egress guard refuses any request to another origin
before it leaves the page. The agent runs relay mode (`tufa agent --relay` or `tufa mailbox start --relay`) and
forwards only for a sender that authorized it as its `mailbox`: the same role stores what is sent to the edge.

The agent is useful only once onboarding is done. `wallet.relayStatus()` lists what is still missing, derived from
accepted state on each call (`relayOnboarding`), and `health()` reports it as `relay-unresolved` (first step
missing) or `relay-unauthorized` (with the identifiers still to authorize). Take the steps in this order:

1. **Resolve the agent's OOBI** (`resolve-oobi`). The runtime queues it at open; `oobis.resolve(relay.oobi)` waits
   for it. This gives the edge the agent's KEL, end roles and location, which it holds and verifies itself.
2. **Authorize the agent for each single-signature identifier** (`authorize-member`):
   `mailboxes.add(pre, relay.aid)`. It goes to the agent's `/mailboxes` resource and carries the identifier's KEL.
3. **Incept the group**, if any: `groups.incept` as usual; the proposal reaches the co-members through the agent.
4. **Authorize the agent for the group** (`authorize-group`): `groups.proposeMailbox(group, relay.aid)`, the
   co-members approve it, then `groups.completeMailbox(group, relay.aid)` posts it.

What the agent can and cannot do. It can drop, delay, reorder and observe everything the edge sends and receives,
including plaintext CESR mail. It cannot forge or alter a signed message: the edge signs locally and every recipient
verifies against the signer's KEL, and the edge verifies what the agent returns the same way. The edge's view of
third-party key state is the agent's: it can verify that what it receives is valid, not that it is current, and an
agent can withhold a rotation. `sent` from Poster means the agent accepted the wrapper, not that the recipient
received it.

Refused behind a relay for now, failing closed as `TransportError` (`RelayOnlyError`) rather than going direct:
delegation, TEL receipting, witness TOTP registration and well-known authentication. Use `"direct"` for a wallet
that needs them.

## Known limits in 2.2.0

- A group issuer that ended between staging the registry update and anchoring it reads `interrupted`;
  the registry stays behind the unchanged DH refusal and needs a fresh registry. An explicit
  recovery action is planned.
- A DH registry takes one exchange. Against a KERIpy holder, which keeps the old rule and refuses
  a second exchange on a registry it holds a root for, the issuer needs a fresh registry.
- An Unblind request a discloser has accepted and owes a reply to is persisted (`Baser.heldu`), so a reopened
  runtime answers it with no resend. A group Unblind keeps its per-operation state (the members' wrappers it has
  taken in and the contributions) in memory (`GroupUnblind` in `unblinding-workflow.ts`); what a restart does to a
  partly contributed group reply is **unconfirmed**: the code shows the state is memory only and I found no test that pins the outcome.
- A rotation-only group member (in `rmids`, not `smids`) cannot read the group's mailbox until a rotation makes it a
  signing member, and a refused poll reports only 403 "Query requester is not authorized": the response does not
  say whether the requester's KEL is unknown to the host or its keys are not the group's.
- A KERIpy controller using a keri-ts mailbox after rotating is not told by its own runtime: only keri-ts runs the
  `KelPublisher`, so the mailbox learns of the rotation from a keri-ts runtime or by other means.
  **Inferred; not exercised.**
- A v1 identifier cannot take part in v2 issuance: a keri-ts peer refuses a v2 message for an
  identifier whose latest accepted event is v1 (observed in the browser lane). A KERIpy v1
  witness therefore cannot serve v2 IPEX.
- esbuild consumers must mark `node:process` external: `effection`'s `main()` lazily imports it
  (`packages/keri/README.md`). Vite and webpack need nothing.
- Firefox may leave `navigator.storage.persist()` pending behind a permission prompt.
  `WebWallet.storage` is a promise that never rejects and does not hold the open.
- A failed Admit delivery is reported as `undelivered`; `resendAdmit` repeats it, and an issuer
  that already took the first Admit may drop the repeat as a KRAM replay.
- A group member that consented to an issuance records the credential only once it can read the exact derivation
  opening, which needs the registry root copy. The copy arrives after issuance from the replicator; when the
  runtime retains it, `RegistryRoot` publishes a `root` change (the registry is the id), and the wallet's sink gives
  every tracked recorder another try. A member that signed the update records at completion. **Not exercised end to end.**
- A group inception that cannot reach a co-member is refused before anything is created. A proposal that is
  created and then fails to send (the network, after the route check) leaves the group habitat in place; the wallet
  offers no re-send.
- A `KelPublisher` entry that timed out stays timed out until a new rotation, a new address or role of that mailbox, a successful
  poll of it, a repair request, `prompt` or the next runtime open re-arms it; `health()` reports `mailbox-unreachable` meanwhile.

### Fast-follow

Work the maintainers listed as next, none of it on master (so none is described as behavior above):

- Retry only the missing dependency of an escrowed message. A retry of an escrowed message re-runs its checks; the schema
  validator cache removes the recompile, not the rest.
- An explicit action to recover an issuer that crashed between staging and anchoring the registry update, which reads
  `interrupted` today.
- A way for a rotation-only group member to read the group's mailbox.
- Host-side catch-up from witnesses for a KERIpy controller on a keri-ts mailbox, so the host learns a rotation the
  controller's runtime never sent it.
- A distinct refusal reason when a poll is refused because the host does not hold the requester's KEL, instead of the one
  403 "Query requester is not authorized".

### Coverage gaps

- `packages/keri/test/integration/app/interop-mailbox-kli-tufa.test.ts` ("tufa mailbox add works
  against the real KERIpy mailbox host") is permanently `ignore: true`: the pinned KERIpy peer has
  no standalone mailbox host (`kli mailbox start`) or mailbox admin endpoint, so `tufa mailbox add` against a KERIpy provider is untested.

## Hosting the runtime in a Worker

What the code shows, not what has been run: `openWebWallet`, the store lock and the
persistent-storage request reach the platform only through `globalThis.navigator?.locks` and
`globalThis.navigator?.storage`, IndexedDB through the injectable `indexedDb` host option, and
page-lifecycle flushing only when a `document` exists (otherwise `lifecycle` is `null` and the
host should call `close()` itself). Those APIs exist in dedicated and shared workers in current
engines, but **no worker lane has been run**, so treat Worker hosting as unqualified.

Design points a Worker host should settle:

- One wallet per identity is enforced by the Web Locks lock, shared across the origin. If a
  Worker owns the wallet, a page tab that also opens it gets `StoreLockHeldError`; route the page
  through messages to the Worker, or use a `SharedWorker` so several tabs share one owner.
- The wallet API returns functions' results and Habs (`IdentifierEvent.hab`); results that cross
  `postMessage` must be plain data, so a Worker host maps results to JSON.
- Without a page there is no `pagehide`; the output barrier remains the protection, and the host
  should call `close()` before the Worker is terminated.
