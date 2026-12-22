---
"keri-ts": minor
"@keri-ts/hosting": patch
"@keri-ts/tufa": minor
"@keri-ts/verifier": minor
"@keri-ts/wallet": patch
---

Waiting work has a deadline and an end, listed in `docs/design-docs/runtime/WAITING_WORK_POLICY.md`.

- A receipt from an unknown receiptor no longer replaces the first-seen time of an accepted event.
- A network attempt ends after 30 seconds. Before, a peer that never answered held its worker forever.
- `Poster.send`, `sendStream` and `sendExchange` take the caller's own `Deck<PosterOutcome>` instead of
  `{ notify: true }`, and `Poster.wait(outcomes, timeoutMs)` requires a time and can return `timed-out`.
  `Poster.cues` is removed.
- A delegation request at the delegator is dropped after 20 minutes, as in KERIpy.
- A delegation request or group event that is still waiting after 7 days ends. It can be begun again.
- A well-known authentication that waits for an unknown key state fails after 1 hour.
- Polling a witness after a 202 answer lasts 30 seconds instead of 2.
- These take the runtime clock: `Oobiery` (before `cues`), `Authenticator`, `registerWithWitness`, `resolveDidWebs`,
  `postMailboxAdminCesr`, `postMailboxAdminMultipart`, `MailboxAdminDeps`, `postWebhook`, the receipt client functions,
  `deliverRegistryRoots` (a time limit) and `VerifierAgent` (`clock` instead of `now`). `oobiDo` and `authDo` take only
  their tock. `OobiRelaying` has no clock.
