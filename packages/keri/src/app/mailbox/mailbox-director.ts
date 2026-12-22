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
import { type Operation, spawn } from "npm:effection@^3.6.0";
import { Deck } from "../../core/deck.ts";
import { ValidationError } from "../../core/errors.ts";
import type { MbxTopicCursor } from "../../core/mailbox/mailbox-topics.ts";
import type { Fact, PacketPort, WorkPacket } from "../../core/packets.ts";
import type { Mailboxer } from "../../db/mailbox/mailboxing.ts";
import type { Habery } from "../identity/habbing.ts";
import { type RuntimeClock, systemClock } from "../runtime/runtime-clock.ts";
import { MailboxStream } from "./mailbox-stream.ts";
import { mailboxQueryTopics, mailboxTopicKey, updateMailboxRemoteCursor } from "./mailboxing.ts";

/** Mail was stored, or a response stream was opened and wants serving. */
type DirectorPacket = Fact | { readonly kind: "opened"; readonly stream: MailboxStream };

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
  /** The director's input for the facts of stored mail and its new streams, read by {@link mailDo} alone. */
  readonly mail: Deck<DirectorPacket> = new Deck();
  /** The open streams; each has its own Deck. */
  private readonly streams = new Set<MailboxStream>();
  private readonly clock: RuntimeClock;
  /** Told when the topics to poll for change. */
  private readonly poller: PacketPort<WorkPacket> | undefined;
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

  /**
   * Serve the response streams and copy each fact of stored mail to the streams of its topic. The runtime runs it for
   * as long as it is open, so every stream lives and ends inside the runtime's scope.
   */
  *mailDo(): Operation<void> {
    try {
      while (true) {
        yield* this.mail.nonEmpty();
        const packet = this.mail.pull()!;
        if (packet.kind === "opened") yield* spawn(() => this.serve(packet.stream));
        if (packet.kind === "mailStored") this.copyToStreams(packet.topic);
      }
    } finally {
      this.closed = true;
      // Streams this loop did not come to serve; the others ended with their own loop.
      for (const stream of this.streams) stream.end();
      this.streams.clear();
    }
  }

  /** Run one stream to its end. */
  private *serve(stream: MailboxStream): Operation<void> {
    try {
      yield* stream.serveDo();
    } finally {
      this.streams.delete(stream);
    }
  }

  /** Tell the open streams of one topic that mail was stored for it. */
  private copyToStreams(topic: string): void {
    for (const { topics, input } of this.streams) if (topics.has(topic)) input.append({ kind: "mail" });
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

  /** End every response stream and return once none reads the store, which may then close. */
  *close(): Operation<void> {
    this.closed = true;
    const open = [...this.streams];
    for (const { input } of open) input.append({ kind: "closed" });
    for (const stream of open) yield* stream.ended();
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
   * Open a server-sent-event stream over mailbox topics. It lasts until a minute passes without mail, or until its
   * reader or the director closes it.
   *
   * SSE policy:
   * - emit one initial `retry:` hint
   * - stream ordered mailbox payloads as `id/event/data`
   * - sleep on the stream's own Deck for new mail; close when the idle time ends without any
   *
   * @param pre AID whose mailbox or accepted state is addressed.
   * @param topicCursor Next wanted insertion ordinal for each requested topic; copied before streaming.
   * @returns Demand-driven response in 64 KiB chunks, served by {@link mailDo}.
   * @throws ValidationError for a malformed cursor, which a remote query may carry.
   */
  streamMailbox(pre: string, topicCursor: MbxTopicCursor): ReadableStream<Uint8Array> {
    if (this.closed) throw new Error("Mailbox stream is closed");
    const cursors = this.cursor(pre, topicCursor);
    const stream = new MailboxStream({ mailboxer: this.requireMailboxer(), clock: this.clock, pre, cursors });
    this.streams.add(stream);
    this.mail.append({ kind: "opened", stream });
    return stream.readable;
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
