import { call, run } from "effection";
import { assertEquals, assertStrictEquals, assertThrows } from "jsr:@std/assert";
import { OOBI_REQUEST_ROUTE, oobiRequestExn, OobiRequestHandler } from "../../../../src/app/bootstrap/oobiery.ts";
import { DELEGATE_REQUEST_ROUTE, DelegateRequestHandler } from "../../../../src/app/identity/delegating.ts";
import { type Habery } from "../../../../src/app/identity/habbing.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { notice, Notifier, openNoterForHabery } from "../../../../src/app/notifications/notifying.ts";
import { Signal, Signaler } from "../../../../src/app/notifications/signaling.ts";
import { createAgentRuntime } from "../../../../src/app/runtime/agent-runtime.ts";
import { systemClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { FetchHttpClient } from "../../../../src/app/transport/http-client.ts";
import { exchange as exchangeMessage } from "../../../../src/core/exchange/protocol-exchanging.ts";

function makeExchangeSerder(
  route: string,
  payload: Record<string, unknown>,
  args: Parameters<typeof exchangeMessage>[2],
) {
  return exchangeMessage(route, payload, args)[0];
}

function makeEmbeddedExchangeMessage(
  route: string,
  payload: Record<string, unknown>,
  args: Parameters<typeof exchangeMessage>[2],
) {
  const [serder, attachments] = exchangeMessage(route, payload, args);
  return { serder, attachments };
}

function inceptionMessage(hby: Habery, pre: string, said: string): Uint8Array {
  const fn = hby.db.getFelFn(pre, said);
  if (fn === null) {
    throw new Error(`Missing first-seen ordinal for ${pre}:${said}`);
  }
  return hby.db.cloneEvtMsg(pre, fn, said);
}

Deno.test("Notifier signs, lists, marks, removes, and signals notices with collapse-key replacement", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `notifier-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    const noter = yield* openNoterForHabery(hby);
    const signaler = new Signaler();
    const notifier = new Notifier(hby.signator!, { noter, signaler });

    try {
      assertEquals(
        notifier.add({ r: "/delegate/request", src: "EA", delpre: "EB" }),
        true,
      );
      assertEquals(notifier.count(), 1);
      assertEquals(signaler.count(), 1);

      const listed = notifier.list();
      assertEquals(listed.length, 1);
      assertEquals(listed[0]!.attrs["r"], "/delegate/request");
      assertEquals(listed[0]!.read, false);

      const rid = listed[0]!.rid;
      const fault = new Error("noter pin infrastructure fault"), pin = noter.notes.pin;
      noter.notes.pin = () => {
        throw fault;
      };
      try {
        assertStrictEquals(assertThrows(() => notifier.add({ r: "/fault" })), fault);
        assertEquals(signaler.count(), 1);
        assertEquals(noter.nidx.cntAll(), 2, "Noter partial index writes are not rolled back");
      } finally {
        noter.notes.pin = pin;
      }
      const add = noter.add;
      noter.add = () => false;
      try {
        assertEquals(notifier.add({ r: "/false" }), false);
      } finally {
        noter.add = add;
      }
      assertEquals(notifier.markRead(rid), true);
      assertEquals(notifier.list()[0]!.read, true);
      assertEquals(signaler.count(), 1);

      assertEquals(notifier.remove(rid), true);
      assertEquals(notifier.count(), 0);
      assertEquals(signaler.count(), 1);

      signaler.processOnce(Date.now() + Signaler.SignalTimeoutMs + 1_000);
      assertEquals(signaler.count(), 0);
      const push = signaler.push, signalFailure = new Error("signal publication failed");
      signaler.push = () => {
        throw signalFailure;
      };
      try {
        assertStrictEquals(assertThrows(() => notifier.add({ r: "/persisted" })), signalFailure);
        assertEquals(notifier.list().map((item) => item.attrs.r), ["/persisted"]);
        assertEquals(signaler.count(), 0, "failed transient publication does not roll back the notice");
      } finally {
        signaler.push = push;
      }
    } finally {
      signaler.close();
      if (noter.opened) {
        yield* noter.close();
      }
      yield* hby.close(true);
    }
  });
});

Deno.test("Notifier rejects tampered stored notices", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `notifier-tamper-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    const noter = yield* openNoterForHabery(hby);
    const notifier = new Notifier(hby.signator!, { noter });

    try {
      assertEquals(notifier.add({ r: "/delegate/request", src: "EA" }), true);
      const stored = notifier.list()[0]!;
      noter.notes.pin(
        [stored.datetime, stored.rid],
        notice({ r: "/delegate/request", src: "tampered" }, {
          dt: stored.datetime,
          read: stored.read,
        }),
      );

      assertThrows(
        () => notifier.list(),
        Error,
        "failed signator verification",
      );
    } finally {
      notifier.close();
      if (noter.opened) {
        yield* noter.close();
      }
      yield* hby.close(true);
    }
  });
});

Deno.test("Signaler preserves raw/pad round trips and explicit collapse keys", () => {
  const created = new Signal({
    pad: {
      i: "",
      dt: "2026-04-09T00:00:00.000Z",
      r: "/notification",
      a: { action: "add" },
    },
    ckey: "/notification",
  });
  const roundTrip = new Signal({ raw: created.raw, ckey: created.ckey });
  assertEquals(roundTrip.topic, "/notification");
  assertEquals(roundTrip.attrs["action"], "add");
  assertEquals(roundTrip.ckey, "/notification");
});

