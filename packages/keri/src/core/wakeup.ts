/**
 * The one way an operation sleeps until a source changes.
 *
 * A source such as a {@link Deck} or a store owns one `Wakeup` and calls `wake()` when it changes. A reader checks
 * the source itself, and calls `sleep()` only while there is nothing for it to do.
 */
import { type Operation, withResolvers } from "npm:effection@^3.6.0";

export class Wakeup {
  #next?: ReturnType<typeof withResolvers<void>>;

  /** Suspend until the next `wake()`. Check the source first: an earlier `wake()` is not remembered. */
  *sleep(): Operation<void> {
    yield* (this.#next ??= withResolvers<void>()).operation;
  }

  /** Resume every sleeper on a later microtask, never inside the caller. */
  wake(): void {
    const next = this.#next;
    this.#next = undefined;
    if (next) queueMicrotask(() => next.resolve());
  }
}
