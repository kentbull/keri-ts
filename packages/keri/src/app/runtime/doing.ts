/**
 * How a background loop waits. There are two kinds.
 *
 * A store worker is a component with one input Deck of packets, wired at composition. A packet says what happened;
 * the store stays the source of truth and the pass reads it again. The worker sleeps in {@link packetOrDue} until a
 * packet arrives or the earliest deadline it holds comes due, runs one pass, then waits one tock on a real timer.
 *
 * - a packet that arrives during a pass stays on the Deck, so another pass follows after one tock
 * - with nothing waiting it arms no timer: nothing is looked for on a clock
 * - composition sends `started`, so rows already stored get one pass
 * - facts are sent where state is committed, on a change only, and the fact router carries them to the workers
 * - a missing packet is a bug for a test to catch, not something a periodic sweep hides
 *
 * The loops whose inputs are not all packets yet (the KEL publisher, the mailbox poller, the operation owners and
 * signal expiry) are fixed-tock doers, as a HIO `Doer` is re-run every `tock` (`hio/base/doing.py`): a pass, then a
 * wait of one tock on the runtime clock. The wait follows the pass, not a fixed rate, because a pass awaits network
 * I/O.
 */
import { type Operation, race } from "npm:effection@^3.6.0";
import type { Deck } from "../../core/deck.ts";
import type { RuntimeClock } from "./runtime-clock.ts";
import { waitOnClock } from "./workflow-contract.ts";

/** The part of a worker's input Deck its sleep needs. */
export type PacketSource = Pick<Deck<unknown>, "nonEmpty" | "empty">;

/** The longest delay one timer holds; `setTimeout` fires a longer one at once. */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Sleep until one of `sources` holds a packet, or until the clock reaches `dueAt`; with no `dueAt` no timer is armed.
 *
 * This is the sleep of a worker whose every input is a packet or a time it holds. A time further off than
 * {@link MAX_TIMER_MS} is slept through in pieces.
 */
export function* packetOrDue(
  clock: RuntimeClock,
  sources: readonly PacketSource[],
  dueAt: number | null,
): Operation<void> {
  if (dueAt === null) {
    yield* race(sources.map((source) => source.nonEmpty()));
    return;
  }
  while (true) {
    const remainingMs = Math.max(0, dueAt - clock.now());
    const packets = sources.map((source) => source.nonEmpty());
    yield* race([...packets, waitOnClock(clock, Math.min(remainingMs, MAX_TIMER_MS))]);
    const reachesDue = remainingMs <= MAX_TIMER_MS;
    const hasPacket = sources.some((source) => !source.empty);
    if (reachesDue || hasPacket) return;
  }
}

/** One pass of a doer; `tock` counts passes from 0, so a doer can do heavier work on tock 0 and every Nth. */
export type DoerPass = (tock: number) => Operation<unknown>;

/**
 * How often a doer runs, in milliseconds, and how many tocks apart its full sweeps are. A host that must be
 * gentler (a browser wallet in a background tab, a mobile wallet on battery) supplies longer values.
 */
export interface DoerPacing {
  tockMs: number;
  sweepTocks: number;
}

/** Milliseconds between passes of the protocol-facing background loops: KERIpy's Doist cycle, as the escrow loop uses. */
export const PROTOCOL_TOCK_MS = 31.25;
/** Tocks between full sweeps of a loop that has one: 1920 tocks of 31.25 ms is a minute. */
export const PROTOCOL_SWEEP_TOCKS = 1920;
/** The production pacing of the protocol-facing background loops. */
export const PROTOCOL_PACING: Readonly<DoerPacing> = Object.freeze({
  tockMs: PROTOCOL_TOCK_MS,
  sweepTocks: PROTOCOL_SWEEP_TOCKS,
});

/** Run `pass` forever: pass 0, wait `tockMs` on `clock`, pass 1, and so on. A thrown error ends the doer. */
export function* doEvery(clock: RuntimeClock, tockMs: number, pass: DoerPass): Operation<never> {
  for (let tock = 0;; tock++) {
    yield* pass(tock);
    yield* waitOnClock(clock, tockMs);
  }
}
