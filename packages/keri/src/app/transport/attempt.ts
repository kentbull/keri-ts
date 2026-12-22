/** The time limit of one network attempt. */
import { type Operation, race, scoped } from "npm:effection@^3.6.0";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { waitOnClock } from "../runtime/workflow-contract.ts";
import { TransportError } from "./transport-error.ts";

/**
 * How long one network attempt may take: opening the connection, sending the request and reading the whole answer.
 *
 * KERIpy has no such limit; without one, a peer that accepts a connection and never answers holds its worker forever.
 */
export const NETWORK_ATTEMPT_LIMIT_MS = 30_000;

/** End an attempt that has used its whole time, as any other failure of the network. */
function* attemptOver(clock: RuntimeClock, limitMs: number): Operation<never> {
  yield* waitOnClock(clock, limitMs);
  throw new TransportError(`Network attempt gave up after ${limitMs} ms.`);
}

/**
 * Run one network attempt in its own scope and end it when its time is over.
 *
 * - `attempt` must read the answer's body itself: a body read later is outside the limit
 * - at the limit the attempt is halted and its connection closed before the error is thrown
 * - a fault inside the attempt propagates unchanged
 *
 * @param clock Runtime clock the limit is measured on.
 * @param attempt The attempt; everything it opens closes with it.
 * @param limitMs Elapsed milliseconds allowed.
 * @returns What the attempt returned.
 * @throws TransportError when the time is over, so callers treat it as an unreachable peer.
 */
export function withinAttempt<T>(
  clock: RuntimeClock,
  attempt: () => Operation<T>,
  limitMs: number = NETWORK_ATTEMPT_LIMIT_MS,
): Operation<T> {
  return race([scoped(attempt), attemptOver(clock, limitMs)]);
}
