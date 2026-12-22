---
"keri-ts": minor
"@keri-ts/hosting": minor
"@keri-ts/tufa": minor
"@keri-ts/verifier": minor
"@keri-ts/wallet": minor
---

A wait on stored state sleeps until the fact it depends on is committed, or until its deadline. Nothing polls for a result.

- `runtime.results` is the one worker that answers such waits. `results.wait(watch, timeoutMs)` takes a typed watch.
- Every `waitFor...` function takes `results` first and `timeoutMs` instead of `deadline`, `pollMs`, `pollDelayMs` or a
  `clock`. `resolveOobi`, `receiveIssuance`, `importCredentialStream` and the query operations take it too.
- A wait says what it wants by name: `waitForIssuance` takes `want: "ended" | "admit" | "contributed"`,
  `waitForPresentation` takes `"delivered" | "answered"`, `waitForGroupIpex` takes `"ended" | "published"`. The `until`
  and `settled` predicates and the `settle` hooks are removed.
- A wait no longer pushes a change to the `ChangeSink`; the owner that makes the change does.
- `runAgentRuntimeUntil`, `observeUntil` and the `runtimeTurn` re-export are removed. Run the workers and wait for the
  state you need.
- `runtime.applicationWork` gives a host's own component the `exn`, `registry` and `credential` facts.
- `MailboxDirector.streamMailbox(pre, topics)` takes no options. A stream sleeps until mail is stored for one of its
  topics and closes after 60 seconds without any.
- `KeyStateNoticer` drops notices about other identifiers, because its Deck has no other reader.
- `VerifierAgent` no longer takes a cue Deck and finds revocations in the store. A refused webhook is tried again after
  1 second, doubling to 5 minutes, for as long as the verifier holds the Grant; the time of the next try is stored. The
  evidence of a Grant that did not verify yet is taken in again in the same way. `tufa verifier run` runs the runtime's workers and polls its mailbox;
  `--interval-ms` is the time between two looks at an ACDC v2 observer.
- The boot service sleeps until its next stored due time. A teardown that failed is tried again after 5 seconds,
  doubling to 300 seconds. `--cleanup-interval` and `KF_BOOT_CLEANUP_INTERVAL_SECONDS` are removed, and the service does
  not start when one is given, because `0` used to turn the cleanup off. Set `KF_BOOT_CLEANUP_RUNNER_ENABLED=false` or
  `--cleanup-runner false` for a process that must not delete backend resources.
- A wait for a delegated event ends at once when nobody approved it in time: `eventStatus` reports `expired`.
- `tufa delegate confirm --timeout` also limits the wait for the delegate's event, which was always 30 seconds.
- The `ChangeSink` hears of a delegation request when it arrives, without a wait on it.
- `results.missedPackets` counts waits that slept to their deadline although their condition was true. It is 0 unless a
  fact is not sent.
- `importCredentialStream` in a host without workers advances what it holds by itself and ends as soon as nothing more can
  be accepted, instead of at its deadline.
- `MailboxDirector.close()` is an Operation, and `MailboxDirector.mailDo()` serves the streams. The runtime runs it.
