# Flow scheduling plan

Tracked in [#1144](https://github.com/kentbull/keri-ts/issues/1144). Each runtime loop should sleep on the thing it
waits for, so an idle runtime costs close to nothing.

## The one rule

Every background worker is a component with one input Deck of packets, wired at composition:

1. sleep until the Deck holds a packet, or until the earliest deadline the worker holds;
2. take the packets, run one pass that reads the store again;
3. give the host one turn;
4. append to its own Deck if the pass made progress that may unblock more work.

A packet says what happened; the store stays the source of truth. No worker waits on a store write counter.

## Supporting rules

- A packet that arrives during a pass stays on the Deck, so nothing is lost.
- Facts are published where state is committed, on a change only, never for a row that is still waiting. One fact
  router is the only reader of the store objects' fact ports and copies each fact to the workers that depend on it; the
  table at composition is the list of who depends on what.
- Composition sends `started` to every worker, so rows left in the store get one pass.
- No periodic sweep. One process owns an agent keystore; a second writer is not supported. A missing packet is a bug
  that tests must catch.
- Work that cannot be done now is parked by the worker that owns it. A clock appears only as that item's own retry or
  expiry time, and every retry has a stored due time.
- `Manager.hold` sends `signerHeld`; receivers look at parked work again on it and on every `kel` fact.
- A worker takes its packets before clearing its Deck when it uses their contents.
- A retry never goes through the public arrival method, or it would feed itself.
- A pass that changes nothing writes nothing.

## PR 1: queue and store workers

Cue routing, Poster delivery, the query sender, KEL/reply/TEL/credential/exchange escrows, OOBI resolution,
authentication, delegation, group counseling, TEL publication and KRAM pruning run on packets and due times.

## PR 2: mailbox poller, KEL publisher, operation owners

Each fact a sweep used to rediscover is a packet, and the sweeps are gone. The owners stay one worker running its five
steps in order: every live operation is stepped on every packet, and only scans of stored rows and repeated writes are
limited to what a packet names. Deadlines and forgotten entries that the owners hold are applied before their signer
checks. `Signaler` sleeps until its oldest signal expires.

`doEvery` and `sweepTocks` went with the last loop that used them.

## PR 2c-1: requests carry their reply Deck (done)

An ingress request that returns its own answer claims it with a reply Deck, and no ingress reads a shared Deck. An answer its claimant does not use goes back to `Respondant`. `Respondant` is a worker with its own input Deck. A TCP connection sleeps on its reads and on the
reply Deck of the one query it retains, with a deadline of 30 seconds. This includes the two ingress waits first planned
for PR 3b.

## PR 2c-2: cues become typed facts and requests (done)

There are no cues and no shared Deck. A committed change is a fact, work for somebody is a typed request with one
consumer that holds it from birth, and what only the host may want to know is a report
([facts and requests](../../design-docs/runtime/FACTS_AND_REQUESTS.md)). Cues nobody read are gone. The command noticers
wait through the result watcher, for the `keyStateNotice` fact.

## PR 3a: waiting-work policy (done)

The [waiting-work policy](../../design-docs/runtime/WAITING_WORK_POLICY.md) lists every wait, its deadline and its end.
Network attempts, Poster waits, delegation, group events and well-known authentication have limits. A sender of a message
reads its outcome on its own Deck. The record keeps the expiry of KEL event, TEL and v2 registry escrows as open questions.

## PR 3b: result waits (done)

Every wait on a result has a time limit. A wait on stored state hands a typed watch to one result watcher wired from the
fact router ([ADR-0013](../../adr/adr-0013-simple-component-flows.md#a-wait-on-stored-state-goes-to-the-result-watcher)).
CLI commands, the verifier, the boot service and the hosted watcher sleep on Decks and due times too.

## PR 4: remove the tock API (done)

No loop rests on the clock and no option sets a pace. [ADR-0013](../../adr/adr-0013-simple-component-flows.md#how-a-worker-runs)
describes the final model. What is left is the release, as 2.3.0.
