# Runtime and mailbox learnings

The [runtime contract](../../docs/design-docs/runtime/INGRESS_AND_EGRESS.md) owns
operational detail. [ADR-0013](../../docs/adr/adr-0013-simple-component-flows.md)
owns architectural constraints; the [roadmap](../../docs/plans/PARITY_ROADMAP.md)
owns remaining qualification. Keep this routing memory concise, not a removal log.

## Composition and execution

One runtime serves a Habery or command invocation. Hosted AID selection is
separate from listener topology; never auto-host all Habs or expose signatory/AEID
as normal identities. Provider storage is explicit enableMailboxStore or a borrowed
Mailboxer, not AgentMode/runtimeMode. Mailbox administration must carry the selected
mailbox AID in CESR-DESTINATION for both CESR and multipart encodings; a shared
provider origin does not identify one allocation. HTTP and clock dependencies are separate
required component arguments. MailboxPoller owns its concrete HTTP/SSE request
operation; there is no separately injected polling strategy. Optional finite IPEX
listeners borrow the command's exact runtime, bind before consent and drain before
runtime/store close. Group direct intake serves the local member and group prefixes;
all contributing members retain separate signed endpoint roles and listeners. Rotation resolves authorization for the
prospective witness set before changing local keys. Tufa owns encrypted provider
credential access; core accepts an optional resolver over its existing open Hab
without importing provider code or opening a second store. Requests carry data
rather than collaborator bundles.
Every runtime with a v2 registry store composes `runtime.ipex` (`IpexAuxiliaries`), `runtime.operations` and the root replicator with
no option (`ipexOwners`, `ipexAuxiliary`, `IpexAuxiliarySelection` and the single-owner selection are deleted); a read-only Habery has
`ipex === null`. Obtain `dhke(hab)` / `unblind(hab)` per identifier at any time. Obtaining an owner is not approval. Teardown clears
process-local approvals/retries and best-effort zeros pending DH scalars; commands still abandon their scoped XID and join workers before
closing stores. KRAM is not defaulted on (KERIpy is off by default); with it off the owners compose and `approve` throws a "requires KRAM"
error, because owners rely on its receiver-time message cache and accumulated sender signatures.
`/ipex/*` messages carry no recipient: the key is sender plus transaction id
(`q.x`/`a.x`), claimed by the one owner holding an approved operation, a stored
Grant between the two parties, or (group) its own members' contributions, which
KRAM must pool before consent exists. No or ambiguous claim is the
unowned path (query `missingProcessor` before KRAM; reply Router missing-route).
Choose concrete dependencies at construction; no parent-runtime discovery in
Respondant, WitnessInquisitor, Anchorer, receipt owners or lower TCP transport.

runAgentRuntime and runAgentRuntimeUntil use the same workers. Finite completion
observes accepted state and elapsed deadlines, then joins work before store close.
A blocked mailbox/OOBI request cannot serialize ingress or other endpoints. No
serial runtime pump, finite mailbox turn, polling budget/resume index or test alias
remains. Phase-specific tests call actual operations; preserve later-operation cues
when separating fixture setup. Protocol-only local endpoint/startup intake uses
settleRuntimeIngress and verifies accepted records, without unrelated host work.

DID, challenge, delegation, multisig and IPEX commands observe the host workers.
The did:keri resolver projects accepted state; CLI owns introduction waits and HTTP
uses its existing host. Group approval selects the member signer; join shares one
elapsed deadline with local-completion fallback. IPEX poll owns one settled-batch
consumer while the host omits a second poller. Normal completion waits for delivered
batches; deadlines join cancellation. The supervisor suspends rather than pumping.
The HTTP kernel selects serviceHab/hostedPrefixes once and owns actual listeners;
startup reconciles required signed endpoints before listening. Bootstrap uses alias
dt/curls, then accepted endpoints, with localhost only if both are absent.
Config iurls/durls/wurls/curls are absent or arrays of nonblank strings; preserve
accepted strings exactly. Habery validates all three preload lists before either
OOBI store changes, even without dt; alias curls validate before signed replies. Location
and role changes use signed Revery intake, not direct locs/lans mutation.
Mailbox tops rows store last-consumed ordinals, not next-wanted cursors: CLI -1
resets the next query to zero. Validate integer range before store effects and
leave room for the poller's +1. Host ports reject zero/fractions; challenge zero
wait checks existing acceptance without starting receive workers.
Credential/IPEX/verifier command boundaries use shared primitive validators;
only omission selects timeout defaults. Credential JSON shapes validate before
store opening, and scalar/list schema or recipient input never drops bad members.
Init validates one explicit encryption method before opening config/stores;
AEID/seed bypasses prompting. Interactive passcodes use the scoped hidden-input
owner, including EOF/cancellation cleanup. Noninteractive reopen preserves its
actual failure; no visible prompt retry or implicit temporary init fallback remains.

Source CLI/tests and the DID container run Deno; packaged CLI launchers run Node.
[runtime memory](../../docs/design-docs/runtime/RUNTIME_MEMORY.md) owns executable
selection, the digest-pinned caged Node profile and RSS/heap measurement limits.
A different Node base cannot compress Deno, and runtime tuning is not an application
memory budget. Native-heavy macOS qualification uses Linux volumes without host binds.
Release-peer transport probes use the canonical reference profiles independently of
the mailbox fork. The 1.2.x target is GLEIF 1.2.17 with its required GLEIF HIO;
the earlier WebOfTrust 1.2.14 Directant drops queued input at EOF.

## Bootstrap and CLI boundaries

Init/incept share the finite app/bootstrapping operation and borrow its Habery,
HTTP client. It composes Oobiery, Authenticator and minimal KEL/reply intake/retry
directly. Existing queued/in-flight introduction/auth rows define the work;
Oobiery owns multi-OOBI completion. Ordinary resolution means response processing,
not acceptance of every KEL/reply proof. Authentication requires the current
attempt's success and authorization evidence; historical results cannot mask
queued work or a fresh refusal. Protocol owners retain escrows and later workflows
check the accepted evidence they need. One scope checks a monotonic deadline and
joins child/I/O cleanup before return. Command success
prints only after Habery closes. Database-only projections take Baser. Shared CLI parsing owns primitive shapes; initialization alone
owns credential choices, key pairing and passcode confirmation. Inception/rotation
validate supplied options before storage, preserve omission through file merging,
and apply defaults afterward. Explicit false/zero/empty arrays override file
values; malformed list members are rejected rather than filtered. Tholder owns
threshold syntax and configurable caps. Multisig validates complete member lists,
booleans and supplied timeouts before stores; never silently filter participants.
Endpoint/signing/query/DID/witness adapters validate primitive shapes before resource
access. Query anchor omission differs from an invalid explicit empty path; resolver
ports are decimal integers, and repeated lists reject invalid members as a whole.
Operator/publication commands retain this boundary too: validate cleanup options
before reading key files and preserve count/limit spelling through dispatch.
Approval waits allow fractional seconds and default only on omission. Inception's
finite command scope owns acquisition/cleanup without a completion queue.
Single-signature event completion lives in `app/identity/event-completion.ts`
(exported from `keri-ts/runtime`); incept, rotate, interact and `witness submit`
are callers. Receipting is a no-op until accepted key state has witnesses;
delegation begin, status and wait are separate, status being the Anchorer's
durable escrow phase. Deps are narrow collaborators; the host lends its runtime
through `withDelegation` for one scope, and witness auth prompting stays in the CLI.
Single-signature mailbox administration lives in `app/mailbox/mailbox-admin.ts`
(exported from `keri-ts/runtime`); `tufa mailbox add|remove` call it. It posts the
signed end-role reply through a fetch-only `HttpClient` (raw CESR first, multipart
on 406/415), accepts it locally and confirms state; `mailboxStatus` reads accepted
`ends.`, and `waitForMailboxState` only observes and returns a timed-out value.
Group add keeps its CLI propose/complete split (the proposal needs Poster delivery
and the group coordinator as collaborators) and reuses `completeMailboxAdmin`.
`ipex poll` still hosts a full runtime inside the command and is not yet split into
an observing wait plus a CLI-only runtime helper; `mailbox update` only writes a
`tops.` cursor row and is a different operation.

## Protocol and output owners

Kever returns decision/follow-up data; Kevery applies KEL policy, Revery owns BADA
and reply escrows, Oobiery owns introduction jobs. Three cue scopes remain distinct:
Habery-local, runtime protocol output before reply capture, and application routing.
Composition routes query to WitnessInquisitor, stream to MailboxDirector, and reply/
receipt/replay work to Respondant/Hab interpretation. A Deck is not broadcast.
See the [cue graph](../../docs/design-docs/runtime/CUES.md).

