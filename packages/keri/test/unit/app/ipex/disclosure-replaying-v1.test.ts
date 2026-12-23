/**
 * Refill of KERI 1.0 IPEX history: the version-neutral disclosure and Apply-thread exports dispatch on the head
 * exchange's protocol version, so a v1 conversation is listed, exported and imported like a v2 one. The v1 stream
 * has no leading genus-version counter and carries what KERIpy `sendCredential` sends (KELs, registry TEL,
 * credential TEL, ACDC), because replaying a v1 Grant and Admit does not restore the credential by itself.
 *
 * The fixtures are the two-party runtimes of `issuance-fixtures.ts` driven with the v1 builders of
 * `ipex-credentialing.ts`; the exporter is always the holder, whose store holds the whole conversation.
 */
import {
  concatBytes,
  Counter,
  Saider,
  type SerderACDC,
  type SerderKERI,
  type Versionage,
  Vrsn_1_0,
  Vrsn_2_0,
} from "cesr-ts";
import { type Operation, run } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { importCredentialStream } from "../../../../src/app/credentials/credential-importing.ts";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import {
  exportApplyThread,
  exportDisclosureStream,
  listApplyThreads,
  listGroupDisclosures,
  replaySources,
} from "../../../../src/app/ipex/disclosure-replaying.ts";
import {
  type CredentialAdmitMessage,
  type CredentialGrantMessage,
  ipexCredentialAdmit,
  ipexCredentialGrant,
  processCredentialPresentationArtifacts,
} from "../../../../src/app/ipex/ipex-credentialing.ts";
import { ipexAgreeExn, ipexApplyExn, ipexOfferExn, ipexSpurnExn } from "../../../../src/app/ipex/ipexing.ts";
import { present, PresentationOperations } from "../../../../src/app/ipex/presenting.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import { Schemer } from "../../../../src/core/scheming.ts";
import { Credentialer } from "../../../../src/vdr/credentialing.ts";
import { type Party, party, refuses, scenario, TestClock } from "./issuance-fixtures.ts";

const NO_KRAM = { enabled: false } as const;

/** The schema both parties pin; the credential's attributes are `i` and `role`. */
function schemaSed(): Record<string, unknown> {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    required: ["v", "d", "i", "ri", "s", "a"],
    properties: {
      v: { type: "string" },
      d: { type: "string" },
      i: { type: "string" },
      ri: { type: "string" },
      s: { type: "string" },
      a: { type: "object", required: ["i", "role"], properties: { i: { type: "string" }, role: { type: "string" } } },
    },
  };
}

/** An issuer and a holder that know each other's KELs, and the schema both pin. */
interface V1Pair {
  clock: TestClock;
  issuer: Party;
  holder: Party;
  issuerHab: Hab;
  holderHab: Hab;
  schema: Schemer;
}

/** One v1 credential the issuer granted and the holder admitted. */
interface V1Holding extends V1Pair {
  creder: SerderACDC;
  grant: CredentialGrantMessage;
  admit: CredentialAdmitMessage;
}

/** The exchanges of a v1 Apply thread the holder answered with a Grant of the credential it holds. */
interface V1Thread {
  apply: SerderKERI;
  offer: SerderKERI;
  agree: SerderKERI;
  grant: SerderKERI;
}

function* openPair(): Operation<V1Pair> {
  const clock = new TestClock();
  const issuer = yield* party(clock, "V1Issuer", ["issuer"], undefined, false, NO_KRAM);
  const holder = yield* party(clock, "V1Holder", ["holder"], undefined, false, NO_KRAM);
  const issuerHab = issuer.habs[0];
  const holderHab = holder.habs[0];
  for (const [from, to] of [[issuer, holder], [holder, issuer]] as const) {
    for (const wire of from.hby.db.clonePreIter(from.habs[0].pre!, 0)) yield* to.runtime.reactor.processBytes(wire);
  }
  const schema = new Schemer({ sed: schemaSed() });
  issuer.hby.db.schema.pin(schema.said, schema);
  holder.hby.db.schema.pin(schema.said, schema);
  return { clock, issuer, holder, issuerHab, holderHab, schema };
}

