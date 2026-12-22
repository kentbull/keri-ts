/** Concrete TCP connections and pull-driven writers. A connection is always read while it is written. */
import { type CesrFrame, framePayload } from "cesr-ts";
import { createConnection, type Socket } from "node:net";
import { call, type Operation, race, resource, spawn } from "npm:effection@^3.6.0";
import { Deck } from "../../core/deck.ts";
import { ValidationError } from "../../core/errors.ts";
import { abortable, rethrowCleanupFailure, throwOnAbort } from "../runtime/abortable.ts";
import { packetOrDue } from "../runtime/doing.ts";
import { type RuntimeClock, type RuntimeTimer } from "../runtime/runtime-clock.ts";
import { waitOnClock } from "../runtime/workflow-contract.ts";
import { NETWORK_ATTEMPT_LIMIT_MS } from "./attempt.ts";
import { chunkBytes } from "./byte-source.ts";
import { socketBytes } from "./socket-source.ts";
import { TransportError } from "./transport-error.ts";

/**
 * How long the peer must have sent nothing before output ends, unless a receipt is expected and nothing came yet.
 *
 * KERIpy witnesses on hio 0.7 discard input they have not parsed when they see the end of our output, so it may not
 * follow the last byte at once. Nothing confirms that they parsed it; this is the time they are given. It equals the
 * idle time hio defines for its own TCP server (`Server.Tymeout`).
 */
export const TCP_QUIET_LIMIT_MS = 1_000;

/** Actual connection/write choices, without a parser or receive callback. */
export interface TcpSendOptions {
  /** Serializer chunk size; default 64 KiB. */
  maxChunkBytes?: number;
  /** Connection acquisition deadline; default 30 seconds. */
  connectTimeoutMs?: number;
  /** How long the peer may read nothing of one chunk; default 30 seconds. Each chunk starts the time again. */
  stallTimeoutMs?: number;
  /**
   * How long the peer may send nothing while its receipt, and then its close, is waited for; default 30 seconds. Each
   * received chunk starts the time again. It also limits the cleanup of the source after its last chunk.
   */
  drainTimeoutMs?: number;
  /**
   * Optional upstream cancellation; abort stops source/output and joins the owned connection.
   */
  signal?: AbortSignal;
}

/** Producer observes abort and joins cleanup on return. */
export type TcpSourceFactory = (signal: AbortSignal) => AsyncIterable<Uint8Array> | Promise<AsyncIterable<Uint8Array>>;

/** What the reader of a connection tells its writer. */
export type TcpReadPacket =
  /** It waits for the peer again after it worked on a chunk. */
  | { kind: "progress" }
  /** The expected receipt was processed. */
  | { kind: "receipt" }
  /** The peer ended its output. */
  | { kind: "eof" };

/** What the reader of a connection does now. */
export interface TcpReading {
  /** It waits for the peer, or works on what it took. */
  state: "waiting" | "working";
  /** Epoch milliseconds, on the runtime clock, since when. */
  since: number;
  /** The peer has sent something on this connection. */
  hasReceived: boolean;
}

/** How long a connection may stay as it is while its writer waits, in milliseconds. */
interface SilenceLimits {
  /** Without a first byte from the peer. */
  firstMs: number;
  /** Without a further byte from the peer. */
  nextMs: number;
  /** While the reader works on one chunk. */
  workMs: number;
}

/** A borrowed real connection. Its owner joins close after application children stop. */
export interface TcpConnection {
  /**
   * Paused binary socket with allowHalfOpen; the borrower must read it, through {@link receivedTcpBytes}.
   */
  readonly socket: Socket;
  /**
   * Settles on native socket close; does not itself imply successful transmission.
   */
  readonly closed: Promise<void>;
  /**
   * Combined caller/connection cancellation, including the originating connection failure.
   */
  readonly signal: AbortSignal;
  /** Kept by {@link receivedTcpBytes}; the writer ends its output by it. */
  reading: TcpReading;
  /** The reader's packets to the writer. */
  readonly reads: Deck<TcpReadPacket>;
  /**
   * Stop both directions immediately, retaining the originating failure.
   *
   * @param reason Optional failure/cancellation reason retained by the connection signal.
   */
  close(reason?: unknown): void;
}

