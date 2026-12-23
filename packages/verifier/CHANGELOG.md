# @keri-ts/verifier

## 2.3.0

### Minor Changes

- 3fe8233: Waiting work has a deadline and an end, listed in `docs/design-docs/runtime/WAITING_WORK_POLICY.md`.

  - A receipt from an unknown receiptor no longer replaces the first-seen time of an accepted event.
  - A network attempt ends after 30 seconds without progress. Before, a peer that never answered held its worker forever.
    A slow transfer that goes on is not ended.
  - `Poster.send`, `sendStream` and `sendExchange` take the caller's own `Deck<PosterOutcome>` instead of
    `{ notify: true }`, and `Poster.wait(outcomes, timeoutMs)` requires a time and can return `timed-out`.
    `Poster.cues` is removed. Work that repeats a message whose outcome is not known yet waits for the first one.
  - A delegation request at the delegator is dropped after 7 days, with its notice and a `delegation` change.
  - A delegation request or group event that is still waiting 7 days after it began ends, once the open wallet has asked
    again. It can be begun again. `eventStatus` reads `expired` for such a delegation.
  - A group issuance whose members do not sign the Grant ends after 7 days.
  - A well-known authentication that waits for an unknown key state fails after 1 hour.
  - Polling a witness after a 202 answer lasts 30 seconds instead of 2.
  - These take the runtime clock: `Oobiery` (before `cues`), `Authenticator`, `registerWithWitness`, `resolveDidWebs`,
    `postMailboxAdminCesr`, `postMailboxAdminMultipart`, `MailboxAdminDeps`, `postWebhook`, the receipt client functions,
    `deliverRegistryRoots` (a time limit) and `VerifierAgent` (`clock` instead of `now`). `oobiDo` and `authDo` take
    nothing. `OobiRelaying` has no clock.
- b807944: Two kinds of ACDC v2 work in the verifier that had no end now have one.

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
- 9549b3f: A wait on stored state sleeps until the fact it depends on is committed, or until its deadline. Nothing polls for a result.

  - `runtime.results` is the one worker that answers such waits. `results.wait(watch, timeoutMs)` takes a typed watch.
  - Every `waitFor...` function takes `results` first and `timeoutMs` instead of `deadline`, `pollMs`, `pollDelayMs` or a
    `clock`. `resolveOobi`, `receiveIssuance`, `importCredentialStream` and the query operations take it too.
  - A wait says what it wants by name: `waitForIssuance` takes `want: "ended" | "admit" | "contributed"`,
    `waitForPresentation` takes `"delivered" | "answered"`, `waitForGroupIpex` takes `"ended" | "published"`. The `until`
    and `settled` predicates and the `settle` hooks are removed.
  - A wait no longer pushes a change to the `ChangeSink`; the owner that makes the change does.
  - `runAgentRuntimeUntil`, `observeUntil` and the `runtimeTurn` re-export are removed. Run the workers and wait for the
    state you need.
  - `runtime.applicationWork` gives a host's own component the `exn`, `registry` and `credential` facts.
  - `MailboxDirector.streamMailbox(pre, topics)` takes no options. A stream sleeps until mail is stored for one of its
    topics and closes after 60 seconds without any.
  - `KeyStateNoticer` drops notices about other identifiers, because its Deck has no other reader.
  - `VerifierAgent` no longer takes a cue Deck and finds revocations in the store. A refused webhook is tried again after
    1 second, doubling to 5 minutes; the time of the next try is stored. The evidence of a Grant that did not verify yet is
    taken in again in the same way. `tufa verifier run` runs the runtime's workers and polls its mailbox;
    `--interval-ms` is the time between two looks at an ACDC v2 observer.
  - The boot service sleeps until its next stored due time. A teardown that failed is tried again after 5 seconds,
    doubling to 300 seconds. `--cleanup-interval` and `KF_BOOT_CLEANUP_INTERVAL_SECONDS` are removed, and the service does
    not start when one is given, because `0` used to turn the cleanup off. Set `KF_BOOT_CLEANUP_RUNNER_ENABLED=false` or
    `--cleanup-runner false` for a process that must not delete backend resources.
  - A wait for a delegated event ends at once when nobody approved it in time: `eventStatus` reports `expired`.
  - `tufa delegate confirm --timeout` also limits the wait for the delegate's event, which was always 30 seconds.
  - The `ChangeSink` hears of a delegation request when it arrives, without a wait on it.
  - `results.missedPackets` counts waits that slept to their deadline although their condition was true. It is 0 unless a
    fact is not sent.
  - `importCredentialStream` in a host without workers advances what it holds by itself and ends as soon as nothing more can
    be accepted, instead of at its deadline.
  - `MailboxDirector.close()` is an Operation, and `MailboxDirector.mailDo()` serves the streams. The runtime runs it.
