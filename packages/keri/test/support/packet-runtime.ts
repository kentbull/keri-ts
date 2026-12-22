/** Scaffolding for tests of workers that sleep on packets: a manual clock that never reaches a deadline by itself. */
import { type Operation, scoped, sleep } from "effection";
import type { Habery } from "../../src/app/identity/habbing.ts";
import { createHabery } from "../../src/app/identity/lmdb-habery.ts";
import {
  type AgentRuntime,
  type AgentRuntimeOptions,
  createAgentRuntime,
} from "../../src/app/runtime/agent-runtime.ts";
import { PROTOCOL_TOCK_MS } from "../../src/app/runtime/doing.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock } from "./runtime-fakes.ts";

/** One runtime under test with the store it borrows and the clock that drives it. */
export interface PacketRuntime {
  hby: Habery;
  runtime: AgentRuntime;
  clock: ManualRuntimeClock;
}

/** Let every pending microtask and settled promise run. */
export function* flush(): Operation<void> {
  yield* sleep(5);
}

/** Advance the manual clock and let what it released run. */
export function* elapse(clock: ManualRuntimeClock, ms: number = PROTOCOL_TOCK_MS): Operation<void> {
  clock.advance(ms);
  yield* flush();
}

/** Run `count` tock rests; a few seconds at most, far below every deadline. */
export function* tocks(clock: ManualRuntimeClock, count: number = 8): Operation<void> {
  yield* flush();
  for (let tock = 0; tock < count; tock++) yield* elapse(clock);
}

/** A temporary Habery that signs without stored configuration. */
export function* temporaryHabery(): Operation<Habery> {
  return yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
}

/** A runtime over a fresh temporary store and a manual clock that starts at the present. */
export function* composeRuntime(options?: AgentRuntimeOptions): Operation<PacketRuntime> {
  const clock = new ManualRuntimeClock(Date.now());
  const hby = yield* temporaryHabery();
  const runtime = yield* createAgentRuntime(hby, new FakeRuntimeHttpClient(), clock, options);
  return { hby, runtime, clock };
}

/** Count calls of `target[method]`, keeping its behavior. */
export function counted(target: object, method: string): () => number {
  let calls = 0;
  // deno-lint-ignore no-explicit-any
  const owner = target as any, original = owner[method].bind(owner);
  owner[method] = (...args: unknown[]) => {
    calls++;
    return original(...args);
  };
  return () => calls;
}

/** Run `operation` in its own scope and return the error that ends it. */
export function* failureOf(operation: () => Operation<unknown>): Operation<Error> {
  try {
    yield* scoped(function*() {
      yield* operation();
    });
  } catch (error) {
    return error as Error;
  }
  throw new Error("The operation was expected to fail.");
}