/**
 * Validate actual chunk sizes and deadlines before acquiring a socket.
 *
 * @param value Requested byte count or duration.
 * @param name Option name used in the validation error.
 * @returns The unchanged validated value.
 * @throws RangeError for nonpositive or unsafe integers.
 */
function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

/**
 * Open a socket and lend it to application-owned receive/transmit operations.
 * This resource does not parse incoming data. Its scope destroys the socket and
 * joins native close after child operations stop. Receive EOF can leave output
 * open; the borrower must complete or cancel both directions before releasing it.
 *
 * @param url TCP endpoint with an explicit port in the range 1–65535.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param options Connection timeout in milliseconds and optional upstream cancellation; default timeout is 30000.
 * @returns A paused half-open-capable connection borrowed until the enclosing scope ends.
 * @throws URL/option validation failures precede connection acquisition; connection errors retain their causes as TransportError.
 */
export function openTcpConnection(
  url: string,
  clock: RuntimeClock,
  options: Pick<TcpSendOptions, "connectTimeoutMs" | "signal"> = {},
): Operation<TcpConnection> {
  return resource<TcpConnection>(function*(provide) {
    const parsed = new URL(url), port = Number(parsed.port);
    if (parsed.protocol !== "tcp:" || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ValidationError(`TCP output requires tcp: with a valid port: ${url}`);
    }
    const timeout = positive(options.connectTimeoutMs ?? NETWORK_ATTEMPT_LIMIT_MS, "connectTimeoutMs");
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    signal.throwIfAborted();
    const socket = createConnection({ host: parsed.hostname, port, allowHalfOpen: true });
    socket.pause();
    const closed = new Promise<void>((resolve) => socket.once("close", resolve));
    /** Cancellation destroys the handle; the enclosing resource joins native close. */
    const destroy = () => socket.destroy();
    /**
     * Stop both directions with the original owner failure or cancellation.
     * @param reason Failure to expose through the connection signal; omitted for ordinary teardown.
     */
    const close = (reason?: unknown) => {
      controller.abort(reason);
      socket.destroy();
    };
    /** Detect premature directional closure even when no parser currently holds the readable side. */
    const disconnected = () => {
      if (!socket.writableFinished) close(new TransportError(`TCP ${url} closed before output completed`));
      else if (!socket.readableEnded) close(new TransportError(`TCP ${url} closed before receive EOF`));
    };
    /**
     * Classify a native socket error at its actual connection boundary.
     * @param cause Native socket failure retained as the TransportError cause.
     */
    const failed = (cause: Error) => close(new TransportError(`TCP connection to ${url} failed`, { cause }));
    socket.on("error", failed);
    socket.on("close", disconnected);
    signal.addEventListener("abort", destroy, { once: true });
    let timer: RuntimeTimer | undefined;
    try {
      yield* abortable(async (signal) => {
        timer = clock.setTimeout(() => close(new TransportError(`TCP connect deadline exceeded for ${url}`)), timeout);
        try {
          await interrupted(new Promise<void>((resolve) => socket.once("connect", resolve)), signal);
        } finally {
          clock.clearTimeout(timer);
          timer = undefined;
        }
      }, signal);
      const reading: TcpReading = { state: "waiting", since: clock.now(), hasReceived: false };
      yield* provide({ socket, closed, signal, reading, reads: new Deck<TcpReadPacket>(), close });
    } finally {
      close();
      yield* call(() => closed);
      signal.removeEventListener("abort", destroy);
      socket.off("error", failed);
      socket.off("close", disconnected);
    }
  });
}

/**
 * Send a resident value over the same concrete connection/source owner as streaming output.
 *
 * @param url TCP endpoint with an explicit port in the range 1–65535.
 * @param bytes Resident signed wire bytes; chunking copies each outgoing segment.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines.
 * @returns Completion once the bytes were handed over and the connection ended in order; never proof of acceptance.
 * @throws Source/serialization, transport, cancellation and cleanup errors propagate.
 */
export function sendCesrTcp(
  url: string,
  bytes: Uint8Array,
  clock: RuntimeClock,
  options: TcpSendOptions = {},
): Operation<void> {
  const cap = positive(options.maxChunkBytes ?? 65536, "maxChunkBytes");
  return streamCesrTcp(url, (signal) => chunkBytes(bytes, { signal, maxChunkBytes: cap }), clock, options);
}

