/**
 * How a background loop waits.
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
 * A worker that one-shot hosts leave unstarted takes its packets through a `WorkPort`, and {@link workerDo} is its loop.
 */
import { type Operation, race } from "npm:effection@^3.6.0";
import { Deck } from "../../core/deck.ts";
import { PacketBatch, type WorkPacket, type WorkPort } from "../../core/packets.ts";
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

/** Sleep until the clock reaches `dueAt` (epoch milliseconds), however far off it is. */
export function* waitUntil(clock: RuntimeClock, dueAt: number): Operation<void> {
  yield* packetOrDue(clock, [], dueAt);
}

/** What a pass leaves its loop to do. */
export interface PassResult {
  /** The earliest time at which there is something to do that no packet announces; null when there is none. */
  dueAt: number | null;
  /** The pass changed something it may be able to continue from, so another pass follows after one tock. */
  progressed: boolean;
}

/** One pass of a worker, given the packets that arrived since the last one; none when a deadline came due. */
export type WorkerPass = (packets: PacketBatch) => Operation<PassResult>;

/**
 * Run a worker until halted: connect its Deck to `input`, look at everything once, then sleep until a packet or the
 * earliest deadline of the last pass. At most one pass runs per `tockMs`. A thrown error ends the worker.
 */
export function* workerDo(
  input: WorkPort,
  clock: RuntimeClock,
  tockMs: number,
  pass: WorkerPass,
): Operation<never> {
  const work = new Deck<WorkPacket>([{ kind: "started" }]);
  input.connect(work);
  try {
    let dueAt: number | null = null;
    while (true) {
      yield* packetOrDue(clock, [work], dueAt);
      const packets = new PacketBatch(work.toArray());
      work.clear();
      const result = yield* pass(packets);
      if (result.progressed) work.append({ kind: "progressed" });
      dueAt = result.dueAt;
      yield* waitOnClock(clock, tockMs);
    }
  } finally {
    input.disconnect();
  }
}

/**
 * How often a background loop may run, in milliseconds. A host that must be gentler (a browser wallet in a
 * background tab, a mobile wallet on battery) supplies a longer value.
 */
export interface DoerPacing {
  tockMs: number;
}

/** Milliseconds between passes of the protocol-facing background loops: KERIpy's Doist cycle, as the escrow loop uses. */
export const PROTOCOL_TOCK_MS = 31.25;
/** The production pacing of the protocol-facing background loops. */
export const PROTOCOL_PACING: Readonly<DoerPacing> = Object.freeze({ tockMs: PROTOCOL_TOCK_MS });
