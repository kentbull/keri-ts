# Cue ownership in KERIpy and keri-ts

Cues are ordinary records describing facts or follow-up work. They are neither
transport payloads nor synthetic resource handles. A Deck has a consumer; it is
not broadcast. [ADR-0013](../../adr/adr-0013-simple-component-flows.md) governs
component ownership and explicit contracts.

The [runtime contract](INGRESS_AND_EGRESS.md) defines the current delivery boundary. Poster owns every queued send and runs independently of query
delivery. Respondant eagerly constructs complete local replay sequences, and
Poster delivers signed message/finite-stream admissions FIFO with concrete outcomes
and visible unobserved failures.

KERIpy is the behavioral reference. Its mailbox host is supplied by the declared
fork, not current upstream. Keep these sources distinct using the
[reference inventory](../../plans/qualification/REFERENCE_ENVIRONMENTS.md).

## Production, interpretation and delivery

Processors publish cues after their owning writes commit. Interpretation constructs
protocol messages using the controller state that can honestly sign. Concrete
output workers perform network delivery outside protocol transactions.

KERIpy uses shared dict-shaped cue Decks, BaseHab.processCuesIter and host/query
doers. keri-ts preserves that model with typed records and Effection operations.
Kever returns follow-up data in its decision; Kevery applies the decision and
publishes the resulting cues. Kever does not own another output queue.

There are three cue scopes in keri-ts:

| Scope           | Producer and consumer                                                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Habery-local    | Habery.kevery has its own Deck for local habitat processing, independently of any host                                                                                 |
| Protocol output | Runtime Kevery, Revery, Exchanger and legacy TEL/verifier processors share the protocol Deck; ProtocolProcessor captures request-correlated replies before publication |
| Application     | AgentRuntime.cues receives remaining protocol records and committed application/OOBI facts; composition routes each to its concrete owner                              |

Do not wire runtime producers to a private Deck that their consumer never sees.
Conversely, merging local and runtime scopes would make local habitat processing
depend on a host and could let background consumers steal request replies.

## Application routing

```mermaid
flowchart TD
  P[Runtime protocol producers] --> R[ProtocolProcessor publication]
  R -->|claimed answer| Q[The requester's own reply Deck]
  R --> A[Application cue Deck]
  O[Committed OOBI facts] --> A
  A -->|query| C[WitnessInquisitor]
  C --> H[Hab.query signing]
  H --> D[Concrete query delivery]
  Q -->|stream| M[MailboxDirector SSE]
  A -->|reply / replay / receipt / witness| S[Respondant worker and Hab interpretation]
  S --> T[Poster queued execution]
  A -->|keyStateSaved| K[Command-owned query Deck]
  K --> N[Single KeyStateNoticer]
  A -->|kramRefused| G[runtime.changes ChangeSink]
  B[Mailboxer payload storage] --> M
```

`cueDo` implements that routing at composition. It is the one reader of `runtime.cues`; it sleeps on the Deck, hands
each cue to its owner and holds nothing.

`Respondant` is a worker with its own input Deck (`work`). A response whose habitat cannot sign waits inside the worker
until `signerHeld` or `kel` arrives, and is dropped after an hour. It signs:

- a query's answer as the queried source (`src`) when that habitat is local, as KERIpy's `Respondant` does
- a witness receipt as a local habitat the event lists as its witness
- everything else as the host's habitat, or as the only local one

A response that cannot be built is dropped with a log line and costs no other response.