/**
 * Send a source on a connection of its own, reading and discarding whatever the peer answers.
 * {@link sendCesrTcpSocket} says when the send ends and when it fails.
 *
 * @param url TCP endpoint with an explicit port in the range 1–65535.
 * @param source Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines.
 * @returns Completion once the bytes were handed over and the connection ended in order; never proof of acceptance.
 * @throws Source/serialization, transport, cancellation and cleanup errors propagate.
 */
export function streamCesrTcp(
  url: string,
  source: TcpSourceFactory,
  clock: RuntimeClock,
  options: TcpSendOptions = {},
): Operation<void> {
  return call(function*() {
    const connection = yield* openTcpConnection(url, clock, options);
    yield* spawn(() => discardReceived(connection, clock));
    yield* sendCesrTcpSocket(connection, source, clock, options);
  });
}

/**
 * The bytes the peer sends, read for the writer's benefit too: it learns whether the peer is quiet and when it ended.
 *
 * @param connection Borrowed connection with no other reader.
 * @param clock The clock the writer measures the peer's silence on.
 * @param signal Reader cancellation; abort destroys the socket and joins its close.
 */
export async function* receivedTcpBytes(
  connection: TcpConnection,
  clock: RuntimeClock,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of socketBytes(connection.socket, { signal })) {
    connection.reading = { state: "working", since: clock.now(), hasReceived: true };
    yield chunk;
    connection.reading = { state: "waiting", since: clock.now(), hasReceived: true };
    // Any packet makes the writer look at `reading` again, so one is enough however long the upload takes.
    if (connection.reads.empty) connection.reads.append({ kind: "progress" });
  }
  connection.reads.append({ kind: "eof" });
}

/** Read a connection whose answers nobody processes. A failure closes the connection, and its writer reports it. */
function discardReceived(connection: TcpConnection, clock: RuntimeClock): Operation<void> {
  return abortable(async (signal) => {
    try {
      const chunks = receivedTcpBytes(connection, clock, signal);
      while (!(await chunks.next()).done);
    } catch (error) {
      if (!signal.aborted) connection.close(error);
    }
  }, connection.signal);
}

/**
 * Borrow an already hydrated frame through serializer completion, without reparsing.
 *
 * @param url TCP endpoint with an explicit port in the range 1–65535.
 * @param frame Borrowed parsed frame; serialization preserves its body and attachments without reparsing.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines.
 * @returns Completion once the bytes were handed over and the connection ended in order; never proof of acceptance.
 * @throws Source/serialization, transport, cancellation and cleanup errors propagate.
 */
export function sendCesrTcpFrame(
  url: string,
  frame: CesrFrame,
  clock: RuntimeClock,
  options: TcpSendOptions = {},
): Operation<void> {
  const cap = positive(options.maxChunkBytes ?? 65536, "maxChunkBytes");
  return streamCesrTcp(
    url,
    async function*(signal) {
      for await (const chunk of framePayload(frame).open(signal)) {
        yield* chunkBytes(chunk, { signal, maxChunkBytes: cap });
      }
    },
    clock,
    options,
  );
}

/** Write options for a caller-owned socket; this operation never ends its writable half. */
export interface TcpSocketWriteOptions {
  /**
   * Optional caller cancellation; abort destroys this socket but its caller owns joining close.
   */
  signal?: AbortSignal;
  /**
   * How long one chunk may wait for the peer to make room for it, in milliseconds; without it, for ever. Each chunk
   * starts the time again, so it limits a peer that stopped reading and not the length of the output.
   */
  stallTimeoutMs?: number;
}

/** A write given up because the peer read nothing for the whole of `stallTimeoutMs`. */
export class TcpStallError extends TransportError {
  constructor(stallTimeoutMs: number) {
    super(`TCP peer read nothing for ${stallTimeoutMs} ms`);
    this.name = "TcpStallError";
  }
}

