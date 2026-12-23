/**
 * One DH round between two individuals: what the receiver holds and for how long, what a repeat is, and how a round
 * ends. The issuance owners drive both sides; the tests move the injected clock and decide what the transport loses.
 */
import { Diger, type Kind, Kinds, parseBytes, type Siger, Vrsn_2_0 } from "cesr-ts";
import { run } from "effection";
import { assert, assertEquals, assertExists, assertThrows } from "jsr:@std/assert";
import { type Operation } from "npm:effection@^3.6.0";
import { DhkeRounds } from "../../../../src/acdc/dhke-rounds.ts";
import { Dhke, generateKeyPair } from "../../../../src/acdc/dhking.ts";
import {
  DEFAULT_PARKED_LIMITS,
  parkGrant,
  parkOpener,
} from "../../../../src/app/exchanges/parked-limits.ts";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import { ipexExnBody } from "../../../../src/app/ipex/ipex-building.ts";
import { exchangeWire } from "../../../../src/app/ipex/ipex-discloser.ts";
import {
  abandonIssuance,
  approveIssuanceExchange,
  deliverIssuanceSpurn,
  type IssuanceOperations,
  issuanceStatus,
  prepareIssuanceGrant,
  proposeIssuance,
  spurnIssuance,
} from "../../../../src/app/ipex/issuance.ts";
import { envelopeFromFrame, restoreAuxiliaryQuery } from "../../../../src/app/protocol/parsering.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import { query, reply } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { DhkeRoundRecord, OobiRecord } from "../../../../src/core/records.ts";
import { ExchangeRecord } from "../../../../src/db/exchange/exchange-records.ts";
import { makeNowIso8601 } from "../../../../src/time/mod.ts";
import { deadlineOf, pastDeadline, type Scenario, scenario, type Sent } from "./issuance-fixtures.ts";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Whether a delivery is a DH message of `ilk`. */
function isDh({ msg }: Sent, ilk: "qry" | "rpy"): boolean {
  const { body } = parseBytes(msg)[0];
  return body.ilk === ilk && text(msg).includes(Dhke.Route);
}

/** The SAID and exact bytes of a DH message, without its signatures. */
const bodyOf = ({ msg }: Sent) => text(parseBytes(msg)[0].body.raw);

/** A consented issuer and a holder that has the Grant; `loses` decides what the transport drops silently. */
function* opened(s: Scenario, loses: (sent: Sent) => boolean = () => false) {
  const delivery = {
    *deliver(sent: Sent): Operation<string[]> {
      return loses(sent) ? [sent.dest] : yield* s.delivery(sent);
    },
  };
  const issuerOps = s.owner({ delivery }), holderOps = s.holderOwner({ delivery }), reg = yield* s.registry(0);
  const [issuer, holder] = [s.issuer.habs[0], s.holder.habs[0]];
  const { grant } = yield* proposeIssuance(issuerOps, {
    credential: reg.credential(),
    options: { recipient: holder.pre!, message: "Issue" },
  });
  yield* issuerOps.processOnce();
  return { issuerOps, holderOps, reg, grant, issuer, holder };
}

/** A group of the holder's identifier alone, in place of that identifier, which the issuer knows too. */
function* groupHolder(s: Scenario): Operation<Hab> {
  const { hby, runtime, habs } = s.holder, mids = [habs[0].pre!];
  const { hab, serder, sigers } = hby.makeGroupHab("group", habs[0], mids, mids, undefined, { isith: "1", nsith: "1" });
  const inception = messagize(serder, { sigers, gvrsn: Vrsn_2_0 });
  yield* runtime.reactor.processBytes(inception, { local: true });
  yield* s.issuer.runtime.reactor.processBytes(inception);
  habs.unshift(hab);
  runtime.ipex!.dhke(hab);
  return hab;
}

/** Step both owners until the holder holds the credential. */
function* complete(s: Scenario, issuerOps: IssuanceOperations, holderOps: IssuanceOperations, grant: string) {
  const isHeld = () => s.holder.runtime.exc.complete(grant);
  for (let pass = 0; pass < 40 && !isHeld(); pass++) {
    yield* issuerOps.processOnce();
    yield* holderOps.processOnce();
  }
  assert(isHeld(), "the issuance completed");
}

interface QueryShape {
  xid: string;
  regid: string;
  /** Milliseconds added to the clock's present for the date. */
  offset?: number;
  kind?: Kind;
}

