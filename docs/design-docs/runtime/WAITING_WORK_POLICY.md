# Waiting-work policy

Every piece of work that waits names what it waits to receive, when it stops waiting, and what happens then. This
document is the list. [ADR-0013](../../adr/adr-0013-simple-component-flows.md) says how a worker waits.

## Rules

- A worker sleeps on its input Deck and on the earliest due time of the work it holds. It never polls or sweeps.
- A limit is a time and never a number of passes. It is stored with the work and is true **at** the due time (`>=`).
- A pass tries the work first and judges its age afterwards, so what arrives by the due time still counts.
- KERIpy's value is used where it has one that applies. A limit KERIpy does not have is marked **none** below; it is
  our own choice and changes only what this side keeps, never what it sends or accepts.
- The end of a wait is not the end of accepted state. An accepted event stays accepted.
- Nobody waits for a result without a time limit.

KERIpy references are to `v2-spec` at `06aa382e`, under `src/keri/`.

## Values the owner has not confirmed

These numbers are judgement. Each is one constant.

| Work                                               | Waits to receive                                              | Deadline                                                           | At the deadline                                              | KERIpy                                                                                             | Why this value                                                                                                                                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delegation request at the delegator (`delegables`) | the delegator's approving event                               | 20 minutes after it entered the table (`Kevery.TimeoutDelegables`) | dropped and logged; the delegate can send it again           | 1200 s (`core/eventing.py:4269`, used at `:7114`)                                                  | KERIpy's number. **Twenty minutes is short for a person**, and no running KERIpy agent applies it: only its tests call that method, and `kli delegate confirm` reads the table without an age test. Seven days, as below, is the alternative |
| Own delegation request (`dpwe`, `dune`)            | witness receipts, then the delegator's anchor                 | 7 days from its begin (`HUMAN_WAIT_MS`)                            | row removed and logged; begin it again to ask again          | none (`app/delegating.py:145-236`)                                                                 | A person approves. Long enough for a weekend and an absence                                                                                                                                                                                  |
| Group event (`gpse`, `gdee`, `gpwe`)               | members' signatures, the delegator's anchor, witness receipts | 7 days from its start (`HUMAN_WAIT_MS`)                            | row removed, logged, `group` change; it can be started again | none (`app/grouping.py:215-335`)                                                                   | Members act by hand in different time zones                                                                                                                                                                                                  |
| Completed group event owed to a member             | the local member's signer                                     | 7 days (`HUMAN_WAIT_MS`)                                           | reported `failed` in `forwardOutcomes`                       | none; not forwarded                                                                                | Attempts stand still without a signer, so their count cannot end it                                                                                                                                                                          |
| Well-known authentication (`woobi`)                | the controller's key state                                    | 1 hour (`AUTH_KEY_STATE_LIMIT_MS`)                                 | `rmfa` state `key-state-timeout`                             | none                                                                                               | The same hour as an escrow that waits for a key state                                                                                                                                                                                        |
| Reply or receipt whose signer is not held          | the signer                                                    | 1 hour                                                             | dropped and logged                                           | none                                                                                               | The peer asks again, and an old answer misleads it                                                                                                                                                                                           |
| One network attempt                                | the peer's whole answer                                       | 30 s (`NETWORK_ATTEMPT_LIMIT_MS`)                                  | `TransportError`; the caller's own retry rule applies        | none; its 300 s client limit ends only clients that already have a response (`app/httping.py:294`) | One silent peer must not hold a shared worker                                                                                                                                                                                                |
| Outcome of one sent message                        | the Poster's outcome                                          | 2 minutes (`DELIVERY_WAIT_MS`)                                     | `timed-out`; the message stays queued                        | none                                                                                               | Time for four silent endpoints                                                                                                                                                                                                               |
| Witness receipt after a 202 answer                 | the witness's stored receipt                                  | 30 s in all                                                        | status 408                                                   | none (`app/agenting.py:167-215`)                                                                   | Asked again after 100 ms, doubling to 1 s                                                                                                                                                                                                    |
| Witness TCP connection                             | the client's bytes, the answer, room to write                 | 30 s each                                                          | connection closed                                            | 1 s without traffic (`hio` TCP server)                                                             | A slow phone link can pause longer than a second inside one message                                                                                                                                                                          |

### What the network limit means

- It covers opening the connection, the request and the **whole** body. A large key event log or `did:webs` document over
  a slow link that needs more than 30 s fails, and every retry of it fails too.
- It is per endpoint. A message to a recipient with several silent endpoints takes 30 s for each, and the messages behind
  it in the Poster wait. A caller can therefore read `timed-out` for a message that has not been tried yet. It means "not
  known yet", never "failed", and a caller that sends again may send twice.
- A peer may finish an attempt after this side gave up, so a retry can deliver twice. Receivers recognize the SAID.

### What the seven days mean

- The time runs from `begin` or `start` in the running process. After a restart it runs from the time this store recorded
  the event, which is its first-seen time once it is accepted.
