/**
 * TCP sends to real KERIpy witnesses. A send that expects a receipt or an answer waits for it, so every witness serves
 * it. A send that expects nothing ends its output at once: KERIpy witnesses without the TCP close fix then discard what
 * they have not parsed, so what they store of such a send is printed and not asserted.
 */
import { concatBytes } from "cesr-ts";
import { call, type Operation, run } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { acceptedEventReplayMessage, type Hab, type Habery } from "../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../src/app/identity/lmdb-habery.ts";

import { type AgentRuntime, createAgentRuntime } from "../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../src/app/runtime/runtime-clock.ts";
import { NO_RESPONSE } from "../../../src/app/transport/expected-response.ts";
import { NodeHttpClient } from "../../../src/app/transport/node-http-client.ts";
import { TCPMessenger } from "../../../src/app/transport/tcp-messenger.ts";
import { getWitnessReceiptEndpoint } from "../../../src/app/witness/receipt-client.ts";
import { Receiptor, WitnessReceiptor } from "../../../src/app/witness/receipting.ts";
import { QUERY_ANSWER_LIMIT_MS, type QueryRequest } from "../../../src/core/requests.ts";
import { Schemes } from "../../../src/core/schemes.ts";
import { dgKey } from "../../../src/db/core/keys.ts";
import { failureOf } from "../../support/packet-runtime.ts";
import { createInteropContext, type KeriPyWitnessNode, startKeriPyWitnessHarness } from "./interop-test-helpers.ts";
import type { KeripyProvenance } from "./keripy-runtime.ts";

/** Interactions receipted one by one by each cohort of witnesses. */
const INTERACTIONS = 3;
/** Interactions that exist before the rotation that adds a witness is receipted. */
const LATER_INTERACTIONS = 12;
/** KERIpy references whose witnesses discard unparsed input when they see the end of our output. */
const DISCARDS_INPUT_AT_OUR_END = [
  "06aa382e3bb35c4c6e5f4d909b3a4c7eaceeb67d", // kentbull/keripy v2-spec on hio 0.7.20
  "c7e74adc3129ba36302db32e58056560b0927424", // WebOfTrust/keripy main on hio 0.7.20
];

/** Whether the witnesses of the interop context in `home` serve everything that arrived before our end. */
async function servesInputAfterOurEnd(home: string): Promise<boolean> {
  const { commit } = JSON.parse(await Deno.readTextFile(`${home}/keripy-runtime.json`)) as KeripyProvenance;
  return !DISCARDS_INPUT_AT_OUR_END.includes(commit);
}

/** How many witnesses' verified signatures are held for each event of `hab`, from its inception on. */
function receiptCounts(hby: Habery, hab: Hab): number[] {
  const sns = Array.from({ length: hab.kever!.sn + 1 }, (_, sn) => sn);
  return sns.map((sn) => hby.db.wigs.get(dgKey(hab.pre, hby.db.kels.getLast(hab.pre, sn)!)).length);
}

