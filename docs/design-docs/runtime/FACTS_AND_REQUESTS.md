# Facts and requests

KERIpy's processors put dict-shaped cues on shared Decks, and `Hab.processCuesIter` and the host's doers read them. A cue
there can be news, work for somebody, or an answer to a waiting connection. keri-ts keeps the three apart, and has no
cues and no shared Deck. [ADR-0013](../../adr/adr-0013-simple-component-flows.md) governs component ownership.

| What a processor says                                       | Type                                   | Who gets it                                                                   |
| ----------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------- |
| Stored state changed                                        | a **fact** (`core/packets.ts`)         | a copy to every worker `factWiring` lists for it                              |
| Somebody must do something, and nothing stored says so      | a **request** (`core/requests.ts`)     | exactly one consumer, which holds it until it is done, refused or too old     |
| The host may want to know, and nobody in the runtime has to | a **report** (`HostReport`, same file) | `HostReporter`, which tells the host's `ChangeSink` and keeps notices in step |

Something nobody reads is not sent. A message no processor can act on is a log line.

## Rules

- **Not every KERIpy cue is a fact.** A receipt is owed because an event arrived just now. The `kel` fact of the same
  event is also sent for replayed and local events, so a receipt is never derived from it.
- **One consumer for each request.** Requests never go through the fact router, which copies.
- **Requests are held from birth.** Composition makes the consumers' input Decks before the processors, so a request made
  before the workers start waits for them.
- **One decision makes one packet.** The receipt and the witness receipt of an event, and the registry and credential
  replies of one TSN query, travel together. Whoever holds the packet waits for nothing more.
- **After the commit.** Processors append once the owning transaction is committed. `Kever` returns decisions; `Kevery`
  applies them and appends.

## Requests

```mermaid
flowchart TD
  P[Kevery, Tevery, Revery, Exchanger, Kramer, registry engine] --> O[the processors' output Deck]
  O --> X[ProtocolProcessor.publish]
  X -->|ask| Q[WitnessInquisitor.work]
  X -->|acknowledge, answer: claimed| R[the requester's reply Deck]
  X -->|acknowledge, answer: unclaimed| S[Respondant.work]
  X -->|stream: claimed| R
  X -->|refused, delegationRequest| H[HostReporter]
  R -->|not used| S
  S --> T[Poster]
```

| Request       | Meaning                                                                      | Consumer                                                               |
| ------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `ask`         | ask an attester for evidence this store lacks                                | `WitnessInquisitor`                                                    |
| `acknowledge` | receipt an accepted event, as the host, as a local witness of it, or as both | the connection that claimed it, else `Respondant`                      |
| `answer`      | the whole answer to one query: its replay, or its replies in order           | the connection that claimed it, else `Respondant`                      |
| `stream`      | permission to read one mailbox                                               | the HTTP request that claimed it; without one it is logged and dropped |

`ProtocolProcessor` is the one reader of its processors' output. It empties it before a dispatch or an escrow pass
returns, and `RequestOutlets` names the three places it hands to. A protocol processor composed without a runtime
(finite bootstrap, a test) passes `null` and drops what nobody claimed. A Habery's own `Kevery`, which processes local
events, gets `DISCARD_OUTPUT`: a host does not receipt its own events, and nothing piles up.

An escrow that lacks evidence only its own schema or application can supply asks nobody. Its state is stored, and the fact
that supplies the evidence wakes it.

### Respondant

`Respondant` is a worker with one input Deck (`work`). It carries requests and the facts that may let a response be
signed. It signs:

- a query's answer as the queried source (`src`) when that habitat is local, as KERIpy's `Respondant` does
- a witness receipt as a local habitat the event lists as its witness
- everything else as the host's habitat, or as the only local one

A response whose habitat cannot sign waits inside the worker until `signerHeld` or `kel` arrives, and is dropped after an
hour. When an acknowledgment needs two habitats, one that cannot sign does not hold up the other. A response that cannot
be built is dropped with a log line and costs no other response. All messages of a response are built before any is
admitted to Poster.

### WitnessInquisitor

It resolves the local signer and the remote attester, signs one query with its introduction, and joins its one transport
attempt. A request that names no signer gets the configured or sole local habitat when the sender takes it from its input,
and keeps it whatever habitats are made while it waits. An unavailable explicit signer stays unresolved; it never guesses
among several habitats. A query that cannot be sent is dropped after 5 minutes. See
[query and reply contracts](QUERY_REPLY.md).

### Request answers

`QueryReplies` is the table of requests in flight that take their own answer.

- The requester makes a `Deck<ReplyPacket>`, claims its key before it dispatches the request, and is the Deck's only
  reader. `ProtocolProcessor.requestKey(frame)` makes the key: a query's SAID and its requester, or an event's
  controller and SAID (`eventKey`). The requester of a query that KRAM judges is its sender: KRAM reads the sender's
  signatures from any attachment group. Any other query's requester is the signer that dispatch reads.
- Two requests with the same key each get the answer on their own Deck.
- A claim is correlation, not authorization: a SAID does not cover signatures, so a requester uses its answer only when
  its own dispatch decision allows it.