- 5ad7240: The verifier's retries end after a configured time, and what ended is kept for reports.

  - `VerifierAgentOptions.webhookWindowMs` and `tufa verifier run --webhook-window-ms` say how long after its first refusal
    a webhook is tried. The default is 24 hours.
  - A Grant whose evidence does not verify within `evidenceWindowMs` (`--evidence-window-ms`) of the first failed try ends
    as failed, instead of being taken in again for ever. The default is 1 hour. It holds for an ACDC v2 Grant without a
    current observation too.
  - `VerifierCueBaser.evidenceFailures()` lists those Grants: Grant, credential, what was missing, number of failures, first
    and last time. `tufa verifier run --once` prints them as `failedEvidence`. Each pass reports `evidenceFailed`, and
    `counts.failedEvidence` is their number.
  - A later Grant for the same credential starts anew.
- ac525de: A verifier webhook that keeps failing now ends as a stored failure instead of being retried for ever.

  - A webhook that still fails 24 hours after its first failure is given up and nothing retries it.
  - `VerifierCueBaser.deadLetters()` lists the webhooks that were given up: action, credential, Grants, body, number of
    failures, first and last time, and the last failure. They survive a restart and `clearEscrows()`.
  - `tufa verifier run --once` prints them as `failedWebhooks`, without the body. Each pass also reports
    `webhooksDeadLettered`, and `counts.dead` is their number.
  - A later Grant for the same credential is delivered as usual.

### Patch Changes

- Updated dependencies [7d70e4e]
- Updated dependencies [d0df01a]
- Updated dependencies [243235e]
- Updated dependencies [8d62f57]
- Updated dependencies [184f88c]
- Updated dependencies [a1d87da]
- Updated dependencies [3fe8233]
- Updated dependencies [9e68e7b]
- Updated dependencies [1574991]
- Updated dependencies [c1afc7f]
- Updated dependencies [c6aef3a]
- Updated dependencies [680e8aa]
- Updated dependencies [282afc5]
- Updated dependencies [06442b7]
- Updated dependencies [8905e95]
- Updated dependencies [43698f4]
- Updated dependencies [64fcbc4]
- Updated dependencies [ff36070]
- Updated dependencies [9549b3f]
- Updated dependencies [2c89750]
- Updated dependencies [ee938c0]
- Updated dependencies [2ec2bf7]
- Updated dependencies [a4922f2]
- Updated dependencies [5ada5c5]
- Updated dependencies [a2d0d72]
  - keri-ts@2.3.0
  - cesr-ts@2.3.0
  - @keri-ts/registrar@2.2.10

## 2.2.9

### Patch Changes

- Updated dependencies [42f0d38]
- Updated dependencies [e6a6435]
- Updated dependencies [707db66]
- Updated dependencies [89d38dc]
  - keri-ts@2.2.11
  - @keri-ts/registrar@2.2.9

## 2.2.8

### Patch Changes

- Updated dependencies [608da49]
  - keri-ts@2.2.10
  - @keri-ts/registrar@2.2.8

## 2.2.7

### Patch Changes

- Updated dependencies [7e33fd8]
  - keri-ts@2.2.9
  - @keri-ts/registrar@2.2.7

## 2.2.6

### Patch Changes

- Updated dependencies [8c347b8]
  - keri-ts@2.2.8
  - @keri-ts/registrar@2.2.6

## 2.2.5

### Patch Changes

- 959fbe5: Creating a store now makes all of its named tables in one write transaction instead of one synced commit per table. A fresh agent keystore and runtime drop from 191 synced commits to 24, and reopening drops from 173 clean commits to 6. A crash during first creation leaves a store with all of its tables or none, and the next open completes it. Key creation and other data writes are unchanged.
- Updated dependencies [2e403e5]
- Updated dependencies [702813f]
- Updated dependencies [028028d]
- Updated dependencies [959fbe5]
  - keri-ts@2.2.7
  - @keri-ts/registrar@2.2.5

## 2.2.4

### Patch Changes

- Updated dependencies [1313114]
- Updated dependencies [611daf2]
- Updated dependencies [ae89408]
- Updated dependencies [1645497]
- Updated dependencies [d1fd9b2]
- Updated dependencies [b6667c1]
  - keri-ts@2.2.6
  - @keri-ts/registrar@2.2.4

## 2.2.3

### Patch Changes

