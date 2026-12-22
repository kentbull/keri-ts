/**
 * Background workers. A worker runs a pass, waits one tock on the runtime clock, and then runs again when there is
 * something to do. When idle it sleeps on the thing it waits for: a queue worker on its Deck (`Deck.nonEmpty`), a
 * store worker on its store's next write (`Dber.written`) or its idle period. {@link doEvery} is the plain case of
 * a worker whose work only time releases, and it runs every tock as a HIO `Doer` does (`hio/base/doing.py`).
 *
 * The tock is the minimum gap after every pass, so a worker that leaves an item queued, or writes to the store it
 * watches, cannot spin. KERIpy's Doist cycles at 0.03125 s. The wait follows the pass, not a fixed rate, because a
 * pass awaits network I/O.
 */
import { type Operation, race } from "npm:effection@^3.6.0";
import type { WriteSource } from "../../db/core/dber.ts";
import type { RuntimeClock } from "./runtime-clock.ts";
import { waitOnClock } from "./workflow-contract.ts";

/** One pass of a doer; `tock` counts passes from 0, so a doer can do heavier work on tock 0 and every Nth. */
export type DoerPass = (tock: number) => Operation<unknown>;

/**
 * How often a doer runs, in milliseconds, and how many tocks apart its full sweeps are. A host that must be
 * gentler (a browser wallet in a background tab, a mobile wallet on battery) supplies longer values.
 */
export interface DoerPacing {
  tockMs: number;
  sweepTocks: number;
  /**
   * For a doer that runs on store writes ({@link doOnWrite}): tocks between passes when nothing was written.
   * {@link PROTOCOL_IDLE_TOCKS} when absent.
   */
  idleTocks?: number;
}

/** Milliseconds between passes of the protocol-facing background loops: KERIpy's Doist cycle, as the escrow loop uses. */
export const PROTOCOL_TOCK_MS = 31.25;
/** Tocks between full sweeps of a loop that has one: 1920 tocks of 31.25 ms is a minute. */
export const PROTOCOL_SWEEP_TOCKS = 1920;
/** Tocks between passes of a write-driven loop when the store did not change: 32 tocks of 31.25 ms is one second. */
export const PROTOCOL_IDLE_TOCKS = 32;
/** The production pacing of the protocol-facing background loops. */
export const PROTOCOL_PACING: Readonly<DoerPacing> = Object.freeze({
  tockMs: PROTOCOL_TOCK_MS,
  sweepTocks: PROTOCOL_SWEEP_TOCKS,
  idleTocks: PROTOCOL_IDLE_TOCKS,
});

/** Run `pass` forever: pass 0, wait `tockMs` on `clock`, pass 1, and so on. A thrown error ends the doer. */
export function* doEvery(clock: RuntimeClock, tockMs: number, pass: DoerPass): Operation<never> {
  for (let tock = 0;; tock++) {
    yield* pass(tock);
    yield* waitOnClock(clock, tockMs);
  }
}

/**
 * Join several stores into one source that is written when any of them is.
 *
 * @param stores Borrowed stores; their write counts are summed.
 */
export function writesAcross(stores: readonly WriteSource[]): WriteSource {
  function total(): number {
    return stores.reduce((sum, store) => sum + store.writeActivity, 0);
  }
  function nextWrite(store: WriteSource): Operation<void> {
    return store.written(store.writeActivity);
  }
  return {
    get writeActivity() {
      return total();
    },
    *written(seen: number): Operation<void> {
      while (total() === seen) yield* race(stores.map(nextWrite));
    },
  };
}

/**
 * Run `pass` forever for a loop whose work lives in store rows.
 *
 * After each pass the loop waits one tock, then sleeps until one of these:
 * - the source is written
 * - the idle period (`idleTocks` tocks, the first tock included) ends, for what only time releases
 *
 * While `busy()` says work is held in memory, the loop does not sleep and runs a pass every tock.
 *
 * The write count is recorded after the pass. A pass's own writes therefore do not wake it, and neither do writes
 * others make while the pass is waiting on I/O. Those rows wait for the next write or the idle period.
 */
export function* doOnWrite(
  clock: RuntimeClock,
  pacing: Readonly<DoerPacing>,
  source: WriteSource,
  pass: () => Operation<unknown>,
  busy: () => boolean = () => false,
): Operation<never> {
  const idleTocks = pacing.idleTocks ?? PROTOCOL_IDLE_TOCKS;
  const sleepMs = (idleTocks - 1) * pacing.tockMs;
  while (true) {
    yield* pass();
    const seen = source.writeActivity;
    yield* waitOnClock(clock, pacing.tockMs);
    if (busy()) continue;
    const written = source.written(seen);
    const sweepDue = waitOnClock(clock, sleepMs);
    yield* race([written, sweepDue]);
  }
}
