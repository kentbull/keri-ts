import { call, type Operation, run, spawn } from "effection";
import { assertEquals } from "jsr:@std/assert";
import type { RuntimeClock } from "../../../../src/app/runtime/runtime-clock.ts";
import { mark, untilChanged } from "../../../../src/app/runtime/waking.ts";
import { Pulse } from "../../../../src/core/pulse.ts";
import { ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

/** A manual clock that reports how many timers are still pending. */
function watchedClock() {
  const manual = new ManualRuntimeClock();
  const pending = new Set<unknown>();
  const clock: RuntimeClock = {
    now: () => manual.now(),
    setTimeout: (callback, ms) => {
      const timer = manual.setTimeout(() => {
        pending.delete(timer);
        callback();
      }, ms);
      pending.add(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      pending.delete(timer);
      manual.clearTimeout(timer);
    },
  };
  return { clock, manual, pending: () => pending.size };
}

/** A pulse that reports how many of its sleepers have not been cancelled. */
class WatchedPulse extends Pulse {
  sleeping = 0;

  override sleep(resume: () => void): () => void {
    this.sleeping++;
    const cancel = super.sleep(resume);
    return () => {
      this.sleeping--;
      cancel();
    };
  }
}

/** Let the microtasks a beat queued resume their operations. */
const flush = (): Operation<void> => call(() => Promise.resolve());

/** Spawn one wait and report whether it has returned. */
function* waiting(wait: () => Operation<void>) {
  const state = { woke: false };
  const task = yield* spawn(function*() {
    yield* wait();
    state.woke = true;
  });
  return { task, state };
}

Deno.test("untilChanged returns at once when a source beat during the caller's work", async () => {
  await run(function*() {
    const { clock, pending } = watchedClock();
    const source = new WatchedPulse();
    const seen = mark([source]);
    source.beat();
    const { state } = yield* waiting(() => untilChanged(clock, [source], seen, 1000));
    assertEquals([state.woke, source.sleeping, pending()], [true, 0, 0]);
  });
});

Deno.test("untilChanged sets no timer without a deadline and wakes on a beat of any source", async () => {
  await run(function*() {
    const { clock, pending } = watchedClock();
    const sources = [new WatchedPulse(), new WatchedPulse()];
    const { state } = yield* waiting(() => untilChanged(clock, sources, mark(sources)));
    assertEquals([state.woke, sources[0].sleeping, sources[1].sleeping, pending()], [false, 1, 1, 0]);

    sources[1].beat();
    yield* flush();
    assertEquals([state.woke, sources[0].sleeping, sources[1].sleeping], [true, 0, 0]);
  });
});

Deno.test("untilChanged wakes when its deadline passes", async () => {
  await run(function*() {
    const { clock, manual, pending } = watchedClock();
    const source = new WatchedPulse();
    const { state } = yield* waiting(() => untilChanged(clock, [source], mark([source]), 500));
    manual.advance(499);
    yield* flush();
    assertEquals([state.woke, pending()], [false, 1]);

    manual.advance(1);
    yield* flush();
    assertEquals([state.woke, source.sleeping, pending()], [true, 0, 0]);
  });
});

Deno.test("untilChanged leaves no sleeper and no timer when halted", async () => {
  await run(function*() {
    const { clock, pending } = watchedClock();
    const source = new WatchedPulse();
    const { task, state } = yield* waiting(() => untilChanged(clock, [source], mark([source]), 500));
    yield* task.halt();
    assertEquals([state.woke, source.sleeping, pending()], [false, 0, 0]);
  });
});
