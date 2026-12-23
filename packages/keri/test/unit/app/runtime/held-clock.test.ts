/**
 * No background worker rests on the clock. With the runtime's clock held still, every worker takes its next packet, and
 * a runtime with nothing to do holds no timer at all.
 */
import { run, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { runAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { workerDo } from "../../../../src/app/runtime/doing.ts";
import { WorkPort } from "../../../../src/core/packets.ts";
import { composeRuntime, counted, settle } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

Deno.test("with the clock held, every worker of a runtime runs again for its next packet and then holds no timer", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    try {
      const passes = {
        escrows: counted(runtime.protocol, "processEscrowsOnce"),
        oobis: counted(runtime.oobiery, "processNext"),
        authentication: counted(runtime.authenticator, "processOnce"),
        responder: counted(runtime.respondant, "respondOnce"),
        queries: counted(runtime.querying, "deliveryPass"),
        delegation: counted(runtime.delegating, "processAllOnce"),
        multisig: counted(runtime.counselor, "processOnce"),
        publisher: counted(runtime.kelPublisher, "processOnce"),
        poller: counted(runtime.mailboxPoller, "namedSubjects"),
        owners: counted(runtime.operations!.issuance, "processOnce"),
      };
      const inputs = [
        runtime.protocol.work,
        runtime.oobiery.work,
        runtime.authenticator.work,
        runtime.respondant.work,
        runtime.querying.work,
        runtime.delegating.work,
        runtime.counselor.work,
        runtime.kelPublisher.work,
        runtime.mailboxPoller.work,
        runtime.ownerWork,
      ];
      yield* spawn(() => runAgentRuntime(runtime));
      yield* settle();
      assertEquals(clock.pendingTimers, 0, "after its first passes an idle runtime holds no timer");
      const first = Object.values(passes).map((count) => count());
      for (const input of inputs) input.append({ kind: "started" });
      yield* settle();
      for (const [index, [worker, count]] of Object.entries(passes).entries()) {
        assertEquals(count(), first[index]! + 1, `${worker} runs once more, with no time passed`);
      }
      assertEquals(clock.pendingTimers, 0, "and none of them rests on the clock");
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a worker whose every pass makes progress gives the host a turn between passes", async () => {
  await run(function*() {
    const limit = 100;
    let passes = 0, passesBeforeTimer = limit;
    const host = setTimeout(() => passesBeforeTimer = passes, 0);
    const work = new WorkPort();
    yield* spawn(() =>
      workerDo(work, new ManualRuntimeClock(0), function*() {
        passes++;
        return { dueAt: null, progressed: passes < limit };
      })
    );
    while (passes < limit) yield* settle();
    clearTimeout(host);
    assert(passesBeforeTimer < limit, "a timer of the host fired while the worker still had work");
  });
});
