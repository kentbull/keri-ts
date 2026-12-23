# Query/Reply Correspondence And Watcher Support

Date: 2026-04-05

## Purpose

Describe the current query/reply correspondence contract and its KERIpy model.

This document describes query/reply ownership. It focuses
on:

- runtime correspondence for queries that name no signer or attester yet
- `KeyStateNoticer` / `LogQuerier` / `SeqNoQuerier` / `AnchorQuerier`
- `/ksn/{aid}` reply handling
- `/watcher/{aid}/{action}` reply handling
- ownership boundaries across `WitnessInquisitor`, `Kevery`, `Revery`,
  `Respondant`, and `AgentRuntime`

Facts, requests and request answers are explained in
[facts and requests](FACTS_AND_REQUESTS.md).

## Ownership Model

KERIpy supplies the correspondence model; TypeScript ownership and endpoint-selection
differences are explicit below. The pinned references are KERIpy `71438328` and
GLEIF-IT `b8626e1d`, recorded in the [runtime contract](INGRESS_AND_EGRESS.md).

- `Revery` owns:
  - reply-envelope verification
  - BADA acceptance
  - reply escrow and replay
  - the `ask` for a missing signer's key state
- `Kevery` owns:
  - KEL query routes such as `logs`, `ksn`, and `mbx`
  - KEL-owned reply families such as `/ksn/{aid}` and `/watcher/{aid}/{action}`
  - the `keyStateNotice` fact and query-not-found escrow
- `WitnessInquisitor` owns:
  - the correspondence step between a query request and an honest
    outbound `qry` messages
  - local habitat and remote-attester resolution for runtime-generated queries
- Concrete query workflows own:
  - their initial request, accepted-state observation and scoped completion
  - KSN-to-logs follow-on work; the sender has no workflow registry
- `Respondant` owns:
  - signing receipts, replies and replays, and admitting them to Poster
- `QueryReplies` owns:
  - the claims of requests in flight: a request key and the reply Deck its requester made
  - one Deck for each of several identical requests; correlation does not authorize access
- `ProtocolProcessor` owns:
  - semantic dispatch and escrow advancement over synchronous domain commits
  - answering claims before any worker gets the answer, as the one producer of every reply Deck
- `Reactor` and receiving messengers own:
  - input-specific parsers and Kevery instances over shared accepted state
  - source cancellation and cleanup; they borrow the shared ProtocolProcessor
- `AgentRuntime` owns:
  - composition, hosting and convergence
  - not query policy itself

## Why `WitnessInquisitor` Exists

KERIpy spreads this behavior across `querying.py`, `agenting.py`, and cue
producers such as `routing.py` and `eventing.py`.

That Python model works because:

- `WitnessInquisitor` can choose a witness/controller/agent target later
- doer loops can hold onto partially specified work
- cue consumers often sit close to transport code

A processor that asks for state does not know, and must not guess:

- which local habitat should sign
- which role endpoint should be queried
- whether a watcher override should be used

`WitnessInquisitor` exists to keep that policy in one place.

## KERIpy To `keri-ts` Correspondence

**`app/querying.py::KeyStateNoticer`**

- KERIpy role: start with `ksn`, then wait for `keyStateSaved`, then escalate to log query if remote is ahead
- `keri-ts` role: `KeyStateNoticer` scoped operation

**`app/querying.py::LogQuerier`**

- KERIpy role: query logs until local accepted state reaches target `sn`
- `keri-ts` role: `LogQuerier` scoped operation

**`app/querying.py::SeqNoQuerier`**

- KERIpy role: query logs until local state reaches a requested sequence number
- `keri-ts` role: `SeqNoQuerier` scoped operation

**`app/querying.py::AnchorQuerier`**

- KERIpy role: query logs until an event seal anchor appears locally
- `keri-ts` role: `AnchorQuerier` scoped operation

**`app/agenting.py::WitnessInquisitor.query(...)`**

- KERIpy role: choose endpoint target and send query later
- `keri-ts` role: `WitnessInquisitor` resolves signer/attester and prepares exact
  one attempt in `deliverOnce()`; `deliverDo()` runs background transmission

