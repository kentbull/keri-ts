/** A TCP send waits for what its caller expects and for nothing else, ends the connection in order, and fails when the peer does not. */
import { concatBytes } from "cesr-ts";
import { call, type Operation, run, spawn } from "effection";
import { assert, assertEquals, assertInstanceOf, assertStrictEquals, assertStringIncludes } from "jsr:@std/assert";
import { Poster } from "../../../../src/app/delivery/forwarding.ts";
import type { AgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { NETWORK_ATTEMPT_LIMIT_MS } from "../../../../src/app/transport/attempt.ts";
import { NO_RESPONSE, type ReceiptResponse } from "../../../../src/app/transport/expected-response.ts";
import { NodeHttpClient } from "../../../../src/app/transport/node-http-client.ts";
import {
  openTcpConnection,
  sendCesrTcpSocket,
  streamCesrTcp,
} from "../../../../src/app/transport/tcp-egress.ts";
import { TCPMessenger } from "../../../../src/app/transport/tcp-messenger.ts";
import { TransportError } from "../../../../src/app/transport/transport-error.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import { composeRuntime, elapse, failureOf, settle } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";
import { endsAfterSender, listen, observed, openReceipt, type Peer, until } from "../../../support/tcp-peer.ts";

const MESSAGE = new TextEncoder().encode("message");
/** The transport's own limit for the peer's end after ours. */
const LIMIT_MS = NETWORK_ATTEMPT_LIMIT_MS;
/** How long the callers of these tests wait for a response: longer than any limit of the transport. */
const CALLER_LIMIT_MS = 2 * LIMIT_MS;

/** A runtime with one witness and two events of one controller, and what a send of the later one expects. */
function* receiptScene() {
  const { hby, runtime, clock } = yield* composeRuntime();
  const witness = hby.makeHab("witness", undefined, { transferable: false });
  const controller = hby.makeHab("controller");
  const earlier = controller.kever!.serder;
  controller.interact();
  const event = controller.kever!.serder;
  const expects: ReceiptResponse = {
    kind: "receipt",
    receipt: { said: event.said!, witness: witness.pre, index: 0 },
    withinMs: CALLER_LIMIT_MS,
  };
  const stored = ({ pre, said }: typeof event) => hby.db.rcts.get(dgKey(pre!, said!)).length;
  const close = function*(): Operation<void> {
    yield* runtime.close();
    yield* hby.close(true);
  };
  return { hby, runtime, clock, witness, earlier, event, expects, stored, close };
}

/** A handle on the processing of answers that a test holds back. */
interface HeldDispatch {
  /** Processing has begun. */
  entered(): boolean;
  /** Let it go on, or fail with `fault`. */
  release(fault?: Error): void;
}

/** Suspend every exchange escrow pass, which ends the dispatch of each frame, until it is released. */
function holdDispatch(runtime: AgentRuntime): HeldDispatch {
  const gate = Promise.withResolvers<Error | undefined>();
  const pass = runtime.exc.processEscrows.bind(runtime.exc);
  let isEntered = false;
  runtime.exc.processEscrows = function*() {
    isEntered = true;
    const fault = yield* call(() => gate.promise);
    if (fault) throw fault;
    return yield* pass();
  };
  return { entered: () => isEntered, release: (fault) => gate.resolve(fault) };
}

Deno.test("every byte reaches a peer that answers each chunk and reads slower than the sender writes", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(), bytes = new Uint8Array(512 * 1024);
    // The peer reads one chunk each time the test lets it.
    const peer = yield* listen((socket) => {
      socket.on("data", () => {
        socket.pause();
        if (!socket.writableEnded) socket.write("receipt");
      });
      endsAfterSender(socket);
    });
    let atSourceEnd = Infinity;
    const source = async function*() {
      yield bytes;
      atSourceEnd = peer.receivedBytes;
    };
    const result = yield* observed(new TCPMessenger(peer.url, clock).sendSource(source, { expects: NO_RESPONSE }));
    for (let turn = 0; turn < 400 && peer.receivedBytes < bytes.length; turn++) {
      if (peer.isClosed) break;
      peer.socket?.resume();
      yield* settle();
    }
    assert(atSourceEnd < bytes.length, "bytes were still on their way when the last one was written");
    assertEquals(peer.receivedBytes, bytes.length);
    peer.socket!.resume();
    yield* until(() => result.outcome !== "pending");
    assertEquals(result, { outcome: "sent" });
  });
});

