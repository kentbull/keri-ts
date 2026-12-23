# IPEX runtime and nested disclosure

Six v2 routes follow the manifest's selected Python candidate `acdc/ipexing.py`; the existing v1 handlers/builders
retain their pathed protocol. Offer may disclose a reachable metadata subgraph.
Grant must satisfy the negotiated single-DAG plan in breadth-first order and
supply node-local issuer evidence, reduced with each node’s own edges under the selected IPEX profile. A declared registry takes
precedence over direct issuer anchors, which take precedence over current issuer
signatures. Parent proofs never authenticate children. The shared ACDC evaluator applies the selected upstream chaining profile
with different caller-supplied node verdicts for protocol authentication and new application use. The
[operator acceptance plan](../../plans/qualification/GRADUATED_DISCLOSURE_INTEROP.md)
keeps source characterization distinct from pairwise evidence.
Deeper child-owned nests are
guarded until their processing is defined.

The selected Python `v2-spec` wire at `ae8284995486855809e7f4988fa1579b63e1ff91`
uses exactly one outer DAG entry: `q.dp = [plan]`, where `plan` is the flat list of
`[schema query, graph prefix, relative paths]` triples. The internal graph owner
continues to use that one flat plan; wire construction wraps it once and intake
validates and unwraps it once. Empty/multiple outer DAG lists refuse.
Schema query slots accept strings, including empty or opaque criteria, matching
Python's query-shape contract. A query string does not establish a schema claim:
Grant disclosure matching and actual Schemer validation remain required.
An empty inner plan (`[[]]` on the wire) inherits through an accepted predecessor,
or requests no disclosure at an opener. Agree uses that empty ditto. A vacuous
Grant carries `a.o = []` and no nodes. A bare one-node Grant defaults to
`[[[schema, "/", []]]]`, explicitly selecting the root. Signed bodies and child
proof bytes remain unchanged during intake and replay.

Apply, unsolicited Offer and unsolicited Grant open with `t = xip`; their own
SAID identifies the transaction. Continuations use `t = exn`, `p` identifies the
accepted predecessor, and `x` is the prior XIP's SAID or the prior EXN's `x`.
Builders derive that identity and reciprocal parties from the prior. Callers do
not supply a transaction ID; Tufa's v2 IPEX commands no longer expose `--xid`.
Only existing Offer/Grant handlers own nested XIP credential trees. Other XIP
routes remain subject to the flat-frame boundary.

Historical wire vectors remain pinned to `ae8284995486855809e7f4988fa1579b63e1ff91`.
Their E1E and AND intake refusals now agree with TypeScript. So do their section claims:
Python IPEX accepts a blank `d` and refuses a stale one, and only the stale one is refused
in a different place, by its IPEX there and by the Serder here. Fresh graph vectors pin `c5841f30d0d830bad62e0ab91e66d98a0afac20c`, where a
top-level leaf or Edge block list is refused as in TypeScript, and use ordinary current-Python
`acdcmap(attribute={d: "", ...})` construction after its section repair, with no
Compactor preparation or receiver rewriting. Each generator records its exact
source pin and all imported module hashes. Relative to the historical fixture, the
current owner validates every own schema and presentation/ax before reduction,
repairs constructor section claims and imports its inline-pin Schemer. Minimal
inline pins are covered; schemas whose properties include d retain the reference’s
separate generic Compactor limitation and are not qualified by these cases. Disclosure vectors separately pin `550f401489488a5fec6e1b847e74bf8312f647ca`.
Authentication differences below remain outside the matched profile;
these checks do not establish full IPEX or application-use interoperability.

An Offer's carried nodes contain bodies without proof attachments; empty counted
feet carry no evidence. A Grant cannot use field-map metadata (explicit empty
`u` on implicit/acm/ace nodes) as a credential. Public fixed-field act/acg nodes
may retain their empty UUID slot. Before issuer authentication, the Grant must
fulfill its accepted Offer. An identical root SAID suffices; a different root
requires the offered metadata body, its own schema validation, the same issuer,
any nonempty promised registry, and matching commitments for every nonempty
promised s/a/A/e/r section. Existing Serder verification authenticates exposed
section claims, so compact and expanded representations compare without rewriting
received bytes. A SAID in an a/A/e/r section may be the empty string, which is what
WebOfTrust KERIpy's `acdcmap` sends for a section given with `d: ""` and what wallets on
it issue. It claims nothing; the credential's SAID still commits to the content, and the
Offer comparison computes the SAID. A SAID that is present must be right, and an inline
schema must carry its `$id`. Missing named metadata uses existing proof escrow; a known
contradiction rejects. Offers without an origin impose no credential promise.

