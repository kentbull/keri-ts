/** Registry event status, settle and wait over a real group anchor and v2 registry store. */
import { concatBytes } from "cesr-ts";
import { call, run } from "effection";
import { assertEquals, assertRejects } from "jsr:@std/assert";
import { regcept as acdcV2Regcept } from "../../../../src/acdc/messaging.ts";
import {
  registryEventRef,
  registryEventStatus,
  settleRegistryEvent,
  waitForRegistryEvent,
} from "../../../../src/app/credentials/registry-settling.ts";
import { approveAcdcV2Registry, GroupEventSignedError } from "../../../../src/app/multisig/multisig-workflows.ts";
import { proposeRegistryEvent } from "../../../../src/app/multisig/proposing.ts";
import { exchangesThroughStream } from "../../../support/poster-substitution.ts";
import { depsFor, pair } from "./registry-fixture.ts";

Deno.test("a registry event moves from awaiting-anchor to accepted as the anchor completes and escrows settle", async () => {
  await run(function*() {
    yield* pair("2", function*(p) {
      const wires: Uint8Array[] = [];
      const proposing = depsFor(p.left, p.receiver, []);
      exchangesThroughStream(p.receiver.postman);
      p.receiver.postman.sendStream = ((
        evt: { msgs: Uint8Array[] },
      ) => (wires.push(...evt.msgs), { ...evt, kin: "stream", outcomes: null })) as never;
      const proposed = yield* proposeRegistryEvent(
        proposing,
        p.group,
        acdcV2Regcept(p.group.pre),
      );
      const tel = p.receiver.acdc!.store.event(proposed.embedded)!;
      const ref = registryEventRef(tel, proposed.event);
      const deps = { db: p.left.db, store: p.receiver.acdc!.store, protocol: p.receiver.protocol };
      assertEquals(registryEventStatus(deps, ref), { state: "awaiting-anchor" });
      assertEquals(proposed.accepted, false);

      // An expired wait is a returned value carrying the status read at return.
      const waited = yield* waitForRegistryEvent(p.receiver.results, deps, ref, { timeoutMs: 20 });
      assertEquals(waited.outcome, "timed-out");
      assertEquals(waited.status, { state: "awaiting-anchor" });

      // The peer approves the exact proposal; its contribution completes the anchor.
      yield* p.sender.reactor.processBytes(wires[0], { local: true });
      const anchor = p.left.db.getEvtSerder(p.group.pre, proposed.event.said)!;
      const [peer, peerFoot] = yield* approveAcdcV2Registry(
        p.right,
        p.sender.protocol,
        p.right.habs.get(p.group.pre)!,
        tel,
        {
          anchor,
        },
      );
      yield* p.receiver.reactor.processBytes(concatBytes(peer.raw, peerFoot), { local: true });

      // Settling reprocesses escrows only; it is idempotent and signs nothing.
      const settled = yield* settleRegistryEvent(deps, ref);
      assertEquals(settled, { state: "accepted" });
      assertEquals(yield* settleRegistryEvent(deps, ref), { state: "accepted" });
      const after = yield* waitForRegistryEvent(p.receiver.results, deps, ref, { timeoutMs: 1000 });
      assertEquals(after.outcome, "settled");
    });
  });
});

Deno.test("a member that signed a group event signs no other one at that sequence number, also after its escrow ended", async () => {
  await run(function*() {
    yield* pair("2", function*(p) {
      const { protocol } = p.receiver, { db } = p.left, group = p.group.pre, theirs = p.right.habs.get(group)!;
      const [own, other] = [acdcV2Regcept(group), acdcV2Regcept(group)];
      const anchorOf = (hab: typeof theirs, sn: number) => hab.db.getEvtSerder(group, hab.db.pses.getLast(group, sn)!)!;
      yield* approveAcdcV2Registry(p.left, protocol, p.group, own);
      yield* approveAcdcV2Registry(p.right, p.sender.protocol, theirs, other);
      const signed = anchorOf(p.group, 1), proposed = anchorOf(theirs, 1);
      const refused = (anchor?: typeof signed) =>
        call(() =>
          assertRejects(
            () => run(() => approveAcdcV2Registry(p.left, protocol, p.group, other, { anchor })),
            GroupEventSignedError,
            signed.said!,
          )
        );
      yield* refused(proposed);
      db.pses.remOn(group, 1);
      // Neither the event another member proposes there, nor one of its own.
      yield* refused(proposed);
      yield* refused();
      assertEquals(db.getEvtSerder(group, proposed.said!), null, "the other event was not even stored");
      // The event it signed is signed again.
      const [again] = yield* approveAcdcV2Registry(p.left, protocol, p.group, own);
      assertEquals((again.sad!.a as { anc: string }).anc, signed.said);
    });
  });
});
