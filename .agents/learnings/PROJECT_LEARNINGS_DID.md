# DID learnings

Static Tufa artifact files are response-owned: open without reading, read on demand,
and join pending file work and close. The request signal owns
acquisition only; host shutdown closes unconsumed bodies. File extent capture is not a content snapshot.

DID Webs resolution ingests keri.cesr, reconstructs the document from KERI and
registry state and compares hosted did.json. Hosted JSON alone is not verification.
`DesignatedAliasSource` (designated-aliases.ts) is the one seam to the registry:
projection reads `active(aid)`, keri.cesr appends `messages(aid)`. Projection,
artifacts and resolution take Habery plus a source, never a Regery; resolution also
takes Reactor and the HTTP client. Adapters select the source with
`designatedAliasSource(runtime)`; no VDR registry selects the empty source, so a
runtime built with `reger: null` hosts and resolves documents without
`alsoKnownAs`. Legacy binding still takes the concrete Regery.
Artifact headers and streaming bytes use HttpClient.open, preserving header-only
URL fallback decisions. CESR resolution streams through the supplied Reactor;
only genuine EOF followed by escrow processing permits full-document comparison.
Late failure preserves independently accepted state. Explicit opening TransportError
and HTTP refusals may use the existing URL fallback; arbitrary injected, body/parser,
storage and cancellation failures propagate. Hosted JSON is collected and parsed
before comparison; there is no application byte cap, credit or copy lease.
Artifact generation still collects histories. Preserve comparison, captured
replay/proof ordering and accepted alias cutoffs.
Numeric, flat/nested weighted and multi-clause thresholds project through
ConditionalProof2022 without reducing them to a scalar threshold.

Static artifacts and dynamic hosting share the generator; dynamic hosts select
prefixes explicitly. Dynamic did.json uses the JSON-only artifact entry point,
preserving local-AID checks, schema pinning and document bytes without opening
CESR replay.
Universal Resolver path handling accepts encoded DID input
without decoding method-specific host-port %3A into a raw DID separator.

Alias selection uses the existing wallet issuer/schema indexes and ordinary
credential reads. Do not reintroduce alias metadata reservations, native decoder
interception, released ID owners or callback-only credential access. The unused
capture module and bounded clone helper were removed; active-state selection
remains in designated-aliases.ts.

Document projection borrows Habery and the alias source directly; the legacy
active-alias query takes Regery. Those functions must not receive AgentRuntime or
start intake workers.
Schema pinning borrows Baser, private alias replay/lookup borrows Regery and
artifact fetching borrows the HTTP client. None receives a root to discover those
dependencies. Application resolution/artifact entry points select the actual state owners.
did:keri resolution is a synchronous projection over Habery/Regery. The CLI queues
supplied OOBIs and owns finite workers through convergence and joined shutdown.
HTTP resolution queues OOBIs and observes its existing host under an elapsed
request deadline; it never starts another set of host consumers. Complete every
supplied introduction before projection, including when the target's key state
arrives before other requested introductions. Failed introduction cannot create
accepted key state. Metadata rendering belongs to the CLI/HTTP adapter.

v2 designated aliases live in a public ACDC v2 registry under a provisional
schema; the [v2 alias design](../../docs/design-docs/credentials/DID_WEBS_V2_DESIGNATED_ALIASES.md)
owns stream order, intake and the eight resolver checks, including head-is-current.
Legacy designated aliases use ordinary registry-backed credentials and a SAID-checked
JSON schema. Current binding revokes the issuer/schema's active credentials before
issuing replacement; read the actual designated-aliases.ts contract before changing
semantics. Only accepted, unrevoked aliases feed document and artifact generation.

keri.cesr is not an OOBI reply bundle: replay controller/delegation KEL once, then
append stored witness/agent/mailbox location and role replies. Calling replyEndRole
per role repeats controller KEL. Witness recovery and explicit endpoint-role proof
are separate evidence needs.

Tufa owns dws/dkr CLI; `@keri-ts/hosting` `runDidWebsHost`/`createDidWebsHandler`
compose the artifact and resolver routes over a borrowed runtime for embedding;
runtime exports own resolution/generation.
Embedded Python resolver dependencies are independently pinned and imported. A KLI
upgrade does not qualify that environment; see the [reference inventory][pins].

[pins]: ../../docs/plans/qualification/REFERENCE_ENVIRONMENTS.md
