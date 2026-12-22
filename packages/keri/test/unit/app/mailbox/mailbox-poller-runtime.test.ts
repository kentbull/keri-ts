import { call, type Operation, run, scoped, spawn, suspend } from "effection";
import { assert, assertEquals, assertExists, assertRejects, assertStrictEquals } from "jsr:@std/assert";
import {
  MtrDex,
  ParserError,
  SerderKERI,
  type Siger,
  Signer,
  Vrsn_2_0,
  WireParseError,
} from "../../../../../cesr/mod.ts";
import { findVerifiedChallengeResponse } from "../../../../src/app/identity/challenging.ts";
import { acceptedEventReplayMessage, type Hab, type Habery } from "../../../../src/app/identity/habbing.ts";
import { SignerNotHeldError } from "../../../../src/app/identity/keeping.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { KelPublisher } from "../../../../src/app/mailbox/kel-publisher.ts";
import { MailboxDirector } from "../../../../src/app/mailbox/mailbox-director.ts";
import {
  MAILBOX_POLLER_PACING,
  type MailboxPollBatch,
  MailboxPoller,
} from "../../../../src/app/mailbox/mailbox-poller.ts";
import { mailboxTopicKey, openMailboxerForHabery } from "../../../../src/app/mailbox/mailboxing.ts";
import {
  createAgentRuntime,
  runAgentRuntime,
  settleMailboxPollBatch,
  settleRuntimeIngress,
} from "../../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { NodeHttpClient } from "../../../../src/app/transport/node-http-client.ts";
import { TransportError } from "../../../../src/app/transport/transport-error.ts";
import { FakeRuntimeHttpClient } from "../../../support/runtime-fakes.ts";

import { runtimeTurn } from "../../../../src/app/runtime/runtime-turn.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { exchange as exchangeMessage } from "../../../../src/core/exchange/protocol-exchanging.ts";
import { PacketBatch, type WorkPacket } from "../../../../src/core/packets.ts";
import { incept } from "../../../../src/core/protocol-eventing.ts";
import { messagize } from "../../../../src/core/protocol-serialization.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { waitForTaskHalt } from "../../../effection-http.ts";
import { httpClient } from "../../../support/http-client.ts";
import { routeStores } from "../../../support/packet-runtime.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

/**
 * Create an accepted local signing habitat for mailbox intake tests.
 * @param hby Owner of this test's identities and accepted state.
 * @param alias Local name for the signer.
 * @returns A single-key transferable habitat.
 */
function makeTransferableHab(hby: Habery, alias: string): Hab {
  return hby.makeHab(alias, undefined, { transferable: true, icount: 1, isith: "1", ncount: 1, nsith: "1", toad: 0 });
}

/**
 * Record one authorized HTTP provider for the recipient.
 * @param hby Owner of the endpoint records.
 * @param recipientPre Recipient AID granting the mailbox role.
 * @param label Unique fixture label used in the provider URL.
 * @returns Provider identity and URL for configuring the HTTP peer.
 */
function seedMailboxEndpoint(hby: Habery, recipientPre: string, label: string): { eid: string; url: string } {
  const eid = `mailbox-${label}-${crypto.randomUUID()}`, url = `http://${label}.mailbox.test/`;
  hby.db.locs.pin([eid, "http"], { url });
  hby.db.ends.pin([recipientPre, Roles.mailbox, eid], { allowed: true });
  return { eid, url };
}

/**
 * Encode a provider event for actual SSE intake.
 * @param msg Complete UTF-8 CESR message carried by one event.
 * @param topic Mailbox topic; defaults to challenge responses.
 * @param idx Provider ordinal; defaults to the first event.
 * @returns A finite SSE response owning its encoded bytes.
 */
