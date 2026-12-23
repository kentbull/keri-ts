/**
 * Which salt suite a DH round ends with, and which public keys and signers of the peer it takes. No message names a suite:
 * the holder finds it by opening the issuer's update.
 */
import {
  concatBytes,
  DhkeKeyPair,
  Matter,
  MtrDex,
  parseBytes,
  SALT_SUITE_S0,
  Salter,
  type SerderKERI,
  Vrsn_2_0,
} from "cesr-ts";
import { ensure, run } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import type { Operation } from "npm:effection@^3.6.0";
import { DHKE_ROUTE, generateKeyPair } from "../../../../src/acdc/dhke-wire.ts";
import { NOTICE_CLOCK_TOLERANCE_MS } from "../../../../src/acdc/peer-key-state.ts";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import {
  approveIssuanceExchange,
  issuanceStatus,
  pendingIssuanceGrants,
} from "../../../../src/app/ipex/issuance.ts";
import { AskSchedule } from "../../../../src/core/ask-schedule.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { type Fact, PacketBatch } from "../../../../src/core/packets.ts";
import { query, reply } from "../../../../src/core/protocol-eventing.ts";
import type { SaltSuiteName } from "../../../../src/core/records.ts";
import { makeNowIso8601 } from "../../../../src/time/mod.ts";
import vectors from "../../../fixtures/dhke-peer-keys.json" with { type: "json" };
import { factPortsOf } from "../../../support/packet-runtime.ts";
import { witnessReceipt } from "../../../support/wiring-world.ts";
import { complete, isDh, kindsOf, opened, rowOf } from "./dhke-fixtures.ts";
import { type Scenario, scenario, type ScenarioChoices } from "./issuance-fixtures.ts";

const on = (choices: ScenarioChoices) => scenario(1, undefined, true, undefined, choices);
const now = (s: Scenario) => makeNowIso8601(new Date(s.clock.now()));
const hex = (value: string) => Uint8Array.from(value.match(/../g)!, (pair) => parseInt(pair, 16));

/** The suite and state recorded with the root each identifier of `hab`'s store holds of a registry. */
const scopeOf = (hab: Hab, xid: string, registry: string) => hab.db.scope.get([`${xid}/${registry}`]);

/** Hand the holder a query of the issuer with the public key `key`. */
function* queryWith(s: Scenario, xid: string, regid: string, key: string): Operation<void> {
  const [issuer] = s.issuer.habs;
  const body = query(DHKE_ROUTE, { x: xid, pk: { [regid]: key } }, {
    pre: issuer.pre!,
    replyRoute: DHKE_ROUTE,
    pvrsn: Vrsn_2_0,
    stamp: now(s),
  });
  yield* s.holder.runtime.reactor.processBytes(issuer.endorse(body, { gvrsn: Vrsn_2_0 }));
}

/** Hand the issuer a reply of the holder with the public key `key`. */
function* replyWith(s: Scenario, xid: string, regid: string, key: string): Operation<void> {
  const [holder] = s.holder.habs;
  const body = reply(DHKE_ROUTE, { x: xid, pk: { [regid]: key } }, {
    pre: holder.pre!,
    pvrsn: Vrsn_2_0,
    stamp: now(s),
  });
  yield* s.issuer.runtime.reactor.processBytes(holder.endorse(body, { gvrsn: Vrsn_2_0 }));
}

/** Count the key stretches of every salt until the scope ends. */
function* countStretches(): Operation<() => number> {
  const { stretch } = Salter.prototype;
  let count = 0;
  Salter.prototype.stretch = function(...args) {
    count++;
    return stretch.apply(this, args);
  };
  yield* ensure(() => void (Salter.prototype.stretch = stretch));
  return () => count;
}

/** The salts the issuer holds in a round that is not anchored yet. */
const issuerSalts = ({ issuer: { habs: [issuer] } }: Scenario, xid: string, registry: string) =>
  issuer.mgr.scopes.candidates({ aid: issuer.pre!, xid, registry }).map(({ suite, salt }) => [suite, salt.qb64]);

