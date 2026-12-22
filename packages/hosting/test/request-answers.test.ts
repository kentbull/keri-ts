/**
 * Answers that belong to one HTTP request: the mailbox stream of an `mbx` query and the receipt of a posted event.
 * No other reader may take them, and every other answer is left to the background workers.
 */
// @file-test-lane app-fast-parallel

import { concatBytes, Counter, parseBytes, SerderKERI, Vrsn_2_0 } from "cesr-ts";
import { call, type Operation, run, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import {
  acceptedEventReplayMessage,
  createAgentRuntime,
  type Hab,
  mailboxTopicKey,
  runAgentRuntime,
} from "keri-ts/runtime";
import { type ChangeSink, MemoryChangeSink } from "../../keri/src/app/runtime/workflow-contract.ts";
import { exchange } from "../../keri/src/core/protocol-eventing.ts";
import { messagize } from "../../keri/src/core/protocol-serialization.ts";
import { textOp } from "../../keri/test/effection-http.ts";
import {
  composeRuntime,
  flush,
  type PacketRuntime,
  temporaryHabery,
  tocks,
} from "../../keri/test/support/packet-runtime.ts";
import { owedBy, takeOwed } from "../../keri/test/support/requests.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock } from "../../keri/test/support/runtime-fakes.ts";
import { createProtocolHandler } from "../src/http/protocol-handler.ts";

/** A CESR POST of `body` to `url`. */
function post(body: Uint8Array, url = "http://host.test/", signal?: AbortSignal): Request {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/cesr" },
    body: body as Uint8Array<ArrayBuffer>,
    signal,
  });
}

/** The poll `reader` signs for its own mailbox at this host. */
function poll(reader: Hab, topics: Record<string, number> = { "/reply": 0 }): Uint8Array {
  return reader.query(reader.pre, reader.pre, { route: "mbx", q: { topics } });
}

/** Make the exchange escrow pass, the one that suspends, wait until `release` is called. */
function blockEscrowPass({ runtime }: PacketRuntime): { entered: () => boolean; release: () => void } {
  const gate = Promise.withResolvers<void>();
  let entered = false;
  runtime.exc.processEscrows = function*() {
    entered = true;
    yield* call(() => gate.promise);
    return null;
  };
  return { entered: () => entered, release: () => gate.resolve() };
}

/** Read `count` chunks of an open mailbox stream as text, then hang up. */
function* streamText(response: Response, count: number): Operation<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (let chunk = 0; chunk < count; chunk++) {
    const { value } = yield* call(() => reader.read());
    text += decoder.decode(value);
  }
  yield* call(() => reader.cancel());
  return text;
}

/** A mailbox host with a local reader. */
function* mailboxHost() {
  const scene = yield* composeRuntime({ enableMailboxStore: true });
  const reader = scene.hby.makeHab("reader");
  takeOwed(scene.runtime);
  const handler = createProtocolHandler(scene.runtime, { serviceHab: reader });
  return { ...scene, reader, handler };
}

function* close({ runtime, hby }: PacketRuntime): Operation<void> {
  yield* runtime.close();
  yield* hby.close(true);
}

Deno.test("an authorized mailbox query opens its stream from its own dispatch, with no timer and no claim left", async () => {
  await run(function*() {
    const scene = yield* mailboxHost();
    const { runtime, reader, handler, clock } = scene;
    try {
      runtime.mailboxer!.storeMsg(mailboxTopicKey(reader.pre, "/reply"), new TextEncoder().encode("stored-reply"));
      const response = yield* call(() => handler(post(poll(reader))));
      assertEquals([response.status, response.headers.get("content-type")], [200, "text/event-stream"]);
      assertEquals([clock.pendingTimers, runtime.replies.size, owedBy(runtime)], [0, 0, []]);
      const text = yield* streamText(response, 4);
      assert(text.startsWith("retry: 5000\n\n"), text);
      assert(text.includes("stored-reply"), text);
    } finally {
      yield* close(scene);
    }
  });
});

