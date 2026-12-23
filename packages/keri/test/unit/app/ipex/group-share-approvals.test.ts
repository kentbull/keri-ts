/** What a group member's host has to approve in a round: the library signs none of it by itself. */
import { type Operation, run, sleep } from "effection";
import { assert, assertEquals, assertNotEquals } from "jsr:@std/assert";
import { acdcmap } from "../../../../src/acdc/messaging.ts";
import { proposeGroupIssuance } from "../../../../src/app/ipex/group-issuance.ts";
import {
  type Agent,
  anchorAll,
  approve,
  approveExchange,
  approveGrant,
  asked,
  completed,
  holdsGrant,
  openWorld,
  ops,
  type PartySpec,
  pendingOf,
  propose,
  settled,
  shown,
  until,
  type World,
} from "./group-share-world.ts";

const ISSUERS: PartySpec = { members: ["ia", "ib"] }, HOLDERS: PartySpec = { members: ["ha", "hb"] };
const TWO_OF_THREE: PartySpec = { members: ["ia", "ib", "ic"], isith: "2" };
const HOUR_MS = 3_600_000;

function test(name: string, body: () => Operation<void>): void {
  Deno.test(name, async () => {
    await run(body);
  });
}

/** Let minutes pass in which every member tells the others again what it signed. */
function* passMinutes(world: World, minutes: number): Operation<void> {
  for (let minute = 0; minute < minutes; minute++) {
    yield* sleep(60);
    world.clock.skew += 61_000;
  }
}

const sentOf = (world: World, ilk: string) => world.dh.filter((sent) => sent.ilk === ilk);

test("each signature of a round waits for its own approval, and nothing goes on without it", function*() {
  const world = yield* openWorld(ISSUERS, HOLDERS), [ia, ib] = world.issuers, [ha, hb] = world.holders;
  const grant = yield* propose(world), { sn } = ia.hab.kever!;
  yield* approveGrant(ib, grant);

  const query = yield* asked(ia, grant, "qry");
  assertEquals([query.proposer, query.group], [ia.member.pre!, ia.hab.pre!]);
  assertEquals(shown(ia, grant), "active/awaitingApproval/approval", "the custodian's host approves its query too");
  yield* passMinutes(world, 3);
  assertEquals(pendingOf(ib, grant), [], "the others see nothing before that");
  yield* approve(ia, query);
  assertEquals((yield* asked(ib, grant, "qry")).id, query.id);
  assertEquals(shown(ib, grant), "active/awaitingApproval/approval");
  yield* passMinutes(world, 3);
  assertEquals(sentOf(world, "qry"), []);
  yield* approve(ib, query);

  for (const holder of [ha, hb]) yield* approveExchange(holder, grant);
  const reply = yield* asked(ha, grant, "rpy");
  assertEquals(reply.proposer, ha.member.pre!, "each member holds a reply of its own, unsigned");
  yield* asked(hb, grant, "rpy");
  yield* passMinutes(world, 3);
  assertEquals(sentOf(world, "rpy"), []);
  yield* approve(ha, reply);
  yield* until(() => pendingOf(hb, grant)[0]?.id === reply.id, "the other member to be asked for that reply");
  yield* passMinutes(world, 3);
  assertEquals(sentOf(world, "rpy"), [], "one of two signed it");
  yield* approve(hb, pendingOf(hb, grant)[0]);

  const update = yield* asked(ia, grant, "bup");
  assertEquals(update.event, { pre: ia.hab.pre!, sn: sn + 1, said: update.id });
  yield* passMinutes(world, 3);
  assertEquals(ia.hby.db.pses.getLast(ia.hab.pre!, sn + 1), null, "the custodian signed no event");
  assertEquals(pendingOf(ib, grant), []);
  yield* world.restart(ia);
  assertEquals(yield* asked(ia, grant, "bup"), update, "the same event waits after a restart");
  yield* approve(ia, update);
  assertEquals((yield* asked(ib, grant, "bup")).id, update.id);
  yield* passMinutes(world, 3);
  assertEquals(ib.hab.kever!.sn, sn, "no event of the group was completed");
  yield* approve(ib, update);
  yield* completed(world, grant);
  yield* settled(world);
});