/** A DH query of `hab` with a key of its own, signed at its current establishment event. */
function signedQuery(s: Scenario, hab: Hab, { xid, regid, offset = 0, kind = Kinds.json }: QueryShape) {
  const pk = { [regid]: generateKeyPair().publicKey };
  const stamp = makeNowIso8601(new Date(s.clock.now() + offset));
  const body = query(Dhke.Route, { x: xid, pk }, {
    pre: hab.pre!,
    replyRoute: Dhke.Route,
    pvrsn: Vrsn_2_0,
    kind,
    stamp,
  });
  const { prefixer, lastEst } = hab.kever!;
  // Names its establishment event, as an upstream sender does, so the receiver sees which key state it lacks.
  const seal = { i: prefixer, s: hab.db.getEvtSerder(hab.pre!, lastEst.d)!.sner!, d: new Diger({ qb64: lastEst.d }) };
  const wire = messagize(body, { sigers: hab.sign(body.raw, true) as Siger[], seal, gvrsn: Vrsn_2_0 });
  return { said: body.said!, body, wire };
}

/** {@link signedQuery}, delivered to the holder. */
function* sendQuery(s: Scenario, hab: Hab, shape: QueryShape) {
  const signed = signedQuery(s, hab, shape);
  yield* s.holder.runtime.reactor.processBytes(signed.wire);
  return signed;
}

/** An unsigned query body dated `offset` milliseconds from the clock's present. */
function dated(s: Scenario, hab: Hab, offset: number) {
  const stamp = makeNowIso8601(new Date(s.clock.now() + offset));
  return query(Dhke.Route, {}, { pre: hab.pre!, replyRoute: Dhke.Route, pvrsn: Vrsn_2_0, stamp });
}

const rowOf = (s: Scenario, hab: Hab, xid: string) => s.holder.hby.db.dhrd.get([hab.pre!, xid]);
const heldOf = (s: Scenario, hab: Hab, xid: string) => s.holder.hby.db.heldq.get([hab.pre!, xid]);

Deno.test("a query taken before consent is answered when consent comes just before the Grant's deadline", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, grant, holder } = yield* opened(s);
    const row = rowOf(s, holder, grant)!;
    assertEquals([row.phase, row.role, row.held, row.grant], ["declare", "issuee", "authenticated", grant]);
    s.clock.skew = pastDeadline(s.holder, grant) - 5_000;
    yield* s.holder.runtime.protocol.processEscrowsOnce();
    assertExists(heldOf(s, holder, grant), "held long after KRAM's window for the query");
    approveIssuanceExchange(holderOps, grant);
    yield* complete(s, issuerOps, holderOps, grant);
    assertEquals(rowOf(s, holder, grant)!.outcome, "confirmed");
    assertEquals(heldOf(s, holder, grant), null);
  });
});

Deno.test("a round whose query never arrives expires on both sides, and a new Grant on its registry completes", async () => {
  await run(function*() {
    let isLosing = true;
    const s = yield* scenario();
    const { issuerOps, holderOps, reg, grant, issuer, holder } = yield* opened(
      s,
      (sent) => isLosing && isDh(sent, "qry"),
    );
    approveIssuanceExchange(holderOps, grant);
    for (let i = 0; i < 5; i++) {
      yield* issuerOps.processOnce();
      yield* holderOps.processOnce();
      s.clock.skew += 30_000;
    }
    assertEquals(s.log.filter((sent) => isDh(sent, "rpy")).length, 0);
    assertEquals(rowOf(s, holder, grant)!.querySaid, undefined);
    s.clock.skew = pastDeadline(s.issuer, grant) + 1_000;
    yield* issuerOps.processOnce();
    yield* holderOps.processOnce();
    for (const [ops, role] of [[issuerOps, "issuer"], [holderOps, "holder"]] as const) {
      const status = issuanceStatus(ops, grant);
      assert(status.state === "expired");
      assertEquals([status.role, status.phase], [role, "agree"]);
    }
    isLosing = false;
    const second = yield* proposeIssuance(issuerOps, {
      credential: reg.credential(),
      options: { recipient: holder.pre!, message: "Again", date: makeNowIso8601(new Date(s.clock.now())) },
    });
    yield* issuerOps.processOnce();
    approveIssuanceExchange(holderOps, second.grant);
    yield* complete(s, issuerOps, holderOps, second.grant);
    assertExists(issuer.mgr.getRegistryRoot(issuer.pre!, reg.regid));
  });
});

Deno.test("a query first read minutes after its date is taken, held and answered, with one unchanged body", async () => {
  await run(function*() {
    let isLosing = true;
    const s = yield* scenario(), queries: Sent[] = [];
    const { issuerOps, holderOps, grant, holder } = yield* opened(s, (sent) => {
      if (isDh(sent, "qry")) queries.push(sent);
      return isLosing && isDh(sent, "qry");
    });
    s.clock.skew += 120_000;
    isLosing = false;
    yield* issuerOps.processOnce();
    assertExists(heldOf(s, holder, grant), "taken two minutes after its date");
    s.clock.skew += 60_000;
    approveIssuanceExchange(holderOps, grant);
    yield* complete(s, issuerOps, holderOps, grant);
    assert(queries.length >= 2);
    assertEquals(new Set(queries.map(bodyOf)).size, 1);
  });
});

