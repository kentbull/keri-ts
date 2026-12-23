---
"cesr-ts": minor
"keri-ts": minor
"@keri-ts/tufa": patch
---

A TCP send reads what the peer answers and ends the connection in order, so it no longer loses bytes it reports as sent.

- Before, a send without `replies` never read. When the peer answered, the system reset the connection and dropped
  what was still on its way. A send with `replies` ended its output right after the last byte, and KERIpy witnesses on
  hio 0.7 then dropped the event: such a witness reached over TCP alone never gave a receipt.
- After this side ended its output, the peer has 30 seconds in total to end its own. A peer that does not end its output, or a reset, fails the
  send with a `TransportError`. A reset (`TcpConnectionLostError`) after the expected receipt was processed does not.
  Success means that the bytes were handed over, not that the peer accepted them.
- `replies` is removed from `TCPMessengerOptions` and `PosterMsg`: a messenger with a protocol processor always
  processes answers, and one without discards them. The Poster processes the answers to every TCP message.
- An `ExpectedReceipt` names a receipt by event, witness and witness index. Output then ends as soon as that receipt has
  arrived whole, and the send fails without it.
- A witness added by a rotation is sent the whole key history, and its receipt of the last event is waited for. Before,
  the receipts of later events were lost, and KERIpy witnesses never send them again.
- `cesr-ts` adds `parseFirst`, which decodes the first message of some bytes and says how many it took.
- A reader of a borrowed `TcpConnection` uses `receivedTcpBytes`; `receivedAt` is removed.
- A key history or delegation chain goes to a TCP witness on one connection instead of one for each message.
- An answer that is not CESR fails that send and no longer ends the worker that made it.
