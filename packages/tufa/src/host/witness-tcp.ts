import { type CesrFrame, Ilks, parse, WireParseError } from "cesr-ts";
import { action, call, createScope, ensure, type Operation, race, resource, useScope } from "effection";
import {
  type AgentRuntime,
  chunkBytes,
  Deck,
  eventKey,
  type Hab,
  packetOrDue,
  type ProtocolDispatchResult,
  queryKey,
  type ReplyClaim,
  type ReplyPacket,
  rethrowCleanupFailure,
  TransportError,
  UnsupportedTelReplayError,
} from "keri-ts/runtime";
import { socketBytes, TcpStallError, writeCesrTcpSocket } from "keri-ts/runtime/node";
import { createServer, type Socket } from "node:net";

/** How long a connection waits for the state one retained query needs. A later answer goes by the Poster. */
const RETAINED_QUERY_LIMIT_MS = 30_000;
/** How long a connection with no retained query may send nothing at all; any received bytes renew it. */
const IDLE_INPUT_LIMIT_MS = 30_000;
/** How long a peer may read nothing while an answer waits for it; every 64 KiB it takes renew it. */
const STALLED_OUTPUT_LIMIT_MS = 30_000;

/** What the read child of one connection reports. */
type ReadPacket =
  | { kind: "frame"; frame: CesrFrame }
  | { kind: "readFailed"; error: unknown }
  | { kind: "eof" };

/** The one query of a connection whose answer waits for state this host does not have yet. */
interface RetainedQuery {
  claim: ReplyClaim;
  reply: Deck<ReplyPacket>;
  /** Epoch milliseconds, on the runtime clock, when the connection gives up. */
  dueAt: number;
}

const EVENT_ILKS: readonly string[] = [Ilks.icp, Ilks.dip, Ilks.rot, Ilks.drt, Ilks.ixn];

/** The key of the answer this frame gets on its own connection: a query's, or an event's receipts; null for neither. */
function answerKeyOf({ body }: CesrFrame): string | null {
  const { ilk, said, ked } = body;
  if (!ilk || !said) return null;
  if (ilk === Ilks.qry) return queryKey(said);
  const pre = ked?.i;
  return EVENT_ILKS.includes(ilk) && typeof pre === "string" ? eventKey(pre, said) : null;
}

/** What dispatch decided about one frame. */
type FrameDecision = ProtocolDispatchResult["decision"];

/** Whether `decision` lets the peer that sent `frame` have its answer. */
function authorizesAnswer({ body }: CesrFrame, decision: FrameDecision): boolean {
  const kind = decision?.kind;
  if (body.ilk === Ilks.qry) return kind !== "drop" && kind !== "pending" && kind !== "missing";
  return kind === "accept" || kind === "duplicate";
}

/** Whether `frame` is a query that went to escrow and is answered once the state it asks about arrives. */
function awaitsState({ body }: CesrFrame, decision: FrameDecision): boolean {
  const isEscrowedQuery = body.ilk === Ilks.qry && decision?.kind === "escrow";
  return isEscrowedQuery && ["logs", "ksn"].includes(String(body.ked?.r));
}

/** Concrete listener supervision and joined connection lifetimes. */
export interface WitnessTcpOptions {
  /** Absolute deadline after genuine receive EOF, never refreshed by output activity; default 30 seconds. */
  drainTimeoutMs?: number;
  /** Observe expected connection refusal without suppressing storage/invariant failures. */
  onRefusal?: (reason: "wire" | "peer" | "unsupported-replay") => void;
}

/**
 * Native codes of a connection that ended, by its peer or by its own teardown. A write still queued when its socket
 * closes reports `ECANCELED`, and one started after that `ERR_STREAM_DESTROYED`.
 */
const PEER_ERRORS = new Set([
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "ECANCELED",
  "ERR_STREAM_DESTROYED",
]);

/**
 * Recognize peer I/O failures without treating native capacity/infrastructure errors as input refusal.
 *
 * @param error Native socket error whose code is inspected.
 * @returns True for the explicit codes of an ended connection.
 */