Deno.test("a group holder takes a query it first reads minutes after its date, and repeats its one reply", async () => {
  await run(function*() {
    const s = yield* scenario(), group = yield* groupHolder(s), queries: Sent[] = [];
    const { grant } = yield* opened(s, (sent) => {
      if (isDh(sent, "qry")) queries.push(sent);
      return isDh(sent, "qry");
    });
    const { runtime } = s.holder, dh = runtime.ipex!.dhke(group);
    assertEquals([dh.group, rowOf(s, group, grant)!.querySaid], [true, undefined]);
    s.clock.skew += 120_000;
    yield* runtime.reactor.processBytes(queries[0].msg);
    assertExists(rowOf(s, group, grant)!.querySaid, "taken two minutes after its date");
    const coordinator = { sn: group.kever!.sn, said: group.kever!.said };
    dh.approve(grant, { coordinator, custodian: s.holder.habs[1].pre! });
    const replies = () => {
      const sent: string[] = [];
      while (dh.outgoing.length) {
        const { msg } = dh.outgoing.pull()!;
        if (isDh({ src: "", dest: "", msg }, "rpy")) sent.push(text(msg));
      }
      return sent;
    };
    // The group's reply is its member's proposal until the group's own threshold intake accepts it.
    const [proposal] = replies();
    yield* runtime.reactor.processBytes(new TextEncoder().encode(proposal), { local: true });
    const first = replies();
    assertEquals(first.length, 1);
    s.clock.skew += 60_000;
    yield* runtime.reactor.processBytes(queries[0].msg);
    assertEquals(replies(), first);
  });
});

