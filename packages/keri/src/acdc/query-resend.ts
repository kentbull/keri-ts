/**
 * When a DH or Unblind query goes again.
 *
 * - an individual issuer's DH query ({@link QueryRepeats}): the same bytes, backing off, a few times. A peer takes an
 *   identical copy as a repeat and refuses a second body for one round, so nothing re-dates it
 * - a group's threshold query ({@link ThresholdQueryResend}): the same bytes too, because re-dating needs the members'
 *   signatures. The schedule stops once the query is older than the multi-key acceptance window
 * - an individual's Unblind query is re-dated by its own workflow (`Unblind.requery`)
 *
 * Neither schedule ends the operation: the owner keeps waiting until its own deadline.
 */
import { parseBytes, type SerderKERI } from "cesr-ts";
import { ValidationError } from "../core/errors.ts";
import { timestampMicros } from "../time/mod.ts";

/** Milliseconds between the first resends of a query, and the shortest gap a receiver re-sends a stored reply. */
export const QUERY_RESEND_MS = 1000;

/** The longest gap a group's backoff reaches, in milliseconds. */
export const QUERY_RESEND_CAP_MS = 8000;

/** The longest gap between two copies of an individual issuer's query, in milliseconds. */
export const QUERY_REPEAT_CAP_MS = 300_000;

/** How many copies of its query an issuer sends after the first, and how many copies an issuee answers. */
export const MAX_QUERY_REPEATS = 8;

/** When an individual issuer's query is due: at once, then after gaps that double, for a limited number of copies. */
export class QueryRepeats {
  private sends = 0;
  private next = 0;

  /** @param baseMs The first gap. */
  constructor(private readonly baseMs: number) {}

  /** When the query goes (epoch ms), or null once the last copy was sent. */
  get nextAt(): number | null {
    return this.sends > MAX_QUERY_REPEATS ? null : this.next;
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

/** One group operation's frozen threshold query and when it may next be sent; memory only. */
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