`ipexExnBody` synchronously accepts parsed credential bodies and explicit route
options. It reads no payload or storage and authenticates no signatures. Opening
calls generate an XIP nonce and derive the transaction identity from its SAID;
replies preserve parties and the derived prior identity.
`nestedPayload`/`framePayload` serialize ordinary hydrated child values.
`prepareIpexExn` is the byte convenience operation: decode finite input, construct
the body and collect nested wire. Serialization observes cancellation; parsed
frames need no disposal or application size policy. Parent signatures and child
evidence must share the outer attachment enclosure. No lazy owner escapes this
operation.

Exchanger verifies before durable acceptance, retains missing issuer/KEL/TEL
proofs in its existing escrow, retries from persisted children, and notifies only
after acceptance. Replay preserves child proof enclosures. An accepted grant
is conversation evidence; nested nodes are not independent credential or wallet
acceptances. Schema resolution uses already cached schemas, without fetching.
`Exchanger.verifyAccepted(said, route)` reauthenticates the exact retained body,
outer factors and child view through its registered route. It preserves receiver
time and produces no queries, writes, notices or escrows. Identical recorded replies
remain eligible; other accepted replies refuse. Accepted duplicates cannot replace
the first retained children. Missing or invalid authentication returns false;
storage failures propagate. This is authentication/protocol inspection, not a
relation, current-use or consent verdict.
Consumers read the accepted body from Baser and hydrate its original children
with `loadNests` from `keri-ts/db`; inspection never merges a fuller credential cache.
Historical grant source seals remain valid after later rotations: the referenced
accepted KEL event must commit to that exact grant SAID. Exchanger verifies these
coordinates before route selection; the IPEX handler retains those seals and
prefers them to signatures from the same AID. Supplemental transferable signatures
still require the endorser's current establishment keys. This matches main
`c7e74ad`; rotation does not erase a permanent KEL commitment.
The selected current Python contract validates every carried metadata-offer node
without withheld issuer proofs. Grants check disclosure and Offer fulfillment,
then every own schema, every presentation obligation and ax, then graph admission.
Own/disclosure schema resources use schema EXN escrow; invalid own schemas reject
and infrastructure failures propagate. Graph admission conjoins each node’s own
authentication with its edges, and each leaf’s relation/pins with its far node.
Strong AND and OR absorb outcome-irrelevant invalid or unknown branches, while
all branches are still inspected for malformed structure. Only a valid root is
accepted; a dependent retryable unknown uses existing proof/schema escrow, and
invalid or permanent-unknown roots refuse. I2I/NI2I and E1E compose using the last
delegative operator; NOT, unsupported m-ary operators and undereferenceable
compact Edge blocks are permanent unknowns. Every ancestor and leaf pin applies
conjunctively. A satisfied OR can absorb unsupported semantics, never malformed
input. Authenticated issued/revoked/custom registry states are not application-use
verdicts. The handler returns successful registry observations as typed data; Exchanger pins
them atomically with accepted evidence in Baser.exrs, keyed by (Grant SAID, node
SAID). Each five-field record contains regid, head said, numeric sn, state and
stamp. State vocabulary and empty strings are preserved verbatim; nullable fields
remain nullable. Unregistered nodes and optional unauthenticated branches produce
no new observation. Missing optional records are never fabricated or used to erase
a previous authenticated observation. Refusal or escrow does not publish records.

Successful later delivery of the same Grant may refresh these observations while
its first accepted enst and epath remain immutable. A different Grant owns separate
rows. Current/historical verifyAccepted and historical inspection remain read-only;
inspection reports labeled recordedRegistryStates as the last recorded per-node
facts from successful accepted verifications, not first-acceptance facts or current standing. Wallet and
current verifier authority still require fresh proof and application-policy checks.
Current-source state vectors pin Python 91769408 and assert node authentication
separately from route outcomes. A RIP alone and an unmatched future opening cannot
authenticate a node. Only actual missing accepted KEL/TEL evidence is a factor
dependency. Before final reduction, a proofless fresh RIP can authorize pending
issuer-to-issuee issuance only for the exact Grant parties; every other node must
authenticate, even on an optional edge. An eligible candidate remains pending even
when OR could otherwise succeed. Absent or ineligible RIPs are not candidates.

Ordinary shared graph reduction runs first. Only after its refusal does the route
validate every supplied opening against accepted issuer/presentation history,
exact target and historical Issuee bound. Missing current or placeholder-suffix
openings then become node-own retryable unknowns for the same evaluator. Duplicate,
unmatched, malformed or wrong-target/bound supplied openings cannot create this
pending authority. A successful ordinary OR does not need an unused child's authentication; malformed
primitive/BLID encoding is still refused before candidate classification.
No pending path invents state or publishes observations. The independent older
1f0f68a6 fixture remains historical evidence, without runtime outcome overrides.
`Exchanger.presentationContext(said, {xid, sender, recipient})` reads an exact
accepted or pending v2 Grant and its original nested view. It reauthenticates
stored sender proofs and requires the original `epsd` deadline, exact parties
and transaction ID, and no terminal response. At deadline equality it returns
null; accepted presence, retransmission and cache pruning never renew authority.
The lookup writes no state and asks nobody. Missing or
refused evidence returns null; corrupt accepted storage and infrastructure
failures propagate.

