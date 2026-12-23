---
"keri-ts": minor
"@keri-ts/hosting": minor
"@keri-ts/tufa": minor
---

A request that returns its own answer now carries a reply Deck, and no other reader can take that answer.

- `QueryReplies.claim(key, reply)` replaces `reserve`, `reserveEvent` and `QueryReply`.
  `ProtocolProcessor.requestKey(frame)` and `eventKey` make the keys, and `new QueryReplies()` takes no arguments. A claimant hands an answer it does not use to
  `Respondant.oweUnused(reply)`.
- `Respondant` is a worker with its own input Deck: `owe`, `answer` and `respondDo` replace `enqueueCue`, `enqueueMsgs`
  and `CueOutcome`. It takes a `RuntimeClock` as third argument.
- `drainWitnessCues`, `settleWitnessFrame`, `processWitnessIngress`, `processWitnessIngressSource`, `processCuesOnce` and
  `runtime.parkedCues` are removed. Dispatch witness input with `runtime.protocol.dispatch(frame, { local, escrows: true })`.
- `MailboxDirector.streamQueryResponse`, `retainQueryCue`, `takeQueryCue`, `hasQueryCue` and `queryCues` are removed.
  `streamMailbox` always starts with its retry header.
- An event is witnessed by the local habitat it lists as witness, not only by the host's own. A replay that cannot be
  built no longer ends the cue worker. A mailbox query with an invalid cursor is refused with 400.
- A witness TCP connection ends after 30 seconds without input, or when the state its query needs does not arrive
  within 30 seconds, or when its peer takes nothing of an answer for 30 seconds. `writeCesrTcpSocket` takes
  `stallTimeoutMs` for that and throws `TcpStallError`.
- A peer that leaves while its answer is written no longer ends the witness TCP listener.
- An answer that several requesters of one query wait for reaches each of them.
- `ProtocolHostPolicy.readOnly` refuses every POST and PUT with 405. `tufa dws` sets it.
