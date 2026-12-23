import { run } from "effection";
import { assertEquals, assertExists, assertThrows } from "jsr:@std/assert";
import {
  Dater,
  Diger,
  NumberPrimitive,
  Prefixer,
  SerderKERI,
  type Siger,
  Vrsn_2_0,
} from "../../../../../cesr/mod.ts";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { Reactor } from "../../../../src/app/protocol/reactor.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { TransIdxSigGroup } from "../../../../src/core/dispatch.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import { type KeverEventEnvelope, Kevery, type QueryEnvelope } from "../../../../src/core/kel/eventing.ts";
import { consoleLogger } from "../../../../src/core/logger.ts";
import type { Fact } from "../../../../src/core/packets.ts";
import { query as makeQuerySerder, reply as makeReplySerder } from "../../../../src/core/protocol-eventing.ts";
import { type ProtocolOutput, QUERY_ANSWER_LIMIT_MS } from "../../../../src/core/requests.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { Revery } from "../../../../src/core/routing.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import { encodeDateTimeToDater, makeNowIso8601 } from "../../../../src/time/mod.ts";
import { eventingTestApi, expectKind, withPatchedMethod } from "../../../private-access.ts";
import { protocolFixture } from "../../../protocol-fixture.ts";
import { ask, kindsOf, outputDeck, replayIn, replyIn, takeAll, takeAnswer } from "../../../support/requests.ts";

function concatMessages(messages: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const msg of messages) {
    total += msg.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const msg of messages) {
    out.set(msg, offset);
    offset += msg.length;
  }
  return out;
}

function eventSeal(serder: SerderKERI) {
  assertExists(serder.pre);
  assertExists(serder.snh);
  assertExists(serder.said);
  return { i: serder.pre, s: serder.snh, d: serder.said };
}

function makeInteraction(
  pre: string,
  sn: number,
  prior: string,
  seals: ReturnType<typeof eventSeal>[] = [],
): SerderKERI {
  return new SerderKERI({
    sad: {
      t: "ixn",
      i: pre,
      s: sn.toString(16),
      p: prior,
      a: seals,
    },
    // Test habitats incept v2 KELs; their interactions must not mix KERI versions.
    pvrsn: Vrsn_2_0,
    makify: true,
  });
}

/** Empty the output and return the mailbox stream it allows, if any. */
function streamIn(output: Deck<ProtocolOutput>): ProtocolOutput | undefined {
  return takeAll(output).find(({ kind }) => kind === "stream");
}

function replySigGroup(
  hab: {
    pre: string;
    kever: { sner: TransIdxSigGroup["seqner"]; said: string };
    sign: (ser: Uint8Array, indexed: true) => Siger[];
  },
  serder: SerderKERI,
): TransIdxSigGroup {
  return new TransIdxSigGroup(
    new Prefixer({ qb64: hab.pre }),
    hab.kever.sner,
    new Diger({ qb64: hab.kever.said }),
    hab.sign(serder.raw, true),
  );
}

function signedQueryEnvelope(
  hab: {
    pre: string;
    sign: (ser: Uint8Array, indexed: true) => Siger[];
  },
  serder: SerderKERI,
): QueryEnvelope {
  return {
    serder,
    source: new Prefixer({ qb64: hab.pre }),
    sigers: hab.sign(serder.raw, true),
    cigars: [],
  };
}

function prepareEscrowedQuery(
  kvy: Kevery,
  hab: {
    pre: string;
    sign: (ser: Uint8Array, indexed: true) => Siger[];
  },
  serder: SerderKERI,
) {
  kvy.processQuery(signedQueryEnvelope(hab, serder));
  assertEquals(kvy.db.qnfs.cnt(), 1);
  assertExists(serder.said);
  return { escrowKey: dgKey(hab.pre, serder.said), qsaid: serder.said };
}

function eventEnvelope(args: {
  serder: SerderKERI;
  sigers: KeverEventEnvelope["sigers"];
}): KeverEventEnvelope {
  return {
    serder: args.serder,
    sigers: args.sigers,
    wigers: [],
    frcs: [],
    sscs: [],
    ssts: [],
    local: false,
  };
}

