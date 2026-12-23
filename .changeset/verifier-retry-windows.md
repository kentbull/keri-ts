---
"@keri-ts/tufa": minor
"@keri-ts/verifier": minor
---

The verifier's retries end after a configured time, and what ended is kept for reports.

- `VerifierAgentOptions.webhookWindowMs` and `tufa verifier run --webhook-window-ms` say how long after its first refusal
  a webhook is tried. The default is 24 hours.
- A Grant whose evidence does not verify within `evidenceWindowMs` (`--evidence-window-ms`) of the first failed try ends
  as failed, instead of being taken in again for ever. The default is 1 hour. It holds for an ACDC v2 Grant without a
  current observation too.
- `VerifierCueBaser.evidenceFailures()` lists those Grants: Grant, credential, what was missing, number of failures, first
  and last time. `tufa verifier run --once` prints them as `failedEvidence`. Each pass reports `evidenceFailed`, and
  `counts.failedEvidence` is their number.
- A later Grant for the same credential starts anew.
