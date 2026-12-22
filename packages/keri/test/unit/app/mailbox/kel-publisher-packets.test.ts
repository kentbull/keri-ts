/** The KEL publisher's loop: which packets make it post, and that an entry nothing can move arms no timer. */
import { type Operation, run, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import type { Hab } from "../../../../src/app/identity/habbing.ts";
import { KEL_PUBLISH_BUDGET_MS, KelPublisher, kelPublisherDo } from "../../../../src/app/mailbox/kel-publisher.ts";
import { pinKelPublished } from "../../../../src/app/mailbox/kel-publishing.ts";
import type { PacketPort } from "../../../../src/core/packets.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { counted, routeStores, temporaryHabery, tocks } from "../../../support/packet-runtime.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

/** A publisher loop over a fresh store whose committed facts all reach it, as in a runtime. */
function* publishing() {
  const hby = yield* temporaryHabery(), clock = new ManualRuntimeClock(Date.now()), http = new FakeRuntimeHttpClient();
  const publisher = new KelPublisher({ hby, http, clock });
  const passes = counted(publisher, "processOnce"), posts: string[] = [], input: PacketPort<never>[] = [publisher.work];
  yield* routeStores([hby.db.facts, hby.mgr.facts], {
    kel: input,
    receipt: input,
    location: input,
    endRole: input,
    anchored: input,
    habitat: input,
  });
  const answers: Record<string, number> = {};
  return {
    hby,
    clock,
    publisher,
    passes,
    posts,
    answers,
    /** Give `hab` a mailbox `eid` in accepted state, with a URL unless told otherwise. */
    mailbox(hab: Hab, eid: string, located = true) {
      hby.db.ends.pin([hab.pre, "mailbox", eid], { allowed: true });
      if (located) hby.db.locs.pin([eid, Schemes.http], { url: `http://${eid.toLowerCase()}.test/` });
      http.registerOrigin(`http://${eid.toLowerCase()}.test/`, () => {
        posts.push(eid);
        return new Response(null, { status: answers[eid] ?? 204 });
      });
    },
    *start(): Operation<void> {
      yield* spawn(() => kelPublisherDo(publisher, clock));
      yield* settle(clock);
    },
  };
}

/** Let the loop answer what is queued: three of its tocks, below every retry delay. */
function* settle(clock: ManualRuntimeClock): Operation<void> {
  yield* tocks(clock, 28);
}

/** Let `alpha` answer 500 until the publisher has given up. */
function* giveUp(world: ReturnType<typeof publishing> extends Operation<infer W> ? W : never): Operation<void> {
  while (world.publisher.status().entries.some(({ state }) => state === "pending")) {
    world.clock.advance(60_000);
    yield* settle(world.clock);
  }
  assertEquals(world.publisher.status().entries.map(({ state }) => state), ["timed-out"]);
}

Deno.test("a publication that was given up arms no timer and is not looked at again until something re-arms it", async () => {
  await run(function*() {
    const world = yield* publishing(), { hby, clock, posts, passes, answers } = world;
    const hab = hby.makeHab("wallet"), other = hby.makeHab("other");
    answers.alpha = 500;
    world.mailbox(hab, "alpha");
    yield* world.start();
    yield* giveUp(world);
    assertEquals(clock.pendingTimers, 0);
    const [attempts, looks] = [posts.length, passes()];
    clock.advance(10 * KEL_PUBLISH_BUDGET_MS);
    yield* settle(clock);
    assertEquals([posts.length, passes()], [attempts, looks], "time alone moves nothing");
    // An unrelated identifier's event runs a pass and does not try this one.
    other.rotate();
    yield* settle(clock);
    assertEquals([posts.length, clock.pendingTimers], [attempts, 0]);
    // Its own next event starts a new budget.
    answers.alpha = 204;
    hab.rotate();
    yield* settle(clock);
    assertEquals(posts.length, attempts + 1);
    assertEquals(hby.db.kpub.get([hab.pre, "alpha"])?.d, hab.kever!.lastEst.d);
    yield* hby.close(true);
  });
});

Deno.test("a group's publication that was given up is tried again when the member that signs its polls rotates", async () => {
  await run(function*() {
    const world = yield* publishing(), { hby, clock, posts, answers } = world;
    const [alice, bob] = ["alice", "bob"].map((name) => hby.makeHab(name));
    const { hab: group } = hby.makeGroupHab("team", alice, [alice.pre, bob.pre], undefined, undefined, {
      isith: "2",
      nsith: "2",
      toad: 0,
    });
    answers.alpha = 500;
    world.mailbox(group, "alpha");
    yield* world.start();
    yield* giveUp(world);
    answers.alpha = 204;
    const attempts = posts.length;
    alice.rotate();
    yield* settle(clock);
    assertEquals(posts.length, attempts + 1, "the group's own event is the same, its member's is not");
    assertEquals(hby.db.kpub.get([group.pre, "alpha"])?.m, alice.kever!.lastEst.d);
    yield* hby.close(true);
  });
});

Deno.test("a mailbox that takes the KEL and goes on answering 403 is given up on after the budget", async () => {
  await run(function*() {
    const world = yield* publishing(), { hby, clock, posts, publisher } = world, hab = hby.makeHab("wallet");
    world.mailbox(hab, "alpha");
    yield* world.start();
    /** What the poller reports after a poll of `alpha`. */
    function* polled(outcome: "served" | "unauthorized"): Operation<void> {
      publisher.work.append({ kind: "polled", outcome, pre: hab.pre, mailbox: "alpha" });
      yield* tocks(clock, 9);
    }
    /** Answer 403 every 30 s, as the poller's back-off has it, for a little over the budget; how many posts that caused. */
    function* refused(): Operation<number> {
      const before = posts.length;
      for (let elapsed = 0; elapsed <= KEL_PUBLISH_BUDGET_MS; elapsed += 30_000) {
        yield* polled("unauthorized");
        clock.advance(30_000);
      }
      return posts.length - before;
    }
    // At 0 s, 30 s ... 270 s; the loop's own tocks put the eleventh 403 past the 300 s budget.
    assertEquals(yield* refused(), 10);
    const [entry] = publisher.statusOf(hab.pre);
    assertEquals([entry.state, entry.lastFailure], ["timed-out", "HTTP 403 to the owner's polls"]);
    const failed = hby.db.kpub.get([hab.pre, "alpha"])?.failed;
    assertEquals(failed?.d, hab.kever!.lastEst.d);
    clock.advance(30_000);
    yield* polled("unauthorized");
    assertEquals(hby.db.kpub.get([hab.pre, "alpha"])?.failed, failed, "it was given up once");
    assertEquals(clock.pendingTimers, 0);
    // The mailbox is back, so a later 403 is the first of a new refusal.
    yield* polled("served");
    assertEquals(yield* refused(), 10);
    // So is one about an event it was not refusing before.
    hab.rotate();
    yield* settle(clock);
    assertEquals(yield* refused(), 10);
    // And one after its role, its address or the identifier was announced again, or the owner asked.
    const reasons = [
      () => hby.db.facts.send({ kind: "endRole", cid: hab.pre }),
      () => hby.db.facts.send({ kind: "location", eid: "alpha" }),
      () => hby.db.facts.send({ kind: "habitat", pre: hab.pre }),
      () => publisher.prompt(hab.pre),
    ];
    for (const announce of reasons) {
      announce();
      yield* settle(clock);
      assertEquals(yield* refused(), 10, `${announce}`);
    }
    yield* hby.close(true);
  });
});

Deno.test("a witness that answers polls with 403 gets no posts and no record", async () => {
  await run(function*() {
    const world = yield* publishing(), { hby, clock, posts, publisher } = world, hab = hby.makeHab("wallet");
    yield* world.start();
    for (let poll = 0; poll < 2; poll++) {
      publisher.work.append({ kind: "polled", outcome: "unauthorized", pre: hab.pre, mailbox: "witness" });
      yield* settle(clock);
      clock.advance(KEL_PUBLISH_BUDGET_MS);
    }
    assertEquals([posts, hby.db.kpub.get([hab.pre, "witness"])], [[], null]);
    yield* hby.close(true);
  });
});

Deno.test("a mailbox that was away past the budget and comes back without the KEL is told it on its first 403", async () => {
  await run(function*() {
    const world = yield* publishing(), { hby, clock, posts, answers, publisher } = world, hab = hby.makeHab("wallet");
    answers.alpha = 500;
    world.mailbox(hab, "alpha");
    yield* world.start();
    yield* giveUp(world);
    const attempts = posts.length;
    answers.alpha = 204;
    clock.advance(KEL_PUBLISH_BUDGET_MS);
    publisher.work.append({ kind: "polled", outcome: "unauthorized", pre: hab.pre, mailbox: "alpha" });
    yield* settle(clock);
    assertEquals([posts.length, publisher.statusOf(hab.pre)[0].state], [attempts + 1, "published"]);
    yield* hby.close(true);
  });
});

Deno.test("every post a store owes goes out from one look, a few per pass", async () => {
  await run(function*() {
    const world = yield* publishing(), { hby, clock, posts, passes } = world;
    const hab = hby.makeHab("wallet"), eids = ["one", "two", "three", "four", "five", "six"];
    for (const eid of eids) world.mailbox(hab, eid);
    yield* world.start();
    assertEquals([...posts].sort(), [...eids].sort());
    assertEquals([passes(), clock.pendingTimers], [2, 0], "the second pass sends what the first one's cap left");
    yield* hby.close(true);
  });
});

Deno.test("a mailbox with no URL arms no timer", async () => {
  await run(function*() {
    const world = yield* publishing(), { hby, clock, posts } = world;
    world.mailbox(hby.makeHab("wallet"), "alpha", false);
    yield* world.start();
    assertEquals([posts.length, clock.pendingTimers], [0, 0]);
    yield* hby.close(true);
  });
});

Deno.test("a mailbox role that is cut and granted again is told the KEL again", async () => {
  await run(function*() {
    const world = yield* publishing(), { hby, clock, posts } = world;
    const hab = hby.makeHab("wallet");
    world.mailbox(hab, "alpha");
    yield* world.start();
    assertEquals(posts.length, 1);
    for (const allowed of [false, true]) {
      hby.db.ends.pin([hab.pre, "mailbox", "alpha"], { allowed });
      hby.db.facts.send({ kind: "endRole", cid: hab.pre });
      yield* settle(clock);
      assertEquals(hby.db.kpub.get([hab.pre, "alpha"]) !== null, allowed, "a cut role keeps no record");
    }
    assertEquals(posts.length, 2);
    yield* hby.close(true);
  });
});

Deno.test("a mailbox that was given the KEL by a mailbox request is not told it a second time", async () => {
  await run(function*() {
    const world = yield* publishing(), { hby, clock, posts } = world;
    const hab = hby.makeHab("wallet");
    yield* world.start();
    world.mailbox(hab, "alpha");
    pinKelPublished(hby.db, hab.pre, "alpha", { d: hab.kever!.lastEst.d }, clock);
    hby.db.facts.send({ kind: "endRole", cid: hab.pre });
    yield* settle(clock);
    assertEquals(posts, []);
    yield* hby.close(true);
  });
});

Deno.test("a read-only store's publisher takes its packets and keeps none", async () => {
  await run(function*() {
    const world = yield* publishing(), { hby, publisher, posts, clock } = world;
    world.mailbox(hby.makeHab("wallet"), "alpha");
    Object.defineProperty(hby, "readonly", { value: true });
    yield* world.start();
    for (let n = 0; n < 1_000; n++) publisher.work.append({ kind: "prompted", pre: `E${n}` });
    yield* settle(clock);
    assertEquals([posts.length, clock.pendingTimers], [0, 0]);
    assertEquals(publisher.work.append({ kind: "prompted", pre: "ELast" }), 1, "it is the only packet waiting");
    yield* hby.close(true);
  });
});
