/**
 * What a hostile or careless peer cannot do to a DH round: queries that prove nothing, several Grants in one transaction,
 * Grants that would wait here without being counted, and floods of copies.
 */
import { concatBytes, type Kind, Kinds, parseBytes, Seqner, type SerderACDC, Vrsn_2_0 } from "cesr-ts";
import { run } from "effection";
import { assert, assertEquals, assertThrows } from "jsr:@std/assert";
import { DHKE_ROUTE, generateKeyPair } from "../../../../src/acdc/dhke-wire.ts";
import { DEFAULT_PARKED_LIMITS } from "../../../../src/app/exchanges/parked-limits.ts";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import { ipexExnBody } from "../../../../src/app/ipex/ipex-building.ts";
import { exchangeWire, IpexDiscloser } from "../../../../src/app/ipex/ipex-discloser.ts";
import { approveIssuanceExchange, issuanceStatus } from "../../../../src/app/ipex/issuance.ts";
import { envelopeFromFrame } from "../../../../src/app/protocol/parsering.ts";
import { TransIdxSigGroup } from "../../../../src/core/dispatch.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import { query, reply } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { Schemer } from "../../../../src/core/scheming.ts";
import { makeNowIso8601 } from "../../../../src/time/mod.ts";
import {
  complete,
  groupHolder,
  heldOf,
  isDh,
  kindsOf,
  opened,
  type QueryShape,
  rowOf,
  sendQuery,
  signedQuery,
  text,
} from "./dhke-fixtures.ts";
import { type Party, type Scenario, scenario, type Sent } from "./issuance-fixtures.ts";

/** A forged query, and which establishment event it names. */
interface ForgedShape extends QueryShape {
  /** The least byte of the sequence number, so that each forgery can name another event. */
  event?: number;
}

/** A query "from" `issuer` whose signature group names a far later establishment event and signs other bytes. */
function forgedQuery(s: Scenario, issuer: Hab, shape: ForgedShape): Uint8Array {
  const genuine = signedQuery(s, issuer, shape), kind: Kind = Kinds.json;
  const [group] = envelopeFromFrame(parseBytes(genuine.wire)[0]).tsgs;
  const body = query(DHKE_ROUTE, { x: shape.xid, pk: { [shape.regid]: generateKeyPair().publicKey } }, {
    pre: issuer.pre!,
    replyRoute: DHKE_ROUTE,
    pvrsn: Vrsn_2_0,
    kind,
    stamp: makeNowIso8601(new Date(s.clock.now() + (shape.offset ?? 0))),
  });
  const future = new TransIdxSigGroup(
    group.prefixer,
    new Seqner({ code: "0A", raw: new Uint8Array(16).fill(shape.event ?? 1) }),
    group.diger,
    group.sigers,
  );
  return messagize(body, { tsgs: [future], gvrsn: Vrsn_2_0 });
}

Deno.test("a forged query held beside the genuine one leaves one reply for the round, also after a restart", async () => {
  await run(function*() {
    let isLosing = true;
    const s = yield* scenario(), queries: Sent[] = [], replies: string[] = [];
    const { issuerOps, holderOps, reg, grant, issuer, holder } = yield* opened(s, (sent) => {
      if (isDh(sent, "qry")) queries.push(sent);
      if (isDh(sent, "rpy")) replies.push(text(sent.msg));
      return isLosing && isDh(sent, "qry");
    });
    yield* s.holder.runtime.reactor.processBytes(forgedQuery(s, issuer, { xid: grant, regid: reg.regid }));
    assertEquals(kindsOf(s, holder, grant), ["raw"]);
    approveIssuanceExchange(holderOps, grant);
    yield* s.holder.runtime.reactor.processBytes(queries[0].msg);
    assertEquals(heldOf(s, holder, grant), [], "an answered round holds nothing");
    yield* holderOps.processOnce();
    assertEquals(replies.length, 1);

    s.holder.runtime.ipex!.release(holder.pre!);
    const again = s.holderOwner({ delivery: holderOps.deps.delivery });
    approveIssuanceExchange(again, grant);
    yield* s.holder.runtime.reactor.processBytes(queries[0].msg);
    yield* again.processOnce();
    assertEquals([replies.length, new Set(replies).size], [2, 1], "the restarted holder sends the same reply");
    isLosing = false;
    yield* complete(s, issuerOps, again, grant);
    const ready = issuanceStatus(again, grant);
    assertEquals(ready.state === "active" && ready.phase, "awaitingAdmitConsent");
    const [left, right] = [issuer, holder].map((hab) => hab.mgr.getRegistryRoot(hab.pre!, reg.regid)!.qb64);
    assertEquals(left, right);
  });
});

