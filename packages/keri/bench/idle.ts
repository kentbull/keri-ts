/**
 * Idle cost of agent runtimes: CPU, timer wakes and worker passes of N runtimes with nothing to do.
 *
 * `deno task bench:idle [--runtimes=7] [--seconds=10] [--lmdb] [--stuck]`
 *
 * - By default every store is in memory, so the numbers are scheduling cost and the reads the workers make.
 * - `--lmdb` uses temporary LMDB stores.
 * - `--stuck` leaves each runtime one query that can never be sent, as a long-lived agent may hold.
 *
 * Timer wakes are those of the runtimes' `RuntimeClock`. Passes are those of the queue and store workers, the TEL
 * publisher excluded; signal expiry is included.
 */
import { ensure, main, type Operation, sleep, spawn } from "effection";
import process from "node:process";
import { type Habery, openHabery } from "../src/app/identity/habbing.ts";
import { createHabery } from "../src/app/identity/lmdb-habery.ts";
import { type AgentRuntime, createAgentRuntime, runAgentRuntime } from "../src/app/runtime/agent-runtime.ts";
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

/** An AID this host has no habitat for, so a query signed by it stays queued. */
const ABSENT_SIGNER = "EAbsentSigner00000000000000000000000000000000";

/** Count every call of `target[name]`. */
function countCalls(target: object, name: string, count: () => void): void {
  const owner = target as Record<string, (...args: unknown[]) => unknown>;
  const original = owner[name];
  owner[name] = function(this: unknown, ...args: unknown[]) {
    count();
    return original.apply(this, args);
  };
}

/** Count the passes of the runtime's queue and store workers. */
function countPasses(runtime: AgentRuntime, count: () => void): void {
  countCalls(runtime.postman, "process", count);
  countCalls(runtime.querying, "deliveryPass", count);
  countCalls(runtime.protocol, "processEscrowsOnce", count);
  countCalls(runtime.oobiery, "processOnce", count);
  countCalls(runtime.authenticator, "processOnce", count);
  countCalls(runtime.delegating, "processAllOnce", count);
  countCalls(runtime.counselor, "processOnce", count);
  if (runtime.signaler) countCalls(runtime.signaler, "processOnce", count);
  // A cue pass is a free function; it reads the cue Deck's length once.
  const cues = runtime.cues;
  const length = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(cues), "length")!.get!;
  Object.defineProperty(cues, "length", {
    get: () => {
      count();
      return length.call(cues);
    },
  });
}

/** Open a temporary habery on LMDB or in memory. */
function* openStores(lmdb: boolean): Operation<Habery> {
  const args = { name: crypto.randomUUID(), temp: true, skipConfig: true };
  if (lmdb) return yield* createHabery(args);
  return yield* openHabery({ ...args, opener: new MemStoreOpener() });
}

/** Open one runtime with one local habitat and start its workers in the current scope. */
function* startIdleRuntime(clock: RuntimeClock, count: () => void): Operation<void> {
  const hby = yield* openStores(Deno.args.includes("--lmdb"));
  yield* ensure(() => hby.close(true));
  const hab = hby.makeHab("idle");
  const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), clock);
  if (Deno.args.includes("--stuck")) {
    runtime.querying.enqueue({ pre: hab.pre, signer: ABSENT_SIGNER, route: "logs", q: {} });
  }
  countPasses(runtime, count);
  yield* spawn(() => runAgentRuntime(runtime));
}

await main(function*() {
  const runtimes = flag("runtimes", 7);
  const seconds = flag("seconds", 10);
  let wakes = 0;
  let passes = 0;
  const countPass = () => {
    passes++;
  };
  const clock: RuntimeClock = {
    ...systemClock,
    setTimeout: (callback, ms) =>
      systemClock.setTimeout(() => {
        wakes++;
        callback();
      }, ms),
  };
  for (let i = 0; i < runtimes; i++) yield* startIdleRuntime(clock, countPass);
  yield* sleep(WARMUP_MS);

  wakes = 0;
  passes = 0;
  const before = process.cpuUsage();
  const start = performance.now();
  yield* sleep(seconds * 1000);
  const elapsedMs = performance.now() - start;
  const used = process.cpuUsage(before);
  const cpuMs = (used.user + used.system) / 1000;

  const mode = [
    Deno.args.includes("--lmdb") ? "LMDB" : "in memory",
    Deno.args.includes("--stuck") ? "one stuck query" : "",
  ]
    .filter(Boolean).join(", ");
  console.log(`${runtimes} idle runtimes (${mode}) over ${(elapsedMs / 1000).toFixed(1)} s`);
  console.log(`CPU: ${(100 * cpuMs / elapsedMs).toFixed(2)}% of one core`);
  console.log(`timer wakes: ${(wakes * 1000 / elapsedMs).toFixed(0)} per second`);
  console.log(`worker passes: ${(passes * 1000 / elapsedMs).toFixed(0)} per second`);
});
