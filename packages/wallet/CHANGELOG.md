# @keri-ts/wallet

## 2.3.0

### Minor Changes

- 9e68e7b: A group issuer and a group holder share a blinded registry the way an individual does, and each member ends with the registry
  root.

  - The member that proposes the group's Grant runs the key exchange. There is no election, and no `coordinator` or `custodian`
    option any more, neither in the API nor in `tufa ipex`.
  - A member signs nothing without its host's call. `groupRoundProposals` lists the key exchange query or reply and the registry
    update of a Grant that wait for it, also those the
    member made itself, and `approveGroupRoundProposal` signs one of them. An update is signed only if it says
    what the group approved. `tufa ipex` approves them for the Grant its command was run for.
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
  - A member sends its own key state ahead of its group messages, so a member that missed its rotation takes them.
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
- 64fcbc4: `tufa ipex issue` stores the derivation coordinates of a blinded registry update in the wallet before it anchors the
  update. A command that timed out or was interrupted after the anchor left them out of the wallet, and the issued
  credential could not be disclosed from it. The wallet package exports `WalletDerivedUpdates`, the store a host passes to
  its runtime as `operationStores.derived`.
- 8905e95: No background loop rests on the clock. A worker runs when something it waits for arrives or comes due, takes its next
  packet as soon as it is done with the last, and never runs otherwise.

  - `DoerPacing`, `OWNER_PACING`, `OWNER_TOCK_MS`, `KEL_PUBLISHER_PACING` and `KEL_PUBLISHER_TOCK_MS` are removed.
  - The runtime options and properties `ownerPacing`, `publisherPacing`, `protocolPacing` and `pollerPacing` are removed,
    also from the `runtime` option of `openWebWallet`. Nothing replaces them: an idle runtime runs nothing that could be
    slowed down.
  - `workerDo(input, clock, pass)` and `kelPublisherDo(publisher, clock)` take no `tockMs`, and neither do the `...Do` methods
    of the runtime's components.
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

### Patch Changes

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
- Updated dependencies [7d70e4e]
- Updated dependencies [d0df01a]
- Updated dependencies [243235e]
- Updated dependencies [8d62f57]
- Updated dependencies [184f88c]
- Updated dependencies [a1d87da]
- Updated dependencies [3fe8233]
- Updated dependencies [9e68e7b]
- Updated dependencies [1574991]
- Updated dependencies [c1afc7f]
- Updated dependencies [c6aef3a]
- Updated dependencies [680e8aa]
- Updated dependencies [282afc5]
- Updated dependencies [06442b7]
- Updated dependencies [8905e95]
- Updated dependencies [43698f4]
- Updated dependencies [64fcbc4]
- Updated dependencies [ff36070]
- Updated dependencies [9549b3f]
- Updated dependencies [2c89750]
- Updated dependencies [ee938c0]
- Updated dependencies [2ec2bf7]
- Updated dependencies [a4922f2]
- Updated dependencies [5ada5c5]
- Updated dependencies [a2d0d72]
  - keri-ts@2.3.0
  - cesr-ts@2.3.0

## 2.2.11

### Patch Changes

- Updated dependencies [42f0d38]
- Updated dependencies [e6a6435]
- Updated dependencies [707db66]
- Updated dependencies [89d38dc]
  - keri-ts@2.2.11

## 2.2.10

### Patch Changes

- Updated dependencies [608da49]
  - keri-ts@2.2.10

## 2.2.9

### Patch Changes

- Updated dependencies [7e33fd8]
  - keri-ts@2.2.9

## 2.2.8

### Patch Changes

- Updated dependencies [8c347b8]
  - keri-ts@2.2.8

## 2.2.7

### Patch Changes

- 959fbe5: Creating a store now makes all of its named tables in one write transaction instead of one synced commit per table. A fresh agent keystore and runtime drop from 191 synced commits to 24, and reopening drops from 173 clean commits to 6. A crash during first creation leaves a store with all of its tables or none, and the next open completes it. Key creation and other data writes are unchanged.
- Updated dependencies [2e403e5]
- Updated dependencies [702813f]
- Updated dependencies [028028d]
- Updated dependencies [959fbe5]
  - keri-ts@2.2.7

## 2.2.6

### Patch Changes

- Updated dependencies [1313114]
- Updated dependencies [611daf2]
- Updated dependencies [ae89408]
- Updated dependencies [1645497]
- Updated dependencies [d1fd9b2]
- Updated dependencies [b6667c1]
  - keri-ts@2.2.6

## 2.2.5

### Patch Changes

- 597a130: A group IPEX contribution that the member's own KRAM refuses no longer stalls until timeout. Consent calls
  (`proposeGroupIpex`, `approveGroupIpex`) throw `KramRefusedError`, a group IPEX operation whose collection is refused
  ends `expired` with the KRAM reason and deadline, and `waitForGroupIpex` settles on it.
