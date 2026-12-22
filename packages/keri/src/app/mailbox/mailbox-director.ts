/**
 * Runtime-composed mailbox publication, query, and stream coordination.
 *
 * KERIpy correspondence:
 * - gathers responsibilities that KERIpy spreads across `Mailboxer`,
 *   mailbox iterables, and indirect-mode query handling
 *
 * Boundary rule:
 * - this module is mailbox storage/query infrastructure, not the general
 *   responder path
 * - non-`stream` cue delivery such as `reply`, `replay`, `receipt`, and
 *   `witness` belongs in `Respondant`
 *
 * Current `keri-ts` difference:
 * - one runtime host receives an explicit mailbox sidecar instead of
 *   discovering mailbox storage through `Habery`
 */
import { ValidationError } from "../../core/errors.ts";
import type { MbxTopicCursor } from "../../core/mailbox/mailbox-topics.ts";
import type { PacketPort, WorkPacket } from "../../core/packets.ts";
import type { Mailboxer } from "../../db/mailbox/mailboxing.ts";
import type { Habery } from "../identity/habbing.ts";
import { mailboxQueryTopics, mailboxTopicKey, updateMailboxRemoteCursor } from "./mailboxing.ts";

/** Shared encoder for SSE mailbox stream framing. */
const textEncoder = new TextEncoder();
/** Transport pull granularity; it does not restrict complete mailbox message size. */
const STREAM_CHUNK_BYTES = 65536;

/**
 * Provider SSE response timing; these settings do not control remote poll consumers.
 */
interface MailboxStreamOptions {
  /**
   * SSE reconnect hint in milliseconds; default 5000, zero allowed.
   */
  retryMs?: number;
  /**
   * Native timer interval for new local rows; default 50 milliseconds, strictly positive.
   */
  pollIntervalMs?: number;
  /**
   * Direct-stream idle expiry in milliseconds; default 2000, null disables expiry.
   */
  idleTimeoutMs?: number | null;
}

/**
 * Mailbox topic director for one runtime host.
 *
 * Responsibilities:
 * - open the mailbox stream that answers an authorized `mbx` query
 * - expose ordered topic iteration backed by the dedicated `Mailboxer` and
 *   durable remote cursor state in `tops.`
 * - publish only explicitly forwarded mailbox payloads such as authorized
 *   `/fwd` deliveries
 *
 * Non-responsibilities:
 * - do not absorb generic non-`stream` cue emissions as implicit local mailbox
 *   side effects
 * - do not replace `Respondant` / `Poster` endpoint delivery
 *
 * KERIpy correspondence:
 * - coordinates the storage/query slice around `Mailboxer` and
 *   `MailboxIterable`
 */
export class MailboxDirector {
  /**
   * Borrowed local identities and accepted-state stores.
   */
  readonly hby: Habery;
  /**
   * Borrowed provider mailbox store, or null when this host cannot serve stored messages.
   */
  readonly mailboxer: Mailboxer | null;
  /**
   * Registered protocol topics, copied from construction input and extended by registerTopic.
   */
  private readonly topics: Set<string>;
  /** Told when the topics to poll for change. */
  private readonly poller: PacketPort<WorkPacket> | undefined;
  /**
   * Live response finalizers joined before the provider store can close.
   */
  private readonly streamCleanups = new Set<() => Promise<void>>();
  /**
   * Terminal stream admission state.
   */
  private closed = false;

  /**
   * Compose provider publication and request-owned stream tracking.
   * Absent mailboxer disables storage/serving; topic registration remains available.
   *
   * @param hby Borrowed local identities and accepted-state stores.
   * @param options Optional borrowed mailbox store, initial topics and the input of the poller to tell of a change; no store is opened.
   */
  constructor(
    hby: Habery,
    {
      mailboxer,
      topics = [],
      poller,
    }: {
      mailboxer?: Mailboxer;
      topics?: readonly string[];
      poller?: PacketPort<WorkPacket>;
    } = {},
  ) {
    this.hby = hby;
    this.mailboxer = mailboxer ?? null;
    this.topics = new Set(topics);
    this.poller = poller;
  }

  /**
   * Register one mailbox topic this runtime should poll/stream.
   *
   * @param topic Protocol mailbox topic; leading slash is normalized where required.
   */
  registerTopic(topic: string): void {
    if (topic.length === 0 || this.topics.has(topic)) return;
    this.topics.add(topic);
    this.poller?.append({ kind: "topics" });
  }

  /** Replace the mailbox topics this runtime polls and streams, as a command that waits for one kind of message does. */
  setTopics(topics: readonly string[]): void {
    this.topics.clear();
    for (const topic of topics) if (topic.length > 0) this.topics.add(topic);
    this.poller?.append({ kind: "topics" });
  }

