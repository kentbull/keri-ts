/** When a queue worker and a store worker run a pass, and what they sleep on while idle. */
import { type Operation, run, sleep, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import { Poster, type PosterEvent } from "../../../../src/app/delivery/forwarding.ts";
import { type DoerPacing, doOnWrite, writesAcross } from "../../../../src/app/runtime/doing.ts";
import type { Table, WriteSource } from "../../../../src/db/core/dber.ts";
import { MemStore } from "../../../../src/db/core/memstore.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

const TOCK_MS = 10;
/** Four tocks of idle period: one tock, then thirty milliseconds asleep. */
const PACING: DoerPacing = { tockMs: TOCK_MS, sweepTocks: 100, idleTocks: 4 };

/** Let every pending microtask run. */
function* flush(): Operation<void> {
  yield* sleep(0);
}

/** Advance the manual clock one tock and let what it released run. */
function* tock(clock: ManualRuntimeClock): Operation<void> {
  clock.advance(TOCK_MS);
  yield* flush();
}

Deno.test("a queue worker arms no timer while idle, and passes over a kept item are one tock apart", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(0);
    // Only the queue and the clock are used: the pass is replaced.
    const postman = new Poster(null!, null, null, null!, clock, null);
    let passes = 0;
    postman.process = () => ({
      *[Symbol.iterator]() {
        passes++;
        postman.evts.append(postman.evts.pull()!); // the item stays queued
      },
    });
    yield* spawn(() => postman.deliverDo(TOCK_MS));
    yield* flush();
    assertEquals([passes, clock.pendingTimers], [0, 0], "an empty queue runs nothing and arms nothing");

    postman.evts.append({} as PosterEvent);
    assertEquals(passes, 0, "the worker does not run inside the producer's call");
    yield* flush();
    assertEquals(passes, 1, "an added item leads to a pass with no tock");

    for (let elapsed = 1; elapsed <= 5; elapsed++) {
      yield* flush();
      assertEquals(passes, elapsed, "no pass before the tock ends");
      yield* tock(clock);
      assertEquals(passes, elapsed + 1, "one pass per tock");
    }

    postman.evts.clear();
    yield* tock(clock);
    assertEquals([passes, clock.pendingTimers], [6, 0], "an emptied queue leaves the worker asleep");
  });
});

/** Open a memory store with one table. */
function* openStore(): Operation<{ store: MemStore; table: Table }> {
  const store = new MemStore();
  yield* store.reopen();
  return { store, table: store.openTable("t.") };
}

/** A store worker whose every pass writes to `own`, watching `source`. */
function* startStoreWorker(source: WriteSource, own: { store: MemStore; table: Table }, busy?: () => boolean) {
  const clock = new ManualRuntimeClock(0), counts = { passes: 0 };
  function* pass(): Operation<void> {
    counts.passes++;
    own.store.setVal(own.table, new Uint8Array([1]), new Uint8Array([counts.passes]));
  }
  yield* spawn(() => doOnWrite(clock, PACING, source, pass, busy));
  yield* flush();
  return { clock, counts };
}

Deno.test("a store worker's own writes do not wake it, and the idle period does", async () => {
  await run(function*() {
    const own = yield* openStore();
    const { clock, counts } = yield* startStoreWorker(own.store, own);
    assertEquals(counts.passes, 1, "a pass at start");
    for (let elapsed = 1; elapsed < 4; elapsed++) yield* tock(clock);
    assertEquals(counts.passes, 1, "its own write does not run it again");
    yield* tock(clock);
    assertEquals(counts.passes, 2, "the idle period ends after idleTocks tocks");
  });
});

Deno.test("another writer wakes a sleeping store worker at once, and one inside the tock after that tock", async () => {
  await run(function*() {
    const own = yield* openStore(), other = yield* openStore();
    const { clock, counts } = yield* startStoreWorker(writesAcross([own.store, other.store]), own);
    const write = (value: number) => other.store.setVal(other.table, new Uint8Array([2]), new Uint8Array([value]));

    write(1);
    yield* flush();
    assertEquals(counts.passes, 1, "no pass before the tock ends");
    yield* tock(clock);
    assertEquals(counts.passes, 2, "a write made during the tock is seen when it ends");

    yield* tock(clock);
    assertEquals(counts.passes, 2);
    write(2);
    assertEquals(counts.passes, 2, "the worker does not run inside the writer's call");
    yield* flush();
    assertEquals(counts.passes, 3, "a write to an idle store is picked up without waiting a tock");
  });
});

Deno.test("a busy store worker runs a pass every tock", async () => {
  await run(function*() {
    const own = yield* openStore();
    let busy = true;
    const { clock, counts } = yield* startStoreWorker(own.store, own, () => busy);
    for (let elapsed = 1; elapsed <= 3; elapsed++) {
      yield* tock(clock);
      assertEquals(counts.passes, elapsed + 1);
    }
    busy = false;
    yield* tock(clock);
    yield* tock(clock);
    assertEquals(counts.passes, 4, "no longer busy, it sleeps");
  });
});
