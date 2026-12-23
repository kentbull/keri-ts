---
"keri-ts": patch
---

Two cases where a held request lost its signer or its requester work again.

- When an event needs receipts from two local habitats and one of them cannot sign yet, a connected requester gets the
  receipt that can be signed now. The other is sent once its signer is held.
- A query that names no signer keeps the only habitat there was when it was asked. A second habitat made while the query
  waits no longer leaves it without a signer.
