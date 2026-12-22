# keri-ts Working Instructions

## Purpose

Keep agent sessions low-drift, easy to rehydrate, and aligned with current
`keri-ts` parity rules.

## Session Start Protocol (Required)

At the start of each new task thread, read:

1. `AGENTS.md`
2. `.agents/PROJECT_LEARNINGS.md`
3. Only the task-relevant topic learnings docs from that index
4. Only the task-relevant ADRs, contracts, or plan docs those topic docs point
   to
5. KERIpy at `$HOME/enc/keri/core/python/keripy` whenever parity or expected
   behavior is uncertain

Then produce:

1. A 10-bullet current-state summary
2. A concise plan for the requested task

## End-of-Task Handoff (Required)

For significant changes, update:

1. The relevant topic learnings doc(s)
2. `.agents/PROJECT_LEARNINGS.md` with the cross-topic takeaway if one exists
3. Any ADR/design doc whose contract changed

Use the templates in `.agents/PROJECT_LEARNINGS.md`.

## Changeset Discipline

Before opening, publishing, or finalizing any PR, ensure the branch includes a
non-README `.changeset/*.md` file. Use:

- `deno task release:changeset` for publishable package changes
- `deno task release:changeset:empty` for tooling, docs, tests, or other
  no-release changes

Run `deno task changeset:check` before PR handoff. PR summaries must state
whether the changeset is release-impacting or empty/no-release.

## Test Scope

Test supported behavior and failure contracts. Do not add or retain tests or lint
blacklists whose sole purpose is proving discarded APIs, options or designs stay absent.

## PR Validation Scope

Use `docs/reference/PR_TEST_SCOPE.md` for PR-description CI controls. During this
cleanup goal, validate the relevant units locally and record exact-head credit
instead of duplicating them in CI. Select only applicable interop/package checks.
Run the broad battery about every 20 implementation PRs and repair regressions
before continuing. Static checks and changesets remain mandatory; final release
qualification is never replaced by scoped PR checks.

## Learnings Policy

Use a hierarchical memory model:

1. `.agents/PROJECT_LEARNINGS.md` is the routing layer and cross-topic memory
2. `.agents/learnings/PROJECT_LEARNINGS_*.md` hold topic-specific durable rules

Compaction rules:

- Treat learnings as rehydration memory, not audit history
- Prefer rewrite-in-place over append-only growth
- Update the owning subject in place; do not append milestone or session diaries
- Keep execution in `docs/plans`, behavior in `docs/design-docs`, dated evidence
  in `docs/reports`, and examples/inventories in `docs/reference`
- Use `docs/README.md` for subject routing and `docs/plans/PARITY_ROADMAP.md`
  for the existing parity sequence
- If a doc grows noisy, compact it before splitting it
- If a topic doc grows past roughly 250 lines, split only when doing so improves
  clarity

Do not store routine file inventories, test transcripts, or micro-step
chronology unless they are themselves durable operational knowledge.

## Normative Rules

### Parser Contract

- ADR-0012 requires buffered complete-enclosure decoding. Progressive traversal,
  parser cursors/staging, FrameIntake and TcpRead are removed.
- Buffer complete counted enclosures before synchronous decoding. Concrete input
  operations own cancellation and joined I/O cleanup; finite parser/codec APIs
  have no lifetime options. Historical early-delivery rules are superseded.
- `docs/design-docs/cesr/CESR_PARSER_STATE_MACHINE_CONTRACT.md` is normative for
  parser lifecycle work
- Keep contract, tests, and parity vectors in sync when parser behavior changes

### Component Flows and Explicit Contracts

- `docs/adr/adr-0013-simple-component-flows.md` is normative for component
  ownership, scheduling, decisions, resource lifetime, and explicit contracts.
- Independently progressing siblings exchange concrete records through flows
  wired by composition; do not pass runtime-shaped component bundles.
