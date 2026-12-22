/** A TCP send reads what the peer answers, ends the connection in order, and fails when the peer does not. */
import { concatBytes } from "cesr-ts";
import { call, type Operation, run, spawn } from "effection";
import { assert, assertEquals, assertInstanceOf, assertStrictEquals, assertStringIncludes } from "jsr:@std/assert";
import { Poster } from "../../../../src/app/delivery/forwarding.ts";
import type { AgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { NETWORK_ATTEMPT_LIMIT_MS } from "../../../../src/app/transport/attempt.ts";
import type { ExpectedReceipt } from "../../../../src/app/transport/expected-receipt.ts";
import { NodeHttpClient } from "../../../../src/app/transport/node-http-client.ts";
import {
  openTcpConnection,
  receivedTcpBytes,
  sendCesrTcpSocket,
  streamCesrTcp,
  TCP_QUIET_LIMIT_MS,
} from "../../../../src/app/transport/tcp-egress.ts";
import { TCPMessenger } from "../../../../src/app/transport/tcp-messenger.ts";
import { TransportError } from "../../../../src/app/transport/transport-error.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import { composeRuntime, elapse, failureOf, flush } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";
import { endsAfterSender, listen, observed, openReceipt, type Peer, until } from "../../../support/tcp-peer.ts";

const MESSAGE = new TextEncoder().encode("message");
const LIMIT_MS = NETWORK_ATTEMPT_LIMIT_MS;

/** A runtime with one witness and two events of one controller, and what a send of the later one expects. */
function* receiptScene() {
  const { hby, runtime, clock } = yield* composeRuntime();
  const witness = hby.makeHab("witness", undefined, { transferable: false });
  const controller = hby.makeHab("controller");
  const earlier = controller.kever!.serder;
  controller.interact();
  const event = controller.kever!.serder;
  const receiptOf: ExpectedReceipt = { said: event.said!, witness: witness.pre, index: 0 };
  const stored = ({ pre, said }: typeof event) => hby.db.rcts.get(dgKey(pre!, said!)).length;
  const close = function*(): Operation<void> {
    yield* runtime.close();
    yield* hby.close(true);
  };
  return { hby, runtime, clock, witness, earlier, event, receiptOf, stored, close };
}

/** A send whose answers the test counts, so that it can prove that one was read before it moves the clock. */
class CountedAnswers {
  read = 0;

  constructor(private readonly peer: Peer, private readonly clock: ManualRuntimeClock) {}

  /** Send `source` with no receipt expected, reading the answers without processing them. */
  *send(source: () => AsyncGenerator<Uint8Array>): Operation<void> {
    yield* call(function*(this: CountedAnswers) {
      const { clock } = this, connection = yield* openTcpConnection(this.peer.url, clock);
      const reading = yield* spawn(() =>
        call(async () => {
          for await (const _ of receivedTcpBytes(connection, clock, connection.signal)) this.read++;
        })
      );
      yield* sendCesrTcpSocket(connection, source, clock);
      yield* reading;
    }.bind(this));
  }

  /** Let the peer answer, and return once the answer was read. */
  *answer(): Operation<void> {
    const before = this.read;
    this.peer.socket!.write("an answer");
    yield* until(() => this.read > before);
    yield* flush();
  }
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
    const result = yield* observed(new TCPMessenger(peer.url, clock).sendSource(source));
    for (let turn = 0; turn < 400 && peer.receivedBytes < bytes.length; turn++) {
      if (peer.isClosed) break;
      peer.socket?.resume();
      yield* flush();
    }
    assert(atSourceEnd < bytes.length, "bytes were still on their way when the last one was written");
    assertEquals(peer.receivedBytes, bytes.length);
    peer.socket!.resume();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS);
    yield* until(() => result.outcome !== "pending");
    assertEquals(result, { outcome: "sent" });
  });
});

Deno.test("with no receipt expected, output ends when the peer was quiet for a second", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(), lastChunk = Promise.withResolvers<void>();
    const peer = yield* listen(endsAfterSender);
    const answers = new CountedAnswers(peer, clock);
    const result = yield* observed(answers.send(async function*() {
      yield MESSAGE;
      await lastChunk.promise;
    }));
    yield* call(() => peer.reached.promise);
    yield* elapse(clock, 5 * TCP_QUIET_LIMIT_MS);
    lastChunk.resolve();
    yield* flush();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS - 1);
    yield* flush();
    assertEquals(peer.sawEnd, false, "silence while this side still wrote does not count");
    yield* answers.answer();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS - 1);
    yield* flush();
    assertEquals([peer.sawEnd, result.outcome], [false, "pending"], "an answer starts the quiet time again");
    yield* elapse(clock, 1);
    yield* until(() => result.outcome !== "pending");
    assertEquals([peer.sawEnd, result.outcome], [true, "sent"]);
  });
});