function mailboxResponse(msg: Uint8Array, topic = "/challenge", idx = 0): Response {
  return new Response(`id: ${idx}\nevent: ${topic}\ndata: ${new TextDecoder().decode(msg)}\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

/**
 * Wait up to one elapsed second for an observable transition.
 * @param condition Synchronous predicate checked each runtime turn.
 * @param message Failure detail when the transition never occurs.
 */
function* waitForCondition(condition: () => boolean, message: string): Operation<void> {
  const deadline = performance.now() + 1_000;
  while (performance.now() < deadline) {
    if (condition()) return;
    yield* runtimeTurn();
  }
  throw new Error(message);
}

Deno.test("continuous mailbox consumer settles complete body-only mailbox records", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = makeTransferableHab(hby, "bob"), endpoint = seedMailboxEndpoint(hby, hab.pre, "remote");
    const http = new FakeRuntimeHttpClient();
    let available = true;
    http.registerOrigin(endpoint.url, () => {
      if (!available) return new Response(null, { status: 204 });
      available = false;
      return mailboxResponse(hab.makeEndRole(hab.pre, Roles.mailbox, true), "/reply");
    });
    const runtime = yield* createAgentRuntime(hby, http, systemClock);
    try {
      const batches: MailboxPollBatch[] = [];
      const worker = yield* spawn(() =>
        runtime.mailboxPoller.pollDo(function*(batch) {
          yield* settleMailboxPollBatch(runtime, batch);
          batches.push(batch);
        })
      );
      try {
        yield* waitForCondition(
          () => hby.db.tops.get([hab.pre, endpoint.eid])?.topics["/reply"] === 0,
          "Expected accepted mailbox input and cursor publication.",
        );
        assertEquals(batches.map(({ pre, eid, messages }) => [pre, eid, messages.length]), [[
          hab.pre,
          endpoint.eid,
          1,
        ]]);
        assertEquals(hby.db.ends.get([hab.pre, Roles.mailbox, hab.pre])?.allowed, true);
      } finally {
        yield* waitForTaskHalt(worker);
      }
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a receipt with a non-hex sequence number is dropped and the poll continues", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = makeTransferableHab(hby, "bob"), endpoint = seedMailboxEndpoint(hby, hab.pre, "hostile");
    // SAID-valid and well-formed, but "zz" is not a hex sequence number.
    const rct = new SerderKERI({
      sad: { v: "KERI10JSON000000_", t: "rct", d: hab.kever!.serder.said, i: hab.pre, s: "zz" },
      makify: true,
    });
    const poison = messagize(rct, { sigers: hab.sign(rct.raw, true) as Siger[] });
    const valid = hab.makeEndRole(hab.pre, Roles.mailbox, true);
    const text = (msg: Uint8Array) => new TextDecoder().decode(msg);
    const http = new FakeRuntimeHttpClient();
    let available = true;
    http.registerOrigin(endpoint.url, () => {
      if (!available) return new Response(null, { status: 204 });
      available = false;
      return new Response(
        `id: 0\nevent: /reply\ndata: ${text(poison)}\n\nid: 1\nevent: /reply\ndata: ${text(valid)}\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      );
    });
    const runtime = yield* createAgentRuntime(hby, http, systemClock);
    try {
      const worker = yield* spawn(() =>
        runtime.mailboxPoller.pollDo((batch) => settleMailboxPollBatch(runtime, batch))
      );
      try {
        yield* waitForCondition(
          () => hby.db.tops.get([hab.pre, endpoint.eid])?.topics["/reply"] === 1,
          "Expected the poll to pass the malformed receipt and consume the next message.",
        );
        assertEquals(hby.db.ends.get([hab.pre, Roles.mailbox, hab.pre])?.allowed, true);
      } finally {
        yield* waitForTaskHalt(worker);
      }
      // After a restart the poller asks for the message after the valid one: the malformed receipt is not re-read.
      const restarted = new MailboxDirector(hby);
      restarted.registerTopic("/reply");
      assertEquals(restarted.remoteQueryCursor(hab.pre, endpoint.eid)["/reply"], 2);
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("mailbox endpoints and later habitats progress independently of blocked HTTP peers", async () => {
  for (const role of [Roles.mailbox, Roles.witness]) {
    await run(function*() {
      const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
      const wits = role === Roles.witness
        ? ["one", "two"].map((name) => hby.makeHab(name, undefined, { transferable: false, ncount: 0 }))
        : [];
      const bob = hby.makeHab("bob", undefined, { wits: wits.map((wit) => wit.pre), toad: wits.length ? 1 : 0 });
      const proxy = makeTransferableHab(hby, "proxy");
      const endpoints = role === Roles.witness
        ? wits.map((wit, idx) => {
          const url = `http://witness-${idx}.mailbox.test/`;
          hby.db.locs.pin([wit.pre, "http"], { url });
          return { eid: wit.pre, url };
        })
        : [seedMailboxEndpoint(hby, bob.pre, "one"), seedMailboxEndpoint(hby, bob.pre, "two")];
      const proxyEndpoint = seedMailboxEndpoint(hby, proxy.pre, "proxy");
      const http = new FakeRuntimeHttpClient();
      let cleaned = 0, available = true;
      for (const endpoint of endpoints) {
        http.registerOrigin(endpoint.url, (request) =>
          new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener("abort", () => {
              cleaned++;
              reject(request.signal.reason);
            }, { once: true });
          }));
      }
      http.registerOrigin(proxyEndpoint.url, () => {
        if (!available) return new Response(null, { status: 204 });
        available = false;
        return mailboxResponse(new TextEncoder().encode("proxy replay"));
      });
      const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, systemClock, null);
      poller.registerTopic("/challenge");
      const batches: MailboxPollBatch[] = [];
      const worker = yield* spawn(() =>
        poller.pollDo((batch) => {
          batches.push(batch);
        })
      );
      try {
        yield* waitForCondition(
          () =>
            endpoints.every(({ url }) => http.requests.some((request) => request.url === url))
            && hby.db.tops.get([proxy.pre, proxyEndpoint.eid])?.topics["/challenge"] === 0,
          "Expected independent blocked peers and accepted proxy progress.",
        );
        assertEquals(batches.map(({ pre, messages }) => [pre, new TextDecoder().decode(messages[0])]), [[
          proxy.pre,
          "proxy replay",
        ]]);
      } finally {
        yield* waitForTaskHalt(worker);
        assertEquals(cleaned, 2);
        yield* hby.close(true);
      }
    });
  }
});