The result carries `registries`, a map from issuer registry ID to the disclosed
node SAIDs authorized within that registry. The shared classifier validates every
supplied opening and every non-registry issuer proof, including optional branches
that ordinary graph acceptance may ignore. Fresh RIP-only issuance remains the
separate `pendingGrant` scope. Presentation-registry and negotiated anchoring
obligations must already be complete. Each returned registry requires every
selected node to be disclosed by its issuer/Issuee or separately authorized by
its issuer's authentication of this exact Grant. Current-key signatures and
historical source seals retain their existing proof policy. Origin-issuer
authority cannot authorize another issuer's registry. The map may exclude other
disclosed registries; consumers must approve their exact required scope.

`lead(hab, said, {pendingPresentation: true})` may elect a group sender from this
live scope only when there is no accepted exchange. It still requires the full
verified sender threshold and resolves the lowest verified index through the
member's historical contribution. The default retains accepted-only election.
Election and auxiliary scope supply neither delivery consent, credential-use
policy nor Admit. This contract follows Python `28ccfc25` (the relevant modules
are unchanged at `63a33e88`).

## Blind share of a registry

A credential on a blinded registry is of use only to a holder that has the registry's root. The blind share gives it one
between the Grant and the Admit. This section is the whole of it, for individuals and groups.

| part                                            | module                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------- |
| the operation a host begins, and its status     | `app/ipex/issuance.ts`; what a group adds: `group-issuance.ts`        |
| the key exchange and its stored round           | `acdc/dhking.ts`, `dhke-wire.ts`, `dhke-rounds.ts`, `query-resend.ts` |
| whether the reply's signer is current           | `acdc/peer-key-state.ts`                                              |
| the salt sealed to a group's members            | `acdc/salt-sealing.ts`, `app/multisig/blind-approval.ts`              |
| copies of a root for members that have none     | `acdc/salting.ts`                                                     |
| when a holder group's member may sign the Admit | `app/ipex/group-root.ts`                                              |

A host reads one status, `IssuanceStatus` from `issuanceStatus`, for either role and for an individual or a group. Its
states, phases and end codes are in the table at the top of `app/ipex/issuance.ts`, and how long each wait lasts is in the
[waiting-work policy](../runtime/WAITING_WORK_POLICY.md).

### The round

`Dhke` (`acdc/dhking.ts`) runs the key exchange of an explicitly selected fresh pending Grant, for an individual and
for a group alike. `start(grant)` is the issuer's approval, and the issuee calls `approve(grant)`; no message and no
constructor is a consent. Composition injects the owner as `ProtocolProcessor.qvy`, registers `/ipex/dhke` on the same
habitat Revery's Router, and delivers its `outgoing` Deck. [Groups](#groups) says what a group adds.

The derivation is the one of upstream KERIpy's `/ipex/dhke` example, which cesr-ts names `SALT_SUITE_S0`: a salt is the
first 16 bytes of `crypto_box_beforenm` over the two X25519 keys. Nothing of the exchange enters it, so each registry of
each transaction uses fresh X25519 keys, never converted signing keys. Every root is derived, including
noncontributory-key checks, before any encrypted Keeper root is retained.
Approval requires current encrypted/unlocked Keeper access and refuses existing
roots.

The round is durable (`Baser.dhrd.`, `DhkeRounds`), and the anchored blinded state is its key confirmation:

1. The holder consents. Its private keys and the candidate root of its reply are stored
   encrypted, and the signed reply is stored in the round.
2. The issuer has the holder's witnesses confirm that the reply's signer is current (see below) and
   derives its candidate. It keeps the root when it stages the update made from it, so a root exists on
   the issuer's side exactly when an update does.
