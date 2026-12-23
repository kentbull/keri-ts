/**
 * `RootReplicator` derives owed `/registry/root` copies from state (held roots, current
 * members, the `rrsn.` sent marker) and sends them without a command.
 *
 * Runs over the shared real-object registry-root world. Copies are posted through each side's
 * real Poster to a capturing HTTP client; delivery to the recipient is done from the capture.
 */
import { type Siger, Vrsn_2_0 } from "cesr-ts";
import { call, type Operation, run, spawn } from "effection";
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert";
import type { RootCopyResult } from "../../../../src/app/credentials/root-replicating.ts";
import { replicateRootCopies } from "../../../../src/app/credentials/root-replicating.ts";
import { RootReplicator, RootSendsPerPass } from "../../../../src/app/credentials/root-replicator.ts";
import { operationOwnersDo } from "../../../../src/app/runtime/operation-owners.ts";
import { MemoryChangeSink } from "../../../../src/app/runtime/workflow-contract.ts";
import { readCesrRequestBytes } from "../../../../src/app/transport/cesr-http.ts";
import { resealAfterRotation } from "../../../../src/cli/messaging/multisig.ts";
import { rootCopyLine } from "../../../../src/cli/messaging/root-copy-lines.ts";
import { PacketBatch, type WorkPacket, WorkPort } from "../../../../src/core/packets.ts";
import { rotate as rotateEvent } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { httpClient } from "../../../support/http-client.ts";
import { settle } from "../../../support/packet-runtime.ts";
import {
  held,
  issueRegistry,
  receive,
  rotate,
  said,
  seed,
  type Side,
  stored,
  storeGrant,
  type World,
  world,
} from "../../../support/registry-root-world.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

function* posting(posted: Uint8Array[], options: Parameters<typeof world>[0] = {}): Operation<World> {
  return yield* world({
    ...options,
    http: httpClient(async (url, init) => {
      posted.push(await readCesrRequestBytes(new Request(url, init)));
      return new Response(null, { status: 204 });
    }),
  });
}

/** Give `from` a controller endpoint for `to`, so its Poster can deliver to `to`. */
function reachable(from: Side, to: Side): void {
  from.hby.db.locs.pin([to.hab.pre!, "https"], { url: `https://${to.name}.test/` });
  from.hby.db.ends.pin([to.hab.pre!, Roles.controller, to.hab.pre!], { allowed: true });
}

function replicator(side: Side, changes?: MemoryChangeSink) {
  const { root, runtime } = side;
  return new RootReplicator({ root, postman: runtime.postman, clock: runtime.clock, changes });
}

/** One processing pass while the side's Poster delivers. */
function* pass(side: Side, replicating: RootReplicator): Operation<RootCopyResult[]> {
  const delivering = yield* spawn(() => side.runtime.postman.deliverDo());
  try {
    return (yield* replicating.processOnce()).sends;
  } finally {
    yield* delivering.halt();
  }
}

const recipients = (reports: readonly RootCopyResult[]) => reports.map(report => [report.recipient, report.kin]);
const markers = (side: Side) => [...side.hby.db.rrsn.getTopItemIter()].map(([keys]) => keys.join("/"));

Deno.test("root replicator: a pass over a held root sends and records the copy once", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    yield* seed(w);
    yield* storeGrant(w.alice, [w.credential]);
    reachable(w.alice, w.bob);
    const changes = new MemoryChangeSink(), replicating = replicator(w.alice, changes);
    const reports = yield* pass(w.alice, replicating);
    assertEquals(recipients(reports), [[w.bob.hab.pre, "sent"]]);
    assertEquals(replicating.status().owed, []);
    assertEquals(posted.map(said), reports.map(report => report.exchange));
    assertEquals(changes.changes.at(0), { kind: "group", id: w.gid });
    yield* receive(w.bob, posted[0]);
    assertEquals(held(w, w.bob)?.qb64, w.root.qb64);
    assertEquals(stored(w.bob), []);
    // Recorded: nothing owed, nothing sent.
    assertEquals(markers(w.alice), [[w.gid, w.registry, w.bob.hab.pre].join("/")]);
    assertEquals(yield* pass(w.alice, replicating), []);
    assertEquals(posted.length, 1);
  });
});

Deno.test("root replicator: a crash after retention and before the send is recovered from state, and a second process sends nothing", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    yield* seed(w);
    yield* storeGrant(w.alice, [w.credential]);
    reachable(w.alice, w.bob);
    // The first process retained the root and died: no replicator survives.
    replicator(w.alice).prompt(w.gid);
    assertEquals(posted, []);
    const restarted = replicator(w.alice);
    assertEquals(recipients(yield* pass(w.alice, restarted)), [[w.bob.hab.pre, "sent"]]);
    // A later process over the same stores finds the marker.
    const another = replicator(w.alice);
    assertEquals(yield* pass(w.alice, another), []);
    assertEquals(another.status().owed, []);
    assertEquals(posted.length, 1);
  });
});