- 9cea907: A local group's stored members now follow every accepted establishment event, whoever proposed it and however late its last signature arrives. A proposer whose own signature cannot complete a rotation (a weight-0 member) used to keep naming the old members until the store reopened, so group messages, IPEX traffic, credential copies and registry root copies went to the old member and not the new one. The runtime's Counselor now aligns each local group's members with its latest accepted establishment event on its pass (`Habery.alignGroupMembers`, the one writer of a group's member lists after its record is created), waits without writing anything while a member's KEL is missing, and the root replicator's sweep re-derives a group whose stored members changed, so new members are owed their registry root copies even when the establishment event did not change. The recorded local member is never changed by this; `replaceGroupMember` stays the explicit call. `settleProposedRotation` and `ProposedRotation` are removed, `Habery.recoverAcceptedGroupMembers` becomes `alignGroupMembers`, and `commitAcceptedGroupMembers` and the public `commitGroupHabMembers` are gone: members come from accepted state only. The wallet's `groups.rotate` no longer settles members itself.
- e50c77d: A remote message that this receiver's KRAM refuses after its sender authenticated now reaches the application. `Kramer.intake` publishes a `kramRefused` cue (`KramRefusedCue`: `said`, `sender`, `ilk`, `route`, `reason`, `stamp`, and `deadline` and `xid` when they exist) for the reasons `timeliness`, `lifetime` and `unknownThread`, which KRAM decides only after a signature or anchored seal verified. `processCuesOnce` pushes it to the new `AgentRuntime.changes` sink as a `KramRefusedChange`, so the host's `ChangeSink` or the Signaler (topic `/workflow/kramRefused`, collapsed per SAID) receives it. `ChangeSink.push` now takes a `RuntimeChange`, either a `WorkflowChange` or a `KramRefusedChange`, and the wallet's sink forwards both. `timestamp`, `replay` and `authentication` refusals and local envelopes publish nothing; the cue is transient, with no durable record. `isKramLateReason`, `KramLateReason` and `kramExchangeId` live beside `KramRefusalReason`, and the generic ingress 422 uses the shared predicate.
- 6bb21ba: A real fault in a runtime loop now ends `runAgentRuntime` instead of being swallowed. The operation owners' loop, the KEL publisher loop and the Counselor's forwarding of completed group events caught every error: the owner loop counted it in `operations.health` and kept running, the publisher counted it in `publisher.health`, and the Counselor turned it into a `failed` forward to every member and retried it up to eight times. No remote, network or validation outcome reaches those places (a failed post, delivery or member forward is already a typed `failed` result below them), so what they caught was store errors and corrupt state; they now catch nothing. Halting the runtime is not a fault and stays clean.

  A local group whose record names a member habitat the store does not hold now throws the new `MissingDurableStateError` (a `DatabaseError`) from `localGroupMember`, instead of a `ValidationError`; a prefix that is not a local group still throws `ValidationError`. A peer's Grant whose disclosed credential names a registry that is not a canonical SAID no longer throws out of the holder's resumable-Grant sweep and `pendingIssuanceGrants`: `Manager.hasRegistryRoot` answers `false` and `Manager.getRegistryRoot` `null` for a key that is not canonical, and only `putRegistryRoot` refuses one. The Unblind owner no longer reprocesses held queries for a habitat that cannot sign when the loop asks whether it has work, which could throw `SignerNotHeldError` out of the loop.

  Breaking changes: `RuntimeOperations.health`, `OwnerHealth` and `OwnerFault` are removed, and so is `KelPublisher.health`. `localGroupMember` throws `MissingDurableStateError` for a group whose local member is missing. The web wallet's `health()` no longer reports `faulted`; a loop fault ends the runtime, which `health()` reports as `stopped` with the fault as `cause`.

- 0d7b71b: Retry a failed browser persistence write before latching. `PersistenceQueue` retries a failed task in place on a short
  fixed schedule (`PERSISTENCE_RETRY_DELAYS`, about half a second), holding the head of the queue so no later commit
  overtakes it, and latches only when every attempt fails. A latched queue now reports `PersistenceLatchedError` (cause:
  the original failure) from commits, `flushed()` and `close`. `queue.read(task)` runs a task in queue order and returns
  its result; a throwing read rejects only its caller with `PersistenceReadError` and never latches. `queue.status()`
  reports `healthy`, `retrying` or `latched` (`PersistenceStatus`). The web wallet exposes them as
  `persistenceStatus()` and `readPersisted(task)`.
- 0d9191e: Recover a browser wallet in one call. `recoverWebWallet(wallet, { open, group?, attempts? })` closes the given
  handle (a latched or closed one included), opens the wallet again with `open`, retrying a failed open up to
  `attempts` times (default 3), and returns a new `WebWallet` holding the durable prefix. With `group` and no local
  record of that group, it resolves the co-members' OOBIs and calls `groups.rejoin`; otherwise `skipped` says why no
  rejoin ran (`no-group`, `group-recorded`, or `member-missing` for a wiped store, where the host re-adopts its member
  and rejoins itself). A reopen that fails every attempt throws `WalletRecoveryError` with the last failure as its
  cause. `readPersisted` on a closed or stopped wallet now rejects with `WalletStoppedError` instead of running.
- 250cd4f: Rejoin a group after a lost store. `rejoinGroup(deps, { oobi, group, member, alias, timeoutMs })` resolves the
  group's OOBI, waits for its accepted key state and records the group with `joinGroupHab`, reading the signing and
  rotation members from that accepted state only. Remote outcomes are values: `joined`, `not-member`, `oobi-failed`
  and `timed-out` (with what it was still waiting for); only `joined` writes. A record already naming the member is
  returned as `joined` without I/O; one naming another member is refused in favour of `replaceGroupMember`. The web
  wallet exposes it as `groups.rejoin(options)`. Credentials, registry state and exchanges are not restored by it.
- 5a79358: `retireIdentifier(runtime, pre)` retires a local, non-group identifier from a running agent. It calls `Habery.retireHab`, then releases the held signers of the identifier's current keys, deletes its mailbox poll cursors (`tops.`) and KEL publisher rows (`kpub.`), and prompts the mailbox poller and the KEL publisher, so its poll workers halt on the next tock and leave no signer condition. It returns a `RetiredIdentifier` naming the prefix, the name, the released public keys and the mailbox endpoints whose workers stop. Before any write it refuses what `retireHab` refuses and, in addition, a registry issuer, an identifier with a pending delegated event or pinned as a delegation proxy, the habitat of a live issuance or Unblind, the source of a queued Poster event, the signer of a queued query and the querier's configured signer. `retireIdentifierRefusal(runtime, pre)` returns that reason without throwing, and `Habery.retireRefusal(pre)` does the same for the store-level refusals. Everything reply acceptance and replay protection need stays: the KEL, key state, every accepted reply, transaction-state notices, KRAM rows, exchanges and credentials.

  `replaceGroupMember` now retires the replaced member by default. When the runtime still needs it, the replacement succeeds and the old member is kept; the new `previousMember` field of `ReplacedGroupMember` says `retired` or `kept` with the reason. `keepPrevious: true` keeps it. `Manager.release` returns the public keys whose held signers it dropped. A mailbox poll that ends after its subject was retired no longer writes a cursor back.

  `@keri-ts/wallet`: `identifiers.retire(pre)` retires a single-signature identifier, and `groups.replaceMember` takes `keepPrevious` (its options are now the named `ReplaceMemberOptions`) and returns the old member's outcome.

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

