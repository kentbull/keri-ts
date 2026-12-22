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
import { run } from "npm:effection@^3.6.0";
import { Deck } from "../../core/deck.ts";
import { ValidationError } from "../../core/errors.ts";
import type { MbxTopicCursor } from "../../core/mailbox/mailbox-topics.ts";
import type { Fact, PacketPort, WorkPacket } from "../../core/packets.ts";
import type { Mailboxer } from "../../db/mailbox/mailboxing.ts";
import type { Habery } from "../identity/habbing.ts";
import { packetOrDue } from "../runtime/doing.ts";
import { type RuntimeClock, systemClock } from "../runtime/runtime-clock.ts";
import { mailboxQueryTopics, mailboxTopicKey, updateMailboxRemoteCursor } from "./mailboxing.ts";

/** Shared encoder for SSE mailbox stream framing. */
const textEncoder = new TextEncoder();
/** Transport pull granularity; it does not restrict complete mailbox message size. */
const STREAM_CHUNK_BYTES = 65536;

/** How long a stream without new mail stays open, in milliseconds; the client then polls again. */
export const MAILBOX_STREAM_IDLE_MS = 60_000;

/** The SSE reconnect hint, in milliseconds. */
const STREAM_RETRY_HINT_MS = 5_000;

/** What a stream's own Deck carries: mail was stored for one of its topics, or its response was closed. */
interface StreamPacket {
  kind: "mail" | "closed";
}

/** One open response stream. */
interface MailboxStream {
  /** Keys of the topics it serves. */
  readonly topics: ReadonlySet<string>;
  /** Its input, read by the stream alone. */
  readonly input: Deck<StreamPacket>;
}

/** What a director is composed of besides its Habery. */
export interface MailboxDirectorOptions {
  /** Borrowed provider mailbox store; without it the director serves no stored mail. */
  mailboxer?: Mailboxer;
  /** Topics registered from the start. */
  topics?: readonly string[];
  /** The poller's input, told when the topics change. */
  poller?: PacketPort<WorkPacket>;
  /** The runtime's clock, which limits idle streams. */
  clock?: RuntimeClock;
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
  /** Input for the facts of stored mail: each open stream of the topic gets it on its own Deck. */
  readonly mail: PacketPort<Fact> = { append: (fact) => this.deliverMail(fact) };
  private readonly streams = new Set<MailboxStream>();
  private readonly clock: RuntimeClock;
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
   * @param options What it borrows; no store is opened.
   */
  constructor(hby: Habery, { mailboxer, topics = [], poller, clock = systemClock }: MailboxDirectorOptions = {}) {
    this.hby = hby;
    this.mailboxer = mailboxer ?? null;
    this.topics = new Set(topics);
    this.poller = poller;
    this.clock = clock;
  }

  /** Tell the open streams of one topic that mail was stored for it. */
  private deliverMail(fact: Fact): number {
    if (fact.kind !== "mailStored") return 0;
    let told = 0;
    for (const { topics, input } of this.streams) if (topics.has(fact.topic)) told = input.append({ kind: "mail" });
    return told;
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
   * Return a server-sent-event stream over mailbox topics until {@link MAILBOX_STREAM_IDLE_MS} pass without mail,
   * or until its reader or the director closes it.
   *
   * SSE policy:
   * - emit one initial `retry:` hint
   * - stream ordered mailbox payloads as `id/event/data`
   * - sleep on the stream's own Deck for new mail; close when the idle time ends without any
   *
   * New mail reaches an open stream through the runtime's fact router, so a host that runs no workers serves what is
   * stored and then waits out the idle time.
   *
   * @param pre AID whose mailbox or accepted state is addressed.
   * @param topicCursor Next wanted insertion ordinal for each requested topic; copied before streaming.
   * @returns Demand-driven response in 64 KiB chunks, tracked until EOF, cancellation or director close. Database
   *   iterators close before awaiting HTTP demand.
   * @throws ValidationError for a malformed cursor, which a remote query may carry.
   */
  streamMailbox(pre: string, topicCursor: MbxTopicCursor): ReadableStream<Uint8Array> {
    if (this.closed) throw new Error("Mailbox stream is closed");
    const cursors = this.cursor(pre, topicCursor), clock = this.clock;
    const topics = new Set(Object.keys(cursors).map((topic) => mailboxTopicKey(pre, topic)));
    const entry: MailboxStream = { topics, input: new Deck<StreamPacket>() };
    let closed = false;
    let stream: ReadableStreamDefaultController<Uint8Array>;
    let retry = true;
    let parts: Uint8Array[] = [];
    let offset = 0;
    let idleAt = clock.now() + MAILBOX_STREAM_IDLE_MS;
    let pending: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    /** Closing wakes a pending pull before its database owner is released. */
    const stop = () => {
      if (closed) return;
      closed = true;
      this.streams.delete(entry);
      entry.input.append({ kind: "closed" });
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
            controller.enqueue(textEncoder.encode(`retry: ${STREAM_RETRY_HINT_MS}\n\n`));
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
            // Emptied before the look, with nothing between them that suspends, so mail stored later is not missed.
            entry.input.clear();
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
                textEncoder.encode(`id: ${item.idx}\nevent: ${topic}\nretry: ${STREAM_RETRY_HINT_MS}\ndata: `),
                item.msg,
                textEncoder.encode("\n\n"),
              ];
              cursors[topic] = item.idx + 1;
              idleAt = clock.now() + MAILBOX_STREAM_IDLE_MS;
              break;
            }
            if (parts.length) continue;
            if (clock.now() >= idleAt) {
              stop();
              controller.close();
              return;
            }
            await run(() => packetOrDue(clock, [entry.input], idleAt));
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
    this.streams.add(entry);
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
