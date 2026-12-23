# keri-ts

## 2.3.0

### Minor Changes

- 7d70e4e: `/ipex/dhke` and `/ipex/unblind` queries are now signed with a signature group that names the sender's establishment
  event, for an individual and for every member of a group. Upstream KERIpy refuses the earlier last-establishment form on
  these queries. Both forms are still accepted on receipt.

  `Hab.endorse` chooses the form by route. Every existing query route (`logs`, `ksn`, `mbx`, `tels`, `tsn`,
  `tels/publish`, `tels/bulk`, `tels/head` and `regs`) keeps the last-establishment form unchanged. A query on any other
  route, such as an application's own, now names the signer's establishment event. The new `last` option, as in KERIpy,
  overrides the choice.
- 243235e: There are no cues. What changed in stored state is a typed fact; work that a message asks for is a typed request with one
  reader.

  - `runtime.cues`, the `Cue` types, `processCuesOnce`, `Hab.processCuesIter` and the cue worker are removed.
  - Processors take one `requests` output, required, and append a `ProtocolRequest`: `acknowledge`, `answer`, `stream` or
    `ask`. A request made before the workers start is held and done when they start. An event owes at most one
    `acknowledge`, which carries its receipt and its witness signature together.
  - A refused KRAM message and a delegation request are reported straight to the host's change sink. A sink that throws loses
    its own report and no longer ends the workers.
  - A `QueryRequest` states how long its asker waits for the answer over TCP in the required `answerWithinMs`.
    `QUERY_ANSWER_LIMIT_MS`, 5 seconds, is the usual value; the query sender has none of its own.
  - When a TCP connection takes the answer to a query, a copy of that same signed query that came another way is not answered
    a second time.
- 8d62f57: A holder tells its issuer at once when it cannot read what was issued. The first anchored registry update that opens under none of
  the agreed salts ends the round as `headUnopenable`, and inside the Grant's life the holder's wallet sends one Spurn with the text
  `dhke-unopenable`. The issuer then reads `spurned` with that code. Before, the holder waited for 16 such updates.

  - After the Grant's deadline the round ends the same way and nothing is sent.
  - A holder group goes on waiting, because another member may hold the salt.
  - `MAX_TRIED_UPDATES` is removed.
- 184f88c: A credential whose registry state is blinded can be accepted at any time before its Grant ends, however late the person
  answers.

  - The issuer's DH query is kept for as long as its Grant is pending, also across a restart, and also when it is signed under
    keys this store has not seen: nothing is fetched before the person consents.
  - A holder takes a DH query made at any time in the life of its Grant, however late it reads it.
  - An issuer takes the DH reply by the same rule.
  - An issuer, individual or group, signs one query for a round and repeats those bytes, ever more slowly, until it has the
    reply or the exchange ends. It never dates the query again. A holder answers each copy with
    the one reply it made. `Dhke.requery` is removed; `Dhke.outstandingQuery` returns the bytes to send.
  - `spurnIssuance` declines a Grant that waits for its issuance. Both sides read the new end state `spurned`.
  - An `expired` issuance names the phase that did not finish.
  - The number of Grants, Applies and Offers that strangers can leave waiting is limited (`parkedLimits`). A refused one is
    reported to the host as a `parkedLimit` change.

  A DH round that was given up, or that a restart interrupted before its root was held, now needs a new Grant.
- a1d87da: The key exchange of an individual's credential issuance survives a restart, on both sides.

  - After consent, the DH private key, the signed message and the derived candidate roots are stored, encrypted where they are
    secret. A side that already sent its message sends the same one again after a restart. No new Grant is needed.
  - A holder keeps a registry root only when an update the issuer anchored opens under it. An issuer keeps it when it stages its
    update. The private key and the other candidates are then deleted.
  - An issuer that stopped between staging its registry update and anchoring it goes on by itself.
  - A holder that replied and opens its wallet after the Grant's deadline still takes the update that was sent in time.
  - New issuance results: `headUnopenable` when no update of the issuer opens, `shared` and `unconfirmed` for an issuer with and
    without the holder's Admit, `expired` with phase `commit`, and a `code` on `spurned`.

  Fixes in the DH round:

  - A forged query no longer lets a holder reply twice in one round, and removes no genuine query.
  - A second Grant in a transaction that has a round is refused by name, and an ended round is not opened again.
  - Every waiting blind-share Grant counts towards the limits, and one between identifiers that are not held here is refused.
  - Many copies of one query leave at most one unsent reply.
- 3fe8233: Waiting work has a deadline and an end, listed in `docs/design-docs/runtime/WAITING_WORK_POLICY.md`.

  - A receipt from an unknown receiptor no longer replaces the first-seen time of an accepted event.
  - A network attempt ends after 30 seconds without progress. Before, a peer that never answered held its worker forever.
    A slow transfer that goes on is not ended.
  - `Poster.send`, `sendStream` and `sendExchange` take the caller's own `Deck<PosterOutcome>` instead of
    `{ notify: true }`, and `Poster.wait(outcomes, timeoutMs)` requires a time and can return `timed-out`.
    `Poster.cues` is removed. Work that repeats a message whose outcome is not known yet waits for the first one.
  - A delegation request at the delegator is dropped after 7 days, with its notice and a `delegation` change.
  - A delegation request or group event that is still waiting 7 days after it began ends, once the open wallet has asked
    again. It can be begun again. `eventStatus` reads `expired` for such a delegation.
  - A group issuance whose members do not sign the Grant ends after 7 days.
  - A well-known authentication that waits for an unknown key state fails after 1 hour.
  - Polling a witness after a 202 answer lasts 30 seconds instead of 2.
  - These take the runtime clock: `Oobiery` (before `cues`), `Authenticator`, `registerWithWitness`, `resolveDidWebs`,
    `postMailboxAdminCesr`, `postMailboxAdminMultipart`, `MailboxAdminDeps`, `postWebhook`, the receipt client functions,
    `deliverRegistryRoots` (a time limit) and `VerifierAgent` (`clock` instead of `now`). `oobiDo` and `authDo` take
    nothing. `OobiRelaying` has no clock.
- 9e68e7b: A group issuer and a group holder share a blinded registry the way an individual does, and each member ends with the registry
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
  - A member of a holder group that does not hold the root reads `awaitingRoot` and cannot approve the group's Admit yet.
  - `/registry/root` copies are sealed to every current key of the receiver, and kept only when they explain every anchored update
    of the registry.
  - `runtime.ipex.dhke(hab)` gives the owner for an individual and for a group. `individualDhke`, `groupDhke`,
    `followGroupIssuanceProof` and `groupIssuanceElection` are removed.

  Fixes:

  - One group member that cannot be reached no longer holds up the messages for the others.
  - A partly signed group Grant is not dropped after ten seconds while its members still sign.
- 1574991: Blind-share salts are now derived as upstream KERIpy derives them, so a keri-ts wallet and an upstream one can issue to each
  other.

  - Issuers and holders, individual and group, derive under salt suite `S0`. The HKDF-SHA256 derivation keri-ts used before is
    gone: both sides of a key exchange need this version.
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
- c1afc7f: Idle runtime workers sleep on packets and due times instead of waking every tock. `DoerPacing.idleTocks` and
  `PROTOCOL_IDLE_TOCKS` are removed. A store written by a second process is no longer noticed.

  Queries for missing evidence (replies, transaction-state notices, pending exchanges, introductions) are asked on
  arrival, then after 8 s doubling to 60 s.
- 680e8aa: An IPEX exchange now lasts seven days by default instead of five minutes, or 24 hours in the web wallet, because a
  person has to consent on the receiving side. `DEFAULT_KRAM_CACHES` and `WALLET_KRAM_CACHES` have a row with seven-day
  exchange windows (`xl`, `pxl`) for each Apply, Offer, Agree, Grant, Admit and Spurn. How late a message may arrive after
  its own date is unchanged, and so are the KRAM rows of the DH and Unblind queries and replies. A DH query or reply is
  taken during the life of its Grant, so it gains the seven days with the Grant.

  - Each side judges by its own windows, so both need the longer ones.
  - `runtime.kram.caches` still replaces all rows. The new export `withIpexExchangeWindows(windows)` adds the IPEX rows to
    a host's own catchall.
  - A store that was opened before with KRAM on and no configured caches keeps its stored five minutes. Pass
    `DEFAULT_KRAM_CACHES` as `caches` once to change it.
- 06442b7: The names of facts, packets and their connections in `keri-ts/runtime` say what changed and which way it goes. There are
  no aliases for the old names. Of these, only `IpexCredentialFact` was in a published release.

  - `PacketPort` -> `Outlet`
  - `RequestPort` -> `ProtocolOutlet`
  - `DISCARD_REQUESTS` -> `DISCARD_OUTPUT`
  - `Requested` -> `Nudge`
  - `PromptedPacket` -> `PromptNudge`
  - `OwnPacket` -> `OwnNudge` (not exported by itself; part of `WorkPacket`)
  - `IpexCredentialFact` -> `IpexCredential`
  - `AskRequest.request` -> `AskRequest.query`
  - `work` -> `owners` in the dependencies of `IssuanceOperations`, `GroupIpexOperations`, `PresentationOperations`,
    `UnblindingOperations` and `RootReplicator`. The `work` of a worker's own input keeps its name.
  - Fact kinds: `keyState` -> `keyStateNotice`, `root` -> `registryRoot`, `delegated` -> `delegationAdvanced`,
    `staged` -> `kramStaged`. The `root` change a `ChangeSink` receives keeps its name.
- 8905e95: No background loop rests on the clock. A worker runs when something it waits for arrives or comes due, takes its next
  packet as soon as it is done with the last, and never runs otherwise.

  - `DoerPacing`, `OWNER_PACING`, `OWNER_TOCK_MS`, `KEL_PUBLISHER_PACING` and `KEL_PUBLISHER_TOCK_MS` are removed.
  - The runtime options and properties `ownerPacing`, `publisherPacing`, `protocolPacing` and `pollerPacing` are removed,
    also from the `runtime` option of `openWebWallet`. Nothing replaces them: an idle runtime runs nothing that could be
    slowed down.
  - `workerDo(input, clock, pass)` and `kelPublisherDo(publisher, clock)` take no `tockMs`, and neither do the `...Do` methods
    of the runtime's components.
- 64fcbc4: The mailbox poller, KEL publisher, operation owners and signal expiry sleep on packets and their own due times. Their
  periodic sweeps, `doEvery` and `DoerPacing.sweepTocks` are removed. An embedder that composes an owner itself gives it a
  `WorkPort` as `owners` and runs it with `workerDo`; `processOnce` takes the packets of a pass and returns `dueAt` and `progressed`.

  An operation whose signer is absent now ends at its deadline, a mailbox publication waits for the exact reason that
  holds it, and a repeated query for an issuer's key state is sent without waiting for another message. A mailbox that goes
  on answering 403 to its owner's polls is told the KEL for five minutes and then given up on.
- ff36070: A request that returns its own answer now carries a reply Deck, and no other reader can take that answer.

  - `QueryReplies.claim(key, reply)` replaces `reserve`, `reserveEvent` and `QueryReply`.
    `ProtocolProcessor.requestKey(frame)` and `eventKey` make the keys, and `new QueryReplies()` takes no arguments. A claimant hands an answer it does not use to
    `Respondant.oweUnused(reply)`.
  - `Respondant` is a worker with its own input Deck: `owe`, `answer` and `respondDo` replace `enqueueCue`, `enqueueMsgs`
    and `CueOutcome`. It takes a `RuntimeClock` as third argument.
  - `drainWitnessCues`, `settleWitnessFrame`, `processWitnessIngress`, `processWitnessIngressSource`, `processCuesOnce` and
    `runtime.parkedCues` are removed. Dispatch witness input with `runtime.protocol.dispatch(frame, { local, escrows: true })`.
  - `MailboxDirector.streamQueryResponse`, `retainQueryCue`, `takeQueryCue`, `hasQueryCue` and `queryCues` are removed.
    `streamMailbox` always starts with its retry header.
  - An event is witnessed by the local habitat it lists as witness, not only by the host's own. A replay that cannot be
    built no longer ends the cue worker. A mailbox query with an invalid cursor is refused with 400.
  - A witness TCP connection ends after 30 seconds without input, or when the state its query needs does not arrive
    within 30 seconds, or when its peer takes nothing of an answer for 30 seconds. `writeCesrTcpSocket` takes
    `stallTimeoutMs` for that and throws `TcpStallError`.
  - A peer that leaves while its answer is written no longer ends the witness TCP listener.
  - An answer that several requesters of one query wait for reaches each of them.
  - `ProtocolHostPolicy.readOnly` refuses every POST and PUT with 405. `tufa dws` sets it.
- 9549b3f: A wait on stored state sleeps until the fact it depends on is committed, or until its deadline. Nothing polls for a result.

  - `runtime.results` is the one worker that answers such waits. `results.wait(watch, timeoutMs)` takes a typed watch.
  - Every `waitFor...` function takes `results` first and `timeoutMs` instead of `deadline`, `pollMs`, `pollDelayMs` or a
    `clock`. `resolveOobi`, `receiveIssuance`, `importCredentialStream` and the query operations take it too.
  - A wait says what it wants by name: `waitForIssuance` takes `want: "ended" | "admit" | "contributed"`,
    `waitForPresentation` takes `"delivered" | "answered"`, `waitForGroupIpex` takes `"ended" | "published"`. The `until`
    and `settled` predicates and the `settle` hooks are removed.
  - A wait no longer pushes a change to the `ChangeSink`; the owner that makes the change does.
  - `runAgentRuntimeUntil`, `observeUntil` and the `runtimeTurn` re-export are removed. Run the workers and wait for the
    state you need.
  - `runtime.applicationWork` gives a host's own component the `exn`, `registry` and `credential` facts.
  - `MailboxDirector.streamMailbox(pre, topics)` takes no options. A stream sleeps until mail is stored for one of its
    topics and closes after 60 seconds without any.
  - `KeyStateNoticer` drops notices about other identifiers, because its Deck has no other reader.
  - `VerifierAgent` no longer takes a cue Deck and finds revocations in the store. A refused webhook is tried again after
    1 second, doubling to 5 minutes; the time of the next try is stored. The evidence of a Grant that did not verify yet is
    taken in again in the same way. `tufa verifier run` runs the runtime's workers and polls its mailbox;
    `--interval-ms` is the time between two looks at an ACDC v2 observer.
  - The boot service sleeps until its next stored due time. A teardown that failed is tried again after 5 seconds,
    doubling to 300 seconds. `--cleanup-interval` and `KF_BOOT_CLEANUP_INTERVAL_SECONDS` are removed, and the service does
    not start when one is given, because `0` used to turn the cleanup off. Set `KF_BOOT_CLEANUP_RUNNER_ENABLED=false` or
    `--cleanup-runner false` for a process that must not delete backend resources.
  - A wait for a delegated event ends at once when nobody approved it in time: `eventStatus` reports `expired`.
  - `tufa delegate confirm --timeout` also limits the wait for the delegate's event, which was always 30 seconds.
  - The `ChangeSink` hears of a delegation request when it arrives, without a wait on it.
  - `results.missedPackets` counts waits that slept to their deadline although their condition was true. It is 0 unless a
    fact is not sent.
  - `importCredentialStream` in a host without workers advances what it holds by itself and ends as soon as nothing more can
    be accepted, instead of at its deadline.
  - `MailboxDirector.close()` is an Operation, and `MailboxDirector.mailDo()` serves the streams. The runtime runs it.
- 2ec2bf7: The caller of a TCP send states which response it expects and how long it waits, and witnesses are asked at the same time.

  - `TCPMessengerOptions.expects` is required: `NO_RESPONSE`, a `ReceiptResponse` or a `QueryResponse`. The last two carry
    `withinMs`; the transport has no time of its own for a response.
  - With `NO_RESPONSE` this side ends its output with the last byte. No send waits for a second of silence.
  - **A KERIpy witness on hio 0.7.20 or older can lose a send that expects no response**, because it discards input it has
    not parsed when it sees our end. Receipts of the other witnesses, TEL events and delegation chains are such sends.
    Update the witness to a KERIpy and hio that drain their input first. An event sent for its receipt is not affected.
  - A query over TCP waits 5 seconds for its answer and fails without one. Before, it was reported as sent.
  - `Receiptor` sends the witnesses each other's receipts at the same time, and asks receipt endpoints over HTTP at the same
    time. A witness that fails cancels no other. `WitnessReceiptOutcome` of kind `incomplete` has `failures`, one for each
    witness that failed, instead of `witness` and `error`. `receipt` throws an `AggregateError` when several failed.
- a4922f2: A TCP send reads what the peer answers and ends the connection in order, so it no longer loses bytes it reports as sent.

  - Before, a send without `replies` never read. When the peer answered, the system reset the connection and dropped
    what was still on its way. A send with `replies` ended its output right after the last byte, and KERIpy witnesses on
    hio 0.7 then dropped the event: such a witness reached over TCP alone never gave a receipt.
  - After this side ended its output, the peer has 30 seconds in total to end its own. A peer that does not end its output, or a reset, fails the
    send with a `TransportError`. A reset (`TcpConnectionLostError`) after the expected receipt was processed does not.
    Success means that the bytes were handed over, not that the peer accepted them.
  - `replies` is removed from `TCPMessengerOptions` and `PosterMsg`: a messenger with a protocol processor always
    processes answers, and one without discards them. The Poster processes the answers to every TCP message.
  - An `ExpectedReceipt` names a receipt by event, witness and witness index. Output then ends as soon as that receipt has
    arrived whole, and the send fails without it.
  - A witness added by a rotation is sent the whole key history, and its receipt of the last event is waited for. Before,
    the receipts of later events were lost, and KERIpy witnesses never send them again.
  - `cesr-ts` adds `parseFirst`, which decodes the first message of some bytes and says how many it took.
  - A reader of a borrowed `TcpConnection` uses `receivedTcpBytes`; `receivedAt` is removed.
  - A key history or delegation chain goes to a TCP witness on one connection instead of one for each message.
  - An answer that is not CESR fails that send and no longer ends the worker that made it.
- a2d0d72: A WebOfTrust KERIpy holder can read an IPEX Grant from keri-ts, and keri-ts accepts the credentials that WebOfTrust KERIpy
  wallets issue.

  - A message without attachments, nested or not, now ends in `-CAB-KAA`, an attachment group with an empty signature group.
    WebOfTrust KERIpy dropped the rest of a stream at a nested body with nothing behind it and at an empty `-CAA`. All
    earlier forms are still read.
  - `SerderACDC` accepts an expanded `a`, `e`, `r` or `A` section of a v2 credential that leaves a SAID empty (`d: ""`), as
    KERIpy's `acdcmap` sends it. The bytes are kept as received. A SAID that is present must still be the computed one.

### Patch Changes

- d0df01a: Two cases where a held request lost its signer or its requester work again.

  - When an event needs receipts from two local habitats and one of them cannot sign yet, a connected requester gets the
    receipt that can be signed now. The other is sent once its signer is held.
  - A query that names no signer keeps the only habitat there was when it was asked. A second habitat made while the query
    waits no longer leaves it without a signer.
- c6aef3a: v2 IPEX notices now name the message type in their route, as KERIpy does: `/xip/ipex/apply`, `/xip/ipex/offer`
  and `/xip/ipex/grant` for a message that opens an exchange, and `/exn/ipex/...` for every reply. Previously every
  v2 notice used `/exn/ipex/...`, so a reader could not tell a new exchange from a continuation and KERIpy-style
  filters such as `kli ipex list` missed keri-ts openers. v1 notices keep `/exn/ipex/...`; v1 has no `xip`.
- 282afc5: KRAM now binds the verified signatures on an `xip` exchange opener to the sender's current establishment event, as it
  already did for an `exn` and as KERIpy does for both. Previously a single-key sender's `xip` carrying bare indexed
  signatures passed KRAM but never reached IPEX, because the Exchanger authenticates sender signature groups.
- 43698f4: A host that passes its own `operationStores.changes` is now told of every change. Before, the progress and the end of a
  group event (`group`) and the publication of a KEL to a mailbox (`event`) went to the runtime's Signaler instead.

  What the host's sink throws is logged and ends no worker, whichever component reports. `runtime.changes` is the guarded
  sink that the components use, not the object the host passed.
- 2c89750: `tufa multisig rotate` and `tufa multisig join` wait for a registry root copy that the runtime is still sending, and
  report it. Before, the command could end while the copy was on its way: it printed no `root_copy` line, and the copy
  could stay unsent until the next run. The copies a group issuance reports are waited for in the same way.
- ee938c0: `cesr-ts` exports the derivation of an IPEX blind share as a salt suite: `SALT_SUITE_S0`, the derivation in upstream
  KERIpy's `/ipex/dhke` example, with its types and the `DhkeKeyPair` class. It also exports `blake3RegistryBlind`, the blind
  that ACDC specification PR #233 proposes.
- 5ada5c5: Fix legacy TEL publication to KERIpy witnesses: registry and credential TEL events (`vcp`, `iss`, `rev`) from a KERI
  v2 issuer now go to its witnesses with v2 attachments, the issuer's KEL genus, as KERIpy disseminates them. They used
  to carry v1 attachments flagged only by `CESR-Genus: 1`, which KERIpy ignores, so KERIpy 2.x witnesses dropped every
  TEL event (and flushed the rest of their shared intake stream with it). The TEL bodies stay KERI v1.
- Updated dependencies [1574991]
- Updated dependencies [ee938c0]
- Updated dependencies [a4922f2]
- Updated dependencies [a2d0d72]
  - cesr-ts@2.3.0
- Two issuances of one group under different members no longer fork the group's KEL. A member signs one group event at each
  sequence number (`GroupEventSignedError`, notice `anchorConflict`), and takes part in the round of one custodian at a time
  (`GroupRoundOpenError`).
- A group member that rotated its own keys sends its key state before each message to the other members, so they no longer
  refuse what it signs.

## 2.2.11

### Patch Changes

- 42f0d38: A KERI v1 IPEX answer (Offer, Agree, Grant, Admit or Spurn) to a v2 prior is now refused. Before, the v1
  handler checked only that the answer was v1 and the prior's route fit, so a v1 Offer could answer a v2
  Apply and take its one response slot without the v2 recipient binding ever being checked. Local
  preflight (`ipexConversationReady` and the send helpers that check a prior) refuses a v2 prior the same
  way. A v2 answer to a v1 prior was already refused.
- e6a6435: Refusing a v1 IPEX answer to a v2 prior now says why and what to do: the prior is a KERI v2 exchange,
  which a v1 answer cannot answer, and it is answered through the v2 presentation flow (`present`). Before,
  for example `tufa ipex offer --apply` against a v2 Apply reported only "Unsupported IPEX conversation
  profile."
- 707db66: A store can now read and export an AID's presentation history, for a single-signature AID or a group
  (any member, whatever its weight). `listApplyThreads` lists each verifier request the AID answered with
  every accepted exchange that followed (Apply, Offer, Agree, Grant and the verifier's Admit or Spurn), and
  `exportApplyThread` returns one Apply thread as a CESR stream that `importCredentialStream` takes into an
  empty store. Before, a store refilled from a co-member got its credentials back but not its own Offers and
  Grants, so an answered request read as unanswered. A retained import now verifies its exchanges as of their
  own proofs, so a presented Grant of a credential the issuer has since revoked imports too; network intake
  is unchanged.
- 89d38dc: Refill now covers KERI 1.0 IPEX history. `listGroupDisclosures`, `exportDisclosureStream`, `listApplyThreads`
  and `exportApplyThread` read the head exchange's protocol version and serve a v1 conversation as well as a v2 one.
  A v1 disclosure stream carries the KELs, registry TEL, credential TEL and ACDC that KERIpy `sendCredential`
  sends, with no leading genus-version counter, so `importCredentialStream` restores the credential. The two
  export functions now take `ReplaySources` (`replaySources(runtime)`: the discloser and the credential store)
  instead of the discloser alone. The v1 IPEX handler no longer
  refuses its own accepted answer when it is replayed or re-imported, matching the v2 handler, so importing v1
  history a second time changes nothing and logs no verification failure.

## 2.2.10

### Patch Changes

- 608da49: Exchange messages now carry the sender's key state, so a receiver that has not seen the sender's latest rotation
  still accepts them. Before, a KERI v2 receiver that held the sender at an earlier establishment event dropped an
  Apply, Offer, Agree, Admit, multisig coordination message or any other exchange signed after a rotation; only a
  Grant arrived with the sender's KEL. `Poster.sendExchange` sends every counterparty exchange behind its sender's
  delegation chain and KEL, to every endpoint role, as one stream. `sendCredentialBytes` and `sendCredentialStream`
  are removed; use `deliverExchange`.

## 2.2.9

### Patch Changes

- 7e33fd8: Add `unreachableGroupMembers` to `keri-ts/runtime`: the remote members of a group that a local member has no accepted
  end role to reach, read the way delivery would. Group messages go to every other member, so a caller can now tell
  before it proposes which member still lacks a route, for example an edge that has not named its agent its mailbox.
  `proposeGroupInception` uses it for its existing refusal; no proposer's behavior changes.

## 2.2.8

### Patch Changes

- 8c347b8: Fix keeper state lost on reload in Safari: WebKit's on-disk IndexedDB over-reads a binary element of an array key
  that is not the last element, so format 1 rows keyed `[table, ArrayBuffer, ArrayBuffer]` were looked up wrongly.
  The browser IndexedDB store is now format 2 with plain string keys and unbounded `getAll()` reads. keri-ts now
  refuses a format 1 database with a named error; see `docs/reference/compatibility/INDEXEDDB_FORMAT_2.md` to migrate
  it, or delete and re-create or restore it. `Persistence.open()` replaces `meta()` and
  `load(table)`, and the `keyRange` option of `indexedDbOpener` and `IndexedDbPersistence` is removed. A blocked open
  rejects, and an abnormal connection close marks the adapter lost. `Manager` fails closed with
  `MissingDurableStateError` when the keeper has rows but no `gbls.aeid`, instead of pinning defaults over the gap.

## 2.2.7

### Patch Changes

- 2e403e5: A pending exchange no longer opens an LMDB write transaction on each escrow retry. The `Exchanger` now decides an
  admission attempt by reads first (`decide`) and persists it separately (`persist`). A retry that is still waiting on
  the same dependency, finds the exchange gone, or is rejected with its escrow kept answers without a writer. A decision
  that does write is reused inside the writer when no commit came between, and made again when one did. What is accepted,
  escrowed or rejected, the cues emitted and the deadlines are unchanged. An idle runtime holding a pending IPEX Grant
  no longer re-runs its escrow pass every tock.
- 702813f: The LMDB backend now depends on `@keri-ts/lmdb-js` 3.5.10-v1.2 instead of `lmdb` 3.5.3. It is lmdb-js 3.5.10
  compiled for LMDB 0.9.29 (data format version 1, the format KERIpy reads), N-API only, with the environment close
  fix (kriszyp/lmdb-js#388), and it ships prebuilt binaries for linux-x64 and linux-arm64 (glibc and musl, so Alpine
  works) and darwin-arm64, so installing keri-ts compiles nothing. Node and Deno consumers previously got the stock `lmdb` addon,
  which writes data format version 2, unless they rebuilt it: stores written that way cannot be opened by this release
  (LMDB crashes the process on a format mismatch), so start from fresh stores. The in-place rebuild
  (`setup:compat-lmdb`, `setup_lmdb_v1.sh` and its close patch) is removed.
- 028028d: An idle agent runtime no longer opens LMDB write transactions. Work-finding passes now read first and open a
  writer only for rows that will change: TEL publication advance, KRAM pruning, exchange escrow expiry, KEL escrow
  replay of an escrow that is still waiting, and the no-op keeper encryption change. `LMDBer` answers `putVal`
  of an existing row, `delVal` of an absent row or duplicate, and `putVals` of stored duplicates from a read.
  `writeActivity` now counts the write transactions a handle opened.
- 959fbe5: Creating a store now makes all of its named tables in one write transaction instead of one synced commit per table. A fresh agent keystore and runtime drop from 191 synced commits to 24, and reopening drops from 173 clean commits to 6. A crash during first creation leaves a store with all of its tables or none, and the next open completes it. Key creation and other data writes are unchanged.

## 2.2.6

### Patch Changes

- 1313114: Registry anchor search now tests each issuer event for the registry seal before checking its witness receipts, so one anchor check no longer costs quadratic time in the length of the issuer's key event log.
- 611daf2: A group's issuance no longer sends the issuer's whole key event log twice to the holder. After proving, the custodian sends only what the Grant's proof support lacked: the anchoring event and the registry update. A custodian rebuilt after a restart did not send the first support and still sends it in full.
- ae89408: An edge sending through a relay no longer re-introduces its whole KEL on every forwarded delivery: the relay is
  introduced to again only when the KEL publisher has not recorded it as holding the sender's latest establishment
  event. The second proof-support message of an individual issuance now carries only the anchoring event and the
  registry update that proving added, not the whole support again.
- 1645497: A TEL event escrowed because its anchoring issuer KEL event is not yet accepted now makes the recipient ask for
  that KEL. Entering the anchorless escrow publishes one `logs` query cue for the issuer, starting at the first
  sequence number the recipient lacks, so the existing query path fetches it instead of waiting for the issuer to send it.
- d1fd9b2: A group's threshold DH and Unblind query, which one member cannot re-date, is no longer resent unchanged every second for the life of the operation. The group resends with a gap that doubles from 1 s to 8 s and stops once the query is older than the multi-key KRAM window, while the operation keeps waiting to its deadline. A receiver now treats a copy byte-identical to the query it already accepted as a duplicate: it is not verified again, adds no group `sign` contribution, and re-sends the stored reply at most once per second.
- b6667c1: A v2 registry event (`rip` or `bup`) held because its anchoring issuer KEL event is not accepted yet now makes the
  recipient ask for that KEL. The event's first entry into the anchor escrow publishes one `logs` query cue for the
  issuer, starting at the first sequence number the recipient lacks and naming the anchor's sequence number when a
  source seal supplies it, so the existing query path fetches the KEL instead of waiting for the issuer to send it.

## 2.2.5

### Patch Changes

- 99c3866: On a relaying agent, a `/fwd` naming a local group that authorized the host as its `mailbox` or `agent` is now ingested once by the hosted co-member and stored once in the group's mailbox topic for its remote members, whoever sent it. Before, a third party's `/fwd` to the group was stored and not processed, and nothing did both. A child whose originator is a local habitat, an agent principal of the host or a member of the group (the edge that would pick it up) is ingested and not stored, so an edge's own `/fwd` to its group is not handed back to it. The shared rules live in the new `app/mailbox/agent-inbox.ts`: `authorizedStoringHost` (the `mailbox` or `agent` end role, also the forward handler's served-sender role check), `keepsForPickup` (a storing role from a remote identifier or a local group) and `ownTraffic`.

  A host that an identifier authorized as `agent` also keeps that identifier's raw inbound mail, as KERIA's agent receives a KERIpy sender's direct posts. `keepRawArrival` (exported from `keri-ts/runtime`) stores one dispatched raw message once for each principal: the recipient it names (`rp`/`ri` of an exn or xip, the delegator of a dip or drt) when that recipient authorized the host as agent and is remote or a local group, or, for a message that names no recipient, every remote identifier that authorized the host as agent. The topic follows the message: exn/xip by route, a delegated event for its delegator on `/delegate`, other KEL events on `/replay`, receipts on `/receipt`, replies on `/reply`, TEL events and ACDCs on `/credential`; queries and `/fwd` are never kept. Nothing is kept for its own traffic (as above), when the SAID does not verify, without attached authentication, or when the agent's decision is `drop`, `reject` or `duplicate`. Raw mail is not kept for the `mailbox` role, whose senders use `/fwd`.

  In `@keri-ts/hosting`, the generic CESR ingress offers each frame it has dispatched for a hosted endpoint to `keepRawArrival`; dispatch remains the single ingest. Poster delivers to a recipient whose agent is a local identifier through the local mailbox store instead of posting to its own ingress.