Composition shares one Revery between Tevery and ProtocolProcessor. Tevery registers its
own TSN routes and advances their retries; ProtocolProcessor knows only its protocol
operations, not separate registry/credential receivers.

ProtocolProcessor dispatches without a global lock. Synchronous domain writers
revalidate prepared evidence against current state at commit. It returns the exact
envelope/decision and mailbox authorization captured before optional escrow I/O.
KRAM may accumulate threshold proofs. Publication owns its committed cue batch
before notifying request observers; reentrant dispatch cannot steal that batch.
New correlations also capture already-published output. Each input/escrow operation
joins its actual input and handler cleanup. Reactor owns byte ingress
and its parser; Oobiery independently owns fetched parsing and its Kevery over the
same store/reply verifier. Endpoint-role proposals receive concrete Habery/protocol/
Poster dependencies; commands own delivery workers. Actual callers await input cleanup;
there is no duplicate queued-ingress API or idle msgDo worker. Runtime pending
state describes its real owners, not a dormant input queue. Explicit close and
scope exit clear cues after dependent work joins.

`ProtocolProcessor.qvy` optionally borrows an auxiliary query receiver. Unknown
v2 query routes reach it with the full post-KRAM envelope, after normal sender
policy and signature-presence checks. Established KEL/mailbox/TEL routes keep
their owners. Auxiliary receivers independently authenticate complete sender
thresholds and operation consent; no route map, queue or transport is implied.
Only the implemented v2 Unblind query admits nested public registry events at
normalization; its owner verifies their exact scope and anchors before intake.
Revery forwards the optional parsed reply envelope to semantic routes. Unblind
consumes its BSQ/BSS fields after ordinary KRAM accumulation; raw attachment
groups alone do not describe evidence retained from an earlier partial signature.
Reply threshold/BADA verification remains with the existing Revery owner.

Multisig message signing, exact local admission and concrete sending share one
cohesive module. Typed `messages` identify outer EXNs and Multiplexor payload keys;
completed destinations never imply participant approval. Tufa projects the affected
CLI results after owned resources close; KERI returns one `RegistryResult` or
`IssueResult` per operation, with optional group facts even when no remote member
was contacted. Public send identities are `GroupMessageRef`/`GroupSendResult`;
signed inputs and individual delivery helpers remain internal.

Prepare/sign/publish before source removal; preparation failure retains the record.
TCP output returns operation completion, without byte/frame telemetry. Reply-mode
TCPMessenger.receiptDo additionally joins receive EOF; accepted state and verified
receipts remain the protocol-success evidence.
Poster.send accepts one complete CESR message; sendStream admits a finite ordered
stream with first-role endpoint selection. Initial IPEX grant/admit/spurn use stream
operation; join signaling/completed output use ordinary sends. This is producer
context, not a flag or route/topic inference. Target preparation is an owned operation
using the shared codec: v2 members, bodies and genera use a signed body-digest `/fwd`
with one independently authenticated nested message, including a v2 member's v1
`e`-embed group proposal; only v1 members' legacy messages use pathed embeds.
Qualified selectors must not reach the legacy body-only reaper. Poster awaits
preparation for each admitted event. No generic output executor is needed.
Organizer resolves aliases at the producer boundary; Poster receives destination AIDs.
Poster constructor dependencies are explicit; its provider store is `mbx`, with
null representing absence. `ensureOpen` guards admission/waiting and production
preflights; already-built message admission needs no redundant producer guard.
Poster is the single execution owner for admitted messages and cue output. Its
independent deliverDo worker is composed beside query delivery; ingress publishes
without running Poster. send accepts src/dest/topic/msg and copies the source
bytes. A caller that needs the outcome passes its own `Deck<PosterOutcome>` and reads
it with `wait(outcomes, timeoutMs)`; never wait from the fiber that runs `deliverDo`.
`timed-out` means not known yet: the message stays queued, and sending again may send twice.
Standalone commands start and join their own Poster worker. Exchange producers
construct/sign with createExchangeMessage in exchange-messaging; the standalone
sendExchangeMessage helper accepts dest and uses the same queue/worker path.

Respondant eagerly materializes local KEL/TEL replay and correlated TSN pairs
before atomic publication and source removal. Hab.processCuesIter yields raw wire;
typed cues route queries, streams and observations directly. ReplayCue uses msgs.
Poster evts carry src/dest/topic/msg and execute FIFO with sequential targets.
Observed refusal attempts remaining targets and reports partial success in the
concrete outcome. A failure sent without a Deck is reported at Poster with routing
context and the original error, without raw source bytes. Close answers queued messages
as failed. No unused failure backlog,
retry/discard API or automatic retry remains. A reported source has no owner-retained
recovery history. Pending work depends on evts and active execution, not outcomes.
Unexpected construction/storage/cleanup errors publish/report then propagate. What
the event itself causes fails only that event or target: its bytes are decoded once
(`ParserError` -> `UnsendableMessageError`), a forwarded ordinary event must be one
message, `PeerVersionError`, and a location no messenger can use (`messengerUrl`:
refused by `isRequestableHttpUrl`, or TCP without a port) reads as no location.
No final-packet cache, manual reply cursor or cross-batch fairness remains.
The [runtime contract](../../docs/design-docs/runtime/INGRESS_AND_EGRESS.md) defines
current behavior; Git and PR checks retain implementation evidence.
Library workflow contract (OOBI, query, event completion; `app/runtime/workflow-contract.ts`):

1. `begin*` returns after local commit; `*Status` is a pure synchronous read; `waitFor*`/`resolve*`/`query*` only observe via `observeUntil` and never start runtime workers.
2. Functions take small declared collaborator interfaces of concrete owners, never `AgentRuntime` or `Pick` of it; hosts adapt once.
3. A wait deadline is a returned value `WaitResult<S>` = `{ outcome: "settled" | "timed-out", status, timeoutMs? }` where `status` is the status read at return; only contract, invariant and infrastructure failures throw. The CLI turns a timeout into its fixed error text.
4. One-shot CLI commands run workers around the wait with `cli/common/runtime-workers.ts`; a wallet's already-running runtime does the work.
5. Status reads are unions on `state` (`phase`, optional `blocked`); wait results discriminate on `outcome`. Owners may push identity-only `ChangeSink` changes after commit (a failing sink drops them). Key-state query status is process-local (`scope: "process"`), anchor status is durable.

Delegator approval is library code (`app/identity/delegation-approval.ts`: `listPendingDelegations`, `approveDelegation`, `delegationApprovalStatus`, `waitForDelegationApproval`, `settleDelegationApproval`, `dismissDelegation`). Idempotence evidence is the seal `{i,s,d}` inside the delegator's own KEL, found by a local scan that does not require witness receipts (`Baser.fetchLastSealingEventByEventSeal` does, and would re-anchor in the sign-to-receipt crash window). The wait observes; its `settle` host hook (pin `aess.`, process `delegables.`) is local and runs only once a witnessed delegate's event arrived by replay. `dismissDelegation` removes only the `/delegate/request` notice. `tufa delegate confirm` keeps the group-delegator branch (`interactGroupHab`) until the group proposal API replaces it.

v1 TEL completion is library code (`app/credentials/tel-completion.ts`): `telEventStatus` reads `TelPublication.progress` (`tmse.` awaitingAnchor, `tpwe.` awaitingReceipts, `tede.` awaitingPublication, `ctel.` complete), `issuedCredentialStatus` adds the saved-credential gate, and `waitForTelEvent`/`waitForIssuedCredential` observe against an epoch-ms deadline the caller starts before authoring. The group multisig commands call these directly. v2 registry settling is `app/credentials/registry-settling.ts`: `registryEventStatus` reads the group KEL anchor (accepted, fully witnessed) and the registry store, `settleRegistryEvent` reprocesses the escrows without signing, `waitForRegistryEvent` observes. Anchor facts come from the KEL because a one-shot CLI does not run the Counselor loop. Witness receipting stays with the host. Challenge verification is `challengeStatus`/`waitForChallengeResponse` (`waiting`, `received`, `verified`) over stored exchange messages; the CLI marks `chas.` after a settled wait. `observeUntil` takes an optional `pollMs` for waits that sleep between reads.

IPEX poll-and-settle is library code (`app/mailbox/ipex-arrival.ts`: `settleStoredGrants`, `ipexArrivalStatus`, `waitForIpexArrival`). A wallet reads status and waits; `tufa ipex poll` supplies the workers, mailbox poller and `MailboxIntakeTally` itself.

