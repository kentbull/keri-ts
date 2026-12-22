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
  1 second, doubling to 60 seconds. `tufa verifier run` runs the runtime's workers and polls its mailbox;
  `--interval-ms` is the time between two looks at an ACDC v2 observer.
- The boot service sleeps until its next stored due time. A teardown that failed is tried again after 5 seconds,
  doubling to 300 seconds. `--cleanup-interval` and `KF_BOOT_CLEANUP_INTERVAL_SECONDS` are removed; `--cleanup-runner`
  and `KF_BOOT_CLEANUP_RUNNER_ENABLED` say whether this process cleans up.
