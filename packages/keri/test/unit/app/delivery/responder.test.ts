/** What the host owes others, taken from real input and sent by the responder worker: who signs it, and when. */
import { concatBytes, parseBytes, type SerderKERI } from "cesr-ts";
import { call, type Operation, run, spawn, suspend } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { Vrsn_1_0, Vrsn_2_0 } from "../../../../../cesr/mod.ts";
import { acceptedEventReplayMessage } from "../../../../src/app/identity/habbing.ts";
import { eventKey, type ReplyPacket } from "../../../../src/app/queries/query-replies.ts";
import { runAgentRuntime, runtimePendingState } from "../../../../src/app/runtime/agent-runtime.ts";
import { witnessReceiptPost } from "../../../../src/app/witness/http-endpoints.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { UnsupportedTelReplayError } from "../../../../src/db/replay/tel-replay.ts";
import {
  composeRuntime,
  failureOf,
  keylessReply,
  reachable,
  sentBy,
  temporaryHabery,
  tocks,
  withholdSigners,
} from "../../../support/packet-runtime.ts";
import { owedBy } from "../../../support/requests.ts";

/** A runtime under test beside the store of its peers. */
function* compose() {
  const scene = yield* composeRuntime();
  const source = yield* temporaryHabery();
  return {
    ...scene,
    source,
    *close(): Operation<void> {
      yield* scene.runtime.close();
      yield* source.close(true);
      yield* scene.hby.close(true);
    },
  };
}

Deno.test("an event is witnessed by the local habitat it lists, not only by the host's own", async () => {
  await run(function*() {
    const { hby, runtime, clock, source, close } = yield* compose();
    try {
      const host = hby.makeHab("host");
      const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
      const controller = source.makeHab("controller", undefined, { toad: 1, wits: [witness.pre] });
      reachable(runtime, controller);
      const sent = sentBy(runtime);
      yield* spawn(() => runAgentRuntime(runtime, { hab: host, pollMailbox: false }));
      yield* tocks(clock);
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, controller.pre, 0).message, {
        local: true,
      });
      yield* tocks(clock);
      assertEquals(hby.db.wigs.get([controller.pre, controller.kever!.said]).length, 1, "the witness signed");
      assertEquals(sent.map(({ src, dest, topic }) => [src, dest, topic]), [
        [host.pre, controller.pre, "/receipt"],
        [witness.pre, controller.pre, "/receipt"],
      ]);
    } finally {
      yield* close();
    }
  });
});

Deno.test("the host's own habitat witnesses an event that lists it beside another local habitat", async () => {
  await run(function*() {
    const { hby, runtime, clock, source, close } = yield* compose();
    try {
      const other = hby.makeHab("other", undefined, { transferable: false, toad: 0, wits: [] });
      const host = hby.makeHab("host", undefined, { transferable: false, toad: 0, wits: [] });
      const controller = source.makeHab("controller", undefined, { toad: 1, wits: [other.pre, host.pre] });
      reachable(runtime, controller);
      const sent = sentBy(runtime);
      yield* spawn(() => runAgentRuntime(runtime, { hab: host, pollMailbox: false }));
      yield* tocks(clock);
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, controller.pre, 0).message, {
        local: true,
      });
      yield* tocks(clock);
      assertEquals(sent.map(({ src }) => src), [host.pre, host.pre], "its receipt and its witness receipt");
    } finally {
      yield* close();
    }
  });
});

Deno.test("a connected requester gets the receipt that can be signed now, and the responder sends only the other", async () => {
  await run(function*() {
    const { hby, runtime, clock, source, close } = yield* compose();
    try {
      const host = hby.makeHab("host");
      const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
      const controller = source.makeHab("controller", undefined, { toad: 1, wits: [witness.pre] });
      const said = controller.kever!.said;
      reachable(runtime, controller);
      const sent = sentBy(runtime);
      const unlockHost = withholdSigners(host);
      yield* spawn(() => runAgentRuntime(runtime, { hab: host, pollMailbox: false }));
      yield* tocks(clock);

      const reply = new Deck<ReplyPacket>();
      const claim = runtime.replies.claim(eventKey(controller.pre, said), reply);
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, controller.pre, 0).message, {
        local: true,
      });
      claim.close();
      const written = runtime.respondant.answer(reply.pull()!, host);
      assertEquals(written.length, 1, "the witness receipt is written to the connection");
      assertEquals(hby.db.wigs.get([controller.pre, said]).length, 1, "the witness signed");

      yield* tocks(clock);
      assertEquals([sent.length, runtime.respondant.hasPending], [0, true], "the host's receipt waits for its signer");
      unlockHost();
      yield* tocks(clock);
      assertEquals(sent.map(({ src, dest }) => [src, dest]), [[host.pre, controller.pre]], "each receipt went once");
      assertEquals(runtime.respondant.hasPending, false);
    } finally {
      yield* close();
    }
  });
});