Deno.test("root replicator: a group-issued registry's custodian sends its root", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    const issued = yield* issueRegistry(w, "group-issued-rt1", { group: true });
    yield* storeGrant(w.alice, [issued.acdc]);
    reachable(w.alice, w.bob);
    const replicating = replicator(w.alice);
    yield* pass(w.alice, replicating);
    yield* receive(w.bob, posted[0]);
    assertEquals(w.bob.hby.mgr.getRegistryRoot(w.gid, issued.registry)?.qb64, issued.root.qb64);
  });
});

Deno.test("root replicator: a copy that is still queued is waited for and not sealed again", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    yield* seed(w);
    yield* storeGrant(w.alice, [w.credential]);
    reachable(w.alice, w.bob);
    const replicating = replicator(w.alice), { postman } = w.alice.runtime;
    // No delivery runs, so the first pass waits its whole time, which must be enough to seal the copy on a busy host.
    for (let attempt = 0; attempt < 3; attempt++) {
      replicating.prompt(w.gid);
      const { sends } = yield* replicating.processOnce({ timeoutMs: 1_000 });
      assertEquals(recipients(sends), [[w.bob.hab.pre, "failed"]]);
    }
    assertEquals(postman.evts.length, 1);
    yield* postman.process();
    replicating.prompt(w.gid);
    assertEquals(recipients((yield* replicating.processOnce()).sends), [[w.bob.hab.pre, "sent"]]);
    assertEquals(posted.length, 1);
  });
});

Deno.test("root replicator: a deferred or undelivered copy stays owed, backs off, and a later pass sends it", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    yield* seed(w);
    const replicating = replicator(w.alice);
    // No hint evidence yet: reported, kept, nothing sent.
    const [deferred] = yield* pass(w.alice, replicating);
    assertEquals(deferred.kin, "deferred");
    const [owed] = replicating.status().owed;
    assertEquals([owed.registry, owed.recipient, owed.attempts], [w.registry, w.bob.hab.pre, 1]);
    assertStringIncludes((owed.lastFailure as Error).message, "no held opening or stored Grant");
    // Backoff: the very next pass does not retry it, a prompt does.
    yield* storeGrant(w.alice, [w.credential]);
    assertEquals(yield* pass(w.alice, replicating), []);
    replicating.prompt(w.gid);
    yield* pass(w.alice, replicating);
    assertStringIncludes((replicating.status().owed[0].lastFailure as Error).message, "No end roles");
    assertEquals(posted, []);
    // Bob becomes reachable: the same copy is sent and recorded.
    reachable(w.alice, w.bob);
    replicating.prompt(w.gid);
    assertEquals((yield* pass(w.alice, replicating)).map(report => report.kin), ["sent"]);
    assertEquals(replicating.status().owed, []);
    assertEquals(posted.length, 1);
  });
});

Deno.test("a prompt makes a backed-off copy due at once", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    yield* seed(w);
    const replicating = replicator(w.alice);
    assertEquals((yield* pass(w.alice, replicating)).map(report => report.kin), ["deferred"]);
    yield* storeGrant(w.alice, [w.credential]);
    reachable(w.alice, w.bob);
    assertEquals(yield* pass(w.alice, replicating), [], "the deferred copy is backed off");
    replicating.prompt(w.gid);
    assertEquals((yield* pass(w.alice, replicating)).map(report => report.kin), ["sent"]);
    assertEquals(posted.length, 1);
  });
});

Deno.test("root replicator: overlapping passes and an explicit send do not double-send", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    yield* seed(w);
    yield* storeGrant(w.alice, [w.credential]);
    reachable(w.alice, w.bob);
    const replicating = replicator(w.alice);
    const delivering = yield* spawn(() => w.alice.runtime.postman.deliverDo());
    try {
      const first = yield* spawn(() => replicating.processOnce());
      const second = yield* spawn(() => replicating.processOnce());
      const explicit = yield* spawn(() => replicating.send(w.alice.group!, [w.registry], { timeoutMs: 30_000 }));
      const all = [...(yield* first).sends, ...(yield* second).sends, ...yield* explicit];
      assertEquals(all.map(report => report.kin), ["sent"]);
    } finally {
      yield* delivering.halt();
    }
    assertEquals(posted.length, 1);
  });
});