**`core/routing.py` missing signer**

- KERIpy role: ask for signer establishment state when reply verification is blocked
- `keri-ts` role: `Revery` makes an `ask`, and `WitnessInquisitor` resolves and sends it

**`core/eventing.py::processReplyKeyStateNotice`**

- KERIpy role: KEL-owned `/ksn` reply processing
- `keri-ts` role: `Kevery.processReplyKeyStateNotice(...)`

**`core/eventing.py::processReplyAddWatched`**

- KERIpy role: watcher-owned observed-AID reply processing
- `keri-ts` role: `Kevery.processReplyAddWatched(...)`

## Reply payload contracts

Current KSN production prepares a reply serder. That serder carries the route;
there is no second route or data body beside it (`ReplyPart`).

TSN production carries the existing required registry or credential state record
with its matching /tsn/registry or /tsn/credential route and requester destination.
It waits for the responder to supply the local attester suffix and signature.
The fresh owned record stays typed until then (`StatePart`). Missing credentials retain the registry-only reply;
the parts of the one `answer` keep registry before credential.

Both forms have actual producers. They are disjoint; absent payloads, contradictory
route/data/serder combinations, mismatched TSN state and missing TSN destinations
are invalid contracts. A successful serialized response still does not replace
independent receiver proof/trust/TEL checks. Raw partial registry seals retain
their existing producer behavior and remain distinct from accepted TSN validation.

## Query requests

A `QueryRequest` has one required `q` body, as KERIpy does; there is no `query` alias or precedence rule.
It requires `pre` and a concrete `route`: logs accepts sequence/FEL/anchor
filters, ksn accepts sequence/FEL filters, and tels/tsn require registry and credential
identifiers. The target appears once in the envelope. `signer` is the local AID, while `src` is the remote
attester. `answerWithinMs` is how long the asker waits over TCP for the first message of the answer; it is required, and the
sender has no value of its own. Pending work carries identifiers, not Hab references.
The sender resolves an explicit selection through Habery at signing;
an unavailable selection remains unresolved and never falls back to another Hab.
Anchorer's query dependency is only a QueryRequest enqueue port; composition owns the consuming
coordinator and its lifetime. KERIpy 714 normally resolves its queued src through
Habery, but also permits a Hab override. This queue uses an identifier in both
cases; the explicit signer name distinguishes it from our existing remote-attester
src field. Delivery uses that same selected signer for its introduction and
endpoint lookup. Poll authorized mailbox providers and every current witness
mailbox: a reply lives at the witness that answered. The existing per-endpoint
workers provide concurrency; no new scheduler is needed. Hab.query accepts the same
instruction, or the existing mbx topic-cursor form. The raw query constructor remains
an open codec boundary for extension routes and malformed-input vectors.

Continuation-owned pending requests use the same field. Copy the top level at the
existing ownership boundaries before signing; preserve nested
immutable borrows and joined retry/cancellation lifetimes.

A processor asks only what an attester can answer: a KEL. KERIpy also emits `query` cues with hints for a missing schema,
registry or credential, which no doer sends. keri-ts does not make them. The escrow is stored, and the fact that brings the
evidence wakes it. Producers use canonical s filters directly; there is no sn/anchor alias normalization.

## Query source ownership

Composition wires every `ask` to `WitnessInquisitor`'s input Deck; workflows add theirs with `enqueue`.
Respondant and WitnessInquisitor do not receive the parent runtime or discover its siblings.
WitnessInquisitor's delivery operation owns ordinary pending send work. Concrete workflows borrow accepted state, a
sender and the result watcher. Each operation owns its wait and follow-on work without a runtime registry or callbacks.

Query preparation, signing and admission are synchronous operations over accepted
state published by its processing owner after commit. They do not suspend between
state lookup and signing. Network waits happen after preparation; failed delivery,
refusal and cancellation consume the attempt and join cleanup. Unresolved
instructions remain pending; there is no signed-packet retry backlog. ProtocolProcessor owns protocol dispatch and appends claimed answers to their
requesters' Decks before any worker gets them; exact
dispatch authorization still controls whether a request may use its answer. TCP
connections take their answers this way. Ordinary HTTP queries return 204 and replies use
Respondant/Poster and independent receiving owners. Authorized mailbox requests
retain SSE; HTTP does not claim ordinary query output.
CLI and hosts run the same component workers; final composed qualification remains
separate from these ownership contracts.

