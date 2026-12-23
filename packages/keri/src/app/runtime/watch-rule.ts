/** What one kind of watch is: which facts can satisfy it, and how the store is read for it. */
import type { Fact, PacketBatch, PacketOf } from "../../core/packets.ts";

/** What one look at the state behind a watch found. */
export interface WatchReading<S> {
  /** The status a waiter gets when its wait ends now. */
  readonly status: S;
  /** Whether what the watch wants is true. */
  readonly isReached: boolean;
  /** Epoch milliseconds at which the status changes by itself, such as a deadline stored with it. */
  readonly changesAt?: number | null;
}

/** For one kind of fact, whether this fact can satisfy `watch`. */
export type FactTest<K extends Fact["kind"], W> = (fact: PacketOf<K>, watch: W) => boolean;

/** The facts that can satisfy a watch; a kind left out never makes the watcher look. */
export type FactTests<W> = { readonly [K in Fact["kind"]]?: FactTest<K, W> };

/**
 * The rule of one kind of watch. It stands beside the status it reads, and `result-watches.ts` lists every rule.
 *
 * A fact missing from `wakes` is a wait that ends only at its deadline, so `watch-rules.test.ts` has a scene for every
 * fact of every kind, and the watcher counts a wait that slept past its true condition as a missed packet.
 */
export interface WatchRule<W, S> {
  readonly wakes: FactTests<W>;
  /** What this watch is about, for the log; never a secret such as a challenge's words. */
  key(watch: W): string;
  /**
   * Pure read; what it throws ends the wait and is thrown to the waiter.
   *
   * @param packets The packets that made the watcher look. Only a rule about something no store records reads them; the
   *   first look and the one at the deadline have none.
   */
  read(watch: W, packets?: PacketBatch): WatchReading<S>;
}