Deno.test("with no receipt expected, output ends after thirty seconds although the peer keeps answering", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(), stepMs = TCP_QUIET_LIMIT_MS / 2;
    const peer = yield* listen(endsAfterSender);
    const answers = new CountedAnswers(peer, clock);
    const result = yield* observed(answers.send(async function*() {
      yield MESSAGE;
    }));
    yield* call(() => peer.reached.promise);
    yield* flush();
    for (let passed = stepMs; passed < LIMIT_MS; passed += stepMs) {
      yield* elapse(clock, stepMs);
      yield* answers.answer();
    }
    assertEquals(peer.sawEnd, false);
    yield* elapse(clock, stepMs);
    yield* until(() => result.outcome !== "pending");
    assertEquals([peer.sawEnd, result.outcome], [true, "sent"]);
  });
});

Deno.test("a peer whose answer is still being processed is not quiet", async () => {
  await run(function*() {
    const { runtime, clock, witness, event, close } = yield* receiptScene();
    const dispatch = holdDispatch(runtime);
    const peer = yield* listen((socket) => {
      socket.once("data", () => socket.write(witness.receipt(event)));
      endsAfterSender(socket);
    });
    const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE));
    yield* until(dispatch.entered);
    yield* elapse(clock, 5 * TCP_QUIET_LIMIT_MS);
    assertEquals(peer.sawEnd, false, "more of the answer may be waiting behind what is processed");
    dispatch.release();
    yield* flush();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS - 1);
    assertEquals(peer.sawEnd, false, "the quiet time starts when the processing ends");
    yield* elapse(clock, 1);
    yield* until(() => result.outcome !== "pending");
    assertEquals(result, { outcome: "sent" });
    yield* close();
  });
});

Deno.test("processing an answer for thirty seconds ends output all the same", async () => {
  await run(function*() {
    const { runtime, clock, witness, event, close } = yield* receiptScene();
    const dispatch = holdDispatch(runtime);
    const peer = yield* listen((socket) => {
      socket.once("data", () => socket.write(witness.receipt(event)));
      endsAfterSender(socket);
    });
    const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE));
    yield* until(dispatch.entered);
    yield* elapse(clock, LIMIT_MS - 1);
    assertEquals(peer.sawEnd, false);
    yield* elapse(clock, 1);
    yield* until(() => peer.sawEnd);
    dispatch.release();
    yield* until(() => result.outcome !== "pending");
    assertEquals(result, { outcome: "sent" });
    yield* close();
  });
});

Deno.test("an expected receipt is waited for past the quiet time, and ends output as soon as it is whole", async () => {
  await run(function*() {
    const { runtime, clock, witness, earlier, event, receiptOf, stored, close } = yield* receiptScene();
    const peer = yield* listen(endsAfterSender);
    const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { receiptOf }));
    yield* call(() => peer.reached.promise);
    yield* flush();
    yield* elapse(clock, 5 * TCP_QUIET_LIMIT_MS);
    peer.socket!.write(openReceipt(witness, earlier));
    yield* flush();
    yield* elapse(clock, 5 * TCP_QUIET_LIMIT_MS);
    assertEquals([peer.sawEnd, result.outcome], [false, "pending"], "the receipt of another event ends nothing");
    const receipt = openReceipt(witness, event);
    peer.socket!.write(receipt.slice(0, -1));
    yield* flush();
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
    const { hby, runtime, clock, witness, event, receiptOf, stored, close } = yield* receiptScene();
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
      yield* new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { receiptOf });
      assertEquals([cut, stored(event)], [cut, 2]);
    }
    yield* close();
  });
});

/** Bytes of the JSON body at the start of a receipt. */
function bodySize(receipt: Uint8Array): number {
  return new TextDecoder().decode(receipt).indexOf("}") + 1;
}

Deno.test("an expected receipt that does not come in thirty seconds fails the send, whatever else arrives", async () => {
  for (const isTalking of [false, true]) {
    await run(function*() {
      const { runtime, clock, witness, earlier, receiptOf, close } = yield* receiptScene();
      const peer = yield* listen(() => {});
      const messenger = new TCPMessenger(peer.url, clock, runtime.protocol);
      const result = yield* observed(messenger.send(MESSAGE, { receiptOf }));
      yield* call(() => peer.reached.promise);
      yield* flush();
      yield* elapse(clock, LIMIT_MS - 1);
      if (isTalking) peer.socket!.write(witness.receipt(earlier));
      yield* flush();
      assertEquals([peer.sawEnd, result.outcome], [false, "pending"]);
      yield* elapse(clock, 1);
      yield* until(() => result.outcome !== "pending");
      assertInstanceOf(result.error, TransportError);
      assertStringIncludes(result.error.message, "no receipt");
      assertEquals(clock.pendingTimers, 0);
      yield* close();
    });
  }
});

