# Request flow reference

Companion to [facts and requests](../../design-docs/runtime/FACTS_AND_REQUESTS.md).
KERIpy mailbox-host names refer to the declared mailbox fork; verify its pin and
imports separately from upstream protocol evidence.

## Mailbox query to SSE

In the KERIpy fork:

1. indirecting.HttpEnd receives signed query bytes into parser ingress and attaches
   QryRpyMailboxIterable for the request SAID to the response.
2. Kevery.processQuery accepts the `mbx` query and emits a stream cue.
3. mailboxing.MailboxStart.cueDo consumes the shared Deck, routing stream records
   to HttpEnd.qrycues and other records to the response path.
4. QryRpyMailboxIterable matches that SAID and creates MailboxIterable, which reads
   ordered provider payloads and emits SSE.

In keri-ts:

1. The HTTP owner makes a reply Deck, claims the query's answer with it, and
   dispatches the signed query.
2. Kevery validates the query and makes a `stream` request. ProtocolProcessor
   appends it to the claimed reply Deck before dispatch returns the authorization
   result.
3. The HTTP owner closes its claim, takes the permission from its Deck and, when
   dispatch authorized this exact envelope, opens MailboxDirector.streamMailbox,
   which reads ordered Mailboxer payloads by topic/cursor and frames SSE on demand.

Nothing waits and no other reader can take the permission. A matching permission
alone never proves authorization.

## Receipts, replays and replies

1. Kevery accepts an event and makes one `acknowledge` with everything this host
   owes for it. Kevery or Tevery accepts a query and makes one `answer` with every
   part in order.
2. ProtocolProcessor gives it to the connections that claimed it. With none, it goes
   to Respondant's input Deck.
3. Respondant chooses the local signer, builds every message, and admits them to
   Poster together. What it cannot sign yet waits there, for an hour at most.
4. Poster owns endpoint selection, FIFO delivery, outcomes and joined cleanup.
   Ordinary HTTP query answers are sent independently of their 204 acknowledgement.
5. An authorized local forward can write Mailboxer; remote mailbox delivery stores
   at the recipient's provider and is later retrieved by polling.

## Missing state to outbound query

1. Revery, Kevery, Tevery, the registry engine, Kramer or Exchanger makes an `ask`
   for the state it lacks, when the escrow is new; `AskSchedule` repeats it.
   A missing schema or proof asks nobody.
2. ProtocolProcessor hands it to WitnessInquisitor's input Deck. A query carries one
   target and body, an optional local signer AID, and a remote attester `src`.
3. The sender resolves the explicit signer through Habery, otherwise its
   configured Hab, otherwise the sole local Hab. Missing explicit signers do not
   fall back. Unresolved requests stay pending for 5 minutes.
4. It selects an attester and endpoint, and signs the query and that signer's
   introduction.
5. deliverOnce joins one transport pass; deliverDo runs the background sender.
   Failed sends are reported without retained packets or automatic resubmission.

Attester role priority and random selection within that role are specified
in the [query contract](../../design-docs/runtime/QUERY_REPLY.md).

## A key-state query

1. `tufa query`, or a library caller, runs KeyStateNoticer beside the runtime's
   workers. It enqueues `ksn` and waits through `runtime.results` for the first
   accepted notice about the subject.
2. The attester's `/ksn` reply arrives, on the query's connection or by mail. Kevery
   validates and stores it, then sends the `keyStateNotice` fact.
3. The noticer waits for local key state if there is none, and compares. When the
   notice is ahead, LogQuerier asks for the KEL and waits for that sequence.

A notice is not correlated with the request: one that another query brought counts.
Neither queue emptiness nor HTTP success completes the catch-up.

## OOBI

Oobiery.resolve stores the job. Its worker fetches and parses, joins real cleanup and
stores the terminal record, which sends the `oobi` fact. Retrieval completion is not
universal acceptance of every incoming event.