Deno.test("a late query is refused when its date is outside the life of its Grant", async () => {
  await run(function*() {
    const s = yield* scenario();
    const { reg, grant, issuer, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
    const isTaken = () => rowOf(s, holder, grant)?.querySaid !== undefined;
    s.clock.skew += 60_000;
    const beforeGrant = -70_000, inTheFuture = 2_000;
    for (const offset of [beforeGrant, inTheFuture]) {
      yield* sendQuery(s, issuer, { xid: grant, regid: reg.regid, offset });
      assertEquals(isTaken(), false);
    }
    // Inside KRAM's drift, but dated after the Grant's end.
    s.clock.skew = pastDeadline(s.holder, grant) - 500;
    yield* sendQuery(s, issuer, { xid: grant, regid: reg.regid, offset: 900 });
    assertEquals(
      new DhkeRounds(s.holder.hby.db).covers(holder.pre!, grant, dated(s, issuer, 900), s.clock.now()),
      false,
    );
    assertEquals(
      new DhkeRounds(s.holder.hby.db).covers(holder.pre!, grant, dated(s, issuer, -900), s.clock.now()),
      true,
    );
  });
});

Deno.test("a query inside its Grant's life loses a signature group of a superseded establishment event", async () => {
  await run(function*() {
    const s = yield* scenario();
    const { reg, grant, issuer, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
    const [past, both] = [100, 200].map((offset) => signedQuery(s, issuer, { xid: grant, regid: reg.regid, offset }));
    yield* s.holder.runtime.reactor.processBytes(issuer.rotate());
    s.clock.skew += 60_000;
    yield* s.holder.runtime.reactor.processBytes(past.wire);
    assertEquals([rowOf(s, holder, grant)!.querySaid, heldOf(s, holder, grant)], [undefined, null]);
    // The same body with the superseded group and one of the current establishment: only the current one stays.
    const seal = {
      i: issuer.kever!.prefixer,
      s: issuer.db.getEvtSerder(issuer.pre!, issuer.kever!.lastEst.d)!.sner!,
      d: new Diger({ qb64: issuer.kever!.lastEst.d }),
    };
    const current = messagize(both.body, {
      sigers: issuer.sign(both.body.raw, true) as Siger[],
      seal,
      gvrsn: Vrsn_2_0,
    });
    const tsgs = [both.wire, current].flatMap((wire) => envelopeFromFrame(parseBytes(wire)[0]).tsgs);
    assertEquals(tsgs.map((group) => group.sn), [0n, 2n]);
    yield* s.holder.runtime.reactor.processBytes(messagize(both.body, { tsgs, gvrsn: Vrsn_2_0 }));
    assertEquals(rowOf(s, holder, grant)!.querySaid, both.said);
    const held = restoreAuxiliaryQuery(heldOf(s, holder, grant)!);
    assertEquals(held.tsgs.map((group) => group.sn), [2n]);
  });
});

Deno.test("a query that names an ended Grant is refused, whatever its date", async () => {
  await run(function*() {
    const s = yield* scenario();
    const { reg, grant, issuer, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
    s.clock.skew = pastDeadline(s.holder, grant);
    for (const offset of [-60_000, 0]) yield* sendQuery(s, issuer, { xid: grant, regid: reg.regid, offset });
    assertEquals([rowOf(s, holder, grant)!.querySaid, heldOf(s, holder, grant)], [undefined, null]);
  });
});

for (const isConsented of [false, true]) {
  const when = isConsented ? "after" : "before";
  Deno.test(`a query from another sender than the Grant's is refused ${when} consent, late or not`, async () => {
    await run(function*() {
      const s = yield* scenario(2);
      const { reg, grant, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
      const other = s.issuer.habs[1], dh = s.holder.runtime.ipex!.dhke(holder);
      if (isConsented) dh.approve(grant);
      yield* sendQuery(s, other, { xid: grant, regid: reg.regid });
      s.clock.skew += 60_000;
      yield* sendQuery(s, other, { xid: grant, regid: reg.regid, offset: -30_000 });
      assertEquals([rowOf(s, holder, grant)!.querySaid, heldOf(s, holder, grant)], [undefined, null]);
      assertEquals(dh.outgoing.length, 0);
    });
  });
}

Deno.test("a query for a Grant this store does not hold is refused and leaves nothing", async () => {
  await run(function*() {
    const s = yield* scenario(), { reg, grant, issuer } = yield* opened(s, (sent) => isDh(sent, "qry"));
    const unknown = `${grant.slice(0, -4)}AAAA`, { db } = s.holder.hby;
    const before = [db.msgc.cnt(), db.dhrd.cnt(), db.heldq.cnt()];
    yield* sendQuery(s, issuer, { xid: unknown, regid: reg.regid });
    assertEquals([db.msgc.cnt(), db.dhrd.cnt(), db.heldq.cnt()], before);
  });
});

Deno.test("an identical query replayed minutes after the reply brings the same reply and changes nothing", async () => {
  await run(function*() {
    const s = yield* scenario(), queries: Sent[] = [];
    const { reg, grant, holder } = yield* opened(s, (sent) => {
      if (isDh(sent, "qry")) queries.push(sent);
      return false;
    });
    const dh = s.holder.runtime.ipex!.dhke(holder);
    dh.approve(grant);
    const first = dh.outgoing.pull()!;
    const state = () => [
      JSON.stringify(rowOf(s, holder, grant)),
      heldOf(s, holder, grant),
      holder.mgr.getRegistryRoot(holder.pre!, reg.regid)!.qb64,
    ];
    const before = state();
    for (const elapsed of [100, 120_000]) {
      s.clock.skew += elapsed;
      yield* s.holder.runtime.protocol.processEscrowsOnce();
      yield* s.holder.runtime.reactor.processBytes(queries[0].msg);
      assertEquals(dh.outgoing.length, 1);
      assertEquals(dh.outgoing.pull()!.msg, first.msg);
      assertEquals(state(), before);
    }
    s.clock.skew = pastDeadline(s.holder, grant);
    yield* s.holder.runtime.reactor.processBytes(queries[0].msg);
    assertEquals(dh.outgoing.length, 0, "a copy that arrives after the Grant's end is not answered");
  });
});

/** A DH reply of `hab` with a key of its own, delivered to the issuer. */
function* sendReply(s: Scenario, hab: Hab, { xid, regid, offset = 0 }: QueryShape) {
  const body = reply(Dhke.Route, { x: xid, pk: { [regid]: generateKeyPair().publicKey } }, {
    pre: hab.pre!,
    pvrsn: Vrsn_2_0,
    stamp: makeNowIso8601(new Date(s.clock.now() + offset)),
  });
  yield* s.issuer.runtime.reactor.processBytes(hab.endorse(body, { gvrsn: Vrsn_2_0 }));
}

/** The root the issuer holds for a registry, or null. */
const issuerRoot = (s: Scenario, regid: string) => {
  const [issuer] = s.issuer.habs;
  return issuer.mgr.getRegistryRoot(issuer.pre!, regid)?.qb64 ?? null;
};

Deno.test("an issuer that first reads the reply minutes after its date completes the exchange", async () => {
  await run(function*() {
    const s = yield* scenario(), replies: Sent[] = [];
    const { issuerOps, holderOps, reg, grant } = yield* opened(s, (sent) => {
      if (isDh(sent, "rpy")) replies.push(sent);
      return isDh(sent, "rpy");
    });
    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce();
    s.clock.skew += 120_000;
    assertEquals(replies.length, 1);
    yield* s.issuer.runtime.reactor.processBytes(replies[0].msg);
    assertExists(issuerRoot(s, reg.regid));
    yield* complete(s, issuerOps, holderOps, grant);
  });
});

Deno.test("a late reply is refused outside the life of its Grant, and from anyone but its recipient", async () => {
  await run(function*() {
    const s = yield* scenario(2), [holder, other] = s.holder.habs;
    const { reg, grant } = yield* opened(s, (sent) => isDh(sent, "qry"));
    const shape = { xid: grant, regid: reg.regid };
    s.clock.skew += 60_000;
    yield* sendReply(s, holder, { ...shape, offset: -70_000 });
    yield* sendReply(s, holder, { ...shape, offset: 2_000 });
    yield* sendReply(s, other, { ...shape, offset: -30_000 });
    yield* sendReply(s, other, shape);
    assertEquals(issuerRoot(s, reg.regid), null);
    s.clock.skew = pastDeadline(s.issuer, grant);
    for (const offset of [-60_000, 0]) yield* sendReply(s, holder, { ...shape, offset });
    assertEquals(issuerRoot(s, reg.regid), null, "the Grant has ended");
  });
});

Deno.test("a reply dated after its Grant's end is outside its life, though inside KRAM's drift", async () => {
  await run(function*() {
    const s = yield* scenario(), { grant, issuer, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
    s.clock.skew = pastDeadline(s.issuer, grant) - 500;
    const rounds = new DhkeRounds(s.issuer.hby.db);
    const covers = (offset: number) => {
      const stamp = makeNowIso8601(new Date(s.clock.now() + offset));
      const body = reply(Dhke.Route, {}, { pre: holder.pre!, pvrsn: Vrsn_2_0, stamp });
      return rounds.covers(issuer.pre!, grant, body, s.clock.now());
    };
    assertEquals([covers(-900), covers(900)], [true, false]);
  });
});

Deno.test("a reply replayed after the round is fixed changes nothing", async () => {
  await run(function*() {
    const s = yield* scenario(), replies: Sent[] = [];
    const { holderOps, reg, grant, holder } = yield* opened(s, (sent) => {
      if (isDh(sent, "rpy")) replies.push(sent);
      return false;
    });
    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce();
    const root = issuerRoot(s, reg.regid),
      row = JSON.stringify(s.issuer.hby.db.dhrd.get([s.issuer.habs[0].pre!, grant]));
    assertExists(root);
    s.clock.skew += 120_000;
    yield* s.issuer.runtime.protocol.processEscrowsOnce();
    yield* s.issuer.runtime.reactor.processBytes(replies[0].msg);
    yield* sendReply(s, holder, { xid: grant, regid: reg.regid, offset: -60_000 });
    assertEquals(issuerRoot(s, reg.regid), root);
    assertEquals(JSON.stringify(s.issuer.hby.db.dhrd.get([s.issuer.habs[0].pre!, grant])), row);
  });
});

Deno.test("lost replies: each repeat of the query brings the same reply again, and one round has one body each way", async () => {
  await run(function*() {
    let lost = 0;
    const s = yield* scenario(), replies: string[] = [], queries: string[] = [];
    const { issuerOps, holderOps, grant } = yield* opened(s, (sent) => {
      if (isDh(sent, "qry")) queries.push(bodyOf(sent));
      if (!isDh(sent, "rpy")) return false;
      replies.push(bodyOf(sent));
      return lost++ < 2;
    });
    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce();
    for (const gap of [1_100, 2_100]) {
      s.clock.skew += gap;
      yield* issuerOps.processOnce();
      yield* holderOps.processOnce();
    }
    assertEquals([queries.length, replies.length], [3, 3]);
    assertEquals([new Set(queries).size, new Set(replies).size], [1, 1]);
    yield* complete(s, issuerOps, holderOps, grant);
  });
});

Deno.test("after a restart neither side makes a second message for a round it spoke in", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, grant, issuer, holder } = yield* opened(s, (sent) => isDh(sent, "rpy"));
    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce();
    s.issuer.runtime.ipex!.release(issuer.pre!);
    s.holder.runtime.ipex!.release(holder.pre!);
    for (const [party, hab] of [[s.issuer, issuer], [s.holder, holder]] as const) {
      assertThrows(() => party.runtime.ipex!.dhke(hab).approve(grant), ValidationError, "needs a new Grant");
    }
  });
});

Deno.test("the first accepted reply fixes the round", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, reg, grant, issuer, holder } = yield* opened(s);
    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce();
    const root = issuer.mgr.getRegistryRoot(issuer.pre!, reg.regid)!.qb64;
    const pk = { [reg.regid]: generateKeyPair().publicKey };
    const other = reply(Dhke.Route, { x: grant, pk }, {
      pre: holder.pre!,
      pvrsn: Vrsn_2_0,
      stamp: makeNowIso8601(new Date(s.clock.now() + 500)),
    });
    yield* s.issuer.runtime.reactor.processBytes(holder.endorse(other, { gvrsn: Vrsn_2_0 }));
    assertEquals(issuer.mgr.getRegistryRoot(issuer.pre!, reg.regid)!.qb64, root);
    yield* complete(s, issuerOps, holderOps, grant);
  });
});

