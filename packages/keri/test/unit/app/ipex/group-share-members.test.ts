/** Blind sharing by groups whose members are absent, late, wrong, or give up. */
import { concatBytes, Counter, Kinds, MtrDex, parseBytes, Salter, Vrsn_2_0 } from "cesr-ts";
import { ensure, type Operation, run, sleep } from "effection";
import { assert, assertEquals, assertNotEquals, assertThrows } from "jsr:@std/assert";
import { RegistryAuthor } from "../../../../src/acdc/authoring.ts";
import { DHKE_ROUTE, generateKeyPair } from "../../../../src/acdc/dhke-wire.ts";
import {
  approveGroupIpex,
  groupIpexProposals,
  groupIpexStatus,
  proposeGroupAdmit,
} from "../../../../src/app/ipex/group-ipex.ts";
import { type IssuanceNotice, RoundProposalRefused } from "../../../../src/app/ipex/group-issuance.ts";
import { AwaitingRootError } from "../../../../src/app/ipex/group-root.ts";
import { abandonIssuance, type IssuanceStatus } from "../../../../src/app/ipex/issuance.ts";
import { wrapForGroup } from "../../../../src/app/multisig/dhke-wrappers.ts";
import { MULTISIG_QRY_ROUTE } from "../../../../src/app/multisig/grouping.ts";
import { query } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import {
  type Agent,
  approve,
  approveExchange,
  approveGrant,
  approveWhatIsAsked,
  asked,
  completed,
  consentAll,
  groupProof,
  holdsGrant,
  openWorld,
  ops,
  type PartySpec,
  propose,
  rootOf,
  rotateGroup,
  rotateMember,
  rowOf,
  secretsOf,
  settled,
  shown,
  statusOf,
  until,
  type World,
} from "./group-share-world.ts";

const ISSUERS: PartySpec = { members: ["ia", "ib"] }, HOLDERS: PartySpec = { members: ["ha", "hb"] };
const TWO_OF_THREE = { isith: "2" };
const DAY_MS = 86_400_000;

function test(name: string, body: () => Operation<void>): void {
  Deno.test(name, async () => {
    await run(body);
  });
}

const headOf = ({ registry }: World, { runtime }: Agent) => runtime.acdc!.store.headEvent(registry)?.ilk;
const phaseOf = (agent: Agent, grant: string) => (statusOf(agent, grant) as { phase?: string }).phase;

/** The SAIDs of the DH messages of one kind in a request. */
function dhSaids(bytes: Uint8Array, ilk: "qry" | "rpy"): string[] {
  if (bytes.length === 0) return [];
  const bodies = parseBytes(bytes).map(({ body }) => body);
  return bodies.filter((body) => body.ilk === ilk && body.ked?.r === DHKE_ROUTE).map(({ said }) => said!);
}

/** Wait until an agent's status shows `wanted`, as {@link shown} writes it. */
function* reads(agent: Agent, grant: string, wanted: string): Operation<void> {
  yield* until(() => shown(agent, grant).startsWith(wanted), () => `${wanted}, not ${shown(agent, grant)}`);
}

