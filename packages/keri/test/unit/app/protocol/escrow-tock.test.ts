import { call, ensure, run, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { createProtocolProcessor, ESCROW_TOCK_MS } from "../../../../src/app/protocol/protocol-processing.ts";
import type { RuntimeClock } from "../../../../src/app/runtime/runtime-clock.ts";

/** A clock whose timers fire only when the test says so. */
function stepClock() {
  const timers = new Map<number, { fire: () => void; ms: number }>();
  let id = 0, now = 0;
  const clock: RuntimeClock = {
    now: () => now,
    setTimeout: (fire: () => void, ms: number) => {
      timers.set(++id, { fire, ms });
      return id;
    },
    clearTimeout: (timer: unknown) => void timers.delete(timer as number),
  };
  return {
    clock,
    waiting: () => [...timers.values()].map(timer => timer.ms),
    spend(ms: number) {
      now += ms;
    },
    elapse(ms: number) {
      now += ms;
      const due = [...timers.entries()];
      timers.clear();
      for (const [, timer] of due) timer.fire();
    },
  };
}

Deno.test("escrowDo passes on a packet or a due time, waits one tock after each, and otherwise sleeps", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: crypto.randomUUID(),
      temp: true,
      skipConfig: true,
      bran: "TockPasscodeSecretABCD",
    });
    yield* ensure(() => hby.close(true));
    const protocol = createProtocolProcessor(hby), steps = stepClock();
    const costs = [0, 400, 0, 90];
    let passes = 0, dueAt: number | null = null;
    protocol.processEscrowsOnce = function*() {
      steps.spend(costs[passes++] ?? 0); // a costly pass takes long on the clock the loop waits on
      yield* call(() => Promise.resolve());
      return dueAt;
    };
    const settle = () => call(() => new Promise<void>(resolve => setTimeout(resolve, 5)));
    const loop = yield* spawn(() => protocol.escrowDo(steps.clock, ESCROW_TOCK_MS));
    yield* settle();
    assertEquals(passes, 0, "with no packet there is no pass");
    assertEquals(steps.waiting(), [], "and no timer");
    for (let packet = 0; packet < costs.length; packet++) {
      protocol.work.append({ kind: "started" });
      yield* settle();
      assertEquals(passes, packet + 1, "a packet runs a pass");
      assertEquals(steps.waiting(), [ESCROW_TOCK_MS], "and the wait after it is one tock, whatever the pass cost");
      steps.elapse(ESCROW_TOCK_MS);
      yield* settle();
      assertEquals([passes, steps.waiting()], [packet + 1, []], "then it sleeps");
    }
    dueAt = steps.clock.now() + 60_000;
    protocol.work.append({ kind: "started" });
    yield* settle();
    steps.elapse(ESCROW_TOCK_MS);
    yield* settle();
    const before = passes;
    assertEquals(steps.waiting().length, 1, "a row that expires leaves one timer for its due time");
    dueAt = null;
    steps.elapse(60_000);
    yield* settle();
    assertEquals(passes, before + 1, "which runs a pass");
    steps.elapse(ESCROW_TOCK_MS);
    yield* settle();
    assertEquals(steps.waiting(), []);
    yield* loop.halt();
  });
});
