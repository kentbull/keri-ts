/** Kramer.intake signals a remote refusal to the runtime only for reasons decided after authentication. */
import { Dater, type SerderKERI } from "cesr-ts";
import { type Operation, run } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { createHabery } from "../../../../src/app/identity/lmdb-habery.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { KeriDispatchEnvelope } from "../../../../src/core/dispatch.ts";
import { HUMAN_WAIT_MS } from "../../../../src/core/due.ts";
import { Kramer } from "../../../../src/core/mailbox/kraming.ts";
import { exchange, exchept } from "../../../../src/core/protocol-eventing.ts";
import type { KramRefused, ProtocolOutput, RefusedReport } from "../../../../src/core/requests.ts";
import { encodeDateTimeToDater, makeNowIso8601 } from "../../../../src/time/mod.ts";

/** Single-signature windows: 1s drift, 5s lag, 5min exchange lifetime. */
const caches = { "~": [1000, 5000, 60000, 300000, 5000, 60000, 300000] } as const;
const clock = Date.parse("2026-10-13T12:00:00.000Z");
const at = (offsetMs: number) => makeNowIso8601(new Date(clock + offsetMs));
const HOUR = 3_600_000;
const XID = "EBfdlu8R27Fbx-ehrqwImnK-8Cm79sqbAQ4MmvEAYqao";
const PRIOR = "EGjrMvCJ2rTCbfHbVB7i5Xq5_0kBU2h7cLm0GZ1JpQ3k";

/** One receiver over a real store, with a single-key sender whose exchange messages it can verify. */
function* receiver(
  then: (h: {
    kramer: Kramer;
    output: Deck<ProtocolOutput>;
    db: Kramer["db"];
    exn: (stamp: string, options?: { signed?: boolean; local?: boolean; xid?: string; prior?: string }) => {
      body: SerderKERI;
      envelope: KeriDispatchEnvelope;
    };
  }) => Operation<void>,
): Operation<void> {
  const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
  try {
    const sender = hby.makeHab("sender");
    const output = new Deck<ProtocolOutput>();
    const kramer = new Kramer(hby.db, { config: { enabled: true, caches }, requests: output, now: () => clock });
    const exn = (
      stamp: string,
      { signed = true, local = false, xid = "", prior = "" }: {
        signed?: boolean;
        local?: boolean;
        xid?: string;
        prior?: string;
      } = {},
    ) => {
      // A unique route keeps each message SAID distinct; stamp, xid and prior decide the refusal.
      const body = exchange(`/kram/${crypto.randomUUID()}`, { sender: sender.pre, stamp, xid, prior });
      const sigers = signed ? sender.sign(body.raw, true) : [];
      return { body, envelope: new KeriDispatchEnvelope({ serder: body, sigers, attachmentGroups: [], local }) };
    };
    yield* then({ kramer, output, db: hby.db, exn });
  } finally {
    yield* hby.close(true);
  }
}

/** The report Kramer is expected to make of one refused message. */
function expected(body: SerderKERI, fields: Pick<KramRefused, "reason"> & Partial<KramRefused>): RefusedReport {
  const refusal = {
    said: body.said!,
    sender: body.pre!,
    ilk: "exn",
    route: body.route,
    stamp: body.stamp!,
    ...fields,
  };
  return { kind: "refused", refusal };
}

Deno.test("intake reports a refusal with deadline for a late authenticated message", async () => {
  await run(function*() {
    yield* receiver(function*({ kramer, output, exn }) {
      const { body, envelope } = exn(at(-HOUR));
      assertEquals(kramer.intake(envelope).kind, "drop");
      // Stamp plus one second drift plus five seconds single-signature lag.
      assertEquals(output.pull(), expected(body, { reason: "timeliness", deadline: at(-HOUR + 6000) }));
      assertEquals(output.length, 0);
    });
  });
});

Deno.test("intake reports a refusal with xid for lifetime and unknownThread", async () => {
  await run(function*() {
    yield* receiver(function*({ kramer, output, db, exn }) {
      const stray = exn(at(0), { xid: XID, prior: PRIOR });
      assertEquals(kramer.intake(stray.envelope), { kind: "drop", reason: "unknownThread" });
      assertEquals(output.pull(), expected(stray.body, { reason: "unknownThread", xid: XID }));

      const opener = at(-HOUR);
      db.xdt.pin(XID, new Dater({ qb64: encodeDateTimeToDater(opener) }));
      const late = exn(at(0), { xid: XID, prior: PRIOR });
      assertEquals(kramer.intake(late.envelope).kind, "drop");
      assertEquals(
        output.pull(),
        expected(late.body, { reason: "lifetime", xid: XID, deadline: at(-HOUR + 300000) }),
      );
      assertEquals(output.length, 0);
    });
  });
});

