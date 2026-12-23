import { ensure, run, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { createProtocolProcessor } from "../../../../src/app/protocol/protocol-processing.ts";
import { elapse, settle, temporaryHabery } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

Deno.test("escrowDo passes on a packet or at the due time of the last pass, and otherwise sleeps with no timer", async () => {
  await run(function*() {
    const hby = yield* temporaryHabery("EscrowPasscodeSecretABCD");
    yield* ensure(() => hby.close(true));
    const protocol = createProtocolProcessor(hby), clock = new ManualRuntimeClock(0);
    let passes = 0, dueAt: number | null = null;
    protocol.processEscrowsOnce = function*() {
      passes++;
      return dueAt;
    };
    yield* spawn(() => protocol.escrowDo(clock));
    yield* settle();
    assertEquals([passes, clock.pendingTimers], [0, 0], "with no packet there is no pass and no timer");
    for (let packet = 1; packet <= 3; packet++) {
      protocol.work.append({ kind: "started" });
      yield* settle();
      assertEquals([passes, clock.pendingTimers], [packet, 0], "each packet runs a pass, with no time passed");
    }
    dueAt = 60_000;
    protocol.work.append({ kind: "started" });
    yield* settle();
    assertEquals([passes, clock.pendingTimers], [4, 1], "a row that expires leaves one timer for its due time");
    dueAt = null;
    yield* elapse(clock, 59_999);
    assertEquals(passes, 4);
    yield* elapse(clock, 1);
    assertEquals([passes, clock.pendingTimers], [5, 0], "which runs the last pass");
  });
});
