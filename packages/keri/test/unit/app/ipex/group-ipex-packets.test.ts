/** Group IPEX operations between packets: what they look at, what they keep, and when they give up. */
import { run, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import {
  approveGroupIpex,
  GROUP_IPEX_ABANDON_MS,
  groupIpexStatus,
  proposeGroupIpex,
  proposeGroupIpexAfter,
} from "../../../../src/app/ipex/group-ipex.ts";
import { operationOwnersDo } from "../../../../src/app/runtime/operation-owners.ts";
import { PacketBatch } from "../../../../src/core/packets.ts";
import { counted, routeFacts, tocks } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";
import { carry, type GroupPartyWorld, openGroup } from "./group-ipex-fixtures.ts";

/** A clock a KRAM receiver accepts fresh stamps by: it runs a little ahead of the messages' own. */
const stillClock = () => new ManualRuntimeClock(Date.now() + 1_000);

/**
 * Two-minute acceptance windows: habitats stamp messages with real time, so a wrapper sent after the test clock moved
 * is as old as the move.
 */
const WIDE = { enabled: true, caches: { "~": [1000, 120000, 120000, 300000, 120000, 120000, 300000] } } as const;

/** Run `party`'s owners as its runtime does, with every committed fact routed. */
function* owning({ runtime, ops }: GroupPartyWorld, clock: ManualRuntimeClock) {
  yield* routeFacts(runtime);
  const operations = { ...runtime.operations!, groupIpex: ops };
  yield* spawn(() => operationOwnersDo({ operations, rootReplicator: null, work: runtime.ownerWork, clock }));
  yield* tocks(clock);
}

/** Take in what `proposer` published and approve it. */
function* approving(party: GroupPartyWorld, proposer: GroupPartyWorld, said: string) {
  yield* carry(proposer, party);
  yield* approveGroupIpex(party.ops, said);
  yield* party.ops.processOnce();
}

Deno.test("a third member's signature completes the message long after the second one's copy left the escrow", async () => {
  await run(function*() {
    const clock = stillClock(), { parties, apply } = yield* openGroup(clock, 3, WIDE), [one, two, three] = parties;
    const said = apply.said!;
    yield* owning(one, clock);
    yield* proposeGroupIpex(one.ops, { hab: one.group, exn: apply });
    yield* tocks(clock);
    yield* approving(two, one, said);
    yield* approving(three, one, said);
    yield* carry(two, one);
    yield* tocks(clock);
    assertEquals(groupIpexStatus(one.ops, said).state, "active");
    // A partially signed exchange stays in the escrow ten seconds, and its signatures go with it.
    clock.advance(60_000);
    yield* one.runtime.protocol.processEscrowsOnce();
    assertEquals(one.hby.db.epse.get([said]), null, "the first copies are gone from the escrow");
    yield* carry(three, one);
    yield* tocks(clock);
    assertEquals(groupIpexStatus(one.ops, said).state, "done", "the stored copies were taken in again");
  });
});

Deno.test("an operation waiting for a member costs an unrelated event one look: no message taken in, no escrow pass", async () => {
  await run(function*() {
    const clock = stillClock(), { parties: [one], apply, offer } = yield* openGroup(clock);
    const { ops, runtime, group } = one;
    yield* owning(one, clock);
    yield* proposeGroupIpex(ops, { hab: group, exn: apply });
    const never = { pre: group.pre, sn: 1, said: offer.said! };
    proposeGroupIpexAfter(ops, {
      hab: group,
      exn: offer,
      // Read only once the update is accepted, which never happens here.
      prerequisite: {
        anchor: { regid: "ENone", sn: 0, said: offer.said!, anchor: never },
        grant: null as never,
        opening: null as never,
      },
    });
    yield* tocks(clock);
    assertEquals([apply, offer].map(({ said }) => groupIpexStatus(ops, said!).state), ["active", "active"]);
    const passes = counted(ops, "processOnce");
    const taken = counted(runtime.protocol, "dispatch"), escrows = counted(runtime.protocol, "processEscrowsOnce");
    one.hby.makeHab("unrelated");
    yield* tocks(clock);
    assertEquals([passes(), taken(), escrows()], [1, 0, 0]);
  });
});

Deno.test("an operation nobody completes ends abandoned at exactly seven days", async () => {
  await run(function*() {
    const clock = stillClock(), { parties: [{ ops, group }], apply } = yield* openGroup(clock), said = apply.said!;
    const begunAt = clock.now();
    yield* proposeGroupIpex(ops, { hab: group, exn: apply });
    const { dueAt } = yield* ops.processOnce();
    assertEquals(dueAt, begunAt + GROUP_IPEX_ABANDON_MS);
    clock.advance(GROUP_IPEX_ABANDON_MS - 1);
    yield* ops.processOnce(new PacketBatch([]));
    assertEquals(groupIpexStatus(ops, said).state, "active");
    clock.advance(1);
    const last = yield* ops.processOnce(new PacketBatch([]));
    assertEquals([groupIpexStatus(ops, said).state, last.dueAt], ["abandoned", null]);
  });
});

Deno.test("an operation begun before the owners run is taken up when they start", async () => {
  await run(function*() {
    const clock = stillClock(), { parties: [one, two], apply } = yield* openGroup(clock), said = apply.said!;
    yield* proposeGroupIpex(one.ops, { hab: one.group, exn: apply });
    assertEquals(one.poster.evts.length, 0);
    yield* owning(one, clock);
    assertEquals([...one.poster.evts].map(({ dest }) => dest), [two.member.pre]);
    assertEquals(groupIpexStatus(one.ops, said), { state: "active", phase: "awaitingMembers" });
  });
});

Deno.test("a packet that arrives while another caller steps the operation is answered when that caller is done", async () => {
  await run(function*() {
    const clock = stillClock(), { parties: [one, two], apply } = yield* openGroup(clock), said = apply.said!;
    yield* owning(one, clock);
    yield* proposeGroupIpex(one.ops, { hab: one.group, exn: apply });
    yield* tocks(clock);
    yield* approving(two, one, said);
    const { turn } = one.ops.live.get(said)!;
    assert(turn.take(), "a command's own pass holds the operation");
    yield* carry(two, one);
    yield* tocks(clock);
    assert(one.ops.live.has(said), "the loop left it alone");
    turn.release();
    yield* tocks(clock);
    assertEquals(groupIpexStatus(one.ops, said).state, "done");
  });
});
