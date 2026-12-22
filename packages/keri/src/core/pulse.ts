/** Called once when the beat a waiter sleeps for arrives. */
export type Resume = () => void;

/** Remove one sleeping waiter; harmless after it was resumed or already removed. */
export type Cancel = () => void;

/**
 * A count of "something arrived" events plus the waiters sleeping for the next one. Queues, stores and held
 * signers each own one, so a worker can sleep until its work source changes instead of polling it.
 *
 * A beat says only "look again": it carries no data and a woken reader re-reads the real state. It is level-safe
 * only when the reader reads `count` before working and compares it with `count` before sleeping; a beat during
 * the work is otherwise lost, because `sleep()` waits for the next one.
 */
export class Pulse {
  #count = 0;
  readonly #sleepers = new Set<Resume>();

  /** Number of beats so far. */
  get count(): number {
    return this.#count;
  }

  /**
   * Raise the count and resume every sleeping waiter, each in its own microtask. A beat happens inside store
   * commits and protocol handlers, so no waiter runs before `beat()` returns.
   */
  beat(): void {
    this.#count++;
    for (const wake of this.#sleepers) queueMicrotask(wake);
    this.#sleepers.clear();
  }

  /**
   * Park one waiter until the next beat.
   *
   * @param resume Called at most once, and never after the returned cancel ran.
   * @returns Removes the waiter, also when its beat already happened and it has not resumed yet.
   */
  sleep(resume: Resume): Cancel {
    let cancelled = false;
    const wake = () => {
      if (!cancelled) resume();
    };
    this.#sleepers.add(wake);
    return () => {
      cancelled = true;
      this.#sleepers.delete(wake);
    };
  }
}
