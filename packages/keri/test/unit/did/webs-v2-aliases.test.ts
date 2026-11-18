/** did:webs designated aliases held in a public ACDC v2 registry: issue, publish, resolve and the resolver checks. */
import { BlindState, concatBytes, makeBlindState, type SerderACDC, Vrsn_2_0 } from "cesr-ts";
import { type Operation, run } from "effection";
import { assertEquals, assertExists, assertInstanceOf, assertStringIncludes } from "jsr:@std/assert";
import { RegistryAuthor } from "../../../src/acdc/authoring.ts";
import { acdcmap, blindate } from "../../../src/acdc/messaging.ts";
import type { RegistryDisclosure } from "../../../src/acdc/regeventing.ts";
import { publicOpeningAttachment } from "../../../src/acdc/registering.ts";
import type { Hab, Habery } from "../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../src/app/identity/lmdb-habery.ts";
import {
  type AgentRuntime,
  createAgentRuntime,
  settleRuntimeIngress,
} from "../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../../../src/app/transport/http-client.ts";
import { Receiptor } from "../../../src/app/witness/receipting.ts";
import { ValidationError } from "../../../src/core/errors.ts";
import { messagize } from "../../../src/core/protocol-serialization.ts";
import {
  bindRegistryDesignatedAliases,
  designatedAliasSource,
  generateDidWebsArtifacts,
  pinRegistryDesignatedAliasesSchema,
  REGISTRY_DESIGNATED_ALIASES_SCHEMA_SAID,
  RegistryDesignatedAliasSource,
  resolveDidWebs,
  revokeRegistryDesignatedAliases,
} from "../../../src/did/index.ts";
import { httpClient } from "../../support/http-client.ts";

/** One v2-only issuer runtime and one v2-only clean resolver runtime. */
interface Fixture {
  readonly issuer: Habery;
  readonly issuerRuntime: AgentRuntime;
  readonly resolver: Habery;
  readonly resolverRuntime: AgentRuntime;
  readonly hab: Hab;
  readonly author: RegistryAuthor;
  readonly did: string;
  /** Artifacts served to the resolver; tests replace them to model a dishonest host. */
  served: { didJson: Uint8Array; keriCesr: Uint8Array };
}

function* withFixture(body: (fixture: Fixture) => Operation<void>): Operation<void> {
  const issuer = yield* createHabery({ name: `dws-v2-issuer-${crypto.randomUUID()}`, temp: true, skipConfig: true });
  const resolver = yield* createHabery({
    name: `dws-v2-resolver-${crypto.randomUUID()}`,
    temp: true,
    skipConfig: true,
  });
  const issuerRuntime = yield* createAgentRuntime(issuer, new FetchHttpClient(), systemClock, { reger: null });
  let fixture!: Fixture;
  const resolverRuntime = yield* createAgentRuntime(
    resolver,
    httpClient((url) =>
      new Response(Uint8Array.from(url.endsWith("did.json") ? fixture.served.didJson : fixture.served.keriCesr))
    ),
    systemClock,
    { reger: null },
  );
  try {
    const hab = issuer.makeHab("issuer", undefined, { toad: 0 });
    const receiptor = new Receiptor(issuer, issuerRuntime.protocol, issuerRuntime.http, systemClock);
    fixture = {
      issuer,
      issuerRuntime,
      resolver,
      resolverRuntime,
      hab,
      author: new RegistryAuthor(issuerRuntime.acdc!, receiptor),
      did: `did:webs:example.com:dws:${hab.pre}`,
      served: { didJson: new Uint8Array(), keriCesr: new Uint8Array() },
    };
    yield* body(fixture);
  } finally {
    yield* resolverRuntime.close();
    yield* issuerRuntime.close();
    yield* resolver.close(true);
    yield* issuer.close(true);
  }
}

/** Serve what the honest host generates now. */
function publish(fixture: Fixture): void {
  const artifacts = generateDidWebsArtifacts(fixture.issuer, designatedAliasSource(fixture.issuerRuntime), {
    did: fixture.did,
  });
  fixture.served = { didJson: artifacts.didJson, keriCesr: artifacts.keriCesr };
}