Deno.test("provider runtime leaves stored local messages untouched while remote polling and direct intake process replies", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const http = new FakeRuntimeHttpClient();
    const runtime = yield* createAgentRuntime(hby, http, systemClock, { enableMailboxStore: true });
    const mbx = runtime.mailboxer;
    assertExists(mbx);
    try {
      const alice = makeTransferableHab(hby, "alice"), bob = makeTransferableHab(hby, "bob");
      const senderA = makeTransferableHab(hby, "sender-a"), senderB = makeTransferableHab(hby, "sender-b");
      const deliveries = [
        { recipient: alice, sender: senderA, words: ["able", "baker"] },
        { recipient: bob, sender: senderB, words: ["charlie", "delta"] },
      ].map(({ recipient, sender, words }) => {
        const endpoint = seedMailboxEndpoint(hby, recipient.pre, recipient.name), storedWords = [...words, "stored"];
        const msg = (responseWords: string[]) =>
          sender.endorse(
            exchangeMessage("/challenge/response", { i: sender.pre, words: responseWords }, {
              sender: sender.pre,
              recipient: recipient.pre,
            })[0],
          );
        const stored = msg(storedWords);
        mbx.storeMsg(mailboxTopicKey(recipient.pre, "/challenge"), stored);
        let available = true;
        http.registerOrigin(endpoint.url, () => {
          if (!available) return new Response(null, { status: 204 });
          available = false;
          return mailboxResponse(msg(words));
        });
        return { recipient, sender, words, storedWords, stored, endpoint };
      });
      runtime.mailboxDirector.setTopics(["/challenge"]);
      const worker = yield* spawn(() => runAgentRuntime(runtime));
      try {
        yield* waitForCondition(
          () =>
            deliveries.every(({ recipient, endpoint }) =>
              hby.db.tops.get([recipient.pre, endpoint.eid])?.topics["/challenge"] === 0
            ),
          "Expected both remote mailbox events to settle.",
        );
        for (const { recipient, sender, words, storedWords, stored } of deliveries) {
          assertExists(findVerifiedChallengeResponse(hby.db, sender.pre, words));
          assertEquals(findVerifiedChallengeResponse(hby.db, sender.pre, storedWords), null);
          assertEquals([...runtime.mailboxDirector.topicIter(recipient.pre, "/challenge")], [{ idx: 0, msg: stored }]);
        }
        yield* settleRuntimeIngress(runtime, deliveries.map(({ stored }) => stored));
        for (const { recipient, sender, storedWords, stored } of deliveries) {
          assertExists(findVerifiedChallengeResponse(hby.db, sender.pre, storedWords));
          assertEquals([...runtime.mailboxDirector.topicIter(recipient.pre, "/challenge")], [{ idx: 0, msg: stored }]);
        }
      } finally {
        yield* waitForTaskHalt(worker);
      }
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("continuous mailbox polling hands off one event before requesting its sibling", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = hby.makeHab("recipient");
    const eid = "mailbox-stream";
    hby.db.locs.pin([eid, "http"], { url: "http://mailbox.test/" });
    hby.db.ends.pin([hab.pre, Roles.mailbox, eid], { allowed: true });
    const delivered = Promise.withResolvers<void>();
    let pulls = 0;
    let cancelled = false, consumerCleaned = false;
    const responseBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        const idx = pulls++;
        controller.enqueue(new TextEncoder().encode(`id: ${idx}\nevent: /reply\ndata: message-${idx}\n\n`));
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    const poller = new MailboxPoller(
      hby,
      new MailboxDirector(hby),
      httpClient(() => Promise.resolve(new Response(responseBody))),
      systemClock,
      null,
      {},
    );
    poller.registerTopic("/reply");
    const worker = yield* spawn(() =>
      poller.pollDo(function*(batch) {
        assertEquals(batch.messages.length, 1);
        delivered.resolve();
        try {
          yield* suspend(); // The consumer must finish before the next event is read.
        } finally {
          yield* runtimeTurn();
          consumerCleaned = true;
        }
      })
    );
    try {
      yield* call(() => delivered.promise);
      assertEquals(pulls, 1);
      assertEquals(hby.db.tops.get([hab.pre, eid])?.topics["/reply"], undefined);
    } finally {
      yield* worker.halt();
      assertEquals([consumerCleaned, cancelled, responseBody.locked], [true, true, false]);
      yield* hby.close(true);
    }
  });
});

/** A failed event consumer must not become persisted remote progress. */
Deno.test("remote mailbox consumer failures preserve the cursor and join response cleanup", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = hby.makeHab("recipient");
    const endpoint = seedMailboxEndpoint(hby, hab.pre, "consumer-failure");
    const failure = new Error("mailbox consumer failed");
    try {
      for (const delayed of [false, true]) {
        let cancelled = false, consumed = 0, caught: unknown;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("id: 7\nevent: /reply\ndata: message\n\n"));
          },
          cancel() {
            cancelled = true;
          },
        });
        const poller = new MailboxPoller(
          hby,
          new MailboxDirector(hby),
          httpClient(() => Promise.resolve(new Response(body))),
          systemClock,
          null,
        );
        poller.registerTopic("/reply");
        try {
          yield* call(() =>
            poller.pollDo((batch) => {
              assertEquals([batch.pre, batch.eid, batch.messages.length], [hab.pre, endpoint.eid, 1]);
              consumed++;
              if (!delayed) throw failure;
              return (function*() {
                yield* runtimeTurn();
                throw failure;
              })();
            })
          );
        } catch (error) {
          caught = error;
        }
        assertStrictEquals(caught, failure);
        assertEquals(consumed, 1);
        assertEquals(hby.db.tops.get([hab.pre, endpoint.eid]), null);
        assertEquals([cancelled, body.locked], [true, false]);
      }
    } finally {
      yield* hby.close();
    }
  });
});

Deno.test("mailbox polling normalizes positive fractional timeouts without producing zero", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    try {
      const defaults = MailboxPoller.DefaultTimeoutPolicy;
      for (
        const [value, normalized] of [
          [undefined, undefined],
          [0, undefined],
          [-1, undefined],
          [NaN, undefined],
          [Infinity, undefined],
          [-Infinity, undefined],
          [0.25, 1],
          [0.999, 1],
          [1, 1],
          [1.9, 1],
          [25, 25],
          [25.9, 25],
        ] as const
      ) {
        const poller = new MailboxPoller(
          hby,
          new MailboxDirector(hby),
          new NodeHttpClient(),
          new ManualRuntimeClock(),
          null,
          { timeouts: { requestOpenTimeoutMs: value, maxPollDurationMs: value } },
        );
        assertEquals(poller.timeoutPolicy, {
          ...defaults,
          requestOpenTimeoutMs: normalized ?? defaults.requestOpenTimeoutMs,
          maxPollDurationMs: normalized ?? defaults.maxPollDurationMs,
        }, `timeout override ${value}`);
      }
    } finally {
      yield* hby.close();
    }
  });
});