function isPeerError(error: Error): boolean {
  return PEER_ERRORS.has((error as NodeJS.ErrnoException).code ?? "");
}

/** Whether `error` is a write that failed because the peer left or stopped reading, not one that could not be made. */
function isPeerWriteFailure(error: unknown): boolean {
  if (error instanceof TcpStallError) return true;
  return error instanceof TransportError && error.cause instanceof Error && isPeerError(error.cause);
}

/**
 * Own one accepted connection from buffered input through response drain and close.
 *
 * - each query or event claims its answer on a reply Deck of its own before dispatch, and only an answer its own
 *   decision authorizes is written on this socket; everything else is the background workers'
 * - the loop sleeps on the read child's Deck and, while one query waits for missing state, on that query's reply Deck
 * - it ends {@link RETAINED_QUERY_LIMIT_MS} after that query was escrowed, or after {@link IDLE_INPUT_LIMIT_MS}
 *   without input when no query waits; a retained query may outlive receive EOF, within the drain deadline
 * - an answer is written with no claim held, and a peer that reads none of it for {@link STALLED_OUTPUT_LIMIT_MS} loses
 *   the connection, however much is left
 * - an answer this connection claimed and did not use goes to the responder, whatever ended the connection
 * - teardown joins the parser and read children and closes the claim before the outer socket resource finishes closing
 *
 * @param socket Accepted paused, half-open-capable socket owned by this connection scope.
 * @param runtime Borrowed composed host; supplies protocol processing, reply claims, signing and clock.
 * @param serviceHab Hosted signer used to construct authorized responses on this socket.
 * @param closed Native close promise registered before processing starts.
 * @param onRefusal Observer called for recognized wire/peer refusal; other failures propagate.
 * @param drainTimeoutMs Absolute deadline in milliseconds after receive EOF, covering pending replies and output drain.
 * @throws Infrastructure, protocol-handler and cleanup failures reach the listener owner.
 */