- d25473f: A group member the group completed a credential issuance without now accepts the Grant with no call from the host.
  On its `ISSUANCE_SWEEP_MS` sweep of the pending exchange escrow the issuance owner begins the proof-only follow of
  each pending group Grant, as issuer or holder, that the local member has no live, ended or complete operation for,
  inside the Grant's deadline, once the custodian's `/multisig/ipex-proof` wrapper for that Grant is stored. The proof
  exists only after the key exchange finished, so a member whose signature is still wanted is never followed in its
  place. The follow signs nothing: it is no longer held back while the member cannot sign, and a restart begins it again
  from the stored proof. A member holding a root copy or the proof reads `active` with phase `awaitingAnchor` instead of
  `interrupted`. `followGroupIssuanceProof` stays for a proof supplied as bytes or a pinned coordinator and is now
  idempotent: it returns the Grant when that member's follow is already live or its side is already complete. Consents
  that add the member's signature, such as approving the group's Admit, stay explicit.
- fa7cf41: Runtime components no longer call each other through callback hooks; they exchange records on decks or read state on their own tock. An accepted `/end/role` reply now emits an `endRoleSaved` cue (`EndRoleSavedCue`) after its commit, and the runtime cue pass (and the witness cue drain) prompts the KEL publisher and mailbox poller for a mailbox role. The mailbox poller pushes a `MailboxPollCue` (`polled` or `unauthorized`) onto the KEL publisher's new `polls` deck, which the publisher drains on its tock to re-arm a timed-out post or post the KEL again after a 403. The TCP witness host re-reads a retained query's `QueryReply.ready` each runtime tock instead of registering an observer.

  Breaking changes: `Revery.onEndRole` is removed. The `MailboxPoller` options `onPolled` and `onUnauthorized`, and the `MailboxPoller.onPolled` and `MailboxPoller.onUnauthorized` fields, are removed; pass `polls` (a `Deck<MailboxPollCue>`, normally `KelPublisher.polls`) instead. `KelPublisher.repair` is now private; push an `unauthorized` record onto `KelPublisher.polls`. `QueryReply.observeReady` is removed; read `QueryReply.ready`.

- a0a38f2: The Counselor announces what it learns on decks instead of through a callback. A completed group rotation (`rot` or `drt`) goes on the deck passed as its `rotated` argument (the runtime passes `KelPublisher.rotated`). A group whose establishment event completed, or whose stored members were aligned late, goes on its new `groupChanges` deck. The runtime gives that deck to its root replicator (`RootReplicatorDeps.changed`), and the replicator's next pass re-derives the group's owed registry root copies and retries its backed-off copies at once. Before this, a member list aligned late was only picked up by the replicator's sweep, up to a minute later. The sweep stays as the backstop. `GroupReceipting.receipt` options gain `allowTcp`, which the Counselor sets, so the runtime passes its `Receiptor` directly.

  Breaking change: the Counselor's `GroupMailboxes` argument (`{ rotated(cue) }`) is replaced by `rotated?: Deck<RotatedCue>` and `groupChanges?: Deck<string>`.

- a7a6a70: Read a group's completed credential disclosures back out of the runtime's stores. `listGroupDisclosures` lists the accepted Grants a group issued or holds that an accepted Admit answered, and `exportDisclosureStream` replays one of them as a single dependency-ordered CESR stream (KELs, registry TEL, the Grant, then its Admit) without signing, so a weight-0 member can serve it. `RegistryStore.registries` lists the registries a store has accepted, optionally by issuer.
- 16b4b0b: Say why an expired exchange is gone. `Exchanger.exchangeExpiry(said)` answers an exchange's KRAM deadline after its
  cache row is pruned and after an expired pending exchange is ejected from escrow. Past the deadline,
  `issuanceStatus`, `approveIssuanceExchange`, `beginIssuance` and `receiveIssuance` throw `KramRefusedError` (reason
  `lifetime`, with the deadline) instead of a generic not-found, the `expired` issuance status carries `deadline`, and
  `pendingApplies` no longer lists an expired Apply again once KRAM prunes its record.
- ef7a960: A remote party can no longer end a mailbox-polling agent's runtime or a relaying host's Poster loop through `/fwd` forwarding.

  Before, a legacy (v1) `/fwd` whose embedded event was not a message (for example `{"t":"zzz"}`) threw from `ForwardHandler.verify`, ending the mailbox poll and throwing again on every escrow retry. A `/fwd` whose embedded child was followed by attachment bytes that are not that child's attachments was accepted, then relayed, and threw out of the Poster's pass, ending `deliverDo`; stored or ingested, the same bytes reached the recipient. A `/fwd` topic too long to key a mailbox row threw the store's `DatabaseKeyError`, as did a raw exn whose route made such a topic on an agent that keeps mail for an edge. An accepted location with credentials (or a TCP location without a port) threw out of the Poster's pass too.

  `ForwardHandler.verify` now refuses, as a typed reject, a `/fwd` whose recipient is not an identifier prefix, whose topic is empty or cannot key a mailbox row, or whose child (legacy embed or v2 nest) does not parse as exactly one complete message with its attachments; nothing is stored, relayed or ingested for it. The Poster decodes each event once: bytes that are not complete CESR, and an ordinary forwarded event that is not exactly one message, fail that event with the new `UnsendableMessageError`, and the loop continues. A location no messenger can use (`messengerUrl`, which applies `isRequestableHttpUrl`) is treated as no location, and a relay whose only location is such a URL reads as unresolved.

  An agent keeping raw arrivals for an edge (`keepRawArrival`) keeps only a message a processor decided (accept, escrow, KRAM pending or missing, an unverified reply) or a receipt; a message dispatch refuses as malformed, a message no processor decided, and a message whose topic cannot key a mailbox row are not kept.

  New: `storableTopic`, `messengerUrl`, `UnsendableMessageError`. `messengerFrom` now refuses an unparseable URL with its `ValidationError` instead of a `TypeError`.

- 597a130: A group IPEX contribution that the member's own KRAM refuses no longer stalls until timeout. Consent calls
  (`proposeGroupIpex`, `approveGroupIpex`) throw `KramRefusedError`, a group IPEX operation whose collection is refused
  ends `expired` with the KRAM reason and deadline, and `waitForGroupIpex` settles on it.
- 59a5462: A group presentation Grant that waits for its presentation registry update is now held as plain data, and the group
  IPEX owner signs the member's contribution itself once it reads the update accepted. The exported
  `GroupIpexPrerequisite` changed shape: `proceed` is gone and the prerequisite carries `anchor`, `grant` (the frozen
  `PreparedGrantBody`) and `opening` (the presented-state `RegistryDisclosure`). A superseded registry update (another
  accepted KEL event at the anchor's sequence number, or another accepted TEL event at the update's) now ends the
  operation `failed`, naming the superseding event, instead of waiting forever; an update the members never approve
  still waits until `abandonGroupIpex`. `IpexDiscloser.attachPresentationProof` is now the exported function
  `attachPresentationProof(prepared, opening, source)`.
- b92b5f4: Every member of a group now holds a group IPEX message the group completed, whether or not that member signed it, and
  can accept the counterparty's answer in its thread. Before, a member whose signature the group did not need (a weight-0
  co-member, say) held only the proposal wrapper: it never accepted the group's presentation Grant or Admit without
  calling `approveGroupIpex`, so its KRAM refused the verifier's Admit with `unknownThread` and its store, the replay
  source for a wiped co-member, lacked both. A member now takes a v2 group IPEX message, adding no signature, when the
  copies it received carry the group's signing threshold, the exchange it answers is accepted, and it is not a group
  issuer's DH Grant (new `groupIpexFollowable` and `groupThresholdSigned`): on receipt of the wrapper, or else on the
  group IPEX owner's `GROUP_IPEX_FOLLOW_MS` sweep. A message below the threshold still waits for the member's consent,
  and approving one the member already took still adds its signature.
- 9cea907: A local group's stored members now follow every accepted establishment event, whoever proposed it and however late its last signature arrives. A proposer whose own signature cannot complete a rotation (a weight-0 member) used to keep naming the old members until the store reopened, so group messages, IPEX traffic, credential copies and registry root copies went to the old member and not the new one. The runtime's Counselor now aligns each local group's members with its latest accepted establishment event on its pass (`Habery.alignGroupMembers`, the one writer of a group's member lists after its record is created), waits without writing anything while a member's KEL is missing, and the root replicator's sweep re-derives a group whose stored members changed, so new members are owed their registry root copies even when the establishment event did not change. The recorded local member is never changed by this; `replaceGroupMember` stays the explicit call. `settleProposedRotation` and `ProposedRotation` are removed, `Habery.recoverAcceptedGroupMembers` becomes `alignGroupMembers`, and `commitAcceptedGroupMembers` and the public `commitGroupHabMembers` are gone: members come from accepted state only. The wallet's `groups.rotate` no longer settles members itself.
- 979f05b: A holder group member that contributes nothing to the key exchange can now accept the group's Grant.
  `followGroupIssuanceProof` served only an issuer group; it now also follows a holder group's final proof, signing
  nothing. A signing member of weight 0, such as a custodian whose signature never counts toward the threshold, could
  otherwise never accept a Grant the group completed without it: its late consent is refused once the registry update is
  accepted. Delivery was already unaffected by weight: such a member receives the issuer's Grant, the co-member's
  exchange wrappers and the registry root copy like any other signing member.