- An event older than seven days that is begun again and then meets a restart ends at that restart, because the second
  begin is not stored. The table proposed under [open questions](#kel-event-escrows) would store it.
- Rows older than seven days in an existing store end on the first pass.

## Values with a KERIpy or protocol basis

| Work                                                                                 | Waits to receive                     | Deadline                            | At the deadline | KERIpy                              |
| ------------------------------------------------------------------------------------ | ------------------------------------ | ----------------------------------- | --------------- | ----------------------------------- |
| Receipts of an event not held, or from an unknown receiptor (`uwes`, `ures`, `vres`) | the event; the receiptor's key state | 3600 s                              | dropped, logged | same (`core/eventing.py:4273-4275`) |
| Query (`qnfs`)                                                                       | the state it asks for                | 300 s                               | dropped, logged | same (`:4277`)                      |
| Reply (`rpes`) and transaction-state notice                                          | the signer's key state; the registry | 3600 s from the reply's own date    | dropped, logged | same (`core/routing.py:154`)        |
| Credential missing its registry, schema or chain                                     | that evidence                        | 3600 s                              | dropped, logged | same (`vdr/verifying.py:55-58`)     |
| Partly signed exchange; exchange missing its schema                                  | signatures; the schema               | 10 s; 20 s; or the Grant's lifetime | dropped, logged | same (`peer/exchanging.py:51-52`)   |
| KRAM windows                                                                         | signatures                           | the policy's own fields             | pruned          | same policy                         |
| Signal                                                                               | a reader                             | 10 minutes                          | dropped         | same (`app/signaling.py:101`)       |

A receipt that arrives after its event has waited longer than an hour is still tried once, and completes the event when it
is good. KERIpy judges the age first.

## Values that were already in use

| Work                                     | Waits to receive            | Deadline                             | At the deadline     | Retry                                                                                 |
| ---------------------------------------- | --------------------------- | ------------------------------------ | ------------------- | ------------------------------------------------------------------------------------- |
| Query that cannot be sent                | a route or a signer         | 5 minutes                            | dropped, logged     | on facts                                                                              |
| Question for missing evidence            | the evidence                | ends with the escrow it serves       | none                | 8 s doubling to 60 s                                                                  |
| Delegator anchor query                   | the anchor                  | ends with the delegation above       | none                | every 8 s                                                                             |
| Group receipts                           | witness receipts            | ends with the group event above      | none                | 1 s doubling to 30 s                                                                  |
| Completed group event sent to a member   | a delivered outcome         | 8 attempts                           | reported `failed`   | 1 s doubling to 30 s                                                                  |
| TEL publication (`tmse`, `tpwe`, `tede`) | anchor, receipts, witnesses | **no deadline**                      | none                | 1 s doubling to 60 s                                                                  |
| OOBI through a relay                     | the relay's answer          | 30 s in all                          | `eoobi`             | every 1 s                                                                             |
| Direct OOBI                              | the answer                  | one attempt                          | `eoobi`, final      | none. KERIpy retries every 5 s for ever; here the caller sees the failure and decides |
| KEL publication                          | a 2xx from the mailbox      | 5 minutes of failures; 10 s per post | leaves the owed set | 1 s doubling to 60 s                                                                  |
| Received registry root (`rrpe`)          | registry state, a signer    | **no deadline**                      | none                | on facts. KERIpy keeps it too: nobody sends the secret again                          |
| Root copy owed to a member               | the member, a signer        | **no deadline**                      | none                | 1 s doubling to 300 s                                                                 |
| Mailbox long poll                        | mail                        | 30 s, then it polls again            | none                | refusals 1 s doubling to 30 s                                                         |

TEL publication, received roots and owed root copies have no deadline because dropping them loses something nobody would
send again. Each retry has a stored due time, so waiting costs almost nothing.

## Agreed and not in the code yet

| Work                                                                    | Deadline                                            | At the deadline                           |
| ----------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------------- |
| Group IPEX message, and a group issuance without an authenticated Grant | 7 days (`HUMAN_WAIT_MS`), then the Grant's deadline | ended, change notice                      |
| Unblind request waiting for an issuer's event                           | the Grant's deadline, else 1 hour                   | ended                                     |
| Unblind reply owed after its Grant ended                                | at once                                             | ended                                     |
| DH query without consent (`heldq`)                                      | the earlier of the query's and the Grant's lifetime | the stored row goes with the memory entry |
| Mailbox stream on the server                                            | 60 s without mail                                   | stream closed; the client polls again     |
| Waits on stored state (`waitFor...`, query waits)                       | required from the caller                            | `timed-out`; the work goes on             |
| Verifier webhook retry; boot-service cleanup                            | 1 s doubling to 60 s; 5 s doubling to 300 s         | retry times only                          |

These belong to the mailbox poller, the operation owners and the result waits of the
[flow scheduling plan](../../plans/runtime/FLOW_SCHEDULING_PLAN.md).

## Open questions

Nothing below is decided. The code keeps today's behavior.

### KEL event escrows

Out-of-order, partially signed, partially witnessed and partially delegated events, and misfits, have **no expiry** here.
KERIpy ends them after 1200 s (out of order) or 3600 s, and never drains misfits.

The obstacle is the stamp. `dtss` holds one time per event. Escrows write it only when it is absent, as KERIpy does with
`put`, so a peer cannot postpone an expiry by sending again. KERIpy never clears it, so an event sent again after its
limit is stale on its first pass and can never wait again.

| Option                                                     | Effect                                                                                                                                                                                                                                               |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Use `dtss` as KERIpy does                                  | Parity, including the event that can never wait again                                                                                                                                                                                                |
| **A separate "escrowed at" table per store (recommended)** | One row per waiting event or receipt, written with the escrow row if absent, kept when the event moves between escrows, removed with the last row. `dtss` keeps one meaning, a re-sent event waits anew, and workflow begin times can live there too |
| No expiry                                                  | A stranger can fill the tables                                                                                                                                                                                                                       |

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

A partly signed message whose window has ended can still be completed until the pruner removes its row. KERIpy has the same
gap. Refusing it at intake is recommended, after checking that group IPEX does not depend on it when it dispatches stored
copies again.
