import { type Operation, run, spawn, type Task } from "effection";
import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import { postKelToMailbox } from "../../../../src/app/mailbox/kel-publishing.ts";
import { NETWORK_ATTEMPT_LIMIT_MS, uploadAllowanceMs, withinAttempt } from "../../../../src/app/transport/attempt.ts";
import { TransportError } from "../../../../src/app/transport/transport-error.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import { elapse, failureOf, settle, temporaryHabery } from "../../../support/packet-runtime.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock, silentPeer, slowBody } from "../../../support/runtime-fakes.ts";

const URL = "http://peer.test/";

/** A clock, and a client whose one peer answers with `handler`. */
function peer(handler: (request: Request) => Response | Promise<Response>) {
  const clock = new ManualRuntimeClock(), http = new FakeRuntimeHttpClient();
  http.registerOrigin(URL, handler);
  return { clock, http };
}

/** Run `operation` beside the test and note when it ends. */
function* observed<T>(operation: () => Operation<T>): Operation<{ task: Task<T>; ended: boolean }> {
  const state = { ended: false } as { task: Task<T>; ended: boolean };
  state.task = yield* spawn(function*() {
    const value = yield* operation();
    state.ended = true;
    return value;
  });
  yield* settle();
  return state;
}

Deno.test("an attempt that answers in time returns its value and leaves no timer", async () => {
  await run(function*() {
    const { clock, http } = peer(() => new Response("answer"));
    const response = yield* withinAttempt(clock, http, (limited) => limited.request(URL));
    assertEquals([new TextDecoder().decode(response.body), clock.pendingTimers], ["answer", 0]);
  });
});

Deno.test("a silent peer's attempt ends at the limit as a network failure", async () => {
  await run(function*() {
    let aborted = false;
    const { clock, http } = peer((request) => {
      request.signal.addEventListener("abort", () => aborted = true);
      return silentPeer(request);
    });
    const attempt = yield* observed(() =>
      failureOf(() => withinAttempt(clock, http, (limited) => limited.request(URL)))
    );
    yield* elapse(clock, NETWORK_ATTEMPT_LIMIT_MS - 1);
    assertEquals([attempt.ended, aborted], [false, false]);
    yield* elapse(clock, 1);
    assert((yield* attempt.task) instanceof TransportError);
    assertEquals([aborted, clock.pendingTimers], [true, 0]);
  });
});

Deno.test("an answer that keeps arriving is read to its end, however long it takes", async () => {
  await run(function*() {
    const sent = crypto.getRandomValues(new Uint8Array(60_000));
    const { clock, http } = peer(() => new Response(slowBody(clock, sent, { chunkSize: 1_000, everyMs: 5_000 })));
    const attempt = yield* observed(() => withinAttempt(clock, http, (limited) => limited.request(URL)));
    for (let chunk = 0; chunk < 60; chunk++) yield* elapse(clock, 5_000);
    assertEquals((yield* attempt.task).body, sent, "five minutes in all, never five seconds without a chunk");
  });
});

Deno.test("an answer that stops ends the attempt thirty seconds after its last chunk", async () => {
  await run(function*() {
    const body = { chunkSize: 1_000, everyMs: 5_000, stopAfter: 3 };
    const { clock, http } = peer(() => new Response(slowBody(clock, new Uint8Array(60_000), body)));
    const attempt = yield* observed(() =>
      failureOf(() => withinAttempt(clock, http, (limited) => limited.request(URL)))
    );
    for (let chunk = 0; chunk < 3; chunk++) yield* elapse(clock, 5_000);
    yield* elapse(clock, NETWORK_ATTEMPT_LIMIT_MS - 1);
    assertEquals(attempt.ended, false);
    yield* elapse(clock, 1);
    assert((yield* attempt.task) instanceof TransportError);
  });
});

Deno.test("a request body adds its own upload time to the wait for an answer", async () => {
  await run(function*() {
    const { clock, http } = peer(silentPeer);
    const body = new Uint8Array(800_000);
    const attempt = yield* observed(() =>
      failureOf(() => withinAttempt(clock, http, (limited) => limited.request(URL, { method: "POST", body })))
    );
    assertEquals(uploadAllowanceMs(body.length), 100_000, "64 kbit/s");
    yield* elapse(clock, NETWORK_ATTEMPT_LIMIT_MS + 100_000 - 1);
    assertEquals(attempt.ended, false);
    yield* elapse(clock, 1);
    assert((yield* attempt.task) instanceof TransportError);
  });
});

Deno.test("posting a key event log to a mailbox waits for its upload too", async () => {
  await run(function*() {
    const hby = yield* temporaryHabery();
    const hab = hby.makeHab("controller");
    let size = 0;
    const { clock, http } = peer(async (request) => {
      size = (await request.clone().arrayBuffer()).byteLength;
      return await silentPeer(request);
    });
    const post = yield* observed(() => postKelToMailbox({ hby, http, clock }, hab.pre, { eid: hab.pre, url: URL }));
    yield* elapse(clock, 10_000 + uploadAllowanceMs(size) - 1);
    assertEquals([size > 0, post.ended], [true, false]);
    yield* elapse(clock, 1);
    assertEquals((yield* post.task).outcome, "failed");
    yield* hby.close(true);
  });
});

Deno.test("a fault inside an attempt is not turned into a network failure", async () => {
  const { clock, http } = peer(() => new Response());
  await assertRejects(
    () =>
      run(() =>
        withinAttempt(clock, http, function*() {
          throw new ValidationError("fault");
        })
      ),
    ValidationError,
    "fault",
  );
});