- 28eefde: `importCredentialStream` accepts an exported disclosure stream: it now tracks v2 `rip`/`bup` registry events (accepted at their exact ordinal in the v2 registry store) and v2 Grants and Admits (accepted by the Exchanger, the Admit only once its Grant's reply row names it), and reports any it could not accept. The import dispatches its frames as retained history (the new `DispatchOptions.retained`), so a v2 exchange long past its KRAM window is accepted without KRAM; signatures, route verification and escrows are unchanged, and the accepted exchanges raise no notice and carry no exchange lifetime. Network intake cannot set it: byte sources and the Reactor take the new `IntakeOptions`, and ordinary intake still refuses the same stale exchanges.
- d97fb7d: Report KRAM refusals. `Kramer` logs each refused message once (replay at debug), pruning warns when it expires an
  incomplete multi-signature message, time refusals carry the last acceptable `deadline`, and `KramRefusedError` plus
  the refusal types are exported from the runtime.
- e50c77d: A remote message that this receiver's KRAM refuses after its sender authenticated now reaches the application. `Kramer.intake` publishes a `kramRefused` cue (`KramRefusedCue`: `said`, `sender`, `ilk`, `route`, `reason`, `stamp`, and `deadline` and `xid` when they exist) for the reasons `timeliness`, `lifetime` and `unknownThread`, which KRAM decides only after a signature or anchored seal verified. `processCuesOnce` pushes it to the new `AgentRuntime.changes` sink as a `KramRefusedChange`, so the host's `ChangeSink` or the Signaler (topic `/workflow/kramRefused`, collapsed per SAID) receives it. `ChangeSink.push` now takes a `RuntimeChange`, either a `WorkflowChange` or a `KramRefusedChange`, and the wallet's sink forwards both. `timestamp`, `replay` and `authentication` refusals and local envelopes publish nothing; the cue is transient, with no durable record. `isKramLateReason`, `KramLateReason` and `kramExchangeId` live beside `KramRefusalReason`, and the generic ingress 422 uses the shared predicate.
- 0dc3b5e: A remote message whose body parses and whose SAID verifies, but which carries a field value that is not valid for its type, is now refused as that one message instead of ending the agent runtime. Before, a non-hex or over-wide sequence number, a junk key, next-key digest or witness, a key state notice whose `d` is not a digest, a reply whose prefix, URL or `dt` does not decode, a v2 query or exchange whose sender is not a prefix, or a nested message on a frame that cannot carry one threw a codec error out of dispatch. One such receipt in a mailbox wedged the poller on every restart; an out-of-order event with junk keys, or an escrowed key state notice with a non-digest, failed every escrow pass.

  Each boundary now decides the field values once, before any escrow decision or store write, through the guarded readers in the new `core/wire-fields.ts`: `Kevery.decideEvent` rejects with the new `malformedField` reject code (or `invalidSn`/`invalidPre`), `processReceipt` emits its existing `invalid` cue, the `/ksn`, `/watcher`, `/end/role` and `/loc/scheme` handlers and `Revery`'s `dt` read raise the `ValidationError` that dispatch reports as an `invalidMessage` drop, `Exchanger` admission rejects, and `queryEnvelopeFromDispatch` treats such a sender as unauthenticated. `ProtocolProcessor.dispatch` refuses a frame with unsupported nested messages as an `invalidMessage` drop. Escrow replay re-enters these same checks, so a row stored with a malformed value is removed as rejected. Errors from store reads and other faults still propagate.

- 6bb21ba: A real fault in a runtime loop now ends `runAgentRuntime` instead of being swallowed. The operation owners' loop, the KEL publisher loop and the Counselor's forwarding of completed group events caught every error: the owner loop counted it in `operations.health` and kept running, the publisher counted it in `publisher.health`, and the Counselor turned it into a `failed` forward to every member and retried it up to eight times. No remote, network or validation outcome reaches those places (a failed post, delivery or member forward is already a typed `failed` result below them), so what they caught was store errors and corrupt state; they now catch nothing. Halting the runtime is not a fault and stays clean.

  A local group whose record names a member habitat the store does not hold now throws the new `MissingDurableStateError` (a `DatabaseError`) from `localGroupMember`, instead of a `ValidationError`; a prefix that is not a local group still throws `ValidationError`. A peer's Grant whose disclosed credential names a registry that is not a canonical SAID no longer throws out of the holder's resumable-Grant sweep and `pendingIssuanceGrants`: `Manager.hasRegistryRoot` answers `false` and `Manager.getRegistryRoot` `null` for a key that is not canonical, and only `putRegistryRoot` refuses one. The Unblind owner no longer reprocesses held queries for a habitat that cannot sign when the loop asks whether it has work, which could throw `SignerNotHeldError` out of the loop.

  Breaking changes: `RuntimeOperations.health`, `OwnerHealth` and `OwnerFault` are removed, and so is `KelPublisher.health`. `localGroupMember` throws `MissingDurableStateError` for a group whose local member is missing. The web wallet's `health()` no longer reports `faulted`; a loop fault ends the runtime, which `health()` reports as `stopped` with the fault as `cause`.

- 8991821: A remote party can no longer end the OOBI or well-known authentication loop, and with it the runtime. Before, an authenticated `/oobis` request naming a URL with credentials, an OOBI on a closed port, a host answering something that is not CESR, or a response frame whose fields do not decode threw out of the Oobiery's pass, and the queued row was kept, so the same throw repeated on every tick and every restart. The same happened for URLs from an `/introduce` reply or a multi-OOBI reply, in the Authenticator (an unreachable well-known URL, or on an edge any well-known URL the relay-only guard refuses), and in an edge's relay mode when the relay answered garbage.

  Each of these now ends only that job as failed: the queued row is removed, the failure is recorded in `eoobi.` (or `rmfa.` for an authentication) with an `oobiFailed` cue, and the loop goes on to the next job. The recorded states are the new `OobiJobFailure` values `url-refused`, `egress-refused`, `transport-failed`, `unparseable-response` and `invalid-response-frame`; `oobiJobFailure` classifies an error into one of them or returns null for a fault (a store error, a programmer error), which still propagates. An edge's relay that cannot be reached is still a wait bounded by `RELAY_OOBI_TIMEOUT_MS`, not a failure.

  What can never succeed is refused at intake: `OobiRequestHandler.verify` refuses an `oobi` that is not an HTTP(S) URL without credentials, an `/introduce` reply naming such a URL or a `cid` that is not a prefix is rejected, and a multi-OOBI reply naming such a child URL or an `aid` that is not a prefix fails the parent as `invalid-multi-oobi` before any child is queued (an unparseable child URL used to throw a `TypeError`).

  The query sender treats an accepted location the HTTP client refuses (one with credentials) as no location, so a remote `/loc/scheme` reply can no longer make it throw a `ValidationError` that ended its loop.

  New: `isRequestableHttpUrl`, which `FetchHttpClient.open` now uses; an unparseable URL passed to `open` now throws its `ValidationError` instead of a `TypeError`.

- 0d7b71b: Retry a failed browser persistence write before latching. `PersistenceQueue` retries a failed task in place on a short
  fixed schedule (`PERSISTENCE_RETRY_DELAYS`, about half a second), holding the head of the queue so no later commit
  overtakes it, and latches only when every attempt fails. A latched queue now reports `PersistenceLatchedError` (cause:
  the original failure) from commits, `flushed()` and `close`. `queue.read(task)` runs a task in queue order and returns
  its result; a throwing read rejects only its caller with `PersistenceReadError` and never latches. `queue.status()`
  reports `healthy`, `retrying` or `latched` (`PersistenceStatus`). The web wallet exposes them as
  `persistenceStatus()` and `readPersisted(task)`.
- 5376227: After `replaceGroupMember`, a group's mailbox poller now polls and signs as the new local member without reopening the runtime. Poll workers are keyed by the signing member as well as the subject and endpoint, so a replaced member's worker is halted and a new one starts, and a halted worker clears the signer condition it had reported (`mailbox-poller:<pre>/<eid>`) so a wallet's `health()` no longer stays `signer-unavailable`. `replaceGroupMember` also prompts the mailbox poller, the KEL publisher (an expired post budget keyed by the group is re-armed) and the root replicator (owed root copies are derived for the new sender), so each acts on its next tock instead of its next sweep.
- 250cd4f: Rejoin a group after a lost store. `rejoinGroup(deps, { oobi, group, member, alias, timeoutMs })` resolves the
  group's OOBI, waits for its accepted key state and records the group with `joinGroupHab`, reading the signing and
  rotation members from that accepted state only. Remote outcomes are values: `joined`, `not-member`, `oobi-failed`
  and `timed-out` (with what it was still waiting for); only `joined` writes. A record already naming the member is
  returned as `joined` without I/O; one naming another member is refused in favour of `replaceGroupMember`. The web
  wallet exposes it as `groups.rejoin(options)`. Credentials, registry state and exchanges are not restored by it.
- 77865d3: An agent can now relay for the edges it serves. With the new `AgentRuntimeOptions.relaying` (or `HostKernelSpec.enableRelay` in `@keri-ts/hosting`), `/fwd` intake delivers the child of a sender that authorized this host as its `mailbox` or `agent`. A recipient that is a habitat of the agent's own Habery (an edge's group co-member hosted on the agent) receives it through the agent's own ingress, as remote input to that habitat's endpoint, with signature, KRAM and escrow rules applied as for any received message. Any other recipient gets it through the agent's own Poster, at the recipient and topic the `/fwd` names. A group's `/fwd` is signed by its local member; it relays when that member authorized the host, or when the forwarded message comes from a group the member belongs to and that group authorized the host. Witness membership alone never grants relaying. Exactly one path runs: local habitat, then a recipient this host already stores for (stored as before), then relay. A failed onward send is the Poster's logged failed outcome; nothing is acknowledged back to the edge. Relaying requires a mailbox store.

  Breaking changes: `ForwardHandler` takes a second constructor argument, a `ForwardRelaying` (the runtime's `Poster` and `Reactor`), or `null` for store-only intake. `HostKernelSpec.enableRelay` is required.

- f516489: A relaying agent now refreshes its own view of a subject its edges ask about. When a runtime with `relaying` receives a `logs` or `ksn` query from a sender it serves (the same served-sender rule as `/fwd` relaying) about a subject that is not one of its own, it also queues its own ordinary `logs` query for that subject, signed by the serving host and sent directly to the subject's controller, agent or witness endpoint. The requester must be authenticated: its KEL is held and its current keys signed the query to threshold. The refresh is skipped when the agent can address no attester for the subject (none with an accepted location). It is on demand only; nothing is watched or stored. The edge's first answer is what the agent held, unless its query named a sequence number or anchor the agent lacked, in which case the agent escrows it and answers after the refresh lands; a later query returns the refreshed state. A `tels` query is not refreshed.

  A relaying runtime's cue router no longer queues a query identical to one already queued, so repeated edge queries about one subject leave one request queued.

  The query sender no longer throws when the eligible attesters have no accepted location. It chooses at random among the eligible attesters that have one, still never promoting another role, and when none has one the request waits as unresolved work does. Before, a missing location threw a `ValidationError` that ended the sender's loop and, through hosted ingress, failed the HTTP request that caused the query.

  `@keri-ts/hosting`: `drainRuntimeCues` only routes cues; it no longer runs a query-sender pass inside the HTTP request. Queries a request causes (a relaying agent's refresh, a KRAM recovery query) are sent by the runtime's query-sender worker on its tock, so the request never waits on or fails from them.

  New: `WitnessInquisitor.enqueueCueOnce`, `addressableAttesters`, `relayRefreshCue`, and an optional trailing `relaying` argument to the `ProtocolProcessor` constructor.

- 76cfbba: A runtime can be an edge that delivers through its agent. `AgentRuntimeOptions.relay` names the agent (`Relay`: its
  AID and its own OOBI). With it, `createAgentRuntime` wraps the HTTP client in `relayOnlyHttpClient`, which refuses as
  `RelayOnlyError` (a `TransportError`) any request whose origin is neither the relay's OOBI origin nor an accepted relay
  location, and queues the relay's OOBI when its location is not accepted yet. `Poster` sends every recipient other than
  the relay one `/fwd` delivery to the relay, never a direct fallback, and sends to the relay itself directly; while the
  relay is unresolved a delivery fails with `RelayUnresolvedError` and nothing is sent. `relayEndpoint` reads the relay's
  accepted location. A runtime without `relay` delivers directly as before. `Poster`'s constructor takes the relay (or
  null) as its last argument.
- 886f2a5: A host that co-hosts a member of a group and is the group's `mailbox` or `agent` now processes a third party's message to the group exactly once. Before, the `/fwd` intake ingested the message for the co-member and stored one copy for the group's remote members, and then the host's own `MailboxPoller` polled the group's mailbox at itself and processed every stored copy a second time.

  One mechanism now delivers a local group's mail locally in every configuration: the `ForwardHandler` ingests a `/fwd` for a local group that keeps its mail for pickup on arrival, on a relaying and a non-relaying host alike (a non-relaying host used to store it and rely on the loopback poll), and stores one copy unless it is the group's own traffic. The `MailboxPoller` of a runtime that owns the mailbox store never polls one of its own habitats for such a group; the group's remote members still poll the stored copy there. A local single-sig habitat whose mailbox is this host is still polled over loopback, its only local delivery of stored mail, and a runtime without the mailbox store still polls a local endpoint like any client.

- 2b4d8eb: An edge runtime resolves OOBIs and schemas through its relay and never fetches a third party's URL. For a job whose origin is not the relay's, the Oobiery asks the relay to resolve it with the existing `/oobis` exchange, sent through Poster and signed by a local identifier that has authorized the relay as its mailbox, then fetches the result from the relay's own OOBI endpoint and verifies it as it does for a direct fetch. A controller, witness, agent or mailbox OOBI `.../oobi/{cid}/{role}[/{eid}]` is read from `oobi/{cid}/{role}[/{eid}]` on the relay, and a schema OOBI `.../oobi/{said}` from `oobi/{said}`. While the relay answers 404, is unreachable, or answers without the controller's KEL, the job stays queued in state `relay-requested` (or `relay-pending` before the relay can be asked) and jobs waiting on the relay take turns. After `RELAY_OOBI_TIMEOUT_MS` (30 seconds from the first relay attempt, on the runtime clock) it fails as `relay-unresolved` or `relay-unserved`. Another non-OK answer fails at once, as before, and a URL naming neither an identifier nor a SAID fails as `relay-unmappable-oobi`. The relay's own OOBI and any URL on an accepted relay location are fetched directly. The Oobiery takes an `OobiRelaying` (relay, Poster and clock), or null, after its cues, and `isRelayOrigin` exposes the relay-origin test the egress guard uses.

  On a relaying agent (`AgentRuntimeOptions.relaying`), the `/oobis` handler accepts a request only from a served sender, by the same rule as `/fwd` relaying (`servingHost`, now exported from the forward handler). In `@keri-ts/hosting`, a relaying host's OOBI endpoint also answers for any identifier whose accepted KEL it holds, through its service habitat, as KERIpy's `OOBIEnd` does with a default habitat; `AgentRuntime.relaying` tells the host it relays. A runtime without `relay` or `relaying` behaves as before.

- f89b27c: An edge runtime queries and polls through its relay, and uses the relay only once it is authorized.
  `WitnessInquisitor` takes the relay (or null) after the clock: with one, every query is addressed and sent to the
  relay, which answers from its own store into the edge's mailbox it hosts, and `attestersFor` returns only the relay.
  `MailboxPoller` takes the relay (or null) after the clock, and `mailboxPollEndpoints(hab, relay)` returns only the
  relay, never witnesses or other mailboxes, once the subject has authorized it as mailbox. A delivery, query or poll
  through the relay needs an accepted mailbox end role naming the relay: from the `/fwd` wrapper or query signer (a
  group's local member) to send, from the polled subject to poll. Until then `Poster` fails the delivery with the new
  `RelayUnauthorizedError` and sends nothing, and a query stays queued. `relayAuthorized` and `relayRefusal` expose the
  decision. A message addressed to the relay itself, and the mailbox add posted to its `/mailboxes` resource, need no
  authorization, so onboarding is unchanged. A runtime without `relay` behaves as before.
- edda12e: More ways a remote party could end an agent's runtime now end only the one message or operation, as a typed refusal.

  - A delegated inception whose delegator's accepted KEL anchors an unknown seal shape, or an event seal with undecodable values, threw from delegation validation and `delegationAncestry`. Anchor searches now read raw seals through the new `readEventSeal` and skip what does not decode, as KERIpy does; `Baser`'s sealing-event lookups use the same reader.
  - A `/tsn/registry` or `/tsn/credential` notice whose `dt` is a valid timestamp that a Dater cannot encode (no fraction, `Z`) threw on its way to dependency escrow. It is now an unverified notice.
  - A TEL event (`vcp`, `iss`, ...) was never SAID-checked: an unverified body reached out-of-order escrow and threw on every escrow pass. `Tevery.processEvent` now rejects a body that does not verify, a non-hex or unsafe `s`, and an `i`/`ri` that is not exactly one qualified prefix, before any escrow.
  - A child nested where a flat message is required (a BUP inside an Unblind query, an event inside a multisig or IPEX exchange) made `envelopeFromFrame` throw a plain `Error`. It now raises `ValidationError`, so the parent is refused.
  - A credential whose schema reference starts with `http://` but does not parse threw `TypeError`, and a credential body that is not JSON threw `SyntaxError` from schema validation. The first names no cached schema; the second fails validation (`invalidSchema`).
  - A KRAM exchange message whose stamp a Dater cannot encode threw while staging its thread opener, and an exchange id that is not one qualified digest made a cache key the pruner could not split. Both are dropped before any write (`timestamp`, new `exchangeId` reason).
  - A query request that can never be addressed rotated in the querier forever; any unverified reply signed by an unknown prefix creates one. A request with a ready signer and no reachable attester is now dropped with a log after `UNADDRESSED_QUERY_PASS_LIMIT` passes. A TCP query location without a valid port, or on a host without a TCP dialer, is unreachable instead of a delivery fault.
  - A delegator or witness that is unreachable or refuses ended the delegating loop and the TEL publication loop. The delegation workflow row is kept for the next tick (and is no longer removed before its publication succeeds), and a TEL publication stays pending for the witnesses that did not take it. New: `deliverWitnessMessage`, `Receiptor.attempt`.

- 5a79358: `retireIdentifier(runtime, pre)` retires a local, non-group identifier from a running agent. It calls `Habery.retireHab`, then releases the held signers of the identifier's current keys, deletes its mailbox poll cursors (`tops.`) and KEL publisher rows (`kpub.`), and prompts the mailbox poller and the KEL publisher, so its poll workers halt on the next tock and leave no signer condition. It returns a `RetiredIdentifier` naming the prefix, the name, the released public keys and the mailbox endpoints whose workers stop. Before any write it refuses what `retireHab` refuses and, in addition, a registry issuer, an identifier with a pending delegated event or pinned as a delegation proxy, the habitat of a live issuance or Unblind, the source of a queued Poster event, the signer of a queued query and the querier's configured signer. `retireIdentifierRefusal(runtime, pre)` returns that reason without throwing, and `Habery.retireRefusal(pre)` does the same for the store-level refusals. Everything reply acceptance and replay protection need stays: the KEL, key state, every accepted reply, transaction-state notices, KRAM rows, exchanges and credentials.

  `replaceGroupMember` now retires the replaced member by default. When the runtime still needs it, the replacement succeeds and the old member is kept; the new `previousMember` field of `ReplacedGroupMember` says `retired` or `kept` with the reason. `keepPrevious: true` keeps it. `Manager.release` returns the public keys whose held signers it dropped. A mailbox poll that ends after its subject was retired no longer writes a cursor back.

  `@keri-ts/wallet`: `identifiers.retire(pre)` retires a single-signature identifier, and `groups.replaceMember` takes `keepPrevious` (its options are now the named `ReplaceMemberOptions`) and returns the old member's outcome.

- d64e69e: `Habery.retireHab(pre)` retires a local, non-group habitat at the store level. It deletes the `habs.` record and the `names.` mapping, removes the prefix from the local prefix set and the habitat cache, and deletes the Keeper's stored key rows through the new `Manager.forget(pre)`: `prms.`, `sits.`, `pubs.` and the `pris.` seeds. It returns a `RetiredHab` naming the prefix, the alias and how many private keys were deleted. The KEL, key state, receipts and every accepted reply stay, so the identifier becomes an ordinary remote one, also after a reopen, and BADA still refuses an older reply replayed later. Retirement refuses group habitats, a local group's recorded or accepted member, and the delegator of a local habitat. It makes no event.

  Retirement deletes the stored keys and the ability to act as a local habitat, not the secret's derivability: a rooted salty habitat's seeds stay derivable from the Keeper's root salt plus its namespace and name. The Keeper's `pres.` rows are kept so that `makeHab` refuses any later inception that derives a retired identifier's first key, in either transferability encoding. A retired name can therefore not be reused with the same salt and namespace. `Hab.make` now leaves no `habs.`, `names.` or Keeper rows behind when local acceptance of its inception fails.

- 00bed9a: Signer availability is now state, read where it is needed, instead of a registry the runtime's loops wrote into. `Manager.hasSigner(pub)` says whether a signer is held or stored without decrypting or signing, and `Hab.canSign()` is a pure lookup over the keys `Hab.sign` would use (a group answers through its local member). Every background loop that signs reads it on its tock and skips a habitat that cannot sign yet through the skip path it already had: the mailbox poller neither polls nor backs off and polls within one tock of `Manager.hold`; a query request goes to the tail; a receipt or reply cue goes to the tail behind the cues that can go now (`Respondant.enqueueCue` returns a `CueOutcome`: `taken`, `unrouted` or `unsignable`); delegation keeps its row; Poster reports the forward as failed and delivers later events; Counselor and the registry-root replicator keep the copy without spending an attempt; the issuance, group IPEX and Unblind owners skip the operation until its signer is held (its Grant deadline still ends it); a registry root copy stays pending. `Habery.unsignable()` lists the accepted local habitats that cannot sign, with the keys they lack (`UnsignableHab`). Opening a store without a signer stays legal. A `SignerNotHeldError` that still escapes a loop is a fault and ends `runAgentRuntime`.

  Breaking: removed `Manager.release`, `Manager.onHold`, `SignerConditions`, the `SignerCondition` type, `AgentRuntime.signerConditions`, the mailbox poller's `signerConditions` option and its `unsignable` `PollOutcome`. Held signers only grow while a store is open; `Habery.retireHab` drops the retired identifier's own through `Manager.forget(pre, current)`, which now returns `ForgottenKeys` (`deleted`, `released`), and `RetiredHab` carries `released`. Hosts that called `release()` after `close()` or after replacing a group member no longer need to. The wallet's `health()` arm is now `{ status: "signer-unavailable"; identifiers: readonly UnsignableHab[] }`, derived from `Habery.unsignable()` on each read, and sits below `mailbox-unreachable` in precedence.

- fa60668: A wallet refilled from a co-member now rebuilds its inventory. `credentials.importStream(bytes, options?)` runs `importCredentialStream` against the wallet's own runtime and returns its `CredentialImportResult`, so an embedder never reaches into `wallet.runtime` to import. `credentials.rebuild()` then writes the inventory rows the imported history proves and returns the inventory: an `admitted.` row for every accepted Grant addressed to a local identifier (individual or group) whose accepted Admit answers it (`Wallet.reconcileAdmissions()`), checked against the history the pair was accepted under, so a credential revoked since is still listed as held; and an `issued.` row for every accepted Grant a local identifier sent of a credential it issued, once the wallet holds that registry's root. Both are explicit calls and idempotent. `Wallet.recordAdmission` is unchanged and still requires current standing; the new `AdmissionEvidence` type names the two checks.

  `RejoinResult`'s `joined` outcome gains `written`: true when the call wrote the group record, false when it found the record already there. A written record means the identifier was already a member and the store had no record of the group, which is the embedder's signal to refill its credentials from a co-member. The wallet library guide gives the refill sequence and what it does and does not prove.

- b23407f: `openWebWallet` takes an optional `salt`, the qb64 of a 128-bit keeper root salt, so a fresh store opened with the same passcode and salt derives the same signator and salty identifiers again. A malformed salt rejects with `ValidationError` before any store opens, and a salt that differs from the root salt the store already holds rejects with the new `KeeperSaltMismatchError` after the wallet closed what it opened. The wallet guide says what the passcode and salt re-derive and what they do not.

  Breaking change: the `HaberyArgs.tier` field is removed. `openHabery` never read it; the Keeper's tier is set through `Manager`.

- 102dfe0: A browser wallet delivers through its agent unless it opts out. **Breaking:** `OpenWebWalletOptions` now requires
  `delivery: WebWalletDelivery`, either a relay `{ aid, oobi }` (the agent the wallet sends, queries, polls and resolves
  OOBIs through, passed to the runtime as `relay`) or `"direct"`, which behaves exactly as the wallet did before. An open
  without it does not compile; a relay with an empty AID or a non-HTTP(S) OOBI rejects with `ValidationError` before any
  store opens. `recoverWebWallet` reopens with the same `delivery`.

  `WebWallet.health()` reports `relay-unresolved` (the relay's OOBI has not resolved) and `relay-unauthorized` (with the
  local identifiers that have not authorized it as their mailbox), after `latched` and before `mailbox-unreachable`.
  `WebWallet.relayStatus()` lists the onboarding steps still missing, in order. Both are read from accepted state by the
  new `relayOnboarding(hby, relay)` in `keri-ts`, which also exports `assertRelay` and the `RelayStep` types.

  `tufa agent --relay` and `tufa mailbox start --relay` turn on relay mode for the host (off by default).

## 2.2.4

### Patch Changes

- 7849724: An idle `runAgentRuntime` costs far less CPU. The postman and query-sender workers spun on a zero-delay timer and now run as fixed-tock doers that look only at their in-memory queues. `protocolPacing.tockMs` now also governs the escrow loop and those workers. The escrow loop, OOBI resolution, authentication, delegation and group counseling scan their store rows on tock 0, after this handle wrote the store (`Dber.writeActivity`, an in-process counter), when they hold work in memory, and every `idleTocks` tocks (`DoerPacing.idleTocks`, default 32) for work that only time releases. Doers wait for the next tock boundary, so loops with one tock wake the host together. A queued message waits at most one tock before delivery starts, and a row written by another process is seen within `idleTocks` tocks.

## 2.2.3

### Patch Changes

- 01e4591: `Habery.joinGroupHab` now replaces a group habitat's recorded local member when the group has accepted key state, the recorded member is in neither its signing nor rotation members, and the new member is in one of them. It refuses otherwise, including while the group has no accepted state. It creates no event, drops the root-copy rows addressed to the old member, and a rejoin keeps the record's `sid` and `watchers`. `replaceGroupMember(runtime, input)` (wallet: `groups.replaceMember`) does the same and ends the live issuance and Unblind operations bound to the old member with a reason.

## 2.2.2

### Patch Changes

- 7ed9235: A receipt for a group this runtime is a member of, or for a controller with no end role to send to, is no longer attempted (and logged as "No end roles for ..." on every event); the responder decides there is nothing to send. `settleProposedRotation` takes a named `ProposedRotation` (route, event, smids, rmids) instead of a whole `GroupEventResult`. The live, ended and settled operation tables of the issuance and Unblind owners are private; read them through `liveOf`, `endedOf` and `settledOf`. `pendingApplies` and the wallet's `credentials.applies` can list answered Applies too (`includeAnswered`; each entry has a `state` and the `answer` that closed it), and `agreeFor` / `credentials.agreeFor` read the Agree that answers an Offer.
- 5480120: Constructing any `AppError`, `ValidationError` or other keri-ts error threw a `TypeError` in a browser bundle. `AppError` (and cesr-ts's `ParserError`) set their name from `new.target.name`, which the npm build rewrites into a call that needs `_dnt.polyfills.js`, and the browser entries never load it, so a routine error stopped the runtime that raised it. Every error class now names itself with a string literal, which also survives a minifier that mangles class names. The browser bundle gate now fails if anything a browser entry reaches contains the `import-meta-ponyfill` call.
- 77382e7: The elected member of a group forwards a completed group event to every other signing member when the Counselor completes it, so a member that never saw the signatures that completed it converges. `Counselor` takes a narrow `GroupForwarding` port (the runtime supplies `groupEventForwarding`, which replays the accepted event through the Poster); each member's outcome is a `GroupDelivery` and a failed member is retried with a doubling delay, never thrown (`forwardOutcomes` reads them). A member that only receives a group rotation (naming the members the group already has) or a reply that the proposer's signatures already complete now takes it on receipt without approving, as it does an interaction or a registry anchor.
- e0157cd: A group sends an Apply, Offer, Agree or Spurn through `proposeGroupNegotiation` (named `GroupNegotiationInput`), the same consent path as `proposeGroupPresentation` and `proposeGroupAdmit`; an exchange that requires anchoring is refused for a group. The wallet's group `credentials.present` now honours `verb` for all five and no longer substitutes a Grant for an Offer. `pendingApplies` lists the accepted, unanswered Applies addressed to a local identifier, and the wallet exposes it as `credentials.applies` beside `credentials.pinSchema`, which keeps schema bytes it was handed. The runtime already creates a group identifier's DH owner when its first message arrives, so no `ipex.dhke(group)` call is needed first; `group-admit.test.ts` no longer makes one. A group Grant that answers an Apply is pinned in `erpy` like any answer; the test covers it.
- fea14f3: A `/multisig` wrapper is checked before it is stored, noticed or listed: one addressed to an identifier the receiver does not hold, or sent by an identifier that is not a signing member of a group the receiver is in, is refused. A member that only receives takes a group interaction (or a registry proposal's anchor) that the proposer's signature already completes on receipt, without approving it; approving remains the way to add a signature. A proposal whose event is already accepted in the local KEL lists as `inapplicable` rather than `unapproved`. A receipt cue for the runtime's own group no longer tries to deliver to a group with no end roles. Rotations and replies still wait for approval; the lead does not yet forward a completed event to members that never saw its signatures.
- 04aa467: A host can supply held signers when it opens a Habery or a web wallet. `HaberyArgs.heldSigners` (type `HeldSigners`, a list of `Signer`s) is applied with `Manager.hold` as `openHabery` builds the Manager, before the Habery is returned, so the first mailbox poll of an identifier whose keys the host keeps (`makeSignedHab`) is signed; every opener built on `openHabery`, including `createHabery`, takes it, and `openWebWallet` forwards its own `heldSigners` option. Before, `openWebWallet` started its runtime before returning the wallet, leaving no moment for a host to hold a signer first. Held signers are still not stored: pass them at every open.
- b82217f: The IPEX disclosure API names the prior exchange by its SAID in `priorSaid` everywhere. `DisclosureBodyOptions` (and `GrantPreparationOptions`) close the option types of `prepareOffer`, `prepareGrantBody`, `prepareGrantFileBody`, `prepareGrant`, `PresentationOptions` and so `proposeGroupPresentation`: the builder's `prior` is no longer an option, so passing it is a type error and untyped input carrying it is refused with a `ValidationError` instead of being ignored (which sent an opening exchange). The `agree`/`spurn` presentation input renames `prior` to `priorSaid`. `storedExchangeWire` is exported from `keri-ts/runtime` as the exact presented bytes of a retained exchange.
- c887111: One Habery can now run both sides of one issuance Grant, as a host with two tenants needs: a member of the issuing group and a member of the receiving group, or an issuer and a holder. The issuance owner keys its live and ended operations by the Grant and the party (`partyKey`, `liveOf`, `endedOf`); `issuanceStatus`, `waitForIssuance` and `abandonIssuance` take an optional `IssuanceParty` (`{ role }`), and a Habery that holds both answers for the issuer and says so in the status `role`. A side of a Grant is finished (`partyComplete`) when its own exchange has retained its root, not when the shared Grant is accepted. An outbox message for a recipient held in the same Habery goes through the reactor in process, and a local group's members that are not held there are still delivered to. The DH and Unblind query receiver hands a query to every local party of the transaction, and a holder in the issuer's Habery finishes against the Grant the issuer already accepted. Unblind has the same one-operation-per-Grant keying and is not yet changed.
- 1cc1160: A non-transferable member of a group can now read its group's mailbox on a keri-ts mailbox host. Its poll carries a cigar (a non-indexed signature) and no source seal, and `authenticatesMailboxQuery` required a transferable requester, so every such poll answered 403 `Query requester is not authorized`. The host now verifies the cigar with the key in it and requires that key to be in the group's current key list: the key is the member's whole identifier, so the signature is the proof of control and the host needs no KEL for the member beyond the group's own. A signature by another key under the member's prefix, a key outside the list and a member whose key has left the list are still refused.
- bee9c32: Two fixes for a custodial host that keeps many identifiers in one Habery.

  A signer the host releases (`Manager.release()`) no longer ends a running runtime. The mailbox poll for an identifier whose key is not held, and any other background loop that needs one, hit `Missing prikey in db for pubkey=...` and the runtime task failed, as did restarting while the signer was released. The error is now a typed `SignerNotHeldError` (same message, with the public key). The mailbox poller ends such a poll as a new `unsignable` outcome and waits; every runtime loop (queries, Poster, cues, escrows, OOBI, authentication, signals, delegation, Counselor, KEL publisher, operation owners) restarts after one. Each waiting loop is listed in `runtime.signerConditions` (`SignerCondition`: loop, missing public key, since) and the wallet's `health()` reports `signer-unavailable` with that list. `Manager.hold()` now notifies `Manager.onHold` listeners, and the runtime uses it to resume the waiting loops at once.

  Several local identifiers may now advertise one ingress URL. A POST to the shared path used to answer 409 `Ambiguous hosted endpoint path` and a custodial host needed the `hostedPrefixes: []` policy to work. The handler now picks among the identifiers sharing the longest matching path by the request's `CESR-DESTINATION` (`resolveHostedEndpointPath` takes it as an optional argument); a request with no destination, or one naming none of them, still answers 409. Per-identifier paths are unchanged.

- 0aeed4e: A rotation's proposed new members can answer the proposal before they are signing members of the group. #996 made the multiplexor drop a wrapper from an identifier that is not a signing member of the receiver's local group; the approvals of a rotation come from the members it adds (for example the edge and service members of an enrollment), so the proposer never received them and the rotation never completed. A `/multisig/rot` wrapper from a non-member is now accepted only when it is named in the wrapper's own members and a stored wrapper for the same rotation from a current signing member or a local identifier names it too, so a sender cannot certify itself. A proposed member's approval that reaches another current member before the proposer's wrapper is dropped there; the completed event still reaches it by the lead's forwarding.
- 4d3ce74: A browser wallet under a strict Content-Security-Policy (`script-src 'self' 'wasm-unsafe-eval'`, no `'unsafe-eval'`) can now pin and validate schemas. Ajv compiled each schema with `new Function`, so `new Schemer` failed with "Invalid JSON Schema document." and Grant and Offer intake with it; the real `EvalError` was swallowed. Schema validation now interprets schemas with `@cfworker/json-schema` in every environment, with no code generation. It keeps what Ajv did here: `format` never rejects, schema documents are checked against their dialect's meta-schema (embedded as data), an invalid `pattern` fails when the schema is prepared, and the per-SAID prepared-validator cache is unchanged. The one new refusal is a schema using `$dynamicRef`, which the engine cannot interpret. "Invalid JSON Schema document." now carries the reason as its `cause`. cesr-ts takes cbor-x from its no-eval build, whose default build probes `new Function` at load, and the browser bundle gate now fails if any bundled code contains `new Function(` or a direct `eval(`.
- 9264cc1: A discloser's Unblind no longer drops a verifier's query as invalid when the issuer's KEL here has not reached the event anchoring a registry update: the query is held in `heldu`, the issuer's KEL is asked for through the ordinary query cue, and the query is answered when the event arrives (at the Grant deadline an unanswered one ends with a reason naming the missing anchor). A discloser whose presentation closed before it was asked ends its Unblind with the new non-failure state `unneeded` (`answerUnblind` returns at once with it). The refusal to Spurn a Grant that answers an Apply or Agree is kept, because KERIpy forbids it in both construction and verification, and now says what to do instead; the wallet library guide is corrected accordingly.

  The wallet's group `credentials.unblind` now reads and waits as the group's actual party (a discloser no longer reads as a requester), and a discloser with nothing begun reads `interrupted` instead of throwing, so its `answerUnblind` starts.

- 3223aed: One Habery can now hold both the discloser and the disclosee of a presentation and run both sides of its Unblind: live and settled operations are keyed by the Grant and the party (`unblindingKey`, `liveOf`, `settledOf`), `unblindingStatus`, `waitForUnblinding` and `abandonUnblinding` take an optional `UnblindingParty`, and a recipient held in the same Habery takes the bytes in process (new optional `reactor` dependency). The DH and Unblind query receiver hands a query between two local parties to both. `requestUnblind` after the verifier has answered the presentation throws the typed `PresentationClosedError` (an Admit or Spurn ends the discloser's authority; request the Unblind first). A refusal for an update that cannot be opened now says why (a random blinder cannot be derived from the registry root). A rotation proposal is taken on receipt only when it also names the group's current rotation members (`rmids`), not only its signing members.

## 2.2.1

### Patch Changes

- df59ad5: Group workflows that send a wrapper to every other signing member no longer fail on the first member that cannot be reached, after the event is already accepted locally. `publishProposal`, `approveGroupProposal`, `publishAcdcV2Registry`, `proposeRegistryEvent`, the legacy registry and credential proposals and the group endpoint role deliver to each member independently and report `members` (`GroupDelivery`: `delivered` with its destinations, or `failed` with the transport's reason) in their result, so the Counselor always starts and a caller can send a failed wrapper again; `Poster.canReach` still refuses an inception up front. The wallet's group event outcomes and `proposeMailbox` carry `members`, and Tufa prints them. Group issuance no longer sends its traffic to a member held in the same Habery.
- 22a06d8: A member that holds only the mailbox-delivered proposal of a fresh group DH issuance can now consent to it from the wallet. `groupIpexProposals` no longer lists a fresh issuance Grant (a Grant whose origin its own group issues, disclosed without registry proof), so `proposals.approve` takes the issuance call instead of the group IPEX one, and the two lists agree. `proposals.approve` returns `{ outcome: "refused", reason }` for an IPEX or issuance proposal the library will not approve yet, instead of throwing. A group member that approved a registry update now records the issued credential: `RegistryCustody.issuedOpening` derives the opening of the update that issued it. A non-elected member whose witness receipt fetch answers with a reply it cannot parse submits at its next attempt instead of after the 60 s grace. "ACDC v2 group graph is false or unresolved" now names each node's verdict and reason, and `authenticateIpexNode` rejections carry a reason.
- 9c8977a: A wait on an issuance, presentation or Unblind (`waitForIssuance`, `waitForPresentation`, `waitForUnblinding`) no longer settles while the live operation still holds a message in its delivery outbox: `IssuanceOperations.owes`, `PresentationOperations.owes` and `UnblindingOperations.owes` report it. A group issuer member's `tufa ipex grant --issue --resume` therefore stays until its DH contribution has been handed to the transport, instead of exiting at the `awaitingAnchor` phase with the contribution still queued (the KERIpy custodian then never reached DH quorum and its operation expired). `tufa multisig join --kind <kind>` approves only a pending proposal of that kind (and refuses a `--said` of another kind), so a join never signs an unrelated pending proposal; without `--kind` it still approves the first pending one.
- 02912da: `tufa ipex` group commands with `--acdc-v2` publish the group proposal before the approval wait, so `--approval-timeout 0` still proposes and the pending result lists the published member wrappers (`messages`); `groupIpexMessages` reads them from a live or ended group IPEX operation. Two stale `tufa` CLI test expectations are updated (`--timeout` on `delegate confirm`; the admit command's refusal of a Grant that intake never accepted).
- efc0015: `tufa multisig rotate` and `tufa multisig join` report the registry root copies an accepted group rotation caused whichever of the command and the runtime's owner loop sent them first: copies the loop sent after the rotation cue prompted the replicator, before the command's own pass, are read from the sent marker and printed as transmitted `root_copy` lines.

## 2.2.0

### Minor Changes

- 2e21439: Add `approveGroupProposal` to `keri-ts/runtime` for key-event (`icp`, `rot`, `ixn`) and endpoint-role reply (`rpy`) group proposals. It acts only on the wrapper SAID it is given and never prompts: it signs this member's contribution, sends it, hands the group event to the Counselor and returns the `GroupEventRef` without waiting for other members. A repeated call after a crash reuses the member's recorded signatures (read from `sigs.`) and its stored wrapper instead of signing or prompting again. `approvePendingMultisigProposal` and `MultisigApprovalCallbacks` are unchanged.
- c550909: Add a polyfill-free `browser` export condition to the browser-safe entrypoints (`cesr-ts`, and `keri-ts`, `keri-ts/runtime`, `keri-ts/db`, `keri-ts/db/indexeddb`) so bundlers no longer pull `node:module`, `node:url` and `node:path` through DNT's polyfill import. `import` and `types` targets are unchanged; the Node-only subpaths get no `browser` condition.
- f83f935: `tufa delegate confirm` waits for the one thing it needs instead of a fixed 15 s window. `waitForPendingDelegation` observes the delegator's own `delegables.` escrow and `waitForDelegationAnchor` observes a group delegator's anchor until it is receipted; both live in `keri-ts/runtime`, take a caller-supplied `timeoutMs` and return a typed `settled` or `timed-out` outcome. The command gains `--timeout <seconds>` (default 30) for both waits, and its timeout errors now say which request or anchor never arrived. A test drives a group delegator's confirm path through these calls with a second member approving the proposal through `approveGroupProposal`.
- 2988f94: Add `listPendingDelegations`, `approveDelegation`, `delegationApprovalStatus`, `settleDelegationApproval`, `waitForDelegationApproval` and `dismissDelegation` to `keri-ts/runtime`. They own a single-signature delegator's approval of a delegate's pending `dip` or `drt`: discovery from the `delegables.` escrow, the anchoring event, witness receipts, the witness-log request for the delegate and the wait for the delegate's event. A repeated approval finds the anchor in the delegator's KEL and never anchors twice. `tufa delegate confirm` now calls them with unchanged behavior for single-signature delegators; the group path is unchanged.
- aaa2ff2: The runtime's operation owners keep an in-memory table of live operations only; their status is derived from the protocol stores. `IssuanceOperationStore`, `PresentationOperationStore`, `UnblindingOperationStore`, their `Memory...` implementations, the `IssuanceRecord`, `PresentationRecord` and `UnblindingRecord` types, the `store` dependency of every owner and the `operationStores.issuance`, `.presentation` and `.unblinding` options are removed with no replacement; backward compatibility with 2.1.0 is not kept. `issuanceStatus`, `presentationStatus` and `unblindingStatus` read the pending Grant and its deadline, the held registry root, the registry head, the accepted exchange, the accepted Admit and the peer's stored answer, so a reopened store reads what it read before, except for what lives only in memory: the transient phases, the `abandoned` and `failed` reasons, consent times and the destinations of a delivery. An issuer that ended between staging and anchoring reads `interrupted`; an explicit recovery action is planned for a later release. `resendPresentation(ops, said)` delivers a signed presentation again after a restart by rebuilding its wire from the stored signatures, without signing. The one remaining embedder port is `operationStores.derived`; it now defaults to `BaserDerivedUpdateStore`, which keeps the blind-derivation coordinates durably in the registry database (`dvus.`, a keri-ts-only sub-database). Wire formats are unchanged.
- b1c58c2: Recover DH issuance after a process restart from stores alone. `Dhke.approve` now lets a new exchange from a registry's issuer overwrite a held root that was never used: the registry has no update accepted or escrowed. The old root is overwritten only when the new exchange retains its own, so an interruption before that leaves the old root; once an update is staged or accepted the refusal is unchanged. `Manager.putRegistryRoot` takes an optional `overwrite` flag for this and `Manager.hasRegistryRoot` reads root presence without decryption. A process now refuses a second live DH operation on the same registry. The runtime issuance owner settles records an earlier process left active on its first `processOnce`: an issuance that had not anchored reads `interrupted` and needs a new Grant, a holder that kept its root waits and completes by itself when the update is accepted (`Dhke.resume`, `Dhke.finish` proves the held root against the update, a wrong root is refused with a reason and the Grant stays unaccepted), and an issuer that anchored but did not finish completes without signing or anchoring again. Nothing is signed after a restart. A Grant past its deadline reads `expired`, with a reason that asks for a new Grant when the update had already arrived. A KERIpy peer keeps the old rule and refuses a second exchange on a registry it holds a root for, so with a KERIpy holder the issuer needs a fresh registry.
- 49f9be9: Add `receiptEvent`, `beginDelegation`, `delegationStatus`, `waitForDelegation` and `completeEvent` to `keri-ts/runtime`. They own the steps after authoring a single-signature event, witness receipting and delegation begin-and-wait, so library hosts such as a browser wallet need not reimplement what `tufa incept`, `rotate`, `interact` and `witness submit` do. The CLI commands now call them with unchanged behavior.
- 1e33f52: Add `Counselor` to `keri-ts/runtime`: group-event completion on KERIpy's `gpse`, `gpwe` and `cgms` rows for the signature and witness stages. It tracks an event across restarts, never signs, removes an escrow row by exact event instead of by prefix, judges witness receipts against the event's own witness set, and lets a non-elected member submit receipts after a configurable grace so an offline elected member cannot stall the group. Also adds `groupWitnesser` (KERIpy `_groupWitnesser`), `waitForGroupEvent`, and a `"group"` workflow change kind. Nothing calls the Counselor yet.
- 62f339e: Add the delegation stage to `Counselor` in `keri-ts/runtime`. A delegated group inception or rotation waits for its delegator: the publishing member (elected, or any member after `fallbackAfterMs`) begins the existing Anchorer and the Counselor records completion; other members query the delegator's witness, pin the anchor seal and finish through witness receipts. Adds `supply`, a `proxy` input, the `proxy` and `delegatorUnknown` block kinds and the optional `GroupDelegation` constructor collaborator. `status` now reads `pending` for a counseled event whose body is not stored yet, `start` no longer retains inputs for a complete or superseded event, and `abandon` publishes one `<pre>:<sn>` change per removed event. The delegator-anchor query with backoff is now a shared function used by both the Anchorer and the Counselor, with unchanged Anchorer behaviour.
- 608f815: Add `runtime.counselor` to `AgentRuntime` and run its loop in `runAgentRuntime`, beside the delegating loop; the runtime pending state gains `groupPending`. The Counselor acts only on events registered with `start` or `supply`, so a runtime with nothing counseled does no extra work beyond three row counts per turn. A delegated group event now proceeds with the local group member hab when no proxy is supplied, as in KERIpy, so the `proxy` block kind is removed; an explicit proxy still wins.
- 7c0a7f2: A group delegator approves a delegated event through the group proposal API. `proposeGroupDelegationApproval` (exported from `keri-ts/runtime`) proposes the group interaction that seals the delegated event, hands it to the Counselor and publishes it to the other members, who approve it with `approveGroupProposal`; it returns null once the group's KEL already holds the anchor. `requestDelegatedEvent` then asks the delegate's witness for the delegated event, and `delegationApprovalStatus` / `listPendingDelegations` already work for a group delegator. `tufa delegate confirm --interact` on a group calls these instead of its own `interactGroupHab` flow and hand-built `/multisig/ixn` message; the printed lines are unchanged, and the second run now waits for the anchor's witness receipts before asking for the delegate's event. The CLI-held group branch is removed rather than wrapped; backward compatibility with 2.1.0 is not a goal for 2.2.0.
- 6705181: Group DH issuance runs in the runtime. A local group issues or receives a v2 DH credential through `runtime.operations.issuance`, the same live table, `issuanceStatus` and `waitForIssuance` as an individual, so a browser wallet with no CLI can act as the custodian or as a non-custodian member. New explicit calls (each may sign, none waits on a remote): `prepareGroupIssuance` (the custodian's first partial Grant and the proposal), `beginGroupIssuance` (an issuer member's Grant contribution and consent to its DH query contribution; the custodian may pass a credential instead of a proposal), `approveGroupIssuanceExchange` (a holder group member's consent) and `followGroupIssuanceProof` (verifies the custodian's final proof without signing). `groupIssuanceProposals(ops, group)` lists the stored Grant proposals a member may consent to and `groupIssuanceProof` exports the custodian's public proof. The owner's `processOnce` now performs the group steps: it sends each member's own proposal, authenticates the Grant, approves DH, sends the custodian's evidence, query and reply traffic, takes wrappers in, finishes the Grant, proposes the registry update through `proposeRegistryEvent` and broadcasts the proof to the other members. Root copies are sent once per member by the runtime's `RootReplicator`. A member that reloads reads `awaitingExchangeConsent` for a pending Grant and consents again with the same call; a custodian that reloaded after retaining its root reads `interrupted`, since the frozen coordinator and custodian are not stored. `IssuanceDeps` gains an optional `group` (the multiplexor and the registry proposal collaborators; the runtime composes it), `IssuanceDelivery.deliver` takes an optional `topic`, and `IssuancePhase` gains `awaitingGrantSignatures`.

  `@keri-ts/tufa`: `tufa ipex --issue` and `tufa ipex setup` for a group are callers of these calls and keep their flags and output. The orchestration in `ipex-group-issuance.ts` is removed with no replacement: `acceptGroupIssuanceProof` and `awaitGroupIssuanceProof` become `acceptGroupDerivedProof`, `prepareGroupDerivedIssuance` no longer takes a wallet, and `--witness-gvrsn` no longer reaches the group path.

- 9bc1f81: Closes the last CLI-only group behaviour and the gaps left by the group issuance work.

  - A group custodian is told from a member that was sent a root copy by what the stores hold: `deriveGroupCustody(deps, hab, grant)` now takes the Grant and returns null when a `/registry/root` copy was sent to the local member for a disclosed registry, so a member holding a copy of a still-pending Grant is never adopted as the custodian.
  - The issuance owner scans for resumable Grants every `ISSUANCE_SWEEP_MS` (5 s) instead of once, so a custodian that reloaded while its registry update awaited the other members resumes when the update is accepted.
  - Delivery goes through one outbox with retry for every owner (`DeliveryOutbox`). Presentation and Unblind deliveries, single and group, keep the signed bytes on a failure and retry them with a doubling delay until the Grant's deadline, like issuance. `PresentOptions`, the `maxAttempts` option of `present`, `PRESENTATION_RETRY_MS` and `PRESENTATION_MAX_ATTEMPTS` are removed; an exchange with no deadline ends `failed` after `PRESENTATION_RETRY_BOUND_MS` (10 minutes) of failures. The wallet's `present` and `requestProof` lose `maxAttempts` too.
  - A group presents with a presentation registry through the library: `proposeGroupPresentation` accepts `presentationRegistry`, proposes the registry update, and the group IPEX owner signs the member's contribution to the Grant once the group has accepted the update (`proposeGroupIpexAfter`, `GroupIpexPrerequisite`, phase `awaitingRegistryUpdate`). The other members approve the update with `approveGroupProposal` and the Grant with `approveGroupIpex`.
  - The exact-file group presentation moves into the runtime: `preparePresentationFile`, `resumePresentationFile` and `deliverPreparedGrant` hold every check of what a file may change, and the elected lead's delivery is a presentation operation with the same retry. `tufa ipex` for these files only reads and writes them; `preparePresentationGrant` and `resumePresentationGrant` are removed with no replacement.

- 812940d: A group holder admits through the library. `runtime.operations.groupIpex` (`GroupIpexOperations`) owns a local group's v2 IPEX messages: `proposeGroupAdmit` (or `proposeGroupIpex` for any group-authored message, with its nested evidence) and `approveGroupIpex` are the explicit member consents; `groupIpexProposals` lists the stored proposals a member may approve; `groupIpexStatus` is a pure read derived from the stores and `waitForGroupIpex` only observes. The owner loop publishes each member's wrapper, retries a member that is briefly offline with a doubling delay (`RetryBackoff`), collects the other members' stored contributions, authorizes graph use and lets the elected lead send the completed message. `approveMultisigIpexLocally` splits a member's local approval from publication and delivery, and `findStoredMultisigIpex` and `groupIpexApproved` read the stored proposal. `tufa ipex admit --acdc-v2`, group `ipex grant` and `tufa ipex join` for ACDC v2 group messages are callers of these calls and keep their flags and output.
- 1f09ff2: Group DH issuance takes plain signatures and derives what it can. The group is derived from the Grant, the proposal or the credential's registry instead of being passed as a selection: `prepareGroupIssuance(ops, draft, coordinator?)`, the new `proposeGroupIssuance(ops, draft, options?)` (prepare, then the custodian's own approval in one consent), `approveGroupIssuance(ops, grant, options?)` (an issuer member's consent, replacing `beginGroupIssuance`), `approveGroupIssuanceExchange(ops, grant, coordinator?)`, `followGroupIssuanceProof(ops, grant, options?)` and `groupIssuanceProof(ops, grant)`. `groupIssuanceElection(ops, group, coordinator?)` is a pure read of the custodian a coordinator elects and whether the local member is it. The coordinator is an optional pin that defaults to the group's latest establishment event, and the custodian is always the election's: `--custodian` on `tufa ipex` is optional and only asserts it, and `--coordinator` is optional. `approveGroupIssuance` also refuses a proposal the elected custodian did not sign, so an election disagreement fails at consent instead of stalling DH. `GroupIssuanceSelection`, `BeginGroupIssuanceInput`, `beginGroupIssuance` and `GroupBegin` are removed with no replacement; `GroupIssuance` is built from a `GroupParty`, and `deriveGroupCustody` returns a `GroupElection`. The wallet's group `issue`, `proposals.approve`, `receive` and `unblind` call the new functions. keri-ts `AGENTS.md` gains the plain-signature and composition rules.
- dd432c5: `tufa multisig join` selects and approves stored proposals through the library: it lists them with `listGroupProposals` (or finds the `--said` one with `findGroupProposal`), asks the user for each unapproved proposal in notice order, approves only one that gets a yes with `approveGroupProposal`, and then waits on the runtime Counselor for receipts and delegation. `--auto` still approves the first pending proposal without asking, as KERIpy's `kli multisig join --auto`, but only inside the `join` command; no other command signs a proposal it was not asked to sign. A declined proposal is asked about once per command. `join --group <alias>` with nothing to join resumes the group's own latest event through the Counselor. The CLI-held `receiptAcceptedEvent`, `completeDelegationIfNeeded`, `waitForGroupAcceptance` and the stored-proposal polling loops are removed; backward compatibility with 2.1.0 is not a goal for 2.2.0.
- 39051ce: Make a group's mailbox work for each of its members. A KEL submission for a local group now also carries the KEL of the local member that signs for it, so a mailbox host can authenticate the member's polls, including after the group or the member rotates. A host accepts a poll for a group from a member only when its signatures meet its own current threshold and one of them verifies against a key that is at that index in the member's current key list and in the group's current key list, so listing a group key in an inception no longer grants access to the group's mailbox. `Poster` wraps a message sent as a group in a forwarding envelope signed by the local member, since one member's signature does not meet a group threshold above one. `createAgentRuntime` accepts `mailboxPolling` to override the poller's request and poll windows.
- 8346b96: Add `proposeGroupMailbox` and `completeGroupMailbox` to `keri-ts/runtime`. A group proposes its mailbox authorization (`/end/role/add`) to the other members, who approve it with `approveGroupProposal`; `completeGroupMailbox` then posts the accepted reply to the mailbox provider and refuses with the same message while the role is not yet accepted. `tufa mailbox add --multisig-mode propose|complete` calls them; its flags, output and errors are unchanged. The CLI-held propose/complete branches are removed rather than kept as wrappers; backward compatibility with 2.1.0 is not a goal for 2.2.0.
- 803425a: Add `listGroupProposals`, `findGroupProposal` and `dismissGroupProposal` to `keri-ts/runtime`. They let a host that has no CLI see the group proposals (`icp`, `rot`, `ixn`, `rpy`, `vcp`, `iss`, `rev`, `rip`, `bup`) other members sent, show what approval will ask for (a group alias for a group not yet joined, a registry name) and dismiss a proposal's local notice. Listing is a pure read of stored exchange messages, the multisig index and the notifier, and pages past the 100-notice window. Dismissal removes notices only, because KERI has no reject message; the proposal can still be found by its SAID afterwards. Existing approval is unchanged.
- cdc9d61: `tufa multisig incept`, `rotate`, `interact` and `rpy` now call the library's proposal API (`proposeGroupInception`, `proposeGroupRotation`, `proposeGroupInteraction`, `proposeGroupEndpointRole`) and wait on the runtime Counselor. A proposer's wait no longer approves other stored proposals for the group: it signs only the event the command was asked to propose, so a pending proposal from another member stays unsigned until `multisig join` approves it. Witness receipts and the delegation request now come from the runtime Counselor, with every member submitting (`fallbackAfterMs: 0`) as before; it receipts over HTTP and falls back to TCP for witnesses without an HTTP URL, so `--endpoint` no longer selects a different receipting path. A delegated group `incept` or `rotate` without `--proxy` now fails before the event is authored. The CLI-held `receipt`/`delegation` waits for these commands are removed rather than kept as wrappers; backward compatibility with 2.1.0 is not a goal for 2.2.0.
- 5608eec: A group presents and proves through the library. `runtime.operations.unblinding` now serves a local group on both sides of an Unblind: `requestUnblind` takes a `proposer` for a group disclosee (the proposer authors the threshold query, the other members contribute to it) and the new `answerUnblind` is a group discloser member's consent to contribute to the one threshold reply. The owner's `processOnce` runs the group steps (taking in the members' wrappers, the contribution, publication to the other members, finish); status and wait are unchanged. `UnblindingDeps` gains an optional `group` (the multiplexor and protocol collaborators; the runtime composes it) and `UnblindingRequest.states` is optional. `proposeGroupPresentation` freezes a group's Grant body from a credential view and proposes it through `runtime.operations.groupIpex`, so the other members approve it with `approveGroupIpex` and the elected lead delivers it; a group presentation registry is still a separate group proposal. `tufa ipex unblind` is one caller for individuals and groups: `runGroupUnblind` and `runIndividualUnblind` are replaced by `runUnblind`, and the CLI-owned member loop is removed with no replacement. `tufa ipex grant` for a group without a presentation registry proposes through the library.
- 457e6af: A DH query that reaches an Issuee before its consent is now persisted (`Baser.heldq`, keyed by exchange id) as well as held in memory, so it survives a restart of the receiving runtime: a wallet reload, or a CLI process such as `tufa ipex poll` that exits before `tufa ipex setup` consents. KRAM records the query as seen when it is first accepted, so a resend of the same bytes is dropped as a replay, and a group issuer cannot re-date its query; the held copy is what consent replays.
- 7e1d964: Add `Manager.hold(signers)` and `Manager.release(pubs?)`. A host can borrow live signers that `sign`, `decrypt` and `open` consult before stored keys, without any Keeper table ever receiving the key or its seed. Held signers are unaffected by AEID changes and do not survive a reopen. The host owns the signers and their zeroing.
- 3cc2c11: An Unblind request a discloser has accepted and owes a reply to is persisted (`Baser.heldu`, keyed by discloser and exchange id), so a reopened runtime answers it with no resend: KRAM records the request as seen and drops an identical resend as a replay, and a group requester cannot re-date its request. The discloser's operation is a cache; `Unblind.awaitingReply` takes up the persisted requests once, and `IpexAuxiliaries.unblindOwners` makes the owner for an identifier that owes one. The row is removed when the operation ends. A drain-only command such as `tufa ipex poll` taking a request is therefore harmless, and no `ipexQueries` runtime option exists.
- e9ca542: `tufa witness start` and `tufa mailbox start` accept `--version 1.0|2.0`, spelled and valued like `tufa incept --version`, for the host AID they create (default 2.0; an existing alias keeps its KEL version). A host created as KERI 1.0 now signs v1 `/loc/scheme` and `/end/role/add` replies, and the witness HTTP `/ksn` reply follows the witness AID's KEL version instead of always answering KERI 2.0, so a KERIpy v1 deployment accepts what the host publishes. `parseKeriVersionOption` is exported from `keri-ts/cli`.
- 05b78eb: Add the `keri-ts/db/indexeddb` entrypoint, exporting `IndexedDbPersistence` and `indexedDbOpener` so browser compositions can persist `WebDBer` stores to IndexedDB. It stays off `keri-ts/db` so Node consumers do not type-check DOM types.
- 9ee25a2: `indexedDbOpener()` is now single-writer by default. Its first store takes a Web Locks lock per store identity before it loads, every store family shares it, and the last close releases it. A second opener or tab gets `StoreLockHeldError`, and an engine without `navigator.locks` gets `StoreLockUnsupportedError`. Pass `unsafeSkipStoreLock: true` to open without the lock, or `locks` to inject a lock manager. `acquireStoreLock`, `storeLockKey` and the lock types are also exported from `keri-ts/db/indexeddb`; `keri-ts/runtime/web` still exports them.
- 6577b0f: Add `IpexAdmitter` and `PreparedAdmit` to `keri-ts/runtime`, holding Admit preparation and the accepted-exchange, origin and graph-acceptance checks it shares with wallet admission. Move `inspectGrantFile` with `GrantFileSelection` and `InspectedGrantFile` into the `IpexDiscloser` core. `Wallet` and `WalletDiscloser` keep their public methods, error messages and behaviour; `recordAdmission` and `heldCredential` stay in the wallet.
- a35f488: Add library poll-and-settle for credential IPEX arrivals to `keri-ts/runtime`: `settleStoredGrants` replays stored grants, `ipexBaseline` and `ipexArrivalStatus` read what arrived from durable state, and `waitForIpexArrival` observes until new state settles or a deadline returns a timed-out `WaitResult`. A wallet whose runtime already polls uses status and wait only; `tufa ipex poll` keeps running its own workers and mailbox poller around the same wait, with unchanged output and errors.
- 6faa91e: Add `sendIpexApply`, `sendIpexOffer`, `sendIpexAgree`, `sendIpexSpurn`, `ipexExchangeStatus` and `waitForIpexExchange` to `keri-ts/runtime`. They own the single-signature legacy IPEX conversation, prior-message validation, signing, local acceptance and delivery, so a library host such as a browser wallet need not reimplement what `tufa ipex apply`, `offer`, `agree` and `spurn` do. The CLI commands now call them with unchanged behavior; group controllers keep the existing CLI path.
- 8eadf09: Add the `IpexDiscloser` core to `keri-ts/runtime` with `anchorIpexExchange`, `exchangeWire` and the `PreparedDisclosure`, `PreparedGrantBody` and `IssuanceGrantOptions` types. It holds the inventory-free half of ACDC v2 Grant preparation: fresh-issuance Grant bodies, public KEL and TEL proof support, exchange wires and source anchoring. `@keri-ts/wallet`'s `WalletDiscloser` now extends it and keeps presentation selection from issued and held views; its constructor, methods and behaviour are unchanged.
- 951ee3a: Move credential selection and the Offer and Grant preparation into the `IpexDiscloser` core exported from `keri-ts/runtime`, behind a new `CredentialViews` port (`issued`, `issuedRegistry`, `held`). `HeldCredential` and `DisclosureSelection` now come from `keri-ts/runtime` and stay exported from `@keri-ts/wallet`. `Wallet` implements `CredentialViews` over its inventory, and `WalletDiscloser` keeps its constructor, methods and behaviour.
- 16b3099: Move the graph authorization, registry proof, unblinding, attribute reduction, presentation proof, Apply and Reply parts of `WalletDiscloser` into the `IpexDiscloser` core exported from `keri-ts/runtime`. `WalletDiscloser` keeps every public method and its behaviour; selection from issued and held credentials stays in the wallet for now.
- bf18451: Add `sendIpexGrant`, `sendIpexAdmit`, `settleGrantCredential` and `requireAdmittableGrant` to `keri-ts/runtime`. They own the single-signature legacy IPEX credential grant, the holder's admit (the consent call for a stored grant) and saving the granted credential, so a library host such as a browser wallet need not reimplement what `tufa ipex grant` and `admit` do. Pair them with `ipexExchangeStatus` and `waitForIpexExchange(..., { until: "credential-saved" })`. The CLI commands now call them with unchanged behavior; group controllers keep the existing CLI path.
- fb0b6cd: A delivery failure no longer ends a DH issuance, single-signature or group, at the first error. The issuance owner queues the signed bytes its steps decide to send and delivers them in order; a failure keeps the message and retries it with a doubling delay (`RetryBackoff`, 1 s up to 30 s). The Grant deadline still ends an issuance that has one (it then reads `expired`), and delivery failures lasting `ISSUANCE_RETRY_BOUND_MS` (10 minutes) end a group issuer's operation that has no deadline yet as `failed`. A group custodian that reloads after retaining its root now resumes: `deriveGroupCustody` finds the frozen coordinator and custodian from the stores (the local member that holds the root, and the latest accepted group event whose threshold evidence elects it), and the owner adopts the exchange when the issuer's update is already accepted, or, for a holder group, at once. It signs only the public proof wrapper the original consent covers. A group custodian that reloads while its registry update is still awaiting the other members' approval still reads `interrupted`; the owner scans for resumable Grants once, at its first pass.
- 6696de3: Add the holder side of runtime-owned issuance to `keri-ts/runtime`: `approveIssuanceExchange` is the holder's consent to the DH exchange, after which `IssuanceOperations.processOnce` answers the issuer's query, waits for its registry update and finishes the Grant, leaving the status at `awaitingAdmitConsent`. `admitIssuance` is the separate Admit consent: it signs and accepts the Admit locally and returns before delivery, so an embedder can record its own inventory first, and `deliverIssuanceAdmit` delivers it. `IssuanceDelivery.deliver` now returns the destinations reached. `waitForIssuance` accepts an `until` predicate. `tufa ipex --issue` for a recipient and `tufa ipex admit --acdc-v2` call the library with unchanged flags, output and wire behaviour.
- 1c68623: Add runtime-owned single-signature DH issuance to `keri-ts/runtime`: `IssuanceOperations` (an operations table driven by `processOnce`), `beginIssuance`, `prepareIssuanceGrant`, `issuanceStatus`, `waitForIssuance`, `abandonIssuance`, the `IssuanceOperationStore` port with `MemoryIssuanceOperationStore`, `posterDelivery`, `MemoryDerivedUpdateStore`, and an `"issuance"` workflow change kind. The user's one `beginIssuance` call authorises the whole issuer workflow, including the later KEL signature that anchors the registry update, only while it lives in memory; after a restart the operation reads `interrupted` and nothing is signed. The Grant's exchange deadline bounds everything and reads `expired`. `tufa ipex --issue` now calls the library and keeps its flags, output, errors and wire behaviour; it records wallet inventory itself after completion.
- 039d9c1: Create IPEX DH and Unblind owners lazily, from the stored Grant the message addresses. `IpexAuxiliaries` no longer polls existing owners or sweeps every local identifier: for an incoming DH or Unblind query or reply it resolves the one local identifier party to the transaction (an approved operation, the recipient of a stored Grant, the sender of a stored Grant addressed to the message sender, or a local group sending its own contribution) and creates that identifier's owner then. A message with no matching Grant, or with two local parties, stays unowned and drops before KRAM. An identifier made, joined or reloaded after the runtime needs no hook, and an owner whose identifier object is no longer the Habery's is replaced. Removed with no wrappers (not kept for 2.1.0 callers): `IpexAuxiliaries.ensureDhkes` and the `habs` constructor argument, and the owner sweep on the runtime loop. `Dhke.recipients` and `Unblind.recipients` are the store resolvers `inTransaction` now shares. Runtimes with `ipexAuxiliary` selected also serve other local identifiers' stored Grants lazily. Wire formats are unchanged.
- 622c6a1: Add `proposeCredentialRegistry`, `proposeCredentialIssue` and `proposeCredentialRevocation` to the library (`app/multisig/proposing.ts`). Each proposes a legacy group registry inception, issuance or revocation (`vcp`, `iss`, `rev`) through the existing credential workflows, hands the group anchor to the Counselor and returns without waiting; the group result now carries that anchor as `group.event`. `tufa vc registry incept`, `vc create` and `vc revoke` call them for a group issuer instead of the single-signature-or-group dispatch, with the same printed output and `fallbackAfterMs: 0` so every member still submits receipts. Backward compatibility with 2.1.0 is not a goal for 2.2.0.
- f8fb25a: Add library OOBI resolution and query workflows to `keri-ts/runtime`: `resolveOobi`, `beginOobi` and `oobiStatus` report a resolution as resolved, failed (with the Oobiery's recorded reason) or timed out, and `queryKeyState`, `queryAnchor`, `beginKeyStateQuery`, `beginAnchorQuery` and `anchorQueryStatus` run the key-state and anchor queries. `tufa oobi resolve` and `tufa query` now call these functions with unchanged flags, output and errors.
- f84703c: Add `addMailbox`, `removeMailbox`, `mailboxStatus`, `waitForMailboxState`, `completeMailboxAdmin`, `requireMailboxEndpointUrl` and `mailboxAdminUrl` to `keri-ts/runtime`. They own single-signature mailbox administration, signing the end-role reply, posting it to the provider as `application/cesr` (falling back to the legacy multipart form on 406 or 415) and confirming local acceptance, over a fetch-only `HttpClient`. `waitForMailboxState` only observes and returns a timed-out value. `tufa mailbox add` and `remove` now call them with unchanged behavior.
- b544564: `tufa oobi resolve`, `tufa dkr resolve` and the hosted DID resolver wait on the OOBI they were asked for (`waitForOobi` / `oobiStatus`) instead of on every pending runtime job. Unrelated pending group proposals, delegation escrows or queries no longer make an OOBI resolution time out. A timeout now reads `OOBI <url> did not resolve within <ms>ms.`
- 41169ae: The runtime's operation owners now run on one fiber with an adaptive cadence instead of four fibers polling every 50 ms. An owner passes only while it has live work (or an Unblind reply is owed, or the replicator has copies owed), every 50 ms (`OWNER_BUSY_MS`); otherwise the loop sleeps 1 s (`OWNER_IDLE_MS`), and beginning an operation wakes it at once through `runtime.operations.wake`. An idle pass reads no protocol store. `OWNER_LOOP_MS` is removed. The issuance and Unblind owners now call `requery`: the signed query is resent unchanged until it is older than the sender's single-key KRAM window, then re-dated (new date, SAID and signatures, same keys and scope) inside the live consent, because KRAM drops an identical resend of an aged query as a replay. Group queries cannot be re-dated by one member. Wire formats are unchanged.

  `posterDelivery` now hands the Poster the whole wire as a stream (`Poster.sendStream`), so the issuer's proof support plus Grant, and every other multi-frame wire the owners deliver (presentations and Unblind messages share this one delivery), reaches a mailbox relay instead of being refused with "Forwarding requires one complete CESR message"; it takes `Pick<Poster, "sendStream" | "wait">`. A failure that escapes an owner pass no longer ends the owner loop: it is recorded in the new `runtime.operations.health` (`faults`, `last`) and the other owners keep running, while a failure of one operation, including an unreadable stored Grant while adopting an Unblind reply or a resumable exchange, ends only that operation as `failed`.

- 0c2a83e: Add `createAgentRuntime` option `ipexOwners: "per-identifier"` and `runtime.ipex`, a runtime-owned registry of IPEX auxiliary owners keyed by local identifier. `runtime.ipex.dhke(hab)` and `runtime.ipex.unblind(hab, states)` create and register an owner on first use, even after the runtime loop is running, and `release(pre)` removes both. DH and Unblind query and reply routes dispatch to the owner of the addressed transaction; a message for an identifier without an owner is handled as before. The mode requires a v2 registry and explicitly enabled KRAM. `ipexAuxiliary` is unchanged and now runs on the same registry. `Dhke` and `Unblind` gain `inTransaction(sender, xid)`, and `AuxiliaryQueryProcessor` gains an optional `claims(serder)`.
- 1fc0dcf: The remaining owner functions take plain signatures and derive the identifier from the Grant. Single-signature issuance: `prepareIssuanceGrant(ops, draft)` (the issuer is the credential registry's identifier), `beginIssuance(ops, grant, auths?)`, the new `proposeIssuance(ops, draft, auths?)` (prepare, then begin) and `approveIssuanceExchange(ops, grant)`; `BeginIssuanceInput` is removed, and `GrantDraft` and `PreparedGrant` name the draft and the prepared Grant. `admitIssuance(deps, grant, options?)` derives the holder from the Grant (`AdmitOptions`), `IssuanceAdmit` carries the sending holder, and `deliverIssuanceAdmit(delivery, admitted)` no longer takes a habitat. `receiveIssuance` and `admitAndDeliver` lose their `hab` input. Unblind: `requestUnblind(ops, grant, options?)` and `answerUnblind(ops, grant, options)` derive the party (the Grant's recipient, or its sender for an answer) and take `UnblindingOptions` (`states`, `proposer`); `UnblindingRequest` is removed. Group IPEX: `approveGroupIpex(ops, said, options?)`, and `GroupIpexProposalInput`, `GroupAdmitInput`, `GroupAdmitBegun` and `GroupIpexApproveOptions` name what the functions take. The status and wait functions of the issuance, group IPEX, presentation and Unblind owners take the owner itself instead of a `Pick` of it, `PresentationOptions` is an interface, and the multisig builders and the Multiplexor take named option types. `grantTransactionId` is the one definition of a Grant's DH transaction id.
- adeb33f: Add runtime-owned single-signature IPEX presentation to `keri-ts/runtime`. `present` is the user's one consent: it signs an Offer, Grant, Apply, Agree or Spurn (a Grant may anchor its presentation proof under the same consent), takes it into local intake and returns after local commit. `PresentationOperations.processOnce` delivers the signed bytes, retries a failed delivery and ends the operation at the Grant's original deadline; it never signs, and a restarted process reads `interrupted`. `presentationStatus` is a pure read that includes the peer's stored answer, `waitForPresentation` only observes, and `preparePresentation` returns the signed bytes for a host that files them. `tufa ipex offer|grant|apply|agree|spurn --acdc-v2` call the library with unchanged flags, output, wire order and error text; group identifiers keep their existing CLI branches.
- bfafab8: Add `proposeGroupInception`, `proposeGroupRotation`, `proposeGroupInteraction` and `settleProposedRotation` to `keri-ts/runtime`. Each propose call creates this member's group event, hands it to the Counselor, publishes the proposal to the other members and returns the `GroupEventRef` without waiting; member add or remove is a rotation with new `smids` / `rmids`. `settleProposedRotation` commits a proposed rotation's members only once it is accepted, as KERIpy's `commitAcceptedMembers` does for the proposer. `GroupProposal.local` gains `inapplicable` for an already accepted event that names no local signing member, which is no longer reported as `unapproved`.
- 2406e6a: keri-ts adds the holder's receive workflows to `keri-ts/runtime`. `admitAndDeliver(deps, input)` signs and accepts the Admit, runs the host's `onAdmitted` step once before delivery (a wallet records its consent in its inventory there), and delivers within a budget; a failed or expired delivery is a value (`delivery: { state: "undelivered", reason }`), and `deliver: false` leaves the bytes to the caller. `receiveIssuance(ops, input)` is the whole individual path for a pending Grant: approve the DH exchange, wait for the issuer, then `admitAndDeliver`, with the typed outcome `admitted | ended | timed-out`; calling it again after `timed-out` resumes. `@keri-ts/wallet`'s `credentials.receive` and `tufa ipex admit --acdc-v2` are thin callers of them with unchanged behavior, flags and output. `RegistryRoot` takes an optional `ChangeSink` and publishes `{ kind: "root", id: registry }` when it retains a root copy (new workflow kind `"root"`), so a host that waited for the root can act; the wallet's sink retries its tracked group-issuance recorders on it, so a member's inventory records a group issuance once the copy arrives.
- c0bdc79: `approveAcdcV2Registry` takes a `resume` option that reuses this member's recorded signatures for the group anchor instead of signing it again after a crash between signing and acceptance. `approveGroupProposal` and `proposeRegistryEvent` set it for `rip` and `bup`; `approvePendingMultisigProposal` is unchanged. The `keri-ts` `check` task now also type-checks the unit test tree.
- a6dd690: Add the `RegistryAuthor` core and `AcdcV2UpdateOptions` to `keri-ts/runtime`. It stages, anchors and advances ACDC v2 registry state over a `Regery`, `Receiptor` and optional `RegistryCustody`, and reads no credential inventory. `@keri-ts/wallet`'s `WalletAuthor` now extends it and keeps only `issue`, `stageRevocation` and `revoke`; its constructor, methods and behaviour are unchanged.
- 5c579de: Add the `RegistryCustody` core to `keri-ts/runtime` with the `DerivedUpdateStore` and `DerivedUpdate` types. It derives registry blinds from the Keeper root and keeps only non-secret derived-update coordinates in a store the embedder supplies. `@keri-ts/wallet`'s `RegistryCustody` now extends it and supplies the `derived-updates.` table as that store; its constructor, methods and behaviour are unchanged.
- eeb5f67: `approveGroupProposal` now approves every group proposal kind: legacy registry and credential events (`vcp`, `iss`, `rev`) and ACDC v2 registry events (`rip`, `bup`), alongside key events and replies. `GroupApprovalDeps` gains `vdr`. Add `proposeRegistryEvent`, which authors the group anchor for an ACDC v2 registry event, hands it to the Counselor and publishes the proposal. `approvePendingMultisigProposal` behaves as before.
- faa4ec5: Add `registryEventRef`, `registryEventStatus`, `settleRegistryEvent` and `waitForRegistryEvent` to `keri-ts/runtime`: one home for settling an ACDC v2 registry (`rip` or `bup`) event sealed by a group anchor. Status reads whether the anchor is accepted, receipted and the TEL event accepted; settle reprocesses the escrows without signing; the wait only observes and returns a `WaitResult`. `tufa multisig join` and `tufa acdc` registry approval call them with unchanged output, group TEL waits use the library `waitForTelEvent` and `waitForIssuedCredential`, and the CLI-only boolean TEL wait adapters are removed.
- e603b9b: Remove the callback approval API from the library. `approvePendingMultisigProposal`, `MultisigApprovalCallbacks`, `ApprovalPromptContext` and the notice-polling selection behind them are deleted; `MultisigApprovalOptions` now carries only `resume`, `groupAlias` and `registryName`. Use `listGroupProposals` or `findGroupProposal` to choose a proposal and `approveGroupProposal(deps, said, { groupAlias, registryName })` to approve it: calling it is the consent, so nothing prompts and nothing is selected for you. The callback shape is removed rather than wrapped or deprecated; backward compatibility with the published 2.1.0 API is not a goal for 2.2.0. `tufa multisig join` already uses the new API.
- f8e8a20: Report registry root copies as typed results instead of CLI output lines. `RootCopyResult` (kin `sent`, `deferred`, `refused` or `failed`, with the group, registry, sender, recipient, exchange SAID and the error object itself) is produced by `RootReplicator.processOnce`, `replicateRootCopy`, and the new `replicateRootCopies` and `resealRootCopies`; `RootExamination` reports a rotation whose recipients could not be selected. `RootCopyReport`, `RootResealFailure` and `RootCopyRecovery` are deprecated, with identical shape and values: they are the CLI's `root_copy` JSON line (a `phase` discriminator, a hard-coded `tufa` command, the error flattened to text), which an embedded wallet should not receive from a library. `replicateRegistryRoots` and `resealRegistryRoots` are deprecated and still return them, now as a thin mapping over the typed path. The `tufa` commands that send and re-seal roots now run through `RootReplicator` with a `MemoryRootLedger` and map results to the same lines in `keri-ts/cli` (`rootCopyLine`, `rootResealLine`), so their output is unchanged.
- 4f22cc5: Root replication no longer uses a process-local ledger. `RootReplicator` derives the owed `/registry/root` copies from state (held roots, current signing members) and records each copy the Poster reports sent in a new Baser sub-database, `rrsn.`, keyed (group, registry, recipient) and holding the public key the recipient contributed to the group when the copy was sealed to it and the send time (never a root). A new or rekeyed member is therefore re-sealed once after an accepted rotation, and a restart or second process neither loses nor repeats a copy. The first pass on a store from before `rrsn.` sends one copy per other member per held registry once. `RootLedger`, `MemoryRootLedger`, `OperationStores.rootLedger` and `OperationStores.rootReplication` are removed; `RootReplicator` gains `prompt` and `send`, and `scan`, `examine` and `owe` are gone. KERIpy ignores `rrsn.`.
- 7fd6cc0: Add `RootReplicator` to `keri-ts/runtime`: registry root replication as a runtime reaction instead of a CLI step. A Dhke completion cue (`DhkeReplicate`, queued on the new `Dhke.replicated` deck, mirroring KERIpy's `replicate` cue) and a scan of each local group's latest accepted rotation owe sealed copies to the other current signing members, or to new and rekeyed members after a rotation, in a `RootLedger` the embedder provides (`MemoryRootLedger` is the in-memory one). `processOnce` sends what is owed, keeps a copy whose evidence or delivery is missing for the next pass, and drops one that can never be authorized. `replicateRootCopy` is the single-copy send shared with `replicateRegistryRoots`. Nothing calls the replicator yet.
- 7a3b14e: With `ipexOwners: "per-identifier"`, `createAgentRuntime` now composes the operations owners and `runAgentRuntime` drives them. `runtime.operations` exposes `IssuanceOperations`, `PresentationOperations` and `UnblindingOperations` over in-memory stores, or the stores passed in the additive `operationStores` option, and `runtime.rootReplicator` replicates registry root copies owed by Dhke completions and accepted group rotations. Each owner's `processOnce` runs in its own fiber, so one stuck delivery does not stall the others. A DH owner now exists for every local identifier before traffic, including identifiers created or joined later, so a first DH query is no longer dropped as unowned. `operationStores.rootReplication: "off"` leaves root copies to the commands that send them.
- 994f7e9: Add the browser-safe `keri-ts/runtime/web` entrypoint: `barrierHttpClient` holds every HTTP request until the persistence queue has flushed (ADR-0015 rule 6), `acquireStoreLock` takes a Web Locks single-writer lock per store identity and fails closed without `navigator.locks`, and `requestPersistentStorage` reports whether the browser granted persistent storage.
- 3af0a50: Add `Habery.makeSignedHab(name, ns, { serder, sigers, hidden? })`, which adopts an inception the caller built and signed, with no Keeper key state for it (KERIpy `makeSignifyHab`). The inception and its signatures are verified before anything is persisted. Pair it with `Manager.hold` to sign with the host's key. `Hab.make` now shares its acceptance tail with the new path, with no change for `makeHab`.
- d5ce25b: Add `telEventStatus`, `issuedCredentialStatus`, `waitForTelEvent` and `waitForIssuedCredential` for v1 TEL publication, and `respondToChallenge`, `challengeStatus` and `waitForChallengeResponse` for challenge responses, to `keri-ts/runtime`. The waits only observe and return a timed-out value instead of throwing; the status reads derive from durable TEL publication tables and stored exchange messages. `tufa vc registry incept`, `vc create`, `vc revoke` and `tufa challenge respond` and `verify` now call them with unchanged behavior. `observeUntil` gains an optional `pollMs`.
- d1ec821: The fixed retry and backoff waits of the library are injectable through the runtime options, with the production values as documented defaults: `RetryPolicy` (`baseMs`, `maxMs`, `boundMs`; `DEFAULT_RETRY_POLICY`) for `operationRetry` (delivery retries of issuance, presentation and Unblind), `counselorReceiptRetry` (`DEFAULT_RECEIPT_RETRY`) and `kelPublishRetry` (`DEFAULT_KEL_PUBLISH_RETRY`); `issuanceQueryResendMs` for the individual issuer's query resend; and `mailboxPolling` gains `readIdleTimeoutMs`, `refusalInitialMs` and `refusalMaxMs`. `RetryBackoff` and `DeliveryOutbox` take a policy. Group issuance keeps the production delays.
- dd57bf6: Remove the Unblind discloser's separate approval. The discloser consented by signing the presentation Grant, so an authenticated Unblind query for a live Grant that identifier sent is now answered automatically, bounded by that Grant's registry scope and original deadline. The decision comes from stored Grants, so a restarted process answers a repeated query with no approve call. Removed without wrappers (2.1.0 compatibility is not kept): `approveUnblind` from `keri-ts/runtime`, the owner's held-query cache, the `Unblind` constructor `now` option, and the `awaitingQuery` phase. `requestUnblind` stays the disclosee's explicit step. `UnblindingOperations.processOnce` adopts the replies owners owe (`Unblind.awaitingReply`, `IpexAuxiliaries.unblindOwners`) and delivers them; `tufa ipex unblind --grant` run as the discloser now only listens and delivers the reply, and group Unblind still goes through `Unblind.approve` for its member contributions. KERIpy keeps its own local approve gate; that is local policy and the wire is unchanged.
- 900678a: Move the Unblind state vocabulary from the owner to the approved operation, and give an enabled KRAM policy built-in windows. `Unblind.approve(grant, { states })` and `Unblind.start(grant, { states })` take the ordinary-state labels (default `["issued", "revoked", ""]`) and freeze them on that operation; one owner can now serve operations with different vocabularies. The `Unblind` constructor no longer accepts `states` and has no `states` property, `IpexAuxiliaries.unblind(hab)` no longer takes a vocabulary (so its "different states" error is gone), and the `ipexAuxiliary: { kind: "unblind" }` selection no longer carries `states`. These are breaking changes against 2.1.0 and are removed without wrappers; callers pass `states` to `approve`. `UnblindingRequest.states` is unchanged and is passed to `approve` by `requestUnblind` and `approveUnblind`. `kram: { enabled: true }` without `caches` previously failed with "No KRAM cache type for message" on the first non-exempt v2 message; it now installs `DEFAULT_KRAM_CACHES` (`~: [1000, 5000, 60000, 300000, 5000, 60000, 300000]` ms, the values KERIpy's tests and the keri-ts interop suites use; KERIpy itself defines no built-in windows). Explicit `caches` and previously stored windows are unchanged. Wire formats are unchanged.
- 18692b5: Add runtime-owned single-signature IPEX Unblind to `keri-ts/runtime`. `requestUnblind` (the disclosee's consent) and `approveUnblind` (the discloser's consent to release proofs) are the only steps that sign. `UnblindingOperations.processOnce` then resends the unchanged query each second, delivers the reply, finishes the pending or live Grant and ends the operation at the Grant's original deadline; a restarted process reads `interrupted` and sends nothing. `unblindingStatus` is a pure read, `waitForUnblinding` only observes, and completion creates no Admit. `tufa ipex unblind --grant` for an individual identifier calls the library with unchanged flags, output and error text; group identifiers keep the existing CLI loop.
- 403dc98: Every runtime of a writable Habery now composes the per-identifier DH and Unblind owners (`runtime.ipex`), the operation owners (`runtime.operations`) and, unless `registryRoots: "refuse"`, the root replicator, with no option; a read-only Habery has `ipex === null`. `ipexOwners`, `ipexAuxiliary`, `AgentRuntime.ipexAuxiliary`, `IpexAuxiliarySelection`, `IpexAuxiliary` and the "actual local habitat" check are deleted outright, with no deprecated alias; backward compatibility with 2.1.0 is not kept. Obtain an owner with `runtime.ipex.dhke(hab)` or `runtime.ipex.unblind(hab)`. KRAM is still off when `kram` is omitted, as in KERIpy: the owners still compose, and `approve` of a DH or Unblind owner throws a "requires KRAM" error. `Dhke` and `Unblind` take an optional `kram` flag for this. The deprecated root-copy exports `RootCopyReport`, `RootResealFailure`, `RootCopyRecovery`, `replicateRegistryRoots` and `resealRegistryRoots` are removed; use `replicateRootCopies` and `resealRootCopies`, whose typed results the CLI maps to its unchanged `root_copy` lines. `openWebWallet` drops the `ipexOwners` and `ipexAuxiliary` entries of its `runtime` option, which narrows to `kram` and `operationStores`. Tufa's DH and Unblind commands take the identifier and use the runtime's owners; the individual Unblind command and the group issuance command no longer build a second replicator or operations table, so a group issuance sends exactly one root copy per member. `runPresentationUnblind` is replaced by `runIndividualUnblind` and `runGroupUnblind`. Wire formats are unchanged.
- 4a1f878: `openWebWallet` returns a wallet-level API so an app never builds workflow dependencies or calls `run(...)`. `wallet.identifiers.incept`, `rotate` and `complete` author an event and complete it (witness receipts, and the delegator's approval for a delegated event); `wallet.oobis.resolve` queues an OOBI and waits; `wallet.mailboxes.add` authorizes a mailbox; `wallet.credentials.pending` lists the Grants awaiting consent, `receive` consents, waits, admits, records the admission and delivers the Admit in one call, and `issue` incepts the registry if needed, creates the credential, gives the issuing consent, waits and records the issuance. Every call that waits has a `timeoutMs` default and returns a typed `outcome` (for example `complete` | `incomplete` | `timed-out`) with the status read at return; only caller-contract and infrastructure failures reject. An issuance that finishes after its `issue` call timed out is recorded in the inventory by the wallet.

  `WebWallet.health()` now also reports `faulted` (the operations owners recorded a fault outside any single operation), `stopped` (the runtime ended without `close()`, with its cause) and `closed`; a call on a stopped or closed wallet rejects with `WalletStoppedError`. Presentation is not part of this API yet. The 2.1.0 `WebWalletHealth` has two more arms, so an exhaustive `switch` needs them.

  keri-ts adds `pendingIssuanceGrants(ops, { hab? })` and `PendingGrant`, a pure read of the Grants a holder may consent to; `issuanceStatus` throws for a Grant until it is stored. The error for a DH issuance on a registry that holds a custody root now says a DH-issued registry must not have a custody root.

- cbe44b4: The web wallet covers groups. `wallet.groups` proposes and observes group events (`incept`, `rotate`, `interact`, `join`, `status`, `wait`), proposes a group registry (`inceptRegistry`) and adds the group's mailbox (`proposeMailbox` then `completeMailbox`). `wallet.proposals` is the one consent surface: `list` returns one typed list of key and reply events, registry events, group IPEX messages and group issuance Grants; `approve(id)` picks the library call from the proposal's kind and waits on the Counselor or the owner; `dismiss(id)` removes an event proposal's local notices. `credentials.issue`, `receive`, `present`, `unblind` and `pending` take a group identifier and use the group paths (the elected custodian begins an issuance; a holder group member approves the exchange and proposes or approves the Admit; a group presents a Grant; either group party can Unblind). Each waiting call returns a typed `outcome` and never throws for a normal wait. `AdmitDelivery` gains `by-lead` for a group Admit, which its elected lead delivers. The wallet's shared pieces moved to `src/web/surface.ts`; the public exports are unchanged.

  keri-ts adds `pendingGroupGrants(ops, { group? })`, a pure read of the pending Grants addressed to a local group that its members have not consented to, and `GroupIpexProposal.prior`, the exchange an Admit answers.

- 396b999: The web wallet presents and verifies credentials. `wallet.credentials.present` signs an `offer`, `grant`, `apply` or `agree`/`spurn`, queues it and waits for delivery; `requestProof` is the verifier's `apply`; `presentations` lists the pending Grants addressed to the wallet other than issuance Grants awaiting consent; `unblind` consents to fetch the missing registry proofs and waits; `resendAdmit` delivers the stored Admit of an admitted Grant again; `mailboxes.remove` revokes a mailbox. Each waiting call returns a typed `outcome` (`delivered | ended | timed-out`, `unblinded | ended | timed-out`, `revoked | rejected | timed-out`).

  keri-ts adds `OperationStores.views`, the embedder's credential inventory, so `runtime.operations.presentation` can present an issued or held credential (without it only replies and `apply` can be presented); `pendingPresentations(ops, { hab? })`, a pure read of the pending v2 Grants addressed to a local identifier; and `rebuildIssuanceAdmit(deps, admit)`, which rebuilds the wire of an Admit this process signed so it can be delivered again.

- 24339db: Align the library OOBI, query and event-completion workflows to one contract. Functions take small declared collaborator interfaces instead of an `AgentRuntime`. Waits (`waitForOobi`, `resolveOobi`, `queryKeyState`, `queryAnchor`, `waitForDelegation`) only observe and never start runtime workers; an expired wait is returned as `{ status: "timed-out", timeoutMs }` rather than thrown. Adds `eventStatus`, `waitForOobi`, `observeUntil`, and the `ChangeSink` interface with `MemoryChangeSink` and `signalerChangeSink`. Query status now says whether it is process-local or durable. The CLI commands keep their output and errors.

### Patch Changes

- 22c03d4: `answerUnblind` without a `proposer` tells a group member to name a current signing member as proposer; the "an individual discloser answers without consent" wording is for an individual identifier only.
- 2ae2b6d: A delivery an operation is retrying now reports why it failed. Active issuance, presentation and Unblind statuses carry `failure` (`attempts`, `reason` with the error's `cause` chain flattened, and `retryAt`), and `DeliveryOutbox` exposes it. Presentation status drops its `attempts` and `blocked` fields in favour of `failure`.
- b7e436e: The issuance owner now resends its DH query freshly signed each second instead of repeating the same bytes until the sender's own KRAM window had passed. A peer's KRAM caches every query it accepts and drops an identical resend as a replay, and the DH owner holds a query that arrives before the recipient consents in memory only; so a recipient that took the first query and lost it (a `tufa ipex poll` process that exited, or a retained query older than its window) never saw another one, and the issuer waited until its timeout. This stranded a browser-issued DH credential in some runs of the browser wallet lane against a Tufa counterparty. The sender's window was no guide: a wallet's lag windows are 24 hours, a Tufa peer's 60 seconds. Each resend keeps the Grant, the transaction and the ephemeral keys, and changes only the query's date, SAID and signatures; with the Keeper locked the last query is sent again unchanged.
- 8f67ba7: `ProtocolProcessor.escrowDo` now waits a fixed `ESCROW_TOCK_MS` (31.25 ms, KERIpy's Doist cycle) on the runtime clock after every pass and never skips or shortens a pass; `escrowDo` takes the runtime clock. `Exchanger.processEscrows` yields to the scheduler after each escrowed message, a retry that learns nothing no longer rewrites the exchange metadata, and an admission that wrote nothing does not wait for a flush.
- afc5fee: The operation owners loop and the KEL publisher loop are fixed-tock doers (`doEvery`, `DoerPacing`): a pass, then a wait of one tock on the runtime clock, as a HIO `Doer` re-runs every `tock`. The owners run every `OWNER_TOCK_MS` (50 ms) and the publisher every `KEL_PUBLISHER_TOCK_MS` (250 ms); the root replicator's rotation check and the publisher's walk of every identifier are sweeps on tock 0 and every `sweepTocks` (a minute), and only prompted identifiers are re-derived on the tocks between. `OwnerWake`, `operations.wake`, the `wake` deps, `KelPublisher.wake`, `KelPublisher.pending` and the busy and idle cadences are deleted (none shipped in a release). `ownerPacing` and `publisherPacing` runtime options let a host slow the tocks. The library's `addMailbox` and `completeGroupMailbox` prompt the publisher (`MailboxAdminDeps.publisher`), `KelPublisher.statusOf(pre)` reads one identifier, and `RootReplicator` gains `sweep` and `processDue`.
- b02d324: The remaining zero-delay background loops of `runAgentRuntime` (cue routing, OOBI resolution, authentication, signals, TEL publication, delegation, group counseling and the mailbox poller) are fixed-tock doers on `PROTOCOL_PACING` (`PROTOCOL_TOCK_MS` 31.25 ms, a sweep every `PROTOCOL_SWEEP_TOCKS`), reachable as the `protocolPacing` and `pollerPacing` runtime options; `oobiDo`, `authDo` and `signalDo` take a clock and pacing. The poller no longer walks every identifier each turn: it re-selects workers on tock 0 and every sweep, when the topics or the number of identifiers change, and for identifiers passed to the new `MailboxPoller.prompt`. `Revery.onEndRole` tells the runtime when an `/end/role` reply is accepted, and a mailbox role prompts the KEL publisher and the poller at once. The outgoing delivery workers (`Poster.deliverDo`, the query sender) keep their per-turn loop.
- 7066c80: Hold a local group habitat across a reopen even while its inception is unaccepted, as KERIpy `loadHabs` does, so it becomes usable (receipts, signing, endorsements) when the event is accepted without calling `joinGroupHab` again. Previously a witnessed group event resumed after a restart failed every receipt attempt with "not a valid local AID". A habitat that cannot sign yet, such as a keyless pre-signed one before its signer is held, no longer makes `Habery` open throw when its alias has config: the config is applied by `hab.reconfigure()` once the signer is held, and `Habery.deferredReconfigure` lists those prefixes. Adds `Hab.canSign()`.
- f5c849f: A group inception checks that every other member can be reached before it creates the group habitat, so a call that cannot be published leaves nothing behind and the alias can be used again (`proposeGroupInception`, and so the CLI; `Poster.canReach` is the pure read). The web wallet records a completed group issuance in its inventory for the custodian and for a member that consented through `proposals.approve`, through the same `ChangeSink` reaction as a single-signature issuance; the custodian's `issued` result carries `recorded`. The wallet's method signatures name their option and result types (`TimeoutOptions`, `ReceiveOptions`, `UnblindOptions`, `PresentWaitOptions`, `ProposalListOptions`, `GroupReceiveOptions`, `GroupIssueOptions`, `GroupUnblindOptions`, `GroupPresentInput`, and others) instead of inline object types. The wallet's namespaces (`identifiers`, `oobis`, `mailboxes`, `credentials`, `groups`, `proposals`) share one `WalletScope` they hold, instead of extending a base class; their classes are exported as types only.
- 003c6a2: A keri-ts mailbox host serves a group's mailbox to a member that rotated its own identifier ahead of the group. Besides meeting its own current threshold, the member must prove it controlled one of the group's current keys: either the poll is signed by a key in both the member's and the group's current key lists, or the host holds a verifying signature by a group-current key on an establishment event in the member's KEL. Listing a group key in a key list is still not enough, so an identifier that names a group key without signing with it is refused, before and after it rotates.
- 1a14997: A DH query that arrives after a restart is checked against the persisted held query exactly as before one: a re-dated successor with the same Grant, transaction and keys replaces it, and one with different keys is refused as conflicting.
- 97dca8e: `IndexedDbPersistence.meta` and `load` now resolve when their read transaction completes, not when the last request succeeds. WebKit reported a `blocked` delete, and `clear` rejected, when a store was cleared right after a read.
- 554077b: Telling mailboxes about a rotation moves onto a runtime reaction, `KelPublisher` (`app/mailbox/kel-publisher.ts`), on its own fiber in `runAgentRuntime`. `completeEvent` and the Counselor now push a `RotatedCue` instead of posting inline, and `EventCompletion.mailboxes` and `tellMailboxes` are removed. The durable state is a new Baser record, `kpub.` (identifier, mailbox) -> the establishment event whose KEL the mailbox last answered 2xx for, plus a `failed` entry when publishing used up its budget; what is owed is derived from it against the identifier's latest establishment event, so a crash, a bare `Hab.rotate` or a one-shot host loses nothing (the CLI runs a pass after a rotation). An event is published once it is fully witnessed and, for a delegated identifier, anchored. A failed post is retried after 1 s, doubling to 60 s, and given up after 300 s; a new rotation, a successful poll of that mailbox, a successful 403 repair, `prompt` or the next open tries again. `status()` and `waitForPublication` report `published`, `pending`, `waiting` or `timed-out` per mailbox. In the wallet, `mailboxes.publication(pre)` and `mailboxes.waitForPublication(pre)` expose that, and `health()` reports `mailbox-unreachable` for a timed-out publication. `addMailbox` and the poller's repair record the same marker.
- 5f50a62: A mailbox poller now repairs a mailbox that has fallen behind the wallet's key state. When a provider answers the signed mailbox query with 403 and the identifier's KEL is fully witnessed, the endpoint worker posts the KEL replay (delegation chain, KEL and stored receipts, `collectKelSubmission`, moved out of the mailbox admin module) to the provider's CESR ingress as its own request, polls again at once, and falls back to `RefusalBackoff` if that is refused too. A rotated wallet no longer has to call `addMailbox` again to keep receiving mail. A keri-ts mailbox host now also authorizes a poll for a group identifier signed by one of its members (the member's threshold is met and its key is in the group's current key list); before, every group poll was refused because the requester was the member, not the group.
- a56b3c7: A mailbox poller no longer repeats a refused query in a tight loop. When a provider answers the signed mailbox query with a non-success status (for example `403 Query requester is not authorized`, which a mailbox returns for an identifier whose rotation it has not seen), the endpoint worker now waits on the runtime clock before the next attempt: 1 s, doubling to at most 30 s per consecutive refusal, and starting over after an accepted poll (`MailboxPoller.RefusalBackoff`). A browser wallet that rotated its keys used to send about 80 refused requests a second until it closed. The shared clock wait of the issuance, presentation and Unblind owners is now one helper, `waitOnClock` in `app/runtime/workflow-contract.ts`.
- 0d7a86d: An unreachable mailbox no longer fails the whole runtime. A connection failure (refused, DNS, or a reset while the response body is read) raised a `TransportError` that nothing in the mailbox poll worker caught, and the worker is a child of the runtime, so one dead mailbox stopped it. The worker is now an explicit state machine: each poll ends in a `PollOutcome` (`served`, `no-response`, `unreachable`, `unauthorized`, `refused`) and `nextPoll` turns it and the backoff state into the next action. Only a served poll resets the backoff; a host that sends no headers now backs off too (it used to retry at once after the header wait). The poller no longer posts the KEL itself: a 403 calls the new `onUnauthorized` option, which the runtime wires to `KelPublisher.repair` (forget what the mailbox was given, so the publisher posts the KEL again), and the worker backs off. `nextPoll`, `backOff`, `classifyPollRefusal` and the outcome types are exported from the poller module.
- 6af7803: The mailbox poller sweeps every five seconds by default (`MAILBOX_POLLER_PACING`: the protocol tock, a sweep every 160 tocks), so an endpoint change other than an accepted mailbox end role (a witness rotated in, a location accepted after its role, another process writing the same store) starts polling within five seconds instead of the minute sweep.
- a902e7c: `kli multisig rotate` and `join` re-seal held registry roots through the runtime's own root replicator instead of building a second one inside the command.
- 434e547: Completing a rotation now tells the identifier's mailboxes. `completeEvent` posts the KEL (delegation chain, KEL and stored receipts) to every mailbox the identifier has an authorized role with once a `rot` or `drt` is fully witnessed, and its result gains `mailboxes`: one `{ mailbox, outcome: "told" }` or `{ mailbox, outcome: "failed", reason }` per mailbox. A mailbox that cannot be reached does not fail the rotation; the poller's repair on a 403 remains for it. The Counselor does the same when a group rotation completes, in each member runtime that has the group's mailbox role (the posts are idempotent). The post is one function, `postKelToMailbox`, shared with the poller's repair; `tellMailboxes` is exported from `keri-ts/runtime`. Interaction events publish nothing: they change no keys, which is what a mailbox checks.
- 454f890: `validateSchema` keeps the compiled validator of a fully resolved schema closure in memory, per store and keyed by the verified root SAID (at most 256 per store, oldest evicted), so a Grant that waits in escrow no longer recompiles its schemas on every retry. A missing or invalid result is never kept, an override schema object is never cached, and a store that does not hold a schema still reports it missing.
- 0dcdc59: `FetchHttpClient` requests can now be cancelled in WebKit. WebKit loses the abort link of a pending `fetch` once its `Request`, or an `AbortSignal.any` composite, is garbage collected, so aborting never rejected the fetch or closed the connection, and halting an idle mailbox poll never finished (a web wallet's `close()` could hang and keep its store lock). The client now keeps both alive until the request scope ends, and treats the fresh `AbortError` WebKit and Node 20 reject with as the cancellation it is, instead of failing the halt with a `TransportError`. `mailbox-admin.ts` also exports its two request builders and submission collector.

## 2.1.0

### Minor Changes

- Release 2.1.0 for every published package. It adds the SEDI `I1I` and `DI1I` issuer-identity Edge operators with KERIpy's open Grant walk as the default, a pluggable store contract (ADR-0015) that lets `keri-ts/db` and `keri-ts/runtime` be bundled for a browser over `MemStore` or IndexedDB-backed `WebDBer`, automatic registry root replication to group members at issuance and after rotation, and KERIpy's handling of v2 ACDC sections without a top-level `d`.

  This release contains breaking changes. Upgrade every `@keri-ts/*` package and `cesr-ts` together and follow the [upgrade guide](../../docs/reference/compatibility/MIGRATING_FROM_2_0.md).

  **Breaking changes**

  - The native LMDB surface moves from `keri-ts/db` to `keri-ts/db/lmdb`: `LMDBer`, `PathManager`, `openLMDB`, the `create*` store factories and, from `keri-ts/runtime`, `createHabery`. `openRegistry` requires an `opener` and loses `web`; `openLmdbRegistry` is the LMDB default.
  - Host-only transport moves from `keri-ts/runtime` to `keri-ts/runtime/node`: `Configer` and `createConfiger`, `NodeHttpClient`, `TCPMessenger`, `TCPStreamMessenger`, the TCP send helpers, `socketBytes` and `fileBytes`. `FetchHttpClient` can no longer reach `tcp:` endpoints; use `NodeHttpClient`.
  - The new `openHabery` needs a `StoreOpener` or borrowed stores, and one of `cf`, `createConfig` or `skipConfig`. `createHabery` keeps its arguments.
  - `Baser`, `Keeper`, `Reger`, `Noter`, `Mailboxer`, `RegBaser`, `WalletBaser` and `VerifierCueBaser` compose over an injected `DBer`; their constructors take a store and their LMDB path statics become `Family`. `Suber`, `Komer` and `LMDBer` table methods take an opaque `Table`.
  - `LMDBer` behavior: empty dupsort values and empty or over-long keys throw `DatabaseKeyError`, `addVal` no longer accepts `null`, duplicate reads of an empty key report absent, and failures raise `DatabaseKeyError`, `DatabaseNotOpenError` or `DatabaseOperationError` instead of a bare `Error`.
  - Config files move from `keri/cf/{base}/{name}/{name}.json` to `keri/cf/{base}/{name}.json`, the default `Configer` base is `main`, and the `--compat` home fallback is `~/.keri/cf`. Absolute `--base` and names are refused, the store directory is set to owner-only mode on every open, and an unusable store directory falls back to the home directory.
  - Delivery to a recipient, witness or mailbox whose latest accepted event is KERI v1 fails with `PeerVersionError` instead of sending v2.
  - Grants walk open by default, as in KERIpy. `walkIpexGraph` takes a `"open" | "closed"` policy instead of a boolean and `AcdcGraph` carries it as `walk`; pass `grantWalk: "closed"` for the 2.0 refusal of every Grant that omits a far node.
  - Edge chain evaluation follows KERIpy more strictly: unrecognized unary operators and `NOT` are non-retryable unknowns, every schema pin is checked, and a list, falsy or `n`/`w`-bearing Edge Section is malformed.
  - A v2 ACDC attribute, edge or rule section without a top-level `d` is no longer given one. The bytes and SAID built for such a body change to KERIpy's; credentials authored by 2.0.x keep their inserted `d` and still verify.

- f05aff1: Breaking: add a Grant walk policy, `grantWalk: "open" | "closed"`, to `loadIpexHandlers` and `AgentRuntimeOptions`. The default is `"open"`, matching KERIpy. Under `"open"` a far node the Grant does not carry is a permanent unknown: an OR group with a valid sibling accepts, and an AND group or a sole Edge refuses at once without escrow. `"closed"` refuses any Grant that omits a far node, as every Grant did before. A node the disclosure plan selects but the Grant does not nest refuses under both. The internal `walkAcdcGraph` and the exported `walkIpexGraph` now take the policy instead of a `closed` boolean, the exported `AcdcGraph` interface requires it as `walk`, carrying it into `evaluateChain`, and `ipexGrantWalk(exchanger)` returns the configured policy. Wallet admission, disclosure and fresh issuance, ACDC v2 group approval and the verifier's current check now walk under the exchanger's policy, so they accept the same Grants the handler admits.
- c0b4f45: Breaking: delivery now fails with a typed `PeerVersionError` instead of sending KERI v2 to a recipient, endpoint or mailbox provider whose own latest accepted event is v1. A deliberate `--version 2.0` rotation can now upgrade a v1 identifier.
- bef3fd9: Add the SEDI issuer-identity Edge operators `I1I` (near and far ACDCs share an issuer) and `DI1I` (the near issuer is the far issuer or an anchored delegated descendant of it), following KERIpy PR 1757. They form a latest-wins group independent of `I2I`/`NI2I`/`DI2I`, compose with `E1E`, and suppress the implicit `I2I`/`NI2I` default. Missing delegation evidence escrows as retryable; a wrong ancestry or DND refuses.

  Chain evaluation also changes: unrecognized unary tokens and `NOT` are ANDed as non-retryable unknowns instead of replacing the leaf's other relations, and every schema pin is evaluated unless the relation is already false. An Edge Section that is a list, a falsy non-map value, or carries a top-level `n` or `w` is now malformed, while a compact Edge Section SAID is an opaque, non-retryable unknown. Delegation lookup moved to `core/kel/delegation-ancestry.ts` and now accepts any first-seen delegator approval of the delegated inception, including a superseded one, without the source-seal cache. The legacy TEL verifier checks `I1I` and reports delegated `DI1I` as unsupported instead of coercing it to the default operator.

- 89303e5: Breaking: add the backend-neutral `DBer` store contract and opaque `Table` handle from ADR-0015. `Suber`, `Komer` and their families now take a `DBer` and hold a `Table`, and `LMDBer`'s table methods take a `Table`, so `sdb` is no longer typed as an lmdb-js database; LMDB-specific code reaches the native handle through `lmdbTable()`. Storage behavior is unchanged.
- c22f1c6: Breaking: `keri-ts/db` and `keri-ts/runtime` are backend-neutral and the native LMDB surface moves to `keri-ts/db/lmdb`. Import `LMDBer` and its options and defaults, `PathManager`, `openLMDB`, `createLMDBer`, `readStoredLmdbMapSize`, `resolveLmdbMapSize`, `clearDatabaserDir`, `BinKey`, `BinVal`, the `create*` store factories and `createHabery` from `keri-ts/db/lmdb`. `openRegistry` now requires an `opener` and loses its `web` option; `openLmdbRegistry` replaces its LMDB default.
- e8e7c1f: Remove libsodium from the published packages. Argon2id `Salter` stretching now runs on `@keri-ts/hash-wasm`, a fork of `hash-wasm` with empty-password support and a synchronous API, and stays byte-identical to KERIpy on every tier. The crypto layer's browser payload falls from about 188 KB gzipped to about 31 KB.

### Patch Changes

- c907d83: Breaking: a v2 ACDC attribute, edge or rule section without a top-level `d` is no longer given one, so the bytes and SAID keri-ts builds for such a body change to match KERIpy. ACDC v2 attribute, edge and rule sections without a top-level `d` now match KERIpy. Such a section is a valid form: `d` is reserved in these sections, not required, and `kli vc create --version 2.0 --data` emits it whenever the data carries no `d`. `SerderACDC` previously inserted `d` at the end of the map while authoring, producing different bytes and a different SAID from KERIpy, and rejected KERIpy's bytes with "Invalid disclosed <label> section commitment." It now never inserts the label. The section stays expanded in both the displayed and the hashed message, also under `compactify`, while nested maps that carry their own `d` are still saidified. Sections that carry `d`, the schema section and v1 bodies are unchanged. Bodies keri-ts authored earlier carry the inserted `d` and still verify; the same input now yields KERIpy's SAID instead.
- Breaking: with `--compat`, the config file's home fallback is `~/.keri/cf/{name}.json` instead of `~/.tufa/cf`, matching where compat stores already fall back, so KERIpy and Tufa find the same config. `Configer` takes `compat`, and the Habery, `tufa agent` and `tufa witness` pass it.
- f3449f5: Count other members' signatures on remotely received events for a joined group. `Kever.locallyContributedIndices` treated the group's own prefix as a local contributor, so every signature was stripped and the event was rejected. It now strips only the keys of the group's locally controlled members, as KERIpy strips its local member.
- 0a3d585: Send native CESR frames through `HTTPMessenger` as one whole `PUT` per frame, following KERIpy PR 1751. A frame whose body is a counter-prefixed native CESR message (text or binary domain) now goes out with the serialized frame as the body, `Content-Type: application/cesr`, `Content-Length` and `CESR-DESTINATION`, retaining caller headers such as `Authorization` and omitting `CESR-ATTACHMENT`/`CESR-Genus`. JSON/CBOR/MGPK frames keep the existing detached-attachment `POST` path and legacy media fallback. Before this, a native frame was posted with a non-JSON body that KERIpy receivers refused with HTTP 400.
- 22970e1: Add `IndexedDbPersistence`, the IndexedDB adapter behind `WebDBer`. It is not exported from a package entrypoint yet. Each store identity gets one database holding every logical table in a single object store, so adding a table never needs a schema version change that another tab could block. Each commit is one strict-durability transaction that settles only when IndexedDB reports it complete. A `versionchange` from another tab closes the connection and makes the next write fail, and a `clear` that another connection blocks rejects instead of hanging.
- 565ae96: Breaking: match KERIpy and hio on LMDB and config paths. Config files move from `keri/cf/{base}/{name}/{name}.json` to `keri/cf/{base}/{name}.json` and `Configer`'s default base is `main`. Absolute names and bases are refused with `InvalidPathNameError`. A store directory the process cannot use, or a failure to create it, falls back to the home directory, and a reopen after a fallback stays at the same alternate path. Restricted mode applies to the store directory only and is re-applied on every open, and new `data.mdb` and `lock.mdb` files are owner-only.
- 92bc751: `tufa multisig join` now answers a group KEL proposal in the proposal's own wrapper version. KERIpy `kli multisig rotate --version 2.0` proposes a v2 nested `/multisig/rot` wrapper and merges member contributions only under that wrapper's index key, so Tufa's v1 `e`-embed reply was never replayed and KERIpy's rotation stayed in its group partial-signature escrow. Approvals of v1 proposals are unchanged.
- cb7083c: `tufa multisig join` now settles an approved v2 `/multisig/rip` or `/multisig/bup` the way KERIpy's join does: once the group anchor event is accepted it collects that anchor's witness receipts, reprocesses escrows and reports the registry event `accepted` only when its own TEL accepts it. Before, the join receipted only after TEL acceptance, which itself needs a fully witnessed anchor, so a Tufa member approving a KERIpy-proposed RIP or BUP left that event in missing-anchor escrow and could not issue from the registry.
- f1c648e: Add `groupElectedMember`, the KERIpy `GroupHab.elected` election of the current signing member with the lowest verified signature on an accepted group event, and `deliverRegistryRoots`, which sends prepared `/registry/root` copies through Poster and returns one sent or failed outcome per copy. Both are exported from `keri-ts/runtime`. `tufa vc registry root send|newcomers` and group issuance custodian selection now use them without changing their behavior.
- a3afb18: `RegistryRoot.prepare` now derives each `/registry/root` copy's verification hint for its own registry, from the head BUP's held opening or else an ACDC of that registry nested in any locally stored exchange, including a Grant inside a `/multisig/exn` proposal. Before sealing, the sender checks that its root reproduces the BUP with that hint and refuses otherwise. `--acdc` on `tufa vc registry root send|newcomers` is now an override, an empty hint still sends an unhinted copy, and the new `hinted` option refuses instead of sending a copy that cannot verify. `newcomers` no longer applies one hint to every registry.
- 13d36a2: The DH custodian of a group issuance now sends its retained registry root to every other current signing member once issuance completes: the issuer custodian after `tufa ipex grant --issue`, and the holder custodian at the end of its group `tufa ipex setup`. Copies are fire and forget through the new `replicateRegistryRoots` in `keri-ts/runtime`: each is prepared with a per-registry hint, run under the remaining `--timeout`, and reported as a `root_copy` JSON line after the issuance result. Nothing is retried or recorded, duplicates are harmless, a failed copy never fails the issuance, and `tufa vc registry root send` is the recovery path.
- cbf76c0: After `tufa multisig rotate` or `tufa multisig join` sees a group rotation accepted, every signer of it that held a key in the prior establishment re-seals each registry root it holds for the group to every current signing member that is new in the rotation or whose contributing key changed, with no elected sender. `RegistryRoot.newcomers` gains a `rekeyed` option, `RegistryRoot.resealed` applies the sender rule, and `resealRegistryRoots` in `keri-ts/runtime` sends the copies fire and forget under a 30 second budget, printed as `root_copy` lines that never fail the rotation. The IPEX design doc and ACDC learnings now describe both automatic triggers and their limits.
- c51992b: Breaking: `Baser` and `Keeper` compose over an injected `DBer`, and their constructors take that store instead of options. `createBaser` and `createKeeper` keep their signatures and paths; direct construction now takes a store or uses `lmdbBaser` and `lmdbKeeper`.
- 815676b: Breaking: `Configer`, `ConfigerOptions` and `createConfiger` move from `keri-ts/runtime` to `keri-ts/runtime/node`. `openHabery` now needs `cf`, `createConfig` or `skipConfig`; `createHabery` still creates the config file by default.
- 2df1c70: Breaking: `LMDBer` and `MemStore` meet one ADR-0015 contract, now checked by a shared suite, which changes `LMDBer` behavior. An empty dupsort value is rejected with `DatabaseKeyError` (LMDB silently dropped it when a second duplicate arrived) and `addVal` no longer accepts `null`; empty values stay valid on plain tables. Duplicate reads of an empty key (`getVals`, `getValLast`, `getValsIter`, `cntVals`, `seekVal`) report it absent instead of reading the table's first key, and bad keys or dupsort values, `delVals` of an empty key and closed scans raise `DatabaseKeyError` or `DatabaseNotOpenError` instead of a bare `Error`. A scan no longer writes into the caller's `ScanOptions` (a reused object made a later `scan` return empty rows), and over-long scan `end` and `seekVal` bounds compare as bytes.
- da68a92: Route KERI storage and registry cursor reads through the `DBer` contract with new `scanKeys`, `seekVal` and `hasTable` primitives. Readonly `Baser` opening now also recognizes schema-escrow tables stored under lmdb-js's NUL-terminated name.
- 6ff84d3: Move KERI domain, registry and wallet storage work onto the `DBer` contract with `transaction`, `flushed`, `writeVersion` and `refreshRead`, so domain code no longer touches the native LMDB environment. Behavior is unchanged.
- 7b378c3: Let `createHabery` take a `StoreOpener` or borrowed already-open `Baser` and `Keeper`, and create Habery-derived sidecars through that opener. Borrowed stores are never closed by the Habery. LMDB remains the default at the same paths.
- 4e3faa5: Move the LMDB-backed `create*` store factories into one module, so the store classes themselves no longer reach the native addon.
- d54e6ca: Add `MemStore`, an in-memory `DBer` that keeps every table in unsigned bytewise order with real commit, savepoint and rollback behavior, and `MemStoreOpener` to compose stores over it. Both are exported from `keri-ts/db`.
- 01f5e7f: Add backend-neutral `openHabery`, which requires a `StoreOpener` or borrowed stores. `createHabery` keeps its LMDB-default behavior and signature in a separate module.
- 8f05a11: Breaking: `Reger` composes over an injected `DBer` instead of extending `LMDBer`, so its constructor takes a store and its LMDB path statics are replaced by `Family`. `Broker` accepts any `DBer`. `createReger` keeps its signature and paths.
- c9d7528: Breaking: `keri-ts/runtime` no longer exports host-only transport. Import `TCPMessenger`, `TCPStreamMessenger`, the `tcp-egress` helpers (`openTcpConnection`, `sendCesrTcp*`, `streamCesrTcp`, `writeCesrTcpSocket` and their types), `socketBytes`, `NodeHttpClient`, `nodeTcpDialer` and `fileBytes` from the new `keri-ts/runtime/node` entrypoint, so `keri-ts/runtime` reaches neither `node:` modules nor the `Deno` global through its transport code. `requireTcpDialer` and `TcpDialer` stay on `keri-ts/runtime`.
- 83aacc7: Breaking: `Noter`, `Mailboxer` and `RegBaser` compose over an injected `DBer` instead of extending `LMDBer`, so their constructors take a store and their LMDB path statics are replaced by `Family`. `createNoter`, `createMailboxer` and `openRegistry` keep their paths; direct construction now takes a store or uses `lmdbNoter` and `lmdbMailboxer`.
- 365de59: Separate backend-neutral `StoreIdentity` from `LmdbLocation` in `LMDBerOptions`, and add `reopen` to the `DBer` contract. Resolved storage paths are unchanged.
- 2f50fab: Add `StoreOwner`, `StoreOpener` and `LmdbStoreOpener` so domain stores can compose over an injected `DBer`, with `lmdbDefaultsFor` reproducing each family's existing LMDB paths. No owner uses them yet.
- a127ef9: Breaking: TCP egress goes through an optional `HttpClient.tcp` dialer. `FetchHttpClient` has none, so reaching a `tcp:` witness, mailbox or recipient through it now fails with `ValidationError: TCP endpoints are unavailable on this host.`; pass `NodeHttpClient` from `keri-ts/runtime/node`, which supplies the existing TCP behavior.
- a34c209: Add `WebDBer`, an in-memory `DBer` mirror that writes each commit behind to a pluggable `Persistence` adapter, with `PersistenceQueue` keeping one commit order across the stores of a composition and `WebStoreOpener` binding them to it. All are exported from `keri-ts/db`.
- 4e7f3e7: Skip a message that fails validation after extraction instead of aborting its whole input stream, matching KERIpy's parser. Unknown reply routes no longer fail OOBI resolution or close a TCP connection, and infrastructure failures still propagate.
- e5beae9: Add the guide for upgrading from 2.0.x. Tufa operators using `--config-file` must move config files from `keri/cf/<name>/<name>.json` to `keri/cf/<name>.json`, as the guide describes.

## 2.0.1

### Patch Changes

- 0ca9a3b: Reject credentials whose body does not match their SAID in `Verifier.processCredential`. Parsed ACDCs are hydrated without verification, so an altered body under its original SAID was previously saved and indexed.

## 2.0.0

### Breaking changes

- Require explicit HTTP and clock dependencies in `createAgentRuntime` and
  concrete components. Remove `RuntimeServices` and the mailbox polling transport
  abstraction. Separate input-owned Reactor from shared ProtocolProcessor;
  remove queued input and dispatch/escrow proxy methods. EXN validation and
  commits are synchronous without a whole-protocol mutex.
- Replace immediate Poster sends and conversation/prepared-target wrappers with
  queued signed messages, concrete HTTP/TCP messengers and explicit ordinary or
  finite-stream delivery. Rename `runtime.poster` to `postman`, replay `messages`
  to `msgs`, and remove `CueEmission`. A sent outcome describes transport only.
- Replace native HTTP Response/response-handle contracts with explicit finite
  `HttpResponse` bytes or scoped `HttpStreamResponse`. TCP sends take a clock and
  return completion. Remove CESR body-mode configuration; choose message or stream
  construction explicitly. Local provider mailbox rows are no longer automatically
  consumed as incoming recipient messages.
- Move query command composition and final CLI result formatting to Tufa.
  KERI command helpers return typed credential, multisig, endpoint and IPEX data.
  Use `GroupSendResult`, `GroupMessageRef`, `GroupRoleResult`, `RegistryResult`
  and `IssueResult`; `exnSaid` identifies the outer coordination message and
  `payloadSaid` the existing aggregation key. `join --said` selects the outer EXN.
- Move the verifier webhook application and its public types to
  `@keri-ts/tufa/runtime`. Protocol Verifier and accepted evidence remain in KERI.
- Store ESSR evidence in pinned-main Baser's `essrs.` LMDB Texter ordered set.
  Remove PayloadArchive/PayloadStore/FilePayload/FilePayloadSink, file references,
  recovery/staging machinery and durable plaintext APIs. `getEssrs` and
  `EssrRecipient(hab).decrypt(said)` are synchronous; decrypted bodies are
  caller-owned bytes. Preserve authenticated reconstruction and document the
  reference's repeated/alternate-fragment limitation.
- Propagate observable close failures, prevent uncertain handle reuse/reopen/delete,
  expose a read-only usable `LMDBer.env`, and preserve operation plus cleanup
  failures. Final command success follows shutdown; mutations are not rolled back
  by a later close failure. Old private storage formats have no migration reader.
- Local registry applications author NoBackers TELs. Remove registry backer
  authoring options and `Registry.rotate`; retain external backed-TEL observer
  verification, historical quorum checks, escrow/retry and replay. Issuer multisig
  and KEL witnessing remain separate supported features.
- Credential operations take explicit Regery/Reactor/Poster owners, distinguish
  acceptance from TEL publication and saved evidence, and return typed results.
  Revocation requires verified credential/issuance authority; explicit business
  delivery is a separate operation. Finite import returns saved/complete/unaccepted.
- Query workflows wait for accepted state using a command-owned cue Deck;
  `keyStateSaved` means an actual persisted remote KSN. Exact-version TEL replay
  can throw `UnsupportedTelReplayError` instead of silently upgrading output.

See the [migration guide](../../docs/reference/compatibility/MIGRATING_TO_2_0.md) for signatures, replacements, CLI/configuration changes and
storage/protocol boundaries. Supported npm entrypoint names remain available;
private source directories are reorganized without path shims.

- Use one upstream-aligned ACDC chaining evaluator for IPEX and application use.
  Remove the private graph evaluator and its unsupported operator/schema profiles.
  Applications supply issued-state verdicts, including the origin, and retain unknown
  optional branches until AND/OR reduction; schema and graph-shape failures remain global.

### Features and fixes

- Complete group legacy VCP/ISS/REV and six-verb IPEX approval/fanout, exact-event
  resume after notification consumption/restart, business-evidence preflight and
  historical signer election. Preserve establishment-only anchoring and pending
  threshold/credential states without exporting incomplete evidence.
- Progress TEL publication through durable protocol stores and the historical
  witness cohort before reporting completion. Reciprocal mixed-language replay,
  fresh wallet intake, revocation/reopen and stale replay retain distinct checks.
- Validate options and strict OOBI configuration before effects; preserve omitted
  file values and explicit false/zero/empty overrides. Init/incept bootstrap owns
  selected finite attempts, authentication and joined cleanup.
- Add exact pending-OOBI preview/apply through ordinary Baser loading. Missing
  databases fail; preview accepts normal startup effects. Preserve partial deletion
  reporting and report final completion only after closure.
- Keep query sending separate from response intake and semantic completion;
  correct endpoint selection, mailbox cursor advancement and fractional polling
  timeout handling. Preserve transport causes and useful owner-level escrow
  diagnostics instead of treating infrastructure faults as peer rejection.
- Commit secret reencryption and AEID changes atomically. Update Ajv to 8.18.0
  (GHSA-2g4f-4pwh-qvx6 fix); neither schema owner enables the affected `$data` feature.
- Qualify frozen main c7e74ad, GLEIF-IT 1.2.17 and WOT 1.3.x profiles separately
  from the mailbox fork. Independent public-API evidence is distinct from blocked
  Python CLI lanes. Native rip/bup/upd lifecycle completion and publication remain
  deferred; retained partial APIs are not a complete native credential workflow.
- Compose ACDC v2 group registry authoring and exact IPEX member approvals with the existing threshold, registry, graph and wallet owners. Keep protocol acceptance distinct from current-use authorization and explicit holder consent, and preserve approved disclosure bytes across retries and reopen.

  Preserve same-state BUP advances, explicit HTTP attachment genus, and raw CESR opening files at the CLI boundary.

- Support authenticated generic XIP exchange dispatch, partial-signature replay, and transaction-bound schema deadlines. Pin exact XIP and continuation body vectors to the selected Python v2-spec implementation; IPEX contract alignment remains separate.
- Add wallet inventory with explicit consent to exact accepted Grant/Admit pairs, original issuance bytes, and retained disclosure reads across reopen. Export the existing protocol owners required by the separately installed wallet package.
- Use XIP openers and prior-derived EXN transaction identities for v2 IPEX. Encode exactly one disclosure DAG, including explicit empty-plan/vacuous flows, and admit nested XIP nodes only on Offer/Grant routes. Remove the caller-supplied Tufa transaction ID option.
- Accept received `/registry/root` copies automatically, matching KERIpy kentbull/keripy#168. `RegistryRoot.handle` retains a copy that verifies on arrival and escrows the rest in `Baser.rrpe` until they are retained or refused; `RegistryRoot.processEscrows` retries them and `Exchanger.processEscrows` now calls `processEscrows()` on any route handler that defines it. Refused copies leave the escrow, a different retained root is never replaced, and a newly retained root adds one informational `/exn/registry/root` note. `dismiss` is removed, `pending()` lists escrow entries without decrypting, and `receive(said, { event, opening })` is only a manual retry. `tufa vc registry root receive` is now a drain (`--message`, or `--listen` with `--registry`), and `--sender` is removed.
- Keep deferred `/registry/root` copies escrowed until they are retained or refused, matching the KERIpy v2 TEL dependency-escrow idiom: `RegistryRoot.TimeoutRRE` and `timeoutRRE` are removed, `Baser.rrpe` records when a copy entered escrow, and `PendingRootCopy.deadline` is replaced by `escrowed`. An identical resend of a stored copy that is neither escrowed nor retained is escrowed again instead of being ignored. `Habery` load now commits the members of a local group's latest accepted establishment event when an interrupted live commit left `smids`/`rmids` stale (`Habery.recoverAcceptedGroupMembers`, `acceptedGroupMembers`).
- Replicate existing ACDC v2 registry roots to group members as KERIpy's local-profile `/registry/root` ESSR `exn`, replacing the `RegistrySalt` `/registry/salt` reply profile. `RegistryRoot` authorizes copies from the accepted KEL/TEL, stores copies that only lack local state as pending instead of dropping them, ignores duplicate SAIDs and retains a root only once it verifies against local state. KRAM exempts `exn` `/registry/root` by default. Tufa's `vc registry root send|receive|newcomers` match `kli`: mailbox delivery on the `credential` topic, `--out`/`--message` file fallback and `receive --listen`; the `prepare` and `contribute` file commands are removed.
- `createAgentRuntime` now registers `RegistryRoot` whenever a v2 registry is available and exposes it as `runtime.registryRoot`, so any runtime that polls the `credential` mailbox retains `/registry/root` copies on arrival or escrows them until local state arrives, with no `receive` command. `RegistryRoot.reconcile()`, run on construction, escrows and attempts stored copies that an Exchanger without the handler left unescrowed. The new `registryRoots: "refuse"` option registers the new `RouteRefuser` instead, which rejects the route so nothing is persisted. `tufa vc registry root receive` uses the runtime's handler.
- Add `Hab.decrypt` (KERIpy `BaseHab.decrypt`, defaulting to current keys) and core `registerWithWitness`, which registers a controller with a witness the way Locksmith does: the full KEL and any delegation chain as multipart text fields, the returned TOTP secret decrypted with the current keys and returned without persistence. `tufa infra kf onboard` now registers through it, so an account that rotated and lost a credentials row re-registers instead of failing. The hosted witness decrypts its stored code with `Hab.decrypt`.
- Bound a pending v2 Grant's partial-signature escrow cleanup by its accepted KRAM transaction lifetime once sender threshold intake succeeds, instead of keeping the local timeout frozen from the first partial contribution. Group issuance no longer loses its approved Grant ten seconds after the first member signature.
- Move ACDC relation evaluation to its protocol owner over borrowed graph indexes, preserving existing verdicts and IPEX call order. Keep IPEX frame traversal and negotiated disclosure policy in place, and move the pure evaluator tests with their unchanged participant setup.
- Separate authenticated IPEX evidence retention from ACDC relation policy, preserving unresolved verdicts, cumulative schema pins and hidden Issuee knowledge while adding strict NAND/NOR evaluation.
- Verify retained ACDC v2 Grant views against current authenticated observer evidence and shared graph policy, with read-only historical inspection and exact Grant-keyed reporting through existing cue stores.
- Compose ACDC v2 wallet IPEX negotiation, explicit unblinding and exact-view presentation through the existing CLI family. Gather required source-anchor receipts before returning Grant/Admit wire, preserve separate presenter authorization and holder consent, and select witness attachment genus independently of message body version.

  Forward explicit operator KRAM configuration through finite and hosted operations, and preserve registry aliases across installed Node command invocations.

- Retain the first authenticated, scoped DH or Unblind query in its actual owner until explicit consent, bounded by the original query and Grant lifetimes. Restore ordinary KRAM replay rejection and acknowledge unhandled custom-query transport without consuming its cache.
- Preserve complete KRAM sender signature groups for v2 queries, replies and XIP openers. Allow a caller-owned auxiliary query processor to receive full evidence after ordinary message admission, while retaining existing route owners and independent operation authorization.
- Serialize a nested node without evidence as its body alone and drop zero-count semantic groups on hydration, so legacy `-KAA` and `-C(-KAA)` placeholder nodes re-serialize to KERIpy's canonical bytes. Every v2 attachment path now writes sequence and first-seen ordinals as compact Numbers, matching KERIpy `messagize`; v1 keeps the fixed Seqner.
- Coordinate v2 IPEX group Grants and Admits through Python's V1 pathed multisig wrapper, retaining each child's V2 proofs and explicit member approval before ordinary quorum completion.
- Require canonical v2 registry ordinals and valid microsecond timestamps, reject nonpositive blindable update authoring, and explicitly refuse historical public updates at live dispatch while preserving their decoding.
- `/multisig/qry` and `/multisig/ipex-proof` are core multisig routes, as in KERIpy (kentbull/keripy#149). The Multiplexor checks that a query child is authored by the group and that a proof child is a Grant for the group, requires a current signing-member sender, and indexes and notifies both without replaying their children. New builders `multisigQueryExn` and `multisigIpexProofExn`, plus `Multiplexor.addChildHandler`, let several owners share one route by nested child route; the agent runtime exposes its `mux`. Tufa group DH, Unblind and issuance proof coordination use these instead of replacing exchanger routes. The KERIpy reference pin moves to `v2-spec` `f05d200c`.
- Resolve rotation witness authorization before changing keys, and allow Tufa to reuse stored KF witness credentials.
- Expose authenticated read-only pending issuance Grant context using shared v2 IPEX validation.
- Add body-only credential preparation and finite individual derived issuance through a fresh pending Grant, explicit recipient DH setup, actual anchored issued BUP, and verification of the original Grant. Preserve separate wallet Admit consent, exact far-node disclosure authorization, and the original deadline when retrying a fully signed auxiliary query after delayed receiver approval.
- Remove the issuer-endorsement file workflow (`tufa ipex endorse` and `WalletDiscloser.endorseGrant`), matching KERIpy and Locksmith. Exact-file `--prepare`, `--proposal` and `--resume` remain for collecting group sender signatures, and core issuer-designation verification is unchanged.
- Support DI2I in shared ACDC graph evaluation using approved delegated inceptions at every hop. Keep missing delegation evidence retryable, enforce inception DND, and preserve schema-pin and far-node truth without verifier-owned cache writes.
- Verify v2 registry openings against their declared digest and exact carried primitive bytes. Preserve primitive encodings when committing disclosure records, and require deterministic material while selecting the target digest for recovery.
- Authenticate exact registry seal coordinates on the current accepted KEL branch under historical witness quorum, reject resolvable false source locators before publication, and retain the first valid anchor pair. Revalidate pending anchors after recovery while allowing authentic resealing without rewriting accepted history.
- Select registry history by an exact authenticated TEL head, verify bound openings against the Issuee's accepted historical KEL evidence, and use verified Issuee sources for presentation history instead of timestamps. Qualify the selected Python candidate and regenerated registry vectors at the same core revision.
- Approve v2 group Admit proposals through the existing exact-body graph gate instead of legacy credential settlement. Record wallet admission only after explicit peer approval reaches the accepted group threshold.
- Coordinate v2 IPEX group contributions with V2 wrappers, exact child proof retention, explicit local approval and caller-owned v2 replay.
- Align v2 IPEX disclosure plans with the selected Python candidate's flat q.dp grammar and prior-only empty-list inheritance.
- Add finite group derived issuance with exact member Grant and DH contributions, frozen coordinator custody, separate BUP approval, and explicit final proof verification for rootless members. Preserve the original Grant deadline through pending-proof serialization and keep wallet Admit separate.
- Support group IPEX DHKE with explicit frozen coordinator/custodian approval and exact member proposal contributions. Ordinary full query/reply authentication gates progress, and only the elected member generates or retains roots. Share accepted historical contribution lookup with group signing; preserve the original Grant deadline and separate Admit.
- Derive a self-addressing (Blake3-256) prefix for a group identifier even when it has a
  single signing key, matching KERIpy's `GroupHab.make` (whose `code` defaults to
  Blake3_256). Previously `makeGroupHab` left `incept` to choose a basic, key-derived
  prefix for a 1-of-1 group. This is a prefix-derivation parity fix: it changes the
  derived prefix of single-signing-key groups, so a 1-of-1 group with the member's exact
  inception parameters now shares the member's SAID (as in KERIpy), and distinct groups
  use a distinguishing threshold or seal.
- Support group IPEX Unblind under the existing live-presentation approval. Members contribute to exact queries and minimal-opening replies, and ordinary group thresholds elect delivery from the completed aggregate. Rootless members can verify, contribute and deliver without becoming DH custodians. Preserve original deadlines, prior admission history and separate Admit.
- Make the Tufa hosted witness backend follow upstream witness-hk for the whole TOTP workflow. `POST /aids` accepts the controller's full KEL (as KERIpy `kli witness authenticate` and Locksmith send it), so controllers can register or re-register after rotation; the parser alone authenticates events, and a supplied `secret` is used as given. On `POST /receipts` an invalid or missing code no longer returns 403: the event is processed as remote input (202 while escrowed, 200 with the receipt once accepted). A multi-event `/receipts` body is 400, and an unknown destination on `/aids` or `/receipts` is 400. Core `witnessReceiptPost` and hosting `handleWitnessReceiptPost` gain an optional `{ local }` option (default `true`), and hosting exports `handleWitnessReceiptPost`.
- Add individual IPEX DHKE for explicitly approved pending issuance Grants. Reuse encrypted registry roots, original Grant deadlines and ordinary signature thresholds, then finish with verified issued openings without issuing Admit. Port the existing Python local X25519/HKDF profile through shared CESR X25519 primitives; group coordination remains unsupported.
- Add individual IPEX Unblind for explicitly approved live presentations. Exchange only the minimum verified event openings under the original Grant scope and deadline, preserve reply evidence through ordinary signature verification, and finish the same pending or accepted-live Grant without changing earlier admission history or authoring Admit. Group coordination remains unsupported.
- Compose one explicitly selected DHKE or Unblind owner in the agent runtime with enabled KRAM, the exact local habitat and registry, and the runtime reply verifier. Preserve explicit Grant approval and immutable query dispatch, and release process-local auxiliary state on runtime teardown without changing retained roots or automatically admitting credentials.
- Require bounded authenticated schema closure for whole-node and subtree IPEX disclosures, sharing static resource validation and preserving scalar-SAID data, explicit leaf requests, and missing-schema retries.
- Align IPEX disclosure selection with the selected Python contract: literal SAD paths, exact complete BFS selection and whole-node expansion checks. Remove positional selectors and the private schema-closure gate while retaining ordinary schema, commitment and issuer verification.
- Apply the selected IPEX graph admission profile to issuer authentication, relation and schema-pin verdicts without changing application EGF evaluation. Preserve strict shape refusal and escrow only outcome-relevant dependencies.
- Reject disclosed hidden issuer-registry declarations before IPEX node authentication can fall back to issuer signatures or source seals. Read Issuee presentation-registry obligations only from the top-level attribute block.
- Require Grants to fulfill accepted Offer commitments, keep proof attachments off Offer nodes, and refuse metadata as Grant credentials while preserving public fixed-field credentials and negotiated dittos.
- Retain authenticated per-Grant registry observations atomically with accepted IPEX evidence, preserve the first disclosed paths on later deliveries, and expose labeled read-only historical observations without changing current-authority policy.
- Verify schema-proven simple edges and ordered labeled leaves through shared IPEX traversal, path and relation handling; support explicit disclosure omissions and schema-proven fixed positional selection without rewriting received nodes.
- Accept string-valued IPEX disclosure schema queries, including empty and opaque criteria, while preserving actual schema validation and Grant disclosure matching.
- Load persisted IPEX configuration so v2 group commands compose their configured KRAM owner.
- Author group KEL (`/multisig/icp`, `/multisig/rot`, `/multisig/ixn`) and endpoint-role reply (`/multisig/rpy`) proposals in KERIpy's form for both v1 and v2 groups. That form is a v1 exchange wrapper whose named `e` embed carries the group-version child with its own attachment genus. Mixed KERIpy and Tufa groups now complete with v2 KELs, because `kli multisig join` reads only `e` embeds. An explicit v2 wrapper version still selects the nested form, and receiving accepts both forms.

  A v2 member now forwards every message, including a v1 proposal, in a v2 nested `/fwd`. A v1 `/fwd`'s pathed couples cannot follow the member's v2 introduction, so a v2 witness could not store such a proposal. KERIpy's v2 Poster makes the same change (kentbull/keripy#157), and the default and candidate KERIpy peers are pinned to `v2-spec` `e16ae719`, which includes it.

- Add a hosted-witness backend with public receipt service and a separate loopback-only provisioning listener for KERI Foundation allocation.

  Emit receipt bodies and attachments in the receipted event's version, and return v2 signed witness key-state notices.

- Read live Grant deadlines from the original accepted KRAM transaction record instead of partial-escrow cleanup state. Keep group proposals without auxiliary authority until sender authentication completes, preserve microsecond expiry, and require KRAM-backed Grants for live DH and Unblind.
- Expose read-only live v2 presentation scope from exact retained Grants and original deadlines. Require per-registry issuer authorization, preserve ordinary admission policy, and allow explicit group sender election for authenticated pending presentations without granting delivery or credential consent.
- Add finite individual and group live Unblind commands for exact retained presentations, preserving original deadlines, nested public evidence, minimum ordinary/bound openings and admitted history. Keep offline candidate recovery and explicit wallet Admit separate, and schedule group replies only after an authenticated peer query.
- Skip an unparseable frame returned by a mailbox poll instead of crashing the agent
  runtime. `settleMailboxPollBatch` now catches a `WireParseError` (malformed wire input) from
  `reactor.processBytes`, logs it and continues, so the batch completes and the
  provider cursor advances past the bad frame. A dispatch-side `ParserError` from a valid
  frame (e.g. corrupt stored state) and every non-parse error still propagate. This
  matches KERIpy's parser, which logs and continues on a malformed frame.
- Align IPEX node authentication and pending issuer-opening classification with current Python source.
- `multisig join` now skips a proposal whose group event is already accepted locally and that names no local signing member, such as an earlier rotation that only committed to a newcomer's next key. Previously the newcomer's `--auto` join picked that stale proposal first and failed with "No local member key can sign this group event", so it never reached the rotation it was meant to sign.
- `multisig rotate` now commits the accepted rotation's signing and rotation members for the proposer, as `multisig join` already did for a joiner. Previously a proposer whose rotation added a member kept its old member list, so later group proposals, such as the newcomer's agent role, were never sent to the new member.
- Authorize pending-issuance DH only when the complete credential graph is valid after substituting eligible fresh-registry authentication obligations. Unresolved delegation cannot authorize DH, while the original Grant remains pending.
- Keep a v2 IPEX presentation pending when its attached KEL source event is accepted but still awaiting its witness quorum, instead of rejecting the binding as invalid. The grant now retries once the source is fully witnessed.
- Retain deliberately published event-specific registry openings after preflight and exact-body authentication. Replay accepted TEL events as framed CESR evidence with retained public openings or an empty attachment foot, without publishing private material or mutating storage on reads.
- Retain registry custody roots in the encrypted Keeper and preserve them across AEID rotation.
- Align presentation-registry requirements with participating grantors in current upstream KERIpy. Qualify the selected v2 candidate against TypeScript through witnessed derived issuance and exact holder presentation with a separate rootless verifier, preserving explicit DH, Unblind and Admit actions.
- Refuse a `/registry/root` copy whose root differs from the root already retained for its holder and registry before awaiting verification evidence, matching KERIpy kentbull/keripy#172. Such a copy is now a `RootRefused` dropped from `rrpe` instead of a `RootUnverified` that stayed escrowed forever.
- Reauthenticate retained IPEX evidence through its exact route without side effects, preserving accepted child views and explicit historical issuer proof selection.
- Preserve each v2 Grant's original absolute lifetime across dependency retries, acceptance and cache pruning.
- Trim reply signature groups from older establishment events once a newer group for the same reply is accepted, matching KERIpy `Revery.acceptReply`. Stored `/loc/scheme` and `/end/role` replies served through OOBIs now carry only the signer's current signatures after a rotation.
- Add KLI-style `--version` (1.0 or 2.0, default 2.0) to Tufa inception, rotation, interaction and multisig commands so identifiers can author v1 KELs for v1-only peers. Rotation and interaction keep the accepted KEL version and refuse a conflicting selection.
- `Unblind.openings(xid)` returns the verified openings an authenticated Unblind reply selected (KERIpy kentbull/keripy#156). `Unblind.requery(xid)` and `Dhke.requery(xid)` re-sign a started individual query at send time without extending the Grant deadline (KERIpy #159). `tufa ipex unblind` now runs live `--grant` qry/rpy Unblind by default, as KERIpy does. Offline `--opening` candidate recovery is the explicit fallback.
- Accept independently verified Unblind replies that cover the required suffix and disclose additional originally requested events. Validate coverage and every selected opening before reply acceptance while preserving minimal responder disclosure.
- Author habitat replies, queries and plain (embed-free) exchanges in the habitat's accepted KEL version, answer `ksn` queries in the query's own version and kind, and prefix a genus-version counter wherever an OOBI or KEL replay stream changes attachment genus, so KERIpy v2 peers no longer drop v1 replies that follow a v2 KEL. Encode v2 first-seen replay ordinals with KERIpy's compact automatic Number code instead of the fixed-width Huge code; v1 attachment streams keep the Seqner-width ordinal.
- Let `multisig join` approve v2 group inception, rotation and interaction proposals by reading the authenticated nested child of an accepted v2 wrapper, as v2 reply proposals already do. Joiners previously reported no matching stored proposal for every default v2 KEL proposal.
- Author local individual and group KEL events as KERI v2 with CESR v2 proofs. Publish ordinary group proposals through v2 nested wrappers with matching member signatures, retaining accepted-state reopen and existing receiving behavior.
- Approve returned KERI v2 group endpoint replies from their verified nested CESR evidence, and reuse retained member contributions on retry.
- Add scheduled HTTPS source observation and signed cache-only registry queries, with exact accepted heads and explicit freshness. Preserve CESR-v2 framing across full evidence replay and native query storage.
- Require the full registry/ordinal/TEL-SAID seal for v2 registry acceptance, discovery, source locators and author retry. Keep public stateless registry verification aligned with Python digest-commitment semantics, including bare SAIDs and nonbinding sequence hints, under the existing accepted-branch and witness checks.
- Resume an ACDC v2 group registry proposal from its accepted group anchor when the TEL event still awaits evidence, such as witness receipts, instead of authoring a second anchor for the same event.
- Coordinate v2 RIP/BUP proposals with exact registry linkage, full anchor seals and member consent isolated from other TEL proposals sharing an anchor. Author v2 group anchors explicitly in V2 and reuse retained approval for accepted historical anchors.
- Use v2 KERI/IPEX and v2 ACDC terminology in introduced messages, comments, tests and docs, reserving "native" for CESR-native serialization. Rename the `interop-native-registry` CI target to `interop-v2-registry`.
- Compose v2 registry inception, issuance, BUP state advances and revocation through exact witnessed acceptance, with explicit public openings or protected derived custody and thin CLI operations.
- Prepare v2 wallet Admit signatures only after explicit consent and current authenticated root truth, with thin CLI admission and exact Grant-keyed inventory/read commands.
- Add optional encrypted registry custody with protected Python-compatible operator handoff and exact event-specific opening derivation after reopen.
- Verify distinct witness receipts against an accepted event and its historical witness quorum before treating it as fully witnessed, including signatures retained through event escrows.

## 1.0.0

### Breaking API and architecture changes

- Restrict supported package entrypoints to explicit root/runtime/db and CLI
  helper surfaces; remove implementation deep-import patterns and unused exports.
- Use concrete KERIpy-shaped owners, data cues and Decks. Query records carry
  their required q body. Reactor handles protocol intake/escrows rather than
  arbitrary application callbacks; transport does not discover AgentRuntime.
- CLI and hosts share workers with elapsed completion and joined cancellation.
  Remove serial runtime pumps, finite mailbox turns, application budgets, outboxes
  and unsupported mailbox/KRAM business acknowledgements. Preserve protocol
  escrows, replay/timeliness caches, mailbox messages/cursors and real cleanup.

### Protocol and interoperability

- Support complete IPEX apply/offer-through-admit and legal spurn workflows,
  independently authenticated credential chains, nested edge operators and
  progressive multi-attribute disclosure without changing commitments or expanding
  earlier stored partial evidence.
- Support TS DI2I approved delegation chains and NOT over authenticated node
  validity and receiver-accepted issued/revoked facts. Missing, malformed, forged
  or unknown evidence cannot satisfy negation. These operators remain excluded
  from Python interop while the reference does not implement them.
- Correct v2 mailbox forwarding to carry a signed child-body digest and qualified
  nested evidence. Keep KRAM authentication distinct from downstream acceptance;
  preserve threshold-completion receipt time across dependency retry and replay.
- Derive historical witness cohorts/thresholds from accepted event ancestry.
  Keep node issuer/registry authentication independent of conversation policy,
  and publish registry state atomically through its concrete owner.
- Project DID documents from accepted state; keep actual OOBI convergence,
  complete artifact intake, transport-fallback rules and joined cleanup explicit.

### Packaging

- Preserve valid strict NodeNext declarations for LMDB 3.5.3 and the actual
  public manager, storage, host and ingress contracts.
- Installed-package qualification exercises native large-row read/reopen,
  cryptographic signing/refusal, TCP transmission/close and CLI/HTTP operation
  before installing compiler tools. The supported Node floor remains 20.3.

## 0.11.0

### Minor Changes

- 9bf68eb: Install the shared resource policy before Baser and Habery opening. Runtimes inherit the Baser policy and reject mismatched injections; pass custom policies when opening Habery. Accepted-cache accounting remains pending.
- 62218a0: Correct ACDC aggregate commitments and disclosure verification for CESR, JSON, CBOR, and MGPK. Credential issuee accessors now read the first disclosed aggregate member, so requested revocation delivery can include that recipient while compact commitments remain undisclosed.

  Aggor is now a standalone semantic primitive: kind names the serialization format, code names the digest, raw/qb64b contain the complete body, and CESR count includes its enclosure (other kinds use null). Replace Aggor.qb64g/qb2g with qb64/qb2 and serialized.length with size. Generic map/list parsing belongs to Structor or Mapper; projectStructors().aggor is replaced by projectStructors().generic containing Structors. Remove callers of parseAggor, Aggor.fromGroup, and isAggor\*Code instead of treating arbitrary generic groups as valid aggregate commitments.

- 876d24b: Expose borrowed nested-substream serialization and preserve v2 forwarding trees through exchange admission, atomic child-row replacement, escrow, durable reopen, and replay. Keep child signatures and original qualified ESSR evidence on their owning messages.
  Child serialization uses one body-and-attachment boundary, preserving admitted deep trees under the parser's default enclosure limit instead of doubling their depth.
- 6b81675: Bound transient notification signals with shared admission and prepared publication before notice writes. Signaler exposes a borrowed readonly queue of immutable pings, and injected notification services must share the Habery resource policy. Owned runtime and CLI producers release their signal credit on close.
- 5d4d21b: Serve legacy tels queries with finite, reopenable TEL replay and explicit attachment genus.
- aefb533: Name the parsed body-plus-attachments payload CesrFrame and the frame/error
  event union ParseEvent. Rename PrimitiveTuple and isPrimitiveTuple to GroupTuple
  and isGroupTuple. Update KERI reexports and consumers without changing parsing
  behavior. Consumers must migrate the old CesrFrame event type to ParseEvent;
  the CesrFrame name now denotes the payload, so no legacy alias is provided.
- 3cf3b58: Consume typed CESR attachment values directly in runtime envelopes instead of decoding their qb64 bytes again. Reuse hydrated Serders, retain role checks for caller-supplied frames, and project nonce descriptor views from existing primitive instances.

  Remove the four runtime dispatch `fromQb64bTuple` factories that existed for the duplicate decoding path. Callers can construct validated primitives and use `fromTuple`; CESR structing raw-input factories remain available.

- 294b2ae: Align typed seal fields with current KERIpy Noncer roles and add FirstSeen fixed-field records. Runtime dispatch uses the canonical FirstSeen record, and datetime consumers use Dater.dts for ISO datetime text.
- e97df52: Expose hosted DID JSON artifact construction independently and avoid generating discarded CESR replay for dynamic did.json requests.
- 29d4c4e: Move stream state directly into CesrParser and remove the unused public ParserState interface and KERI reexport. Buffering, offsets, reset, and frame completion retain their existing semantics.
- 8dac1ff: Persist immutable payload references after file and directory flushes, recover orphan files before admission, and transfer ownership without allowing stale request cleanup to delete published content.
- dc24870: Add primitive-owned raw sealed-box opening and an explicitly hosted ESSR recipient service. Accepted exchanges are checked for destination, sender, ciphertext digest, sealed-box authentication, and SCS framing before plaintext staging. Per-message and concurrency limits bound working memory; ciphertext replay evidence remains unchanged.
- 9f3b4c7: Carry reopenable ESSR payloads through exchange acceptance, escrow, and replay. Keep KERIpy-readable ciphertext evidence, publish separate authenticated plaintext references, and join cancellation cleanup through Effection operations.
- 1b232ab: Cap forwarding introduction convenience collection at a configurable 8 MiB and expose lazy introduction messages for subsequent transport adoption.
- ab1821e: Serve OOBI replies through admitted lazy Hab message sources with bounded metadata and per-message preparation.
- 2f238e9: Replace collected KEL replay cues with reopenable message sources and stream
  HTTP replies with bounded runtime-owned readers. Bound query requests and
  continuations, retaining failed deliveries for retry.
- aef51c0: Require Node 20.3 or later for generated npm packages. Node 18 is no longer supported; transport cancellation uses native AbortSignal.any.
- 96b197e: Initialize pinned sodium npm bindings with Node 18's native secure randomness when the global is absent.
  Declare Node 18.17 as the KERI/Tufa minimum required by their abort-signal composition.
- 33b1921: Enable explicit optional KRAM runtime intake with scoped ready consumption, finite pruning and exact HTTP refusal handling.
- 0e3cba8: Retain mailbox query correlations in a bounded owned CueDeck on the director's resource policy. Injected query decks must now be CueDeck instances on that same policy; selected correlations hold credit through joined reader cleanup.
- bb3ba1a: Admit pending query metadata on the Baser resource policy before normalization and witness-list copies. Keep ownership through active processing, retry and joined close; direct pending pull/push bypasses are no longer supported, while clear retains an active head.
- f515cf8: Use progressive parsing for asynchronous annotation, streaming CLI validation,
  and replay benchmarks. Bound finite annotation and benchmark input explicitly,
  preserve nested CESR/ESSR wire in annotation round trips, and own Tufa input and
  output through Effection scopes. Remove unused annotation hints and speculative
  parser-mode/partial-error benchmark flags.
- cbbca78: Add bounded payload sinks and reopenable payload references. CESR provides explicit limited collection and a bounded memory sink; KERI provides awaited file staging, promotion, reopening, and cancellation without changing existing database schemas.
- 2da7cc5: Defer query response parsing until guarded cue handling completes, stream mailbox SSE with owned readers and consumer backpressure, and bound finite document and admin response collection.
- 4740ffe: Parse HTTP and file sources progressively within Effection scopes, serialize dispatch and cue consumption with bounded admission, and reserve direct query replies by query SAID. Cancel and join request readers and release staged frame payloads when their owning scope ends.
- eb0f1f7: Route signed exchange and witness delivery through progressive CESR output.
  Preserve witness authorization headers and bound cancellable receipt reads,
  parsing each completed receipt with the progressive engine.

  Own fetched response bodies through finite Effection scopes, including late
  completion during cancellation, without accumulating completed responses in
  continuous runtime workers.

- f631dab: Add local v2 blinded registry updates with validated credential membership and a reopen-safe staged frontier.

  Repair raw/default salt initialization used by blind disclosure derivation.

- 91ad705: Receive authenticated legacy registry transaction-state notices with finite typed dependency retry.
- f0c61b9: Align the v2 registry verifier names with KERIpy: use vet and vetBinds in place of vetRegistry and vetRegistryBindings. Verification behavior and durable evidence are unchanged.
- 7c56151: Add admitted nonempty reply detection that retains its primed message through response cleanup without an extra stream or peek wrapper.
- c0e9445: Remove the synchronous CESR stream engine, feed/flush/reset API, parser event
  wrappers, unused KERI CESR re-export stubs, and atomic ESSR conversion adapter. Expose async finite parseBytes
  alongside progressive parse; use the same engine for complete KERI records and
  streamed grant-file inspection. Shorten benchmark API names to benchmarkParser,
  BenchmarkOptions, and BenchmarkResult; countFrames returns the single-run count
  directly. Preserve KERI/CESR/ACDC protocol versions.
- a581ca3: Serialize ordered transferable reply groups and reconstruct stored endpoint proofs using the actual 714 group/cigar rules.
- 634cb98: Serialize admitted frames and ESSR payload references incrementally with one explicit output genus and wire domain. Preserve transferable inner counters, reject unsafe opaque genus rewrites, and normalize detached HTTP attachments to bounded qualified text.

  Drive forwarding through Effection-owned per-frame requests with upload backpressure, finite header/error limits, and joined cancellation. Body mode streams each admitted frame and consumes no whole-stream message array.

- 17bff5b: Reject malformed attachment wrapper tails consistently. Replace the dispatch entrypoints with parseAttachmentGroup, remove parser recovery options and parser-related --compat flags, and migrate runtime callers. Opaque wire families and KERIpy filesystem compatibility remain supported.
- 8abb84a: Run dispatch and mailbox settlement as Effection operations before advancing ingress, pass the receiving mailbox identity explicitly, and cancel and join owned webhook I/O when its operation stops.
- 1d238bd: Serve ordered legacy TSN replies through their independently authenticated receiver routes and retain bounded HTTP response-pair ownership through source cleanup.
- 8108a95: Transfer witness cues to the existing delivery batch and consume borrowed emissions outside Reactor through joined cleanup. Finite wrappers return caller-owned wire snapshots capped at a local 8 MiB aggregate and captured cue-count limit; drains require the runtime source deck.
- 2a23a53: Return witness KEL query results as captured lazy messages and serve them with shared response admission, preserving selector order and per-event native preflight.

### Patch Changes

- 52c5fc9: Extract synchronous cue interpretation and admitted preparation for owned delivery handoff.
- 922fca0: Admit finite cue route metadata before endpoint capture and retain its independent owner.
- 32da1e9: Preflight bounded KEL replay bodies before materialization and reserve HTTP replay reconstruction copies.
- b48b6a2: Expose captured KEL replay metadata for retained cue admission without opening event readers.
- ac071e1: Expose canonical frozen TEL replay metadata and fixed management/credential composition to retained cue admission without opening event readers or inspecting the borrowed store. Normalize KEL capture containers so caller subclasses cannot hide retained owners.
- a315b39: Add internal atomic KRAM parent staging with scoped hydration and durable first-ready receipts.
- e159bf9: Publish mailbox bodies and ordered topic references atomically and require completed local publication before reporting stored delivery.
- 5c60ea9: Commit optional mailbox outbox publication and terminal pruning atomically.
- 2f60052: Reuse the TCP source writer for bounded output on caller-owned accepted sockets.
- 92dc56a: Bound prepared cue target wire and expose invocation-local HTTP refusal evidence for retained delivery.
- 3528804: Admit stored nested wire rows before owned native copies using the pinned NAPI binding and preserve writer or read-snapshot ownership.
- f68e650: Admit optional runtime outbox row and preparation copies before native materialization, retaining credit through joined delivery and iterator cleanup.
- ec24492: Bound stored endpoint reply bodies and retained proof rows before response reconstruction.
- 700e33c: Preflight TEL replay bodies before native copies and cap incremental stored signature retention within the existing reply owner.
- da097ae: Preserve verified JSON schema resource identities and bundled URI references across ACDC body formats, and reject stale explicit schema claims during verification.
- d85fa42: Retain canonical Compactor descendants through compaction and expansion, and support path-directed disclosure closures. Add bounded Pather resolution for the IPEX disclosure prerequisite while keeping wire path construction independent of the traversal limit.
- e326a6f: Preserve normal CESR HTTP request completion when its own teardown aborts an unread successful response.
- 1692418: Resume bounded command-local mailbox polling across endpoints and habitats so an empty earlier long poll cannot starve queued proxy replay. Keep one absolute turn budget, sequential transport, durable cursor acceptance and joined cleanup.
- 1a0bee0: Admit prospective credential state and dependency cues before proof and Broker writes.
- 649e3f9: Receive credential transaction-state notices with independent attester proof, accepted registry trust and current credential TEL/anchor correspondence; retain typed dependency retry and accepted proof ownership.
- 355b9d9: Align CESR tables with frozen KERIpy 927c0cb8: use nonce seals for v2 -N/--N,
  preserve current GramHead special metadata and widths, and read valid counter
  size rows with trailing commas. Keep historical v1 receipt and path-signature
  protocol handling explicit, without reusing their meanings in v2.

  Add qualified SealNonce records and bounded structing transport. Keep nonce
  groups out of top-level attachments and native event seals, matching the actual
  reference admission boundaries. Remove obsolete big receipt runtime dispatch.

- 1f6d190: Align Bexter and Labeler with current KERIpy text escaping so leading A and
  hyphen values survive encoding and decoding. Preserve Pather's separate path
  escape convention, and avoid expanded byte arrays when decoding large Bexters.
- d74f2ad: Retain custom runtime cue input and output through joined sink cleanup while preparing under short Reactor turns and awaiting delivery outside the guard.
- 0c3001d: Stream DID Webs CESR resolution through the shared runtime with EOF-gated document verification, bounded JSON ownership and transport-only URL fallback.
- a1930f7: Atomically retain direct query replies through HTTP and queued target cleanup.
- 0b8329a: Add bounded durable partial-factor staging and hydration while preserving sender and foreign proof ownership.
- 7ab41c1: Commit event escrow promotion and bucket changes under the same native writer as live event intake, before publishing accepted state and cues.
- 60fbf59: Separate ESSR admission refusal from verification rejection with typed recipient outcomes and explicit plaintext ownership transfer. Propagate unexpected I/O and key-store failures, classify raw sealed-box authentication narrowly, and dispose finished plaintext when handoff cleanup fails.
- 6019f5a: Preserve and independently verify exchange source seals and route-selected supplemental proofs through escrow, durable storage, and replay. Keep legacy v1 signature intake and nested IPEX guards while exposing typed route dependency escrow.
- 192ecff: Match frozen exchange proof admission and retry policy: require explicit evidence delivery, restrict new missing-state escrows, deduplicate queries, and preserve previously accepted authentication on incomplete redelivery. Clarify valid-factor results and selected supplemental ownership.
- 8ae2f98: Preserve authenticated exchange evidence across durable missing-schema escrow, absolute deadlines and scoped retries.
- 34b16fa: Admit ordered EXN missing-state query batches with CueDeck before awaited selection
  or later exchange effects. Charge metadata planning first and retain query owners
  independently of subsequent verification outcomes.
- 5d69744: Admit actual new EXN sender/proof/schema escrow cues before durable evidence and
  archive publication with CueDeck. Retain ownership through joined async cleanup
  and reject changed escrow membership before commit effects.
- 0445f70: Parse ESSR payloads as Texters using version-specific count rules, reject unsupported genus selectors without coercion, and require controller counters inside transferable signature groups. Pin generated-table verification to the KERIpy interop reference to prevent accidental codex drift.
- a885d30: Add internal finite KRAM cache pruning with atomic owned-state cleanup and safe last-participant opener removal.
- 982cbca: Hold the native writer through KEL decision and first-seen preparation, then publish accepted live state and admitted cues only after the owning commit succeeds.
- c85823b: Preserve unexpected fetch/cleanup failures and close published replies on late request cancellation.
- e67d273: Transfer generic HTTP cues to the existing bounded delivery, mailbox correlation and pending-query owners before removing the source. Run network delivery outside Reactor and preserve each earlier query's exact authorization and request-local admission failure provenance.
- 82cbfee: Select HTTP and HTTPS endpoints for mailbox SSE polling while preserving mailbox-role precedence and TCP fallback for delivery.
- 06a8ef5: Join explicit HTTP body cancellation through an earlier scope owner and propagate
  unacquired response/request cleanup failures.
- 8096e08: Prepare internal legacy TSN state replies while preserving runtime receiving guards.
- 4556201: Assemble bounded accepted registry chains inside IPEX using the shared RegistryStore facade.
- ba04ce2: Verify disclosed IPEX presentation registries against node-local proofs and the retained first KRAM receiver receipt across dependency retry.
- 805a2ae: Validate carried IPEX node and edge schemas after issuer authentication, preserving typed missing-schema dependencies.
- 7d3e95a: Add internal durable KRAM cache selection and exemption policy with safe staged reconfiguration. Intake integration remains pending.
- 75ce4b7: Retain the first trusted KRAM receiver receipt across exchange proof escrow, retry and reopen without accepting caller timestamp overrides.
- 2a14b6e: Borrow Baser's shared policy for KRAM intake and admit acknowledgement copies before allocation, retaining their credit through joined staging, consumption and acknowledgement cleanup.
- 2402367: Add internal KRAM sender normalization and signature decisions with frozen factor ordering and independent foreign evidence. Intake and threshold acceptance remain pending.
- 4ed57c9: Add guarded native pre-copy admission and explicitly scoped KRAM snapshot identity and publication facilities.
- bf17a56: Add internal KRAM source authentication decisions with last-source precedence and exact missing-state coordinates. Intake integration remains pending.
- 4708f49: Add internal KRAM replay and receiver-time plans with interoperable transaction receipts and shared exchange openers.
- d857a93: Prepare reply queries and concrete KSN key-state cues before accepted proof and state publication, preserving shared and distinct cue-deck ownership.
- 5fee3df: Admit actual legacy revocation cues before accepted TEL writes when CueDeck is injected.
- e4e8b35: Raise the finite shared default stream ceiling to eight so KLI mailbox and witness long polls leave room for ingress and delivery. The 256 MiB byte ceiling, one decryption ceiling, configured-policy refusal and joined cleanup remain unchanged.
- dcb26eb: Preserve joined mailbox SSE cleanup failures and release reader locks on every exit.
- a190518: Separate synchronous nested multisig body construction from byte parsing and wire preparation. Reuse parsed child frames without payload reads; retain bounded cancellable preparation and existing v1/v2 wire behavior.
- 7a4fe68: Add named local v2 registry creation, lookup and reopen with stored-issuer recovery, atomic alias staging and explicit backend ownership.
- 1826744: Rebuild LMDB compatibility addons with the supported NAPI path so large rows cannot invoke Node-specific V8 symbols under Deno.
- 1067f67: Allow bounded reads with the matching official native Node LMDB build while retaining Deno NAPI safety checks.
- 6455bdd: Preserve typed seal SADs in native KERI event construction and parsing, including homogeneous seal runs and current KERIpy numeric encoding. Share automatic numeric code selection through NumberPrimitive.fromNum across seal, Serder, and threshold projections. Restrict native seal lists to event fields and reject unsupported entries before they can be lost.
- 9b1972f: Verify nested v2 IPEX disclosures and independent issuer evidence before durable exchange acceptance. Preserve dependency escrow and replay, add a verified observer registry store, and separate pure body construction from cancellable byte preparation. Presentation registries remain guarded pending receiver-owned KRAM intake.
- ef4491d: Support nested v2 multisig event and reply proposals with independent child commitments, durable local approval replay, and cursor-safe exchange escrow retry.
- 9a4c726: Use Node 18-compatible promises for transport drain and joined shutdown.
- fd11844: Admit OOBI queue and multi-parent cue batches before durable fanout and completion effects.
- 7a753de: Admit prospective OOBI introduction queue cues before reply proof and durable queue writes.
- 9a86101: Admit OOBI response result cues before terminal effects and retain prospective CESR result ownership through joined stream cleanup.
- 0c5d711: Stream CESR OOBI responses through the progressive Reactor and retain durable retry ownership through joined cleanup.
- 558ed89: Add internally owned, finite designated-alias ID capture and preflight selected credential rows before copy and hydration.
- c8332a2: Parse enclosed nested messages as bounded parent-owned trees, preserving each child's body, signatures, genus, and payload resources. Dispose complete trees at ownership boundaries and reject nested runtime processing, serialization, and annotation explicitly until those consumers support their evidence.
- 7d22d5d: Select the shared TCP engine for prepared Poster targets while preserving endpoint priority, signed introductions and explicit runtime-owned reply intake.
- a9b8e3f: Separate raw CESR routing and guarded wire preparation from owned network delivery.
- 41f2961: Retain private partial-message trees with bounded wire snapshots and scoped, cancellation-safe payload hydration.
- a1fd6bb: Add a pull-based async `parse` generator that emits complete GenericGroup children before the enclosing payload finishes. Move async frame adapters to this parser, preserve selected genus and exact child bounds, and close input on cancellation or failure. Async adapters now take resource limits and cancellation instead of the obsolete framed emission option.

  Expose the scope-owned Effection adapter through the optional `cesr-ts/effection` entrypoint and optional peer dependency, keeping the CESR root import framework-neutral. Remove the obsolete KERI convenience reexport; Effection callers use the explicit integration entrypoint.

- 04d25f0: Stream ESSR Texters into bounded payload sinks with reopenable wire and decoded views, preserving v1/v2 count semantics and both encoding domains. Verify exchange payload digests incrementally before acceptance.
- c1082c4: Prepare concrete KEL clone, key-state and decision cue batches before accepted or escrow writes when shared cue admission is injected.
- 30fee1f: Add explicit public parsed registry intake with durable pre-inception escrow and independently anchored event acceptance.
- 804a053: Add a bounded, abortable TCP byte source shared by runtime transport operations.
- e38056e: Qualify invocation-local transport admission refusals and preserve foreign same-class failures through joined target attempts.
- a8b749e: Admit KEL query output before repairing delegated replay source seals.
- 4e64f9d: Add atomic queue-only query reply preparation without acquiring an HTTP response stream.
- d485e44: Make CESR frame completion independent of network chunk boundaries. Open
  attachment sets now wait for a following body, a complete enclosure, or explicit
  flush. Terminal partial attachments report shortage without emitting an
  incomplete frame; flush drains all complete frames in either emission mode.

  Remove the frameBoundaryPolicy option, policy exports, and deferred-frame
  wrapper. Update complete-record runtime consumers to finish parsing explicitly
  and keep multisig attachment sets open while appending peer signatures.

- 5ed6b87: Emit stored transferable receipts as indexed signature groups during KEL replay so current KERIpy can consume complete OOBI responses. Validate and escrow grouped replay receipts without imposing a controller signing threshold or losing following endpoint replies.
- 92aee07: Skip unrelated raw KEL data while discovering fully witnessed event tuple anchors.
- 70c5f22: Preserve exact binary pathed evidence in Baser.ptds with a byte-oriented insertion-ordered adapter.
- 1ee7ea7: Retry internal registry anchor escrows with deterministic verified sibling arbitration and stale candidate cleanup.
- 108e5fc: Expose RegBaser as the shared public registry database owner while preserving existing observer-store layout, readonly readback and verified import behavior.
- 323323d: Admit prospective registry state and dependency cues before proof and Broker writes.
- a2d0847: Add internal atomic registry inception acceptance with verified anchor discovery, durable missing-anchor staging and protected duplicate replay.
- 5efdcca: Add v2 registry presentation and vacuous updates with a borrowed Registrar facade.
- 35327b0: Advance anchored registry successors after acceptance and support validated explicit anchoring with earliest-source retention.
- 5a8fc8e: Add the public registry storage facade, local aliases, earliest anchor retention and ordered escrows while preserving old-layout readback without opening migration.
- 8fad0e9: Add internal registry update acceptance with durable ordering escrow, accepted-predecessor validation and protected replay/head state.
- b66b5c9: Share parsed registry field validation and provide the local full-seal, witnessed-KEL anchor check without changing observer verification behavior.
- 7fa2bbf: Transfer eligible Respondant source cues into retained delivery ownership before removal and run their network work outside Reactor guards.
- 4c45c77: Retain bounded cue cursors and exact failed target packets in the existing runtime delivery owner.
- c18a6a0: Replace the bespoke bulk registry import and reader API with explicit public observer intake and the existing registry store.
- a1f6a76: Retain ready KRAM delivery across failure and reopen with frozen receipt time and joined, checked acknowledgement.
- d2d6da7: Admit concrete Revery missing-signer query batches before reply proof and escrow effects, preserving ordered signature aggregation and external proof ownership.
- 42390f4: Group v2 registry services under runtime.acdc.rgy with explicit scoped ownership and real registry escrow progress.
- 50d3dc8: Activate shared byte and item admission for default runtime cues, retaining ownership through joined consumers and clearing queued owners before runtime stores close.
- 2cc6d9a: Name the existing runtime delivery owner consistently across query callers before retained cue adoption.
- 04e9923: Join runtime output cleanup before closing its backing registry stores on scope exit.
- 11ffdef: Add internal held AgentCue batch and reference admission for later producer/consumer integration.
- 705822e: Require shared ESSR decryption reservations and retain credit through joined cancellation and plaintext cleanup.
- 5e18dfa: Reserve shared runtime credit before HTTP frame preparation and retain it through joined transport cleanup, including the first asynchronous diagnostic cancellation.
- 151ee7d: Reserve shared byte credit before copying queued ingress and retain its lease through processing, retry and joined cleanup.
- d75b7ec: Share runtime copy admission across KRAM snapshot publication and scoped hydration.
- 576ccc0: Admit mailbox provider streams and native row copies with shared runtime credit; join shutdown before closing stores.
- 3021fd9: Share exact RFC3339 microsecond parsing with registry verification and allow injected clocks in UTC timestamp formatting.
- 4dce63b: Reserve shared nested exchange storage and hydration copy credit before allocation and retain it through joined cleanup.
- 1a3d433: Admit outgoing source parsers and query uploads through the runtime policy, retaining source and frame ownership through response consumption and joined cleanup.
- 894529a: Admit query wire preparation and queued request ownership through the shared runtime policy before acquiring lazy message sources.
- 4ed2f6a: Reserve shared runtime credit for lazy HTTP replay and distinguish temporary capacity refusal from configured size limits.
- e1ffd73: Share runtime stream and input-buffer admission before opening sources, retaining credit through joined cleanup.
- 95abe2f: Propagate shared transport reader cleanup failures after joined cancellation and lock release, preserving distinct primary failures.
- 935952f: Retain shared ordinary-tree admission credit across parser delivery, nested ownership, consumer disposal and joined cleanup.
- a393238: Share runtime admission with witness delivery and join TCP socket cleanup before releasing its stream and byte credit.
- e5b4705: Admit source queries and continuation signing before atomic transfer to bounded runtime delivery ownership, preserving busy heads and captured routing.
- 9d33d98: Process witness TCP input progressively under bounded connection admission, preserving refusal provenance and joined shutdown ownership.
- 06111bd: Add explicit concurrent TCP reply intake on the shared finite/source/frame writer, with directional admission and joined cancellation.
- d8f19fc: Keep one deferred TCP query reply on its accepted connection through joined output or deadline.
- db38071: Send admitted frame trees through the shared TCP writer with serializer admission and borrowed ownership.
- f171389: Return correlated immediate receipts and query replies on accepted TCP connections.
- 3013312: Route TCP-only witness inquiries through same-socket verified reply intake and lend the active runtime to Anchorer witness publication.
- 537005e: Share finite TCP witness output with a bounded pull-driven writer and joined cancellation.
- 05d7ea2: Gather and verify same-socket receipts from TCP-only witnesses, while allowing witness submission to borrow an active runtime through joined cleanup.
- 4ca288f: Join runtime-owned notification and mailbox store cleanup on acquisition failure, scope exit and explicit close, clearing temporary sidecar paths.
- 948e854: Preserve reply microseconds and add finite typed transaction-state retry batches.
- 53b75a3: Apply sender allow/deny policy and proof prerequisites before v2 non-event dispatch. Preserve query requester identity and prevent refused requests from opening HTTP mailbox responses.
- 4384ccc: Validate v2 local registry issuance against bounded, locally resolved static schemas before deriving commitments.
- 547c566: Verify supplied ACDC v2 registry chains, issuer anchors, and blinded state bindings
  with typed missing/reject outcomes and microsecond historical cutoff selection.
  Nested IPEX workflow integration remains guarded.
- 52ce32f: Admit actual legacy credential dependency and saved cues before proof, escrow or
  saved-index writes when using CueDeck. Preserve replay escrows on resource refusal
  and retain ordinary Deck capacity behavior.
- 5114c71: Transfer and preserve admitted revocation cue ownership through the verifier's existing guarded durable enqueue while leaving unrelated runtime cues available.
- a503ac8: Preserve qualified source ordinals through TEL storage and escrow, and emit TEL and credential evidence using the requested attachment genus and body version minimum.
- c71c021: Replay imported v2 JSON and native CESR events with matching attachment counters and qualified ordinals while preserving stored event bytes.
- 537485a: Make runtime registry evidence ownership explicit and close default registry/TEL stores on failed construction or scope cancellation. Injected stores remain caller-owned.
- 4318586: Admit well-known authentication HTTP lifetimes through the Habery policy before fetching. Occupied capacity preserves pending authorization; cancellation joins response cleanup before returning credit.
- 3e5bc45: Consume witness ingress progressively with per-frame emissions and shared finite input handling.

## 0.10.5

### Patch Changes

- b407ed2: Close runtime-owned mailbox response streams before the Tufa HTTP host waits for active responses to drain.

## 0.10.4

### Patch Changes

- 77561f4: Stop active mailbox stream timers before closing their backing LMDB store.

## 0.10.3

### Patch Changes

- ea53199: Expose granular runtime module subpaths so Deno consumers can preserve least-privilege imports without eagerly initializing unrelated native and host modules.

## 0.10.2

### Patch Changes

- 2a2fa28: Resolve KERI runtime CESR imports through the published `cesr-ts` dependency so consumers receive one compatible set of nominal CESR classes and types.

## 0.10.1

### Patch Changes

- e99beb0: Use pinned libsodium Argon2id for faster byte-compatible Salter derivation, wiping owned WASM buffers before release. Preserve KERIpy tier parameters and enforce its 16-byte minimum output; whole-process erasure is not claimed.
- 4a05016: Sign group endorsements with the designated local member's accepted historical contribution, preserving its current group index without asserting prior-next rotation authority. Group queries no longer request private keys belonging to remote members.
- 8f8cd83: Close Habery-owned stores when initialization fails, and close unreturned Baser,
  Keeper and Outboxer handles when their acquisition is cancelled or rejected.
  Preserve existing data and caller-provided configuration on failure.
- 9d0a824: Recognize replayed inception events after rotation using the accepted sequence-zero KEL digest. Preserve historical signature verification and conflicting-inception escrow behavior.
- 4c69e12: Add opt-in durable remote mailbox admission for managed SDK consumers. Store exact inbound bytes and source cursors atomically, replay retained batches after reopen, and require explicit durable disposition rather than interpreting parser return as application completion. Preserve legacy polling as the default and bound retained data with fail-closed capacity limits.
- 09848ec: Map group rotation signatures to their prior next-key commitments independently of current member order. Use current-only signatures for newly added keys and non-rotation events so threshold recovery can replace an unavailable member without weakening either acceptance threshold.
- fdde61b: Size LMDB mappings from explicit options, KERIpy-compatible environment variables, and existing database metadata.
- 8b4adce: Authenticate mailbox queries against the recipient's current signing threshold before streaming private messages. Reject foreign requester identities, forged signature material, insufficient or duplicate signature indices, and old-key queries after rotation while preserving public KEL query behavior.

  Recheck each exact HTTP mailbox request before correlating stream cues, returning 403 for invalid or currently unverifiable requests so an older cue cannot authorize different attachments.

- 7a16330: Project weighted DID Webs thresholds as recursive `ConditionalProof2022` verification methods.
- 29366fb: Load persisted remote key state before classifying incoming events as unknown. Observers can accept valid rotations immediately after restart without an unrelated query first warming their key-state cache.
- 16dbf0b: Publish the KERI database and protocol runtime surfaces and Tufa host embedding APIs required by downstream services.
- ea0d325: Close an unreturned Reger when opening fails or is cancelled, and await its cleanup before the factory settles. Successfully returned registries remain caller-owned.
- 6b75316: Expose signed witness key-state replies at GET /ksn. Require the selected witness destination and fully witnessed accepted state before serving the existing KERI reply encoding.

## 0.10.0

### Minor Changes

- 1c31b6e: Use new lifecycle context helpers for managing Habery, Regery, Hab, Runtime, and other objects CLI commands depend on'
- 85d5a53: Clean up mailbox and witness CLI and workflow architectural layering.

### Patch Changes

- de60f83: Pin the Deno LMDB import to `lmdb@3.5.3` so local and CI Deno runtimes use the cleanup-hook-safe native package.
- d1ebfb6: Refactored the CLI layer to use a unified dispatch function, registerDispatchedCommand, for consistency of approach and style.
- 1f14f5c: Fixed the build process to use explicit public package boundaries and upgraded libsodium-wrappers to 0.8.4

## 0.9.1

### Patch Changes

- 961ddd7: Align did:webs keri.cesr generation with the Python did-webs-resolver artifact shape so controller KEL replay is emitted once before endpoint and designated-alias material.

## 0.9.0

### Minor Changes

- Add did:webs and did:keri resolver support, DID Webs artifact generation,
  active designated-alias ACDC projection, and designated-alias binding.
- 888bd90: Rename IPEX and multisig runtime CLI controls to `--approval-timeout`, `--poll-turns`, and `--poll-budget-ms`, and validate those values before command runtime startup.
- 888bd90: Add KERIpy-compatible attachment counter profiles, group habitat lifecycle helpers, multisig-aware delegation and credential presentation support, and CESR HTTP/OOBI interop fixes.

### Patch Changes

- Add documentation for IPEX and VC features.
- 888bd90: Remove OOBI URL-derived endpoint hint persistence and reject missing Tufa startup endpoint config instead of synthesizing `/loc/scheme` or `/end/role/add` state.
- 888bd90: Add explicit multisig mailbox authorization support through `tufa mailbox add --multisig-mode` and share the group endpoint-role proposal path with `tufa ends add` and `tufa multisig rpy`.

## 0.8.0

### Minor Changes

- 6286759: Release the ACDC/TEL/IPEX implementation as v0.8.0 across Tufa, CESR, and
  KERI packages, including the end-to-end issuer, holder, verifier, KERIpy
  interop, credential-chain, revocation, and saidification workflows.

### Patch Changes

- b7fb4e0: Add registry-backed VC and IPEX CLI operations for schema import, registry
  management, credential create/list/export/import/revoke, and single-sig
  grant/admit artifact workflows.
- fd9dabd: Add registry and credential issuance orchestration for registry-backed ACDCs,
  including `Regery`, `Registry`, `Registrar`, `Credentialer`, credential
  serialization helpers, and a verifier-index-backed credential wallet surface.
- 9bd9030: Fix ACDC credential presentation proof serialization for KLI-issued
  credentials, add a separate Sally-style `tufa hook demo` webhook target, and
  cover KLI issuer -> Tufa holder -> Tufa verifier interop through the public
  CLI workflow.
- b0db7b1: Add KLI-holder and mixed KLI/Tufa credential-chain interop support, including
  bounded `tufa ipex poll` mailbox processing, KERIpy-compatible forwarded ACDC
  support payload handling, bidirectional revocation propagation, and I2I/NI2I
  mixed-chain verifier gates with a KERIpy IPEX message-length preflight for the
  known local `serializeMessage` quadlet-alignment bug.
- 1f82a5d: Add KERIpy-shaped multisig EXN coordination for registry inception, issue,
  revoke, replies, and wrapped IPEX proposals, including runtime registration,
  lead election, and `ipex join --auto` approval support.
- 053c1fa: Add KERIpy-parity ACDC v2 messaging builders for registry, map, attribute,
  aggregate, and section messages, and align CESR-native mapper/string and direct
  native-serder hydration behavior with KERIpy vectors.
- b9abf12: Add the ACDC/VDR foundation: credential mailbox routing, IPEX route handlers,
  schema data OOBI resolution and hosting, parser VDR dispatch seams, and the
  KERIpy-shaped Reger storage owner.
- 580bf65: Add a Sally-like verifier agent with durable verifier cue storage, grant-driven
  presentation processing, revocation webhook handling, schema-validator config
  support, and the `tufa verifier run` command.
- f52dd7e: Add the registry-backed TEL and ACDC verifier core with KERIpy-compatible TEL
  state transitions, verifier save indexes, missing registry/schema/chain
  escrows, chain operator defaults, and schema payload validation.
- 205a9e9: Persist verifier revocation acknowledgements separately from issuance
  acknowledgements and rescan saved TEL state so `tufa verifier run --once`
  emits revocation webhooks correctly after credential imports in prior CLI
  processes.
- 9bd9030: Add a KLI-compatible `tufa saidify` command for in-place JSON SAD
  saidification, including schema `$id` support and KLI output parity coverage.

## 0.7.0

### Minor Changes

- Align KERI and Tufa with the 0.7.0 release train after the CESR CLI break so generated npm artifacts depend on the 0.7.0 package line.

### Patch Changes

- 87940ec: Move KERI npm build, LMDB setup discovery, version generation, and
  installed-artifact checks into checked shared scripts.
- 87940ec: Harden the `keri-ts` npm artifact by deriving DNT export targets from the
  generated package output and smoke-checking packed and installed package paths.
- 87940ec: Honor temp keeper derivation during habitat inception and add KERI test lane
  timing output for easier test-speed regression tracking.
- 1c4fb92: Add injectable runtime clock, HTTP, and mailbox polling seams so runtime tests
  can exercise protocol behavior without repeated real sockets and sleeps. Convert
  mailbox poller, mailbox admin, and witness runtime coverage to cheaper
  fixtures while preserving representative live transport tests.

## 0.6.0

### Minor Changes

- Complete delegation communication support for interop release readiness, including notification-backed delegation flows, mailbox/reply processing fixes, and npm artifact build validation needed for staged publication.

## 0.5.0

### Minor Changes

- b5a93cb: Finished init and incept support

## 0.4.0

### Minor Changes

- DB layer impl buildout with tests and --loglevel for logs

## 0.3.1

### Patch Changes

- Colored CESR!

## 0.3.0

### Minor Changes

- Finish CESR 1.0/2.0 feature parity with KERIpy and add tests

## 0.2.3

### Patch Changes

- Added new version release strategy and drift check to keep it in sync with
  cesr-ts