  /**
   * Snapshot the currently configured mailbox topic set.
   *
   * @returns Independent array snapshot of the configured topic set.
   */
  registeredTopics(): string[] {
    return [...this.topics];
  }

  /** Stop every request-owned mailbox stream before its backing store closes. */
  async close(): Promise<void> {
    this.closed = true;
    const outcomes = await Promise.allSettled(
      [...this.streamCleanups].map((cleanup) => Promise.resolve().then(cleanup)),
    );
    const failures = outcomes.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, "Mailbox stream cleanup failed");
  }

  /**
   * Validate exact cursor ordinals before copying the caller's query positions.
   *
   * @param pre AID whose mailbox or accepted state is addressed.
   * @param topics Topic-to-next-wanted ordinal map; each value must be a nonnegative safe integer.
   * @returns A copied cursor map owned by this response.
   * @throws ValidationError for malformed prefix/map/ordinals.
   */
  private cursor(pre: string, topics: MbxTopicCursor): MbxTopicCursor {
    if (typeof pre !== "string" || !topics || typeof topics !== "object" || Array.isArray(topics)) {
      throw new ValidationError("Invalid mailbox topic metadata");
    }
    for (const topic in topics) {
      if (!Object.hasOwn(topics, topic)) continue;
      if (!Number.isSafeInteger(topics[topic]) || topics[topic] < 0) {
        throw new ValidationError("Invalid mailbox topic cursor");
      }
    }
    return { ...topics };
  }

  /**
   * Persist one outbound mailbox payload under the ordered topic bucket for
   * `pre/topic`.
   *
   * The returned index is the newly assigned mailbox event id for that topic.
   *
   * @param pre AID whose mailbox or accepted state is addressed.
   * @param topic Protocol mailbox topic; leading slash is normalized where required.
   * @param msg Complete already-authorized wire message to persist under this recipient/topic.
   * @returns Assigned mailbox index; persistence is not remote consumption.
   */
  publish(pre: string, topic: string, msg: Uint8Array): number {
    const idx = this.lastIndex(pre, topic) + 1;
    this.requireMailboxer().storeMsg(mailboxTopicKey(pre, topic), msg);
    return idx;
  }

  /**
   * Return the latest stored publication index for one topic, or `-1`.
   *
   * @param pre AID whose mailbox or accepted state is addressed.
   * @param topic Protocol mailbox topic; leading slash is normalized where required.
   * @returns Latest stored insertion ordinal, or -1 for an empty topic.
   */
  lastIndex(pre: string, topic: string): number {
    const count = this.requireMailboxer().tpcs.cntOn(
      mailboxTopicKey(pre, topic),
    );
    return count > 0 ? count - 1 : -1;
  }

  /**
   * Return ordered topic payloads starting at the provided insertion index.
   *
   * The returned index is the mailbox event id that should be reflected in the
   * SSE `id:` field for the emitted message.
   *
   * @param pre AID whose mailbox or accepted state is addressed.
   * @param topic Protocol mailbox topic; leading slash is normalized where required.
   * @param from Inclusive insertion ordinal; default zero.
   * @returns Synchronous iterator of ordinal/message pairs in storage order.
   */
  *topicIter(
    pre: string,
    topic: string,
    from = 0,
  ): Generator<{ idx: number; msg: Uint8Array }> {
    for (
      const [idx, , msg] of this.requireMailboxer().cloneTopicIter(
        mailboxTopicKey(pre, topic),
        from,
      )
    ) {
      yield { idx, msg };
    }
  }

  /**
   * Return a server-sent-event stream over mailbox topics until the idle window
   * expires, or until its reader or the director closes it when no window is set. The answer to an
   * authorized `mbx` query has none, like KERIpy's `QryRpyMailboxIterable`.
   *
   * SSE policy:
   * - emit one initial `retry:` hint
   * - stream ordered mailbox payloads as `id/event/data`
   * - close once the idle window expires without new mailbox traffic
   *
   * @param pre AID whose mailbox or accepted state is addressed.
   * @param topicCursor Next wanted insertion ordinal for each requested topic; copied before streaming.
   * @param options SSE retry hint, local polling interval and optional idle expiry.
   * @returns Demand-driven response in 64 KiB chunks, tracked until EOF, cancellation or director close. Database
   *   iterators close before awaiting HTTP demand.
   * @throws ValidationError for a malformed cursor, which a remote query may carry.
   */
  streamMailbox(
    pre: string,
    topicCursor: MbxTopicCursor,
    options: MailboxStreamOptions = {},
  ): ReadableStream<Uint8Array> {
    if (this.closed) throw new Error("Mailbox stream is closed");
    const cursors = this.cursor(pre, topicCursor);
    const { retryMs = 5000, pollIntervalMs = 50, idleTimeoutMs = 2000 } = options;
    for (const value of [retryMs, pollIntervalMs, idleTimeoutMs]) {
      if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
        throw new RangeError("Invalid mailbox stream timing");
      }
    }
    if (pollIntervalMs < 1) throw new RangeError("Mailbox poll interval must be positive");
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    let stream: ReadableStreamDefaultController<Uint8Array>;
    let retry = true;
    let parts: Uint8Array[] = [];
    let offset = 0;
    let idleSince: number | undefined;
    let pending: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    /** Closing wakes a pending pull before its database owner is released. */
    const stop = () => {
      if (closed) return;
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      wake?.();
      parts = [];
    };
    /** Remove this direct stream from shutdown tracking after its pending pull settles. */
    const finish = () => {
      this.streamCleanups.delete(close);
    };
    /** Wake and join the pending pull once before forgetting this response owner. */
    const cleanup = (): Promise<void> => {
      stop();
      return closing ??= Promise.resolve(pending).finally(finish);
    };
    /** Runtime shutdown completes the response even when its consumer still holds a reader. */
    const close = (): Promise<void> => {
      if (!closed) {
        stop();
        stream.close();
      }
      return cleanup();
    };
    const readable = new ReadableStream<Uint8Array>({
      /**
       * Bind the Web stream controller before response demand begins.
       *
       * @param controller Web response controller retained for later pulls/shutdown.
       */
      start(controller) {
        stream = controller;
      },
      pull: async (controller) => {
        let finished!: () => void;
        pending = new Promise<void>((resolve) => {
          finished = resolve;
        });
        try {
          if (retry) {
            retry = false;
            controller.enqueue(textEncoder.encode(`retry: ${retryMs}\n\n`));
            return;
          }
          while (!closed) {
            if (parts.length) {
              const part = parts[0];
              const end = Math.min(part.length, offset + STREAM_CHUNK_BYTES);
              controller.enqueue(part.slice(offset, end));
              offset = end;
              if (offset === part.length) {
                parts.shift();
                offset = 0;
              }
              return;
            }
            for (const [topic, start] of Object.entries(cursors)) {
              // Take one stored item, then release the LMDB iterator before suspending on HTTP demand.
              const items = this.topicIter(pre, topic, start);
              let item: { idx: number; msg: Uint8Array } | undefined;
              try {
                item = items.next().value;
              } finally {
                items.return(undefined);
              }
              if (!item) continue;
              parts = [
                textEncoder.encode(`id: ${item.idx}\nevent: ${topic}\nretry: ${retryMs}\ndata: `),
                item.msg,
                textEncoder.encode("\n\n"),
              ];
              cursors[topic] = item.idx + 1;
              idleSince = undefined;
              break;
            }
            if (parts.length) continue;
            idleSince ??= Date.now();
            if (idleTimeoutMs !== null && Date.now() - idleSince >= idleTimeoutMs) {
              stop();
              controller.close();
              return;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
              timer = setTimeout(resolve, pollIntervalMs);
            });
            wake = undefined;
            timer = undefined;
          }
        } catch (error) {
          if (!closed) {
            stop();
            controller.error(error);
          }
        } finally {
          finished();
          pending = undefined;
          if (closed) finish();
        }
      },
      cancel: cleanup,
    }, { highWaterMark: 0 });
    this.streamCleanups.add(close);
    return readable;
  }

  /**
   * Build the next `mbx` query cursor map for one `(pre, witness)` pair.
   *
   * Stored cursor rows track the last seen index, while the wire query asks for
   * the next wanted index.
   *
   * @param pre AID whose mailbox or accepted state is addressed.
   * @param witness Remote mailbox/witness endpoint AID, not the local signer.
   * @returns Next-wanted ordinals (last consumed + 1, or zero) for registered topics.
   */
  remoteQueryCursor(pre: string, witness: string): Record<string, number> {
    return mailboxQueryTopics(this.hby, pre, witness, this.topics);
  }

  /**
   * Persist one consumed remote mailbox index for one `(pre, witness, topic)`.
   *
   * @param pre AID whose mailbox or accepted state is addressed.
   * @param witness Remote endpoint AID.
   * @param topic Protocol mailbox topic; leading slash is normalized where required.
   * @param idx Last successfully consumed insertion ordinal, not the next requested ordinal.
   */
  updateRemoteCursor(
    pre: string,
    witness: string,
    topic: string,
    idx: number,
  ): void {
    updateMailboxRemoteCursor(this.hby, pre, witness, topic, idx);
  }

  /**
   * Require provider mailbox storage for publication or mailbox serving.
   *
   * @returns Borrowed provider store.
   * @throws ValidationError when storage is absent.
   */
  private requireMailboxer(): Mailboxer {
    if (!this.mailboxer) {
      throw new ValidationError(
        "Provider mailbox storage is unavailable for this runtime.",
      );
    }
    return this.mailboxer;
  }
}
