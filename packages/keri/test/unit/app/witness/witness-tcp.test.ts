/** One TCP connection of a witness host: what it answers on its own socket, what it waits for, and when it gives up. */
import { type CesrFrame, concatBytes, Diger, parseBytes, type SerderKERI, Vrsn_1_0 } from "cesr-ts";
import { call, type Operation, run, sleep, spawn } from "effection";
import { assert, assertEquals, assertExists } from "jsr:@std/assert";
import { createConnection, type Socket } from "node:net";
import { createProtocolHandler } from "../../../../../hosting/src/http/protocol-handler.ts";
import { type ListeningAddress, startWitnessTcpServer } from "../../../../../tufa/src/host/witness-tcp.ts";
import { acceptedEventReplayMessage, type Hab, type Habery } from "../../../../src/app/identity/habbing.ts";
import { type AgentRuntime, runAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import type { AgentCue } from "../../../../src/core/cues.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { incept as inceptRegistry, issue } from "../../../../src/core/protocol-vdr-eventing.ts";
import {
  composeRuntime,
  elapse,
  reachable,
  sentBy,
  temporaryHabery,
  tocks,
} from "../../../support/packet-runtime.ts";

type OperationValue<T> = T extends Generator<unknown, infer R> ? R : never;

const LIMIT_MS = 30_000;

/** The peer's end of one connection. */
interface Peer {
  socket: Socket;
  /** Every complete message received so far, and what names it. */
  frames(): CesrFrame[];
  received(): { ilk: string | null; said: string | null }[];
  closed(): boolean;
}

/** Wait, in real time, for something that crosses a real socket. */
function* until(what: string, holds: () => boolean): Operation<void> {
  for (let wait = 0; wait < 400; wait++) {
    if (holds()) return;
    yield* sleep(5);
  }
  throw new Error(`Timed out waiting: ${what}`);
}

/** A witness host over a manual clock and one real listener. */
function* tcpHost() {
  const scene = yield* composeRuntime({ enableMailboxStore: true });
  const source = yield* temporaryHabery();
  const { hby, runtime } = scene;
  const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
  const controller = source.makeHab("controller", undefined, { toad: 1, wits: [witness.pre] });
  // It has no witnesses, so a query about it is answerable as soon as its event is accepted.
  const subject = source.makeHab("subject");
  runtime.cues.clear();
  const listening = new Deck<ListeningAddress>();
  const refusals: string[] = [], sockets: Socket[] = [];
  const server = yield* spawn(() =>
    startWitnessTcpServer(0, "127.0.0.1", runtime, witness, {
      onRefusal: (reason) => refusals.push(reason),
      listening,
    })
  );
  yield* listening.nonEmpty();
  const { port } = listening.pull()!;
  return {
    ...scene,
    source,
    witness,
    controller,
    subject,
    refusals,
    server,
    /** Connect a peer that keeps its write side open. */
    *connect(): Operation<Peer> {
      const socket = createConnection({ port, host: "127.0.0.1" });
      sockets.push(socket);
      const parts: Uint8Array[] = [];
      const frames = () => parts.length ? parseBytes(concatBytes(...parts)) : [];
      let connected = false, closed = false;
      socket.on("data", (part) => parts.push(Uint8Array.from(part)));
      socket.on("error", () => {});
      socket.once("connect", () => connected = true);
      socket.once("close", () => closed = true);
      yield* until("connected", () => connected);
      return {
        socket,
        frames,
        received: () => frames().map(identity),
        closed: () => closed,
      };
    },
    *close(): Operation<void> {
      for (const socket of sockets) socket.destroy();
      yield* server.halt();
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    },
  };
}

type TcpHost = OperationValue<ReturnType<typeof tcpHost>>;

function identity({ body }: CesrFrame): { ilk: string | null; said: string | null } {
  return { ilk: body.ilk ?? null, said: String(body.ilk === "rct" ? body.ked?.d : body.said) };
}

/** The wire of the event `pre` accepted at `sn` in `hby`. */
function eventWire(hby: Habery, pre: string, sn: number): Uint8Array {
  return acceptedEventReplayMessage(hby, pre, sn).message;
}

/** The inception of `subject` carrying only the signature `signer` makes at `index`. */
function inceptionSignedBy(subject: Hab, signer: Hab, index: number): Uint8Array {
  const serder = subject.db.getEvtSerder(subject.pre, subject.db.kels.getLast(subject.pre, 0)!) as SerderKERI;
  const sigers = signer.sign(serder.raw, true);
  return messagize(serder, { sigers: [sigers[index]], gvrsn: Vrsn_1_0, pipelined: true });
}

/** Suspend the first exchange escrow pass, the part that can wait for I/O, until `release` is called. */
function holdFirstEscrowPass(runtime: AgentRuntime): { entered: () => boolean; release: () => void } {
  const gate = Promise.withResolvers<void>();
  const pass = runtime.exc.processEscrows.bind(runtime.exc);
  let passes = 0;
  runtime.exc.processEscrows = function*() {
    passes++;
    if (passes === 1) yield* call(() => gate.promise);
    return yield* pass();
  };
  return { entered: () => passes > 0, release: () => gate.resolve() };
}

/** Far more than the socket buffers of one connection hold, so a peer that does not read stops the write. */
const LARGE_ANSWER_BYTES = 40_000_000;

/** Have `peer` ask for a large answer, read none of it, and wait until the write is under way. */
function* beginUnreadAnswer({ runtime, source, controller }: TcpHost, peer: Peer): Operation<void> {
  const answer = runtime.respondant.answer;
  let isWriting = false;
  runtime.respondant.answer = () => {
    isWriting = true;
    return [new Uint8Array(LARGE_ANSWER_BYTES)];
  };
  peer.socket.pause();
  peer.socket.write(eventWire(source, controller.pre, 0));
  yield* until("the answer is being written", () => isWriting);
  runtime.respondant.answer = answer;
  yield* sleep(100); // Nothing shows that the socket buffers are full; too short a wait only makes the test easier.
}

function kinds(cues: Iterable<AgentCue>): string[] {
  return [...cues].map(({ kin }) => kin);
}

Deno.test("an event's receipts are written on its own connection and owed to nobody else", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { hby, runtime, source, controller } = host;
    try {
      const peer = yield* host.connect();
      peer.socket.write(eventWire(source, controller.pre, 0));
      yield* until("the receipts", () => peer.received().length === 2);
      const said = controller.kever!.said;
      assertEquals(
        peer.received(),
        [{ ilk: "rct", said }, { ilk: "rct", said }],
        "the receipt, then the witness's own",
      );
      assertEquals(hby.db.wigs.get([controller.pre, said]).length, 1);
      assertEquals([runtime.cues.empty, runtime.postman.evts.length, runtime.replies.size], [true, 0, 0]);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("a query waiting for state is answered on its connection when another connection brings the event", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { runtime, clock, source, subject, witness } = host;
    try {
      subject.interact();
      const asker = yield* host.connect(), other = yield* host.connect();
      asker.socket.write(eventWire(source, subject.pre, 0));
      asker.socket.write(subject.query(subject.pre, witness.pre, { route: "logs", q: { s: "1" } }));
      yield* until("the query waits", () => runtime.replies.size === 1 && asker.received().length === 1);
      yield* spawn(() => runAgentRuntime(runtime, { hab: witness, pollMailbox: false }));
      yield* tocks(clock);
      // The exchange escrow pass that follows the answer is suspended: the answer is already with its asker.
      let entered = false;
      runtime.exc.processEscrows = function*() {
        entered = true;
        return yield* call(() => new Promise<never>(() => {}));
      };
      other.socket.write(eventWire(source, subject.pre, 1));
      yield* until("the answer", () => asker.received().length === 3);
      assert(entered, "the escrow pass had not finished");
      const saids = [0, 1].map((sn) => source.db.kels.getLast(subject.pre, sn)!);
      assertEquals(asker.received().slice(1).map(({ said }) => said), saids);
      assertEquals([runtime.respondant.hasPending, runtime.postman.evts.length], [false, 0]);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("an answer and the next message that arrive together are both handled", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { hby, runtime, source, subject, witness } = host;
    try {
      subject.interact();
      const other = source.makeHab("other", undefined, { toad: 1, wits: [witness.pre] });
      const asker = yield* host.connect();
      asker.socket.write(eventWire(source, subject.pre, 0));
      asker.socket.write(subject.query(subject.pre, witness.pre, { route: "logs", q: { s: "1" } }));
      yield* until("the query waits", () => runtime.replies.size === 1);
      asker.socket.write(eventWire(source, other.pre, 0));
      yield* runtime.reactor.processBytes(eventWire(source, subject.pre, 1), { local: true, escrows: true });
      yield* until("the answer and the receipts", () => asker.received().length === 5);
      assertEquals(hby.db.getKever(other.pre)?.sn, 0);
      assertEquals(runtime.replies.size, 0);
      assertEquals(asker.closed(), false);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("a query nothing answers ends its connection after its limit, and a later answer goes by the Poster", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { hby, runtime, clock, source, subject, witness, refusals } = host;
    try {
      subject.interact();
      const asker = yield* host.connect();
      asker.socket.write(eventWire(source, subject.pre, 0));
      asker.socket.write(subject.query(subject.pre, witness.pre, { route: "logs", q: { s: "1" } }));
      yield* until("the query waits", () => runtime.replies.size === 1);
      yield* elapse(clock, LIMIT_MS - 1);
      assertEquals([asker.closed(), runtime.replies.size], [false, 1]);
      yield* elapse(clock, 1);
      yield* until("the connection ends", () => asker.closed());
      assertEquals([refusals, runtime.replies.size, hby.db.qnfs.cnt()], [["peer"], 0, 1]);

      yield* runtime.reactor.processBytes(eventWire(source, subject.pre, 1), { local: true, escrows: true });
      assert(kinds(runtime.cues).includes("replay"), "the background workers own the late answer");
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("a peer that leaves while its query waits leaves no claim", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { runtime, source, controller, witness } = host;
    try {
      const asker = yield* host.connect();
      asker.socket.write(eventWire(source, controller.pre, 0));
      asker.socket.write(controller.query(controller.pre, witness.pre, { route: "logs", q: { s: "1" } }));
      yield* until("the query waits", () => runtime.replies.size === 1);
      asker.socket.resetAndDestroy();
      yield* until("the claim is gone", () => runtime.replies.size === 0);
      assertEquals(host.refusals, ["peer"]);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("a mailbox query on a TCP connection is answered with nothing and leaves nothing behind", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { hby, runtime, source, controller, witness } = host;
    try {
      const peer = yield* host.connect();
      peer.socket.write(
        controller.query(controller.pre, witness.pre, { route: "mbx", q: { topics: { "/reply": 0 } } }),
      );
      peer.socket.write(eventWire(source, controller.pre, 0));
      yield* until("the later event's receipts", () => peer.received().length === 2);
      assertExists(hby.db.getKever(controller.pre));
      peer.socket.write(
        controller.query(controller.pre, witness.pre, { route: "mbx", q: { topics: { "/reply": 0 } } }),
      );
      controller.interact();
      peer.socket.write(eventWire(source, controller.pre, 1));
      yield* until("the next event's receipts", () => peer.received().length === 4);
      assertEquals([kinds(runtime.cues), runtime.replies.size], [[], 0]);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("a connection that sends nothing ends after its limit, which any received bytes renew", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { clock, source, controller, refusals } = host;
    try {
      const peer = yield* host.connect();
      yield* until("the connection waits", () => clock.pendingTimers === 1);
      yield* elapse(clock, LIMIT_MS - 1);
      const wire = eventWire(source, controller.pre, 0);
      peer.socket.write(wire.slice(0, 100));
      yield* sleep(50); // Nothing shows that a partial message was read; too short a wait fails the next assertion.
      yield* elapse(clock, LIMIT_MS - 1);
      assertEquals(peer.closed(), false, "part of a message counts as input");
      peer.socket.write(wire.slice(100));
      yield* until("the receipts", () => peer.received().length === 2);
      yield* elapse(clock, LIMIT_MS - 1);
      assertEquals(peer.closed(), false);
      yield* elapse(clock, 1);
      yield* until("the connection ends", () => peer.closed());
      assertEquals(refusals, ["peer"]);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("an event completed by its second signed copy is receipted, although neither copy was accepted itself", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { hby, runtime, clock, source, witness } = host;
    try {
      const pair = source.makeHab("pair", undefined, {
        icount: 2,
        isith: "2",
        ncount: 2,
        nsith: "2",
        toad: 1,
        wits: [witness.pre],
      });
      reachable(runtime, pair);
      const sent = sentBy(runtime);
      yield* spawn(() => runAgentRuntime(runtime, { hab: witness, pollMailbox: false }));
      yield* tocks(clock);
      const peer = yield* host.connect();
      peer.socket.write(inceptionSignedBy(pair, pair, 0));
      yield* until("the first copy waits", () => hby.db.pses.cnt() === 1);
      peer.socket.write(inceptionSignedBy(pair, pair, 1));
      yield* until("the event is accepted", () => hby.db.getKever(pair.pre) !== null);
      yield* tocks(clock);
      assertEquals(hby.db.wigs.get([pair.pre, pair.kever!.said]).length, 1, "the witness signed");
      assertEquals(sent.map(({ dest, topic }) => [dest, topic]), [[pair.pre, "/receipt"], [pair.pre, "/receipt"]]);
      assertEquals([peer.closed(), runtime.replies.size], [false, 0]);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("a badly signed copy of an event cannot take the receipts of the real one", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { hby, runtime, clock, source, controller, witness } = host;
    try {
      const stranger = source.makeHab("stranger");
      reachable(runtime, controller);
      const sent = sentBy(runtime);
      const pass = holdFirstEscrowPass(runtime);
      const forger = yield* host.connect();
      forger.socket.write(inceptionSignedBy(controller, stranger, 0));
      yield* until("the forged copy is in its escrow pass", pass.entered);
      yield* runtime.reactor.processBytes(eventWire(source, controller.pre, 0), { local: true, escrows: true });
      assertExists(hby.db.getKever(controller.pre));
      pass.release();
      yield* until("the forged copy is settled", () => runtime.replies.size === 0);
      yield* spawn(() => runAgentRuntime(runtime, { hab: witness, pollMailbox: false }));
      yield* tocks(clock);
      assertEquals(forger.received(), []);
      assertEquals(hby.db.wigs.get([controller.pre, controller.kever!.said]).length, 1);
      assertEquals(sent.map(({ dest }) => dest), [controller.pre, controller.pre]);
    } finally {
      yield* host.close();
    }
  });
});

/** The ways a peer leaves while its answer is being written. */
const DEPARTURES: { name: string; leave(socket: Socket): void }[] = [
  { name: "resets", leave: (socket) => socket.resetAndDestroy() },
  { name: "closes", leave: (socket) => socket.destroy() },
];

for (const { name, leave } of DEPARTURES) {
  Deno.test(`a peer that ${name} while its answer is written ends only its own connection`, async () => {
    await run(function*() {
      const host = yield* tcpHost();
      const { source, subject, refusals } = host;
      try {
        const leaver = yield* host.connect();
        yield* beginUnreadAnswer(host, leaver);
        leave(leaver.socket);
        yield* until("the connection ends", () => refusals.length === 1);
        assertEquals(refusals, ["peer"]);
        const next = yield* host.connect();
        next.socket.write(eventWire(source, subject.pre, 0));
        yield* until("the next peer's receipt", () => next.received().length === 1);
      } finally {
        yield* host.close();
      }
    });
  });

  Deno.test(`a listener stopped as a peer ${name} during its answer stops cleanly`, async () => {
    await run(function*() {
      const host = yield* tcpHost();
      try {
        const leaver = yield* host.connect();
        yield* beginUnreadAnswer(host, leaver);
        leave(leaver.socket);
      } finally {
        yield* host.close();
      }
    });
  });
}

Deno.test("a listener stopped while an answer is being written stops cleanly", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    try {
      yield* beginUnreadAnswer(host, yield* host.connect());
      yield* host.server.halt();
      assertEquals(host.refusals, []);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("a peer that stops reading its answer loses its connection after the limit, and its claim before the write", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { runtime, clock, refusals } = host;
    try {
      const peer = yield* host.connect();
      yield* beginUnreadAnswer(host, peer);
      assertEquals(runtime.replies.size, 0, "the claim is not held for the length of a write");
      yield* elapse(clock, LIMIT_MS - 1);
      assertEquals(refusals, []);
      yield* elapse(clock, 1);
      yield* until("the connection ends", () => refusals.length === 1);
      assertEquals(refusals, ["peer"]);
      yield* until("every timer is gone", () => clock.pendingTimers === 0);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("a slow peer that keeps reading gets its whole answer, however long that takes", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { clock, refusals } = host;
    try {
      const peer = yield* host.connect();
      let received = 0;
      peer.socket.removeAllListeners("data");
      yield* beginUnreadAnswer(host, peer);
      let pauseAt = 0;
      peer.socket.on("data", (part) => {
        received += part.length;
        if (received >= pauseAt) peer.socket.pause();
      });
      for (let round = 0; round < 10; round++) {
        pauseAt = received + 2_000_000;
        peer.socket.resume();
        yield* until("some of the answer", () => received >= pauseAt);
        yield* sleep(20); // The write moves on by itself; nothing on this side shows it.
        yield* elapse(clock, LIMIT_MS / 2);
      }
      assert(received < LARGE_ANSWER_BYTES, "the peer was still reading after ten half limits");
      pauseAt = Infinity;
      peer.socket.resume();
      yield* until("the whole answer", () => received === LARGE_ANSWER_BYTES);
      assertEquals([refusals, peer.closed()], [[], false]);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("an event's receipts do not wait for the escrow pass that follows it", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { runtime, source, controller } = host;
    try {
      const pass = holdFirstEscrowPass(runtime);
      const peer = yield* host.connect();
      peer.socket.write(eventWire(source, controller.pre, 0));
      yield* until("the escrow pass", pass.entered);
      yield* until("the receipts", () => peer.received().length === 2);
      pass.release();
    } finally {
      yield* host.close();
    }
  });
});

/** Who else, beside the TCP connection that waits for the answer, sent the same query. */
interface OtherAsker {
  name: string;
  /** Send it; `query` is the wire the connection sends, signed by `subject`. */
  ask(host: TcpHost, query: Uint8Array): Operation<void>;
  /** Whether the other copy arrives before the connection's. */
  isFirst: boolean;
}

function* askByHttp({ runtime, witness }: TcpHost, query: Uint8Array): Operation<void> {
  const handler = createProtocolHandler(runtime, { serviceHab: witness, witnessHab: witness });
  const request = new Request("http://host.test/", {
    method: "POST",
    headers: { "Content-Type": "application/cesr" },
    body: query as Uint8Array<ArrayBuffer>,
  });
  assertEquals((yield* call(() => handler(request))).status, 204);
}

const OTHER_ASKERS: OtherAsker[] = [
  { name: "an earlier HTTP request", ask: askByHttp, isFirst: true },
  { name: "a later HTTP request", ask: askByHttp, isFirst: false },
  {
    name: "an earlier TCP connection that left",
    *ask(host, query) {
      const peer = yield* host.connect();
      peer.socket.write(query);
      yield* until("its query waits", () => host.runtime.replies.size === 1);
      peer.socket.resetAndDestroy();
      yield* until("it left", () => host.runtime.replies.size === 0);
    },
    isFirst: true,
  },
];

for (const { name, ask, isFirst } of OTHER_ASKERS) {
  Deno.test(`a query waiting on TCP does not keep its answer from ${name} with the same query`, async () => {
    await run(function*() {
      const host = yield* tcpHost();
      const { runtime, clock, source, subject, witness } = host;
      try {
        subject.interact();
        yield* runtime.reactor.processBytes(eventWire(source, subject.pre, 0), { local: true, escrows: true });
        const query = subject.query(subject.pre, witness.pre, { route: "logs", q: { s: "1" } });
        if (isFirst) yield* ask(host, query);
        const waiting = yield* host.connect();
        waiting.socket.write(query);
        yield* until("the query waits", () => runtime.replies.size === 1);
        if (!isFirst) yield* ask(host, query);
        runtime.cues.clear();
        const sent = sentBy(runtime);
        yield* spawn(() => runAgentRuntime(runtime, { hab: witness, pollMailbox: false }));
        yield* tocks(clock);
        yield* runtime.reactor.processBytes(eventWire(source, subject.pre, 1), { local: true, escrows: true });
        yield* until("the answer on the connection", () => waiting.received().length === 2);
        yield* tocks(clock);
        const replays = sent.filter(({ topic }) => topic === "/replay");
        assertEquals(replays.map(({ dest }) => dest), [subject.pre, subject.pre], "the inception and the interaction");
        assertEquals([runtime.replies.size, runtime.respondant.hasPending], [0, false]);
      } finally {
        yield* host.close();
      }
    });
  });
}

Deno.test("someone who signs another asker's query as its own gets its own answer and not the asker's", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { runtime, clock, source, subject, witness } = host;
    try {
      subject.interact();
      const stranger = source.makeHab("stranger");
      yield* runtime.reactor.processBytes(eventWire(source, subject.pre, 0), { local: true, escrows: true });
      const query = subject.query(subject.pre, witness.pre, { route: "logs", q: { s: "1" } });
      yield* askByHttp(host, query);
      const other = yield* host.connect();
      other.socket.write(stranger.endorse(parseBytes(query)[0].body as SerderKERI));
      yield* until("the stranger's query waits", () => runtime.replies.size === 1);
      runtime.cues.clear();
      const sent = sentBy(runtime);
      yield* spawn(() => runAgentRuntime(runtime, { hab: witness, pollMailbox: false }));
      yield* tocks(clock);
      yield* runtime.reactor.processBytes(eventWire(source, subject.pre, 1), { local: true, escrows: true });
      yield* until("the stranger's answer", () => other.received().length >= 2);
      yield* tocks(clock);
      assertEquals(other.received().length, 2);
      const replays = sent.filter(({ topic }) => topic === "/replay");
      assertEquals(replays.map(({ dest }) => dest), [subject.pre, subject.pre]);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("a query answered at once is sent to its asker although the same query waits on TCP", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { runtime, clock, source, subject, witness } = host;
    try {
      subject.interact();
      yield* runtime.reactor.processBytes(eventWire(source, subject.pre, 0), { local: true, escrows: true });
      const query = subject.query(subject.pre, witness.pre, { route: "logs", q: { s: "1" } });
      const waiting = yield* host.connect();
      waiting.socket.write(query);
      yield* until("the query waits", () => runtime.replies.size === 1);
      runtime.cues.clear();
      const sent = sentBy(runtime);
      // The state arrives with no escrow pass, so the asker's own copy is accepted while the first still waits.
      yield* runtime.reactor.processBytes(eventWire(source, subject.pre, 1), { local: true });
      yield* askByHttp(host, query);
      yield* until("the answer on the connection", () => waiting.received().length === 2);
      yield* spawn(() => runAgentRuntime(runtime, { hab: witness, pollMailbox: false }));
      yield* tocks(clock);
      const replays = sent.filter(({ topic }) => topic === "/replay");
      assertEquals(replays.map(({ dest }) => dest), [subject.pre, subject.pre]);
    } finally {
      yield* host.close();
    }
  });
});

Deno.test("a transaction state query on TCP is answered with the registry's state and then the credential's", async () => {
  await run(function*() {
    const host = yield* tcpHost();
    const { hby, runtime, subject, witness } = host;
    try {
      const issuer = hby.makeHab("issuer");
      const credential = new Diger({ code: "E", raw: Diger.digest(new TextEncoder().encode("credential"), "E") }).qb64;
      const registry = inceptRegistry(issuer.pre, { cnfg: ["NB"] });
      for (const event of [registry, issue(credential, registry.pre!)]) {
        issuer.interact({ data: [{ i: event.pre, s: event.snh, d: event.said }] });
        const { sner, said } = issuer.kever!.serder;
        const decision = runtime.vdr!.tvy.processEvent({
          serder: event,
          seqner: sner!,
          saider: new Diger({ qb64: said! }),
        });
        assertEquals(decision.kind, "accept");
      }
      runtime.cues.clear();
      const peer = yield* host.connect();
      const routes = () => peer.frames().map(({ body }) => (body as SerderKERI).route);
      peer.socket.write(
        subject.query(issuer.pre, witness.pre, { route: "tsn", q: { ri: registry.pre!, i: credential } }),
      );
      yield* until("both replies", () => routes().length === 2);
      assertEquals(routes(), [`/tsn/registry/${witness.pre}`, `/tsn/credential/${witness.pre}`]);
      assertEquals([kinds(runtime.cues), runtime.respondant.hasPending, runtime.replies.size], [[], false, 0]);
    } finally {
      yield* host.close();
    }
  });
});