Deno.test("a mailbox that refuses the query is retried on a doubling backoff, and success resets it", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = makeTransferableHab(hby, "recipient"), endpoint = seedMailboxEndpoint(hby, hab.pre, "refusing");
    const http = new FakeRuntimeHttpClient();
    const clock = new ManualRuntimeClock();
    let status = 500;
    http.registerOrigin(endpoint.url, () =>
      status === 500
        ? new Response("Mailbox unavailable", { status })
        : mailboxResponse(new TextEncoder().encode("late reply"), "/reply"));
    const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, clock, null);
    poller.registerTopic("/reply");
    const batches: MailboxPollBatch[] = [];
    const worker = yield* spawn(() => poller.pollDo((batch) => void batches.push(batch)));
    /** Let every runnable turn finish, so a polling loop that is not waiting on the clock shows itself. */
    function* settle(): Operation<void> {
      for (let turn = 0; turn < 50; turn++) yield* runtimeTurn();
    }
    try {
      yield* settle();
      assertEquals(http.requests.length, 1, "the refusal must put the worker to sleep on the clock");
      const { initialMs } = MailboxPoller.RefusalBackoff;
      clock.advance(initialMs - 1);
      yield* settle();
      assertEquals(http.requests.length, 1);
      clock.advance(1);
      yield* settle();
      assertEquals(http.requests.length, 2);
      clock.advance(2 * initialMs - 1);
      yield* settle();
      assertEquals(http.requests.length, 2, "each consecutive refusal doubles the wait");
      clock.advance(1);
      yield* settle();
      assertEquals(http.requests.length, 3);
      // The mailbox accepts the requester: the next attempt delivers, and the following refusal starts over.
      status = 200;
      clock.advance(4 * initialMs);
      yield* waitForCondition(() => batches.length === 1, "Expected the accepted poll to deliver its event.");
      assertEquals(hby.db.tops.get([hab.pre, endpoint.eid])?.topics["/reply"], 0);
      status = 500;
      yield* settle();
      const refused = http.requests.length;
      clock.advance(initialMs - 1);
      yield* settle();
      assertEquals(http.requests.length, refused, "the backoff starts over after an accepted poll");
      clock.advance(1);
      yield* settle();
      assertEquals(http.requests.length, refused + 1);
    } finally {
      yield* waitForTaskHalt(worker);
      yield* hby.close(true);
    }
  });
});

Deno.test("the KEL publisher re-posts after an unauthorized poll on the poller's packet, and the worker backs off", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = makeTransferableHab(hby, "recipient"), endpoint = seedMailboxEndpoint(hby, hab.pre, "stale");
    const http = new FakeRuntimeHttpClient();
    const clock = new ManualRuntimeClock();
    const bodies: string[] = [];
    let holdsKel = false;
    http.registerOrigin(endpoint.url, async (request) => {
      const body = new TextDecoder().decode(await request.arrayBuffer());
      bodies.push(body);
      if (!body.includes("\"qry\"")) {
        holdsKel = true;
        return new Response(null, { status: 204 });
      }
      return holdsKel
        ? new Response(null, { status: 204 })
        : new Response("Query requester is not authorized", { status: 403 });
    });
    // The mailbox was told the KEL once, so the publisher thinks it holds it; the 403 says it does not.
    hby.db.kpub.pin([hab.pre, endpoint.eid], { d: hab.kever!.lastEst.d, dt: "2026-01-01T00:00:00.000000+00:00" });
    const publisher = new KelPublisher({ hby, http, clock });
    const polls = new Deck<WorkPacket>();
    const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, clock, null, { polls });
    poller.registerTopic("/reply");
    const worker = yield* spawn(() => poller.pollDo(() => {}));
    const kinds = () => bodies.map((body) => body.includes("\"qry\"") ? "poll" : "kel");
    function* settle(): Operation<void> {
      for (let turn = 0; turn < 50; turn++) yield* runtimeTurn();
    }
    try {
      yield* settle();
      assertEquals(kinds(), ["poll"], "the poller does not post the KEL itself");
      const refusal = { kind: "polled", outcome: "unauthorized", pre: hab.pre, mailbox: endpoint.eid } as const;
      assertEquals([...polls], [refusal]);
      assertEquals(hby.db.kpub.get([hab.pre, endpoint.eid])?.d, hab.kever!.lastEst.d, "the poller only reports");
      // The publisher forgets what the mailbox was given and posts the KEL again.
      polls.clear();
      const answered = yield* publisher.processOnce({ packets: new PacketBatch([refusal]) });
      assertEquals(answered.posts.map((result) => result.outcome), ["told"]);
      assert(bodies[1].includes(hab.pre) && bodies[1].includes("\"icp\""), "the publisher's post carries the KEL");
      const { initialMs } = MailboxPoller.RefusalBackoff;
      clock.advance(initialMs - 1);
      yield* settle();
      assertEquals(kinds(), ["poll", "kel"], "the worker waits out its backoff");
      clock.advance(1);
      yield* settle();
      assertEquals(kinds().slice(0, 3), ["poll", "kel", "poll"], "the next poll is served");
      assertEquals(polls.peekHead(), { kind: "polled", outcome: "served", pre: hab.pre, mailbox: endpoint.eid });
    } finally {
      yield* waitForTaskHalt(worker);
      yield* hby.close(true);
    }
  });
});

Deno.test("the KEL publisher tries again a mailbox it had given up once it serves a poll", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = makeTransferableHab(hby, "recipient"), endpoint = seedMailboxEndpoint(hby, hab.pre, "back");
    const http = new FakeRuntimeHttpClient();
    const clock = new ManualRuntimeClock(1_000);
    let kelStatus = 503;
    http.registerOrigin(endpoint.url, async (request) => {
      const body = new TextDecoder().decode(await request.arrayBuffer());
      return body.includes("\"qry\"") ? new Response(null, { status: 204 }) : new Response(null, { status: kelStatus });
    });
    const publisher = new KelPublisher({ hby, http, clock, retry: { baseMs: 1, maxMs: 1, boundMs: 1 } });
    const state = () => publisher.statusOf(hab.pre).map((entry) => entry.state);
    // The mailbox refuses the KEL until the publisher gives the post up.
    yield* publisher.processOnce();
    clock.advance(2);
    yield* publisher.processOnce();
    assertEquals(state(), ["timed-out"]);
    kelStatus = 204;
    clock.advance(10);
    assertEquals((yield* publisher.processOnce()).posts, [], "a timed-out post is not retried on its own");
    const polls = new Deck<WorkPacket>();
    const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, clock, null, { polls });
    poller.registerTopic("/reply");
    const worker = yield* spawn(() => poller.pollDo(() => {}));
    try {
      for (let turn = 0; turn < 50 && polls.empty; turn++) yield* runtimeTurn();
      assertEquals(polls.peekHead(), { kind: "polled", outcome: "served", pre: hab.pre, mailbox: endpoint.eid });
      // The served poll says the mailbox is back: the packet re-arms the entry and the pass posts.
      const answered = yield* publisher.processOnce({ packets: new PacketBatch(polls.toArray()) });
      assertEquals(answered.posts.map((result) => result.outcome), ["told"]);
      assertEquals(state(), ["published"]);
    } finally {
      yield* waitForTaskHalt(worker);
      yield* hby.close(true);
    }
  });
});

