import { ensure, run, spawn, suspend } from "effection";
import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { NETWORK_ATTEMPT_LIMIT_MS, withinAttempt } from "../../../../src/app/transport/attempt.ts";
import { TransportError } from "../../../../src/app/transport/transport-error.ts";
import { failureOf, flush } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

Deno.test("an attempt that answers in time returns its value and leaves no timer", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock();
    const value = yield* withinAttempt(clock, function*() {
      return "answer";
    });
    assertEquals([value, clock.pendingTimers], ["answer", 0]);
  });
});

Deno.test("a silent peer's attempt ends at the limit, closed first, as a network failure", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock();
    let closed = false;
    const attempt = yield* spawn(() =>
      failureOf(() =>
        withinAttempt(clock, function*() {
          yield* ensure(() => void (closed = true));
          yield* suspend();
        })
      )
    );
    yield* flush();
    clock.advance(NETWORK_ATTEMPT_LIMIT_MS - 1);
    yield* flush();
    assertEquals(closed, false);
    clock.advance(1);
    assert((yield* attempt) instanceof TransportError);
    assertEquals(closed, true);
  });
});

Deno.test("a fault inside an attempt is not turned into a network failure", async () => {
  const fault = new Error("fault");
  await assertRejects(
    () =>
      run(() =>
        withinAttempt(new ManualRuntimeClock(), function*() {
          throw fault;
        })
      ),
    Error,
    "fault",
  );
});
