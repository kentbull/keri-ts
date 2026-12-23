/**
 * When each waiting item's queries for its missing evidence are due again.
 *
 * Escrow passes follow every accepted event, so a pass must not repeat a query just because it ran. An item's queries
 * go out on arrival and again after 8 s, doubling to 60 s, for as long as the pass still finds them. An item whose
 * pass finds none has nothing to ask, so it holds no time: a time left behind would wake its worker over and over.
 */
import type { QueryRequest } from "./requests.ts";

/** How long one waiting item's queries are left unanswered before they are asked again. */
export interface ScheduledAsk {
  waitMs: number;
  /** Null until the first escrow pass after an arrival that had no clock. */
  nextAt: number | null;
  /** The queries already queued, so that one discovered during the wait goes at once. */
  asked: Set<string>;
}

/** The ask times of one owner's waiting items, by item id. */
export class AskSchedule {
  static readonly FirstAskMs = 8_000;
  static readonly MaxAskMs = 60_000;
  private readonly asks = new Map<string, ScheduledAsk>();

  /**
   * Record the queries an arrival queued. The caller queues them.
   *
   * @param now The arrival time, or null where only the escrow pass has a clock.
   */
  arrived(id: string, queries: readonly QueryRequest[], now: number | null): void {
    if (queries.length === 0) {
      this.asks.delete(id);
      return;
    }
    const nextAt = now === null ? null : now + AskSchedule.FirstAskMs;
    this.asks.set(id, { waitMs: AskSchedule.FirstAskMs, nextAt, asked: new Set(queries.map(queryKey)) });
  }

  /**
   * Choose which of the queries an escrow pass found to queue now.
   *
   * @returns All of them when the wait is over, otherwise only those not asked before.
   */
  retried(id: string, queries: readonly QueryRequest[], now: number): readonly QueryRequest[] {
    const ask = this.asks.get(id);
    if (!ask || queries.length === 0) {
      this.arrived(id, queries, now);
      return queries;
    }
    const unasked = queries.filter((query) => !ask.asked.has(queryKey(query)));
    for (const query of unasked) ask.asked.add(queryKey(query));
    if (ask.nextAt === null) {
      ask.nextAt = now + ask.waitMs;
      return unasked;
    }
    if (now < ask.nextAt) return unasked;
    ask.waitMs = Math.min(ask.waitMs * 2, AskSchedule.MaxAskMs);
    ask.nextAt = now + ask.waitMs;
    return queries;
  }

  /**
   * When `id` is due to be asked again, or null when nothing is scheduled.
   *
   * @param now The time of the pass that kept the item. A time it did not move forward belongs to queries the pass no
   * longer finds, and is forgotten.
   */
  askAt(id: string, now: number | null): number | null {
    const nextAt = this.asks.get(id)?.nextAt ?? null;
    if (nextAt === null || now === null || nextAt > now) return nextAt;
    this.asks.delete(id);
    return null;
  }

  /** Drop an item that was accepted, dropped or expired. */
  forget(id: string): void {
    this.asks.delete(id);
  }

  /** How many items hold an ask time. */
  get size(): number {
    return this.asks.size;
  }
}

/** Two queries are the same request when their wire content is. */
function queryKey(query: QueryRequest): string {
  return JSON.stringify(query);
}