function* resolve(fixture: Fixture) {
  return yield* resolveDidWebs(
    fixture.resolver,
    designatedAliasSource(fixture.resolverRuntime),
    fixture.resolverRuntime.reactor,
    fixture.resolverRuntime.http,
    { did: fixture.did },
  );
}

/** The resolver's v2 source after it has taken in `messages` and nothing else. */
function* ingest(fixture: Fixture, messages: Uint8Array[]): Operation<RegistryDesignatedAliasSource> {
  yield* settleRuntimeIngress(fixture.resolverRuntime, messages);
  pinRegistryDesignatedAliasesSchema(fixture.resolver.db);
  return new RegistryDesignatedAliasSource(fixture.resolverRuntime.acdc!.store, fixture.resolver.db);
}

/** The issuer's DA registry TEL and ACDC, re-framed so a test can alter one piece. */
interface RegistryEvidence {
  readonly kel: Uint8Array[];
  readonly events: SerderACDC[];
  readonly openings: (RegistryDisclosure | null)[];
  readonly acdc: (said: string) => SerderACDC;
}

function evidence(fixture: Fixture, regk: string): RegistryEvidence {
  const store = fixture.issuerRuntime.acdc!.store;
  const events = store.acceptedTel(regk);
  return {
    kel: [...fixture.issuer.db.clonePreIter(fixture.hab.pre)],
    events,
    openings: events.map((event) => event.ilk === "bup" ? store.publicOpening(event.said!) : null),
    acdc: (said) => store.credential(said)!,
  };
}

function telFrame(event: SerderACDC, opening: RegistryDisclosure | null): Uint8Array {
  return messagize(event, opening ? publicOpeningAttachment(opening) : new Uint8Array(), { gvrsn: Vrsn_2_0 });
}

function acdcFrame(acdc: SerderACDC): Uint8Array {
  return messagize(acdc, new Uint8Array(), { gvrsn: Vrsn_2_0 });
}

Deno.test("did/webs v2 - a clean resolver given only keri.cesr resolves the designated aliases", async () => {
  await run(() =>
    withFixture(function*(fixture) {
      const dids = [fixture.did, `did:keri:${fixture.hab.pre}`];
      const bound = yield* bindRegistryDesignatedAliases(fixture.author, { alias: "issuer", dids });
      assertEquals([bound.state, bound.replaced, bound.aliases], ["issued", null, [...dids].sort()]);
      const acdc = fixture.issuerRuntime.acdc!.store.credential(bound.credential)!;
      assertEquals([acdc.schema, acdc.regid, acdc.issuer, acdc.issuee], [
        REGISTRY_DESIGNATED_ALIASES_SCHEMA_SAID,
        bound.registry,
        fixture.hab.pre,
        null,
      ]);
      publish(fixture);

      const resolved = yield* resolve(fixture);
      assertEquals(resolved.document.id, fixture.did);
      assertEquals(resolved.document.alsoKnownAs, [...dids].sort());
      // The resolver now holds the body, the TEL and the head opening, all from the stream.
      const store = fixture.resolverRuntime.acdc!.store;
      assertEquals(store.credential(bound.credential)?.said, bound.credential);
      assertEquals(store.head(bound.registry)?.qb64, bound.event);
      assertExists(store.publicOpening(bound.event));
    })
  );
});

Deno.test("did/webs v2 - keri.cesr orders KEL, rip, each bup with its opening, then the bare ACDC", async () => {
  await run(() =>
    withFixture(function*(fixture) {
      const bound = yield* bindRegistryDesignatedAliases(fixture.author, { alias: "issuer", dids: [fixture.did] });
      publish(fixture);
      const proof = evidence(fixture, bound.registry);
      const expected = concatBytes(
        ...proof.kel,
        ...proof.events.map((event, index) => telFrame(event, proof.openings[index])),
        acdcFrame(proof.acdc(bound.credential)),
      );
      assertEquals(fixture.served.keriCesr, expected);
      assertEquals(proof.openings.map((opening) => opening === null), [true, false]);
    })
  );
});

