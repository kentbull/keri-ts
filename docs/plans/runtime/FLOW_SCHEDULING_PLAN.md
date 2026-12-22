# Flow scheduling plan

Tracked in [#1144](https://github.com/kentbull/keri-ts/issues/1144). Each runtime loop should sleep on the thing it
waits for, so an idle runtime costs close to nothing. The work ships as four pull requests.

## PR 1: queue and store workers (this change)

- Cue routing, `Poster.deliverDo` and the query sender sleep in `Deck.nonEmpty()`.
- The six store workers sleep in `written(seen)` on their stores, or until their idle period ends.
- The tock stays as the gap after every pass.

## PR 2: stateful owners

The mailbox poller, KEL publisher and operation owners. Each in-memory work source becomes something a worker can sleep
on: prompts become Decks, and retry and expiry times become clock deadlines.

## PR 3: result waits

`observeUntil` without `pollMs`, `Poster.wait`, querying, bootstrapping, mailbox streams and the TCP witness host stop
spinning. Each sleeps on the Deck or store it watches.

## PR 4: remove the tock API

Remove `doEvery`, the pacing options and the tock constants from the public API, update ADR-0013 and the guides, and
release as minor 2.3.0.

## Rules learned in review

- Never hand a check function to a helper.
- Wait level-triggered on the source itself: the Deck being empty, or the store's write count.
- Keep a real timer between passes, so a worker that writes to its own source cannot spin.
- Resume readers on a microtask, never inside the producer.
- Every in-memory work source of the stateful owners needs something to sleep on before they convert.
- Benchmark with LMDB and with stuck items.