Deno.test("a connection failure backs the worker off instead of failing pollDo", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = makeTransferableHab(hby, "recipient"), endpoint = seedMailboxEndpoint(hby, hab.pre, "unreachable");
    const http = new FakeRuntimeHttpClient();
    const clock = new ManualRuntimeClock();
    http.registerOrigin(endpoint.url, () => {
      throw new TransportError("connection refused");
    });
    const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, clock, null);
    poller.registerTopic("/reply");
    // A worker that threw would fail this root through its parent; the run below only ends if it does not.
    const worker = yield* spawn(() => poller.pollDo(() => {}));
    function* settle(): Operation<void> {
      for (let turn = 0; turn < 50; turn++) yield* runtimeTurn();
    }
    try {
      yield* settle();
      assertEquals(http.requests.length, 1);
      clock.advance(MailboxPoller.RefusalBackoff.initialMs);
      yield* settle();
      assertEquals(http.requests.length, 2, "the worker is alive and polls again after its backoff");
    } finally {
      yield* waitForTaskHalt(worker);
      yield* hby.close(true);
    }
  });
});

/** A keyless non-transferable hab opened without its signer, and the signer the host holds later. */
function keylessHab(hby: Habery, alias: string) {
  const signer = Signer.random({ code: MtrDex.Ed25519_Seed, transferable: false });
  const serder = incept([signer.verfer.qb64], { version: Vrsn_2_0, code: signer.verfer.code, nsith: "0", toad: 0 });
  const hab = hby.makeSignedHab(alias, undefined, { serder, sigers: [signer.sign(serder.raw, { index: 0 }) as Siger] });
  return { hab, signer };
}

Deno.test("poller worker resumes within one tock of hold", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true, skipSignator: true });
    const { hab, signer } = keylessHab(hby, "custodial");
    const endpoint = seedMailboxEndpoint(hby, hab.pre, "unheld");
    const http = new FakeRuntimeHttpClient();
    http.registerOrigin(endpoint.url, () => new Response(null, { status: 204 }));
    const clock = new ManualRuntimeClock();
    const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, clock, null);
    poller.registerTopic("/reply");
    // A worker that threw would fail this root through its parent; the run below only ends if it does not.
    yield* routeStores([hby.mgr.facts], { signerHeld: [poller.work] });
    const worker = yield* spawn(() => poller.pollDo(() => {}, MAILBOX_POLLER_PACING.tockMs));
    function* tock(): Operation<void> {
      clock.advance(MAILBOX_POLLER_PACING.tockMs);
      for (let turn = 0; turn < 50; turn++) yield* runtimeTurn();
    }
    try {
      for (let n = 0; n < 5; n++) yield* tock();
      assertEquals(http.requests.length, 0, "a signer that is not held is not polled, and the worker stays alive");
      hby.mgr.hold([signer]);
      yield* tock();
      assert(http.requests.length > 0, "the worker polls on the next tock after hold");
    } finally {
      yield* waitForTaskHalt(worker);
      yield* hby.close(true);
    }
  });
});

Deno.test("runtime ends when a loop throws SignerNotHeldError", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const runtime = yield* createAgentRuntime(hby, new FakeRuntimeHttpClient(), systemClock);
    const missing = Signer.random({ code: MtrDex.Ed25519_Seed, transferable: false });
    runtime.counselor.processOnce = function*() {
      throw new SignerNotHeldError(missing.verfer.qb64);
    };
    let failure: unknown = null;
    try {
      yield* scoped(() => runAgentRuntime(runtime, { pollMailbox: false }));
    } catch (error) {
      failure = error;
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
    assert(failure instanceof SignerNotHeldError, "the escaped error ends the runtime");
    assertEquals(failure.pub, missing.verfer.qb64);
  });
});

for (const boundary of ["headers", "SSE"] as const) {
  Deno.test(`sub-millisecond mailbox ${boundary} timeout expires at one millisecond and joins cleanup`, async () => {
    await run(function*() {
      const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
      const hab = hby.makeHab("recipient");
      seedMailboxEndpoint(hby, hab.pre, "minimum-timeout");
      const clock = new ManualRuntimeClock();
      let waiting = false, cleaned = false, consumed = false;
      const http = httpClient((_url, init) => {
        if (boundary === "headers") {
          waiting = true;
          return new Promise<Response>((_resolve, reject) => {
            init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
          }).finally(() => {
            cleaned = true;
          });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            pull() {
              waiting = true;
            },
            async cancel() {
              await Promise.resolve();
              cleaned = true;
            },
          }, { highWaterMark: 0 }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      });
      const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, clock, null, {
        timeouts: { requestOpenTimeoutMs: 0.25, maxPollDurationMs: 0.25 },
      });
      poller.registerTopic("/reply");
      try {
        const worker = yield* spawn(() =>
          poller.pollDo(() => {
            consumed = true;
          })
        );
        try {
          yield* waitForCondition(() => waiting, `Expected a pending ${boundary} operation.`);
          clock.advance(0);
          yield* runtimeTurn();
          assertEquals(cleaned, false, "a positive timeout must not expire at time zero");
          clock.advance(1);
          yield* waitForCondition(() => cleaned, `Expected ${boundary} timeout cleanup at one millisecond.`);
          assertEquals(clock.now(), 1);
          assertEquals(consumed, false);
        } finally {
          yield* waitForTaskHalt(worker);
        }
        assertEquals(cleaned, true);
      } finally {
        yield* hby.close();
      }
    });
  });
}

