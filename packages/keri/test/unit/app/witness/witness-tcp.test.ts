/** One TCP connection of a witness host: what it answers on its own socket, what it waits for, and when it gives up. */
import { type CesrFrame, concatBytes, parseBytes } from "cesr-ts";
import { call, type Operation, run, sleep, spawn } from "effection";
import { assert, assertEquals, assertExists } from "jsr:@std/assert";
import { createConnection, type Socket } from "node:net";
import { startWitnessTcpServer } from "../../../../../tufa/src/host/witness-tcp.ts";
import { acceptedEventReplayMessage, type Habery } from "../../../../src/app/identity/habbing.ts";
import { runAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import type { AgentCue } from "../../../../src/core/cues.ts";
import { composeRuntime, elapse, temporaryHabery, tocks } from "../../../support/packet-runtime.ts";

const LIMIT_MS = 30_000;

/** The peer's end of one connection. */
interface Peer {
  socket: Socket;
  /** Every complete message received so far. */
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
  const port = 20000 + Math.floor(Math.random() * 20000);
  const refusals: string[] = [], sockets: Socket[] = [];
  const server = yield* spawn(() =>
    startWitnessTcpServer(port, "127.0.0.1", runtime, witness, { onRefusal: (reason) => refusals.push(reason) })
  );
  yield* sleep(25);
  return {
    ...scene,
    source,
    witness,
    controller,
    subject,
    refusals,
    /** Connect a peer that keeps its write side open. */
    *connect(): Operation<Peer> {
      const socket = createConnection({ port, host: "127.0.0.1" });
      sockets.push(socket);
      const parts: Uint8Array[] = [];
      let connected = false, closed = false;
      socket.on("data", (part) => parts.push(Uint8Array.from(part)));
      socket.on("error", () => {});
      socket.once("connect", () => connected = true);
      socket.once("close", () => closed = true);
      yield* until("connected", () => connected);
      return {
        socket,
        received: () => parts.length ? parseBytes(concatBytes(...parts)).map(identity) : [],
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

function identity({ body }: CesrFrame): { ilk: string | null; said: string | null } {
  return { ilk: body.ilk ?? null, said: String(body.ilk === "rct" ? body.ked?.d : body.said) };
}

/** The wire of the event `pre` accepted at `sn` in `hby`. */
function eventWire(hby: Habery, pre: string, sn: number): Uint8Array {
  return acceptedEventReplayMessage(hby, pre, sn).message;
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
