# cesr-ts

## 2.3.0

### Minor Changes

- 1574991: Blind-share salts are now derived as upstream KERIpy derives them, so a keri-ts wallet and an upstream one can issue to each
  other.

  - Issuers and holders, individual and group, derive under salt suite `S0`. The HKDF-SHA256 derivation keri-ts used before is
    gone: both sides of a key exchange need this version.
  - A peer's `D` or `B` (Ed25519) public key is converted to X25519. A key of small or mixed order, or one that is no point of the
    curve, is refused before anything is derived. `cesr-ts` exports `agreementKeyFromEd25519` and `agreementKeyFromX25519`.
  - A witness's answer to a `ksn` query is accepted while KRAM is on. KRAM refused it, because the answer names the subject as
    its sender and the witness signs it.
  - An issuer asks the holder's witnesses whether the keys of a reply are current before it derives a salt. It reads
    `peerKeyStatePending` until one answers, and refuses a reply under superseded keys.
  - New issuance result `suiteUnsupported`, with the code of the peer's key. A holder that consented also sends a Spurn with the
    code `dhke-unsupported`.
  - An issuance Grant can be proposed with `anchor: true`, which writes `ax` and anchors it. A holder anchors its Admit for such a
    Grant, and a group refuses it by name. A default Grant has no `ax`.

  Fixes:

  - An issuer that stopped, or failed, before it staged its registry update no longer signs one after the Grant's deadline, and
    its registry can be used again.
  - An issuer whose staged update cannot be anchored yet reads `active` with a `failure` and tries again, in place of `failed`.
    `abandonIssuance` ends such a round for good.
  - The secrets of a key exchange are deleted when it ends, also when the Grant expired or was spurned without a live operation.
  - An issuer that stopped while it took the reply takes the next copy of it, also while KRAM still remembers the first.
  - A key exchange query or reply may be dated up to KRAM's drift before its Grant, so a peer whose clock runs slightly behind is not refused.
  - Queries that name unknown keys of an issuer lead to one key-state request at a time, not one each.
  - The caps on waiting Grants also count the ones whose credential schema is unknown.
  - A Grant with a source seal is rebuilt from the store with its credentials inside their own enclosure, so a receiver can
    read it.
- ee938c0: `cesr-ts` exports the derivation of an IPEX blind share as a salt suite: `SALT_SUITE_S0`, the derivation in upstream
  KERIpy's `/ipex/dhke` example, with its types and the `DhkeKeyPair` class. It also exports `blake3RegistryBlind`, the blind
  that ACDC specification PR #233 proposes.
- a4922f2: A TCP send reads what the peer answers and ends the connection in order, so it no longer loses bytes it reports as sent.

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
- a2d0d72: A WebOfTrust KERIpy holder can read an IPEX Grant from keri-ts, and keri-ts accepts the credentials that WebOfTrust KERIpy
  wallets issue.

  - A message without attachments, nested or not, now ends in `-CAB-KAA`, an attachment group with an empty signature group.
    WebOfTrust KERIpy dropped the rest of a stream at a nested body with nothing behind it and at an empty `-CAA`. All
    earlier forms are still read.
  - `SerderACDC` accepts an expanded `a`, `e`, `r` or `A` section of a v2 credential that leaves a SAID empty (`d: ""`), as
    KERIpy's `acdcmap` sends it. The bytes are kept as received. A SAID that is present must still be the computed one.

## 2.2.1

### Patch Changes