Deno.test("mailbox polling includes providers and current witnesses once per shared provider history", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const wit = hby.makeHab("wit", undefined, { transferable: false, ncount: 0 });
    const shared = hby.makeHab("shared", undefined, { transferable: false, ncount: 0 });
    const hab = hby.makeHab("subject", undefined, { wits: [wit.pre, shared.pre], toad: 1 });
    const provider = seedMailboxEndpoint(hby, hab.pre, "provider");
    hby.db.ends.pin([hab.pre, Roles.mailbox, shared.pre], { allowed: true });
    const removed = seedMailboxEndpoint(hby, hab.pre, "cut");
    hby.db.ends.pin([hab.pre, Roles.mailbox, removed.eid], { allowed: false });
    const tcpOnly = seedMailboxEndpoint(hby, hab.pre, "tcp");
    hby.db.locs.rem([tcpOnly.eid, "http"]);
    hby.db.locs.pin([tcpOnly.eid, "tcp"], { url: "tcp://tcp.mailbox.test:5621" });
    const endpoints = [
      provider,
      ...[wit, shared].map((peer) => {
        const url = `https://${peer.name}.mailbox.test/`;
        hby.db.locs.pin([peer.pre, "http"], { url: "http://unpreferred.mailbox.test/" });
        hby.db.locs.pin([peer.pre, "https"], { url });
        return { eid: peer.pre, url };
      }),
    ];
    const http = new FakeRuntimeHttpClient();
    const seen: string[] = [];
    let cleaned = 0;
    for (const { eid, url } of endpoints) {
      http.registerOrigin(url, (request) =>
        new Promise<Response>((_resolve, reject) => {
          seen.push(eid);
          request.signal.addEventListener("abort", () => {
            cleaned++;
            reject(request.signal.reason);
          }, { once: true });
        }));
    }
    const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, systemClock, null);
    poller.registerTopic("/reply");
    const worker = yield* spawn(() => poller.pollDo(function*() {}));
    try {
      yield* waitForCondition(() => seen.length === 3, "Expected every distinct provider and witness to be polled.");
      assertEquals(seen.toSorted(), endpoints.map(({ eid }) => eid).toSorted());
    } finally {
      yield* waitForTaskHalt(worker);
      assertEquals(cleaned, 3);
      yield* hby.close(true);
    }
  });
});