Deno.test("after consent a later-dated query gets the same reply, and the holder finishes with the key the issuer used", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, holderOps, reg, grant, issuer, holder } = yield* opened(s);
    approveIssuanceExchange(holderOps, grant);
    const dh = s.holder.runtime.ipex!.dhke(holder), [first] = [...dh.outgoing];
    for (const offset of [100, 200, 300]) yield* sendQuery(s, issuer, { xid: grant, regid: reg.regid, offset });
    yield* sendQuery(s, issuer, { xid: grant, regid: reg.regid, offset: 400 });
    yield* sendQuery(s, issuer, { xid: grant, regid: reg.regid, offset: -200 });
    const replies = [...dh.outgoing];
    assertEquals(replies.length, 4, "three replacements are answered; a fourth and an older one are not");
    for (const { msg } of replies) assertEquals(msg, first.msg);
    // The issuer never made those keys, so its update opens with the root of the first query only.
    yield* complete(s, issuerOps, holderOps, grant);
    const [left, right] = [issuer, holder].map((hab) => hab.mgr.getRegistryRoot(hab.pre!, reg.regid)!.qb64);
    assertEquals(left, right);
  });
});

for (const kind of [Kinds.cbor, Kinds.mgpk]) {
  Deno.test(`a DH query and a DH reply with a ${kind} body are accepted`, async () => {
    await run(function*() {
      const s = yield* scenario(), { reg, grant, issuer, holder } = yield* opened(s);
      const { said } = yield* sendQuery(s, issuer, { xid: grant, regid: reg.regid, offset: 100, kind });
      assertEquals(rowOf(s, holder, grant)!.querySaid, said);
      const dh = s.holder.runtime.ipex!.dhke(holder);
      dh.approve(grant);
      assertEquals(dh.outgoing.length, 1);
      const body = reply(Dhke.Route, { x: grant, pk: { [reg.regid]: generateKeyPair().publicKey } }, {
        pre: holder.pre!,
        pvrsn: Vrsn_2_0,
        kind,
        stamp: makeNowIso8601(new Date(s.clock.now())),
      });
      yield* s.issuer.runtime.reactor.processBytes(holder.endorse(body, { gvrsn: Vrsn_2_0 }));
      assert(s.issuer.runtime.ipex!.dhke(issuer).complete(grant));
    });
  });
}

