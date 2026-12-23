/**
 * Ordered outbox of signed bytes an operation owes its peers, with retry.
 *
 * An operation's steps decide what to send and queue it here; the owner drains the queue each pass. A delivery
 * that fails keeps its message at the head and is retried after a doubling delay ({@link RetryBackoff}), so a peer
 * that is briefly offline delays an operation instead of ending it. The owner decides when retrying stops: an
 * operation with a deadline ends at the deadline, and one without ends once failures have lasted the bound it
 * states. Memory only: the signed messages themselves are durable in the protocol stores.
 */
import type { Operation } from "npm:effection@^3.6.0";
import { DEFAULT_RETRY_POLICY, RetryBackoff, type RetryPolicy } from "./retry-backoff.ts";
import type { RuntimeClock } from "./runtime-clock.ts";

/** One message waiting for delivery. */
export interface Outbound {
  src: string;
  dest: string;
  /** The signed bytes, or a producer called at delivery for a message that must be timely when it leaves (a query). */
  msg: Uint8Array | (() => Uint8Array);
  topic?: string;
  /** See {@link DeliveryMessage.sender}. */
  sender?: string;
}

/** Signed bytes handed to the transport. */
export interface DeliveryMessage {
  src: string;
  dest: string;
  msg: Uint8Array;
  topic?: string;
  /**
   * The `i` of the counterparty exchange these bytes end with, when they do. Delivery then sends that identifier's
   * key state first, so a receiver that has not seen its latest rotation can authenticate the exchange. Absent for
   * bytes that end in anything else, such as a query or a proof-support replay.
   */
  sender?: string;
}

/** Delivery of signed bytes; resolves once the transport reports an outcome and throws when it failed. */
export interface OutboxDelivery {
  deliver(message: DeliveryMessage): Operation<string[]>;
}

/** Why the head delivery, or a step that must not end its operation, is being retried; part of an active operation's status. */
export interface DeliveryFailure {
  /** Consecutive failures of the message or the step. */
  attempts: number;
  /** The error's message followed by its `cause` chain, joined with " <- ". */
  reason: string;
  /** When the next attempt is due (ISO 8601). */
  retryAt: string;
}

/** The retry state `backoff` counts, or null while nothing is failing. */
export function failureOf(backoff: RetryBackoff): DeliveryFailure | null {
  if (backoff.attempts === 0) return null;
  return {
    attempts: backoff.attempts,
    reason: describeFailure(backoff.last),
    retryAt: new Date(backoff.next).toISOString(),
  };
}

/** Flatten an error and its `cause` chain to one line of text, so a reader sees the transport's own reason. */
export function describeFailure(error: unknown): string {
  const parts: string[] = [];
  for (let e = error, depth = 0; e !== undefined && e !== null && depth < 8; depth++) {
    parts.push(e instanceof Error ? (e.message || e.name) : String(e));
    e = e instanceof Error ? e.cause : undefined;
  }
  return parts.join(" <- ");
}

/** The queue and its retry state for one live operation. */
export class DeliveryOutbox {
  private readonly queue: Outbound[] = [];
  private readonly backoff: RetryBackoff;
  /** Destinations the transport reported for everything delivered so far. */
  readonly delivered: string[] = [];

  constructor(policy: Readonly<RetryPolicy> = DEFAULT_RETRY_POLICY) {
    this.backoff = new RetryBackoff(policy);
  }

  /** Messages still waiting. */
  get length(): number {
    return this.queue.length;
  }

  /** Consecutive delivery failures of the head message. */
  get attempts(): number {
    return this.backoff.attempts;
  }

  /** The latest delivery error, or null. */
  get lastError(): unknown {
    return this.backoff.last;
  }

  /** The retry state of the head message, or null while nothing is failing. */
  get failure(): DeliveryFailure | null {
    return failureOf(this.backoff);
  }

  /** When the head message may be tried again (epoch ms), or null when nothing waits for a retry. */
  get retryAt(): number | null {
    const isRetrying = this.queue.length > 0 && this.backoff.attempts > 0;
    return isRetrying ? this.backoff.next : null;
  }

  /** Queue a message behind the others. */
  enqueue(message: Outbound): void {
    this.queue.push(message);
  }

  /** Drop the messages that wait. The retry delay stays: it says how the destination answered. */
  clear(): void {
    this.queue.length = 0;
  }

  /**
   * Deliver the queued messages in order. A failure keeps the message and schedules a retry; it throws only when
   * `boundMs` is given and failures have lasted that long.
   *
   * @returns True when the queue is empty, false while a message waits for its retry.
   */
  *drain(transport: OutboxDelivery, clock: RuntimeClock, boundMs?: number): Operation<boolean> {
    while (this.queue.length) {
      const now = clock.now();
      if (!this.backoff.due(now)) return false;
      try {
        const { src, dest, msg, topic, sender } = this.queue[0];
        this.delivered.push(
          ...yield* transport.deliver({ src, dest, msg: typeof msg === "function" ? msg() : msg, topic, sender }),
        );
        this.queue.shift();
        this.backoff.succeeded();
      } catch (error) {
        this.backoff.failed(now, error);
        if (boundMs !== undefined && this.backoff.exhausted(now, boundMs)) throw error;
        return false;
      }
    }
    return true;
  }
}

/**
 * What a group's member owes the other members: one {@link DeliveryOutbox} for each, so that one who is away holds up
 * neither the others nor the operation. A threshold of members can then go on without the rest.
 */
export class MemberOutboxes {
  private readonly boxes = new Map<string, DeliveryOutbox>();
  /** Messages the transport took so far. */
  sent = 0;

  /** Queue a message behind the others for the same member. */
  enqueue(message: Outbound, policy?: Readonly<RetryPolicy>): void {
    const box = this.boxes.get(message.dest) ?? new DeliveryOutbox(policy);
    this.boxes.set(message.dest, box);
    box.enqueue(message);
  }

  /** Send each member what is due for it. The failure of one is kept in its outbox. */
  *drain(transport: OutboxDelivery, clock: RuntimeClock): Operation<void> {
    for (const box of this.boxes.values()) {
      const waiting = box.length;
      yield* box.drain(transport, clock);
      this.sent += waiting - box.length;
    }
  }

  /** Whether a message was not tried yet. One that waits for a member who is away does not count. */
  get hasUntried(): boolean {
    return [...this.boxes.values()].some((box) => box.length > 0 && box.attempts === 0);
  }

  /** Why a member is not reached, or null while every one is. */
  get failure(): DeliveryFailure | null {
    for (const { failure, length } of this.boxes.values()) if (length > 0 && failure) return failure;
    return null;
  }

  /** When messages may be tried again (epoch ms). */
  *retryTimes(): Iterable<number> {
    for (const { retryAt } of this.boxes.values()) if (retryAt !== null) yield retryAt;
  }

  /** Drop what waits: the caller is about to queue it again. A member who is away is still tried no sooner. */
  clear(): void {
    for (const box of this.boxes.values()) box.clear();
  }

  /** The outboxes that still hold something, for an owner that goes on sending without the operation. */
  *unsent(): Iterable<DeliveryOutbox> {
    for (const box of this.boxes.values()) if (box.length > 0) yield box;
  }
}