Deno.test("intake reports nothing for timestamp, replay or authentication refusals", async () => {
  await run(function*() {
    yield* receiver(function*({ kramer, output, exn }) {
      assertEquals(kramer.intake(exn(at(-HOUR), { signed: false }).envelope), {
        kind: "drop",
        reason: "authentication",
      });
      assertEquals(kramer.intake(exn("not a timestamp").envelope), { kind: "drop", reason: "timestamp" });

      const fresh = exn(at(0));
      assertEquals(kramer.intake(fresh.envelope).kind, "ready");
      assertEquals(kramer.intake(fresh.envelope), { kind: "drop", reason: "replay" });
      assertEquals(output.length, 0, "the unauthenticated reasons keep only the log line");
    });
  });
});

Deno.test("intake reports nothing for a local envelope", async () => {
  await run(function*() {
    yield* receiver(function*({ kramer, output, exn }) {
      const { envelope } = exn(at(-HOUR), { local: true });
      assertEquals(kramer.intake(envelope).kind, "drop", "the local caller still sees the refusal");
      assertEquals(output.length, 0);
    });
  });
});

Deno.test("an exchange message with a stamp Dater cannot encode or a malformed exchange id is dropped before any write", async () => {
  await run(function*() {
    yield* receiver(function*({ kramer, output, db, exn }) {
      // A valid RFC3339 stamp without the fixed-width fraction would become this thread's stored opener Dater.
      const short = exn("2026-10-13T12:00:00Z", { xid: XID });
      assertEquals(kramer.intake(short.envelope), { kind: "drop", reason: "timestamp" });
      // An exchange id that is not one qualified digest is a cache key part the pruner could not split.
      const dotted = exn(at(0), { xid: `${XID}.extra` });
      assertEquals(kramer.intake(dotted.envelope), { kind: "drop", reason: "exchangeId" });
      assertEquals([...db.tmsc.getTopItemIter()].length, 0, "a refused message leaves no cache row");
      kramer.prune();
      assertEquals(output.length, 0, "both are reachable without authentication and keep only the log line");
    });
  });
});

/**
 * A receiver with the default windows that took an opener on `route` and now reads one answer to it.
 *
 * @param reply Route of the answer, dated and received `elapsedMs` after the opener.
 * @param isPruned Whether the pruner has run since: it works on its own schedule, so an answer may come before it.
 */
function* answerAfter(route: string, reply: string, elapsedMs: number, isPruned = true) {
  const hby = yield* createHabery({ name: crypto.randomUUID(), temp: true, skipConfig: true });
  try {
    let now = clock;
    const opener = hby.makeHab("opener"), answerer = hby.makeHab("answerer");
    const kramer = new Kramer(hby.db, {
      config: { enabled: true },
      requests: new Deck<ProtocolOutput>(),
      now: () => now,
    });
    const intake = (hab: typeof opener, body: SerderKERI) =>
      kramer.intake(
        new KeriDispatchEnvelope({
          serder: body,
          sigers: hab.sign(body.raw, true),
          attachmentGroups: [],
          local: false,
        }),
      );
    const opening = exchept(route, { sender: opener.pre, receiver: answerer.pre, stamp: at(0) });
    assertEquals(intake(opener, opening).kind, "ready");
    now = clock + elapsedMs;
    while (isPruned && !kramer.prune().passComplete);
    const answer = exchange(reply, {
      sender: answerer.pre,
      receiver: opener.pre,
      xid: opening.said!,
      prior: opening.said!,
      stamp: at(elapsedMs),
    });
    return intake(answerer, answer);
  } finally {
    yield* hby.close(true);
  }
}

const MINUTE = 60_000;

Deno.test("a late Admit, or any other IPEX answer, is taken for seven days after the opener", async () => {
  await run(function*() {
    const answers = [
      ["/ipex/apply", "/ipex/offer"],
      ["/ipex/apply", "/ipex/grant"],
      ["/ipex/offer", "/ipex/agree"],
      ["/ipex/grant", "/ipex/admit"],
      ["/ipex/grant", "/ipex/spurn"],
    ];
    for (const [route, reply] of answers) {
      assertEquals((yield* answerAfter(route, reply, 6 * MINUTE)).kind, "ready", `${reply} after six minutes`);
      assertEquals((yield* answerAfter(route, reply, HUMAN_WAIT_MS)).kind, "ready", `${reply} at seven days`);
    }
  });
});

Deno.test("an IPEX answer dated after seven days is dropped for its lifetime", async () => {
  await run(function*() {
    const late = HUMAN_WAIT_MS + 1;
    const refused = yield* answerAfter("/ipex/grant", "/ipex/admit", late, false);
    assertEquals(refused, { kind: "drop", reason: "lifetime", deadline: at(HUMAN_WAIT_MS) });
    // Once the opener is pruned there is no thread to join, so the same answer is dropped under another name.
    const orphaned = yield* answerAfter("/ipex/grant", "/ipex/admit", late);
    assertEquals(orphaned, { kind: "drop", reason: "unknownThread" });
  });
});

Deno.test("an exchange on another route still ends after five minutes", async () => {
  await run(function*() {
    assertEquals((yield* answerAfter("/other/ask", "/other/answer", 5 * MINUTE)).kind, "ready");
    assertEquals((yield* answerAfter("/other/ask", "/other/answer", 5 * MINUTE + 1)).kind, "drop");
  });
});
