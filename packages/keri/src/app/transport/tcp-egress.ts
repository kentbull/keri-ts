/** Concrete TCP connections and pull-driven writers; applications compose receive work. */
import { type CesrFrame, framePayload } from "cesr-ts";
import { createConnection, type Socket } from "node:net";
import { call, type Operation, resource } from "npm:effection@^3.6.0";
import { ValidationError } from "../../core/errors.ts";
import { abortable, rethrowCleanupFailure } from "../runtime/abortable.ts";
import { type RuntimeClock, type RuntimeTimer } from "../runtime/runtime-clock.ts";
import { NETWORK_ATTEMPT_LIMIT_MS } from "./attempt.ts";
import { chunkBytes } from "./byte-source.ts";
import { TransportError } from "./transport-error.ts";

/** Actual connection/write choices, without a parser or receive callback. */
export interface TcpSendOptions {
  /** Serializer chunk size; default 64 KiB. */
  maxChunkBytes?: number;
  /** Connection acquisition deadline; default 30 seconds. */
  connectTimeoutMs?: number;
  /** How long the peer may read nothing of one chunk; default 30 seconds. Each chunk starts the time again. */
  stallTimeoutMs?: number;
  /**
   * How long local output may take to drain after its EOF; default 30 seconds. For duplex it also limits the wait for
   * the peer to close, and there each received chunk starts the time again.
   */
  drainTimeoutMs?: number;
  /**
   * Optional upstream cancellation; abort stops source/output and joins the owned connection.
   */
  signal?: AbortSignal;
}

/** Producer observes abort and joins cleanup on return. */
export type TcpSourceFactory = (signal: AbortSignal) => AsyncIterable<Uint8Array> | Promise<AsyncIterable<Uint8Array>>;

/** A borrowed real connection. Its owner joins close after application children stop. */
export interface TcpConnection {
  /**
   * Paused binary socket with allowHalfOpen; borrower supplies any receive processing.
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
  /** When the borrower last took a chunk from the peer (epoch ms); null before the first. */
  receivedAt: number | null;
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
      yield* provide({ socket, closed, signal, receivedAt: null, close });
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
 * @returns Local output completion after owned socket cleanup joins; no receive-EOF or protocol-acceptance guarantee.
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
 * Transmit-only flow completes local drain, then its connection owner joins close without awaiting peer EOF.
 *
 * @param url TCP endpoint with an explicit port in the range 1–65535.
 * @param source Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines.
 * @returns Local output completion after owned socket cleanup joins; no receive-EOF or protocol-acceptance guarantee.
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
    connection.socket.resume();
    return yield* finishTcpOutput(connection, source, clock, options, false);
  });
}

/**
 * Borrow an already hydrated frame through serializer completion, without reparsing.
 *
 * @param url TCP endpoint with an explicit port in the range 1–65535.
 * @param frame Borrowed parsed frame; serialization preserves its body and attachments without reparsing.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines.
 * @returns Local output completion after owned socket cleanup joins; no receive-EOF or protocol-acceptance guarantee.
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

/**
 * Finish output on a duplex connection and wait for native connection close.
 * The receiver must run concurrently and consume the peer's readable half. The
 * messenger separately joins receive processing before reporting duplex success.
 *
 * @param connection Borrowed connection with an application-owned concurrent receive operation.
 * @param factory Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param options Drain and stall limits; default 30000 milliseconds each.
 * @returns Completion after local end and peer close; a peer that keeps sending is waited for.
 */
export function sendCesrTcpSocket(
  connection: TcpConnection,
  factory: TcpSourceFactory,
  clock: RuntimeClock,
  options: Pick<TcpSendOptions, "drainTimeoutMs" | "stallTimeoutMs"> = {},
): Operation<void> {
  return finishTcpOutput(connection, factory, clock, options, true);
}

/**
 * Write the source, end the writable half, and apply the selected close boundary.
 * The drain deadline starts at source EOF. For duplex every received chunk starts it again, so a long reply over a
 * slow link completes and a silent peer does not hold the attempt. Transmit-only
 * completion does not wait for arbitrary peer EOF. Its enclosing connection resource
 * subsequently joins close; a later receive reset does not revise completed local output.
 *
 * @param connection Connection whose signal and close operation own both directions.
 * @param factory Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
 * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
 * @param options Drain and stall limits in milliseconds.
 * @param waitForPeer True for duplex: also await native close. False completes after local end.
 * @returns Completion at the selected output boundary.
 */
function finishTcpOutput(
  connection: TcpConnection,
  factory: TcpSourceFactory,
  clock: RuntimeClock,
  options: Pick<TcpSendOptions, "drainTimeoutMs" | "stallTimeoutMs">,
  waitForPeer: boolean,
): Operation<void> {
  const timeout = positive(options.drainTimeoutMs ?? NETWORK_ATTEMPT_LIMIT_MS, "drainTimeoutMs");
  const stallMs = positive(options.stallTimeoutMs ?? NETWORK_ATTEMPT_LIMIT_MS, "stallTimeoutMs");
  return abortable(async (signal) => {
    let timer: RuntimeTimer | undefined;
    let ending: Promise<void> | undefined;
    let endClosed: (() => void) | undefined;
    /** Abort pending output before joining its end callback/close promise. */
    const stop = () => connection.close(signal.reason);
    /** Close at the drain deadline, or sleep again when the peer has sent something since. */
    const closeWhenIdle = () => {
      const receivedAt = waitForPeer ? connection.receivedAt : null;
      const remainingMs = receivedAt === null ? 0 : receivedAt + timeout - clock.now();
      if (remainingMs > 0) timer = clock.setTimeout(closeWhenIdle, remainingMs);
      else connection.close(new TransportError("TCP drain deadline exceeded"));
    };
    const stalled = new AbortController();
    /** A peer that stopped reading ends the attempt as any other connection failure. */
    const closeStalled = () => connection.close(stalled.signal.reason);
    stalled.signal.addEventListener("abort", closeStalled, { once: true });
    signal.addEventListener("abort", stop, { once: true });
    try {
      await writeBorrowedSource(connection.socket, factory, signal, clock, {
        fail: connection.close,
        /**
         * Start the output-drain deadline only after the source reports EOF.
         */
        eof() {
          timer = clock.setTimeout(closeWhenIdle, timeout);
        },
        stall: { timeoutMs: stallMs, writing: stalled },
      });
      signal.throwIfAborted();
      ending = new Promise<void>((resolve, reject) => {
        // Some runtimes omit end's callback after destroy; actual socket close still settles this I/O.
        endClosed = () => reject(signal.aborted ? signal.reason : new TransportError("TCP closed before output ended"));
        connection.socket.once("close", endClosed);
        connection.socket.end((cause?: Error) =>
          cause
            ? reject(signal.aborted ? signal.reason : new TransportError("TCP output end failed", { cause }))
            : resolve()
        );
      });
      await interrupted(ending, signal);
      ending = undefined;
      if (waitForPeer) await interrupted(connection.closed, signal);
    } finally {
      if (signal.aborted) connection.close(signal.reason);
      await ending?.catch(() => undefined);
      if (endClosed) connection.socket.off("close", endClosed);
      if (timer !== undefined) clock.clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }, connection.signal);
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
