/** A TCP send reads what the peer answers, ends the connection in order, and fails when the peer resets it. */
import type { Cigar } from "cesr-ts";
import { call, ensure, type Operation, run, spawn } from "effection";
import { assertEquals, assertInstanceOf, assertStringIncludes } from "jsr:@std/assert";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { NETWORK_ATTEMPT_LIMIT_MS } from "../../../../src/app/transport/attempt.ts";
import { TCP_QUIET_LIMIT_MS } from "../../../../src/app/transport/tcp-egress.ts";
import { TCPMessenger } from "../../../../src/app/transport/tcp-messenger.ts";
import { TransportError } from "../../../../src/app/transport/transport-error.ts";
import { receipt as receiptEvent } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import { composeRuntime, elapse, failureOf, flush } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

const MESSAGE = new TextEncoder().encode("message");

/** One listening peer and what it saw of its only connection. */
class Peer {
  receivedBytes = 0;
  /** This side ended its output. */
  sawEnd = false;
  socket?: Socket;
  /** Settles when the connection closed, by whichever side. */
  readonly closed = Promise.withResolvers<void>();
  /** The first bytes arrived. */
  readonly reached = Promise.withResolvers<void>();

  constructor(readonly url: string) {}
}

/** Listen for one connection and let `serve` answer it; the listener ends with the scope. */
function* listen(serve: (socket: Socket, peer: Peer) => void): Operation<Peer> {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    peer.socket = socket;
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      peer.receivedBytes += chunk.length;
      peer.reached.resolve();
    });
    socket.once("end", () => peer.sawEnd = true);
    socket.once("close", () => peer.closed.resolve());
    serve(socket, peer);
  });
  yield* call(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
  const peer = new Peer(`tcp://127.0.0.1:${(server.address() as AddressInfo).port}`);
  yield* ensure(function*() {
    peer.socket?.destroy();
    yield* call(() => new Promise<void>((resolve) => server.close(() => resolve())));
  });
  return peer;
}

/** How a send ended, once it did. */
interface SendResult {
  outcome: "pending" | "sent" | "failed";
  error?: unknown;
}

/** Run `send` beside the test and record how it ends. */
function* observed(send: Operation<void>): Operation<SendResult> {
  const result: SendResult = { outcome: "pending" };
  yield* spawn(function*() {
    try {
      yield* call(() => run(() => send));
      result.outcome = "sent";
    } catch (error) {
      result.outcome = "failed";
      result.error = error;
    }
  });
  return result;
}

/** Let real socket events arrive until `ready`, without moving the runtime clock. */
function* until(ready: () => boolean): Operation<void> {
  for (let turn = 0; turn < 1_000 && !ready(); turn++) yield* flush();
  assertEquals(ready(), true, "the socket event never arrived");
}

Deno.test("every byte reaches a peer that answers each chunk, and the answers are read", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(), bytes = new Uint8Array(512 * 1024);
    const peer = yield* listen((socket) => {
      // Slower than the sender, so bytes are still on their way when the last one was written.
      socket.on("data", () => {
        socket.pause();
        if (!socket.writableEnded) socket.write("receipt");
        setTimeout(() => socket.resume(), 1);
      });
      socket.once("end", () => socket.end());
    });
    const result = yield* observed(new TCPMessenger(peer.url, clock).send(bytes));
    let isClosed = false;
    peer.closed.promise.then(() => isClosed = true);
    yield* until(() => peer.receivedBytes === bytes.length || isClosed);
    assertEquals(peer.receivedBytes, bytes.length);
    yield* flush();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS);
    yield* until(() => result.outcome !== "pending");
    assertEquals(result, { outcome: "sent" });
  });
});

Deno.test("with no receipt expected, output ends when the peer was quiet for a second", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock();
    const peer = yield* listen((socket) => {
      socket.once("end", () => socket.end());
    });
    const result = yield* observed(new TCPMessenger(peer.url, clock).send(MESSAGE));
    yield* call(() => peer.reached.promise);
    yield* flush();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS - 1);
    peer.socket!.write("an answer");
    yield* flush();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS - 1);
    assertEquals([peer.sawEnd, result.outcome], [false, "pending"], "an answer starts the quiet time again");
    yield* elapse(clock, 1);
    yield* until(() => result.outcome !== "pending");
    assertEquals([peer.sawEnd, result.outcome], [true, "sent"]);
  });
});