Respondant owns eager reply construction and admission; Poster owns
queued FIFO execution and cleanup. Complete local replay sequences are materialized in the production
pass; no reply cursor survives delivery passes. Failed outcomes preserve original
causes and partial success for actual observers. Poster reports unobserved or
abandoned failures without retaining a recovery backlog; no retry/discard API or
automatic retry remains.
WitnessInquisitor owns sending independently of workflow completion. HTTP response
bodies are transport output, not incoming protocol evidence. The [runtime contract](INGRESS_AND_EGRESS.md) defines transport completion.
WitnessInquisitor prepares its signed packets directly without public custom-emission
or raw-packet injection. Internal address selection stays private.
After the signer-identifier refactor, pending queries use one private ordinary
Deck of plain QueryRequest records with read-only inspection. Metadata reservation
wrappers, configurable pending/continuation caps and partial-admission bookkeeping
are removed: no production caller used those controls and no demonstrated backlog
justified their complexity. Failed/cancelled sends retain the head, unresolved work
rotates, newly appended work waits for the next finite pass, and close joins active
consumption before clearing. Actual wire preparation, payload/source lifetime and
transport cleanup retain their own controls. Pending metadata is unbounded; there
is no shared memory-bound claim.

## Attester Resolution Contract

Queries follow KERIpy `71438328` WitnessInquisitor selection:

1. A nonempty explicit `wits` list selects one random supplied witness and resolves
   its location directly, even if the subject's KEL is not yet known.
2. Otherwise, a known subject uses the first present role: controller, agent, witness.
   Select one endpoint randomly within that role. Missing or unsupported locations
   fail visibly; do not promote a lower role or silently try another endpoint.
3. An explicit `src` retains its addressed attester; `signer` remains the local AID.

Mailbox providers are not query attesters. Mailbox-only routing cannot invent a
controller attester or use a provider URL for a controller query. Such unresolved
requests remain pending. Anchor recovery separately asks each eligible candidate;
this is not general load balancing or automatic transport retry.

Hab.endsFor preserves endpoint entries with empty locations, as the reference does.
It continues to filter stored roles by the existing `allowed || enabled` contract;
this deliberately avoids the reference's enumeration of unauthorized retained
rows. In particular, ordinary `/end/role/cut` rows (`allowed=false`, no enabled
approval) remain excluded. Current KEL witnesses are independent of end-role rows.

## Habitat Resolution Contract

`WitnessInquisitor` resolves the signing habitat in this order:

1. explicit local `signer` AID on the request, resolved from Habery
2. coordinator-configured `hab`
3. the sole local habitat, if exactly one exists

The choice between 2 and 3 is made when the sender takes the request from its input, and is kept while the request
waits.

A missing explicit signer never falls back to another habitat. If multiple habitats
exist without a selection, `keri-ts` does not guess. The request remains pending
until a caller provides enough information.

That is an intentional honesty rule. Silent multi-hab guessing would make the
runtime appear to work while signing from the wrong local controller.

## `/ksn/{aid}` Is KEL-Owned

`/ksn` is not treated as a generic reply family.

Why:

- the body is key-state semantics, not generic endpoint auth
- trust-source policy depends on KEL state and configured watchers
- acceptance depends on consistency with accepted event state at the reported
  sequence number
- successful acceptance sends the `keyStateNotice` fact, which a key-state query waits
  for; ordinary KEL acceptance sends `kel` instead

`Revery` still verifies the reply envelope and applies BADA, but `Kevery`
decides whether the reply is meaningful for KEL state.

Non-lax trust sources are:

- the controller itself
- one of the backers named in the reported KSN
- a locally configured watcher

## Watcher Reply Support

`/watcher/{aid}/{action}` is also KEL-owned.

Accepted actions:

