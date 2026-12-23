/** The one worker that answers waits on stored state: what makes it look, and every way a wait ends. */
import { type Operation, run, spawn, type Task } from "effection";
import { assert, assertEquals } from "jsr:@std/assert";
import type { UnblindingOperations } from "../../../../src/app/ipex/unblinding-workflow.ts";
import { createAgentRuntime, factWiring } from "../../../../src/app/runtime/agent-runtime.ts";
import { ResultWatcher } from "../../../../src/app/runtime/result-watcher.ts";
import { WATCH_RULES } from "../../../../src/app/runtime/result-watches.ts";
import { ValidationError } from "../../../../src/core/errors.ts";
import { consoleLogger } from "../../../../src/core/logger.ts";
import type { Baser } from "../../../../src/db/basing.ts";
import { elapse, failureOf, settle, temporaryHabery, watching } from "../../../support/packet-runtime.ts";
import { FakeRuntimeHttpClient, ManualRuntimeClock } from "../../../support/runtime-fakes.ts";

/** Key states held in memory, counting how often each identifier is looked at. */
class KeyStates {
  readonly looks: Record<string, number> = {};
  readonly refused = new Set<string>();
  private readonly sns: Record<string, number> = {};
  /** The one read a `keySequence` watch makes. */
  readonly db = { getKever: (pre: string) => this.look(pre) } as unknown as Baser;

  /** Store an event of `pre` and say so. */
  accept(results: ResultWatcher, pre: string, sn: number): void {
    this.store(pre, sn);
    results.work.append({ kind: "kel", pre, said: `${pre}:${sn}` });
  }

  /** Store an event of `pre` without a fact, as a store that forgets to send one does. */
  store(pre: string, sn: number): void {
    this.sns[pre] = sn;
  }

  private look(pre: string): { sn: number } | null {
    this.looks[pre] = (this.looks[pre] ?? 0) + 1;
    if (this.refused.has(pre)) throw new ValidationError("The key state cannot be read.");
    return pre in this.sns ? { sn: this.sns[pre] } : null;
  }

  watch(pre: string, sn: number) {
    return { kind: "keySequence", db: this.db, pre, sn } as const;
  }
}

/** A wait running beside the test, and its answer once it has one. */
function* waiting<T>(wait: () => Operation<T>): Operation<{ answers: T[]; task: Task<void> }> {
  const answers: T[] = [];
  const task = yield* spawn(function*() {
    answers.push(yield* wait());
  });
  yield* settle();
  return { answers, task };
}

Deno.test("a fact makes the watcher look only at the watches it names", async () => {
  await run(function*() {
    const states = new KeyStates(), results = yield* watching([], new ManualRuntimeClock());
    const first = yield* waiting(() => results.wait(states.watch("EFirst", 1), 1_000));
    const second = yield* waiting(() => results.wait(states.watch("ESecond", 0), 1_000));
    const before = { ...states.looks };

    states.accept(results, "EFirst", 0);
    yield* settle();
    assertEquals(states.looks, { EFirst: before.EFirst + 1, ESecond: before.ESecond });
    assertEquals([first.answers.length, results.pending], [0, 2], "not far enough yet");

    states.accept(results, "EFirst", 1);
    yield* settle();
    assertEquals(first.answers, [{ outcome: "settled", status: 1 }]);
    assertEquals([second.answers.length, results.pending], [0, 1]);

    results.work.append({ kind: "exn", said: "EFirst" });
    yield* settle();
    assertEquals(states.looks.ESecond, before.ESecond, "a kind the watch does not list is not a reason to look");
  });
});

Deno.test("a wait ends with a timed-out result exactly at its deadline", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(), states = new KeyStates(), results = yield* watching([], clock);
    const { answers } = yield* waiting(() => results.wait(states.watch("EPre", 0), 1_000));
    const looks = states.looks.EPre;
    yield* elapse(clock, 999);
    assertEquals([answers.length, states.looks.EPre], [0, looks], "nothing is looked at before the deadline");
    yield* elapse(clock, 1);
    assertEquals(answers, [{ outcome: "timed-out", status: null, timeoutMs: 1_000 }]);
    assertEquals([results.pending, clock.pendingTimers], [0, 0]);
  });
});

Deno.test("a host that runs no workers still gets its timed-out result", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(), states = new KeyStates(), results = new ResultWatcher(clock);
    const { answers } = yield* waiting(() => results.wait(states.watch("EPre", 0), 1_000));
    yield* elapse(clock, 1_000);
    assertEquals(answers, [{ outcome: "timed-out", status: null, timeoutMs: 1_000 }]);
  });
});

Deno.test("a watch without a deadline holds no timer and goes when its waiter does", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(), states = new KeyStates(), results = yield* watching([], clock);
    const { answers, task } = yield* waiting(() => results.wait(states.watch("EPre", 0), null));
    assertEquals([results.pending, clock.pendingTimers], [1, 0]);
    yield* task.halt();
    assertEquals([results.pending, answers.length], [0, 0]);
  });
});

Deno.test("a wait on something true already returns at once, and zero reads once", async () => {
  await run(function*() {
    const states = new KeyStates(), results = new ResultWatcher(new ManualRuntimeClock());
    states.accept(results, "EPre", 3);
    assertEquals(yield* results.wait(states.watch("EPre", 2), null), { outcome: "settled", status: 3 });
    assertEquals(yield* results.wait(states.watch("EPre", 4), 0), { outcome: "timed-out", status: 3, timeoutMs: 0 });
    assertEquals([states.looks.EPre, results.pending], [2, 0]);
  });
});