for (const [suite, stretches] of [["S0", 1], ["S1", 2]] as [SaltSuiteName, number][]) {
  Deno.test(`a holder finds that its issuer used ${suite}, with ${stretches} key stretches, and records it`, async () => {
    await run(function*() {
      const s = yield* on({ issuerSuite: suite }),
        { issuerOps, holderOps, reg, grant, issuer, holder } = yield* opened(s);
      approveIssuanceExchange(holderOps, grant);
      yield* holderOps.processOnce();
      // The update and the closing proof reach the holder, which has not looked at them yet.
      yield* issuerOps.processOnce();
      const stretched = yield* countStretches();
      yield* complete(s, issuerOps, holderOps, grant);
      assertEquals(stretched(), stretches);
      for (const hab of [issuer, holder]) {
        const scope = scopeOf(hab, grant, reg.regid)!;
        assertEquals([scope.suite, scope.state], [suite, "root"]);
      }
      const [left, right] = [issuer, holder].map((hab) => hab.mgr.getRegistryRoot(hab.pre!, reg.regid)!.qb64);
      assertEquals(left, right);
    });
  });
}

Deno.test("an issuer without a choice derives with S0", async () => {
  await run(function*() {
    const s = yield* scenario(), { reg, grant } = yield* opened(s);
    yield* replyWith(s, grant, reg.regid, generateKeyPair().publicKey);
    assertEquals(issuerSalts(s, grant, reg.regid).map(([suite]) => suite), ["S0"]);
  });
});

Deno.test("a reply key under D, B or C gives an S0 issuer the holder's salt", async () => {
  await run(function*() {
    const [peer] = vectors.usable, pair = new DhkeKeyPair(hex(peer.x25519_private_hex));
    const transcript = {
      xid: "",
      grant: "",
      registry: "",
      issuer: "",
      issuee: "",
      issuerPublicKey: "",
      issueePublicKey: "",
    };
    for (const { qb64, name } of peer.keys) {
      const s = yield* on({ issuerSuite: "S0" }), { reg, grant, issuer } = yield* opened(s);
      yield* replyWith(s, grant, reg.regid, qb64);
      const [{ body }] = parseBytes(s.issuer.runtime.ipex!.individualDhke(issuer).outstandingQuery(grant));
      const { pk } = (body as SerderKERI).sad!.q as { pk: Record<string, string> };
      const raw = SALT_SUITE_S0.agree(pair, new Matter({ qb64: pk[reg.regid] }).raw, transcript)!;
      const salt = new Salter({ raw, code: MtrDex.Salt_128 }).qb64;
      assertEquals(issuerSalts(s, grant, reg.regid), [["S0", salt]], name);
    }
  });
});

