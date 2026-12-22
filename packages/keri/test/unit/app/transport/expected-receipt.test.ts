/** Which received bytes hold the expected receipt whole, whatever the cuts between them. */
import { type Cigar, concatBytes } from "cesr-ts";
import { run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { type ExpectedReceipt, ReceiptWatch } from "../../../../src/app/transport/expected-receipt.ts";
import { receipt as receiptEvent } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { temporaryHabery } from "../../../support/packet-runtime.ts";
import { openReceipt } from "../../../support/tcp-peer.ts";

/** One controller with two witnesses and two events, and the receipt expected from the second witness. */
function* scene() {
  const hby = yield* temporaryHabery();
  const [first, second] = ["first", "second"].map((name) => hby.makeHab(name, undefined, { transferable: false }));
  const controller = hby.makeHab("controller", undefined, { wits: [first.pre, second.pre], toad: 2 });
  const earlier = controller.kever!.serder;
  controller.interact();
  const event = controller.kever!.serder;
  const expected: ExpectedReceipt = { said: event.said!, witness: second.pre, index: 1 };
  return { hby, first, second, earlier, event, expected };
}

/** Bytes of the JSON body at the start of a receipt. */
function bodySize(receipt: Uint8Array): number {
  return new TextDecoder().decode(receipt).indexOf("}") + 1;
}

Deno.test("a receipt is whole only with the last byte of its witness's group, wherever the bytes are cut", async () => {
  await run(function*() {
    const { hby, first, second, event, expected } = yield* scene();
    const wire = openReceipt(first, event), added = openReceipt(second, event);
    const both = concatBytes(wire, added.slice(bodySize(added)));
    for (let cut = 1; cut < both.length; cut++) {
      const watch = new ReceiptWatch(expected);
      const answers = [both.slice(0, cut), both.slice(cut)].map((part) => watch.completedBy(part));
      assertEquals([cut, answers], [cut, [false, true]]);
    }
    const byteByByte = new ReceiptWatch(expected);
    const completedAt = Array.from(both).findIndex((_, at) => byteByByte.completedBy(both.slice(at, at + 1)));
    assertEquals(completedAt, both.length - 1);
    yield* hby.close(true);
  });
});

Deno.test("only a receipt of the event by the witness counts, whatever comes before and after it", async () => {
  await run(function*() {
    const { hby, first, second, earlier, event, expected } = yield* scene();
    const signed = (hab: typeof first) => ({ cigars: hab.sign(event.raw, false) as Cigar[], gvrsn: event.pvrsn });
    const others: [string, Uint8Array][] = [
      ["a receipt of another event", openReceipt(second, earlier)],
      ["a receipt by another witness", openReceipt(first, event)],
      ["another witness's indexed signature", first.witness(event)],
      ["the event itself, signed by the witness", messagize(event, signed(second))],
      ["a receipt without signatures", receiptEvent(event.pre!, 1, event.said!, { pvrsn: event.pvrsn }).raw],
    ];
    const next = openReceipt(first, earlier);
    for (const [name, other] of others) {
      assertEquals([name, new ReceiptWatch(expected).completedBy(other)], [name, false]);
      for (const receipt of [openReceipt(second, event), second.receipt(event), second.witness(event)]) {
        const answer = concatBytes(other, receipt, next);
        assertEquals([name, new ReceiptWatch(expected).completedBy(answer)], [name, true]);
      }
    }
    yield* hby.close(true);
  });
});

Deno.test("bytes of finished messages are not read again, and unreadable bytes end the watch", async () => {
  await run(function*() {
    const { hby, second, earlier, event, expected } = yield* scene();
    const watch = new ReceiptWatch(expected), other = openReceipt(second, earlier);
    const held: number[] = [];
    for (let sent = 0; sent < 50; sent++) {
      watch.completedBy(other);
      held.push((watch as unknown as { held: Uint8Array }).held.length);
    }
    assertEquals(new Set(held), new Set([other.length]), "only the last message, which may go on");
    assertEquals(watch.completedBy(new TextEncoder().encode("not CESR")), false);
    assertEquals(watch.completedBy(openReceipt(second, event)), false);
    yield* hby.close(true);
  });
});