3. The holder keeps a root when an update the issuer anchored opens under it as the credential it was
   granted. It then removes the private keys and the other candidates. The first update that opens
   under none ends the round as `headUnopenable`: nothing is kept, and inside the Grant's life the issuer is told with a Spurn
   whose code is `dhke-unopenable`. A holder group [waits instead](../runtime/WAITING_WORK_POLICY.md#an-update-that-does-not-open).
4. The issuer reads `shared` when it has accepted the holder's signed Admit, which is anchored in the
   holder's KEL when the Grant asked for that with `ax`.

Both sides derive under `S0`. No message names a salt suite, and the Grant carries no field of ours:

| part                | rule                                                          |
| ------------------- | ------------------------------------------------------------- |
| holder's candidates | one from every query it accepted                              |
| cost for the holder | one Argon2id derivation for each candidate and update         |
| none opens          | `headUnopenable` at the first update, and nothing is kept     |
| `C` key of the peer | used as is                                                    |
| `D` or `B` key      | converted to X25519                                           |
| key of another code | `suiteUnsupported`: a holder makes no key and no reply for it |

A key of small or mixed order, or one that is no canonical point of the curve, is refused before anything is
derived: the query is dropped as `unusableKey`, the reply is not accepted, and the round goes on. libsodium
refuses such Ed25519 keys when it converts them. For X25519 keys it refuses only small order, so a peer built on
it needs its own check. The vectors in `packages/keri/test/fixtures/dhke-peer-keys.json` are for both languages.

A holder shows `suiteUnsupported` with the parked Grant. Consent then ends the round with a Spurn whose code is
`dhke-unsupported`. An issuer that derives nothing from the key in the reply ends `suiteUnsupported` too. It
has no message for that, and its registry is unused.

`PeerKeyState` (`acdc/peer-key-state.ts`) owns the question whether the reply's signer is current. After the reply
came, the issuer asks the holder's witnesses for its key state. The answer of one witness is enough. When one names a
newer establishment event the KEL is fetched, and once that event is accepted here the reply is refused; the holder
signs the same body again under its new keys. The issuer reads `peerKeyStatePending` until then. A holder without
witnesses, or one in the same Habery, leaves nothing to ask.

A registry takes one round: an issuer's Grant on a registry with a root is refused
(`RegistryUsedError`), and so is a holder's consent. Nothing on the wire says which rule a peer
follows, so a peer that keeps its root when it derives it works unchanged.

### Groups

A group runs the same round, with the same class and the same stored row. What it adds is in `app/ipex/group-issuance.ts`.

**A member signs nothing for its group without its host's explicit call.** What a round needs next only waits here, whoever made it. Consent
to a Grant signs the Grant alone. Each query, reply and registry update of its round is one more proposal, which
`groupRoundProposals(ops, { grant?, group? })` lists and `approveGroupRoundProposal(ops, id, { anchor? })` signs. The issuance
status reads phase `awaitingApproval`, with `needs: "approval"`, while one waits. This holds for
the member that makes a query, a reply or an update too: its runtime prepares it unsigned, and no other member sees it
before its own host approved it.

| signature for the group                      | the member that makes it           | every other member                 |
| -------------------------------------------- | ---------------------------------- | ---------------------------------- |
| Grant                                        | `proposeGroupIssuance`             | `approveGroupIssuance`             |
| DH query                                     | `approveGroupRoundProposal`        | `approveGroupRoundProposal`        |
| DH reply                                     | `approveGroupRoundProposal`        | `approveGroupRoundProposal`        |
| registry update with its anchoring KEL event | `approveGroupRoundProposal`        | `approveGroupRoundProposal`        |
| the same update under another KEL event      | `approveGroupRoundProposal`, again | `approveGroupRoundProposal`, again |
| Admit                                        | `proposeGroupAdmit`                | `approveGroupIpex`                 |

The library has no policy and no option that approves. Whether to sign for a person is for the host to decide, because
two approved updates at one sequence number can fork the group's KEL: a member may sign both, and keri-ts does not stop it.
A host may approve on behalf of its user. `tufa` does so for the Grant its command was run for, in
`cli/commands/ipex-group-issuance.ts`.

**Issuer group.** The custodian of a Grant is the member that proposed it. Nobody is elected, and two Grants have two
custodians.

1. When the Grant has the group's threshold, the custodian sends it to the peer at once, because a KERIpy peer takes a
   Grant only near its date. It makes the keys and the query, and proposes that over `/multisig/qry` once its own host approved it. The query follows when enough
   members approved it, at any time in the Grant's life. There is one query body, however long that takes.
2. From the reply the custodian derives the salt and stages the registry update, with the group event that would anchor
   it. Once its own host approved that event, it signs it and proposes the update over
   `/multisig/bup`. The field `salts` holds the salt sealed to every current key of every member, including weight 0.
3. Another member's approval of the update makes three checks before it signs: the anchor seals exactly this update; registry, group and Grant agree;
   and a salt it opened gives the update's blinded state for the credential and state it approved. It keeps the root
   first. So the members that sign can all read what they sign. Approval of an update that fails throws
   `RoundProposalRefused`; its `reason`, also in the proposal's `refusal` and the status field `notice`, is `saltMissing`, `saltUnopenable`, `anchorMismatch` or `updateMismatch`.
   An unapproved update does not end at the Grant's deadline: the round waits for the approval as for the anchor.
4. When another group event takes the place of the update's anchor, the same update waits under a new event. It is a new
   proposal: the custodian's host approves it first, then the other members.

**Holder group.** A member that consented and saw no reply prepares one. When its host approves, it goes to the others over
`/multisig/rpy`, with the salts it derived in `salts`: one for each registry. The others approve it or another one. An issuer that derived in another way made an update that no
member can open, and the group stays at `awaitingRoot` until its people abandon the Grant. Several replies do no harm: the issuer takes the first, and its update opens under the salts of that
one alone. Each member keeps the root when the update opens for it. Until then it reads `awaitingRoot` and does not sign
the group's Admit (`AwaitingRootError`). A credential that came with its opening in public needs no root.

A proposal with `salts` never carries the opening of its update, because the wrapper is public evidence later.

**Members' keys.** A salt is sealed to a member's current Ed25519 keys, converted to X25519, with at most 64 ciphers in one
proposal. A member whose key is of another code, or is held where this process cannot open a box, is refused by name
(`MemberKeyUnsupportedError`) before the group anchors a registry
([keri-ts#1178](https://github.com/kentbull/keri-ts/issues/1178)).

**New keys.** An approval covers one body. After a group rotation a member approves another member's body again. The query or
reply that a member made and approved, its runtime signs again under the new keys: the same body, never a key event.

**Lost and late members.** Signatures are read from the stored wrappers, so a restarted member finds the same threshold and
sends its own again. A custodian that is lost before its update is proposed cannot be replaced: the round ends at its
deadline and the registry can be used by a new Grant. Once the update is proposed any member can finish it. A member that
signed nothing gets the root over `/registry/root`, and accepts the Grant by it or by another member's
`/multisig/ipex-proof`.

**Mixed groups.** A member that neither reads nor writes `salts` cannot take part with members that do.

### Signatures of the queries

Every `/ipex/dhke` and `/ipex/unblind` query is signed with a transferable indexed
signature group naming the sender's prefix and its latest establishment event
(sequence number and SAID). An individual and each group member sign alike, so a
group's contributions combine into one group with nothing re-wrapped. Upstream
KERIpy authenticates only that form on these queries. `Hab.endorse` chooses it by
route: the key-state, mailbox and registry query routes (`logs`, `ksn`, `mbx`,
`tels`, `tsn`, `tels/publish`, `tels/bulk`, `tels/head` and `regs`) keep the
last-establishment group that KERIpy uses for them, and its `last` option
overrides the choice. Receivers accept both forms, because KERIpy's
v2-spec branch still sends the last-establishment one here.

Query verification independently requires the sender threshold even without
KRAM. Named sender TSGs take precedence over raw/last factors; the latter resolve
only against current accepted establishment state. Revery owns reply threshold
and escrow behavior. `complete` and `finish` reauthenticate the original pending
Grant using Exchanger's retained-proof accessor and original clock/deadline;
they remain usable after BUP arrival even though fresh-RIP negotiation ends.
`finish` verifies every selected current anchored BUP opens its exact disclosed
node as `issued` before appending any opening. It retries the same Grant and
child bodies through Exchanger, without re-signing, renewing expiry or authoring
Admit. Normal remote refusals are typed decisions; corrupt storage and unexpected
crypto/storage failures remain exceptions. A root retained before a later
storage failure does not imply completion or distributed atomicity.

### Copies of a root

`RegistryRoot` separately replicates an existing root to individual members as
the KERIpy local-profile `/registry/root` ESSR `exn`
(`packages/keri/src/acdc/salting.ts`). It neither starts DH nor creates custody.
The sending member's individual Hab signs one bare v2 `exn` per (recipient,
registry) with `a={essr, gid, rd}`; the attached ESSR payload is one sealed box
for each current Ed25519 key of the recipient, each holding `{i, ri, gid, rd, s, e[, td]}`.
A recipient with one key gets one box, as KERIpy makes it.
`createAgentRuntime` registers one owner on its Exchanger whenever a v2 registry
is available (`runtime.registryRoot`), so every runtime that polls the
`credential` mailbox retains copies; `registryRoots: "refuse"` registers the
generic `RouteRefuser` instead (verify false, nothing persisted) for service
roles. Construction runs `reconcile()`, which escrows and attempts stored copies
in `exns`/`essrs` that an Exchanger without the handler accepted but never
escrowed. Authorization reads accepted
KEL/TEL state only: the recipient is a local individual Hab that is a current
signing or rotation member of `gid`, the
sender a historical member of `gid`, the registry issuer or a historical issuer
group member, and the registry an accepted, issuer-anchored TEL with a BUP head.

`verify` runs inside the Exchanger writer and only reads. It refuses, persisting
nothing, a copy that can never be retained (shape, identifiers, ESSR digest,
non-local or group recipient, `i == ri`, foreign local holder, no Ed25519 key,
or membership/sender failure against complete state). Missing local state
(registry TEL, a KEL, the local group Hab, or a holder rotation whose next keys
commit to the recipient but is not accepted here) defers: the copy is stored. A
stored SAID is ignored while it is escrowed or its holder already retains a root
for the registry, so duplicates are idempotent; an identical resend of any other
stored copy is escrowed again (kentbull/keripy#171). KRAM exempts the
route by default; the SAID-keyed store and immutable retention replace replay
protection.

Acceptance is automatic (KERIpy kentbull/keripy#168). After commit `handle`
escrows the copy in `Baser.rrpe` (exn SAID to the time it entered escrow, for at most
7 days, `ROOT_COPY_WAIT_MS`) and attempts it at once: full re-authorization, decryption, the inner
`i/ri/gid/rd` equal to the outer exchange, and the Salt128 root has to reproduce
every blinded update anchored on that registry, each for a credential held here, before retain-once encrypted Keeper storage. Success removes the escrow
entry; a newly retained root adds one informational `/exn/registry/root` note
(`d, i, ri, gid, rd`). `RootUnverified` (including `RootDeferred` and a locked
Keeper) keeps the entry until a later attempt retains or refuses it; `RootRefused` or any other
`ValidationError` (membership lost, plaintext mismatch, undecryptable, a
different retained root) drops it, leaving the signed exchange in `exns`.
`Exchanger.processEscrows` calls `processEscrows()` on any registered route
handler that defines it, so ordinary runtime escrow loops retry `rrpe` with no
extra wiring. `pending()` lists escrow entries without decrypting;
`receive(said, {event, opening})` is only a manual retry supplying evidence a copy
lacks. A different retained root is never replaced. `newcomers(groupHab, rotation)` selects members contributing to an
accepted rotation and not to the prior establishment; `rekeyed` adds continuing
members whose contributing key changed.

`prepare` derives each copy's `td` hint for its own registry: the ACDC of the
head BUP's held public opening, else an ACDC of that registry nested at any
depth in a locally stored exchange (the group's own `/ipex/grant`, or the
Grant inside the `/multisig/exn` proposal a copy-holding member signed). Before
sealing, the sender checks that its own root reproduces the BUP with the derived
or override hint and refuses otherwise. `--acdc` on the Tufa commands overrides
it; an explicit empty hint sends an unhinted copy; `hinted` refuses instead of
sending a copy no local evidence can verify.

Group commands send copies without being asked, on a fire-and-forget happy path
(KERIpy kentbull/keripy root replication phase 1):

- **Group issuance.** Once issuance completes, every member that holds the root owes a copy to the current members that did
  not read it in the registry update: members of weight 0, members that were away, and members of a holder group whose own
  salts did not open the update. A member that signed the update with `salts` holds the root already and is owed none.
- **Accepted group rotation.** After `tufa multisig rotate` or
  `tufa multisig join` sees a group rotation accepted, every signer of it that
  held a key in the prior establishment and holds roots for the group sends each
  root to every current member that is new in that rotation or whose
  contributing key changed (`resealed`). Receivers decrypt only with their
  current key, so a rotated member needs a copy sealed to its new key. No
  sender is elected.

`RootReplicator` (`keri-ts/runtime`, `runtime.rootReplicator`) derives the copies owed from state,
prepares each with `hinted` and delivers it through Poster, the path
`tufa vc registry root send` uses; `replicateRootCopies` and `resealRootCopies` return typed
`RootCopyResult` values that the CLI maps to a `root_copy` JSON line after the command's own
result. Each copy the Poster reports sent is recorded in `rrsn.`, so a restart or second process
does not repeat it. Limits: there is no acknowledgement or retry of a failed send beyond the next pass. A copy that cannot be sent, because the mailbox is
unreachable, the budget (the remaining issuance `--timeout`, or 30 seconds after
a rotation) runs out, or no held opening or stored Grant yields a hint, is
reported with `tufa vc registry root send` as the recovery and never fails the
issuance or rotation. Several signers may send the same root; receiving is
idempotent, so duplicates are harmless. Because what is owed is derived from
state and each sent copy is recorded, a crash between retention and sending is repaired by the
next pass.

## Disclosure graph and registry evidence

Disclosure plans select every disclosed node in exactly the graph's BFS order.
The DAG path is `/` for the origin or a rooted literal SAD path ending in `_/`.
Maps and list indexes are traversed as carried; `_` follows that map's `n` to an
already-disclosed node. A path may traverse attributes or another SAD map, and a
hop need not restart at e. Graph reachability still comes from the strict Edge
walk, whose expanded leaves admit only reserved d/u/n/s/o/w labels. Compact Edge
strings name undereferenceable blocks, not far credentials. Section and nested
group s pins remain reserved and inherited.

Empty DAG prefixes have no positional meaning. Every node must be selected once,
including nodes reached through an optional edge; omitted, duplicated and
reordered selections refuse. A shared far node may be selected through either
literal path, once at its BFS position. This does not change `[]` presence,
`[""]` whole-node relative selection, or an empty plan's ditto/no-disclosure meaning.

`[]` permits any valid compaction level. `[""]` requires each present top-level
a/e/r section to be an expanded map and A to be an expanded list. It does not
infer additional hidden maps from a schema. Default/open schemas and whole
expanded aggregates retain ordinary schema validation. Other relative paths
resolve through Pather and must match the canonical Compactor view of each
selected section; a trailing hop cannot traverse a primitive SAID. The removed
private closed-schema proof and positional-shape policy impose no extra gate.
Own-node schema validity, exposed section commitments and independent issuer
authentication remain required. Received bytes are never rewritten or enriched.

`acdc/chaining.ts` reduces the complete graph over caller-provided node verdicts.
IPEX maps issuer authentication to those verdicts without imposing an issued-state
vocabulary. New wallet use, disclosure signing, group approval and current verifier
reporting map authenticated issued state to valid, revoked state to invalid, and
unsupported state to unknown. This applies to the origin as well as far nodes.
Unregistered nodes require issuer authentication but no registry state.

Own schemas and malformed graph shape are global obligations. Strong AND/OR may
reduce an unused false or unknown branch, while missing decisive dependencies
remain retryable. Unsupported NOT, unrecognized unary tokens and m-ary operators
are non-retryable unknowns; unary unknowns are ANDed with the leaf's recognized
relations rather than replacing them, so they never weaken a decided failure.
There is no separate private EGF interpreter. Applications require a valid root
before signatures or new consent records; historical inventory and exact retained
disclosure remain unchanged.

Edge semantics follow upstream KERIpy PR 1757 as adopted by the owner decisions
for this port. `walkAcdcGraph` (wrapped by `walkIpexGraph`, which owns frame
admission) verifies every view including its carried section SAIDs, then walks
BFS with closure, reachability and acyclicity. The Edge Section is absent, an
empty map, one expanded top-level Edge-group, or a compact SAID. Lists, falsy
non-map values, non-SAID strings and a top-level `n` or `w` are malformed. A
compact section is an opaque terminal whose node verdict is a non-retryable
unknown. String group members must be SAIDs and remain opaque compact Edge blocks;
schema-classified simple string edges (`classifyEdge`) are deferred.

Unary relations form two independent latest-wins groups, I2I/NI2I/DI2I
(issuer-to-issuee) and I1I/DI1I (issuer-to-issuer); E1E composes with both. Any
explicit I2I, NI2I, DI2I, E1E, I1I or DI1I suppresses the implicit default (I2I
when the far node has an issuee, else NI2I). I1I requires equal near and far
issuers; DI1I accepts equality or approved delegated descent of the near issuer
from the far issuer. Neither reads issuees. Relations are conjoined by Kleene AND.
Every schema pin is evaluated unless the relation is already invalid, and the far
node's own verdict is always conjoined.

DI2I and DI1I use `core/kel/delegation-ancestry.ts` (KERIpy `delegationRefusal` /
`Kevery.isDelegated`): `pre === ancestor` is not delegation; each hop needs the
delegate's key state, the delegator's KEL and accepted inception without DND
(checked before the anchor), the dip and an accepted approval carrying its exact
`{i,s,d}` seal. Missing evidence is retryable unknown and escrows; a wrong
ancestry, DND or cycle is false. The approval is the aess-named first-seen event
when it carries the seal, otherwise any first-seen (`fons`) delegator event
carrying it, superseded events included, so cached and uncached validators agree.
Lookup is read-only and never repairs aess; KEL intake owns cache writes. Protected
intake may retain an unverified source hint; it neither grants authority nor
vetoes a later genuine approval. A missing body for an aess-named first-seen event
is a storage failure.

The Grant walk stays closed: an undisclosed far node refuses because fixed Grant
nests cannot be completed by retry. The operator-blind own-schema gate before
pending authorization also stays. The legacy TEL verifier checks I1I issuer
equality and reports delegated DI1I (like DI2I) as unsupported rather than
coercing either to the default.

Wallet disclosure support includes deduplicated delegation ancestry root-first for
selected issuers, issuees, senders and source sealers. It replays their accepted
first-seen histories through Baser, retaining exact stored signatures, receipts
and source seals; incomplete accepted replay fails preparation. An ancestry claim
only selects support: ordinary receiver KEL intake and the graph evaluator still
authenticate each approval. A two-hop unregistered DI2I Grant is qualified through
independent receiver intake and store reopen. Exporting retained superseded
authorizers does not make a fresh receiver accept a delegation its current KEL
policy refuses; superseding convergence remains outside this evidence assembly.

The maintained HTTP disclosure fixture also covers reciprocal two-hop DI2I against
candidate KERIpy `5fdef8d94a917802dfd23c03023f1ae9451420e2`: a signed graph naming
a far issuee outside the approved ancestry is refused without escrow before the
valid status-only graph completes apply/offer/agree/grant/admit. Introductions
replay real root-first approval KELs, and the TypeScript peer advances the existing
finite KEL/reply escrow owner after intake. No approval records are manufactured.
These cases use v2 ACDC, IPEX and attachment genus; Python authors v2 KELs, while
the TypeScript individual Hab API still authors its existing v1 KEL bodies.
This is reciprocal credential qualification, not a new legacy-peer lane or proof
of a v2 individual-inception authoring API. Full v2 individual KEL authoring remains
required R13 follow-up work, including version propagation through rotation and reopen.

Later updates do not rewrite accepted conversation history. New grants and default
inspection re-evaluate current issuer history. Explicit `{ historical: true }`
inspection selects the highest unique accepted BUP named by retained target BLIDs;
vacuous openings and generic source locators cannot advance that prefix. Invalid
or duplicate openings and bound contradictions refuse before missing evidence.
Historical inspection neither proves current standing nor records a past policy
decision. Presentation keeps its independent completed KRAM receiver-time gate.

Explicit `RegistryObserver` intake delegates parsed public rip/bup events to the
normal engine with full witnessed tuple anchors and per-event atomic acceptance.
Missing evidence remains in registry escrow; accepted-prefix replay cannot lower
the head. Staged bodies never satisfy IPEX's registry dependency. IPEX borrows `RegistryStore`, not an issuer's Hab or alias
manager, and assembles its own complete accepted chain through `seqEvent` and
`headEvent`, without an application event-count quota. Ordinals must fit the
exact numeric storage representation. A missing head is a retryable dependency;
a declared accepted head with missing rows or inconsistent markers is corruption.
I/O failures propagate. AgentRuntime owns its default `acdc.rgy` manager and joins close;
injected managers remain caller-owned. IPEX borrows that manager's store. There is no automatic `rip/bup` parser intake
route; local registry services are separate.

Disclosed presentation registries require retained, trusted KRAM receiver time.
After every node's issuer verifies, each unique Issuee/registry declaration must
independently bind the exact grant SAID through node-local BLIDs. The accepted
RegistryStore chain is vetted at the highest accepted BUP sealed by the verified
Issuee source; receiver time does not select history. Explicit child source triples must identify an
accepted fully witnessed Issuee KEL event containing the full selected TEL seal.
Absent sources fail; unavailable attached sources/TEL are typed proof dependencies.
Verified Issuees may satisfy the negotiated grant anchor requirement. Parent
signatures, source seals and neighboring children cannot authenticate this node.
Hidden issuer/attribute/aggregate requirements and deeper unfinished graphs remain
guarded. Sender time is never a substitute. The independent
wire oracle covers JSON outer exchanges with native ACDC nodes, verifies actual
unmodified-upstream imports, and exercises real Exchanger decisions. Native-CESR
outer EXNs with empty prior do not round-trip in the frozen low-level factory
probe; they are unqualified here. Full format/production qualification remains
in the [qualification plan](../../plans/qualification/QUALIFICATION_PLAN.md),
separately from the mailbox-fork evidence.

## CLI progress and observations

Group approval and pending-proposal waits belong to CLI orchestration. Each wait
starts the ordinary host workers when progress is needed and joins them before
returning. Direct group approval, publication and stored-proposal lookup carry
no polling options.

`ipex poll --timeout <seconds>` observes new IPEX or saved-credential state under
an elapsed deadline (default 40 seconds). The command consumes the existing
continuous mailbox batch flow; the other host workers run with mailbox polling
disabled. Its batch/message counts describe fully settled batches. State can
become visible partway through a batch, so normal completion waits for delivered
batches to finish. Deadline cancellation still joins real I/O before output and
store teardown. With no new state, deadline expiry returns empty results.

`ipex join --approval-timeout <seconds>` waits for a stored pending group proposal
(default 60 seconds). Zero selects an immediate stored-state attempt. Group grant
approval retains its separate elapsed approval deadline. These commands expose
elapsed waits rather than polling-turn counts or per-turn budgets; protocol
acceptance and saved-credential state remain distinct completion facts.

## Dependencies

See [registry verification](../credentials/ACDC_TEL_VERIFIER.md#v2-registry-evidence),
[exchange proofs](EXCHANGE_PROOFS.md), [disclosure semantics](../credentials/GRADUATED_DISCLOSURE.md),
and the [IPEX plan](../../plans/exchange/IPEX_PLAN.md). Parent exchange acceptance
does not independently accept enclosed credentials.
