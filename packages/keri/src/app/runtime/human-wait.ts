/** When a workflow that waits for people is over: a delegator's approval, or the other members of a group. */
import { Dater } from "cesr-ts";
import { HUMAN_WAIT_MS } from "../../core/due.ts";
import type { Baser } from "../../db/basing.ts";
import { dgKey } from "../../db/core/keys.ts";
import { makeNowIso8601 } from "../../time/mod.ts";
import type { RuntimeClock } from "./runtime-clock.ts";

/** How long the answer to a workflow's last question may take: the time one message may need to be delivered. */
export const LAST_ANSWER_WAIT_MS = 120_000;

/**
 * The end of a wait whose time passed while this process may have been closed.
 *
 * A wait is over only when its due time passed **and** this process has since then been able to ask and had
 * {@link LAST_ANSWER_WAIT_MS} to hear the answer. So a wallet that opens late reads what arrived meanwhile first. Memory
 * only: a new process asks once more.
 */
export class LastAsks {
  /** When this process first looked at each wait past its due time and could ask (epoch ms). */
  private readonly asked = new Map<string, number>();

  constructor(private readonly clock: Pick<RuntimeClock, "now">) {}

  /** When the wait is next worth judging (epoch ms); in the past while it cannot ask. */
  dueAt(key: string, due: number): number {
    const asked = this.asked.get(key);
    return asked === undefined ? due : asked + LAST_ANSWER_WAIT_MS;
  }

  /**
   * Whether the wait is over. Call it after the pass has tried what it waits for, so what arrived by now still counts.
   *
   * @param canAsk Whether this process can put its question now.
   */
  isOver(key: string, due: number, canAsk: boolean): boolean {
    const now = this.clock.now();
    if (now < due) return false;
    if (!canAsk) {
      this.asked.delete(key);
      return false;
    }
    const asked = this.asked.get(key);
    if (asked === undefined) this.asked.set(key, now);
    return asked !== undefined && now >= asked + LAST_ANSWER_WAIT_MS;
  }

  forget(key: string): void {
    this.asked.delete(key);
  }
}

/**
 * Judges when a workflow that waits for people is over.
 *
 * The rule: a workflow is over when it began at least {@link HUMAN_WAIT_MS} ago and its last ask went unanswered
 * ({@link LastAsks}).
 *
 * - The time counts from `Baser.wbeg`, which this store's own clock wrote at `begin`. The event's `dtss` is not used:
 *   for a replayed event it is the date its sender gave.
 * - A wallet that was closed for longer than the limit asks once more when it opens, so an approval that was given
 *   meanwhile is read and not thrown away.
 * - A wallet cannot ask while its signer is not held, or while a delegated inception has not been given its proxy again
 *   after a restart. Nothing ends until it can.
 * - A workflow found without a begin time, in a store written before the table existed, begins when it is found.
 *
 * The stored time stays when a workflow is over: with no workflow row beside it, it is the mark that the workflow
 * ended unanswered. Several owners of one event (the Counselor and the Anchorer of a delegated group event) read the
 * same time, so they end together.
 */
export class HumanWaits {
  /** By event SAID. */
  private readonly lastAsks: LastAsks;

  constructor(private readonly db: Baser, private readonly clock: Pick<RuntimeClock, "now">) {
    this.lastAsks = new LastAsks(clock);
  }

  /** Count from now, also for a workflow that is begun again. */
  begin(pre: string, said: string): void {
    this.lastAsks.forget(said);
    this.stamp(pre, said);
  }

  /** When the workflow is next worth judging (epoch ms); in the past while it cannot ask. */
  dueAt(pre: string, said: string): number {
    return this.lastAsks.dueAt(said, this.begunAt(pre, said) + HUMAN_WAIT_MS);
  }

  /**
   * Whether the workflow is over. Call it after the pass has tried the workflow, so what arrived by now still counts.
   *
   * @param canAsk Whether this process can put its question now: it holds the signer it asks with.
   */
  isOver(pre: string, said: string, canAsk: boolean): boolean {
    return this.lastAsks.isOver(said, this.begunAt(pre, said) + HUMAN_WAIT_MS, canAsk);
  }

  /** Drop what is kept in memory for a workflow that is over; its stored time stays as the mark. */
  end(said: string): void {
    this.lastAsks.forget(said);
  }

  /** Forget a workflow that finished or was given up, unless another workflow row still waits for the same event. */
  finish(pre: string, said: string): void {
    this.end(said);
    if (!holdsWorkflowRow(this.db, pre, said)) this.db.wbeg.rem(dgKey(pre, said));
  }

  /** The stored begin time (epoch ms); a workflow without one begins now. */
  private begunAt(pre: string, said: string): number {
    const begun = this.db.wbeg.get(dgKey(pre, said)) ?? this.stamp(pre, said);
    return new Date(begun.dts).getTime();
  }

  private stamp(pre: string, said: string): Dater {
    const now = new Dater({ dts: makeNowIso8601(new Date(this.clock.now())) });
    this.db.wbeg.pin(dgKey(pre, said), now);
    return now;
  }
}

/** Whether the delegation or the group workflow of this event still has a row. */
function holdsWorkflowRow(db: Baser, pre: string, said: string): boolean {
  const snh = db.getEvtSerder(pre, said)?.snh;
  const isDelegating = !!snh && [db.dpwe, db.dune, db.dpub].some((table) => table.get([pre, snh])?.said === said);
  if (isDelegating) return true;
  return [db.gpse, db.gdee, db.gpwe].some((table) => table.get([pre]).some(([, diger]) => diger.qb64 === said));
}

/** Whether the workflow of this event ended unanswered: it began here, and nothing waits for it any more. */
export function humanWaitEnded(db: Baser, pre: string, said: string): boolean {
  return db.wbeg.get(dgKey(pre, said)) !== null && !holdsWorkflowRow(db, pre, said);
}
