/**
 * The worker that removes expired KRAM cache rows.
 *
 * It sleeps until the earliest row can expire. A `staged` packet tells it when a new row will; a finished pass tells
 * it about the rows it kept.
 */
import type { Operation } from "npm:effection@^3.6.0";
import type { Deck } from "../../core/deck.ts";
import { earliest } from "../../core/due.ts";
import type { Kramer } from "../../core/mailbox/kraming.ts";
import type { WorkPacket } from "../../core/packets.ts";
import { packetOrDue } from "./doing.ts";
import type { RuntimeClock } from "./runtime-clock.ts";
import { waitOnClock } from "./workflow-contract.ts";

/**
 * Prune in bounded batches, at most one per `tockMs`, until halted.
 *
 * A `staged` packet only moves the alarm. A batch runs on a start, on its own `progressed`, or when a row is due.
 *
 * @param kramer Owner of the cache.
 * @param work This worker's input Deck.
 */
export function* kramPruneDo(
  kramer: Kramer,
  work: Deck<WorkPacket>,
  clock: RuntimeClock,
  tockMs: number,
): Operation<never> {
  let dueAt: number | null = null;
  // The earliest expiry of rows staged since the current pass began; the pass may already be behind them.
  let staged: number | null = null;
  while (true) {
    yield* packetOrDue(clock, [work], dueAt);
    let asked = false;
    for (let packet = work.pull(); packet !== undefined; packet = work.pull()) {
      if (packet.kind === "staged") {
        staged = earliest(staged, packet.due);
        dueAt = earliest(dueAt, packet.due);
      } else asked = true;
    }
    const due = dueAt !== null && clock.now() >= dueAt;
    if (!asked && !due) continue;
    const result = kramer.prune();
    yield* waitOnClock(clock, tockMs);
    if (!result.passComplete) {
      work.append({ kind: "progressed" });
      continue;
    }
    dueAt = earliest(result.nextExpiry, staged);
    staged = null;
  }
}
