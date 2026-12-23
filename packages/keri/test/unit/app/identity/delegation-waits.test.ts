/**
 * How long the Anchorer waits for a delegator, across restarts, and what it sends meanwhile.
 *
 * The delegate and its delegator share one store, so an approval is learned the moment it is made. It is made after
 * the pass that looks for it, as when a mailbox brings it later. The event is a rotation, which the delegate can ask
 * for itself after a restart; an inception needs a proxy, which only its host knows.
 */
import { type Operation, run, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { DELIVERY_WAIT_MS, Poster } from "../../../../src/app/delivery/forwarding.ts";
import { Anchorer, DELEGATE_REQUEST_ROUTE } from "../../../../src/app/identity/delegating.ts";
import { eventStatus } from "../../../../src/app/identity/event-completion.ts";
import { acceptedEventReplayMessage, type Hab, type Habery } from "../../../../src/app/identity/habbing.ts";
import { LAST_ANSWER_WAIT_MS } from "../../../../src/app/runtime/human-wait.ts";
import { MemoryChangeSink } from "../../../../src/app/runtime/workflow-contract.ts";
import { Deck } from "../../../../src/core/deck.ts";
import { HUMAN_WAIT_MS } from "../../../../src/core/due.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import { dgKey } from "../../../../src/db/core/keys.ts";
import { counted, elapse, settle, temporaryHabery } from "../../../support/packet-runtime.ts";
import { waitsAreSent } from "../../../support/poster-substitution.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock, silentPeer } from "../../../support/runtime-fakes.ts";

const DAY_MS = 86_400_000;

interface World {
  hby: Habery;
  delegator: Hab;
  delegate: Hab;
  http: FakeRuntimeHttpClient;
  clock: ManualRuntimeClock;
  postman: Poster;
  changes: MemoryChangeSink;
  /** An Anchorer as a newly started process has it. */
  start(): Anchorer;
  approve(): void;
}

function* world(): Operation<World> {
  const hby = yield* temporaryHabery();
  const delegator = hby.makeHab("delegator");
  const delegate = hby.makeHab("delegate", undefined, { delpre: delegator.pre });
  const approve = () => {
    const { pre, kever } = delegate;
    delegator.interact({ data: [{ i: pre, s: kever!.sn.toString(16), d: kever!.said }] });
  };
  approve();
  delegate.rotate();
  const http = new FakeRuntimeHttpClient(), clock = new ManualRuntimeClock(Date.now());
  const postman = new Poster(hby, null, null, http, clock, null), changes = new MemoryChangeSink();
  return {
    hby,
    delegator,
    delegate,
    http,
    clock,
    postman,
    changes,
    start: () => new Anchorer(hby, postman, { enqueue() {} }, null, http, clock, changes),
    approve,
  };
}

/** Ask the delegator, with every message delivered at once. */
function* asked({ postman, delegate, start }: World): Operation<Anchorer> {
  waitsAreSent(postman);
  const anchorer = start();
  anchorer.beginLatest(delegate.pre);
  yield* anchorer.processAllOnce();
  assertEquals(anchorer.workflowStatus(delegate.pre, "1").phase, "waitingDelegatorAnchor");
  return anchorer;
}

/** Let the seven days and the last question's time run out. */
function* outwait({ clock }: World, anchorer: Anchorer): Operation<void> {
  for (const wait of [HUMAN_WAIT_MS, LAST_ANSWER_WAIT_MS]) {
    clock.advance(wait);
    yield* anchorer.processAllOnce();
  }
}

Deno.test("a delegation nobody approves ends after seven days and its last question, and reads as expired", async () => {
  await run(function*() {
    const w = yield* world(), { hby, clock, delegate } = w;
    const anchorer = yield* asked(w);
    yield* spawn(() => anchorer.delegateDo());
    anchorer.work.append({ kind: "started" });
    yield* elapse(clock, 1_000);
    const status = () => eventStatus({ db: hby.db, anchorer }, delegate.pre, 1);
    yield* elapse(clock, HUMAN_WAIT_MS - 1_000);
    yield* elapse(clock, 1_000);
    yield* elapse(clock, LAST_ANSWER_WAIT_MS - 1_001);
    assertEquals(status(), { state: "active", phase: "waitingDelegatorAnchor" });
    assertEquals(w.changes.changes, []);
    for (let second = 0; second < 2; second++) yield* elapse(clock, 1_000);
    assertEquals(status(), { state: "expired" });
    assertEquals(w.changes.changes, [{ kind: "delegation", id: `${delegate.pre}:1` }]);
    assert(hby.db.getKever(delegate.pre), "the delegate keeps its accepted event");
    yield* hby.close(true);
  });
});

Deno.test("an approval given while the wallet was closed for eight days completes the delegation", async () => {
  await run(function*() {
    const w = yield* world();
    yield* asked(w);
    w.clock.advance(8 * DAY_MS);
    const restarted = w.start();
    yield* restarted.processAllOnce(); // the first pass, before the network is read
    w.approve();
    yield* restarted.processAllOnce();
    assertEquals(restarted.complete(w.delegate.pre, 1), true);
    assertEquals(w.hby.db.wbeg.cnt(), 0, "a finished workflow leaves no begin time");
    yield* w.hby.close(true);
  });
});

Deno.test("a delegation begun again long after its event was made keeps its new time through a restart", async () => {
  await run(function*() {
    const w = yield* world();
    w.clock.advance(8 * DAY_MS);
    const first = yield* asked(w);
    yield* outwait(w, first);
    assertEquals(eventStatus({ db: w.hby.db, anchorer: first }, w.delegate.pre, 1), { state: "expired" });
    yield* asked(w);
    w.clock.advance(1_000);
    const restarted = w.start();
    yield* restarted.processAllOnce();
    w.clock.advance(LAST_ANSWER_WAIT_MS);
    yield* restarted.processAllOnce();
    assertEquals(restarted.workflowStatus(w.delegate.pre, "1").phase, "waitingDelegatorAnchor");
    yield* w.hby.close(true);
  });
});

Deno.test("a delegation of a store without begin times gets seven days from when it is found", async () => {
  await run(function*() {
    const w = yield* world();
    yield* asked(w);
    w.hby.db.wbeg.rem(dgKey(w.delegate.pre, w.delegate.kever!.said));
    w.clock.advance(30 * DAY_MS);
    const found = w.start();
    yield* found.processAllOnce();
    w.clock.advance(HUMAN_WAIT_MS - 1);
    yield* found.processAllOnce();
    w.clock.advance(1);
    yield* found.processAllOnce();
    assertEquals(found.pendingOf(w.delegate.pre).length, 1);
    w.clock.advance(LAST_ANSWER_WAIT_MS);
    yield* found.processAllOnce();
    assertEquals(found.pendingOf(w.delegate.pre), []);
    yield* w.hby.close(true);
  });
});

Deno.test("an approval that is held when the time runs out completes the delegation instead of ending it", async () => {
  await run(function*() {
    const w = yield* world();
    const anchorer = yield* asked(w);
    w.clock.advance(HUMAN_WAIT_MS);
    yield* anchorer.processAllOnce();
    w.clock.advance(LAST_ANSWER_WAIT_MS);
    w.approve();
    const [result] = yield* anchorer.processAllOnce();
    assertEquals(result.kind, "complete");
    yield* w.hby.close(true);
  });
});

Deno.test("an approved delegation is never given up while its witnesses cannot be reached", async () => {
  await run(function*() {
    const hby = yield* temporaryHabery();
    const clock = new ManualRuntimeClock(Date.now()), http = new FakeRuntimeHttpClient();
    const witness = hby.makeHab("witness", undefined, { transferable: false, toad: 0, wits: [] });
    const delegator = hby.makeHab("delegator");
    const delegate = hby.makeHab("delegate", undefined, { delpre: delegator.pre, wits: [witness.pre], toad: 1 });
    const approve = (s: string) => delegator.interact({ data: [{ i: delegate.pre, s, d: delegate.kever!.said }] });
    approve("0");
    // The delegate may ask for a rotation itself, so nothing but the approval keeps the row.
    delegate.rotate();
    approve("1");
    hby.db.dune.pin([delegate.pre, "1"], hby.db.getEvtSerder(delegate.pre, delegate.kever!.said)!);
    const anchorer = new Anchorer(
      hby,
      new Poster(hby, null, null, http, clock, null),
      { enqueue() {} },
      null,
      http,
      clock,
    );
    for (const wait of [0, HUMAN_WAIT_MS, LAST_ANSWER_WAIT_MS, DAY_MS]) {
      clock.advance(wait);
      yield* anchorer.processAllOnce();
    }
    assertEquals(anchorer.workflowStatus(delegate.pre, "1").phase, "waitingDelegatorAnchor");
    yield* hby.close(true);
  });
});

Deno.test("a request behind a long queue is sent once, and its late outcome moves the delegation on", async () => {
  await run(function*() {
    const w = yield* world(), { hby, http, clock, postman, delegator, delegate } = w;
    const dead = hby.makeHab("dead");
    for (const [hab, url] of [[delegator, "http://delegator.test/"], [dead, "http://dead.test/"]] as const) {
      hby.db.ends.pin([hab.pre, Roles.controller, hab.pre], { allowed: true });
      hby.db.locs.pin([hab.pre, Schemes.http], { url });
    }
    http.registerOrigin("http://dead.test", silentPeer);
    const requests: string[] = [];
    http.registerOrigin("http://delegator.test", async (request) => {
      const body = await request.text();
      if (body.includes(DELEGATE_REQUEST_ROUTE)) requests.push(body);
      return new Response(null, { status: 204 });
    });
    const { message } = acceptedEventReplayMessage(hby, delegate.pre, 0);
    for (let ahead = 0; ahead < 9; ahead++) {
      postman.send({ src: delegate.pre, dest: dead.pre, topic: "x", msg: message }, new Deck());
    }
    const anchorer = w.start();
    yield* spawn(() => postman.deliverDo());
    yield* spawn(() => anchorer.delegateDo());
    anchorer.beginLatest(delegate.pre);
    yield* settle();
    for (let waited = 0; waited < 4 * DELIVERY_WAIT_MS; waited += 10_000) yield* elapse(clock, 10_000);
    assertEquals(requests.length, 1);
    assertEquals(anchorer.workflowStatus(delegate.pre, "1").phase, "waitingDelegatorAnchor");
    yield* hby.close(true);
  });
});

Deno.test("the outcome of a late request wakes the Anchorer once, and is read when the delegate can sign again", async () => {
  await run(function*() {
    // No delivery worker runs, so the request stays queued until the test answers it.
    const { hby, delegate, clock, postman, start } = yield* world();
    const anchorer = start();
    yield* spawn(() => anchorer.delegateDo());
    anchorer.beginLatest(delegate.pre);
    anchorer.work.append({ kind: "started" });
    yield* settle();
    yield* elapse(clock, DELIVERY_WAIT_MS);
    const canSign = delegate.canSign.bind(delegate);
    delegate.canSign = () => false;
    const passes = counted(anchorer, "processAllOnce");
    const [request] = postman.evts.toArray();
    request.outcomes!.append({ kin: "sent", evt: request, deliveries: ["http://delegator.test/"] });
    yield* settle();
    assertEquals(passes(), 1, "an outcome nobody can use yet starts no second pass");
    delegate.canSign = canSign;
    anchorer.work.append({ kind: "signerHeld", pubs: [] });
    yield* settle();
    assertEquals(postman.evts.length, 2, "the request counts as delivered, so the event follows it");
    yield* hby.close(true);
  });
});

Deno.test("an unapproved inception waits for its host to name a proxy, and a locked delegate for its signer", async () => {
  await run(function*() {
    const w = yield* world(), { hby, delegator, delegate, clock } = w;
    const other = hby.makeHab("other", undefined, { delpre: delegator.pre });
    waitsAreSent(w.postman);
    const first = w.start();
    first.beginLatest(other.pre, 0, { communicationHab: delegator });
    first.beginLatest(delegate.pre);
    yield* first.processAllOnce();
    const restarted = w.start();
    const canSign = delegate.canSign.bind(delegate);
    delegate.canSign = () => false;
    yield* outwait(w, restarted);
    clock.advance(DAY_MS);
    yield* restarted.processAllOnce();
    assertEquals([restarted.pendingOf(other.pre).length, restarted.pendingOf(delegate.pre).length], [1, 1]);
    delegate.canSign = canSign;
    yield* restarted.processAllOnce();
    clock.advance(LAST_ANSWER_WAIT_MS);
    yield* restarted.processAllOnce();
    assertEquals([restarted.pendingOf(other.pre).length, restarted.pendingOf(delegate.pre).length], [1, 0]);
    yield* hby.close(true);
  });
});
