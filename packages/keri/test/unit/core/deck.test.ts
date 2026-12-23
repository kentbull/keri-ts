import { assertEquals, assertThrows } from "jsr:@std/assert";
import { run, sleep, spawn } from "npm:effection@^3.6.0";
import { Deck } from "../../../src/core/deck.ts";
Deno.test("Deck preserves FIFO pull order and supports prepend requeue", () => {
  const deck = new Deck<number>();

  assertEquals(deck.length, 0);
  deck.append(1);
  deck.push(2);
  deck.prepend(0);

  assertEquals(deck.length, 3);
  assertEquals(deck.pull(), 0);
  assertEquals(deck.pull(), 1);

  deck.prepend(9);
  assertEquals(deck.pull(), 9);
  assertEquals(deck.pop(), 2);
  assertEquals(deck.empty, true);
});

Deno.test("Deck extend leaves the queue intact when its producer fails", () => {
  const deck = new Deck([1]);
  function* broken() {
    yield 2;
    throw new Error("producer failed");
  }
  assertThrows(() => deck.extend(broken()), Error, "producer failed");
  assertEquals(deck.toArray(), [1]);
  deck.extend([2, 3]);
  assertEquals(deck.toArray(), [1, 2, 3]);
});

Deno.test("Deck.nonEmpty returns at once when the deck holds an item, one put back included", async () => {
  await run(function*() {
    const deck = new Deck([1, 2]);
    yield* deck.nonEmpty();
    deck.append(deck.pull()!);
    yield* deck.nonEmpty();
    assertEquals(deck.toArray(), [2, 1]);
  });
});

Deno.test("Deck.nonEmpty resumes its reader after the producer's call, for every way of adding", async () => {
  await run(function*() {
    const deck = new Deck<number>();
    const adds = [() => deck.append(1), () => deck.push(1), () => deck.prepend(1), () => deck.extend([1])];
    for (const add of adds) {
      let resumed = false;
      const reader = yield* spawn(function*() {
        yield* deck.nonEmpty();
        resumed = true;
      });
      deck.extend([]);
      yield* sleep(0);
      assertEquals(resumed, false, "an empty deck suspends the reader");
      add();
      assertEquals(resumed, false, "the reader never runs inside the producer's call");
      yield* reader;
      assertEquals(resumed, true);
      deck.clear();
    }
  });
});

Deno.test("Deck stays usable after a halted nonEmpty", async () => {
  await run(function*() {
    const deck = new Deck<number>();
    const halted = yield* spawn(() => deck.nonEmpty());
    yield* sleep(0);
    yield* halted.halt();
    const reader = yield* spawn(() => deck.nonEmpty());
    yield* sleep(0);
    deck.append(1);
    yield* reader;
    assertEquals(deck.pull(), 1);
  });
});
