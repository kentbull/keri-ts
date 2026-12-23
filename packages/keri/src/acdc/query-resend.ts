/**
 * When a DH or Unblind query goes again.
 *
 * - a DH query ({@link QueryRepeats}), of an individual or a group: the same bytes, at a gap that doubles up to five
 *   minutes, until a reply is stored or the exchange ends. A round has one query body, so nothing dates it again
 * - a group's Unblind query ({@link ThresholdQueryResend}): the same bytes, until the query is older than the multi-key
 *   acceptance window
 * - an individual's Unblind query is re-dated by its own workflow (`Unblind.requery`)
 *
 * No schedule ends the operation: the owner keeps waiting until its own deadline.
 */
import { parseBytes, type SerderKERI } from "cesr-ts";
import { ValidationError } from "../core/errors.ts";
import { timestampMicros } from "../time/mod.ts";

/** Milliseconds between the first resends of a query, and the shortest gap a receiver re-sends a stored reply. */
export const QUERY_RESEND_MS = 1000;

/** The longest gap a group's Unblind backoff reaches, in milliseconds. */
export const QUERY_RESEND_CAP_MS = 8000;

/** The longest gap between two copies of a DH query, in milliseconds. */
export const QUERY_REPEAT_CAP_MS = 300_000;

/** How many copies of a query an individual issuee answers with its stored reply; anyone can replay a genuine query. */
export const MAX_REPLY_REPEATS = 8;

/** When a DH query is due: at once, then after gaps that double. Its owner stops asking when the round needs no query. */
export class QueryRepeats {
  private sends = 0;
  private next = 0;

  /** @param baseMs The first gap. */
  constructor(private readonly baseMs: number) {}

  /** When the query goes (epoch ms). */
  get nextAt(): number {
    return this.next;
  }

  /** Record a send at `now`. */
  sent(now: number): void {
    const gap = this.baseMs * 2 ** this.sends;
    this.sends++;
    this.next = now + Math.min(gap, QUERY_REPEAT_CAP_MS);
  }

  /** The query was signed again under new keys, which no peer has seen: it goes at once and is repeated anew. */
  restart(): void {
    this.sends = 0;
    this.next = 0;
  }
}

/** One group operation's frozen Unblind query and when it may next be sent; memory only. */
export class ThresholdQueryResend {
  /** The frozen signed query, unchanged on every resend; absent until the members' contributions complete it. */
  query?: Uint8Array;
  private queryAt = 0;
  private next = 0;
  private wait = 0;

  /** Take the frozen query and restart the schedule; its own `dt` is what the acceptance window is measured from. */
  set(query: Uint8Array): void {
    const body = parseBytes(query)[0]?.body as SerderKERI | undefined;
    const micros = timestampMicros(body?.sad?.dt);
    if (micros === null) throw new ValidationError("Threshold query has no valid date");
    this.query = query;
    this.queryAt = Number(micros / 1000n);
    this.next = 0;
    this.wait = 0;
  }

  /** Whether a query is frozen and the running gap has elapsed at `now` (epoch ms). */
  ready(now: number): boolean {
    return !!this.query && now >= this.next;
  }

  /**
   * Whether the query is still younger than `windowMs` at `now`; past it a receiver can no longer accept the
   * unchanged query, so it is not sent again. A null window (this store never ran KRAM) never closes.
   */
  fresh(now: number, windowMs: number | null): boolean {
    return windowMs === null || now - this.queryAt < windowMs;
  }

  /** When the query is due to be sent again (epoch ms), or null: none is frozen, or `fresh` is past for good. */
  nextAt(now: number, windowMs: number | null): number | null {
    return this.query && this.fresh(now, windowMs) ? this.next : null;
  }

  /** Record a send at `now`: the next gap doubles from `baseMs` up to {@link QUERY_RESEND_CAP_MS}. */
  sent(now: number, baseMs: number): void {
    this.wait = this.wait ? Math.max(baseMs, Math.min(this.wait * 2, QUERY_RESEND_CAP_MS)) : baseMs;
    this.next = now + this.wait;
  }
}
