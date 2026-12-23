/**
 * What an issuer's round is worth while its update is made: before it is staged the round may still end and leaves nothing,
 * and from then on it goes on until its person gives it up.
 */
import { call, type Operation, run } from "effection";
import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { RegistryAuthor } from "../../../../src/acdc/authoring.ts";
import { IndividualDhke } from "../../../../src/acdc/dhke-individual.ts";
import { DhkeRounds } from "../../../../src/acdc/dhke-rounds.ts";
import {
  abandonIssuance,
  approveIssuanceExchange,
  issuanceStatus,
  prepareIssuanceGrant,
  spurnIssuance,
} from "../../../../src/app/ipex/issuance.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import { type Fact, PacketBatch } from "../../../../src/core/packets.ts";
import { Revery } from "../../../../src/core/routing.ts";
import { complete, isDh, opened } from "./dhke-fixtures.ts";
import { pastDeadline, type Scenario, scenario, type Sent } from "./issuance-fixtures.ts";

type Seam = "stage" | "anchor";

interface StoppedRound {
  reg: { regid: string };
  grant: string;
}

interface Result {
  state: string;
  /** Type of the registry's newest accepted event. */
  head: string | null | undefined;
  /** How many events the issuer signed meanwhile. */
  signed: number;
}

/** An issuer that has the holder's reply and stops at `seam` in its next step. */
function* stoppedAt(s: Scenario, seam: Seam) {
  const round = yield* opened(s), { issuerOps, holderOps, grant } = round;
  approveIssuanceExchange(holderOps, grant);
  yield* holderOps.processOnce();
  const restore = failing(RegistryAuthor.prototype, seam);
  yield* issuerOps.processOnce();
  restore();
  return round;
}

/** Make `name` of a class throw until the returned function is called. */
function failing(prototype: object, name: string, error: Error = new ValidationError(`no ${name} now`)): () => void {
  const original = Object.getOwnPropertyDescriptor(prototype, name)!;
  const fail = () => {
    throw error;
  };
  Object.defineProperty(prototype, name, { ...original, value: fail });
  return () => Object.defineProperty(prototype, name, original);
}

/** Like {@link stoppedAt}, but the process ends there: nothing after the seam is written. */
function* diedAt(s: Scenario, seam: Seam) {
  const end = Object.getOwnPropertyDescriptor(IndividualDhke.prototype, "end")!;
  Object.defineProperty(IndividualDhke.prototype, "end", { ...end, value: () => {} });
  const round = yield* stoppedAt(s, seam);
  Object.defineProperty(IndividualDhke.prototype, "end", end);
  s.issuer.runtime.ipex!.release(round.issuer.pre!);
  return round;
}

/** What a later process of the issuer does with the round: its status, the registry's head and the events it signed. */
function* laterProcess(s: Scenario, { reg, grant }: StoppedRound): Operation<Result> {
  const [issuer] = s.issuer.habs;
  s.issuer.runtime.ipex!.release(issuer.pre!);
  const before = issuer.kever!.sn!, ops = s.owner();
  for (let pass = 0; pass < 3; pass++) yield* ops.processOnce();
  const { state } = issuanceStatus(ops, grant);
  return { state, head: s.issuer.rgy.store.headEvent(reg.regid)?.ilk, signed: issuer.kever!.sn! - before };
}

const outcomeOf = ({ issuer: { hby, habs } }: Scenario, xid: string) => hby.db.dhrd.get([habs[0].pre!, xid])?.outcome;
const leftovers = ({ issuer: { hby } }: Scenario) =>
  [hby.ks.scand, hby.ks.sroot, hby.db.scope].map((table) => [...table.getTopItemIter()].length);

Deno.test("an issuer that ended before it staged an update stages none after the deadline", async () => {
  await run(function*() {
    const s = yield* scenario(), round = yield* diedAt(s, "stage");
    s.clock.skew = pastDeadline(s.issuer, round.grant) + 86_400_000;
    yield* s.issuer.runtime.protocol.processEscrowsOnce();
    assertEquals(yield* laterProcess(s, round), { state: "expired", head: "rip", signed: 0 });
    assertEquals(leftovers(s), [0, 0, 0], "the root nothing was staged from is gone");
  });
});

Deno.test("an issuer that ended before it staged an update goes on inside the deadline", async () => {
  await run(function*() {
    const s = yield* scenario(), round = yield* diedAt(s, "stage");
    assertEquals(yield* laterProcess(s, round), { state: "done", head: "bup", signed: 1 });
  });
});

Deno.test("an issuance that failed before its update was staged is over, and frees the registry", async () => {
  await run(function*() {
    const s = yield* scenario(), round = yield* stoppedAt(s, "stage"), { issuerOps, grant } = round;
    assertEquals(issuanceStatus(issuerOps, grant).state, "failed");
    assertEquals(outcomeOf(s, grant), "failed");
    assertEquals(leftovers(s), [0, 0, 0]);
    assertEquals(yield* laterProcess(s, round), { state: "failed", head: "rip", signed: 0 });
  });
});