/**
 * Pull/write/drain one chunk at a time and join source cleanup before returning.
 *
 * @param socket Borrowed writable socket; this operation never calls end on successful completion.
 * @param factory Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param options Optional cancellation for this write/source lifetime, and how long the peer may read nothing.
 * @returns Local output completion after source cleanup; caller still owns final socket close.
 * @throws Source and write errors propagate; abort destroys the socket to interrupt pending output. A peer that stops
 *   reading is a {@link TcpStallError}, with the socket destroyed.
 */
export function writeCesrTcpSocket(
  socket: Socket,
  factory: TcpSourceFactory,
  clock: RuntimeClock,
  { signal, stallTimeoutMs }: TcpSocketWriteOptions = {},
): Operation<void> {
  const stallMs = stallTimeoutMs === undefined ? null : positive(stallTimeoutMs, "stallTimeoutMs");
  return abortable(async (owner) => {
    const stalled = new AbortController();
    const signal = AbortSignal.any([owner, stalled.signal]);
    /** Cancellation destroys the handle; the enclosing resource joins native close. */
    const destroy = () => socket.destroy();
    signal.addEventListener("abort", destroy, { once: true });
    try {
      const stall: StallLimit | undefined = stallMs === null ? undefined : {
        timeoutMs: stallMs,
        writing: stalled,
      };
      await writeBorrowedSource(socket, factory, signal, clock, { fail: destroy, stall });
    } finally {
      signal.removeEventListener("abort", destroy);
    }
  }, signal);
}

/** Limits of one send on a borrowed connection, and what the sender waits for before it ends its output. */
export interface TcpSocketSendOptions {
  /** See {@link TcpSendOptions.drainTimeoutMs}. */
  drainTimeoutMs?: number;
  /** See {@link TcpSendOptions.stallTimeoutMs}. */
  stallTimeoutMs?: number;
  /** A receipt is expected, and the reader appends a `receipt` packet for it. A peer that sends nothing fails the send. */
  expectsReceipt?: boolean;
}

/**
 * Write a source on a connection that is read concurrently, then end the connection in order.
 *
 * 1. Write everything.
 * 2. Keep output open until the peer has sent nothing for {@link TCP_QUIET_LIMIT_MS}, or ended its own output. When a
 *    receipt is expected, its processing ends this wait at once, and the first byte has `drainTimeoutMs` to come.
 * 3. End output, and wait for the peer to end its own.
 *
 * A receipt at the end of the answer may be complete only once the peer ends its output: KERIpy does not count its
 * attachments, so a parser cannot tell whether more follow. That is why step 2 does not insist on the receipt itself.
 *
 * A peer that never ends its output is left after `drainTimeoutMs` of silence, and the send still counts as handed
 * over. A reset or any other connection failure before that is a failed send.
 *
 * @param connection Borrowed connection; a sibling reads it to the end through {@link receivedTcpBytes}.
 * @param factory Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param options Drain and stall limits, 30000 milliseconds each by default, and whether a receipt is expected.
 * @returns Completion after the peer ended its output, or was given up waiting for. `connection.socket.readableEnded`
 *   tells which; the reader has more to process only when it ended.
 * @throws TransportError when the connection fails, or a receipt is expected and the peer sends nothing.
 */
export function sendCesrTcpSocket(
  connection: TcpConnection,
  factory: TcpSourceFactory,
  clock: RuntimeClock,
  options: TcpSocketSendOptions = {},
): Operation<void> {
  const drainMs = positive(options.drainTimeoutMs ?? NETWORK_ATTEMPT_LIMIT_MS, "drainTimeoutMs");
  const stallMs = positive(options.stallTimeoutMs ?? NETWORK_ATTEMPT_LIMIT_MS, "stallTimeoutMs");
  return call(function*() {
    yield* writeOutput(connection, factory, clock, drainMs, stallMs);
    yield* race([
      call(function*() {
        yield* untilAnswered(connection, clock, drainMs, options.expectsReceipt ?? false);
        yield* endInOrder(connection, clock, drainMs);
      }),
      throwOnAbort(connection.signal),
    ]);
    connection.signal.throwIfAborted();
  });
}

