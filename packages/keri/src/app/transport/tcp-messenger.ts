/** TCP attempt ownership: source transmission, reply processing and joined cleanup. */
import { type CesrFrame, Ilks, parse, WireParseError } from "cesr-ts";
import { call, ensure, type Operation, race, spawn } from "npm:effection@^3.6.0";
import type { Kevery } from "../../core/kel/eventing.ts";
import type { ProtocolProcessor } from "../protocol/protocol-processing.ts";
import { rethrowCleanupFailure, throwOnAbort } from "../runtime/abortable.ts";
import type { RuntimeClock } from "../runtime/runtime-clock.ts";
import { chunkBytes } from "./byte-source.ts";
import {
  openTcpConnection,
  receivedTcpBytes,
  sendCesrTcpSocket,
  streamCesrTcp,
  type TcpSendOptions,
  type TcpSourceFactory,
} from "./tcp-egress.ts";
import { TransportError } from "./transport-error.ts";

/** Whether `frame` is a receipt for the event `said`. */
function isReceiptOf({ body }: CesrFrame, said: string): boolean {
  return body.ilk === Ilks.rct && body.ked?.d === said;
}

/** Per-attempt choices; collaborators are required constructor dependencies. */
export interface TCPMessengerOptions extends TcpSendOptions {
  /**
   * SAID of a sent event whose receipt the caller waits for: the peer gets the whole drain time to begin its answer,
   * and the send fails when it sends nothing. Whether the receipt came is for the caller to read from accepted state.
   * Requires a protocol processor.
   */
  receiptOf?: string;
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
   * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines. receiptOf names an expected receipt; local controls KEL intake policy.
   * @returns Completion after the connection ended in order and every answer received by then was processed.
   * @throws An expected receipt requires a protocol processor. Source/parser, dispatch, transport and cleanup failures propagate.
   */
  send(msg: Uint8Array, options: TCPMessengerOptions = {}): Operation<void> {
    return this.sendSource((signal) => chunkBytes(msg, { signal, maxChunkBytes: options.maxChunkBytes }), options);
  }

  /**
   * Send one source, processing answers when this messenger has a protocol processor.
   *
   * @param source Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
   * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines. receiptOf names an expected receipt; local controls KEL intake policy.
   * @returns Completion after the connection ended in order and every answer received by then was processed.
   * @throws An expected receipt requires a protocol processor. Source/parser, dispatch, transport and cleanup failures propagate.
   */
  sendSource(source: TcpSourceFactory, options: TCPMessengerOptions = {}): Operation<void> {
    const { protocol, kvy } = this;
    if (protocol && kvy) return this.receiptDo(source, options, protocol, kvy);
    if (options.receiptOf !== undefined) throw new Error("An expected TCP receipt requires a protocol processor");
    return streamCesrTcp(this.url, source, this.clock, options);
  }

  /**
   * Send while processing replies, corresponding to KERIpy TCPMessenger.receiptDo/msgDo.
   * Cancel and join concurrent RX/TX children before releasing the borrowed socket.
   *
   * @param source Creates a finite binary source with the owner's cancellation signal; must interrupt reads and finish cleanup when aborted.
   * @param options Chunk size, connection/drain deadlines and optional cancellation; defaults are 64 KiB and 30-second deadlines. receiptOf names an expected receipt; local controls KEL intake policy.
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
      const { receiptOf, local = true, ...send } = options;
      const connection = yield* openTcpConnection(url, clock, send);
      // Register RX before TX so a peer can reply while the outbound source is still open.
      const receive = yield* spawn(function*() {
        yield* race([
          call(function*() {
            const controller = new AbortController();
            const signal = AbortSignal.any([controller.signal, connection.signal]);
            const frames = parse(receivedTcpBytes(connection, clock, signal));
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
                signal.throwIfAborted();
                pending = frames.next();
                let next: Awaited<typeof pending>;
                try {
                  next = yield* call(() => pending!);
                } catch (error) {
                  pending = undefined;
                  // Unreadable wire is the peer's doing, not a fault of this host.
                  if (error instanceof WireParseError) {
                    throw new TransportError(`TCP ${url} sent an unreadable answer`, { cause: error });
                  }
                  throw error;
                }
                pending = undefined;
                signal.throwIfAborted();
                if (next.done) return;
                yield* protocol.dispatch(
                  next.value,
                  { local, escrows: true },
                  kvy,
                );
                if (receiptOf !== undefined && isReceiptOf(next.value, receiptOf)) {
                  connection.reads.append({ kind: "receipt" });
                }
              }
            } catch (error) {
              // Stop TX before parser/source cleanup can suspend on the failed direction.
              connection.close(error);
            } finally {
              controller.abort();
            }
          }),
          throwOnAbort(connection.signal),
        ]);
      });
      yield* sendCesrTcpSocket(connection, source, clock, { ...send, expectsReceipt: receiptOf !== undefined });
      // A peer that ended its output left a finite rest to process; one that never did is left with this scope.
      if (connection.socket.readableEnded) yield* receive;
      connection.signal.throwIfAborted();
    });
  }
}