Deno.test("Signaler preserves collapse order, empty keys, ordinary values and expiry", () => {
  const signaler = new Signaler({ signalTimeoutMs: 100 });
  signaler.push({ value: "first" }, "/first", { ckey: "", dt: new Date(0) });
  signaler.push({}, "/second", { dt: new Date(50) });
  signaler.push({ value: "replacement" }, "/replace", { ckey: "", dt: new Date(100) });
  assertEquals(signaler.list().map((item) => item.topic), ["/replace", "/second"]);
  assertEquals(signaler.processOnce(149).dueAt, 150, "the earliest expiry held is the next time to look");
  assertEquals(signaler.count(), 2);
  assertEquals(signaler.processOnce(150).dueAt, 200, "a signal ends at its expiry, not after it");
  assertEquals(signaler.count(), 1);
  signaler.push({ value: "x".repeat(65537), values: Array(5000).fill(1) }, "/large");
  assertEquals(signaler.count(), 2);
  signaler.clear();
  assertEquals(signaler.count(), 0);
  signaler.close();
  assertThrows(() => signaler.push({}, "/closed"), Error, "closed");
});

Deno.test("DelegateRequestHandler writes notices only for local delegators", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `delegate-request-handler-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    const noter = yield* openNoterForHabery(hby);
    const notifier = new Notifier(hby.signator!, { noter });

    try {
      const delegator = hby.makeHab("delegator", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const proxy = hby.makeHab("proxy", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const evt = inceptionMessage(hby, proxy.pre, proxy.kever!.said);
      const { serder } = makeEmbeddedExchangeMessage(
        DELEGATE_REQUEST_ROUTE,
        { delpre: delegator.pre },
        {
          sender: proxy.pre,
          embeds: { evt },
        },
      );
      const handler = new DelegateRequestHandler(hby, notifier);
      handler.handle({ serder, attachments: [] });

      const notices = notifier.list();
      assertEquals(notices.length, 1);
      assertEquals(notices[0]!.attrs["r"], DELEGATE_REQUEST_ROUTE);
      assertEquals(notices[0]!.attrs["src"], proxy.pre);
      assertEquals(notices[0]!.attrs["delpre"], delegator.pre);
      assertEquals(
        (notices[0]!.attrs["ked"] as Record<string, unknown>)["i"],
        proxy.pre,
      );
      assertEquals(serder.ked?.rp, "");

      const remoteSerder = makeExchangeSerder(
        DELEGATE_REQUEST_ROUTE,
        { delpre: "Eremote" },
        {
          sender: proxy.pre,
          recipient: "Eremote",
        },
      );
      handler.handle({ serder: remoteSerder, attachments: [] });
      assertEquals(notifier.count(), 1);
    } finally {
      notifier.close();
      if (noter.opened) {
        yield* noter.close();
      }
      yield* hby.close(true);
    }
  });
});

Deno.test("OobiRequestHandler queues oobis and writes controller notices", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `oobi-request-handler-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });
    const noter = yield* openNoterForHabery(hby);
    const notifier = new Notifier(hby.signator!, { noter });

    try {
      const sender = hby.makeHab("sender", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const oobi = "https://example.test/oobi/EA/controller?name=Remote";
      const serder = oobiRequestExn(sender, "EB", oobi);

      const handler = new OobiRequestHandler(hby, notifier);
      assertEquals(handler.verify({ serder }), true);
      handler.handle({ serder });

      assertEquals(hby.db.oobis.get(oobi)?.oobialias, "Remote");
      const notices = notifier.list();
      assertEquals(notices.length, 1);
      assertEquals(notices[0]!.attrs["r"], "/oobi");
      assertEquals(notices[0]!.attrs["src"], sender.pre);
      assertEquals(serder.ked?.rp, "");
      assertEquals(notices[0]!.attrs["oobi"], oobi);
      assertEquals(notices[0]!.attrs["oobialias"], "Remote");
    } finally {
      notifier.close();
      if (noter.opened) {
        yield* noter.close();
      }
      yield* hby.close(true);
    }
  });
});

Deno.test("AgentRuntime owns and closes the noter it opened", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `runtime-noter-${crypto.randomUUID()}`,
      temp: true,
      skipConfig: true,
    });

    try {
      const runtime = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
      assertEquals(runtime.noter?.opened, true);
      assertEquals(runtime.notifier !== null, true);
      runtime.signaler!.push({}, "/owned");
      yield* runtime.close();
      assertEquals(runtime.noter?.opened, false);
      assertEquals(runtime.signaler?.count(), 0);
      const scoped = yield* call(function*() {
        const owned = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock);
        owned.signaler!.push({}, "/scope-owned");
        return owned.signaler!;
      });
      assertEquals(scoped.count(), 0);
      const borrowed = new Signaler();
      yield* call(function*() {
        const other = yield* createAgentRuntime(hby, new FetchHttpClient(), systemClock, {
          signaler: borrowed,
        });
        borrowed.push({}, "/borrowed");
        yield* other.close();
        assertEquals(borrowed.count(), 1);
      });
      borrowed.close();
    } finally {
      yield* hby.close(true);
    }
  });
});
