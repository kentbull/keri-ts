# Upgrading from 2.1.x

For anyone on **keri-ts 2.1.0** and the matching `@keri-ts/*` packages moving to **2.2.0**. The
2.2.0 train made the library, not the CLI, the owner of workflows, and added the browser wallet.
Backward compatibility with 2.1.0 is not a goal: removed APIs have no shim, deprecated alias or
migration reader. LMDB data keeps its format. Wire formats are unchanged unless stated.

Upgrade every `@keri-ts/*` package together; each pins `keri-ts` to an exact version. The list
below is built from the changesets under `.changeset/` and checked against the 2.1.0 tag
(`v2.1.0`); a name that never existed in 2.1.0 is not listed. See also the
[wallet developer guide](../../design-docs/runtime/WALLET_LIBRARY_GUIDE.md).

## New entry points

| Entry                  | What it is                                                            |
| ---------------------- | --------------------------------------------------------------------- |
| `keri-ts/db/indexeddb` | `indexedDbOpener`, `IndexedDbPersistence`; single-writer by default   |
| `keri-ts/runtime/web`  | `barrierHttpClient`, `acquireStoreLock`, `requestPersistentStorage`   |
| `@keri-ts/wallet/web`  | The wallet root surface plus `openWebWallet` and the wallet-level API |
| `@keri-ts/wallet/lmdb` | `createWalletBaser` (moved from the wallet root)                      |

`keri-ts`, `keri-ts/runtime`, `keri-ts/runtime/web`, `keri-ts/db`, `keri-ts/db/indexeddb`,
`cesr-ts`, `@keri-ts/wallet` and `@keri-ts/wallet/web` carry a polyfill-free `browser` export
condition. `keri-ts/cli`, `keri-ts/db/lmdb`, `keri-ts/runtime/node` and `@keri-ts/wallet/lmdb`
are Node-only.

## Wallet package

- `openWebWallet` returns `identifiers`, `oobis`, `mailboxes`, `credentials`, `groups` and `proposals`. They share one
  `WalletScope` they hold (no base class), their option and outcome types are named and exported, and the namespace
  classes are exported as types only. Group identifiers use the same `credentials` calls; see the guide.
- `createWalletBaser` is no longer exported from `@keri-ts/wallet`. Import it from
  `@keri-ts/wallet/lmdb`. The root is now browser-safe and exports `openWalletBaser(opener, identity)`; `@keri-ts/wallet/web` adds `openWebWallet`.
- `openWebWallet` is new in 2.2.0 (it was not in 2.1.0), so there is no earlier `WebWalletHealth`
  to migrate from. Its `runtime` option narrows to `kram` and `operationStores`.

## Runtime composition (`keri-ts/runtime`)

Removed outright:

- The `ipexAuxiliary` option, `AgentRuntime.ipexAuxiliary`, `IpexAuxiliary` and
  `IpexAuxiliarySelection`. Every runtime of a writable Habery now composes the per-identifier DH
  and Unblind owners, `runtime.operations` and (unless `registryRoots: "refuse"`) the root
  replicator, with no option. Use `runtime.ipex.individualDhke(hab)` or `runtime.ipex.groupDhke(hab)`, and
  `runtime.ipex.unblind(hab)`. A
  read-only Habery has `ipex === null`. KRAM is still off when `kram` is omitted, and then the
  owners' `approve` throws a "requires KRAM" error.
- `approvePendingMultisigProposal`, `MultisigApprovalCallbacks` and `ApprovalPromptContext`.
  Choose with `listGroupProposals` or `findGroupProposal` and approve with
  `approveGroupProposal(deps, said, { groupAlias, registryName })`; calling it is the consent and
  nothing prompts. `MultisigApprovalOptions` keeps only `resume`, `groupAlias` and `registryName`.
- `approveUnblind`. The discloser consented by signing the Grant, so an authenticated Unblind
  query for a live Grant that identifier sent is answered automatically, bounded by the Grant's
  registry scope and deadline. `requestUnblind` stays the disclosee's step.
