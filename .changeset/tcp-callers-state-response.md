---
"keri-ts": minor
"@keri-ts/tufa": patch
---

The caller of a TCP send states which response it expects and how long it waits, and witnesses are asked at the same time.

- `TCPMessengerOptions.expects` is required: `NO_RESPONSE`, a `ReceiptResponse` or a `QueryResponse`. The last two carry
  `withinMs`; the transport has no time of its own for a response.
- With `NO_RESPONSE` this side ends its output with the last byte. No send waits for a second of silence.
- **A KERIpy witness on hio 0.7.20 or older can lose a send that expects no response**, because it discards input it has
  not parsed when it sees our end. Receipts of the other witnesses, TEL events and delegation chains are such sends.
  Update the witness to a KERIpy and hio that drain their input first. An event sent for its receipt is not affected.
- A query over TCP waits 5 seconds for its answer and fails without one. Before, it was reported as sent.
- `Receiptor` sends the witnesses each other's receipts at the same time, and asks receipt endpoints over HTTP at the same
  time. A witness that fails cancels no other. `WitnessReceiptOutcome` of kind `incomplete` has `failures`, one for each
  witness that failed, instead of `witness` and `error`. `receipt` throws an `AggregateError` when several failed.
