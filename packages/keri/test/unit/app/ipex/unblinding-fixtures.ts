/**
 * A presentation between two in-process parties: a presenter (the Grant's sender) that knows only the first registry
 * event, and a verifier that already holds the later public suffix and the pending Grant.
 */
import {
  type CesrFrame,
  collectPayload,
  framePayload,
  Kinds,
  makeBlindState,
  MtrDex,
  parseAttachmentGroup,
  parseBytes,
  Salter,
  Vrsn_2_0,
} from "cesr-ts";
import { call } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { acdcmap, blindate, regcept } from "../../../../src/acdc/messaging.ts";
import { publicOpeningAttachment } from "../../../../src/acdc/registering.ts";
import { ipexExnBody } from "../../../../src/app/ipex/ipex-building.ts";
import { UnblindingOperations, unblindingStatus } from "../../../../src/app/ipex/unblinding-workflow.ts";
import type { RuntimeClock } from "../../../../src/app/runtime/runtime-clock.ts";
import type { KramConfig } from "../../../../src/core/mailbox/kraming.ts";
import type { WorkPort } from "../../../../src/core/packets.ts";
import { makeNowIso8601 } from "../../../../src/time/mod.ts";
import { type Party, route, scenarioOn, TestClock } from "./issuance-fixtures.ts";

/** The ordinary registry states every test here consents to. */
export const STATES = ["issued", "revoked", ""];

export function presentation(kram?: KramConfig) {
  return presentationOn(new TestClock(), kram);
}

/** {@link presentation} on a given clock, for a test that must not let time pass. */
export function* presentationOn<Clock extends RuntimeClock>(clock: Clock, kram?: KramConfig) {
  const s = yield* scenarioOn(clock, 1, undefined, true, kram);
  const presenter = s.issuer, observer = s.holder, sender = presenter.habs[0], verifier = observer.habs[0];
  const stamp = makeNowIso8601(new Date());
  const both = function*(raw: Uint8Array) {
    for (const party of [presenter, observer]) yield* party.runtime.reactor.processBytes(raw);
  };
  const rip = regcept(sender.pre!, { stamp });
  yield* observer.runtime.reactor.processBytes(sender.interact({ data: [{ i: rip.said!, s: "0", d: rip.said! }] }));
  yield* both(rip.raw);
  const root = new Salter({ raw: new TextEncoder().encode("public-test-root"), code: MtrDex.Salt_128 });
  sender.mgr.putRegistryRoot(sender.pre!, rip.said!, root);
  const credential = acdcmap(sender.pre!, { regid: rip.said!, attribute: { d: "", i: verifier.pre!, name: "Ada" } });
  const first = makeBlindState({ salt: root.qb64, sn: 1, acdc: credential.said!, state: "issued" });
  const event1 = blindate(rip.said!, rip.said!, first.d.nonce, { stamp });
  yield* observer.runtime.reactor.processBytes(
    sender.interact({ data: [{ i: rip.said!, s: "1", d: event1.said! }] }),
  );
  yield* both(event1.raw);
  // Only the verifier learns the later public suffix; the presenter's chain stops at the first event.
  let prior = event1;
  const events = [];
  for (const sn of [2, 3, 4]) {
    const proof = makeBlindState({
      salt: root.qb64,
      sn,
      acdc: sn === 3 ? credential.said! : "",
      state: sn === 3 ? "issued" : "",
    });
    const event = blindate(rip.said!, prior.said!, proof.d.nonce, { sn, stamp });
    yield* observer.runtime.reactor.processBytes(
      sender.interact({ data: [{ i: rip.said!, s: sn.toString(16), d: event.said! }] }),
    );
    yield* observer.runtime.reactor.processBytes(event.raw);
    events.push(event);
    prior = event;
  }
  const child: CesrFrame = {
    body: credential,
    gvrsn: Vrsn_2_0,
    attachments: [parseAttachmentGroup(publicOpeningAttachment(first), Vrsn_2_0, "txt").group],
  };
  const grant = ipexExnBody(sender.pre!, "/ipex/grant", [credential], {
    kind: Kinds.json,
    recipient: verifier.pre!,
    message: "Pending stale presentation",
    date: stamp,
  });
  const wire = yield* call(() =>
    collectPayload(framePayload({
      body: grant,
      gvrsn: Vrsn_2_0,
      attachments: parseBytes(sender.endorse(grant, { gvrsn: Vrsn_2_0 }))[0].attachments,
      nests: [child],
    }))
  );
  yield* both(wire);
  assertEquals(presenter.rgy.store.head(rip.said!)!.qb64, event1.said!);
  assertEquals(observer.rgy.store.head(rip.said!)!.qb64, events[2].said!);
  assert(presenter.runtime.exc.complete(grant.said!));
  assert(!observer.runtime.exc.complete(grant.said!), "the verifier holds the Grant pending");
  const delivery = route([presenter, observer], s.log);
  const mk = (p: Party, owners?: WorkPort) =>
    new UnblindingOperations({
      hby: p.hby,
      exc: p.runtime.exc,
      unblinds: p.runtime.ipex!,
      delivery: { deliver: delivery },
      clock: s.clock,
      owners,
    });
  const head = presenter.rgy.store.head(rip.said!)!.qb64;
  return { head, s, presenter, observer, sender, verifier, grant, root, rip, mk, delivery, sent: s.log };
}

/** Drive both owners until neither is active or `passes` run out. */
export function* drive(a: UnblindingOperations, b: UnblindingOperations, grant: string, passes = 20) {
  for (let i = 0; i < passes; i++) {
    yield* a.processOnce();
    yield* b.processOnce();
    if ([a, b].every((o) => unblindingStatus(o, grant).state !== "active")) return;
  }
}