Deno.test("mailbox media fallback closes the refusal, reuses signed bytes and advances only after consumption", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = makeTransferableHab(hby, "recipient"), endpoint = seedMailboxEndpoint(hby, hab.pre, "legacy");
    const closing = Promise.withResolvers<void>(), closeRelease = Promise.withResolvers<void>();
    const consuming = Promise.withResolvers<void>(), consumeRelease = Promise.withResolvers<void>();
    const attempts: { type: string | null; attachment: string | null; destination: string | null; body: Uint8Array }[] =
      [];
    let closed = false;
    const http = httpClient(async (url, init) => {
      const request = new Request(url, init);
      attempts.push({
        type: request.headers.get("Content-Type"),
        attachment: request.headers.get("CESR-ATTACHMENT"),
        destination: request.headers.get("CESR-DESTINATION"),
        body: new Uint8Array(await request.arrayBuffer()),
      });
      if (attempts.length === 1) {
        const refusal = Response.json({ title: "Content type error", description: "Unacceptable content type." }, {
          status: 406,
        });
        const cancel = refusal.body!.cancel.bind(refusal.body);
        refusal.body!.cancel = async reason => {
          closing.resolve();
          await closeRelease.promise;
          await cancel(reason);
          closed = true;
        };
        return refusal;
      }
      assertEquals(closed, true, "the original response must finish closing before the alternate opens");
      return mailboxResponse(hab.makeEndRole(hab.pre, Roles.mailbox, true), "/reply");
    });
    const runtime = yield* createAgentRuntime(hby, http, systemClock);
    runtime.mailboxDirector.registerTopic("/reply");
    try {
      const worker = yield* spawn(() =>
        runtime.mailboxPoller.pollDo(function*(batch) {
          yield* settleMailboxPollBatch(runtime, batch);
          consuming.resolve();
          yield* call(() => consumeRelease.promise);
        })
      );
      try {
        yield* call(() => closing.promise);
        assertEquals(attempts.length, 1);
        closeRelease.resolve();
        yield* call(() => consuming.promise);
        assertEquals(attempts.map(attempt => attempt.type), ["application/cesr", "application/cesr+json"]);
        assertEquals(attempts[1].body, attempts[0].body);
        assertEquals(attempts[1].attachment, attempts[0].attachment);
        assertEquals(attempts.map(attempt => attempt.destination), [endpoint.eid, endpoint.eid]);
        assertEquals(hby.db.ends.get([hab.pre, Roles.mailbox, hab.pre])?.allowed, true);
        assertEquals(hby.db.tops.get([hab.pre, endpoint.eid])?.topics["/reply"], undefined);
        consumeRelease.resolve();
        yield* waitForCondition(
          () => hby.db.tops.get([hab.pre, endpoint.eid])?.topics["/reply"] === 0,
          "Expected the consumed legacy mailbox event to advance its durable cursor.",
        );
      } finally {
        closeRelease.resolve();
        consumeRelease.resolve();
        yield* waitForTaskHalt(worker);
      }
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("mailbox authentication refusal mentioning content type does not negotiate alternate media", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = makeTransferableHab(hby, "recipient");
    seedMailboxEndpoint(hby, hab.pre, "auth-refusal");
    const types: (string | null)[] = [];
    const clock = new ManualRuntimeClock();
    const runtime = yield* createAgentRuntime(
      hby,
      httpClient((_url, init) => {
        types.push(new Headers(init?.headers).get("Content-Type"));
        return Response.json(
          { title: "Authentication error", description: "Signature refused for this content type." },
          {
            status: 406,
          },
        );
      }),
      clock,
    );
    try {
      const worker = yield* spawn(() =>
        runtime.mailboxPoller.pollDo(function*() {
          throw new Error("A refused poll cannot deliver mailbox events");
        })
      );
      try {
        yield* waitForCondition(() => types.length >= 1, "Expected the refused polling window.");
        for (let turn = 0; turn < 50; turn++) yield* runtimeTurn();
        assertEquals(types, ["application/cesr"], "the refusal ends the window without an alternate request");
        clock.advance(MailboxPoller.RefusalBackoff.initialMs);
        yield* waitForCondition(() => types.length >= 2, "Expected the next ordinary polling window.");
        assertEquals(types.slice(0, 2), ["application/cesr", "application/cesr"]);
      } finally {
        yield* waitForTaskHalt(worker);
      }
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("mailbox refusal close failure propagates before any alternate submission", async () => {
  const fault = new Error("refused mailbox response close failed");
  let attempts = 0;
  const error = await assertRejects(() =>
    run(function*() {
      const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
      const hab = makeTransferableHab(hby, "recipient");
      seedMailboxEndpoint(hby, hab.pre, "close-failure");
      const runtime = yield* createAgentRuntime(
        hby,
        httpClient(() => {
          attempts++;
          const response = Response.json({ title: "Content type error", description: "Unacceptable content type." }, {
            status: 406,
          });
          response.body!.cancel = () => Promise.reject(fault);
          return response;
        }),
        systemClock,
      );
      try {
        yield* runtime.mailboxPoller.pollDo(function*() {
          throw new Error("The refused response cannot deliver events");
        });
      } finally {
        yield* runtime.close();
        yield* hby.close(true);
      }
    })
  );
  assertStrictEquals(error, fault);
  assertEquals(attempts, 1);
});

Deno.test("settleMailboxPollBatch skips an unparseable frame and still settles the rest of the batch", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = makeTransferableHab(hby, "bob");
    const http = new FakeRuntimeHttpClient();
    const runtime = yield* createAgentRuntime(hby, http, systemClock);
    try {
      const poison = new TextEncoder().encode("-ZZZbad");
      const valid = hab.makeEndRole(hab.pre, Roles.mailbox, true);
      // The unparseable frame is skipped so the valid message that follows is still processed,
      // instead of the whole batch (and the poll loop) failing on the bad frame.
      yield* settleMailboxPollBatch(runtime, { pre: hab.pre, eid: "provider", messages: [poison, valid] });
      assertEquals(hby.db.ends.get([hab.pre, Roles.mailbox, hab.pre])?.allowed, true);
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("settleMailboxPollBatch propagates a dispatch-side ParserError from corrupt stored state", async () => {
  await run(function*() {
    const source = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const provider = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const runtime = yield* createAgentRuntime(provider, new FakeRuntimeHttpClient(), systemClock);
    try {
      const controller = makeTransferableHab(source, "controller");
      // The provider accepts the controller's inception through the mailbox path.
      yield* settleMailboxPollBatch(runtime, {
        pre: controller.pre,
        eid: "provider",
        messages: [acceptedEventReplayMessage(source, controller.pre, 0).message],
      });
      assertExists(provider.db.getState(controller.pre));
      // Corrupt the provider's stored verifier, then feed a valid next event: dispatching it
      // raises a non-WireParseError ParserError, which must propagate (the frame is valid, not
      // garbage) rather than be skipped and advance the cursor past an unprocessed message.
      const state = provider.db.getState(controller.pre)!;
      provider.db.pinState(controller.pre, { ...state, k: ["!"] });
      provider.db.kevers.delete(controller.pre);
      controller.interact();
      let caught: unknown;
      try {
        yield* settleMailboxPollBatch(runtime, {
          pre: controller.pre,
          eid: "provider",
          messages: [acceptedEventReplayMessage(source, controller.pre, 1).message],
        });
      } catch (error) {
        caught = error;
      }
      assert(caught instanceof ParserError);
      assert(!(caught instanceof WireParseError));
    } finally {
      yield* runtime.close();
      yield* source.close(true);
      yield* provider.close(true);
    }
  });
});

Deno.test("a witness rotated in is polled once its event is accepted", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const witness = hby.makeHab("witness", undefined, { transferable: false, ncount: 0 });
    const bob = hby.makeHab("bob", undefined, { transferable: true });
    const url = "http://witness.mailbox.test/";
    hby.db.locs.pin([witness.pre, "http"], { url });
    const http = new FakeRuntimeHttpClient();
    http.registerOrigin(url, () => new Response(null, { status: 204 }));
    const clock = new ManualRuntimeClock();
    const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, clock, null);
    poller.registerTopic("/challenge");
    yield* routeStores([hby.db.facts], { kel: [poller.work] });
    const worker = yield* spawn(() => poller.pollDo(() => {}, MAILBOX_POLLER_PACING.tockMs));
    const settle = function*() {
      for (let turn = 0; turn < 20; turn++) yield* runtimeTurn();
    };
    try {
      yield* settle();
      assertEquals(http.requests.length, 0, "no endpoint yet");
      bob.rotate({ adds: [witness.pre], toad: 1 });
      for (let tock = 0; tock < 5 && http.requests.length === 0; tock++) {
        clock.advance(MAILBOX_POLLER_PACING.tockMs);
        yield* settle();
      }
      assert(http.requests.some((request) => request.url === url), "the rotated-in witness is polled");
    } finally {
      yield* waitForTaskHalt(worker);
      yield* hby.close(true);
    }
  });
});

/** A group of two local members, `alice` as the recorded member, with one authorized mailbox of its own. */
function groupWithMailbox(hby: Habery) {
  const [alice, bob] = ["alice", "bob"].map((name) => hby.makeHab(name, undefined, { transferable: true, toad: 0 }));
  const group = hby.makeGroupHab("team", alice, [alice.pre, bob.pre], undefined, undefined, {
    isith: "2",
    nsith: "2",
    toad: 0,
  }).hab;
  const endpoint = seedMailboxEndpoint(hby, group.pre, "group");
  const http = new FakeRuntimeHttpClient();
  const bodies: string[] = [];
  http.registerOrigin(endpoint.url, async (request) => {
    bodies.push(new TextDecoder().decode(await request.arrayBuffer()));
    return new Response(null, { status: 204 });
  });
  /** What `replaceGroupMember` leaves in the store: the record names `member`. */
  const replaceWith = (member: Hab) => hby.db.pinHab(group.pre, { ...hby.db.getHab(group.pre)!, mid: member.pre });
  return { alice, bob, group, endpoint, http, bodies, replaceWith };
}

/** Run `poller` until `until` holds, advancing the tock clock so a prompted identifier is re-selected. */
function* tockUntil(clock: ManualRuntimeClock, until: () => boolean, message: string): Operation<void> {
  for (let tock = 0; tock < 20 && !until(); tock++) {
    clock.advance(MAILBOX_POLLER_PACING.tockMs);
    for (let turn = 0; turn < 20; turn++) yield* runtimeTurn();
  }
  assert(until(), message);
}

/** How many of `bodies` are queries signed by `member`, whose prefix is the query's own `i`. */
const signedBy = (bodies: readonly string[], member: Hab) =>
  bodies.filter((body) => body.includes(`"i":"${member.pre}"`)).length;

Deno.test("poller respawns group worker when local member changes", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const { alice, bob, group, http, bodies, replaceWith } = groupWithMailbox(hby);
    const clock = new ManualRuntimeClock();
    const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, clock, null);
    poller.registerTopic("/reply");
    const worker = yield* spawn(() => poller.pollDo(() => {}, MAILBOX_POLLER_PACING.tockMs));
    try {
      yield* tockUntil(clock, () => signedBy(bodies, alice) > 0, "the recorded member polls");
      assertEquals(signedBy(bodies, bob), 0);
      replaceWith(bob);
      poller.work.append({ kind: "habitat", pre: group.pre });
      yield* tockUntil(clock, () => signedBy(bodies, bob) > 0, "the replacement polls on the next tock");
      // The old worker is halted, not left polling beside the new one.
      const stale = signedBy(bodies, alice);
      for (let turn = 0; turn < 50; turn++) yield* runtimeTurn();
      assertEquals(signedBy(bodies, alice), stale);
    } finally {
      yield* waitForTaskHalt(worker);
      yield* hby.close(true);
    }
  });
});

