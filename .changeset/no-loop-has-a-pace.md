---
"keri-ts": minor
"@keri-ts/tufa": minor
"@keri-ts/wallet": minor
---

No background loop rests on the clock. A worker runs when something it waits for arrives or comes due, takes its next
packet as soon as it is done with the last, and never runs otherwise.

- `DoerPacing`, `OWNER_PACING`, `OWNER_TOCK_MS`, `KEL_PUBLISHER_PACING` and `KEL_PUBLISHER_TOCK_MS` are removed.
- The runtime options and properties `ownerPacing`, `publisherPacing`, `protocolPacing` and `pollerPacing` are removed,
  also from the `runtime` option of `openWebWallet`. Nothing replaces them: an idle runtime runs nothing that could be
  slowed down.
- `workerDo(input, clock, pass)` and `kelPublisherDo(publisher, clock)` take no `tockMs`, and neither do the `...Do` methods
  of the runtime's components.
