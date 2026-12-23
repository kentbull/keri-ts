/** Two issuances of one group under different custodians: the group's KEL has one event at each sequence number. */
import { parseBytes } from "cesr-ts";
import { type Operation, run, sleep } from "effection";
import { assert, assertEquals, assertInstanceOf } from "jsr:@std/assert";
import { type Dhke, GroupRoundOpenError } from "../../../../src/acdc/dhking.ts";
import { acdcmap } from "../../../../src/acdc/messaging.ts";
import { type IssuanceNotice, proposeGroupIssuance } from "../../../../src/app/ipex/group-issuance.ts";
import { abandonIssuance } from "../../../../src/app/ipex/issuance.ts";
import {
  type Agent,
  anchorAll,
  approveExchange,
  approveGrant,
  holdsGrant,
  openWorld,
  ops,
  type PartySpec,
  propose,
  shown,
  statusOf,
  until,
  type World,
} from "./group-share-world.ts";

const TWO_OF_TWO: PartySpec = { members: ["ia", "ib"] };
const TWO_OF_THREE: PartySpec = { members: ["ia", "ib", "ic"], isith: "2" };

function test(name: string, body: () => Operation<void>): void {
  Deno.test(name, async () => {
    await run(body);
  });
}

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

/** Wait until everybody accepted the Grants and the group's whole KEL, a minute at a time for what is told again. */
function* issued(world: World, grants: string[]): Operation<void> {
  const { agents, issuers: [{ hab }] } = world;
  const isDone = () => agents.every(({ runtime }) => grants.every((grant) => runtime.exc.complete(grant)));
  for (let minutes = 0; minutes < 20 && !isDone(); minutes++) {
    for (let looks = 0; looks < 60 && !isDone(); looks++) yield* sleep(10);
    if (!isDone()) world.clock.skew += 61_000;
  }
  const states = () => agents.map((agent) => [agent.name, ...grants.map((grant) => shown(agent, grant))].join(" "));
  assert(isDone(), states().join(", "));
  const heads = () => new Set(agents.map(({ hby }) => hby.db.getKever(hab.pre!)!.said));
  yield* until(() => heads().size === 1, "one head");
  assertOneKel(world);
}

/** Run a consent that is refused because of the round of `grant`. */
function* assertRoundOpen(consent: () => Operation<unknown>, grant: string): Operation<void> {
  let refusal: unknown;
  try {
    yield* consent();
  } catch (error) {
    refusal = error;
  }
  assertInstanceOf(refusal, GroupRoundOpenError);
  assertEquals(refusal.grant, grant);
}

for (const [first, second] of [["ia", "ib"], ["ib", "ia"]]) {
  test(`2 of 2, crossed proposals: ${second} gives its own up and issues after ${first}`, function*() {
    const world = yield* openWorld(TWO_OF_TWO, { members: ["ha"] }), proposeSecond = yield* openSecond(world);
    const [ia, ib] = world.issuers, [ha] = world.holders;
    const onFirst = yield* propose(world), onSecond = yield* proposeSecond(ib);
    yield* assertRoundOpen(() => approveGrant(ib, onFirst), onSecond);
    yield* assertRoundOpen(() => approveGrant(ia, onSecond), onFirst);
    const isFirstKept = first === "ia", [kept, given] = isFirstKept ? [onFirst, onSecond] : [onSecond, onFirst];
    const other = isFirstKept ? ib : ia;
    abandonIssuance(ops(other), given);
    yield* approveGrant(other, kept);
    yield* assertRoundOpen(() => isFirstKept ? proposeSecond(ib) : propose(world), kept);
    yield* approveExchange(ha, kept);
    yield* issued(world, [kept]);
    const again = isFirstKept ? yield* proposeSecond(ib) : yield* propose(world);
    yield* approveGrant(isFirstKept ? ia : ib, again);
    yield* approveExchange(ha, again);
    yield* issued(world, [kept, again]);
  });
}

const isGroupEvent = (body: Uint8Array, group: string) =>
  body.length > 0 && parseBytes(body).some(({ body: { ilk, ked } }) => ilk === "ixn" && ked?.i === group);

for (const isLate of [false, true]) {
  test(`2 of 3, the second custodian ${isLate ? "anchors before" : "after"} it hears of the first update`, function*() {
    const world = yield* openWorld(TWO_OF_THREE, { members: ["ha"] }), proposeSecond = yield* openSecond(world);
    const [ia, ib, ic] = world.issuers, [ha] = world.holders, group = ia.hab.pre!, { sn } = ia.hab.kever!;
    const onFirst = yield* propose(world), onSecond = yield* proposeSecond(ib);
    yield* approveGrant(ic, onFirst);
    yield* assertRoundOpen(() => approveGrant(ic, onSecond), onFirst);
    if (isLate) world.loses.to = (agent, body) => agent === ib && isGroupEvent(body, group);
    yield* approveExchange(ha, onFirst);
    yield* until(() => [ia, ic].every(({ runtime }) => runtime.exc.complete(onFirst)), "the first issuance");
    yield* approveGrant(ic, onSecond);
    yield* approveExchange(ha, onSecond);
    if (isLate) {
      const noticeOf = () => (statusOf(ic, onSecond) as { notice?: IssuanceNotice }).notice;
      yield* until(() => noticeOf() !== undefined, () => `a notice at ${shown(ic, onSecond)}`);
      assertEquals(noticeOf()!.reason, "anchorConflict");
      assertEquals(ib.hab.kever!.sn, sn, "its custodian anchored at the place that was taken");
      world.loses.to = () => false;
    }
    yield* issued(world, [onFirst, onSecond]);
    assertEquals(ia.hab.kever!.sn, sn + 2);
  });
}

/** Let a member take part in the rounds of two custodians, as one could before {@link GroupRoundOpenError}. */
function allowBoth({ runtime, hab }: Agent): void {
  const dhke: Pick<Dhke, "requireNoOtherCustodian"> = runtime.ipex!.dhke(hab);
  dhke.requireNoOtherCustodian = () => {};
}

/** Begin two rounds of different custodians that everybody consents to; the holder's consents come `gapMs` apart. */
function* beginBoth(world: World, gapMs: number): Operation<string[]> {
  const proposeSecond = yield* openSecond(world), { issuers, holders: [ha] } = world, [ia, ib] = issuers;
  issuers.forEach(allowBoth);
  const grants = [yield* propose(world), yield* proposeSecond(ib)];
  for (const [index, custodian] of [ia, ib].entries()) {
    for (const member of issuers) if (member !== custodian) yield* approveGrant(member, grants[index]);
  }
  yield* until(() => grants.every((grant) => holdsGrant(ha, grant)), "both Grants");
  yield* approveExchange(ha, grants[0]);
  yield* sleep(gapMs);
  yield* approveExchange(ha, grants[1]);
  return grants;
}

for (const gapMs of [0, 5, 20, 60]) {
  test(`2 of 2, both rounds open, consents ${gapMs} ms apart: no member signs twice at one place`, function*() {
    const world = yield* openWorld(TWO_OF_TWO, { members: ["ha"] });
    yield* beginBoth(world, gapMs);
    for (let minutes = 0; minutes < 5; minutes++) {
      yield* sleep(300);
      world.clock.skew += 61_000;
    }
    assertOneKel(world);
  });

  test(`2 of 3, both rounds open, consents ${gapMs} ms apart: the custodian that lost the place anchors again`, function*() {
    const world = yield* openWorld(TWO_OF_THREE, { members: ["ha"] });
    yield* issued(world, yield* beginBoth(world, gapMs));
  });
}
