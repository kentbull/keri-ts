---
"keri-ts": minor
"@keri-ts/hosting": minor
"@keri-ts/tufa": minor
---

There are no cues. What changed in stored state is a typed fact; work that a message asks for is a typed request with one
reader.

- `runtime.cues`, the `Cue` types, `processCuesOnce`, `Hab.processCuesIter` and the cue worker are removed.
- Processors take one `requests` output, required, and append a `ProtocolRequest`: `acknowledge`, `answer`, `stream` or
  `ask`. A request made before the workers start is held and done when they start. An event owes at most one
  `acknowledge`, which carries its receipt and its witness signature together.
- A refused KRAM message and a delegation request are reported straight to the host's change sink. A sink that throws loses
  its own report and no longer ends the workers.
- A `QueryRequest` states how long its asker waits for the answer over TCP in the required `answerWithinMs`.
  `QUERY_ANSWER_LIMIT_MS`, 5 seconds, is the usual value; the query sender has none of its own.
- When a TCP connection takes the answer to a query, a copy of that same signed query that came another way is not answered
  a second time.