- `RootCopyReport`, `RootResealFailure`, `replicateRegistryRoots` and `resealRegistryRoots`.
  Use `replicateRootCopies` and `resealRootCopies`, which return typed `RootCopyResult` values
  (`sent`, `deferred`, `refused`, `failed`). `RootCopyRecovery` remains a CLI-side line type.
- `runPresentationUnblind`, `awaitGroupIssuanceProof` and `acceptGroupIssuanceProof` (Tufa
  internals, replaced by library calls and `acceptGroupDerivedProof`).

Changed:

- `Unblind.approve(grant, { states })` and `Unblind.start(grant, { states })` take the
  credential-state vocabulary (default `["issued", "revoked", ""]`). The `Unblind` constructor no
  longer accepts `states` or `now`, `IpexAuxiliaries.unblind(hab)` takes no vocabulary, and the
  `awaitingQuery` phase is gone.
- `kram: { enabled: true }` without `caches` now installs `DEFAULT_KRAM_CACHES`
  (`~: [1000, 5000, 60000, 300000, 5000, 60000, 300000]` ms) instead of failing with "No KRAM
  cache type for message" on the first non-exempt v2 message. Explicit `caches` are unchanged.
- Library waits return `{ outcome: "timed-out", ... }` values instead of throwing (`waitForOobi`,
  `resolveOobi`, `queryKeyState`, `queryAnchor`, `waitForDelegation`), and take small declared
  collaborators instead of an `AgentRuntime`. Every `waitFor...` takes `runtime.results` first and
  `timeoutMs`; there is no `pollMs`, `deadline` or predicate to pass.
- `IssuanceDelivery.deliver` returns the destinations reached; `posterDelivery` hands the Poster
  the whole wire as a stream, so multi-frame wires reach a mailbox relay.
- A delivery failure no longer ends a DH issuance at the first error: it retries with a doubling
  delay (`RetryBackoff`) until the Grant deadline, or until `ISSUANCE_RETRY_BOUND_MS` (10 minutes)
  for a group issuer without a deadline.
- A DH query that reaches an Issuee before its consent is persisted (`Baser.heldq`), so it
  survives a restart, and so does an Unblind request the discloser owes a reply to (`Baser.heldu`).
- New durable tables, ignored by KERIpy: `rrsn.` (root copies sent, keyed group, registry,
  recipient), `Baser.heldq` (held DH queries, keyed holder and exchange), `Baser.dhrd` (the DH round of each blind-share Grant), `Baser.heldu` (owed Unblind requests), `Baser.wbeg` (when a delegation or group workflow began here), `kpub.` (the KEL each mailbox last accepted) and, in the registry database, `dvus.`
  (blind-derivation coordinates). The first pass on a store from before `rrsn.` sends one root copy per other member
  per held registry once.
- No background loop has a pace. `DoerPacing`, `OWNER_PACING`, `OWNER_TOCK_MS`, `KEL_PUBLISHER_PACING` and
  `KEL_PUBLISHER_TOCK_MS` are removed, and so are the runtime options and properties `ownerPacing`, `publisherPacing`,
  `protocolPacing` and `pollerPacing`. Remove them; nothing replaces them. A worker runs when something it waits for
  arrives or comes due.
- `workerDo(input, clock, pass)`, `kelPublisherDo(publisher, clock)`, `Poster.deliverDo()`,
  `WitnessInquisitor.deliverDo()`, `Respondant.respondDo(hab)`, `MailboxPoller.pollDo(onBatch)`,
  `Counselor.counselDo(clock)`, `Anchorer.delegateDo()`, `Signaler.signalDo(clock)`, `Oobiery.oobiDo()`,
  `Authenticator.authDo()` and `ProtocolProcessor.escrowDo(clock)` take no `tockMs`.

## New runtime options and status fields