Deno.test("an issuer whose anchor failed reads active with the reason, and tries the same update again", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuerOps, reg, grant } = yield* stoppedAt(s, "anchor");
    const status = issuanceStatus(issuerOps, grant);
    assert(status.state === "active" && status.failure);
    assertEquals(status.failure.reason, "no anchor now");
    const { dueAt } = yield* issuerOps.processOnce();
    assertEquals(dueAt, Date.parse(status.failure.retryAt), "the next look is the retry");
    assertEquals(s.issuer.rgy.store.headEvent(reg.regid)?.ilk, "rip", "not before its time");
    s.clock.skew += 60_000;
    yield* issuerOps.processOnce();
    assertEquals(issuanceStatus(issuerOps, grant), { state: "done", role: "issuer", phase: "issued" });
  });
});

for (const isLive of [true, false]) {
  Deno.test(`an update that is staged is not anchored once its person abandoned it, ${isLive ? "live" : "after a restart"}`, async () => {
    await run(function*() {
      const s = yield* scenario(), round = yield* stoppedAt(s, "anchor"), { issuerOps, issuer, grant } = round;
      if (!isLive) s.issuer.runtime.ipex!.release(issuer.pre!);
      const ops = isLive ? issuerOps : s.owner();
      abandonIssuance(ops, grant, "the user gave up");
      assertEquals(issuanceStatus(ops, grant).state, "abandoned");
      assertEquals(outcomeOf(s, grant), "abandoned");
      assertEquals(yield* laterProcess(s, round), { state: "abandoned", head: "rip", signed: 0 });
    });
  });
}

Deno.test("a Spurn that ends a stopped issuer's round leaves no root, and the registry can be used again", async () => {
  await run(function*() {
    const s = yield* scenario(), { holderOps, holder, reg, grant } = yield* diedAt(s, "stage");
    const { wire } = yield* spurnIssuance(holderOps, grant, "no");
    yield* s.issuer.runtime.reactor.processBytes(wire);
    yield* s.issuer.runtime.protocol.processEscrowsOnce();
    assertEquals(outcomeOf(s, grant), "spurned");
    const later = s.owner();
    yield* later.processOnce();
    assertEquals(leftovers(s), [0, 0, 0]);
    yield* prepareIssuanceGrant(later, {
      credential: reg.credential(),
      options: { recipient: holder.pre!, message: "Issue again" },
    });
  });
});

Deno.test("a round that the escrow pass ended loses its key at once, without a live operation or a new process", async () => {
  await run(function*() {
    const s = yield* scenario(), { issuer, grant } = yield* opened(s), { hby, runtime } = s.issuer;
    const facts = new Deck<Fact>();
    hby.db.facts.connect(facts);
    runtime.ipex!.release(issuer.pre!);
    const later = s.owner(), { mgr } = hby, open = mgr.requireRegistryRootAccess;
    mgr.requireRegistryRootAccess = () => {
      throw new ValidationError("The Keeper is locked");
    };
    yield* later.processOnce();
    assertEquals(leftovers(s)[0], 1, "the open round keeps its key");
    s.clock.skew = pastDeadline(s.issuer, grant) + 1_000;
    yield* runtime.protocol.processEscrowsOnce();
    mgr.requireRegistryRootAccess = open;
    assertEquals(outcomeOf(s, grant), "expired");
    yield* later.processOnce(new PacketBatch([...facts]));
    assertEquals(leftovers(s)[0], 0);
  });
});

Deno.test("each side of an issuance announces its root once", async () => {
  await run(function*() {
    const s = yield* scenario(), facts = new Deck<Fact>();
    for (const { hby } of [s.issuer, s.holder]) hby.mgr.facts.connect(facts);
    const { issuerOps, holderOps, grant, issuer, holder } = yield* opened(s);
    approveIssuanceExchange(holderOps, grant);
    yield* complete(s, issuerOps, holderOps, grant);
    const announced = [...facts].filter((fact) => fact.kind === "registryRoot").map(({ aid }) => aid);
    assertEquals(announced, [issuer.pre!, holder.pre!]);
  });
});

const replySeams: [string, object][] = [["acceptReply", Revery.prototype], ["holdReply", DhkeRounds.prototype]];
for (const [seam, prototype] of replySeams) {
  Deno.test(`an issuer that ended at ${seam} takes the same reply again, with KRAM still remembering it`, async () => {
    await run(function*() {
      const replies: Sent[] = [], s = yield* scenario();
      const { issuerOps, holderOps, grant, issuer } = yield* opened(s, (sent) => {
        if (isDh(sent, "rpy")) replies.push(sent);
        return isDh(sent, "rpy");
      });
      approveIssuanceExchange(holderOps, grant);
      yield* holderOps.processOnce();
      const { runtime } = s.issuer, [{ msg }] = replies;
      const restore = failing(prototype, seam, new Error("the process ended"));
      yield* call(() => assertRejects(() => run(() => runtime.reactor.processBytes(msg)), Error, "the process ended"));
      restore();
      runtime.ipex!.release(issuer.pre!);
      yield* runtime.reactor.processBytes(msg);
      assertEquals(s.issuer.hby.db.dhrd.get([issuer.pre!, grant])?.phase, "commit");
      yield* issuerOps.processOnce();
      assertEquals(issuanceStatus(issuerOps, grant), { state: "done", role: "issuer", phase: "issued" });
    });
  });
}
