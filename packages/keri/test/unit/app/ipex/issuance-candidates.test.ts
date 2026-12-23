/**
 * How much a packet makes the issuance owner look at the pending Grants nobody consented to: only those that wait for
 * what it names. What each kind of packet then does to a Grant is in `owner-wiring.test.ts`.
 */
import { run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { type Operation } from "npm:effection@^3.6.0";
import { proposeIssuance } from "../../../../src/app/ipex/issuance.ts";
import { PacketBatch, type WorkPacket } from "../../../../src/core/packets.ts";
import { counted } from "../../../support/packet-runtime.ts";
import { scenario } from "./issuance-fixtures.ts";

/** A holder with `count` pending Grants it has not consented to, and the call that counts the Grants a pass looks at. */
function* pendingGrants(count: number) {
  const s = yield* scenario(), issuerOps = s.owner(), ops = s.holderOwner();
  const [issuer] = s.issuer.habs, [holder] = s.holder.habs, grants: { grant: string; regid: string }[] = [];
  s.fail.on = true;
  for (let index = 0; index < count; index++) {
    const reg = yield* s.registry(0);
    const { grant } = yield* proposeIssuance(issuerOps, {
      credential: reg.credential(),
      options: { recipient: holder.pre, message: `Issue ${index}` },
    });
    grants.push({ grant, regid: reg.regid });
  }
  yield* issuerOps.processOnce();
  for (const { msg } of s.log.splice(0)) yield* s.holder.runtime.reactor.processBytes(msg);
  yield* ops.processOnce();
  const considered = counted(ops, "consider");
  /** How many Grants a pass over one packet looks at. */
  function* looksOn(packet: WorkPacket): Operation<number> {
    const before = considered();
    yield* ops.processOnce(new PacketBatch([packet]));
    return considered() - before;
  }
  return { issuer, holder, grants, looksOn };
}

Deno.test("an event about someone else looks at none of the pending Grants", async () => {
  await run(function*() {
    const { looksOn } = yield* pendingGrants(3);
    const unrelated: WorkPacket[] = [
      { kind: "kel", pre: "EStranger", said: "" },
      { kind: "receipt", pre: "EStranger", said: "" },
      { kind: "habitat", pre: "EStranger" },
      { kind: "registryRoot", aid: "EStranger" },
      { kind: "registry", regk: "EStranger" },
      { kind: "exn", said: "EStranger" },
      { kind: "escrowed", family: "epse", id: "EStranger" },
    ];
    for (const packet of unrelated) assertEquals(yield* looksOn(packet), 0, packet.kind);
  });
});

Deno.test("an event about one pending Grant looks at that Grant", async () => {
  await run(function*() {
    const { grants: [{ grant, regid }], looksOn } = yield* pendingGrants(3);
    const related: WorkPacket[] = [
      { kind: "registry", regk: regid },
      { kind: "exn", said: grant },
      { kind: "escrowed", family: "epse", id: grant },
    ];
    for (const packet of related) assertEquals(yield* looksOn(packet), 1, packet.kind);
  });
});

Deno.test("an event about a party looks at every Grant between the parties, and an unlocked keeper at all", async () => {
  await run(function*() {
    const { issuer, holder, looksOn } = yield* pendingGrants(3);
    const related: WorkPacket[] = [
      { kind: "kel", pre: issuer.pre, said: "" },
      { kind: "kel", pre: holder.pre, said: "" },
      { kind: "receipt", pre: issuer.pre, said: "" },
      { kind: "habitat", pre: holder.pre },
      { kind: "registryRoot", aid: holder.pre },
      { kind: "signerHeld", pubs: [] },
      { kind: "started" },
    ];
    for (const packet of related) assertEquals(yield* looksOn(packet), 3, packet.kind);
  });
});
