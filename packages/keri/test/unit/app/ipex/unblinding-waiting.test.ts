/**
 * Peer Unblind requests a discloser cannot answer yet: one that waits for the issuer's anchoring event, one that
 * arrived while no signer was held, and one that was stored before its Grant ended. Each ends at the Grant's deadline
 * and leaves nothing to look at.
 */
import { parseBytes } from "cesr-ts";
import { type Operation, run } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import {
  abandonUnblinding,
  requestUnblind,
  type UnblindingOperations,
  unblindingStatus,
} from "../../../../src/app/ipex/unblinding-workflow.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { PacketBatch, type WorkPacket } from "../../../../src/core/packets.ts";
import { withholdSigners } from "../../../support/packet-runtime.ts";
import { pastDeadline } from "./issuance-fixtures.ts";
import { presentation, STATES } from "./unblinding-fixtures.ts";

const ANCHORS = 3;

/** A presentation whose discloser has the peer's request but not the issuer's events that anchor what it asks for. */
function* requested() {
  const f = yield* presentation(), grant = f.grant.said!;
  const { db } = f.presenter.hby, pre = f.sender.pre, latest = f.sender.kever!.sn;
  const lacking = Array.from({ length: ANCHORS }, (_, back) => latest - back)
    .map((sn): [number, string] => [sn, db.kels.getLast(pre, sn)!]);
  for (const [sn, said] of lacking) db.kels.remOn(pre, sn, said);
  const requester = f.mk(f.observer), responder = f.mk(f.presenter);
  requestUnblind(requester, grant, { states: STATES });
  yield* requester.processOnce();
  const owner = f.presenter.runtime.ipex!.unblind(f.sender);
  return {
    ...f,
    grant,
    requester,
    responder,
    owner,
    /** How often the issuer's KEL was asked for. */
    asked: () => f.presenter.runtime.cues.toArray().filter((cue) => cue.kin === "query").length,
    arrive() {
      for (const [sn, said] of lacking) db.kels.addOn(pre, sn, said);
    },
  };
}

type Requested = ReturnType<typeof requested> extends Operation<infer World> ? World : never;

/** What the responder's side of `grant` reads as. */
function answering(ops: UnblindingOperations, grant: string) {
  return unblindingStatus(ops, grant, { role: "responder" });
}

Deno.test("a waiting request asks for the issuer's KEL at once and every five seconds, not at the peer's resend rate", async () => {
  await run(function*() {
    const f = yield* requested();
    const first = yield* f.responder.processOnce();
    assertEquals(f.asked(), 1);
    // The peer re-dates its query, as it does when one aged: a new query about the same missing event.
    const redated = f.observer.runtime.ipex!.unblind(f.verifier).requery(f.requester.liveOf(f.grant)!.xid);
    const decision = yield* f.presenter.runtime.protocol.dispatch(parseBytes(redated)[0]);
    assertEquals(decision.decision?.kind, "accept");
    yield* f.responder.processOnce();
    assertEquals(f.asked(), 1, "the copy keeps the time of the next question");
    const wait = first.dueAt! - f.s.clock.now();
    assert(wait > 4_000 && wait <= 5_000, `the pass is due when the question is: ${wait}`);
    f.s.clock.skew += wait;
    yield* f.responder.processOnce(new PacketBatch([]));
    assertEquals(f.asked(), 2);
  });
});

/** Assert that nothing of the request on `f`'s discloser remains: no stored row, no wait, no time to wake at. */
function assertForgotten(f: Requested, xid: string): void {
  assertEquals([...f.presenter.hby.db.heldu.getTopItemIter()].length, 0, "the stored request is gone");
  assertEquals(f.owner.missingSource(xid), null, "nothing waits for the issuer");
  assertEquals(f.owner.dueAt(), null, "there is no time to look again");
  assertEquals(f.owner.awaitingReply(), []);
}

