/** Collecting receipts from witnesses reached over TCP alone, which answer as KERIpy witnesses on hio 0.7 do. */
import { concatBytes, parseBytes, ShortageError } from "cesr-ts";
import { type Operation, run } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import type { Socket } from "node:net";
import type { Hab, Habery } from "../../../../src/app/identity/habbing.ts";
import { NETWORK_ATTEMPT_LIMIT_MS } from "../../../../src/app/transport/attempt.ts";
import { NO_RESPONSE } from "../../../../src/app/transport/expected-response.ts";
import { NodeHttpClient } from "../../../../src/app/transport/node-http-client.ts";
import { deliverWitnessMessage } from "../../../../src/app/witness/receipt-client.ts";
import { Receiptor } from "../../../../src/app/witness/receipting.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import { composeRuntime, elapse, settle } from "../../../support/packet-runtime.ts";
import { listen, observed, openReceipt, type Peer } from "../../../support/tcp-peer.ts";

/** Virtual time of one step of a submission. */
const STEP_MS = 500;

/** One witness: it receipts each event that names it once, and drops the receipts not sent when the sender ends. */
class TcpWitness {
  /** Receipts of events that arrived, in order; the test sends them one at a time. */
  owed: Uint8Array[] = [];
  /** Virtual time before it answers. */
  delayMs = 0;
  private readonly receipted = new Set<string>();

  constructor(readonly hab: Hab, readonly peer: Peer) {}

  /** Take the events of `bytes` that are new to this witness. */
  take(bytes: Uint8Array): void {
    const { db } = this.hab;
    for (const { body } of parseBytes(bytes)) {
      const said = String(body.ked?.d);
      const serder = body.ilk === "rct" ? null : db.getEvtSerder(String(body.ked?.i), said);
      const isMine = serder !== null && db.acceptedEventWitnesses(serder)!.includes(this.hab.pre);
      if (!isMine || this.receipted.has(said)) continue;
      this.receipted.add(said);
      this.owed.push(openReceipt(this.hab, serder));
    }
  }

  sendNext(): void {
    const receipt = this.owed.shift();
    if (receipt) this.peer.socket!.write(receipt);
  }
}

/** Listen as the witness `name` of `hby`, and give its address to `hby`. */
function* tcpWitness(hby: Habery, name: string): Operation<TcpWitness> {
  const hab = hby.makeHab(name, undefined, { transferable: false });
  const peer = yield* listen((socket: Socket) => {
    const parts: Uint8Array[] = [];
    socket.on("data", (part) => {
      parts.push(part);
      try {
        witness.take(concatBytes(...parts));
      } catch (error) {
        if (!(error instanceof ShortageError)) throw error;
      }
    });
    socket.once("end", () => {
      witness.owed = [];
      socket.end();
    });
  });
  const witness = new TcpWitness(hab, peer);
  hby.db.locs.pin([hab.pre, Schemes.tcp], { url: peer.url });
  return witness;
}

/** A controller of the witness `first`, and another witness it can add. */
function* scene() {
  const { hby, runtime, clock } = yield* composeRuntime();
  const first = yield* tcpWitness(hby, "first"), added = yield* tcpWitness(hby, "added");
  const controller = hby.makeHab("controller", undefined, { wits: [first.hab.pre], toad: 1 });
  const receiptor = new Receiptor(hby, runtime.protocol, new NodeHttpClient(), clock);
  return {
    hby,
    runtime,
    clock,
    first,
    added,
    controller,
    /** Receipt the event at `sn`; the witnesses answer as time passes. Returns the virtual milliseconds it took. */
    *submit(sn: number): Operation<number> {
      const startedAt = clock.now();
      const result = yield* observed(receiptor.receipt(controller.pre, { sn, allowTcp: true }));
      for (let step = 0; step < 400 && result.outcome === "pending"; step++) {
        yield* settle();
        for (const witness of [first, added]) {
          if (clock.now() - startedAt >= witness.delayMs) witness.sendNext();
        }
        yield* settle();
        yield* elapse(clock, STEP_MS);
      }
      assertEquals([sn, result], [sn, { outcome: "sent" }]);
      return clock.now() - startedAt;
    },
    /** How many witnesses' signatures are held for each event. */
    held(): number[] {
      const { pre, kever } = controller;
      const saids = Array.from({ length: kever!.sn + 1 }, (_, sn) => hby.db.kels.getLast(pre, sn)!);
      return saids.map((said) => hby.db.wigs.get(dgKey(pre, said)).length);
    },
    *close(): Operation<void> {
      yield* runtime.close();
      yield* hby.close(true);
    },
  };
}

Deno.test("the history sent to an added witness is receipted to its last event, so later events are too", async () => {
  await run(function*() {
    const { controller, added, submit, held, close } = yield* scene();
    yield* submit(0);
    controller.rotate({ adds: [added.hab.pre], toad: 2 });
    for (let later = 0; later < 3; later++) controller.interact();
    added.delayMs = 5_000;
    yield* submit(1);
    assertEquals(held(), [1, 2, 1, 1, 1], "the added witness receipted every event that names it");
    for (const sn of [2, 3, 4]) yield* submit(sn);
    assertEquals(held(), [1, 2, 2, 2, 2]);
    yield* close();
  });
});

Deno.test("a history whose last receipt is held already is sent without waiting for one", async () => {
  await run(function*() {
    const { controller, added, submit, held, close } = yield* scene();
    controller.rotate({ adds: [added.hab.pre], toad: 2 });
    controller.interact();
    yield* submit(1);
    const connections = added.peer.connections;
    const tookMs = yield* submit(1);
    assert(added.peer.connections > connections, "the history was sent again");
    assert(tookMs < NETWORK_ATTEMPT_LIMIT_MS, "a witness never receipts an event twice, and nobody waited for it");
    assertEquals(held(), [0, 2, 1]);
    yield* close();
  });
});

Deno.test("a witness that a later event removed is asked for the receipt of the last event that names it", async () => {
  await run(function*() {
    const { controller, added, submit, held, close } = yield* scene();
    controller.rotate({ adds: [added.hab.pre], toad: 2 });
    controller.rotate({ cuts: [added.hab.pre], toad: 1 });
    const tookMs = yield* submit(1);
    assert(tookMs < NETWORK_ATTEMPT_LIMIT_MS);
    assertEquals(held(), [0, 2, 0]);
    yield* close();
  });
});

Deno.test("a witness that takes five seconds to receipt one event is waited for", async () => {
  await run(function*() {
    const { first, submit, held, close } = yield* scene();
    first.delayMs = 5_000;
    yield* submit(0);
    assertEquals(held(), [1]);
    yield* close();
  });
});

Deno.test("nothing to send is delivered without a connection", async () => {
  await run(function*() {
    const { runtime, controller, first, close } = yield* scene();
    const { clock, protocol } = runtime;
    const options = { http: new NodeHttpClient(), clock, protocol, expects: NO_RESPONSE };
    const delivery = yield* deliverWitnessMessage(controller, first.hab.pre, new Uint8Array(), options);
    assertEquals([delivery, first.peer.connections], [{ kind: "delivered" }, 0]);
    yield* close();
  });
});