Deno.test("with no response expected, output ends with the last byte, whether the peer talks or not", async () => {
  for (const isTalking of [false, true]) {
    await run(function*() {
      const clock = new ManualRuntimeClock();
      const peer = yield* listen((socket) => {
        if (isTalking) socket.once("data", () => socket.write("an answer"));
        endsAfterSender(socket);
      });
      const result = yield* observed(new TCPMessenger(peer.url, clock).send(MESSAGE, { expects: NO_RESPONSE }));
      // The clock never moves: nothing is waited out.
      yield* until(() => result.outcome !== "pending");
      assertEquals([peer.sawEnd, peer.receivedBytes, result.outcome], [true, MESSAGE.length, "sent"]);
      assertEquals(clock.pendingTimers, 0);
    });
  }
});

Deno.test("with no response expected, what the peer sends after our end is still processed", async () => {
  await run(function*() {
    const { runtime, clock, witness, event, stored, close } = yield* receiptScene();
    const peer = yield* listen(() => {});
    const messenger = new TCPMessenger(peer.url, clock, runtime.protocol);
    const result = yield* observed(messenger.send(MESSAGE, { expects: NO_RESPONSE }));
    yield* until(() => peer.sawEnd);
    yield* elapse(clock, LIMIT_MS - 1);
    assertEquals(result.outcome, "pending", "the peer has its whole time to end");
    peer.socket!.end(openReceipt(witness, event));
    yield* until(() => result.outcome !== "pending");
    assertEquals([result.outcome, stored(event)], ["sent", 1]);
    yield* close();
  });
});

Deno.test("an expected receipt keeps output open until it is whole, and not a moment longer", async () => {
  await run(function*() {
    const { runtime, clock, witness, earlier, event, expects, stored, close } = yield* receiptScene();
    const peer = yield* listen(endsAfterSender);
    const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { expects }));
    yield* call(() => peer.reached.promise);
    yield* settle();
    yield* elapse(clock, LIMIT_MS);
    peer.socket!.write(openReceipt(witness, earlier));
    yield* settle();
    yield* elapse(clock, LIMIT_MS - 1);
    assertEquals([peer.sawEnd, result.outcome], [false, "pending"], "the receipt of another event ends nothing");
    const receipt = openReceipt(witness, event);
    peer.socket!.write(receipt.slice(0, -1));
    yield* settle();
    assertEquals(peer.sawEnd, false, "one byte is missing");
    peer.socket!.write(receipt.slice(-1));
    // The clock stands still from here: nothing is waited out.
    yield* until(() => result.outcome !== "pending");
    assertEquals([peer.sawEnd, result.outcome], [true, "sent"]);
    assertEquals([stored(earlier), stored(event)], [1, 1]);
    yield* close();
  });
});

Deno.test("a receipt of two signature groups is stored whole, wherever it is cut", async () => {
  await run(function*() {
    const { hby, runtime, clock, witness, event, expects, stored, close } = yield* receiptScene();
    const other = hby.makeHab("other", undefined, { transferable: false });
    const first = openReceipt(witness, event), second = openReceipt(other, event);
    const wire = concatBytes(first, second.slice(bodySize(second)));
    let cut = 0;
    const peer = yield* listen((socket) => {
      const rest = wire.slice(cut);
      // Cut inside the second group, the bytes show that the receipt goes on, and output stays open for the rest.
      const isWholeAtCut = cut === first.length;
      socket.setNoDelay(true);
      socket.once("data", () => {
        socket.write(wire.slice(0, cut));
        if (!isWholeAtCut) setImmediate(() => socket.write(rest));
      });
      // Output ended for the first group; the second still belongs to the receipt.
      socket.once("end", () => isWholeAtCut ? socket.end(rest) : socket.end());
    });
    const key = dgKey(event.pre!, event.said!);
    // `expected-receipt.test.ts` tries every cut; these cross the body, both counters and both signatures.
    const cuts = Array.from({ length: Math.ceil(wire.length / 10) }, (_, step) => 1 + step * 10);
    for (cut of [...cuts, first.length - 1, first.length, first.length + 1]) {
      hby.db.rcts.rem(key);
      yield* new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { expects });
      assertEquals([cut, stored(event)], [cut, 2]);
    }
    yield* close();
  });
});

/** Bytes of the JSON body at the start of a receipt. */
function bodySize(receipt: Uint8Array): number {
  return new TextDecoder().decode(receipt).indexOf("}") + 1;
}

Deno.test("an expected receipt that does not come in the caller's time fails the send, whatever else arrives", async () => {
  for (const isTalking of [false, true]) {
    await run(function*() {
      const { runtime, clock, witness, earlier, expects, close } = yield* receiptScene();
      const peer = yield* listen(() => {});
      const messenger = new TCPMessenger(peer.url, clock, runtime.protocol);
      const result = yield* observed(messenger.send(MESSAGE, { expects }));
      yield* call(() => peer.reached.promise);
      yield* settle();
      yield* elapse(clock, CALLER_LIMIT_MS - 1);
      if (isTalking) peer.socket!.write(witness.receipt(earlier));
      yield* settle();
      assertEquals([peer.sawEnd, result.outcome], [false, "pending"]);
      yield* elapse(clock, 1);
      yield* until(() => result.outcome !== "pending");
      assertInstanceOf(result.error, TransportError);
      assertStringIncludes(result.error.message, "no response");
      assertEquals(clock.pendingTimers, 0);
      yield* close();
    });
  }
});

