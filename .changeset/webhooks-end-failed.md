---
"@keri-ts/tufa": minor
"@keri-ts/verifier": minor
---

A verifier webhook that keeps failing now ends as a stored failure instead of being retried for ever.

- When the try after a 5 minute wait fails too, which is the 11th, the webhook is given up and nothing retries it.
- `VerifierCueBaser.deadLetters()` lists the webhooks that were given up: action, credential, Grants, body, number of
  failures, first and last time, and the last failure. They survive a restart and `clearEscrows()`.
- `tufa verifier run --once` prints them as `failedWebhooks`, without the body. Each pass also reports
  `webhooksDeadLettered`, and `counts.dead` is their number.
- A later Grant for the same credential is delivered as usual.