Deno.test("did/webs v2 - a revoked head yields no aliases and still publishes every bup with its opening", async () => {
  await run(() =>
    withFixture(function*(fixture) {
      const bound = yield* bindRegistryDesignatedAliases(fixture.author, { alias: "issuer", dids: [fixture.did] });
      const revoked = yield* revokeRegistryDesignatedAliases(fixture.author, { alias: "issuer" });
      assertEquals([revoked.state, revoked.credential], ["revoked", bound.credential]);
      assertEquals(designatedAliasSource(fixture.issuerRuntime).active(fixture.hab.pre), []);
      publish(fixture);

      const proof = evidence(fixture, bound.registry);
      assertEquals(proof.events.map((event) => event.ilk), ["rip", "bup", "bup"]);
      assertEquals(proof.openings.map((opening) => opening?.ts.text ?? null), [null, "issued", "revoked"]);
      // The ACDC is published only while an issued head names it.
      assertEquals(
        fixture.served.keriCesr,
        concatBytes(...proof.kel, ...proof.events.map((event, index) => telFrame(event, proof.openings[index]))),
      );
      const resolved = yield* resolve(fixture);
      assertEquals(resolved.document.alsoKnownAs, undefined);
      assertEquals(fixture.resolverRuntime.acdc!.store.head(bound.registry)?.qb64, revoked.event);
    })
  );
});

Deno.test("did/webs v2 - replacement is one issued bup and the replaced ACDC is rejected", async () => {
  await run(() =>
    withFixture(function*(fixture) {
      const first = yield* bindRegistryDesignatedAliases(fixture.author, { alias: "issuer", dids: [fixture.did] });
      const next = `did:webs:example.org:dws:${fixture.hab.pre}`;
      const second = yield* bindRegistryDesignatedAliases(fixture.author, { alias: "issuer", dids: [next] });
      assertEquals([second.registry, second.replaced], [first.registry, first.credential]);
      const proof = evidence(fixture, first.registry);
      assertEquals(proof.events.map((event) => event.sad!.n), ["0", "1", "2"]);
      assertEquals(proof.openings[2]?.td.nonce, second.credential);
      assertEquals(proof.openings[2]?.ts.text, "issued");
      publish(fixture);
      assertEquals((yield* resolve(fixture)).document.alsoKnownAs, [next]);

      const replaced = proof.acdc(first.credential);
      assertEquals(fixture.resolverRuntime.protocol.registry!.processAcdc(replaced), {
        kind: "reject",
        reason: "disclosure",
        said: first.credential,
      });
      assertEquals(fixture.resolverRuntime.acdc!.store.credential(first.credential), null);
    })
  );
});

Deno.test("did/webs v2 - a missing or tampered head opening yields no aliases", async () => {
  await run(() =>
    withFixture(function*(fixture) {
      const bound = yield* bindRegistryDesignatedAliases(fixture.author, { alias: "issuer", dids: [fixture.did] });
      const proof = evidence(fixture, bound.registry);
      const [rip, bup] = proof.events;
      const opening = proof.openings[1] as BlindState;
      const acdc = proof.acdc(bound.credential);
      const forged = (field: "u" | "td" | "ts"): BlindState =>
        BlindState.fromSad({
          d: opening.d.nonce,
          u: field === "u" ? makeBlindState({ sn: 1 }).u.nonce : opening.u.nonce,
          td: field === "td" ? fixture.hab.kever!.serder.said! : opening.td.nonce,
          ts: field === "ts" ? "revoked" : opening.ts.text,
        });
      const cases: [string, RegistryDisclosure | null][] = [
        ["stripped", null],
        ["u", forged("u")],
        ["td", forged("td")],
        ["ts", forged("ts")],
      ];
      for (const [label, candidate] of cases) {
        yield* withFixture(function*(clean) {
          const source = yield* ingest(clean, [...proof.kel, telFrame(rip, null), telFrame(bup, candidate)]);
          assertEquals(
            [label, clean.resolverRuntime.protocol.registry!.processAcdc(acdc).kind],
            [label, "reject"],
          );
          assertEquals([label, source.active(fixture.hab.pre)], [label, []]);
        });
      }
      // The untampered evidence does resolve on a clean resolver.
      yield* withFixture(function*(clean) {
        const source = yield* ingest(clean, [
          ...proof.kel,
          telFrame(rip, null),
          telFrame(bup, opening),
          acdcFrame(acdc),
        ]);
        assertEquals(source.active(fixture.hab.pre).map((item) => item.aliases), [[fixture.did]]);
      });
    })
  );
});