Deno.test("a peer that ends its output before the expected receipt fails the send, and what it sent is kept", async () => {
  await run(function*() {
    const { runtime, clock, witness, earlier, expects, stored, close } = yield* receiptScene();
    const peer = yield* listen((socket) => {
      socket.once("data", () => socket.end(openReceipt(witness, earlier)));
    });
    const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { expects }));
    yield* until(() => result.outcome !== "pending");
    assertInstanceOf(result.error, TransportError);
    assertStringIncludes(result.error.message, "before the expected response");
    assertEquals(stored(earlier), 1, "a KERIpy witness would not send it again");
    yield* close();
  });
});

Deno.test("a peer that does not end its output within thirty seconds of ours fails the send, silent or not", async () => {
  for (const isTalking of [false, true]) {
    await run(function*() {
      const clock = new ManualRuntimeClock();
      const peer = yield* listen(() => {});
      const result = yield* observed(new TCPMessenger(peer.url, clock).send(MESSAGE, { expects: NO_RESPONSE }));
      yield* call(() => peer.reached.promise);
      yield* until(() => peer.sawEnd);
      yield* elapse(clock, LIMIT_MS - 1);
      if (isTalking) peer.socket!.write("more");
      yield* settle();
      assertEquals(result.outcome, "pending", "the peer has its whole time");
      yield* elapse(clock, 1);
      yield* until(() => result.outcome !== "pending");
      assertInstanceOf(result.error, TransportError);
      assertStringIncludes(result.error.message, "did not end its output");
      assertEquals(clock.pendingTimers, 0);
    });
  }
});

Deno.test("a peer that never ends its output fails the send although its receipt was processed", async () => {
  await run(function*() {
    const { runtime, clock, witness, event, expects, stored, close } = yield* receiptScene();
    const peer = yield* listen((socket) => {
      socket.once("data", () => socket.write(witness.receipt(event)));
    });
    const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { expects }));
    yield* until(() => peer.sawEnd && stored(event) === 1);
    yield* elapse(clock, LIMIT_MS);
    yield* until(() => result.outcome !== "pending");
    assertInstanceOf(result.error, TransportError);
    assertStringIncludes(result.error.message, "did not end its output");
    yield* close();
  });
});

Deno.test("a socket that does not close after both sides ended is not waited for longer than the peer", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock();
    const peer = yield* listen((socket) => socket.once("data", () => socket.end()));
    const send = call(function*() {
      const connection = yield* openTcpConnection(peer.url, clock);
      connection.socket.resume();
      const neverCloses = { ...connection, closed: new Promise<void>(() => {}) };
      yield* sendCesrTcpSocket(neverCloses, async function*() {
        yield MESSAGE;
      }, clock);
    });
    const result = yield* observed(send);
    yield* call(() => peer.reached.promise);
    yield* until(() => peer.isClosed);
    yield* elapse(clock, LIMIT_MS - 1);
    assertEquals(result.outcome, "pending");
    yield* elapse(clock, 1);
    yield* until(() => result.outcome !== "pending");
    assertInstanceOf(result.error, TransportError);
  });
});

Deno.test("a reset fails the send, before and after this side ended its output", async () => {
  await run(function*() {
    const { runtime, clock, close } = yield* receiptScene();
    for (const resetsAt of ["data", "end"]) {
      for (const protocol of [null, runtime.protocol]) {
        const peer = yield* listen((socket) => {
          socket.once(resetsAt, () => socket.resetAndDestroy());
        });
        const result = yield* observed(
          new TCPMessenger(peer.url, clock, protocol).send(MESSAGE, { expects: NO_RESPONSE }),
        );
        yield* call(() => peer.reached.promise);
        yield* until(() => result.outcome !== "pending");
        assertInstanceOf(result.error, TransportError);
      }
    }
    yield* close();
  });
});

