/** What a group's member owes the others while one of them is away. */
import { run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { type DeliveryMessage, MemberOutboxes } from "../../../../src/app/runtime/delivery-outbox.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

const RETRY = { baseMs: 1_000, maxMs: 4_000, boundMs: 0 };

Deno.test("a member who is away holds up no other member, and gets its messages in order when it returns", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(1_000_000), boxes = new MemberOutboxes(), got: string[] = [];
    let isAway = true;
    const transport = {
      *deliver({ dest, msg }: DeliveryMessage) {
        if (dest === "away" && isAway) throw new Error("nobody answers");
        got.push(`${dest}:${msg[0]}`);
        return [dest];
      },
    };
    for (const msg of [1, 2]) {
      for (const dest of ["away", "here"]) boxes.enqueue({ src: "me", dest, msg: Uint8Array.of(msg) }, RETRY);
    }
    assertEquals(boxes.hasUntried, true);
    yield* boxes.drain(transport, clock);
    assertEquals(got, ["here:1", "here:2"]);
    assertEquals([boxes.hasUntried, boxes.sent, [...boxes.retryTimes()]], [false, 2, [1_001_000]]);
    assertEquals(boxes.failure?.reason, "nobody answers");
    isAway = false;
    yield* boxes.drain(transport, clock);
    assertEquals(got.length, 2, "its retry is not due");
    clock.advance(1_000);
    yield* boxes.drain(transport, clock);
    assertEquals(got.slice(2), ["away:1", "away:2"]);
    assertEquals([boxes.failure, [...boxes.unsent()]], [null, []]);
  });
});