Deno.test("what reading the state throws reaches that waiter and leaves the others waiting", async () => {
  await run(function*() {
    const states = new KeyStates(), results = yield* watching([], new ManualRuntimeClock());
    const refused = yield* spawn(() => failureOf(() => results.wait(states.watch("ERefused", 0), 1_000)));
    const other = yield* waiting(() => results.wait(states.watch("EOther", 0), 1_000));
    states.refused.add("ERefused");
    states.accept(results, "ERefused", 0);
    const error = yield* refused;
    assert(error instanceof ValidationError);
    states.accept(results, "EOther", 0);
    yield* settle();
    assertEquals(other.answers, [{ outcome: "settled", status: 0 }]);
  });
});

Deno.test("a watcher that starts late looks at every watch it finds, so a fact sent before is not missed", async () => {
  await run(function*() {
    const states = new KeyStates(), results = new ResultWatcher(new ManualRuntimeClock());
    const { answers } = yield* waiting(() => results.wait(states.watch("EPre", 0), 1_000));
    states.accept(results, "EPre", 0);
    yield* settle();
    assertEquals(answers, [], "no worker runs");
    yield* spawn(() => results.watchDo());
    yield* settle();
    assertEquals(answers, [{ outcome: "settled", status: 0 }]);
  });
});

Deno.test("a status that changes by itself is looked at when it does", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(Date.parse("2026-01-01T00:00:00Z")), results = yield* watching([], clock);
    const { answers } = yield* waiting(() =>
      results.wait({
        kind: "unblinding",
        ops: activeUnblinding(clock, "2026-01-01T00:00:10.000000+00:00"),
        grant: "EGrant",
        role: "requester",
      }, null)
    );
    yield* elapse(clock, 9_999);
    assertEquals(answers.length, 0);
    yield* elapse(clock, 2);
    assertEquals(answers.map(({ status }) => status.state), ["expired"]);
  });
});

Deno.test("a deadline that finds the condition true settles, and is counted and logged as a missed packet", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(), states = new KeyStates(), results = yield* watching([], clock);
    const { error } = consoleLogger, logged: unknown[][] = [];
    consoleLogger.error = (...args) => logged.push(args);
    try {
      const { answers } = yield* waiting(() => results.wait(states.watch("EPre", 0), 1_000));
      states.store("EPre", 0);
      yield* elapse(clock, 999);
      assertEquals([answers.length, results.missedPackets], [0, 0]);
      yield* elapse(clock, 1);
      assertEquals(answers, [{ outcome: "settled", status: 0 }]);
      assertEquals(results.missedPackets, 1);
      assertEquals(logged.map(([, detail]) => detail), [{ watch: "keySequence", key: "EPre:0", timeoutMs: 1_000 }]);
    } finally {
      consoleLogger.error = error;
    }
  });
});

Deno.test("a wait that times out, or that a fact or a stored time ends, misses no packet", async () => {
  await run(function*() {
    const clock = new ManualRuntimeClock(Date.parse("2026-01-01T00:00:00Z")), states = new KeyStates();
    const results = yield* watching([], clock);
    const never = yield* waiting(() => results.wait(states.watch("ENever", 0), 1_000));
    const told = yield* waiting(() => results.wait(states.watch("ETold", 0), 1_000));
    // Its status changes at the very moment its own deadline comes.
    const ops = activeUnblinding(clock, "2026-01-01T00:00:01.000000+00:00");
    const timed = yield* waiting(() =>
      results.wait({ kind: "unblinding", ops, grant: "EGrant", role: "requester" }, 1_000)
    );
    states.accept(results, "ETold", 0);
    yield* settle();
    yield* elapse(clock, 1_000);
    assertEquals([never, told, timed].map(({ answers }) => answers.map(({ outcome }) => outcome)), [
      ["timed-out"],
      ["settled"],
      ["settled"],
    ]);
    assertEquals(results.missedPackets, 0);
  });
});

/** Operations that hold one live requester with a stored deadline and nothing else. */
function activeUnblinding(clock: ManualRuntimeClock, deadline: string): UnblindingOperations {
  const live = { role: "requester", phase: "awaiting-reply", deadline, outbox: {} };
  const exc = {
    retainedInput: () => ({ serder: { pre: "ESender", sad: { ri: "EHolder" } } }),
    complete: () => false,
    exchangeDeadline: () => deadline,
  };
  return {
    deps: { clock, exc, hby: { habs: new Map([["EHolder", {}]]) } },
    liveOf: () => live,
    settledOf: () => undefined,
    owes: () => false,
  } as unknown as UnblindingOperations;
}

Deno.test("every fact a kind of watch names is wired to the watcher", async () => {
  await run(function*() {
    const hby = yield* temporaryHabery();
    const runtime = yield* createAgentRuntime(hby, new FakeRuntimeHttpClient(), new ManualRuntimeClock());
    try {
      const wiring = factWiring(runtime);
      const named = new Set(Object.values(WATCH_RULES).flatMap(({ wakes }) => Object.keys(wakes)));
      const wired = Object.entries(wiring)
        .filter(([, receivers]) => receivers.some((receiver) => receiver === runtime.results.work))
        .map(([kind]) => kind);
      assertEquals(wired.sort(), [...named].sort(), "no wait lacks its fact, and no fact comes for nothing");
    } finally {
      yield* runtime.close();
      yield* hby.close(true);
    }
  });
});