Deno.test("Kevery.processQuery answers with a key-state notice for the queried prefix", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-ksn-qry-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const hab = hby.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const output = outputDeck(), kvy = new Kevery(hby.db, { requests: output });
      const serder = makeQuerySerder("ksn", { i: hab.pre, src: hab.pre });
      kvy.processQuery(signedQueryEnvelope(hab, serder));

      const answer = takeAnswer(output);
      assertEquals(replyIn(answer).route, `/ksn/${hab.pre}`);
      assertEquals(
        (replyIn(answer).ked?.a as Record<string, unknown> | undefined)?.i,
        hab.pre,
      );
      assertEquals(answer?.dest, hab.pre);
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery.processQuery drops malformed queries that omit `q.src` even when the requester is endorsed", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-ksn-qry-src-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const hab = hby.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const output = outputDeck(), kvy = new Kevery(hby.db, { requests: output });
      const serder = makeQuerySerder("ksn", { i: hab.pre });
      kvy.processQuery(signedQueryEnvelope(hab, serder));
      assertEquals(takeAll(output), []);
      assertEquals(hby.db.qnfs.cnt(), 0);
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery.processQuery logs an unsupported route and answers nothing", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-qry-invalid-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const hab = hby.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const output = outputDeck(), kvy = new Kevery(hby.db, { requests: output });
      const serder = makeQuerySerder("bogus", { i: hab.pre, src: hab.pre });
      const logged: unknown[][] = [];
      withPatchedMethod(consoleLogger, "info", (_message: string, fields: { reason: string }) => {
        logged.push([fields.reason]);
      }, () => kvy.processQuery(signedQueryEnvelope(hab, serder)));

      assertEquals(takeAll(output), []);
      assertEquals(logged, [["Unsupported query route bogus."]]);
      assertEquals(hby.db.qnfs.cnt(), 0);
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery reply routing persists `/ksn` key-state notices through `knas.` and `ksns.`", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-ksn-rpy-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const hab = hby.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const kever = hab.kever;
      assertExists(kever);

      const rvy = new Revery(hby.db);
      const kvy = new Kevery(hby.db, { rvy });
      kvy.registerReplyRoutes(rvy.rtr);

      const serder = makeReplySerder(`/ksn/${hab.pre}`, kever.state().asDict());

      rvy.processReply({
        serder,
        tsgs: [replySigGroup({
          pre: hab.pre,
          kever,
          sign: (ser) => hab.sign(ser, true),
        }, serder)],
      });

      const ksnSaid = kever.state().d ?? "";
      assertExists(hby.db.kdts.get([ksnSaid]));
      assertEquals(hby.db.ksns.get([ksnSaid])?.i, hab.pre);
      assertEquals(hby.db.knas.get([hab.pre, hab.pre])?.qb64, ksnSaid);
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("an accepted key-state notice is one fact and its missing endorsers are asked for; a refused or failed one says nothing", async () => {
  await run(function*() {
    const hby = yield* createHabery({ name: `ksn-owners-${crypto.randomUUID()}`, temp: true });
    try {
      const hab = hby.makeHab("alice");
      const kever = hab.kever!;
      const output = outputDeck(), facts = new Deck<Fact>();
      hby.db.facts.connect(facts);
      const rvy = new Revery(hby.db, { requests: output });
      const kvy = new Kevery(hby.db, { rvy, requests: output });
      kvy.registerReplyRoutes(rvy.rtr);
      const route = `/ksn/${hab.pre}`;
      const serder = makeReplySerder(route, kever.state().asDict());
      const group = (body: SerderKERI, sn = kever.sner) =>
        new TransIdxSigGroup(
          new Prefixer({ qb64: hab.pre }),
          sn,
          new Diger({ qb64: kever.said }),
          hab.sign(body.raw, true),
        );
      const known = group(serder), missing = group(serder, NumberPrimitive.fromNum(1n));
      const key = [serder.said!];
      const unchanged = () => {
        assertEquals(hby.db.rpys.get(key), null);
        assertEquals(hby.db.sdts.get(key), null);
        assertEquals([...hby.db.ssgs.getTopItemIter(key, { topive: true })], []);
        assertEquals(hby.db.rpes.get([route]), []);
        assertEquals(hby.db.knas.get([hab.pre, hab.pre]), null);
        assertEquals(hby.db.ksns.get([kever.said]), null);
        assertEquals(hby.db.kdts.get([kever.said]), null);
        assertEquals(output.length, 0);
      };
      const invalid = makeReplySerder(route, { ...kever.state().asDict(), d: serder.said });
      assertThrows(
        () =>
          rvy.processReply({ serder: invalid, tsgs: [group(invalid, NumberPrimitive.fromNum(1n)), group(invalid)] }),
        ValidationError,
        "Mismatch key state",
      );
      assertEquals(hby.db.rpys.get([invalid.said!]), null, "semantic refusal cannot publish an unaccepted proof");
      assertEquals(hby.db.sdts.get([invalid.said!]), null);
      unchanged();
      assertEquals(rvy.processReply({ serder, tsgs: [missing, known] }).kind, "accept");
      assertExists(hby.db.rpys.get(key));
      assertEquals(hby.db.ksns.get([kever.said]), kever.state());
      assertEquals(hby.db.knas.get([hab.pre, hab.pre])?.qb64, kever.said);
      assertEquals(takeAll(output), [
        ask({ answerWithinMs: QUERY_ANSWER_LIMIT_MS, pre: hab.pre, route: "logs", q: {} }),
      ]);
      const noticed = (stamp: string): Fact => (
        { kind: "keyStateNotice", pre: hab.pre, aid: hab.pre, sn: 0, said: kever.said, stamp }
      );
      assertEquals(takeAll(facts).filter(({ kind }) => kind === "keyStateNotice"), [noticed(serder.stamp!)]);
      // A later notice of the same state changes nothing stored about the event, and a waiting query needs it all the same.
      const again = makeReplySerder(route, kever.state().asDict(), "2026-10-12T00:00:00.000001+00:00");
      assertEquals(rvy.processReply({ serder: again, tsgs: [group(again)] }).kind, "accept");
      assertEquals([takeAll(output), takeAll(facts)], [[], [noticed(again.stamp!)]]);
      // Unverified replies ask for the endorser and wait in escrow, without a fact.
      const pending = makeReplySerder(route, kever.state().asDict(), "2026-10-13T00:00:00.000001+00:00");
      assertEquals(
        rvy.processReply({ serder: pending, tsgs: [group(pending, NumberPrimitive.fromNum(2n))] }).kind,
        "unverified",
      );
      assertExists(hby.db.rpys.get([pending.said!]));
      assertEquals(kindsOf(takeAll(output)), ["ask"]);
      assertEquals(takeAll(facts).some(({ kind }) => kind === "keyStateNotice"), false);
      assertEquals(hby.db.ksns.get([kever.said]), kever.state());
      const failed = makeReplySerder(route, kever.state().asDict(), "2026-10-13T00:00:00.000002+00:00");
      withPatchedMethod(hby.db.ksns, "pin", () => {
        throw new Error("state publication failed");
      }, () => {
        assertThrows(
          () => rvy.processReply({ serder: failed, tsgs: [group(failed, NumberPrimitive.fromNum(3n)), group(failed)] }),
          Error,
          "state publication failed",
        );
      });
      assertEquals([takeAll(output), takeAll(facts)], [[], []]);
      assertExists(hby.db.rpys.get([failed.said!]), "infrastructure failure is not durable rollback");
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery reply routing accepts `/ksn` from self, backer, and configured watcher sources in non-lax mode", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-ksn-trust-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const backer = hby.makeHab("backer", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      const watcher = hby.makeHab("watcher", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const subject = hby.makeHab("subject", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 1,
        wits: [backer.pre],
      });
      const habord = hby.db.getHab(subject.pre);
      assertExists(habord);
      hby.db.pinHab(subject.pre, {
        ...habord,
        watchers: [watcher.pre],
      });

      const rvy = new Revery(hby.db, { lax: false });
      const kvy = new Kevery(hby.db, { rvy, lax: false });
      kvy.registerReplyRoutes(rvy.rtr);

      const selfReply = makeReplySerder(
        `/ksn/${subject.pre}`,
        subject.kever!.state().asDict(),
      );
      rvy.processReply({
        serder: selfReply,
        tsgs: [replySigGroup({
          pre: subject.pre,
          kever: subject.kever!,
          sign: (ser) => subject.sign(ser, true),
        }, selfReply)],
      });

      const backerReply = makeReplySerder(
        `/ksn/${backer.pre}`,
        subject.kever!.state().asDict(),
      );
      rvy.processReply({
        serder: backerReply,
        cigars: [backer.sign(backerReply.raw, false)[0]],
      });

      const watcherReply = makeReplySerder(
        `/ksn/${watcher.pre}`,
        subject.kever!.state().asDict(),
      );
      rvy.processReply({
        serder: watcherReply,
        tsgs: [replySigGroup({
          pre: watcher.pre,
          kever: watcher.kever!,
          sign: (ser) => watcher.sign(ser, true),
        }, watcherReply)],
      });

      assertEquals(
        hby.db.knas.get([subject.pre, subject.pre])?.qb64,
        subject.kever!.state().d,
      );
      assertEquals(
        hby.db.knas.get([subject.pre, backer.pre])?.qb64,
        subject.kever!.state().d,
      );
      assertEquals(
        hby.db.knas.get([subject.pre, watcher.pre])?.qb64,
        subject.kever!.state().d,
      );
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery reply routing rejects `/ksn` from unrelated sources in non-lax mode", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-ksn-untrusted-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const stranger = hby.makeHab("stranger", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const subject = hby.makeHab("subject", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const rvy = new Revery(hby.db, { lax: false });
      const kvy = new Kevery(hby.db, { rvy, lax: false });
      kvy.registerReplyRoutes(rvy.rtr);

      const serder = makeReplySerder(
        `/ksn/${stranger.pre}`,
        subject.kever!.state().asDict(),
      );

      assertThrows(
        () =>
          rvy.processReply({
            serder,
            tsgs: [replySigGroup({
              pre: stranger.pre,
              kever: stranger.kever!,
              sign: (ser) => stranger.sign(ser, true),
            }, serder)],
          }),
        ValidationError,
        `Untrusted key state source ${stranger.pre} for ${subject.pre}.`,
      );
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery reply routing rejects stale and mismatched `/ksn` replies", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-ksn-stale-mismatch-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const subject = hby.makeHab("subject", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const priorState = subject.kever!.state().asDict();
      const ixn = makeInteraction(subject.pre, 1, subject.kever!.said);
      const kvy = hby.kevery;
      kvy.processEvent({
        ...eventEnvelope({
          serder: ixn,
          sigers: subject.sign(ixn.raw, true),
        }),
        local: true,
      });

      const rvy = new Revery(hby.db, { lax: false });
      const replyKvy = new Kevery(hby.db, { rvy, lax: false });
      replyKvy.registerReplyRoutes(rvy.rtr);

      const staleReply = makeReplySerder(`/ksn/${subject.pre}`, priorState);
      assertThrows(
        () =>
          rvy.processReply({
            serder: staleReply,
            tsgs: [replySigGroup({
              pre: subject.pre,
              kever: subject.kever!,
              sign: (ser) => subject.sign(ser, true),
            }, staleReply)],
          }),
        ValidationError,
        `Skipped stale key state at sn=0 for ${subject.pre}.`,
      );

      const mismatchReply = makeReplySerder(`/ksn/${subject.pre}`, {
        ...subject.kever!.state().asDict(),
        d: priorState.d,
      });
      const estEvent = hby.db.getEvtSerder(
        subject.pre,
        subject.kever!.lastEst.d,
      );
      assertExists(estEvent);
      const estSner = estEvent.sner;
      assertExists(estSner);
      assertThrows(
        () =>
          rvy.processReply({
            serder: mismatchReply,
            tsgs: [
              new TransIdxSigGroup(
                new Prefixer({ qb64: subject.pre }),
                estSner,
                new Diger({ qb64: subject.kever!.lastEst.d }),
                subject.sign(mismatchReply.raw, true),
              ),
            ],
          }),
        ValidationError,
        `Mismatch key state at sn=1 with accepted event log for ${subject.pre}.`,
      );
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery reply routing persists `/watcher/{aid}` replies into `wwas.` and `obvs.` and queues watcher OOBIs idempotently", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-watcher-rpy-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const controller = hby.makeHab("controller", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const watcher = hby.makeHab("watcher", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const observed = hby.makeHab("observed", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const rvy = new Revery(hby.db);
      const kvy = new Kevery(hby.db, { rvy });
      kvy.registerReplyRoutes(rvy.rtr);

      const oobi = `http://127.0.0.1:7723/oobi/${observed.pre}/controller`;
      const addReply = makeReplySerder(`/watcher/${watcher.pre}/add`, {
        cid: controller.pre,
        oid: observed.pre,
        oobi,
      });

      const tsg = replySigGroup({
        pre: controller.pre,
        kever: controller.kever!,
        sign: (ser) => controller.sign(ser, true),
      }, addReply);
      rvy.processReply({ serder: addReply, tsgs: [tsg] });
      rvy.processReply({ serder: addReply, tsgs: [tsg] });

      assertEquals(
        hby.db.wwas.get([controller.pre, watcher.pre, observed.pre])?.qb64,
        addReply.said,
      );
      assertEquals(
        hby.db.obvs.get([controller.pre, watcher.pre, observed.pre])?.enabled,
        true,
      );
      assertEquals(hby.db.oobis.get(oobi)?.state, "queued");

      const cutReply = makeReplySerder(`/watcher/${watcher.pre}/cut`, {
        cid: controller.pre,
        oid: observed.pre,
      });
      rvy.processReply({
        serder: cutReply,
        tsgs: [replySigGroup({
          pre: controller.pre,
          kever: controller.kever!,
          sign: (ser) => controller.sign(ser, true),
        }, cutReply)],
      });

      assertEquals(
        hby.db.wwas.get([controller.pre, watcher.pre, observed.pre])?.qb64,
        cutReply.said,
      );
      assertEquals(
        hby.db.obvs.get([controller.pre, watcher.pre, observed.pre])?.enabled,
        false,
      );
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery query-not-found escrows retry once the requested key state arrives", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-qnf-src-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-qnf-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const alice = source.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const bob = source.makeHab("bob", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const querySerder = makeQuerySerder("ksn", {
        i: alice.pre,
        src: bob.pre,
      });
      const queryEnvelope = signedQueryEnvelope(bob, querySerder);

      const output = outputDeck(), kvy = new Kevery(remote.db, { requests: output });
      kvy.processQuery(queryEnvelope);
      assertEquals(remote.db.qnfs.cnt(), 1);
      assertExists(querySerder.said);
      const escrowKey = dgKey(bob.pre, querySerder.said);
      assertExists(remote.db.evts.get(escrowKey));
      assertEquals(remote.db.sigs.get(escrowKey).length, 1);

      const aliceEvent = source.db.getEvtSerder(
        alice.pre,
        alice.kever?.said ?? "",
      );
      if (!aliceEvent) {
        throw new Error("Expected accepted alice event.");
      }
      kvy.processEvent(eventEnvelope({
        serder: aliceEvent,
        sigers: alice.sign(aliceEvent.raw, true),
      }));
      kvy.processQueryNotFound();

      const answer = takeAnswer(output);
      assertEquals(remote.db.qnfs.cnt(), 0);
      assertEquals(replyIn(answer).route, `/ksn/${bob.pre}`);
      assertEquals(answer?.dest, bob.pre);
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("Kevery.processQueryNotFound keeps escrowed queries on repeated missing-state decisions and uses typed replay decisions", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-qnf-keep-src-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-qnf-keep-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const alice = source.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const bob = source.makeHab("bob", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const querySerder = makeQuerySerder("ksn", {
        i: alice.pre,
        src: bob.pre,
      });

      const output = outputDeck(), kvy = new Kevery(remote.db, { requests: output });
      const api = eventingTestApi(kvy);
      const { qsaid } = prepareEscrowedQuery(kvy, bob, querySerder);

      const decision = api.reprocessEscrowedQuery(bob.pre, qsaid);
      assertEquals(expectKind(decision, "keep").reason, "queryNotFound");

      kvy.processQueryNotFound();
      assertEquals(remote.db.qnfs.cnt(), 1);
      assertEquals(takeAll(output), []);
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("Kevery.processQueryNotFound drops malformed escrow artifacts and clears persisted query material", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-qnf-drop-src-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-qnf-drop-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const alice = source.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const bob = source.makeHab("bob", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const querySerder = makeQuerySerder("ksn", {
        i: alice.pre,
        src: bob.pre,
      });
      const kvy = new Kevery(remote.db);
      const { escrowKey } = prepareEscrowedQuery(kvy, bob, querySerder);
      remote.db.evts.rem(escrowKey);

      kvy.processQueryNotFound();

      assertEquals(remote.db.qnfs.cnt(), 0);
      assertEquals(remote.db.evts.get(escrowKey), null);
      assertEquals(remote.db.sigs.get(escrowKey).length, 0);
      assertEquals(remote.db.rcts.get(escrowKey).length, 0);
      assertEquals(remote.db.dtss.get(escrowKey), null);
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("Kevery.processQueryNotFound drops stale query-not-found rows after the KERIpy timeout window", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-qnf-stale-src-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-qnf-stale-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const bob = source.makeHab("bob", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const querySerder = makeQuerySerder("ksn", {
        i: "EStaleQueryNotFoundTarget000000000000000000000000",
        src: bob.pre,
      });
      const kvy = new Kevery(remote.db);
      const { escrowKey } = prepareEscrowedQuery(kvy, bob, querySerder);
      const staleDate = new Date(Date.now() - 301_000);
      const staleIso = staleDate.toISOString()
        .replace("Z", "+00:00")
        .replace(
          /\.(\d{3})\+00:00$/,
          (_match, millis) => `.${millis}000+00:00`,
        );
      remote.db.dtss.pin(
        escrowKey,
        new Dater({
          qb64: encodeDateTimeToDater(staleIso),
        }),
      );

      kvy.processQueryNotFound();

      assertEquals(remote.db.qnfs.cnt(), 0);
      assertEquals(remote.db.dtss.get(escrowKey), null);
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("Reactor query ingress preserves transferable requester signatures through QNF replay", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-qnf-reactor-src-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-qnf-reactor-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const alice = source.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const bob = source.makeHab("bob", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const query = bob.query(alice.pre, bob.pre, { route: "ksn", q: {} });
      const output = outputDeck();
      const reactor = new Reactor(protocolFixture(remote, { output }));

      yield* reactor.processBytes(query);

      assertEquals(remote.db.qnfs.cnt(), 1);

      const aliceEvent = source.db.getEvtSerder(
        alice.pre,
        alice.kever?.said ?? "",
      );
      assertExists(aliceEvent);
      reactor.kvy.processEvent(eventEnvelope({
        serder: aliceEvent,
        sigers: alice.sign(aliceEvent.raw, true),
      }));
      reactor.kvy.processQueryNotFound();

      const answer = takeAnswer(output);
      assertEquals(remote.db.qnfs.cnt(), 0);
      assertEquals(answer?.dest, bob.pre);
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("Kevery query replay distinguishes missing escrowed query events and endorsements", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-qnf-artifacts-src-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-qnf-artifacts-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const alice = source.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const bob = source.makeHab("bob", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const querySerder = makeQuerySerder("ksn", {
        i: alice.pre,
        src: bob.pre,
      });
      const kvy = new Kevery(remote.db);
      const api = eventingTestApi(kvy);
      const { escrowKey, qsaid } = prepareEscrowedQuery(kvy, bob, querySerder);
      remote.db.evts.rem(escrowKey);

      const missingEvent = api.reprocessEscrowedQuery(bob.pre, qsaid);
      assertEquals(
        expectKind(missingEvent, "drop").reason,
        "missingEscrowedEvent",
      );

      remote.db.evts.pin(escrowKey, querySerder);
      remote.db.sigs.rem(escrowKey);
      const missingEndorsements = api.reprocessEscrowedQuery(bob.pre, qsaid);
      assertEquals(
        expectKind(missingEndorsements, "drop").reason,
        "missingEscrowedEndorsements",
      );
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("Kevery query replay keeps live query drop reasons in escrow drop context", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-qnf-live-reason-src-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-qnf-live-reason-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const bob = source.makeHab("bob", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const malformed = makeQuerySerder("logs", {
        i: bob.pre,
        src: bob.pre,
        fn: "not-hex",
      });
      const kvy = new Kevery(remote.db);
      assertExists(malformed.said);
      const escrowKey = dgKey(bob.pre, malformed.said);
      remote.db.evts.pin(escrowKey, malformed);
      remote.db.dtss.pin(
        escrowKey,
        new Dater({ qb64: encodeDateTimeToDater(makeNowIso8601()) }),
      );
      remote.db.sigs.pin(escrowKey, bob.sign(malformed.raw, true));

      const decision = eventingTestApi(kvy).reprocessEscrowedQuery(
        bob.pre,
        malformed.said,
      );

      const drop = expectKind(decision, "drop");
      assertEquals(drop.reason, "malformedEscrowedQuery");
      assertEquals(drop.message, `QNF Dropping escrowed query at dig=${malformed.said}: invalidLogsGate.`);
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("Kevery.processQuery replays logs from fn=0 when q.fn is omitted", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-logs-qry-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const hab = hby.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const output = outputDeck(), kvy = new Kevery(hby.db, { local: true, requests: output });
      const kever = hab.kever;
      assertExists(kever);

      const ixn1 = makeInteraction(hab.pre, 1, kever.said);
      kvy.processEvent({
        serder: ixn1,
        sigers: hab.sign(ixn1.raw, true),
        wigers: [],
        frcs: [],
        sscs: [],
        ssts: [],
        local: true,
      });

      const ixn2 = makeInteraction(hab.pre, 2, ixn1.said!);
      kvy.processEvent({
        serder: ixn2,
        sigers: hab.sign(ixn2.raw, true),
        wigers: [],
        frcs: [],
        sscs: [],
        ssts: [],
        local: true,
      });

      const serder = makeQuerySerder("logs", { i: hab.pre, src: hab.pre });
      kvy.processQuery(signedQueryEnvelope(hab, serder));

      const answer = takeAnswer(output);
      assertEquals(
        concatMessages(replayIn(answer)),
        concatMessages([...hby.db.clonePreIter(hab.pre, 0)]),
      );
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery.processQuery accepts KERIpy-style numeric logs ordinals", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-logs-qry-numeric-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const hab = hby.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const output = outputDeck(), kvy = new Kevery(hby.db, { local: true, requests: output });

      const serder = makeQuerySerder("logs", {
        i: hab.pre,
        src: hab.pre,
        s: 0,
        fn: 0,
      });
      kvy.processQuery(signedQueryEnvelope(hab, serder));

      const answer = takeAnswer(output);
      assertEquals(answer?.dest, hab.pre);
      assertEquals(replayIn(answer).length > 0, true);
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery.processQuery replays logs from the requested first-seen ordinal", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-logs-fn-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const hab = hby.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const output = outputDeck(), kvy = new Kevery(hby.db, { local: true, requests: output });
      const kever = hab.kever;
      assertExists(kever);

      const ixn1 = makeInteraction(hab.pre, 1, kever.said);
      kvy.processEvent({
        serder: ixn1,
        sigers: hab.sign(ixn1.raw, true),
        wigers: [],
        frcs: [],
        sscs: [],
        ssts: [],
        local: true,
      });
      const ixn2 = makeInteraction(hab.pre, 2, ixn1.said!);
      kvy.processEvent({
        serder: ixn2,
        sigers: hab.sign(ixn2.raw, true),
        wigers: [],
        frcs: [],
        sscs: [],
        ssts: [],
        local: true,
      });

      const serder = makeQuerySerder("logs", {
        i: hab.pre,
        src: hab.pre,
        fn: "1",
      });
      kvy.processQuery(signedQueryEnvelope(hab, serder));

      const answer = takeAnswer(output);
      assertEquals(
        concatMessages(replayIn(answer)),
        concatMessages([...hby.db.clonePreIter(hab.pre, 1)]),
      );
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery.processQuery treats empty logs replay slices as a successful no-op", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-logs-empty-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const hab = hby.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });

      const output = outputDeck(), kvy = new Kevery(hby.db, { local: true, requests: output });
      const serder = makeQuerySerder("logs", {
        i: hab.pre,
        src: hab.pre,
        fn: "ff",
      });
      kvy.processQuery(signedQueryEnvelope(hab, serder));

      assertEquals(takeAll(output), []);
      assertEquals(hby.db.qnfs.cnt(), 0);
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery logs query escrows on q.s and preserves fn plus dest on replay", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-logs-s-source-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-logs-s-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const alice = source.makeHab("alice", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const bob = source.makeHab("bob", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const aliceKever = alice.kever;
      assertExists(aliceKever);

      const ixn1 = makeInteraction(alice.pre, 1, aliceKever.said);
      source.kevery.processEvent(eventEnvelope({
        serder: ixn1,
        sigers: alice.sign(ixn1.raw, true),
      }));
      const ixn2 = makeInteraction(alice.pre, 2, ixn1.said!);
      source.kevery.processEvent(eventEnvelope({
        serder: ixn2,
        sigers: alice.sign(ixn2.raw, true),
      }));

      const output = outputDeck(), kvy = new Kevery(remote.db, { requests: output });
      const aliceIcp = source.db.getEvtSerder(alice.pre, aliceKever.said);
      assertExists(aliceIcp);
      kvy.processEvent(eventEnvelope({
        serder: aliceIcp,
        sigers: source.db.sigs.get([alice.pre, aliceKever.said]),
      }));

      const querySerder = makeQuerySerder("logs", {
        i: alice.pre,
        src: bob.pre,
        s: "2",
        fn: "1",
      });
      kvy.processQuery(signedQueryEnvelope(bob, querySerder));
      assertEquals(remote.db.qnfs.cnt(), 1);

      kvy.processEvent(eventEnvelope({
        serder: ixn1,
        sigers: alice.sign(ixn1.raw, true),
      }));
      kvy.processEvent(eventEnvelope({
        serder: ixn2,
        sigers: alice.sign(ixn2.raw, true),
      }));
      kvy.processQueryNotFound();

      const answer = takeAnswer(output);
      assertEquals(remote.db.qnfs.cnt(), 0);
      assertEquals(answer?.dest, bob.pre);
      assertEquals(
        concatMessages(replayIn(answer)),
        concatMessages([...remote.db.clonePreIter(alice.pre, 1)]),
      );
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("Kevery logs query escrows on q.a until the anchoring event is available", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-logs-a-source-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-logs-a-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const delegator = source.makeHab("delegator", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const bob = source.makeHab("bob", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const delegatorKever = delegator.kever;
      const bobKever = bob.kever;
      assertExists(delegatorKever);
      assertExists(bobKever);

      const bobIcp = source.db.getEvtSerder(bob.pre, bobKever.said);
      assertExists(bobIcp);
      const seal = eventSeal(bobIcp);
      const anchor = makeInteraction(
        delegator.pre,
        1,
        delegatorKever.said,
        [seal],
      );

      const output = outputDeck(), kvy = new Kevery(remote.db, { requests: output });
      const delegatorIcp = source.db.getEvtSerder(
        delegator.pre,
        delegatorKever.said,
      );
      assertExists(delegatorIcp);
      kvy.processEvent(eventEnvelope({
        serder: delegatorIcp,
        sigers: source.db.sigs.get([delegator.pre, delegatorKever.said]),
      }));

      const querySerder = makeQuerySerder("logs", {
        i: delegator.pre,
        src: bob.pre,
        a: seal,
      });
      kvy.processQuery(signedQueryEnvelope(bob, querySerder));
      assertEquals(remote.db.qnfs.cnt(), 1);

      kvy.processEvent(eventEnvelope({
        serder: anchor,
        sigers: delegator.sign(anchor.raw, true),
      }));
      kvy.processQueryNotFound();

      const answer = takeAnswer(output);
      assertEquals(remote.db.qnfs.cnt(), 0);
      assertEquals(answer?.dest, bob.pre);
      assertEquals(
        concatMessages(replayIn(answer)),
        concatMessages([...remote.db.clonePreIter(delegator.pre, 0)]),
      );
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("Kevery logs replay for delegated identifiers includes the delegator chain", async () => {
  await run(function*() {
    const hby = yield* createHabery({
      name: `kevery-logs-del-${crypto.randomUUID()}`,
      temp: true,
    });
    try {
      const delegator = hby.makeHab("delegator", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const delegate = hby.makeHab("delegate", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
        delpre: delegator.pre,
      });
      const delegateKever = delegate.kever;
      assertExists(delegateKever);

      // An accepted sealing event exists, but a reopened receiver may have lost its source hint.
      delegator.interact({ data: [eventSeal(delegateKever.serder)] });
      const sourceKey = dgKey(delegate.pre, delegateKever.said);
      hby.db.aess.rem(sourceKey);
      const found = outputDeck();
      const receiver = new Kevery(hby.db, { requests: found });
      const query = makeQuerySerder("logs", { i: delegate.pre, src: delegate.pre });
      const envelope = signedQueryEnvelope(delegate, query);
      receiver.processQuery(envelope);
      assertExists(hby.db.aess.get(sourceKey));
      assertEquals(kindsOf(takeAll(found)), ["answer"]);

      const output = outputDeck(), kvy = new Kevery(hby.db, { requests: output });
      const serder = makeQuerySerder("logs", {
        i: delegate.pre,
        src: delegate.pre,
      });
      kvy.processQuery(signedQueryEnvelope(delegate, serder));

      const answer = takeAnswer(output);
      assertEquals(
        concatMessages(replayIn(answer)),
        concatMessages([
          ...hby.db.clonePreIter(delegate.pre, 0),
          ...hby.db.cloneDelegation(delegateKever),
        ]),
      );
    } finally {
      yield* hby.close(true);
    }
  });
});

Deno.test("Kevery.processQuery escrows `ksn` until the authoritative event is fully witnessed", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-ksn-witness-source-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-ksn-witness-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const witness = source.makeHab("witness", undefined, {
        transferable: false,
        icount: 1,
        isith: "1",
        toad: 0,
      });
      const controller = source.makeHab("controller", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        wits: [witness.pre],
        toad: 1,
      });
      const requester = source.makeHab("requester", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const controllerEvent = source.db.getEvtSerder(
        controller.pre,
        controller.kever?.said ?? "",
      );
      assertExists(controllerEvent);

      const output = outputDeck(), kvy = new Kevery(remote.db, { requests: output });
      kvy.processEvent(eventEnvelope({
        serder: controllerEvent,
        sigers: source.db.sigs.get([
          controller.pre,
          controller.kever?.said ?? "",
        ]),
      }));

      const querySerder = makeQuerySerder("ksn", {
        i: controller.pre,
        src: requester.pre,
      });
      kvy.processQuery(signedQueryEnvelope(requester, querySerder));
      assertEquals(remote.db.qnfs.cnt(), 1);
      assertEquals(takeAnswer(output), undefined);

      const reactor = new Reactor(protocolFixture(remote));
      yield* reactor.processBytes(witness.witness(controllerEvent));

      kvy.processEscrows();

      kvy.processQueryNotFound();

      const answer = takeAnswer(output);
      assertEquals(remote.db.qnfs.cnt(), 0);
      assertEquals(replyIn(answer).route, `/ksn/${requester.pre}`);
      assertEquals(answer?.dest, requester.pre);
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("Kevery.processQuery escrows `mbx` until local mailbox authority exists", async () => {
  await run(function*() {
    const source = yield* createHabery({
      name: `kevery-mbx-source-${crypto.randomUUID()}`,
      temp: true,
    });
    const remote = yield* createHabery({
      name: `kevery-mbx-remote-${crypto.randomUUID()}`,
      temp: true,
    });

    try {
      const controller = source.makeHab("controller", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const requester = source.makeHab("requester", undefined, {
        transferable: true,
        icount: 1,
        isith: "1",
        ncount: 1,
        nsith: "1",
        toad: 0,
      });
      const output = outputDeck(), kvy = new Kevery(remote.db, { requests: output });

      const querySerder = makeQuerySerder("mbx", {
        i: controller.pre,
        src: requester.pre,
        topics: ["/reply"],
      });
      kvy.processQuery(signedQueryEnvelope(controller, querySerder));
      assertEquals(remote.db.qnfs.cnt(), 1);
      assertEquals(takeAll(output), []);

      const controllerEvent = source.db.getEvtSerder(
        controller.pre,
        controller.kever?.said ?? "",
      );
      assertExists(controllerEvent);
      kvy.processEvent(eventEnvelope({
        serder: controllerEvent,
        sigers: source.db.sigs.get([
          controller.pre,
          controller.kever?.said ?? "",
        ]),
      }));
      kvy.processQueryNotFound();

      assertEquals(remote.db.qnfs.cnt(), 0);
      assertEquals(
        takeAll(output).filter(({ kind }) => kind === "stream"),
        [{
          kind: "stream",
          query: querySerder.said!,
          pre: controller.pre,
          dest: controller.pre,
          topics: { "/reply": 0 },
        }],
      );
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("mailbox queries require the recipient's current signature threshold", async () => {
  await run(function*() {
    const source = yield* createHabery({ name: `mailbox-read-source-${crypto.randomUUID()}`, temp: true });
    const remote = yield* createHabery({ name: `mailbox-read-verifier-${crypto.randomUUID()}`, temp: true });
    try {
      const recipient = source.makeHab("recipient", undefined, { icount: 2, isith: "2", ncount: 2, nsith: "2" });
      const other = source.makeHab("other");
      const output = outputDeck(), kvy = new Kevery(remote.db, { requests: output });
      for (const hab of [recipient, other]) {
        const event = source.db.getEvtSerder(hab.pre, hab.kever!.said)!;
        kvy.processEvent(eventEnvelope({ serder: event, sigers: source.db.sigs.get([hab.pre, event.said!]) }));
      }
      const query = makeQuerySerder("mbx", { i: recipient.pre, src: other.pre, topics: { "/challenge": 0 } });
      const valid = signedQueryEnvelope(recipient, query);
      const foreign = signedQueryEnvelope(other, query);
      for (
        const envelope of [
          foreign,
          { ...foreign, source: valid.source },
          { ...valid, sigers: valid.sigers!.slice(0, 1) },
          { ...valid, sigers: [valid.sigers![0], valid.sigers![0]] },
        ]
      ) {
        kvy.processQuery(envelope);
        assertEquals(streamIn(output), undefined, "unverified requester must not authorize mailbox bytes");
      }
      kvy.processQuery(valid);
      assertExists(streamIn(output));
      recipient.rotate();
      const rotation = source.db.getEvtSerder(recipient.pre, recipient.kever!.said)!;
      kvy.processEvent(
        eventEnvelope({ serder: rotation, sigers: source.db.sigs.get([recipient.pre, rotation.said!]) }),
      );
      kvy.processQuery(valid);
      assertEquals(streamIn(output), undefined, "old keys no longer authorize reads");
      kvy.processQuery(signedQueryEnvelope(recipient, query));
      assertExists(streamIn(output));
      const nontransferable = source.makeHab("nontransferable", undefined, { transferable: false });
      const inception = source.db.getEvtSerder(nontransferable.pre, nontransferable.kever!.said)!;
      kvy.processEvent(
        eventEnvelope({ serder: inception, sigers: source.db.sigs.get([nontransferable.pre, inception.said!]) }),
      );
      const nontransQuery = makeQuerySerder("mbx", {
        i: nontransferable.pre,
        src: other.pre,
        topics: { "/challenge": 0 },
      });
      kvy.processQuery({ serder: nontransQuery, cigars: nontransferable.sign(query.raw, false) });
      assertEquals(
        streamIn(output),
        undefined,
        "matching nontransferable key still requires a valid signature",
      );
      kvy.processQuery({ serder: nontransQuery, cigars: nontransferable.sign(nontransQuery.raw, false) });
      assertExists(streamIn(output));
      kvy.processQuery({ serder: query, cigars: nontransferable.sign(query.raw, false) });
      assertEquals(streamIn(output), undefined);
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});

Deno.test("a query sent again while it waits does not put off the end of its wait", async () => {
  await run(function*() {
    const source = yield* createHabery({ name: crypto.randomUUID(), temp: true });
    const remote = yield* createHabery({ name: crypto.randomUUID(), temp: true });
    try {
      const bob = source.makeHab("bob");
      const query = makeQuerySerder("ksn", { i: "EStaleQueryNotFoundTarget000000000000000000000000", src: bob.pre });
      let now = Date.parse("2026-01-01T00:00:00Z");
      const kvy = new Kevery(remote.db, { now: () => now });
      const due = now + Kevery.TimeoutQNF;
      prepareEscrowedQuery(kvy, bob, query);
      now = due - 1;
      prepareEscrowedQuery(kvy, bob, query);
      assertEquals(kvy.processEscrows(), due);
      now = due;
      kvy.processEscrows();
      assertEquals(remote.db.qnfs.cnt(), 0);
    } finally {
      yield* remote.close(true);
      yield* source.close(true);
    }
  });
});
