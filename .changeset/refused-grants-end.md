---
"@keri-ts/verifier": minor
---

Two kinds of ACDC v2 work in the verifier that had no end now have one.

- An ACDC v2 Grant that is refused ends as failed at once, instead of being checked again at every observer interval.
  `evidenceFailures()` lists it with a reason that names the refusal: `noCredential`, `invalidDisclosure`,
  `chainRefused`, `revoked` (before the presentation was delivered) or `unknownSchema`.
- A Grant that a schema's validator refuses is checked until the evidence window ends, and then fails as
  `policyRefused`.
- An ACDC v2 revocation webhook whose observer does not confirm the revocation any more ends as a dead letter after
  `webhookWindowMs`. It is delivered when the observer comes back before that.
- `AcdcV2Verification.refusal` says why a Grant is refused. A credential whose registry shows only its inception is
  `missing` and not `refused`.
- `VerifierEvidenceFailure.credential` is null for a Grant that disclosed no credential.