/** Wire of `message` for a receiver, prefixed with the attachment genus counter of `genus`. */
function withGenus(genus: Versionage, wire: Uint8Array): Uint8Array {
  return concatBytes(Counter.makeGVC(genus), wire);
}

/** The issuer issues a credential to the holder, grants it at attachment genus `genus`, and the holder admits it. */
function* heldCredential(genus: Versionage = Vrsn_1_0): Operation<V1Holding> {
  const pair = yield* openPair();
  const { issuer, holder, issuerHab, holderHab, schema } = pair;
  const issuerVdr = issuer.runtime.vdr!;
  const registry = issuerVdr.makeRegistry("v1-registry", issuerHab);
  const credentialer = new Credentialer(issuer.hby, { reger: issuerVdr.reger, vry: issuerVdr.vry });
  const creder = credentialer.create({
    registry,
    schema: schema.said,
    recipient: holderHab.pre!,
    data: { role: "holder" },
  });
  credentialer.issue(registry, creder);

  const grant = ipexCredentialGrant({
    hby: issuer.hby,
    hab: issuerHab,
    reger: issuerVdr.reger,
    recipient: holderHab.pre!,
    credentialSaid: creder.said!,
    message: "grant",
    options: { gvrsn: genus },
  });
  for (const support of grant.support) yield* holder.runtime.reactor.processBytes(support);
  yield* holder.runtime.protocol.processEscrowsOnce();
  yield* holder.runtime.reactor.processBytes(withGenus(genus, grant.wire));
  yield* processCredentialPresentationArtifacts(holder.runtime.protocol, grant.artifacts);

  const admit = ipexCredentialAdmit({
    hab: holderHab,
    reger: holder.runtime.vdr!.reger,
    grant: grant.grant,
    message: "admit",
  });
  yield* holder.runtime.reactor.processBytes(withGenus(Vrsn_1_0, admit.wire), { local: true });
  assert(holder.runtime.exc.complete(grant.grant.said!), "the holder accepted the Grant");
  assert(holder.runtime.exc.complete(admit.admit.said!), "the holder accepted its Admit");
  return { ...pair, creder, grant, admit };
}

/** The issuer applies, the holder offers, the issuer agrees and the holder grants at attachment genus `genus`. */
function* answeredApply(held: V1Holding, genus: Versionage = Vrsn_1_0): Operation<V1Thread> {
  const { holder, issuerHab, holderHab, schema, creder } = held;
  const { reactor } = holder.runtime;

  const [apply, applyAtc] = ipexApplyExn(issuerHab, holderHab.pre!, "apply", schema.said, { role: "holder" });
  yield* reactor.processBytes(
    withGenus(Vrsn_1_0, concatBytes(issuerHab.endorse(apply, { pipelined: false }), applyAtc)),
  );

  const [offer, offerAtc] = ipexOfferExn(holderHab, "offer", creder, apply);
  yield* reactor.processBytes(
    withGenus(Vrsn_1_0, concatBytes(holderHab.endorse(offer, { pipelined: false }), offerAtc)),
    { local: true },
  );

  const [agree, agreeAtc] = ipexAgreeExn(issuerHab, "agree", offer);
  yield* reactor.processBytes(
    withGenus(Vrsn_1_0, concatBytes(issuerHab.endorse(agree, { pipelined: false }), agreeAtc)),
  );

  const grant = ipexCredentialGrant({
    hby: holder.hby,
    hab: holderHab,
    reger: holder.runtime.vdr!.reger,
    recipient: issuerHab.pre!,
    credentialSaid: creder.said!,
    message: "grant",
    options: { agree, gvrsn: genus },
  });
  yield* reactor.processBytes(withGenus(genus, grant.wire), { local: true });
  for (const exchange of [apply, offer, agree, grant.grant]) {
    assert(holder.runtime.exc.complete(exchange.said!), `the holder accepted ${exchange.route}`);
  }
  return { apply, offer, agree, grant: grant.grant };
}