Deno.test("an issuer that rotated signs the same query again, behind the KEL that proves its new keys", async () => {
  await run(function*() {
    let isLosing = true;
    const s = yield* scenario(), queries: Sent[] = [];
    const { issuerOps, holderOps, grant, issuer } = yield* opened(s, (sent) => {
      if (isDh(sent, "qry")) queries.push(sent);
      return isLosing && isDh(sent, "qry");
    });
    issuer.rotate();
    isLosing = false;
    yield* issuerOps.processOnce();
    assertEquals(queries.length, 2, "the new signature goes at once");
    assertEquals(bodyOf(queries[1]), bodyOf(queries[0]), "over the same body and date");
    assert(text(queries[1].msg) !== text(queries[0].msg));
    assertEquals(s.holder.hby.db.getKever(issuer.pre!)!.sn, issuer.kever!.sn);
    approveIssuanceExchange(holderOps, grant);
    yield* complete(s, issuerOps, holderOps, grant);
  });
});

Deno.test("a query under unknown keys is held unread, fetches nothing before consent, and is answered once the KEL is here", async () => {
  await run(function*() {
    const s = yield* scenario(), { reg, grant, issuer, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
    const asked: string[] = [];
    const dh = new Dhke({
      hab: holder,
      exc: s.holder.runtime.exc,
      registryStore: s.holder.rgy.store,
      now: () => s.clock.now(),
      asks: { append: ({ query }) => asked.push(`${query.route} ${(query.q as { s?: string }).s}`) },
    });
    const rotation = issuer.rotate();
    const { wire } = yield* sendQuery(s, issuer, { xid: grant, regid: reg.regid });
    assertEquals(rowOf(s, holder, grant)!.held, "raw");
    assertEquals(s.holder.hby.db.msgc.cnt(), 0, "KRAM never saw it, so it asked for nothing");
    // Long after the window: the date was judged when the query arrived.
    s.clock.skew += 60_000;
    dh.approve(grant);
    assertEquals([asked, dh.outgoing.length], [[`logs ${issuer.kever!.lastEst.s}`], 0]);
    dh.answerHeld(grant);
    assertEquals(asked.length, 1, "asked again only when the first ask had its time");
    s.clock.skew = s.clock.skew + (dh.heldAskAt(grant)! - s.clock.now()) + 1;
    dh.answerHeld(grant);
    assertEquals(asked.length, 2);
    yield* s.holder.runtime.reactor.processBytes(rotation);
    dh.answerHeld(grant);
    assertEquals([dh.outgoing.length, dh.heldAskAt(grant)], [1, null]);
    assert(wire.length > 0);
  });
});

Deno.test("an unread query that is older than its Grant or whose signature proves false is not answered", async () => {
  await run(function*() {
    const s = yield* scenario(), { reg, grant, issuer, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
    const rotation = issuer.rotate();
    yield* sendQuery(s, issuer, { xid: grant, regid: reg.regid, offset: -10_000 });
    assertEquals(rowOf(s, holder, grant)!.held, undefined, "older than its Grant");
    const { wire } = yield* sendQuery(s, issuer, { xid: grant, regid: reg.regid });
    // Flip a character inside the last signature.
    const forged = wire.slice(), at = forged.length - 20;
    forged[at] = forged[at] === 65 ? 66 : 65;
    yield* s.holder.runtime.reactor.processBytes(forged);
    assertEquals(rowOf(s, holder, grant)!.held, "raw", "nothing is proven yet");
    yield* s.holder.runtime.reactor.processBytes(rotation);
    const dh = s.holder.runtime.ipex!.dhke(holder);
    dh.approve(grant);
    assertEquals([dh.outgoing.length, heldOf(s, holder, grant)], [0, null]);
  });
});

Deno.test("a round given up stays over across a restart, until its Grant leaves the store", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, grant, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
    approveIssuanceExchange(holderOps, grant);
    abandonIssuance(holderOps, grant, "changed my mind");
    s.holder.runtime.ipex!.release(holder.pre!);
    const reopened = s.holderOwner();
    assertEquals(issuanceStatus(reopened, grant).state, "abandoned");
    assertThrows(() => approveIssuanceExchange(reopened, grant), ValidationError, "needs a new Grant");
    s.clock.skew = pastDeadline(s.holder, grant);
    yield* s.holder.runtime.protocol.processEscrowsOnce();
    assertEquals(rowOf(s, holder, grant), null);
  });
});

