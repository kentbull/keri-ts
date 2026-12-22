/** Test-only polling of one runtime: a test may wait for any state, which no library component does. */
import { type Operation, scoped, spawn } from "effection";
import type { Hab } from "../../src/app/identity/habbing.ts";
import { type AgentRuntime, runAgentRuntime } from "../../src/app/runtime/agent-runtime.ts";
import { runtimeTurn } from "../../src/app/runtime/runtime-turn.ts";

/** How {@link runAgentRuntimeUntil} runs the workers. */
export interface ConvergeOptions {
  hab?: Hab;
  pollMailbox?: boolean;
  timeoutMs: number;
}

/** Let the workers run until `isDone` holds; false when `timeoutMs` of real time passed first. */
export function* observeUntil(isDone: () => boolean, timeoutMs: number): Operation<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!isDone()) {
    if (Date.now() >= deadline) return false;
    yield* runtimeTurn();
  }
  return true;
}

/** Run the workers of `runtime` until `isDone` holds; a state that holds already starts none. */
export function* runAgentRuntimeUntil(
  runtime: AgentRuntime,
  isDone: () => boolean,
  { timeoutMs, ...workers }: ConvergeOptions,
): Operation<void> {
  if (isDone()) return;
  yield* scoped(function*() {
    yield* spawn(() => runAgentRuntime(runtime, workers));
    if (!(yield* observeUntil(isDone, timeoutMs))) throw new Error(`Runtime did not converge within ${timeoutMs}ms.`);
  });
}
