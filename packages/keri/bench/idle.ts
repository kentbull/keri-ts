/**
 * Idle cost of agent runtimes: CPU and timer wakes of N runtimes with nothing to do.
 *
 * `deno task bench:idle [--runtimes=7] [--seconds=10]`
 *
 * Every store is in memory, so the numbers are scheduling cost and the reads the workers make, not disk I/O.
 * Timer wakes are those of the runtimes' `RuntimeClock`.
 */
import { ensure, main, type Operation, sleep, spawn } from "effection";
import process from "node:process";
import { openHabery } from "../src/app/identity/habbing.ts";
import { createAgentRuntime, runAgentRuntime } from "../src/app/runtime/agent-runtime.ts";
import { type RuntimeClock, systemClock } from "../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../src/app/transport/http-client.ts";
import { MemStoreOpener } from "../src/db/core/memstore.ts";

/** Time for the first passes over new stores to finish before measuring. */
const WARMUP_MS = 2000;

/** Read `--name=value` as a positive number. */
function flag(name: string, fallback: number): number {
  const text = Deno.args.find((arg) => arg.startsWith(`--${name}=`))?.split("=")[1];
  const value = text === undefined ? fallback : Number(text);
  if (!(value > 0)) throw new RangeError(`--${name} must be a positive number`);
  return value;
}

/** Open one runtime with one local habitat and start its workers in the current scope. */
function* startIdleRuntime(clock: RuntimeClock): Operation<void> {
  const hby = yield* openHabery({
    name: crypto.randomUUID(),
    temp: true,
    skipConfig: true,
    opener: new MemStoreOpener(),
  });
  yield* ensure(() => hby.close(true));
  hby.makeHab("idle");
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), clock);
  yield* spawn(() => runAgentRuntime(runtime));
}

await main(function*() {
  const runtimes = flag("runtimes", 7);
  const seconds = flag("seconds", 10);
  let wakes = 0;
  const clock: RuntimeClock = {
    ...systemClock,
    setTimeout: (callback, ms) =>
      systemClock.setTimeout(() => {
        wakes++;
        callback();
      }, ms),
  };
  for (let i = 0; i < runtimes; i++) yield* startIdleRuntime(clock);
  yield* sleep(WARMUP_MS);

  wakes = 0;
  const before = process.cpuUsage();
  const start = performance.now();
  yield* sleep(seconds * 1000);
  const elapsedMs = performance.now() - start;
  const used = process.cpuUsage(before);
  const cpuMs = (used.user + used.system) / 1000;

  console.log(`${runtimes} idle runtimes over ${(elapsedMs / 1000).toFixed(1)} s`);
  console.log(`CPU: ${(100 * cpuMs / elapsedMs).toFixed(2)}% of one core`);
  console.log(`timer wakes: ${(wakes * 1000 / elapsedMs).toFixed(0)} per second`);
});