Group KEL proposer commands (`tufa multisig incept|rotate|interact`) call `proposeGroup*`, then `waitForAcceptance` (observe the exact event until accepted here) and `finishAcceptedEvent` (`waitForGroupEvent` on `runtime.counselor`, which the command's `withRuntimeWorkers` runs) in `cli/messaging/group-wait.ts`. Nothing in a proposer's wait signs; only `approveGroupProposal` signs, for the one SAID it is given. The CLI passes `fallbackAfterMs: 0` so every member submits receipts and publishes the delegation request (KERIpy `kli` elects one member; the others only fetch). A delegated event needs `--proxy` and is rejected before the event is authored. The runtime Counselor receipts with `allowTcp: true`, as `WitnessReceiptor` did, so `--endpoint` no longer changes group receipting.

`tufa multisig join` (`cli/messaging/group-join.ts`) is KERIpy's join: it offers the unapproved proposals the notice store announces, in order, and calls `approveGroupProposal` for the first the user accepts (once per proposal per command), or for the `--said` one. `--auto` skips the question for that command only, like `kli multisig join --auto`; no other command signs a proposal it was not asked to sign. After a joiner's approval completes the event, `finishAcceptedEvent` waits on the Counselor; an approval that still needs other members returns at once and the Counselor row stays in the store.

Group branches on the proposal API: a group delegator's anchor is `proposeGroupDelegationApproval` (a normal `/multisig/ixn` the other members approve; `requestDelegatedEvent` then asks for the delegate's event); legacy group `vcp`/`iss`/`rev` are `proposeCredential{Registry,Issue,Revocation}` (each starts the Counselor on `group.event`, the anchor); a group mailbox role is `proposeGroupMailbox` then `completeGroupMailbox`. The `root_copy` lines after a rotation come from a command-owned `RootReplicator` (`prompt` then `processOnce`) over the persisted `rrsn` marker, through `runtime.rootReplicator`, the replicator every writable runtime composes (except under `registryRoots: "refuse"`); the marker makes a second process's pass safe.