Deno.test("two copies of one mailbox query at once each open a stream, and a badly signed copy opens none", async () => {
  await run(function*() {
    const scene = yield* mailboxHost();
    const { hby, runtime, reader, handler } = scene;
    try {
      const stranger = hby.makeHab("stranger");
      const good = poll(reader);
      const { body } = parseBytes(good)[0];
      const forged = messagize(body as SerderKERI, {
        sigers: stranger.sign(body.raw, true),
        gvrsn: Vrsn_2_0,
      });
      const responses = yield* call(() =>
        Promise.all([good, concatBytes(Counter.makeGVC(Vrsn_2_0), forged), good].map((wire) => handler(post(wire))))
      );
      assertEquals(responses.map(({ status }) => status), [200, 403, 200]);
      for (const response of [responses[0], responses[2]]) {
        assertEquals(yield* streamText(response, 1), "retry: 5000\n\n");
      }
      yield* textOp(responses[1]);
      assertEquals(runtime.replies.size, 0);
    } finally {
      yield* close(scene);
    }
  });
});

Deno.test("a mailbox query keeps its stream while the workers and a receipt request run during its escrow pass", async () => {
  await run(function*() {
    const scene = yield* composeRuntime({ enableMailboxStore: true });
    const source = yield* temporaryHabery();
    const { hby, runtime } = scene;
    try {
      const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
      const reader = hby.makeHab("reader");
      const controller = source.makeHab("controller", undefined, { toad: 1, wits: [witness.pre] });
      const handler = createProtocolHandler(runtime, { serviceHab: witness, witnessHab: witness });
      yield* spawn(() => runAgentRuntime(runtime, { hab: witness, pollMailbox: false }));
      yield* flush();
      const escrows = blockEscrowPass(scene);
      const polling = handler(post(poll(reader)));
      yield* flush();
      assert(escrows.entered(), "the poll's own escrow pass is suspended");
      const inception = acceptedEventReplayMessage(source, controller.pre, 0).message;
      const receipting = handler(post(inception, "http://host.test/receipts"));
      yield* flush();
      escrows.release();
      const receipt = yield* call(() => receipting);
      assertEquals(receipt.status, 200);
      yield* call(() => receipt.arrayBuffer());
      const response = yield* call(() => polling);
      assertEquals(response.status, 200);
      assertEquals(yield* streamText(response, 1), "retry: 5000\n\n");
    } finally {
      yield* close(scene);
      yield* source.close(true);
    }
  });
});

Deno.test("a mailbox query whose client goes away while it is processed leaves no claim", async () => {
  await run(function*() {
    const scene = yield* mailboxHost();
    const { runtime, reader, handler } = scene;
    try {
      const escrows = blockEscrowPass(scene);
      const client = new AbortController();
      const pending = handler(post(poll(reader), undefined, client.signal));
      yield* flush();
      assert(escrows.entered());
      client.abort();
      escrows.release();
      const response = yield* call(() => pending);
      assertEquals(response.status, 408);
      assertEquals([runtime.replies.size, owedBy(runtime)], [0, []]);
    } finally {
      yield* close(scene);
    }
  });
});

Deno.test("a mailbox query with a cursor no store can hold is refused with its reason", async () => {
  await run(function*() {
    const scene = yield* mailboxHost();
    const { reader, handler } = scene;
    try {
      const response = yield* call(() => handler(post(poll(reader, { "/reply": -1 }))));
      assertEquals(response.status, 400);
      assert((yield* textOp(response)).includes("cursor"));
    } finally {
      yield* close(scene);
    }
  });
});

Deno.test("only the last message of a body decides the response, and an earlier stream is not opened", async () => {
  await run(function*() {
    const scene = yield* mailboxHost();
    const source = yield* temporaryHabery();
    const { hby, runtime, reader, handler } = scene;
    try {
      const other = source.makeHab("other");
      const body = concatBytes(poll(reader), acceptedEventReplayMessage(source, other.pre, 0).message);
      const response = yield* call(() => handler(post(body)));
      assertEquals(response.status, 204);
      assertEquals(hby.db.getKever(other.pre)?.sn, 0);
      assertEquals([runtime.replies.size, owedBy(runtime).map(({ kind }) => kind)], [0, ["acknowledge"]]);
    } finally {
      yield* source.close(true);
      yield* close(scene);
    }
  });
});