- `add`
- `cut`

Accepted replies:

- verify through `Revery`
- normalize BADA comparison onto the base route `/watcher/{aid}`
- persist watcher reply SAIDs in `wwas.`
- persist observed watcher projection state in `obvs.`
- queue advertised `oobi` URLs into `oobis.` when present

Why this is not generic `Revery` ownership:

- the semantic meaning is watched-identifier state, not reply-envelope state
- persistence touches KEL-adjacent watcher stores with their own meaning
- route semantics live with the subsystem that owns those records

## Scoped workflow semantics

Concrete operations mirror KERIpy's query doers. Their invoking scopes own
progress and cleanup; the sender does not register, tick or count workflows.
They wait through `runtime.results`: the noticer for an accepted notice (`keyStateNotice`), the others until accepted state
satisfies them (`kel`, `receipt`). A notice is not correlated with the request that asked for it.

`KeyStateNoticer`

- starts by requesting `ksn`
- takes the first notice about the subject accepted after it began, and waits until
  the subject has local key state to compare with
- completes if local accepted state matches or exceeds that notice's sequence
- directly awaits `LogQuerier` if the notice reports a higher sequence; later
  notices do not replace a running catch-up task

`LogQuerier`

- emits `logs` from `fn=0`, `s=0`
- completes when local accepted sequence reaches the target sequence

`SeqNoQuerier`

- emits `logs` with explicit `fn` and target `s`
- completes when local accepted sequence reaches the requested threshold

`AnchorQuerier`

- emits `logs` with anchor search criteria
- asks each eligible attester once through the existing pending queue; a retired
  witness must not prevent another known witness from answering
- retains the ordinary deferred-resolution request when no endpoint is yet known
- completes when the local database contains a sealing event for that anchor
- accepts the existing CESR event-seal SAD contract (`i`, hexadecimal `s`, `d`),
  copies it at registration and emits the owned seal as the logs query’s `q.a`
- `tufa query --anchor` validates the JSON shape and CESR primitive values before
  opening a controller store; malformed files cannot become pending query work
- emits `i, s, d` key order required by KERIpy’s lookup; supplied field values
  are retained rather than canonicalized

KERIpy's WitnessInquisitor selects one random peer. Anchor queries deliberately
try the known alternatives because a witness cut can leave the old first peer
without the requested seal. This is finite query work, with no new retry timer or
scheduler. Witness HTTP replies can arrive through mailbox delivery; the querying
controller needs actual witness/mailbox routing and active polling. Transmission
alone does not establish local acceptance. `tufa query` uses the existing concurrent
runtime runner so an empty long poll at one mailbox cannot postpone query
transmission or polling another endpoint until the command deadline. It halts
and joins those workers before printing state and closing its stores.

## Runtime convergence

`queriesPending` in `runtimePendingState()` describes deferred requests and active transport. It does not represent an independent semantic wait.
A finite command awaits its concrete workflow under its own deadline and joins
that operation and the host workers before stores close. Tufa captures the final
accepted-state display while the store is open and prints it after closure. The
command fails its single elapsed deadline when evidence is missing; explicit OOBI
resolution is a separate command, without an implicit query fallback.

## Maintainer Checklist

When changing this area, confirm:

- does the branch belong to `Revery`, `Kevery`, or `WitnessInquisitor`?
- is it a fact, a request with one consumer, or a report to the host?
- does the runtime have enough information to choose a habitat honestly?
- is endpoint selection deterministic and documented?
- if a watcher or `/ksn` route changes, are the durable stores and trust rules
  still explicit?
- does the invoking scope await accepted evidence and join its workflow before closing stores?

## Related Docs

- `docs/design-docs/runtime/FACTS_AND_REQUESTS.md`
- `docs/adr/adr-0003-agent-runtime-composition-root.md`
- `docs/adr/adr-0004-cue-runtime-portability.md`
- `docs/adr/adr-0005-kel-decision-control-flow.md`
- `docs/adr/adr-0008-escrow-decision-architecture.md`
- [Transport acceptance plan](../../plans/runtime/TRANSPORT_PLAN.md)