test("the Grant leaves when it is signed, and approvals that each take an hour complete the round", function*() {
  const world = yield* openWorld(ISSUERS, HOLDERS), [ia, ib] = world.issuers, [ha, hb] = world.holders;
  const grant = yield* propose(world);
  yield* approveGrant(ib, grant);
  const own = yield* asked(ia, grant, "qry");
  for (const holder of [ha, hb]) yield* until(() => holdsGrant(holder, grant), "the Grant ahead of its query");
  assertEquals(sentOf(world, "qry"), []);
  for (const holder of [ha, hb]) yield* approveExchange(holder, grant);

  world.clock.skew += HOUR_MS;
  yield* approve(ia, own);
  const query = yield* asked(ib, grant, "qry");
  assertEquals(query.id, own.id);
  world.clock.skew += HOUR_MS;
  yield* sleep(100);
  assertEquals(pendingOf(ib, grant), [query], "the same query is still asked for");
  yield* approve(ib, query);
  const reply = yield* asked(ha, grant, "rpy");
  world.clock.skew += HOUR_MS;
  yield* approve(ha, reply);
  yield* until(() => pendingOf(hb, grant)[0]?.id === reply.id, "the reply to reach the other member");
  world.clock.skew += HOUR_MS;
  yield* approve(hb, pendingOf(hb, grant)[0]);
  const made = yield* asked(ia, grant, "bup");
  world.clock.skew += HOUR_MS;
  yield* approve(ia, made);
  const update = yield* asked(ib, grant, "bup");
  world.clock.skew += HOUR_MS;
  yield* approve(ib, update);
  yield* completed(world, grant);
  yield* settled(world);
});

test("what waits for approval still waits after a restart, and what was approved is not asked again", function*() {
  const world = yield* openWorld(ISSUERS, HOLDERS), [ia, ib] = world.issuers, [ha, hb] = world.holders;
  const grant = yield* propose(world);
  yield* approveGrant(ib, grant);
  const own = yield* asked(ia, grant, "qry");
  yield* world.restart(ia);
  assertEquals(yield* asked(ia, grant, "qry"), own);
  yield* approve(ia, own);
  yield* world.restart(ia);
  const query = yield* asked(ib, grant, "qry");
  assertEquals(pendingOf(ia, grant), []);
  yield* world.restart(ib);
  assertEquals(yield* asked(ib, grant, "qry"), query);
  yield* approve(ib, query);
  for (const holder of [ha, hb]) yield* approveExchange(holder, grant);
  const reply = yield* asked(ha, grant, "rpy");
  yield* world.restart(ha);
  assertEquals((yield* asked(ha, grant, "rpy")).id, reply.id, "the reply it held is the same body");
  yield* approve(ha, reply);
  yield* until(() => pendingOf(hb, grant)[0]?.id === reply.id, "the reply to reach the other member");
  yield* world.restart(ha);
  yield* sleep(200);
  assertEquals(pendingOf(ha, grant), []);
  yield* approve(hb, pendingOf(hb, grant)[0]);
  for (const issuer of [ia, ib]) yield* approve(issuer, yield* asked(issuer, grant, "bup"));
  yield* completed(world, grant);
});

/** Give the issuers a second registry, and return how one of them proposes a Grant on it. */
function* openSecond(world: World): Operation<(proposer: Agent) => Operation<string>> {
  const { agents, issuers, holders: [ha] } = world, [lead] = issuers, group = lead.hab.pre!;
  const { store, regk } = lead.runtime.acdc!.makeRegistry("second", group), rip = store.event(regk!)!;
  yield* anchorAll(agents, issuers, [{ i: rip.said!, s: rip.sad!.n, d: rip.said! }]);
  for (const { runtime } of agents) yield* runtime.reactor.processBytes(rip.raw);
  for (const { runtime: { acdc } } of issuers.slice(1)) {
    acdc!.store.initializeRecords().pin("second", { registryKey: rip.said! });
    acdc!.loadRegistries();
  }
  const recipient = ha.hab.pre!;
  const credential = acdcmap(group, { regid: rip.said!, attribute: { d: "", i: recipient, name: "Bob" } });
  return function*(proposer) {
    const draft = { credential, options: { recipient, message: "Issue" } };
    return (yield* proposeGroupIssuance(ops(proposer), draft)).grant;
  };
}