Deno.test("root replicator: a rotation command reports the copy the runtime's loop is still sending", async () => {
  await run(function*() {
    const arrived = Promise.withResolvers<void>(), answer = Promise.withResolvers<Response>();
    let posts = 0;
    const w = yield* world({
      http: httpClient(() => {
        posts++;
        arrived.resolve();
        return answer.promise;
      }),
    });
    yield* seed(w);
    yield* storeGrant(w.alice, [w.credential]);
    reachable(w.alice, w.bob);
    const { hby, runtime } = w.alice;
    yield* spawn(() => runtime.postman.deliverDo());
    const loop = yield* spawn(() => runtime.rootReplicator!.processOnce());
    yield* call(() => arrived.promise);
    // The loop's copy is on the wire when the command asks for its report.
    const command = yield* spawn(() => resealAfterRotation(hby, runtime, w.gid, w.event.said!, runtime.clock.now()));
    yield* settle();
    answer.resolve(new Response(null, { status: 204 }));
    const lines = yield* command;
    assertEquals(lines.map((line) => "recipient" in line && [line.recipient, line.transmitted]), [
      [w.bob.hab.pre, true],
    ]);
    assertEquals((yield* loop).sends.length, 1);
    assertEquals(posts, 1, "the command waited for the loop's copy and sent none of its own");
  });
});

Deno.test("root replicator: a newcomer and a rekeyed member get a re-sealed copy after an accepted rotation, once", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted, { newcomer: true });
    yield* seed(w);
    w.alice.rgy.store.retainOpening(w.event, w.opening);
    reachable(w.alice, w.bob);
    reachable(w.alice, w.outsider);
    const replicating = replicator(w.alice);
    assertEquals(
      recipients(yield* pass(w.alice, replicating)),
      [[w.bob.hab.pre, "sent"], [w.outsider.hab.pre, "sent"]],
      "the member that only rotates holds the root too",
    );
    const current = [w.alice, w.bob, w.outsider];
    yield* rotate(w, current, current, "2");
    const reports = yield* pass(w.alice, replicating);
    assertEquals(
      new Set(recipients(reports).map(([aid]) => aid)),
      new Set([w.bob.hab.pre, w.outsider.hab.pre]),
      "both rotated their own keys",
    );
    assertEquals(reports.map(report => report.kin), ["sent", "sent"]);
    // A restarted replicator, and further passes, owe nothing more.
    assertEquals(yield* pass(w.alice, replicator(w.alice)), []);
    assertEquals(yield* pass(w.alice, replicating), []);
    for (const wire of posted.slice(2)) {
      const to = reports.find(report => report.exchange === said(wire))!.recipient;
      yield* receive(w.sides.find(side => side.hab.pre === to)!, wire);
    }
    assertEquals(new Set(current.map(side => held(w, side)?.qb64)), new Set([w.root.qb64]));
    // Every root holder sends: the newcomer now holds the root but has no hint evidence, so its copies stay owed.
    const newcomer = replicator(w.outsider);
    assertEquals((yield* pass(w.outsider, newcomer)).map(report => report.kin), ["deferred", "deferred"]);
    assertEquals(newcomer.status().owed.map(copy => copy.attempts), [1, 1]);
  });
});

Deno.test("root replicator: an existing store with an old rotation sends one copy per member once, a few per pass", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted, { newcomer: true });
    yield* seed(w);
    w.alice.rgy.store.retainOpening(w.event, w.opening);
    reachable(w.alice, w.bob);
    reachable(w.alice, w.outsider);
    const current = [w.alice, w.bob, w.outsider];
    yield* rotate(w, current, current, "2");
    // No marker exists, as in a store from before the table: every other member is sent a copy once.
    const replicating = replicator(w.alice);
    const reports = yield* pass(w.alice, replicating);
    assertEquals(reports.length, 2);
    assert(reports.length <= RootSendsPerPass);
    assertEquals(yield* pass(w.alice, replicating), []);
    assertEquals(posted.length, 2);
  });
});

Deno.test("root replicator: copies beyond one pass's allowance go in the next pass, without another packet", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [], w = yield* posting(posted), { runtime, root } = w.alice, owed = 6;
    assert(owed > RootSendsPerPass);
    const acdcs = [];
    for (let index = 0; index < owed; index++) {
      acdcs.push((yield* issueRegistry(w, `registry-root--${index}`, { group: true })).acdc);
    }
    yield* storeGrant(w.alice, acdcs);
    reachable(w.alice, w.bob);
    const clock = new ManualRuntimeClock(Date.now()), work = new WorkPort();
    const rootReplicator = new RootReplicator({ root, postman: runtime.postman, clock, owners: work });
    yield* spawn(() => runtime.postman.deliverDo());
    // The one packet is the loop's own `started`.
    yield* spawn(() => operationOwnersDo({ operations: runtime.operations!, rootReplicator, work, clock }));
    yield* settle();
    assertEquals(posted.length, owed);
    assertEquals(rootReplicator.status().owed, []);
  });
});