for (const signer of ["held", "not held"]) {
  Deno.test(`a request whose anchoring event never arrives ends at the Grant's deadline (signer ${signer})`, async () => {
    await run(function*() {
      const f = yield* requested(), { xid } = f.requester.liveOf(f.grant)!;
      if (signer === "not held") withholdSigners(f.sender);
      yield* f.responder.processOnce();
      assertEquals(answering(f.responder, f.grant).state, "active");
      f.s.clock.skew = pastDeadline(f.presenter, f.grant);
      const { dueAt } = yield* f.responder.processOnce(new PacketBatch([]));
      const status = answering(f.responder, f.grant);
      assertEquals(status.state, "expired");
      assert(status.state === "expired" && status.reason.includes("never received"), "it names the missing event");
      assertForgotten(f, xid);
      assertEquals(dueAt, null);
      assertEquals(f.asked(), 1, "the issuer's KEL is not asked for past the deadline");
      // The event arrives too late: nothing takes the request up again.
      f.arrive();
      yield* f.responder.processOnce();
      assertEquals(answering(f.responder, f.grant).state, "expired");
    });
  });
}

Deno.test("abandoning a request that waits for the issuer's event stops the questions", async () => {
  await run(function*() {
    const f = yield* requested(), { xid } = f.requester.liveOf(f.grant)!;
    yield* f.responder.processOnce();
    abandonUnblinding(f.responder, f.grant, "Declined", { role: "responder" });
    assertForgotten(f, xid);
    f.s.clock.skew += 6_000;
    yield* f.responder.processOnce();
    assertEquals(f.asked(), 1);
  });
});

Deno.test("a request stored before its Grant ended is dropped in the first pass after a restart", async () => {
  await run(function*() {
    const f = yield* presentation(), grant = f.grant.said!, requester = f.mk(f.observer);
    withholdSigners(f.sender);
    requestUnblind(requester, grant, { states: STATES });
    yield* requester.processOnce();
    const { heldu } = f.presenter.hby.db;
    assertEquals([...heldu.getTopItemIter()].length, 1, "the request is stored");
    f.presenter.runtime.ipex!.release(f.sender.pre);
    f.s.clock.skew = pastDeadline(f.presenter, grant);
    const { dueAt } = yield* f.mk(f.presenter).processOnce();
    assertEquals([[...heldu.getTopItemIter()].length, dueAt], [0, null]);
  });
});

Deno.test("an overdue request is examined once, then never again", async () => {
  await run(function*() {
    const f = yield* requested();
    // It arrives, and no pass runs before the Grant's deadline.
    f.s.clock.skew = pastDeadline(f.presenter, f.grant);
    assertEquals(f.owner.awaitingReply().map(({ grant }) => grant), [f.grant]);
    yield* f.responder.processOnce();
    assertEquals(answering(f.responder, f.grant).state, "expired");
    assertEquals(f.owner.awaitingReply(), []);
  });
});

Deno.test("an owner forgets a finished operation once its Grant has ended", async () => {
  await run(function*() {
    const f = yield* requested();
    f.arrive();
    for (let pass = 0; pass < 20 && unblindingStatus(f.requester, f.grant).state === "active"; pass++) {
      yield* f.responder.processOnce();
      yield* f.requester.processOnce();
    }
    assertEquals(answering(f.responder, f.grant).state, "done");
    // deno-lint-ignore no-explicit-any
    const remembered = () => (f.owner as any).operations.size;
    assertEquals(remembered(), 1, "until then it refuses its transaction");
    f.s.clock.skew = pastDeadline(f.presenter, f.grant);
    yield* f.responder.processOnce();
    assertEquals(remembered(), 0);
  });
});

Deno.test("a request that cannot be answered when it arrives is told to the owners, who end it with the reason", async () => {
  await run(function*() {
    const f = yield* presentation(), grant = f.grant.said!, requester = f.mk(f.observer), responder = f.mk(f.presenter);
    // The discloser holds neither the root nor an opening of the later updates, so it cannot prove their state.
    f.sender.mgr.ks.rroots.rem([f.sender.pre, f.rip.said!]);
    const told = new Deck<WorkPacket>();
    f.presenter.runtime.ownerWork.connect(told);
    requestUnblind(requester, grant, { states: STATES });
    yield* requester.processOnce();
    assertEquals([...f.presenter.hby.db.heldu.getTopItemIter()].length, 1, "the request is stored");
    const packets = told.toArray();
    assertEquals(packets.filter(({ kind }) => kind === "answered").length, 1);
    yield* responder.processOnce(new PacketBatch(packets));
    const status = unblindingStatus(responder, grant, { role: "responder" });
    assertEquals(status.state, "failed");
    assertEquals([...f.presenter.hby.db.heldu.getTopItemIter()].length, 0, "nothing is owed any more");
  });
});