for (const isConsented of [false, true]) {
  const when = isConsented ? "after" : "before";
  Deno.test(`a Spurn ${when} consent ends the round on both sides`, async () => {
    await run(function*() {
      const s = yield* scenario();
      const { issuerOps, holderOps, reg, grant, issuer, holder } = yield* opened(s, (sent) => isDh(sent, "rpy"));
      if (isConsented) approveIssuanceExchange(holderOps, grant);
      const spurned = yield* spurnIssuance(holderOps, grant, "not mine");
      const db = s.holder.hby.db;
      assertEquals([db.epse.get([grant]), heldOf(s, holder, grant), rowOf(s, holder, grant)], [null, null, null]);
      yield* deliverIssuanceSpurn({ deliver: s.delivery }, spurned);
      yield* issuerOps.processOnce();
      for (const ops of [issuerOps, holderOps, s.owner()]) {
        const status = issuanceStatus(ops, grant);
        assert(status.state === "spurned");
        assertEquals(status.reason, "The holder declined the Grant: not mine");
      }
      assertEquals(issuer.mgr.getRegistryRoot(issuer.pre!, reg.regid), null);
      assertEquals(s.issuer.rgy.store.headEvent(reg.regid)!.ilk, "rip", "the registry is untouched");
    });
  });
}

Deno.test("a sender may park four Grants; the fifth is refused, told to nobody, and taken when there is room", async () => {
  await run(function*() {
    const s = yield* scenario(), ops = s.owner(), { db } = s.holder.hby, wires: Uint8Array[] = [];
    const grants: string[] = [];
    for (let i = 0; i < 5; i++) {
      const reg = yield* s.registry(0);
      const prepared = yield* prepareIssuanceGrant(ops, {
        credential: reg.credential(),
        options: { recipient: s.holder.habs[0].pre!, message: "Issue" },
      });
      grants.push(prepared.grant);
      wires.push(prepared.wire);
      yield* s.holder.runtime.reactor.processBytes(prepared.wire);
    }
    const isParked = (grant: string) => db.epse.get([grant]) !== null;
    assertEquals(grants.map(isParked), [true, true, true, true, false]);
    assertEquals(db.tmsc.get([s.issuer.habs[0].pre!, grants[4], grants[4]]), null, "and leaves no thread row");
    yield* spurnIssuance(s.holderOwner(), grants[0]);
    yield* s.holder.runtime.reactor.processBytes(wires[4]);
    assert(isParked(grants[4]), "the refusal did not use the Grant up");
  });
});

