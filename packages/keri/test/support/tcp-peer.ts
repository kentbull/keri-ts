/** A real listening TCP peer that a test drives by hand, and ways to watch a send to it. */
import { type Cigar, type SerderKERI } from "cesr-ts";
import { call, ensure, type Operation, run, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { type AddressInfo, createServer, type Socket } from "node:net";
import type { Hab } from "../../src/app/identity/habbing.ts";
import { receipt as receiptEvent } from "../../src/core/protocol-eventing.ts";
import { messagize } from "../../src/core/protocol-serialization.ts";
import { settle } from "./packet-runtime.ts";

/** One listening peer and what it saw of its latest connection. */
export class Peer {
  connections = 0;
  receivedBytes = 0;
  /** The other side ended its output. */
  sawEnd = false;
  /** The connection closed, by whichever side. */
  isClosed = false;
  socket?: Socket;
  /** The first bytes arrived. */
  readonly reached = Promise.withResolvers<void>();

  constructor(readonly url: string) {}
}

/** Listen and let `serve` answer each connection; the listener ends with the scope. */
export function* listen(serve: (socket: Socket, peer: Peer) => void): Operation<Peer> {
  const sockets: Socket[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.push(socket);
    peer.connections++;
    peer.socket = socket;
    peer.sawEnd = peer.isClosed = false;
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      peer.receivedBytes += chunk.length;
      peer.reached.resolve();
    });
    socket.once("end", () => peer.sawEnd = true);
    socket.once("close", () => peer.isClosed = true);
    serve(socket, peer);
  });
  yield* call(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
  const peer = new Peer(`tcp://127.0.0.1:${(server.address() as AddressInfo).port}`);
  yield* ensure(function*() {
    for (const socket of sockets) socket.destroy();
    yield* call(() => new Promise<void>((resolve) => server.close(() => resolve())));
  });
  return peer;
}

/** End the peer's output once it saw the end of the sender's, as KERIpy does. */
export function endsAfterSender(socket: Socket): void {
  socket.once("end", () => socket.end());
}

/** How a send ended, once it did. */
export interface SendResult {
  outcome: "pending" | "sent" | "failed";
  error?: unknown;
}

/** Run `send` beside the test and record how it ends; the test's end halts it. */
export function* observed(send: Operation<unknown>): Operation<SendResult> {
  const result: SendResult = { outcome: "pending" };
  const task = run(() => send);
  yield* ensure(() => call(() => task.halt().catch(() => {})));
  yield* spawn(function*() {
    try {
      yield* call(() => task);
      result.outcome = "sent";
    } catch (error) {
      result.outcome = "failed";
      result.error = error;
    }
  });
  return result;
}

/** Let real socket events arrive until `ready`, without moving the runtime clock. */
export function* until(ready: () => boolean): Operation<void> {
  for (let turn = 0; turn < 400 && !ready(); turn++) yield* settle();
  assertEquals(ready(), true, "the socket event never arrived");
}

/** A receipt as KERIpy sends it: the signature group is counted, and nothing says whether another group follows. */
export function openReceipt(witness: Hab, { pre, sn, said, raw, pvrsn }: SerderKERI): Uint8Array {
  const cigars = witness.sign(raw, false) as Cigar[];
  return messagize(receiptEvent(pre!, sn!, said!, { pvrsn, gvrsn: pvrsn }), { cigars, gvrsn: pvrsn });
}
