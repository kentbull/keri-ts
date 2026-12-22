/**
 * Event-driven waits for background workers: sleep until a work source beats or a deadline passes.
 *
 * A worker reads the counts before its pass, so a change made during the pass is never lost:
 *
 * ```ts
 * while (true) {
 *   const seen = mark(sources);
 *   yield* pass();
 *   yield* untilChanged(clock, sources, seen, deadlineMs);
 * }
 * ```
 */
import { action, type Operation } from "npm:effection@^3.6.0";
import type { Pulse } from "../../core/pulse.ts";
import type { RuntimeClock } from "./runtime-clock.ts";

/** The counts of a list of pulses at one moment, in the order of that list. */
export type Marks = readonly number[];

/** Read every source's count now. */
export function mark(sources: readonly Pulse[]): Marks {
  return sources.map((source) => source.count);
}

/** True when a source has beaten since `seen` was read from the same list. */
function changedSince(sources: readonly Pulse[], seen: Marks): boolean {
  return sources.some((source, index) => source.count !== seen[index]);
}

/**
 * Wait until a source has beaten since `seen`, or until the deadline passes. Returns without suspending when one
 * already has, so a caller whose own pass beats its sources runs again at once and must do its own yielding.
 *
 * @param clock Times the deadline; no timer is set without one.
 * @param sources Pulses to sleep on.
 * @param seen Result of {@link mark} over the same `sources`, read before the caller's work.
 * @param deadlineMs Elapsed milliseconds from now, not an epoch timestamp; absent waits for a beat alone.
 */
export function* untilChanged(
  clock: RuntimeClock,
  sources: readonly Pulse[],
  seen: Marks,
  deadlineMs?: number,
): Operation<void> {
  if (changedSince(sources, seen)) return;
  yield* action<void>((resolve) => {
    const cancels = sources.map((source) => source.sleep(resolve));
    const timer = deadlineMs === undefined ? undefined : clock.setTimeout(resolve, deadlineMs);
    // Entering the action can let other tasks run first; a beat in that gap has no sleeper to resume.
    if (changedSince(sources, seen)) queueMicrotask(resolve);
    return () => {
      for (const cancel of cancels) cancel();
      if (timer !== undefined) clock.clearTimeout(timer);
    };
  });
}