Deno.test("an answer that cannot be signed for its connected requester is kept for the responder", async () => {
  await run(function*() {
    const { hby, runtime, close } = yield* compose();
    try {
      const { answer, keyless } = keylessReply(hby);
      assertEquals(runtime.respondant.answer(answer, keyless), []);
      assertEquals(owedBy(runtime), [answer]);
    } finally {
      yield* close();
    }
  });
});

Deno.test("a query's answer is signed by the local habitat it asked, although the host is another", async () => {
  await run(function*() {
    const { hby, runtime, clock, source, close } = yield* compose();
    try {
      const host = hby.makeHab("host"), asked = hby.makeHab("asked"), asker = source.makeHab("asker");
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, asker.pre, 0).message);
      const sent = sentBy(runtime);
      yield* spawn(() => runAgentRuntime(runtime, { hab: host, pollMailbox: false }));
      yield* tocks(clock);
      yield* runtime.reactor.processBytes(asker.query(asked.pre, asked.pre, { route: "ksn", q: {} }));
      yield* tocks(clock);
      const replies = sent.filter(({ topic }) => topic === "/reply");
      assertEquals(replies.map(({ src, dest }) => [src, dest]), [[asked.pre, asker.pre]]);
      const [frame] = parseBytes(replies[0].msg);
      assertEquals((frame.body as SerderKERI).route, `/ksn/${asked.pre}`);
    } finally {
      yield* close();
    }
  });
});

Deno.test("a replay that cannot be built costs only its own answer", async () => {
  await run(function*() {
    const { hby, runtime, clock, source, close } = yield* compose();
    try {
      const host = hby.makeHab("host"), asker = source.makeHab("asker");
      const regk = runtime.vdr!.makeRegistry("registry", host).regk!;
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, asker.pre, 0).message);
      const sent = sentBy(runtime);
      runtime.vdr!.reger.cloneTvt = (pre) => {
        throw new UnsupportedTelReplayError(String(pre), asker.pre, Vrsn_1_0, Vrsn_2_0);
      };
      yield* spawn(() => runAgentRuntime(runtime, { hab: host, pollMailbox: false }));
      yield* tocks(clock);
      yield* runtime.reactor.processBytes(
        concatBytes(
          asker.query(regk, host.pre, { route: "tels", q: { ri: regk, i: regk } }),
          asker.query(host.pre, host.pre, { route: "logs", q: {} }),
        ),
      );
      yield* tocks(clock);
      const replays = sent.filter(({ topic }) => topic === "/replay");
      assertEquals(replays.length, host.kever!.sn + 1, "the log replay behind it was sent");
    } finally {
      yield* close();
    }
  });
});

Deno.test("an answer owed before the workers start is sent once they do, and counts as pending until then", async () => {
  await run(function*() {
    const { hby, runtime, clock, source, close } = yield* compose();
    try {
      const host = hby.makeHab("host");
      const controller = source.makeHab("controller");
      reachable(runtime, controller);
      const sent = sentBy(runtime);
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, controller.pre, 0).message);
      assertEquals(runtimePendingState(runtime).responsesPending, true);
      yield* spawn(() => runAgentRuntime(runtime, { hab: host, pollMailbox: false }));
      yield* tocks(clock);
      assertEquals(sent.map(({ src, dest }) => [src, dest]), [[host.pre, controller.pre]]);
      assertEquals(runtimePendingState(runtime).responsesPending, false);
    } finally {
      yield* close();
    }
  });
});

Deno.test("a response waiting for its signer is pending work, and one no local habitat was named for is not kept", async () => {
  await run(function*() {
    const { hby, runtime, clock, source, close } = yield* compose();
    try {
      // Several local habitats and no configured one: nothing says who should receipt a remote event.
      const { answer, signer } = keylessReply(hby);
      const controller = source.makeHab("controller");
      reachable(runtime, controller);
      const sent = sentBy(runtime);
      yield* spawn(() => runAgentRuntime(runtime, { pollMailbox: false }));
      yield* tocks(clock);
      yield* runtime.reactor.processBytes(acceptedEventReplayMessage(source, controller.pre, 0).message);
      yield* tocks(clock);
      assertEquals([sent.length, runtime.respondant.hasPending], [0, false]);

      runtime.respondant.work.append(answer);
      yield* tocks(clock);
      assertEquals([sent.length, runtimePendingState(runtime).responsesPending], [0, true]);
      hby.mgr.hold([signer]);
      yield* tocks(clock);
      assertEquals([sent.length, runtimePendingState(runtime).responsesPending], [1, false]);
    } finally {
      yield* close();
    }
  });
});

