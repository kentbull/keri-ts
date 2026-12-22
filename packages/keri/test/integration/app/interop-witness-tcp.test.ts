/**
 * TCP sends to real KERIpy witnesses. On hio 0.7 a witness drops input it has not parsed and receipts it has not sent
 * when it sees the end of our output, so these fail when a send ends its output too early.
 */
import { concatBytes } from "cesr-ts";
import { call, type Operation, run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { acceptedEventReplayMessage, type Hab, type Habery } from "../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../src/app/identity/lmdb-habery.ts";
import { type AgentRuntime, createAgentRuntime } from "../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../src/app/runtime/runtime-clock.ts";
import { NodeHttpClient } from "../../../src/app/transport/node-http-client.ts";
import { TCPMessenger } from "../../../src/app/transport/tcp-messenger.ts";
import { getWitnessReceiptEndpoint } from "../../../src/app/witness/receipt-client.ts";
import { WitnessReceiptor } from "../../../src/app/witness/receipting.ts";
import { Schemes } from "../../../src/core/schemes.ts";
import { dgKey } from "../../../src/db/core/keys.ts";
import { createInteropContext, startKeriPyWitnessHarness } from "./interop-test-helpers.ts";

/** Interactions receipted one by one after the inception. */
const INTERACTIONS = 3;
/** Interactions that exist before the rotation that adds a witness is receipted. */
const LATER_INTERACTIONS = 12;

/** How many witnesses' verified signatures are held for each event of `hab`, from its inception on. */
function receiptCounts(hby: Habery, hab: Hab): number[] {
  const sns = Array.from({ length: hab.kever!.sn + 1 }, (_, sn) => sn);
  return sns.map((sn) => hby.db.wigs.get(dgKey(hab.pre, hby.db.kels.getLast(hab.pre, sn)!)).length);
}

/** Run `body` with a runtime of its own over a temporary store. */
async function withRuntime(body: (hby: Habery, runtime: AgentRuntime) => Operation<void>): Promise<void> {
  await run(function*() {
    const hby = yield* createHabery({ name: `tcp-${crypto.randomUUID()}`, temp: true, skipConfig: true });
    const runtime = yield* createAgentRuntime(hby, new NodeHttpClient(), systemClock);
    try {
      yield* call(() => body(hby, runtime));
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
}

/** Run `submit` and print how long it took; the times are evidence for the pull request, not an assertion. */
function* timed(what: string, submit: Operation<unknown>): Operation<void> {
  const startedAt = performance.now();
  yield* submit;
  console.log(`TCP receipts: ${what} ${((performance.now() - startedAt) / 1000).toFixed(1)} s`);
}

Deno.test("KERIpy witnesses receipt every event and store every stream sent to them over TCP", async () => {
  const ctx = await createInteropContext();
  const witnesses = await startKeriPyWitnessHarness(ctx, { aliases: ["wan", "wil", "wes"] });
  const [first, second, added] = ["wan", "wil", "wes"].map((alias) => witnesses.node(alias));
  try {
    await withRuntime(function*(hby, runtime) {
      for (const { pre, tcpUrl } of [first, second, added]) {
        hby.db.locs.pin([pre, Schemes.tcp], { url: tcpUrl });
      }
      const controller = hby.makeHab("controller", undefined, { wits: [first.pre, second.pre], toad: 2 });
      const receiptor = new WitnessReceiptor(hby, runtime.protocol, runtime.http, runtime.clock);
      yield* timed("inception, 2 witnesses", receiptor.submit(controller.pre));
      for (let sent = 0; sent < INTERACTIONS; sent++) {
        controller.interact();
        yield* timed("interaction, 2 witnesses", receiptor.submit(controller.pre));
      }
      controller.rotate({ adds: [added.pre], toad: 3 });
      yield* timed("rotation, 3 witnesses", receiptor.submit(controller.pre));
      const twoEach = Array.from({ length: 1 + INTERACTIONS }, () => 2);
      assertEquals(receiptCounts(hby, controller), [...twoEach, 3]);

      // Nobody waits for the receipts of this stream; the witness must still have stored all of it.
      const streamed = hby.makeHab("streamed", undefined, { wits: [first.pre], toad: 1 });
      for (let sent = 0; sent < INTERACTIONS; sent++) streamed.interact();
      const { sn } = streamed.kever!;
      const events = Array.from({ length: sn + 1 }, (_, at) => acceptedEventReplayMessage(hby, streamed.pre, at));
      const stream = concatBytes(...events.map(({ message }) => message));
      yield* new TCPMessenger(first.tcpUrl, runtime.clock).send(stream);
      hby.db.locs.pin([first.pre, Schemes.http], { url: first.httpOrigin });
      for (const at of [0, sn]) {
        const asked = { pre: streamed.pre, sn: at };
        const { kind } = yield* getWitnessReceiptEndpoint(streamed, first.pre, asked, runtime.http, runtime.clock);
        assertEquals([at, kind], [at, "accepted"]);
      }
    });
  } finally {
    await witnesses.close();
    await Deno.remove(ctx.home, { recursive: true });
  }
});

Deno.test("a KERIpy witness added by a rotation receipts the later events that came with its history", async () => {
  const ctx = await createInteropContext();
  const witnesses = await startKeriPyWitnessHarness(ctx, { aliases: ["wan", "wil"] });
  const [first, added] = ["wan", "wil"].map((alias) => witnesses.node(alias));
  try {
    await withRuntime(function*(hby, runtime) {
      for (const { pre, tcpUrl } of [first, added]) hby.db.locs.pin([pre, Schemes.tcp], { url: tcpUrl });
      const controller = hby.makeHab("controller", undefined, { wits: [first.pre], toad: 1 });
      const receiptor = new WitnessReceiptor(hby, runtime.protocol, runtime.http, runtime.clock);
      yield* receiptor.submit(controller.pre);
      controller.rotate({ adds: [added.pre], toad: 2 });
      for (let made = 0; made < LATER_INTERACTIONS; made++) controller.interact();
      const history = `rotation with ${LATER_INTERACTIONS} later events`;
      yield* timed(history, receiptor.submit(controller.pre, { sn: 1 }));
      const later = Array.from({ length: LATER_INTERACTIONS }, () => 1);
      assertEquals(receiptCounts(hby, controller), [1, 2, ...later], "one connection brought every later receipt");
      for (let sn = 2; sn <= LATER_INTERACTIONS + 1; sn++) {
        yield* timed(`later event ${sn}`, receiptor.submit(controller.pre, { sn }));
      }
      assertEquals(receiptCounts(hby, controller), [1, 2, ...later.map(() => 2)]);
    });
  } finally {
    await witnesses.close();
    await Deno.remove(ctx.home, { recursive: true });
  }
});