Deno.test("a message refused as late is reported to the host although a witness event is taken at the same time", async () => {
  await run(function*() {
    const changes = new MemoryChangeSink();
    const hby = yield* temporaryHabery();
    const source = yield* temporaryHabery();
    const { runtime, clock } = yield* composeOver(hby, changes);
    try {
      const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
      const controller = source.makeHab("controller", undefined, { toad: 1, wits: [witness.pre] });
      const sender = source.makeHab("sender");
      const handler = createProtocolHandler(runtime, { serviceHab: witness, witnessHab: witness });
      const introduction = acceptedEventReplayMessage(source, sender.pre, 0).message;
      yield* call(() => handler(post(introduction)));
      // Three days old is far outside the default 24 hour lag.
      const stamp = new Date(clock.now() - 3 * 86_400_000).toISOString().replace("Z", "000+00:00");
      const late = exchange("/late", { sender: sender.pre, stamp });
      const wire = messagize(late, { sigers: sender.sign(late.raw, true), gvrsn: Vrsn_2_0 });
      const refused = handler(post(concatBytes(Counter.makeGVC(Vrsn_2_0), wire)));
      const receipted = handler(
        post(acceptedEventReplayMessage(source, controller.pre, 0).message, "http://host.test/receipts"),
      );
      assertEquals((yield* call(() => refused)).status, 422);
      assertEquals((yield* call(() => receipted)).status, 200);
      yield* spawn(() => runAgentRuntime(runtime, { hab: witness, pollMailbox: false }));
      yield* flush();
      assertEquals(changes.changes.map(({ kind, id }) => [kind, id]), [["kramRefused", late.said]]);
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a host's change sink that throws loses its own report, and the workers go on", async () => {
  await run(function*() {
    const seen: string[] = [];
    const changes: ChangeSink = {
      push(change) {
        seen.push(change.kind);
        throw new Error("sink failed");
      },
    };
    const hby = yield* temporaryHabery();
    const source = yield* temporaryHabery();
    const { runtime, clock } = yield* composeOver(hby, changes);
    const reported: unknown[][] = [], report = console.error;
    console.error = (...args: unknown[]) => reported.push(args);
    try {
      const host = hby.makeHab("host"), sender = source.makeHab("sender"), other = source.makeHab("other");
      const handler = createProtocolHandler(runtime, { serviceHab: host });
      yield* spawn(() => runAgentRuntime(runtime, { hab: host, pollMailbox: false }));
      yield* tocks(clock);
      yield* textOp(yield* call(() => handler(post(acceptedEventReplayMessage(source, sender.pre, 0).message))));
      const refused = yield* call(() => handler(post(lateExchange(sender, clock))));
      assertEquals(refused.status, 422);
      yield* textOp(refused);
      yield* tocks(clock);
      assertEquals(seen, ["kramRefused"]);
      const accepted = yield* call(() => handler(post(acceptedEventReplayMessage(source, other.pre, 0).message)));
      assertEquals(accepted.status, 204);
      yield* textOp(accepted);
      yield* tocks(clock);
      assertEquals(runtime.results.isRunning, true, "the workers still run");
      assertEquals(reported.length, 1, "the failure is logged");
    } finally {
      console.error = report;
      yield* runtime.close();
      yield* source.close(true);
      yield* hby.close(true);
    }
  });
});

/** An exchange message `sender` stamped three days ago, far outside the default 24 hour lag. */
function lateExchange(sender: Hab, clock: ManualRuntimeClock): Uint8Array {
  const stamp = new Date(clock.now() - 3 * 86_400_000).toISOString().replace("Z", "000+00:00");
  const late = exchange("/late", { sender: sender.pre, stamp });
  const wire = messagize(late, { sigers: sender.sign(late.raw, true), gvrsn: Vrsn_2_0 });
  return concatBytes(Counter.makeGVC(Vrsn_2_0), wire);
}

/** A runtime with KRAM on and `changes` as its sink. */
function* composeOver(hby: PacketRuntime["hby"], changes: ChangeSink) {
  const clock = new ManualRuntimeClock(Date.now());
  const runtime = yield* createAgentRuntime(hby, new FakeRuntimeHttpClient(), clock, {
    kram: { enabled: true },
    operationStores: { changes },
  });
  return { runtime, clock };
}
