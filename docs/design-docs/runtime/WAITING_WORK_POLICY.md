# Waiting-work policy

Every piece of work that waits names what it waits to receive, when it stops waiting, and what happens then. This
document is the list. [ADR-0013](../../adr/adr-0013-simple-component-flows.md) says how a worker waits.

## Rules

- A worker sleeps on its input Deck and on the earliest due time of the work it holds. It never polls or sweeps, and
  does not rest between passes. Only a remote party that pushes nothing is
  [asked again at an interval](#asking-somebody-who-pushes-nothing).
- A limit is a time and never a number of passes. It is stored with the work and is true **at** the due time (`>=`).
- A pass tries the work first and judges its age afterwards, so what arrives by the due time still counts.
- KERIpy's value is used where it has one that applies. A limit KERIpy does not have is marked **none** below; it is
  our own choice and changes only what this side keeps, never what it sends or accepts.
- Work that has no deadline has a stored next try. It never waits for an unrelated packet to bring it back.
- The end of a wait is not the end of accepted state. An accepted event stays accepted.
- Nobody waits for a result without a time limit.

KERIpy references are to `v2-spec` at `06aa382e`, under `src/keri/`.

## Values the owner has not confirmed

These numbers are judgement. Each is one constant.

| Work                                                         | Waits to receive                                                                                                   | Deadline                                                                                                                                             | At the deadline                                                                                                 | KERIpy                                                                                                                                                                                        | Why this value                                                                                                                                                                                                                     |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delegation request at the delegator (`delegables`)           | the delegator's approving event                                                                                    | 7 days after it entered the table (`Kevery.TimeoutDelegables`, `HUMAN_WAIT_MS`)                                                                      | dropped and logged, its `/delegate/request` notice removed, `delegation` change; the delegate can send it again | none that applies: it defines 1200 s (`core/eventing.py:4269`, used at `:7114`), but no running KERIpy node calls that method, and `kli delegate confirm` reads the table without an age test | A person approves. **This is a limit of keri-ts alone**                                                                                                                                                                            |
| Own delegation request (`dpwe`, `dune`)                      | witness receipts, then the delegator's anchor                                                                      | 7 days from its begin (`HUMAN_WAIT_MS`), and one more question ([below](#what-the-seven-days-mean)). None once the approving event is held           | row removed and logged, `delegation` change; `eventStatus` reads `expired`; begin it again to ask again         | none (`app/delegating.py:145-236`)                                                                                                                                                            | A person approves. Long enough for a weekend and an absence                                                                                                                                                                        |
| Group event (`gpse`, `gdee`, `gpwe`)                         | members' signatures, the delegator's anchor, witness receipts                                                      | as the row above; a delegated group event ends in both at once                                                                                       | row removed, logged, `group` change; it can be started again                                                    | none (`app/grouping.py:215-335`)                                                                                                                                                              | Members act by hand in different time zones                                                                                                                                                                                        |
| Completed group event owed to a member                       | the local member's signer                                                                                          | 7 days (`HUMAN_WAIT_MS`)                                                                                                                             | reported `failed` in `forwardOutcomes`                                                                          | none; not forwarded                                                                                                                                                                           | Attempts stand still without a signer, so their count cannot end it                                                                                                                                                                |
| Well-known authentication (`woobi`)                          | the controller's key state                                                                                         | 1 hour (`AUTH_KEY_STATE_LIMIT_MS`)                                                                                                                   | `rmfa` state `key-state-timeout`                                                                                | none                                                                                                                                                                                          | The same hour as an escrow that waits for a key state                                                                                                                                                                              |
| Reply or receipt whose signer is not held                    | the signer                                                                                                         | 1 hour                                                                                                                                               | dropped and logged                                                                                              | none                                                                                                                                                                                          | The peer asks again, and an old answer misleads it                                                                                                                                                                                 |
| One network attempt                                          | the start of the answer, then each next part of it                                                                 | 30 s without progress (`NETWORK_ATTEMPT_LIMIT_MS`), plus the upload allowance ([below](#what-the-network-limit-means))                               | `TransportError`; the caller's own retry rule applies                                                           | none; its 300 s client limit ends only clients that already have a response (`app/httping.py:294`)                                                                                            | One silent peer must not hold a shared worker, and a slow one must be able to finish                                                                                                                                               |
| TCP send whose caller expects no response (`NO_RESPONSE`)    | nothing                                                                                                            | none                                                                                                                                                 | output ends with the last byte; the next row begins                                                             | ends its connection without reading                                                                                                                                                           | Poster messages, delegation chains, TEL events, receipts passed on between witnesses, a delegator's events and queries to a relay: none is answered on the connection                                                              |
| Receipt of one event over TCP                                | the whole receipt; output ends when it arrived                                                                     | 30 s in total (`WITNESS_RECEIPT_LIMIT_MS`), stated by `Receiptor`; other answers do not renew it                                                     | `TransportError`, also when the peer ends its output first; the caller's own retry rule applies                 | none                                                                                                                                                                                          | A witness signs at once. The same time as a receipt over HTTP                                                                                                                                                                      |
| Receipt of the last event of a replayed history over TCP     | as above                                                                                                           | 60 s in total (`HISTORY_RECEIPT_LIMIT_MS`), stated by `Receiptor`                                                                                    | as above                                                                                                        | none                                                                                                                                                                                          | The witness checks and signs every event of the history before the last                                                                                                                                                            |
| Answer to a query over TCP                                   | the first message that answers it; the rest is read until the peer's end                                           | stated by whoever asks, in the request's `answerWithinMs`; the sender has no value of its own. Every caller now states 5 s (`QUERY_ANSWER_LIMIT_MS`) | `TransportError`; the query is over, and whoever still needs the state asks again                               | none                                                                                                                                                                                          | KERIpy answers in the same connection or, when it lacks the state asked for, never. Queries are sent one at a time, so an unanswered one holds those behind it for this long. Measured on loopback, an answer takes 0.06 to 0.30 s |
| End of a TCP connection after our own end                    | the peer's end                                                                                                     | 30 s in total (`NETWORK_ATTEMPT_LIMIT_MS`); further answers do not renew it                                                                          | `TransportError`; what arrived whole is processed                                                               | none                                                                                                                                                                                          | Every KERIpy version ends its output after ours, so a peer that does not is at fault, whatever was sent                                                                                                                            |
| Outcome of one sent message                                  | the Poster's outcome                                                                                               | 2 minutes (`DELIVERY_WAIT_MS`)                                                                                                                       | `timed-out`; the message stays queued                                                                           | none                                                                                                                                                                                          | Time for four silent endpoints                                                                                                                                                                                                     |
| Witness receipt after a 202 answer                           | the witness's stored receipt                                                                                       | 30 s in all, the last ask included (`WITNESS_RECEIPT_LIMIT_MS`)                                                                                      | status 408                                                                                                      | none (`app/agenting.py:167-215`)                                                                                                                                                              | Asked again after 100 ms, doubling to 1 s                                                                                                                                                                                          |
| Witness TCP connection                                       | the client's bytes, the answer, room to write                                                                      | 30 s each                                                                                                                                            | connection closed                                                                                               | 1 s without traffic (`hio` TCP server)                                                                                                                                                        | A slow phone link can pause longer than a second inside one message                                                                                                                                                                |
| Key-state query, for an attester's notice (`keyStateNotice`) | the first `/ksn` notice about the subject accepted after the query began; then the KEL up to the sequence it names | 10 s for both together (`QUERY_TIMEOUT_MS`, or the caller's `timeoutMs`). **Default taken, for Kent's review**                                       | `timed-out`; the query is not repeated and an answer that comes later is still stored                           | none; `KeyStateNoticer` waits for ever (`app/querying.py`)                                                                                                                                    | The limit every library query already had. The wait moved from a cue Deck to the result watcher and kept it                                                                                                                        |
| Receipt or answer made before the workers start              | the responder's start, then the signer as in its own row                                                           | the hour of its own row starts at the first try to sign it, so a runtime that never starts workers holds it. **Default taken, for Kent's review**    | as in its own row                                                                                               | none                                                                                                                                                                                          | It is owed from the moment it is made. Such a host is expected to answer only reads, or to run its workers                                                                                                                         |

### Why every query states 5 s

**Default taken, for Kent's review.** Each place that builds a query names the constant. None states another value, because
none was found that needs one:

- A log replay may be long, but the time ends with the first message of the answer. The rest is read until the peer's end
  under the per-part limit.
- A query through a relay is answered into the asker's mailbox. It expects nothing on the connection, so the value is not
  used there. Neither is it over HTTP.
- An anchor query or a query for state the attester lacks gets nothing from KERIpy however long it lasts, and is asked again
  on its own schedule. A keri-ts attester keeps such a query 30 s on the connection; waiting that long would hold every
  query behind it, since one worker sends them one at a time.

A value of 15 to 30 s is safe to state where an attester is known to be slow and few queries wait behind it.

### What the network limit means

- It limits a peer that makes no progress, not the length of a transfer. The peer has 30 s to begin its answer, and 30 s
  for each next part of it. A large key event log over a slow link completes, however long it takes.
- How much of a request body has left this host cannot be observed. The wait for the answer is therefore longer by the
  time a slow link needs for the body: one millisecond for each 8 bytes, which is 64 kbit/s. A 600 kB upload may take 105
  s before its answer has to begin.
- There is no lowest rate and no limit on bytes. A peer that sends one byte every 29 s keeps its HTTP attempt.
- A TCP send also has the **total-wait rule**: once its bytes are written, the wait for an expected response and the
  wait for the peer's end each have one time in total, whatever arrives meanwhile. The caller states the first with the
  response it names (`ExpectedResponse`); the transport has no value of its own for it. The transport keeps only the
  limits that protect the connection and mean the same for every caller, each 30 s: connecting, a chunk of which the
  peer reads nothing, and the peer's end after ours.
- The refusal of a mailbox poll is the exception: its body has 5 s, and only tells an old mailbox from a new one.
- It is per endpoint. A message to a recipient with several silent endpoints takes 30 s for each, and the messages behind
  it in the Poster wait. A caller can therefore read `timed-out` for a message that has not been tried yet. It means "not
  known yet", never "failed". The caller keeps the same outcome Deck and reads the outcome later (`OpenSends`); it sends
  again, or counts an attempt, only after a `failed`.
- A peer may finish an attempt after this side gave up, so a retry can deliver twice. A receiver recognizes the SAID of
  the same signed message. It does not recognize a message that was built again: that one has a new date and a new SAID,
  which is why an unanswered send is waited for and not repeated.

### What the seven days mean

One rule, `HumanWaits` in `app/runtime/human-wait.ts`, ends a workflow of the delegation and the group worker.

- The time runs from `begin` or `start`. It is stored in the table `wbeg`, keyed by identifier and event SAID, from this
  host's clock. The event's own time is not used: for a replayed event it is the date its sender gave.
- A workflow is over when seven days have passed **and** this process has since then been able to ask, and has had 120 s
  (`LAST_ANSWER_WAIT_MS`) to hear the answer. A wallet that was closed for a month asks once more when it opens, so an
  approval that was given meanwhile is read.
- A process cannot ask while the signer is not held, or while a delegated inception has not been given its proxy again
  after a restart. Such a workflow does not end.
- To begin again starts the time again, also across a restart.
- A row of a store from before the table gets its begin time when it is first found. Nothing ends because of the upgrade.
- The time is removed when the workflow completes or is given up by its owner. It stays when the workflow ends unanswered:
  a begin time without a workflow is what reads as `expired`.

## Values with a KERIpy or protocol basis

| Work                                                                                 | Waits to receive                     | Deadline                                                                                        | At the deadline                                                                                                  | KERIpy                                      |
| ------------------------------------------------------------------------------------ | ------------------------------------ | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Receipts of an event not held, or from an unknown receiptor (`uwes`, `ures`, `vres`) | the event; the receiptor's key state | 3600 s                                                                                          | dropped, logged                                                                                                  | same (`core/eventing.py:4273-4275`)         |
| Query (`qnfs`)                                                                       | the state it asks for                | 300 s                                                                                           | dropped, logged                                                                                                  | same (`:4277`)                              |
| Reply (`rpes`) and transaction-state notice                                          | the signer's key state; the registry | 3600 s from the reply's own date                                                                | dropped, logged                                                                                                  | same (`core/routing.py:154`)                |
| Credential missing its registry, schema or chain                                     | that evidence                        | 3600 s                                                                                          | dropped, logged                                                                                                  | same (`vdr/verifying.py:55-58`)             |
| Partly signed exchange; exchange missing its schema                                  | signatures; the schema               | 10 s; 20 s; or the Grant's lifetime                                                             | dropped, logged                                                                                                  | same (`peer/exchanging.py:51-52`)           |
| KRAM windows, every route but the next row's                                         | signatures                           | the policy's own fields                                                                         | pruned                                                                                                           | same policy                                 |
| KRAM exchange windows `xl`, `pxl` of the IPEX messages                               | the answer of a person               | 7 days from the opener's date (`HUMAN_WAIT_MS`), [by default](#what-an-ipex-exchange-waits-for) | the answer is dropped as `lifetime`, or as `unknownThread` once the opener is pruned; a pending Grant is ejected | none; its configuration states every window |
| Signal                                                                               | a reader                             | 10 minutes                                                                                      | dropped                                                                                                          | same (`app/signaling.py:101`)               |

A row keeps the time it was first written with, so sending the same receipt or query again does not put its end off. Every
time is taken from the runtime clock, the one it is judged by.

A receipt that arrives after its event has waited longer than an hour is still tried once, and completes the event when it
is good. KERIpy judges the age first.

### What an IPEX exchange waits for

A person decides on an Apply, an Offer and a Grant, so an exchange of these messages gets the seven days of every other
wait for a person. `DEFAULT_KRAM_CACHES` and `WALLET_KRAM_CACHES` have one row for each message, made by
`withIpexExchangeWindows`:

- `xip`: `/ipex/apply`, `/ipex/offer`, `/ipex/grant`
- `exn`: `/ipex/offer`, `/ipex/agree`, `/ipex/grant`, `/ipex/admit`, `/ipex/spurn`

What the rows change, and what they do not:

- Only `xl` and `pxl` are seven days. `d`, `sl`, `ll`, `psl` and `pll` are those of the catchall. A message must still
  arrive within `sl` or `ll` of its own date, so replay protection is the same.
- The queries and replies of `/ipex/dhke` and `/ipex/unblind` keep the catchall. They join no KRAM exchange, so `xl` is not
  applied to them. A DH query or reply is taken [during the life of its Grant](#the-dh-exchange), which is now seven days.
- The time runs from the date of the message that opened the exchange, and each side judges by its own rows. The shorter
  of the two windows ends the exchange. A peer with five minutes still ends it after five minutes.
- `pxl` is as long as `xl`, because the pending Grant takes its deadline from the cache row that `pxl` prunes.
- What takes its end from these rows now also waits seven days: a pending Grant (`epsd`, `xl`), a Grant that misses its
  schema (`emsd`, `pxl`), the DH round of a Grant with its held query, and an IPEX message of a group whose signatures are incomplete (`pxl`).
- No shorter limit cuts a Grant that KRAM accepted: the 10 s and 20 s of the exchange escrow apply only without its cache
  row. The 3600 s limits are for KEL receipts, replies and credentials, and none of them reads or removes a KRAM row.
- Caches that a host configures replace all rows. `withIpexExchangeWindows(windows)` adds the IPEX rows to a host's own
  catchall. A store opened before without configured caches keeps the windows it has stored.

What a stranger leaves waiting is kept for the seven days as well, so its number is
[limited](#exchanges-strangers-leave-waiting).

## Values that were already in use

| Work                                     | Waits to receive            | Deadline                             | At the deadline                         | Retry                                                                                 |
| ---------------------------------------- | --------------------------- | ------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------- |
| Query that cannot be sent                | a route or a signer         | 5 minutes                            | dropped, logged                         | on facts                                                                              |
| Question for missing evidence            | the evidence                | ends with the escrow it serves       | none                                    | 8 s doubling to 60 s                                                                  |
| Delegator anchor query                   | the anchor                  | ends with the delegation above       | none                                    | every 8 s                                                                             |
| Group receipts                           | witness receipts            | ends with the group event above      | none                                    | 1 s doubling to 30 s                                                                  |
| Completed group event sent to a member   | a delivered outcome         | 8 attempts                           | reported `failed`                       | 1 s doubling to 30 s                                                                  |
| TEL publication (`tmse`, `tpwe`, `tede`) | anchor, receipts, witnesses | **no deadline**                      | none                                    | 1 s doubling to 60 s                                                                  |
| OOBI through a relay                     | the relay's answer          | 30 s in all                          | `eoobi`                                 | every 1 s                                                                             |
| Direct OOBI                              | the answer                  | one attempt                          | `eoobi`, final                          | none. KERIpy retries every 5 s for ever; here the caller sees the failure and decides |
| KEL publication                          | a 2xx from the mailbox      | 5 minutes of failures; 10 s per post | leaves the owed set                     | 1 s doubling to 60 s                                                                  |
| Received registry root (`rrpe`)          | registry state, a signer    | 7 days (`ROOT_COPY_WAIT_MS`)         | dropped; judged once more at each start | on facts. A member that holds the root still owes the copy                            |
| Root copy owed to a member               | the member, a signer        | **no deadline**                      | none                                    | 1 s doubling to 300 s                                                                 |
| Mailbox long poll                        | mail                        | 30 s, then it polls again            | none                                    | refusals 1 s doubling to 30 s                                                         |

Operations on IPEX exchanges end as follows. The Grant's own deadline is the protocol's; the other values are ours.

| Work                                                                                    | Waits to receive                                                                                                                                            | Deadline                                                                                                                                | At the deadline                                                                                                                     |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Group IPEX message                                                                      | the members' signatures, a registry update                                                                                                                  | 7 days from its begin (`GROUP_IPEX_ABANDON_MS`); 10 minutes of failed deliveries                                                        | `abandoned` or `failed`, `ipex` change                                                                                              |
| Group IPEX message nobody here approved                                                 | this side's approval                                                                                                                                        | 7 days from first sight                                                                                                                 | no longer looked at; the stored message stays                                                                                       |
| Group issuance whose Grant is not signed yet                                            | the members' signatures                                                                                                                                     | 7 days from its begin, or from when a restarted process finds the Grant; then the Grant's deadline                                      | `expired`, `issuance` change                                                                                                        |
| A partly signed group Grant this member consented to                                    | the members' signatures                                                                                                                                     | 7 days (`HUMAN_WAIT_MS`); the 10 s of an ordinary partly signed message do not apply while its round is open                            | `expired`, `issuance` change                                                                                                        |
| A custodian's query that its members sign (`/multisig/qry`)                             | the members' signatures                                                                                                                                     | dated again when the window for a query with several signatures ends, at most 3 bodies (`MAX_GROUP_BODIES`); then the Grant's deadline  | `expired` with phase `agree`                                                                                                        |
| A group's registry update that its members sign (`/multisig/bup`)                       | the members' signatures, the anchor                                                                                                                         | 7 days from the start of the process                                                                                                    | `expired` with phase `confirm`; the kept root stays, because members may have signed                                                |
| A group member's own signatures                                                         | the threshold                                                                                                                                               | told to the members again after 60 s (`GROUP_RETELL_MS`), doubling to 1 hour, until the round goes on                                   | ends with the round                                                                                                                 |
| A holder group's member without the root                                                | an update that opens, or a `/registry/root` copy                                                                                                            | the Grant's deadline for the round; a copy that cannot be judged yet waits 7 days, and is judged once more at each start                | `awaitingRoot`, and it signs no Admit                                                                                               |
| A message to a member or a peer's member who is away                                    | delivery                                                                                                                                                    | 1 s, doubling, until the round's deadline; each member has its own queue, so nobody else waits; kept in memory                          | dropped; a member's signatures are told again, see above                                                                            |
| Unblind, presentation and group issuance under a Grant                                  | the peer, an issuer's event                                                                                                                                 | the Grant's deadline, also while the signer is not held                                                                                 | `expired`, change notice                                                                                                            |
| Unblind reply owed after its Grant ended                                                | nothing                                                                                                                                                     | at once                                                                                                                                 | `expired`                                                                                                                           |
| Presentation without a deadline                                                         | delivery                                                                                                                                                    | 10 minutes of failures                                                                                                                  | `failed`                                                                                                                            |
| Blind-share Grant without consent (`epse`, `dhrd.`)                                     | consent, or a Spurn                                                                                                                                         | the Grant's deadline                                                                                                                    | the Grant, its round row and its held query leave the store together                                                                |
| DH query before consent (`heldq`), proven or [unread](#a-query-that-cannot-be-read-yet) | consent                                                                                                                                                     | the Grant's deadline                                                                                                                    | removed with the Grant                                                                                                              |
| An individual issuer's registry update, once it holds the DH reply                      | its own signer, then the anchor                                                                                                                             | the Grant's deadline to stage it, with no later try; none once it is staged: a failed anchor is tried again after 1 s, doubling to 30 s | `expired` with phase `commit`; the candidate secrets are removed                                                                    |
| An issuer's reply whose signer is not confirmed                                         | a key-state notice of one of the holder's witnesses, dated after the question or at most 6 s before it; the holder's KEL when a witness names a newer event | the Grant's deadline; asked for again after 8 s, doubling to 60 s (`AskSchedule`)                                                       | `expired` with phase `commit`; the candidate secrets are removed                                                                    |
| A holder that replied                                                                   | an issuer update that opens under a candidate root                                                                                                          | the Grant's deadline, and [one more try](#a-wallet-that-opens-late)                                                                     | `headUnopenable`; the private key and every candidate are removed                                                                   |
| An individual holder that replied, when an update opens under none of its candidates    | nothing                                                                                                                                                     | at once: the first such update [ends the round](#an-update-that-does-not-open)                                                          | `headUnopenable`; the private key and every candidate are removed, and one Spurn `dhke-unopenable` goes out inside the Grant's life |
| An issued credential whose holder has not answered                                      | the holder's Admit                                                                                                                                          | the Grant's deadline                                                                                                                    | reads `unconfirmed`; the credential stays issued                                                                                    |
| DH query of an issuer                                                                   | the DH reply                                                                                                                                                | the Grant's deadline; the query is [repeated](#the-dh-exchange)                                                                         | `expired` with phase `agree`                                                                                                        |
| Unread DH query after consent                                                           | the issuer's key state                                                                                                                                      | the Grant's deadline; asked for again after 8 s, doubling to 60 s                                                                       | removed with the Grant                                                                                                              |

### The DH exchange

- The issuer signs one query for a round, dated as it goes out for the first time. The same bytes go again until a reply is
  stored or the exchange ends: after 1 s (`issuanceQueryResendMs`), then with a gap that doubles up to 1 hour
  (`QUERY_REPEAT_CAP_MS`): 1, 2, 4 ... 2048 s, then 3600 s. **Default taken, for Kent's review.** The copies wait in the
  mailbox of a holder that is away, and it reads every one when it comes back; an unanswered exchange of seven days makes
  about 180, where a ceiling of 300 s would make about 2000. Groups do the same with their threshold query.
- The query is never dated again. After an individual issuer rotated, the same body and date are signed under the new keys
  and go at once, behind the KEL that proves them, and the gap begins at 1 s anew.
- The first stored Grant of a transaction has its round for good. Another Grant in the same transaction is refused by name
  (`transactionTaken`), and an ended round is never opened again: a new exchange needs a new opener.
- The receiver keeps one query for each round. Only a later-dated query takes its place, three times at most
  (`MAX_QUERY_REPLACEMENTS`), before or after consent.
- The holder takes a query whose date is inside the life of the live Grant it names: not more than KRAM's drift `d` (1 s) before
  the Grant's own date, because the sender's clock may run behind, before its deadline, and not in the future by more than KRAM's drift `d`. The Grant has to be stored here, verified, addressed to
  this holder, and sent by the query's sender. KRAM's lag for a query's date (`d + sl`, 6 s with the default rows, or
  `d + ll`, 61 s, for an issuer with several keys) does not apply to it, because no copy is dated again: a holder that read
  the first one later would lose them all. What the lag does against replays the round does: an identical copy changes
  nothing, and a different one has to be later-dated. A KERIpy holder still has the lag.
- After consent the holder asks for the issuer's key state when a held query names an event it lacks: one request at a time
  for each round, for the lowest event the held queries name, again after 8 s, doubling to 60 s. A forged query adds none.
- The holder makes one reply. An identical copy of a query says the reply may be lost, so the same bytes go again, once for
  each copy, until the Grant ends. For a group every member that signed it sends them. The first reply the issuer accepts fixes the round.
- The issuer takes a reply by the same rule: dated inside the life of the live Grant, and sent by its recipient. The reply is
  never dated again either, so an issuer that reads it late would otherwise lose it and every copy. As long as a
  round has stored no reply, a copy of one that KRAM accepted before is read again: the process may have ended in between.
- At most one unsent copy of the reply waits for delivery, however many copies of the query arrive.
- A round survives a restart, an individual's and a group's. `dhrd.` keeps its phase and its one signed message, and the Keeper keeps the DH
  private key and the candidate roots encrypted (`scand.`). After a restart each side sends the message it already made, once,
  and never makes a second one. A group also signs again what it has not completed.
- A root is kept (`sroot.`, listed in `scope.` and `rscope.`) only once it is proven: by a holder when an anchored update of
  the issuer opens under it, by an issuer when it stages its own update. The other candidates and the private key are then
  removed. They are also removed when the round ends in any other way, whoever ends it: `DhkeRounds.end` sends the fact
  `roundEnded`, and the operation owners then delete them, with a root from which no update was staged. The first look of a
  new process does the same for what an earlier one left.
- A round somebody consented to keeps its outcome in `dhrd.` after its Grant left the store: `confirmed`, `shared`, `spurned`,
  `expired`, `headUnopenable`, `suiteUnsupported`, `abandoned` or `failed`. A round without consent leaves with its Grant.

### An update that does not open

An individual holder that sent its reply tries each anchored update of the registry. The first one that opens under none of its
candidates ends the round `headUnopenable`, because a later update of the same root would not open either.

- The holder deletes its private key and candidates and sends one Spurn of the Grant with the text `dhke-unopenable`. The issuer
  then reads `spurned` with that code, also when it had already finished its side.
- When the update comes after the Grant's deadline the round ends the same way here, and nothing is sent.
- When no update comes at all, the round ends as [below](#a-wallet-that-opens-late), and nothing is sent.
- An update that opens but shows an empty state, as a placeholder does, neither proves nor ends the round.
- A holder group does not end at such an update. A member cannot tell whether another member holds the salt, so it reads
  `awaitingRoot` until the Grant's deadline.

### A wallet that opens late

A holder's round whose time passed while no process ran is not ended by the clock alone. As with [the seven days](#what-the-seven-days-mean),
it ends when the time has passed **and** this process has since then been able to look, and has had 120 s
(`LAST_ANSWER_WAIT_MS`) to hear the answer. So a holder that opens its wallet after the deadline still takes the update that
waits in its mailbox. One rule, `LastAsks` in `app/runtime/human-wait.ts`, serves both.

An issuer gets no such look. Until its update is staged nobody depends on its round, so the round ends at the deadline and
leaves no root. Once the update is staged the round has no deadline: it is anchored whenever the issuer runs again, or given
up by its person.

An Admit is still a message of the exchange. KRAM refuses one that is dated or read after the deadline, on both sides, so such
a holder has the credential and its issuer reads `unconfirmed`.

### A query that cannot be read yet

A query names the establishment event it is signed under. When this store lacks that event, checking the signature needs a
fetch, and nothing is fetched for a person who has not consented. The query is kept as it came, if it was made
in the life of its Grant. With the consent the issuer's
KEL is asked for, and the query is checked and answered or dropped when the event is here. Up to four are kept for a round
(`MAX_RAW_QUERIES`) and the first ones stay, so a forged query removes no genuine one. All of them leave when one is answered,
and none of them says anything about whether this side already replied.

### Exchanges strangers leave waiting

AIDs cost nothing, so only a cap bounds what strangers store here. A refused exchange sends nothing, is reported to the host
as a `parkedLimit` change, and leaves no KRAM row, so the same message is taken once there is room. All are options of the
runtime (`parkedLimits`), and none is a protocol limit. A Grant counts from the time it is verified, also while
the schema of its credential is still missing here.

| What waits                                                                               | Cap                         | When full                                                                                                  |
| ---------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Blind-share Grants of one sender without consent (`grantsPerSender`)                     | 4                           | the newcomer is refused                                                                                    |
| Blind-share Grants without consent (`grants`)                                            | 64                          | the newcomer is refused, unless its sender is known: then the newest Grant of an unknown sender makes room |
| Grants of one transaction                                                                | 1                           | another Grant is refused (`transactionTaken`)                                                              |
| Blind-share Grants between identifiers that are not held here                            | 0                           | refused (`noLocalParty`)                                                                                   |
| Registries one Grant leaves to its DH round (`registriesPerGrant`)                       | 8                           | the Grant is refused                                                                                       |
| Unanswered Applies and Offers of one sender that opened an exchange (`openersPerSender`) | 8. **For Kent's review**    | the newcomer is refused                                                                                    |
| Unanswered Applies and Offers that opened an exchange (`openers`)                        | 1024. **For Kent's review** | the newcomer is refused                                                                                    |

A sender is known when its OOBI was resolved here or a credential from an earlier DH round is held from it. An Apply or
Offer stops counting when it is answered or when KRAM prunes its thread row; the accepted message stays stored.

TEL publication, received roots and owed root copies have no deadline because dropping them loses something nobody would
send again. Each retry has a stored due time, so waiting costs almost nothing.

Waits for a result, and work outside the runtime's own workers:

| Work                                                            | Waits to receive                                                                                                           | Deadline                                                                                                                                                                          | At the deadline                                         |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Wait on stored state (`waitFor...`, `resolveOobi`, query waits) | the facts its [rule](../../adr/adr-0013-simple-component-flows.md#a-wait-on-stored-state-goes-to-the-result-watcher) names | required from the caller; null only where the caller races it with its own limit                                                                                                  | `timed-out`; the work goes on                           |
| Bootstrap of a Habery's configured URLs                         | the end of each OOBI job and authentication                                                                                | the caller's `timeoutMs`                                                                                                                                                          | `timeout` with the URLs that are left                   |
| Catch-up of a hosted watcher with an ahead KEL                  | the key state at that sequence number                                                                                      | 10 s (`AHEAD_KEL_TIMEOUT_MS`)                                                                                                                                                     | the observation is stored with the error                |
| Introduction before a DID document is resolved                  | the end of each OOBI                                                                                                       | 30 s for all of them                                                                                                                                                              | the request is answered `notFound`                      |
| Mailbox stream on the server                                    | mail for one of its topics                                                                                                 | 60 s without mail (`MAILBOX_STREAM_IDLE_MS`)                                                                                                                                      | stream closed; the client polls again                   |
| Verifier webhook                                                | a 2xx answer                                                                                                               | 24 hours after its first failure (`webhookWindowMs`, [below](#the-end-of-a-verifier-webhook)); at once when the Grant it reports is not held any more                             | dead letter: stored as failed and never retried         |
| Evidence of a Grant a verifier holds                            | the credential to be verified, or a current observation for ACDC v2                                                        | 1 hour after the first failed take-in (`evidenceWindowMs`, [below](#the-end-of-a-grants-evidence)); at once when an ACDC v2 Grant is [refused](#a-refused-acdc-v2-grant) for good | the Grant is stored as failed and never looked at again |
| Boot-service teardown of a closed session                       | each backend's answer to the delete                                                                                        | **no deadline**                                                                                                                                                                   | none; retried 5 s doubling to 300 s                     |

### Asking somebody who pushes nothing

These remote parties say nothing by themselves, so the time of the next question is the work. None of them looks at local
state.

| Work                                                 | Asked again after                              | Ends                                      |
| ---------------------------------------------------- | ---------------------------------------------- | ----------------------------------------- |
| Mailbox long poll                                    | at once after a served poll; refusals as above | with the runtime                          |
| Hosted watcher's look at each witness                | 30 s (`pollIntervalMs`)                        | with the watcher                          |
| Observer's pull from its registrars                  | 5 s (`intervalMs`)                             | with the observer                         |
| Verifier's look at an ACDC v2 observer               | 1 s (`observeIntervalMs`)                      | as [below](#the-end-of-a-grants-evidence) |
| Witness receipt after a 202 answer                   | 100 ms doubling to 1 s                         | 30 s in all                               |
| `tufa kfboot` onboarding: operations of the provider | 500 ms                                         | the command's `timeoutMs`                 |

### The end of a verifier webhook

- A refused webhook is tried again after 1 s, doubling to 5 min, each at a stored time. The window of 24 hours begins
  with the first failure, and its end is a stored due time too: the last try is made then. A try that fails at the end
  or later gives the webhook up.
- The owner chose the 24 hours. `VerifierAgentOptions.webhookWindowMs` and `tufa verifier run --webhook-window-ms` set
  another window.
- The window is wall time. A verifier that was not running when it ended makes one more try when it starts, and gives
  the webhook up when that fails.
- A webhook that was given up becomes a dead letter, in the same transaction that removes it from the pending work. The
  row holds the action, the credential, the Grants it reported, the body that was sent, the number of failures, the
  first and the last time, and the last failure. It survives a restart, and nothing retries, rewrites or removes it.
- It wakes nothing. An ACDC v2 Grant with a dead letter is not observed any more either.
- A revocation webhook of an ACDC v2 Grant is sent only while the observer confirms the revocation. When a try is due
  and the observer is silent or shows something else, that try counts as failed, with that reason and no HTTP status.
  The revocation was authenticated before, so what is owed is the delivery: it ends with this window and not with the
  one for evidence, and it is delivered when the observer comes back in time.
- A new Grant for the same credential is a new presentation: it is delivered with tries of its own, for the
  presentation and the revocation alike. The old dead letter stays as history, also when that delivery succeeds.
- `VerifierCueBaser.deadLetters()` reads them for reports, and `tufa verifier run --once` prints them as
  `failedWebhooks`, without the body.

### The end of a Grant's evidence

- A credential that did not verify is taken in again after 1 s, doubling to 5 min, each at a stored time. The window
  begins with the first failure and its end is a stored due time: evidence that is there at the last try still counts.
- The owner chose the hour. KERIpy's escrows for a credential missing its registry, issuer, schema or chain end after
  the same 3600 s (`vdr/verifying.py:55-58`, judged at `:732`).
- `VerifierAgentOptions.evidenceWindowMs` and `tufa verifier run --evidence-window-ms` set another window.
- An ACDC v2 Grant waits for a current observation of its registries by the same rule. It is also asked for at the
  observer's own interval. A Grant whose presentation was delivered is observed for a revocation, which has no end. It
  is not ended when its chain is refused later, because its revocation would then go unreported.
- An ACDC v2 Grant that is refused does not wait when nothing that arrives later can change the verdict: see
  [the table](#a-refused-acdc-v2-grant).
- When the last try fails, or the Grant is refused for good, one transaction stores the failure and removes the pending work. The row holds the Grant, the
  credential, what was missing, the number of failures, and the first and the last time. It survives a restart, and
  nothing retries, rewrites or removes it.
- It wakes nothing. Evidence that arrives later does not bring the Grant back, and a revocation of its credential is not
  reported for it. A new Grant for the same credential starts with a window of its own.
- `VerifierCueBaser.evidenceFailures()` reads them for reports, and `tufa verifier run --once` prints them as
  `failedEvidence`.
- They have a table apart from the dead letters: what failed is a Grant and not a delivery, so they have no action,
  body or HTTP answer.

### A refused ACDC v2 Grant

This holds until the presentation was delivered. The reason is the one stored with the failure.

| Refusal                                                                                                        | Reason               | End                 | Why                                                                                 |
| -------------------------------------------------------------------------------------------------------------- | -------------------- | ------------------- | ----------------------------------------------------------------------------------- |
| The Grant discloses no credential                                                                              | `noCredential`       | at once             | the Grant is signed as it is                                                        |
| The credentials form no well-shaped graph, or one breaks its own schema                                        | `invalidDisclosure`  | at once             | the disclosed bytes and the schema are fixed by their SAIDs                         |
| A proof, a registry state or an edge does not hold, for example because a credential it depends on was revoked | `chainRefused`       | at once             | it contradicts accepted events, and a revocation is final                           |
| The credential was revoked before the presentation was delivered                                               | `revoked`            | at once             | a revocation is final                                                               |
| The credential names no schema, or one without a validator while `requireKnownSchemas` is set                  | `unknownSchema`      | at once             | only another configuration changes it                                               |
| The validator of its schema refuses it                                                                         | `policyRefused`      | the evidence window | a validator reads the live stores, so evidence that arrives later may satisfy it    |
| The registry of a credential it depends on shows only its inception                                            | `missingObservation` | the evidence window | the update that issues the credential may still arrive, so it is not refused at all |

## Open questions

Nothing below is decided. The code keeps today's behavior.

### KEL event escrows

Out-of-order, partially signed, partially witnessed and partially delegated events, and misfits, have **no expiry** here.
KERIpy ends them after 1200 s (out of order) or 3600 s, and never drains misfits.

The obstacle is the stamp. `dtss` holds one time per event. Escrows write it only when it is absent, as KERIpy does with
`put`, so a peer cannot postpone an expiry by sending again. KERIpy never clears it, so an event sent again after its
limit is stale on its first pass and can never wait again.

| Option                                                     | Effect                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Use `dtss` as KERIpy does                                  | Parity, including the event that can never wait again                                                                                                                                                                                                    |
| **A separate "escrowed at" table per store (recommended)** | One row per waiting event or receipt, written with the escrow row if absent, kept when the event moves between escrows, removed with the last row. `dtss` keeps one meaning, a re-sent event waits anew, as the workflow begin times (`wbeg`) already do |
| No expiry                                                  | A stranger can fill the tables                                                                                                                                                                                                                           |

The same table would remove one accepted cost: a receipt from an unknown receiptor for an event stored more than an hour
ago is judged by that event's time and ends on the next pass, as in KERIpy.

### A local group's event against the 3600 s limit

KERIpy drops a partially signed event after 3600 s, also one of the local group, while its Counselor waits for ever. With
the seven days above, that limit would remove the event under its own workflow after an hour.

| Option                                                                           | Effect                                                                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 3600 s for all events                                                            | Parity; any group whose members take longer than an hour fails                              |
| **The workflow's limit for events of a local identifier or group (recommended)** | The event lives as long as the work that waits for it; remote events still end after 3600 s |

### TEL and v2 registry escrows

Out-of-order, anchorless and partially witnessed registry events (`oots`, `taes`, `twes`, and `maes`, `ooes` for v2) have
no expiry here and none in KERIpy.

| Option                                                                                    | Effect                                                                     |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **3600 s for remote rows, seven days for local ones, with the table above (recommended)** | Matches the other dependency escrows and bounds tables a stranger can fill |
| No expiry                                                                                 | A revocation that arrives long before its anchor is never lost             |

The risk of the first option is a dropped revocation: the credential's status stays old until the issuer sends it or a
query runs. Asking the issuer once more just before the row ends lowers that risk.

### A late signature after a KRAM window

A partly signed message whose window has ended can still be completed until the pruner removes its row, which for an IPEX
message is after seven days. KERIpy has the same gap. Refusing it at intake is recommended, after checking that group IPEX does not depend on it when it dispatches stored
copies again.