Deno.test("root replicator: markers of a departed group or recipient are pruned, and hold only identifiers", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    yield* seed(w);
    yield* storeGrant(w.alice, [w.credential]);
    reachable(w.alice, w.bob);
    const rrsn = w.alice.hby.db.rrsn, stray = { at: "Estray", dt: "2026-01-01T00:00:00.000000+00:00" };
    rrsn.pin([w.issuer.hab.pre!, w.registry, w.bob.hab.pre!], stray);
    rrsn.pin([w.gid, w.registry, w.issuer.hab.pre!], stray);
    yield* pass(w.alice, replicator(w.alice));
    assertEquals(markers(w.alice), [[w.gid, w.registry, w.bob.hab.pre].join("/")]);
    const raw = new TextDecoder().decode(
      rrsn.db.getVal(rrsn.sdb, new TextEncoder().encode([w.gid, w.registry, w.bob.hab.pre].join(".")))!,
    );
    const record = JSON.parse(raw);
    assertEquals(Object.keys(record).sort(), ["at", "dt"]);
    assertEquals(record.at, w.bob.hab.kever!.lastEst.d);
    assert(!raw.includes(w.root.qb64) && !raw.includes(w.root.qb64.slice(1)), "no root in the marker");
  });
});

Deno.test("root replicating: typed results keep the error and map to the root_copy lines", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    yield* seed(w);
    yield* storeGrant(w.alice, [w.credential]);
    const { root, runtime, group } = w.alice, args = [root, runtime.postman, runtime.clock, group!] as const;
    const delivering = yield* spawn(() => runtime.postman.deliverDo());
    try {
      for (const reachability of [false, true]) {
        if (reachability) reachable(w.alice, w.bob);
        const [typed] = yield* replicateRootCopies(...args, [w.registry], { timeoutMs: 30_000 });
        assertEquals(typed.kin, reachability ? "sent" : "failed");
        assertEquals(typed.error instanceof Error, !reachability);
        // The CLI line: these fields in this order, apart from the per-send exchange.
        const { exchange: _typed, ...line } = rootCopyLine(typed);
        assertEquals(
          JSON.stringify(line),
          JSON.stringify({
            phase: "root_copy",
            gid: typed.group,
            registry: typed.registry,
            sender: typed.sender,
            recipient: typed.recipient,
            transmitted: reachability,
            ...(reachability ? {} : { error: (typed.error as Error).message, recovery: "tufa vc registry root send" }),
          }),
        );
        assertEquals(line.recovery, reachability ? undefined : "tufa vc registry root send");
      }
    } finally {
      yield* delivering.halt();
    }
  });
});

Deno.test("root replicator: a pass derives only the groups its packets give a reason to", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted, { newcomer: true });
    yield* seed(w);
    w.alice.rgy.store.retainOpening(w.event, w.opening);
    reachable(w.alice, w.bob);
    reachable(w.alice, w.outsider);
    const replicating = replicator(w.alice);
    assertEquals(
      recipients(yield* pass(w.alice, replicating)),
      [[w.bob.hab.pre, "sent"], [w.outsider.hab.pre, "sent"]],
      "the member that only rotates holds the root too",
    );
    const current = [w.alice, w.bob, w.outsider];
    yield* rotate(w, current, current, "2");
    const delivering = yield* spawn(() => w.alice.runtime.postman.deliverDo());
    const passOn = (packets: WorkPacket[]) => replicating.processOnce({ packets: new PacketBatch(packets) });
    try {
      const unrelated = yield* passOn([{ kind: "kel", pre: w.issuer.hab.pre!, said: "" }]);
      assertEquals(unrelated.sends, [], "another identifier's event owes this group nothing");
      const rotated = yield* passOn([{ kind: "kel", pre: w.gid, said: "" }]);
      assertEquals(
        new Set(recipients(rotated.sends).map(([aid]) => aid)),
        new Set([w.bob.hab.pre, w.outsider.hab.pre]),
        "the group's own event names it",
      );
    } finally {
      yield* delivering.halt();
    }
    assertEquals((yield* pass(w.alice, replicator(w.alice))).length, 0, "a restart finds the copies already sent");
  });
});