/** How many witnesses' signatures `node` itself holds for each event of `hab`; null for an event it did not store. */
function* countsHeldBy(node: KeriPyWitnessNode, hab: Hab, runtime: AgentRuntime): Operation<(number | null)[]> {
  const { hby, http, clock } = runtime;
  const counts: (number | null)[] = [];
  hby.db.locs.pin([node.pre, Schemes.http], { url: node.httpOrigin });
  for (let sn = 0; sn <= hab.kever!.sn; sn++) {
    const answer = yield* getWitnessReceiptEndpoint(hab, node.pre, { pre: hab.pre, sn }, http, clock);
    counts.push(answer.kind === "accepted" ? answer.wigers.length : null);
  }
  hby.db.locs.rem([node.pre, Schemes.http]);
  return counts;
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

/** Run `work` and print how long it took; the times are evidence for the pull request, not an assertion. */
function* timed(what: string, work: Operation<unknown>): Operation<number> {
  const startedAt = performance.now();
  yield* work;
  const tookMs = performance.now() - startedAt;
  console.log(`TCP: ${what} ${(tookMs / 1000).toFixed(2)} s`);
  return tookMs;
}

Deno.test("KERIpy witnesses receipt every event over TCP, and are sent each other's receipts", async () => {
  const ctx = await createInteropContext();
  const witnesses = await startKeriPyWitnessHarness(ctx, { aliases: ["wan", "wil", "wes"] });
  const nodes = ["wan", "wil", "wes"].map((alias) => witnesses.node(alias));
  const [first, second, added] = nodes;
  const isFixed = await servesInputAfterOurEnd(ctx.home);
  try {
    await withRuntime(function*(hby, runtime) {
      for (const { pre, tcpUrl } of nodes) hby.db.locs.pin([pre, Schemes.tcp], { url: tcpUrl });
      const controller = hby.makeHab("controller", undefined, { wits: [first.pre, second.pre], toad: 2 });
      const receiptor = new WitnessReceiptor(hby, runtime.protocol, runtime.http, runtime.clock);
      const interactions = function*(cohort: string): Operation<void> {
        for (let sent = 0; sent < INTERACTIONS; sent++) {
          controller.interact();
          yield* timed(`interaction, ${cohort}`, receiptor.submit(controller.pre));
        }
      };
      yield* timed("inception, 2 witnesses", receiptor.submit(controller.pre));
      yield* interactions("2 witnesses");
      controller.rotate({ adds: [added.pre], toad: 3 });
      yield* timed("rotation, 3 witnesses", receiptor.submit(controller.pre));
      yield* interactions("3 witnesses");

      const twoEach = Array.from({ length: 1 + INTERACTIONS }, () => 2);
      const threeEach = Array.from({ length: 1 + INTERACTIONS }, () => 3);
      assertEquals(receiptCounts(hby, controller), [...twoEach, ...threeEach]);

      // Each witness signed every event that names it; the other signatures it holds came with the fan-out.
      for (const node of nodes) {
        const held = yield* countsHeldBy(node, controller, runtime);
        console.log(`TCP: receipts ${node.alias} holds for each event ${JSON.stringify(held)}`);
        if (isFixed) assertEquals(held.slice(twoEach.length), threeEach);
        if (isFixed && node !== added) assertEquals(held.slice(0, twoEach.length), twoEach);
      }
    });
  } finally {
    await witnesses.close();
    await Deno.remove(ctx.home, { recursive: true });
  }
});

Deno.test("a KERIpy witness with the TCP close fix stores a stream nobody expects an answer to", async () => {
  const ctx = await createInteropContext();
  const witnesses = await startKeriPyWitnessHarness(ctx, { aliases: ["wan"] });
  const node = witnesses.node("wan");
  const isFixed = await servesInputAfterOurEnd(ctx.home);
  try {
    await withRuntime(function*(hby, runtime) {
      const STREAMS = 5;
      let stored = 0;
      for (let sent = 0; sent < STREAMS; sent++) {
        const hab = hby.makeHab(`streamed-${sent}`, undefined, { wits: [node.pre], toad: 1 });
        for (let made = 0; made < INTERACTIONS; made++) hab.interact();
        const events = Array.from({ length: hab.kever!.sn + 1 }, (_, sn) => sn);
        const stream = concatBytes(...events.map((sn) => acceptedEventReplayMessage(hby, hab.pre, sn).message));
        const messenger = new TCPMessenger(node.tcpUrl, runtime.clock);
        yield* timed("4 events, no response expected", messenger.send(stream, { expects: NO_RESPONSE }));
        const held = yield* countsHeldBy(node, hab, runtime);
        stored += held.filter((count) => count !== null).length;
      }
      const total = STREAMS * (INTERACTIONS + 1);
      console.log(`TCP: stored ${stored} of ${total} events sent without an expected response`);
      if (isFixed) assertEquals(stored, total);
    });
  } finally {
    await witnesses.close();
    await Deno.remove(ctx.home, { recursive: true });
  }
});

Deno.test("a query over TCP brings the whole key history, and one without an answer ends at its limit", async () => {
  const ctx = await createInteropContext();
  const witnesses = await startKeriPyWitnessHarness(ctx, { aliases: ["wan"] });
  const node = witnesses.node("wan");
  let subject = "";
  try {
    await withRuntime(function*(hby, runtime) {
      hby.db.locs.pin([node.pre, Schemes.tcp], { url: node.tcpUrl });
      const hab = hby.makeHab("subject", undefined, { wits: [node.pre], toad: 1 });
      for (let made = 0; made < LATER_INTERACTIONS; made++) hab.interact();
      yield* new Receiptor(hby, runtime.protocol, runtime.http, runtime.clock).catchup(hab.pre, node.pre);
      subject = hab.pre;
    });
    await withRuntime(function*(hby, { querying }) {
      hby.db.locs.pin([node.pre, Schemes.tcp], { url: node.tcpUrl });
      const signer = hby.makeHab("asker").pre;
      const ask = (s: string) => {
        querying.enqueue({
          answerWithinMs: QUERY_ANSWER_LIMIT_MS,
          pre: subject,
          route: "logs",
          q: { fn: "0", s },
          signer,
          src: node.pre,
          wits: [node.pre],
        });
        return querying.deliverOnce();
      };
      for (let asked = 0; asked < 3; asked++) yield* timed("answered logs query", ask("0"));
      assertEquals(hby.db.getKever(subject)?.sn, LATER_INTERACTIONS);
      const tookMs = yield* timed("logs query without an answer", failureOf(() => ask("ff")));
      assert(tookMs >= QUERY_ANSWER_LIMIT_MS);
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
