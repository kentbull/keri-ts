/** Which received bytes hold the awaited response whole, whatever the cuts between them. */
import { type Cigar, concatBytes } from "cesr-ts";
import { run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { acceptedEventReplayMessage } from "../../../../src/app/identity/habbing.ts";
import {
  type AwaitedResponse,
  type ReceiptResponse,
  ResponseWatch,
} from "../../../../src/app/transport/expected-response.ts";
import { receipt as receiptEvent } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { QUERY_ANSWER_LIMIT_MS, type QueryRequest } from "../../../../src/core/requests.ts";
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
  const receipt = { said: event.said!, witness: second.pre, index: 1 };
  const expected: ReceiptResponse = { kind: "receipt", receipt, withinMs: 1 };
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
      const watch = new ResponseWatch(expected);
      const answers = [both.slice(0, cut), both.slice(cut)].map((part) => watch.completedBy(part));
      assertEquals([cut, answers], [cut, [false, true]]);
    }
    const byteByByte = new ResponseWatch(expected);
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
      assertEquals([name, new ResponseWatch(expected).completedBy(other)], [name, false]);
      for (const receipt of [openReceipt(second, event), second.receipt(event), second.witness(event)]) {
        const answer = concatBytes(other, receipt, next);
        assertEquals([name, new ResponseWatch(expected).completedBy(answer)], [name, true]);
      }
    }
    yield* hby.close(true);
  });
});

Deno.test("bytes of finished messages are not read again, and unreadable bytes end the watch", async () => {
  await run(function*() {
    const { hby, second, earlier, event, expected } = yield* scene();
    const watch = new ResponseWatch(expected), other = openReceipt(second, earlier);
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

Deno.test("a query is answered by a message about what it asks for, and by no other", async () => {
  await run(function*() {
    const hby = yield* temporaryHabery();
    const attester = hby.makeHab("attester", undefined, { transferable: false });
    const [subject, other] = ["subject", "other"].map((name) => hby.makeHab(name));
    for (const hab of [subject, other]) hab.interact();
    const events = (hab: typeof subject) => [0, 1].map((sn) => acceptedEventReplayMessage(hby, hab.pre, sn).message);
    const notice = (route: string, i: string) => attester.reply(`${route}/${attester.pre}`, { i });
    const [inception, interaction] = events(subject);
    const { pre } = subject;
    const none = events(other);
    const cases: [string, QueryRequest, Uint8Array[], Uint8Array][] = [
      ["any event of the log", { answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre, route: "logs", q: {} }, none, inception],
      ["from an event on", { answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre, route: "logs", q: { fn: "0", s: "1" } }, [
        ...none,
        inception,
      ], interaction],
      ["key state", { answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre, route: "ksn", q: {} }, [
        inception,
        notice("/ksn", other.pre),
      ], notice("/ksn", pre)],
      [
        "registry state",
        { answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre, route: "tsn", q: { ri: "ERegistry", i: "" } },
        [notice("/tsn/credential", "ERegistry"), notice("/tsn/registry", "EOther")],
        notice("/tsn/registry", "ERegistry"),
      ],
      [
        "credential state, which follows the registry's",
        { answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre, route: "tsn", q: { ri: "ERegistry", i: "ECredential" } },
        [notice("/tsn/registry", "ERegistry")],
        notice("/tsn/credential", "ECredential"),
      ],
    ];
    for (const [name, query, others, answer] of cases) {
      const expected: AwaitedResponse = { kind: "query", query, withinMs: 1 };
      const watch = new ResponseWatch(expected);
      const isAnswered = others.map((message) => watch.completedBy(message));
      assertEquals([name, isAnswered], [name, others.map(() => false)]);
      assertEquals([name, watch.completedBy(answer)], [name, true]);
    }
    yield* hby.close(true);
  });
});