Deno.test("a forged query removes no genuine unread one, and four unread ones are kept", async () => {
  await run(function*() {
    const s = yield* scenario(), { reg, grant, issuer, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
    const rotation = issuer.rotate(), shape = { xid: grant, regid: reg.regid };
    yield* sendQuery(s, issuer, shape);
    for (let i = 0; i < 6; i++) yield* s.holder.runtime.reactor.processBytes(forgedQuery(s, issuer, shape));
    assertEquals(kindsOf(s, holder, grant), ["raw", "raw", "raw", "raw"]);
    yield* s.holder.runtime.reactor.processBytes(rotation);
    const dh = s.holder.runtime.ipex!.individualDhke(holder);
    dh.approve(grant);
    assertEquals([dh.outgoing.length, dh.heldAskAt(grant)], [1, null], "the genuine one is answered");
    assertEquals(heldOf(s, holder, grant), []);
  });
});

Deno.test("five hundred copies of a query leave one unsent reply", async () => {
  await run(function*() {
    const s = yield* scenario(), queries: Sent[] = [];
    const { grant, holder } = yield* opened(s, (sent) => {
      if (isDh(sent, "qry")) queries.push(sent);
      return false;
    });
    const dh = s.holder.runtime.ipex!.individualDhke(holder);
    dh.approve(grant);
    for (let i = 0; i < 500; i++) yield* s.holder.runtime.reactor.processBytes(queries[0].msg);
    assertEquals(dh.outgoing.length, 1);
  });
});

Deno.test("a group holder that replied and restarted does not make a second reply in the round", async () => {
  await run(function*() {
    const s = yield* scenario(), group = yield* groupHolder(s), queries: Sent[] = [];
    const { grant } = yield* opened(s, (sent) => {
      if (isDh(sent, "qry")) queries.push(sent);
      return isDh(sent, "qry");
    });
    const { runtime } = s.holder, dh = runtime.ipex!.groupDhke(group);
    const party = { coordinator: { sn: group.kever!.sn, said: group.kever!.said }, custodian: s.holder.habs[1].pre! };
    dh.approve(grant, party);
    yield* runtime.reactor.processBytes(queries[0].msg);
    const proposal = dh.outgoing.pull()!;
    yield* runtime.reactor.processBytes(proposal.msg, { local: true });
    assertEquals([...dh.outgoing].filter(({ kin }) => kin === "reply").length, 1);
    runtime.ipex!.release(group.pre!);
    s.clock.skew += 120_000;
    const reopened = runtime.ipex!.groupDhke(group);
    assertThrows(() => reopened.approve(grant, party), ValidationError, "already replied");
    yield* runtime.reactor.processBytes(queries[0].msg);
    assertEquals(reopened.outgoing.length, 0);
  });
});

/**
 * A blind-share Grant as a sender makes it that asks no operation of this library whether it may: the evidence and the
 * signed exchange.
 */
function* rawGrant(s: Scenario, credential: SerderACDC, recipient: string, priorSaid?: string) {
  const [issuer] = s.issuer.habs, { hby, rgy, runtime, receiptor } = s.issuer;
  const discloser = new IpexDiscloser(hby, rgy.store, runtime.exc, receiptor);
  const prepared = yield* discloser.prepareIssuanceGrantBody(issuer.pre!, credential, {
    recipient,
    message: "Issue",
    priorSaid,
  });
  const support = discloser.proofSupport(prepared.raw, issuer);
  return { grant: prepared.exn.said!, wire: concatBytes(support, exchangeWire(issuer, prepared.exn, prepared.nests)) };
}

/** Grants on registries of their own that all answer one Apply of the holder, delivered to it in order. */
function* siblingGrants(s: Scenario, count: number) {
  const [issuer, holder] = [s.issuer.habs[0], s.holder.habs[0]], grants: string[] = [], regids: string[] = [];
  const { schema } = (yield* s.registry(0)).credential();
  const schemaSaid = typeof schema === "string" ? schema : (schema as { $id: string }).$id;
  const apply = ipexExnBody(holder.pre!, "/ipex/apply", [], {
    recipient: issuer.pre!,
    message: "please",
    plan: [[schemaSaid, "/", []]],
    date: makeNowIso8601(new Date(s.clock.now())),
  });
  const wire = exchangeWire(holder, apply), x = apply.said!;
  yield* s.holder.runtime.reactor.processBytes(wire, { local: true });
  yield* s.issuer.runtime.reactor.processBytes(wire);
  for (let i = 0; i < count; i++) {
    const reg = yield* s.registry(0), made = yield* rawGrant(s, reg.credential(), holder.pre!, x);
    yield* s.holder.runtime.reactor.processBytes(made.wire);
    grants.push(made.grant);
    regids.push(reg.regid);
  }
  return { x, grants, regids, issuer, holder };
}

const isParked = (s: Scenario, grant: string) => s.holder.hby.db.epse.get([grant]) !== null;

Deno.test("of several Grants that answer one Apply the first has the round, and the others are refused by name", async () => {
  await run(function*() {
    const s = yield* scenario(), { x, grants, regids, issuer, holder } = yield* siblingGrants(s, 12);
    assertEquals(grants.filter((grant) => isParked(s, grant)), [grants[0]]);
    assertEquals(rowOf(s, holder, x)!.grant, grants[0]);
    yield* sendQuery(s, issuer, { xid: x, regid: regids[0], offset: 10 });
    const before = [rowOf(s, holder, x)!.querySaid, kindsOf(s, holder, x)];
    assertEquals(before[1], ["authenticated"]);
    for (let i = 0; i < 3; i++) yield* s.holder.runtime.protocol.processEscrowsOnce();
    assertEquals([rowOf(s, holder, x)!.querySaid, kindsOf(s, holder, x)], before, "escrow passes leave it alone");
  });
});

Deno.test("a round given up is not opened again by another Grant of its transaction", async () => {
  await run(function*() {
    const s = yield* scenario(), { x, grants, holder } = yield* siblingGrants(s, 1);
    const dh = s.holder.runtime.ipex!.individualDhke(holder);
    dh.approve(grants[0]);
    dh.abandon(x);
    const sibling = yield* rawGrant(s, (yield* s.registry(0)).credential(), holder.pre!, x);
    yield* s.holder.runtime.reactor.processBytes(sibling.wire);
    for (let i = 0; i < 2; i++) yield* s.holder.runtime.protocol.processEscrowsOnce();
    assertEquals([rowOf(s, holder, x)!.grant, rowOf(s, holder, x)!.outcome], [grants[0], "abandoned"]);
    for (const grant of [grants[0], sibling.grant]) assertThrows(() => dh.approve(grant), ValidationError);
  });
});

Deno.test("a blind-share Grant that no local identifier is a party of is not stored", async () => {
  await run(function*() {
    const s = yield* scenario(2), [issuer, stranger] = s.issuer.habs, name = "for-a-stranger";
    yield* s.author.incept(name, issuer.pre!);
    const credential = s.author.create(s.author.registry(name, issuer.pre!), {
      issuee: stranger.pre!,
      attribute: { name },
    });
    const { grant, wire } = yield* rawGrant(s, credential, stranger.pre!);
    yield* s.holder.runtime.reactor.processBytes(wire);
    assertEquals([isParked(s, grant), s.holder.runtime.exc.complete(grant)], [false, false]);
    assert(s.holder.hby.db.getKever(issuer.pre!), "its public evidence is taken as from anybody");
  });
});

Deno.test("Grants that wait for a schema count against the cap of their sender", async () => {
  await run(function*() {
    const s = yield* scenario(), [issuer] = s.issuer.habs, [holder] = s.holder.habs, { db } = s.holder.hby;
    const { hby, rgy, runtime, receiptor } = s.issuer,
      discloser = new IpexDiscloser(hby, rgy.store, runtime.exc, receiptor);
    const schemer = new Schemer({
      sed: {
        $id: "",
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        version: "1.0.0",
      },
    });
    hby.db.schema.pin(schemer.said, schemer);
    for (let i = 0; i < DEFAULT_PARKED_LIMITS.grantsPerSender + 2; i++) {
      const name = `unknown-${i}`;
      yield* s.author.incept(name, issuer.pre!);
      const credential = s.author.create(s.author.registry(name, issuer.pre!), {
        issuee: holder.pre!,
        attribute: { name },
        schema: schemer.said,
      });
      const options = { recipient: holder.pre!, message: "Issue" };
      const { raw, exn, nests } = yield* discloser.prepareIssuanceGrantBody(issuer.pre!, credential, options);
      const wire = concatBytes(discloser.proofSupport(raw, issuer), exchangeWire(issuer, exn, nests));
      yield* s.holder.runtime.reactor.processBytes(wire);
      yield* s.holder.runtime.protocol.processEscrowsOnce();
    }
    assertEquals([...db.epse.getTopItemIter()].length, 0);
    assertEquals([...db.emse!.getTopItemIter()].length, DEFAULT_PARKED_LIMITS.grantsPerSender);
    assertEquals([...db.dhrd.getTopItemIter()].length, DEFAULT_PARKED_LIMITS.grantsPerSender);
  });
});

/** A reply "from" `holder`, forged as {@link forgedQuery} does it. */
function forgedReply(s: Scenario, holder: Hab, { xid, regid, event }: ForgedShape): Uint8Array {
  const body = reply(DHKE_ROUTE, { x: xid, pk: { [regid]: generateKeyPair().publicKey } }, {
    pre: holder.pre!,
    pvrsn: Vrsn_2_0,
    stamp: makeNowIso8601(new Date(s.clock.now())),
  });
  const [group] = envelopeFromFrame(parseBytes(holder.endorse(body, { gvrsn: Vrsn_2_0 }))[0]).tsgs;
  const seqner = new Seqner({ code: "0A", raw: new Uint8Array(16).fill(event!) });
  return messagize(body, {
    tsgs: [new TransIdxSigGroup(group.prefixer, seqner, group.diger, group.sigers)],
    gvrsn: Vrsn_2_0,
  });
}

/** The key-state requests about `pre` that wait to be sent. */
const requestsAbout = (party: Party, pre: string) =>
  party.runtime.querying.pending.filter((request) => request.pre === pre).length;

Deno.test("twenty forged queries after consent leave one key-state request, before and after the reply", async () => {
  await run(function*() {
    let isLosing = true;
    const s = yield* scenario(),
      { issuerOps, holderOps, reg, grant, issuer } = yield* opened(
        s,
        (sent) => isLosing && isDh(sent, "qry"),
      );
    approveIssuanceExchange(holderOps, grant);
    const flood = function*() {
      for (let event = 1; event <= 20; event++) {
        yield* s.holder.runtime.reactor.processBytes(forgedQuery(s, issuer, { xid: grant, regid: reg.regid, event }));
        yield* holderOps.processOnce();
      }
    };
    yield* flood();
    assertEquals(requestsAbout(s.holder, issuer.pre!), 1, "no query was answered yet");
    isLosing = false;
    s.clock.skew += 5_000;
    yield* issuerOps.processOnce();
    yield* holderOps.processOnce();
    yield* flood();
    assertEquals(requestsAbout(s.holder, issuer.pre!), 1, "after the reply nothing more is asked");
    yield* complete(s, issuerOps, holderOps, grant);
  });
});

Deno.test("twenty forged replies ask for nothing, and the genuine reply still counts", async () => {
  await run(function*() {
    let isLosing = true;
    const s = yield* scenario(),
      { issuerOps, holderOps, grant, holder, reg } = yield* opened(
        s,
        (sent) => isLosing && isDh(sent, "rpy"),
      );
    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce();
    for (let event = 1; event <= 20; event++) {
      yield* s.issuer.runtime.reactor.processBytes(forgedReply(s, holder, { xid: grant, regid: reg.regid, event }));
      yield* issuerOps.processOnce();
    }
    assertEquals(requestsAbout(s.issuer, holder.pre!), 0);
    isLosing = false;
    s.clock.skew += 5_000;
    yield* issuerOps.processOnce();
    yield* holderOps.processOnce();
    yield* complete(s, issuerOps, holderOps, grant);
  });
});

Deno.test("a holder that rotated after a lost reply finishes, with an issuer that saw the rotation first", async () => {
  await run(function*() {
    let isLosing = true;
    const s = yield* scenario(), replies: Sent[] = [];
    const { issuerOps, holderOps, grant, holder } = yield* opened(s, (sent) => {
      if (isDh(sent, "rpy")) replies.push(sent);
      return isLosing && isDh(sent, "rpy");
    });
    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce();
    yield* s.issuer.runtime.reactor.processBytes(holder.rotate());
    yield* s.issuer.runtime.reactor.processBytes(replies[0].msg);
    assertEquals(
      s.issuer.hby.db.dhrd.get([s.issuer.habs[0].pre!, grant])!.phase,
      "agree",
      "old keys prove nothing now",
    );
    isLosing = false;
    s.clock.skew += 5_000;
    yield* issuerOps.processOnce();
    yield* holderOps.processOnce();
    yield* complete(s, issuerOps, holderOps, grant);
  });
});