function* processWitnessSocket(
  socket: Socket,
  runtime: AgentRuntime,
  serviceHab: Hab,
  closed: Promise<void>,
  onRefusal: NonNullable<WitnessTcpOptions["onRefusal"]>,
  drainTimeoutMs: number,
): Operation<void> {
  // Earlier resource outlives every parser/watcher child, including joined cancellation.
  yield* resource<void>(function*(provide) {
    try {
      yield* provide();
    } finally {
      socket.destroy();
      yield* call(() => closed);
    }
  });
  let rejectFailure!: (error: unknown) => void;
  const failure = new Promise<never>((_resolve, reject) => {
    rejectFailure = reject;
  });
  failure.catch(() => {});
  const peers = new Set<unknown>();
  let receiveSignal: AbortSignal | undefined;
  let returning = false;
  /** When this connection last received bytes or finished work, on the runtime clock. */
  let activeAt = runtime.clock.now();
  /**
   * Report socket failure unless it belongs to already-started local teardown.
   * @param error Native error; recognized peer codes are tracked for connection-local refusal reporting.
   */
  const error = (error: Error) => {
    if ((receiveSignal?.aborted && !socket.readableEnded) || returning) {
      return;
    }
    if (isPeerError(error)) {
      peers.add(error);
    }
    rejectFailure(error);
  };
  /** Reject closure before both directions drain, except during deliberate parser/owner teardown. */
  const close = () => {
    if (
      (socket.readableEnded && socket.writableFinished) || (receiveSignal?.aborted && !socket.readableEnded)
      || returning
    ) {
      return;
    }
    const error = new Error("TCP peer closed before directional drain completed");
    peers.add(error);
    rejectFailure(error);
  };
  let deadline: ReturnType<AgentRuntime["clock"]["setTimeout"]> | undefined;
  /** Start the fixed reply-drain deadline at receive EOF; later activity never refreshes it. */
  const eof = () => {
    deadline = runtime.clock.setTimeout(() => {
      const error = new Error("TCP reply drain deadline exceeded");
      peers.add(error);
      rejectFailure(error);
    }, drainTimeoutMs);
  };
  yield* resource<void>(function*(provideWatcher) {
    socket.on("error", error);
    socket.on("close", close);
    socket.once("end", eof);
    try {
      yield* provideWatcher();
    } finally {
      socket.off("error", error);
      socket.off("close", close);
      socket.off("end", eof);
      if (deadline !== undefined) runtime.clock.clearTimeout(deadline);
    }
  });
  try {
    yield* race([
      call(function*() {
        const controller = new AbortController();
        const signal = receiveSignal = controller.signal;
        const input = socketBytes(socket, { signal });
        const source: AsyncIterableIterator<Uint8Array> = {
          /**
           * Keep parser iteration on the existing socket reader.
           *
           * @returns The same request-owned socket iterator.
           */
          [Symbol.asyncIterator]() {
            return this;
          },
          async next() {
            const chunk = await input.next();
            activeAt = runtime.clock.now();
            return chunk;
          },
          /**
           * Mark early parser return so connection watchers distinguish teardown from peer failure.
           *
           * @returns The socket source cleanup promise.
           */
          return() {
            returning = !socket.readableEnded;
            return input.return!();
          },
        };
        const frames = parse(source);
        let pullingFrame: ReturnType<typeof frames.next> | undefined;
        // Registered before read/dispatch children: abort in finally, then join and return the parser.
        yield* ensure(function*() {
          try {
            if (pullingFrame) {
              try {
                yield* call(() => pullingFrame!);
              } catch (error) {
                rethrowCleanupFailure(error, signal);
              }
            }
          } finally {
            yield* call(() => frames.return());
          }
        });
        try {
          const reads = new Deck<ReadPacket>();
          let retained = null as RetainedQuery | null;
          let pulling = false, rxEOF = false;
          const [readScope, haltReads] = createScope(yield* useScope());
          /** Give up a claim; an answer that is still on its Deck becomes the responder's to send. */
          const release = (claim: ReplyClaim, reply: Deck<ReplyPacket>): void => {
            claim.close();
            runtime.respondant.oweUnused(reply);
          };
          /** Stop the read child and give up any retained query, preserving independent failures. */
          const closeReadOwner = function*(): Operation<void> {
            if (retained) release(retained.claim, retained.reply);
            const errors: unknown[] = [];
            try {
              yield* haltReads();
            } catch (error) {
              errors.push(error);
            }
            // A failure still on the Deck was never thrown by the loop below.
            for (const read of reads) {
              if (read.kind === "readFailed" && !errors.includes(read.error)) errors.push(read.error);
            }
            if (errors.length === 1) throw errors[0];
            if (errors.length) throw new AggregateError(errors, "TCP read cleanup failed");
          };
          yield* resource<void>(function*(provide) {
            try {
              yield* provide();
            } finally {
              yield* closeReadOwner();
            }
          });
          /** Pull one frame in a child; the loop starts the next pull only after it took this one's packet. */
          const startRead = () => {
            pulling = true;
            readScope.run(function*() {
              try {
                signal.throwIfAborted();
                pullingFrame = frames.next();
                const result = yield* call(() => pullingFrame!);
                pullingFrame = undefined;
                signal.throwIfAborted();
                reads.append(result.done ? { kind: "eof" } : { kind: "frame", frame: result.value });
              } catch (error) {
                pullingFrame = undefined;
                reads.append({ kind: "readFailed", error });
              }
            });
          };
          /** End this connection as the peer's doing. */
          const refuse = (message: string): never => {
            const error = new Error(message);
            peers.add(error);
            throw error;
          };
          /**
           * Write one whole answer on this socket; every message is built before the first byte is written.
           * @param answer The claimed answer, already authorized by the request's own dispatch decision.
           */
          const sendAnswer = function*({ cues }: ReplyPacket): Operation<void> {
            const msgs = runtime.respondant.answer(cues, serviceHab);
            if (!msgs.length) return;
            const chunks = async function*(signal: AbortSignal) {
              for (const msg of msgs) {
                yield* chunkBytes(msg, { signal, maxChunkBytes: 65536 });
              }
            };
            // Teardown aborts `signal` and closes the socket, so the write it cuts short is no failure of its own.
            yield* writeCesrTcpSocket(socket, chunks, runtime.clock, {
              signal,
              stallTimeoutMs: STALLED_OUTPUT_LIMIT_MS,
            });
          };
          /**
           * Dispatch one frame and take the answer its decision authorizes, or retain a query that waits for state.
           *
           * @param frame Complete inbound frame, claimed before dispatch.
           * @returns The answer to write, with its claim closed; null when this frame gets none now.
           */
          const answerFrame = function*(frame: CesrFrame): Operation<ReplyPacket | null> {
            const key = answerKeyOf(frame);
            const reply = new Deck<ReplyPacket>();
            const claim = key === null ? null : runtime.replies.claim(key, reply);
            let isRetained = false;
            try {
              const { decision } = yield* runtime.protocol.dispatch(frame, { local: true });
              // SAIDs do not include signatures: this exact dispatch must authorize its output.
              if (!claim || !authorizesAnswer(frame, decision)) return null;
              if (awaitsState(frame, decision)) {
                retained = { claim, reply, dueAt: runtime.clock.now() + RETAINED_QUERY_LIMIT_MS };
                isRetained = true;
                return null;
              }
              return reply.pull() ?? null;
            } finally {
              if (claim && !isRetained) release(claim, reply);
            }
          };
          /**
           * Settle one frame: dispatch it, write its answer, then advance the escrows it may have released.
           *
           * The pass can wait for I/O of its own, so the answer does not wait for it. What the pass answers goes to the
           * claim of whoever waits for it, or to the background workers.
           */
          const processFrame = function*(frame: CesrFrame): Operation<void> {
            if (frame.body.ilk === Ilks.qry && retained) refuse("TCP connection already has an unresolved query");
            const answer = yield* answerFrame(frame);
            if (answer) yield* sendAnswer(answer);
            yield* runtime.protocol.processEscrowsOnce();
          };
          activeAt = runtime.clock.now();
          while (!rxEOF || retained) {
            signal.throwIfAborted();
            const answer: ReplyPacket | undefined = retained?.reply.pull();
            if (answer) {
              release(retained!.claim, retained!.reply);
              retained = null;
              yield* call(() => sendAnswer(answer));
              activeAt = runtime.clock.now();
              continue;
            }
            const read = reads.pull();
            if (read) {
              if (read.kind === "readFailed") throw read.error;
              // The pull stays owned until its frame is settled: input order is one frame at a time.
              if (read.kind === "frame") yield* call(() => processFrame(read.frame));
              else rxEOF = true;
              pulling = false;
              activeAt = runtime.clock.now();
              continue;
            }
            if (!rxEOF && !pulling) startRead();
            const waiting = retained;
            const dueAt = waiting ? waiting.dueAt : activeAt + IDLE_INPUT_LIMIT_MS;
            if (runtime.clock.now() >= dueAt) {
              refuse(waiting ? "TCP query was not answered in time" : "TCP peer sent nothing in time");
            }
            yield* packetOrDue(runtime.clock, waiting ? [reads, waiting.reply] : [reads], dueAt);
          }
          // Genuine RX EOF leaves TX available until every scoped reply has drained.
          yield* call(() =>
            new Promise<void>((resolve, reject) => {
              socket.end((error?: Error) => {
                if (!error) return resolve();
                if (isPeerError(error)) peers.add(error);
                reject(error);
              });
            })
          );
          yield* call(() => closed);
        } finally {
          controller.abort();
        }
      }),
      action<void>((_resolve, reject) => {
        failure.catch(reject);
        return () => {};
      }),
    ]);
  } catch (error) {
    if (error instanceof UnsupportedTelReplayError) onRefusal("unsupported-replay");
    else if (error instanceof WireParseError) onRefusal("wire");
    else if (peers.has(error) || isPeerWriteFailure(error)) onRefusal("peer");
    else throw error;
  }
}
/**
 * Supervise accepted connection children within the listener lifetime.
 * These functions provide the listener/connection responsibilities associated with
 * KERIpy direct-mode owners. Shutdown stops acceptance, joins connection children,
 * destroys remaining sockets and joins listener close before returning.
 *
 * @param port Local listen port; zero allows the operating system to select a port.
 * @param hostname Local bind address.
 * @param runtime Borrowed runtime whose stores must outlive all listener/connection children.
 * @param serviceHab Hosted AID used for request-owned replies.
 * @param options Positive drain timeout in milliseconds and refusal observer; defaults to 30000 and a console warning.
 * @throws Listener setup and unexpected child/cleanup failures; recognized peer refusals stay connection-local.
 */