Deno.test("poller signs group poll with replacement member", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const { alice, bob, group, http, bodies, replaceWith } = groupWithMailbox(hby);
    replaceWith(bob);
    const clock = new ManualRuntimeClock();
    const poller = new MailboxPoller(hby, new MailboxDirector(hby), http, clock, null);
    poller.registerTopic("/reply");
    const worker = yield* spawn(() => poller.pollDo(() => {}, MAILBOX_POLLER_PACING.tockMs));
    try {
      yield* tockUntil(clock, () => bodies.length > 0, "the group is polled");
      assertEquals(signedBy(bodies, alice), 0, "the recorded member's replacement signs, never the old member");
      assertEquals(signedBy(bodies, bob), bodies.length);
      assert(bodies.every((body) => body.includes(`"q":{"topics":{"/reply":0},"i":"${group.pre}"`)));
    } finally {
      yield* waitForTaskHalt(worker);
      yield* hby.close(true);
    }
  });
});

Deno.test("a mailbox host never polls itself for a local group it keeps mail for, but still for a single-sig", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const mailboxer = yield* openMailboxerForHabery(hby);
    try {
      const { alice, group, http, bodies } = groupWithMailbox(hby);
      // This Habery's own host is the mailbox of both a local single-sig habitat and the local group.
      const host = hby.makeHab("host", undefined, { transferable: false });
      const solo = makeTransferableHab(hby, "solo");
      const url = "http://host.mailbox.test/";
      hby.db.locs.pin([host.pre, "http"], { url });
      for (const pre of [solo.pre, group.pre]) hby.db.ends.pin([pre, Roles.mailbox, host.pre], { allowed: true });
      const own: string[] = [];
      http.registerOrigin(url, async (request) => {
        own.push(new TextDecoder().decode(await request.arrayBuffer()));
        return new Response(null, { status: 204 });
      });
      for (const store of [mailboxer, null]) {
        own.length = 0;
        bodies.length = 0;
        const clock = new ManualRuntimeClock();
        const director = new MailboxDirector(hby, store ? { mailboxer: store } : {});
        const poller = new MailboxPoller(hby, director, http, clock, null);
        poller.registerTopic("/reply");
        const worker = yield* spawn(() => poller.pollDo(() => {}, MAILBOX_POLLER_PACING.tockMs));
        try {
          // The single-sig habitat's only local delivery of stored mail is the loopback poll, with or without a store.
          yield* tockUntil(clock, () => signedBy(own, solo) > 0, "the single-sig subject polls its local mailbox");
          // The group's remote mailbox is polled either way.
          yield* tockUntil(clock, () => signedBy(bodies, alice) > 0, "the group polls its remote mailbox");
          if (store) {
            // The provider ingests the group's mail on arrival, so it never polls its own endpoint for the group.
            for (let turn = 0; turn < 50; turn++) yield* runtimeTurn();
            assertEquals(signedBy(own, alice), 0);
          } else {
            // Without the store this runtime is not the provider, and polls the group's mailbox like any client.
            yield* tockUntil(clock, () => signedBy(own, alice) > 0, "a runtime without the store polls the group");
          }
        } finally {
          yield* waitForTaskHalt(worker);
        }
      }
    } finally {
      yield* mailboxer.close(true);
      yield* hby.close(true);
    }
  });
});