Deno.test("an expected receipt is waited for past the quiet time, and ends output as soon as it is stored", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const witness = hby.makeHab("witness", undefined, { transferable: false });
    const { serder } = hby.makeHab("controller").kever!;
    const said = serder.said!, key = dgKey(serder.pre!, said);
    const receipt = witness.receipt(serder);
    hby.db.rcts.rem(key);
    const peer = yield* listen((socket) => {
      socket.once("end", () => socket.end());
    });
    const messenger = new TCPMessenger(peer.url, clock, runtime.protocol);
    const result = yield* observed(messenger.send(MESSAGE, { receiptOf: said }));
    yield* call(() => peer.reached.promise);
    yield* flush();
    yield* elapse(clock, 5 * TCP_QUIET_LIMIT_MS);
    assertEquals([peer.sawEnd, result.outcome], [false, "pending"], "output stays open for the receipt");
    peer.socket!.write(receipt);
    yield* until(() => result.outcome !== "pending");
    assertEquals([peer.sawEnd, result.outcome], [true, "sent"]);
    assertEquals(hby.db.rcts.get(key).length, 1);
    yield* runtime.close();
    yield* hby.close(true);
  });
});

Deno.test("a receipt whose end only the peer's own end shows is processed", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const witness = hby.makeHab("witness", undefined, { transferable: false });
    const { serder } = hby.makeHab("controller").kever!;
    const said = serder.said!, key = dgKey(serder.pre!, said);
    // KERIpy answers so: the receipt's attachments are not counted, and more could follow.
    const cigars = witness.sign(serder.raw, false) as Cigar[];
    const { pvrsn } = serder;
    const receipt = messagize(receiptEvent(serder.pre!, 0, said, { pvrsn, gvrsn: pvrsn }), { cigars, gvrsn: pvrsn });
    const peer = yield* listen((socket) => {
      socket.once("data", () => socket.write(receipt));
      socket.once("end", () => socket.end());
    });
    const messenger = new TCPMessenger(peer.url, clock, runtime.protocol);
    const result = yield* observed(messenger.send(MESSAGE, { receiptOf: said }));
    yield* call(() => peer.reached.promise);
    yield* flush();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS - 1);
    assertEquals([peer.sawEnd, result.outcome], [false, "pending"]);
    yield* elapse(clock, 1);
    yield* until(() => result.outcome !== "pending");
    assertEquals([result.outcome, hby.db.rcts.get(key).length], ["sent", 1]);
    yield* runtime.close();
    yield* hby.close(true);
  });
});

Deno.test("a peer that never sends the expected receipt fails the send after thirty seconds", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const peer = yield* listen(() => {});
    const messenger = new TCPMessenger(peer.url, clock, runtime.protocol);
    const result = yield* observed(messenger.send(MESSAGE, { receiptOf: "EMissing" }));
    yield* call(() => peer.reached.promise);
    yield* flush();
    yield* elapse(clock, NETWORK_ATTEMPT_LIMIT_MS - 1);
    assertEquals(result.outcome, "pending");
    yield* elapse(clock, 1);
    yield* until(() => result.outcome !== "pending");
    assertInstanceOf(result.error, TransportError);
    assertStringIncludes(result.error.message, "no receipt");
    yield* runtime.close();
    yield* hby.close(true);
  });
});

Deno.test("a peer that never ends its output is left after thirty seconds, and the send counts", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock();
    const peer = yield* listen(() => {});
    const result = yield* observed(new TCPMessenger(peer.url, clock).send(MESSAGE));
    yield* call(() => peer.reached.promise);
    yield* flush();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS);
    yield* until(() => peer.sawEnd);
    yield* elapse(clock, NETWORK_ATTEMPT_LIMIT_MS - 1);
    assertEquals(result.outcome, "pending", "the peer has its whole time");
    yield* elapse(clock, 1);
    yield* until(() => result.outcome !== "pending");
    assertEquals(result, { outcome: "sent" });
    assertEquals(clock.pendingTimers, 0);
  });
});

Deno.test("a reset fails the send, before and after this side ended its output", async () => {
  for (const resetsAfterEnd of [false, true]) {
    await run(function*() {
      const clock = new ManualRuntimeClock();
      const peer = yield* listen((socket) => {
        socket.once(resetsAfterEnd ? "end" : "data", () => socket.resetAndDestroy());
      });
      const result = yield* observed(new TCPMessenger(peer.url, clock).send(MESSAGE));
      yield* call(() => peer.reached.promise);
      yield* flush();
      if (resetsAfterEnd) yield* elapse(clock, TCP_QUIET_LIMIT_MS);
      yield* until(() => result.outcome !== "pending");
      assertInstanceOf(result.error, TransportError);
    });
  }
});

Deno.test("an answer that is not CESR is the peer's failure", async () => {
  await run(function*() {
    const { hby, runtime, clock } = yield* composeRuntime();
    const peer = yield* listen((socket) => {
      socket.once("data", () => socket.end("not CESR"));
    });
    const failure = yield* failureOf(() => new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE));
    assertInstanceOf(failure, TransportError);
    yield* runtime.close();
    yield* hby.close(true);
  });
});
