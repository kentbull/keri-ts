---
"keri-ts": minor
---

The mailbox poller, KEL publisher, operation owners and signal expiry sleep on packets and their own due times. Their
periodic sweeps, `doEvery` and `DoerPacing.sweepTocks` are removed. An embedder that composes an owner itself gives it a
`WorkPort` as `owners` and runs it with `workerDo`; `processOnce` takes the packets of a pass and returns `dueAt` and `progressed`.

An operation whose signer is absent now ends at its deadline, a mailbox publication waits for the exact reason that
holds it, and a repeated query for an issuer's key state is sent without waiting for another message. A mailbox that goes
on answering 403 to its owner's polls is told the KEL for five minutes and then given up on.
