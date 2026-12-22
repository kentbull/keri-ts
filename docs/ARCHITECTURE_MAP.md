# keri-ts Architecture Map

## Purpose

This map defines current module boundaries, public API surfaces, and
internal-only implementation areas so refactors can preserve stable contracts.

## Relevant ADRs

- `docs/adr/adr-0012-progressive-nested-parser.md`
- `docs/adr/adr-0011-three-package-architecture.md`

See the [documentation index](README.md) for subject designs, active plans,
reference material and historical reports.

## Current Maintainer Guides

- `docs/design-docs/cesr/ATTACHMENT_COUNTER_GVRSN.md`
- `docs/design-docs/credentials/ACDC_TEL_VERIFIER.md`
- `docs/design-docs/kel/DELEGATION_AND_ENDPOINTS.md`
- `docs/design-docs/runtime/FACTS_AND_REQUESTS.md`
- `docs/design-docs/mailbox/MAILBOX.md`
- `docs/design-docs/runtime/QUERY_REPLY.md`

## Top-Level Boundaries

- Dependency graph:
  - `tufa -> @keri-ts/verifier -> keri-ts -> cesr-ts`
  - `tufa -> @keri-ts/hosting -> keri-ts -> cesr-ts`
  - Tufa and both extracted packages borrow the public lower-package operations directly.
- `mod.ts`
  - Repo-root runner for the `tufa` application package.
- `packages/keri/mod.ts`
  - Browser-safe default library surface for `keri-ts`.
- `packages/keri/runtime.ts`
  - Explicit non-browser-safe runtime surface for `keri-ts`.
- `packages/keri/db.ts`
  - Explicit LMDB-backed persistence surface for `keri-ts`.
- `packages/tufa/**`
  - CLI/application package boundary and verifier command composition.
- `packages/verifier/**`
  - Verifier application policy, workflow cue storage and webhook package.
- `packages/tufa/src/host/**`
  - Indirect-host and witness TCP composition retained with Tufa roles.
- `packages/hosting/**`
  - Shared HTTP host/kernel, Deno/Node listeners, Hono middleware/error policy
    and connected protocol routes.
- `packages/tufa/src/roles/**`
  - Active mailbox and witness role-host composition ownership.
- `packages/tufa/src/cli/**`
  - Active CLI runtime, command tree, dispatch plumbing, and long-lived host
    command ownership.
- `packages/keri/src/**`
  - Core, runtime, DB, and the remaining non-host command implementations for
    `keri-ts`.
- `packages/cesr/**`
  - Reusable CESR library package (parser, primitives, annotations).

## Public API Surfaces (Current)

### `keri-ts`

- `packages/keri/mod.ts`
  - Narrow browser-safe default library surface. This is one of exactly three
    general-purpose `keri-ts` entrypoints.
- `packages/keri/runtime.ts`
  - Deliberate operation/data exports for runtime/file/network concerns. Internal
    module exports do not automatically expand this contract. This is one of
    three general-purpose `keri-ts` entrypoints.
- `packages/keri/db.ts`
  - Explicit LMDB-backed persistence surface. This is one of three general-purpose
    `keri-ts` entrypoints.
- `packages/keri/cli.ts`
  - Separate command-helper boundary consumed by Tufa. It keeps CLI dependencies
    out of the root/runtime surfaces. npm exports no app/core/db/vdr deep-import
    patterns; implementation modules are not supported package entrypoints.

### `tufa`

- `packages/tufa/mod.ts`
  - Runnable CLI entrypoint under Effection.
- `packages/tufa`
  - Application package that owns the `tufa` binary boundary.
- `packages/tufa/src/host/*`
  - Internal indirect-host and witness TCP composition.
- `packages/hosting/mod.ts`
  - Supported HTTP host/kernel, app policy and protocol-handler API.
- `packages/tufa/src/roles/*`
  - Internal mailbox/witness role-host composition over the shared kernel.
- `packages/tufa/src/cli/*`
  - Internal CLI runtime, command registration, dispatch helpers, and active
    long-lived host commands.

### `@keri-ts/verifier`

- `packages/verifier/mod.ts`
  - Supported verifier agent, cue-store, policy configuration and webhook data API.
- `packages/verifier/src/*`
  - Internal application implementation over public KERI runtime/DB and CESR APIs.
  - CLI registration and verifier composition remain in Tufa.

### `@keri-ts/hosting`

- `packages/hosting/mod.ts`
  - Supported concrete HTTP host/kernel, app and protocol-handler operations/data.
- `packages/hosting/src/host/*` and `packages/hosting/src/http/*`
  - Internal Deno/Node lifecycle adapters, middleware/error policy and connected routes.
  - Tufa retains indirect-host, role and witness TCP composition.

### CESR Package

- `packages/cesr/mod.ts`
  - Package entrypoint.
- `packages/cesr/src/index.ts`
  - Broad export barrel for parser, primitives, adapters, tables, and annotate
    APIs.

## Internal-Only Zones (Should Not Be Required by Typical Consumers)

- `packages/keri/src/db/core/*`
  - LMDB/path internals and key encoding details.
- `packages/keri/src/cli/*`
  - Transitional source location for the remaining reusable non-host command
    implementation bodies only; the active runnable CLI, command tree, dispatch
    plumbing, and long-lived host commands live in `packages/tufa/src/cli/*`.
- `packages/tufa/test/*`
  - Canonical package-surface CLI, role startup and composed workflow validation.
- `packages/verifier/test/*`
  - Verifier agent/webhook validation with application-owned peers and clocks.
- `packages/hosting/test/*`
  - HTTP app/adapter/route and joined lifecycle validation.
