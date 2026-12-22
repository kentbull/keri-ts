/**
 * Double-ended queue with KERIpy-like naming.
 *
 * KERIpy correspondence:
 * - mirrors the operational surface of `hio.help.decking.Deck`
 *
 * Maintainer notes:
 * - `append()` and `push()` are synonyms for enqueue-at-tail
 * - `pull()` removes from the head, matching KERIpy cue processing loops
 * - the class intentionally stays small and synchronous because it is used as
 *   the flow-based handoff seam between long-running Effection operations
 * - a worker sleeps in `nonEmpty()` while there is nothing to read
 */
import { type Operation, withResolvers } from "npm:effection@^3.6.0";

export class Deck<T> implements Iterable<T> {
  #items: T[] = [];
  /** The reader asleep in `nonEmpty()`, if any. */
  #filled?: ReturnType<typeof withResolvers<void>>;
  /** Create a queue with optional initial contents. */
  constructor(initial?: Iterable<T>) {
    if (initial) this.extend(initial);
  }

  /** Number of queued items. */
  get length(): number {
    return this.#items.length;
  }

  /** True when no items are queued. */
  get empty(): boolean {
    return this.#items.length === 0;
  }

  /**
   * Return once the queue holds an item; at once when it already does.
   *
   * - an added item resumes the reader on a later microtask, never inside the producer's call
   * - nothing is counted: an item left in the queue means the next call returns at once
   */
  *nonEmpty(): Operation<void> {
    while (this.empty) yield* (this.#filled ??= withResolvers<void>()).operation;
  }

  /** Resume the sleeping reader on a later microtask, never inside the producer's call. */
  #resumeReader(): void {
    const filled = this.#filled;
    this.#filled = undefined;
    if (filled) queueMicrotask(() => filled.resolve());
  }

  /** Append one item to the tail. */
  append(item: T): number {
    this.#items.push(item);
    this.#resumeReader();
    return this.#items.length;
  }

  /** Alias for `append()` to match broader queue vocabulary. */
  push(item: T): number {
    return this.append(item);
  }

  /** Prepend one item to the head. */
  prepend(item: T): number {
    this.#items.unshift(item);
    this.#resumeReader();
    return this.#items.length;
  }

  /** Remove and return the head item. */
  pull(): T | undefined {
    return this.#items.shift();
  }

  /** Remove and return the tail item. */
  pop(): T | undefined {
    return this.#items.pop();
  }

  /** Append all items from the iterable to the tail. */
  extend(items: Iterable<T>): number {
    const pending: T[] = [];
    for (const item of items) {
      pending.push(item);
    }
    // Collect first so a failing iterator leaves the queue intact.
    for (const item of pending) this.#items.push(item);
    if (pending.length > 0) this.#resumeReader();
    return this.#items.length;
  }

  /** Remove all queued items. */
  clear(): void {
    this.#items.length = 0;
  }

  /** Read the head item without removing it. */
  peekHead(): T | undefined {
    return this.#items[0];
  }

  /** Read the tail item without removing it. */
  peekTail(): T | undefined {
    return this.#items.at(-1);
  }

  /** Snapshot current contents in queue order. */
  toArray(): T[] {
    return [...this.#items];
  }

  [Symbol.iterator](): Iterator<T> {
    return this.#items[Symbol.iterator]();
  }
}