Deno.test("a holder derives S0 alone from an Ed25519 query key, and both suites from an X25519 one", async () => {
  await run(function*() {
    for (const [index, suites] of [[0, ["S0"]], [1, ["S0"]], [2, ["S0", "S1"]]] as [number, string[]][]) {
      const s = yield* scenario(), { reg, grant, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
      s.holder.runtime.ipex!.individualDhke(holder).approve(grant);
      yield* queryWith(s, grant, reg.regid, vectors.usable[0].keys[index].qb64);
      const candidates = holder.mgr.scopes.candidates({ aid: holder.pre!, xid: grant, registry: reg.regid });
      assertEquals(candidates.map(({ suite }) => suite), suites);
    }
  });
});

Deno.test("an unusable key is refused on both sides before anything is derived, and the round goes on", async () => {
  await run(function*() {
    let isLosing = true;
    const s = yield* scenario();
    const { issuerOps, holderOps, reg, grant, holder } = yield* opened(s, (sent) => isDh(sent, "qry") && isLosing);
    for (const { qb64, name } of vectors.refused) {
      yield* queryWith(s, grant, reg.regid, qb64);
      assertEquals(kindsOf(s, holder, grant), [], name);
      yield* replyWith(s, grant, reg.regid, qb64);
      assertEquals(issuerSalts(s, grant, reg.regid), [], name);
    }
    isLosing = false;
    approveIssuanceExchange(holderOps, grant);
    s.clock.skew += 10_000;
    yield* complete(s, issuerOps, holderOps, grant);
  });
});

Deno.test("a query key no suite takes shows with the parked Grant; consent ends the round and tells the issuer", async () => {
  await run(function*() {
    const s = yield* scenario();
    const { issuerOps, holderOps, reg, grant, holder } = yield* opened(s, (sent) => isDh(sent, "qry"));
    const foreign = new Matter({ code: MtrDex.ECDSA_256r1, raw: new Uint8Array(33).fill(2) });
    yield* queryWith(s, grant, reg.regid, foreign.qb64);
    const parked = issuanceStatus(holderOps, grant);
    assert(parked.state === "suiteUnsupported");
    assertEquals(parked.keyCode, foreign.code);
    assertEquals(pendingIssuanceGrants(holderOps).map((pending) => pending.unsupportedKey), [foreign.code]);
    assertEquals(issuanceStatus(issuerOps, grant).state, "active", "nothing is sent before consent");

    approveIssuanceExchange(holderOps, grant);
    yield* holderOps.processOnce();
    assertEquals([...holder.mgr.ks.scand.getTopItemIter()], [], "no key was made");
    for (const ops of [holderOps, s.holderOwner()]) {
      const ended = issuanceStatus(ops, grant);
      assertEquals(ended.state === "suiteUnsupported" && ended.keyCode, foreign.code);
    }
    yield* issuerOps.processOnce();
    const told = issuanceStatus(issuerOps, grant);
    assertEquals(told.state === "spurned" && told.code, "dhke-unsupported");
  });
});

Deno.test("an S1 issuer ends a round whose reply has an Ed25519 key, keeps nothing and sends nothing", async () => {
  await run(function*() {
    const s = yield* on({ issuerSuite: "S1" }),
      { issuerOps, reg, grant, issuer } = yield* opened(s, (sent) => isDh(sent, "qry"));
    yield* replyWith(s, grant, reg.regid, vectors.usable[0].keys[0].qb64);
    const sent = s.log.length;
    yield* issuerOps.processOnce();
    for (const ops of [issuerOps, s.owner()]) {
      const ended = issuanceStatus(ops, grant);
      assertEquals(ended.state === "suiteUnsupported" && ended.keyCode, "D");
    }
    assertEquals([...issuer.mgr.ks.scand.getTopItemIter(), ...issuer.mgr.ks.sroot.getTopItemIter()], []);
    assertEquals(s.log.length, sent);
    assertEquals(s.issuer.rgy.store.headEvent(reg.regid)!.ilk, "rip", "the registry is untouched");
  });
});

/** An exchange whose holder has one witness, up to the issuer's possession of the reply. */
function* refreshing() {
  const elsewhere = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
  yield* ensure(() => elsewhere.close(true));
  const nontransferable = { transferable: false, toad: 0, wits: [] };
  const witness = elsewhere.makeHab("witness", undefined, nontransferable);
  const stranger = elsewhere.makeHab("stranger", undefined, nontransferable);
  const s = yield* on({ holderWitness: witness }), round = yield* opened(s);
  const facts = new Deck<Fact>();
  for (const port of factPortsOf(s.issuer.runtime)) port.connect(facts);
  /** `attester` answers a query about the holder's key state, in the form a KERIpy witness gives it. */
  function answerOf(attester: Hab): Uint8Array {
    const { holder } = round, state = holder.kever!.state().asDict();
    const body = reply(`/ksn/${attester.pre}`, state, { pre: holder.pre!, pvrsn: Vrsn_2_0, stamp: now(s) });
    return attester.endorse(body, { gvrsn: Vrsn_2_0 });
  }
  /** The issuer gets `answer`, and its owners what its stores report of it. */
  function* notice(attester: Hab, answer: Uint8Array = answerOf(attester)): Operation<void> {
    facts.clear();
    yield* s.issuer.runtime.reactor.processBytes(answer);
    yield* round.issuerOps.processOnce(new PacketBatch([...facts].filter(({ kind }) => kind === "keyStateNotice")));
  }
  approveIssuanceExchange(round.holderOps, round.grant);
  yield* round.holderOps.processOnce();
  yield* round.issuerOps.processOnce();
  return { s, ...round, witness, stranger, answerOf, notice };
}

/** The phase the issuer reports. */
function phaseOf(s: Scenario, grant: string): string {
  const status = issuanceStatus(s.owner(), grant);
  return "phase" in status && status.phase ? status.phase : status.state;
}

Deno.test("an issuer derives once a witness of the holder confirmed the reply's signer, and asks until then", async () => {
  await run(function*() {
    const { s, issuerOps, reg, grant, issuer, holder, witness, stranger, notice } = yield* refreshing();
    const dh = s.issuer.runtime.ipex!.individualDhke(issuer), first = dh.heldAskAt(grant)!;
    assert(first > s.clock.now() && first <= s.clock.now() + AskSchedule.FirstAskMs);
    assertEquals([phaseOf(s, grant), issuerSalts(s, grant, reg.regid)], ["peerKeyStatePending", []]);
    yield* notice(stranger);
    assertEquals(phaseOf(s, grant), "peerKeyStatePending", "a stranger's word is worth nothing");
    s.clock.skew += AskSchedule.FirstAskMs;
    yield* issuerOps.processOnce();
    assert(dh.heldAskAt(grant)! > first, "asked again");
    yield* notice(witness);
    assertEquals(phaseOf(s, grant), "issued");
    assertEquals(holder.pre, rowOf(s, holder, grant)!.recipient);
  });
});

Deno.test("a witness's notice from before the question confirms nothing, and a fresh one does", async () => {
  await run(function*() {
    const { s, grant, witness, answerOf, notice } = yield* refreshing();
    const asked = s.clock.skew;
    s.clock.skew = asked - 2 * NOTICE_CLOCK_TOLERANCE_MS;
    const old = answerOf(witness);
    s.clock.skew = asked;
    yield* notice(witness, old);
    assertEquals(phaseOf(s, grant), "peerKeyStatePending", "anyone can send an old notice again");
    s.clock.skew = asked - NOTICE_CLOCK_TOLERANCE_MS / 2;
    const slightlyBehind = answerOf(witness);
    s.clock.skew = asked;
    yield* notice(witness, slightlyBehind);
    assertEquals(phaseOf(s, grant), "issued");
  });
});

Deno.test("a reply under superseded keys is refused once the rotation is here, and one under the new keys completes", async () => {
  await run(function*() {
    const { s, issuerOps, holderOps, reg, grant, holder, witness, notice } = yield* refreshing();
    holder.rotate();
    yield* s.holder.runtime.reactor.processBytes(witnessReceipt(witness, holder.kever!.serder));
    const kel = concatBytes(...holder.db.clonePreIter(holder.pre!, 0));
    yield* notice(witness);
    assertEquals([phaseOf(s, grant), issuerSalts(s, grant, reg.regid)], ["peerKeyStatePending", []]);
    yield* s.issuer.runtime.reactor.processBytes(kel);
    yield* issuerOps.processOnce();
    assertEquals([phaseOf(s, grant), issuerSalts(s, grant, reg.regid)], ["exchangingKeys", []]);

    const isReplied = () => phaseOf(s, grant) === "peerKeyStatePending";
    for (let pass = 0; pass < 10 && !isReplied(); pass++) {
      s.clock.skew += 10_000;
      yield* issuerOps.processOnce();
      yield* holderOps.processOnce();
    }
    yield* issuerOps.processOnce();
    yield* notice(witness);
    assertEquals(phaseOf(s, grant), "issued");
    yield* complete(s, issuerOps, holderOps, grant);
  });
});
