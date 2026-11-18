# did:webs designated aliases on an ACDC v2 registry

did:webs `alsoKnownAs` comes from a designated-aliases (DA) ACDC. In keri-ts the DID document,
`keri.cesr` and resolution read it through one seam, `DesignatedAliasSource`
(`packages/keri/src/did/webs/designated-aliases.ts`): `active(aid)` feeds `alsoKnownAs`,
`messages(aid)` is appended to `keri.cesr`. `designatedAliasSource(runtime)` combines the legacy
VDR source and the v2 registry source the runtime has, or returns the empty source. An identifier
with no DA credential has no `alsoKnownAs` and still resolves.

## Schema (provisional)

The pinned v1 DA schema (`EN6Oh5XSD5_q2Hgu-aqpdfbVepdpYpFlgz6zvJL5b_r5`) requires `ri` and
forbids other properties, so a v2 ACDC, which carries `rd`, cannot satisfy it. keri-ts mints a
provisional v2 schema, `designated-aliases-v2-schema.json`, SAID
`EMeekrcwXpb0ZnXJlr0Zg_-ghpTSvGE_qZDIF5o-wOZM` (`REGISTRY_DESIGNATED_ALIASES_SCHEMA_SAID`). It is
the v1 schema in Draft 2020-12 with `rd` for `ri` and a required `t: "acm"`. It is not adopted by
the did:webs specification; the SAID changes if the specification settles a different v2 schema.

## Issue, replace, revoke

One public v2 registry per identifier, named `dws-designated-aliases`, with no custody. The ACDC
is untargeted, `rd` is the registry. `bindRegistryDesignatedAliases(author, options)` issues with
`bup(td = ACDC, ts = "issued")` and a public opening (the whole `[d, u, td, ts]` block, a
`BlindedStateQuadruples` group, random `u`). Binding again replaces with one more issued `bup`; no
revocation precedes it, because a head names exactly one ACDC. `revokeRegistryDesignatedAliases`
writes `bup(td, "revoked")`. Both run over `RegistryAuthor`; group AIDs are refused there.

## keri.cesr

Order: delegation chain; controller KEL with anchoring events and receipts; endpoint replies;
per DA registry the `rip`, every `bup` with its own opening attached (revoked ones too), then the
bare ACDC only while an issued head names it. A registry is a DA registry when its head opening
names a retained ACDC of the v2 DA schema, so registries without public openings are never
published. The ACDC carries no signature: the chain is KEL seal, `bup`, blinded state SAID,
`td`, plus `acdc.rd == rip.d` and `acdc.i == rip.i`.

## Intake and storage

A bare v2 ACDC (`pvrsn` 2 with `rd`) on a stream goes to `RegistryObserver.processAcdc`; v1
bodies still go to the legacy verifier. The body is retained in `RegBaser.creds.` (keri-ts only)
when its registry's accepted head is a `bup` whose retained public opening names it, the
accepted TEL vets against the KEL and the binding is mutual. `ts` is not judged at intake. There
is no escrow: a body that arrives before its TEL is refused.

## Resolver checks

The v2 source re-checks on every read, in order, and a failure yields no aliases, so a hosted
`did.json` that claims them no longer matches and resolution fails:

1. the KEL replays and anchors are witnessed (`vet`);
2. `rip.i` is the identifier and the `rip` is anchored;
3. the `bup` chain is contiguous and each event is anchored;
4. no seal on the issuer's current KEL branch names a later ordinal of the registry than the head
   (`registryHeadIsCurrent`), so a host cannot drop the revoking `bup` undetected;
5. the head opening vets against `bup.b`;
6. `td` is the ACDC SAID and `ts` is `issued`;
7. the binding is mutual;
8. the ACDC validates against the v2 DA schema.

A host that also withholds the KEL tail is the ordinary stale-KEL limit.

## Divergence from KERIpy

KERIpy `v2-spec` clones TELs as bare bodies and has no stream intake for a bare v2 ACDC, no ACDC
body table and no head-is-current check. Python did-webs-resolver interoperability for v2
aliases is therefore not claimed.