Deno.test("a receipt request returns its event's receipt once and sends only the receipts of other events", async () => {
  await run(function*() {
    const { hby, runtime, clock, source, close } = yield* compose();
    try {
      const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
      const controller = source.makeHab("controller", undefined, { toad: 1, wits: [witness.pre] });
      controller.interact();
      reachable(runtime, controller);
      const sent = sentBy(runtime);
      yield* spawn(() => runAgentRuntime(runtime, { hab: witness, pollMailbox: false }));
      yield* tocks(clock);
      const saids = [0, 1].map((sn) => source.db.kels.getLast(controller.pre, sn)!);
      const wigs = () => saids.map((said) => hby.db.wigs.get([controller.pre, said]).length);
      const post = (sn: number) =>
        witnessReceiptPost(runtime, witness, acceptedEventReplayMessage(source, controller.pre, sn).message);

      // The later event waits in escrow for its prior, which the next request brings.
      assertEquals((yield* post(1)).kind, "escrow");
      yield* tocks(clock);
      assertEquals([sent.length, runtime.replies.size], [0, 0]);
      const accepted = yield* post(0);
      assert(accepted.kind === "accepted");
      yield* tocks(clock);
      assertEquals(wigs(), [1, 1], "one signature for each event");
      const receipted = sent.flatMap(({ msg }) => parseBytes(msg)).map(({ body }) => (body as SerderKERI).ked!.d);
      assertEquals(new Set(receipted), new Set([saids[1]]), "only the released event's receipt was sent");

      const repeated = yield* post(0);
      assert(repeated.kind === "accepted");
      assertEquals(repeated.body, accepted.body, "a repeated request returns the same receipt");
      assertEquals(wigs(), [1, 1]);
    } finally {
      yield* close();
    }
  });
});

/** A receipt request that ends after its event was accepted and before its receipt was made. */
interface UnfinishedReceipt {
  name: string;
  /** Make and end the request; `held` tells when its escrow pass has begun. */
  end(request: () => Operation<unknown>, held: Promise<void>): Operation<void>;
  /** What the escrow pass does once it has begun. */
  pass(): Operation<null>;
}

const UNFINISHED_RECEIPTS: UnfinishedReceipt[] = [
  {
    name: "whose escrow pass fails",
    *end(request) {
      assertEquals((yield* failureOf(request)).message, "handler failed");
    },
    *pass() {
      throw new Error("handler failed");
    },
  },
  {
    name: "cancelled in its escrow pass",
    *end(request, held) {
      const task = yield* spawn(request);
      yield* call(() => held);
      yield* task.halt();
    },
    pass: () => suspend() as Operation<never>,
  },
];

for (const { name, end, pass } of UNFINISHED_RECEIPTS) {
  Deno.test(`a receipt request ${name} leaves the receipt to the responder`, async () => {
    await run(function*() {
      const { hby, runtime, clock, source, close } = yield* compose();
      try {
        const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
        const controller = source.makeHab("controller", undefined, { toad: 1, wits: [witness.pre] });
        reachable(runtime, controller);
        const sent = sentBy(runtime);
        const held = Promise.withResolvers<void>();
        const processEscrows = runtime.exc.processEscrows;
        runtime.exc.processEscrows = function*() {
          held.resolve();
          return yield* pass();
        };
        const inception = acceptedEventReplayMessage(source, controller.pre, 0).message;
        yield* end(() => witnessReceiptPost(runtime, witness, inception), held.promise);
        runtime.exc.processEscrows = processEscrows;
        const said = controller.kever!.said;
        assertEquals([hby.db.getKever(controller.pre)?.said, hby.db.wigs.get([controller.pre, said]).length], [
          said,
          0,
        ]);
        yield* spawn(() => runAgentRuntime(runtime, { hab: witness, pollMailbox: false }));
        yield* tocks(clock);
        assertEquals(hby.db.wigs.get([controller.pre, said]).length, 1);
        assertEquals(sent.map(({ dest }) => dest), [controller.pre, controller.pre]);
      } finally {
        yield* close();
      }
    });
  });
}

Deno.test("a receipt a witness cannot sign yet is sent when its signer is held", async () => {
  await run(function*() {
    const { hby, runtime, clock, source, close } = yield* compose();
    try {
      const { keyless, signer } = keylessReply(hby);
      const controller = source.makeHab("controller", undefined, { toad: 1, wits: [keyless.pre] });
      reachable(runtime, controller);
      const sent = sentBy(runtime);
      yield* spawn(() => runAgentRuntime(runtime, { hab: keyless, pollMailbox: false }));
      yield* tocks(clock);
      const inception = acceptedEventReplayMessage(source, controller.pre, 0).message;
      yield* failureOf(() => witnessReceiptPost(runtime, keyless, inception));
      yield* tocks(clock);
      const said = controller.kever!.said;
      assertEquals([sent.length, runtimePendingState(runtime).responsesPending], [0, true]);
      hby.mgr.hold([signer]);
      yield* tocks(clock);
      assertEquals(hby.db.wigs.get([controller.pre, said]).length, 1);
      assertEquals([sent.length, runtimePendingState(runtime).responsesPending], [2, false]);
    } finally {
      yield* close();
    }
  });
});
