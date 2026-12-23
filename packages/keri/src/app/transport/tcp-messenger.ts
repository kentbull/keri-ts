/** TCP attempt ownership: source transmission, reply processing and joined cleanup. */
import { parse, WireParseError } from "cesr-ts";
import { call, ensure, type Operation, race, spawn, suspend } from "npm:effection@^3.6.0";
import type { Kevery } from "../../core/kel/eventing.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import { rethrowCleanupFailure, throwOnAbort } from "../runtime/abortable.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { chunkBytes } from "./byte-source.ts";
import { type ExpectedResponse, isAwaitedResponse, ResponseWatch } from "./expected-response.ts";
import {
  openTcpConnection,
  receivedTcpBytes,
  sendCesrTcpSocket,
  streamCesrTcp,
  type TcpConnection,
  TcpConnectionLostError,
  type TcpSendOptions,
  type TcpSourceFactory,
} from "./tcp-egress.ts";
import { TransportError } from "./transport-error.ts";

/** What the peer sends until the connection ends. The writer reports a connection that failed; it ends the bytes too. */
async function* answerBytes(
  connection: TcpConnection,
  signal: AbortSignal,
  watch: ResponseWatch | null,
): AsyncGenerator<Uint8Array> {
  try {
    for await (const chunk of receivedTcpBytes(connection, signal)) {
      if (watch?.completedBy(chunk)) connection.reads.append({ kind: "response" });
      yield chunk;
    }
  } catch (error) {
    const isConnectionFailure = error instanceof TransportError && error === connection.signal.reason;
    if (!isConnectionFailure) throw error;
  }
}

/** Stop the containing race when the connection is cancelled. One that failed lets its reader finish instead. */
function* throwOnCancel({ signal }: TcpConnection): Operation<never> {
  try {
    yield* throwOnAbort(signal);
  } catch (reason) {
    if (!(reason instanceof TransportError)) throw reason;
  }
  while (true) yield* suspend();
}

/** Why the reader of a connection stopped before the end of the answer. */
interface ReceiveFailure {
  error: unknown;
}

/** What one attempt expects, and its choices; collaborators are required constructor dependencies. */
export interface TCPMessengerOptions extends TcpSendOptions {
  /**
   * What the caller expects back on this connection, and how long it waits for it.
   *
   * - nothing: output ends with the last byte
   * - a receipt or a query's answer: output stays open until it arrived whole, and the send fails when that does not
   *   happen in the caller's time or before the peer ends its output. Requires a protocol processor
   *
   * Whether a response is good is for the caller to read from accepted state.
   */
  expects: ExpectedResponse;
  /** Locally received witness/controller semantics for parsed protocol frames. */
  local?: boolean;
}

/**
 * Own one TCP delivery attempt and its parser/Kevery, following KERIpy TCPMessenger.
 *
 * Poster or WitnessInquisitor owns queued source work and delivery policy. This messenger runs
 * directly in that owner's scope, keeps no message queue or sent history, and joins
 * TX, optional RX, parser/source cleanup and connection close before returning.
 * Finite bytes and pull sources share the same socket implementation.
 *
 * The peer may answer while the source is still being sent, so RX starts before TX. Answers go to the protocol
 * processor; without one they are read and discarded. {@link sendCesrTcpSocket} says how a connection ends.
 * Success is a socket and dispatch fact: neither the calling workflow's accepted-state predicate nor an
 * acknowledgement from the peer.
 */
export class TCPMessenger {
  /** Input-owned Kevery (kvy); null when no protocol receive capability was supplied. */
  readonly kvy: Kevery | null;

  /**
   * Bind the actual receiver and clock without opening a socket or acquiring stores.
   *
   * @param url TCP endpoint bound to this messenger.
   * @param clock Borrowed clock for connection/drain deadlines and scheduler yields; durations are milliseconds.
   * @param protocol Optional borrowed receiver of the answers; without it they are read and discarded.
   */
  constructor(
    readonly url: string,
    private readonly clock: RuntimeClock,
    private readonly protocol: ProtocolProcessor | null = null,
  ) {
    this.kvy = protocol?.makeKevery() ?? null;
  }

  /**
   * Adapt resident signed wire to the same pull-source lifetime as streamed output.
   *
   * @param msg Resident signed CESR bytes; copied into chunks as transmitted.
   * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines. expects names the response the caller waits for; local controls KEL intake policy.
   * @returns Completion after the connection ended, with every answer that arrived whole processed.
   * @throws An expected response requires a protocol processor. Source/parser, dispatch, transport and cleanup failures propagate.
   */
  send(msg: Uint8Array, options: TCPMessengerOptions): Operation<void> {
    return this.sendSource((signal) => chunkBytes(msg, { signal, maxChunkBytes: options.maxChunkBytes }), options);
  }

