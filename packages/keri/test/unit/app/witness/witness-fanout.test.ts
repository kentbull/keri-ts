/** Asking several witnesses at the same time: for their receipts over HTTP, and to take each other's over HTTP and TCP. */
import type { Cigar, SerderKERI } from "cesr-ts";
import { call, type Operation, run } from "effection";
import { assertEquals, assertInstanceOf, assertStringIncludes } from "jsr:@std/assert";
import type { Socket } from "node:net";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import type { HttpClient } from "../../../../src/app/transport/http-client.ts";
import { NodeHttpClient } from "../../../../src/app/transport/node-http-client.ts";
import { TransportError } from "../../../../src/app/transport/transport-error.ts";
import { Receiptor, type WitnessReceiptOutcome } from "../../../../src/app/witness/receipting.ts";
import { receipt as receiptEvent } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import { httpClient } from "../../../support/http-client.ts";
import { composeRuntime, settle } from "../../../support/packet-runtime.ts";
import { listen, observed, openReceipt, until } from "../../../support/tcp-peer.ts";

const NAMES = ["first", "second", "third"];

/** A controller of three witnesses, reached at the locations the test pins. */
function* scene(http: HttpClient) {
  const { hby, runtime, clock } = yield* composeRuntime();
  const witnesses = NAMES.map((name) => hby.makeHab(name, undefined, { transferable: false }));
  const controller = hby.makeHab("controller", undefined, { wits: witnesses.map(({ pre }) => pre), toad: 3 });
  const event = controller.kever!.serder;
  const receiptor = new Receiptor(hby, runtime.protocol, http, clock);
  return {
    hby,
    clock,
    witnesses,
    event,
    /** One attempt, whose clock never moves: nothing in these tests is waited out. */
    attempt: () => receiptor.attempt(controller.pre, { allowTcp: true }),
    receipt: () => receiptor.receipt(controller.pre, { allowTcp: true }),
    /** The witnesses' indices in the order their signatures are stored. */
    stored: () => hby.db.wigs.get(dgKey(event.pre!, event.said!)).map(({ index }) => index),
    *close(): Operation<void> {
      yield* runtime.close();
      yield* hby.close(true);
    },
  };
}

/** The HTTP side of the three witnesses: every request is held until the test answers it. */
class HeldEndpoints {
  /** Which witnesses were asked, by path. */
  readonly asked: Record<string, number[]> = { "/receipts": [], "/": [] };
  /** Witnesses whose request ended before the test answered it. */
  readonly abandoned: number[] = [];
  private readonly held = new Map<string, HeldRequest>();

  readonly http = httpClient((url, init) => {
    const { hostname, pathname } = new URL(url);
    const witness = NAMES.indexOf(hostname.split(".")[0]);
    this.asked[pathname].push(witness);
    return new Promise<Response>((answer, fail) => {
      const key = `${pathname}:${witness}`, { signal } = init!;
      this.held.set(key, { answer, fail });
      signal!.addEventListener("abort", () => {
        if (this.held.delete(key)) this.abandoned.push(witness);
        fail(signal!.reason);
      }, { once: true });
    });
  });

  isAskedOfAll(path: string): boolean {
    return this.asked[path].length === NAMES.length;
  }

  answer(path: string, witness: number, response: Response): void {
    this.take(path, witness).answer(response);
  }

  fail(path: string, witness: number, error: Error): void {
    this.take(path, witness).fail(error);
  }

  private take(path: string, witness: number): HeldRequest {
    const key = `${path}:${witness}`, request = this.held.get(key)!;
    this.held.delete(key);
    return request;
  }
}

/** How the test ends one held request. */
interface HeldRequest {
  answer(response: Response): void;
  fail(error: Error): void;
}

/** What the receipt endpoint of `witness` answers with. */
function receiptResponse(witness: Hab, { pre, said, raw }: SerderKERI): Response {
  const cigars = witness.sign(raw, false) as Cigar[];
  const body = messagize(receiptEvent(pre!, 0, said!), { cigars, pipelined: true });
  return new Response(new Uint8Array(body), { headers: { "Content-Type": "application/cesr" } });
}

/** A scene whose witnesses are reached over HTTP, and their held requests. */
function* httpScene() {
  const endpoints = new HeldEndpoints();
  const common = yield* scene(endpoints.http);
  for (const [index, { pre }] of common.witnesses.entries()) {
    common.hby.db.locs.pin([pre, Schemes.http], { url: `http://${NAMES[index]}.test/` });
  }
  const giveReceipt = (index: number) =>
    endpoints.answer("/receipts", index, receiptResponse(common.witnesses[index], common.event));
  return { ...common, endpoints, giveReceipt };
}