- e3f63d4: The wallet now tracks an issuance in flight as plain data (the identifier, the credential and its registry) instead of
  a stored function. One function, `recordFinished`, records it in the inventory from that record when the change sink
  sees the issuance finish or a registry root arrive, and the single-signature path, the group path and
  `credentials.rebuild()` share one recording step. The unused `IssuanceRecorder` type is no longer exported.
- Updated dependencies [99c3866]
- Updated dependencies [d25473f]
- Updated dependencies [fa7cf41]
- Updated dependencies [a0a38f2]
- Updated dependencies [a7a6a70]
- Updated dependencies [16b4b0b]
- Updated dependencies [ef7a960]
- Updated dependencies [597a130]
- Updated dependencies [59a5462]
- Updated dependencies [b92b5f4]
- Updated dependencies [9cea907]
- Updated dependencies [979f05b]
- Updated dependencies [28eefde]
- Updated dependencies [d97fb7d]
- Updated dependencies [e50c77d]
- Updated dependencies [0dc3b5e]
- Updated dependencies [6bb21ba]
- Updated dependencies [8991821]
- Updated dependencies [0d7b71b]
- Updated dependencies [5376227]
- Updated dependencies [250cd4f]
- Updated dependencies [77865d3]
- Updated dependencies [f516489]
- Updated dependencies [76cfbba]
- Updated dependencies [886f2a5]
- Updated dependencies [2b4d8eb]
- Updated dependencies [f89b27c]
- Updated dependencies [edda12e]
- Updated dependencies [5a79358]
- Updated dependencies [d64e69e]
- Updated dependencies [00bed9a]
- Updated dependencies [fa60668]
- Updated dependencies [b23407f]
- Updated dependencies [102dfe0]
  - keri-ts@2.2.5

## 2.2.4

### Patch Changes

- Updated dependencies [7849724]
  - keri-ts@2.2.4

## 2.2.3

### Patch Changes

- 01e4591: `Habery.joinGroupHab` now replaces a group habitat's recorded local member when the group has accepted key state, the recorded member is in neither its signing nor rotation members, and the new member is in one of them. It refuses otherwise, including while the group has no accepted state. It creates no event, drops the root-copy rows addressed to the old member, and a rejoin keeps the record's `sid` and `watchers`. `replaceGroupMember(runtime, input)` (wallet: `groups.replaceMember`) does the same and ends the live issuance and Unblind operations bound to the old member with a reason.

## 2.2.2

### Patch Changes

