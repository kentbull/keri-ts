/** Times at which a worker has to look again because nothing will tell it to: expiries and retry times. */

import { timestampMicros } from "../time/mod.ts";

/**
 * Seven days: how long work that waits for a person waits. People act by hand and in different time zones. KERIpy has
 * no limit that applies to such work.
 */
export const HUMAN_WAIT_MS = 7 * 24 * 60 * 60 * 1_000;

/** The earliest of the given epoch-millisecond times, or null when none of them is set. */
export function earliest(...times: readonly (number | null)[]): number | null {
  let first: number | null = null;
  for (const time of times) {
    if (time === null) continue;
    if (first === null || time < first) first = time;
  }
  return first;
}

/**
 * The earliest of `times` that is still ahead of `now`, or null.
 *
 * Give the time a pass started: whatever was due by then has had its turn, and what it could not do then waits for a
 * packet, not for the clock.
 */
export function nextAfter(now: number, times: Iterable<number>): number | null {
  let first: number | null = null;
  for (const time of times) if (time > now) first = earliest(first, time);
  return first;
}

/** The first whole epoch millisecond at which a time in epoch microseconds has been reached. */
export function dueMs(micros: bigint): number {
  return Number((micros + 999n) / 1000n);
}

/** The epoch millisecond at which a stored ISO-8601 deadline has been reached; null for none. */
export function timestampDueMs(deadline: string | null | undefined): number | null {
  const micros = timestampMicros(deadline);
  return micros === null ? null : dueMs(micros);
}