Legacy IPEX conversation is library code for single-signature controllers (`app/ipex/ipex-conversation.ts`: `sendIpexApply/Offer/Agree/Spurn`, `ipexExchangeStatus`, `waitForIpexExchange`). A send validates the prior (`requireIpexPrior`), signs one exn, accepts it locally and awaits the Poster outcome, so the host must run the Poster worker (`tufa` wraps the call in `withRuntimeWorkers`). Status is `unknown | awaiting-reply | replied` from `exns`, `erpy` and `reger.saved`; durable state records acceptance, not delivery. Re-answering a prior is refused ("already has an accepted response"); apply and an un-agreed grant are not idempotent and author a new exn each call. Grant, admit and credential settle are library code too (`app/ipex/ipex-granting.ts`: `sendIpexGrant`, `sendIpexAdmit` as the holder's consent call, idempotent `settleGrantCredential`; the wait is `waitForIpexExchange(..., { until: "credential-saved" })`). `deliver: false` returns the signed bytes for `--out` export. Admit and un-agreed grant behave as before: a second admit is refused by the prior check, a repeated grant authors a new exn. A crash between local acceptance and delivery is not recoverable by re-running a prior-bound verb (it is refused); only a future explicit resend would fix that. Group branches stay in the CLI until the group proposal API replaces them.

Single-signature DH issuance is library code (`app/ipex/issuance.ts`). `IssuanceOperations` holds a live in-memory table; `processOnce` is the only worker and acts solely for operations the user began (`proposeIssuance` (or `prepareIssuanceGrant` then `beginIssuance(grant)`) signs the Grant, approves DH, signs the query and holds the anchor authorisation in memory, so one consent covers the later KEL anchor). There is no operation store (deleted with `PresentationOperationStore` and `UnblindingOperationStore`): status is the live table plus what the protocol stores prove (pending Grant and deadline, held Keeper root, registry head, accepted Grant, accepted Admit in `erpy`). Lost on reload by design: in-memory phases, `abandoned`/`failed` reasons, consent times, delivery of the issuer's final proof support; a Grant the issuer prepared but never began, or an issuer crashed between staging and anchoring (recovery is a planned follow-up), reads `interrupted`; an abandoned holder reads `awaitingExchangeConsent` again. Memory only: DH keys, witness codes, authorisation, resend timers. After a restart the first `processOnce` scans the pending exchange escrow once and nothing is signed: an issuer that had not anchored, or whose root was never retained, reads `interrupted`; a holder with a pending Grant and a root held for the registries it discloses is adopted live (`Dhke.resume`, role-neutral, no ephemeral key) and waits at `rootRetained`, and `receive` runs the existing `Dhke.finish` as soon as an update is accepted, which proves the held root against that update (a root from another exchange fails with a reason and the Grant is not accepted); an issuer whose update is already accepted is adopted the same way and `finish` skips staging and only verifies and sends proof support. Admit stays the holder's separate consent. A locked Keeper defers adoption. Past the Grant deadline nothing completes (`acceptPendingGrantProof` needs a live pending Grant): the holder reads `expired` and, if the update had arrived in time, the reason says to ask for a new Grant. Replace rule: `Dhke.approve` refuses a registry that holds a root unless `registryUncommitted` (head `rip`, nothing in the missing-anchor or out-of-order escrow); then the held root was never used and the new exchange overwrites it only inside its own retention (`Manager.putRegistryRoot(..., overwrite)`, rechecked just before), so an interruption before retention leaves the old root. One process refuses a second live operation on a registry. A staged-but-unanchored update (issuer crashed between stage and anchor) leaves the registry stuck behind the unchanged refusal; `RegistryAuthor.stage` would reuse it, but anchoring needs a user step this design omits. A root cannot have been copied while unused: every copy goes through `RegistryRoot.authorize`, whose `registry()` needs an accepted issuer-anchored update. A KERIpy peer keeps the old rule and refuses a second exchange on a registry it holds a root for: with a KERIpy holder the issuer needs a fresh registry. DH owners must exist before traffic (`runtime.ipex.dhke(hab)` at wallet open) or queries drop as `missingProcessor`. The runtime never writes wallet inventory; the embedder reacts to the `issuance` change. Holder: `approveIssuanceExchange` is the DH consent; `processOnce` answers the query, waits for the issuer's registry update and finishes the Grant, leaving `awaitingAdmitConsent` (`needs: "admit"`); `admitIssuance(deps, ...)` is the separate Admit consent. It signs and accepts locally, works for any accepted v2 Grant (creating the record when no DH ran) and returns before delivery (`deliverIssuanceAdmit`), so an embedder records its inventory (the wallet's `recordAdmission`) between the two. `tufa ipex --issue/setup/admit` are thin callers and do exactly that. Group DH issuance is the same owner (`app/ipex/group-issuance.ts`): `prepareGroupIssuance`, `proposeGroupIssuance` (custodian) and `approveGroupIssuance` (issuer members); the group is derived from the Grant or proposal, the coordinator is an optional pin (default the latest establishment event) and `groupIssuanceElection` reads the elected custodian,, `approveGroupIssuanceExchange` (holder group) are the consents; `followGroupIssuanceProof` is not one (it signs nothing and serves an issuer or holder member that contributes nothing to DH, such as a signing member of weight 0, which can no longer consent once the group finished without it): the owner's `ISSUANCE_SWEEP_MS` sweep begins the same proof-only follow by itself once the custodian's `/multisig/ipex-proof` wrapper is stored (the proof's sender names the custodian; a root copy cannot, any holder sends them), and the explicit call is idempotent with it; `processOnce` runs `stepGroup` (own proposal, Grant authentication, `dh.approve`, custodian evidence and query, wrapper intake and contribution, `proposeRegistryEvent` for the BUP, `finish`, proof broadcast). The DH child wrappers (`/multisig/qry`, `/multisig/rpy` with child `/ipex/dhke`) are delegated once per runtime by a structural handler (the multiplexor refuses a second registration, so group commands drive `runtime.operations.issuance`, never a second table); operation-specific checks run at intake and stored wrappers are recovered when an operation starts, so a wrapper that arrived before a member consented is not lost. Only the protocol stores are durable: a member that reloads reads `awaitingExchangeConsent` and consents again (signatures are deterministic); a custodian that reloaded after retaining its root reads `interrupted` because the frozen coordinator and custodian are not stored. Other issuer members approve the BUP as a separate proposal, and root copies come from the runtime's replicator (`rrsn.`), never from the command. A group's v2 IPEX messages (its Admit, a group Grant) are `runtime.operations.groupIpex` (`app/ipex/group-ipex.ts`): `proposeGroupAdmit`/`proposeGroupIpex` and `approveGroupIpex` are the member consents (they sign or reuse the recorded contribution and accept it locally); `processOnce` publishes the wrapper (a briefly offline member is retried with `RetryBackoff` up to `GROUP_IPEX_RETRY_BOUND_MS`), collects the other members' stored contributions, and lets the elected lead send the completed message; `groupIpexStatus` derives from the stores (accepted reads `done`, a stored proposal with no live operation reads `awaitingConsent`, and approving again reuses the recorded signature); lost on reload: whether the lead had delivered. A member that did not sign a message the others completed (weight 0, say) accepts it with no call, on receipt or on the owner's `GROUP_IPEX_FOLLOW_MS` sweep (`groupIpexFollowable`), and reads `done`. `tufa ipex` group admit/join are callers. Group Unblind is the same `UnblindingOperations` owner: a group disclosee uses `requestUnblind` with a `proposer`, a group discloser member `answerUnblind`; the Unblind child wrappers (`/multisig/qry`/`rpy` with child `/ipex/unblind`) are delegated once per runtime by a structural handler like DH's, a group threshold query is resent unchanged (one member cannot re-date it), and the group steps are `stepGroup` in `unblinding-workflow.ts`. A group Grant is presented with `proposeGroupPresentation` (body frozen once, then `groupIpex` approval and lead delivery); with `presentationRegistry` the same call proposes the registry update and the group IPEX owner signs the Grant contribution once the update is accepted (`proposeGroupIpexAfter`; the wait is data, `GroupIpexPrerequisite` `{anchor, grant, opening}`, read on each tock, never a stored closure; a superseded anchor or TEL event ends it `failed`, an unapproved update waits until abandoned). The exact-file group presentation is `presentation-files.ts` (prepare/resume) plus `deliverPreparedGrant`; the file is only transport. Every owner delivers through `DeliveryOutbox` (`runtime/delivery-outbox.ts`): a failure keeps the bytes and retries with a doubling delay up to the Grant deadline (or a stated bound where there is none), so no delivery failure ends an operation on its own. The issuance owner rescans for resumable Grants every `ISSUANCE_SWEEP_MS`; `deriveGroupCustody` refuses a member that was sent a `/registry/root` copy.
Single-signature DH issuance is library code (`app/ipex/issuance.ts`). `IssuanceOperations` holds a live in-memory table; `processOnce` is the only worker and acts solely for operations the user began (`beginIssuance` signs the Grant, approves DH, signs the query and holds the anchor authorisation in memory, so one consent covers the later KEL anchor). There is no operation store (deleted with `PresentationOperationStore` and `UnblindingOperationStore`): status is the live table plus what the protocol stores prove (pending Grant and deadline, held Keeper root, registry head, accepted Grant, accepted Admit in `erpy`). Lost on reload by design: in-memory phases, `abandoned`/`failed` reasons, consent times, delivery of the issuer's final proof support; a Grant the issuer prepared but never began, or an issuer crashed between staging and anchoring (recovery is a planned follow-up), reads `interrupted`; an abandoned holder reads `awaitingExchangeConsent` again. Memory only: DH keys, witness codes, authorisation, resend timers. After a restart the first `processOnce` scans the pending exchange escrow once and nothing is signed: an issuer that had not anchored, or whose root was never retained, reads `interrupted`; a holder with a pending Grant and a root held for the registries it discloses is adopted live (`Dhke.resume`, role-neutral, no ephemeral key) and waits at `rootRetained`, and `receive` runs the existing `Dhke.finish` as soon as an update is accepted, which proves the held root against that update (a root from another exchange fails with a reason and the Grant is not accepted); an issuer whose update is already accepted is adopted the same way and `finish` skips staging and only verifies and sends proof support. Admit stays the holder's separate consent. A locked Keeper defers adoption. Past the Grant deadline nothing completes (`acceptPendingGrantProof` needs a live pending Grant): the holder reads `expired` and, if the update had arrived in time, the reason says to ask for a new Grant. Replace rule: `Dhke.approve` refuses a registry that holds a root unless `registryUncommitted` (head `rip`, nothing in the missing-anchor or out-of-order escrow); then the held root was never used and the new exchange overwrites it only inside its own retention (`Manager.putRegistryRoot(..., overwrite)`, rechecked just before), so an interruption before retention leaves the old root. One process refuses a second live operation on a registry. A staged-but-unanchored update (issuer crashed between stage and anchor) leaves the registry stuck behind the unchanged refusal; `RegistryAuthor.stage` would reuse it, but anchoring needs a user step this design omits. A root cannot have been copied while unused: every copy goes through `RegistryRoot.authorize`, whose `registry()` needs an accepted issuer-anchored update. A KERIpy peer keeps the old rule and refuses a second exchange on a registry it holds a root for: with a KERIpy holder the issuer needs a fresh registry. DH owners must exist before traffic (`runtime.ipex.dhke(hab)` at wallet open) or queries drop as `missingProcessor`. The runtime never writes wallet inventory; the embedder reacts to the `issuance` change. Holder: `approveIssuanceExchange` is the DH consent; `processOnce` answers the query, waits for the issuer's registry update and finishes the Grant, leaving `awaitingAdmitConsent` (`needs: "admit"`); `admitIssuance(deps, ...)` is the separate Admit consent. It signs and accepts locally, works for any accepted v2 Grant (creating the record when no DH ran) and returns before delivery (`deliverIssuanceAdmit`), so an embedder records its inventory (the wallet's `recordAdmission`) between the two. `tufa ipex --issue/setup/admit` are thin callers and do exactly that. Group DH issuance is the same owner (`app/ipex/group-issuance.ts`): `prepareGroupIssuance`, `proposeGroupIssuance` (custodian) and `approveGroupIssuance` (issuer members); the group is derived from the Grant or proposal, the coordinator is an optional pin (default the latest establishment event) and `groupIssuanceElection` reads the elected custodian,, `approveGroupIssuanceExchange` (holder group) and `followGroupIssuanceProof` are the consents (follow signs nothing and serves an issuer or holder member that contributes nothing to DH, such as a signing member of weight 0, which can no longer consent once the group finished without it); `processOnce` runs `stepGroup` (own proposal, Grant authentication, `dh.approve`, custodian evidence and query, wrapper intake and contribution, `proposeRegistryEvent` for the BUP, `finish`, proof broadcast). The DH child wrappers (`/multisig/qry`, `/multisig/rpy` with child `/ipex/dhke`) are delegated once per runtime by a structural handler (the multiplexor refuses a second registration, so group commands drive `runtime.operations.issuance`, never a second table); operation-specific checks run at intake and stored wrappers are recovered when an operation starts, so a wrapper that arrived before a member consented is not lost. Only the protocol stores are durable: a member that reloads reads `awaitingExchangeConsent` and consents again (signatures are deterministic); a custodian that reloaded after retaining its root reads `interrupted` only while its registry update still awaits the other members' approval: after retaining its root and an accepted update it resumes, because `deriveGroupCustody` recovers the frozen coordinator and custodian from the stores. Other issuer members approve the BUP as a separate proposal, and root copies come from the runtime's replicator (`rrsn.`), never from the command. A group's v2 IPEX messages (its Admit, a group Grant) are `runtime.operations.groupIpex` (`app/ipex/group-ipex.ts`): `proposeGroupAdmit`/`proposeGroupIpex` and `approveGroupIpex` are the member consents (they sign or reuse the recorded contribution and accept it locally); `processOnce` publishes the wrapper (a briefly offline member is retried with `RetryBackoff` up to `GROUP_IPEX_RETRY_BOUND_MS`), collects the other members' stored contributions, and lets the elected lead send the completed message; `groupIpexStatus` derives from the stores (accepted reads `done`, a stored proposal with no live operation reads `awaitingConsent`, and approving again reuses the recorded signature); lost on reload: whether the lead had delivered. `tufa ipex` group admit/join are callers.

