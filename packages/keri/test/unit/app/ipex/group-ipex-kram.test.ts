/**
 * A group IPEX contribution that this member's own KRAM refuses is reported, not dropped (run in Docker).
 *
 * A 2-of-2 group's member signs its share of an Offer and feeds it to its own receiver. When KRAM refuses it for
 * its time or exchange lifetime, the consent throws `KramRefusedError`; when it is refused later, during the
 * operation's collection, the operation ends `expired` and `waitForGroupIpex` settles instead of timing out.
 *
 * A completed group exchange also reaches a KRAM receiver that holds the group only at its inception: the lead's
 * delivery carries the group's key state ahead of the exchange.
 */
import { parseBytes, Vrsn_2_0 } from "cesr-ts";
import { type Operation, run } from "effection";
import { assert, assertEquals, assertInstanceOf, assertMatch } from "jsr:@std/assert";
import { Regery } from "../../../../src/acdc/registraring.ts";
import type { Habery } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import {
  GroupIpexOperations,
  groupIpexStatus,
  proposeGroupIpex,
  waitForGroupIpex,
} from "../../../../src/app/ipex/group-ipex.ts";
import { ipexExnBody } from "../../../../src/app/ipex/ipex-building.ts";
import { dispatchEnvelope, envelopeFromFrame } from "../../../../src/app/protocol/parsering.ts";
import { type AgentRuntime, createAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { ResultWatcher } from "../../../../src/app/runtime/result-watcher.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import { KramRefusedError } from "../../../../src/core/errors.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { openLmdbRegistry } from "../../../../src/db/lmdb-stores.ts";
import { deliveringPoster, openGroup } from "./group-ipex-fixtures.ts";
import { KRAM, TestClock } from "./issuance-fixtures.ts";

/** The exchange lifetime and drift of `KRAM`, in ms: a message stamped now is fresh, one a quarter hour on is not. */
const AGE_MS = 15 * 60_000;

Deno.test("group IPEX consent throws KramRefusedError for a message past its exchange lifetime", async () => {
  await run(function*() {
    const clock = new TestClock(), { parties: [{ ops, group }], offer, openedAt } = yield* openGroup(clock);
    openedAt(clock.now() - AGE_MS);
    let refused: unknown;
    try {
      yield* proposeGroupIpex(ops, { hab: group, exn: offer });
    } catch (error) {
      refused = error;
    }
    assertInstanceOf(refused, KramRefusedError);
    assertEquals([refused.said, refused.refusal.reason], [offer.said, "lifetime"]);
    assert(refused.refusal.deadline, "the refusal names the last acceptable instant");
    assertEquals(ops.live.size, 0, "a refused consent records no operation");
  });
});

/**
 * A group Offer this member consented to, collected once, then aged until its KRAM cache is pruned: the next
 * collection feeds this member's stored contribution to its own receiver again and KRAM refuses it as late.
 */
function* beginThenAge(): Operation<{ ops: GroupIpexOperations; said: string }> {
  const clock = new TestClock(), { parties: [{ ops, group, runtime }], offer, openedAt } = yield* openGroup(clock);
  // The exchange opened a minute before the Offer was stamped, well inside its lifetime.
  openedAt(clock.now() - 60_000);
  const begun = yield* proposeGroupIpex(ops, { hab: group, exn: offer });
  yield* ops.processOnce();
  assertEquals(groupIpexStatus(ops, begun.said), { state: "active", phase: "awaitingMembers" });
  clock.skew += AGE_MS;
  runtime.protocol.kvy.kramer!.prune();
  return { ops, said: begun.said };
}

Deno.test("group IPEX operation ends expired with the KRAM reason", async () => {
  await run(function*() {
    const { ops, said } = yield* beginThenAge();
    yield* ops.processOnce();
    const status = groupIpexStatus(ops, said);
    assertEquals(status.state, "expired");
    assertMatch((status as { reason: string }).reason, /^KRAM refused message \S+: timeliness \(acceptable until /);
    assertEquals(ops.live.size, 0, "an expired operation stops retrying");
  });
});

Deno.test("waitForGroupIpex settles expired instead of timing out", async () => {
  await run(function*() {
    const { ops, said } = yield* beginThenAge();
    yield* ops.processOnce();
    const waited = yield* waitForGroupIpex(new ResultWatcher(systemClock), ops, said, { timeoutMs: 5_000 });
    assertEquals(waited.outcome, "settled");
    assertEquals(waited.status.state, "expired");
  });
});

/** A habery with a KRAM-enabled runtime on `clock`. */
function* kramMember(name: string, clock: TestClock): Operation<{ hby: Habery; runtime: AgentRuntime }> {
  const hby = yield* createHabery({
    name: `${name}-${crypto.randomUUID()}`,
    bran: `${name}GroupIpexKramPasscodeABCDE`,
    temp: true,
    skipConfig: true,
    skipSignator: true,
  });
  const baser = yield* openLmdbRegistry({ name: `${name}-${crypto.randomUUID()}`, temp: true });
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), clock, {
    acdc: new Regery(hby, baser),
    kram: KRAM,
  });
  return { hby, runtime };
}