- Updated dependencies [99c3866]
- Updated dependencies [d25473f]
- Updated dependencies [fa7cf41]
- Updated dependencies [a0a38f2]
- Updated dependencies [a7a6a70]
- Updated dependencies [16b4b0b]
- Updated dependencies [ef7a960]
- Updated dependencies [597a130]
- Updated dependencies [59a5462]
- Updated dependencies [b92b5f4]
- Updated dependencies [9cea907]
- Updated dependencies [979f05b]
- Updated dependencies [28eefde]
- Updated dependencies [d97fb7d]
- Updated dependencies [e50c77d]
- Updated dependencies [0dc3b5e]
- Updated dependencies [6bb21ba]
- Updated dependencies [8991821]
- Updated dependencies [0d7b71b]
- Updated dependencies [5376227]
- Updated dependencies [250cd4f]
- Updated dependencies [77865d3]
- Updated dependencies [f516489]
- Updated dependencies [76cfbba]
- Updated dependencies [886f2a5]
- Updated dependencies [2b4d8eb]
- Updated dependencies [f89b27c]
- Updated dependencies [edda12e]
- Updated dependencies [5a79358]
- Updated dependencies [d64e69e]
- Updated dependencies [00bed9a]
- Updated dependencies [fa60668]
- Updated dependencies [b23407f]
- Updated dependencies [102dfe0]
  - keri-ts@2.2.5
  - @keri-ts/registrar@2.2.3

## 2.2.2

### Patch Changes

- Updated dependencies [7849724]
  - keri-ts@2.2.4
  - @keri-ts/registrar@2.2.2

## 2.2.1

### Patch Changes

- b8ec57c: Republish pinned to keri-ts 2.2.3, so a host does not resolve a second copy of keri-ts.
- Updated dependencies [b8ec57c]
  - @keri-ts/registrar@2.2.1

## 2.2.0

### Minor Changes

- ea1c337: `@keri-ts/registrar`, `@keri-ts/observer` and `@keri-ts/verifier` were not republished with 2.2.0, and their 2.1.0 tarballs pin keri-ts 2.1.0 exactly, so a keri-ts 2.2 consumer could not use them. They are republished against keri-ts 2.2 with no API change of their own: their sources type-check and their package tests pass unchanged on the 2.2 sources. `@keri-ts/hosting` is republished as well, because its tarball pins keri-ts exactly and 2.2.0 would otherwise bring a second copy of keri-ts into a consumer's tree.

## 2.1.0

### Minor Changes

- Release 2.1.0 for every published package. It adds the SEDI `I1I` and `DI1I` issuer-identity Edge operators with KERIpy's open Grant walk as the default, a pluggable store contract (ADR-0015) that lets `keri-ts/db` and `keri-ts/runtime` be bundled for a browser over `MemStore` or IndexedDB-backed `WebDBer`, automatic registry root replication to group members at issuance and after rotation, and KERIpy's handling of v2 ACDC sections without a top-level `d`.

  This release contains breaking changes. Upgrade every `@keri-ts/*` package and `cesr-ts` together and follow the [upgrade guide](../../docs/reference/compatibility/MIGRATING_FROM_2_0.md).

  **Breaking changes**

  - The native LMDB surface moves from `keri-ts/db` to `keri-ts/db/lmdb`: `LMDBer`, `PathManager`, `openLMDB`, the `create*` store factories and, from `keri-ts/runtime`, `createHabery`. `openRegistry` requires an `opener` and loses `web`; `openLmdbRegistry` is the LMDB default.
  - Host-only transport moves from `keri-ts/runtime` to `keri-ts/runtime/node`: `Configer` and `createConfiger`, `NodeHttpClient`, `TCPMessenger`, `TCPStreamMessenger`, the TCP send helpers, `socketBytes` and `fileBytes`. `FetchHttpClient` can no longer reach `tcp:` endpoints; use `NodeHttpClient`.
  - The new `openHabery` needs a `StoreOpener` or borrowed stores, and one of `cf`, `createConfig` or `skipConfig`. `createHabery` keeps its arguments.
  - `Baser`, `Keeper`, `Reger`, `Noter`, `Mailboxer`, `RegBaser`, `WalletBaser` and `VerifierCueBaser` compose over an injected `DBer`; their constructors take a store and their LMDB path statics become `Family`. `Suber`, `Komer` and `LMDBer` table methods take an opaque `Table`.
  - `LMDBer` behavior: empty dupsort values and empty or over-long keys throw `DatabaseKeyError`, `addVal` no longer accepts `null`, duplicate reads of an empty key report absent, and failures raise `DatabaseKeyError`, `DatabaseNotOpenError` or `DatabaseOperationError` instead of a bare `Error`.
  - Config files move from `keri/cf/{base}/{name}/{name}.json` to `keri/cf/{base}/{name}.json`, the default `Configer` base is `main`, and the `--compat` home fallback is `~/.keri/cf`. Absolute `--base` and names are refused, the store directory is set to owner-only mode on every open, and an unusable store directory falls back to the home directory.
  - Delivery to a recipient, witness or mailbox whose latest accepted event is KERI v1 fails with `PeerVersionError` instead of sending v2.
  - Grants walk open by default, as in KERIpy. `walkIpexGraph` takes a `"open" | "closed"` policy instead of a boolean and `AcdcGraph` carries it as `walk`; pass `grantWalk: "closed"` for the 2.0 refusal of every Grant that omits a far node.
  - Edge chain evaluation follows KERIpy more strictly: unrecognized unary operators and `NOT` are non-retryable unknowns, every schema pin is checked, and a list, falsy or `n`/`w`-bearing Edge Section is malformed.
  - A v2 ACDC attribute, edge or rule section without a top-level `d` is no longer given one. The bytes and SAID built for such a body change to KERIpy's; credentials authored by 2.0.x keep their inserted `d` and still verify.

