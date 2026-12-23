/**
 * An idle runtime reads no store: every worker that scans rows runs once at start and then only on a packet or a due
 * time; the delivery loops look only at their in-memory queues.
 */
import { run, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { createAgentRuntime, runAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { elapse, settle } from "../../../support/packet-runtime.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

/** Count every read the store port serves, whatever table asks. */
function countReads(store: object): { reads: () => number } {
  let reads = 0;
  // deno-lint-ignore no-explicit-any
  const target = store as any;
  for (let proto = target; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (!/^(get|cnt|scan|seek|has|fetch)/.test(name) || typeof target[name] !== "function") continue;
      const original = target[name];
      target[name] = function(...args: unknown[]) {
        reads++;
        return original.apply(this, args);
      };
    }
  }
  return { reads: () => reads };
}

Deno.test("an idle runtime reads no store after its first pass, and a queued OOBI is read with no time passed", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(0);
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true, skipSignator: true });
    try {
      const runtime = yield* createAgentRuntime(hby, new FakeRuntimeHttpClient(), clock);
      const counter = countReads(hby.db.store);
      yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* settle();
      const first = counter.reads();
      assert(first > 0, "each store worker looks once at start");
      yield* elapse(clock, 1_000);
      assertEquals(counter.reads(), first, "a second passes and nothing reads a store");
      const before = counter.reads();
      runtime.oobiery.resolve("http://idle.test/oobi/Eunknown");
      yield* settle();
      assert(counter.reads() > before, "the queued row is read with no clock advance");
    } finally {
      yield* hby.close(true);
    }
  });
});
