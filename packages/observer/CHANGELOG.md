# @keri-ts/observer

## 2.2.11

### Patch Changes

- f464e4e: An observer no longer ingests a source answer that is byte-identical to the last one it accepted. It renews the observation record instead, while no recorded registry is pending and the store still holds every recorded head.

## 2.2.10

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
  - @keri-ts/hosting@2.3.0
  - cesr-ts@2.3.0
  - @keri-ts/registrar@2.2.10

## 2.2.9

### Patch Changes

- Updated dependencies [42f0d38]
- Updated dependencies [e6a6435]
- Updated dependencies [707db66]
- Updated dependencies [89d38dc]
  - keri-ts@2.2.11
  - @keri-ts/hosting@2.2.11
  - @keri-ts/registrar@2.2.9

## 2.2.8

### Patch Changes

- Updated dependencies [608da49]
  - keri-ts@2.2.10
  - @keri-ts/hosting@2.2.10
  - @keri-ts/registrar@2.2.8

## 2.2.7

### Patch Changes

- Updated dependencies [7e33fd8]
  - keri-ts@2.2.9
  - @keri-ts/hosting@2.2.9
  - @keri-ts/registrar@2.2.7

## 2.2.6

### Patch Changes

- Updated dependencies [8c347b8]
  - keri-ts@2.2.8
  - @keri-ts/hosting@2.2.8
  - @keri-ts/registrar@2.2.6

## 2.2.5

### Patch Changes

- Updated dependencies [2e403e5]
- Updated dependencies [702813f]
- Updated dependencies [028028d]
- Updated dependencies [959fbe5]
  - keri-ts@2.2.7
  - @keri-ts/hosting@2.2.7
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
  - @keri-ts/hosting@2.2.6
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
- Updated dependencies [ac85e2c]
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
  - @keri-ts/hosting@2.2.5
  - @keri-ts/registrar@2.2.3

## 2.2.2

### Patch Changes

- Updated dependencies [7849724]
  - keri-ts@2.2.4
  - @keri-ts/hosting@2.2.4
  - @keri-ts/registrar@2.2.2

## 2.2.1

### Patch Changes

- b8ec57c: Republish pinned to keri-ts 2.2.3, so a host does not resolve a second copy of keri-ts.
- Updated dependencies [b8ec57c]
- Updated dependencies [b8ec57c]
  - @keri-ts/hosting@2.2.3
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

- c22f1c6: Breaking: `keri-ts/db` and `keri-ts/runtime` are backend-neutral and the native LMDB surface moves to `keri-ts/db/lmdb`. Import `LMDBer` and its options and defaults, `PathManager`, `openLMDB`, `createLMDBer`, `readStoredLmdbMapSize`, `resolveLmdbMapSize`, `clearDatabaserDir`, `BinKey`, `BinVal`, the `create*` store factories and `createHabery` from `keri-ts/db/lmdb`. `openRegistry` now requires an `opener` and loses its `web` option; `openLmdbRegistry` replaces its LMDB default.

## 2.0.1

### Patch Changes

- 1f23273: Depend on keri-ts 2.0.1, which rejects credentials whose body does not match their SAID. These packages pin keri-ts to an exact version, so they must be republished for the fix to reach their installs.

## 2.0.0

First npm release, coordinated with cesr-ts and keri-ts 2.0.0.

### Minor Changes

- Run Registrar and Observer through normal TLS service commands with persistent private account enrollment. Keep configured Observer source access separate from revocable wallet publication/read permissions, and preserve both service state and permissions across restart.
- Add scheduled HTTPS source observation and signed cache-only registry queries, with exact accepted heads and explicit freshness. Preserve CESR-v2 framing across full evidence replay and native query storage.