/** Write the whole source and join its cleanup, leaving output open. A failure closes the connection. */
function writeOutput(
  connection: TcpConnection,
  factory: TcpSourceFactory,
  clock: RuntimeClock,
  drainMs: number,
  stallMs: number,
): Operation<void> {
  return abortable(async (signal) => {
    let timer: RuntimeTimer | undefined;
    /** Interrupt a pending native write before its callback is joined. */
    const stop = () => connection.close(signal.reason);
    const stalled = new AbortController();
    /** A peer that stopped reading ends the attempt as any other connection failure. */
    const closeStalled = () => connection.close(stalled.signal.reason);
    stalled.signal.addEventListener("abort", closeStalled, { once: true });
    signal.addEventListener("abort", stop, { once: true });
    try {
      await writeBorrowedSource(connection.socket, factory, signal, clock, {
        fail: connection.close,
        /** The source has no more chunks; only its cleanup remains. */
        eof() {
          timer = clock.setTimeout(
            () => connection.close(new TransportError("TCP drain deadline exceeded")),
            drainMs,
          );
        },
        stall: { timeoutMs: stallMs, writing: stalled },
      });
      signal.throwIfAborted();
    } finally {
      if (signal.aborted) connection.close(signal.reason);
      if (timer !== undefined) clock.clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }, connection.signal);
}

/** Keep output open until the receipt was processed, the peer is quiet, or the peer ended its own output. */
function* untilAnswered(
  connection: TcpConnection,
  clock: RuntimeClock,
  drainMs: number,
  expectsReceipt: boolean,
): Operation<void> {
  const packet = yield* readOrSilence(connection, clock, {
    firstMs: expectsReceipt ? drainMs : TCP_QUIET_LIMIT_MS,
    nextMs: TCP_QUIET_LIMIT_MS,
    workMs: drainMs,
  });
  const isUnanswered = packet === null && !connection.reading.hasReceived;
  if (expectsReceipt && isUnanswered) throw new TransportError(`TCP peer sent no receipt within ${drainMs} ms`);
}

/** End output and wait for the peer to do the same, or until it has been silent for `drainMs`. */
function* endInOrder(connection: TcpConnection, clock: RuntimeClock, drainMs: number): Operation<void> {
  const { socket } = connection;
  socket.end();
  while (!socket.readableEnded) {
    const packet = yield* readOrSilence(connection, clock, { firstMs: drainMs, nextMs: drainMs, workMs: drainMs });
    const isAbandoned = packet === null;
    if (isAbandoned) break;
  }
  // Both directions ended: the socket closes by itself.
  if (socket.readableEnded) yield* race([call(() => connection.closed), waitOnClock(clock, drainMs)]);
  if (!socket.writableFinished) throw new TransportError("TCP output did not end");
}

/**
 * Sleep until the reader reports something, or until the peer has been silent too long.
 *
 * Silence counts from now, and again from each time the reader finished with what it took. While the reader works the
 * peer is not silent.
 *
 * @returns The packet, or null for silence.
 */
function* readOrSilence(
  connection: TcpConnection,
  clock: RuntimeClock,
  { firstMs, nextMs, workMs }: SilenceLimits,
): Operation<TcpReadPacket | null> {
  const startedAt = clock.now();
  while (true) {
    const packet = connection.reads.pull();
    if (packet?.kind === "progress") continue;
    if (packet) return packet;
    const { state, since, hasReceived } = connection.reading;
    const silenceMs = hasReceived ? nextMs : firstMs;
    const limitMs = state === "waiting" ? silenceMs : workMs;
    const dueAt = Math.max(startedAt, since) + limitMs;
    if (clock.now() >= dueAt) return null;
    yield* packetOrDue(clock, [connection.reads], dueAt);
  }
}

/**
 * Interrupt waiting without claiming to cancel or join the underlying I/O.
 * The attached rejection observer avoids an unhandled late rejection; ownership
 * and cleanup of the pending operation remain with the caller.
 *
 * @param pending Actual I/O promise; its owner must still join it after cancellation.
 * @param signal Signal whose exact reason rejects the wait.
 * @returns The I/O result if it wins the cancellation race.
 */
async function interrupted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** How long one chunk may wait to be written. */
interface StallLimit {
  timeoutMs: number;
  /** Aborted with a {@link TcpStallError} when a chunk waits longer. */
  writing: AbortController;
}

/** What {@link writeBorrowedSource} tells the owner of its socket. */
interface SourceWriteHooks {
  eof?: () => void;
  fail?: (error: unknown) => void;
  stall?: StallLimit;
}

/**
 * Pull and flush one source chunk before requesting the next.
 * Source EOF is distinct from socket.end. The owner receives failure before this
 * helper joins pending reads/writes and returns the iterator, allowing it to unblock
 * connection I/O. Distinct late cleanup failures remain visible.
 *
 * @param socket Borrowed socket; the connection owner handles final destruction and close.
 * @param factory Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
 * @param signal Owner cancellation, checked between pulls and native writes.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param hooks Optional owner notifications: eof runs on source exhaustion; fail interrupts the connection before cleanup joins; stall limits the wait of each chunk.
 * @returns Completion after write callbacks, backpressure drains and source cleanup.
 */
async function writeBorrowedSource(
  socket: Socket,
  factory: TcpSourceFactory,
  signal: AbortSignal,
  clock: RuntimeClock,
  hooks: SourceWriteHooks = {},
): Promise<void> {
  let iterator: AsyncIterator<Uint8Array> | undefined;
  let pendingRead: Promise<IteratorResult<Uint8Array>> | undefined;
  let pendingWrite: Promise<void> | undefined;
  let timer: RuntimeTimer | undefined;
  let stallTimer: RuntimeTimer | undefined;
  let failure: { error: unknown } | undefined;
  let work = 0;
  /**
   * Join late failures without reporting the same read/write rejection twice.
   * @param error Rejection from outstanding source, iterator-return or native write cleanup.
   */
  const noteCleanup = (error: unknown) => {
    if (failure && error === failure.error) return;
    try {
      if (signal.aborted) rethrowCleanupFailure(error, signal);
      else throw error;
    } catch (remaining) {
      failure = {
        error: failure ? new AggregateError([failure.error, remaining], "TCP source cleanup failed") : remaining,
      };
    }
  };
  try {
    const source = await factory(signal);
    iterator = source[Symbol.asyncIterator]();
    signal.throwIfAborted();
    while (true) {
      // Empty/immediately resolved producers must not starve socket events or scope cancellation.
      if (++work === 4096) {
        work = 0;
        await interrupted(
          new Promise<void>((resolve) => {
            timer = clock.setTimeout(resolve, 0);
          }),
          signal,
        );
        clock.clearTimeout(timer);
        timer = undefined;
      }
      pendingRead = Promise.resolve(iterator.next());
      const part = await interrupted(pendingRead, signal);
      pendingRead = undefined;
      signal.throwIfAborted();
      if (part.done) {
        hooks.eof?.();
        break;
      }
      if (!(part.value instanceof Uint8Array)) throw new TypeError("TCP source must yield binary chunks");
      if (!part.value.length) continue;
      let drain!: () => void;
      const drained = new Promise<void>((resolve) => drain = resolve);
      socket.once("drain", drain);
      const { stall } = hooks;
      if (stall) {
        stallTimer = clock.setTimeout(
          () => stall.writing.abort(new TcpStallError(stall.timeoutMs)),
          stall.timeoutMs,
        );
      }
      try {
        let writable = false;
        pendingWrite = new Promise<void>((resolve, reject) => {
          writable = socket.write(part.value, (error) => {
            // Destroying our socket cancels its queued write; preserve that owner's abort reason.
            if (
              signal.aborted && ((error as NodeJS.ErrnoException | undefined)?.code === "ECANCELED"
                || (signal.reason instanceof TransportError && signal.reason.cause === error))
            ) {
              reject(signal.reason);
            } else if (error) reject(new TransportError("TCP output write failed", { cause: error }));
            else resolve();
          });
        });
        await interrupted(pendingWrite, signal);
        pendingWrite = undefined;
        if (!writable) await interrupted(drained, signal);
      } finally {
        socket.removeListener("drain", drain);
        if (stallTimer !== undefined) clock.clearTimeout(stallTimer);
        stallTimer = undefined;
      }
    }
  } catch (error) {
    failure = { error };
    hooks.fail?.(error);
  } finally {
    try {
      await pendingRead?.catch(noteCleanup);
      await iterator?.return?.();
    } catch (error) {
      noteCleanup(error);
    } finally {
      await pendingWrite?.catch(noteCleanup);
      if (timer !== undefined) clock.clearTimeout(timer);
    }
  }
  if (failure) throw failure.error;
}