- Decisions carry data. Owners persist within their transaction and publish
  live state, facts and requests after commit. Reactor is not a general callback scheduler.
- Open metadata bags require a specific local justification. Never drive domain
  behavior from diagnostic keys; validate unknown input and preserve known types.
- No application memory budgeting: parsers, codecs, domain, queues, storage,
  replay, runtime and CLI must not carry policies, credits or estimates. Only a
  minimal private socket constraint with production evidence may remain.
  The accepted narrow exception is Tholder's configurable `maxWeights` and
  `maxSithLength` deployment caps. Set them before concurrent processing; they
  are not protocol maxima or permission for general accounting/policy plumbing.
- Remove outboxes and unsupported mailbox/KRAM acknowledgement durability. Keep
  KERIpy protocol state and actual cleanup. Old keri-ts API/data compatibility
  is not required: no shims, migration readers or new-to-old version tests.
- Refactor ownership/contracts first; change behavior in a cohesive follow-up.

### State-Machine Control Flow

For `Kever`, `Kevery`, escrows, and similar processors:

- `docs/adr/adr-0005-kel-decision-control-flow.md` is normative
- Normal remote-processing outcomes should be typed decisions, not thrown
  exceptions
- `Kever`/future state machines decide validity
- `Kevery`/future orchestrators own routing, escrow persistence, duplicate
  handling, and post-acceptance side effects
- Prefer the explicit decision taxonomy when it fits:
  - `accept`
  - `duplicate`
  - `escrow`
  - `reject`
- Reserve exceptions for invariant failures, corrupt durable state,
  infrastructure failures, or programmer misuse

### Maintainer Docstrings

For new modules, classes, and functions:

- Add concise maintainer-oriented docstrings
- Document responsibilities, invariants, and boundary contracts
- Port KERIpy maintainer-facing docs in the same change when porting a KERIpy
  class
- Preserve meaning, not wording; call out TypeScript/runtime divergences

### Interop Debugging

- Prefer targeted `tufa db dump` inspection over ad hoc LMDB scripts
- Use the narrowest selector that answers the question
- Treat `tufa db dump` as a comparison seam for both `.tufa` and `.keri` stores

### Hosted Identity Selection

- One long-lived host/runtime serves a Habery or command invocation; hosted AID
  selection is separate from listener topology
- Do not auto-host every local Hab
- Treat signatory, keeper, and AEID-related identities as non-user-facing by
  default unless the task proves otherwise

## Scope Guardrails

- Prefer readability-first implementation unless an approved perf phase says
  otherwise
- Do not add perf-oriented complexity without an explicit perf plan
- Preserve KERIpy protocol interoperability. Previous `keri-ts` API/data
  compatibility is not required; add no shims, migration readers or new-to-old
  version tests
- Treat exact KERI CBOR byte parity as a project rule; route protocol/storage
  CBOR through the shared CESR codec rather than direct `cbor-x` use

## Design Bias

- Optimize for learner/maintainer comprehension
- Extract small domain-named helpers when they clarify real policy or invariants
- Do not abstract merely to reduce line count
- Prefer explicit typed contracts and exhaustive mappings over stringly runtime
  indirection
- For CESR/TLV parsing, favor deterministic behavior and explicit invariants
  over flexibility by accident
- Keep function signatures plain: parameters and return types are primitives
  or named types, never inline unions, intersections, object literals,
  Pick/Omit, or destructuring with an inline type. Declare each named type once
  beside what it describes (a route union beside the route constants). When
  several functions pass the same cluster of values, give the cluster a class
  if it has an invariant or behaviour, a named interface if it is only data,
  and neither if one plain collaborator will do. `Pick<...>` fields inside a
  named deps interface stay (the workflow contract's narrow declared deps).
- Do not use `extends` only to share helpers or injected dependencies; pass a
  collaborator. `extends` is for error taxonomies, codec/record families that
  mirror KERIpy, and bases with abstract or overridden hooks.