- 7ed9235: A receipt for a group this runtime is a member of, or for a controller with no end role to send to, is no longer attempted (and logged as "No end roles for ..." on every event); the responder decides there is nothing to send. `settleProposedRotation` takes a named `ProposedRotation` (route, event, smids, rmids) instead of a whole `GroupEventResult`. The live, ended and settled operation tables of the issuance and Unblind owners are private; read them through `liveOf`, `endedOf` and `settledOf`. `pendingApplies` and the wallet's `credentials.applies` can list answered Applies too (`includeAnswered`; each entry has a `state` and the `answer` that closed it), and `agreeFor` / `credentials.agreeFor` read the Agree that answers an Offer.
- 5480120: Constructing any `AppError`, `ValidationError` or other keri-ts error threw a `TypeError` in a browser bundle. `AppError` (and cesr-ts's `ParserError`) set their name from `new.target.name`, which the npm build rewrites into a call that needs `_dnt.polyfills.js`, and the browser entries never load it, so a routine error stopped the runtime that raised it. Every error class now names itself with a string literal, which also survives a minifier that mangles class names. The browser bundle gate now fails if anything a browser entry reaches contains the `import-meta-ponyfill` call.
- e0157cd: A group sends an Apply, Offer, Agree or Spurn through `proposeGroupNegotiation` (named `GroupNegotiationInput`), the same consent path as `proposeGroupPresentation` and `proposeGroupAdmit`; an exchange that requires anchoring is refused for a group. The wallet's group `credentials.present` now honours `verb` for all five and no longer substitutes a Grant for an Offer. `pendingApplies` lists the accepted, unanswered Applies addressed to a local identifier, and the wallet exposes it as `credentials.applies` beside `credentials.pinSchema`, which keeps schema bytes it was handed. The runtime already creates a group identifier's DH owner when its first message arrives, so no `ipex.dhke(group)` call is needed first; `group-admit.test.ts` no longer makes one. A group Grant that answers an Apply is pinned in `erpy` like any answer; the test covers it.
- 04aa467: A host can supply held signers when it opens a Habery or a web wallet. `HaberyArgs.heldSigners` (type `HeldSigners`, a list of `Signer`s) is applied with `Manager.hold` as `openHabery` builds the Manager, before the Habery is returned, so the first mailbox poll of an identifier whose keys the host keeps (`makeSignedHab`) is signed; every opener built on `openHabery`, including `createHabery`, takes it, and `openWebWallet` forwards its own `heldSigners` option. Before, `openWebWallet` started its runtime before returning the wallet, leaving no moment for a host to hold a signer first. Held signers are still not stored: pass them at every open.
- c887111: One Habery can now run both sides of one issuance Grant, as a host with two tenants needs: a member of the issuing group and a member of the receiving group, or an issuer and a holder. The issuance owner keys its live and ended operations by the Grant and the party (`partyKey`, `liveOf`, `endedOf`); `issuanceStatus`, `waitForIssuance` and `abandonIssuance` take an optional `IssuanceParty` (`{ role }`), and a Habery that holds both answers for the issuer and says so in the status `role`. A side of a Grant is finished (`partyComplete`) when its own exchange has retained its root, not when the shared Grant is accepted. An outbox message for a recipient held in the same Habery goes through the reactor in process, and a local group's members that are not held there are still delivered to. The DH and Unblind query receiver hands a query to every local party of the transaction, and a holder in the issuer's Habery finishes against the Grant the issuer already accepted. Unblind has the same one-operation-per-Grant keying and is not yet changed.
- bee9c32: Two fixes for a custodial host that keeps many identifiers in one Habery.

  A signer the host releases (`Manager.release()`) no longer ends a running runtime. The mailbox poll for an identifier whose key is not held, and any other background loop that needs one, hit `Missing prikey in db for pubkey=...` and the runtime task failed, as did restarting while the signer was released. The error is now a typed `SignerNotHeldError` (same message, with the public key). The mailbox poller ends such a poll as a new `unsignable` outcome and waits; every runtime loop (queries, Poster, cues, escrows, OOBI, authentication, signals, delegation, Counselor, KEL publisher, operation owners) restarts after one. Each waiting loop is listed in `runtime.signerConditions` (`SignerCondition`: loop, missing public key, since) and the wallet's `health()` reports `signer-unavailable` with that list. `Manager.hold()` now notifies `Manager.onHold` listeners, and the runtime uses it to resume the waiting loops at once.

  Several local identifiers may now advertise one ingress URL. A POST to the shared path used to answer 409 `Ambiguous hosted endpoint path` and a custodial host needed the `hostedPrefixes: []` policy to work. The handler now picks among the identifiers sharing the longest matching path by the request's `CESR-DESTINATION` (`resolveHostedEndpointPath` takes it as an optional argument); a request with no destination, or one naming none of them, still answers 409. Per-identifier paths are unchanged.

- 9264cc1: A discloser's Unblind no longer drops a verifier's query as invalid when the issuer's KEL here has not reached the event anchoring a registry update: the query is held in `heldu`, the issuer's KEL is asked for through the ordinary query cue, and the query is answered when the event arrives (at the Grant deadline an unanswered one ends with a reason naming the missing anchor). A discloser whose presentation closed before it was asked ends its Unblind with the new non-failure state `unneeded` (`answerUnblind` returns at once with it). The refusal to Spurn a Grant that answers an Apply or Agree is kept, because KERIpy forbids it in both construction and verification, and now says what to do instead; the wallet library guide is corrected accordingly.

  The wallet's group `credentials.unblind` now reads and waits as the group's actual party (a discloser no longer reads as a requester), and a discloser with nothing begun reads `interrupted` instead of throwing, so its `answerUnblind` starts.

- 3223aed: One Habery can now hold both the discloser and the disclosee of a presentation and run both sides of its Unblind: live and settled operations are keyed by the Grant and the party (`unblindingKey`, `liveOf`, `settledOf`), `unblindingStatus`, `waitForUnblinding` and `abandonUnblinding` take an optional `UnblindingParty`, and a recipient held in the same Habery takes the bytes in process (new optional `reactor` dependency). The DH and Unblind query receiver hands a query between two local parties to both. `requestUnblind` after the verifier has answered the presentation throws the typed `PresentationClosedError` (an Admit or Spurn ends the discloser's authority; request the Unblind first). A refusal for an update that cannot be opened now says why (a random blinder cannot be derived from the registry root). A rotation proposal is taken on receipt only when it also names the group's current rotation members (`rmids`), not only its signing members.

## 2.2.1

### Patch Changes

- df59ad5: Group workflows that send a wrapper to every other signing member no longer fail on the first member that cannot be reached, after the event is already accepted locally. `publishProposal`, `approveGroupProposal`, `publishAcdcV2Registry`, `proposeRegistryEvent`, the legacy registry and credential proposals and the group endpoint role deliver to each member independently and report `members` (`GroupDelivery`: `delivered` with its destinations, or `failed` with the transport's reason) in their result, so the Counselor always starts and a caller can send a failed wrapper again; `Poster.canReach` still refuses an inception up front. The wallet's group event outcomes and `proposeMailbox` carry `members`, and Tufa prints them. Group issuance no longer sends its traffic to a member held in the same Habery.
- 22a06d8: A member that holds only the mailbox-delivered proposal of a fresh group DH issuance can now consent to it from the wallet. `groupIpexProposals` no longer lists a fresh issuance Grant (a Grant whose origin its own group issues, disclosed without registry proof), so `proposals.approve` takes the issuance call instead of the group IPEX one, and the two lists agree. `proposals.approve` returns `{ outcome: "refused", reason }` for an IPEX or issuance proposal the library will not approve yet, instead of throwing. A group member that approved a registry update now records the issued credential: `RegistryCustody.issuedOpening` derives the opening of the update that issued it. A non-elected member whose witness receipt fetch answers with a reply it cannot parse submits at its next attempt instead of after the 60 s grace. "ACDC v2 group graph is false or unresolved" now names each node's verdict and reason, and `authenticateIpexNode` rejections carry a reason.

## 2.2.0

### Minor Changes

- 9bc1f81: Closes the last CLI-only group behaviour and the gaps left by the group issuance work.

  - A group custodian is told from a member that was sent a root copy by what the stores hold: `deriveGroupCustody(deps, hab, grant)` now takes the Grant and returns null when a `/registry/root` copy was sent to the local member for a disclosed registry, so a member holding a copy of a still-pending Grant is never adopted as the custodian.
  - The issuance owner scans for resumable Grants every `ISSUANCE_SWEEP_MS` (5 s) instead of once, so a custodian that reloaded while its registry update awaited the other members resumes when the update is accepted.
  - Delivery goes through one outbox with retry for every owner (`DeliveryOutbox`). Presentation and Unblind deliveries, single and group, keep the signed bytes on a failure and retry them with a doubling delay until the Grant's deadline, like issuance. `PresentOptions`, the `maxAttempts` option of `present`, `PRESENTATION_RETRY_MS` and `PRESENTATION_MAX_ATTEMPTS` are removed; an exchange with no deadline ends `failed` after `PRESENTATION_RETRY_BOUND_MS` (10 minutes) of failures. The wallet's `present` and `requestProof` lose `maxAttempts` too.
  - A group presents with a presentation registry through the library: `proposeGroupPresentation` accepts `presentationRegistry`, proposes the registry update, and the group IPEX owner signs the member's contribution to the Grant once the group has accepted the update (`proposeGroupIpexAfter`, `GroupIpexPrerequisite`, phase `awaitingRegistryUpdate`). The other members approve the update with `approveGroupProposal` and the Grant with `approveGroupIpex`.
  - The exact-file group presentation moves into the runtime: `preparePresentationFile`, `resumePresentationFile` and `deliverPreparedGrant` hold every check of what a file may change, and the elected lead's delivery is a presentation operation with the same retry. `tufa ipex` for these files only reads and writes them; `preparePresentationGrant` and `resumePresentationGrant` are removed with no replacement.

- 1f09ff2: Group DH issuance takes plain signatures and derives what it can. The group is derived from the Grant, the proposal or the credential's registry instead of being passed as a selection: `prepareGroupIssuance(ops, draft, coordinator?)`, the new `proposeGroupIssuance(ops, draft, options?)` (prepare, then the custodian's own approval in one consent), `approveGroupIssuance(ops, grant, options?)` (an issuer member's consent, replacing `beginGroupIssuance`), `approveGroupIssuanceExchange(ops, grant, coordinator?)`, `followGroupIssuanceProof(ops, grant, options?)` and `groupIssuanceProof(ops, grant)`. `groupIssuanceElection(ops, group, coordinator?)` is a pure read of the custodian a coordinator elects and whether the local member is it. The coordinator is an optional pin that defaults to the group's latest establishment event, and the custodian is always the election's: `--custodian` on `tufa ipex` is optional and only asserts it, and `--coordinator` is optional. `approveGroupIssuance` also refuses a proposal the elected custodian did not sign, so an election disagreement fails at consent instead of stalling DH. `GroupIssuanceSelection`, `BeginGroupIssuanceInput`, `beginGroupIssuance` and `GroupBegin` are removed with no replacement; `GroupIssuance` is built from a `GroupParty`, and `deriveGroupCustody` returns a `GroupElection`. The wallet's group `issue`, `proposals.approve`, `receive` and `unblind` call the new functions. keri-ts `AGENTS.md` gains the plain-signature and composition rules.
- 9f746c5: Add `openWebWallet` to `@keri-ts/wallet/web`: the browser composition root. It takes the single-writer store lock, opens one IndexedDB opener and a Habery that must be encrypted, runs the agent runtime behind the output barrier, requests persistent storage, and exposes `health()` and an ordered `close()`. After a latched persistence failure, `close()` then `openWebWallet()` again recovers the last durable state.
- 1fc0dcf: The remaining owner functions take plain signatures and derive the identifier from the Grant. Single-signature issuance: `prepareIssuanceGrant(ops, draft)` (the issuer is the credential registry's identifier), `beginIssuance(ops, grant, auths?)`, the new `proposeIssuance(ops, draft, auths?)` (prepare, then begin) and `approveIssuanceExchange(ops, grant)`; `BeginIssuanceInput` is removed, and `GrantDraft` and `PreparedGrant` name the draft and the prepared Grant. `admitIssuance(deps, grant, options?)` derives the holder from the Grant (`AdmitOptions`), `IssuanceAdmit` carries the sending holder, and `deliverIssuanceAdmit(delivery, admitted)` no longer takes a habitat. `receiveIssuance` and `admitAndDeliver` lose their `hab` input. Unblind: `requestUnblind(ops, grant, options?)` and `answerUnblind(ops, grant, options)` derive the party (the Grant's recipient, or its sender for an answer) and take `UnblindingOptions` (`states`, `proposer`); `UnblindingRequest` is removed. Group IPEX: `approveGroupIpex(ops, said, options?)`, and `GroupIpexProposalInput`, `GroupAdmitInput`, `GroupAdmitBegun` and `GroupIpexApproveOptions` name what the functions take. The status and wait functions of the issuance, group IPEX, presentation and Unblind owners take the owner itself instead of a `Pick` of it, `PresentationOptions` is an interface, and the multisig builders and the Multiplexor take named option types. `grantTransactionId` is the one definition of a Grant's DH transaction id.
- 403dc98: Every runtime of a writable Habery now composes the per-identifier DH and Unblind owners (`runtime.ipex`), the operation owners (`runtime.operations`) and, unless `registryRoots: "refuse"`, the root replicator, with no option; a read-only Habery has `ipex === null`. `ipexOwners`, `ipexAuxiliary`, `AgentRuntime.ipexAuxiliary`, `IpexAuxiliarySelection`, `IpexAuxiliary` and the "actual local habitat" check are deleted outright, with no deprecated alias; backward compatibility with 2.1.0 is not kept. Obtain an owner with `runtime.ipex.dhke(hab)` or `runtime.ipex.unblind(hab)`. KRAM is still off when `kram` is omitted, as in KERIpy: the owners still compose, and `approve` of a DH or Unblind owner throws a "requires KRAM" error. `Dhke` and `Unblind` take an optional `kram` flag for this. The deprecated root-copy exports `RootCopyReport`, `RootResealFailure`, `RootCopyRecovery`, `replicateRegistryRoots` and `resealRegistryRoots` are removed; use `replicateRootCopies` and `resealRootCopies`, whose typed results the CLI maps to its unchanged `root_copy` lines. `openWebWallet` drops the `ipexOwners` and `ipexAuxiliary` entries of its `runtime` option, which narrows to `kram` and `operationStores`. Tufa's DH and Unblind commands take the identifier and use the runtime's owners; the individual Unblind command and the group issuance command no longer build a second replicator or operations table, so a group issuance sends exactly one root copy per member. `runPresentationUnblind` is replaced by `runIndividualUnblind` and `runGroupUnblind`. Wire formats are unchanged.
- e6c518b: The `@keri-ts/wallet` root is browser-safe: it carries a `browser` export condition and exports the inventory, authoring, custody and disclosure surface with `openWalletBaser(opener, identity)`. `createWalletBaser`, the LMDB-backed factory, moves to the new Node-only `@keri-ts/wallet/lmdb` entry; import it from there. `@keri-ts/wallet/web` exports everything the root does plus `openWebWallet`. The wallet boundary check and the browser bundle gate now cover the root and `./web`, and the gate rejects `./lmdb`.
- 0672476: Add the `@keri-ts/wallet/web` entry, a browser-safe wallet surface with a `browser` export condition. It exports everything the root exports except the LMDB-bound `createWalletBaser`, plus `openWalletBaser(opener, identity)`, which opens the wallet inventory store through any `StoreOpener` (for example `hby.opener`, so it shares the composition's one IndexedDB queue). The root `@keri-ts/wallet` is unchanged and remains Node-only.
- 4a1f878: `openWebWallet` returns a wallet-level API so an app never builds workflow dependencies or calls `run(...)`. `wallet.identifiers.incept`, `rotate` and `complete` author an event and complete it (witness receipts, and the delegator's approval for a delegated event); `wallet.oobis.resolve` queues an OOBI and waits; `wallet.mailboxes.add` authorizes a mailbox; `wallet.credentials.pending` lists the Grants awaiting consent, `receive` consents, waits, admits, records the admission and delivers the Admit in one call, and `issue` incepts the registry if needed, creates the credential, gives the issuing consent, waits and records the issuance. Every call that waits has a `timeoutMs` default and returns a typed `outcome` (for example `complete` | `incomplete` | `timed-out`) with the status read at return; only caller-contract and infrastructure failures reject. An issuance that finishes after its `issue` call timed out is recorded in the inventory by the wallet.

  `WebWallet.health()` now also reports `faulted` (the operations owners recorded a fault outside any single operation), `stopped` (the runtime ended without `close()`, with its cause) and `closed`; a call on a stopped or closed wallet rejects with `WalletStoppedError`. Presentation is not part of this API yet. The 2.1.0 `WebWalletHealth` has two more arms, so an exhaustive `switch` needs them.

  keri-ts adds `pendingIssuanceGrants(ops, { hab? })` and `PendingGrant`, a pure read of the Grants a holder may consent to; `issuanceStatus` throws for a Grant until it is stored. The error for a DH issuance on a registry that holds a custody root now says a DH-issued registry must not have a custody root.

- cbe44b4: The web wallet covers groups. `wallet.groups` proposes and observes group events (`incept`, `rotate`, `interact`, `join`, `status`, `wait`), proposes a group registry (`inceptRegistry`) and adds the group's mailbox (`proposeMailbox` then `completeMailbox`). `wallet.proposals` is the one consent surface: `list` returns one typed list of key and reply events, registry events, group IPEX messages and group issuance Grants; `approve(id)` picks the library call from the proposal's kind and waits on the Counselor or the owner; `dismiss(id)` removes an event proposal's local notices. `credentials.issue`, `receive`, `present`, `unblind` and `pending` take a group identifier and use the group paths (the elected custodian begins an issuance; a holder group member approves the exchange and proposes or approves the Admit; a group presents a Grant; either group party can Unblind). Each waiting call returns a typed `outcome` and never throws for a normal wait. `AdmitDelivery` gains `by-lead` for a group Admit, which its elected lead delivers. The wallet's shared pieces moved to `src/web/surface.ts`; the public exports are unchanged.

  keri-ts adds `pendingGroupGrants(ops, { group? })`, a pure read of the pending Grants addressed to a local group that its members have not consented to, and `GroupIpexProposal.prior`, the exchange an Admit answers.

- 396b999: The web wallet presents and verifies credentials. `wallet.credentials.present` signs an `offer`, `grant`, `apply` or `agree`/`spurn`, queues it and waits for delivery; `requestProof` is the verifier's `apply`; `presentations` lists the pending Grants addressed to the wallet other than issuance Grants awaiting consent; `unblind` consents to fetch the missing registry proofs and waits; `resendAdmit` delivers the stored Admit of an admitted Grant again; `mailboxes.remove` revokes a mailbox. Each waiting call returns a typed `outcome` (`delivered | ended | timed-out`, `unblinded | ended | timed-out`, `revoked | rejected | timed-out`).

  keri-ts adds `OperationStores.views`, the embedder's credential inventory, so `runtime.operations.presentation` can present an issued or held credential (without it only replies and `apply` can be presented); `pendingPresentations(ops, { hab? })`, a pure read of the pending v2 Grants addressed to a local identifier; and `rebuildIssuanceAdmit(deps, admit)`, which rebuilds the wire of an Admit this process signed so it can be delivered again.

### Patch Changes

- f5c849f: A group inception checks that every other member can be reached before it creates the group habitat, so a call that cannot be published leaves nothing behind and the alias can be used again (`proposeGroupInception`, and so the CLI; `Poster.canReach` is the pure read). The web wallet records a completed group issuance in its inventory for the custodian and for a member that consented through `proposals.approve`, through the same `ChangeSink` reaction as a single-signature issuance; the custodian's `issued` result carries `recorded`. The wallet's method signatures name their option and result types (`TimeoutOptions`, `ReceiveOptions`, `UnblindOptions`, `PresentWaitOptions`, `ProposalListOptions`, `GroupReceiveOptions`, `GroupIssueOptions`, `GroupUnblindOptions`, `GroupPresentInput`, and others) instead of inline object types. The wallet's namespaces (`identifiers`, `oobis`, `mailboxes`, `credentials`, `groups`, `proposals`) share one `WalletScope` they hold, instead of extending a base class; their classes are exported as types only.
- 3477f4e: `proposals.approve` for a group issuance Grant now tracks the inventory recording on every call until the credential is recorded. A member that reloaded after its consent, or whose issuance finished while the wallet was closed, previously never recorded the credential. Also adds two local-only browser lanes (group wallet, KERIpy member) that are written but not yet run.
- 6577b0f: Add `IpexAdmitter` and `PreparedAdmit` to `keri-ts/runtime`, holding Admit preparation and the accepted-exchange, origin and graph-acceptance checks it shares with wallet admission. Move `inspectGrantFile` with `GrantFileSelection` and `InspectedGrantFile` into the `IpexDiscloser` core. `Wallet` and `WalletDiscloser` keep their public methods, error messages and behaviour; `recordAdmission` and `heldCredential` stay in the wallet.
- 8eadf09: Add the `IpexDiscloser` core to `keri-ts/runtime` with `anchorIpexExchange`, `exchangeWire` and the `PreparedDisclosure`, `PreparedGrantBody` and `IssuanceGrantOptions` types. It holds the inventory-free half of ACDC v2 Grant preparation: fresh-issuance Grant bodies, public KEL and TEL proof support, exchange wires and source anchoring. `@keri-ts/wallet`'s `WalletDiscloser` now extends it and keeps presentation selection from issued and held views; its constructor, methods and behaviour are unchanged.
- 951ee3a: Move credential selection and the Offer and Grant preparation into the `IpexDiscloser` core exported from `keri-ts/runtime`, behind a new `CredentialViews` port (`issued`, `issuedRegistry`, `held`). `HeldCredential` and `DisclosureSelection` now come from `keri-ts/runtime` and stay exported from `@keri-ts/wallet`. `Wallet` implements `CredentialViews` over its inventory, and `WalletDiscloser` keeps its constructor, methods and behaviour.
- 16b3099: Move the graph authorization, registry proof, unblinding, attribute reduction, presentation proof, Apply and Reply parts of `WalletDiscloser` into the `IpexDiscloser` core exported from `keri-ts/runtime`. `WalletDiscloser` keeps every public method and its behaviour; selection from issued and held credentials stays in the wallet for now.
- 554077b: Telling mailboxes about a rotation moves onto a runtime reaction, `KelPublisher` (`app/mailbox/kel-publisher.ts`), on its own fiber in `runAgentRuntime`. `completeEvent` and the Counselor now push a `RotatedCue` instead of posting inline, and `EventCompletion.mailboxes` and `tellMailboxes` are removed. The durable state is a new Baser record, `kpub.` (identifier, mailbox) -> the establishment event whose KEL the mailbox last answered 2xx for, plus a `failed` entry when publishing used up its budget; what is owed is derived from it against the identifier's latest establishment event, so a crash, a bare `Hab.rotate` or a one-shot host loses nothing (the CLI runs a pass after a rotation). An event is published once it is fully witnessed and, for a delegated identifier, anchored. A failed post is retried after 1 s, doubling to 60 s, and given up after 300 s; a new rotation, a successful poll of that mailbox, a successful 403 repair, `prompt` or the next open tries again. `status()` and `waitForPublication` report `published`, `pending`, `waiting` or `timed-out` per mailbox. In the wallet, `mailboxes.publication(pre)` and `mailboxes.waitForPublication(pre)` expose that, and `health()` reports `mailbox-unreachable` for a timed-out publication. `addMailbox` and the poller's repair record the same marker.
- 2406e6a: keri-ts adds the holder's receive workflows to `keri-ts/runtime`. `admitAndDeliver(deps, input)` signs and accepts the Admit, runs the host's `onAdmitted` step once before delivery (a wallet records its consent in its inventory there), and delivers within a budget; a failed or expired delivery is a value (`delivery: { state: "undelivered", reason }`), and `deliver: false` leaves the bytes to the caller. `receiveIssuance(ops, input)` is the whole individual path for a pending Grant: approve the DH exchange, wait for the issuer, then `admitAndDeliver`, with the typed outcome `admitted | ended | timed-out`; calling it again after `timed-out` resumes. `@keri-ts/wallet`'s `credentials.receive` and `tufa ipex admit --acdc-v2` are thin callers of them with unchanged behavior, flags and output. `RegistryRoot` takes an optional `ChangeSink` and publishes `{ kind: "root", id: registry }` when it retains a root copy (new workflow kind `"root"`), so a host that waited for the root can act; the wallet's sink retries its tracked group-issuance recorders on it, so a member's inventory records a group issuance once the copy arrives.
- a6dd690: Add the `RegistryAuthor` core and `AcdcV2UpdateOptions` to `keri-ts/runtime`. It stages, anchors and advances ACDC v2 registry state over a `Regery`, `Receiptor` and optional `RegistryCustody`, and reads no credential inventory. `@keri-ts/wallet`'s `WalletAuthor` now extends it and keeps only `issue`, `stageRevocation` and `revoke`; its constructor, methods and behaviour are unchanged.
- 5c579de: Add the `RegistryCustody` core to `keri-ts/runtime` with the `DerivedUpdateStore` and `DerivedUpdate` types. It derives registry blinds from the Keeper root and keeps only non-secret derived-update coordinates in a store the embedder supplies. `@keri-ts/wallet`'s `RegistryCustody` now extends it and supplies the `derived-updates.` table as that store; its constructor, methods and behaviour are unchanged.
- 903a0e7: `credentials.issue` takes an optional `registry`. A DH exchange derives a registry's root with the recipient and the registry takes it once, so a registry carries one credential; without `registry` the wallet now incepts a fresh one for each issuance instead of reusing a fixed name that a second issuance would fail on.
- 9ee25a2: `openWebWallet` gets its single-writer store lock from `indexedDbOpener()` instead of taking it itself. The guarantees are unchanged: the lock is held before any store loads, released after the last store closes, and a second open of the same wallet is refused while the first is open.
- 2a02b3b: `openWebWallet` now accepts `runtime.operationStores` and by default records blind-derivation coordinates in the wallet inventory's own `derived-updates.` table, so an issuance driven by the runtime's operation owners can be recorded with `Wallet.recordIssued` and a `RegistryCustody` over the same wallet. Before, the runtime kept the coordinates in process memory and `recordIssued` failed with "Exact derived update coordinates are unavailable". `WalletDerivedUpdates` is exported from the custody module.

  `openWebWallet` also installs `WALLET_KRAM_CACHES` (exported) when the host passes no `runtime.kram`: 5 minute clock drift and 24 hour acceptance and pruning windows, so a wallet that was offline for hours can drain its mailbox. A host can still pass its own `runtime.kram`.

- 2c7f3e4: `openWebWallet` now enables the per-identifier IPEX owner registry and, unless the caller supplies `runtime.kram`, KRAM. Obtain DH and Unblind owners per identifier after open with `runtime.ipex`.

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

- d80ccc5: Move to `cesr-ts` and `keri-ts` 2.1.0 so this package and its dependents no longer install libsodium.

### Patch Changes

- f05aff1: Breaking: add a Grant walk policy, `grantWalk: "open" | "closed"`, to `loadIpexHandlers` and `AgentRuntimeOptions`. The default is `"open"`, matching KERIpy. Under `"open"` a far node the Grant does not carry is a permanent unknown: an OR group with a valid sibling accepts, and an AND group or a sole Edge refuses at once without escrow. `"closed"` refuses any Grant that omits a far node, as every Grant did before. A node the disclosure plan selects but the Grant does not nest refuses under both. The internal `walkAcdcGraph` and the exported `walkIpexGraph` now take the policy instead of a `closed` boolean, the exported `AcdcGraph` interface requires it as `walk`, carrying it into `evaluateChain`, and `ipexGrantWalk(exchanger)` returns the configured policy. Wallet admission, disclosure and fresh issuance, ACDC v2 group approval and the verifier's current check now walk under the exchanger's policy, so they accept the same Grants the handler admits.
- 15237dd: Breaking: `WalletBaser` and `VerifierCueBaser` compose over an injected `DBer` instead of extending `LMDBer`. Construct them with `createWalletBaser` and `createVerifierCueBaser`; `VerifierCueBaser.TailDirPath`, `AltTailDirPath`, `CompatAltTailDirPath` and `TempPrefix` are replaced by `VerifierCueBaser.Family`. The wallet drops its `node:buffer` dependency in favor of standard base64 helpers. Stored values and paths are unchanged.
- 6ff84d3: Move KERI domain, registry and wallet storage work onto the `DBer` contract with `transaction`, `flushed`, `writeVersion` and `refreshRead`, so domain code no longer touches the native LMDB environment. Behavior is unchanged.
- c22f1c6: Breaking: `keri-ts/db` and `keri-ts/runtime` are backend-neutral and the native LMDB surface moves to `keri-ts/db/lmdb`. Import `LMDBer` and its options and defaults, `PathManager`, `openLMDB`, `createLMDBer`, `readStoredLmdbMapSize`, `resolveLmdbMapSize`, `clearDatabaserDir`, `BinKey`, `BinVal`, the `create*` store factories and `createHabery` from `keri-ts/db/lmdb`. `openRegistry` now requires an `opener` and loses its `web` option; `openLmdbRegistry` replaces its LMDB default.

## 2.0.1

### Patch Changes

- 1f23273: Depend on keri-ts 2.0.1, which rejects credentials whose body does not match their SAID. These packages pin keri-ts to an exact version, so they must be republished for the fix to reach their installs.

## 2.0.0

First npm release, coordinated with cesr-ts and keri-ts 2.0.0.

### Major Changes

- Remove plaintext registry-custody import/export and operator rewrap APIs and commands. Keep local encrypted derivation with registry/controller/discloser bindings and require exact retained event coordinates for disclosure, including after reopen. Remove the IPEX disclosure-only bound-event option used by coordinate guessing; authoring bound-event selection remains supported.
- Use one upstream-aligned ACDC chaining evaluator for IPEX and application use.
  Remove the private graph evaluator and its unsupported operator/schema profiles.
  Applications supply issued-state verdicts, including the origin, and retain unknown
  optional branches until AND/OR reduction; schema and graph-shape failures remain global.

### Minor Changes

- Compose ACDC v2 group registry authoring and exact IPEX member approvals with the existing threshold, registry, graph and wallet owners. Keep protocol acceptance distinct from current-use authorization and explicit holder consent, and preserve approved disclosure bytes across retries and reopen.

  Preserve same-state BUP advances, explicit HTTP attachment genus, and raw CESR opening files at the CLI boundary.

- Compose ACDC v2 wallet IPEX negotiation, explicit unblinding and exact-view presentation through the existing CLI family. Gather required source-anchor receipts before returning Grant/Admit wire, preserve separate presenter authorization and holder consent, and select witness attachment genus independently of message body version.

  Forward explicit operator KRAM configuration through finite and hosted operations, and preserve registry aliases across installed Node command invocations.

- Add wallet inventory with explicit consent to exact accepted Grant/Admit pairs, original issuance bytes, and retained disclosure reads across reopen. Export the existing protocol owners required by the separately installed wallet package.
- Add optional encrypted registry custody with protected Python-compatible operator handoff and exact event-specific opening derivation after reopen.

### Patch Changes

- Add body-only credential preparation and finite individual derived issuance through a fresh pending Grant, explicit recipient DH setup, actual anchored issued BUP, and verification of the original Grant. Preserve separate wallet Admit consent, exact far-node disclosure authorization, and the original deadline when retrying a fully signed auxiliary query after delayed receiver approval.
- Remove the issuer-endorsement file workflow (`tufa ipex endorse` and `WalletDiscloser.endorseGrant`), matching KERIpy and Locksmith. Exact-file `--prepare`, `--proposal` and `--resume` remain for collecting group sender signatures, and core issuer-designation verification is unchanged.
- Include root-first delegation ancestry in wallet disclosure support, preserving accepted KEL histories and exact proof attachments so independent receivers can verify delegated credential issuers.
- Forward transient hosted-witness authorization through ACDC v2 registry authoring and finite issuer DH issuance, including exact group anchor receipt collection and anchored IPEX Grant, Agree, Admit and presentation operations.
- Read live Grant deadlines from the original accepted KRAM transaction record instead of partial-escrow cleanup state. Keep group proposals without auxiliary authority until sender authentication completes, preserve microsecond expiry, and require KRAM-backed Grants for live DH and Unblind.
- Retain registry custody roots in the encrypted Keeper and preserve them across AEID rotation.
- Require the full registry/ordinal/TEL-SAID seal for v2 registry acceptance, discovery, source locators and author retry. Keep public stateless registry verification aligned with Python digest-commitment semantics, including bare SAIDs and nonbinding sequence hints, under the existing accepted-branch and witness checks.
- Compose v2 registry inception, issuance, BUP state advances and revocation through exact witnessed acceptance, with explicit public openings or protected derived custody and thin CLI operations.
- Prepare v2 wallet Admit signatures only after explicit consent and current authenticated root truth, with thin CLI admission and exact Grant-keyed inventory/read commands.
- Include the registry identifier in v2 registry inception and update anchor seals so Python peers can discover and verify the full registry/ordinal/TEL-SAID tuple. Receipt retries continue to reuse the same signed KEL event.
