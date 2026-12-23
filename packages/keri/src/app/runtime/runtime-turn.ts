import { action, type Operation } from "npm:effection@^3.6.0";

/**
 * Give the host one turn: whatever timers, sockets and requests are ready run before the caller goes on.
 *
 * A packet resumes its reader on a microtask, before anything the host has ready. A worker therefore takes one turn
 * after each pass. This is no wait: nothing is due at the end of it, and with nothing else to run it ends at once. It
 * uses the host's own timer and not a `RuntimeClock`, because time is not what it is about.
 */
export function* runtimeTurn(): Operation<void> {
  yield* action((resolve) => {
    const timeoutId = setTimeout(() => resolve(undefined), 0);
    return () => clearTimeout(timeoutId);
  });
}