Single-signature IPEX presentation is library code (`app/ipex/presenting.ts`). `present` is the one consent (Offer, Grant with optional presentation-proof BUP, Apply, Agree, Spurn): it signs, takes the exchange into local intake and returns; `PresentationOperations.processOnce` only delivers the signed bytes through the shared `DeliveryOutbox` (a doubling delay until the Grant's deadline, or a 10 minute bound for an exchange with no deadline; an active status reports `failure`, and `PresentOptions`/`maxAttempts` are gone), never signs, and ends at the Grant's original deadline. Memory holds the bytes, so a record active with no live operation reads `interrupted`. `presentationStatus` also reads the peer's answer from `erpy`/`exns`. `preparePresentation` is the `--out` path. Group identifiers are refused; `tufa ipex` keeps the group Grant branch until the group proposal API.

Single-signature IPEX Unblind is library code (`app/ipex/unblinding-workflow.ts`). `requestUnblind` (disclosee: approves the live Grant, signs the query) is the only consent step. The discloser has none: it consented by signing the presentation Grant, so its owner answers an authenticated query for a live Grant that identifier sent (resolved from stored rows, so it survives a restart) and `processOnce` adopts and delivers the reply; KERIpy keeps its own local approve gate, the wire is unchanged. `UnblindingOperations.processOnce` sends and resends the unchanged query each second, delivers the reply, finishes the Grant and ends at the Grant's original deadline (`expired`); a record active with no live operation reads `interrupted` and nothing is sent. Owners come per identifier (`runtime.ipex.unblind(hab)`). Completion creates no Admit. The party is derived from the Grant (`requestUnblind(ops, grant, options?)`, `answerUnblind(ops, grant, options)` for a group discloser, with `UnblindingOptions.proposer`); group Unblind runs in the runtime (`runUnblind` in Tufa is one caller). An Unblind request a discloser owes a reply to is persisted in `Baser.heldu`.

The runtime always composes `runtime.operations` (`IssuanceOperations`, `PresentationOperations`, `UnblindingOperations`, in-memory live tables; `operationStores.derived` is the one embedder port and defaults to `BaserDerivedUpdateStore` over `RegBaser.dvus.`; presentation status is derived from the stored signed exchange and the peer's `erpy` answer, and `resendPresentation(said)` rebuilds the wire from stored signatures with `storedExchangeWire`, signing nothing) and, with a registry root owner, `runtime.rootReplicator` (`app/runtime/operation-owners.ts`). `runAgentRuntime` runs one owner fiber (`operationOwnersDo`): one input Deck (`runtime.ownerWork`) feeds it, each pass runs the five owners in order and steps every live operation, stored rows are scanned only for what a packet names (all of them on `started`), and it sleeps to the earliest retry, resend or expiry any owner holds; an operation is stepped by one caller at a time (`OperationTurn`), and a pass that skipped one is woken by `released`; a delivery that never returns holds the other owners up until its Grant deadline; the owner loop, the KEL publisher loop and the Counselor's forwarding catch nothing, because every remote, network or validation outcome is a typed result below them, so what escapes (a store fault, `MissingDurableStateError`, a signer error past `canSign`) ends `runAgentRuntime`, while a halt returns and is not a fault (a peer-supplied registry id that is not canonical is a "not held" lookup in `Manager`, never a throw); the replicator re-derives a group's copies when a `kel`, `habitat` or `root` packet names the group, a member or a root it retained, and a root that arrived as a copy is left to its sender. The issuance loop resends a freshly signed DH query every second (`Dhke.requery`: same keys and scope, new `dt`, SAID and signatures, inside the live consent; with the Keeper locked the last query repeats). An identical resend is a KRAM replay drop for a peer that took the first query and lost it before consenting (a pre-consent query is persisted in `Baser.heldq` as well as held in memory, so a reload no longer loses it; no `ipexQueries` option exists), and the sender cannot know the peer's windows. The Unblind loop resends the signed query unchanged and re-dates it with `Unblind.requery` once it is older than the sender's own single-key KRAM window (`singleKeyQueryWindow`, `ctyp.` row for `qry`); group queries cannot be re-dated by one member, so a group requester or issuer resends the same bytes with a doubling gap (1 s to 8 s, `ThresholdQueryResend`) and stops once the query's own `dt` is older than the multi-key KRAM window (`multiKeyQueryWindow`), while the operation keeps waiting to its deadline; a receiver treats a copy whose wire (body and every attachment) equals the query it accepted as a duplicate (`Dhke.processQuery`, `Unblind.processQuery`): no verification or `sign` contribution, and the stored reply re-sent at most once per base interval; what is owed is derived from state and recorded in `Baser.rrsn.` (see ACDC learnings), so there is no ledger option and no off switch, and a CLI command with its own replicator shares the record. `IpexAuxiliaries` creates a DH owner for every local identifier at construction, before each DH dispatch and on the loop, so a first query is never unowned.

<<<<<<< HEAD
Every wait has a due time and an end, listed in `docs/design-docs/runtime/WAITING_WORK_POLICY.md`; change the record with the value. `withinAttempt` (`app/transport/attempt.ts`, 30 s) goes around every network attempt, body read included, and its `TransportError` follows the caller's ordinary unreachable-peer path. A fake HTTP peer that never answers must reject on `request.signal`, or closing the attempt hangs. `HUMAN_WAIT_MS` (`app/runtime/human-wait.ts`, 7 days) ends delegation and group event waits; a pass tries the work before it judges the age.

Background loops (`app/runtime/doing.ts`) are packet workers or fixed-tock doers. A packet worker sleeps on one input Deck or its earliest retry or expiry time, runs a pass and rests one tock; with nothing waiting it arms no timer. Store objects send typed facts where state is committed, on a change only; `fact-router.ts` is their one reader and `factWiring` in `agent-runtime.ts` is the list of who depends on what; `started` covers stored rows. A retry never goes through a public arrival method (it would announce its own row and wake itself). A missing fact is a bug a test must catch: tests of these workers never advance a clock past a deadline to make work run. Never hand a helper a readiness check (`OwnerWake` and `operations.wake` are gone). `cueDo` is the only reader of `runtime.cues`: ingress never reads it. A request that returns its own answer makes a `Deck<ReplyPacket>`, claims it (`runtime.replies.claim(runtime.protocol.requestKey(frame), deck)`) before it dispatches, uses the packet only when its own decision authorizes it, and in `finally` closes the claim and calls `respondant.oweUnused(deck)`, because a claim takes the answer from the workers and dropping it loses a receipt or another asker's replay; copies of one query share one `qnfs` row and one answer, so the claims count waiting copies (`recordWaiting`) and the answer also goes to the responder when more wait than claim; `ProtocolProcessor.publishCues` is the one producer. An HTTP `mbx` answer is on the Deck when dispatch returns, so only a TCP `logs`/`ksn` query in escrow waits (30 s). `Respondant` is a worker (`owe`, `respondDo`) that signs as the answer's local `src`, or as a local listed witness, and parks what it cannot sign for an hour; a test that runs no workers uses `settleCues` (`test/support/cues.ts`). The query release after a witnessed event needs the witness's own receipt stored first, so it comes one escrow pass after the receipt. Queries for missing evidence (replies, transaction-state notices, pending exchanges, introductions) are asked on arrival, then after 8 s doubling to 60 s (`core/ask-schedule.ts`); an item with nothing to ask holds no time. `packetOrDue` sleeps past `MAX_TIMER_MS` (2,147,483,647 ms) in pieces, and `runAgentRuntime` releases its fact ports even when a worker fails at startup. Production tocks: owners 50 ms (`ownerPacing`), KEL publisher 250 ms (`publisherPacing`), the rest after a packet worker's pass and the poller's worker selection 31.25 ms (`protocolPacing`, `pollerPacing`), signal expiry one second; fixed-tock sweeps run on tock 0 and every `sweepTocks`. A host may slow the tocks (background tab, battery). Retry and back-off waits are injectable (`RetryPolicy`: `operationRetry`, `counselorReceiptRetry`, `kelPublishRetry`; `issuanceQueryResendMs`; `mailboxPolling`). Every owner's delivery goes through one `DeliveryOutbox` (doubling delay, `failure` on an active status). `validateSchema` caches compiled validators per store by verified root SAID (256 per store, oldest evicted). The mailbox poller is a state machine (`PollOutcome`, `nextPoll`): it never posts the KEL, a 403 and a served poll go onto the publisher's `polls` deck as `MailboxPollCue` records (`unauthorized` repairs, `polled` re-arms a timed-out entry), `MailboxPoller.prompt(pre)` re-selects an identifier's workers, and an accepted `/end/role` reply emits an `endRoleSaved` cue whose cue pass prompts the publisher and poller. Components never call each other through `onX` hooks, listener sets or readiness observers: they push records onto decks wired by composition, or the requester passes its own reply Deck. Single-signature holders use the `receiveIssuance` / `admitAndDeliver` workflows (`receive-issuance.ts`); group issuance derives the group from the Grant and takes an optional coordinator pin (`groupIssuanceElection`, `proposeGroupIssuance`, `approveGroupIssuance`).
||||||| ff36070d
Background loops (`app/runtime/doing.ts`) are packet workers or fixed-tock doers. A packet worker sleeps on one input Deck or its earliest retry or expiry time, runs a pass and rests one tock; with nothing waiting it arms no timer. Store objects send typed facts where state is committed, on a change only; `fact-router.ts` is their one reader and `factWiring` in `agent-runtime.ts` is the list of who depends on what; `started` covers stored rows. A retry never goes through a public arrival method (it would announce its own row and wake itself). A missing fact is a bug a test must catch: tests of these workers never advance a clock past a deadline to make work run. Never hand a helper a readiness check (`OwnerWake` and `operations.wake` are gone). `cueDo` is the only reader of `runtime.cues`: ingress never reads it. A request that returns its own answer makes a `Deck<ReplyPacket>`, claims it (`runtime.replies.claim(runtime.protocol.requestKey(frame), deck)`) before it dispatches, uses the packet only when its own decision authorizes it, and in `finally` closes the claim and calls `respondant.oweUnused(deck)`, because a claim takes the answer from the workers and dropping it loses a receipt or another asker's replay; copies of one query share one `qnfs` row and one answer, so the claims count waiting copies (`recordWaiting`) and the answer also goes to the responder when more wait than claim; `ProtocolProcessor.publishCues` is the one producer. An HTTP `mbx` answer is on the Deck when dispatch returns, so only a TCP `logs`/`ksn` query in escrow waits (30 s). `Respondant` is a worker (`owe`, `respondDo`) that signs as the answer's local `src`, or as a local listed witness, and parks what it cannot sign for an hour; a test that runs no workers uses `settleCues` (`test/support/cues.ts`). The query release after a witnessed event needs the witness's own receipt stored first, so it comes one escrow pass after the receipt. Queries for missing evidence (replies, transaction-state notices, pending exchanges, introductions) are asked on arrival, then after 8 s doubling to 60 s (`core/ask-schedule.ts`); an item with nothing to ask holds no time. `packetOrDue` sleeps past `MAX_TIMER_MS` (2,147,483,647 ms) in pieces, and `runAgentRuntime` releases its fact ports even when a worker fails at startup. Production tocks: owners 50 ms (`ownerPacing`), KEL publisher 250 ms (`publisherPacing`), the rest after a packet worker's pass and the poller's worker selection 31.25 ms (`protocolPacing`, `pollerPacing`), signal expiry one second; fixed-tock sweeps run on tock 0 and every `sweepTocks`. A host may slow the tocks (background tab, battery). Retry and back-off waits are injectable (`RetryPolicy`: `operationRetry`, `counselorReceiptRetry`, `kelPublishRetry`; `issuanceQueryResendMs`; `mailboxPolling`). Every owner's delivery goes through one `DeliveryOutbox` (doubling delay, `failure` on an active status). `validateSchema` caches compiled validators per store by verified root SAID (256 per store, oldest evicted). The mailbox poller is a state machine (`PollOutcome`, `nextPoll`): it never posts the KEL, a 403 and a served poll go onto the publisher's `polls` deck as `MailboxPollCue` records (`unauthorized` repairs, `polled` re-arms a timed-out entry), `MailboxPoller.prompt(pre)` re-selects an identifier's workers, and an accepted `/end/role` reply emits an `endRoleSaved` cue whose cue pass prompts the publisher and poller. Components never call each other through `onX` hooks, listener sets or readiness observers: they push records onto decks wired by composition, or the requester passes its own reply Deck. Single-signature holders use the `receiveIssuance` / `admitAndDeliver` workflows (`receive-issuance.ts`); group issuance derives the group from the Grant and takes an optional coordinator pin (`groupIssuanceElection`, `proposeGroupIssuance`, `approveGroupIssuance`).
=======
Background loops (`app/runtime/doing.ts`) are packet workers (`workerDo`); there is no fixed-tock loop and no sweep. A worker sleeps on one input Deck or its earliest retry or expiry time, runs a pass and rests one tock; with nothing waiting it arms no timer. Store objects send typed facts where state is committed, on a change only; `fact-router.ts` is their one reader and `factWiring` in `agent-runtime.ts` is the list of who depends on what; `started` covers stored rows. A retry never goes through a public arrival method (it would announce its own row and wake itself). A missing fact is a bug a test must catch: tests of these workers never advance a clock past a deadline to make work run. Never hand a helper a readiness check. A component a CLI may leave unstarted takes packets through a `WorkPort`, which discards them until its loop connects. Apply an expiry before the `canSign` check that parks an item. A timed repeat of a question must go onto the application's cue Deck, not the protocol's private `rvy.cues`, which only message intake empties. `cueDo` is the only reader of `runtime.cues`: ingress never reads it. A request that returns its own answer makes a `Deck<ReplyPacket>`, claims it (`runtime.replies.claim(runtime.protocol.requestKey(frame), deck)`) before it dispatches, uses the packet only when its own decision authorizes it, and in `finally` closes the claim and calls `respondant.oweUnused(deck)`, because a claim takes the answer from the workers and dropping it loses a receipt or another asker's replay; copies of one query share one `qnfs` row and one answer, so the claims count waiting copies (`recordWaiting`) and the answer also goes to the responder when more wait than claim; `ProtocolProcessor.publishCues` is the one producer. An HTTP `mbx` answer is on the Deck when dispatch returns, so only a TCP `logs`/`ksn` query in escrow waits (30 s). `Respondant` is a worker (`owe`, `respondDo`) that signs as the answer's local `src`, or as a local listed witness, and parks what it cannot sign for an hour; a test that runs no workers uses `settleCues` (`test/support/cues.ts`). The query release after a witnessed event needs the witness's own receipt stored first, so it comes one escrow pass after the receipt. Queries for missing evidence (replies, transaction-state notices, pending exchanges, introductions) are asked on arrival, then after 8 s doubling to 60 s (`core/ask-schedule.ts`); an item with nothing to ask holds no time. `packetOrDue` sleeps past `MAX_TIMER_MS` (2,147,483,647 ms) in pieces, and `runAgentRuntime` releases its fact ports even when a worker fails at startup. Rest after a pass: owners 50 ms (`ownerPacing`), KEL publisher 250 ms (`publisherPacing`), everything else 31.25 ms (`protocolPacing`, `pollerPacing`). A host may slow the tocks (background tab, battery). Retry and back-off waits are injectable (`RetryPolicy`: `operationRetry`, `counselorReceiptRetry`, `kelPublishRetry`; `issuanceQueryResendMs`; `mailboxPolling`). Every owner's delivery goes through one `DeliveryOutbox` (doubling delay, `failure` on an active status). `validateSchema` caches compiled validators per store by verified root SAID (256 per store, oldest evicted). The mailbox poller is a state machine (`PollOutcome`, `nextPoll`): it never posts the KEL, a 403 and a served poll go onto the publisher's input Deck as `polled` packets (`unauthorized` repairs, `served` re-arms a timed-out entry), and `kel`, `endRole`, `location`, `habitat` and `signerHeld` packets re-select the workers they name. Components never call each other through `onX` hooks, listener sets or readiness observers: they push records onto decks wired by composition, or the requester passes its own reply Deck. Single-signature holders use the `receiveIssuance` / `admitAndDeliver` workflows (`receive-issuance.ts`); group issuance derives the group from the Grant and takes an optional coordinator pin (`groupIssuanceElection`, `proposeGroupIssuance`, `approveGroupIssuance`).
>>>>>>> origin/master

WitnessInquisitor owns pending requests and one current attempt, never workflow observers.
Concrete query operations own accepted-state waits; the composition routes live
key-state facts once into an explicitly supplied command-owned Deck with one
noticer consumer. Only received, validated/persisted KSNs produce keyStateSaved;
ordinary KEL acceptance is observed through the accepted-state store. Runtime
pending state describes sending, while the invoking operation represents active semantic work. Tufa owns
query command display after close; the library (`app/queries/query-workflows.ts`)
owns workflow choice, worker spawn and the elapsed-deadline race, so a CLI is a thin
caller. An unsatisfied deadline fails without OOBI catch-up. Key-state query status is
process-local (its cue leaves no durable record); anchor status is durable. OOBI
resolution likewise lives in `app/bootstrap/oobi-resolving.ts`: begin queues, status
reads the Oobiery records, resolve is begin plus an observing wait. HTTP queries acknowledge intake and send-only
HTTPMessenger binds an endpoint and HTTP
client without protocol state or a clock. TCPMessenger binds its endpoint and clock;
only duplex replies need a protocol receiver. Ordinary sendSource means per-message
HTTP iteration or raw source output for TCP, not a whole-stream HTTP PUT. Each HTTP
frame's body picks its shape, as KERIpy HTTPMessenger does since PR 1751: a
JSON/CBOR/MGPK frame is a detached-attachment POST; a native CESR frame (kind CESR,
counter-prefixed body) is one whole PUT of the serialized frame in its source domain
with Content-Length and CESR-DESTINATION, no CESR-ATTACHMENT/CESR-Genus and no media
fallback. Native-ness comes from the parsed frame, never a caller option.
Concrete messenger factories select resolved HTTPS/HTTP/TCP URLs without looking up
identity preferences. HTTPStreamMessenger sends one prepared opaque PUT and returns
owned response bytes; TCPStreamMessenger uses the existing raw writer. Neither
adds a queue, worker, receive callback or payload-persistence framework. Poster
selects those operations from admission intent; no Habery/global framing preference
or CLI override remains. Queries and mailbox polling use ordinary signed POSTs. Mailbox polling shares
CESR egress's exact Falcon media-refusal predicate and joins refused-response
cleanup before one alternate media submission of the same signed query. Cursor
publication still follows successful consumption.
Forwarded mixed-genus streams declare each prepared frame's actual genus, including
legacy introductions, so a v2 parser cannot misread their counters. Entirely v1
streams retain unqualified legacy framing for old peers. Transport stays opaque.
No CueSink, generic preparation/delivery wrapper, custom-emission injector or no-op
query sender remains. A claimed answer is one packet, so both TSN replies arrive
together. Current authorization defeats old matching answers. TCP retains request-owned replies; HTTP ordinary queries return 204 and
publish through Respondant/Poster. Authorized mbx requests retain SSE.

QueryRequest has one required q body and target. signer is a local AID resolved
from Habery; src is the remote attester. An unavailable explicit signer never falls
back. Otherwise choose the configured Hab or sole Hab; never guess among several.
Keep pending identifiers, not Hab objects. Query preparation captures that signer's
introduction, endpoint and exact bytes. Follow KERIpy random selection within the
first controller/agent/witness role, or within an explicit witness list; no mailbox
query fallback. Missing selected locations remain visible. endsFor retains empty
location maps while preserving the existing allowed/enabled authorization filter.
Failed/cancelled attempts are consumed; unresolved requests rotate and close joins
output before clearing. Anchor queries
ask each eligible attester once, or retain one deferred request. Completion uses
accepted seal/key/TEL state. Schema/credential hints stay notify-only; prebuilt reply
routes stay in their serder and typed TSN state serializes at Hab interpretation.
See [query contracts](../../docs/design-docs/runtime/QUERY_REPLY.md).

## Cancellation, stores and replay

Acquire resources before their work children. Abort I/O, join children and return
iterators before releasing stores. Register Promise cleanup before leaves start;
bare yielding finally blocks can lose late failures during Effection halt. Suppress
only exact owned abort reasons/already-reported errors; preserve a lone foreign
failure's identity and preserve distinct cleanup failures. Interrupt/join actual I/O
before reader release. HTTP relies on native Fetch abort for unread/blocked bodies;
Node 20 replacement body AbortErrors normalize to the owning cancellation reason.
External input abort stops waiting dispatch and active consumers, as well as reads;
check before pull and after results. Finite parser/codec APIs have no lifetime options.

Runtime borrows Habery/injected stores; defaults are owned. Readonly Haberies
create neither default registry. Legacy Regery owns Reger/Tevery/Verifier; v2 Regery
owns the RegBaser shared by IPEX/ProtocolProcessor. Inject actual processors, not service bags
or optional-method probes. Application entrypoints select optional registry owners
before effects; subordinate operations receive Regery/Reger, Reactor for byte input,
ProtocolProcessor for shared protocol work, or Poster for delivery.
Keep capability guards for explicitly injected optional stores and lifecycle guards.
Notifier borrows a required Signator, Noter and optional Signaler; runtime injection
must match its Signator and any explicitly supplied Noter/Signaler before acquisition.
Organizer borrows Baser and an explicit optional Signator; unsigned-read policy is
unchanged. Neither component discovers its signing dependency through Habery.
Factories own failed/unreturned acquisitions before reopen suspends; repeated close
and scope exit are harmless. Default Noter/Mailboxer use Habery's temp policy.
Acquire output after DBs so reverse teardown joins it first.

Replay captures prefix/FEL horizons; later events cannot extend them. Hydrate current
proofs on consumption and close cursors before yield. Witness SN replay preserves
insertion proems and excludes later FEL ordinals. Cyclic delegation/corrupt rows
still fail; numeric representation guards remain RangeErrors. Endpoint proof order
and original seals are canonical; exactly one cigar contributes a couple and no
proof fails. ReplyStreams tracks actual readers through EOF/cancel/shutdown. One
pull yields one source message; openNonEmpty settles empty-source cleanup before
null. Finite wrappers close their source iterators. Ordinary records need no leases.

## Transport and protocol completion

Lower TCP lends sockets/bytes without AgentRuntime/Reactor knowledge;
TCPMessenger owns application RX/TX and its parser/Kevery. Endpoint schemes prefer
HTTPS, HTTP, then TCP; no refusal-driven scheme fallback. Ordinary Poster traverses
controller/agent/mailbox roles, all direct endpoints then one random relay. A local
provider shortcut requires the composed store, not a sender match. Witness delivery
applies only without those roles. No delivery-mode selector remains. Signed
introductions retain their protocol role. Explicit replies enable duplex; standalone
send is transmit-only. It completes local end then joins close without requiring
peer EOF; a later receive reset does not downgrade completed output. Duplex still
requires processed receive EOF. Never open a second runtime just to receive replies.
Native callback/drain precedes the next outbound pull. socketBytes owns exclusive
reads and one pending pull; 64 KiB is granularity, not a memory guarantee. RX EOF
leaves TX alive; abort/failure/return destroy and join close. Drain deadlines are
absolute, not extended by activity. Shutdown stops acceptance and joins both
directions/listeners before stores. Recognized wire/peer failures stay connection-
local; infrastructure/cleanup failures reach the host.

Composition supplies HttpClient.request (completed finite bytes) and open
(scoped streaming response). FetchHttpClient constructs Request
before native fetch classification and owns response-read cancellation and joined
cleanup. It holds the Request and its signal strongly until the request scope ends: WebKit
drops a pending fetch's abort link when either is collected, after which abort never settles
the fetch or closes the connection. WebKit and Node 20 reject an abort with a fresh AbortError,
which is the cancellation, not a transport failure. Producers prepare finite HTTP bodies before requesting; no upload-source
factory or upload pump remains. Consumers borrow HttpStreamResponse metadata and body(signal) only through open;
finite HttpResponse bytes remain usable after request cleanup. Native Response never escapes.
Source/parser/consumer errors remain distinct; test clients explicitly produce
TransportError for simulated network failure. No client singleton identity check
controls failure handling. Header-timeout and SSE window policy remains with callers.
Enabled consoleLogger diagnostics write to stderr at every level; CLI data stays
on stdout. Preserve loglevel gating and the original message/metadata arguments.
HTTP scopes own fetch/body and preserve signal reasons. Pre-abort acquires
no fetch; only the owned header timeout becomes mailbox null. Positive peer HTTP
refusal is distinct from parser/source/storage/cleanup failure. Ordinary postCesr
sends require full successful response EOF, refuse redirects without replay and
wrap only native fetch/body failures in TransportError with their original cause.
HTTPMessenger consumes response bytes without interpreting protocol evidence;
postCesr/attemptPostCesr have no response callback. requestFrame lends response
metadata/body only within that request scope. Bounded SSE consumers remain immediately awaited in their source owner, preserving
backpressure, cursor ordering and consumer-plus-cleanup failures. A pull-only borrowed
iterator cannot observe consumer failure; add no queue/task or new closing protocol
solely to remove this local call. Named query/cursor consumers retain their response lifetime. Poster contains
TransportError only around actual send calls; unknown errors still propagate.
postCesr sends one request per frame (detached POST or native PUT); KERIpy's single
bulk PUT for a multi-message native stream is a documented wire difference.
Preserve authentication through media retries. Post-header failure terminates the
body and reports the original error. Signals must wake the host supervisor.

Local transmission/status proves no remote acceptance. Receipt completion requires
persisted indexed wigs for the requested event's accepted witness cohort, including
historical retrieval after witness replacement. Baser resolves interactions through
their preceding establishment, even empty cohorts. Missing dependencies remain
escrowed. GET without matching proof returns false; complementary fanout reads
verified indexed proof, never raw peer fields or unrelated receipts. Receipt owners
receive ProtocolProcessor and I/O dependencies explicitly; standalone entrypoints
compose minimal processing over the existing Habery.

TCP egress reaches domain code only through `HttpClient.tcp`. `FetchHttpClient` is pure
fetch; hosts with sockets construct `NodeHttpClient`. Reaching a `tcp:` endpoint without a
dialer throws `ValidationError`, so every CLI or test that can dial TCP must use the Node
client. A test that awaits a socket event can hang on that throw instead of failing.
`keri-ts/runtime` must not reach `node:` modules or the `Deno` global; TCP transport,
`NodeHttpClient`, `fileBytes` and `Configer` live in `keri-ts/runtime/node`, enforced by the
library boundary script. `openHabery` takes `cf`, `createConfig` or `skipConfig`; a factory
keeps config creation after store acquisition, so a failed store open leaves no config file.

## OOBI, DID, mailbox and notices

OOBI keeps its durable job row until terminal intake and joined cleanup. Cancellation
clears in-flight markers but retains retry ownership and accepted events. What a remote
party causes (`oobiJobFailure`: refused URL, relay-only refusal, `TransportError`,
`WireParseError`, other `ParserError`/`SyntaxError`/`RangeError` from a frame) ends that
job in `eoobi.`/`rmfa.` and removes its queued row; anything else propagates. Refuse at
intake what `isRequestableHttpUrl` refuses (`/oobis`, `/introduce`, multi-OOBI children).
Validate all child URLs before writes, then publish cues. Retrieval completion is not universal
acceptance; accepted resolution convergence excludes unsolicited receipt delivery
to static OOBI servers. Ingress/query/escrow dependencies still matter. Authenticator
uses status-only GET; cleanup failure cannot publish authorization.

DID resolution completes KERI/VDR input and escrows before hosted JSON/projection;
compare complete generated/hosted documents. Only explicit opening TransportError or non-ok status permits alternate URL fallback; injected TypeError,
body/parser/storage/cancellation/cleanup failure propagates. Static files capture
regular-file extents, ignore growth, reject truncation and join close. Dynamic
did.json opens no replay; broader lazy generation/export is deferred.

Mailboxer lives above Habery. fwd stores the inner message under recipient
authorization; reading requires current requester proof/threshold, not correlation
alone. `ForwardHandler` decides the child once: verify refuses a `/fwd` whose recipient
is not a prefix, whose topic is empty or not `storableTopic`, or whose child does not
parse as exactly one complete message, so nothing is stored, relayed or ingested.
`keepRawArrival` keeps only what a processor decided (accept, escrow, KRAM
pending/missing, unverified reply, a receipt with no decision; dispatch rejects
malformed fields first) and a storable topic. Keep protocol messages/cursors, not unsupported consumer inbox/acks. Poll
HTTP(S), alongside all current KEL witnesses. TCP-only providers do not suppress
witness polling. A shared provider AID has one worker and cursor even if authorized
as both mailbox and witness; locally controlled providers use ordinary HTTP intake.
Polling timeout overrides floor finite positive values with a 1 ms minimum;
missing/nonfinite/nonpositive values retain the header/poll defaults.
Each endpoint worker is a small state machine (`PollOutcome`: `served`, `no-response`, `unreachable`,
`unauthorized`, `refused`; `nextPoll(state, outcome)` -> state and `PollAction`). Only `served` resets the
backoff and polls again at once; the others wait on the host clock, 1 s doubling to 30 s
(`MailboxPoller.RefusalBackoff`), never in a tight loop. A `TransportError` from opening the connection or
reading the body (refused, DNS, reset) is `unreachable`, not a runtime failure; consumer errors, cancellation
and cleanup failures still propagate. A 403 means the provider cannot authenticate the requester against the
key state it holds: the poller does not post the KEL; it puts a `polled` packet (`unauthorized`) on the KEL
publisher's input Deck (the publisher forgets what the mailbox was given and posts the KEL again) and backs off.
A keri-ts mailbox host authorizes a group's poll when it is signed by a member whose own threshold
is met and who provably controlled a group-current key: the poll carries a signature by a key in both key lists, or
the host holds a verifying signature by such a key on an establishment event in the member's KEL (a listed key alone
proves nothing).
The runtime's `KelPublisher` tells the mailboxes on its own fiber, woken by the facts it depends on (`kel`, `receipt`,
`anchored`, `endRole`, `location`, `habitat`). The durable state is `Baser.kpub.`
(identifier, mailbox) -> last establishment SAID answered 2xx, plus `failed` when a publication used its budget;
what is owed is derived by comparing it with `kever.lastEst.d`, so a packet only wakes the fiber and a crash, a bare
`Hab.rotate` or a one-shot CLI (`completeEventOrThrow` runs a pass) are found by state. Gate: fully witnessed and,
for a delegated identifier, `aess` stored. A failed post backs off 1 s doubling to 60 s and is given up after 300 s
(`timed-out`, not retried alone); a new rotation, a new address or role, a successful poll of that mailbox, a
`prompt` or the next open re-arms it; a 403 forgets the record and
starts a fresh budget, until 403s without a served poll between them have lasted 300 s: then the entry is `timed-out`
and only the other reasons re-arm it. A 400/406 (KERIpy takes one message per request) counts as told: KERIpy does
not authenticate polls. The poller's 403 packet remains the safety net. An interaction event changes no keys,
which is all a mailbox checks, so it is not published. Wallets read `mailboxes.publication` /
`waitForPublication`, and `health()` reports `mailbox-unreachable` for a timed-out entry.
Remote SSE consumer completion precedes durable cursor advancement and the next
read. Stored positions are last-consumed; requests send next-wanted. MailboxPoller
retrieves only endpoint streams: batches carry pre/eid/messages, and eid is required.
There is no automatic local-store consumption or process-local recipient cursor.
Provider storage and its query/SSE readers remain independent: authorized fwd and
Poster local storage do not dispatch the stored message. Use direct HTTP/TCP or
explicit protocol intake for immediate recipient processing. Do not add an optional
local reader or infer its need from co-resident Mailboxer/controller objects.
EOF/timeout/cancel discards unfinished SSE events. Provider reads on demand, closes each LMDB
iterator before suspension and frames a row in 64 KiB chunks without a message cap.
Director close wakes polls/rejects new streams before stores close.