- `createAgentRuntime` / `openWebWallet`'s `runtime` option take retry values, each with a production default:
  `operationRetry`, `counselorReceiptRetry` and `kelPublishRetry`
  (`RetryPolicy`: `baseMs`, `maxMs`, `boundMs`), `issuanceQueryResendMs`, and `mailboxPolling` (request-open, poll-window,
  read-idle and refusal back-off times). See the [wallet guide](../../design-docs/runtime/WALLET_LIBRARY_GUIDE.md#when-background-work-runs).
- Active issuance, presentation and Unblind statuses carry `failure` (`attempts`, `reason`, `retryAt`) while a delivery
  is being retried. Presentation status has no `attempts` or `blocked` fields, and `present` has no `maxAttempts`.
- The `IPEX` owner functions derive the party from the Grant (`beginIssuance(ops, grant)`, `approveIssuanceExchange(ops, grant)`, `admitIssuance(deps, grant)`, `requestUnblind(ops, grant, options?)`), and group issuance is
  `proposeGroupIssuance` / `approveGroupIssuance` with `groupIssuanceElection`; see the guide. Holders can use the
  `receiveIssuance` and `admitAndDeliver` workflows instead of sequencing the calls.
- An individual's DH round is stored. `IssuanceStatus` has the end state `headUnopenable`, the `done` phases `issued`, `shared`
  and `unconfirmed`, `phase: "commit"` on `expired`, and `code` on `spurned`. A holder has no registry root until an update of
  the issuer opens under it. New tables: `Keeper.sroot.` (agreed roots), `Keeper.scand.` (keys and candidate roots of open
  rounds), `Baser.scope.` and `Baser.rscope.` (which root covers a registry). Roots already in `rroots.` stay there and are
  read as before.
- `IssuanceStatus` also has the phase `peerKeyStatePending` and the end state `suiteUnsupported` with `keyCode`. `Baser.scope.`
  records the salt suite as `S0` or `S1`. The runtime option `issuerSaltSuite` sets the one an issuer uses, `S0` by default.
- `RegistryRoot` takes an optional `ChangeSink` and publishes `{ kind: "root", id: registry }` when it retains a copy.

## Tufa CLI

- `tufa ipex` group issuance: `--coordinator` is optional (default the group's latest establishment event) and
  `--custodian` is optional and only asserts the custodian the election names. `tufa ipex admit --acdc-v2` calls the
  `admitAndDeliver` workflow with unchanged flags and output.
- `tufa delegate confirm` gains `--timeout <seconds>` (default 30) and its errors say which
  request or anchor never arrived.
- `tufa witness start` and `tufa mailbox start` accept `--version 1.0|2.0` for the host AID they
  create (default 2.0; an existing alias keeps its KEL version).
- `tufa multisig incept|rotate|interact|rpy` sign only the event they were asked to propose; a
  pending proposal from another member stays unsigned until `multisig join`. `--endpoint` no
  longer selects a different receipting path (the Counselor receipts over HTTP and falls back to
  TCP). A delegated group `incept` or `rotate` without `--proxy` fails before the event is
  authored. `multisig join --auto` approves without asking only inside `join`.
- `--witness-gvrsn` no longer reaches the group DH issuance path.
- `tufa oobi resolve`, `tufa dkr resolve` and the hosted DID resolver wait on the OOBI they were
  asked for; a timeout reads `OOBI <url> did not resolve within <ms>ms.`
- `tufa ipex unblind --grant` run as the discloser only listens and delivers the reply.
- Other commands named in the changesets (`ipex`, `vc registry`, `challenge`, `mailbox`) call the
  library with unchanged flags and output.

## Mailboxes and hosting

- A rotation is announced to the identifier's mailboxes by the runtime's `KelPublisher` (its own fiber, a durable `Baser.kpub` record). `completeEvent`
  and the Counselor push a `RotatedCue`; they no longer post inline, and `EventCompletion.mailboxes`
  and `tellMailboxes` do not exist. The wallet exposes `mailboxes.publication` and
  `mailboxes.waitForPublication`, and `health()` reports `mailbox-unreachable`. See the
  [wallet guide](../../design-docs/runtime/WALLET_LIBRARY_GUIDE.md#mailboxes-and-rotation).
- A mailbox poll that fails (unreachable host, refusal, no response) backs off and no longer stops
  the runtime; the poller no longer posts the KEL itself, a 403 asks the `KelPublisher` to post it
  again.
- The CORS preflight allows the `CESR-Genus` and `Authorization` request headers.
- `FetchHttpClient` requests can be cancelled in WebKit.

## Patch releases 2.2.1 to 2.2.5

2.2.1 and 2.2.2 fix defects found by qualification; read their notes:
[2.2.1](../../versioning/2.2.1-release-notes.md) and
[2.2.2](../../versioning/2.2.2-release-notes.md). 2.2.3 adds
`replaceGroupMember` for a group's local member; see the
[2.2.3 notes](../../versioning/2.2.3-release-notes.md). 2.2.4 cuts the CPU cost of an idle runtime
and changes no call; see the [2.2.4 notes](../../versioning/2.2.4-release-notes.md). 2.2.5 fixes
ways a remote party could end an agent's runtime (2.2.4 and earlier are affected), adds relay mode,
retires a replaced group member, adds wallet recovery and refill, and removes or changes several
exported names: `Manager.release`, `SignerCondition`, `settleProposedRotation`, the poller and
Revery callbacks, `RuntimeOperations.health` and others, and `OpenWebWalletOptions.delivery` is now
required. Read the [2.2.5 notes](../../versioning/2.2.5-release-notes.md), especially its Breaking
changes list, before upgrading. 2.2.6 fixes issuer slowdown
as an event log grows and group issuance failing near 58 credentials, and changes no call; see the
[2.2.6 notes](../../versioning/2.2.6-release-notes.md). 2.2.7 takes its LMDB binding prebuilt from
`@keri-ts/lmdb-js` and always writes the KERIpy-readable store format, so a consumer that never
rebuilt the LMDB addon starts from fresh stores; it also fixes a store close that leaked file
descriptors. See the [2.2.7 notes](../../versioning/2.2.7-release-notes.md). 2.2.2 changes types a 2.2.0
caller may already use:

- The IPEX disclosure options take `priorSaid` only; `prior` is a type error and is refused
  with a `ValidationError` when untyped.
- A wallet group's `credentials.present` requires `verb`.
- `unblindingStatus` returns `interrupted` for a discloser that has not begun, where it threw.
- The issuance and Unblind operation tables are private; use `liveOf`, `endedOf` and
  `settledOf`.
- `settleProposedRotation` takes a `ProposedRotation`.
- Schemas are validated by `@cfworker/json-schema`: `$dynamicRef` and an unknown `$schema`
  are refused.

## Cues are gone

keri-ts has no cues. What a processor decides is a typed request with one consumer, a committed change is a fact, and what
only the host may want to know is a report; see [facts and requests](../../design-docs/runtime/FACTS_AND_REQUESTS.md).
There are no aliases for the old names.

| Before                                                                | Now                                                                                        |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `runtime.cues`, `cueDo`, `processCuesOnce`, the `queryCues` option    | nothing to run or read; `runAgentRuntime` wires everything                                 |
| reading `kramRefused` or `delegationRequested` cues                   | the `ChangeSink` you pass as `operationStores.changes`, as before                          |
| `new Kevery(db, { cues })`, and `Revery`, `Tevery`, `Exchanger` alike | `{ requests }`, an outlet for `ProtocolOutput`; `DISCARD_OUTPUT` drops it                  |
| `Verifier` with `cues`                                                | it has none: a saved credential is the `credential` fact                                   |
| `respondant.owe(cue)`, `querying.enqueueCue(cue, hab)`                | `respondant.work.append(request)`; `querying.configure({ hab })` and `querying.enqueue(…)` |
| `Hab.processCuesIter`                                                 | `Respondant` signs and sends                                                               |
| `new KeyStateNoticer(db, inquisitor, pre, cues, options)`             | `new KeyStateNoticer(db, inquisitor, runtime.results, pre, options)`                       |
| a `QueryRequest` without a time limit                                 | `answerWithinMs` is required; `QUERY_ANSWER_LIMIT_MS` is the usual value                   |
| `queryKeyState({ hby, querying, cues, results }, …)`                  | the same without `cues`                                                                    |

A host that composes operation owners itself passes their loop's `WorkPort` as `owners`. `IpexCredentialFact`, the
credential in an `IpexExchangeStatus`, is now `IpexCredential`.

## Known limits

See [Known limits in 2.2.0](../../design-docs/runtime/WALLET_LIBRARY_GUIDE.md#known-limits-in-220).