/** A store with nothing in it and no habitats, as a wiped member's. */
function* emptyReceiver(): Operation<Party> {
  const receiver = yield* party(new TestClock(), "V1Receiver", [], undefined, false, NO_KRAM);
  return receiver;
}

/** Import `stream` into `receiver` through the finite credential importer. */
function* imports(receiver: Party, stream: Uint8Array) {
  const { runtime } = receiver;
  return yield* importCredentialStream(runtime.results, runtime.protocol, runtime.vdr!.reger, stream);
}

/** What an import could change in `receiver`: its exchanges, their reply rows and its escrows. */
function exchangeState(receiver: Party): string {
  const { db } = receiver.hby;
  return JSON.stringify({
    exns: [...db.exns.getTopItemIter()].map(([keys, body]) => [keys, body.said]),
    erpy: [...db.erpy.getTopItemIter()].map(([keys, said]) => [keys, said.qb64]),
    epse: [...db.epse.getTopItemIter()].map(([keys]) => keys),
  });
}

Deno.test("a v1 Grant and Admit are listed, exported without a genus counter, and refill an empty store", async () => {
  await run(function*() {
    const held = yield* heldCredential();
    const { holder, holderHab, issuerHab, creder, grant, admit } = held;
    const grantSaid = grant.grant.said!;
    const admitSaid = admit.admit.said!;

    assertEquals(listGroupDisclosures(holder.hby, holder.runtime.exc, holderHab.pre!), [{
      grant: grantSaid,
      admit: admitSaid,
      credential: creder.said!,
      registry: creder.regid,
      role: "holder",
    }]);
    const issuerView = listGroupDisclosures(holder.hby, holder.runtime.exc, issuerHab.pre!);
    assertEquals(issuerView.map((row) => [row.grant, row.role]), [[grantSaid, "issuer"]], "the sender is the issuer");

    const stream = yield* exportDisclosureStream(replaySources(holder.runtime), holderHab, grantSaid);
    const opening = new TextDecoder().decode(stream.slice(0, 5));
    assert(opening !== "-_AAA", "a v1 stream starts without a genus-version counter");

    const receiver = yield* emptyReceiver();
    receiver.hby.db.schema.pin(held.schema.said, held.schema);
    const result = yield* imports(receiver, stream);
    assertEquals(result.complete, true, `unaccepted: ${result.unaccepted}`);
    assertEquals(result.saved, [creder.said!]);
    assertEquals(receiver.runtime.vdr!.reger.saved.get([creder.said!])?.qb64, creder.said);
    assertEquals(receiver.hby.db.erpy.get([grantSaid])?.qb64, admitSaid);
    assert(receiver.runtime.exc.complete(admitSaid), "the receiver accepted the Admit");

    const before = exchangeState(receiver);
    const again = yield* imports(receiver, stream);
    assertEquals(again.complete, true, "a second import still reports the Admit accepted");
    assertEquals(exchangeState(receiver), before, "a second import adds nothing");
  });
});