Notifier publishes transient Signaler hints only after durable mutation; false/
throw emits no hint and later signaling failure cannot roll back a notice. Borrowed
producers stay borrowed. Hosting owns the connected HTTP host/kernel and adapters;
Tufa retains CLI, indirect/role and witness TCP composition. KERI owns library/runtime/
DB. Bootstrap uses explicit config paths.

The maintained interop-kram owner checks single/group mailbox authentication in
both directions, including partial thresholds, replay, stale and foreign proofs.
SIGKILL/reopen cases retain provider/sender identity, exact pending proofs and
accepted cache state across actual processes; only the remaining member proof
completes the group, and post-restart replay cannot redispatch. Payloads are fixture
data. Separate witnessed TS IPEX cases complete apply through admit over the
KERIpy mailbox with single/two-of-two holders, three Python witnesses and real
issuance proofs. Group grant proof remains incomplete after one contribution,
then completes with the second; provider and recipient acceptance stay distinct.
Those cases use TS credential processors. Separate pairwise mailbox cases use
real Python StreamPoster/Poller and TS Poster/KRAM intake in both directions,
including independent two-of-two TS senders/recipients, three witnesses and
signed unregistered chain/branch partials. Delivered missing/unsigned ancestors
are refused before valid grants complete through admit. Exchange signed mailbox
endpoint authorization as well as KELs; otherwise routing may choose a witness
mailbox. Keep v1 witness KEL/OOBI context separate from v2 mailbox/IPEX framing.
TS presentation-cutoff cases preserve HTTP controls and add mailbox-carried grant
contributions/replay, delayed observer evidence and reopen with immutable receipt
time. Python may coalesce attachment groups and reorder group kinds: compare exact
signed bodies/signatures, ordered blind-state proofs and source seals rather than
incidental outer wrapper bytes. Missing proof material is not normalization.
Python public presentation-registry intake and witnessed process-crash combinations
remain unqualified; provider SIGKILL cases retain their separate assertions.
Packed minimum-Node, strict declarations, real native rows and composed disclosure/KRAM tests remain release
gates; source Deno or addon-loading smoke alone does not qualify them.
