# Runtime input, output and ownership

[ADR-0012](../../adr/adr-0012-progressive-nested-parser.md) requires buffered
complete-enclosure decoding. [ADR-0013](../../adr/adr-0013-simple-component-flows.md)
requires concrete component flows without application accounting. ResourcePolicy,
its errors, reservations and constructor plumbing are removed. No compatibility
policy, renamed ledger or queue/client/listener quota belongs here. A necessary
private socket constraint requires production evidence; use native backpressure.
Concrete cue ownership, synchronous protocol commits and shared CLI/host
workers are implemented. The [transport plan](../../plans/runtime/TRANSPORT_PLAN.md)
and [qualification plan](../../plans/qualification/QUALIFICATION_PLAN.md) retain
composed, failure/restart and installed-package evidence gates.

One runtime serves a Habery or command invocation. Provider storage is selected
with `enableMailboxStore` or an injected Mailboxer; there is no host mode.
Components receive the actual HttpClient and RuntimeClock separately. Application
roots call createAgentRuntime(hby, http, clock, options); required
collaborators have no options-bag override or lower-level production fallback. Baser, Habery,
Reactor, CLI and client constructors carry no shared accounting options.

`runtime.vdr` is the existing legacy Regery with its concrete Reger, Tevery and
Verifier; `runtime.acdc` is the independent v2 Regery. Both are null when a readonly
Habery receives no injected store/manager. Composition supplies the actual Tevery,
Verifier and v2 registry to ProtocolProcessor. Dispatch borrows the concrete processors and
never discovers them through a runtime or probes for optional processor methods.
The root constructs one Revery and supplies it to Tevery and ProtocolProcessor. Tevery owns
TSN route registration, proof/state admission and Broker dependency retries; its
escrow operation advances TEL dependencies before registry and credential notices.
TEL-only Tevery needs no Revery; registering TSN routes without one fails before
registering either route. ProtocolProcessor does not name individual TSN handlers.
`AgentRuntimeOptions.reger` and `.acdc` borrow caller-owned stores/managers; shutdown
closes only defaults it acquired. A legacy borrowed Reger gets runtime-created
processors using the same cue Deck. Application workflows may reject genuine
registry absence, without repeated class assertions or a replacement service bag.

## Routing references and operation boundaries