/** Dispatch every message of `wire` into `hby`'s accepted state. */
function* learn(hby: Habery, wire: Uint8Array): Operation<void> {
  for (const frame of parseBytes(wire)) yield* dispatchEnvelope(envelopeFromFrame(frame, true), hby.rvy, hby.kevery);
}

Deno.test("a group Apply sent after a group rotation is accepted by a KRAM receiver holding the group's inception", async () => {
  await run(function*() {
    const clock = new TestClock();
    const sender = yield* kramMember("sender", clock), receiver = yield* kramMember("receiver", clock);
    const member = sender.hby.makeHab("member");
    const creation = sender.hby.makeGroupHab("group", member, [member.pre!], [member.pre!], undefined, {
      isith: "1",
      nsith: "1",
    });
    const group = creation.hab;
    yield* learn(sender.hby, messagize(creation.serder, { sigers: creation.sigers, gvrsn: Vrsn_2_0 }));
    // The receiver holds the member and the group at inception, nothing later.
    for (const pre of [member.pre!, group.pre!]) {
      for (const wire of sender.hby.db.clonePreIter(pre, 0, Vrsn_2_0)) yield* learn(receiver.hby, wire);
    }
    assertEquals(receiver.hby.db.getKever(group.pre!)?.sn, 0);
    const peer = receiver.hby.makeHab("peer");

    member.rotate();
    const rotation = sender.hby.rotateGroupHab("group");
    yield* learn(sender.hby, messagize(rotation.serder, { sigers: rotation.sigers, gvrsn: Vrsn_2_0 }));
    assertEquals(group.kever!.sn, 1, "the sender's group rotated");

    const postman = deliveringPoster(sender.hby, clock);
    const ops = new GroupIpexOperations({
      hby: sender.hby,
      rgy: sender.runtime.acdc!,
      exc: sender.runtime.exc,
      protocol: sender.runtime.protocol,
      postman,
      clock,
    });
    const apply = ipexExnBody(group.pre!, "/ipex/apply", [], { message: "Apply", recipient: peer.pre!, plan: [] });
    yield* proposeGroupIpex(ops, { hab: group, exn: apply });
    yield* ops.processOnce();
    assertEquals(groupIpexStatus(ops, apply.said!).state, "done");
    const delivered = [...postman.evts].filter((evt) => evt.dest === peer.pre);
    assertEquals(delivered.map((evt) => evt.kin), ["exchange"]);

    yield* receiver.runtime.reactor.processBytes(delivered[0].msg);
    yield* receiver.runtime.protocol.processEscrowsOnce();
    assertEquals(receiver.hby.db.getKever(group.pre!)?.sn, 1, "the delivery carried the group's rotation");
    assert(receiver.runtime.exc.complete(apply.said!), "the receiver accepted the Apply signed at the new keys");
  });
});