/** Assert that nobody holds another event of the group than the others at any sequence number. */
function assertOneKel({ agents, issuers: [{ hab }] }: World): void {
  const top = Math.max(...agents.map(({ hby }) => hby.db.getKever(hab.pre!)!.sn));
  for (let sn = 0; sn <= top; sn++) {
    const held = agents.map(({ hby }) => hby.db.kels.getLast(hab.pre!, sn)).filter((said) => said !== null);
    assertEquals(new Set(held).size, 1, `one event at ${sn}`);
  }
}

test("two custodians propose at one place: each member is asked for both, and signs only what it approves", function*() {
  const world = yield* openWorld(TWO_OF_THREE, { members: ["ha"] }), proposeSecond = yield* openSecond(world);
  const [ia, ib, ic] = world.issuers, [ha] = world.holders, { sn } = ia.hab.kever!;
  const first = yield* propose(world), second = yield* proposeSecond(ib);
  for (const member of [ib, ic]) yield* approveGrant(member, first);
  for (const member of [ia, ic]) yield* approveGrant(member, second);
  for (const [custodian, grant] of [[ia, first], [ib, second]] as const) {
    for (const member of [custodian, ic]) yield* approve(member, yield* asked(member, grant, "qry"));
  }
  // The custodians do not hear of each other's anchor before they made their own.
  world.loses.to = (agent) => agent === ia || agent === ib;
  for (const grant of [first, second]) yield* approveExchange(ha, grant);
  world.loses.to = (agent, body) => {
    const isFromMember = new TextDecoder().decode(body).includes("/multisig/bup");
    return (agent === ia || agent === ib) && isFromMember;
  };
  world.clock.skew += 61_000;
  yield* approve(ia, yield* asked(ia, first, "bup"));
  yield* approve(ib, yield* asked(ib, second, "bup"));
  const updates = [yield* asked(ic, first, "bup"), yield* asked(ic, second, "bup")];
  assertEquals(updates.map(({ event }) => event!.sn), [sn + 1, sn + 1]);
  assertNotEquals(updates[0].id, updates[1].id);
  world.loses.to = () => false;
  yield* passMinutes(world, 3);
  for (const agent of world.agents) assertEquals(agent.hby.db.getKever(ia.hab.pre!)!.sn, sn, "nobody signed by itself");
  assertEquals((yield* asked(ib, first, "bup")).id, updates[0].id);
  assertEquals((yield* asked(ia, second, "bup")).id, updates[1].id);

  yield* approve(ic, updates[0]);
  yield* completed(world, first, [ia, ic]);
  const isPassed = (agent: Agent) => agent.hab.kever!.sn === sn + 1;
  for (let minutes = 0; minutes < 10 && !world.issuers.every(isPassed); minutes++) yield* passMinutes(world, 1);
  assert(world.issuers.every(isPassed), "the approved update is accepted by all, and the other is not");
  // The custodian signs no other event by itself: its host approves the one at the next place first.
  const next = yield* asked(ib, second, "bup");
  assertEquals([next.event!.sn, next.proposer], [sn + 2, ib.member.pre!]);
  yield* passMinutes(world, 2);
  assertEquals(pendingOf(ic, second), []);
  yield* approve(ib, next);
  const again = () => pendingOf(ic, second)[0];
  for (let minutes = 0; minutes < 10 && again()?.event?.sn !== sn + 2; minutes++) yield* passMinutes(world, 1);
  assertEquals(again().event!.sn, sn + 2, "its custodian proposes the other update at the next place");
  yield* approve(ic, again());
  yield* until(() => world.issuers.every(({ hab }) => hab.kever!.sn === sn + 2), "the second update");
  assertOneKel(world);
});