  /**
   * Send one source, processing answers when this messenger has a protocol processor.
   *
   * @param source Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
   * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines. expects names the response the caller waits for; local controls KEL intake policy.
   * @returns Completion after the connection ended, with every answer that arrived whole processed.
   * @throws An expected response requires a protocol processor. Source/parser, dispatch, transport and cleanup failures propagate.
   */
  sendSource(source: TcpSourceFactory, options: TCPMessengerOptions): Operation<void> {
    const { protocol, kvy } = this;
    if (protocol && kvy) return this.receiptDo(source, options, protocol, kvy);
    if (options.expects.kind !== "none") throw new Error("An expected TCP response requires a protocol processor");
    return streamCesrTcp(this.url, source, this.clock, options);
  }

  /**
   * Send while processing replies, corresponding to KERIpy TCPMessenger.receiptDo/msgDo.
   * Join concurrent RX/TX children before releasing the borrowed socket.
   *
   * What arrived whole is processed however the connection ended, because a KERIpy witness never sends a receipt twice.
   * A connection lost after the expected receipt was processed does not fail the send. One lost after the first event of a
   * replayed log does, because more of the log may be missing.
   *
   * @param source Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
   * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines. expects names the response the caller waits for; local controls KEL intake policy.
   * @param protocol Borrowed receiver of the answers.
   * @param kvy This messenger's own Kevery.
   * @returns Completion after output, processed answers and joined connection cleanup.
   * @throws Source, dispatch, transport and cleanup failures propagate. An answer that is not CESR is a TransportError.
   */
  private receiptDo(
    source: TcpSourceFactory,
    options: TCPMessengerOptions,
    protocol: ProtocolProcessor,
    kvy: Kevery,
  ): Operation<void> {
    const { clock, url } = this;
    return call(function*() {
      const { expects, local = true, ...send } = options;
      const awaited = expects.kind === "none" ? null : expects;
      const watch = awaited && new ResponseWatch(awaited);
      const connection = yield* openTcpConnection(url, clock, send);
      let isReceiptProcessed = false;
      // Register RX before TX so a peer can reply while the outbound source is still open.
      const receiveDo = function*(): Operation<ReceiveFailure | null> {
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, connection.signal]);
        const frames = parse(answerBytes(connection, signal, watch));
        let pending: ReturnType<typeof frames.next> | undefined;
        // Join the outstanding read before returning the parser/source iterator.
        yield* ensure(function*() {
          try {
            if (pending) {
              try {
                yield* call(() => pending!);
              } catch (error) {
                rethrowCleanupFailure(error, signal);
              }
            }
          } finally {
            yield* call(() => frames.return());
          }
        });
        try {
          while (true) {
            pending = frames.next();
            const next: Awaited<typeof pending> = yield* call(() => pending!);
            pending = undefined;
            if (next.done) return null;
            yield* protocol.dispatch(next.value, { local, escrows: true }, kvy);
            if (awaited?.kind === "receipt" && isAwaitedResponse(next.value, awaited)) isReceiptProcessed = true;
          }
        } catch (error) {
          pending = undefined;
          const isUnreadable = error instanceof WireParseError;
          // A connection that failed cuts the last message short; the writer reports why.
          if (isUnreadable && connection.signal.aborted) return null;
          // Unreadable wire is the peer's doing, not a fault of this host.
          const failure = isUnreadable
            ? new TransportError(`TCP ${url} sent an unreadable answer`, { cause: error })
            : error;
          // Stop TX before parser/source cleanup can suspend on the failed direction.
          connection.close(failure);
          return { error: failure };
        } finally {
          controller.abort();
        }
      };
      const receive = yield* spawn(() => race([call(receiveDo), throwOnCancel(connection)]));
      let lost: TransportError | null = null;
      try {
        yield* sendCesrTcpSocket(connection, source, clock, { ...send, responseWithinMs: awaited?.withinMs });
      } catch (error) {
        if (!(error instanceof TransportError)) throw error;
        lost = error;
        connection.close(error);
      }
      const failure = yield* receive;
      if (failure) throw failure.error;
      const hasReceiptAnyway = lost instanceof TcpConnectionLostError && isReceiptProcessed;
      if (lost && !hasReceiptAnyway) throw lost;
    });
  }
}