Deno.test("a v1 Apply thread is listed, exported and refilled, and importing it again changes nothing", async () => {
  await run(function*() {
    const held = yield* heldCredential();
    const thread = yield* answeredApply(held);
    const { holder, holderHab, issuerHab } = held;
    const apply = thread.apply.said!;

    assertEquals(listApplyThreads(holder.hby, holder.runtime.exc, holderHab.pre!), [{
      apply,
      verifier: issuerHab.pre!,
      exchanges: [
        { said: apply, route: "/ipex/apply", sender: issuerHab.pre! },
        { said: thread.offer.said!, route: "/ipex/offer", sender: holderHab.pre! },
        { said: thread.agree.said!, route: "/ipex/agree", sender: issuerHab.pre! },
        { said: thread.grant.said!, route: "/ipex/grant", sender: holderHab.pre! },
      ],
    }]);

    const stream = yield* exportApplyThread(replaySources(holder.runtime), holderHab, apply);
    const receiver = yield* emptyReceiver();
    receiver.hby.db.schema.pin(held.schema.said, held.schema);
    const first = yield* imports(receiver, stream);
    assertEquals(first.complete, true, `unaccepted: ${first.unaccepted}`);
    for (const exchange of [thread.apply, thread.offer, thread.agree, thread.grant]) {
      assert(receiver.runtime.exc.complete(exchange.said!), `the receiver accepted ${exchange.route}`);
    }
    assertEquals(receiver.runtime.vdr!.reger.saved.get([held.creder.said!])?.qb64, held.creder.said);

    const before = exchangeState(receiver);
    const again = yield* imports(receiver, stream);
    assertEquals(again.complete, true);
    assertEquals(again.saved, []);
    assertEquals(exchangeState(receiver), before, "a second import adds nothing");
  });
});

Deno.test("a v1 thread with an exchange stored at attachment genus 2 is refused on export", async () => {
  await run(function*() {
    const held = yield* heldCredential();
    const thread = yield* answeredApply(held, Vrsn_2_0);
    const { holder, holderHab } = held;
    const sources = replaySources(holder.runtime);

    assertEquals(listApplyThreads(holder.hby, holder.runtime.exc, holderHab.pre!).length, 1);
    yield* refuses(() => exportApplyThread(sources, holderHab, thread.apply.said!), "attachment genus");
  });
});

Deno.test("a v2 Apply with a v1 answer recorded by an older store is not a thread", async () => {
  await run(function*() {
    const s = yield* scenario(1, () => {}, true, NO_KRAM);
    const issuerHab = s.issuer.habs[0];
    const holderHab = s.holder.habs[0];
    const ops = new PresentationOperations({
      hby: s.issuer.hby,
      rgy: s.issuer.rgy,
      exc: s.issuer.runtime.exc,
      receiptor: s.issuer.receiptor,
      reactor: s.issuer.runtime.reactor,
      protocol: s.issuer.runtime.protocol,
      delivery: { deliver: s.delivery },
      clock: s.clock,
      derived: s.derived,
      views: {
        issued: () => {
          throw new ValidationError("no issued credential");
        },
        issuedRegistry: () => undefined,
        held: () => Promise.reject(new ValidationError("no held credential")),
      },
      changes: { push: () => {} },
    });
    const { said } = yield* present(ops, {
      verb: "apply",
      hab: issuerHab,
      options: { recipient: holderHab.pre!, message: "apply", plan: [] },
    });
    yield* ops.processOnce();
    const { exc } = s.holder.runtime;
    assert(exc.complete(said), "the holder accepted the v2 Apply");

    // Intake now refuses a v1 answer to a v2 prior, but a store written before that fix can hold one, so the rows are
    // written directly: the v1 Spurn stored as accepted and recorded as the Apply's answer.
    const apply = s.holder.hby.db.exns.get([said])!;
    const [spurn] = ipexSpurnExn(holderHab, "no", apply);
    s.holder.hby.db.exns.pin([spurn.said!], spurn);
    s.holder.hby.db.erpy.pin([said], new Saider({ qb64: spurn.said! }));
    assert(exc.complete(spurn.said!), "the older store holds the v1 answer as accepted");

    assertEquals(listApplyThreads(s.holder.hby, exc, holderHab.pre!), []);
  });
});

Deno.test("a v1 export from a runtime with no registry store is refused", async () => {
  await run(function*() {
    const { holder, holderHab, grant } = yield* heldCredential();
    const withoutReger = { ...replaySources(holder.runtime), reger: null };
    yield* refuses(
      () => exportDisclosureStream(withoutReger, holderHab, grant.grant.said!),
      "needs the registry store",
    );
  });
});
