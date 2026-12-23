/**
 * One mailbox response stream: the component that answers one authorized `mbx` query with server-sent events.
 *
 * Its only input is its own Deck. The reader's demand, new mail and the end each arrive there as a packet, and
 * {@link MailboxStream.serveDo} is the one loop that reads them and writes the response. The mailbox director owns the
 * loop's scope and copies the mail of the stream's topics to it.
 */
import { call, type Operation } from "npm:effection@^3.6.0";
import { Deck } from "../../core/deck.ts";
import type { MbxTopicCursor } from "../../core/mailbox/mailbox-topics.ts";
import type { Mailboxer } from "../../db/mailbox/mailboxing.ts";
import { packetOrDue } from "../runtime/doing.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { mailboxTopicKey } from "./mailboxing.ts";

/** Shared encoder for SSE framing. */
const textEncoder = new TextEncoder();

/** Transport pull granularity; it does not restrict complete mailbox message size. */
const STREAM_CHUNK_BYTES = 65536;

/** How long a stream without new mail stays open, in milliseconds; the client then polls again. */
export const MAILBOX_STREAM_IDLE_MS = 60_000;

/** The SSE reconnect hint, in milliseconds. */
const STREAM_RETRY_HINT_MS = 5_000;

/** The reader wants bytes, mail was stored for one of the topics, or the response is over. */
export interface StreamPacket {
  readonly kind: "demanded" | "mail" | "closed";
}

/** What a stream serves, and from where. */
export interface MailboxStreamSource {
  /** Borrowed provider store. */
  readonly mailboxer: Mailboxer;
  readonly clock: RuntimeClock;
  /** AID whose mailbox is read. */
  readonly pre: string;
  /** Next wanted insertion ordinal of each topic; the stream owns it and moves it on. */
  readonly cursors: MbxTopicCursor;
}

/** A demand-driven response in 64 KiB chunks. Nothing is read from the store before its reader asks. */
export class MailboxStream {
  /** The stream's only input, read by {@link serveDo} alone. */
  readonly input: Deck<StreamPacket> = new Deck();
  /** The response body. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Keys of the topics it serves. */
  readonly topics: ReadonlySet<string>;
  private response!: ReadableStreamDefaultController<Uint8Array>;
  private readonly ending = Promise.withResolvers<void>();
  /** The response was completed, failed or cancelled, so nothing may be written to it. */
  private isOver = false;
  /** What is still to be sent of the event being written. */
  private parts: Uint8Array[] = [textEncoder.encode(`retry: ${STREAM_RETRY_HINT_MS}\n\n`)];
  private offset = 0;
  private idleAt: number;

  constructor(private readonly source: MailboxStreamSource) {
    this.topics = new Set(Object.keys(source.cursors).map((topic) => mailboxTopicKey(source.pre, topic)));
    this.idleAt = source.clock.now() + MAILBOX_STREAM_IDLE_MS;
    this.readable = new ReadableStream<Uint8Array>({
      start: (response) => {
        this.response = response;
      },
      pull: () => {
        this.input.append({ kind: "demanded" });
      },
      cancel: () => {
        this.isOver = true;
        this.input.append({ kind: "closed" });
        return this.ending.promise;
      },
    }, { highWaterMark: 0 });
  }

  /** Return once the stream is over and reads its store no more. */
  ended(): Operation<void> {
    return call(() => this.ending.promise);
  }

  /**
   * Write one chunk for each demand, sleeping while there is no mail, until {@link MAILBOX_STREAM_IDLE_MS} pass without
   * any or the response is closed. A failure of the store is given to the reader.
   */
  *serveDo(): Operation<void> {
    const { clock } = this.source;
    let isWanted = false;
    try {
      while (true) {
        while (!this.input.empty) {
          const { kind } = this.input.pull()!;
          if (kind === "closed") return;
          if (kind === "demanded") isWanted = true;
        }
        const chunk = isWanted ? this.nextChunk() : null;
        if (chunk) {
          // Another read that already waits asks again while the chunk is handed over.
          isWanted = false;
          this.response.enqueue(chunk);
        } else if (isWanted && clock.now() >= this.idleAt) {
          return;
        }
        yield* packetOrDue(clock, [this.input], isWanted ? this.idleAt : null);
      }
    } catch (error) {
      this.fail(error);
    } finally {
      this.end();
    }
  }

  /** Complete the response, also for a reader that still holds it, and tell who waits for that. */
  end(): void {
    if (!this.isOver) this.response.close();
    this.isOver = true;
    this.ending.resolve();
  }

  /** Give the reader what went wrong instead of an end that looks complete. */
  private fail(error: unknown): void {
    if (!this.isOver) this.response.error(error);
    this.isOver = true;
  }

  /** The next bytes to send, from the event being written or else from the next stored item; null without mail. */
  private nextChunk(): Uint8Array | null {
    if (this.parts.length === 0) this.parts = this.nextEvent();
    if (this.parts.length === 0) return null;
    const part = this.parts[0], end = Math.min(part.length, this.offset + STREAM_CHUNK_BYTES);
    const chunk = part.slice(this.offset, end);
    this.offset = end;
    if (end === part.length) {
      this.parts.shift();
      this.offset = 0;
    }
    return chunk;
  }

  /** The parts of the event of one stored item, whose store iterator is released before the reader is waited for. */
  private nextEvent(): Uint8Array[] {
    const { mailboxer, clock, pre, cursors } = this.source;
    for (const [topic, start] of Object.entries(cursors)) {
      for (const [idx, , msg] of mailboxer.cloneTopicIter(mailboxTopicKey(pre, topic), start)) {
        cursors[topic] = idx + 1;
        this.idleAt = clock.now() + MAILBOX_STREAM_IDLE_MS;
        const header = `id: ${idx}\nevent: ${topic}\nretry: ${STREAM_RETRY_HINT_MS}\ndata: `;
        return [textEncoder.encode(header), msg, textEncoder.encode("\n\n")];
      }
    }
    return [];
  }
}