No ingress reads `runtime.cues`. A request that returns its own answer claims it before it is dispatched
([request answers](#request-answers)). A `stream` cue nobody claimed has no connection to write to, so it is dropped
with a log line.
A query command passes its queryCues Deck explicitly to the worker before I/O;
one noticer consumes it. The noticer retains unrelated/unusable cues with cooperative pull/match/append
turns. There is no request freshness or broadcast promise. Future use of Channels
requires a separately justified production need.
WitnessInquisitor resolves the local signer and remote attester, signs one
query/introduction packet and joins its transport attempt. HTTP receives replies
through independent intake; TCP may process same-socket replies. An unavailable explicit signer
stays unresolved; no multi-Hab guessing occurs. Schema/credential recovery notices
remain notify-only rather than becoming invented logs queries.

`kramRefused` is the one cue that goes to the host's `ChangeSink` instead of a protocol owner. `Kramer.intake`
publishes it after staging commits, for a remote message refused as `timeliness`, `lifetime` or `unknownThread`,
the reasons KRAM decides only after a signature or anchored seal verified. The worker pulls it before pushing, so a
faulty sink cannot wedge the Deck, and drops it without a sink. It is transient, with no durable record, and the
other drains discard it as an unknown kind. See the wallet library guide for how an application reads it.

Hab.processCuesIter yields raw wire messages for receipt, reply and replay cues.
Typed cues retain their `kin` discriminator; there is no emission wrapper or
second classification. Queries, streams and observations go directly to their
existing owners. ReplyCue remains lazy until its producing component constructs
the message, preserving current signing authority.

Respondant completely consumes each local KEL/TEL replay into source-message
records before publishing them to `runtime.postman.evts`. It prepares an entire
cue or correlated registry/credential pair before atomic `Deck.extend` publication
and source removal. There is no iterator suspended between delivery passes.
Poster resolves endpoints and constructs introductions and forwarding material
when executing the event. Mailboxer stores provider
payloads; MailboxDirector correlates stream queries and serves those payloads.
A successful `/fwd` write does not prove the query-to-SSE bridge works.

## Record and resource boundaries

Respondant and WitnessInquisitor prepare and publish successfully before removing
their source record. Preparation failure leaves that source pending. Hab's low-level
processCuesIter consumes a supplied Deck head before construction; Respondant passes
a borrowed single-cue iterable so its source Deck remains intact on failure. Finite passes use their initial extent;
newly appended work waits for another pass. Notify-only or no-emission cues can
still be consumed. Do not restore CueSink hooks, preparation callbacks or generic
delivery wrappers to enforce this ordinary sequencing.

All ordinary Poster callers publish with `send({ src, dest, topic, msg, ... })`;
admission copies the signed source bytes and returns a new concrete event identity.
A caller that needs the outcome passes its own Deck as the second argument and reads it with
`wait(outcomes, timeoutMs)`: `sent`, `failed` or `timed-out`. Outcomes arrive in admission order, so one Deck can serve
several sends. Reusing the same signed message creates a different admission; an older SAID success cannot satisfy it.
A wait that ends, by time or cancellation, does not withdraw the message. Pending work depends on queued and active work
only. Local send completion is not remote protocol acceptance.

EXN producers construct and sign with `createExchangeMessage` outside Poster.
The standalone `sendExchangeMessage` helper accepts `dest`, starts its own worker,
waits for its concrete admission, and joins cleanup. Runtime callers use the
existing host worker. There is no alternate immediate-send Poster API.

The host runs `Poster.deliverDo` independently of query response intake. HTTP and
witness ingress publish without calling `Poster.process`; direct TCP replies and
mailbox SSE retain their actual request-owned lifetimes. Focused tests may explicitly process Poster.

Poster processes events FIFO with an ordinary sequential loop over targets.
An observed refusal does not prevent remaining targets from being attempted.
Each target gets one attempt, which ends after 30 seconds without progress ([waiting-work policy](WAITING_WORK_POLICY.md)).
A failed event leaves runnable work. The caller's Deck receives the outcome with the original error and the
deliveries that succeeded. A failure without a Deck is reported at Poster with routing context and the original error;
reported source bytes are not retained in a recovery backlog. Closing Poster answers every message still queued as
`failed`. Poster keeps no outcomes. Later events can proceed; there is no retry,
discard or automatic retry mechanism. See the authoritative
[failure contract](INGRESS_AND_EGRESS.md#cue-and-query-ownership).

Unexpected construction, storage, parser or cleanup exceptions publish/report an
outcome before propagating. Transport owners classify native failures; arbitrary
thrown errors must not become peer refusals. Earlier refusals and successful URLs
remain in the outcome if a later unexpected error propagates. HTTP requires body
EOF; transmit-only TCP requires local drain and joined cleanup, while duplex also
processes receive EOF. Close joins active I/O before releasing process-local work.

### Request answers

`QueryReplies` is the table of requests in flight that take their own answer.

- The requester makes a `Deck<ReplyPacket>`, claims its key before it dispatches the request, and is the Deck's only
  reader. `ProtocolProcessor.requestKey(frame)` makes the key: a query's SAID and its requester, or an event's
  controller and SAID (`eventKey`). The requester of a query that KRAM judges is its sender: KRAM reads the sender's
  signatures from any attachment group. Any other query's requester is the signer that dispatch reads.
- `ProtocolProcessor` is the one producer. It answers claims as it publishes, before any other reader sees a cue. One
  publication makes one packet with the whole answer, so a registry reply and its credential reply arrive together.
- Two requests with the same key each get the answer on their own Deck.
- A claim is correlation, not authorization: a SAID does not cover signatures, so a requester uses its answer only when
  its own dispatch decision allows it.
- The requester closes its claim when it completes or is cancelled, and hands every answer it did not use to
  `Respondant.oweUnused`. A claim takes the answer from the workers before anyone knows whether the claimant may have it,
  so a refused, failed or cancelled claimant must give it back. When another claimant used the same answer, its peer gets
  a second copy. A later answer goes to the background workers.
- Copies of one query share one escrowed row and one answer. When more copies wait than there are claims, because one
  came by HTTP, arrived before the claim, or lost its connection, the answer goes to the claimants and to the background
  workers.

| Request                              | Waits                                                                       |
| ------------------------------------ | --------------------------------------------------------------------------- |
| HTTP `mbx` query                     | never: the stream cue is published inside its own dispatch                  |
| HTTP `POST /receipts`                | never: the response is made from the state, and then the claim is discarded |
| Hosted watcher `ksn` and `logs`      | never                                                                       |
| TCP event or query, answered at once | never                                                                       |
| TCP `logs` or `ksn` query in escrow  | on its reply Deck, for 30 s after the escrow decision                       |

A TCP connection writes the answer to a frame before it runs the escrow pass that follows the frame. It closes the claim
before it writes. It ends after 30 s without a received byte when no query waits, and after 30 s in which its peer took
nothing of an answer; each 64 KiB the peer takes starts that time again. A peer that leaves ends only its own connection.

Two things here have no limit on their number. Responses waiting for their signer are dropped only by age, after an hour,
and a listener takes every connection. The runtime keeps no memory budgets, so a host that needs a cap puts it in front.

Queues are ephemeral. OOBI worklists, protocol escrows, accepted evidence and
mailbox data/cursors retain their actual durable owners. Lazy replay readers,
HTTP bodies and sockets need cancellation and joined cleanup; ordinary cue records
do not. UI notification storage and Signaler hints are a separate observation path.

## Reference source map

| Responsibility         | KERIpy                                                               | keri-ts                                                                 |
| ---------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Protocol cues          | core/eventing.py, core/routing.py, peer/exchanging.py                | core/eventing.ts, core/routing.ts, app/exchanging.ts, core/cues.ts      |
| Habitat interpretation | app/habbing.py BaseHab.processCuesIter                               | app/habbing.ts Hab.processCuesIter                                      |
| Deferred queries       | app/querying.py and app/agenting.py WitnessInquisitor                | app/querying.ts concrete workflows and app/witness-inquisitor.ts sender |
| Reply delivery         | app/storing.py Respondant, app/forwarding.py                         | app/delivery/respondant.ts, app/delivery/forwarding.ts                  |
| Mailbox host           | fork app/mailboxing.py setupMailbox / MailboxStart                   | app/mailbox-director.ts and application host composition                |
| Query-to-SSE           | app/indirecting.py HttpEnd / QryRpyMailboxIterable / MailboxIterable | app/mailbox-director.ts, app/mailbox-sse.ts                             |
| Runtime routing        | host cueDo operations                                                | app/agent-runtime.ts, app/cue-runtime.ts, app/protocol-processing.ts    |

The [flow reference](../../reference/runtime/CUE_FLOWS.md) follows concrete mailbox,
reply, query and continuation paths. [Query/reply contracts](QUERY_REPLY.md) retain
signer, attester and watcher rules. The [runtime contract](INGRESS_AND_EGRESS.md)
owns exact I/O, transaction and cleanup invariants. Actual composed qualification,
not the architecture diagram, establishes interoperability.
