import { call, run, spawn, type Task } from "effection";
import { assert, assertEquals, assertExists, assertRejects, assertStrictEquals, assertThrows } from "jsr:@std/assert";
import { MtrDex, parseBytes, ParserError, SerderKERI, type Siger, Signer, Vrsn_2_0 } from "../../../../../cesr/mod.ts";
import { queryCommand } from "../../../../../tufa/src/cli/commands/query.ts";
import { acceptedEventReplayMessage, type Hab, type Habery } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { envelopeFromFrame, queryEnvelopeFromDispatch } from "../../../../src/app/protocol/parsering.ts";
import { AnchorQuerier, KeyStateNoticer, SeqNoQuerier } from "../../../../src/app/queries/querying.ts";
import { UNSENDABLE_QUERY_LIMIT_MS, WitnessInquisitor } from "../../../../src/app/queries/witness-inquisitor.ts";
import { createAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { readCesrRequestBytes } from "../../../../src/app/transport/cesr-http.ts";
import { type HttpClient } from "../../../../src/app/transport/http-client.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

import { ValidationError } from "../../../../src/core/errors.ts";
import { incept, reply as replyEvent } from "../../../../src/core/protocol-eventing.ts";
import { QUERY_ANSWER_LIMIT_MS, type QueryInstruction, type QueryRequest } from "../../../../src/core/requests.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { makeNowIso8601 } from "../../../../src/time/mod.ts";
import { protocolFixture } from "../../../protocol-fixture.ts";
import { runAgentRuntimeUntil } from "../../../support/converging.ts";
import { httpClient } from "../../../support/http-client.ts";
import { settle, watching, watchingRuntime } from "../../../support/packet-runtime.ts";
import { ask } from "../../../support/requests.ts";

// @ts-expect-error Routed work must identify its target.
void ({ route: "logs", q: {}, answerWithinMs: QUERY_ANSWER_LIMIT_MS } satisfies QueryRequest);
// @ts-expect-error Local query work must select a route.
void ({ pre: "aid", q: {}, answerWithinMs: QUERY_ANSWER_LIMIT_MS } satisfies QueryRequest);
// @ts-expect-error Whoever asks states how long it waits for the answer.
void ({ pre: "aid", route: "logs", q: {} } satisfies QueryRequest);
// @ts-expect-error TEL queries require the registry as well as the credential.
void ({ route: "tels", q: { i: "credential" } } satisfies QueryInstruction);
// @ts-expect-error KEL queries cannot carry a TEL registry body.
void ({ route: "logs", q: { ri: "registry", i: "credential" } } satisfies QueryInstruction);
// @ts-expect-error KSN queries do not accept an anchor filter.
void ({ route: "ksn", q: { a: { i: "aid", s: "0", d: "digest" } } } satisfies QueryInstruction);
// @ts-expect-error Mailbox signing requires its topic cursors.
void ({ route: "mbx", q: {} } satisfies Parameters<Hab["query"]>[2]);
// @ts-expect-error Anchor queries require the event digest, not an optional payload bag.
void ({ i: "prefix", s: "0" } satisfies ConstructorParameters<typeof AnchorQuerier>[3]);
// @ts-expect-error Event-seal ordinals are hex text; credential KEL anchors use another shape.
void ({ i: "prefix", s: 0, d: "digest" } satisfies ConstructorParameters<typeof AnchorQuerier>[3]);
// @ts-expect-error Event seals have no diagnostic extension slot.
void ({ i: "prefix", s: "0", d: "digest", extra: true } satisfies ConstructorParameters<typeof AnchorQuerier>[3]);

/** Inspect one framed HTTP message without treating its genus selector as body bytes. */
function queryBody(bytes: Uint8Array): SerderKERI {
  const frames = parseBytes(bytes);
  assertEquals(frames.length, 1);
  const { body } = frames[0];
  assert(body instanceof SerderKERI);
  return body;
}

/** Capture actual HTTP query wire after production framing; introductions are not queries. */
function queryHttp(messages: Uint8Array[], urls: string[] = []): HttpClient {
  return httpClient(async (url, init) => {
    const bytes = await readCesrRequestBytes(new Request(url, init));
    const serder = queryBody(bytes);
    if (serder.ilk === "qry") {
      messages.push(bytes);
      urls.push(url);
    }
    return new Response(null, { status: 204 });
  });
}

function seedControllerEndpoint(hby: Habery, pre: string, url = "http://controller.test/"): void {
  hby.db.locs.pin([pre, "http"], { url });
  hby.db.ends.pin([pre, Roles.controller, pre], { allowed: true });
}

/** Verify the endorsement from actual transmitted attachments, independently of body routing. */
async function assertQuerySigner(bytes: Uint8Array, hab: Hab): Promise<void> {
  const frames = await parseBytes(bytes);
  assertEquals(frames.length, 1);
  const envelope = queryEnvelopeFromDispatch(envelopeFromFrame(frames[0]));
  assertEquals(envelope.source?.qb64, hab.pre);
  assertExists(envelope.sigers);
  assertEquals(envelope.sigers.length, 1);
  const signature = envelope.sigers[0];
  assert(hab.kever!.verfers[signature.index].verify(signature.raw, envelope.serder.raw));
}

Deno.test("runtime sends a workflow's query and one a processor asked for, both held before its workers start", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), subject = hby.makeHab("subject");
    const messages: Uint8Array[] = [];
    seedControllerEndpoint(hby, subject.pre);
    const runtime = yield* createAgentRuntime(hby, queryHttp(messages), systemClock);
    const sign = sender.query;
    let signatures = 0;
    sender.query = function(...args) {
      signatures++;
      return sign.apply(this, args);
    };
    try {
      runtime.querying.enqueue({
        answerWithinMs: QUERY_ANSWER_LIMIT_MS,
        pre: subject.pre,
        signer: sender.pre,
        route: "logs",
        q: {},
      });
      runtime.querying.work.append(
        ask({ answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre: subject.pre, route: "ksn", q: {} }),
      );
      yield* runAgentRuntimeUntil(
        runtime,
        () => messages.length === 2 && runtime.querying.pending.length === 0 && !runtime.querying.hasPendingDelivery,
        { hab: sender, timeoutMs: 1_000, pollMailbox: false },
      );
      assertEquals(
        [messages.length, signatures, runtime.querying.pending.length, runtime.querying.hasPendingDelivery],
        [2, 2, 0, false],
      );
      assertEquals(messages.map((wire) => queryBody(wire).route), ["logs", "ksn"]);
      for (const message of messages) yield* call(() => assertQuerySigner(message, sender));
    } finally {
      sender.query = sign;
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("queries never substitute an ambient identity for an explicitly selected signer", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const ambient = hby.makeHab("ambient"), selected = hby.makeHab("selected"), subject = hby.makeHab("subject");
    const messages: Uint8Array[] = [];
    seedControllerEndpoint(hby, subject.pre);
    const inquisitor = new WitnessInquisitor(
      hby,
      protocolFixture(hby),
      queryHttp(messages),
      systemClock,
      null,
      ambient,
    );
    try {
      const request = {
        answerWithinMs: QUERY_ANSWER_LIMIT_MS,
        pre: subject.pre,
        signer: selected.pre,
        src: subject.pre,
        route: "logs" as const,
        q: {},
      };
      inquisitor.enqueue(request);
      const pending = inquisitor.pending[0];
      hby.habs.delete(selected.pre);

      assertStrictEquals(inquisitor.pending[0], pending);
      assertEquals(inquisitor.hasPendingDelivery, false);
      hby.habs.set(selected.pre, selected);

      inquisitor.work.append(ask(request));
      yield* inquisitor.deliverOnce();
      assertEquals([messages.length, inquisitor.pending.length], [2, 0]);
      for (const message of messages) yield* call(() => assertQuerySigner(message, selected));
    } finally {
      yield* inquisitor.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("query pass skips an unsignable signer and delivers the next request", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const stored = hby.makeHab("stored"), subject = hby.makeHab("subject");
    // A keyless habitat opened without its signer.
    const signer = Signer.random({ code: MtrDex.Ed25519_Seed, transferable: false });
    const serder = incept([signer.verfer.qb64], { version: Vrsn_2_0, code: signer.verfer.code, nsith: "0", toad: 0 });
    const keyless = hby.makeSignedHab("keyless", undefined, {
      serder,
      sigers: [signer.sign(serder.raw, { index: 0 }) as Siger],
    });
    const messages: Uint8Array[] = [];
    seedControllerEndpoint(hby, subject.pre);
    const inquisitor = new WitnessInquisitor(hby, protocolFixture(hby), queryHttp(messages), systemClock, null, stored);
    try {
      inquisitor.enqueue({
        answerWithinMs: QUERY_ANSWER_LIMIT_MS,
        pre: subject.pre,
        signer: keyless.pre,
        src: subject.pre,
        route: "logs",
        q: {},
      });
      inquisitor.enqueue({
        answerWithinMs: QUERY_ANSWER_LIMIT_MS,
        pre: subject.pre,
        signer: stored.pre,
        src: subject.pre,
        route: "ksn",
        q: {},
      });
      yield* inquisitor.deliverOnce();
      assertEquals([messages.length, inquisitor.pending.length], [1, 1], "the unsignable request waits at the tail");
      yield* call(() => assertQuerySigner(messages[0], stored));

      hby.mgr.hold([signer]);
      yield* inquisitor.deliverOnce();
      assertEquals([messages.length, inquisitor.pending.length], [2, 0], "it goes once its signer is held");
    } finally {
      yield* inquisitor.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a query without a signer or an endpoint to go to waits for both", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), subject = hby.makeHab("subject");
    const messages: Uint8Array[] = [];
    const runtime = yield* createAgentRuntime(hby, queryHttp(messages), systemClock);
    try {
      runtime.querying.enqueue({ answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre: subject.pre, route: "logs", q: {} });
      yield* runtime.querying.deliverOnce();
      assertEquals([runtime.querying.pending.length, messages.length], [1, 0]);
      const pending = runtime.querying.pending[0];
      runtime.querying.configure({ hab: sender });

      assertStrictEquals(runtime.querying.pending[0], pending);
      assertEquals(messages.length, 0);
      seedControllerEndpoint(hby, subject.pre);

      yield* runtime.querying.deliverOnce();
      assertEquals([runtime.querying.pending.length, messages.length], [0, 1]);
      yield* call(() => assertQuerySigner(messages[0], sender));
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a query keeps the only habitat there was when it was asked, although another is made while it waits", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const remote = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const asker = hby.makeHab("asker"), subject = remote.makeHab("subject");
    const messages: Uint8Array[] = [];
    const runtime = yield* createAgentRuntime(hby, queryHttp(messages), systemClock);
    const { querying } = runtime;
    try {
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(remote, subject.pre, 0).message);
      querying.work.append(ask({ answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre: subject.pre, route: "logs", q: {} }));
      yield* querying.deliverOnce();
      assertEquals([querying.pending.length, messages.length], [1, 0], "its subject has no address yet");

      hby.makeHab("later");
      seedControllerEndpoint(hby, subject.pre);
      yield* querying.deliverOnce();
      assertEquals([querying.pending.length, messages.length], [0, 1]);
      yield* call(() => assertQuerySigner(messages[0], asker));
    } finally {
      yield* runtime.close();
      yield* remote.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("KeyStateNoticer upgrades to logs on ahead state and completes only after accepted catchup", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const remote = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), subject = remote.makeHab("subject");
    const messages: Uint8Array[] = [];
    const runtime = yield* createAgentRuntime(hby, queryHttp(messages), systemClock);
    let current: Task<void> | undefined, ahead: Task<void> | undefined;
    yield* watchingRuntime(runtime);
    try {
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(remote, subject.pre, 0).message);
      seedControllerEndpoint(hby, subject.pre);
      runtime.querying.configure({ hab: sender });
      current = yield* spawn(() =>
        new KeyStateNoticer(hby.db, runtime.querying, runtime.results, subject.pre, { signer: sender.pre })
          .queryDo()
      );
      yield* runtime.querying.deliverOnce();
      assertEquals(queryBody(messages[0]).route, "ksn");
      const notice = replyEvent(`/ksn/${subject.pre}`, subject.kever!.state().asDict());
      yield* runtime.reactor.processBytes(subject.endorse(notice, { pipelined: false }));
      yield* runtime.querying.deliverOnce();
      yield* current;
      assertEquals(messages.length, 1);
      let caughtUp = false;
      ahead = yield* spawn(function*() {
        yield* new KeyStateNoticer(hby.db, runtime.querying, runtime.results, subject.pre, {
          signer: sender.pre,
        }).queryDo();
        caughtUp = true;
      });
      yield* runtime.querying.deliverOnce();
      const interaction = subject.interact();
      const aheadNotice = replyEvent(`/ksn/${subject.pre}`, subject.kever!.state().asDict());
      yield* runtime.reactor.processBytes(subject.endorse(aheadNotice, { pipelined: false }));
      yield* settle();

      yield* runtime.querying.deliverOnce();
      assertEquals(messages.map((wire) => queryBody(wire).route), ["ksn", "ksn", "logs"]);
      assertEquals(caughtUp, false, "HTTP completion does not satisfy accepted-state catch-up");
      assertEquals(hby.db.getKever(subject.pre)?.sn, 0);
      yield* runtime.reactor.processBytes(interaction);
      yield* runtime.querying.deliverOnce();
      yield* ahead;
      assertEquals([caughtUp, hby.db.getKever(subject.pre)?.sn], [true, 1]);
    } finally {
      if (ahead) yield* ahead.halt();
      if (current) yield* current.halt();
      yield* runtime.close();
      yield* remote.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a noticer requires a validated remote KSN even when its KEL is already accepted", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const remote = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const signer = hby.makeHab("signer"), subject = remote.makeHab("subject");
    const runtime = yield* createAgentRuntime(hby, queryHttp([]), systemClock);
    yield* watchingRuntime(runtime);
    let completed = false;
    const task = yield* spawn(function*() {
      yield* new KeyStateNoticer(hby.db, runtime.querying, runtime.results, subject.pre, {
        signer: signer.pre,
      }).queryDo();
      completed = true;
    });
    try {
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(remote, subject.pre, 0).message);
      yield* settle();
      assertEquals(hby.db.getKever(subject.pre)?.said, subject.kever!.said);
      assertEquals(completed, false, "accepted KEL evidence does not establish a received remote notice");

      const notice = replyEvent(`/ksn/${subject.pre}`, subject.kever!.state().asDict());
      // The body claims the subject as its attester, but this endorsement is by another AID.
      yield* runtime.reactor.processBytes(signer.endorse(notice, { pipelined: false }));
      yield* settle();
      assertEquals(completed, false, "an invalid attester endorsement cannot complete the query");
      assertEquals(hby.db.ksns.get([subject.kever!.said]), null);

      yield* runtime.reactor.processBytes(subject.endorse(notice, { pipelined: false }));
      assertEquals(hby.db.ksns.get([subject.kever!.said]), subject.kever!.state());
      yield* task;
      assertEquals(completed, true, "the persisted valid notice supplies a target already met by accepted state");
    } finally {
      yield* task.halt();
      yield* runtime.close();
      yield* remote.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("a noticer passes over notices about others and compares its own once the subject has key state", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const remote = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), subject = remote.makeHab("subject");
    const runtime = yield* createAgentRuntime(hby, queryHttp([]), systemClock);
    const noticed = (hab: Hab) =>
      hby.db.facts.send({
        kind: "keyStateNotice",
        pre: hab.pre,
        aid: hab.pre,
        sn: 0,
        said: hab.kever!.said,
        stamp: makeNowIso8601(),
      });
    const noticing = () =>
      new KeyStateNoticer(hby.db, runtime.querying, runtime.results, subject.pre, { signer: sender.pre }).queryDo();
    yield* watchingRuntime(runtime);
    noticed(subject);
    yield* settle();
    let completed = 0;
    const tasks = [
      yield* spawn(function*() {
        yield* noticing();
        completed++;
      }),
      yield* spawn(function*() {
        yield* noticing();
        completed++;
      }),
    ];
    try {
      yield* settle();
      noticed(sender);
      yield* settle();
      assertEquals(runtime.results.pending, 2, "neither an earlier notice nor one about another identifier will do");
      noticed(subject);
      yield* settle();
      assertEquals(completed, 0, "there is no key state here yet to compare the notice with");
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(remote, subject.pre, 0).message);
      for (const task of tasks) yield* task;
      assertEquals([completed, runtime.results.missedPackets], [2, 0], "one notice serves every operation that waits");
    } finally {
      for (const task of tasks) yield* task.halt();
      yield* runtime.close();
      yield* remote.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("sequence and anchor workflows preserve the seal snapshot and complete on accepted evidence", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const remote = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const sender = hby.makeHab("sender"), subject = remote.makeHab("subject");
    const messages: Uint8Array[] = [];
    const runtime = yield* createAgentRuntime(hby, queryHttp(messages), systemClock);
    yield* watchingRuntime(runtime);
    try {
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(remote, subject.pre, 0).message);
      seedControllerEndpoint(hby, subject.pre);
      const original = { d: subject.kever!.said, s: "0", i: subject.pre };
      const expected = { i: subject.pre, s: "0", d: subject.kever!.said };
      let sequenceDone = false, anchorDone = false;
      const sequence = yield* spawn(function*() {
        yield* new SeqNoQuerier(hby.db, runtime.querying, runtime.results, subject.pre, 1, { signer: sender.pre })
          .queryDo();
        sequenceDone = true;
      });
      const anchor = yield* spawn(function*() {
        yield* new AnchorQuerier(hby.db, runtime.querying, runtime.results, subject.pre, original, {
          signer: sender.pre,
        }).queryDo();
        anchorDone = true;
      });
      original.d = sender.pre;

      yield* runtime.querying.deliverOnce();
      assertEquals(messages.length, 2);
      const query = queryBody(messages[1]).ked?.q as { a: object };
      assertEquals(query.a, expected);
      assertEquals(Object.keys(query.a), ["i", "s", "d"]);
      assertEquals([sequenceDone, anchorDone], [false, false]);
      yield* runtime.reactor.processBytes(subject.interact({ data: [expected] }));

      yield* runtime.querying.deliverOnce();
      yield* sequence;
      yield* anchor;
      assertEquals([sequenceDone, anchorDone, runtime.querying.hasPendingWork()], [true, true, false]);
    } finally {
      yield* runtime.close();
      yield* remote.close(true);
      yield* hby.close(true);
    }
  });
});

Deno.test("query preparation preserves a failed head and limits delivery to its initial work", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = hby.makeHab("sender");
    seedControllerEndpoint(hby, hab.pre);
    const messages: Uint8Array[] = [];
    const inquisitor = new WitnessInquisitor(hby, protocolFixture(hby), queryHttp(messages), systemClock, null, hab);
    const request = {
      answerWithinMs: QUERY_ANSWER_LIMIT_MS,
      pre: hab.pre,
      src: hab.pre,
      route: "logs" as const,
      q: {},
    };
    const sign = hab.query, fault = new Error("signing failed");
    try {
      inquisitor.enqueue(request);
      const head = inquisitor.pending[0];
      hab.query = () => {
        throw fault;
      };
      assertStrictEquals(yield* call(() => assertRejects(() => run(() => inquisitor.deliverOnce()))), fault);
      assertEquals(inquisitor.pending, [{ ...head, signer: hab.pre }], "it is kept, with the signer it got when taken");
      hab.query = function(...args) {
        inquisitor.enqueue(request);
        return sign.apply(this, args);
      };

      yield* inquisitor.deliverOnce();
      assertEquals([inquisitor.pending.length, inquisitor.hasPendingDelivery], [1, false]);
      assertEquals(messages.length, 1);
      hab.query = sign;

      yield* inquisitor.deliverOnce();
      assertEquals([messages.length, inquisitor.pending.length], [2, 0]);
    } finally {
      hab.query = sign;
      yield* inquisitor.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("anchor queries ask all eligible attesters once and stop on accepted seal state", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const hab = hby.makeHab("sender"),
      first = hby.makeHab("first", undefined, { transferable: false, ncount: 0 }),
      second = hby.makeHab("second", undefined, { transferable: false, ncount: 0 });
    for (const attester of [first, second]) seedControllerEndpoint(hby, attester.pre);
    const messages: Uint8Array[] = [];
    const inquisitor = new WitnessInquisitor(hby, protocolFixture(hby), queryHttp(messages), systemClock, null, hab);
    const seal = { i: hab.pre, s: "0", d: hab.pre }, results = yield* watching([hby.db.facts]);
    const anchor = yield* spawn(() =>
      new AnchorQuerier(hby.db, inquisitor, results, hab.pre, seal, { wits: [first.pre, second.pre] }).queryDo()
    );
    try {
      yield* inquisitor.deliverOnce();

      yield* inquisitor.deliverOnce();
      assertEquals(
        messages.map((wire) => queryBody(wire).ked?.q),
        [first, second].map((attester) => ({ fn: "0", s: "0", a: seal, i: hab.pre, src: attester.pre })),
      );
      hab.interact({ data: [seal] });

      yield* anchor;
      assertEquals(messages.length, 2);
    } finally {
      yield* inquisitor.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("query command rejects malformed anchor files before opening a controller store", async () => {
  const root = await Deno.makeTempDir({ prefix: "query-anchor-" });
  const pre = "EAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  try {
    for (
      const [value, error] of [
        [null, ValidationError],
        [[], ValidationError],
        [{}, ValidationError],
        [{ i: pre, s: "0" }, ValidationError],
        [{ i: pre, s: 0, d: pre }, ValidationError],
        [{ i: pre, s: "0", d: pre, extra: true }, ValidationError],
        [{ i: "", s: "0", d: pre }, ParserError],
        [{ i: pre, s: "not-hex", d: pre }, SyntaxError],
      ] as const
    ) {
      const anchor = `${root}/anchor.json`;
      await Deno.writeTextFile(anchor, JSON.stringify(value));
      await assertRejects(() =>
        run(() =>
          queryCommand({
            name: "unopened",
            alias: "controller",
            prefix: pre,
            headDirPath: `${root}/store`,
            anchor,
          })
        ), error);
      assertEquals((await Array.fromAsync(Deno.readDir(root))).map((entry) => entry.name), ["anchor.json"]);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ordinary inquiries randomly choose within the first eligible role and preserve explicit addressing", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const signer = hby.makeHab("signer"), subject = hby.makeHab("subject");
    const peers = ["controller-a", "controller-b", "agent"].map((name) => hby.makeHab(name));
    peers.forEach((peer, idx) => {
      hby.db.ends.pin([subject.pre, idx < 2 ? Roles.controller : Roles.agent, peer.pre], { allowed: true });
      hby.db.locs.pin([peer.pre, "http"], { url: `http://peer-${idx}.query.test/` });
    });
    const messages: Uint8Array[] = [], urls: string[] = [];
    const inquisitor = new WitnessInquisitor(
      hby,
      protocolFixture(hby),
      queryHttp(messages, urls),
      systemClock,
      null,
      signer,
    );
    const random = Math.random;
    try {
      for (const fraction of [0, 0.999]) {
        // Exercise both selection boundaries without changing production randomness.
        Math.random = () => fraction;
        inquisitor.enqueue({ answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre: subject.pre, route: "logs", q: {} });
        yield* inquisitor.deliverOnce();
      }
      Math.random = random;
      inquisitor.enqueue({
        answerWithinMs: QUERY_ANSWER_LIMIT_MS,
        pre: subject.pre,
        src: peers[2].pre,
        route: "ksn",
        q: {},
      });
      inquisitor.enqueue({
        answerWithinMs: QUERY_ANSWER_LIMIT_MS,
        pre: "unknown-subject",
        wits: [peers[2].pre],
        route: "logs",
        q: {},
      });

      yield* inquisitor.deliverOnce();
      const sent = messages.map((msg, index) => ({
        url: urls[index],
        src: (queryBody(msg).ked?.q as Record<string, unknown>).src,
      }));
      // Generated AIDs determine database order; both random extremes must select controllers.
      assertEquals(
        sent.slice(0, 2).sort((left, right) => left.url.localeCompare(right.url)),
        peers.slice(0, 2).map((peer, index) => ({ url: `http://peer-${index}.query.test/`, src: peer.pre })),
      );
      const addressed = { url: "http://peer-2.query.test/", src: peers[2].pre };
      assertEquals(sent.slice(2), [addressed, addressed]);
    } finally {
      Math.random = random;
      yield* inquisitor.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("selected roles keep missing locations visible instead of promoting another attester", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const signer = hby.makeHab("signer"), subject = hby.makeHab("subject"), agent = hby.makeHab("agent");
    hby.db.ends.pin([subject.pre, Roles.controller, subject.pre], { allowed: true });
    hby.db.ends.pin([subject.pre, Roles.agent, agent.pre], { allowed: true });
    hby.db.locs.pin([agent.pre, "http"], { url: "http://agent.query.test/" });
    const messages: Uint8Array[] = [];
    const inquisitor = new WitnessInquisitor(hby, protocolFixture(hby), queryHttp(messages), systemClock, null, signer);
    try {
      inquisitor.enqueue({ answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre: subject.pre, route: "logs", q: {} });
      assertEquals(subject.endsFor(subject.pre)[Roles.controller], { [subject.pre]: {} });
      // The selected controller has no location: the request waits, as unresolved work does, and nothing is sent.
      yield* inquisitor.deliverOnce();
      assertEquals([inquisitor.pending.length, messages.length], [1, 0]);
      // A cut is retained in storage but excluded from routing; the agent can now answer.
      hby.db.ends.pin([subject.pre, Roles.controller, subject.pre], { allowed: false });

      yield* inquisitor.deliverOnce();
      assertEquals((queryBody(messages[0]).ked?.q as Record<string, unknown>).src, agent.pre);
    } finally {
      yield* inquisitor.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("query command fails its deadline when accepted evidence never arrives", async () => {
  const headDirPath = await Deno.makeTempDir({ prefix: "query-deadline-" });
  try {
    let prefix = "";
    await run(function*() {
      const hby = yield* createHabery({ name: "deadline", headDirPath, temp: false, skipConfig: true });
      try {
        prefix = hby.makeHab("requester").pre;
      } finally {
        yield* hby.close();
      }
    });
    await assertRejects(
      () => run(() => queryCommand({ name: "deadline", alias: "requester", prefix, headDirPath })),
      ValidationError,
      "Query timed out before accepted evidence",
    );
  } finally {
    await Deno.remove(headDirPath, { recursive: true });
  }
});

Deno.test("a query that can never be addressed leaves the queue after a bounded time", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const signer = hby.makeHab("signer");
    const messages: Uint8Array[] = [];
    const clock = new ManualRuntimeClock(0);
    const inquisitor = new WitnessInquisitor(hby, protocolFixture(hby), queryHttp(messages), clock, null, signer);
    try {
      // A subject this store has no KEL for has no attester; any remote party can cause such requests.
      const unknown = "EBfdlu8R27Fbx-ehrqwImnK-8Cm79sqbAQ4MmvEAYqao";
      inquisitor.enqueue({ answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre: unknown, route: "logs", q: {} });
      yield* inquisitor.deliverOnce();
      const queued = inquisitor.pending[0];
      assertEquals(queued.signer, signer.pre);
      clock.advance(UNSENDABLE_QUERY_LIMIT_MS - 1);
      yield* inquisitor.deliverOnce();
      assertStrictEquals(inquisitor.pending[0], queued, "the same record rotates until the bound");
      clock.advance(1);
      yield* inquisitor.deliverOnce();
      assertEquals([inquisitor.pending.length, messages.length], [0, 0]);
    } finally {
      yield* inquisitor.close();
      yield* hby.close(true);
    }
  });
});

Deno.test("a TCP query location without a port or a TCP dialer is unreachable, not a delivery fault", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
    const signer = hby.makeHab("signer"), subject = hby.makeHab("subject");
    const messages: Uint8Array[] = [];
    try {
      hby.db.ends.pin([subject.pre, Roles.controller, subject.pre], { allowed: true });
      // Remote-advertised locations: a portless TCP URL, then a valid one on a host (this one) with no TCP dialer.
      for (const url of ["tcp://controller.test", "tcp://controller.test:5632"]) {
        const inquisitor = new WitnessInquisitor(
          hby,
          protocolFixture(hby),
          queryHttp(messages),
          systemClock,
          null,
          signer,
        );
        try {
          hby.db.locs.pin([subject.pre, "tcp"], { url });
          inquisitor.enqueue({
            answerWithinMs: QUERY_ANSWER_LIMIT_MS,
            pre: subject.pre,
            src: subject.pre,
            route: "logs",
            q: {},
          });
          yield* inquisitor.deliverOnce();
          assertEquals([inquisitor.pending.length, messages.length], [1, 0], url);
        } finally {
          yield* inquisitor.close();
        }
      }
    } finally {
      yield* hby.close(true);
    }
  });
});