- d80ccc5: Move to `cesr-ts` and `keri-ts` 2.1.0 so this package and its dependents no longer install libsodium.

### Patch Changes

- f05aff1: Breaking: add a Grant walk policy, `grantWalk: "open" | "closed"`, to `loadIpexHandlers` and `AgentRuntimeOptions`. The default is `"open"`, matching KERIpy. Under `"open"` a far node the Grant does not carry is a permanent unknown: an OR group with a valid sibling accepts, and an AND group or a sole Edge refuses at once without escrow. `"closed"` refuses any Grant that omits a far node, as every Grant did before. A node the disclosure plan selects but the Grant does not nest refuses under both. The internal `walkAcdcGraph` and the exported `walkIpexGraph` now take the policy instead of a `closed` boolean, the exported `AcdcGraph` interface requires it as `walk`, carrying it into `evaluateChain`, and `ipexGrantWalk(exchanger)` returns the configured policy. Wallet admission, disclosure and fresh issuance, ACDC v2 group approval and the verifier's current check now walk under the exchanger's policy, so they accept the same Grants the handler admits.
- 15237dd: Breaking: `WalletBaser` and `VerifierCueBaser` compose over an injected `DBer` instead of extending `LMDBer`. Construct them with `createWalletBaser` and `createVerifierCueBaser`; `VerifierCueBaser.TailDirPath`, `AltTailDirPath`, `CompatAltTailDirPath` and `TempPrefix` are replaced by `VerifierCueBaser.Family`. The wallet drops its `node:buffer` dependency in favor of standard base64 helpers. Stored values and paths are unchanged.
- c22f1c6: Breaking: `keri-ts/db` and `keri-ts/runtime` are backend-neutral and the native LMDB surface moves to `keri-ts/db/lmdb`. Import `LMDBer` and its options and defaults, `PathManager`, `openLMDB`, `createLMDBer`, `readStoredLmdbMapSize`, `resolveLmdbMapSize`, `clearDatabaserDir`, `BinKey`, `BinVal`, the `create*` store factories and `createHabery` from `keri-ts/db/lmdb`. `openRegistry` now requires an `opener` and loses its `web` option; `openLmdbRegistry` replaces its LMDB default.

## 2.0.1

### Patch Changes

- 1f23273: Depend on keri-ts 2.0.1, which rejects credentials whose body does not match their SAID. These packages pin keri-ts to an exact version, so they must be republished for the fix to reach their installs.

## 2.0.0

First npm release, coordinated with cesr-ts and keri-ts 2.0.0.

### Major Changes

- Use one upstream-aligned ACDC chaining evaluator for IPEX and application use.
  Remove the private graph evaluator and its unsupported operator/schema profiles.
  Applications supply issued-state verdicts, including the origin, and retain unknown
  optional branches until AND/OR reduction; schema and graph-shape failures remain global.

### Minor Changes

- Extract the existing credential verifier application, cue store, business policy and webhook workflow into `@keri-ts/verifier`. Tufa retains CLI registration and host composition and consumes the package directly; verifier imports move from `@keri-ts/tufa/runtime` to the new public package without a forwarding facade.

### Patch Changes

- Verify retained ACDC v2 Grant views against current authenticated observer evidence and shared graph policy, with read-only historical inspection and exact Grant-keyed reporting through existing cue stores.
- Retain authenticated per-Grant registry observations atomically with accepted IPEX evidence, preserve the first disclosed paths on later deliveries, and expose labeled read-only historical observations without changing current-authority policy.
- Use the runtime HTTP client and ordinary HTTPS certificate validation for ACDC v2 observer requests. Move observer selection, observation age and request timeout into the verifier application configuration, removing the dedicated observer and TLS command-line options.