Deno.test("did/webs v2 - dropping the revoking bup while keeping its KEL seal fails resolution", async () => {
  await run(() =>
    withFixture(function*(fixture) {
      const bound = yield* bindRegistryDesignatedAliases(fixture.author, { alias: "issuer", dids: [fixture.did] });
      publish(fixture);
      const stale = fixture.served.didJson;
      yield* revokeRegistryDesignatedAliases(fixture.author, { alias: "issuer" });
      const proof = evidence(fixture, bound.registry);
      // The host serves the current KEL (with the revocation's seal) but withholds the revoking bup.
      fixture.served = {
        didJson: stale,
        keriCesr: concatBytes(
          ...proof.kel,
          telFrame(proof.events[0], null),
          telFrame(proof.events[1], proof.openings[1]),
          acdcFrame(proof.acdc(bound.credential)),
        ),
      };
      let failure: unknown;
      try {
        yield* resolve(fixture);
      } catch (error) {
        failure = error;
      }
      assertInstanceOf(failure, ValidationError);
      assertStringIncludes(failure.message, "does not match");
      const source = new RegistryDesignatedAliasSource(fixture.resolverRuntime.acdc!.store, fixture.resolver.db);
      assertEquals(fixture.resolverRuntime.acdc!.store.head(bound.registry)?.qb64, proof.events[1].said);
      assertEquals(source.active(fixture.hab.pre), []);
    })
  );
});

Deno.test("did/webs v2 - an ACDC with a foreign registry or issuer is rejected", async () => {
  await run(() =>
    withFixture(function*(fixture) {
      const bound = yield* bindRegistryDesignatedAliases(fixture.author, { alias: "issuer", dids: [fixture.did] });
      const proof = evidence(fixture, bound.registry);
      const genuine = proof.acdc(bound.credential);
      const other = fixture.issuer.makeHab("other", undefined, { toad: 0 });
      const sections = {
        schema: genuine.sad!.s as string,
        attribute: genuine.sad!.a as never,
        rule: genuine.sad!.r as never,
      };
      // Foreign rd: the issuer's own ACDC naming a registry the resolver does not hold.
      const foreignRegistry = acdcmap(fixture.hab.pre, { ...sections, regid: other.kever!.serder.said! });
      // Foreign issuer: another AID's ACDC naming this registry, disclosed by this registry's head.
      const foreignIssuer = acdcmap(other.pre, { ...sections, regid: bound.registry });
      const head = proof.events[1];
      const opening = makeBlindState({ sn: 2, acdc: foreignIssuer.said!, state: "issued" });
      const update = blindate(bound.registry, head.said!, opening.d.nonce, { sn: 2 });
      fixture.hab.interact({ data: [{ i: bound.registry, s: "2", d: update.said }] });
      const kel = [...fixture.issuer.db.clonePreIter(fixture.hab.pre)];

      yield* withFixture(function*(clean) {
        const source = yield* ingest(clean, [
          ...kel,
          telFrame(proof.events[0], null),
          telFrame(head, proof.openings[1]),
          telFrame(update, opening),
        ]);
        const intake = clean.resolverRuntime.protocol.registry!;
        assertEquals(clean.resolverRuntime.acdc!.store.head(bound.registry)?.qb64, update.said);
        assertEquals(intake.processAcdc(foreignIssuer), {
          kind: "reject",
          reason: "binding",
          said: foreignIssuer.said!,
        });
        assertEquals(intake.processAcdc(foreignRegistry), {
          kind: "reject",
          reason: "registry",
          said: foreignRegistry.said!,
        });
        assertEquals(source.active(fixture.hab.pre), []);
      });
    })
  );
});
