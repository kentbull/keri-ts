/** The one limit of workflows that wait for people: a delegator's approval, or the other members of a group. */
import type { Baser } from "../../db/basing.ts";
import { dgKey } from "../../db/core/keys.ts";

/** Seven days: people act by hand and in different time zones. KERIpy has no limit for these workflows. */
export const HUMAN_WAIT_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * When a workflow found in the store began, for a process that did not begin it (epoch ms).
 *
 * @returns The time this store recorded for the event, which is the time it was first seen once it is accepted;
 *   `now` when the event is not stored yet.
 */
export function storedWorkflowBegan(db: Baser, pre: string, said: string, now: number): number {
  const dater = db.dtss.get(dgKey(pre, said));
  return dater ? new Date(dater.dts).getTime() : now;
}