function* witnessTcpListener(
  port: number,
  hostname: string,
  runtime: AgentRuntime,
  serviceHab: Hab,
  {
    drainTimeoutMs = 30000,
    onRefusal = (reason) => console.warn(`Witness TCP connection refused: ${reason}`),
  }: WitnessTcpOptions = {},
): Operation<void> {
  if (!Number.isSafeInteger(drainTimeoutMs) || drainTimeoutMs < 1) {
    throw new RangeError("TCP drainTimeoutMs must be positive");
  }
  // Created before the listener resource: its finalizer stops acceptance before joining these children.
  const [connections, haltConnections] = createScope(yield* useScope());
  const finished = yield* resource<Promise<void>>(function*(provide) {
    const listening = new AbortController();
    const handles = new Set<Socket>();
    let resolveCompletion!: () => void;
    let rejectCompletion!: (error: unknown) => void;
    const completion = new Promise<void>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    let stopping = false;
    const server = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) => {
      handles.add(socket);
      socket.once("close", () => handles.delete(socket));
      const closed = new Promise<void>((resolve) => socket.once("close", resolve));
      // Refused handles have no parser/task; their native close still belongs to server.close().
      /**
       * Keep infrastructure failure visible even for handles rejected before parser creation.
       * @param error Native socket error; recognized peer errors remain connection-local.
       */
      const nativeError = (error: Error) => {
        if (!isPeerError(error)) {
          rejectCompletion(error);
        }
      };
      socket.on("error", nativeError);
      socket.once("close", () => socket.off("error", nativeError));
      try {
        if (stopping) {
          socket.destroy();
          return;
        }
        connections.run(function*() {
          try {
            yield* call(function*() {
              yield* processWitnessSocket(
                socket,
                runtime,
                serviceHab,
                closed,
                onRefusal,
                drainTimeoutMs,
              );
            });
          } catch (error) {
            rejectCompletion(error);
          }
        });
      } catch (error) {
        socket.destroy();
        rejectCompletion(error);
      }
    });
    server.on("error", rejectCompletion);
    server.once("close", resolveCompletion);
    // Observe errors before listener setup or a synchronous connection task can fail.
    completion.catch(() => {});
    try {
      server.listen({ port, host: hostname, signal: listening.signal });
      yield* provide(completion);
    } finally {
      stopping = true;
      const closed = new Promise<void>((resolve, reject) => {
        server.close((error?: NodeJS.ErrnoException) => {
          if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
          else resolve();
        });
      });
      listening.abort();
      try {
        yield* haltConnections();
      } finally {
        for (const socket of handles) socket.destroy();
        yield* call(() => closed);
      }
    }
  });
  yield* call(() => finished);
}

/**
 * Run the witness TCP listener until cancellation or a fatal host failure.
 * These functions provide the listener/connection responsibilities associated with
 * KERIpy direct-mode owners. Shutdown stops acceptance, joins connection children,
 * destroys remaining sockets and joins listener close before returning.
 *
 * @param port Local listen port; zero allows the operating system to select a port.
 * @param hostname Local bind address.
 * @param runtime Borrowed runtime whose stores must outlive all listener/connection children.
 * @param serviceHab Hosted AID used for request-owned replies.
 * @param options Positive drain timeout in milliseconds and refusal observer; defaults to 30000 and a console warning.
 * @throws Listener setup and unexpected child/cleanup failures; recognized peer refusals stay connection-local.
 */
export function startWitnessTcpServer(
  port: number,
  hostname: string,
  runtime: AgentRuntime,
  serviceHab: Hab,
  options: WitnessTcpOptions = {},
): Operation<void> {
  return call(() => witnessTcpListener(port, hostname, runtime, serviceHab, options));
}
