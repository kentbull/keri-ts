# ADR-0013: Simple component flows and explicit ownership

- Status: Accepted; 1.0.0 composed qualification complete; later refinements require separate validation
- Date: 2026-10-14
- Scope: Component interaction, decisions, scheduling and actual resource lifetime
- Related: [composition](adr-0003-agent-runtime-composition-root.md),
  [cues](adr-0004-cue-runtime-portability.md),
  [KEL decisions](adr-0005-kel-decision-control-flow.md)

## Governing model

Use recognizable KERIpy composition: concrete components, ordinary records, facts, requests,
Decks, receive buffers and explicit local operations. KERIpy also shares domain
objects and calls subordinates directly; this is not a pure actor architecture.
Choose the design that cuts future cost in this codebase. Refactor responsibility
and contracts first, then change behavior.

This ADR supersedes older instructions to preserve accounting, delivery preparation,
general Reactor gates, runtime-shaped service bundles or duplicate command drivers.
[ADR-0012](adr-0012-progressive-nested-parser.md) requires buffered complete-enclosure
decoding. The retired mechanisms are not compatibility requirements.

## Concrete ownership and communication

Identify each worker's state, input/output records and existing durable recovery
authority before changing a flow. Keep change-together work together. Do not make
a component or queue for every function or protocol kind.

Independently progressing siblings receive their actual dependencies, not an
AgentRuntime, a smaller runtime-shaped context or a bundle used to discover peers.
They exchange concrete records through flows wired at composition. Records do not
hide component references or deferred domain callbacks. Direct calls to subordinate
parsers, stores, signers and cohesive helpers are appropriate.

Composition creates the concrete graph and owns its lifetimes. It does not justify
a DI registry, repository-interface hierarchy, universal executor or event bus.
Application entrypoints may orchestrate through the root; lower transports do not
know the root or how its components are assembled. Unsupported forwarding facades,
hollow modes and unused hooks are removed rather than renamed.

HTTP composition supplies the scoped request client. Its concrete owner constructs
Request before network execution and retains the native response reader through
joined cleanup. Prepared request bodies contain no asynchronous producers. Finite
request returns metadata and complete bytes after cleanup; scoped open lends a
stream for actual incremental/status-only consumers. Protocol/application consumers receive metadata and owned bytes;
client object identity never chooses failure semantics.

A shared Deck is not broadcast. Define its consumer and routing; fan out only when
actual consumers require it. Preserve demonstrated ordering without global ordering.

### How a worker runs

Every background worker is a component with one input Deck, wired at composition. Its loop is the same everywhere:

1. sleep until the Deck holds a packet, or until the earliest time the worker holds: a retry or an expiry of one item;
2. take the packets and run one pass, which reads the store again;
3. give the host one turn, so that a worker with more to do does not keep timers, sockets and requests from running;
4. go on at once when a packet came meanwhile, or when the pass says it can continue.

Nothing runs on a fixed interval. There is no rest between passes, no sweep and no option that sets a pace, because a
worker with nothing to do does not run and holds no timer. KERIpy re-runs each Doer on every cycle of a Doist, which
cannot suspend a Doer until something happens. Effection can, so keri-ts keeps the components, Decks and pass bodies and
drops only the empty cycles.

- The clock appears in a loop only as a stored due time of an item. The
  [waiting-work policy](../design-docs/runtime/WAITING_WORK_POLICY.md) lists each one.
- A due time that has passed must be acted on, moved or forgotten by the pass it starts. One that is left behind starts
  pass after pass.
- A pass takes everything off the Decks its worker sleeps on, also what it cannot use yet, which it keeps itself. A Deck
  that is left with something in it starts pass after pass too.