Deno.test("receipt endpoints are asked at the same time, and receipts are stored in witness order", async () => {
  await run(function*() {
    const { endpoints, giveReceipt, attempt, stored, close } = yield* httpScene();
    let outcome: WitnessReceiptOutcome | undefined;
    const result = yield* observed(call(function*() {
      outcome = yield* attempt();
    }));
    yield* until(() => endpoints.isAskedOfAll("/receipts"));
    for (const index of [2, 1, 0]) giveReceipt(index);
    yield* until(() => endpoints.isAskedOfAll("/"));
    assertEquals(stored(), [0, 1, 2], "the last witness answered first");
    for (const index of [2, 0, 1]) endpoints.answer("/", index, new Response(null, { status: 204 }));
    yield* until(() => result.outcome !== "pending");
    assertEquals([result.outcome, outcome?.kind], ["sent", "receipted"]);
    yield* close();
  });
});

Deno.test("a witness that fails to receipt is named, and the others' receipts are stored", async () => {
  await run(function*() {
    const { endpoints, giveReceipt, receipt, stored, witnesses, close } = yield* httpScene();
    const result = yield* observed(receipt());
    yield* until(() => endpoints.isAskedOfAll("/receipts"));
    endpoints.fail("/receipts", 0, new TransportError("first is down"));
    endpoints.answer("/receipts", 1, new Response("no", { status: 400 }));
    giveReceipt(2);
    yield* until(() => result.outcome !== "pending");
    assertInstanceOf(result.error, AggregateError);
    for (const { pre } of witnesses.slice(0, 2)) assertStringIncludes(result.error.message, pre);
    assertEquals([stored(), endpoints.asked["/"]], [[2], []], "receipts are fanned out only when all are there");
    yield* close();
  });
});

Deno.test("one witness that fails in the fan-out cancels no other, and is named", async () => {
  await run(function*() {
    const { endpoints, giveReceipt, attempt, witnesses, close } = yield* httpScene();
    const fault = new TransportError("first is down");
    let outcome: WitnessReceiptOutcome | undefined;
    const result = yield* observed(call(function*() {
      outcome = yield* attempt();
    }));
    yield* until(() => endpoints.isAskedOfAll("/receipts"));
    for (const index of [0, 1, 2]) giveReceipt(index);
    yield* until(() => endpoints.isAskedOfAll("/"));
    endpoints.fail("/", 0, fault);
    yield* settle();
    assertEquals([result.outcome, endpoints.abandoned], ["pending", []], "the others are still being sent");
    for (const index of [1, 2]) endpoints.answer("/", index, new Response(null, { status: 204 }));
    yield* until(() => result.outcome !== "pending");
    if (outcome?.kind !== "incomplete") throw new Error("one witness failed");
    assertEquals(outcome.failures.map(({ witness, error }) => [witness, error]), [[witnesses[0].pre, fault]]);
    yield* close();
  });
});

Deno.test("halting a submission ends every request of the fan-out", async () => {
  await run(function*() {
    const { endpoints, giveReceipt, attempt, close } = yield* httpScene();
    const submission = run(attempt);
    yield* until(() => endpoints.isAskedOfAll("/receipts"));
    for (const index of [0, 1, 2]) giveReceipt(index);
    yield* until(() => endpoints.isAskedOfAll("/"));
    yield* call(() => submission.halt());
    assertEquals(endpoints.abandoned.sort(), [0, 1, 2]);
    yield* close();
  });
});

Deno.test("over TCP the fan-out reaches every witness before any has ended, and one reset cancels no other", async () => {
  await run(function*() {
    const { hby, clock, witnesses, event, attempt, close } = yield* scene(new NodeHttpClient());
    // Each witness receipts on its first connection. The second brings the fan-out, which the test ends.
    const fanout: Socket[] = [], received = [0, 0, 0];
    for (const [index, witness] of witnesses.entries()) {
      const peer = yield* listen((socket, { connections }) => {
        if (connections === 1) {
          socket.once("data", () => socket.write(openReceipt(witness, event)));
          socket.once("end", () => socket.end());
          return;
        }
        fanout[index] = socket;
        socket.on("data", (part) => received[index] += part.length);
      });
      hby.db.locs.pin([witness.pre, Schemes.tcp], { url: peer.url });
    }
    let outcome: WitnessReceiptOutcome | undefined;
    const result = yield* observed(call(function*() {
      outcome = yield* attempt();
    }));
    yield* until(() => received.every((bytes) => bytes > 0));
    assertEquals(result.outcome, "pending");
    fanout[0].resetAndDestroy();
    yield* settle();
    assertEquals(result.outcome, "pending", "the others are still being sent");
    for (const socket of fanout.slice(1)) socket.end();
    yield* until(() => result.outcome !== "pending");
    if (outcome?.kind !== "incomplete") throw new Error("one witness failed");
    assertEquals(outcome.failures.map(({ witness }) => witness), [witnesses[0].pre]);
    assertEquals(clock.pendingTimers, 0);
    yield* close();
  });
});