/** Park Grants as rows of the holder's store. */
function parkedRows(s: Scenario) {
  const { db } = s.holder.hby;
  let count = 0;
  return {
    db,
    rounds: new DhkeRounds(db),
    park(sender: string, receiverTime = makeNowIso8601(new Date(s.clock.now() + count))): string {
      const grant = `Egrant${count++}`;
      db.dhrd.pin(
        ["Eperson", grant],
        new DhkeRoundRecord({ grant, sender, role: "issuee", phase: "declare", registries: ["Er"], due: receiverTime }),
      );
      db.exchangeMeta.pin([grant], new ExchangeRecord({ receiverTime, mailboxAid: null }));
      return grant;
    },
  };
}

Deno.test("sixty-four strangers cannot evict a parked Grant; a known sender takes the newest stranger's place", async () => {
  await run(function*() {
    const s = yield* scenario(), { db, rounds, park } = parkedRows(s), registries = ["Er"];
    park("Ereal");
    for (let i = 0; i < 62; i++) park(`Estranger${i}`);
    const decide = (sender: string) => parkGrant(db, rounds, DEFAULT_PARKED_LIMITS, { sender, registries });
    assertEquals(decide("Elast"), { kind: "room" });
    const newest = park("Elast");
    assertEquals(decide("Eone-more"), { kind: "refuse", limit: "grants" });
    db.roobi.pin("http://known.test/oobi", new OobiRecord({ cid: "Eknown" }));
    assertEquals(decide("Eknown"), { kind: "evict", grant: newest });
    db.dhrd.pin(
      ["Eperson", "Eold"],
      new DhkeRoundRecord({ grant: "Eold", sender: "Eissuer", role: "issuee", phase: "agree", outcome: "confirmed" }),
    );
    assertEquals(decide("Eissuer"), { kind: "evict", grant: newest }, "a credential is held from it");
  });
});

Deno.test("when every parked Grant is from a known sender, the newcomer is refused too", async () => {
  await run(function*() {
    const s = yield* scenario(), { db, rounds, park } = parkedRows(s);
    db.roobi.pin("http://known.test/oobi", new OobiRecord({ cid: "Eknown" }));
    db.roobi.pin("http://other.test/oobi", new OobiRecord({ cid: "Eother" }));
    park("Eknown");
    const limits = { ...DEFAULT_PARKED_LIMITS, grants: 1 };
    assertEquals(parkGrant(db, rounds, limits, { sender: "Eother", registries: [] }), {
      kind: "refuse",
      limit: "grants",
    });
    const nine = Array.from({ length: 9 }, (_, i) => `Er${i}`);
    assertEquals(parkGrant(db, rounds, limits, { sender: "Eother", registries: nine }), {
      kind: "refuse",
      limit: "registriesPerGrant",
    });
  });
});

Deno.test("a sender may leave eight Applies unanswered; answering one makes room", async () => {
  await run(function*() {
    const s = yield* scenario(), [issuer, holder] = [s.issuer.habs[0], s.holder.habs[0]], { db } = s.holder.hby;
    const applies = Array.from({ length: 9 }, (_, i) =>
      ipexExnBody(issuer.pre!, "/ipex/apply", [], {
        recipient: holder.pre!,
        message: `Apply ${i}`,
        plan: [],
        date: makeNowIso8601(new Date(s.clock.now())),
      }));
    for (const apply of applies) yield* s.holder.runtime.reactor.processBytes(exchangeWire(issuer, apply));
    const isStored = (index: number) => s.holder.runtime.exc.complete(applies[index].said!);
    assertEquals(applies.map((_, index) => isStored(index)), [...Array(8).fill(true), false]);
    assertEquals(parkOpener(db, { ...DEFAULT_PARKED_LIMITS, openers: 8 }, "Eother"), {
      kind: "refuse",
      limit: "openers",
    });
    const spurn = ipexExnBody(holder.pre!, "/ipex/spurn", [], { message: "no", prior: applies[0] });
    yield* s.holder.runtime.reactor.processBytes(exchangeWire(holder, spurn), { local: true });
    yield* s.holder.runtime.reactor.processBytes(exchangeWire(issuer, applies[8]));
    assert(isStored(8));
  });
});

Deno.test("a Grant that ends removes its round, and an unconsented one reads as never declared", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, grant, holder } = yield* opened(s);
    const deadline = deadlineOf(s.holder, grant);
    s.clock.skew = pastDeadline(s.holder, grant);
    const status = issuanceStatus(holderOps, grant);
    assert(status.state === "expired");
    assertEquals([status.phase, status.deadline], ["declare", deadline]);
    yield* s.holder.runtime.protocol.processEscrowsOnce();
    assertEquals([rowOf(s, holder, grant), heldOf(s, holder, grant)], [null, null]);
  });
});