- `packages/keri/test/*`
  - Canonical library/runtime/DB/protocol validation, even when some tests use
    Tufa helpers as scaffolding.
- `packages/cesr/src/tables/*.generated.ts`
  - Generated code tables.
- `packages/cesr/scripts/*`
  - Build/generation utilities.
- `packages/cesr/src/router/router-stub.ts`
  - Stub integration utility (not protocol core).

## Core Layering (Desired Direction)

### Application Stack

1. Application composition (`packages/tufa/**`)
2. Domain/runtime services (`packages/keri/src/app/**`,
   `packages/keri/src/db/**`)
   - `Manager` orchestrates creators, keeper state, AEID policy, and replay.
   - concrete signing/verification should stay on CESR primitives.
3. Infrastructure adapters (`packages/keri/src/db/core/**`)

### CESR Stack

1. Public API (`packages/cesr/src/index.ts`)
2. Finite decoder (`parser/decoder.ts`, `parser/body.ts`, `parser/attachments.ts`, `parser/essr.ts`); `parser/complete.ts` decodes finite input and `parser/parser.ts` buffers incoming fragments
3. Primitive parsers + table codex
   - executable crypto primitives live here as well: `Signer.sign()`,
     `Verfer.verify()`, and `Salter.signer()` are the public behavior seams.
   - executable sealed-box primitives live here too: `Cipher.decrypt()`,
     `Encrypter.encrypt()`, `Encrypter.verifySeed()`, `Decrypter.decrypt()`, and
     `Streamer` are CESR-owned behavior seams.
   - Signer/verifier suite dispatch belongs on the primitives themselves:
     `Signer` and `Verfer` are the only places that should import concrete curve
     implementations for signer/verifier work.
   - Variable-family size/code promotion belongs in the shared `Matter`
     encoding/parsing layer, not in ad hoc subclass-local normalization logic.
   - Base derivation-code semantics such as `transferable`, `digestive`,
     `prefixive`, `special`, and `composable` belong on `Matter`; do not hide
     them in verifier-local helpers. `Signer.transferable` is the intentional
     exception because seed codes do not encode transferability on their own.
4. Buffered async byte input and finite annotation tooling; scheduling belongs to applications.

## Cross-Cutting Concerns

- Error model:
  - CESR still owns its typed parser errors.
  - `packages/hosting/src/http/*` now owns app-level HTTP error mapping for
    unhandled transport-edge failures.
- Logging:
  - `packages/hosting/src/http/*` now uses injected `Logger` middleware for request
    logging and edge-failure reporting.
  - core and runtime layers still mostly use the shared console-backed logger.
- Config/runtime flags: spread between task definitions and module constants.

## Refactor Invariants

- Do not break `deno task kli ...` and `deno task tephra:annotate ...` UX.
- Keep CESR parser behavior and fixture/test parity stable.
- Treat `packages/cesr/mod.ts`, `packages/keri/mod.ts`,
  `packages/keri/runtime.ts`, and `packages/keri/db.ts` as explicit package
  boundaries. Prior keri-ts API/data compatibility is not required.
- Keep KEL/reply/runtime verification primitive-driven: higher layers should
  call `Verfer.verify()`, and higher-layer signing should flow through
  `Signer.sign()` or `Manager` orchestration rather than importing concrete
  curve code or suite helpers directly.
- Keep sealed-box encryption primitive-driven too: higher layers should call
  `Cipher` / `Encrypter` / `Decrypter` rather than reimplementing
  sealed-box/X25519 behavior in app or keeper code.
- Treat `Manager.sign({ pre, path })` as keeper-state addressing, not as a raw
  derivation-string passthrough. `path` identifies a managed key lot by
  `(ridx, kidx)`; `salty` managers may reconstruct it from persisted derivation
  parameters, while `randy` managers can only resolve it back to stored signers.
- Treat `packages/keri/src/core/keeper-crypto.ts` as a compatibility wrapper,
  not a true ownership layer. New encryption/decryption behavior belongs in CESR
  primitives first.

## Ownership Heuristics

- CESR correctness or stream semantics:
  - `packages/cesr/src/core`, `packages/cesr/src/parser`,
    `packages/cesr/src/primitives`
- Human-readable stream output:
  - `packages/cesr/src/annotate`
- Runtime persistence/LMDB:
  - `packages/keri/src/db/core`, `packages/keri/src/db/basing.ts`
- ACDC/TEL/IPEX protocol behavior:
  - `packages/keri/src/vdr`, `packages/keri/src/app/ipex/ipexing.ts`,
    `packages/keri/src/app/ipex/ipex-credentialing.ts`,
    `packages/keri/src/app/credentials/verifying.ts`
- Verifier application policy, workflow records and webhooks:
  - `packages/verifier/src`
  - Tufa keeps `src/cli/commands/verifier.ts` and its real CLI workflow test.
- Delegation, multisig, and endpoint-role workflow:
  - `packages/keri/src/app/identity/delegating.ts`,
    `packages/keri/src/app/multisig/grouping.ts`,
    `packages/keri/src/app/identity/endpoint-roleing.ts`,
    `packages/keri/src/cli/messaging/multisig.ts`
- CLI/server orchestration:
  - `packages/tufa/**`

## Shared protocol and messenger ownership

Reactor owns awaited source/byte ingress. ProtocolProcessor owns serialized protocol
processing, shared semantic handlers, reply capture and escrow publication.
TCPMessenger and HTTPMessenger own actual delivery attempts and input-specific
Kevery/parser lifetimes. Poster owns FIFO delivery and concrete completion outcomes;
unobserved failures are reported without retaining recovery history. QueryCoordinator
retains separate continuations and signed request work.
See the [runtime contract](design-docs/runtime/INGRESS_AND_EGRESS.md).