Routing and producer correspondence follow
[KERIpy 71438328](https://github.com/WebOfTrust/keripy/tree/7143832813cac6a394ab1faf9be83bb3372be87c).
Messenger completion and failure containment use
[GLEIF-IT b8626e1d](https://github.com/GLEIF-IT/keripy/tree/b8626e1d58770a4a480ea72a01acc5580278a9f2).
The references serve different purposes: scheme preference is HTTPS, HTTP, TCP
from the routing baseline, rather than the GLEIF revision's HTTP-first ordering.

| Owner / operation    | Endpoint selection                                                                                                                     | Completion boundary                                                  |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Ordinary Poster send | All controller endpoints, all agent endpoints, then one random mailbox; witness only without those roles                               | Concrete admitted event, with partial deliveries on failure          |
| Poster sendStream    | First present controller/agent/mailbox role, witness otherwise; all endpoints of a direct role or one relay for the whole finite batch | One admission/outcome for the ordered source batch                   |
| Poster sendExchange  | Same roles as ordinary send; each target gets the whole stream (one `/fwd` per frame when forwarded)                                   | One admission/outcome for key state, support and exn                 |
| Ordinary query       | One random endpoint in the first eligible controller/agent/witness role; supplied witness alternatives select within that list         | Transport intake followed by the workflow's accepted-state predicate |
| Mailbox polling      | All allowed providers and current KEL witnesses over HTTP(S); one worker per recipient/provider history                                | Awaited event consumption before durable cursor advancement          |

Explicitly addressed query attesters and AnchorQuerier's separate recovery requests
remain distinct from ordinary random selection. No mailbox-only query fallback or
user delivery-mode selector exists. Missing selected locations remain visible;
selection is not refusal-driven failover. Provider-local publication requires a
composed store and any eligible local provider AID, without requiring a URL or
matching the sender. It stores payloads without consuming them locally.

Accepted authorization remains mandatory. Unlike both donor `endsFor` methods,
TypeScript retains its existing `allowed || enabled` filter; ordinary cut rows
without either flag are excluded. Empty location maps remain selected endpoints
so missing configuration is reported rather than hidden by role promotion.
Stream construction deliberately corrects the donor's mixed-role wrapping and
local-EID lookup defects: direct targets receive signed source frames, relays
receive bound `/fwd` children, and local storage keeps the recipient stream.

Respondant, challenge/EXN/OOBI sharing, delegation, ordinary multisig,
credential/registry and endpoint-publication producers use ordinary sends. Initial
IPEX grant/admit/spurn, including their initial member proposals, use stream
admission; IPEX join signaling and completed output use ordinary sends. The
apply/offer/agree implementations use ordinary EXN delivery; the pinned donor's
corresponding commands are stubs. These are actual producer contracts, not modes
inferred from a route, topic or test fixture.

Runtime executable selection, the qualified Node container profile and memory
measurement boundaries are documented in [runtime memory](RUNTIME_MEMORY.md).
Runtime build choices do not introduce application accounting or change ownership.

## Input and state ordering

`Reactor.process(source, options)` owns its parser iterator in an Effection
operation. Its source factory receives the input operation's abort signal.
`chunkBytes`, `streamBytes`, `fileBytes` and `socketBytes` adapt actual inputs.
Chunk sizes control I/O granularity, not message size or memory admission.
`processBytes` supplies a finite value to the same buffered parser path:

```ts
yield * reactor.process((signal) => fileBytes(path, { signal }));
```

A counted enclosure must arrive completely before synchronous decoding of its
children. Independent complete messages can be processed before connection EOF.
A following body, explicit enclosure or genuine EOF establishes completion;
temporary lack of input does not. Parent-owned nested children remain evidence
inside their parent until their semantic consumer accepts them. Parent signatures
never authenticate children, and a later malformed sibling does not roll back
previously committed messages. FrameIntake, TcpRead, custom frame channels,
progressive cursors and parser-owned staging/disposal are removed.

`ProtocolProcessor.dispatch(frame, options, kvy)` returns the processed envelope and its exact
decision, plus mailbox authorization captured at the synchronous query decision
before optional escrow I/O. KRAM can return accumulated threshold proofs as
ordinary buffered data. Domain owners validate and commit synchronously; EXN
evidence preparation rechecks current state at that boundary. ProtocolProcessor
has no global lock: other inputs and escrow scans can progress during file I/O
or handlers. Each operation joins its own cleanup.

Network inputs (HTTP and TCP ingress, mailbox polling, witness ingress, the
Reactor's `process`/`processBytes`) take `IntakeOptions`: `local`, `mailboxAid`
and `escrows`. `DispatchOptions` adds `retained`, which only the finite credential
importer (`importCredentialStream`) sets, for a stream of history the caller
already holds, such as an exported disclosure. A retained v2 `exn`/`xip` skips
KRAM intake, whose window its original stamp passed long ago; KRAM's replay
protection guards live intake, not a local copy of accepted history. Nothing else
is relaxed: sender policy applies, the Exchanger authenticates every signature
against the sender's key state and runs the route's verify, escrows behave as
usual, and queries and replies still pass KRAM. The Exchanger records the fact in
the exchange's private metadata: route handlers see it on acceptance and on a
later escrow retry (the IPEX handlers then raise no notice), and the exchange has
no KRAM lifetime, so `exchangeExpiry` never reports it expired for its age.
`processMessages` forwards only the intake fields, so no byte source can mark
live input as retained.

An optional caller-owned `AuxiliaryQueryProcessor` is injected as
`ProtocolProcessor.qvy`. After sender policy and optional KRAM, it receives the
full v2 query envelope for routes not owned by the existing KEL, mailbox and TEL
processors. Signature presence is a dispatch prerequisite, not authorization:
the receiver verifies the complete author threshold and its explicitly approved
operation scope. It owns no parser, queue or transport through this interface.
KRAM hands complete accumulated sender signatures to query, reply, XIP and EXN
receivers as one establishment-bound group, preserving foreign evidence.

Dhke and Unblind opt their selected query route into authenticated full-query
retry. A repeated query needs an existing cache entry, its unchanged message
timestamp, no current partial pool, and a receiver time inside the original
cached window. KRAM reauthenticates the full incoming current sender threshold
without pooling or changing query cache/factor rows. The typed retry decision
passes that incoming envelope to the selected owner, which independently checks
proofs, explicit consent and the original Grant deadline. Cache presence alone
does not prove prior threshold completion. Ordinary query routes retain replay
refusal. A finite sender may retry the same frozen query when initial delivery
preceded recipient consent; retries never renew either lifetime.

Every runtime with a v2 registry store (that is, every runtime of a writable Habery; a read-only one has
`runtime.ipex === null`) composes the per-identifier owner registry, the operation owners and the root replicator,
with no option. `runtime.ipex.dhke(hab)` and `runtime.ipex.unblind(hab)` create and register one owner per
identifier and kind on first use, for identifiers that appear after the runtime exists; `release(pre)` removes both.
The registry supplies the owners' Exchanger, registry and Revery, registers the reply routes on the actual Revery,
and is the immutable `ProtocolProcessor.qvy`. Creating an owner grants no consent. DH and Unblind rely on the rows
only KRAM writes, so `approve` of either owner throws a "requires KRAM" error when the runtime's `kram` is off
(omitted leaves it off, as in KERIpy; enabled without `caches` applies `DEFAULT_KRAM_CACHES`); composition itself does
not need KRAM. Dispatch keys on sender plus transaction
id (`q.x` or `a.x`), because the messages name no recipient: `AuxiliaryQueryProcessor.claims`
admits a query, before KRAM, only when exactly one owner's `inTransaction` holds (an
approved operation, a stored Grant, or a group's own contribution awaiting KRAM pooling),
and replies select the owner at the shared Router resource. Anything else is an
unowned message, handled as with no owner configured.

The owner of a finite application is `runtime.ipex.dhke(hab)` or `.unblind(hab)`: it approves a selected Grant and drains its outgoing Deck. Construction
supplies no consent and starts no protocol operation. Commands still abandon their
scoped XID; explicit runtime close and scope exit also clear all process-local
approvals and retry bytes, zeroing owned pending DH scalar arrays on a best-effort
basis. Retained encrypted roots and public evidence are unchanged. Applications
stop and join workers before explicit runtime close; no operation restart ledger
or automatic Admit is introduced.

`Unblind({hab, exc, registry})` composes that query seam with
the existing Revery Router at `/ipex/unblind`. The disclosee explicitly approves the
retained live Grant; the discloser has no approval step, because it consented by signing that Grant: an
authenticated query for a live Grant the identifier sent (resolved from stored rows, so it survives a restart)
is answered automatically, bounded by the Grant's registry scope and original deadline. KERIpy keeps a
local approve gate; the wire is unchanged. `approve(grant, {states})` freezes that operation's ordinary-state
vocabulary (default `["issued", "revoked", ""]`), so one owner serves operations with different vocabularies. Only this v2 query route admits nested public BUPs;
the Unblind owner verifies their exact requested order, anchors and contiguous
accepted prefix before ordinary registry intake. Revery forwards the parsed reply
envelope so BSQ/BSS evidence survives KRAM signature accumulation. Route owners
validate allowed evidence families; forwarding neither authenticates openings nor
changes Revery's threshold/BADA rules. For individuals, Unblind's outgoing Deck
contains signed replies for caller delivery. Approval, cached proofs and retry bytes are local to
the owner and end at the original Grant deadline or terminal response.

Unblind finish supplies the minimum verified event openings to the same pending
Grant, or reverifies one live accepted Grant through its ordinary route before
atomically updating that Grant's nested proof rows and current observations.
Serialization occurs outside the writer; live scope, body/order and evidence
snapshot checks repeat inside it. Earlier admitted Grants remain unchanged.
No root disclosure or automatic Admit is part of this owner.

For groups, `start` and `respond` freeze a member's signing proposal and emit
`kin: sign` to the local group AID. `contribute(xid, proposal)` verifies that exact
body and its public suffix or minimum openings before adding the local member's
signature under the existing approval. It introduces no second consent stage.
Every query contribution carries the same public suffix; ordinary KRAM and Revery
own signature accumulation and threshold verification. Feed the contributions
through the same protocol intake in each member store. Full own-group intake
freezes an aggregate and only its elected member emits `kin: query|reply` to the
peer group. Election uses the lowest verified index in the aggregate's accepted
establishment and the local member's latest matching accepted contribution.
Root custody is irrelevant to contribution and delivery election: a proof holder
can author a reply that a different rootless member delivers. Group peer-query
intake records the authenticated request; the application calls `respond` on a
member holding the required proofs instead of automatically authoring competing
reply bodies. Delivery, proposal distribution and final Admit remain caller-owned.

All enabled built-in diagnostic levels (debug/info/warn/error) write to stderr.
Loglevel selects verbosity; CLI command data, including JSON, remains on stdout.

Escrow owners report terminal rejection, expiry and missing-artifact ejections
after their removal or transaction commits. Warning diagnostics identify the
family, message and actual refusal; they use the existing stderr logger without
adding a diagnostic queue or dependency. Accepted cleanup, dependency-family
migration and retained attempts are not ejections. In particular, an exchange
refusal with `preserveEscrow` retains earlier evidence. Unexpected reply-handler,
storage and programming failures propagate instead of becoming rejected peers
and deleting their escrow evidence.

`processEscrowsOnce()` runs the configured KEL, reply, TEL, credential, v2
registry and exchange owners in their existing order. Each owner retains its
normal pending, acceptance, expiry and rejection rules. The operation returns
no progress status and introduces no proof snapshots or change-detection policy.

Each Tevery sweep finishes the TSN Broker's captured finite horizons using bounded
pages. This can make one turn longer than the former one-page scheduling, but
keeps row order, page-sized materialization and closed cursors between pages.
New work beyond the horizon waits for another sweep. Exceptions propagate and
cancellation joins that scan's active cleanup.

Protocol producers write to their own Deck, wired with the legacy TEL/verifier
processors at composition. Before publishing to `AgentRuntime.cues`, ProtocolProcessor appends each claimed answer to
the reply Deck of the request that claimed it ([request answers](CUES.md#request-answers)). Synchronous
escrow output is published before asynchronous EXN recovery. Background workers cannot consume unfinished
protocol output or a claimed answer. Interpretation, signing and routing belong to Hab, Respondant,
WitnessInquisitor and request owners.
Poster target preparation is an owned operation that uses the shared codec before
transport. One complete message from a v2 member, or with a v2 body/genus, becomes a
signed `/fwd` body-digest envelope with an independent nested payload (a v1 child
keeps its own genus selector inside the nest); a v1 member's legacy traffic retains
its pathed-embed shape. A v2 stream cannot carry v1 pathed couples after the v2
introduction, which KERIpy's Poster also observes (kentbull/keripy#157).
Qualified CESR selectors are parsed before body construction. Respondant publishes
its interpreted source before consuming the cue; Poster owns target preparation
and per-attempt forwarding construction. Other producers publish
signed messages with Poster.send. Network waits happen only in Poster execution.

Reactor processes scoped sources or complete resident messages directly. The
caller awaits dispatch and joined input cleanup. OOBI, mailbox consumers and
application workflows use this path; there is no second complete-record queue or
idle Reactor worker. Runtime shutdown clears its cue flow after dependent work
joins. Active input lifetime belongs to its actual caller, rather than a queued
input flag in runtime convergence.

## Host workers and finite commands

runAgentRuntime composes the existing component workers and suspends under their
supervision. A finite command runs the same workers around one `waitFor...` call and
joins them when it returns. The wait sleeps in `runtime.results` until a fact satisfies
it or its deadline on the runtime clock passes.
Commands choose their actual deadline and whether
mailbox polling is needed; no max-turn count estimates elapsed work. A blocked
HTTP/mailbox worker does not serialize unrelated ingress or escrow progress.
Actual cleanup failure still reaches the caller after convergence or cancellation.
Poster receives its Habery, optional provider store (`mbx`), explicit receive
capability, HttpClient and RuntimeClock as required constructor arguments. A null store or
receive capability expresses actual absence. `ensureOpen()` guards admission and
completion waiting; producers preflight only before constructing messages or
opening a direct response, rather than repeating a check around already-built work.

Poster.deliverDo is an independent host worker, separate from WitnessInquisitor's
delivery/response loop. HTTP and witness ingress publish outbound work without
running Poster; the direct request response remains owned by that request.
Standalone Poster callers start and join a worker explicitly before observing
delivery completion. Tests for a finite delivery may invoke Poster.process.
Challenge verification uses the same host workers while its command loop observes
accepted responses and an elapsed deadline. It joins them before marking a match
or reporting a missing response, so an empty mailbox wait can be retried cleanly.
The did:keri CLI likewise owns introduction workers through an elapsed wait. Its
shared resolver only projects accepted Habery/Regery state. HTTP requests queue
introductions and observe the existing host's convergence; they never start a
second set of workers. Both entry points finish all supplied introductions before
projection rather than counting runtime turns or stopping at the first known key.

Serial whole-runtime and finite mailbox turn APIs are removed. Phase-specific
unit tests call actual component operations; convergence tests observe accepted
state while the host workers run. Mailbox polling has one worker per remote
endpoint, with separate request-open and SSE read deadlines. It has no command-
local turn budget, resume index or no-op configuration hook. The consumer finishes
before the remote cursor advances or another event is read. Final composed
qualification remains required.

Local endpoint commands and witness/mailbox operators submit their exact signed
records through settleRuntimeIngress and verify accepted state. This is protocol
intake, not a reason to drive OOBI, mailbox, query or delivery workers. Host operators
establish their required endpoint state before entering the kernel. The removed
seedHabs loop supplied no records; it merely pumped the whole runtime per Hab.

The HTTP kernel owns serviceHab/hostedPrefixes once and lends only the runtime to
its actual TCP companion. All supported callers configure HTTP; the unused no-HTTP
wait branch and context bundle are deleted. Mailbox hosting calls the existing
indirect host directly instead of a forwarding-only role wrapper. Agent selection
still validates its explicit hosted controllers, and witness/mailbox startup still
reconciles every required signed location/role before listening.

## Actual cancellation and cleanup

Acquire actual source/socket/store owners before their work children. Cancellation
aborts pending I/O, joins work and returns its iterator before releasing the
underlying owner. Ordinary frames, cues and route records need no synthetic lease.
`abortable` adapts Promise leaves at actual asynchronous edges. Register cleanup
before starting work so a late independent failure remains observable during halt.
A bare yielding finally can join a Promise while losing its error during teardown.

External input abort must stop active consumers as well
as the byte source. Register the watcher before checking its state. Check before
pulls and after results, before treating done as EOF or dispatching another frame.
DispatchOptions contains protocol choices; IngressOptions adds input lifetime.

Suppress only the operation's exact owned cancellation reason and failures already
reported by that invocation. Foreign AbortErrors remain failures. Preserve a single
error's identity and preserve distinct cleanup failures. Byte owners interrupt and
join actual I/O before releasing their readers. HTTP uses native Fetch abort for
unread bodies and blocked reads, without a second body-cancel pipeline. Runtime shutdown joins output
before closing owned stores. Scoped checks do not replace composed qualification.

## Cue and query ownership

Protocol owners write within their transactions and publish cues after commit.
Cues and query-reply batches are ordinary records in Decks. Hab.processCuesIter
constructs raw wire; Respondant builds every message of a response before it admits
any to Poster, so a failure half way sends nothing.
Composition routes query, stream and reply cues to their concrete owners.
A query command supplies its own queryCues Deck to runAgentRuntime before worker
startup. The application cue worker transfers keyStateSaved records once into
that Deck; the one KeyStateNoticer consumer sleeps on it and drops cues about
other identifiers. The first usable matching notice selects a fixed catch-up
target; accepted KEL state determines completion. keyStateSaved is emitted only
for a validated, persisted remote KSN, never ordinary KEL acceptance. Queued
notices carry no request correlation/freshness promise. Channels require a separately evidenced production
use; there is no runtime-wide query notification service.
CueSink and its optional hooks/root adapters are deleted. Network output runs
in their concrete delivery operations. A pass consumes its initial extent, so newly appended
work waits for the next pass. A cue with no emission is still consumed.

TEL query replay selects the parsed request genus independently of body version
and media type. A stored event requiring a newer version raises
`UnsupportedTelReplayError`; no silent upgrade or signed-body conversion occurs.
Direct iterators may have yielded earlier events. TCP constructs the whole cue,
reports `unsupported-replay` locally and closes that connection; EOF is not a
semantic refusal received by the peer.

Respondant fully constructs local KEL/TEL replay messages before atomic queue
publication and source removal. Hab.processCuesIter returns raw wire; typed cue
kin values route other work directly. Direct TCP response owners prepare complete
correlated TSN pairs before taking their captured records; a failed second TSN
leaves the pair pending and unpublished. Ordinary HTTP queries acknowledge intake
with 204 and receive replies through independent transport owners.
Poster owns endpoint selection, forwarding construction, sequential target loops,
active I/O and joined cleanup. Each evts record is a signed message or finite ordered stream.
Route snapshots and target preparation are private implementation details; callers
admit signed messages and observe concrete completion outcomes.
Observed refusals attempt remaining targets and let later FIFO events proceed.
Each target gets one network attempt, which ends after 30 seconds without progress.
A caller that passed its own Deck receives the outcome there, with the original error and
the deliveries that succeeded, and reads it with `wait(outcomes, timeoutMs)`. A failure
without a Deck is reported on the console with src, dest, topic, deliveries and the
original error, never with the signed msg or key material. Closing answers every message
still queued as failed. A caller that stops reading its Deck owns what arrives there.

There is no failure backlog or retry/discard API. After reporting, Poster releases
its source reference; the outcome on the caller's Deck keeps its own.
Queued work and outcomes are process-local and do not survive shutdown.
Unexpected construction, storage, parser and cleanup errors publish/report their
outcomes before propagating. None of this establishes delivery recovery or remote
acceptance.
Concrete native network failures are TransportError values retaining their causes.
Poster contains those errors only around network execution, attempts remaining
targets and answers with a failed outcome. Unexpected construction, source, parser and
cleanup failures remain visible.

Poster.send accepts src, dest, topic and signed msg bytes, with optional same-socket
replies. It copies msg on admission and returns a fresh
event identity. Callers needing an outcome opt into notify and wait on that exact
identity, or consume its published cue. A repeated signed message cannot inherit
an older success. Outcomes contain kin sent/failed, evt and completed deliveries;
failed outcomes also retain the error. Missing routes and observed HTTP refusals
produce failed outcomes; unexpected construction, parser, storage and cleanup
failures also propagate to the owner. All selected targets are attempted sequentially
after recognized transport failure or observed refusal; unexpected errors stop the
pass after publishing/reporting the failure and partial successful deliveries.

Only one waiter may observe an event. Cancelling it drops that observation and any
unconsumed outcome, without withdrawing shared delivery. A published outcome does
not retain a separate observer registration. Outcome cues are consumable output;
queued and active work alone determine hasPending. Failure reporting retains no
separate delivery history. Outcomes still contain actual network URLs; a
`local-mailbox:<eid>` entry identifies provider-local publication without claiming
network transmission.

Ordinary delivery traverses controller, agent and mailbox roles in that order:
all controller/agent endpoints, then one random mailbox. A composed provider store
short-circuits to any eligible local mailbox AID, even without a location. Only
absence of these three roles permits one witness. Empty/unsupported locations fail
at the selected endpoint; they do not promote a lower role or trigger network
failover. HTTPS precedes HTTP, then TCP. Producer/application boundaries resolve
aliases; Poster receives final AIDs. There are no auto/direct/indirect selectors.

Poster.sendStream admits a finite ordered source batch through the same worker and
concrete-event completion contract. It selects only the first present controller,
agent or mailbox role (witness otherwise): every endpoint of that direct role, or
one relay for the whole batch. Direct endpoints receive raw signed frames; a relay
receives one `/fwd` envelope per source frame, and local storage keeps the source
stream. No replay iterator survives admission. This corrects the reference
StreamPoster's mixed-role wrapping/local-EID defects without copying its malformed
wire behavior. Group DH public evidence uses this operation.

Poster.sendExchange admits one counterparty exn with its support messages. KRAM
assumes KEL availability: the requester makes its latest key state available to the
requestee, and a v2 receiver that holds the sender at an earlier establishment drops
the exn as an authentication failure. So the admitted stream is the genus selector
(v2 and later), the exn sender's delegation chain and KEL, read at admission, then the
support and the exn. The sender is the exn's `i` (a group, not its wrapping member).
Delivery traverses roles like ordinary send and sends each target the stream;
forwarded targets wrap each frame in its own `/fwd`. Every IPEX verb, single-signature
and group, every multisig member wrapper, generic exchange commands and the delegation
request use it. The producer chooses the operation; EXN route and topic do not infer it.

Exchange construction and signing live in exchange-messaging.ts. Producers call
createExchangeMessage before publishing; the standalone sendExchangeMessage helper
accepts dest and owns the same queue/worker/wait lifecycle, with a wait of `DELIVERY_WAIT_MS`. Poster.sendBytes,
sendExchange and sendPreparedExchange and their old result types are removed.
RuntimeDeliveries is deleted;
WitnessInquisitor owns both deferred requests and signed query packets. Construction
supplies its actual ProtocolProcessor and clock/HTTP services; query code never receives an
AgentRuntime. Its close stops production and joins response I/O before clearing
records or closing stores. Query requests always use this concrete output path;
there is no optional no-op downstream sink. Unresolved records remain deferred.
Synchronous producer preparation has no task/halt bookkeeping, raw-packet injector
or custom-emission API. ProtocolProcessor has no general application gate, and commands
use the host workers described above.

Anchorer selects its optional shared protocol processor and transport services at
construction; its escrow passes receive no parent runtime. Receiptor uses a
borrowed ProtocolProcessor and explicit I/O services over the caller's existing
Habery. It does not construct AgentRuntime, unrelated registry/notification
stores or background workers. Receipt intake still runs verification and escrows;
HTTP and TCP success require the selected witness's persisted signature for the
requested event. GET returns false without matching accepted proof, including a
sequence/digest mismatch. Complementary fanout uses only verified indexed witness
signatures read from wigs. It goes to all witnesses at the same time, and receipt
endpoints are asked at the same time: a witness that fails cancels no other, and the
outcome names each that failed. Receipts over HTTP are processed in witness order, not
in the order of the answers. Over TCP a receipt is stored as it arrives, so TCP
witnesses are asked one after another to keep that order; raw response proof and unrelated signer receipts do not
establish completion or enter fanout.
Use the requested accepted event's witness list for retrieval, proof indexes and
cached completion; later witness replacements cannot reinterpret older proof.
Raw witness/Poster sends construct TCPMessenger with the shared protocol processor and clock, while transport retains native
socket ownership. Every actual HTTP/TCP operation joins cleanup before returning.

WitnessInquisitor owns a private ordinary Deck of QueryRequest records. Its
inspection surface exposes length/empty/peekHead. The selected local signer is
resolved at consumption; missing signers stay pending. Signing, introductions and
endpoint selection precede the attempt. One pending instruction Deck feeds the
current attempt; failed/cancelled attempts are consumed, unresolved records rotate,
and new work waits for the next finite pass. Finite delivery propagates failure;
the background sender reports expected transport/refusal failures once and
continues unrelated work. Close joins active consumption before clearing.
OOBI completion waits for accepted resolution and ingress/query/escrow dependencies;
it does not require background receipt delivery to a static OOBI server. Active
transport still aborts and joins during runtime close.

A request that returns its own answer carries a reply Deck ([request answers](CUES.md#request-answers)). TCP claims the
answer of every query and the receipts of every event; HTTP claims only the stream of an `mbx` query and the receipt a
`/receipts` request returns. An answer the claimant does not use goes to Respondant. Every other HTTP query is acknowledged with 204 and answered through Respondant/Poster.
Duplicate TCP requests can iterate the same readonly replay reference.
Authorization uses the exact frame signatures and current dispatch decision; an earlier matching answer cannot override
sender refusal. A TSN pair is one packet. Missing routes permit response-only output.

Poster snapshots sender, recipient, resolved endpoints and ordinary/stream intent, then prepares a signed
introduction/forwarded request or performs the local mailbox transaction. Prepared
sending consumes ordinary wire without habitat/DB access. Local stored delivery
requires completed body/topic publication in one transaction; raw deduplication
must preserve topic order. There is no sender outbox, durable target retry sidecar,
unsupported acknowledgement or claim that transport proves remote acceptance.

## HTTP ownership

Composition supplies `HttpClient` with finite request and scoped open operations.
The concrete FetchHttpClient constructs Request before its native fetch catch,
validates supported HTTP(S)/credential URLs, and owns fetch/body I/O and joined
cleanup. Producers finish each finite request body before network execution; the HTTP
client accepts prepared bytes or text, with no asynchronous upload source. No lower CESR helper
compares client identities or selects a default HTTP implementation.

HttpClient.request returns completed HttpResponse metadata and resident body bytes
after EOF and scope cleanup. HttpClient.open lends HttpStreamResponse metadata and
one body(signal) byte source for SSE, incremental CESR and status-only decisions.
The streaming result is borrowed within the request scope; native Response/readers do not escape.
Consumer cancellation wakes a blocked native read before parser/source teardown joins
it. Native read failures are classified at the same concrete owner that issued the
request. CESR/SSE/JSON parsers and storage execute outside transport catches.

Pre-aborted requests acquire no fetch. Only the caller policy's header timeout becomes
mailbox null; a later deadline cannot relabel earlier external cancellation. The header
timer clears at headers while the request remains live for body processing. SSE idle
and maximum windows keep their existing caller-owned deadlines. Status-only auth,
webhook and receipt-202 workflows close their unread owned source before publication.
Ordinary CESR sends drain through EOF; finite workers join each request between jobs.
Their result reports delivery/refusal rather than returning success bytes: ordinary
query sending has the same contract and independent receivers process evidence. The finite/scoped distinction is response ownership, not a CESR-only type.

| Need                                            | Entry point                   | Completion and ownership                                                                                             |
| ----------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Finite JSON/document/proof bytes                | HttpClient.request            | Returns resident bytes after EOF and cleanup.                                                                        |
| Incremental bytes, SSE, or status-only decision | HttpClient.open               | Lends metadata/body within an enclosing Effection scope; owner closes unread I/O.                                    |
| Ordinary signed CESR delivery                   | HTTPMessenger.send/sendSource | Consumes every successful response body and joins cleanup; returns complete/refuse, without protocol interpretation. |

The header-media alternative is the narrow [COMP-01 compatibility rule](../../reference/compatibility/KERI_V1_V2_COMPATIBILITY.md#comp-01--dual-http-media-types-and-narrow-sender-fallback),
not a retry after arbitrary transport failure. Its source owner documents the exact
status/JSON predicate, retained headers and unchanged signed content. Mailbox
polling uses the same preprocessing-refusal decision, closes that response before
one alternate media attempt and reuses the signed query and attachment bytes.
Successful SSE consumption and cursor publication keep their existing ordering.

`postCesr` sends one request per parsed frame and drains each ordinary response before
advancing. A JSON/CBOR/MGPK frame is a detached-attachment POST. A native CESR frame
(kind CESR, counter-prefixed body in either domain) is one whole PUT whose body is the
shared serializer's output for that frame (root genus selector, body, one attachment
enclosure) in the source domain, with `Content-Type: application/cesr`, Content-Length
and CESR-DESTINATION, retained caller headers, no CESR-ATTACHMENT/CESR-Genus and no
media fallback. This follows KERIpy HTTPMessenger after PR 1751, which PUTs any message
whose cold start is a counter; KERIpy's one bulk PUT for a multi-message native stream
remains a wire difference. Native-ness is decided from the parsed frame, not a caller
option. It accepts no injected response consumer and does not interpret
response bytes as protocol evidence. It does not eagerly parse later input frames;
earlier valid sends survive a later malformed input. Success headers alone do not establish completion: Content-Length or
chunked truncation fails the attempt. Redirects are refused without following or
replaying the application message. Native fetch/body-read failures retain their
original causes in TransportError. Injected implementations use that same explicit
contract; arbitrary injected, parser/source and genuine cleanup failures retain
their own identity. Request cleanup aborts native Fetch, joins pending fetch/read
work and releases its reader. There is no upload iterator or general error history.
At the native body-read boundary only, Node 20's replacement AbortError after local
cancellation is normalized to the owning signal's reason; other native failures keep
their causes. Application errors are never classified by their names. Ordinary
delivery carries CESR-ATTACHMENT in ordered signed-message POSTs, except native
frames, which travel as per-frame whole PUTs; stream delivery sends one opaque
finite PUT. Preserve URL/path, destination, authentication and
the narrow ordinary media-refusal fallback. Queries and mailbox polling use signed
POSTs; dedicated admin and receipt endpoints keep their own contracts.

Finite documents and receipt proofs keep whole-document semantics, full validation
and joined cancellation. Generic ingress appends its separately encoded attachment
header to body bytes. There is no HTTP/header/document/diagnostic byte ceiling or
local accounting refusal. Positive peer HTTP refusals remain separate from source,
fetch, parser, storage and cleanup failures. Diagnostic text reads through EOF or
cancellation using incremental UTF-8 decoding. Request-local reply readers retain
independent iterator ownership through response consumption and cancellation.

## TCP ownership

`openTcpConnection` lends an actual paused socket, close completion and connection
signal. It starts no parser or receive callback. Lower byte transport has no
AgentRuntime/Reactor dependency. `TCPMessenger` composes native RX/TX
siblings and owns parsing/dispatch at the application layer.
Endpoint URL selection prefers HTTPS, then HTTP, then TCP; refusal does not retry
another scheme. Ordinary Poster traverses controller, agent and mailbox roles,
using a witness only when none of those roles exists.

`socketBytes` acquires exclusive binary readable ownership on first pull. It
allows one pending pull and returns independent allocations, normally at most
64 KiB. Abort/failure/early return destroy and join close; genuine receive EOF
releases only read ownership. Connection owners observe socket errors before
acquisition and after EOF. Native buffering is not an RSS or whole-message bound.

Each write callback and required native drain completes before the next source
pull. Output checks cancellation after pull before writing or treating done as
EOF. Directional failure stops its sibling and joins cleanup. Receive EOF leaves
TX alive. Native socket/connect/write errors retain their causes in TransportError.
Source and distinct cleanup errors must not become peer failures; an answer that is
not CESR is one.

### How a TCP send ends

A TCP connection is always two-way. If this side does not read what the peer answers,
closing the socket makes the operating system reset it, and bytes still on their way
are lost. So every send reads: answers go to the protocol processor, and without one
they are discarded. `sendCesrTcpSocket` then ends each connection the same way:

1. Write everything.
2. When the caller expects a response, keep output open until it has arrived whole.
   When it expects none, go on at once.
3. End output, and wait at most 30 s in total for the peer to end its own.

Every caller states what it `expects`, because only the caller knows
(`expected-response.ts`):

| `ExpectedResponse` | Output ends                     | Used by                                                                                             |
| ------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `NO_RESPONSE`      | with the last byte              | Poster, delegation chains, TEL events, receipts passed on, a delegator's events, a query to a relay |
| `ReceiptResponse`  | when that receipt arrived whole | an event sent for its receipt, and the history sent to an added witness                             |
| `QueryResponse`    | when the first answer came      | a query to an attester                                                                              |

An expected response carries `withinMs`, the time its caller waits. The transport has no
default for it. The values are in the [waiting work policy](WAITING_WORK_POLICY.md).

| End of the connection                                                            | Result of the send |
| -------------------------------------------------------------------------------- | ------------------ |
| The peer ends its output after ours, or before                                   | complete           |
| The peer does not end its output within 30 s of ours                             | `TransportError`   |
| The expected response has not arrived in the caller's time, or at the peer's end | `TransportError`   |
| A reset or another connection error                                              | `TransportError`   |
| The same, after the expected receipt was processed                               | complete           |

Complete means that the bytes were handed over and the connection ended. It never means
that the peer accepted them; callers read accepted state for that. However the
connection ended, answers that arrived whole are processed: a KERIpy witness never
sends a receipt twice.

A KERIpy witness on hio 0.7.20 or older discards input it has not parsed, and answers it
has not sent, when it sees our end. Such a witness can lose a send that expects no
response, and this side cannot tell. That is a defect of the receiver, and it is mended
there: a witness that drains its input before it ends keeps everything. No sender waits
to cover it. A send that expects a response is safe with both, because output stays open
until the response is here. Every KERIpy host ends its output after ours, so one that
does not has failed.

A query is answered on its own connection by an attester that has the state asked for. One
that lacks it says nothing, so the wait ends at `QUERY_ANSWER_LIMIT_MS`. The first message
that answers ends output; the rest of a replay is read until the peer's end. A relay
answers into the mailbox, so a query to it expects nothing on the connection.

The signature group of a KERIpy receipt is counted. What the bytes do not say is whether
another group follows it, so the parser delivers the last receipt of an answer only when
the peer ends its output, which it does after ours. `ResponseWatch` therefore reads the
received bytes as if they ended there, only to learn that the expected witness's
signature on the expected event has arrived whole. It dispatches and verifies nothing;
the parser processes the receipt, with any further group, once the peer ended.

When a stream holds several events, the receipt to expect is the one that comes last.
`Receiptor` sends an added witness the whole KEL and expects the receipt of the last
event that names it, also when an older event was asked for. Ending at the older one
would lose the later receipts for good, because KERIpy does not receipt a duplicate.
`interop-witness-tcp.test.ts` proves this against real witnesses.

Tufa's witnessTcpListener/processWitnessSocket functions provide the listener and
per-connection responsibilities corresponding to KERIpy Directant/Reactant. There
is no TypeScript Directant class. They borrow the composed runtime and hosted signer;
the listener owns accepted sockets and supervision.

Tufa tracks actual accepted handles and connection scopes through close, without
connection-count quotas, shared allowances or busy/drop callbacks. Stopping rejects
new handles. Each connection owns one pending parser pull plus the reply Deck of one
deferred query, allowing replies without another inbound message. Intrinsic wire and
recognized peer failures close/report that connection. Infrastructure, invariant
and cleanup failures reach the host owner. A write that fails because the peer left, or
that makes no progress for 30 seconds (`stallTimeoutMs` of `writeCesrTcpSocket`), is a
peer failure. Shutdown stops acceptance, joins
reads/dispatch/output and socket/listener close, then releases stores.

TCP sends return normal operation completion without byte/frame counters or result
variants. Completion joins the connection's orderly end, the processing of what the
peer answered before it, and owned cleanup. TCPMessenger.receiptDo composes the
concurrent send/receive work corresponding to KERIpy receiptDo/msgDo. Verified
persisted receipts and protocol decisions establish acceptance; local drain or
HTTP status cannot substitute for them.

### Root copy replication

`RootReplicator` derives owed `/registry/root` copies from state, never from a queue: for each local group,
each registry whose root this member holds, and each other current signing member, a copy is owed unless the
Baser sub-database `rrsn.` holds a marker for (group, registry, recipient) whose key is the public key the
recipient now contributes to the group. A new member has no marker and a rekeyed member's marker holds its
old key, so both are owed after an accepted rotation. The marker (`key`, `dt`; coordinates and a public key,
never a root) is written when the Poster reports a copy sent, so a crash before the write costs one harmless
resend. A pass derives a group's copies when a
packet names the group, one of its members or a root it retained; a root that arrived as a copy is left to its sender. At most
`RootSendsPerPass` copies are attempted per pass, a copy that cannot be prepared or delivered backs off in
process memory with a stored retry time, and `status()` reports it. Overlapping `processOnce` calls skip a copy already in flight.
Because every root holder sends, the worst case on an existing store (which has no markers) is N x (N - 1)
copies per registry, once, and once more per rekey. `rrsn.` is keri-ts only and unknown to KERIpy.

## Replay and database lifetime

AgentRuntime borrows its Habery and injected stores. Default v2 Regery/RegBaser,
legacy TEL, Noter and optional provider Mailboxer are scope-owned. Readonly Haberies
create neither default registry store. IPEX borrows the v2 RegistryStore rather
than opening another handle. Acquisition owns failed/unreturned stores before
reopen can suspend. Explicit close followed by scope exit is harmless; injected
stores remain caller-owned. Separate v1/v2 environments remain distinct.

KEL replay captures prefix/FEL ranges without depth, message-size or proof-row
policies. Cyclic delegation chains still fail. Later events do not extend captured
horizons; current proofs hydrate on consumption, and each cursor closes before
yield. Witness SN replay preserves insertion-proem order and excludes later FEL
ordinals. Missing selectors and corrupt rows retain their existing outcomes;
unsupported numeric representation raises RangeError, not a capacity refusal.

ReplyStreams tracks real lazy readers until EOF/cancellation/shutdown before store
close. Each pull yields one source message without splitting. openNonEmpty primes
one nonempty message; empty sources close before returning null. Iterator/acquisition/
cleanup failures propagate. Finite witness wrappers copy messages and close their
source iterator; the source form consumes emissions individually without an aggregate.

Endpoint proof reconstruction uses typed stored bodies, canonical transferable
prefix/SN/digest ordering and original seals. Existing compact SN keys are padded
for ordering without rewriting tables. Exactly one cigar contributes a couple;
no authenticators fails rather than publishing an unproved body. The serializer
validates actual proof framing without a group-count/work cap.

## Mailbox, OOBI and DID

Mailbox consumer targets include authorized providers and current KEL witnesses.
A provider shared by both roles has one HTTP worker and cursor history. Local AIDs
use the same HTTP boundary; provider storage is never directly scanned. Hosted
composition opens its HTTP listener before starting runtime workers, so loopback
polling cannot race listener acquisition. Shutdown joins consumers before stores
close and response-producing owners before the HTTP host finishes draining.

MailboxPoller floors finite positive timeout overrides with a 1 ms minimum;
missing, nonfinite and nonpositive values use the existing 5-second header and
30-second poll defaults. The SSE idle window remains 500 ms. This normalization
belongs to polling configuration, not lower HTTP/SSE transport validation.
MailboxPoller directly owns the concrete HTTP/SSE operation over its required HTTP
client and clock. No separate polling transport interface or adapter is composed.
Mailbox polling runs one worker per remote endpoint with actual request-open and
SSE read deadlines. One empty long poll cannot serialize another endpoint's work.
Each remote SSE event's consumer finishes before another read or durable cursor
advancement. Keep this immediately awaited local consumer in the read owner's
scope: it observes consumer failure and preserves it alongside source cleanup
failure. A borrowed pull iterator would need a separate failure-reporting/closing
contract to retain both, or a producer task/queue to restore this ownership. Neither
is justified here. Named consumers identify query intake and delivery-before-cursor
advancement; general CESR posting accepts no injected protocol consumer. Stored remote positions are the last consumed ordinal; the next query
starts at that ordinal plus one. MailboxPollBatch carries the subject pre, required
provider eid and complete messages; it has no local/remote source discriminator.
EOF/timeout/cancellation discard an unterminated event. There is no automatic
worker restart, finite polling turn, command-local resume index or durable consumer
inbox/acknowledgement.

Provider storage is independent of recipient processing. MailboxPoller never scans
local provider rows for controlled AIDs, even when the runtime owns Mailboxer.
Authorized `/fwd` requests and Poster's local-mailbox shortcut still store messages;
provider query/SSE readers still serve them to authorized requesters. Storage does
not itself dispatch the payload to this host's application handlers. Direct
HTTP/TCP delivery or explicit in-process intake reaches the protocol processor
without passing through mailbox storage. Removing automatic local consumption
neither deletes provider rows nor changes forwarding/query authorization.

Provider SSE reads only on demand and closes each LMDB iterator before suspension.
One demanded row is framed in 64 KiB output chunks without rejecting larger rows.
Query responses own nested readers; the director serves direct responses in the
runtime's scope. An open stream sleeps on its own Deck, which carries its reader's
demand and which the director feeds with each `mailStored` fact of its topics, and
closes after 60 seconds without mail.
Close ends open streams and rejects new direct/query responses before stores
close. Keep exact nonnegative safe cursor ordinals and unmatched correlation order.

Oobiery owns fetched CESR parsing and its own Kevery over the shared protocol domain.
It borrows the actual reply verifier and never borrows another input's Reactor. Independent complete
events can commit before response EOF. One actual job guard retains the original
queue row until terminal result and outlives joined body/fetch/parser cleanup.
Partial failure clears in-flight state, preserving retry ownership and accepted
events. Errors propagate without a local busy/limit requeue path. Resolved means
retrieval completion, not independent acceptance of every incoming event.
JSON/schema documents collect and validate without admission credit or a size cap.
Init/incept compose finite OOBI/authentication work without AgentRuntime: minimal
protocol intake, Oobiery, Authenticator and KEL/reply retry. Select queued/in-flight
records and resume surviving coobi/mfa/moobi work through their owners. Ordinary
resolution reports response processing, even when protocol evidence remains
escrowed. Later workflows check their required accepted evidence. Authentication
reports the current attempt's authorization; historical results cannot hide new
work or refusal. Escrows, including older proofs about the same AID, do not gate
bootstrap completion. KEL/reply retry allows separately arriving evidence to
unlock introductions and authentication, without inferring protocol dependencies.
One scope checks a monotonic deadline and cancels/joins workers and HTTP before
returning a typed outcome; command success follows Habery closure. Delegated
inception retains its separate host composition.
Authenticator performs status-only GETs; cleanup failure cannot publish successful
authorization. It accepts actual clock/HTTP services without Baser policy identity.

DID resolution waits for genuine KERI/VDR EOF and escrow processing before fetching
hosted JSON or returning a document. Full generated-versus-hosted comparison remains
required. Only explicit opening TransportError and non-ok HTTP status permit
the existing alternate URL. The opening catch ends at received headers; arbitrary
injected TypeError and body/parser/storage/cancellation failures propagate. Failed refusal cleanup prevents fallback. Native HTTP fallback
is not strict TLS qualification. Finite collection has no byte/stream allowance.

Static artifacts own regular files directly. Demand causes each 64 KiB read; capture
the opened extent, ignore later growth, reject truncation and join close. This is
not a content snapshot. Request abort owns acquisition; response/host shutdown owns
later reads. Default handlers are owned, injected handlers borrowed. Dynamic did.json
uses JSON-only construction without CESR replay; broader lazy generation/export is
deferred. Post-header body failure terminates the body and reports its original error.

### Shared protocol processing and input owners

ProtocolProcessor dispatches to synchronous semantic owners, answers claimed
requests before application cue publication, and advances shared durable escrows without
locking independent operations. Reactor owns source parsing and an independent Kevery. Each receiving TCP messenger instance also
creates its own Kevery over the same Baser cache and configured policy. Shared
Revery/Exchanger/TEL owners remain long-lived; input construction never replaces
semantic reply registrations. Protocol processing calls the existing dispatchEnvelope
implementation directly. No callback executor or additional receiver facade exists.

Host composition exposes actual `protocol`, `replies` and `exc` owners. HTTP/TCP
request slots borrow `replies`; IPEX workflows observe `exc`. Poster borrows the
shared ProtocolProcessor rather than Reactor. Credential import, grant artifact
intake and VerifierAgent also borrow ProtocolProcessor directly; their finite input
operations own parsing and input-specific Kevery instances. Finite credential import
reports persisted target acceptance and bounds post-EOF local settlement; recurring
artifact intake retains its single-pass scheduling. The
[credential contract](../credentials/ACDC_TEL_VERIFIER.md#credential-input-ownership-and-finite-completion)
owns the result/deadline semantics. Minimal standalone input composition
uses createProtocolProcessor over the caller's existing Habery, opening no stores
or background workers. Reactor has no dispatch, escrow or semantic-handler proxies.
Group endpoint-role proposals receive Habery, ProtocolProcessor and Poster directly;
their finite input context borrows shared accepted state. Commands own delivery-worker lifetime.

TCPMessenger owns each TCP attempt, including concurrent receive parsing and its
own Kevery when receive capability is supplied. Its constructor binds the URL and
clock; an optional protocol receiver takes what the peer answers. `send` adapts
finite bytes to `sendSource` over the existing socket owner, without another queue. Socket/drain/cleanup facts
remain in the lower TCP owner. The old conversation and prepared-target application
wrappers are removed; WitnessInquisitor and Poster retain separate queue policies.

HTTPMessenger binds its URL, HTTP client and destination/authentication metadata;
`send` and `sendSource` return typed completion/refusal after ordinary per-frame
POST or native-frame PUT response consumption. WitnessInquisitor uses this ordinary HTTP path; mailbox polling and
direct/TCP ingress own protocol reception. Concrete messengerFrom and
streamMessengerFrom factories select already resolved HTTPS/HTTP/TCP endpoints,
without identity configuration, stores or I/O. HTTPStreamMessenger binds a finite
opaque payload for one PUT and returns owned HttpResponse bytes after cleanup;
TCPStreamMessenger admits its bound payload to the shared raw socket writer.
The shared `processMessages` function owns actual buffered parser iteration and
joined source cleanup for Reactor and concrete protocol/receipt input owners.
It is not another dispatch class or worker. Normal sends do not interpret arbitrary
successful response bytes as protocol messages. Refusal does not absorb source,
parser, storage or cleanup failures. Stream factories add no worker or delivery queue;
Poster selects the concrete operation from its existing admission intent. Mixed-genus
forwarding declares each prepared frame's actual genus, including legacy introductions;
entirely legacy streams keep their unqualified v1 framing. Signed bodies are unchanged.

WitnessInquisitor, Receiptor and WitnessReceiptor receive their ProtocolProcessor
and I/O services as structural constructor dependencies. Optional force/signatory
choices retain their domain meaning; they do not conceal component dependencies.
Standalone command entrypoints choose the minimal protocol composition explicitly.

## Verifier workflow time

VerifierAgent receives a required RuntimeClock alongside its HttpClient. Local issuance
and both revocation admission paths persist Daters from that clock, which also gives webhook
headers, retry and dead-letter times, expiry and the 30 second limit of each webhook request. Keep accepted credential/TEL
timestamps in payloads. A ready attempt still sends before applying post-refusal
expiry, and elapsed time equal to the configured window remains eligible. Persisted
records keep wall time across reopen; expiration does not add a terminal tombstone
or change the existing rescan policy. The ends of the webhook and evidence windows are the exception: each stores a
terminal failure ([rule](WAITING_WORK_POLICY.md#the-end-of-a-verifier-webhook)).