Deno.test("a peer that ends its output before the expected receipt fails the send, and what it sent is kept", async () => {
  await run(function*() {
    const { runtime, clock, witness, earlier, receiptOf, stored, close } = yield* receiptScene();
    const peer = yield* listen((socket) => {
      socket.once("data", () => socket.end(openReceipt(witness, earlier)));
    });
    const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { receiptOf }));
    yield* until(() => result.outcome !== "pending");
    assertInstanceOf(result.error, TransportError);
    assertStringIncludes(result.error.message, "before the expected receipt");
    assertEquals(stored(earlier), 1, "a KERIpy witness would not send it again");
    yield* close();
  });
});

Deno.test("a peer that does not end its output within thirty seconds of ours fails the send, silent or not", async () => {
  for (const isTalking of [false, true]) {
    await run(function*() {
      const clock = new ManualRuntimeClock();
      const peer = yield* listen(() => {});
      const result = yield* observed(new TCPMessenger(peer.url, clock).send(MESSAGE));
      yield* call(() => peer.reached.promise);
      yield* flush();
      yield* elapse(clock, TCP_QUIET_LIMIT_MS);
      yield* until(() => peer.sawEnd);
      yield* elapse(clock, LIMIT_MS - 1);
      if (isTalking) peer.socket!.write("more");
      yield* flush();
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
    const { runtime, clock, witness, event, receiptOf, stored, close } = yield* receiptScene();
    const peer = yield* listen((socket) => {
      socket.once("data", () => socket.write(witness.receipt(event)));
    });
    const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { receiptOf }));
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
    yield* flush();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS);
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
        const result = yield* observed(new TCPMessenger(peer.url, clock, protocol).send(MESSAGE));
        yield* call(() => peer.reached.promise);
        yield* flush();
        if (resetsAt === "end") yield* elapse(clock, TCP_QUIET_LIMIT_MS);
        yield* until(() => result.outcome !== "pending");
        assertInstanceOf(result.error, TransportError);
      }
    }
    yield* close();
  });
});

Deno.test("a reset after the expected receipt arrived does not fail the send", async () => {
  await run(function*() {
    const { runtime, clock, witness, earlier, event, receiptOf, stored, close } = yield* receiptScene();
    // The second message is cut short by the reset; the receipt before it is whole.
    const next = openReceipt(witness, earlier).slice(0, 50);
    for (const answer of [openReceipt(witness, event), concatBytes(openReceipt(witness, event), next)]) {
      runtime.hby.db.rcts.rem(dgKey(event.pre!, event.said!));
      const peer = yield* listen((socket) => {
        socket.once("data", () => socket.write(answer));
        socket.once("end", () => socket.resetAndDestroy());
      });
      const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE, { receiptOf }));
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
      const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE));
      yield* call(() => peer.reached.promise);
      yield* flush();
      yield* elapse(clock, TCP_QUIET_LIMIT_MS);
      yield* until(() => dispatch.entered() && peer.isClosed);
      yield* flush();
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
    const result = yield* observed(new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE));
    yield* call(() => peer.reached.promise);
    yield* flush();
    yield* elapse(clock, TCP_QUIET_LIMIT_MS);
    yield* until(() => dispatch.entered() && peer.isClosed);
    yield* flush();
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
    const failure = yield* failureOf(() => new TCPMessenger(peer.url, clock, runtime.protocol).send(MESSAGE));
    assertInstanceOf(failure, TransportError);
    assertStringIncludes(failure.message, "unreadable");
    yield* close();
  });
});

Deno.test("a failed read of an answer nobody processes fails the send at once", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(), now = clock.now.bind(clock);
    const peer = yield* listen(() => {});
    const written = Promise.withResolvers<void>();
    const source = async function*(signal: AbortSignal) {
      yield MESSAGE;
      written.resolve();
      await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    };
    const result = yield* observed(streamCesrTcp(peer.url, source, clock));
    yield* call(() => Promise.all([written.promise, peer.reached.promise]));
    // Only the reader asks for the time while the source has not ended.
    clock.now = () => {
      clock.now = now;
      throw new Error("clock infrastructure fault");
    };
    peer.socket!.write("an answer");
    yield* until(() => result.outcome !== "pending");
    assertInstanceOf(result.error, TransportError);
  });
});

Deno.test("a receipt can only be expected by a messenger with a protocol processor", async () => {
  await run(function*() {
    const messenger = new TCPMessenger("tcp://127.0.0.1:1", new ManualRuntimeClock());
    const receiptOf = { said: "ESaid", witness: "BWitness", index: 0 };
    const failure = yield* failureOf(() => messenger.send(MESSAGE, { receiptOf }));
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
