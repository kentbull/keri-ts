/** The mailbox poller between packets: which endpoints it starts and stops, and that an idle one holds no timer. */
import { type Operation, run, spawn } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import { Hab } from "../../../../src/app/identity/habbing.ts";
import { MailboxPoller } from "../../../../src/app/mailbox/mailbox-poller.ts";
import { Roles } from "../../../../src/core/roles.ts";
import { Schemes } from "../../../../src/core/schemes.ts";
import {
  composeRuntime,
  counted,
  elapse,
  keylessReply,
  type PacketRuntime,
  routeFacts,
  tocks,
} from "../../../support/packet-runtime.ts";
import { FakeRuntimeHttpClient } from "../../../support/runtime-fakes.ts";

/** Long past every retry of a poll. */
const HOUR_MS = 60 * 60 * 1000;

/** A runtime whose poller alone runs, with every committed fact routed. */
function* polling(scene: PacketRuntime): Operation<void> {
  yield* routeFacts(scene.runtime);
  yield* spawn(() => scene.runtime.mailboxPoller.pollDo(() => {}));
  yield* tocks(scene.clock);
}

/** A mailbox `name` of `hab`: replies that move it and grant or cut its role, and the requests its URLs got. */
function mailboxOf({ hby, runtime, clock }: PacketRuntime, hab: Hab, name = "mailbox") {
  const host = hby.makeHab(name), http = runtime.http as FakeRuntimeHttpClient;
  function* accept(message: Uint8Array): Operation<void> {
    yield* runtime.reactor.processBytes(message);
    yield* tocks(clock);
  }
  return {
    at: (url: string) => accept(host.makeLocScheme(url, host.pre, Schemes.http)),
    allow: (allowed: boolean) => accept(hab.makeEndRole(host.pre, Roles.mailbox, allowed)),
    polls: (url: string) => http.requests.filter((request) => request.url === url).length,
  };
}

/** A local group of `member` and one more identifier, which either can sign for. */
function groupOf({ hby }: PacketRuntime, member: Hab): Hab {
  const members = [member.pre, hby.makeHab("other").pre], terms = { isith: "1", nsith: "1", toad: 0 };
  return hby.makeGroupHab("group", member, members, undefined, undefined, terms).hab;
}

Deno.test("a poller with nothing to poll arms no timer", async () => {
  await run(function*() {
    const scene = yield* composeRuntime(), { hby, runtime, clock } = scene;
    const { keyless } = keylessReply(hby);
    // One subject whose signer is not held, at a mailbox that would refuse every poll.
    hby.db.locs.pin(["EMailbox", Schemes.http], { url: "http://mailbox.test/" });
    hby.db.ends.pin([keyless.pre, Roles.mailbox, "EMailbox"], { allowed: true });
    runtime.mailboxPoller.registerTopic("/challenge");
    yield* polling(scene);
    const selections = counted(runtime.mailboxPoller, "wantedPolls");
    clock.advance(HOUR_MS);
    yield* tocks(clock);
    assertEquals([clock.pendingTimers, selections()], [0, 0]);
    assertEquals((runtime.http as FakeRuntimeHttpClient).requests.length, 0);
  });
});

Deno.test("the first topic registered after the poller started starts its workers", async () => {
  await run(function*() {
    const scene = yield* composeRuntime(), hab = scene.hby.makeHab("subject"), mailbox = mailboxOf(scene, hab);
    yield* mailbox.at("http://mailbox.test/");
    yield* mailbox.allow(true);
    scene.runtime.mailboxDirector.setTopics([]);
    yield* polling(scene);
    assertEquals([mailbox.polls("http://mailbox.test/"), scene.clock.pendingTimers], [0, 0]);
    scene.runtime.mailboxPoller.registerTopic("/challenge");
    yield* tocks(scene.clock);
    assert(mailbox.polls("http://mailbox.test/") > 0);
  });
});

Deno.test("a mailbox role starts its worker and its cut stops it", async () => {
  await run(function*() {
    const scene = yield* composeRuntime(), { clock } = scene, url = "http://mailbox.test/";
    const mailbox = mailboxOf(scene, scene.hby.makeHab("subject"));
    scene.runtime.mailboxPoller.registerTopic("/challenge");
    yield* polling(scene);
    yield* mailbox.at(url);
    assertEquals(mailbox.polls(url), 0);
    yield* mailbox.allow(true);
    const polled = mailbox.polls(url);
    assert(polled > 0 && clock.pendingTimers > 0, "it is polled, and the refusal is retried at a set time");
    yield* mailbox.allow(false);
    assertEquals(clock.pendingTimers, 0);
    yield* elapse(clock, HOUR_MS);
    assertEquals(mailbox.polls(url), polled);
  });
});

Deno.test("a mailbox that moves is polled at its new address only", async () => {
  await run(function*() {
    const scene = yield* composeRuntime(), [from, to] = ["http://old.test/", "http://new.test/"];
    const mailbox = mailboxOf(scene, scene.hby.makeHab("subject"));
    scene.runtime.mailboxPoller.registerTopic("/challenge");
    yield* polling(scene);
    yield* mailbox.at(from);
    yield* mailbox.allow(true);
    const before = mailbox.polls(from);
    assert(before > 0);
    // Replies about one endpoint supersede by date, to the microsecond.
    yield* mailbox.at(to);
    assert(mailbox.polls(to) > 0);
    yield* elapse(scene.clock, HOUR_MS);
    assertEquals(mailbox.polls(from), before);
  });
});

