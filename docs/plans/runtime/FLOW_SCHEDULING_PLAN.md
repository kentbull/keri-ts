# Flow scheduling plan

Tracks kentbull/keri-ts#1144. Decided 2026-12-21: background workers stop
polling on a fixed tock. A worker sleeps until its work source changes or a
deadline passes. Effection stays the only scheduler. Queues stay unbounded
unless an unbounded queue is a real risk.

## Why

An idle `AgentRuntime` wakes about 380 times a second to find nothing. Each
wake suspends and resumes an Effection operation, which costs about 0.1 ms.
That is 2 to 3.5% of a core per idle runtime.

## The model

A worker waits for one or more of three things:

1. **A queue gets an item.** A `Deck` counts its appends.
2. **A store commits a write.** A store counts its commits.
3. **A point in time.** A deadline on the `RuntimeClock`.

Each countable source is a `Pulse`: a count plus a list of sleeping waiters.
`beat()` raises the count and resumes the waiters on their own turn.

A worker loop has this shape:

```ts
while (true) {
  const seen = mark(sources); // read the counts BEFORE working
  yield * pass(); // re-read real state; never trust the wake
  yield * untilChanged(clock, sources, seen, deadline);
}
```

Reading the counts before the pass means a change made during the pass is
never lost: the wait returns at once.

Two rules keep this as safe as polling:

- A woken worker re-reads its real state. The wake says only "look again".
- Every store-driven worker keeps a slow sweep. It catches a write made by
  another process and any wake that was missed.

## Pull requests

In order. Each one leaves the tree working and releasable.

| # | Change                                                                                          | Workers                                                              |
| - | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 1 | `Pulse`, pulses on `Deck`, stores and held signers, `untilChanged`, idle benchmark              | none yet                                                             |
| 2 | Store-driven loops sleep until a commit                                                         | escrows, OOBI, authentication, delegation, multisig, TEL publication |
| 3 | Queue-driven loops sleep until an append                                                        | query delivery, Poster, cue routing, signal expiry                   |
| 4 | Stateful owners sleep until prompted or due                                                     | mailbox poller, KEL publisher, operation owners                      |
| 5 | Callers that wait for a result stop spinning                                                    | `observeUntil`, mailbox streams, witness TCP, bootstrap, CLI waits   |
| 6 | Remove `doEvery`, `doEveryOnWrite` and the pacing options; update the ADR, guides and learnings | all                                                                  |

Limits counted in passes become limits in time (`UNADDRESSED_QUERY_PASS_LIMIT`,
`DELEGATION_ANCHOR_QUERY_RETRY_PASSES`).

## Acceptance

- An idle runtime uses well under 1% of a core, shown by the retained
  benchmark (`deno task bench:idle` in `packages/keri`).
- Work is picked up no later than it is today.
- Protocol and interop tests pass without changes to what they assert about
  protocol behavior. Tests that assert tock timing are rewritten for the new
  waits.

## Release

Minor: 2.3.0. Protocol behavior and features do not change. The pacing options
and `doEvery` leave the public runtime API without a compatibility layer.