Deno.test("root replicator: a root that arrived as a copy is left to its sender, and to every holder after a rotation", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    const replicating = replicator(w.alice);
    assertEquals(yield* pass(w.alice, replicating), [], "nothing is held yet");
    yield* seed(w);
    yield* storeGrant(w.alice, [w.credential]);
    reachable(w.alice, w.bob);
    const delivering = yield* spawn(() => w.alice.runtime.postman.deliverDo());
    const passOn = (packets: WorkPacket[]) => replicating.processOnce({ packets: new PacketBatch(packets) });
    try {
      assertEquals(
        (yield* passOn([{ kind: "registryRoot", aid: w.gid }])).sends,
        [],
        "the issuer sent every member its copy",
      );
      yield* rotate(w, [w.alice, w.bob], [w.alice, w.bob], "2");
      const rotated = yield* passOn([{ kind: "kel", pre: w.gid, said: "" }]);
      assertEquals(recipients(rotated.sends), [[w.bob.hab.pre, "sent"]]);
    } finally {
      yield* delivering.halt();
    }
  });
});

Deno.test("root replicator: a member's rotation that arrives after the group event it signs with owes it a copy", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted);
    yield* seed(w);
    w.alice.rgy.store.retainOpening(w.event, w.opening);
    reachable(w.alice, w.bob);
    const replicating = replicator(w.alice);
    assertEquals(recipients(yield* pass(w.alice, replicating)), [[w.bob.hab.pre, "sent"]]);
    // Bob rotates and rotates the group alone; Alice accepts the group event before Bob's own.
    const kel = w.bob.hab.rotate(), smids = [w.alice.hab.pre!, w.bob.hab.pre!];
    const { serder, sigers } = w.bob.hby.rotateGroupHab("group", smids, smids, { isith: "1", nsith: "1" });
    yield* receive(w.alice, messagize(serder, { sigers, gvrsn: Vrsn_2_0 }), true);
    assertEquals(w.alice.hby.db.getKever(w.gid)!.said, serder.said);
    const delivering = yield* spawn(() => w.alice.runtime.postman.deliverDo());
    const passOn = (pre: string) =>
      replicating.processOnce({ packets: new PacketBatch([{ kind: "kel", pre, said: "" }]) });
    try {
      assertEquals((yield* passOn(w.gid)).sends, [], "Bob's new key is not known to be his yet");
      yield* receive(w.alice, kel);
      assertEquals(recipients((yield* passOn(w.bob.hab.pre!)).sends), [[w.bob.hab.pre, "sent"]]);
    } finally {
      yield* delivering.halt();
    }
  });
});

Deno.test("root replicator: a member whose key changes in a group that lists its old and its new key is owed a copy", async () => {
  await run(function*() {
    const posted: Uint8Array[] = [];
    const w = yield* posting(posted), { alice, bob } = w, both = [alice, bob];
    yield* seed(w);
    alice.rgy.store.retainOpening(w.event, w.opening);
    reachable(alice, bob);
    yield* rotate(w, both, both, "1");
    // Bob moves to his next key and rotates the group alone, keeping his old key in its list beside the new one.
    const kever = alice.hby.db.getKever(w.gid)!, oldKeys = kever.verfers.map(({ qb64 }) => qb64);
    const kel = bob.hab.rotate(), newKey = bob.hab.kever!.verfers[0].qb64;
    const event = rotateEvent(w.gid, [...oldKeys, newKey], kever.said, {
      sn: kever.sn + 1,
      isith: "1",
      nsith: "1",
      ndigs: both.map(({ hab }) => hab.kever!.ndigers[0].qb64),
      toad: 0,
      version: Vrsn_2_0,
    });
    const sigers = bob.hab.mgr.sign(event.raw, { pubs: [newKey], indices: [2], ondices: [1] }) as Siger[];
    yield* receive(alice, messagize(event, { sigers, gvrsn: Vrsn_2_0 }), true);
    assertEquals(alice.hby.db.getKever(w.gid)!.said, event.said);
    const replicating = replicator(alice);
    assertEquals(recipients(yield* pass(alice, replicating)), [[bob.hab.pre, "sent"]], "sealed to his old key");
    const members = alice.root.members(w.gid);
    yield* receive(alice, kel);
    assertEquals(alice.root.members(w.gid), members, "the members stay the same");
    const delivering = yield* spawn(() => alice.runtime.postman.deliverDo());
    try {
      const packets = new PacketBatch([{ kind: "kel", pre: bob.hab.pre!, said: "" }]);
      assertEquals(recipients((yield* replicating.processOnce({ packets })).sends), [[bob.hab.pre, "sent"]]);
    } finally {
      yield* delivering.halt();
    }
  });
});