- The requester closes its claim when it completes or is cancelled, and hands every answer it did not use to
  `Respondant.oweUnused`. A claim takes the answer from the workers before anyone knows whether the claimant may have
  it, so a refused, failed or cancelled claimant must give it back. When another claimant used the same answer, its peer
  gets a second copy. A later answer goes to the background workers.
- Copies of one query by one signer share one escrowed row and one answer. Every open claim gets it. Nobody counts the
  other copies: when a connection takes the answer, a copy of the same query that came by HTTP, or whose connection was
  lost, is not answered again through Poster. The signer has its answer, and may ask again. Somebody who replays another
  asker's captured query over TCP can in this way take the answer from the asker's mailbox once; it learns nothing it
  could not ask for itself. The binding of the key to the signer keeps a query signed by somebody else out of it.

| Request                              | Waits                                                                       |
| ------------------------------------ | --------------------------------------------------------------------------- |
| HTTP `mbx` query                     | never: the permission is published inside its own dispatch                  |
| HTTP `POST /receipts`                | never: the response is made from the state, and then the claim is discarded |
| Hosted watcher `ksn` and `logs`      | never                                                                       |
| TCP event or query, answered at once | never                                                                       |
| TCP `logs` or `ksn` query in escrow  | on its reply Deck, for 30 s after the escrow decision                       |

A TCP connection writes the answer to a frame before it runs the escrow pass that follows the frame. It closes the claim
before it writes. What a habitat cannot sign now goes to `Respondant`; the connection gets the rest, and nothing is
made for both. The connection ends after 30 s without a received byte when no query waits, and after 30 s in which its
peer took nothing of an answer; each 64 KiB the peer takes starts that time again. A peer that leaves ends only its own
connection.

Two things here have no limit on their number. Responses waiting for their signer are dropped only by age, after an hour,
and a listener takes every connection. The runtime keeps no memory budgets, so a host that needs a cap puts it in front.

## The `keyStateNotice` fact

`Kevery` sends `keyStateNotice` when it accepts an attester's `/ksn` notice, also one that repeats what is stored. It does not
send it for ordinary KEL acceptance, which is `kel`. `KeyStateNoticer` waits for it, through the watch of the same name on
the result watcher. No store can say that a notice arrived, so the packet itself is the evidence, and only notices accepted
after the watch began count.

The operation owners get it too, for an issuer that asks whether the keys of a DH reply are current (`PeerKeyState`). Anyone
can send an old notice again, so that reader also checks `stamp`, the attester's own date: a confirmation counts when it was
dated after the question, give or take 6 s (`NOTICE_CLOCK_TOLERANCE_MS`).

KRAM does not see a `/ksn/{attester}` reply whose attester is not its sender. The answer to a `ksn` query names the subject
in `i` and the attester signs it, here and in KERIpy. KRAM authenticates `i`, so it would refuse every such answer. A
subject's notice about itself passes KRAM like any reply.

## Reports to the host

`refused` is a remote message KRAM refused as `timeliness`, `lifetime` or `unknownThread`, the reasons it decides only
after a signature or anchored seal verified. `delegationRequest` is a delegated event that began to wait for a local
delegator, or that nobody approved in time. `ProtocolProcessor.publish` calls `HostReporter` directly, after the commit:
a report is told once and is not lost while no worker runs. A sink that throws is logged, and ends no worker. Reports are
not facts, because nobody else depends on them. See the
[wallet library guide](WALLET_LIBRARY_GUIDE.md#refused-remote-messages) for how an application reads them.

## Lifetime

Requests live in memory. What must survive a restart is stored state: OOBI worklists, protocol escrows, accepted
evidence, mailbox data and cursors. UI notices and Signaler hints are a separate observation path. Poster's queue,
outcomes and failures are described in the [runtime contract](INGRESS_AND_EGRESS.md#requests-queries-and-delivery).

## Reference source map

| Responsibility         | KERIpy                                                               | keri-ts                                                           |
| ---------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Facts and requests     | cues in core/eventing.py, core/routing.py, peer/exchanging.py        | core/packets.ts, core/requests.ts                                 |
| Habitat interpretation | app/habbing.py BaseHab.processCuesIter                               | app/delivery/respondant.ts                                        |
| Deferred queries       | app/querying.py and app/agenting.py WitnessInquisitor                | app/queries/querying.ts, app/queries/witness-inquisitor.ts        |
| Reply delivery         | app/storing.py Respondant, app/forwarding.py                         | app/delivery/respondant.ts, app/delivery/forwarding.ts            |
| Query-to-SSE           | app/indirecting.py HttpEnd / QryRpyMailboxIterable / MailboxIterable | app/mailbox/mailbox-director.ts, app/mailbox/mailbox-stream.ts    |
| Routing                | host cueDo operations                                                | app/protocol/protocol-processing.ts, app/runtime/agent-runtime.ts |

The [flow reference](../../reference/runtime/REQUEST_FLOWS.md) follows the concrete paths.