- 5480120: Constructing any `AppError`, `ValidationError` or other keri-ts error threw a `TypeError` in a browser bundle. `AppError` (and cesr-ts's `ParserError`) set their name from `new.target.name`, which the npm build rewrites into a call that needs `_dnt.polyfills.js`, and the browser entries never load it, so a routine error stopped the runtime that raised it. Every error class now names itself with a string literal, which also survives a minifier that mangles class names. The browser bundle gate now fails if anything a browser entry reaches contains the `import-meta-ponyfill` call.
- 4d3ce74: A browser wallet under a strict Content-Security-Policy (`script-src 'self' 'wasm-unsafe-eval'`, no `'unsafe-eval'`) can now pin and validate schemas. Ajv compiled each schema with `new Function`, so `new Schemer` failed with "Invalid JSON Schema document." and Grant and Offer intake with it; the real `EvalError` was swallowed. Schema validation now interprets schemas with `@cfworker/json-schema` in every environment, with no code generation. It keeps what Ajv did here: `format` never rejects, schema documents are checked against their dialect's meta-schema (embedded as data), an invalid `pattern` fails when the schema is prepared, and the per-SAID prepared-validator cache is unchanged. The one new refusal is a schema using `$dynamicRef`, which the engine cannot interpret. "Invalid JSON Schema document." now carries the reason as its `cause`. cesr-ts takes cbor-x from its no-eval build, whose default build probes `new Function` at load, and the browser bundle gate now fails if any bundled code contains `new Function(` or a direct `eval(`.

## 2.2.0

### Minor Changes

- c550909: Add a polyfill-free `browser` export condition to the browser-safe entrypoints (`cesr-ts`, and `keri-ts`, `keri-ts/runtime`, `keri-ts/db`, `keri-ts/db/indexeddb`) so bundlers no longer pull `node:module`, `node:url` and `node:path` through DNT's polyfill import. `import` and `types` targets are unchanged; the Node-only subpaths get no `browser` condition.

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

- c907d83: Breaking: a v2 ACDC attribute, edge or rule section without a top-level `d` is no longer given one, so the bytes and SAID keri-ts builds for such a body change to match KERIpy. ACDC v2 attribute, edge and rule sections without a top-level `d` now match KERIpy. Such a section is a valid form: `d` is reserved in these sections, not required, and `kli vc create --version 2.0 --data` emits it whenever the data carries no `d`. `SerderACDC` previously inserted `d` at the end of the map while authoring, producing different bytes and a different SAID from KERIpy, and rejected KERIpy's bytes with "Invalid disclosed <label> section commitment." It now never inserts the label. The section stays expanded in both the displayed and the hashed message, also under `compactify`, while nested maps that carry their own `d` are still saidified. Sections that carry `d`, the schema section and v1 bodies are unchanged. Bodies keri-ts authored earlier carry the inserted `d` and still verify; the same input now yields KERIpy's SAID instead.
- e8e7c1f: Remove libsodium from the published packages. Argon2id `Salter` stretching now runs on `@keri-ts/hash-wasm`, a fork of `hash-wasm` with empty-password support and a synchronous API, and stays byte-identical to KERIpy on every tier. The crypto layer's browser payload falls from about 188 KB gzipped to about 31 KB.

### Patch Changes

- c29203c: Build X25519 sealed boxes, Ed25519-to-X25519 key conversion and raw X25519 agreement from `@noble/curves`, `@noble/ciphers` and `@noble/hashes` instead of libsodium, verified byte-for-byte against pysodium vectors in both directions. `Decrypter.open` still returns null only for authentication failure.

## 2.0.0

### Breaking changes

- Remove `OwnedPayload`, `PayloadSink`, `MemoryPayloadSink`, `essrRaw` and
  `essrWire`. Consume ordinary Texter raw/qualified bytes instead of ESSR
  staging/ownership adapters. Shared buffered parsing and real transport sources
  remain. See the [migration guide](../../docs/reference/compatibility/MIGRATING_TO_2_0.md).

### Features and fixes

- Add `blake2bDigest(ser, size)`, a raw BLAKE2b digest with a caller-chosen output size matching Python `hashlib.blake2b(..., digest_size=size)`.
- Serialize a nested node without evidence as its body alone and drop zero-count semantic groups on hydration, so legacy `-KAA` and `-C(-KAA)` placeholder nodes re-serialize to KERIpy's canonical bytes. Every v2 attachment path now writes sequence and first-seen ordinals as compact Numbers, matching KERIpy `messagize`; v1 keeps the fixed Seqner.
- Count distinct verified signer indices when satisfying numeric thresholds so duplicate signatures from one key cannot supply multiple votes.
- Verify v2 registry openings against their declared digest and exact carried primitive bytes. Preserve primitive encodings when committing disclosure records, and require deterministic material while selecting the target digest for recovery.
- Verify exposed ACDC v2 section and aggregate commitments independently of the enclosing credential SAID, and author nested sections with the same compact-form commitments while preserving disclosure exposure.
- Add individual IPEX DHKE for explicitly approved pending issuance Grants. Reuse encrypted registry roots, original Grant deadlines and ordinary signature thresholds, then finish with verified issued openings without issuing Admit. Port the existing Python local X25519/HKDF profile through shared CESR X25519 primitives; group coordination remains unsupported.

### Maintenance

- Group primitive implementation and tests by encoding, crypto, values and
  structuring responsibilities while preserving the supported root export.
- Coordinate version 2.0.0 with keri-ts and Tufa. This entry is unpublished
  release preparation; native ACDC/registry completion and publication are deferred.

## 1.0.0

### Breaking API and parsing changes

- Buffer complete counted enclosures before finite synchronous decoding. Remove
  progressive parser cursors/staging, FrameIntake, TcpRead and the CESR Effection
  adapter. Ordinary hydrated frames no longer carry disposal obligations.
- Remove shared memory policies, accounting, byte estimates, quotas and capacity
  callbacks. Declared wire extents, supported numeric ranges, native codec rules
  and actual I/O cleanup remain enforced.

### Correctness

- Preserve canonical compactable ACDC commitments across partial attribute, edge
  and rule disclosures; keep qualified nested proofs and ordered ESSR fragments.
- Correct genus-specific HTTP attachment framing and nested v1/v2 serialization.
- Preserve codec reset and malformed-input provenance without speculative
  allocation preflight or private library-layout assumptions.

## 0.10.0

### Minor Changes

- 62218a0: Correct ACDC aggregate commitments and disclosure verification for CESR, JSON, CBOR, and MGPK. Credential issuee accessors now read the first disclosed aggregate member, so requested revocation delivery can include that recipient while compact commitments remain undisclosed.

  Aggor is now a standalone semantic primitive: kind names the serialization format, code names the digest, raw/qb64b contain the complete body, and CESR count includes its enclosure (other kinds use null). Replace Aggor.qb64g/qb2g with qb64/qb2 and serialized.length with size. Generic map/list parsing belongs to Structor or Mapper; projectStructors().aggor is replaced by projectStructors().generic containing Structors. Remove callers of parseAggor, Aggor.fromGroup, and isAggor\*Code instead of treating arbitrary generic groups as valid aggregate commitments.

- 876d24b: Expose borrowed nested-substream serialization and preserve v2 forwarding trees through exchange admission, atomic child-row replacement, escrow, durable reopen, and replay. Keep child signatures and original qualified ESSR evidence on their owning messages.
  Child serialization uses one body-and-attachment boundary, preserving admitted deep trees under the parser's default enclosure limit instead of doubling their depth.
- aefb533: Name the parsed body-plus-attachments payload CesrFrame and the frame/error
  event union ParseEvent. Rename PrimitiveTuple and isPrimitiveTuple to GroupTuple
  and isGroupTuple. Update KERI reexports and consumers without changing parsing
  behavior. Consumers must migrate the old CesrFrame event type to ParseEvent;
  the CesrFrame name now denotes the payload, so no legacy alias is provided.
- 355b9d9: Align CESR tables with frozen KERIpy 927c0cb8: use nonce seals for v2 -N/--N,
  preserve current GramHead special metadata and widths, and read valid counter
  size rows with trailing commas. Keep historical v1 receipt and path-signature
  protocol handling explicit, without reusing their meanings in v2.

  Add qualified SealNonce records and bounded structing transport. Keep nonce
  groups out of top-level attachments and native event seals, matching the actual
  reference admission boundaries. Remove obsolete big receipt runtime dispatch.

- 294b2ae: Align typed seal fields with current KERIpy Noncer roles and add FirstSeen fixed-field records. Runtime dispatch uses the canonical FirstSeen record, and datetime consumers use Dater.dts for ISO datetime text.
- 5228ae7: Replace attachment dispatch descriptors and projections with direct v1/v2 handler maps. Remove the public ATTACHMENT_DISPATCH_SPEC metadata export. Preserve version validation, legacy path-signature routes, and distinct item-count versus payload-length handlers.
- 29d4c4e: Move stream state directly into CesrParser and remove the unused public ParserState interface and KERI reexport. Buffering, offsets, reset, and frame completion retain their existing semantics.
- dc24870: Add primitive-owned raw sealed-box opening and an explicitly hosted ESSR recipient service. Accepted exchanges are checked for destination, sender, ciphertext digest, sealed-box authentication, and SCS framing before plaintext staging. Per-message and concurrency limits bound working memory; ciphertext replay evidence remains unchanged.
- 9f3b4c7: Carry reopenable ESSR payloads through exchange acceptance, escrow, and replay. Keep KERIpy-readable ciphertext evidence, publish separate authenticated plaintext references, and join cancellation cleanup through Effection operations.
- aef51c0: Require Node 20.3 or later for generated npm packages. Node 18 is no longer supported; transport cancellation uses native AbortSignal.any.
- fd277c2: Replace per-unit UnknownPrimitive placeholders with one OpaqueSpan per uninterpreted payload. Its raw bytes retain their original encoding domain; opaque spans are group entries, not qualified primitives. Update annotation and Structor serialization without decoding opaque material.
- ef2bc3f: Organize parser ownership into stream, frames, and attachments modules, with shared domain widths below the parser. Shorten internal frame-family names, retire stale module references, and document the resulting architecture and API migration.

  Remove the unused AttachmentItem and redundant QualifiedPrimitive type aliases. Primitive now describes all qualified primitive values; opaque spans remain separate.

- f515cf8: Use progressive parsing for asynchronous annotation, streaming CLI validation,
  and replay benchmarks. Bound finite annotation and benchmark input explicitly,
  preserve nested CESR/ESSR wire in annotation round trips, and own Tufa input and
  output through Effection scopes. Remove unused annotation hints and speculative
  parser-mode/partial-error benchmark flags.
- a1fd6bb: Add a pull-based async `parse` generator that emits complete GenericGroup children before the enclosing payload finishes. Move async frame adapters to this parser, preserve selected genus and exact child bounds, and close input on cancellation or failure. Async adapters now take resource limits and cancellation instead of the obsolete framed emission option.

  Expose the scope-owned Effection adapter through the optional `cesr-ts/effection` entrypoint and optional peer dependency, keeping the CESR root import framework-neutral. Remove the obsolete KERI convenience reexport; Effection callers use the explicit integration entrypoint.

- 04d25f0: Stream ESSR Texters into bounded payload sinks with reopenable wire and decoded views, preserving v1/v2 count semantics and both encoding domains. Verify exchange payload digests incrementally before acceptance.
- 5c2fa28: Separate finite body hydration from progressive enclosure traversal and normalize
  invalid base64 into parser deserialization errors. Move parser coverage to async
  input and remove tests for obsolete feed/flush/reset API behavior while retaining
  v1/v2 wire, genus selection, and enclosure-boundary assertions.
- cbbca78: Add bounded payload sinks and reopenable payload references. CESR provides explicit limited collection and a bounded memory sink; KERI provides awaited file staging, promotion, reopening, and cancellation without changing existing database schemas.
- e8cb717: Remove the parser and attachment-dispatch `onRecoveryDiagnostic` option and all exported recovery diagnostic types. Use normal parser error events for failures; automatic reset and strict/compat wrapper-tail handling are unchanged.
- a871fda: Unify encoding domains under CesrDomain, replace resolveVersionedRegistryValue with resolveTable, and name parser genus context gvrsn. Remove duplicate domain and byte-size helpers without changing decoding or version validation.
- 832742c: Add atomic shared resource reservations with distinct configuration and occupied-capacity refusals.
- 935952f: Retain shared ordinary-tree admission credit across parser delivery, nested ownership, consumer disposal and joined cleanup.
- fddf6fa: Decode native bodies once through Serder and remove the CesrBody.native token sidecar. Annotation owns its token walk and uses the shared genus selector decoder without cross-major counter retries.
- c0e9445: Remove the synchronous CESR stream engine, feed/flush/reset API, parser event
  wrappers, unused KERI CESR re-export stubs, and atomic ESSR conversion adapter. Expose async finite parseBytes
  alongside progressive parse; use the same engine for complete KERI records and
  streamed grant-file inspection. Shorten benchmark API names to benchmarkParser,
  BenchmarkOptions, and BenchmarkResult; countFrames returns the single-run count
  directly. Preserve KERI/CESR/ACDC protocol versions.
- 290bcd3: Remove cross-major attachment retries and their policy, callbacks, and diagnostics. Attachment failures now retain the selected genus version; compat mode only preserves opaque wrapper tails.
- 634cb98: Serialize admitted frames and ESSR payload references incrementally with one explicit output genus and wire domain. Preserve transferable inner counters, reject unsafe opaque genus rewrites, and normalize detached HTTP attachments to bounded qualified text.

  Drive forwarding through Effection-owned per-frame requests with upload backpressure, finite header/error limits, and joined cancellation. Body mode streams each admitted frame and consumes no whole-stream message array.

- 17bff5b: Reject malformed attachment wrapper tails consistently. Replace the dispatch entrypoints with parseAttachmentGroup, remove parser recovery options and parser-related --compat flags, and migrate runtime callers. Opaque wire families and KERIpy filesystem compatibility remain supported.
- 27023be: Fix v2 attachment parsing to honor payload quadlet/triplet counts, including nested signature groups and tuple families. Reject incomplete items within complete declared payloads without consuming following groups. Previously accepted v2 item-count encodings are invalid; v1 item counts and v1 enclosure lengths retain their existing meaning.
- 92c9b2e: Hydrate attachment tuples with their known signature, verifier, prefix, ordinal, digest, date, path, and media primitive types. Reject wrong-role codes at the CESR boundary while preserving tuple layouts and both versions count semantics.

### Patch Changes

- c05be57: Admit progressive JSON decoded bodies before allocation and retain their resource credit through parent-tree cleanup; preserve resource and decoder failure provenance.
- 01b0239: Bound non-native body primitives to their declared enclosure before decoding. Truncated matter inside a complete enclosure now raises a boundary error immediately, without waiting for or reading peer bytes.
- da097ae: Preserve verified JSON schema resource identities and bundled URI references across ACDC body formats, and reject stale explicit schema claims during verification.
- d85fa42: Retain canonical Compactor descendants through compaction and expansion, and support path-directed disclosure closures. Add bounded Pather resolution for the IPEX disclosure prerequisite while keeping wire path construction independent of the traversal limit.
- ad42241: Admit progressive CBOR declared/base token allocations before decode with shared tree credit and narrow refusal provenance; special tag expansion and codec-global retention remain open.
- e6f2b04: Reset configured CBOR decoder message globals before returning ownership, reserve fixed reset work on admitted paths, and preserve primary and reset failure identities.
- 9f3f4bf: Refuse unqualified cbor-x expansion formats before progressive runtime decoding with explicit admission diagnostics, while preserving bounded unknown tags and standalone codec behavior.
- b17c4ee: Preserve late frame-source failures through joined Effection cancellation.
- 1504255: Keep an explicit CESR genus selection independent of message protocol versions.
  A v1 KERI body under genus 2 now retains v2 attachment decoding across chunks
  and following messages. Nested selectors stay local to their enclosure.

  Reject incompatible body versions and alternate-major counter reinterpretation
  in selected contexts, while preserving unselected legacy v1 parsing. Correct
  selector fixtures to encode the full two-character minor version.

- 1f6d190: Align Bexter and Labeler with current KERIpy text escaping so leading A and
  hyphen values survive encoding and decoding. Preserve Pather's separate path
  escape convention, and avoid expanded byte arrays when decoding large Bexters.
- 4d6290c: Dispatch frame starts directly after recognizing their domain and counter, removing the intermediate syntax artifact and redundant interpretation pass. Shorten internal frame parser names without changing enclosure or version-scope behavior.
- 0f7f68f: Dispose a finished ESSR sink owner when payload qualification fails before transfer, preserving joined cleanup errors.
- 60fbf59: Separate ESSR admission refusal from verification rejection with typed recipient outcomes and explicit plaintext ownership transfer. Propagate unexpected I/O and key-store failures, classify raw sealed-box authentication narrowly, and dispose finished plaintext when handoff cleanup fails.
- 0445f70: Parse ESSR payloads as Texters using version-specific count rules, reject unsupported genus selectors without coercion, and require controller counters inside transferable signature groups. Pin generated-table verification to the KERIpy interop reference to prevent accidental codex drift.
- 137b587: Decode CESR primitives from bounded headers and exact token bytes, and encode large byte arrays without exceeding JavaScript argument limits. Preserve incomplete-header shortages and ignore trailing stream bytes.
- e4e8b35: Raise the finite shared default stream ceiling to eight so KLI mailbox and witness long polls leave room for ingress and delivery. The 256 MiB byte ceiling, one decryption ceiling, configured-policy refusal and joined cleanup remain unchanged.
- 27e4a05: Verify standalone Mapper claimed SAIDs across semantic and wire inputs while preserving Compactor disclosure construction and independent Aggor verification.
- 9847e73: Admit progressive MGPK declared decoded capacity and pinned codec working allocations before decoding, sharing JSON/MGPK tree credit through cleanup and preserving refusal provenance.
- 6455bdd: Preserve typed seal SADs in native KERI event construction and parsing, including homogeneous seal runs and current KERIpy numeric encoding. Share automatic numeric code selection through NumberPrimitive.fromNum across seal, Serder, and threshold projections. Restrict native seal lists to event fields and reject unsupported entries before they can be lost.
- 298387c: Annotate parent-owned nested CESR messages within their root entry while preserving original wrappers, scoped genus selectors, signatures, and ESSR ownership.
- 886031f: Serialize parent-owned nested message trees through reopenable payload views, preserving each child's signatures, scoped genus, and streamed ESSR ownership. Keep annotation and KERI runtime boundaries explicitly unsupported pending their own consumer changes.
- 96b197e: Initialize pinned sodium npm bindings with Node 18's native secure randomness when the global is absent.
  Declare Node 18.17 as the KERI/Tufa minimum required by their abort-signal composition.
- c8332a2: Parse enclosed nested messages as bounded parent-owned trees, preserving each child's body, signatures, genus, and payload resources. Dispose complete trees at ownership boundaries and reject nested runtime processing, serialization, and annotation explicitly until those consumers support their evidence.
- 2f10def: Yield host scheduling turns during long parser annotation and empty-producer work, while preserving shared cursor extents and joined cancellation cleanup.
- 1efdc9b: Separate v1 item-count and v2 bounded-payload parsing handlers for tuples and signature groups. Select handlers during dispatch construction and remove the tuple-parser cache. Parsing behavior and public APIs are unchanged.
- c78ecee: Expose opt-in progressive wire refusals while preserving source, storage, policy and cleanup error provenance.
- e38056e: Qualify invocation-local transport admission refusals and preserve foreign same-class failures through joined target attempts.
- d485e44: Make CESR frame completion independent of network chunk boundaries. Open
  attachment sets now wait for a following body, a complete enclosure, or explicit
  flush. Terminal partial attachments report shortage without emitting an
  incomplete frame; flush drains all complete frames in either emission mode.

  Remove the frameBoundaryPolicy option, policy exports, and deferred-frame
  wrapper. Update complete-record runtime consumers to finish parsing explicitly
  and keep multisig attachment sets open while appending peer signatures.

- f631dab: Add local v2 blinded registry updates with validated credential membership and a reopen-safe staged frontier.

  Repair raw/default salt initialization used by blind disclosure derivation.

- 3a18954: Retain ignored SAID fields and their versioned size while excluding them from the digest, matching KERIpy.
- ea4d159: Canonicalize SerderKERI.snh through its Number primitive for reference-compatible source-seal comparisons.
- 522100f: Match KERIpy's legacy registry nonce fallback in SerderKERI.uuid and its nonce alias.
- 0880b4a: Use one attachment loop for streaming and bounded frames, and replace the stateless frame parser and attachment collector objects with functions. Preserve explicit exhaustion, enclosure, and genus boundaries.

  Complete v1 attachment enclosures now reject truncated inner items immediately, matching the bounded-input rule already applied to v2.

- bc5fc4c: Reserve shared canonical-wire credit before opening ESSR sinks and retain it with the parent tree through joined cleanup.
- 151ee7d: Reserve shared byte credit before copying queued ingress and retain its lease through processing, retry and joined cleanup.
- 6b7851b: Simplify internal frame parser arguments by deriving byte boundaries from the counter and encoding domain inside each helper. Parsing behavior is unchanged.
- e509343: Bound weighted threshold work and JSON input with KERIpy's tunable deployment limits.

## 0.9.2

### Patch Changes

- e99beb0: Use pinned libsodium Argon2id for faster byte-compatible Salter derivation, wiping owned WASM buffers before release. Preserve KERIpy tier parameters and enforce its 16-byte minimum output; whole-process erasure is not claimed.

## 0.9.1

### Patch Changes

- 1f14f5c: Fixed the build process to use explicit public package boundaries and upgraded libsodium-wrappers to 0.8.4

## 0.9.0

### Minor Changes

- Align attachment counter serialization with KERIpy genus-version handling,
  including `Counter.makeGVC` and `Counter.enclose`.

## 0.8.0

### Minor Changes

- 6286759: Release the ACDC/TEL/IPEX implementation as v0.8.0 across Tufa, CESR, and
  KERI packages, including the end-to-end issuer, holder, verifier, KERIpy
  interop, credential-chain, revocation, and saidification workflows.

### Patch Changes

- 053c1fa: Add KERIpy-parity ACDC v2 messaging builders for registry, map, attribute,
  aggregate, and section messages, and align CESR-native mapper/string and direct
  native-serder hydration behavior with KERIpy vectors.

## 0.7.0

### Minor Changes

- 7c5fa42: BREAKING CLI CHANGE: replace the CESR package's executable surface with the
  package-level `tephra` CLI. The annotation workflow is now `tephra annotate`,
  validation is available as `tephra validate`, and parser benchmarking is
  available as `tephra bench`.

### Patch Changes

- 87940ec: Move CESR build, version, and table-generation support into checked shared
  scripts instead of inline release logic.

## 0.6.0

### Minor Changes

- Fix CESR non-native fallback payload handling and normalize parser/runtime surfaces used by KERI delegation interop flows.

## 0.5.0

### Minor Changes

- b5a93cb: Finished init and incept support

## 0.4.0

### Minor Changes

- DB layer impl buildout with tests and --loglevel for logs

## 0.3.1

### Patch Changes

- Colored CESR!

## 0.3.0

### Minor Changes

- Finish CESR 1.0/2.0 feature parity with KERIpy and add tests

## 0.2.3

### Patch Changes

- Working on the release management system