Deno.test("a reset after the expected receipt arrived does not fail the send", async () => {
  await run(function*() {
    const { runtime, clock, witness, earlier, event, expects, stored, close } = yield* receiptScene();
    // The second message is cut short by the reset; the receipt before it is whole.
    const next = openReceipt(witness, earlier).slice(0, 50);
    for (const answer of [openReceipt(witness, event), concatBytes(openReceipt(witness, event), next)]) {
      runtime.hby.db.rcts.rem(dgKey(event.pre!, event.said!));
      const peer = yield* listen((socket) => {
        socket.once("data", () => socket.write(answer));
        socket.once("end", () => socket.resetAndDestroy());
      });
      const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { expects }));
      yield* until(() => result.outcome !== "pending");
      assertEquals([result, stored(event)], [{ outcome: "sent" }, 1]);
    }
    yield* close();
  });
});

Deno.test("a send completes only when the peer's last answer was processed, and fails when that fails", async () => {
  for (const fault of [undefined, new Error("dispatch fault"), new TransportError("nested transport fault")]) {
    await run(function*() {
      const { runtime, clock, witness, event, close } = yield* receiptScene();
      const dispatch = holdDispatch(runtime);
      const peer = yield* listen((socket) => {
        socket.once("end", () => socket.end(openReceipt(witness, event)));
      });
      const result = yield* observed(
        new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { expects: NO_RESPONSE }),
      );
      yield* call(() => peer.reached.promise);
      yield* until(() => dispatch.entered() && peer.isClosed);
      yield* settle();
      assertEquals(result.outcome, "pending");
      dispatch.release(fault);
      yield* until(() => result.outcome !== "pending");
      assertStrictEquals(result.error, fault);
      yield* close();
    });
  }
});

Deno.test("an answer cut short fails the send although the peer ended its output after ours", async () => {
  await run(function*() {
    const { runtime, clock, witness, earlier, event, close } = yield* receiptScene();
    const dispatch = holdDispatch(runtime);
    const answer = concatBytes(openReceipt(witness, event), openReceipt(witness, earlier).slice(0, -1));
    const peer = yield* listen((socket) => {
      socket.once("end", () => socket.end(answer));
    });
    const result = yield* observed(
      new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { expects: NO_RESPONSE }),
    );
    yield* call(() => peer.reached.promise);
    yield* until(() => dispatch.entered() && peer.isClosed);
    yield* settle();
    dispatch.release();
    yield* until(() => result.outcome !== "pending");
    assertInstanceOf(result.error, TransportError);
    assertStringIncludes(result.error.message, "unreadable");
    yield* close();
  });
});

Deno.test("an answer that is not CESR is the peer's failure", async () => {
  await run(function*() {
    const { runtime, clock, close } = yield* receiptScene();
    const peer = yield* listen((socket) => {
      socket.once("data", () => socket.end("not CESR"));
    });
    const failure = yield* failureOf(() =>
      new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { expects: NO_RESPONSE })
    );
    assertInstanceOf(failure, TransportError);
    assertStringIncludes(failure.message, "unreadable");
    yield* close();
  });
});

Deno.test("a reset while the source is still open fails the send at once", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock();
    const peer = yield* listen((socket) => {
      socket.once("data", () => socket.resetAndDestroy());
    });
    const source = async function*(signal: AbortSignal) {
      yield MESSAGE;
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const result = yield* observed(streamCesrTcp(peer.url, source, clock));
    yield* until(() => result.outcome !== "pending");
    assertInstanceOf(result.error, TransportError);
  });
});

Deno.test("a response can only be expected by a messenger with a protocol processor", async () => {
  await run(function*() {
    const messenger = new TCPMessenger("tcp://127.0.0.1:1", new ManualRuntimeClock());
    const receipt = { said: "ESaid", witness: "BWitness", index: 0 };
    const expects: ReceiptResponse = { kind: "receipt", receipt, withinMs: CALLER_LIMIT_MS };
    const failure = yield* failureOf(() => messenger.send(MESSAGE, { expects }));
    assertStringIncludes(failure.message, "requires a protocol processor");
  });
});

Deno.test("closing the Poster ends the TCP send it is in", async () => {
  await run(function*() {
    const { hby, runtime, clock, close } = yield* receiptScene();
    const recipient = hby.makeHab("recipient").pre, src = hby.makeHab("sender");
    const peer = yield* listen(() => {});
    hby.db.ends.pin([recipient, Roles.controller, recipient], { allowed: true });
    hby.db.locs.pin([recipient, Schemes.tcp], { url: peer.url });
    const poster = new Poster(hby, null, runtime.protocol, new NodeHttpClient(), clock, null);
    poster.send({ src: src.pre, dest: recipient, topic: "", msg: src.kever!.serder.raw });
    const pass = yield* observed(poster.process());
    yield* call(() => peer.reached.promise);
    const closing = yield* observed(poster.close());
    yield* until(() => closing.outcome !== "pending");
    assertEquals([closing.outcome, pass.outcome, clock.pendingTimers], ["sent", "failed", 0]);
    yield* close();
  });
});