- A remote party that pushes nothing has to be asked again at a time. That is a
  [pull](../design-docs/runtime/WAITING_WORK_POLICY.md#asking-somebody-who-pushes-nothing), with its interval in the
  policy, and never a way to notice local state.
- A test holds the clock still while workers run. It advances the clock only to a time it is about.

### Facts, the fact router and its wiring table

Background workers learn of committed state from typed facts. An owner of state sends a fact after its commit, the fact
router is the one reader of those outputs, and a wiring table at composition (`factWiring`) copies each fact to the
input Decks of the workers that depend on it.

- A fact names one kind of state change and carries what identifies the changed item. No catch-all facts (`changed`,
  `updated`, `tick`).
- A row of the wiring table lists only workers whose pass reads that state. Each cell has a stated reason, kept as a
  comment beside the table; a worker added "just in case" is a defect.
- Publishers append only to their own output Deck, workers read only their own input Deck, and the wiring table is the
  only place the two meet. No Deck has more than one reader.
- A worker's pass scans stored rows only for what its packets name, and everything on `started`. What it holds in memory
  it looks at on every packet: an index from packet to held item is a second place to forget an input.
- What a pass cannot do now is parked with the reason it waits for: a packet kind, or its own retry or expiry time. An
  expiry is applied before the check that parks the item, so an item waiting for a signer still ends in time.

### Adding a fact

1. Add the kind to `Fact` (`core/packets.ts`). It names one change of state and carries what identifies the item.
2. Send it where the state is committed: the owner of the store calls `facts.send` after its commit, on a change only.
3. Add its row to `factWiring` with the workers whose pass reads that state, and one comment line with the reason for each.
   The table has a row for every kind, so a kind left out does not compile. A kind the bootstrap does not need gets an
   empty row in `bootstrapping.ts`.
4. Give each new cell its case in `fact-wiring.test.ts`: the waiting work moves when the fact is routed, and stays where it
   is when it is not.
5. When a wait reads the state, name the fact in that watch's rule and add a scene to `watch-rules.test.ts`.

A request is not added this way. It has exactly one consumer, which composition names in `RequestOutlets`, and it never
goes through the fact table.

### Work requests are not facts

A processor that decides somebody must do something makes a typed request (`core/requests.ts`). Nothing stored says that
it is owed, so it differs from a fact in three ways.

- It has exactly one consumer, named once at composition (`RequestOutlets`), and never goes through the fact router.
- It is held from the moment it is made: the consumer's input Deck exists before the processor does.
- One decision makes one packet with everything it calls for.

Work is not derived from a fact that happens to come with it: `kel` is also sent for replayed and local events, which owe
nobody a receipt. What only the host may want to know is a report, told to it directly after the commit. An output with
no reader is not made ([facts and requests](../design-docs/runtime/FACTS_AND_REQUESTS.md)).

### A request carries its reply Deck

A wait for one answer from one producer does not use a shared Deck, a slot or a callback. The requester makes a Deck,
passes it with the request and is its only reader; the producer appends the whole answer as one packet.

- The requester sleeps on that Deck and on a deadline, never on the Deck alone. Where the producer answers before the
  request call returns, there is nothing to wait for and no deadline.
- Every deadline, and what happens at it, is listed in the
  [waiting-work policy](../design-docs/runtime/WAITING_WORK_POLICY.md).
- A claim takes the answer from its ordinary owner. A requester that is refused, fails or is cancelled gives up its
  claim and hands any answer on its Deck back to that owner, so no answer is lost with its Deck.
- An answer is correlated by request, which does not authorize it. The requester uses it only when its own decision
  allows.

### A wait on stored state goes to the result watcher

A wait for something to become true in the store has no single producer, so it has no request to carry a reply Deck. It
goes to one worker, `runtime.results` (`ResultWatcher`).

- The requester hands it a typed watch, which names a condition and carries the store or owner to read, and a time limit.
  It gets the result on its own reply Deck: `settled`, or `timed-out`, with the status read at that moment.
- The watcher sleeps on its one input Deck, and on the earliest time at which a status it watches changes by itself. For
  each fact it looks again only at the watches that fact can satisfy.
- Each kind of watch has one rule, beside the status it reads: the facts that can satisfy it, and how to read it.
  `result-watches.ts` is the one literal list of rules. A caller never passes a predicate.
- A new kind of wait is a new rule. When no fact announces its condition yet, the owner of that state sends one after its
  commit, and `factWiring` gets the cell. A rule that names a fact not wired to the watcher fails a test, and so does a
  wired fact no rule names.
- `watch-rules.test.ts` has a scene for every fact of every rule: the owner commits the change while the clock stands
  still, and that fact alone ends the wait.
- A wait only observes. It starts no worker, and what it waits for goes on after a timeout. The requester alone keeps the
  deadline, so a host that runs no workers still gets `timed-out`.
- At the deadline the requester reads once more. A condition that is true then settles the wait, but it means that a fact
  was not sent: the watcher logs an error with the kind and key of the watch and counts it in `missedPackets`.
- A watch lives in memory and goes with its requester. A watcher that starts late looks at every watch once.

A host adds at most one component of its own, through `runtime.applicationWork`, which gets the facts wired to it. The
verifier is the example.

## Decisions, contracts and commits

State machines decide with plain domain data. Processing owners apply decisions,
persist in their own transactions and publish live state, facts and requests after commit. A
helper returning inside a caller's transaction does not prove commit completion.
Independent Baser/Reger environments are not one atomic transaction.

Keep state-sensitive evaluation/application in a synchronous owner transaction.
Prepare asynchronous evidence first, then revalidate current state at commit.
ProtocolProcessor dispatches to those owners without a global lock; independent
inputs and escrow scans may progress during EXN durability or handler cleanup. It
hands claimed answers to their requesters before any worker and returns decision data.
Output owners sign, route and consume request slots directly.

Tevery owns registry/credential TSN admission, route registration and dependency
retries. Independent record validators decode notice fields; composition supplies
the shared Revery. ProtocolProcessor calls Tevery operations without knowing its handlers.
This ownership refinement landed in #523 after the 1.0.0 publications.

Mailbox provider storage and recipient processing are separate responsibilities.
MailboxPoller retrieves endpoint streams; it never scans the provider's rows back
into its own recipient handlers. Direct HTTP/TCP or explicit in-process intake
serves immediate processing. Provider publication, authorized SSE retrieval and
remote persisted cursors remain; no optional local-consumer component is added.

Use named fields and discriminated alternatives; require variant-specific data.
Do not replace a bag with an interface of unrelated optional fields or duplicate
knowledge already represented by an instruction. Domain behavior must never read
policy from diagnostic keys. Exceptions retain invariant, infrastructure and
caller-contract failures; normal remote outcomes use typed decisions.

Open metadata bags, index signatures, maps of unknown values and casts need a
specific local justification. Explain why an explicit type, closed union, concrete
dictionary value or existing schema/protocol model cannot represent the boundary.
Validate unknown input before domain use. Schema-defined attributes, generic
serialization and third-party formats may justify open values; preserve actual
non-JSON codec semantics. Renaming a bag JsonObject or building a new schema
framework does not establish an explicit contract.

Executable decision protocols such as write/publish/release or callback-bearing
proof admission do not replace ordinary sequencing. Immediate transaction callbacks
and genuine scoped-resource callbacks remain legitimate.

## Flow and completion

Owners interpret/prepare/sign synchronously against committed state, publish
concrete output, then remove source records. Network delivery and its outcome
belong to actual transport/workflow owners. Incoming bytes use the separately
composed protocol intake. Reuse existing pull streams; do not add buffering merely
to make every flow look uniform.

Requests ask for work; facts say what changed; outcomes say what
completed. Queued, locally transmitted, stream-processed, protocol-accepted and
remotely acknowledged are different claims. Add correlation only for actual
concurrency. Preserve existing completion semantics without a general RPC layer.
Actual source/payload handles can cross a flow when their lifetime requires it;
ordinary records do not need a synthetic resource protocol.

The [runtime contract](../design-docs/runtime/INGRESS_AND_EGRESS.md) defines Poster as
the single queued execution owner. Respondant and other producers construct and
publish source messages; the host runs Poster.deliverDo independently of query
delivery. Ingress publishes without driving the postman. A producer that wants the outcome
of an admission passes its own Deck with it and reads it there under a time limit; it never
gets an old success for the same SAID, and ending the wait does not withdraw published work. EXN construction belongs to
the producer, with standalone callers starting and joining an explicit worker.

Respondant constructs every local replay message and every correlated reply before
atomic publication. Poster owns ordinary FIFO events and sequential target loops.
Recognized failures produce outcomes with partial successful deliveries and allow
later selected targets/events to run.
Poster reports a failure no producer asked about at its delivery boundary,
with source/destination/topic, partial delivery and the original error. It keeps
no recovery history or retry/discard API. Reporting adds no logger dependency,
framework, callback or replacement queue. Unexpected faults publish/report then
propagate. Outcomes do not determine pending work. There is no
cursor, automatic retry, exact final-packet cache or cross-batch fairness mechanism.
Deferred capabilities require the evidence in the
[reliability roadmap](../plans/runtime/cue-reliability-roadmap.md).
Transport boundaries distinguish local transmission from processed answers
and remote acceptance. Ordinary HTTP sends require body EOF; TCP sends always read the
peer and require an [orderly end](../design-docs/runtime/INGRESS_AND_EGRESS.md#how-a-tcp-send-ends)
of the connection, within a time limit. Each TCP caller states the response it expects and
how long it waits for it; the transport guesses neither. Concrete
network failures retain causes; source/parser/storage/cleanup failures propagate.
These checks do not replace broader release qualification.

CLI and long-lived hosts start the same workers. Finite commands wait for accepted
state through the result watcher, then join workers before returning or closing
stores. Phase-specific tests invoke the operation under test. No serial whole-runtime
pump, turn-count completion formula or second scheduler replaces this model.

## Resource and durability boundary

No application memory budgeting belongs in parsers, codecs, domain, queues,
storage/replay, runtime or CLI. Shared policies, estimates, credits, accounting
reservations, inspection charges and synthetic retain/transfer/release machinery
are removed. No no-op policy, Infinity setting or dormant option preserves them.
A request SAID reservation is correlation, not such accounting.

Only a minimal private socket constraint could be justified by an observed
production problem and evidence that native backpressure is insufficient. It
must not spread configuration, callbacks or outcomes upward. Hypothetical overload
and tests mirroring invented formulas are not evidence.

Tholder's existing configurable `maxWeights` and `maxSithLength` are an accepted
narrow deployment exception. Retain the 1,000-weight and 65,536-character defaults
and positive-safe-integer validation; configure them before concurrent processing.
They bound threshold input complexity, not numeric threshold values or protocol
wire maxima. This does not authorize a shared policy service or new accounting.

Preserve wire framing/declared extents, crypto checks, supported numeric ranges,
transactions, native backpressure and real reader/socket/file/iterator/DB cleanup.
Effection scopes start, cancel and join work. External input abort stops waiting
dispatch and active consumers as well as reads; finite parser/transforms take no
lifetime options. Cleanup preserves genuine failures, including failures during halt.

Keep KERIpy protocol escrows, replay/timeliness caches, accepted evidence, mailbox
provider messages/cursors and protocol receipts. Outbox storage/workers/flags,
durable consumer acknowledgements/deadletters and KRAM ready/snapshot handoff
acknowledgements are removed. KRAM acceptance is not downstream business acceptance.
Do not modify KERIpy to justify TypeScript-only delivery guarantees.

No previous keri-ts API/data compatibility, migration/export/recovery readers,
disabled duplicate implementation or new-to-old tests are required. Removing code
does not authorize changes to unrelated live databases.

## Grounding and acceptance

Recorded protocol reference: KERIpy `7143832813cac6a394ab1faf9be83bb3372be87c`.
Directing composes parser/connection/processors; the responder signs what processors ask for;
Respondant composes reply output; query doers and Decks carry correspondence.
The separately declared mailbox fork adds its own mailbox host. Verify current
imports/pins using [reference environments](../plans/qualification/REFERENCE_ENVIRONMENTS.md).

The [runtime contract](../design-docs/runtime/INGRESS_AND_EGRESS.md) owns concrete
operational invariants. The [roadmap](../plans/PARITY_ROADMAP.md) owns remaining
work and future release gates; the [release report](../reports/parity/CLEANUP_RELEASE_2026-10-16.md)
records completed qualification at its exact baseline. Future acceptance requires real event/receipt,
TCP, HTTP/SSE, OOBI, retry, failure and restart evidence plus installed packages;
a renamed class or green narrow test is not architectural or release completion.

Keep one implementation PR active. Cohesive 1,000–3,000-line removals are permitted
when they avoid temporary interfaces or repeated migrations; smaller cuts remain
appropriate. Count tests/docs and give a reading order. Retire formula-only tests,
retain independent protocol/cleanup regressions and preserve participant topology.