/** Assert that an ended round left an agent nothing secret and nothing to go on with, also after a restart. */
function* assertOver(world: World, agent: Agent, grant: string, state: IssuanceStatus["state"]): Operation<void> {
  for (const when of ["at once", "after a restart"]) {
    yield* until(() => secretsOf(world, agent).length === 0, `${agent.name} to delete its secrets ${when}`);
    assertEquals(statusOf(agent, grant).state, state, `${agent.name} ${when}`);
    if (when === "at once") yield* world.restart(agent);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Members that take no part

test("a member without weight, and one nobody waited for, get the root and the Grant", function*() {
  const isith = ["1/2", "1/2", "0"];
  const world = yield* openWorld({ members: ["ia", "ib", "ic"], isith }, { members: ["ha", "hb", "hc"], isith });
  yield* approveWhatIsAsked(world.agents);
  const grant = yield* propose(world), [, ib] = world.issuers, [ha, hb] = world.holders;
  yield* approveGrant(ib, grant);
  yield* approveExchange(ha, grant);
  yield* approveExchange(hb, grant);
  yield* completed(world, grant);
  yield* settled(world);
});

test("two of three members finish while the third is away, and it catches up when it returns", function*() {
  const world = yield* openWorld(
    { members: ["ia", "ib", "ic"], ...TWO_OF_THREE },
    { members: ["ha", "hb", "hc"], ...TWO_OF_THREE },
  );
  yield* approveWhatIsAsked(world.agents);
  const [ia, ib, ic] = world.issuers, [ha, hb, hc] = world.holders;
  yield* world.stop(ic);
  yield* world.stop(hc);
  const grant = yield* propose(world);
  yield* approveGrant(ib, grant);
  yield* approveExchange(ha, grant);
  yield* approveExchange(hb, grant);
  yield* completed(world, grant, [ia, ib, ha, hb]);
  yield* settled(world, [ia, ib, ha, hb]);
});

// ---------------------------------------------------------------------------------------------------------------------
// The Admit

test("a member without the root signs no Admit, and signs it once its copy came", function*() {
  const world = yield* openWorld(ISSUERS, HOLDERS), grant = yield* consentAll(world);
  yield* completed(world, grant);
  yield* settled(world);
  const [ha, hb] = world.holders, root = rootOf(world, hb)!, { mgr } = hb.hab;
  const holds = mgr.hasRegistryRoot.bind(mgr), groupIpex = (agent: Agent) => agent.runtime.operations!.groupIpex;
  mgr.hasRegistryRoot = () => false;
  yield* reads(hb, grant, "active/awaitingRoot");
  const { said } = yield* proposeGroupAdmit(groupIpex(ha), { hab: ha.hab, grant });
  yield* until(() => groupIpexProposals(groupIpex(hb)).some((p) => p.said === said), "the Admit's proposal");
  let refusal: unknown;
  try {
    yield* approveGroupIpex(groupIpex(hb), said);
  } catch (error) {
    refusal = error;
  }
  assert(refusal instanceof AwaitingRootError, `refused by name: ${refusal}`);
  mgr.hasRegistryRoot = holds;
  assertEquals(rootOf(world, hb), root);
  yield* approveGroupIpex(groupIpex(hb), said);
  yield* until(() => groupIpexStatus(groupIpex(ha), said).state === "done", "the Admit");
  for (const issuer of world.issuers) yield* reads(issuer, grant, "done/shared");
});

// ---------------------------------------------------------------------------------------------------------------------
// The Grant's signatures

test("a member approves a Grant days after it was proposed, also after a restart of both", function*() {
  const world = yield* openWorld(ISSUERS, HOLDERS), grant = yield* propose(world), [ia, ib] = world.issuers;
  yield* approveWhatIsAsked(world.agents);
  yield* until(() => ib.runtime.exc.complete(grant) || shown(ib, grant) !== "", "the proposal");
  yield* sleep(300);
  world.clock.skew += DAY_MS / 2;
  yield* world.restart(ia);
  yield* world.restart(ib);
  yield* approveGrant(ib, grant);
  for (const holder of world.holders) yield* approveExchange(holder, grant);
  yield* completed(world, grant);
  yield* settled(world);
});

test("a Grant its members never sign ends after seven days", function*() {
  const world = yield* openWorld(ISSUERS, HOLDERS), grant = yield* propose(world), [ia] = world.issuers;
  world.clock.skew += 7 * DAY_MS - 60_000;
  yield* sleep(100);
  yield* reads(ia, grant, "active/awaitingGrantSignatures");
  world.clock.skew += 120_000;
  yield* until(() => statusOf(ia, grant).state === "expired", () => `the end, not ${shown(ia, grant)}`);
  assertEquals(phaseOf(ia, grant), "sign");
  yield* assertOver(world, ia, grant, "expired");
  for (const holder of world.holders) assertEquals(holdsGrant(holder, grant), false);
});

// ---------------------------------------------------------------------------------------------------------------------
// Rotation

test("a group rotation before the Grant is signed voids it, and a new Grant on the registry completes", function*() {
  const world = yield* openWorld(ISSUERS, HOLDERS), voided = yield* propose(world), [ia, ib] = world.issuers;
  yield* rotateGroup(world.agents, world.issuers);
  yield* until(() => statusOf(ia, voided).state === "superseded", () => shown(ia, voided));
  yield* assertOver(world, ia, voided, "superseded");
  const grant = yield* consentAll(world);
  assertNotEquals(grant, voided);
  yield* completed(world, grant);
  yield* settled(world);
  assertEquals(headOf(world, ib), "bup");
});

test("a member that rotates while its update waits gets the salt under its new key", function*() {
  const world = yield* openWorld({ members: ["ia", "ib"] }, { members: ["ha"] });
  yield* approveWhatIsAsked(world.agents);
  const [ia, ib] = world.issuers, grant = yield* propose(world);
  yield* approveGrant(ib, grant);
  yield* until(() => holdsGrant(world.holders[0], grant), "the Grant");
  yield* until(() => world.dh.some(({ ilk }) => ilk === "qry"), "the query it approved to go out");
  yield* world.stop(ib);
  yield* approveExchange(world.holders[0], grant);
  yield* until(() => rowOf(ia, grant)?.phase === "confirm", "the custodian's update");
  yield* world.restart(ib);
  yield* rotateMember(world.agents, ib);
  yield* completed(world, grant);
  yield* settled(world);
});

for (const side of ["issuers", "holders"] as const) {
  test(`a member of the ${side} that rotated and told nobody takes part under its new key`, function*() {
    const one = { members: ["one"] },
      world = yield* openWorld(
        side === "issuers" ? ISSUERS : one,
        side === "holders" ? HOLDERS : one,
      );
    yield* approveWhatIsAsked(world.agents);
    const grant = yield* propose(world), [, rotated] = world[side];
    rotated.member.rotate();
    for (const issuer of world.issuers.slice(1)) yield* approveGrant(issuer, grant);
    for (const holder of world.holders) yield* approveExchange(holder, grant);
    yield* completed(world, grant);
    yield* settled(world);
  });
}

for (const side of ["issuers", "holders"] as const) {
  test(`the ${side}' group rotates after the Grant is signed, and the round goes on with the same bodies`, function*() {
    const world = yield* openWorld(ISSUERS, HOLDERS), grant = yield* propose(world);
    yield* approveWhatIsAsked(world.agents);
    yield* approveGrant(world.issuers[1], grant);
    for (const holder of world.holders) yield* until(() => holdsGrant(holder, grant), "the Grant");
    yield* until(() => world.dh.some(({ ilk }) => ilk === "qry"), "the query");
    yield* rotateGroup(world.agents, world[side]);
    for (const holder of world.holders) yield* approveExchange(holder, grant);
    yield* completed(world, grant);
    yield* settled(world);
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The custodian

test("a custodian lost before it proposes the update leaves the registry usable for another Grant", function*() {
  const world = yield* openWorld({ members: ["ia", "ib", "ic"], ...TWO_OF_THREE }, { members: ["ha"] });
  yield* approveWhatIsAsked(world.agents);
  const [ia, ib, ic] = world.issuers, [ha] = world.holders, lost = yield* propose(world);
  yield* approveGrant(ib, lost);
  yield* until(() => holdsGrant(ha, lost) && rowOf(ib, lost)?.phase === "agree", "the Grant");
  yield* world.stop(ia);
  yield* approveExchange(ha, lost);
  assertEquals(headOf(world, ib), "rip", "nothing was anchored");
  abandonIssuance(ops(ib), lost);
  yield* assertOver(world, ib, lost, "abandoned");
  // Nobody can tell the holder, so its person gives the first Grant up too.
  abandonIssuance(ops(ha), lost);
  // The next one is proposed by a member that is here.
  world.issuers.splice(0, 3, ib, ic, ia);
  const grant = yield* propose(world);
  yield* approveGrant(ic, grant);
  yield* approveExchange(ha, grant);
  yield* completed(world, grant, [ib, ic, ha]);
  yield* settled(world, [ib, ic, ha]);
});

test("a custodian lost after its proposal is not needed: the members finish and tell the holder", function*() {
  const world = yield* openWorld({ members: ["ia", "ib", "ic"], ...TWO_OF_THREE }, { members: ["ha"] });
  const [ia, ib, ic] = world.issuers, grant = yield* propose(world), others = [ib, ic, world.holders[0]];
  yield* approveGrant(ib, grant);
  yield* approveGrant(ic, grant);
  yield* approveExchange(world.holders[0], grant);
  for (const member of [ia, ib]) yield* approve(member, yield* asked(member, grant, "qry"));
  yield* approve(ia, yield* asked(ia, grant, "bup"));
  const updates = [yield* asked(ib, grant, "bup"), yield* asked(ic, grant, "bup")];
  yield* world.stop(ia);
  yield* approve(ib, updates[0]);
  yield* approve(ic, updates[1]);
  yield* completed(world, grant, others);
  yield* settled(world, others);
  yield* world.restart(ia);
  world.clock.skew += 61_000;
  yield* completed(world, grant);
  yield* settled(world);
});

test("a custodian whose members are away for days makes one query, and sends it to nobody", function*() {
  const world = yield* openWorld(ISSUERS, { members: ["ha"] }), [ia, ib] = world.issuers;
  const grant = yield* propose(world);
  yield* approveGrant(ib, grant);
  yield* approve(ia, yield* asked(ia, grant, "qry"));
  yield* world.stop(ib);
  const { said } = rowOf(ia, grant)!.proposed!;
  for (let day = 0; day < 5; day++) {
    yield* sleep(100);
    assertEquals(rowOf(ia, grant)!.proposed!.said, said, `the same body on day ${day}`);
    world.clock.skew += DAY_MS + 1_000;
  }
  assertEquals(world.dh, [], "the holder got no query");
});

test("members sign no query of a member that is not the custodian", function*() {
  const world = yield* openWorld(ISSUERS, { members: ["ha"] }), [ia, ib] = world.issuers;
  yield* approveWhatIsAsked(world.agents);
  const grant = yield* propose(world);
  yield* approveGrant(ib, grant);
  yield* until(() => rowOf(ia, grant)?.phase === "agree", "the signed Grant");
  const stamp = new Date(world.clock.now()).toISOString().replace("Z", "000+00:00");
  const body = query(DHKE_ROUTE, { x: grant, pk: { [world.registry]: generateKeyPair().publicKey } }, {
    pre: ib.hab.pre!,
    replyRoute: DHKE_ROUTE,
    pvrsn: Vrsn_2_0,
    kind: Kinds.json,
    stamp,
  });
  const signed = messagize(body, { tsgs: [groupProof([ib], body)], gvrsn: Vrsn_2_0 });
  const [child] = parseBytes(concatBytes(Counter.makeGVC(Vrsn_2_0), signed));
  const wrapper = yield* wrapForGroup(ib.member, ib.hab, { route: MULTISIG_QRY_ROUTE, child, stamp });
  yield* ia.runtime.reactor.processBytes(wrapper);
  yield* approveExchange(world.holders[0], grant);
  yield* until(() => world.dh.some(({ ilk }) => ilk === "qry"), "the custodian's query");
  assert(world.dh.every((sent) => sent.said !== body.said), "the other query went to nobody");
  yield* completed(world, grant);
});

test("an update that says something else than the Grant is not signed, and its approval is refused by name", function*() {
  const world = yield* openWorld(ISSUERS, { members: ["ha"] }), [, ib] = world.issuers;
  const { stage } = RegistryAuthor.prototype;
  RegistryAuthor.prototype.stage = function(reg, credential, _state, options) {
    return stage.call(this, reg, credential, "revoked", options);
  };
  yield* ensure(() => void (RegistryAuthor.prototype.stage = stage));
  const grant = yield* consentAll(world), noticeOf = () => (statusOf(ib, grant) as { notice?: IssuanceNotice }).notice;
  yield* until(() => noticeOf() !== undefined, () => `a notice at ${shown(ib, grant)}`);
  assertEquals(noticeOf(), { reason: "updateMismatch", registry: world.registry });
  const update = yield* asked(ib, grant, "bup");
  assertEquals(update.refusal, "updateMismatch");
  let refused: unknown;
  try {
    yield* approve(ib, update);
  } catch (error) {
    refused = error;
  }
  assert(refused instanceof RoundProposalRefused && refused.reason === "updateMismatch", `refused by name: ${refused}`);
  assertEquals(headOf(world, ib), "rip");
  assertEquals(rootOf(world, ib), null);
});

/** Make the salts a member derives from the exchange wrong. */
function deriveWrongly({ runtime, hab }: Agent): void {
  const dhke = runtime.ipex!.dhke(hab) as unknown as { derive(...args: unknown[]): { salt: unknown }[] };
  const derive = dhke.derive.bind(dhke), wrong = new Salter({ raw: new Uint8Array(16).fill(7), code: MtrDex.Salt_128 });
  dhke.derive = (...args) => derive(...args).map((candidate) => ({ ...candidate, salt: wrong }));
}

test("a custodian with a wrong salt: its members sign, the holder says it cannot open, and a new registry is needed", function*() {
  const world = yield* openWorld(ISSUERS, { members: ["ha"] }), [ha] = world.holders;
  deriveWrongly(world.issuers[0]);
  const grant = yield* consentAll(world);
  yield* until(() => statusOf(ha, grant).state === "headUnopenable", () => shown(ha, grant));
  assertEquals(rootOf(world, ha), null);
  // The holder says it once, so its process must not end before both issuers heard it.
  for (const issuer of world.issuers) {
    yield* until(() => statusOf(issuer, grant).state === "spurned", () => shown(issuer, grant));
    assertEquals(headOf(world, issuer), "bup");
  }
  yield* assertOver(world, ha, grant, "headUnopenable");
  // Not awaited as a rejection: the refusal comes before the first wait.
  const again = propose(world)[Symbol.iterator]();
  assertThrows(() => again.next(), Error, "accepted anchored RIP without updates");
});

// ---------------------------------------------------------------------------------------------------------------------
// Holder group

test("a holder member with a wrong salt waits for its root, and the one that answered finishes", function*() {
  const world = yield* openWorld({ members: ["ia"] }, HOLDERS), [ha, hb] = world.holders;
  yield* approveWhatIsAsked(world.agents);
  const grant = yield* propose(world);
  yield* approveExchange(ha, grant);
  // Its member's salts are lost, so nothing it holds opens the update.
  const dhke = hb.runtime.ipex!.dhke(hb.hab);
  dhke.keepSentSalts = () => {};
  yield* until(() => holdsGrant(hb, grant), "the Grant");
  yield* until(() => rowOf(ha, grant)?.proposed !== undefined, "the reply");
  yield* sleep(200);
  yield* approveExchange(hb, grant);
  yield* reads(hb, grant, "active/awaitingRoot");
  assertEquals(rootOf(world, hb), null);
});

test("two members that answer at once both have their reply signed, and one root comes out", function*() {
  const world = yield* openWorld({ members: ["ia"] }, HOLDERS),
    [ha, hb] = world.holders,
    grant = yield* propose(world);
  yield* approveWhatIsAsked(world.agents);
  for (const holder of world.holders) yield* until(() => holdsGrant(holder, grant), "the Grant");
  yield* until(() => world.dh.filter(({ ilk }) => ilk === "qry").length >= 2, "the query at both");
  // Neither hears of the other's reply before it made its own.
  const { loses } = world, isMade = () => [ha, hb].every((agent) => rowOf(agent, grant)?.proposed !== undefined);
  loses.to = (agent) => world.holders.includes(agent);
  yield* approveExchange(ha, grant);
  yield* approveExchange(hb, grant);
  yield* until(isMade, "both replies");
  loses.to = () => false;
  world.clock.skew += 61_000;
  yield* completed(world, grant);
  yield* settled(world);
});

test("a holder group takes a query it first reads minutes after its date, and repeats what it replied", function*() {
  const world = yield* openWorld({ members: ["ia"] }, HOLDERS), { loses } = world, replies: string[] = [];
  yield* approveWhatIsAsked(world.agents);
  let isLosingQueries = true, isLosingReplies = true;
  loses.to = (_agent, body) => {
    const [query] = dhSaids(body, "qry"), [reply] = dhSaids(body, "rpy");
    if (reply) replies.push(reply);
    return (!!query && isLosingQueries) || (!!reply && isLosingReplies);
  };
  const grant = yield* propose(world);
  for (const holder of world.holders) yield* approveExchange(holder, grant);
  const isAsked = () => world.holders.some((agent) => rowOf(agent, grant)?.querySaid !== undefined);
  yield* until(() => rowOf(world.issuers[0], grant)?.phase === "agree", "the query to be made");
  world.clock.skew += 120_000;
  assertEquals(isAsked(), false);
  isLosingQueries = false;
  yield* until(() => replies.length > 0, "a reply to the late query");
  isLosingReplies = false;
  world.clock.skew += 61_000;
  yield* completed(world, grant);
  yield* settled(world);
  // Members that hear of the query before each other's reply each make one, and make no other after it.
  const bodies = new Set(replies), isOneEach = bodies.size <= world.holders.length;
  assert(isOneEach && replies.length > bodies.size, `at most one body a member, sent again: ${replies.join()}`);
});

// ---------------------------------------------------------------------------------------------------------------------
// Giving up

/** Where a round is given up: once `isThere`, by the member at `who`. */
interface GivingUp {
  name: string;
  who: string;
  isThere: (world: World, grant: string) => boolean;
  consents: string[];
}

const phaseIs = (name: string, phase: string) => (world: World, grant: string) =>
  rowOf(world.agents.find((agent) => agent.name === name)!, grant)?.phase === phase;

const ENDINGS: GivingUp[] = [
  { name: "the proposer before the Grant is signed", who: "ia", isThere: phaseIs("ia", "sign"), consents: [] },
  { name: "the custodian while it exchanges keys", who: "ia", isThere: phaseIs("ia", "agree"), consents: ["ib"] },
  {
    name: "another issuer member while keys are exchanged",
    who: "ib",
    isThere: phaseIs("ib", "agree"),
    consents: ["ib"],
  },
  {
    name: "a holder member that waits for another",
    who: "hb",
    isThere: phaseIs("hb", "confirm"),
    consents: ["ib", "hb"],
  },
  {
    name: "a holder member that consented first",
    who: "ha",
    isThere: phaseIs("ha", "confirm"),
    consents: ["ib", "ha"],
  },
];

for (const { name, who, isThere, consents } of ENDINGS) {
  test(`given up by ${name}: nothing secret stays, also after a restart`, function*() {
    const world = yield* openWorld(ISSUERS, HOLDERS), grant = yield* propose(world);
    yield* approveWhatIsAsked(world.agents);
    const agent = world.agents.find((candidate) => candidate.name === who)!;
    for (const one of world.agents.filter((candidate) => consents.includes(candidate.name))) {
      yield* world.issuers.includes(one) ? approveGrant(one, grant) : approveExchange(one, grant);
    }
    yield* until(() => isThere(world, grant), () => `the phase, not ${shown(agent, grant)}`);
    abandonIssuance(ops(agent), grant);
    yield* assertOver(world, agent, grant, "abandoned");
    assertEquals(headOf(world, agent), "rip", "no event was spent on it");
  });
}

test("a round without an answer ends at the Grant's deadline for every member, with no secret left", function*() {
  const world = yield* openWorld(ISSUERS, HOLDERS), grant = yield* propose(world);
  yield* approveWhatIsAsked(world.agents);
  yield* approveGrant(world.issuers[1], grant);
  for (const holder of world.holders) yield* until(() => holdsGrant(holder, grant), "the Grant");
  yield* approveExchange(world.holders[0], grant);
  yield* until(() => rowOf(world.holders[0], grant)?.phase === "confirm", "the first member's reply");
  world.clock.skew += 7 * DAY_MS + 60_000;
  for (const issuer of world.issuers) {
    yield* until(() => statusOf(issuer, grant).state === "expired", () => shown(issuer, grant));
    yield* assertOver(world, issuer, grant, "expired");
  }
  assertEquals(headOf(world, world.issuers[0]), "rip");
});
