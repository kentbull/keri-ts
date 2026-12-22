/** Group IPEX operations between packets: what they look at, what they keep, and when they give up. */
import { parseBytes, type SerderKERI, Vrsn_2_0 } from "cesr-ts";
import { type Operation, run, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import {
  approveGroupIpex,
  GROUP_IPEX_ABANDON_MS,
  groupIpexStatus,
  proposeGroupIpex,
  proposeGroupIpexAfter,
} from "../../../../src/app/ipex/group-ipex.ts";
import { dispatchEnvelope, envelopeFromFrame } from "../../../../src/app/protocol/parsering.ts";
import { operationOwnersDo } from "../../../../src/app/runtime/operation-owners.ts";
import { PacketBatch, type WorkPacket } from "../../../../src/core/packets.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { counted, routeFacts, tocks } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";
import { carry, type GroupPartyWorld, type GroupWorld, openGroup } from "./group-ipex-fixtures.ts";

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

/** The proposer's and the approver's copies of `exn`, whose two signatures complete it, handed to a member who signed nothing. */
function* signedByOthers({ parties: [one, two, three] }: GroupWorld, exn: SerderKERI): Operation<void> {
  yield* proposeGroupIpex(two.ops, { hab: two.group, exn });
  yield* two.ops.processOnce();
  yield* approving(three, two, exn.said!);
  yield* carry(two, one);
  yield* carry(three, one);
}

/** Hand `wire`, key events this member's group coordination made or received, to `party`. */
function* learn({ hby }: GroupPartyWorld, wire: Uint8Array, local = false): Operation<void> {
  for (const frame of parseBytes(wire)) {
    yield* dispatchEnvelope(envelopeFromFrame(frame, local), hby.rvy, hby.kevery);
  }
}

Deno.test("a member who did not sign takes a completed answer when the message it answers arrives last", async () => {
  await run(function*() {
    const clock = stillClock(), world = yield* openGroup(clock, 3, WIDE, "2"), [one, two, three] = world.parties;
    const { offer, asked } = world;
    yield* owning(one, clock);
    for (const { runtime } of [two, three]) yield* runtime.reactor.processBytes(asked);
    yield* signedByOthers(world, offer);
    yield* tocks(clock);
    assertEquals(one.runtime.exc.complete(offer.said!), false, "it answers an Apply this member does not hold");
    yield* one.runtime.reactor.processBytes(asked);
    yield* tocks(clock);
    assertEquals(groupIpexStatus(one.ops, offer.said!), { state: "done", phase: "accepted" });
    assertEquals(one.ops.live.size, 0, "nothing was signed or begun");
  });
});

Deno.test("a member who did not sign takes a completed message when the group's rotation arrives last", async () => {
  await run(function*() {
    // Without KRAM, which would drop a message signed at an event this member lacks.
    const clock = stillClock(), world = yield* openGroup(clock, 3, { enabled: false }, "2");
    const { parties, apply } = world, [one, two, three] = parties, said = apply.said!;
    yield* owning(one, clock);
    for (const rotating of [two, three]) {
      const rotation = rotating.member.rotate();
      for (const party of parties) if (party !== rotating) yield* learn(party, rotation);
    }
    const mids = parties.map(({ member }) => member.pre!);
    const [first, second] = [two, three].map(({ hby }) =>
      hby.rotateGroupHab("group", mids, mids, { isith: "2", nsith: "2", toad: 0, version: Vrsn_2_0 })
    );
    const rotation = messagize(first.serder, { sigers: [...first.sigers, ...second.sigers], gvrsn: Vrsn_2_0 });
    for (const party of [two, three]) yield* learn(party, rotation, true);
    yield* signedByOthers(world, apply);
    yield* tocks(clock);
    assertEquals(one.runtime.exc.complete(said), false, "it is signed with keys this member does not know");
    // Long after a partially signed exchange leaves the escrow.
    clock.advance(60_000);
    yield* one.runtime.protocol.processEscrowsOnce();
    yield* learn(one, rotation, true);
    yield* tocks(clock);
    assertEquals(groupIpexStatus(one.ops, said), { state: "done", phase: "accepted" });
  });
});

Deno.test("a message nobody here consented to is verified again only for what it waits for", async () => {
  await run(function*() {
    const clock = stillClock(), world = yield* openGroup(clock, 3, WIDE, "3"), { apply } = world;
    const [one] = world.parties, { ops, group, member, runtime } = one;
    yield* signedByOthers(world, apply);
    yield* ops.processOnce();
    const verified = counted(runtime.exc, "verifyAccepted");
    /** How many copies a pass over one packet verifies. */
    function* looksOn(packet: WorkPacket): Operation<number> {
      const before = verified();
      yield* ops.processOnce(new PacketBatch([packet]));
      return verified() - before;
    }
    const strangers: WorkPacket[] = [
      { kind: "kel", pre: "EStranger", said: "" },
      { kind: "habitat", pre: "EStranger" },
      { kind: "exn", said: "EStranger" },
    ];
    for (const packet of strangers) assertEquals(yield* looksOn(packet), 0, `an unrelated ${packet.kind}`);
    const related: WorkPacket[] = [
      { kind: "kel", pre: group.pre, said: "" },
      { kind: "kel", pre: member.pre, said: "" },
      { kind: "habitat", pre: group.pre },
      { kind: "exn", said: [...one.hby.db.meids.get([apply.said!])][0].qb64 },
      { kind: "signerHeld", pubs: [] },
      { kind: "started" },
    ];
    for (const packet of related) assertEquals(yield* looksOn(packet), 2, `a related ${packet.kind}`);
  });
});