Deno.test("retiring an identifier stops its worker; the other's goes on", async () => {
  await run(function*() {
    const scene = yield* composeRuntime(), { hby, clock } = scene;
    const [kept, retired] = ["kept", "retired"].map((name) => {
      const hab = hby.makeHab(name), url = `http://${name}.test/`;
      hby.db.locs.pin([`E${name}`, Schemes.http], { url });
      hby.db.ends.pin([hab.pre, Roles.mailbox, `E${name}`], { allowed: true });
      return hab;
    });
    const polls = (hab: Hab) =>
      (scene.runtime.http as FakeRuntimeHttpClient).requests.filter(({ url }) => url === `http://${hab.name}.test/`)
        .length;
    scene.runtime.mailboxPoller.registerTopic("/challenge");
    yield* polling(scene);
    const [before, others] = [polls(retired), polls(kept)];
    assert(before > 0 && others > 0);
    hby.retireHab(retired.pre);
    yield* tocks(clock);
    yield* elapse(clock, HOUR_MS);
    assertEquals(polls(retired), before);
    assert(polls(kept) > others);
  });
});

for (const subject of ["its own", "its group's"]) {
  Deno.test(`an identifier removed and joined again in one batch signs the polls of ${subject} mail as its new habitat`, async () => {
    await run(function*() {
      const scene = yield* composeRuntime(), { hby, runtime, clock } = scene, first = hby.makeHab("subject");
      hby.db.locs.pin(["EMailbox", Schemes.http], { url: "http://mailbox.test/" });
      const polled = subject === "its own" ? first : groupOf(scene, first);
      hby.db.ends.pin([polled.pre, Roles.mailbox, "EMailbox"], { allowed: true });
      runtime.mailboxPoller.registerTopic("/challenge");
      yield* polling(scene);
      const byFirst = counted(first, "query");
      yield* elapse(clock, HOUR_MS);
      const before = byFirst();
      assert(before > 0);
      const { db, ks, mgr, cf, rtr, rvy, kevery } = hby;
      const second = new Hab(first.name, db, ks, mgr, cf, rtr, rvy, kevery, undefined, first.pre);
      const bySecond = counted(second, "query");
      hby.habs.delete(first.pre);
      runtime.mailboxPoller.work.append({ kind: "habitat", pre: first.pre });
      hby.habs.set(second.pre, second);
      runtime.mailboxPoller.work.append({ kind: "habitat", pre: second.pre });
      yield* tocks(clock);
      yield* elapse(clock, HOUR_MS);
      assertEquals(byFirst(), before, "the removed habitat asks for nothing more");
      assert(bySecond() > 0, "the new one does");
    });
  });
}

Deno.test("a member's key event leaves the worker of its group in place, and a waiting one looks at its signer again", async () => {
  await run(function*() {
    const scene = yield* composeRuntime(), { hby, runtime, clock } = scene, url = "http://group.test/";
    const member = hby.makeHab("member"), group = groupOf(scene, member);
    hby.db.locs.pin(["EMailbox", Schemes.http], { url });
    hby.db.ends.pin([group.pre, Roles.mailbox, "EMailbox"], { allowed: true });
    const canSign = member.canSign.bind(member);
    let isKnown = false;
    member.canSign = () => isKnown && canSign();
    runtime.mailboxPoller.registerTopic("/challenge");
    yield* polling(scene);
    const polls = () =>
      (runtime.http as FakeRuntimeHttpClient).requests.filter((request) => request.url === url).length;
    assertEquals(polls(), 0, "the member cannot sign yet");
    isKnown = true;
    member.interact();
    yield* tocks(clock);
    assert(polls() > 0);
  });
});

Deno.test("a mailbox that goes silent inside its refusal is polled again", async () => {
  await run(function*() {
    const scene = yield* composeRuntime(), { clock } = scene, url = "http://mailbox.test/";
    const mailbox = mailboxOf(scene, scene.hby.makeHab("subject"));
    const unfinished = () => new ReadableStream<Uint8Array>({ start: (body) => body.enqueue(new Uint8Array([0x7b])) });
    const http = scene.runtime.http as FakeRuntimeHttpClient;
    http.registerOrigin(url, () => new Response(unfinished(), { status: 503 }));
    scene.runtime.mailboxPoller.registerTopic("/challenge");
    yield* polling(scene);
    yield* mailbox.at(url);
    yield* mailbox.allow(true);
    assertEquals(mailbox.polls(url), 1);
    yield* elapse(clock, scene.runtime.mailboxPoller.timeoutPolicy.requestOpenTimeoutMs);
    yield* elapse(clock, MailboxPoller.RefusalBackoff.initialMs);
    yield* tocks(clock);
    assertEquals(mailbox.polls(url), 2);
  });
});
